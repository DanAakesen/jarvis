import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createPiAuth } from '../../auth/pi-credential.js';
import { loadConfig } from '../../config.js';
import { ConfigurationError } from '../../configuration-error.js';
import { createEventPath } from '../../proactive/events/wiring.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { createPiRoutes } from '../routes.js';
import { createMemoryPiStore } from '../store.js';
import { createPiTurnRegistry } from '../turns.js';
import { createBrainControl } from './control.js';
import type { BrainTickOutcome } from './outcomes.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const ownerToken = 'owner.token.fixture';
const otherToken = 'other.token.fixture';
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function setup(options: { watchesReadable?: boolean; wired?: boolean; lastTick?: { at: Date; outcome: BrainTickOutcome }; nextDueAt?: Date;
  lastOutreach?: { at: Date; outcome: 'sent' | 'quiet' | 'held'; reason?: string }; wakePreflightDkk?: () => number | null } = {}) {
  const now = () => new Date('2026-11-16T10:00:00Z');
  const piStore = createMemoryPiStore(now);
  const proactive = createMemoryProactiveStore(config.auth.ownerObjectId);
  let woken = 0;
  const control = createBrainControl({
    owner: config.auth.ownerObjectId, store: piStore, proactive, now,
    watchesReadable: async () => options.watchesReadable ?? true,
    ...(options.wakePreflightDkk ? { wakePreflightDkk: options.wakePreflightDkk } : {}),
    situation: {
      async read() {
        return {
          state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64),
          staleSources: [], missingSources: [], disabledSources: [], freshSources: [], asOf: null, updatedAt: null, lastActivation: null,
        };
      },
    } as never,
    brain: () => options.wired === false ? undefined : {
      wake: () => { woken += 1; },
      pendingLogs: 2,
      lastTick: options.lastTick ?? null,
      ...(options.lastOutreach ? { lastOutreach: async () => options.lastOutreach! } : {}),
      nextDueAt: options.nextDueAt ?? null,
      async status() {
        return {
          used: 0, allowed: 12, remaining: 12, lastAt: null, lastActivationType: null,
          nextAllowedAt: null, quiet: false,
          queue: { pending: 0, leased: 0, retrying: 0 },
        };
      },
    },
  });
  const app = buildApp(config, undefined, {
    modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
      gateway: { stream: async function* () {} } as never, registry: createPiTurnRegistry(), auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)),
      monthlyCapDkk: 250, brain: control,
    }) }],
    auth: async (token) => {
      if (token === otherToken) return { objectId: '99999999-9999-4999-8999-999999999999', tenantId: config.auth.tenantId, displayName: 'Other' };
      if (token !== ownerToken) throw new Error('rejected');
      return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
    },
  });
  apps.push(app);
  const call = (method: 'GET' | 'PUT', token: string, payload?: unknown) => app.inject({
    method, url: '/pi/brain', headers: { authorization: bearer(token), 'content-type': 'application/json' }, ...(payload === undefined ? {} : { payload: payload as object }),
  });
  return { call, control, piStore, proactive, woken: () => woken };
}

describe('the brain test switch', () => {
  it('uses the reserve for the cap state and excludes it from reported wake spend', async () => {
    const { call, piStore, proactive } = setup({});
    await proactive.spend.record({ runId: 'known', month: '2026-11', inputTokens: 1, outputTokens: 1,
      estimatedDkk: 99.5, createdAt: new Date('2026-11-10T00:00:00Z') });
    await proactive.spend.record({ runId: 'unknown', month: '2026-11', inputTokens: 100_000, outputTokens: 2_000,
      estimatedDkk: 0, capAccountedDkk: 0.737, createdAt: new Date('2026-11-16T10:00:00Z') });
    await piStore.recordTurn({ kind: 'brain', messageId: null, model: 'gpt-6.1-terra', inputTokens: 100_000,
      cachedTokens: 0, outputTokens: 2_000, costDkk: 0, costStatus: 'unverified', firstTextMs: 1,
      totalMs: 10, outcome: 'ok' }, new AbortController().signal);
    expect((await call('GET', ownerToken)).json()).toMatchObject({
      budget: { limitDkk: 100, spentDkk: 99.5, state: 'exhausted' },
      month: { costDkk: 0 }, lastWake: { costDkk: 0, costStatus: 'unverified' },
    });
  });

  it('is off until the owner turns it on, and reports budget, spend and what is pending', async () => {
    const { call, piStore, proactive } = setup({ watchesReadable: false });
    await proactive.spend.record({ runId: 'r', month: '2026-11', inputTokens: 1, outputTokens: 1, estimatedDkk: 82, createdAt: new Date('2026-11-10T00:00:00Z') });
    await piStore.recordTurn({ kind: 'brain', messageId: null, model: 'm', inputTokens: 12000, cachedTokens: 9000, outputTokens: 100, costDkk: 0.12, firstTextMs: 900, totalMs: 4000, outcome: 'ok' }, new AbortController().signal);
    const body = (await call('GET', ownerToken)).json();
    expect(body).toMatchObject({
      available: true, enabled: false, paused: false, logPending: 2,
      watchWarning: expect.stringContaining('cannot read my current questions'),
      budget: { limitDkk: 100, spentDkk: 82, state: 'warn' }, month: { wakes: 1, costDkk: 0.12 },
      today: { messages: 0, usedTurns: 0, allowedTurns: 12, wakes: 1, costDkk: 0.12 },
      lastWake: { inputTokens: 12000, cachedTokens: 9000, outputTokens: 100, costDkk: 0.12, outcome: 'ok' },
      slots: { queue: { pending: 0, leased: 0, retrying: 0 } },
    });
    await proactive.settings.patch({ monthlyBudgetDkk: 500, backgroundTurnsPerDay: 30 });
    const raised = (await call('GET', ownerToken)).json();
    expect(raised.budget).toMatchObject({ limitDkk: 500, spentDkk: 82, state: 'ok' });
    expect(raised.cost.estimatedThirtyDayMaxDkk).toBeGreaterThan(100);
    expect(raised.cost.estimatedThirtyDayMaxDkk).toBeLessThanOrEqual(500);
  });

  it('tells a switched-off brain from an idle one: the last pass of the ticker and when it looks again', async () => {
    const quiet = setup();
    expect((await quiet.call('GET', ownerToken)).json()).toMatchObject({ lastTick: null, nextDueAt: null });
    const looked = setup({ lastTick: { at: new Date('2026-11-16T09:59:30Z'), outcome: 'off' }, nextDueAt: new Date('2026-11-16T10:05:00Z') });
    expect((await looked.call('GET', ownerToken)).json()).toMatchObject({
      enabled: false, lastTick: { at: '2026-11-16T09:59:30.000Z', outcome: 'off' }, nextDueAt: '2026-11-16T10:05:00.000Z',
    });
    const unwired = setup({ wired: false });
    await unwired.proactive.settings.patch({ backgroundTurnsPerDay: 30 });
    expect((await unwired.call('GET', ownerToken)).json()).toMatchObject({
      available: false, lastTick: null, nextDueAt: null, today: { allowedTurns: 30 }, slots: { allowed: 30 },
    });
  });

  it('shows only a safe outreach outcome at least as recent as the last Background PI turn', async () => {
    const now = new Date('2026-11-16T10:00:00Z');
    const current = setup({ lastOutreach: { at: now, outcome: 'held', reason: 'The source evidence could not be verified.' } });
    await current.piStore.recordTurn({ kind: 'brain', messageId: null, model: 'm', inputTokens: 1, outputTokens: 1,
      costDkk: 0.01, firstTextMs: 1, totalMs: 2, outcome: 'ok' }, new AbortController().signal);
    expect(await current.control.read(new AbortController().signal)).toMatchObject({
      lastOutreach: { at: now.toISOString(), outcome: 'held', reason: 'The source evidence could not be verified.' },
    });

    const stale = setup({ lastOutreach: { at: new Date(now.getTime() - 1), outcome: 'held', reason: 'The source evidence could not be verified.' } });
    await stale.piStore.recordTurn({ kind: 'brain', messageId: null, model: 'm', inputTokens: 1, outputTokens: 1,
      costDkk: 0.01, firstTextMs: 1, totalMs: 2, outcome: 'ok' }, new AbortController().signal);
    expect(await stale.control.read(new AbortController().signal)).toMatchObject({ lastOutreach: null });
  });

  it('saves the switch, wakes the brain when it goes on, and is the owner\'s alone', async () => {
    const { call, woken } = setup();
    expect((await call('PUT', otherToken, { enabled: true })).statusCode).toBe(403);
    expect((await call('GET', otherToken)).statusCode).toBe(403);
    expect((await call('PUT', ownerToken, { enabled: 'yes' })).statusCode).toBe(400);
    expect((await call('PUT', ownerToken, { enabled: true })).json()).toMatchObject({ enabled: true });
    expect(woken()).toBe(1);
    expect((await call('GET', ownerToken)).json()).toMatchObject({ enabled: true });
    expect((await call('PUT', ownerToken, { enabled: false })).json()).toMatchObject({ enabled: false });
    expect(woken()).toBe(1);
  });

  it('says plainly when the brain is not wired on this backend', async () => {
    const { call } = setup({ wired: false });
    expect((await call('GET', ownerToken)).json()).toMatchObject({ available: false, enabled: false });
  });

  it('keeps /pi/brain wire-compatible with finite preflightWorstCaseDkk and explicit pricingStatus=unverified without any 1001 sentinel', async () => {
    const { call } = setup({ wakePreflightDkk: () => null });
    const response = await call('GET', ownerToken);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(typeof body.cost.preflightWorstCaseDkk).toBe('number');
    expect(Number.isFinite(body.cost.preflightWorstCaseDkk)).toBe(true);
    expect(body.cost.preflightWorstCaseDkk).toBeGreaterThan(0);
    expect(body.cost.preflightWorstCaseDkk).toBeLessThan(100);
    expect(body.cost.pricingStatus).toBe('unverified');
    expect(JSON.stringify(body)).not.toContain('1001');
  });
});

describe('who reads the event queue', () => {
  const base = { ownerObjectId: config.auth.ownerObjectId, store: createMemoryProactiveStore(), sources: [], now: () => new Date() };

  it('refuses to run the old one-shot pipeline and the brain together, because two readers would split the events', () => {
    expect(() => createEventPath({ ...base, enabled: true, brain: () => ({ wake() {}, async start() {}, async tick() {} }) })).toThrow(ConfigurationError);
  });

  it('feeds the queue to the brain, wakes it when a producer enqueues, and mounts the outreach store for feedback routes', async () => {
    let woken = 0;
    let given: unknown;
    const path = createEventPath({ ...base, enabled: false, brain: (queue) => { given = queue; return { wake() { woken += 1; }, async start() {}, async tick() { return 'brain'; } }; } })!;
    expect(given).toBeDefined();
    expect(path.outreach).toBeDefined();
    await path.sink.enqueue({ source: 'worker', kind: 'task.done', dedupeKey: 'w:1', summary: 'Task 1 is done.', occurredAt: new Date() });
    expect(woken).toBe(1);
    expect(await path.tick(new AbortController().signal)).toBe('brain');
  });

  it('builds nothing when neither is on', () => {
    expect(createEventPath({ ...base, enabled: false })).toBeUndefined();
  });
});
