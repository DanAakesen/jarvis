import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createOwnerInteractionService } from '../../core/owner-interactions.js';
import { buildProgress, type ProgressRows } from '../progress/model.js';
import type { HealthData } from '../query.js';
import { healthSourceTools } from './source-tools.js';

const owner = '11111111-1111-4111-8111-111111111111';
const signal = () => new AbortController().signal;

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
    entries: [{ id: 'logged-gym', session_type: 'chest_triceps_core', title: null, started_at: '2026-11-18T17:00:00Z',
      day: '2026-11-18', duration_minutes: 60, muscle_groups_csv: 'chest' }],
  };
  const summary = (today: string, progress: unknown, abort = signal()) => {
    const health = {
      history: vi.fn(async (kind: string, query: { startDate: string; endDate: string }) => ({
        items: kind === 'workouts' ? training.workouts.filter(row => row.day >= query.startDate && row.day <= query.endDate) : [],
        truncated: false, next: null,
      })),
      sync: vi.fn(async () => ({ feeds: [], heartbeat: null, inbox: null })),
    };
    return healthSourceTools({ health: () => health, progress } as unknown as HealthData, () => ({}) as never,
      (() => ({})) as never, () => Date.parse(`${today}T12:00:00Z`))
      .find((tool) => tool.name === 'health_summary')!
      .execute({ operation: 'get_health_summary' }, request, abort) as Promise<{
        thisWeek: Record<string, unknown>; rolling7: { workouts: unknown[] } & Record<string, unknown>;
      }>;
  };
  const reader = (today: string) => ({
    readWithReadableGoals: async (query: { period: '7d'; date: string }) => progressAt(today, training, query.period, query.date),
  });

  it('counts this week from Monday and the last seven days separately, with logged sessions', async () => {
    const sunday = await summary('2026-11-22', reader('2026-11-22'));
    expect(sunday.thisWeek).toEqual({ startDate: '2026-11-16', endDate: '2026-11-22', workoutCount: 3, gymSessions: 2, runs: 1 });
    expect(progressAt('2026-11-22', training, 'week').training.current).toMatchObject({ gymSessions: 2, runs: 1 });
    expect(sunday.rolling7).toMatchObject({ workoutCount: 3 });
    expect(sunday.rolling7.workouts).toHaveLength(3);

    const monday = await summary('2026-11-23', reader('2026-11-23'));
    expect(monday.thisWeek).toEqual({ startDate: '2026-11-23', endDate: '2026-11-23', workoutCount: 0, gymSessions: 0, runs: 0 });
    expect(monday.rolling7).toMatchObject({ startDate: '2026-11-17', workoutCount: 2, gymSessions: 1, runs: 1 });
  });

  it('reports unknown counts when sessions cannot be read, and keeps cancellation', async () => {
    const failing = { readWithReadableGoals: async () => { throw new Error('synthetic'); } };
    const result = await summary('2026-11-22', failing);
    expect(result.thisWeek).toMatchObject({ workoutCount: null, gymSessions: null, runs: null });
    expect(result.rolling7).toMatchObject({ workoutCount: null });
    expect(result.rolling7.workouts).toHaveLength(3);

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
    const stored = metrics.map(({ merged, metric_date, ...row }) =>
      ({ ...row, metric_date: new Date(metric_date), fields: merged ? { mergedDailyTotal: true } : {} }));
    const health = {
      history: vi.fn(async (_kind: string, query: { after?: { key: string } }) => {
        const at = Number(query.after?.key ?? 0);
        const more = at + 2 < stored.length;
        return { items: stored.slice(at, at + 2), truncated: more, next: more ? { date: '2026-10-01', key: String(at + 2) } : null };
      }),
    };
    const meals = ['2026-10-01', '2026-11-19', '2026-11-20'].map(meal_date => ({ meal_date, energy_kcal: 2_000, unknown_nutrients: [] }));
    const tool = healthSourceTools({ health: () => health } as unknown as HealthData,
      () => ({ days: async () => ({ rows: meals, next: null }) }) as never, (() => ({ recovery: async () => [] })) as never,
      () => Date.parse('2026-11-21T12:00:00Z')).find((item) => item.name === 'health_nutrition_history')!;
    const balance = (startDate: string, endDate: string) =>
      tool.execute({ operation: 'get_calorie_balance', startDate, endDate }, request, signal()) as Promise<{
        status: string; daily: { date: string; activeKcal: number | null; restingKcal: number | null }[]; totals: Record<string, number | null>;
      }>;

    const result = await balance('2026-10-01', '2026-11-20');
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
});
