// Pure guided-view state machine, calendar-month bounds, muscle matching, and coverage checks for Health.
// No language parsing, no invented records, and no silent substitution of rolling 30 days for calendar last month.
import { addDays, dayKey, daysBetween, loggedKind, trainingDay, weekStart } from "../home/home-data.mjs";
import { rolling } from "./health-math.mjs";

/** Canonical muscle group choices (mirrors apps/windows/src/chat/health-data.ts). */
export const DEFAULT_MUSCLE_GROUPS = Object.freeze([
  "Chest", "Back", "Shoulders", "Biceps", "Triceps", "Forearms",
  "Core", "Glutes", "Quads", "Hamstrings", "Calves", "Cardio",
]);

/** Fixed generic reasons thrown when a guided Health view cannot be shown. */
export const GUIDE_ERRORS = Object.freeze({
  BUSY: "Finish the current edit or form first.",
  INVALID_TOPIC: "That data view is unavailable.",
  INVALID_PERIOD: "That period is unavailable in Health.",
  INVALID_FILTER: "That filter is unavailable for this view.",
  INVALID_MUSCLE: "That muscle group is not a valid choice.",
  LOAD_FAILED: "Health data could not be loaded.",
  INCOMPLETE_COVERAGE: "Loaded health history does not cover that period.",
  NO_SLEEP_DATA: "No sleep data is synced for that period.",
  NO_SLEEP_TREND: "Not enough sleep data for a trend in that period.",
  NO_STEPS_TODAY: "No steps are synced for today.",
  NO_STEPS_DATA: "No steps are synced for that period.",
  PANEL_HIDDEN: "The requested Health panel is hidden.",
});

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const pad = n => String(n).padStart(2, "0");

/** Exact calendar bounds of the month preceding `today` (YYYY-MM-01 through the real last day of that month).
 * @param {string} today YYYY-MM-DD */
export function calendarLastMonth(today) {
  if (typeof today !== "string" || !ISO_DAY.test(today)) {
    throw new Error("Invalid reference date.");
  }
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const lastDay = new Date(prevYear, prevMonth, 0).getDate();
  const ym = `${prevYear}-${pad(prevMonth)}`;
  return { from: `${ym}-01`, to: `${ym}-${pad(lastDay)}`, month: ym, days: lastDay };
}

/** Daily window inside the loaded 365-day array for a rolling span, a selected day, this calendar week or month, or true
 * calendar `last_month`.
 * @param {string} today YYYY-MM-DD
 * @param {"day"|"week"|"month"|7|30|90|365|"last_month"} span
 * @param {string} [selected] the day shown by "day" */
export function windowBounds(today, span, selected) {
  const year = daysBetween(addDays(today, -364), today);
  if (span === "day" || span === "week" || span === "month") {
    const from = span === "day" ? (selected && year.includes(selected) ? selected : today) : span === "week" ? weekStart(today) : today.slice(0, 8) + "01";
    const to = span === "day" ? from : today;
    const first = year.indexOf(from), last = year.indexOf(to);
    return { year, days: year.slice(first, last + 1), first, last, end: last + 1, from, to, month: span === "month" ? today.slice(0, 7) : null, bounded: true, coveredByYear: true };
  }
  if (span === "last_month") {
    const { from, to, month } = calendarLastMonth(today);
    const first = year.indexOf(from);
    const last = year.indexOf(to);
    if (first < 0 || last < first) {
      return { year, days: [], first: -1, last: -1, end: 0, from, to, month, bounded: true, coveredByYear: false };
    }
    return {
      year, days: year.slice(first, last + 1), first, last, end: last + 1,
      from, to, month, bounded: true, coveredByYear: true,
    };
  }
  const days = year.slice(-span);
  const first = year.length - days.length;
  return {
    year, days, first, last: year.length - 1, end: year.length,
    from: days[0], to: days[days.length - 1], month: null, bounded: false, coveredByYear: true,
  };
}

/** Exact case-insensitive match against the app's real muscle choices (no synonym guessing or language parsing).
 * @param {unknown} raw
 * @param {readonly string[]} [choices]
 * @returns {{ ok: true, muscle: string } | { ok: false }} */
export function matchMuscleGroup(raw, choices = DEFAULT_MUSCLE_GROUPS) {
  if (raw === undefined || raw === null) return { ok: true, muscle: "" };
  if (typeof raw !== "string") return { ok: false };
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return { ok: false };
  const hit = choices.find(name => name.toLowerCase() === normalized);
  return hit ? { ok: true, muscle: hit } : { ok: false };
}

/** Local YYYY-MM-DD of an ISO timestamp, or "" when invalid. @param {unknown} iso */
export function localDayOfIso(iso) {
  const at = new Date(String(iso ?? ""));
  return Number.isNaN(at.getTime()) ? "" : dayKey(at);
}

/** Whether a paginated `healthQuery` result completely covers `from..to`.
 * @param {{ items?: unknown[], partial?: boolean, from?: string, to?: string } | undefined} rows
 * @param {string} from @param {string} to */
export function rowsCoverPeriod(rows, from, to) {
  if (!rows || !Array.isArray(rows.items)) return false;
  if (rows.partial !== false) return false;
  if (typeof rows.from !== "string" || typeof rows.to !== "string") return false;
  return rows.from <= from && rows.to >= to;
}

/** Whether a newest-first `GET /health/workouts` result completely covers `from..to`.
 * When `hasMore` is true, coverage is guaranteed only if returned rows reach strictly before `addDays(from, -1)`
 * so UTC-to-local midnight boundary shifts cannot hide a workout inside `from..to`.
 * @param {{ items?: { startedAt?: string, deletedAt?: string | null }[], hasMore?: boolean } | undefined} log
 * @param {string} from @param {string} to */
export function workoutLogCoversPeriod(log, from, to) {
  if (!log || !Array.isArray(log.items)) return false;
  if (typeof log.hasMore !== "boolean") return false;
  if (!log.hasMore) return true;
  if (!from || !to || from > to) return false;
  let oldest = "";
  for (const item of log.items) {
    if (item?.deletedAt) continue;
    const day = localDayOfIso(item?.startedAt);
    if (!day) continue;
    if (!oldest || day < oldest) oldest = day;
  }
  const safeBoundary = addDays(from, -1);
  return !!oldest && oldest < safeBoundary;
}

/** Filter logged workouts by inclusive local date bounds and optional canonical muscle group.
 * @template {{ startedAt: string, deletedAt?: string | null, muscleGroups?: string[] }} T
 * @param {T[]} items
 * @param {{ from?: string, to?: string, muscle?: string }} options
 * @returns {T[]} */
export function filterWorkoutLog(items, { from = "", to = "", muscle = "" } = {}) {
  return (items ?? []).filter(workout => {
    // A Cardio-only entry counts towards no muscle but stays listed, so it can be changed or removed.
    if (workout.deletedAt || !(loggedKind(workout) || workout.muscleGroups?.length)) return false;
    const day = trainingDay(workout.startedAt);
    if (!day) return false;
    if (from && day < from) return false;
    if (to && day > to) return false;
    if (!muscle) return true;
    if (muscle === "No muscle group") return !workout.muscleGroups?.length;
    return Array.isArray(workout.muscleGroups) && workout.muscleGroups.includes(muscle);
  });
}

function dailyValues(rows, dateField, days, valueOf) {
  const byDay = new Map();
  for (const row of rows ?? []) {
    const v = valueOf(row);
    if (typeof v === "number" && Number.isFinite(v)) {
      byDay.set(String(row[dateField] ?? "").slice(0, 10), v);
    }
  }
  return days.map(day => byDay.get(day) ?? null);
}

/** Count synced sleep nights and rendered 7-night rolling-average points inside the target period.
 * @param {Record<string, unknown>[]} items @param {string} today @param {7|30|90|365|"last_month"} span */
export function hasSleepTrendData(items, today, span) {
  const bounds = windowBounds(today, span);
  if (!bounds.coveredByYear || !bounds.days.length) return { nights: 0, trendPoints: 0 };
  const yearValues = dailyValues(items, "sleep_date", bounds.year, row => row.total_sleep_hours ?? row.asleep_hours);
  const nights = yearValues.slice(bounds.first, bounds.end).filter(v => v !== null).length;
  const trendPoints = rolling(yearValues, 7).slice(bounds.first, bounds.end).filter(v => v !== null).length;
  return { nights, trendPoints };
}

/** Check whether actual synced step readings exist for the requested period.
 * For `today`, requires a non-null reading on `today` itself rather than any earlier day in the week.
 * @param {Record<string, unknown>[]} items @param {string} today @param {"today"|"week"|"month"|"last_month"} period @param {7|30|90|365|"last_month"} span */
export function stepsValueForPeriod(items, today, period, span) {
  const bounds = windowBounds(today, span);
  if (!bounds.coveredByYear || !bounds.days.length) return { hasData: false, todaySteps: null };
  const yearValues = dailyValues(items, "metric_date", bounds.year, row => row.value ?? row.avg_value);
  const todayIndex = bounds.year.indexOf(today);
  const todaySteps = todayIndex >= 0 ? yearValues[todayIndex] : null;
  if (period === "today") return { hasData: todaySteps !== null, todaySteps };
  const values = yearValues.slice(bounds.first, bounds.end);
  return { hasData: values.some(v => v !== null), todaySteps };
}

const TRAINING_PERIODS = Object.freeze({ week: 7, month: 30, last_month: "last_month" });
const SLEEP_PERIODS = Object.freeze({ week: 7, month: 30, last_month: "last_month" });
const STEPS_PERIODS = Object.freeze({ today: 7, week: 7, month: 30, last_month: "last_month" });

/**
 * Pure idempotent resolver invoked on each ~80ms guided-view poll.
 * Validates inputs before touching native UI state; returns `null` while transitioning or loading,
 * throws a fixed generic `Error` when impossible, or returns the target `HTMLElement` to highlight.
 *
 * @template E
 * @param {"training"|"sleep"|"steps"} topic
 * @param {{ topic?: string, period?: string, muscle?: string }} request
 * @param {{
 *   today: string,
 *   tab: string,
 *   span: "day"|"week"|"month"|7|30|90|365|"last_month",
 *   muscle: string,
 *   sessionFilter: "all"|"gym"|"run"|"other",
 *   busy: boolean,
 *   hiddenPanels: readonly string[],
 *   muscleChoices?: readonly string[],
 *   setTab: (tab: "overview"|"training"|"steps"|"sleep"|"nutrition"|"body") => void,
 *   setSpan: (span: 7|30|90|365|"last_month") => void,
 *   setMuscle: (muscle: string) => void,
 *   setSessionFilter: (filter: "all"|"gym"|"run"|"other") => void,
 *   readWorkouts: () => { loading: boolean, error?: string, data?: any },
 *   readWorkoutLog: () => { loading: boolean, error?: string, data?: any },
 *   readSleep: () => { loading: boolean, error?: string, data?: any },
 *   readSteps: () => { loading: boolean, error?: string, data?: any },
 *   findPanel: (title: string) => E | null,
 * }} ctx
 * @returns {E | null}
 */
export function resolveHealthGuide(topic, request, ctx) {
  if (ctx.busy) throw new Error(GUIDE_ERRORS.BUSY);

  if (topic === "training") {
    const period = request?.period ?? "month";
    if (!Object.prototype.hasOwnProperty.call(TRAINING_PERIODS, period)) {
      throw new Error(GUIDE_ERRORS.INVALID_PERIOD);
    }
    const targetSpan = TRAINING_PERIODS[period];
    const muscleMatch = matchMuscleGroup(request?.muscle, ctx.muscleChoices ?? DEFAULT_MUSCLE_GROUPS);
    if (!muscleMatch.ok) throw new Error(GUIDE_ERRORS.INVALID_MUSCLE);
    const targetMuscle = muscleMatch.muscle;
    const bounds = windowBounds(ctx.today, targetSpan);
    if (!bounds.coveredByYear) throw new Error(GUIDE_ERRORS.INCOMPLETE_COVERAGE);

    let changed = false;
    if (ctx.tab !== "training") { ctx.setTab("training"); changed = true; }
    if (ctx.span !== targetSpan) { ctx.setSpan(targetSpan); changed = true; }
    if (ctx.muscle !== targetMuscle) { ctx.setMuscle(targetMuscle); changed = true; }
    if (!targetMuscle && ctx.sessionFilter !== "all") { ctx.setSessionFilter("all"); changed = true; }
    if (changed) return null;

    const panelTitle = targetMuscle ? "Workout log" : "Sessions";
    if (ctx.hiddenPanels.includes(panelTitle)) throw new Error(GUIDE_ERRORS.PANEL_HIDDEN);

    const log = ctx.readWorkoutLog();
    if (targetMuscle) {
      if (log.loading) return null;
      if (log.error || !log.data) throw new Error(GUIDE_ERRORS.LOAD_FAILED);
      if (!workoutLogCoversPeriod(log.data, bounds.from, bounds.to)) {
        throw new Error(GUIDE_ERRORS.INCOMPLETE_COVERAGE);
      }
    } else {
      const workouts = ctx.readWorkouts();
      if (workouts.loading || log.loading) return null;
      if (workouts.error || !workouts.data || log.error || !log.data) {
        throw new Error(GUIDE_ERRORS.LOAD_FAILED);
      }
      if (!rowsCoverPeriod(workouts.data, bounds.from, bounds.to) || !workoutLogCoversPeriod(log.data, bounds.from, bounds.to)) {
        throw new Error(GUIDE_ERRORS.INCOMPLETE_COVERAGE);
      }
    }
    return ctx.findPanel(panelTitle) ?? null;
  }

  if (topic === "sleep") {
    if (request?.muscle !== undefined && request?.muscle !== null) {
      throw new Error(GUIDE_ERRORS.INVALID_FILTER);
    }
    const period = request?.period ?? "month";
    if (!Object.prototype.hasOwnProperty.call(SLEEP_PERIODS, period)) {
      throw new Error(GUIDE_ERRORS.INVALID_PERIOD);
    }
    const targetSpan = SLEEP_PERIODS[period];
    const bounds = windowBounds(ctx.today, targetSpan);
    if (!bounds.coveredByYear) throw new Error(GUIDE_ERRORS.INCOMPLETE_COVERAGE);

    let changed = false;
    if (ctx.tab !== "sleep") { ctx.setTab("sleep"); changed = true; }
    if (ctx.span !== targetSpan) { ctx.setSpan(targetSpan); changed = true; }
    if (changed) return null;

    if (ctx.hiddenPanels.includes("Trend")) throw new Error(GUIDE_ERRORS.PANEL_HIDDEN);

    const sleep = ctx.readSleep();
    if (sleep.loading) return null;
    if (sleep.error || !sleep.data) throw new Error(GUIDE_ERRORS.LOAD_FAILED);
    if (!rowsCoverPeriod(sleep.data, bounds.from, bounds.to)) {
      throw new Error(GUIDE_ERRORS.INCOMPLETE_COVERAGE);
    }
    const { nights, trendPoints } = hasSleepTrendData(sleep.data.items, ctx.today, targetSpan);
    if (nights === 0) throw new Error(GUIDE_ERRORS.NO_SLEEP_DATA);
    if (trendPoints === 0) throw new Error(GUIDE_ERRORS.NO_SLEEP_TREND);
    return ctx.findPanel("Trend") ?? null;
  }

  if (topic === "steps") {
    if (request?.muscle !== undefined && request?.muscle !== null) {
      throw new Error(GUIDE_ERRORS.INVALID_FILTER);
    }
    const period = request?.period ?? "today";
    if (!Object.prototype.hasOwnProperty.call(STEPS_PERIODS, period)) {
      throw new Error(GUIDE_ERRORS.INVALID_PERIOD);
    }
    const targetSpan = STEPS_PERIODS[period];
    const bounds = windowBounds(ctx.today, targetSpan);
    if (!bounds.coveredByYear) throw new Error(GUIDE_ERRORS.INCOMPLETE_COVERAGE);

    let changed = false;
    if (ctx.tab !== "steps") { ctx.setTab("steps"); changed = true; }
    if (ctx.span !== targetSpan) { ctx.setSpan(targetSpan); changed = true; }
    if (changed) return null;

    if (ctx.hiddenPanels.includes("Every day")) throw new Error(GUIDE_ERRORS.PANEL_HIDDEN);

    const steps = ctx.readSteps();
    if (steps.loading) return null;
    if (steps.error || !steps.data) throw new Error(GUIDE_ERRORS.LOAD_FAILED);
    if (!rowsCoverPeriod(steps.data, bounds.from, bounds.to)) {
      throw new Error(GUIDE_ERRORS.INCOMPLETE_COVERAGE);
    }
    const { hasData } = stepsValueForPeriod(steps.data.items, ctx.today, period, targetSpan);
    if (!hasData) {
      throw new Error(period === "today" ? GUIDE_ERRORS.NO_STEPS_TODAY : GUIDE_ERRORS.NO_STEPS_DATA);
    }
    return ctx.findPanel("Every day") ?? null;
  }

  throw new Error(GUIDE_ERRORS.INVALID_TOPIC);
}
