/**
 * Pure read model for Health progress (#2782, #2783): periods, per-day figures, comparisons, training and the
 * weekly facts. No I/O and no clock. Missing data stays null and is never counted as zero.
 */
import {
  isWorkoutMuscleGroup, workoutMuscleGroups,
  type HealthProgress, type HealthProgressDay, type HealthProgressEnergyBurned, type HealthProgressLift, type HealthProgressLoggedBudget,
  type HealthProgressMetric, type HealthProgressPeriod, type HealthProgressRange, type HealthProgressSession,
  type HealthProgressStrength, type HealthProgressSummary, type HealthProgressTargets, type HealthProgressTraining,
  type HealthProgressTrainingCounts, type HealthWeeklyAssessment, type HealthWeeklyFactKey, type WorkoutMuscleGroup,
  type WorkoutSessionType,
} from '@jarvis/contracts';
import { muscleGroupsFromLegacySessionType, workoutSessionTypes } from '../gym/workouts.js';
import { matchWorkouts } from '../health/workout-match.js';
import { classifyManualWorkout, classifySyncedWorkout, isUnverifiedStrength, normalizeAppleWorkoutType, type CountedWorkoutCategory } from '../health/workout-type.js';
import {
  activeEnergyMetrics, deriveBudget, partialPhoneBatch, pickActiveEnergy, pickDailyEnergy, restingEnergyMetrics, totalMeals,
  type ActiveEnergy,
} from '../nutrition/budget.js';
import { copenhagenDate } from '../nutrition/model.js';
import type { NutritionTargets } from '../nutrition/targets.js';

export const stepMetric = 'step_count';
export const weightMetrics = ['body_mass', 'weight_body_mass', 'body_weight', 'weight'] as const;
export const bodyFatMetric = 'body_fat_percentage';
export const leanMassMetric = 'lean_body_mass';
/** Only a genuine muscle-mass measurement counts; lean body mass is never relabelled as muscle. */
export const muscleMassMetrics = ['skeletal_muscle_mass', 'muscle_mass'] as const;
export const progressMetricNames = [
  ...activeEnergyMetrics, ...restingEnergyMetrics, stepMetric, ...weightMetrics, bodyFatMetric, leanMassMetric, ...muscleMassMetrics,
];

export interface ProgressMetricRow extends Record<string, unknown> {
  readonly metric_name: string;
  readonly metric_date: string;
  readonly unit: string | null;
  readonly value: number | null;
  readonly ingestion_id: string | null;
  /** `$.healthkit_daily_total` from fields_json. */
  readonly merged: string | null;
}
export interface ProgressWorkoutRow {
  readonly id: string;
  readonly workout_type: string | null;
  readonly activity_identifier: string | null;
  readonly day: string;
  readonly start_at: string | null;
  readonly end_at: string | null;
  readonly duration_seconds: number | null;
  readonly active_energy_value: number | null;
  readonly active_energy_unit: string | null;
}
export interface ProgressEntryRow {
  readonly id: string;
  readonly session_type: string;
  readonly title: string | null;
  readonly started_at: Date | string | null;
  readonly day: string;
  readonly duration_minutes: number | null;
  readonly muscle_groups_csv: string | null;
}
export interface ProgressLiftRow {
  readonly exercise_name: string;
  readonly exercise_key: string;
  readonly weight_kg: number;
  readonly reps: number;
  readonly sets: number;
  readonly performed_at: Date | string;
  readonly workout_id: string | null;
  readonly gym_day: string | null;
}
export interface ProgressRows {
  readonly metrics: readonly ProgressMetricRow[];
  readonly sleep: readonly { readonly day: string; readonly hours: number | null }[];
  readonly meals: readonly (Record<string, unknown> & { readonly day: string })[];
  readonly workouts: readonly ProgressWorkoutRow[];
  readonly entries: readonly ProgressEntryRow[];
  readonly lifts: readonly ProgressLiftRow[];
}

const dayMs = 86_400_000;
export const round2 = (value: number): number => Math.round(value * 100) / 100 + 0;
export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs).toISOString().slice(0, 10);
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/u.test(value)) return false;
  return Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && addDays(value, 0) === value;
}
const range = (from: string, to: string): HealthProgressRange =>
  ({ from, to, days: (Date.parse(to) - Date.parse(from)) / dayMs + 1 });
const datesIn = ({ from, days }: HealthProgressRange) => Array.from({ length: days }, (_, index) => addDays(from, index));
const earlier = (left: string, right: string) => left < right ? left : right;

const periodKinds: Readonly<Record<HealthProgressPeriod, HealthProgress['periodKind']>> = {
  day: 'day', week: 'calendar', month: 'calendar', '7d': 'rolling', '30d': 'rolling',
};

/**
 * Calendar periods (Monday week, month) stop at today and compare with the same number of days at the start of
 * the previous week or month. Rolling periods compare with the days immediately before.
 */
export function progressRanges(period: HealthProgressPeriod, date: string, today: string) {
  if (period === 'week') {
    const monday = addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
    const current = range(monday, earlier(addDays(monday, 6), today));
    return { current, previous: range(addDays(monday, -7), addDays(monday, current.days - 8)) };
  }
  if (period === 'month') {
    const first = `${date.slice(0, 7)}-01`;
    const monthEnd = addDays(`${addDays(first, 31).slice(0, 7)}-01`, -1);
    const current = range(first, earlier(monthEnd, today));
    const previousEnd = addDays(first, -1);
    const previousFirst = `${previousEnd.slice(0, 7)}-01`;
    return { current, previous: range(previousFirst, earlier(addDays(previousFirst, current.days - 1), previousEnd)) };
  }
  const days = period === 'day' ? 1 : period === '7d' ? 7 : 30;
  return { current: range(addDays(date, 1 - days), date), previous: range(addDays(date, 1 - 2 * days), addDays(date, -days)) };
}

function groupByDay<T>(rows: readonly T[], day: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = day(row);
    const list = grouped.get(key);
    if (list) list.push(row); else grouped.set(key, [row]);
  }
  return grouped;
}

const positive = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

function measurement(rows: readonly ProgressMetricRow[], names: readonly string[], unit: string): number | null {
  for (const name of names) {
    const value = positive(rows.find(row => row.metric_name === name && row.unit === unit)?.value);
    if (value !== null) return value;
  }
  return null;
}

function stepCount(rows: readonly ProgressMetricRow[]): number | null {
  const row = rows.find(item => item.metric_name === stepMetric && item.unit === 'count');
  // Same rule as active energy: an unmarked iPhone batch holds only part of the day.
  if (!row || partialPhoneBatch(row.merged === 'true', row.ingestion_id)) return null;
  return typeof row.value === 'number' && Number.isFinite(row.value) && row.value >= 0 ? round2(row.value) : null;
}

export interface BuildContext {
  readonly today: string;
  readonly now: string;
  readonly targets: NutritionTargets;
}

function dayBudget(metrics: readonly ProgressMetricRow[], meals: readonly Record<string, unknown>[], date: string, context: BuildContext) {
  const totals = totalMeals(meals, true);
  const rows = metrics.map(row => ({ ...row, fields: { mergedDailyTotal: row.merged === 'true' } }));
  const read = { today: date, now: context.now, complete: true };
  const active = pickActiveEnergy(rows, read);
  // Resting energy actually recorded. The resting target only feeds the food allowance, never this.
  const resting = pickDailyEnergy(restingEnergyMetrics, rows, read);
  return { totals, active, resting, figures: deriveBudget({ targets: context.targets, burn: active, meals: totals }) };
}

const burned = (restingKcal: number | null, activeKcal: number | null) =>
  restingKcal === null || activeKcal === null ? null : round2(restingKcal + activeKcal);

/** When the figure was true: the end of a native total, otherwise when Jarvis stored it. */
function energyAsOf(metrics: readonly ProgressMetricRow[], energy: ActiveEnergy<string>): string | null {
  if (!energy.known) return null;
  const merged = metrics.some(row => row.metric_name === energy.metric && row.merged === 'true');
  return (merged ? energy.sourceEndAt : null) ?? energy.storedAt;
}

export function energyBurned(days: readonly HealthProgressDay[]): HealthProgressEnergyBurned {
  const complete = days.filter(day => day.burnedKcal !== null);
  if (!complete.length) return { days: 0, dates: [], restingKcal: null, activeKcal: null, totalKcal: null };
  const restingKcal = round2(complete.reduce((total, day) => total + day.restingKcal!, 0));
  const activeKcal = round2(complete.reduce((total, day) => total + day.activeKcal!, 0));
  return { days: complete.length, dates: complete.map(day => day.date), restingKcal, activeKcal, totalKcal: round2(restingKcal + activeKcal) };
}

function bodyReading(rows: readonly ProgressMetricRow[]) {
  // Ingestion stores percent; the Watch and widgets also accept a stored fraction, so this does too.
  const fraction = measurement(rows, [bodyFatMetric], 'fraction');
  const percent = measurement(rows, [bodyFatMetric], '%') ?? (fraction === null ? null : round2(fraction * 100));
  return {
    weightKg: measurement(rows, weightMetrics, 'kg'),
    bodyFatPercent: percent !== null && percent < 100 ? percent : null,
    leanBodyMassKg: measurement(rows, [leanMassMetric], 'kg'),
    muscleMassKg: measurement(rows, muscleMassMetrics, 'kg'),
  };
}

type BodyMetric = keyof ReturnType<typeof bodyReading>;
/** How far a reading, or a period average, may plausibly sit from its neighbours before it is another baseline. */
const plausibleShare: Partial<Record<HealthProgressMetric, number>> = {
  weightKg: 0.12, leanBodyMassKg: 0.12, muscleMassKg: 0.12, bodyFatPercent: 0.3, fatMassKg: 0.3,
};
/** Days of body readings around a period that the outlier rule judges against. */
export const bodyContextDays = 60;

/** The Windows Health rule: the worst reading that sits far from up to three neighbours each side is left out first. */
function implausibleDates(readings: { date: string; value: number }[], share: number): Set<string> {
  const kept = [...readings];
  const out = new Set<string>();
  for (;;) {
    let worst = -1;
    let most = share;
    kept.forEach((reading, at) => {
      const around = [...kept.slice(Math.max(0, at - 3), at), ...kept.slice(at + 1, at + 4)]
        .filter(other => Math.abs(Date.parse(other.date) - Date.parse(reading.date)) <= bodyContextDays * dayMs)
        .map(other => other.value).sort((a, b) => a - b);
      if (around.length < 2) return;
      const half = Math.floor(around.length / 2);
      const middle = around.length % 2 ? around[half]! : (around[half - 1]! + around[half]!) / 2;
      const off = Math.abs(reading.value - middle) / middle;
      if (off > most) { most = off; worst = at; }
    });
    if (worst < 0) return out;
    out.add(kept[worst]!.date);
    kept.splice(worst, 1);
  }
}

/** Implausible body figures per day. A rejected weigh-in takes the rest of that scale reading with it. */
function excludedBody(metrics: ReadonlyMap<string, ProgressMetricRow[]>): Map<string, BodyMetric[]> {
  const readings = [...metrics].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => ({ date, ...bodyReading(rows) }));
  const excluded = new Map<string, BodyMetric[]>();
  const reject = (date: string, metric: BodyMetric) => excluded.set(date, [...(excluded.get(date) ?? []), metric]);
  const judge = (metric: BodyMetric, skip: Set<string>) => implausibleDates(
    readings.flatMap(reading => reading[metric] === null || skip.has(reading.date) ? [] : [{ date: reading.date, value: reading[metric] }]),
    plausibleShare[metric]!);
  const weighed = judge('weightKg', new Set());
  for (const metric of ['bodyFatPercent', 'leanBodyMassKg', 'muscleMassKg'] as const) {
    const out = judge(metric, weighed);
    for (const reading of readings) if (reading[metric] !== null && (weighed.has(reading.date) || out.has(reading.date))) reject(reading.date, metric);
  }
  for (const date of weighed) reject(date, 'weightKg');
  return excluded;
}

export function buildDays(rows: ProgressRows, period: HealthProgressRange, context: BuildContext): HealthProgressDay[] {
  const metrics = groupByDay(rows.metrics, row => row.metric_date);
  const excluded = excludedBody(metrics);
  const meals = groupByDay(rows.meals, row => row.day);
  const sleep = new Map(rows.sleep.map(row => [row.day, row.hours]));
  return datesIn(period).map(date => {
    const dayMetrics = metrics.get(date) ?? [];
    const { totals, figures, resting } = dayBudget(dayMetrics, meals.get(date) ?? [], date, context);
    const restingKcal = resting.known ? resting.kcal : null;
    const isToday = date === context.today;
    // A past day without logged meals is unknown, not a day without food.
    const unlogged = totals.meals === 0 && !isToday;
    const body = bodyReading(dayMetrics);
    const excludedReadings = excluded.get(date) ?? [];
    for (const metric of excludedReadings) body[metric] = null;
    const { weightKg, bodyFatPercent } = body;
    return {
      date,
      partial: isToday,
      activeKcal: figures.kcal.activeKcal,
      restingKcal,
      burnedKcal: burned(restingKcal, figures.kcal.activeKcal),
      eatenKcal: unlogged ? null : figures.kcal.eatenKcal,
      mealsLogged: totals.meals,
      proteinGrams: unlogged || totals.meals > 0 && totals.unknownProteinMeals === totals.meals ? null : totals.countedProteinGrams,
      unknownProteinMeals: totals.unknownProteinMeals,
      budgetKcal: figures.kcal.allowanceKcal,
      leftKcal: unlogged ? null : figures.kcal.remainingKcal,
      steps: stepCount(dayMetrics),
      sleepHours: positive(sleep.get(date)),
      weightKg,
      bodyFatPercent,
      fatMassKg: weightKg !== null && bodyFatPercent !== null ? round2(weightKg * bodyFatPercent / 100) : null,
      leanBodyMassKg: body.leanBodyMassKg,
      muscleMassKg: body.muscleMassKg,
      excludedReadings,
    };
  });
}

const cumulative: ReadonlySet<HealthProgressMetric> = new Set(['activeKcal', 'eatenKcal', 'proteinGrams', 'steps', 'sleepHours']);
const summaryMetrics: readonly HealthProgressMetric[] = [...cumulative, 'weightKg', 'bodyFatPercent', 'fatMassKg', 'leanBodyMassKg', 'muscleMassKg'];

function stat(days: readonly HealthProgressDay[], metric: HealthProgressMetric) {
  const food = metric === 'eatenKcal' || metric === 'proteinGrams';
  const values = days.filter(day => !food || day.mealsLogged > 0)
    .map(day => day[metric]).filter((value): value is number => value !== null);
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    total: values.length && cumulative.has(metric) ? round2(sum) : null,
    average: values.length ? round2(sum / values.length) : null,
    recordedDays: values.length,
  };
}

export function summarize(current: readonly HealthProgressDay[], previous: readonly HealthProgressDay[]) {
  return Object.fromEntries(summaryMetrics.map(metric => {
    const now = stat(current, metric);
    const before = stat(previous, metric);
    const change = now.average !== null && before.average !== null ? round2(now.average - before.average) : null;
    // Sparse body readings from another baseline are not a trend.
    const share = plausibleShare[metric];
    const averageChange = change !== null && share !== undefined && Math.abs(change) > before.average! * share ? null : change;
    return [metric, { current: now, previous: before, averageChange }];
  })) as Record<HealthProgressMetric, HealthProgressSummary>;
}

export function loggedBudget(days: readonly HealthProgressDay[]): HealthProgressLoggedBudget {
  const logged = days.filter(day => day.mealsLogged > 0 && day.budgetKcal !== null && day.eatenKcal !== null);
  if (!logged.length) return { days: 0, dates: [], budgetKcal: null, eatenKcal: null, leftKcal: null };
  const budgetKcal = round2(logged.reduce((total, day) => total + day.budgetKcal!, 0));
  const eatenKcal = round2(logged.reduce((total, day) => total + day.eatenKcal!, 0));
  return { days: logged.length, dates: logged.map(day => day.date), budgetKcal, eatenKcal, leftKcal: round2(budgetKcal - eatenKcal) };
}

const timestamp = (value: Date | string | null): number | null => {
  const parsed = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const sentence = (value: string) => {
  const words = value.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const kcalPerUnit: Readonly<Record<string, number>> = { kcal: 1, kilocalories: 1, kj: 1 / 4.184, j: 1 / 4184 };

export function workoutKcal(row: Pick<ProgressWorkoutRow, 'active_energy_unit' | 'active_energy_value'>): number | null {
  const factor = kcalPerUnit[row.active_energy_unit?.toLowerCase() ?? ''];
  const value = row.active_energy_value;
  return factor !== undefined && typeof value === 'number' && Number.isFinite(value) && value >= 0 ? round2(value * factor) : null;
}

export function appleName(row: Pick<ProgressWorkoutRow, 'workout_type' | 'activity_identifier'>): string {
  for (const value of [row.workout_type, row.activity_identifier]) {
    const name = normalizeAppleWorkoutType(value);
    if (name && name !== 'other' && name !== 'unknown') return sentence(name);
  }
  return 'Workout';
}

function storedMuscleGroups(row: ProgressEntryRow): WorkoutMuscleGroup[] {
  const stored = new Set((row.muscle_groups_csv ?? '').split(',').filter(isWorkoutMuscleGroup));
  if (stored.size) return workoutMuscleGroups.filter(group => stored.has(group));
  return (workoutSessionTypes as readonly string[]).includes(row.session_type)
    ? muscleGroupsFromLegacySessionType(row.session_type as WorkoutSessionType)
    : [];
}

interface DatedLift extends HealthProgressLift {
  readonly exerciseKey: string;
  readonly date: string;
  readonly performedMs: number;
  readonly workoutId: string | null;
}

export function datedLifts(rows: readonly ProgressLiftRow[]): DatedLift[] {
  return rows.flatMap(row => {
    const performedMs = timestamp(row.performed_at);
    if (performedMs === null || !Number.isFinite(row.weight_kg) || row.weight_kg < 0 || !(row.reps > 0) || !(row.sets > 0)) return [];
    return [{
      exerciseKey: row.exercise_key, exerciseName: row.exercise_name, weightKg: Number(row.weight_kg), reps: row.reps, sets: row.sets,
      date: row.gym_day ?? copenhagenDate(new Date(performedMs).toISOString()),
      performedMs, workoutId: row.workout_id?.toLowerCase() ?? null,
    }];
  }).sort((a, b) => a.performedMs - b.performedMs);
}

const liftFigures = ({ exerciseName, weightKg, reps, sets }: HealthProgressLift): HealthProgressLift => ({ exerciseName, weightKg, reps, sets });

/** Muscle groups per local training day; duplicate logs and sets on a day count once. */
function muscleGroupsByDay(logs: readonly { readonly day: string; readonly groups: readonly WorkoutMuscleGroup[] }[]) {
  const days = new Map<string, Set<WorkoutMuscleGroup>>();
  for (const { day, groups } of logs) {
    if (!groups.length) continue;
    const known = days.get(day) ?? new Set<WorkoutMuscleGroup>();
    groups.forEach(group => known.add(group));
    days.set(day, known);
  }
  return new Map(Array.from(days, ([day, groups]) => [day, workoutMuscleGroups.filter(group => groups.has(group))] as const));
}

function classifyEntry(row: ProgressEntryRow) {
  const groups = storedMuscleGroups(row);
  const category: CountedWorkoutCategory | null = classifyManualWorkout({ sessionType: row.session_type, muscleGroups: groups, title: row.title });
  return { row, groups, category, startedMs: timestamp(row.started_at) };
}

/** Only muscle logs count towards muscle frequency, so a logged run and its Cardio tag never do. */
function muscleLogGroupsByDay(logged: readonly ReturnType<typeof classifyEntry>[]) {
  return muscleGroupsByDay(logged.filter(item => item.category === 'gym')
    .map(item => ({ day: item.row.day, groups: item.groups })));
}

/**
 * Apple Health workouts plus Jarvis run and other activity logs, each real session once. Muscle logs never become
 * sessions; they name the muscles of the Traditional Strength Training workouts on the same local day.
 */
export function buildSessions(rows: ProgressRows): HealthProgressSession[] {
  const lifts = datedLifts(rows.lifts);
  const synced = rows.workouts.map(row => ({
    id: row.id,
    row,
    category: classifySyncedWorkout(row.workout_type, row.activity_identifier),
    startedMs: timestamp(row.start_at),
  })).sort((a, b) => (a.startedMs ?? 0) - (b.startedMs ?? 0));
  const logged = rows.entries.map(classifyEntry);
  const muscles = muscleLogGroupsByDay(logged);
  const activities = logged.filter(item => item.category !== 'gym');
  const matches = matchWorkouts(synced, activities);
  const matched = new Set(matches.values());

  const session = (apple: (typeof synced)[number] | undefined, jarvis: (typeof logged)[number] | undefined): HealthProgressSession => {
    const jarvisId = jarvis?.row.id.toLowerCase() ?? null;
    const personalName = jarvis?.row.title || (apple ? undefined : jarvis?.groups.join(', '));
    const startedMs = apple?.startedMs ?? jarvis?.startedMs ?? null;
    const endMs = timestamp(apple?.row.end_at ?? null);
    const seconds = apple?.row.duration_seconds
      ?? (endMs !== null && apple && apple.startedMs !== null && endMs >= apple.startedMs ? (endMs - apple.startedMs) / 1000 : null);
    return {
      id: apple?.row.id ?? jarvisId!,
      date: jarvis?.row.day ?? apple!.row.day,
      startedAt: startedMs === null ? null : new Date(startedMs).toISOString(),
      name: personalName || (apple ? appleName(apple.row) : 'Workout'),
      // Apple-only names are always generated. A Jarvis entry can also inherit an Apple name or the unnamed fallback.
      ...(jarvis && !personalName ? { generatedActivityName: true } : {}),
      category: jarvis?.category ?? apple?.category ?? 'other',
      source: apple && jarvis ? 'both' : apple ? 'apple_health' : 'jarvis',
      appleWorkoutId: apple?.row.id ?? null,
      jarvisWorkoutId: jarvisId,
      durationMinutes: seconds !== null ? Math.round(seconds / 60) : jarvis?.row.duration_minutes ?? null,
      activeKcal: apple ? workoutKcal(apple.row) : null,
      muscleGroups: apple?.category === 'gym' ? muscles.get(apple.row.day) ?? [] : jarvis?.groups ?? [],
      lifts: jarvisId === null ? [] : lifts.filter(lift => lift.workoutId === jarvisId).map(liftFigures),
      ...(apple && isUnverifiedStrength(apple.row.workout_type, apple.row.activity_identifier) ? { strengthTypeUnverified: true as const } : {}),
    };
  };

  return [
    ...synced.map(item => session(item, matches.get(item))),
    ...activities.filter(item => !matched.has(item)).map(item => session(undefined, item)),
  ].sort((a, b) => a.date.localeCompare(b.date) || (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
}

const within = (date: string, period: HealthProgressRange) => date >= period.from && date <= period.to;

function trainingCounts(sessions: readonly HealthProgressSession[]): HealthProgressTrainingCounts {
  const measured = sessions.map(session => session.activeKcal).filter((value): value is number => value !== null);
  return {
    gymSessions: sessions.filter(session => session.category === 'gym').length,
    runs: sessions.filter(session => session.category === 'run').length,
    otherSessions: sessions.filter(session => session.category === 'other').length,
    workoutKcal: measured.length ? round2(measured.reduce((total, value) => total + value, 0)) : null,
  };
}

export function buildTraining(rows: ProgressRows, current: HealthProgressRange, previous: HealthProgressRange):
{ current: HealthProgressTraining; previous: HealthProgressTrainingCounts } {
  const all = buildSessions(rows);
  const sessions = all.filter(session => within(session.date, current));
  const shown = new Set(sessions.map(session => session.jarvisWorkoutId).filter(Boolean));
  const muscleDays = Array.from(muscleLogGroupsByDay(rows.entries.map(classifyEntry)),
    ([date, muscleGroups]) => ({
      date, muscleGroups,
      appleWorkoutIds: sessions.filter(session => session.date === date && session.category === 'gym').map(session => session.id),
    })).filter(item => within(item.date, current)).sort((a, b) => a.date.localeCompare(b.date));
  return {
    current: {
      ...trainingCounts(sessions),
      sessions,
      muscleGroups: workoutMuscleGroups.map(group => ({ group, sessions: muscleDays.filter(day => day.muscleGroups.includes(group)).length }))
        .filter(item => item.sessions > 0),
      muscleDays,
      unlinkedLifts: datedLifts(rows.lifts)
        .filter(lift => within(lift.date, current) && !(lift.workoutId && shown.has(lift.workoutId)))
        .map(lift => ({ ...liftFigures(lift), date: lift.date })),
    },
    previous: trainingCounts(all.filter(session => within(session.date, previous))),
  };
}

/** Heaviest set per exercise at the same reps, so a heavier single is never compared with a set of ten. */
export function strengthProgress(rows: readonly ProgressLiftRow[], current: HealthProgressRange, previous: HealthProgressRange): HealthProgressStrength[] {
  const lifts = datedLifts(rows);
  const best = (period: HealthProgressRange) => {
    const result = new Map<string, DatedLift>();
    for (const lift of lifts) {
      if (!within(lift.date, period)) continue;
      const key = `${lift.exerciseKey}\u0000${lift.reps}`;
      const known = result.get(key);
      result.set(key, known && known.weightKg > lift.weightKg ? { ...known, exerciseName: lift.exerciseName } : lift);
    }
    return result;
  };
  const before = best(previous);
  return Array.from(best(current), ([key, lift]) => {
    const previousKg = before.get(key)?.weightKg ?? null;
    return {
      exerciseKey: lift.exerciseKey, exerciseName: lift.exerciseName, reps: lift.reps,
      previousKg, currentKg: lift.weightKg, changeKg: previousKg === null ? null : round2(lift.weightKg - previousKg),
    };
  }).sort((a, b) => a.exerciseName.localeCompare(b.exerciseName, 'en') || a.reps - b.reps);
}

export interface BuildProgressInput {
  readonly period: HealthProgressPeriod;
  readonly date: string;
  readonly today: string;
  readonly now: string;
  readonly targets: HealthProgressTargets;
  readonly rows: ProgressRows;
}

export function buildProgress({ period, date, today, now, targets, rows }: BuildProgressInput): HealthProgress {
  const { current, previous } = progressRanges(period, date, today);
  const context: BuildContext = { today, now, targets };
  const days = buildDays(rows, current, context);
  const previousDays = buildDays(rows, previous, context);
  const todayMetrics = rows.metrics.filter(row => row.metric_date === today);
  const { figures: todayFigures, active, resting } = dayBudget(todayMetrics, rows.meals.filter(row => row.day === today), today, context);
  const restingKcal = resting.known ? resting.kcal : null;
  const activeKcal = active.known ? active.kcal : null;
  return {
    period, periodKind: periodKinds[period], date, today, timeZone: 'Europe/Copenhagen', asOf: now,
    targetsBasis: 'current',
    current, previous, days, previousDays,
    summaries: summarize(days, previousDays),
    loggedDayBudget: { current: loggedBudget(days), previous: loggedBudget(previousDays) },
    energyBurned: { current: energyBurned(days), previous: energyBurned(previousDays) },
    todayBudget: todayFigures,
    todayBurn: {
      restingKcal, activeKcal, totalKcal: burned(restingKcal, activeKcal),
      restingAsOf: energyAsOf(todayMetrics, resting), activeAsOf: energyAsOf(todayMetrics, active),
    },
    targets,
    training: buildTraining(rows, current, previous),
    strength: strengthProgress(rows.lifts, current, previous),
  };
}

const number = (value: number, digits = 0) => new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(value);
const direction = (change: number) => change > 0 ? 'up' : change < 0 ? 'down' : 'unchanged';
type WeeklyFact = HealthWeeklyAssessment['facts'][number];

/** Factual lines only, built from a `7d` progress that ends yesterday. No advice and no model. */
export function weeklyFacts(progress: HealthProgress): HealthWeeklyAssessment {
  const facts: WeeklyFact[] = [];
  const missing: HealthWeeklyFactKey[] = [];
  const { current, previous, summaries, training, strength } = progress;

  const measured = (key: HealthWeeklyFactKey, metric: HealthProgressMetric, label: string, unit: WeeklyFact['unit'], digits: number,
    basis: (recorded: number) => string) => {
    const summary = summaries[metric];
    if (summary.current.average === null) { missing.push(key); return; }
    const change = summary.averageChange;
    const shown = change === null ? null : Number(change.toFixed(digits));
    const comparison = shown === null ? summary.previous.average === null ? 'no_previous' : 'not_comparable' : direction(shown);
    const suffix = unit === 'steps' ? '' : ` ${unit}`;
    const compared = comparison === 'no_previous' ? 'no data the week before'
      : comparison === 'not_comparable' ? 'not comparable with the week before'
        : comparison === 'unchanged' ? 'unchanged from the week before'
          : `${comparison} ${number(Math.abs(shown!), digits)}${suffix} from the week before`;
    facts.push({
      key, change: shown, unit, comparison,
      current: summary.current.average, previous: summary.previous.average,
      currentDays: summary.current.recordedDays, previousDays: summary.previous.recordedDays,
      text: `${label} ${number(summary.current.average, digits)}${suffix} ${basis(summary.current.recordedDays)}, ${compared}.`,
    });
  };
  const weighed = (count: number) => `on average (${count} ${count === 1 ? 'measurement' : 'measurements'})`;
  measured('fatMass', 'fatMassKg', 'Fat mass', 'kg', 1, weighed);
  measured('leanBodyMass', 'leanBodyMassKg', 'Lean body mass', 'kg', 1, weighed);
  measured('muscleMass', 'muscleMassKg', 'Muscle mass', 'kg', 1, weighed);
  measured('weight', 'weightKg', 'Weight', 'kg', 1, weighed);
  measured('activeKcal', 'activeKcal', 'Active energy', 'kcal', 0, count => `per day (${count} of ${current.days} days)`);
  measured('protein', 'proteinGrams', 'Protein', 'g', 0, count => `per logged day (${count} of ${current.days} days)`);
  measured('steps', 'steps', 'Steps', 'steps', 0, count => `per day (${count} of ${current.days} days)`);
  measured('sleep', 'sleepHours', 'Sleep', 'h', 1, count => `per night (${count} of ${current.days} nights)`);

  // With no session of any kind in either week there is nothing to tell "did not train" from "not recorded".
  const anySession = [training.current, training.previous].some(item => item.gymSessions + item.runs + item.otherSessions > 0);
  const counted = (key: 'gymSessions' | 'runs', one: string, many: string) => {
    if (!anySession) { missing.push(key); return; }
    const count = training.current[key];
    const before = training.previous[key];
    facts.push({
      key, change: count - before, unit: 'sessions', comparison: direction(count - before),
      current: count, previous: before, currentDays: null, previousDays: null,
      text: `${count} ${count === 1 ? one : many}, ${before} the week before.`,
    });
  };
  counted('gymSessions', 'gym session', 'gym sessions');
  counted('runs', 'run', 'runs');

  if (strength.length) {
    const matched = strength.filter(item => item.changeKg !== null);
    const heavier = matched.filter(item => item.changeKg! > 0).length;
    const lighter = matched.filter(item => item.changeKg! < 0).length;
    const comparison = !matched.length ? 'no_previous' : heavier && lighter ? 'mixed' : direction(heavier - lighter);
    facts.push({
      key: 'strength', change: null, unit: 'lifts', comparison,
      current: null, previous: null, currentDays: null, previousDays: null,
      lifts: { heavier, unchanged: matched.length - heavier - lighter, lighter },
      text: matched.length
        ? `Lifts compared at the same reps: ${heavier} heavier, ${matched.length - heavier - lighter} unchanged, ${lighter} lighter.`
        : 'No lift was logged at the same reps in both weeks.',
    });
  } else missing.push('strength');

  return { current, previous, facts, missing };
}
