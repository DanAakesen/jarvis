import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { historyStart } from "./guided-health.mjs";
import { addDays, daysBetween } from "../home/home-data.mjs";
import { listReport, sampleLifts, sampleWorkouts, type Lift, type QueryPage, type Row, type Workout } from "../chat/health-data";

import { HealthStore, reportKey, type Read } from "./health-store";
export { HealthStore, reportKey, type Read };

export const pending = (read: Read<unknown>) => read.loading && !read.quiet;
export type Rows = { items: Row[]; synced: string | null; partial: boolean; from?: string; to?: string };
export type WorkoutLogReport = { items: Workout[]; hasMore?: boolean };
type Page = QueryPage<Row> & { freshness?: { sourceProcessedCommittedAt?: string | null } };
export type Span = "day" | "week" | "month" | "year" | "last_month";
export type HealthScope = { store: HealthStore; account: string | null; today: string; span: Span; /** The day "day" shows; today when absent. */ day?: string };
export const HealthContext = createContext<HealthScope | null>(null);
export const useHealth = () => useContext(HealthContext)!;
/** At least the last 365 days, oldest first. One request may span at most 366 days. */
export const yearOf = (today: string) => daysBetween(historyStart(today), today);

/** Stable store key for a `useRows` query so callers can inspect live read state without triggering extra fetches. */
export function rowsKey(account: string | null, today: string, source: string, extra: Record<string, string | boolean> = {}, wide = true) {
  const dated = source !== "daily.health.lifts";
  const parameters = { source, ...extra, ...(dated ? { startDate: historyStart(today), endDate: today } : {}) };
  return reportKey(account, "healthQuery", { ...parameters, limit: wide ? 500 : 100 }, today);
}
export const WORKOUT_LOG_PARAMS = { limit: "500" } as const;

/** A read kept in the page's store under a key. */
export function useStored<T>(key: string, load: () => Promise<T>, copy?: { slot: string; valid: (value: T) => boolean }) {
  const { store } = useHealth();
  useEffect(() => store.watch(key, load, copy), [store, key]);
  const state = useSyncExternalStore(store.subscribe, () => store.get<T>(key));
  return { ...state, refresh: () => store.refresh(key) };
}
export type Stored<T> = ReturnType<typeof useStored<T>>;

/** All rows of one health source for the last year, following the cursor. */
export function useRows(source: string, extra: Record<string, string | boolean> = {}, wide = true): Stored<Rows> {
  const { account, today } = useHealth();
  const dated = source !== "daily.health.lifts";
  const from = dated ? historyStart(today) : undefined;
  const to = dated ? today : undefined;
  const parameters = { source, ...extra, ...(dated ? { startDate: from!, endDate: to! } : {}) };
  const validRow = (row: Row) => row && typeof row === "object" && !Array.isArray(row) &&
    (!extra.metric || row.metric_name === undefined || row.metric_name === extra.metric);
  return useStored<Rows>(rowsKey(account, today, source, extra, wide), async () => {
    const api = window.jarvisWindow;
    if (!api) return { items: sampleRows(source, String(extra.metric ?? ""), today), synced: null, partial: false, ...(dated ? { from, to } : {}) };
    if (!account) throw new Error("Sign in to load your health data.");
    const items: Row[] = [];
    let cursor: unknown, synced: string | null = null;
    for (let page = 0; page < 8; page++) {
      const report = await api.workspace<Page>("healthQuery", { ...parameters, limit: wide ? 500 : 100, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(report?.items) || typeof report.coverage?.hasMore !== "boolean" || report.coverage.hasMore && !report.coverage.next) throw new Error("Jarvis returned an incomplete report. Refresh to try again.");
      if (!report.items.every(validRow)) throw new Error("Jarvis returned an unexpected health reading.");
      items.push(...report.items);
      synced ??= report.freshness?.sourceProcessedCommittedAt ?? null;
      cursor = report.coverage.hasMore ? report.coverage.next : undefined;
      if (!cursor) break;
    }
    return { items, synced, partial: !!cursor, ...(dated ? { from, to } : {}) };
  }, {
    slot: [source, extra.metric].filter(Boolean).join("."),
    valid: rows => rows?.from === from && rows?.to === to && typeof rows.partial === "boolean" &&
      (rows.synced === null || typeof rows.synced === "string") && Array.isArray(rows.items) &&
      rows.items.every(validRow),
  });
}
/** One daily measurement for the last year. A measurement the phone does not sync reads as no rows. */
export const useMetric = (metric: string) => useRows("daily.health.metrics", { metric });

/** A single report such as the targets or the workout log. */
export function useReport<T>(operation: string, parameters: Record<string, string | number | boolean>, preview: () => T, validate: (value: T) => boolean): Stored<T> {
  const { account, today } = useHealth();
  return useStored<T>(reportKey(account, operation, parameters, today), async () => {
    const api = window.jarvisWindow;
    if (api && !account) throw new Error("Sign in to load your health data.");
    const data = api ? await api.workspace<T>(operation, { ...parameters, fresh: true }) : preview();
    if (!validate(data)) throw new Error("Jarvis returned an incomplete report. Refresh to try again.");
    return data;
  }, { slot: operation === "healthHistory" ? operation + "." + parameters.metric : operation, valid: validate });
}

export type Targets = { targets: Record<string, number | null> };
const targetsReport = (value: Targets) => !!value?.targets && typeof value.targets === "object" && !Array.isArray(value.targets) && Object.values(value.targets).every(n => n === null || Number.isFinite(n));
const workoutLogReport = (value: WorkoutLogReport) => listReport(value) && value.items.every(item => typeof item?.id === "string" && typeof item.startedAt === "string") && (value.hasMore === undefined || typeof value.hasMore === "boolean");
export const useTrainingTargets = () => useReport<Targets>("trainingTargets", {}, () => ({ targets: { gymSessionsPerWeek: 3, runSessionsPerWeek: 2, dailySteps: 8000 } }), targetsReport);
export const useNutritionTargets = () => useReport<Targets>("nutritionTargets", {}, () => ({ targets: { restingKcal: 1900, deficitKcal: 200, proteinGrams: 130 } }), targetsReport);
export const useWorkoutLog = () => useReport<WorkoutLogReport>("workoutLog", WORKOUT_LOG_PARAMS, () => ({ ...sampleWorkouts(), hasMore: false }), workoutLogReport);
/** Every max lift, from the server, whichever device logged it. */
export function useLifts() {
  const read = useRows("daily.health.lifts", {}, false);
  const data = useMemo(() => read.data && { ...read.data, items: read.data.items as unknown as Lift[] }, [read.data]);
  return { ...read, data };
}

/** The value of each day in a list; null where there is no reading. */
export function valuesOf(rows: Row[] | undefined, field: string, days: string[], value: (row: Row) => unknown = row => row.value ?? row.avg_value) {
  const byDay = new Map<string, number>();
  for (const row of rows ?? []) { const v = value(row); if (typeof v === "number" && Number.isFinite(v)) byDay.set(String(row[field]).slice(0, 10), v); }
  return days.map(day => byDay.get(day) ?? null);
}

/** Heart rate per minute of one workout, from its first sample. Minutes without a sample stay empty. The vault keeps the minutes under the name `heart_rate_data` (the iPhone app reads the same name). */
export async function heartRate(id: string): Promise<{ rates: (number | null)[]; partial: boolean }> {
  const api = window.jarvisWindow;
  if (!api) return { rates: Array.from({ length: 46 }, (_, i) => Math.round(104 + 34 * Math.abs(Math.sin(i / 3.1)) + i * .3 + 9 * noise(i, id.length))), partial: false };
  const minutes = new Map<number, number>();
  let cursor: unknown;
  for (let page = 0; page < 15; page++) {
    const report = await api.workspace<QueryPage<Row>>("healthQuery", { source: "daily.health.heart-rate", workoutId: id, metric: "heart_rate_data", limit: 100, cursor });
    for (const row of report.items) {
      const minute = Math.floor(Date.parse(String(row.sample_minute)) / 60000);
      if (Number.isFinite(minute) && typeof row.avg_value === "number") minutes.set(minute, row.avg_value);
    }
    cursor = report.coverage.hasMore ? report.coverage.next : undefined;
    if (!cursor) break;
  }
  if (!minutes.size) return { rates: [], partial: false };
  const start = Math.min(...minutes.keys()), span = Math.max(...minutes.keys()) - start + 1;
  return { rates: Array.from({ length: Math.min(span, 1500) }, (_, i) => minutes.get(start + i) ?? null), partial: !!cursor || span > 1500 };
}

// Preview data for the window without a signed-in account: generated, neutral, and the same on every run.
const noise = (index: number, salt: number) => { const x = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453; return x - Math.floor(x); };
const round = (value: number, digits = 0) => Math.round(value * 10 ** digits) / 10 ** digits;
export function sampleRows(source: string, metric: string, today: string): Row[] {
  const days = yearOf(today), weekday = (day: string) => (new Date(day + "T12:00:00").getDay() + 6) % 7;
  const trains = (day: string, i: number) => [0, 1, 3, 4].includes(weekday(day)) ? noise(i, 3) > .22 ? "gym" : null : [2, 5].includes(weekday(day)) && noise(i, 4) > .4 ? "run" : null;
  if (source === "daily.health.lifts") return sampleLifts().items as unknown as Row[];
  if (source === "daily.health.sleep") return days.map((day, i) => {
    const total = 6.2 + noise(i, 5) * 1.9, deep = .8 + noise(i, 6) * .7, rem = 1.2 + noise(i, 7) * .7, awake = .15 + noise(i, 8) * .4;
    const start = new Date(addDays(day, -1) + "T22:40:00"); start.setMinutes(start.getMinutes() + Math.round(noise(i, 9) * 85));
    const end = new Date(start.getTime() + (total + awake) * 3_600_000);
    return { sleep_date: day, sleep_start: start.toISOString(), sleep_end: end.toISOString(), total_sleep_hours: round(total, 2), deep_hours: round(deep, 2), rem_hours: round(rem, 2), core_hours: round(total - deep - rem, 2), awake_hours: round(awake, 2), in_bed_hours: round(total + awake, 2) };
  });
  if (source === "daily.health.workouts") return days.flatMap((day, i) => {
    const kind = trains(day, i);
    if (!kind) return [];
    const minutes = kind === "gym" ? 48 + noise(i, 10) * 26 : 30 + noise(i, 11) * 28, km = kind === "run" ? minutes / (5.2 + noise(i, 12) * .7 - i * .0008) : null;
    return [{ id: "sample-" + day, workout_type: kind === "gym" ? "Traditional Strength Training" : "Running", workout_date: day, start_at: day + (kind === "gym" ? "T17:30:00" : "T06:40:00"), duration_seconds: Math.round(minutes * 60),
      active_energy_value: Math.round(minutes * (kind === "gym" ? 6.4 : 10.6)), active_energy_unit: "kcal", distance_value: km === null ? null : Math.round(km * 1000), distance_unit: km === null ? null : "m",
      avg_heart_rate: Math.round(kind === "gym" ? 118 + noise(i, 13) * 14 : 144 + noise(i, 13) * 10), max_heart_rate: Math.round(kind === "gym" ? 150 + noise(i, 14) * 16 : 166 + noise(i, 14) * 12) }];
  });
  if (source === "daily.nutrition.days") return days.flatMap((day, i) => Math.floor(i / 19) % 3 === 1 && noise(i, 15) > .2 || i > days.length - 4 && i < days.length - 1
    ? [{ meal_date: day, meal_count: 3, energy_kcal: Math.round(1950 + noise(i, 16) * 520), protein_grams: Math.round(105 + noise(i, 17) * 45), carbohydrates_grams: Math.round(190 + noise(i, 18) * 70), fat_grams: Math.round(58 + noise(i, 19) * 24) }] : []);
  const daily: Record<string, (day: string, i: number) => number | null> = {
    step_count: (_, i) => Math.round(4800 + noise(i, 1) * 7200),
    active_energy_burned: (day, i) => Math.round(360 + noise(i, 2) * 260 + (trains(day, i) ? 330 : 0)),
    basal_energy_burned: (_, i) => Math.round(1840 + noise(i, 20) * 70),
    resting_heart_rate: (_, i) => Math.round(56 - i * .008 + noise(i, 21) * 5),
    heart_rate_variability: (_, i) => Math.round(46 + noise(i, 22) * 24),
    vo2_max: (_, i) => i % 6 ? null : round(44.6 + i * .006 + noise(i, 23) * .5, 1),
    body_mass: (_, i) => i % 3 ? null : round(80.4 - i * .008 + noise(i, 24) * .7, 1),
    body_fat_percentage: (_, i) => i % 3 ? null : round(20.1 - i * .007 + noise(i, 25) * .5, 1),
    walking_running_distance: (_, i) => Math.round((4800 + noise(i, 1) * 7200) * .74),
    flights_climbed: (_, i) => Math.round(4 + noise(i, 26) * 14),
  };
  const units: Record<string, string> = { body_mass: "kg", body_fat_percentage: "%", walking_running_distance: "m", active_energy_burned: "kcal", basal_energy_burned: "kcal" };
  const make = daily[metric];
  return make ? days.flatMap((day, i) => { const value = make(day, i); return value === null ? [] : [{ metric_name: metric, metric_date: day, value, unit: units[metric] ?? "count" }]; }) : [];
}
