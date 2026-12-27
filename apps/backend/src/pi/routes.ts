import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { piMcpPath, type PiAuth } from '../auth/pi-credential.js';
import { failureCopy } from '@jarvis/contracts';
import type { UsageStore } from '../core/usage.js';
import type { VaultIndexStore } from '../database/memory-store.js';
import type { ProactiveStore } from '../proactive/store.js';
import { PiGatewayError } from './errors.js';
import { noTurnAttribution, type PiGateway, type PiStatus } from './gateway.js';
import { createPiMcpRoutes } from './mcp.js';
import type { RemoteMcpBridge } from './remote-mcp.js';
import { piSmokeParts, runPiSmoke, type PiSmokePart } from './smoke.js';
import { buildPiStatusSpending } from './status-spending.js';
import type { PiStore } from './store.js';
import type { PiTurnRegistry } from './turns.js';
import type { BrainControl } from './brain/control.js';
import { PI_MODEL, PI_REASONING_EFFORT } from './definition.js';
import type { PiSituationService } from './situation.js';
import { piCapabilityNote } from './capabilities.js';
import type { PiActionReceiptStore } from '../database/pi-action-receipts.js';
import type { WatchPicture } from './watch/picture.js';
import type { WatchView } from './watch/store.js';
import { readPiWatchesSnapshot } from './watches-status.js';
import type { PiBudgetSettings } from './budget-settings.js';

export interface PiModuleOptions {
  /** Absent until the Deploy workflow has provisioned the agent and given the backend its name and MCP secret. */
  readonly gateway?: PiGateway | undefined;
  readonly registry: PiTurnRegistry;
  readonly auth: PiAuth;
  readonly monthlyCapDkk: number;
  readonly budgetSettings?: PiBudgetSettings | undefined;
  /** The owner's Background PI switch and status; absent when the brain is not wired on this backend. */
  readonly brain?: BrainControl | undefined;
  /** GitHub's and Azure's tools, reached through the Jarvis MCP door. Each is present only when it is configured. */
  readonly bridges?: readonly RemoteMcpBridge[] | undefined;
  readonly situation?: PiSituationService | undefined;
  readonly actionReceipts?: Pick<PiActionReceiptStore, 'record' | 'settle' | 'discard' | 'touch' | 'earlierAttempt'> | undefined;
  readonly onDoor?: Parameters<typeof createPiMcpRoutes>[0]['onDoor'];
  readonly picture?: Pick<WatchPicture, 'inspect'> | undefined;
  readonly watches?: { list(signal: AbortSignal): Promise<readonly WatchView[]> } | undefined;
  readonly proactive?: Pick<ProactiveStore, 'settings' | 'sources' | 'spend'> | undefined;
  readonly piStore?: Pick<PiStore, 'watchActivity' | 'spendSince'> | undefined;
  readonly vaultIndex?: Partial<Pick<VaultIndexStore, 'searchByPath'>> | undefined;
  readonly usageStore?: Pick<UsageStore, 'list'> | undefined;
  readonly now?: (() => Date) | undefined;
}

const isOwner = (app: FastifyInstance, objectId: string | undefined) => objectId?.toLowerCase() === app.ownerObjectId.toLowerCase();

const errorBody = (error: unknown) => error instanceof PiGatewayError
  ? { error: error.userMessage, code: error.code, ...(error.detail ? { detail: error.detail } : {}) }
  : { error: failureCopy.unreachable.chat, code: 'pi_unavailable' };

/** The PI surface: status/warm-up, Proactive enablement, watches, the MCP door and manual deploy-only smoke. */
export function createPiRoutes(options: PiModuleOptions): FastifyPluginAsync {
  return async (app) => {
    app.get('/pi/status', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!isOwner(app, request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
      const signal = AbortSignal.timeout(10_000);
      if (!options.gateway) {
        try {
          const cap = options.budgetSettings
            ? await options.budgetSettings.read(signal)
            : { effectiveCapDkk: options.monthlyCapDkk, defaultCapDkk: options.monthlyCapDkk, overridden: false };
          const unconfigured: PiStatus = {
            enabled: false, reason: 'not_configured', agent: { name: null, model: PI_MODEL, effort: PI_REASONING_EFFORT },
            month: { spentDkk: 0, capDkk: cap.effectiveCapDkk, remainingDkk: cap.effectiveCapDkk, turns: 0 }, warm: { state: 'cold', warmedAt: null }, lastTurn: null,
            turns: noTurnAttribution,
          };
          const spending = await buildPiStatusSpending(
            {
              piSpentDkk: unconfigured.month.spentDkk,
              piTurns: unconfigured.month.turns,
              effectiveCapDkk: cap.effectiveCapDkk,
              defaultCapDkk: cap.defaultCapDkk,
              capOverridden: cap.overridden,
              piConfigured: false,
            },
            { proactive: options.proactive, piStore: options.piStore, usageStore: options.usageStore, now: options.now },
            signal,
          );
          return { ...unconfigured, spending };
        } catch {
          return reply.code(503).send({ error: 'PI status could not be read.', code: 'pi_unavailable' });
        }
      }
      try {
        const [status, cap] = await Promise.all([
          options.gateway.status(signal),
          options.budgetSettings
            ? options.budgetSettings.read(signal)
            : Promise.resolve(undefined),
        ]);
        const effectiveCapDkk = cap?.effectiveCapDkk ?? status.month.capDkk;
        const defaultCapDkk = cap?.defaultCapDkk ?? options.monthlyCapDkk;
        const spending = await buildPiStatusSpending(
          {
            piSpentDkk: status.month.spentDkk,
            piTurns: status.month.turns,
            piUnverifiedTurns: status.month.unverifiedTurns,
            piConservativeCapReserveDkk: status.month.conservativeCapReserveDkk,
            piPricingUnverified: status.agent.pricingStatus === 'unverified',
            effectiveCapDkk,
            defaultCapDkk,
            ...(cap ? { capOverridden: cap.overridden } : {}),
            piConfigured: true,
          },
          { proactive: options.proactive, piStore: options.piStore, usageStore: options.usageStore, now: options.now },
          signal,
        );
        return { ...status, spending };
      } catch {
        return reply.code(503).send({ error: 'PI status could not be read.', code: 'pi_unavailable' });
      }
    });

    app.get('/pi/watches', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!isOwner(app, request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
      try {
        return await readPiWatchesSnapshot(
          {
            picture: options.picture,
            watches: options.watches,
            proactive: options.proactive,
            piStore: options.piStore,
            vaultIndex: options.vaultIndex,
            now: options.now,
          },
          AbortSignal.timeout(10_000),
        );
      } catch {
        return reply.code(503).send({ error: 'PI watches could not be read.', code: 'pi_unavailable' });
      }
    });

    app.post('/pi/warm', { schema: { body: { type: ['object', 'null'], additionalProperties: false } } }, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!isOwner(app, request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
      if (!options.gateway) {
        return reply.code(503).send({ error: failureCopy.not_set_up.chat, code: 'pi_not_configured' });
      }
      const controller = new AbortController();
      request.raw.once('aborted', () => controller.abort());
      try { return await options.gateway.warm(AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)])); } catch (error) {
        return reply.code(503).send(errorBody(error));
      }
    });

    app.get('/pi/brain', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!isOwner(app, request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
      if (!options.brain || !options.gateway) return reply.code(503).send({ error: 'The PI brain is not set up on this backend yet.', code: 'pi_not_configured' });
      try { return await options.brain.read(AbortSignal.timeout(10_000)); } catch {
        return reply.code(503).send({ error: 'The PI brain status could not be read.', code: 'pi_unavailable' });
      }
    });

    app.put<{ Body: { enabled: boolean } }>('/pi/brain', {
      schema: { body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!isOwner(app, request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
      if (!options.brain || !options.gateway) return reply.code(503).send({ error: 'The PI brain is not set up on this backend yet.', code: 'pi_not_configured' });
      try { return await options.brain.write(request.body.enabled, AbortSignal.timeout(10_000)); } catch {
        return reply.code(503).send({ error: 'The PI brain switch could not be saved.', code: 'pi_unavailable' });
      }
    });

    if (!options.gateway) return;
    const gateway = options.gateway;
    const recordSmokeEvidence = (
      part: PiSmokePart,
      status: 'ok' | 'degraded' | 'down',
      reason?: 'budget_exhausted' | 'smoke_failed',
    ) => {
      const id = part === 'voice' ? 'foundry.voice' : part === 'core' ? 'foundry.chat' : undefined;
      if (!id) return;
      app.systemStatusReader.recordEvidence(id, {
        status,
        checkedAt: new Date().toISOString(),
        details: {
          configured: true,
          engine: 'pi',
          evidence: 'deploy-smoke',
          smokePart: part,
          ...(reason ? { reason } : {}),
        },
      });
    };
    // GitHub and Azure start idle: a bridge loads its catalogue only when a request names the provider (see mcp.ts).
    gateway.setCapabilityNote?.(() => piCapabilityNote(app.jarvisTools, options.bridges ?? []));
    await app.register(createPiMcpRoutes({
      registry: options.registry,
      auth: options.auth,
      situation: options.situation,
      bridges: options.bridges,
      actionReceipts: options.actionReceipts,
      onDoor: options.onDoor,
    }));

    app.post<{ Body: { part: PiSmokePart } }>('/pi/smoke', { config: { jarvisDeploySmoke: true }, schema: { body: { type: 'object', required: ['part'], additionalProperties: false, properties: { part: { enum: [...piSmokeParts] } } } } },
      async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        if (!request.deployPrincipal) return reply.code(403).send({ error: 'Forbidden' });
        try {
          const status = await gateway.status(AbortSignal.timeout(10_000));
          if (!status.enabled) {
            recordSmokeEvidence(request.body.part, 'degraded', 'budget_exhausted');
            return reply.code(409).send({ error: 'PI is over its monthly cap; the smoke did not run.', code: 'pi_budget_exhausted' });
          }
          const report = await runPiSmoke(gateway, AbortSignal.timeout(220_000), { bridges: options.bridges, part: request.body.part });
          recordSmokeEvidence(
            report.part,
            Object.values(report.checks).every(Boolean) ? 'ok' : 'degraded',
          );
          return report;
        } catch (error) {
          recordSmokeEvidence(request.body.part, 'down', 'smoke_failed');
          request.log.warn({ code: error instanceof PiGatewayError ? error.code : 'unknown' }, 'pi.smoke_failed');
          return reply.code(502).send(errorBody(error));
        }
      });
  };
}

export { piMcpPath };
