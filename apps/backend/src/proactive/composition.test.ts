import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { InternalSettingConflict } from '../core/settings.js';
import { registerProactive } from './composition.js';
import { createMemoryProactiveStore } from './store.js';
import type { EventConsumer } from './events/wiring.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
// 07:00 in Copenhagen on 16 November 2026.
const SLOT_TIME = new Date('2026-11-16T06:00:30.000Z');

type SweepClaim = Parameters<NonNullable<EventConsumer['runScheduled']>>[0];

async function build(options: {
  brain?: (runScheduled: (claim: SweepClaim) => Promise<void>) => EventConsumer;
  run?: (claim: SweepClaim) => Promise<void>;
  wakePreflightDkk?: () => number | null;
}) {
  const app = Fastify();
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
  const store = createMemoryProactiveStore(OWNER);
  // A sweep that ends normally leaves its run row finished, as the brain does.
  const finishing = async (claim: SweepClaim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); };
  const runScheduled = vi.fn(options.run ?? finishing);
  const warn = vi.fn();
  registerProactive(app as never, {
    enabled: true, ownerObjectId: OWNER, store, now: () => SLOT_TIME, logger: { warn, info: vi.fn(), error: vi.fn() } as never,
    ...(options.brain ? { brain: () => options.brain!(runScheduled) } : {}),
    ...(options.wakePreflightDkk ? { piWakePreflightDkk: options.wakePreflightDkk } : {}),
  });
  await app.ready();
  return { app, store, runScheduled, warn };
}

const brainWith = (runScheduled: (claim: SweepClaim) => Promise<void>): EventConsumer => ({
  wake() {}, async start() {}, async tick() {}, runScheduled,
});

describe('proactive composition: the brain is the only scheduled path', () => {
  it('starts the 07:00 sweep through the brain and nothing else', async () => {
    const { app, store, runScheduled } = await build({ brain: brainWith });
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(1));
    expect(runScheduled.mock.calls[0]![0].run).toMatchObject({ slot: '2026-11-16T07:00', trigger: 'scheduled' });
    expect((await store.runs.latest())?.slot).toBe('2026-11-16T07:00');
    await app.close();
  });

  it('answers Check now through the brain', async () => {
    const { app, runScheduled } = await build({ brain: brainWith });
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect((await app.inject({ method: 'POST', url: '/proactive/runs' })).statusCode).toBe(202));
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(2));
    expect(runScheduled.mock.calls[1]![0].run).toMatchObject({ slot: null, trigger: 'manual' });
    await app.close();
  });

  it('claims no slot and refuses Check now when there is no brain to run it', async () => {
    const { app, store } = await build({});
    expect(await store.runs.latest()).toBeNull();
    const response = await app.inject({ method: 'POST', url: '/proactive/runs' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'not_available' });
    await app.close();
  });

  it('logs a sweep that throws with its stage and class, through the logger it was given', async () => {
    class RequestError extends Error {}
    const { app, store, warn } = await build({ brain: brainWith, run: async () => { throw new RequestError('private message'); } });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'run', errorClass: 'RequestError' }, 'proactive.failed'));
    await vi.waitFor(async () => expect(await store.runs.latest()).toMatchObject({ status: 'failed', reason: 'internal_error' }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    await app.close();
  });

  it('mounts /proactive/outreach under the PI brain path and reports live xDailyPosts cap, remaining, and pausedByCap', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
    const store = createMemoryProactiveStore(OWNER);
    let xCap = 200;
    const settingsStore = {
      read: async () => ({ 'global.x_daily_post_cap': xCap }),
      write: async () => undefined,
    };
    registerProactive(app as never, {
      enabled: true,
      ownerObjectId: OWNER,
      store,
      settingsStore: settingsStore as never,
      xDailyPosts: () => null,
      xReadsOnDay: async () => 37,
      now: () => SLOT_TIME,
      brain: () => brainWith(async (claim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); }),
    });
    await app.ready();
    try {
      const outreach = await app.inject({ method: 'GET', url: '/proactive/outreach' });
      expect(outreach.statusCode).toBe(200);
      expect(outreach.headers['cache-control']).toBe('private, no-store');
      expect(outreach.json()).toEqual({ outreach: [] });

      const status = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(status.statusCode).toBe(200);
      expect(status.json().xDailyPosts).toEqual({
        utcDay: '2026-11-16',
        received: 37,
        cap: 200,
        remaining: 163,
        resetPeriod: 'utc_day',
        pausedByCap: false,
      });

      // Lowering cap to 0 pauses reading without resetting today's persistent received count.
      xCap = 0;
      const paused = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(paused.json().xDailyPosts).toEqual({
        utcDay: '2026-11-16',
        received: 37,
        cap: 0,
        remaining: 0,
        resetPeriod: 'utc_day',
        pausedByCap: true,
      });
    } finally {
      await app.close();
    }
  });

  it('serves GET and PATCH /proactive/settings and /proactive/status from one X cap setting and one counter (#2611 R8)', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    app.decorate('nowEventHub', { publish: vi.fn() } as never);
    app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
    const store = createMemoryProactiveStore(OWNER);
    let stored = 100;
    const writes: unknown[] = [];
    let received = 40;
    registerProactive(app as never, {
      enabled: true,
      ownerObjectId: OWNER,
      store,
      settingsStore: {
        read: async () => ({ 'global.x_daily_post_cap': stored }),
        write: async (_patch: unknown, _a: unknown, _b: unknown, _c: unknown, internalWrites: { key: string; value: string; expected?: string | null }[] = []) => {
          writes.push(internalWrites);
          for (const write of internalWrites) {
            if (write.expected !== undefined && write.expected !== String(stored)) throw new InternalSettingConflict(write.key);
            stored = Number(write.value);
          }
        },
      } as never,
      xDailyPosts: () => ({ utcDay: '2026-11-16', received, cap: stored }),
      now: () => SLOT_TIME,
      brain: () => brainWith(async (claim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); }),
    });
    await app.ready();
    try {
      const viaSettings = async () => (await app.inject({ method: 'GET', url: '/proactive/settings' })).json();
      const viaStatus = async () => (await app.inject({ method: 'GET', url: '/proactive/status' })).json().xDailyPosts;
      expect(await viaSettings()).toMatchObject({ xDailyPostCap: 100, xDailyPosts: { received: 40, cap: 100, remaining: 60 } });
      expect(await viaStatus()).toMatchObject({ received: 40, cap: 100, remaining: 60 });

      const patched = await app.inject({ method: 'PATCH', url: '/proactive/settings', payload: { xDailyPostCap: 40, expectedXDailyPostCap: 100 } });
      expect(patched.statusCode).toBe(200);
      expect(writes).toEqual([[{ key: 'global.x_daily_post_cap', value: '40', expected: '100' }]]);
      // The same setting and the same counter now show on every endpoint, and the counter was not reset by the change.
      for (const view of [patched.json().xDailyPosts, (await viaSettings()).xDailyPosts, await viaStatus()]) {
        expect(view).toMatchObject({ received: 40, cap: 40, remaining: 0, pausedByCap: true });
      }
      received = 41;
      expect((await viaSettings()).xDailyPosts.received).toBe(41);
      expect((await viaStatus()).received).toBe(41);

      const stale = await app.inject({ method: 'PATCH', url: '/proactive/settings', payload: { xDailyPostCap: 0, expectedXDailyPostCap: 100 } });
      expect(stale.statusCode).toBe(409);
      expect(writes).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('lets only one of two competing X cap saves win, leaves usage alone and publishes once (#2611)', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    const publish = vi.fn();
    app.decorate('nowEventHub', { publish } as never);
    app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
    const store = createMemoryProactiveStore(OWNER);
    let stored: string | undefined; // The row is absent, so the cap is the default of 100.
    registerProactive(app as never, {
      enabled: true, ownerObjectId: OWNER, store,
      settingsStore: {
        read: async () => (stored === undefined ? {} : { 'global.x_daily_post_cap': stored }),
        write: async (_patch: unknown, _a: unknown, _b: unknown, _c: unknown, internalWrites: { key: string; value: string; expected?: string | null }[] = []) => {
          for (const write of internalWrites) {
            if (write.expected !== undefined && (write.expected ?? undefined) !== stored) throw new InternalSettingConflict(write.key);
            stored = write.value;
          }
        },
      } as never,
      xDailyPosts: () => ({ utcDay: '2026-11-16', received: 40, cap: Number(stored ?? 100) }),
      now: () => SLOT_TIME,
      brain: () => brainWith(async (claim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); }),
    });
    await app.ready();
    try {
      const save = (xDailyPostCap: number) => app.inject({
        method: 'PATCH', url: '/proactive/settings', payload: { xDailyPostCap, expectedXDailyPostCap: 100 },
      });
      const [first, second] = await Promise.all([save(0), save(60)]);
      expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
      const loser = first.statusCode === 409 ? first : second;
      const winner = first.statusCode === 200 ? first : second;
      const winningCap = Number(stored);
      expect(winner.json()).toMatchObject({ xDailyPostCap: winningCap, xDailyPosts: { received: 40, cap: winningCap } });
      expect(loser.json()).toEqual({ error: 'settings_changed', current: { xDailyPostCap: winningCap } });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith({ type: 'settings_changed' });
    } finally {
      await app.close();
    }
  });

  it('returns 503 pricing_unavailable instead of 409 budget_exhausted on POST /proactive/runs when active PI pricing is unverifiable', async () => {
    const { app, runScheduled } = await build({ brain: brainWith, wakePreflightDkk: () => null });
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(1));
    const response = await app.inject({ method: 'POST', url: '/proactive/runs' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'pricing_unavailable' });
    expect(runScheduled).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
