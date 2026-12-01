import Fastify from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mealLogRoutes, type ReadMealLog } from './meal-log.js';

const app = Fastify();
const read = vi.fn<ReadMealLog>(async () => ({ items: [], next: null }));
beforeAll(async () => {
  app.decorate('ownerObjectId', 'owner');
  app.addHook('onRequest', async request => { Object.assign(request, { principal: { objectId: 'owner' } }); });
  await app.register(mealLogRoutes(read));
});
afterAll(() => app.close());

it('uses an unbounded date range for All and retains the selected day while paging', async () => {
  const all = await app.inject('/health/meals');
  expect(all.statusCode).toBe(200);
  expect(all.headers['cache-control']).toBe('no-store');
  expect(read.mock.lastCall?.[1]).toEqual({});
  const query = { startDate: '2026-12-01', endDate: '2026-12-01', beforeAt: '2026-12-01T00:10:00+01:00', beforeId: 'manual:9' };
  expect((await app.inject('/health/meals?' + new URLSearchParams(query))).statusCode).toBe(200);
  expect(read.mock.lastCall?.[1]).toEqual(query);
});

it.each(['startDate=2026-12-01', 'startDate=2026-02-30&endDate=2026-03-02', 'beforeId=manual:9'])(
  'rejects incomplete or invalid ranges and cursors (%s)', async query => {
    expect((await app.inject('/health/meals?' + query)).statusCode).toBe(400);
  }
);
