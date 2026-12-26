import { healthQuerySources } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import type sql from 'mssql';
import { describe, expect, it, vi } from 'vitest';
import { createOwnerInteractionService } from '../../core/owner-interactions.js';
import { HealthReadModel } from '../health/read-model.js';
import { buildProgress, type ProgressRows } from '../progress/model.js';
import { createHealthProgress } from '../progress/service.js';
import { HealthQueryService, type HealthData } from '../query.js';
import { healthQueryTool } from './query.js';
import { healthShowTool } from './show.js';
import { healthSourceTools } from './source-tools.js';

const owner = '11111111-1111-4111-8111-111111111111';
const signal = () => new AbortController().signal;

// Only the driver is faked, so the real Health read model builds its query and maps the columns.
const db = vi.hoisted(() => ({ metrics: [] as Record<string, unknown>[], statements: [] as string[] }));
vi.mock('mssql', async importOriginal => {
  const actual = await importOriginal<typeof import('mssql')>();
  class Request {
    private readonly inputs: Record<string, unknown> = {};
    input(name: string, _type: unknown, value: unknown) { this.inputs[name] = value; return this; }
    cancel() {}
    async query(statement: string) {
      if (!statement.includes('daily.[health_daily_metrics]')) return { recordset: [] };
      db.statements.push(statement);
      const { afterDate, afterKey, limit } = this.inputs as { afterDate: Date | null; afterKey: string | null; limit: number };
      const order = (date: Date, name: unknown) => `${date.toISOString()} ${String(name)}`;
      const after = afterDate ? order(afterDate, afterKey) : '';
      return { recordset: db.metrics.map(row => ({ row, key: order(row.metric_date as Date, row.metric_name) }))
        .filter(item => item.key > after).sort((a, b) => a.key.localeCompare(b.key)).slice(0, limit).map(item => item.row) };
    }
  }
  class Transaction { async begin() {} async commit() {} async rollback() {} }
  return { ...actual, default: { ...actual.default, Request, Transaction } };
});

function setup() {
  const nutrition = {
    preferences: vi.fn(async () => []),
    feedback: vi.fn(async (_key: string, preference: string | null) => ({ preference, revision: 1 })),
  };
  const tools = healthSourceTools({} as HealthData, () => nutrition as never, (() => ({})) as never, () => Date.parse('2026-11-21T12:00:00Z'));
  const request = {
    agentPrincipal: { kind: 'jarvis-agent' },
    server: { ownerObjectId: owner, ownerInteractions: { runRequested: async (_kind: string, _summary: string, run: () => Promise<unknown>) => run() } },
  } as unknown as FastifyRequest;
  const preference = (mealKey: string, value: string | null) => tools.find((tool) => tool.name === 'health_nutrition_history')!
    .execute({ operation: 'set_meal_preference', mealKey, preference: value }, request, signal());
  return { nutrition, preference };
}

describe('set_meal_preference', () => {
  it('stores a favorite: key under the bare favourite id that suggestions and health_saved_food read', async () => {
    const { nutrition, preference } = setup();
    const result = await preference('favorite:fav-1', 'dislike');
    expect(nutrition.preferences).toHaveBeenCalledWith(['fav-1'], expect.any(AbortSignal));
    expect(nutrition.feedback).toHaveBeenCalledWith('fav-1', 'dislike', expect.any(AbortSignal), 0n);
    expect(result).toMatchObject({ status: 'committed', mealKey: 'favorite:fav-1', preference: 'dislike' });
  });

  it('keeps a meal: key as given', async () => {
    const { nutrition, preference } = setup();
    await preference('meal:oatmeal', 'like');
    expect(nutrition.feedback).toHaveBeenCalledWith('meal:oatmeal', 'like', expect.any(AbortSignal), 0n);
  });
});

describe('coach goals come from Settings', () => {
  function coachSetup() {
    const saved = { dailySteps: null as number | null, sleepHours: null as number | null };
    const profile = { displayName: 'Synthetic', stepsTarget: 11_000, sleepTargetHours: 7.25, deficitRate: 0.2, proteinPerKg: 1.8, revision: '1' };
    const coach = {
      profile: vi.fn(async () => ({ status: 'available' as const, profile })),
      recovery: vi.fn(async () => []),
      updateProfile: vi.fn(),
    };
    const training = {
      read: vi.fn(async () => ({ targets: { gymSessionsPerWeek: 5, runSessionsPerWeek: null, dailySteps: saved.dailySteps }, updatedAt: null })),
      write: vi.fn(async (patch: { dailySteps?: number }) => { Object.assign(saved, patch); }),
    };
    const sleep = {
      read: vi.fn(async () => ({ sleepHours: saved.sleepHours, updatedAt: null })),
      write: vi.fn(async (sleepHours: number) => { saved.sleepHours = sleepHours; }),
    };
    const food = { read: vi.fn(async () => ({ targets: { restingKcal: 1900, deficitKcal: 500, proteinGrams: 160 }, updatedAt: null })) };
    const data = {
      health: () => ({
        history: async () => ({ items: [], next: null, truncated: false }),
        sync: async () => ({ feeds: [], heartbeat: null, inbox: null }),
      }),
      trainingTargets: () => training,
      sleepTarget: () => sleep,
    } as unknown as HealthData;
    const tool = healthSourceTools(data, () => ({ days: async () => ({ rows: [] }) }) as never, () => coach as never, Date.now,
      () => food as never).find((entry) => entry.name === 'health_coach_status')!;
    // The real interaction service: its store is empty, so any approval step would fail the call.
    const interactions = createOwnerInteractionService({ ownerObjectId: owner, store: {} as never });
    const request = {
      agentPrincipal: { kind: 'jarvis-agent' },
      server: { ownerObjectId: owner, ownerInteractions: interactions },
    } as unknown as FastifyRequest;
    const call = (input: Record<string, unknown>) => tool.execute(input, request, signal());
    const update = (patch: Record<string, unknown>) => call({ operation: 'update_coach_profile', patch });
    return { saved, coach, training, sleep, food, call, update };
  }

  it('shows Settings goals instead of the profile copies, unset staying null', async () => {
    const { call } = coachSetup();
    const result = await call({ operation: 'get_coach_profile' }) as { profile: Record<string, unknown> };
    expect(result.profile).toEqual({ displayName: 'Synthetic', revision: '1' });
    expect(result).toMatchObject({ settingsGoals: {
      restingKcal: 1900, deficitKcal: 500, proteinGrams: 160, steps: null, sleepHours: null, gymSessionsPerWeek: 5, runsPerWeek: null,
    } });
  });

  it('saves a goal changed in Chat to Settings and leaves the profile alone', async () => {
    const { saved, coach, call } = coachSetup();
    const result = await call({ operation: 'update_coach_profile', patch: { stepsTarget: 12_000, sleepTargetHours: 0 } });
    expect(result).toMatchObject({ status: 'committed', settingsGoals: { steps: 12_000, sleepHours: 0 } });
    expect(saved).toEqual({ dailySteps: 12_000, sleepHours: 0 });
    expect(coach.updateProfile).not.toHaveBeenCalled();
  });

  it('changes nothing for a nutrition goal or a goal mixed with profile fields', async () => {
    const { saved, coach, call } = coachSetup();
    await expect(call({ operation: 'update_coach_profile', patch: { proteinPerKg: 2 } })).rejects.toThrow(/health_nutrition_targets/u);
    await expect(call({ operation: 'update_coach_profile', patch: { stepsTarget: 9_000, displayName: 'Other' } })).rejects.toThrow(/separately/u);
    expect(saved).toEqual({ dailySteps: null, sleepHours: null });
    expect(coach.updateProfile).not.toHaveBeenCalled();
  });

  it('checks every goal before the first write', async () => {
    const { training, sleep, update } = coachSetup();
    for (const patch of [
      { stepsTarget: 9_000, sleepTargetHours: '8' }, { sleepTargetHours: '8' }, { sleepTargetHours: 25 },
      { stepsTarget: '9000', sleepTargetHours: 8 }, { gymTargetWeekly: 30, sleepTargetHours: 8 },
    ]) await expect(update(patch)).rejects.toMatchObject({ name: 'ToolRefusal' });
    expect(training.write).not.toHaveBeenCalled();
    expect(sleep.write).not.toHaveBeenCalled();
    await expect(update({ sleepTargetHours: 7.5 })).resolves.toMatchObject({ settingsGoals: { sleepHours: 7.5 } });
  });

  it('lists a goal that cannot be read as unavailable and keeps the others', async () => {
    const { sleep, call } = coachSetup();
    sleep.read.mockRejectedValue(new Error('synthetic'));
    for (const operation of ['get_coach_profile', 'get_coach_status']) {
      const result = await call({ operation }) as { settingsGoals: Record<string, unknown> };
      expect(result.settingsGoals).toMatchObject({ steps: null, proteinGrams: 160, unavailable: ['sleepHours'] });
      expect(result.settingsGoals).not.toHaveProperty('sleepHours');
    }
  });

  it('uses one training revision per status and reads the next revision on the next request', async () => {
    const { training, saved, call } = coachSetup();
    for (const steps of [null, 0, 9_000]) {
      saved.dailySteps = steps;
      await expect(call({ operation: 'get_coach_status' })).resolves.toMatchObject({
        health: { targets: { targets: { dailySteps: steps } } },
        settingsGoals: { steps },
      });
    }
    expect(training.read).toHaveBeenCalledTimes(3);
  });

  it('still checks Settings if the summary could not read training targets', async () => {
    const { training, call } = coachSetup();
    training.read.mockRejectedValueOnce(new Error('synthetic'));
    await expect(call({ operation: 'get_coach_status' })).resolves.toMatchObject({
      health: { targets: { status: 'unavailable' } },
      settingsGoals: { gymSessionsPerWeek: 5 },
    });
    expect(training.read).toHaveBeenCalledTimes(2);
  });

  it('keeps Status when the training goals cannot be read', async () => {
    const { training, call } = coachSetup();
    training.read.mockRejectedValue(new Error('synthetic'));
    await expect(call({ operation: 'get_coach_status' })).resolves.toMatchObject({
      health: { targets: { status: 'unavailable' } },
      settingsGoals: { proteinGrams: 160, sleepHours: null, unavailable: ['steps', 'gymSessionsPerWeek', 'runsPerWeek'] },
    });
  });

  it('reports a save as committed when reading the goals afterwards fails', async () => {
    const { saved, training, sleep, food, update } = coachSetup();
    for (const store of [training, sleep, food]) store.read.mockRejectedValue(new Error('synthetic'));
    const result = await update({ stepsTarget: 9_000, sleepTargetHours: 8 }) as { settingsGoals: { unavailable: string[] } };
    expect(result).toMatchObject({ status: 'committed' });
    expect(result.settingsGoals.unavailable).toHaveLength(7);
    expect(saved).toEqual({ dailySteps: 9_000, sleepHours: 8 });
  });

  it('says what is confirmed and what is unknown when a write fails', async () => {
    const { training, sleep, update } = coachSetup();
    sleep.write.mockRejectedValue(new Error('synthetic'));
    await expect(update({ stepsTarget: 9_000, sleepTargetHours: 8 })).rejects.toMatchObject({
      outcomeUnknown: true,
      message: 'Confirmed saved: daily steps 9000. Unknown whether saved: sleep hours 8. Read the Settings goals before retrying.',
    });
    await expect(update({ sleepTargetHours: 0 })).rejects.toMatchObject({
      outcomeUnknown: true, message: 'Unknown whether saved: sleep hours 0. Read the Settings goals before retrying.',
    });
    sleep.write.mockClear();
    training.write.mockRejectedValue(new Error('synthetic'));
    await expect(update({ stepsTarget: 9_000, sleepTargetHours: 8 })).rejects.toMatchObject({
      outcomeUnknown: true,
      message: 'Unknown whether saved: daily steps 9000. Not saved, not attempted: sleep hours 8. Read the Settings goals before retrying.',
    });
    expect(sleep.write).not.toHaveBeenCalled();
  });
});

describe('Chat totals match the Health pages', () => {
  const targets = { restingKcal: 1900, deficitKcal: 500, proteinGrams: 160, steps: null, sleepHours: null, gymSessionsPerWeek: 5, runsPerWeek: 2 };
  const none: ProgressRows = { metrics: [], sleep: [], meals: [], workouts: [], entries: [], lifts: [] };
  const request = { agentPrincipal: { kind: 'jarvis-agent' }, server: { ownerObjectId: owner } } as unknown as FastifyRequest;
  const progressAt = (today: string, rows: ProgressRows, period: 'day' | 'week' | '7d', date = today) =>
    buildProgress({ period, date, today, now: `${today}T12:00:00Z`, targets, rows });

  const workout = (id: string, day: string, type: string, activity: string) => ({
    id, workout_type: type, activity_identifier: activity, day, start_at: `${day}T06:00:00Z`, end_at: `${day}T07:00:00Z`,
    duration_seconds: 3_600, active_energy_value: 400, active_energy_unit: 'kcal',
  });
  const training: ProgressRows = {
    ...none,
    workouts: [
      workout('w-gym', '2026-11-16', 'traditional_strength_training', '50'),
      workout('w-walk', '2026-11-17', 'walking', '52'),
      workout('w-run', '2026-11-22', 'running', '37'),
    ],
    // Muscle logs never add a session: the Monday log names that workout's muscles, Wednesday's has no workout.
    entries: ['2026-11-16T06:30:00Z', '2026-11-18T17:00:00Z'].map(started_at => ({ id: `logged-${started_at.slice(8, 10)}`,
      session_type: 'chest_triceps_core', title: null, started_at, day: started_at.slice(0, 10), duration_minutes: 60,
      muscle_groups_csv: 'Chest' })),
  };
  const summary = (today: string, progress: unknown, abort = signal(), stored = training) => {
    const health = {
      history: vi.fn(async (kind: string, query: { startDate: string; endDate: string }) => ({
        items: kind === 'workouts' ? stored.workouts.filter(row => row.day >= query.startDate && row.day <= query.endDate) : [],
        truncated: false, next: null,
      })),
      sync: vi.fn(async () => ({ feeds: [], heartbeat: null, inbox: null })),
    };
    return healthSourceTools({ health: () => health, progress } as unknown as HealthData, () => ({}) as never,
      (() => ({})) as never, () => Date.parse(`${today}T12:00:00Z`))
      .find((tool) => tool.name === 'health_summary')!
      .execute({ operation: 'get_health_summary' }, request, abort) as Promise<{
        status: string; thisWeek: Record<string, unknown>; rolling7: { workouts: unknown[] } & Record<string, unknown>;
      }>;
  };
  const reader = (today: string, stored = training) => ({
    readWithReadableGoals: async (query: { period: '7d'; date: string }) => progressAt(today, stored, query.period, query.date),
  });
  const counts = (allSessions: number | null, gymSessions: number | null, runs: number | null, otherSessions: number | null) =>
    ({ allSessions, gymSessions, runs, otherSessions, workoutCount: gymSessions === null || runs === null ? null : gymSessions + runs });

  it('reads only the owner-bound progress batch for sessions, even when the Copenhagen date changes', async () => {
    const reads: Record<string, unknown>[] = [];
    const pool = { request: () => {
      const inputs: Record<string, unknown> = {};
      return {
        input(name: string, _type: unknown, value: unknown) { inputs[name] = value; return this; },
        cancel() {},
        async query() {
          reads.push(inputs);
          return { recordsets: [[], [], [], [], [], []] };
        },
      };
    } } as unknown as sql.ConnectionPool;
    let at = '2026-03-28T22:59:00Z';
    const progress = createHealthProgress(pool, owner, () => at);
    for (const [today, from] of [['2026-03-28', '2026-03-15'], ['2026-03-29', '2026-03-16']] as const) {
      expect((await summary(today, progress)).rolling7).toMatchObject(counts(0, 0, 0, 0));
      expect(reads.splice(0)).toEqual([expect.objectContaining({ owner, from: new Date(from), to: new Date(today) })]);
      at = '2026-03-28T23:01:00Z';
    }
  });

  it('counts every session this week and over seven days, keeping gym and runs apart from other activities', async () => {
    const sunday = await summary('2026-11-22', reader('2026-11-22'));
    const muscleDays = [
      { date: '2026-11-16', muscleGroups: ['Chest'], appleWorkoutIds: ['w-gym'] },
      { date: '2026-11-18', muscleGroups: ['Chest'], appleWorkoutIds: [] },
    ];
    expect(sunday.thisWeek).toEqual({ startDate: '2026-11-16', endDate: '2026-11-22', ...counts(3, 1, 1, 1),
      sessions: expect.any(Array), muscleDays });
    expect(progressAt('2026-11-22', training, 'week').training.current).toMatchObject({ gymSessions: 1, runs: 1, otherSessions: 1 });
    expect(sunday.rolling7).toMatchObject(counts(3, 1, 1, 1));
    expect(sunday.rolling7.workouts).toHaveLength(3);
    expect(sunday.rolling7.workoutsScope).toBe('synced_apple_health_only');
    // The same sessions as the Health page: only Apple Health rows, with the logged muscles on the gym workout.
    for (const block of [sunday.thisWeek, sunday.rolling7]) {
      expect(block.sessions).toEqual(progressAt('2026-11-22', training, '7d').training.current.sessions);
      expect((block.sessions as { date: string; category: string; source: string }[])
        .map(session => [session.date, session.category, session.source]).sort()).toEqual([
        ['2026-11-16', 'gym', 'apple_health'], ['2026-11-17', 'other', 'apple_health'], ['2026-11-22', 'run', 'apple_health'],
      ]);
    }

    const monday = await summary('2026-11-23', reader('2026-11-23'));
    expect(monday.thisWeek).toEqual({ startDate: '2026-11-23', endDate: '2026-11-23', ...counts(0, 0, 0, 0), sessions: [], muscleDays: [] });
    expect(monday.rolling7).toMatchObject({ startDate: '2026-11-17', ...counts(2, 0, 1, 1), muscleDays: [muscleDays[1]] });
    expect(monday.rolling7.sessions).toHaveLength(2);

    // A day with only a muscle log is not empty.
    const logged = await summary('2026-11-18', reader('2026-11-18'));
    expect(logged.status).toBe('available');
  });

  it('shows a cycling-only week as workouts that count towards neither goal', async () => {
    const cycling = { ...none, workouts: ['2026-11-17', '2026-11-19'].map(day => workout(`w-${day}`, day, 'cycling', '13')) };
    const result = await summary('2026-11-22', reader('2026-11-22', cycling), signal(), cycling);
    expect(result.thisWeek).toMatchObject(counts(2, 0, 0, 2));
    expect(result.rolling7).toMatchObject(counts(2, 0, 0, 2));
    expect(result.thisWeek.sessions).toMatchObject([
      { category: 'other', source: 'apple_health' }, { category: 'other', source: 'apple_health' },
    ]);
  });

  it('separates no recorded sessions from counts that cannot be read, and keeps cancellation', async () => {
    const empty = await summary('2026-11-22', reader('2026-11-22', none), signal(), none);
    expect(empty).toMatchObject({ status: 'empty', thisWeek: { ...counts(0, 0, 0, 0), sessions: [] } });

    const failing = { readWithReadableGoals: async () => { throw new Error('synthetic'); } };
    for (const progress of [failing, undefined]) {
      const result = await summary('2026-11-22', progress);
      expect(result.thisWeek).toMatchObject({ ...counts(null, null, null, null), sessions: null });
      expect(result.rolling7).toMatchObject({ ...counts(null, null, null, null), sessions: null });
      expect(result.rolling7.workouts).toHaveLength(3);
    }

    const controller = new AbortController();
    const aborting = { readWithReadableGoals: async () => { controller.abort(new Error('synthetic abort')); throw new Error('synthetic'); } };
    await expect(summary('2026-11-22', aborting, controller.signal)).rejects.toThrow('synthetic abort');
  });

  it('uses the progress energy rule across every metric page, so a partial iPhone day stays unknown', async () => {
    const reading = (date: string, name: string, value: number, ingestion: string, merged = false) =>
      ({ metric_name: name, metric_date: date, unit: 'kcal', value, ingestion_id: ingestion, merged: merged ? 'true' : null });
    const metrics = [
      reading('2026-10-01', 'active_energy', 90, 'ios-old'),
      reading('2026-10-01', 'resting_energy', 120, 'ios-old'),
      reading('2026-11-19', 'active_energy', 500, 'ios-new', true),
      reading('2026-11-19', 'resting_energy', 1_800, 'ios-new', true),
      reading('2026-11-20', 'active_energy', 450, 'export-1'),
      reading('2026-11-20', 'resting_energy', 300, 'ios-old'),
    ];
    // A full first page of other metrics on the first day pushes its resting row and every later day to page two.
    const filler = Array.from({ length: 500 }, (_, index) => reading('2026-10-01', `filler_${index}`, 1, 'export-1'));
    db.statements.length = 0;
    db.metrics = [...filler, ...metrics].map(({ merged, metric_date, ...row }) =>
      ({ ...row, metric_date: new Date(metric_date), updated_at: new Date(`${metric_date}T23:00:00Z`), read_merged_daily_total: merged }));
    const health = HealthReadModel.forOwner({} as sql.ConnectionPool, owner);
    const meals = ['2026-10-01', '2026-11-19', '2026-11-20'].map(meal_date => ({ meal_date, energy_kcal: 2_000, unknown_nutrients: [] }));
    const tool = healthSourceTools({ health: () => health } as unknown as HealthData,
      () => ({ days: async () => ({ rows: meals, next: null }) }) as never, (() => ({ recovery: async () => [] })) as never,
      () => Date.parse('2026-11-21T12:00:00Z')).find((item) => item.name === 'health_nutrition_history')!;
    const balance = (startDate: string, endDate: string) =>
      tool.execute({ operation: 'get_calorie_balance', startDate, endDate }, request, signal()) as Promise<{
        status: string; daily: { date: string; activeKcal: number | null; restingKcal: number | null }[]; totals: Record<string, number | null>;
      }>;

    const result = await balance('2026-10-01', '2026-11-20');
    expect(db.statements).toHaveLength(2);
    expect(db.statements[0]).toContain('ingestion_id,updated_at');
    expect(db.statements[0]).toContain("JSON_VALUE(fields_json, N'$.healthkit_daily_total') AS read_merged_daily_total");
    expect(result.status).toBe('available');
    expect(result.daily.map(day => [day.date, day.activeKcal, day.restingKcal])).toEqual([
      ['2026-10-01', null, null], ['2026-11-19', 500, 1_800], ['2026-11-20', 450, null],
    ]);
    for (const day of result.daily) {
      expect(progressAt('2026-11-21', { ...none, metrics }, 'day', day.date).days[0])
        .toMatchObject({ activeKcal: day.activeKcal, restingKcal: day.restingKcal });
    }
    expect(result.totals).toMatchObject({ intakeKcal: 6_000, expenditureKcal: null, netKcal: null });
  });

  it('never hands Chat a partial iPhone figure as a day total, on any history page', async () => {
    const reading = (name: string, value: number, ingestion: string, aggregation: string, merged = false) => ({
      metric_name: name, metric_date: new Date('2026-11-21'), unit: 'u', value, min_value: value, avg_value: value,
      max_value: value, ingestion_id: ingestion, updated_at: new Date('2026-11-21T11:00:00Z'),
      read_aggregation: aggregation, read_merged_daily_total: merged ? 'true' : null,
    });
    db.metrics = [
      reading('active_energy', -5, 'export-1', 'sum'),
      reading('active_energy_burned', 500, 'ios-new', 'sum', true),
      reading('apple_exercise_time', 7, 'ios-old', 'sum'),
      reading('basal_energy_burned', 120, 'ios-new', 'sum'),
      reading('heart_rate', 61, 'ios-new', 'average'),
      reading('step_count', 4_000, 'export-1', 'sum'),
      reading('walking_running_distance', 0.4, 'ios-new', 'sum'),
    ];
    const figures = {
      active_energy: null, active_energy_burned: 500, apple_exercise_time: null, basal_energy_burned: null,
      heart_rate: 61, step_count: 4_000, walking_running_distance: null,
    };
    const health = HealthReadModel.forOwner({} as sql.ConnectionPool, owner);
    const data = { health: () => health } as unknown as HealthData;
    const tools = healthSourceTools(data, () => ({}) as never, (() => ({})) as never, () => Date.parse('2026-11-21T12:00:00Z'));
    type Row = { metric_name: keyof typeof figures } & Record<string, unknown>;
    const check = (items: Row[]) => {
      expect(items.map(row => row.metric_name)).toEqual(Object.keys(figures));
      for (const row of items) {
        const value = figures[row.metric_name];
        expect([row.value, row.min_value, row.avg_value, row.max_value]).toEqual([value, value, value, value]);
        expect(row.dailyTotal).toBe(value === null ? 'unknown' : undefined);
        expect(row.dailyTotalReason).toBe(value !== null ? undefined
          : row.metric_name === 'active_energy' ? 'invalid_value' : 'partial_iphone_upload');
      }
    };

    const today = await tools.find(tool => tool.name === 'health_summary')!
      .execute({ operation: 'get_health_summary' }, request, signal()) as { today: { metrics: Row[] } };
    check(today.today.metrics);

    const history = tools.find(tool => tool.name === 'health_summary')!;
    const paged: Row[] = [];
    let continuation: unknown;
    let pages = 0;
    do {
      const page = await history.execute({ operation: 'get_health_history', startDate: '2026-11-21', endDate: '2026-11-21', limit: 3,
        ...(continuation ? { continuation } : {}) }, request, signal()) as {
          metrics: { items: Row[] }; coverage: { continuation: unknown };
        };
      paged.push(...page.metrics.items);
      continuation = page.coverage.continuation;
      pages += 1;
    } while (continuation && pages < 5);
    expect(pages).toBe(3);
    check(paged);

    const query = healthQueryTool(new HealthQueryService({ health: () => health } as never));
    const first = await query.execute({ source: healthQuerySources.metrics, startDate: '2026-11-21', endDate: '2026-11-21', limit: 4 },
      request, signal()) as { items: Row[]; coverage: { next: unknown } };
    const second = await query.execute({ source: healthQuerySources.metrics, startDate: '2026-11-21', endDate: '2026-11-21', limit: 4,
      cursor: first.coverage.next }, request, signal()) as { items: Row[] };
    check([...first.items, ...second.items]);

    const workspace = { ...request, headers: {}, server: { ownerObjectId: owner, jarvisTools: { list: () => [] },
      workspaceCommands: { isConnected: () => true, execute: async () => 'chat' } } } as unknown as FastifyRequest;
    const shown = await healthShowTool(new HealthQueryService({ health: () => health } as never))
      .execute({ source: healthQuerySources.metrics, startDate: '2026-11-21', endDate: '2026-11-21' }, workspace, signal()) as
      { result: { items: Row[] } };
    check(shown.result.items);
  });
});
