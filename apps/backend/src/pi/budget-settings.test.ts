import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import type { BackendConfig } from '../config.js';
import { coreModule } from '../core/index.js';
import type { SettingsStore } from '../core/settings.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { createPiBudgetSettings, PI_MONTHLY_CAP_STORAGE_KEY } from './budget-settings.js';
import { createPiGateway } from './gateway.js';
import { createPiRoutes } from './routes.js';
import { conservativeUnverifiedPiCapDkk } from './pricing.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';
import type { PiActivationService } from './activation.js';
import { PiGatewayError } from './errors.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_TOKEN = 'Bearer owner.jwt.sig';
const OTHER_TOKEN = 'Bearer other.jwt.sig';

function testConfig(monthlyCapDkk = 140): BackendConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    logLevel: 'silent',
    corsAllowedOrigins: ['http://localhost:5173'],
    auth: { tenantId: 't', apiClientId: 'api', ownerObjectId: OWNER_ID },
    proactiveEnabled: false,
    proactiveEventsEnabled: false,
    proactiveAlertsEnabled: false,
    pushEnabled: false,
    healthEnabled: false,
    inboxNudgesEnabled: false,
    ownerSessionEnabled: false,
    voiceStartupGreetingEnabled: true,
    voiceControlTimingEnabled: false,
    webSearch: { monthlyCreditCap: 1000, dailyCreditCap: 100 },
    pi: { agentName: 'jarvis-pi', monthlyCapDkk, mcpSecret: 'pi-secret' },
  };
}

function createMemorySettingsStore(initial?: Map<string, string>) {
  const internal = new Map<string, string>(initial);
  let failReads = false;
  const store: SettingsStore & { setFailReads(fail: boolean): void; internalMap: Map<string, string> } = {
    internalMap: internal,
    setFailReads(fail: boolean) { failReads = fail; },
    async read() { return {}; },
    async write() {},
    async readInternal(key: string) {
      if (failReads) throw new Error('Simulated SQL read error');
      return internal.get(key);
    },
    async writeInternal(key: string, value: string) {
      internal.set(key, value);
    },
    async compareAndWriteInternal(key: string, expected: string | undefined, value: string) {
      const current = internal.get(key);
      if (current !== expected) return { ok: false as const, current };
      internal.set(key, value);
      return { ok: true as const };
    },
  };
  return store;
}

function buildGateway(
  piStore: ReturnType<typeof createMemoryPiStore>,
  budgetSettings: ReturnType<typeof createPiBudgetSettings>,
  defaultCapDkk: number,
  now: () => Date,
  fetcher?: typeof fetch,
) {
  const registry = createPiTurnRegistry();
  const activations: PiActivationService = {
    situation: { context: async () => ({ text: '', view: {} as never }) } as never,
    async begin() {
      return {
        record: {} as never,
        situationText: '',
        grant: { token: 'jt-budget-test-token-1234', expiresAt: now().getTime() + 60_000 } as never,
        finish: async () => {},
      };
    },
    recent: async () => [],
  };
  const gateway = createPiGateway({
    projectEndpoint: 'https://foundry.example.test/api/projects/demo',
    agentName: 'jarvis-pi',
    owner: OWNER_ID,
    monthlyCapDkk: defaultCapDkk,
    resolveMonthlyCapDkk: (signal) => budgetSettings.read(signal),
    timeZone: 'Europe/Copenhagen',
    store: piStore,
    registry,
    activations,
    getToken: async () => 'foundry-token',
    context: async () => 'Trusted persona',
    now,
    ...(fetcher ? { fetcher } : {}),
  });
  return { gateway, registry };
}

describe('PI monthly budget settings and fail-closed enforcement', () => {
  it('returns deployed cap by default, persists overrides, resets with null, guards conflicts, and enforces owner auth', async () => {
    let clock = new Date('2026-04-20T10:00:00.000Z');
    const settingsStore = createMemorySettingsStore();
    const piBudgetSettings = createPiBudgetSettings({
      settingsStore,
      defaultCapDkk: 140,
      now: () => clock,
    });
    const app = buildApp(testConfig(140), undefined, {
      settingsStore,
      piBudgetSettings,
      auth: async (token) => {
        if (token === 'owner.jwt.sig') return { objectId: OWNER_ID, displayName: 'Dan', tenantId: 't' };
        if (token === 'other.jwt.sig') return { objectId: OTHER_ID, displayName: 'Other', tenantId: 't' };
        throw new Error('bad token');
      },
    });
    await app.ready();
    try {
      const forbidden = await app.inject({
        method: 'GET',
        url: '/settings/pi-budget',
        headers: { authorization: OTHER_TOKEN },
      });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.headers['cache-control']).toBe('private, no-store');

      const initial = await app.inject({
        method: 'GET',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
      });
      expect(initial.statusCode).toBe(200);
      expect(initial.headers['cache-control']).toBe('private, no-store');
      const body0 = initial.json();
      expect(body0).toMatchObject({
        currency: 'DKK',
        effectiveCapDkk: 140,
        defaultCapDkk: 140,
        overrideCapDkk: null,
        overridden: false,
        independentOf: ['pi_model', 'proactive_budget'],
      });
      expect(settingsStore.internalMap.size).toBe(0);

      clock = new Date('2026-04-20T10:05:00.000Z');
      const updated = await app.inject({
        method: 'PATCH',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
        payload: { monthlyCapDkk: 60, expectedRevision: body0.revision },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.headers['cache-control']).toBe('private, no-store');
      const body1 = updated.json();
      expect(body1).toMatchObject({
        effectiveCapDkk: 60,
        defaultCapDkk: 140,
        overrideCapDkk: 60,
        overridden: true,
      });
      expect(body1.revision).not.toBe(body0.revision);
      expect(settingsStore.internalMap.has(PI_MONTHLY_CAP_STORAGE_KEY)).toBe(true);

      const stale = await app.inject({
        method: 'PATCH',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
        payload: { monthlyCapDkk: 90, expectedRevision: body0.revision },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error).toBe('settings_changed');
      expect(stale.json().current.effectiveCapDkk).toBe(60);

      const bad = await app.inject({
        method: 'PATCH',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
        payload: { monthlyCapDkk: 5 },
      });
      expect(bad.statusCode).toBe(400);

      clock = new Date('2026-04-20T10:10:00.000Z');
      const reset = await app.inject({
        method: 'PATCH',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
        payload: { monthlyCapDkk: null, expectedRevision: body1.revision },
      });
      expect(reset.statusCode).toBe(200);
      expect(reset.json()).toMatchObject({
        effectiveCapDkk: 140,
        overrideCapDkk: null,
        overridden: false,
      });
    } finally {
      await app.close();
    }
  });

  it('preserves spend when lowered, applies immediately across admission/warmup/status, and fails closed on read errors or corruption', async () => {
    const now = () => new Date('2026-04-20T12:00:00.000Z');
    const settingsStore = createMemorySettingsStore();
    const piBudgetSettings = createPiBudgetSettings({
      settingsStore,
      defaultCapDkk: 150,
      now,
    });
    const piStore = createMemoryPiStore(now);
    await piStore.recordTurn({
      kind: 'chat',
      messageId: '1',
      model: 'gpt-test',
      inputTokens: 1000,
      cachedTokens: 0,
      outputTokens: 200,
      costDkk: 45,
      firstTextMs: 100,
      totalMs: 400,
      outcome: 'ok',
    }, AbortSignal.timeout(5_000));

    let providerCalls = 0;
    const fetcher: typeof fetch = async () => {
      providerCalls += 1;
      throw new Error('Provider should not be called when budget is exhausted or unreadable');
    };
    const { gateway, registry } = buildGateway(piStore, piBudgetSettings, 150, now, fetcher);
    const piAuth = createPiAuth('pi-secret');
    const app = buildApp(testConfig(150), undefined, {
      settingsStore,
      piBudgetSettings,
      piAuth,
      modules: [coreModule, {
        id: 'pi',
        tools: [],
        registerRoutes: createPiRoutes({
          gateway,
          registry,
          auth: piAuth,
          monthlyCapDkk: 150,
          budgetSettings: piBudgetSettings,
          piStore,
          now,
        }),
      }],
      auth: async (token) => {
        if (token === 'owner.jwt.sig') return { objectId: OWNER_ID, displayName: 'Dan', tenantId: 't' };
        throw new Error('bad token');
      },
    });
    await app.ready();
    try {
      const statusBefore = await app.inject({
        method: 'GET',
        url: '/pi/status',
        headers: { authorization: OWNER_TOKEN },
      });
      expect(statusBefore.statusCode).toBe(200);
      expect(statusBefore.json()).toMatchObject({
        enabled: true,
        month: { spentDkk: 45, capDkk: 150 },
        spending: { capOverridden: false },
      });

      const beforeLower = (await app.inject({
        method: 'GET',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
      })).json();
      const lowerRes = await app.inject({
        method: 'PATCH',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
        payload: { monthlyCapDkk: 40, expectedRevision: beforeLower.revision },
      });
      expect(lowerRes.statusCode).toBe(200);

      const statusAfterLower = await app.inject({
        method: 'GET',
        url: '/pi/status',
        headers: { authorization: OWNER_TOKEN },
      });
      expect(statusAfterLower.statusCode).toBe(200);
      expect(statusAfterLower.json()).toMatchObject({
        enabled: false,
        reason: 'budget_exhausted',
        month: { spentDkk: 45, capDkk: 40, remainingDkk: 0 },
        spending: { effectiveCapDkk: 40, defaultCapDkk: 150, capOverridden: true },
      });

      const warmBlocked = await gateway.warm(AbortSignal.timeout(5_000));
      expect(warmBlocked).toMatchObject({ state: 'cold', skipped: 'budget_exhausted' });

      let caught: unknown;
      const chunks1: unknown[] = [];
      try {
        for await (const chunk of gateway.stream(
          { text: 'Hello', messageId: '2', sessionId: 's1', channel: 'chat' },
          OWNER_TOKEN,
          AbortSignal.timeout(5_000),
        )) { chunks1.push(chunk); }
      } catch (err) {
        caught = err;
      }
      expect(chunks1).toHaveLength(0);
      expect(caught).toBeInstanceOf(PiGatewayError);
      expect((caught as PiGatewayError).code).toBe('pi_budget_exhausted');
      expect(providerCalls).toBe(0);

      settingsStore.setFailReads(true);
      expect((await app.inject({
        method: 'GET',
        url: '/settings/pi-budget',
        headers: { authorization: OWNER_TOKEN },
      })).statusCode).toBe(503);

      expect((await app.inject({
        method: 'GET',
        url: '/pi/status',
        headers: { authorization: OWNER_TOKEN },
      })).statusCode).toBe(503);

      const warmFail = await gateway.warm(AbortSignal.timeout(5_000));
      expect(warmFail).toMatchObject({ state: 'cold', skipped: 'budget_cap_unreadable' });

      let unreadableErr: unknown;
      const chunks2: unknown[] = [];
      try {
        for await (const chunk of gateway.stream(
          { text: 'Hello', messageId: '3', sessionId: 's1', channel: 'chat' },
          OWNER_TOKEN,
          AbortSignal.timeout(5_000),
        )) { chunks2.push(chunk); }
      } catch (err) {
        unreadableErr = err;
      }
      expect(chunks2).toHaveLength(0);
      expect(unreadableErr).toBeInstanceOf(PiGatewayError);
      expect((unreadableErr as PiGatewayError).code).toBe('pi_unavailable');
      expect((unreadableErr as PiGatewayError).detail).toBe('budget_cap_unreadable');
      expect(providerCalls).toBe(0);

      settingsStore.setFailReads(false);
      settingsStore.internalMap.set(PI_MONTHLY_CAP_STORAGE_KEY, '{not-valid-json');
      expect((await app.inject({
        method: 'GET',
        url: '/pi/status',
        headers: { authorization: OWNER_TOKEN },
      })).statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });

  it('commits exactly one of two same-revision saves from independent instances and rejects a missing revision', async () => {
    const settingsStore = createMemorySettingsStore();
    // Both instances share the persisted value but not process state.
    const left = createPiBudgetSettings({ settingsStore, defaultCapDkk: 140, now: () => new Date('2026-04-20T10:00:00.000Z') });
    const right = createPiBudgetSettings({ settingsStore, defaultCapDkk: 140, now: () => new Date('2026-04-20T10:00:00.000Z') });
    const { revision } = await left.read();
    const settled = await Promise.allSettled([
      left.update({ monthlyCapDkk: 10, expectedRevision: revision }),
      right.update({ monthlyCapDkk: 90, expectedRevision: revision }),
    ]);
    const fulfilled = settled.filter((entry) => entry.status === 'fulfilled');
    const rejected = settled.filter((entry) => entry.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof left.read>>>).value;
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ name: 'PiBudgetConflictError', current: { overrideCapDkk: winner.overrideCapDkk } });
    expect(await right.read()).toEqual(winner);
  });

  it('adds month-to-date spend, period and the effective cap to the route, and shows null when the ledger cannot be read', async () => {
    const settingsStore = createMemorySettingsStore();
    const now = () => new Date('2026-04-20T10:00:00.000Z');
    const since: Date[] = [];
    const base = { settingsStore, defaultCapDkk: 140, now };
    const owner = async () => ({ objectId: OWNER_ID, displayName: 'Dan', tenantId: 't' });
    const get = async (piBudgetSettings: ReturnType<typeof createPiBudgetSettings>) => {
      const app = buildApp(testConfig(140), undefined, { settingsStore, piBudgetSettings, auth: owner });
      await app.ready();
      try {
        return (await app.inject({ method: 'GET', url: '/settings/pi-budget', headers: { authorization: OWNER_TOKEN } })).json();
      } finally {
        await app.close();
      }
    };
    const ok = await get(createPiBudgetSettings({
      ...base,
      spendSince: async (from) => {
        since.push(from);
        return { turns: 4, costDkk: 12.34567, unverifiedTurns: 1, unverifiedInputTokens: 2_000_000, unverifiedOutputTokens: 100_000 };
      },
    }));
    const reserve = conservativeUnverifiedPiCapDkk({ inputTokens: 2_000_000, outputTokens: 100_000 });
    expect(reserve).toBeGreaterThan(0);
    expect(since).toEqual([new Date('2026-04-01T00:00:00.000Z')]);
    expect(ok).toMatchObject({
      effectiveCapDkk: 140,
      spend: {
        period: '2026-04', timeZone: 'UTC', spentDkk: 12.3457, turns: 4, unverifiedTurns: 1, verified: false,
        conservativeReserveDkk: Math.round(reserve * 10_000) / 10_000,
        remainingDkk: Math.round((140 - 12.34567 - reserve) * 10_000) / 10_000,
      },
    });
    const failed = await get(createPiBudgetSettings({ ...base, spendSince: async () => { throw new Error('down'); } }));
    expect(failed).toMatchObject({ effectiveCapDkk: 140, spend: null });
  });

  it('refuses a missing revision at the route and an update when the store cannot compare-and-set', async () => {
    const settingsStore = createMemorySettingsStore();
    const piBudgetSettings = createPiBudgetSettings({ settingsStore, defaultCapDkk: 140 });
    const app = buildApp(testConfig(140), undefined, {
      settingsStore,
      piBudgetSettings,
      auth: async () => ({ objectId: OWNER_ID, displayName: 'Dan', tenantId: 't' }),
    });
    await app.ready();
    try {
      expect((await app.inject({
        method: 'PATCH', url: '/settings/pi-budget', headers: { authorization: OWNER_TOKEN }, payload: { monthlyCapDkk: 60 },
      })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
    const legacyStore: SettingsStore = { ...settingsStore, compareAndWriteInternal: undefined };
    const legacy = createPiBudgetSettings({ settingsStore: legacyStore, defaultCapDkk: 140 });
    await expect(legacy.update({ monthlyCapDkk: 60, expectedRevision: (await legacy.read()).revision }))
      .rejects.toMatchObject({ name: 'PiBudgetUnavailableError' });
  });
});
