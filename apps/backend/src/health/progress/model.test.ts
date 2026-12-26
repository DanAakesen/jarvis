import { describe, expect, it } from 'vitest';
import {
  buildProgress, buildSessions, progressRanges, weeklyFacts,
  type ProgressEntryRow, type ProgressLiftRow, type ProgressMetricRow, type ProgressRows, type ProgressWorkoutRow,
} from './model.js';
import { healthSummaryReadout } from '../tools/health-readouts.js';

// Synthetic figures only. 2026-05-04 and 2026-05-11 are Mondays.
const targets = {
  restingKcal: 2000, deficitKcal: 400, proteinGrams: 150, steps: 8000, sleepHours: 7.5, gymSessionsPerWeek: 3, runsPerWeek: 2,
};
const metric = (date: string, metric_name: string, value: number, unit: string, extra: Partial<ProgressMetricRow> = {}): ProgressMetricRow =>
  ({ metric_date: date, metric_name, value, unit, ingestion_id: 'ios-batch', merged: 'true', ...extra });
const meal = (day: string, energy_kcal: number, protein_grams: number | null) => ({ day, energy_kcal, protein_grams, deleted_at: null });
const workout = (id: string, day: string, time: string, workout_type: string, kcal: number | null = 200): ProgressWorkoutRow => ({
  id, day, workout_type, activity_identifier: null, start_at: `${day}T${time}:00Z`, end_at: null, duration_seconds: 3600,
  active_energy_value: kcal, active_energy_unit: kcal === null ? null : 'kcal',
});
const entry = (id: string, day: string, time: string, groups: string, extra: Partial<ProgressEntryRow> = {}): ProgressEntryRow => ({
  id, day, started_at: `${day}T${time}:00Z`, session_type: 'other', title: null, duration_minutes: 45, muscle_groups_csv: groups, ...extra,
});
const lift = (name: string, weight_kg: number, reps: number, gym_day: string, workout_id: string | null = null): ProgressLiftRow => ({
  exercise_name: name, exercise_key: name.toLowerCase(), weight_kg, reps, sets: 3, gym_day, workout_id, performed_at: `${gym_day}T12:00:00Z`,
});
const empty: ProgressRows = { metrics: [], sleep: [], meals: [], workouts: [], entries: [], lifts: [] };
it('localizes only generated activity names after matching, including the untitled Jarvis fallback', () => {
  const day = '2026-05-13';
  const cases = [
    { title: null, groups: '', matched: false, name: 'Workout', spoken: 'Træning' },
    { title: 'Workout', groups: '', matched: false, name: 'Workout', spoken: 'Workout' },
    { title: null, groups: '', matched: true, name: 'Running', spoken: 'Løb' },
    { title: 'Soccer', groups: '', matched: true, name: 'Soccer', spoken: 'Soccer' },
    { title: null, groups: 'Cardio', matched: false, name: 'Cardio', spoken: 'Cardio' },
  ];
  for (const { title, groups, matched, name, spoken } of cases) {
    const sessions = buildSessions({
      ...empty, entries: [entry('personal', day, '10:00', groups, { title, session_type: matched ? 'running' : 'other' })],
      workouts: matched ? [workout('watch', day, '10:05', 'running')] : [],
    });
    expect(sessions).toEqual([expect.objectContaining({ name, source: matched ? 'both' : 'jarvis' })]);
    // The tool crosses JSON before the PI door composes a readout.
    const result = JSON.parse(JSON.stringify({ thisWeek: { startDate: day, sessions } }));
    expect(healthSummaryReadout(result, { operation: 'get_health_summary' }, 'da')).toContain(` ${spoken},`);
    expect(healthSummaryReadout(result, { operation: 'get_health_summary' }, 'en')).toContain(` ${name},`);
  }
});

const build = (rows: Partial<ProgressRows>, overrides: Partial<Parameters<typeof buildProgress>[0]> = {}) => buildProgress({
  period: 'week', date: '2026-05-13', today: '2026-05-13', now: '2026-05-13T12:00:00Z', targets, rows: { ...empty, ...rows }, ...overrides,
});

describe('progress periods', () => {
  it.each([
    ['day', '2026-03-01', '2026-03-01', ['2026-03-01', '2026-03-01'], ['2026-02-28', '2026-02-28']],
    ['week', '2026-05-13', '2026-05-13', ['2026-05-11', '2026-05-13'], ['2026-05-04', '2026-05-06']],
    ['week', '2026-05-06', '2026-05-13', ['2026-05-04', '2026-05-10'], ['2026-04-27', '2026-05-03']],
    ['week', '2026-05-17', '2026-05-17', ['2026-05-11', '2026-05-17'], ['2026-05-04', '2026-05-10']],
    ['month', '2026-03-15', '2026-03-15', ['2026-03-01', '2026-03-15'], ['2026-02-01', '2026-02-15']],
    ['month', '2026-03-31', '2026-03-31', ['2026-03-01', '2026-03-31'], ['2026-02-01', '2026-02-28']],
    ['month', '2026-01-10', '2026-01-10', ['2026-01-01', '2026-01-10'], ['2025-12-01', '2025-12-10']],
    ['month', '2026-02-10', '2026-05-13', ['2026-02-01', '2026-02-28'], ['2026-01-01', '2026-01-28']],
    ['7d', '2026-04-01', '2026-04-01', ['2026-03-26', '2026-04-01'], ['2026-03-19', '2026-03-25']],
    ['30d', '2026-11-01', '2026-11-01', ['2026-10-03', '2026-11-01'], ['2026-09-03', '2026-10-02']],
  ] as const)('%s for %s (today %s)', (period, date, today, current, previous) => {
    const result = progressRanges(period, date, today);
    expect([result.current.from, result.current.to]).toEqual(current);
    expect([result.previous.from, result.previous.to]).toEqual(previous);
  });

  it('lists each local date once across both daylight-saving changes', () => {
    for (const date of ['2026-04-01', '2026-10-28']) {
      const progress = build({}, { period: '7d', date, today: date });
      expect(new Set([...progress.days, ...progress.previousDays].map(day => day.date)).size).toBe(14);
      expect([progress.current.days, progress.previous.days]).toEqual([7, 7]);
    }
  });
});

describe('daily figures and totals', () => {
  const rows = {
    metrics: [
      metric('2026-05-04', 'active_energy_burned', 500, 'kcal'),
      metric('2026-05-11', 'active_energy_burned', 600, 'kcal'),
      metric('2026-05-12', 'active_energy_burned', 800, 'kcal'),
      metric('2026-05-13', 'active_energy_burned', 100, 'kcal'),
      metric('2026-05-11', 'step_count', 9000, 'count'),
      // An unmarked iPhone batch is only part of the day.
      metric('2026-05-12', 'step_count', 40, 'count', { merged: null }),
      metric('2026-05-11', 'body_mass', 80, 'kg'),
      metric('2026-05-11', 'body_fat_percentage', 20, '%'),
      metric('2026-05-11', 'lean_body_mass', 60, 'kg'),
      metric('2026-05-12', 'body_mass', 81, 'kg'),
      metric('2026-05-12', 'body_fat_percentage', 0.2, 'fraction'),
      // No weight that day, so there is nothing to pair it with.
      metric('2026-05-13', 'body_fat_percentage', 21, '%'),
    ],
    sleep: [{ day: '2026-05-11', hours: 7 }, { day: '2026-05-12', hours: 0 }],
    meals: [meal('2026-05-04', 1800, 100), meal('2026-05-11', 1500, 120), meal('2026-05-11', 500, null), meal('2026-05-13', 300, 25)],
  };
  const progress = build(rows);
  const [monday, tuesday, today] = progress.days;

  it('keeps missing data null and marks only today partial', () => {
    expect(monday).toMatchObject({ date: '2026-05-11', partial: false, eatenKcal: 2000, proteinGrams: 120, budgetKcal: 2200, leftKcal: 200 });
    expect(tuesday).toMatchObject({ eatenKcal: null, proteinGrams: null, mealsLogged: 0, budgetKcal: 2400, leftKcal: null, steps: null, sleepHours: null });
    expect(today).toMatchObject({ partial: true, activeKcal: 100, eatenKcal: 300, leftKcal: 1400, steps: null, weightKg: null });
    expect(progress.previousDays[1]).toMatchObject({ activeKcal: null, budgetKcal: null, leftKcal: null });
  });

  it('pairs fat mass on the same day and never calls lean mass muscle', () => {
    expect(monday).toMatchObject({ weightKg: 80, bodyFatPercent: 20, fatMassKg: 16, leanBodyMassKg: 60, muscleMassKg: null });
    expect(tuesday).toMatchObject({ weightKg: 81, bodyFatPercent: 20, fatMassKg: 16.2, muscleMassKg: null });
    expect(today).toMatchObject({ bodyFatPercent: 21, fatMassKg: null });
    expect(progress.summaries.muscleMassKg.current).toEqual({ total: null, average: null, recordedDays: 0 });
  });

  it('leaves out a stray scale reading with its body fat and never shows it as a trend', () => {
    const weighIn = (date: string, kg: number) => [metric(date, 'body_mass', kg, 'kg'), metric(date, 'body_fat_percentage', 20, '%')];
    const stray = build({ metrics: [...weighIn('2026-04-20', 58), ...weighIn('2026-05-05', 84), ...weighIn('2026-05-12', 84.5)] });
    expect(stray.summaries.weightKg).toMatchObject({ current: { average: 84.5 }, previous: { average: 84 }, averageChange: 0.5 });
    const inPeriod = build({ metrics: [...weighIn('2026-05-05', 58), ...weighIn('2026-05-11', 84), ...weighIn('2026-05-12', 84.5)] });
    expect(inPeriod.previousDays[1]).toMatchObject({
      weightKg: null, bodyFatPercent: null, fatMassKg: null, excludedReadings: ['bodyFatPercent', 'weightKg'],
    });
  });

  it('gives no change between two readings from different baselines', () => {
    const progress = build({ metrics: [metric('2026-05-05', 'body_mass', 58, 'kg'), metric('2026-05-12', 'body_mass', 84, 'kg')] });
    expect(progress.summaries.weightKg).toMatchObject({ current: { average: 84 }, previous: { average: 58 }, averageChange: null });
    expect(weeklyFacts(progress).facts.find(fact => fact.key === 'weight'))
      .toMatchObject({ change: null, text: 'Weight 84 kg on average (1 measurement), not comparable with the week before.' });
  });

  it('totals and averages recorded days against the same elapsed days', () => {
    expect(progress.summaries.activeKcal).toEqual({
      current: { total: 1500, average: 500, recordedDays: 3 },
      previous: { total: 500, average: 500, recordedDays: 1 },
      averageChange: 0,
    });
    expect(progress.summaries.eatenKcal.current).toEqual({ total: 2300, average: 1150, recordedDays: 2 });
    expect(progress.summaries.steps.current).toEqual({ total: 9000, average: 9000, recordedDays: 1 });
    expect(progress.summaries.steps.averageChange).toBeNull();
    expect(progress.summaries.weightKg.current).toEqual({ total: null, average: 80.5, recordedDays: 2 });
    expect(progress.loggedDayBudget.current).toEqual({
      days: 2, dates: ['2026-05-11', '2026-05-13'], budgetKcal: 3900, eatenKcal: 2300, leftKcal: 1600,
    });
    expect(progress.loggedDayBudget.previous).toEqual({ days: 1, dates: ['2026-05-04'], budgetKcal: 2100, eatenKcal: 1800, leftKcal: 300 });
    expect(monday!.unknownProteinMeals).toBe(1);
    expect(progress).toMatchObject({ periodKind: 'calendar', targetsBasis: 'current' });
  });

  it('uses the nutrition budget for today even when a past date is selected', () => {
    const past = build(rows, { period: 'day', date: '2026-05-04' });
    expect(past.days).toHaveLength(1);
    expect(past.todayBudget).toEqual(progress.todayBudget);
    expect(past.todayBudget.kcal).toMatchObject({ allowanceKcal: 1700, eatenKcal: 300, remainingKcal: 1400 });
    expect(past.todayBudget.protein.remainingGrams).toBe(125);
  });

  it('shows actual burn as resting plus active and never fills resting from the target', () => {
    const burn = build({
      metrics: [
        ...rows.metrics,
        metric('2026-05-11', 'basal_energy_burned', 1700, 'kcal'),
        metric('2026-05-13', 'basal_energy_burned', 900, 'kcal', { end_at: '2026-05-13T11:00:00Z' }),
        // Raw iPhone samples are not a day total.
        metric('2026-05-12', 'basal_energy_burned', 2600, 'kcal', { merged: null }),
      ],
      workouts: [workout('apple-run', '2026-05-13', '07:00', 'running', 400)],
    });
    expect(burn.days.map(day => [day.restingKcal, day.activeKcal, day.burnedKcal]))
      .toEqual([[1700, 600, 2300], [null, 800, null], [900, 100, 1000]]);
    expect(burn.energyBurned.current).toEqual({
      days: 2, dates: ['2026-05-11', '2026-05-13'], restingKcal: 2600, activeKcal: 700, totalKcal: 3300,
    });
    expect(burn.todayBurn).toMatchObject({ restingKcal: 900, activeKcal: 100, totalKcal: 1000, restingAsOf: '2026-05-13T11:00:00Z' });
    // The allowance keeps the full-day resting target.
    expect(burn.todayBudget.kcal).toMatchObject({ restingKcal: 2000, allowanceKcal: 1700 });
    expect(progress.todayBurn).toMatchObject({ restingKcal: null, activeKcal: 100, totalKcal: null, restingAsOf: null });
  });

  it('reports zero eaten today before the first meal, without counting it as a logged day', () => {
    const early = build({});
    expect(early.days.at(-1)).toMatchObject({ eatenKcal: 0, proteinGrams: 0, activeKcal: null, leftKcal: null });
    expect(early.summaries.eatenKcal.current).toEqual({ total: null, average: null, recordedDays: 0 });
  });
});

describe('training', () => {
  const rows = {
    workouts: [
      workout('apple-strength', '2026-05-11', '10:00', 'traditional_strength_training', 300),
      workout('apple-walk', '2026-05-11', '15:00', 'walking', 90),
      workout('apple-run', '2026-05-12', '07:00', 'running', null),
      workout('apple-previous', '2026-05-05', '10:00', 'traditional_strength_training', 250),
    ],
    entries: [
      entry('JARVIS-LINKED', '2026-05-11', '10:40', 'Chest,Triceps'),
      entry('jarvis-alone', '2026-05-12', '18:00', 'Back'),
    ],
    lifts: [
      lift('Bench press', 80, 5, '2026-05-11', 'jarvis-linked'),
      lift('Bench press', 70, 5, '2026-05-11'),
      lift('Bench press', 75, 5, '2026-05-05'),
      lift('Bench press', 90, 1, '2026-05-05'),
      lift('Row', 60, 8, '2026-05-12'),
    ],
  };
  const progress = build(rows);

  it('keeps muscle logs out of sessions and names the muscles of same-day Apple gym workouts', () => {
    const { current, previous } = progress.training;
    expect(current.sessions.map(session => [session.source, session.category, session.appleWorkoutId, session.muscleGroups])).toEqual([
      ['apple_health', 'gym', 'apple-strength', ['Chest', 'Triceps']],
      ['apple_health', 'other', 'apple-walk', []],
      ['apple_health', 'run', 'apple-run', []],
    ]);
    expect(current).toMatchObject({ gymSessions: 1, runs: 1, otherSessions: 1, workoutKcal: 390 });
    expect(current.muscleDays).toEqual([
      { date: '2026-05-11', muscleGroups: ['Chest', 'Triceps'], appleWorkoutIds: ['apple-strength'] },
      { date: '2026-05-12', muscleGroups: ['Back'], appleWorkoutIds: [] },
    ]);
    expect(previous).toEqual({ gymSessions: 1, runs: 0, otherSessions: 0, workoutKcal: 250 });
    expect(progress.days.every(day => day.activeKcal === null)).toBe(true);
  });

  it('counts each muscle once a day beside zero, one or two workouts, however far apart, also after a late sync', () => {
    const logs = [
      entry('morning-log', '2026-05-11', '05:00', 'Chest'), entry('duplicate', '2026-05-11', '05:05', 'Chest,Back'),
    ];
    const gym = (...ids: [string, string][]) => ids.map(([id, time]) => workout(id, '2026-05-11', time, 'traditional_strength_training', 100));
    for (const [workouts, ids] of [
      [[], []],
      [gym(['evening', '21:00']), ['evening']],
      [gym(['noon', '12:00'], ['evening', '21:00']), ['noon', 'evening']],
    ] as const) {
      const training = build({ workouts: [...workouts], entries: logs }).training.current;
      expect(training).toMatchObject({ gymSessions: ids.length, workoutKcal: ids.length ? ids.length * 100 : null });
      expect(training.sessions.map(session => [session.id, session.source, session.jarvisWorkoutId, session.muscleGroups]))
        .toEqual(ids.map(id => [id, 'apple_health', null, ['Chest', 'Back']]));
      expect(training.muscleDays).toEqual([{ date: '2026-05-11', muscleGroups: ['Chest', 'Back'], appleWorkoutIds: ids }]);
      expect(training.muscleGroups).toEqual([{ group: 'Chest', sessions: 1 }, { group: 'Back', sessions: 1 }]);
    }
    // A muscle log without a Watch workout on a run day adds nothing to runs or gym.
    expect(build({ entries: logs }).training.current).toMatchObject({ gymSessions: 0, runs: 0, otherSessions: 0, sessions: [] });
  });

  it('associates by the local training date across midnight and the week boundary, and ignores functional strength', () => {
    // Sunday 2026-05-10 and Monday 2026-05-11 local dates; the Sunday log was made 20 minutes before midnight.
    const workouts = [
      workout('monday', '2026-05-11', '00:05', 'traditional_strength_training', 300),
      workout('functional', '2026-05-12', '10:00', 'functional_strength_training', 200),
    ];
    const rows = { workouts, entries: [entry('late', '2026-05-10', '23:45', 'Chest'), entry('functional-day', '2026-05-12', '10:00', 'Back')] };
    const { current, previous } = build(rows).training;
    expect(current.sessions.map(session => [session.id, session.category, session.muscleGroups])).toEqual([
      ['monday', 'gym', []], ['functional', 'other', []],
    ]);
    expect(current.muscleDays).toEqual([{ date: '2026-05-12', muscleGroups: ['Back'], appleWorkoutIds: [] }]);
    expect(previous.gymSessions).toBe(0);
    expect(build(rows, { date: '2026-05-10' }).training.current.muscleDays)
      .toEqual([{ date: '2026-05-10', muscleGroups: ['Chest'], appleWorkoutIds: [] }]);
  });

  it('keeps a logged run with Cardio out of muscle frequency while counting the run and gym workout separately', () => {
    const training = build({
      workouts: [workout('strength', '2026-05-11', '10:00', 'traditional_strength_training', 300)],
      entries: [
        entry('muscles', '2026-05-11', '10:30', 'Chest'),
        entry('run', '2026-05-11', '18:00', 'Cardio', { session_type: 'cardio', title: 'Evening run' }),
        entry('run-alone', '2026-05-12', '18:00', 'Cardio', { session_type: 'cardio', title: 'Evening run' }),
      ],
    }).training.current;
    expect(training).toMatchObject({ gymSessions: 1, runs: 2, otherSessions: 0 });
    expect(training.sessions.map(session => [session.id, session.category, session.muscleGroups])).toEqual([
      ['strength', 'gym', ['Chest']], ['run', 'run', ['Cardio']], ['run-alone', 'run', ['Cardio']],
    ]);
    expect(training.muscleDays).toEqual([{ date: '2026-05-11', muscleGroups: ['Chest'], appleWorkoutIds: ['strength'] }]);
    expect(training.muscleGroups).toEqual([{ group: 'Chest', sessions: 1 }]);
  });

  it('keeps a Cardio-only log without a run title out of muscle frequency and off the gym workout', () => {
    const training = build({
      workouts: [
        workout('monday', '2026-05-11', '10:00', 'traditional_strength_training'),
        workout('tuesday', '2026-05-12', '10:00', 'traditional_strength_training'),
      ],
      entries: [
        entry('muscles', '2026-05-11', '10:30', 'Chest'),
        entry('untitled', '2026-05-11', '11:00', 'Cardio', { session_type: 'cardio' }),
        entry('bike', '2026-05-12', '11:00', 'Cardio', { session_type: 'cardio', title: 'Gym bike' }),
      ],
    }).training.current;
    expect(training.sessions.filter(session => session.category === 'gym').map(session => [session.id, session.muscleGroups]))
      .toEqual([['monday', ['Chest']], ['tuesday', []]]);
    expect(training.muscleDays).toEqual([{ date: '2026-05-11', muscleGroups: ['Chest'], appleWorkoutIds: ['monday'] }]);
    expect(training.muscleGroups).toEqual([{ group: 'Chest', sessions: 1 }]);
  });

  it('shows generic strength labels without counting them, and counts the workout once its Apple type arrives', () => {
    const logs = [entry('log', '2026-05-11', '08:00', 'Chest')];
    const generic = (activity_identifier: string | null) =>
      ({ ...workout('generic', '2026-05-11', '10:00', 'Gym', 100), activity_identifier });
    const before = build({ workouts: [generic(null)], entries: logs }).training.current;
    expect(before).toMatchObject({ gymSessions: 0, otherSessions: 1 });
    expect(before.sessions).toMatchObject([{ category: 'other', strengthTypeUnverified: true, muscleGroups: [] }]);
    expect(before.muscleDays).toEqual([{ date: '2026-05-11', muscleGroups: ['Chest'], appleWorkoutIds: [] }]);

    const after = build({ workouts: [generic('50')], entries: logs }).training.current;
    expect(after).toMatchObject({ gymSessions: 1, otherSessions: 0 });
    expect(after.sessions).toMatchObject([{ category: 'gym', muscleGroups: ['Chest'] }]);
    expect(after.sessions[0]).not.toHaveProperty('strengthTypeUnverified');
    expect(after.muscleGroups).toEqual(before.muscleGroups);
  });

  it('shows only logged muscle groups and lifts', () => {
    const [gym, walk] = progress.training.current.sessions;
    expect(gym).toMatchObject({ durationMinutes: 60, muscleGroups: ['Chest', 'Triceps'], lifts: [] });
    expect(walk).toMatchObject({ name: 'Walking', muscleGroups: [], lifts: [] });
    expect(progress.training.current.muscleGroups).toEqual([
      { group: 'Chest', sessions: 1 }, { group: 'Back', sessions: 1 }, { group: 'Triceps', sessions: 1 },
    ]);
    expect(progress.training.current.unlinkedLifts.map(item => [item.date, item.weightKg]))
      .toEqual([['2026-05-11', 80], ['2026-05-11', 70], ['2026-05-12', 60]]);
  });

  it('compares strength only at the same reps', () => {
    expect(progress.strength).toEqual([
      { exerciseKey: 'bench press', exerciseName: 'Bench press', reps: 5, previousKg: 75, currentKg: 80, changeKg: 5 },
      { exerciseKey: 'row', exerciseName: 'Row', reps: 8, previousKg: null, currentKg: 60, changeKg: null },
    ]);
  });
});

describe('weekly facts', () => {
  it('states what changed between two completed weeks and names what is missing', () => {
    const assessment = weeklyFacts(build({
      metrics: [
        metric('2026-05-04', 'body_mass', 80, 'kg'), metric('2026-05-04', 'body_fat_percentage', 20, '%'),
        metric('2026-04-28', 'body_mass', 80.5, 'kg'), metric('2026-04-28', 'body_fat_percentage', 21, '%'),
        metric('2026-05-05', 'step_count', 9500, 'count'),
      ],
      meals: [meal('2026-05-06', 2000, 140)],
      workouts: [workout('a', '2026-05-06', '10:00', 'running')],
    }, { period: '7d', date: '2026-05-10', today: '2026-05-11', now: '2026-05-11T06:00:00Z' }));
    expect(assessment.current).toEqual({ from: '2026-05-04', to: '2026-05-10', days: 7 });
    expect(assessment.previous).toEqual({ from: '2026-04-27', to: '2026-05-03', days: 7 });
    const facts = Object.fromEntries(assessment.facts.map(fact => [fact.key, fact]));
    expect(facts.fatMass).toMatchObject({
      change: -0.9, unit: 'kg', comparison: 'down', currentDays: 1, previousDays: 1,
      text: 'Fat mass 16 kg on average (1 measurement), down 0.9 kg from the week before.',
    });
    expect(facts.steps).toMatchObject({
      change: null, current: 9500, previous: null, comparison: 'no_previous',
      text: 'Steps 9,500 per day (1 of 7 days), no data the week before.',
    });
    expect(facts.runs).toMatchObject({ change: 1, comparison: 'up', currentDays: null, text: '1 run, 0 the week before.' });
    expect(assessment.missing).toEqual(['leanBodyMass', 'muscleMass', 'activeKcal', 'sleep', 'strength']);
    expect(facts.muscleMass).toBeUndefined();
  });

  it('keeps missing data apart from an unchanged value', () => {
    const week = { period: '7d', date: '2026-05-10', today: '2026-05-11', now: '2026-05-11T06:00:00Z' } as const;
    const silent = weeklyFacts(build({}, week));
    expect(silent.facts).toEqual([]);
    expect(silent.missing).toEqual(expect.arrayContaining(['gymSessions', 'runs', 'strength']));

    const assessment = weeklyFacts(build({
      metrics: [metric('2026-05-04', 'step_count', 9000, 'count'), metric('2026-04-27', 'step_count', 9000, 'count')],
      lifts: [lift('Row', 60, 8, '2026-05-05')],
    }, week));
    expect(assessment.facts.map(fact => [fact.key, fact.comparison])).toEqual([['steps', 'unchanged'], ['strength', 'no_previous']]);
    expect(assessment.facts[1]!.lifts).toEqual({ heavier: 0, unchanged: 0, lighter: 0 });
  });
});
