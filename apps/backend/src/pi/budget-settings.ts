import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isPiBudgetUpdate, piBudgetBounds, type PiBudgetUpdate } from '@jarvis/contracts';
import type { SettingsStore } from '../core/settings.js';
import { conservativeUnverifiedPiCapDkk } from './pricing.js';

export const PI_MONTHLY_CAP_STORAGE_KEY = 'pi.monthly_cap_dkk.v1';

export class PiBudgetUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PiBudgetUnavailableError';
  }
}

export class PiBudgetConflictError extends Error {
  constructor(readonly current: PiBudgetSnapshot) {
    super('PI monthly budget settings changed concurrently.');
    this.name = 'PiBudgetConflictError';
  }
}

export interface PiBudgetSnapshot {
  readonly currency: 'DKK';
  readonly effectiveCapDkk: number;
  readonly defaultCapDkk: number;
  readonly overrideCapDkk: number | null;
  readonly overridden: boolean;
  readonly revision: string;
  readonly updatedAt: string | null;
  readonly bounds: typeof piBudgetBounds;
  readonly scope: 'pi_chat_and_voice';
  readonly independentOf: readonly ['pi_model', 'proactive_budget'];
}

export interface PiBudgetSpend {
  readonly period: string;
  readonly timeZone: 'UTC';
  readonly spentDkk: number;
  /** Cap-accounting reserve for turns whose price could not be verified. Not verified spend; counted against `remainingDkk`. */
  readonly conservativeReserveDkk: number;
  readonly remainingDkk: number;
  readonly turns: number;
  readonly unverifiedTurns: number;
  readonly verified: boolean;
}

export interface PiBudgetSettings {
  read(signal?: AbortSignal): Promise<PiBudgetSnapshot>;
  update(patch: PiBudgetUpdate, signal?: AbortSignal): Promise<PiBudgetSnapshot>;
  /** Month-to-date PI chat and voice spend, read only by the settings routes, never on the admission path. */
  readSpend?(effectiveCapDkk: number, signal?: AbortSignal): Promise<PiBudgetSpend | null>;
}

interface StoredPiBudgetOverride {
  readonly monthlyCapDkk: number | null;
  readonly updatedAt: string | null;
}

function isValidOverrideCap(value: unknown): value is number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= piBudgetBounds.minimumDkk &&
    value <= piBudgetBounds.maximumDkk &&
    Math.round(value * 100) === value * 100;
}

function piBudgetRevision(defaultCapDkk: number, overrideCapDkk: number | null, updatedAt: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify({ defaultCapDkk, overrideCapDkk, updatedAt }))
    .digest('hex');
}

function buildSnapshot(
  defaultCapDkk: number,
  overrideCapDkk: number | null,
  updatedAt: string | null,
): PiBudgetSnapshot {
  const effectiveCapDkk = overrideCapDkk ?? defaultCapDkk;
  return {
    currency: 'DKK',
    effectiveCapDkk,
    defaultCapDkk,
    overrideCapDkk,
    overridden: overrideCapDkk !== null,
    revision: piBudgetRevision(defaultCapDkk, overrideCapDkk, updatedAt),
    updatedAt,
    bounds: piBudgetBounds,
    scope: 'pi_chat_and_voice',
    independentOf: ['pi_model', 'proactive_budget'],
  };
}

function parseStoredValue(raw: string | undefined): StoredPiBudgetOverride {
  if (raw === undefined || raw.trim() === '') {
    return { monthlyCapDkk: null, updatedAt: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PiBudgetUnavailableError('Persisted PI monthly budget record could not be parsed.', { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PiBudgetUnavailableError('Persisted PI monthly budget record has an invalid shape.');
  }
  const record = parsed as Record<string, unknown>;
  const cap = record.monthlyCapDkk;
  if (cap !== null && !isValidOverrideCap(cap)) {
    throw new PiBudgetUnavailableError('Persisted PI monthly budget cap is out of bounds or invalid.');
  }
  const updatedAt = record.updatedAt;
  if (updatedAt !== null && updatedAt !== undefined && typeof updatedAt !== 'string') {
    throw new PiBudgetUnavailableError('Persisted PI monthly budget timestamp is invalid.');
  }
  return {
    monthlyCapDkk: cap,
    updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
  };
}

/**
 * Single authoritative PI monthly cap resolver and editor.
 * - Persists only explicit changes in `SettingsStore` internal key `pi.monthly_cap_dkk.v1`.
 * - Until overridden (or after explicit `null` reset), returns and enforces the deployed cap.
 * - Fails closed (`PiBudgetUnavailableError`) when the persisted cap cannot be read or validated,
 *   never silently falling back to a higher default cap.
 * - Completely independent of PR #2610's `/settings/pi` model selector and Proactive settings.
 */
export function createPiBudgetSettings(options: {
  readonly settingsStore: SettingsStore | null;
  readonly defaultCapDkk: number;
  readonly now?: () => Date;
  readonly spendSince?: (since: Date, signal: AbortSignal) => Promise<{
    turns: number; costDkk: number; unverifiedTurns?: number; unverifiedInputTokens?: number; unverifiedOutputTokens?: number;
  }>;
}): PiBudgetSettings {
  const now = options.now ?? (() => new Date());
  const defaultCapDkk = options.defaultCapDkk;

  async function readStored(signal?: AbortSignal): Promise<StoredPiBudgetOverride> {
    signal?.throwIfAborted();
    if (!options.settingsStore) {
      return { monthlyCapDkk: null, updatedAt: null };
    }
    if (typeof options.settingsStore.readInternal !== 'function') {
      throw new PiBudgetUnavailableError('Settings store does not support persisted PI monthly budget reads.');
    }
    let raw: string | undefined;
    try {
      raw = await options.settingsStore.readInternal(PI_MONTHLY_CAP_STORAGE_KEY);
    } catch (error) {
      signal?.throwIfAborted();
      throw new PiBudgetUnavailableError('Persisted PI monthly budget could not be read.', { cause: error });
    }
    signal?.throwIfAborted();
    return parseStoredValue(raw);
  }

  return {
    async read(signal?: AbortSignal): Promise<PiBudgetSnapshot> {
      const stored = await readStored(signal);
      return buildSnapshot(defaultCapDkk, stored.monthlyCapDkk, stored.updatedAt);
    },

    ...(options.spendSince ? {
      async readSpend(effectiveCapDkk: number, signal?: AbortSignal): Promise<PiBudgetSpend | null> {
        const current = now();
        try {
          const spent = await options.spendSince!(new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1)), signal ?? AbortSignal.timeout(5_000));
          const unverifiedTurns = spent.unverifiedTurns ?? 0;
          // Admission counts unverified turns at the highest verified rate (gateway capAccountedSpend), so the remaining amount does too.
          const conservativeReserveDkk = unverifiedTurns > 0
            ? conservativeUnverifiedPiCapDkk({
              inputTokens: spent.unverifiedInputTokens ?? 0,
              outputTokens: spent.unverifiedOutputTokens ?? 0,
            })
            : 0;
          return {
            period: current.toISOString().slice(0, 7),
            timeZone: 'UTC' as const,
            spentDkk: Math.round(spent.costDkk * 10_000) / 10_000,
            conservativeReserveDkk: Math.round(conservativeReserveDkk * 10_000) / 10_000,
            remainingDkk: Math.round(Math.max(0, effectiveCapDkk - spent.costDkk - conservativeReserveDkk) * 10_000) / 10_000,
            turns: spent.turns,
            unverifiedTurns,
            verified: unverifiedTurns === 0,
          };
        } catch {
          return null;
        }
      },
    } : {}),

    async update(patch: PiBudgetUpdate, signal?: AbortSignal): Promise<PiBudgetSnapshot> {
      signal?.throwIfAborted();
      const store = options.settingsStore;
      if (!store || typeof store.compareAndWriteInternal !== 'function' || typeof store.readInternal !== 'function') {
        throw new PiBudgetUnavailableError('Settings store is unavailable for PI monthly budget updates.');
      }
      let raw: string | undefined;
      try {
        raw = await store.readInternal(PI_MONTHLY_CAP_STORAGE_KEY);
      } catch (error) {
        signal?.throwIfAborted();
        throw new PiBudgetUnavailableError('Persisted PI monthly budget could not be read.', { cause: error });
      }
      const stored = parseStoredValue(raw);
      const current = buildSnapshot(defaultCapDkk, stored.monthlyCapDkk, stored.updatedAt);
      if (patch.expectedRevision !== current.revision) throw new PiBudgetConflictError(current);
      const payload: StoredPiBudgetOverride = { monthlyCapDkk: patch.monthlyCapDkk, updatedAt: now().toISOString() };
      let result: Awaited<ReturnType<NonNullable<SettingsStore['compareAndWriteInternal']>>>;
      try {
        result = await store.compareAndWriteInternal(PI_MONTHLY_CAP_STORAGE_KEY, raw, JSON.stringify(payload));
      } catch (error) {
        signal?.throwIfAborted();
        throw new PiBudgetUnavailableError('Persisted PI monthly budget could not be written.', { cause: error });
      }
      if (!result.ok) {
        const latest = parseStoredValue(result.current);
        throw new PiBudgetConflictError(buildSnapshot(defaultCapDkk, latest.monthlyCapDkk, latest.updatedAt));
      }
      return buildSnapshot(defaultCapDkk, payload.monthlyCapDkk, payload.updatedAt);
    },
  };
}

function requireOwner(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.principal) {
    reply.code(401).send({ error: 'Unauthorized' });
    return false;
  }
  if (request.principal.objectId?.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
    reply.code(403).send({ error: 'Forbidden' });
    return false;
  }
  return true;
}

async function withSpend(service: PiBudgetSettings, snapshot: PiBudgetSnapshot) {
  if (!service.readSpend) return snapshot;
  // `spend` is null when the ledger cannot be read, so a failed read is never shown as zero spend.
  return { ...snapshot, spend: await service.readSpend(snapshot.effectiveCapDkk, AbortSignal.timeout(5_000)) };
}

export function registerPiBudgetRoutes(app: FastifyInstance): void {
  const resolveService = (): PiBudgetSettings | null => app.piBudgetSettings ?? null;

  app.get('/settings/pi-budget', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!requireOwner(app, request, reply)) return;
    const service = resolveService();
    if (!service) {
      return reply.code(503).send({ error: 'PI monthly budget settings are unavailable.', code: 'pi_budget_unavailable' });
    }
    try {
      const snapshot = await service.read(AbortSignal.timeout(5_000));
      return await withSpend(service, snapshot);
    } catch (error) {
      if (error instanceof PiBudgetUnavailableError) {
        return reply.code(503).send({ error: 'PI monthly budget could not be read.', code: 'pi_budget_unavailable' });
      }
      throw error;
    }
  });

  app.patch('/settings/pi-budget', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!requireOwner(app, request, reply)) return;
    const service = resolveService();
    if (!service) {
      return reply.code(503).send({ error: 'PI monthly budget settings are unavailable.', code: 'pi_budget_unavailable' });
    }
    if (!isPiBudgetUpdate(request.body)) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    try {
      const snapshot = await service.update(request.body, AbortSignal.timeout(5_000));
      return await withSpend(service, snapshot);
    } catch (error) {
      if (error instanceof PiBudgetConflictError) {
        return reply.code(409).send({ error: 'settings_changed', current: error.current });
      }
      if (error instanceof PiBudgetUnavailableError) {
        return reply.code(503).send({ error: 'PI monthly budget could not be saved.', code: 'pi_budget_unavailable' });
      }
      throw error;
    }
  });
}
