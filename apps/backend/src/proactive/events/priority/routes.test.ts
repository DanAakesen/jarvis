import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerProactiveRoutes } from '../../routes.js';
import { createMemoryProactiveStore } from '../../store.js';
import { daysLeftInMonth, monthKey } from '../../time.js';
import { createMemoryOutreachStore } from '../outreach-store.js';
import { explainEvents } from './explain.js';
import { memoryQueue, NOW } from './priority.testkit.js';

const OWNER = '11111111-1111-4111-8111-111111111111';

// The first request loads the whole route graph, which is slow when many test files run at once.
vi.setConfig({ testTimeout: 30_000 });

async function build(caller: string = OWNER, xCap?: { cap: number; received: number | null }) {
  const app = Fastify();
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (request) => {
    (request as unknown as { principal: unknown }).principal = { objectId: caller };
  });
  const store = createMemoryProactiveStore(OWNER);
  const queue = memoryQueue();
  registerProactiveRoutes(app as never, {
    store, ownerObjectId: OWNER, todoWritesEnabled: false, alertsEnabled: true, pushEnabled: true,
    databaseAvailable: false, registerItemDetail: true, now: () => NOW, outreach: createMemoryOutreachStore(),
    explainEvents: (query) => explainEvents(queue, store.priorities, query, NOW),
    ...(xCap ? {
      xDailyPosts: async () => ({ utcDay: '2026-05-04', received: xCap.received, cap: xCap.cap }),
      writeXDailyPostCap: async (cap: number, expected: number) => {
        if (xCap.cap !== expected) return { ok: false as const, current: xCap.cap };
        const changed = cap !== xCap.cap;
        xCap.cap = cap;
        return { ok: true as const, changed };
      },
    } : {}),
  });
  await app.ready();
  return { app, store, queue };
}

const patch = (app: Awaited<ReturnType<typeof build>>['app'], payload: unknown) =>
  app.inject({ method: 'PATCH', url: '/proactive/settings', payload: payload as Record<string, unknown> });

describe('priorities policy over the settings API', () => {
  it('surfaces unresolved effects to the owner without retrying or claiming delivery', async () => {
    const { app, queue } = await build();
    const input = { source: 'calendar', kind: 'calendar.changed', dedupeKey: 'one', summary: 'Private meeting', occurredAt: NOW };
    const { id } = await queue.enqueue(input, NOW);
    await queue.settle([{ id, outcome: 'legacy effect needs reconciliation', reopenable: false }], NOW);
    await queue.enqueue({ ...input, dedupeKey: 'two' }, new Date(+NOW + 1));
    const url = '/proactive/events/explain?reconciliation=required&limit=1';
    const result = await app.inject({ method: 'GET', url });
    expect(result.json().events).toMatchObject([{ id, deliveryConfirmed: false, why: expect.stringContaining('Check the original record') }]);
    expect(result.body).not.toContain(input.summary);
    expect((await queue.enqueue(input, NOW)).inserted).toBe(false);
    await app.close();
    const outsider = await build('99999999-9999-4999-8999-999999999999');
    expect((await outsider.app.inject({ method: 'GET', url })).statusCode).toBe(403);
    await outsider.app.close();
  });

  it('rejects retired writes, including mixed patches, with no partial changes', async () => {
    const { app, store } = await build();
    const before = await store.settings.read();
    const eventPriority = { text: 'LEGACY_ONLY never surface travel.', expectedVersion: 1 };
    for (const body of [
      { eventPriority }, { eventPriority, paused: !before.paused }, { eventPriority: { floorScore: 30 } },
      { eventPriority, xDailyPostCap: 0, expectedXDailyPostCap: 100 },
    ]) {
      const result = await patch(app, body);
      expect(result.statusCode).toBe(400);
      expect(result.json()).toEqual({ error: 'invalid_request' });
    }
    expect(await store.settings.read()).toEqual(before);
    await app.close();

    const stranger = await build('99999999-9999-4999-8999-999999999999');
    expect((await patch(stranger.app, { eventPriority: { floorScore: 20 } })).statusCode).toBe(403);
    expect((await stranger.app.inject({ method: 'GET', url: '/proactive/events/explain' })).statusCode).toBe(403);
    await stranger.app.close();
  });

  it('serves private no-store headers, supports repositoryEvents and revision conflicts, and never exposes raw scoring weights (Item 5)', async () => {
    const { app } = await build();
    const initial = await app.inject({ method: 'GET', url: '/proactive/settings' });
    expect(initial.statusCode).toBe(200);
    expect(initial.headers['cache-control']).toBe('private, no-store');
    const body = initial.json();
    expect(body).toHaveProperty('repositoryEvents');
    expect(body).not.toHaveProperty('eventPriority');
    expect(body).not.toHaveProperty('scoringWeights');

    const updated = await patch(app, {
      repositoryEvents: true,
      expectedRevision: body.revision,
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.headers['cache-control']).toBe('private, no-store');
    expect(updated.json().repositoryEvents).toBe(true);
    expect(updated.json()).not.toHaveProperty('eventPriority');
    expect(updated.json().revision).not.toBe(body.revision);

    const staleRevision = await patch(app, {
      repositoryEvents: false,
      expectedRevision: body.revision,
    });
    expect(staleRevision.statusCode).toBe(409);
    expect(staleRevision.json()).toEqual({ error: 'settings_changed' });
    await app.close();
  });
});

describe('the daily X post cap in the settings answers', () => {
  it('reads and writes the shared cap with usage and reset, pauses at zero without clearing the count, and refuses a stale or invalid save', async () => {
    const cap = { cap: 100, received: 40 };
    const { app } = await build(OWNER, cap);
    const read = (await app.inject({ method: 'GET', url: '/proactive/settings' })).json();
    expect(read).toMatchObject({
      xDailyPostCap: 100,
      xDailyPostCapBounds: { minimum: 0, maximum: 1000, resetPeriod: 'utc_day' },
      xDailyPosts: { received: 40, cap: 100, remaining: 60, resetPeriod: 'utc_day', pausedByCap: false },
      guidance: '',
    });

    const lowered = await patch(app, { xDailyPostCap: 25, expectedXDailyPostCap: 100 });
    expect(lowered.statusCode).toBe(200);
    expect(lowered.json()).toMatchObject({ xDailyPostCap: 25, xDailyPosts: { received: 40, remaining: 0, pausedByCap: true } });
    expect(cap.cap).toBe(25);

    const stale = await patch(app, { xDailyPostCap: 0, expectedXDailyPostCap: 100 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'settings_changed', current: { xDailyPostCap: 25 } });
    expect(cap.cap).toBe(25);

    const paused = await patch(app, { xDailyPostCap: 0, expectedXDailyPostCap: 25 });
    expect(paused.json()).toMatchObject({ xDailyPostCap: 0, xDailyPosts: { received: 40, pausedByCap: true } });

    for (const bad of [
      { xDailyPostCap: 1001, expectedXDailyPostCap: 0 }, { xDailyPostCap: 1.5, expectedXDailyPostCap: 0 },
      { xDailyPostCap: 10 }, { xDailyPostCap: 10, expectedXDailyPostCap: 0, paused: true },
    ]) expect((await patch(app, bad)).statusCode).toBe(400);
    expect(cap.cap).toBe(0);
    await app.close();
  });
});

describe('scoring spend in the status', () => {
  it('reports the scoring part of the month separately from the total, and the spend of today against the daily allowance', async () => {
    const { app, store } = await build();
    const month = monthKey(NOW);
    const call = { runId: 'run-a', month, inputTokens: 1000, outputTokens: 100, createdAt: NOW };
    await store.spend.record({ ...call, estimatedDkk: 0.4, kind: 'scoring' });
    await store.spend.record({ ...call, runId: 'run-b', estimatedDkk: 1.1 });
    const { budget } = (await app.inject({ method: 'GET', url: '/proactive/status' })).json();
    expect(budget.estimatedSpendDkk).toBeCloseTo(1.5);
    expect(budget.scoringSpendDkk).toBeCloseTo(0.4);
    // Both calls fall on today, so they are today's spend; nothing was spent before today, so the allowance is the cap shared
    // over the days left in the month.
    expect(budget.todayDkk).toBeCloseTo(1.5);
    expect(budget.dailyAllowanceDkk).toBeCloseTo(budget.monthlyLimitDkk / daysLeftInMonth(NOW), 4);
    await app.close();
  });
});

