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

async function build(caller: string = OWNER) {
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
  });
  await app.ready();
  return { app, store, queue };
}

const patch = (app: Awaited<ReturnType<typeof build>>['app'], payload: unknown) =>
  app.inject({ method: 'PATCH', url: '/proactive/settings', payload: payload as Record<string, unknown> });

describe('priorities policy over the settings API', () => {
  it('versions every edit, keeps the old version readable, refuses a stale save, and answers 403 for anyone but the owner', async () => {
    const { app, store } = await build();
    const saved = await patch(app, { eventPriority: { text: 'Only deployments matter. Everything else matters little.', expectedVersion: 1 } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().eventPriority).toMatchObject({ version: 2, text: 'Only deployments matter. Everything else matters little.' });
    const stale = await patch(app, { eventPriority: { floorScore: 20, expectedVersion: 1 } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'priority_policy_changed' });
    expect((await store.priorities.at(1))?.text).toContain('What matters to the owner');

    const numbers = await patch(app, { eventPriority: { floorScore: 30, halfLifeMinutes: 60, expectedVersion: 2 } });
    expect(numbers.json().eventPriority).toMatchObject({ version: 3, floorScore: 30, halfLifeMinutes: 60, targetMinutes: 120 });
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
    expect(body).toHaveProperty('eventPriority.text');
    expect(body).not.toHaveProperty('scoringWeights');
    expect(body.eventPriority).not.toHaveProperty('weights');

    const updated = await patch(app, {
      repositoryEvents: true,
      expectedRevision: body.revision,
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.headers['cache-control']).toBe('private, no-store');
    expect(updated.json().repositoryEvents).toBe(true);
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

