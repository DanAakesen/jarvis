import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import type { UsageStore } from '../core/usage.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { createPiBudgetSettings } from './budget-settings.js';
import { createPiGateway } from './gateway.js';
import { createPiRoutes } from './routes.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const ownerToken = 'owner.token.fixture';
const otherToken = 'other.token.fixture';
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function setup(options: {
  configured?: boolean;
  withStores?: boolean;
  usageStore?: Pick<UsageStore, 'list'>;
} = {}) {
  const now = () => new Date('2026-11-16T10:00:00Z');
  const store = createMemoryPiStore(now);
  const proactive = options.withStores ? createMemoryProactiveStore(config.auth.ownerObjectId) : undefined;
  const registry = createPiTurnRegistry();
  const gateway = options.configured === false ? undefined : createPiGateway({
    projectEndpoint: 'https://acct.services.ai.azure.com/api/projects/proj', agentName: 'jarvis-pi', owner: config.auth.ownerObjectId,
    monthlyCapDkk: 250, timeZone: 'Europe/Copenhagen', store, registry, activations: {} as never, getToken: async () => 'token',
    context: async () => '', now, fetcher: (async () => { throw new Error('The status route must never call the model.'); }) as typeof fetch,
  });
  const app = buildApp(config, undefined, {
    modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
      gateway, registry, auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)), monthlyCapDkk: 250,
      ...(proactive ? { proactive } : {}),
      ...(options.withStores ? { piStore: store } : {}),
      ...(options.usageStore ? { usageStore: options.usageStore } : {}),
      now,
    }) }],
    auth: async (token) => {
      if (token === otherToken) return { objectId: '99999999-9999-4999-8999-999999999999', tenantId: config.auth.tenantId, displayName: 'Other' };
      if (token !== ownerToken) throw new Error('rejected');
      return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
    },
  });
  apps.push(app);
  const status = (token: string) => app.inject({ method: 'GET', url: '/pi/status', headers: { authorization: bearer(token) } });
  return { store, proactive, status };
}

describe('GET /pi/status', () => {
  it('shows which kind of turn made each call, so an hourly background call can be named from the ledger', async () => {
    const { store, status } = setup();
    const turn = { messageId: null, model: 'm', inputTokens: 4_000, cachedTokens: 0, outputTokens: 5, costDkk: 0.03, firstTextMs: 900, totalMs: 1_500, outcome: 'ok' as const };
    await store.recordTurn({ ...turn, kind: 'warm' }, new AbortController().signal);
    await store.recordTurn({ ...turn, kind: 'brain', costDkk: 0.2, activationType: 'scheduled', activationSource: 'timer' }, new AbortController().signal);
    const response = await status(ownerToken);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toEqual({
      enabled: true, reason: null, agent: { name: 'jarvis-pi', model: expect.any(String), effort: expect.any(String) },
      month: { spentDkk: 0.03, capDkk: 250, remainingDkk: 249.97, turns: 1 },
      warm: { state: 'cold', warmedAt: null },
      lastTurn: {
        kind: 'warm', at: '2026-11-16T10:00:00.000Z', firstTextMs: 900, totalMs: 1_500, inputTokens: 4_000, cachedTokens: 0, outputTokens: 5, costDkk: 0.03,
      },
      turns: {
        last24h: { chat: { turns: 0, costDkk: 0 }, warm: { turns: 1, costDkk: 0.03 }, smoke: { turns: 0, costDkk: 0 }, brain: { turns: 1, costDkk: 0.2 } },
        recent: [
          { at: '2026-11-16T10:00:00.000Z', kind: 'brain', outcome: 'ok', inputTokens: 4_000, cachedTokens: 0, outputTokens: 5, costDkk: 0.2, totalMs: 1_500, activation: { type: 'scheduled', source: 'timer' } },
          { at: '2026-11-16T10:00:00.000Z', kind: 'warm', outcome: 'ok', inputTokens: 4_000, cachedTokens: 0, outputTokens: 5, costDkk: 0.03, totalMs: 1_500 },
        ],
      },
      spending: {
        period: '2026-11',
        periods: {
          pi: { key: '2026-11', timeZone: 'UTC' },
          usage: { key: '2026-11', timeZone: 'UTC' },
          proactive: { key: '2026-11', timeZone: 'Europe/Copenhagen' },
        },
        currency: 'DKK',
        effectiveCapDkk: 250,
        defaultCapDkk: 250,
        capOverridden: false,
        surfaces: {
          pi: {
            spentDkk: 0.03,
            turns: 1,
            verified: true,
            basis: 'pi_turn_ledger_estimated_list_price',
            note: expect.any(String),
          },
          proactive: {
            spentDkk: null,
            wakes: null,
            brainTurnDkk: null,
            scoringDkk: null,
            verified: false,
            basis: 'unavailable',
            note: expect.any(String),
          },
          realtime: {
            spentDkk: null,
            entries: null,
            unverifiedEntries: null,
            verified: false,
            basis: 'unavailable',
            note: expect.any(String),
          },
          mai: {
            spentDkk: null,
            entries: null,
            unverifiedEntries: null,
            verified: false,
            basis: 'unavailable',
            note: expect.any(String),
          },
        },
        overlapNote: expect.stringContaining('Proactive monthly budget'),
      },
    });
  });

  it('reports cross-surface spending across PI, Proactive, Realtime Voice, and MAI-Transcribe with honest verification', async () => {
    const usageStore: Pick<UsageStore, 'list'> = {
      async list() {
        return {
          period: 'month',
          from: '2026-11-01T00:00:00.000Z',
          to: '2026-11-16T10:00:00.000Z',
          totals: { usd: 0, dkk: 0, estimatedEntries: 0 },
          byAgent: [],
          byModel: [],
          byRole: [],
          byProject: [],
          byTask: [],
          bySource: [],
          byPeriod: [],
          entries: [
            {
              taskId: null, taskTitle: null, projectId: null, projectName: null, agent: 'jarvis',
              source: 'foundry', metric: 'tokens', role: 'voice', model: 'gpt-realtime-1.5',
              quantity: 1200, costUsd: 0.3, costDkk: 2.1, costStatus: 'estimated', at: '2026-11-10T10:00:00.000Z', estimated: true,
            },
            {
              taskId: null, taskTitle: null, projectId: null, projectName: null, agent: 'jarvis',
              source: 'voice', metric: 'minutes', role: 'voice', model: 'MAI-Transcribe-2-Streaming',
              quantity: 5, costUsd: 0.05, costDkk: 0.35, costStatus: 'estimated', at: '2026-11-11T10:00:00.000Z', estimated: true,
            },
            {
              taskId: null, taskTitle: null, projectId: null, projectName: null, agent: 'jarvis',
              source: 'voice', metric: 'minutes', role: 'voice', model: 'MAI-Transcribe-2-Streaming',
              quantity: 2, costUsd: null, costDkk: null, costStatus: 'unverified', at: '2026-11-12T10:00:00.000Z', estimated: true,
            },
          ],
          truncated: false,
          totalEntries: 3,
          roleCoverage: { attributed: 3, unattributed: 0 },
        };
      },
    };
    const { store, proactive, status } = setup({ withStores: true, usageStore });
    await store.recordTurn({
      kind: 'chat', messageId: 'm1', model: 'm', inputTokens: 1_000, cachedTokens: 0, outputTokens: 100,
      costDkk: 1.25, firstTextMs: 200, totalMs: 500, outcome: 'ok',
    }, new AbortController().signal);
    await store.recordTurn({
      kind: 'brain', messageId: null, model: 'm', inputTokens: 2_000, cachedTokens: 0, outputTokens: 80,
      costDkk: 0.45, firstTextMs: 300, totalMs: 900, outcome: 'ok',
    }, new AbortController().signal);
    await proactive!.spend.record({
      runId: 'r1', month: '2026-11', inputTokens: 2000, outputTokens: 80, estimatedDkk: 0.45,
      createdAt: new Date('2026-11-12T08:00:00Z'), kind: 'brain',
    });
    await proactive!.spend.record({
      runId: 'r2', month: '2026-11', inputTokens: 500, outputTokens: 30, estimatedDkk: 0.08,
      createdAt: new Date('2026-11-12T09:00:00Z'), kind: 'scoring',
    });

    const response = await status(ownerToken);
    expect(response.statusCode).toBe(200);
    expect(response.json().spending).toMatchObject({
      period: '2026-11',
      currency: 'DKK',
      surfaces: {
        pi: { spentDkk: 1.25, turns: 1, verified: true, basis: 'pi_turn_ledger_estimated_list_price' },
        proactive: { spentDkk: 0.53, wakes: 1, brainTurnDkk: 0.45, scoringDkk: 0.08, verified: true },
        realtime: { spentDkk: 2.1, entries: 1, unverifiedEntries: 0, verified: true, basis: 'usage_ledger_estimated_list_price' },
        mai: { spentDkk: 0.35, entries: 2, unverifiedEntries: 1, verified: false, basis: 'partial_unverified' },
      },
    });
  });

  it('is the owner\'s alone', async () => {
    const { status } = setup();
    expect((await status(otherToken)).statusCode).toBe(403);
  });

  it('keeps the same shape, empty, when PI is not set up on this backend', async () => {
    const { status } = setup({ configured: false });
    expect((await status(ownerToken)).json()).toMatchObject({
      enabled: false, reason: 'not_configured', lastTurn: null,
      turns: { last24h: { chat: { turns: 0 }, warm: { turns: 0 }, smoke: { turns: 0 }, brain: { turns: 0 } }, recent: [] },
      spending: {
        period: '2026-11',
        currency: 'DKK',
        surfaces: { pi: { spentDkk: 0, verified: false, basis: 'unavailable' } },
      },
    });
  });

  it('combines dynamic PI budget cap with unverified pricing reserves and propagates partial_unverified honestly into spending', async () => {
    const now = () => new Date('2026-11-16T10:00:00Z');
    const store = createMemoryPiStore(now);
    const proactive = createMemoryProactiveStore(config.auth.ownerObjectId);
    const registry = createPiTurnRegistry();
    let storedCapJson: string | undefined = JSON.stringify({ monthlyCapDkk: 15, updatedAt: '2026-11-16T09:00:00.000Z' });
    const budgetSettings = createPiBudgetSettings({
      settingsStore: {
        readInternal: async () => storedCapJson,
        writeInternal: async (_key, value) => { storedCapJson = value; },
      },
      defaultCapDkk: 250,
      now,
    });
    const gateway = createPiGateway({
      projectEndpoint: 'https://acct.services.ai.azure.com/api/projects/proj',
      agentName: 'jarvis-pi',
      owner: config.auth.ownerObjectId,
      monthlyCapDkk: 250,
      resolveMonthlyCapDkk: (signal) => budgetSettings.read(signal),
      activeSelection: () => ({ model: 'custom-unpriced-pi', underlyingModel: null, effort: 'high' }),
      timeZone: 'Europe/Copenhagen',
      store,
      registry,
      activations: {} as never,
      getToken: async () => 'token',
      context: async () => '',
      now,
      fetcher: (async () => { throw new Error('Must not call model during status/warm skip.'); }) as typeof fetch,
    });
    const app = buildApp(config, undefined, {
      modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
        gateway, registry, auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)),
        monthlyCapDkk: 250, budgetSettings, proactive, piStore: store, now,
      }) }],
      auth: async (token) => {
        if (token !== ownerToken) throw new Error('rejected');
        return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
      },
    });
    apps.push(app);

    // Verified 5 DKK chat turn + unverified chat turn with high token count whose conservative cap reserve exceeds the 15 DKK dynamic cap.
    await store.recordTurn({
      kind: 'chat', messageId: 'm1', model: 'gpt-6.1-terra', inputTokens: 1_000, cachedTokens: 0, outputTokens: 100,
      costDkk: 5, firstTextMs: 200, totalMs: 500, outcome: 'ok',
    }, new AbortController().signal);
    await store.recordTurn({
      kind: 'chat', messageId: 'm2', model: 'custom-unpriced-pi', inputTokens: 400_000, cachedTokens: 0, outputTokens: 400_000,
      costDkk: null, costStatus: 'unverified', firstTextMs: 250, totalMs: 600, outcome: 'ok',
    }, new AbortController().signal);
    // Unverified brain turn so proactive spending also reports partial_unverified honestly.
    await store.recordTurn({
      kind: 'brain', messageId: null, model: 'custom-unpriced-pi', inputTokens: 2_000, cachedTokens: 0, outputTokens: 500,
      costDkk: null, costStatus: 'unverified', firstTextMs: 250, totalMs: 600, outcome: 'ok',
    }, new AbortController().signal);
    await proactive.spend.record({
      runId: 'r-unv', month: '2026-11', inputTokens: 2_000, outputTokens: 500, estimatedDkk: 0,
      createdAt: new Date('2026-11-16T08:00:00Z'), kind: 'brain',
    });

    const exhaustedRes = await app.inject({ method: 'GET', url: '/pi/status', headers: { authorization: bearer(ownerToken) } });
    expect(exhaustedRes.statusCode).toBe(200);
    const exhaustedBody = exhaustedRes.json();
    expect(exhaustedBody.enabled).toBe(false);
    expect(exhaustedBody.reason).toBe('budget_exhausted');
    expect(exhaustedBody.agent).toEqual({
      name: 'jarvis-pi',
      model: 'custom-unpriced-pi',
      effort: 'high',
      pricingStatus: 'unverified',
    });
    expect(exhaustedBody.month).toMatchObject({
      spentDkk: 5,
      capDkk: 15,
      turns: 2,
      remainingDkk: 0,
      costStatus: 'unverified',
      unverifiedTurns: 1,
    });
    expect(exhaustedBody.month.conservativeCapReserveDkk).toBeGreaterThan(10);
    expect(exhaustedBody.spending.effectiveCapDkk).toBe(15);
    expect(exhaustedBody.spending.capOverridden).toBe(true);
    expect(exhaustedBody.spending.surfaces.pi).toMatchObject({
      spentDkk: 5,
      turns: 2,
      unverifiedTurns: 1,
      verified: false,
      basis: 'partial_unverified',
    });
    expect(exhaustedBody.spending.surfaces.pi.conservativeCapReserveDkk).toBeGreaterThan(10);
    expect(exhaustedBody.spending.surfaces.proactive).toMatchObject({
      wakes: 1,
      unverifiedTurns: 1,
      verified: false,
      basis: 'partial_unverified',
    });

    // Raising the dynamic cap above spent + reserve re-enables PI while keeping pricing unverified and skipping warm-up safely.
    storedCapJson = JSON.stringify({ monthlyCapDkk: 500, updatedAt: '2026-11-16T09:30:00.000Z' });
    const reenabledRes = await app.inject({ method: 'GET', url: '/pi/status', headers: { authorization: bearer(ownerToken) } });
    expect(reenabledRes.statusCode).toBe(200);
    expect(reenabledRes.json().enabled).toBe(true);
    expect(reenabledRes.json().month.capDkk).toBe(500);
    expect(reenabledRes.json().month.remainingDkk).toBeLessThan(495);
    expect(reenabledRes.json().spending.surfaces.pi.verified).toBe(false);

    const warmRes = await gateway.warm(new AbortController().signal);
    expect(warmRes.skipped).toBe('unverified_pricing');
  });
});
