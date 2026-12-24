// Preview data for the window without a signed-in account, shaped like the server's answer. Generated and neutral.
import type { HealthProgress, HealthProgressDay, HealthProgressMetric, HealthProgressSession, HealthProgressSummary, HealthWeeklyAssessment, HealthWeeklyFactKey, WorkoutMuscleGroup } from "@jarvis/contracts";
import { addDays, daysBetween, weekStart } from "../home/home-data.mjs";
import { sampleRows } from "./health-read";
import type { ProgressQuery } from "./progress-data";

const targets = { restingKcal: 1900, deficitKcal: 200, proteinGrams: 130, steps: 8000, sleepHours: 8, gymSessionsPerWeek: 3, runsPerWeek: 2 };
const round = (value: number) => Math.round(value * 100) / 100;

function ranges(period: ProgressQuery["period"], date: string, today: string) {
  const earlier = (a: string, b: string) => a < b ? a : b;
  const range = (from: string, to: string) => ({ from, to, days: daysBetween(from, to).length });
  if (period === "week") {
    const monday = weekStart(date), current = range(monday, earlier(addDays(monday, 6), today));
    return { current, previous: range(addDays(monday, -7), addDays(monday, current.days - 8)) };
  }
  if (period === "month") {
    const first = date.slice(0, 7) + "-01", end = addDays(addDays(first, 31).slice(0, 7) + "-01", -1);
    const current = range(first, earlier(end, today)), before = addDays(first, -1), start = before.slice(0, 7) + "-01";
    return { current, previous: range(start, earlier(addDays(start, current.days - 1), before)) };
  }
  const days = period === "day" ? 1 : period === "7d" ? 7 : 30;
  return { current: range(addDays(date, 1 - days), date), previous: range(addDays(date, 1 - 2 * days), addDays(date, -days)) };
}

function dayMaker(today: string) {
  const byDay = (source: string, metric: string, field: string, value: string) =>
    new Map(sampleRows(source, metric, today).map(row => [String(row[field]), row[value] as number]));
  const metric = (name: string) => byDay("daily.health.metrics", name, "metric_date", "value");
  const active = metric("active_energy_burned"), basal = metric("basal_energy_burned"), steps = metric("step_count");
  const weight = metric("body_mass"), fat = metric("body_fat_percentage"), sleep = byDay("daily.health.sleep", "", "sleep_date", "total_sleep_hours");
  const meals = new Map(sampleRows("daily.nutrition.days", "", today).map(row => [String(row.meal_date), row]));
  return (date: string): HealthProgressDay => {
    const meal = meals.get(date), activeKcal = active.get(date) ?? null, restingKcal = basal.get(date) ?? null;
    const budgetKcal = activeKcal === null ? null : targets.restingKcal + activeKcal - targets.deficitKcal;
    const eatenKcal = meal ? meal.energy_kcal as number : date === today ? 0 : null;
    const weightKg = weight.get(date) ?? null, bodyFatPercent = fat.get(date) ?? null;
    return {
      date, partial: date === today, activeKcal, restingKcal, burnedKcal: activeKcal === null || restingKcal === null ? null : activeKcal + restingKcal,
      eatenKcal, mealsLogged: meal ? meal.meal_count as number : 0, proteinGrams: meal ? meal.protein_grams as number : date === today ? 0 : null, unknownProteinMeals: 0,
      budgetKcal, leftKcal: budgetKcal === null || eatenKcal === null ? null : budgetKcal - eatenKcal,
      steps: steps.get(date) ?? null, sleepHours: sleep.get(date) ?? null, weightKg, bodyFatPercent,
      fatMassKg: weightKg === null || bodyFatPercent === null ? null : round(weightKg * bodyFatPercent / 100),
      leanBodyMassKg: weightKg === null || bodyFatPercent === null ? null : round(weightKg * (1 - bodyFatPercent / 100)),
      muscleMassKg: null, excludedReadings: [],
    };
  };
}

const metrics: HealthProgressMetric[] = ["activeKcal", "eatenKcal", "proteinGrams", "steps", "sleepHours", "weightKg", "bodyFatPercent", "fatMassKg", "leanBodyMassKg", "muscleMassKg"];
const cumulative = new Set<HealthProgressMetric>(["activeKcal", "eatenKcal", "proteinGrams", "steps", "sleepHours"]);

function stat(days: readonly HealthProgressDay[], metric: HealthProgressMetric) {
  const food = metric === "eatenKcal" || metric === "proteinGrams";
  const values = days.filter(day => !food || day.mealsLogged > 0).map(day => day[metric]).filter((v): v is number => v !== null);
  const total = values.reduce((a, b) => a + b, 0);
  return { total: values.length && cumulative.has(metric) ? round(total) : null, average: values.length ? round(total / values.length) : null, recordedDays: values.length };
}

function summarize(days: readonly HealthProgressDay[], before: readonly HealthProgressDay[]) {
  return Object.fromEntries(metrics.map(metric => {
    const current = stat(days, metric), previous = stat(before, metric);
    return [metric, { current, previous, averageChange: current.average === null || previous.average === null ? null : round(current.average - previous.average) }];
  })) as Record<HealthProgressMetric, HealthProgressSummary>;
}

function loggedBudget(days: readonly HealthProgressDay[]) {
  const logged = days.filter(day => day.mealsLogged > 0 && day.budgetKcal !== null && day.eatenKcal !== null);
  const sum = (key: "budgetKcal" | "eatenKcal") => logged.length ? logged.reduce((a, day) => a + day[key]!, 0) : null;
  const budgetKcal = sum("budgetKcal"), eatenKcal = sum("eatenKcal");
  return { days: logged.length, dates: logged.map(day => day.date), budgetKcal, eatenKcal, leftKcal: budgetKcal === null || eatenKcal === null ? null : budgetKcal - eatenKcal };
}

function burnedTotals(days: readonly HealthProgressDay[]) {
  const known = days.filter(day => day.burnedKcal !== null);
  const sum = (key: "restingKcal" | "activeKcal" | "burnedKcal") => known.length ? known.reduce((a, day) => a + day[key]!, 0) : null;
  return { days: known.length, dates: known.map(day => day.date), restingKcal: sum("restingKcal"), activeKcal: sum("activeKcal"), totalKcal: sum("burnedKcal") };
}

const splits: [string, WorkoutMuscleGroup[], [string, number, number, number][]][] = [
  ["Push", ["Chest", "Shoulders", "Triceps"], [["Bench Press", 80, 5, 3], ["Overhead Press", 50, 6, 3]]],
  ["Pull", ["Back", "Biceps"], [["Barbell Row", 70, 8, 3]]],
  ["Legs", ["Quads", "Glutes", "Hamstrings"], [["Back Squat", 100, 5, 3]]],
];

function sessions(today: string, from: string, to: string): HealthProgressSession[] {
  return sampleRows("daily.health.workouts", "", today).filter(row => String(row.workout_date) >= from && String(row.workout_date) <= to).map((row, i) => {
    const run = row.workout_type === "Running", [name, groups, lifts] = splits[i % 3];
    return {
      id: String(row.id), date: String(row.workout_date), startedAt: new Date(String(row.start_at)).toISOString(), name: run ? "Easy run" : name, category: run ? "run" : "gym",
      source: run ? "apple_health" : "both", appleWorkoutId: String(row.id), jarvisWorkoutId: run ? null : "log-" + row.id,
      durationMinutes: Math.round(Number(row.duration_seconds) / 60), activeKcal: Number(row.active_energy_value),
      muscleGroups: run ? [] : groups, lifts: run ? [] : lifts.map(([exerciseName, weightKg, reps, sets]) => ({ exerciseName, weightKg, reps, sets })),
    };
  });
}

const counts = (list: HealthProgressSession[]) => ({
  gymSessions: list.filter(s => s.category === "gym").length, runs: list.filter(s => s.category === "run").length, otherSessions: 0,
  workoutKcal: list.length ? list.reduce((a, s) => a + (s.activeKcal ?? 0), 0) : null,
});

export function sampleProgress(query: ProgressQuery, today: string): HealthProgress {
  const date = query.date ?? today, { current, previous } = ranges(query.period, date, today), make = dayMaker(today);
  const days = daysBetween(current.from, current.to).map(make), previousDays = daysBetween(previous.from, previous.to).map(make);
  const now = make(today), training = sessions(today, current.from, current.to);
  const muscleDays = [...new Set(training.filter(s => s.category === "gym").map(s => s.date))].map(date => {
    const gym = training.filter(s => s.category === "gym" && s.date === date);
    return { date, muscleGroups: [...new Set(gym.flatMap(s => s.muscleGroups))], appleWorkoutIds: gym.map(s => s.id) };
  });
  const groups = new Map<WorkoutMuscleGroup, number>();
  for (const day of muscleDays) for (const group of day.muscleGroups) groups.set(group, (groups.get(group) ?? 0) + 1);
  const strength = training.some(s => s.lifts.length) ? [
    { exerciseKey: "back squat", exerciseName: "Back Squat", reps: 5, previousKg: 95, currentKg: 100, changeKg: 5 },
    { exerciseKey: "bench press", exerciseName: "Bench Press", reps: 5, previousKg: 80, currentKg: 80, changeKg: 0 },
    { exerciseKey: "overhead press", exerciseName: "Overhead Press", reps: 6, previousKg: null, currentKg: 50, changeKg: null },
  ] : [];
  const budget = now.activeKcal === null ? null : targets.restingKcal + now.activeKcal - targets.deficitKcal;
  return {
    period: query.period, periodKind: query.period === "day" ? "day" : query.period === "week" || query.period === "month" ? "calendar" : "rolling",
    date, today, timeZone: "Europe/Copenhagen", asOf: new Date().toISOString(), targetsBasis: "current", current, previous, days, previousDays,
    summaries: summarize(days, previousDays), loggedDayBudget: { current: loggedBudget(days), previous: loggedBudget(previousDays) },
    energyBurned: { current: burnedTotals(days), previous: burnedTotals(previousDays) },
    todayBudget: {
      kcal: { state: "ready", reasons: [], restingKcal: targets.restingKcal, deficitKcal: targets.deficitKcal, activeKcal: now.activeKcal, allowanceKcal: budget, eatenKcal: now.eatenKcal, remainingKcal: budget === null ? null : budget - (now.eatenKcal ?? 0) },
      protein: { state: "ready", reasons: [], targetGrams: targets.proteinGrams, eatenKnownGrams: now.proteinGrams, unknownProteinMeals: 0, remainingGrams: targets.proteinGrams - (now.proteinGrams ?? 0) },
    },
    todayBurn: { restingKcal: now.restingKcal, activeKcal: now.activeKcal, totalKcal: now.burnedKcal, restingAsOf: null, activeAsOf: null },
    targets, strength,
    training: {
      current: { ...counts(training), sessions: training, muscleGroups: [...groups].map(([group, count]) => ({ group, sessions: count })), muscleDays, unlinkedLifts: [] },
      previous: counts(sessions(today, previous.from, previous.to)),
    },
  };
}

export function sampleWeekly(today: string): HealthWeeklyAssessment {
  const report = sampleProgress({ period: "7d", date: addDays(today, -1) }, today);
  const facts: HealthWeeklyAssessment["facts"][number][] = [];
  const missing: HealthWeeklyFactKey[] = ["muscleMass"];
  const line = (key: HealthWeeklyFactKey, metric: HealthProgressMetric, label: string, unit: "kg" | "kcal" | "g" | "steps" | "h") => {
    const { current, previous, averageChange } = report.summaries[metric];
    if (current.average === null) { missing.push(key); return; }
    const change = averageChange === null ? null : Math.round(averageChange * 10) / 10;
    const comparison = change === null ? "no_previous" : change > 0 ? "up" : change < 0 ? "down" : "unchanged";
    const moved = change === null ? "no data the week before" : change === 0 ? "unchanged from the week before" : comparison + " " + Math.abs(change).toLocaleString("en-US") + " " + unit + " from the week before";
    const basis = metric.endsWith("Kg") ? "on average (" + current.recordedDays + (current.recordedDays === 1 ? " measurement)" : " measurements)")
      : (key === "sleep" ? "per night (" : "per day (") + current.recordedDays + " of " + report.current.days + (key === "sleep" ? " nights)" : " days)");
    facts.push({ key, unit, comparison, change, current: current.average, previous: previous.average, currentDays: current.recordedDays, previousDays: previous.recordedDays,
      text: label + " " + current.average.toLocaleString("en-US", { maximumFractionDigits: 1 }) + (unit === "steps" ? "" : " " + unit) + " " + basis + ", " + moved + "." });
  };
  line("fatMass", "fatMassKg", "Fat mass", "kg");
  line("leanBodyMass", "leanBodyMassKg", "Lean body mass", "kg");
  line("weight", "weightKg", "Weight", "kg");
  line("activeKcal", "activeKcal", "Active energy", "kcal");
  line("protein", "proteinGrams", "Protein", "g");
  line("steps", "steps", "Steps", "steps");
  line("sleep", "sleepHours", "Sleep", "h");
  const session = (key: "gymSessions" | "runs", one: string) => {
    const count = report.training.current[key], before = report.training.previous[key];
    facts.push({ key, unit: "sessions", change: count - before, comparison: count > before ? "up" : count < before ? "down" : "unchanged", current: count, previous: before, currentDays: null, previousDays: null,
      text: count + " " + one + (count === 1 ? "" : "s") + ", " + before + " the week before." });
  };
  session("gymSessions", "gym session");
  session("runs", "run");
  facts.push({ key: "strength", unit: "lifts", change: null, comparison: "up", current: null, previous: null, currentDays: null, previousDays: null, lifts: { heavier: 1, unchanged: 1, lighter: 0 },
    text: "Lifts compared at the same reps: 1 heavier, 1 unchanged, 0 lighter." });
  return { current: report.current, previous: report.previous, facts, missing };
}
