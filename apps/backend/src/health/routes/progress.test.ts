import Fastify from 'fastify';
import type sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventHub } from '../../core/event-hub.js';
import type { NowFeedUpdate } from '../../core/now.js';
import { createHealthProgress } from '../progress/service.js';
import { SleepTargetStore } from '../sleep-target.js';
import { progressRoutes } from './progress.js';
import { sleepTargetRoutes } from './sleep-target.js';

const owner = '00000000-0000-4000-8000-000000000001';

describe('health progress routes', () => {
  const app = Fastify();
  let now = '2026-03-28T23:30:00Z';
  let fail = false;
  let failGoals = false;
  const saved = {
    restingKcal: 2000, deficitKcal: 400, proteinGrams: null as number | null,
    dailySteps: null as number | null, gym: null as number | null, runs: null as number | null,
    sleepHours: null as number | null, coachHours: 7.5 as number | null,
  };
  const defaults = { ...saved };
  const reads: Record<string, unknown>[] = [];
  const goalReads: string[] = [];
  const pool = {
    request: () => {
      const inputs: Record<string, unknown> = {};
      const request = {
        input: (name: string, _type: unknown, value: unknown) => { inputs[name] = value; return request; },
        cancel: () => {},
        query: async (command: string) => {
          if (/coach_hours|dbo\.settings|daily\.training_targets/u.test(command)) goalReads.push(command);
          if (fail || failGoals && command.includes('daily.training_targets')) throw new Error('database detail');
          if (command.includes('AS coach_hours')) {
            if (command.startsWith('MERGE')) saved.sleepHours = JSON.parse(String(inputs.value)) as number;
            return { recordset: [{
              saved_hours: saved.sleepHours === null ? null : String(saved.sleepHours),
              saved_at: saved.sleepHours === null ? null : new Date('2026-03-02T09:00:00Z'),
              coach_hours: saved.coachHours, coach_at: saved.coachHours === null ? null : '2026-03-01T08:00:00Z',
            }] };
          }
          if (command.includes('dbo.settings')) {
            return { recordset: [saved.restingKcal, saved.deficitKcal, saved.proteinGrams].flatMap((value, index) =>
              value === null ? [] : [{ key: String(inputs[`key${index}`]), value: String(value), updated_at: null }]) };
          }
          if (command.includes('daily.training_targets')) {
            const row = { gym_sessions_per_week: saved.gym, run_sessions_per_week: saved.runs, daily_steps: saved.dailySteps, updated_at: null };
            return { recordset: [saved.gym, saved.runs, saved.dailySteps].every(value => value === null) ? [] : [row] };
          }
          reads.push(inputs);
          return { recordsets: [[], [], [], [], [], []] };
        },
      };
      return request;
    },
  } as unknown as sql.ConnectionPool;

  beforeAll(async () => {
    app.decorate('ownerObjectId', owner);
    app.decorate('nowEventHub', createEventHub<NowFeedUpdate>());
    app.addHook('onRequest', async request => {
      if (request.headers.authorization === 'owner') Object.assign(request, { principal: { objectId: owner } });
      if (request.headers.authorization === 'agent') Object.assign(request, { agentPrincipal: { kind: 'jarvis-agent' } });
    });
    await app.register(progressRoutes(createHealthProgress(pool, owner, () => now)));
    await app.register(sleepTargetRoutes(request => SleepTargetStore.forRequest(pool, request)));
  });
  afterAll(() => app.close());

  const get = (url: string, authorization = 'owner') => app.inject({ url, headers: { authorization } });
  const saveSleep = (payload: unknown, authorization = 'owner') =>
    app.inject({ method: 'PATCH', url: '/health/sleep-target', headers: { authorization }, payload: payload as object });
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
    saved.deficitKcal = 0;
    expect((await saveSleep({ sleepHours: 0 })).json()).toMatchObject({ targets: { sleepHours: 0 }, missing: [] });
    const response = await get('/health/progress?period=day');
    expect(response.json()).toMatchObject({ targets: { deficitKcal: 0, sleepHours: 0 } });
    Object.assign(saved, defaults);
  });

  it('follows each goal as Settings changes it and invents none when unset', async () => {
    Object.assign(saved, { restingKcal: 1850, deficitKcal: 650, proteinGrams: 165, dailySteps: 12_500, gym: 5, runs: 1 });
    const read = await saveSleep({ sleepHours: 6.75 });
    expect(read.json()).toMatchObject({ targets: { sleepHours: 6.75 }, missing: [], updatedAt: '2026-03-02T09:00:00.000Z' });
    expect((await get('/health/sleep-target')).json()).toMatchObject({ targets: { sleepHours: 6.75 } });
    expect((await get('/health/progress?period=week')).json().targets).toEqual({
      restingKcal: 1850, deficitKcal: 650, proteinGrams: 165, steps: 12_500, sleepHours: 6.75, gymSessionsPerWeek: 5, runsPerWeek: 1,
    });

    Object.assign(saved, { proteinGrams: 140, dailySteps: 9_000 });
    await saveSleep({ sleepHours: 8.25 });
    expect((await get('/health/progress?period=week')).json()).toMatchObject({
      targets: { proteinGrams: 140, steps: 9_000, sleepHours: 8.25 },
    });

    Object.assign(saved, {
      restingKcal: null, deficitKcal: null, proteinGrams: null, dailySteps: null, gym: null, runs: null, sleepHours: null, coachHours: null,
    });
    expect((await get('/health/progress?period=week')).json().targets).toEqual({
      restingKcal: null, deficitKcal: null, proteinGrams: null, steps: null, sleepHours: null, gymSessionsPerWeek: null, runsPerWeek: null,
    });
    expect((await get('/health/sleep-target')).json()).toMatchObject({ targets: { sleepHours: null }, missing: ['sleepHours'], updatedAt: null });
    Object.assign(saved, defaults);
  });

  it('saves a first sleep goal without a coach profile and keeps an older coach value untouched', async () => {
    saved.coachHours = null;
    const first = await saveSleep({ sleepHours: 7 });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ targets: { sleepHours: 7 }, missing: [] });
    expect((await get('/health/progress?period=day')).json().targets.sleepHours).toBe(7);

    Object.assign(saved, defaults);
    expect((await get('/health/sleep-target')).json()).toMatchObject({
      targets: { sleepHours: 7.5 }, updatedAt: '2026-03-01T08:00:00.000Z',
    });
    await saveSleep({ sleepHours: 6 });
    expect((await get('/health/progress?period=day')).json().targets.sleepHours).toBe(6);
    expect(saved.coachHours).toBe(7.5);
    Object.assign(saved, defaults);
  });

  it('accepts only an owner sleep goal within one day', async () => {
    for (const payload of [{}, { sleepHours: null }, { sleepHours: '7' }, { sleepHours: 25 }, { sleepHours: -1 }, { sleepHours: 7, extra: 1 }]) {
      expect((await saveSleep(payload)).statusCode).toBe(400);
    }
    expect((await saveSleep({ sleepHours: 7 }, 'agent')).statusCode).toBe(403);
    expect((await get('/health/sleep-target', 'none')).statusCode).toBe(403);
    expect(saved).toEqual(defaults);
  });

  it('serves the last seven completed days as the weekly assessment', async () => {
    now = '2026-10-25T22:30:00Z';
    const response = await get('/health/progress/weekly');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      current: { from: '2026-10-18', to: '2026-10-24' }, previous: { from: '2026-10-11', to: '2026-10-17' },
    });
  });

  it('never shows an unreadable goal as unset, while the week reads no goals at all', async () => {
    failGoals = true;
    const day = await get('/health/progress?period=day');
    expect(day.statusCode).toBe(503);
    expect(day.json()).toEqual({ error: 'Health progress is unavailable.' });
    goalReads.length = 0;
    expect((await get('/health/progress/weekly')).statusCode).toBe(200);
    expect(goalReads).toEqual([]);
    failGoals = false;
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

    for (const [response, error] of [
      [await get('/health/sleep-target'), 'The sleep goal is unavailable.'],
      [await saveSleep({ sleepHours: 9 }), 'The sleep goal could not be saved. Read it to check the current value before retrying.'],
    ] as const) {
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error });
    }
    expect(saved).toEqual(defaults);
  });
});
