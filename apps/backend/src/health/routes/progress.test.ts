import Fastify from 'fastify';
import type sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHealthProgress } from '../progress/service.js';
import { progressRoutes } from './progress.js';

const owner = '00000000-0000-4000-8000-000000000001';

describe('health progress routes', () => {
  const app = Fastify();
  let now = '2026-03-28T23:30:00Z';
  let fail = false;
  let goals = { deficitKcal: '400', sleepHours: 7.5 };
  const reads: Record<string, unknown>[] = [];
  const pool = {
    request: () => {
      const inputs: Record<string, unknown> = {};
      const request = {
        input: (name: string, _type: unknown, value: unknown) => { inputs[name] = value; return request; },
        cancel: () => {},
        query: async (command: string) => {
          if (fail) throw new Error('database detail');
          if (command.includes('dbo.settings')) {
            return { recordset: [['restingKcal', '2000'], ['deficitKcal', goals.deficitKcal]].map(([field, value]) =>
              ({ key: String(inputs[`key${['restingKcal', 'deficitKcal'].indexOf(field!)}`]), value, updated_at: null })) };
          }
          if (command.includes('daily.training_targets')) return { recordset: [] };
          reads.push(inputs);
          return { recordsets: [[], [], [], [], [], [], [{ sleep_target_hours: goals.sleepHours }]] };
        },
      };
      return request;
    },
  } as unknown as sql.ConnectionPool;

  beforeAll(async () => {
    app.decorate('ownerObjectId', owner);
    app.addHook('onRequest', async request => {
      if (request.headers.authorization === 'owner') Object.assign(request, { principal: { objectId: owner } });
      if (request.headers.authorization === 'agent') Object.assign(request, { agentPrincipal: { kind: 'jarvis-agent' } });
    });
    await app.register(progressRoutes(createHealthProgress(pool, owner, () => now)));
  });
  afterAll(() => app.close());

  const get = (url: string, authorization = 'owner') => app.inject({ url, headers: { authorization } });
  const day = (value: unknown) => (value as Date).toISOString().slice(0, 10);

  it('reads both periods in one batch for the Copenhagen date', async () => {
    reads.length = 0;
    const response = await get('/health/progress?period=week');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    // 23:30 UTC on 28 March is already 29 March in Copenhagen, the day clocks move forward.
    expect(response.json()).toMatchObject({
      today: '2026-03-29', date: '2026-03-29', current: { from: '2026-03-23', to: '2026-03-29', days: 7 },
      targets: { restingKcal: 2000, sleepHours: 7.5, steps: null },
    });
    expect(reads).toHaveLength(1);
    expect([day(reads[0]!.from), day(reads[0]!.to), day(reads[0]!.today)]).toEqual(['2026-03-16', '2026-03-29', '2026-03-29']);
    expect(reads[0]!.owner).toBe(owner);
  });

  it('keeps a goal of zero instead of treating it as unset', async () => {
    goals = { deficitKcal: '0', sleepHours: 0 };
    const response = await get('/health/progress?period=day');
    expect(response.json()).toMatchObject({ targets: { deficitKcal: 0, sleepHours: 0 } });
    goals = { deficitKcal: '400', sleepHours: 7.5 };
  });

  it('serves the last seven completed days as the weekly assessment', async () => {
    now = '2026-10-25T22:30:00Z';
    const response = await get('/health/progress/weekly');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      current: { from: '2026-10-18', to: '2026-10-24' }, previous: { from: '2026-10-11', to: '2026-10-17' },
    });
  });

  it('refuses agents, anonymous callers, bad input and hides failures', async () => {
    expect((await get('/health/progress?period=day', 'agent')).statusCode).toBe(403);
    expect((await get('/health/progress/weekly', 'none')).statusCode).toBe(403);
    for (const query of ['', '?period=year', '?period=day&date=2026-10-26', '?period=day&date=2026-02-30', '?period=day&owner=other']) {
      expect((await get(`/health/progress${query}`)).statusCode).toBe(400);
    }
    fail = true;
    const failed = await get('/health/progress?period=30d');
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: 'Health progress is unavailable.' });
  });
});
