import {validGoalReport} from "../../shared/goal-reports.mjs";
// Figures the Health page derives from synced and logged records. Nothing here invents a value:
// a day without a reading stays null and is never counted as zero.
import { dayKey, muscleDays, sessionsOf, trainingDay } from "../home/home-data.mjs";

/** Estimated one-repetition maximum from one set (Epley). @param {number} weight @param {number} reps */
export const oneRepMax = (weight, reps) => weight * (1 + reps / 30);

/** Mean of the readings that exist over a moving window; null until half the window has readings.
 * @param {(number|null)[]} values @param {number} size @returns {(number|null)[]} */
export function rolling(values, size) {
  return values.map((_, i) => {
    const known = values.slice(Math.max(0, i - size + 1), i + 1).filter(v => v !== null);
    return known.length * 2 >= size ? known.reduce((sum, v) => sum + v, 0) / known.length : null;
  });
}

/** A slowly changing measure without its implausible readings. A reading is implausible when it stands further than
 * `share` from the middle of the readings around it: up to `reach` on each side, none more than `span` days away. The
 * worst one goes first and the rest are judged again, so one stray reading never takes its neighbours with it. A reading
 * with fewer than two neighbours stays, since nothing can be said about it. Nothing is deleted: the caller leaves the
 * readings in `out` undrawn and uncounted.
 * @param {(number|null)[]} values one per day @param {number} [share] @param {number} [reach] @param {number} [span]
 * @returns {{values:(number|null)[], out:number[]}} `out` holds the days left out, oldest first */
export function withoutOutliers(values, share = .12, reach = 3, span = 60) {
  const kept = values.slice(), out = [];
  for (;;) {
    const days = kept.flatMap((v, i) => v === null ? [] : [i]);
    let worst = -1, most = share;
    days.forEach((day, at) => {
      const around = [...days.slice(Math.max(0, at - reach), at), ...days.slice(at + 1, at + 1 + reach)].filter(other => Math.abs(other - day) <= span).map(other => kept[other]).sort((a, b) => a - b);
      if (around.length < 2) return;
      const middle = around.length % 2 ? around[(around.length - 1) / 2] : (around[around.length / 2 - 1] + around[around.length / 2]) / 2;
      const off = middle ? Math.abs(kept[day] - middle) / Math.abs(middle) : 0;
      if (off > most) { most = off; worst = day; }
    });
    if (worst < 0) return { values: kept, out: out.sort((a, b) => a - b) };
    kept[worst] = null; out.push(worst);
  }
}

/** The current and the longest unbroken run of true. @param {boolean[]} flags */
export function streaks(flags) {
  let longest = 0, current = 0;
  for (const flag of flags) { current = flag ? current + 1 : 0; longest = Math.max(longest, current); }
  return { current, longest };
}

/** A week against seven times a daily target, and what each remaining day needs for the week to be reached.
 * `done` is the number of finished days; the day at that index is today. With `loggedOnly`, a finished day without
 * a value is left out of the sum and of the comparison, never counted as zero.
 * @param {(number|null)[]} values Monday first @param {number} done @param {number} daily @param {boolean} [loggedOnly] */
export function catchUp(values, done, daily, loggedOnly = false) {
  const weekly = daily * 7, finished = values.slice(0, done);
  const known = finished.filter(v => v !== null);
  const sum = known.reduce((total, v) => total + v, 0), left = 7 - done;
  const counted = loggedOnly ? known.length : done;
  return {
    weekly, left, logged: known.length,
    soFar: sum + (left > 0 ? values[done] ?? 0 : 0),
    ahead: counted ? sum - daily * counted : null,
    needed: left > 0 ? Math.max(0, (weekly - sum) / left) : null,
  };
}

/** Minutes in five equal heart-rate zones from 50 to 100% of the maximum. One reading is one minute.
 * @param {(number|null)[]} rates @param {number} max */
export function zoneMinutes(rates, max) {
  const zones = [0, 0, 0, 0, 0];
  for (const rate of rates) {
    if (rate === null || !(max > 0) || rate / max < .5) continue;
    // The small term keeps a rate that sits exactly on a zone limit in the zone it opens.
    zones[Math.min(4, Math.floor((rate - max * .5) / (max * .1) + 1e-9))]++;
  }
  return zones;
}

export { sessionsOf };

/** A day's calorie budget from the Nutrition targets: resting target + active − deficit. Unknown when any of them is.
 * @param {number|null} resting @param {number|null} active @param {number|null} deficit */
export function calorieBudget(resting, active, deficit) {
  return resting === null || active === null || deficit === null ? null : resting + active - deficit;
}

/** Each day's calorie budget: the server's progress budget where it has read the day, unknown included, otherwise
 *  worked out from the Nutrition targets.
 * @param {string[]} year @param {(number|null)[]} active @param {readonly {date:string,budgetKcal:number|null}[]} served
 * @param {number|null} resting @param {number|null} deficit */
export function dayBudgets(year, active, served, resting, deficit) {
  const byDay = new Map(served.map(day => [day.date, day.budgetKcal]));
  return year.map((date, i) => byDay.has(date) ? byDay.get(date) ?? null : calorieBudget(resting, active[i] ?? null, deficit));
}

/** The day totals the server would count: an iPhone row that is not a merged Apple Health day total may hold only part of
 *  the day, and another unit is not energy in kcal.
 * @param {readonly any[]|undefined} rows */
export const dayTotals = rows => (rows ?? []).filter(row => row.unit === "kcal"
  && (row.fields?.mergedDailyTotal === true || !String(row.ingestion_id ?? "").startsWith("ios-")));

/** Resting, active and burned calories for each day of `year`. A day the server has read is the server's, unknown
 *  included; other days are the measured day totals. Burned needs both parts.
 * @param {string[]} year @param {(number|null)[]} resting @param {(number|null)[]} active
 * @param {readonly {date:string,restingKcal:number|null,activeKcal:number|null}[]} served */
export function dayEnergy(year, resting, active, served) {
  const byDay = new Map(served.map(day => [day.date, day]));
  const parts = year.map((date, i) => byDay.get(date) ?? { restingKcal: resting[i] ?? null, activeKcal: active[i] ?? null });
  return {
    resting: parts.map(day => day.restingKcal), active: parts.map(day => day.activeKcal),
    burned: parts.map(day => day.restingKcal === null || day.activeKcal === null ? null : day.restingKcal + day.activeKcal),
  };
}

/** Calories burned over a period, and against the food on the same days only. `served` is the server's total for the
 *  period; without it (90 days, a year) the days with both resting and active energy are summed.
 * @param {string[]} dates @param {(number|null)[]} burned @param {(number|null)[]} eaten one value per date
 * @param {{days:number,dates:readonly string[],totalKcal:number|null}|null} served */
export function periodBurn(dates, burned, eaten, served) {
  const at = new Map(dates.map((date, i) => [date, i]));
  const known = served ? served.dates : dates.filter((_, i) => burned[i] != null);
  const total = served ? served.totalKcal : known.length ? known.reduce((all, date) => all + burned[at.get(date)], 0) : null;
  const both = known.filter(date => burned[at.get(date)] != null && eaten[at.get(date)] != null);
  return {
    total, days: known.length,
    compared: both.length ? { burned: both.reduce((all, date) => all + burned[at.get(date)], 0), eaten: both.reduce((all, date) => all + eaten[at.get(date)], 0), days: both.length } : null,
  };
}

/** A sleep goal in hours typed or stored as text. Zero is a goal; empty or unusable text is none. @param {string|null|undefined} text */
export function parseSleepGoal(text) {
  const typed = (text ?? "").trim().replace(",", "."), hours = Number(typed);
  return typed && hours >= 0 && hours <= 24 ? hours : null;
}

/** The goal Jarvis holds right now. `fresh` keeps the offline copy from standing in for it.
 * @param {{workspace:(operation:string,input:Record<string,unknown>)=>Promise<any>}} api @returns {Promise<number|null>} */
export const readSleepGoal = async api => {
  const report = await api.workspace("sleepTarget", { fresh: true });
  if (!validGoalReport("sleep", report)) throw Error("Could not verify the sleep goal.");
  return report.targets.sleepHours;
};

/** Sends the shared sleep goal. A write that was not confirmed is read back and never repeated here. No `message` means
 *  `hours` is stored; `hours` is absent when what Jarvis holds could not be read.
 * @param {{workspace:(operation:string,input:Record<string,unknown>)=>Promise<any>}} api @param {number} value @param {()=>boolean} [active]
 * @returns {Promise<{hours?:number|null,message?:string}>} */
export async function saveSleepGoal(api, value, active = () => true) {
  try {
    const saved = await api.workspace("saveSleepTarget", { sleepHours: value });
    if (!validGoalReport("sleep", saved) || saved.targets.sleepHours !== value) throw Error("Could not confirm the sleep goal.");
    return { hours: value };
  }
  catch (error) {
    const reason = error instanceof Error ? error.message : "Try again.";
    if (!active()) return { message: "The signed-in account changed." };
    if (/HTTP 404/.test(reason)) return { message: "Not saved. Jarvis's sleep goal is unavailable." };
    let hours;
    try { hours = await readSleepGoal(api); }
    catch { return { message: "Jarvis could not confirm the save. Press Enter to check it and retry." }; }
    if (hours === value) return { hours };
    // A refusal carries its own reason.
    return { hours, message: /HTTP 5\d\d|could not confirm/.test(reason)
      ? "Not saved. Jarvis " + (hours === null ? "has no sleep goal" : "still has " + hours + " h") + ". Press Enter to retry."
      : "Not saved to Jarvis. " + reason };
  }
}

/** The share of the goal slept. A goal of zero is already reached, so nothing is divided by zero.
 *  @param {number} asleep @param {number} goal */
export const sleepShare = (asleep, goal) => goal > 0 ? asleep / goal : 1;

/** The same share as a 0 to 100 fill for Home; null without a reading or a goal. @param {number|null} asleep @param {number|null} goal */
export const sleepPercent = (asleep, goal) => asleep === null || goal === null ? null : Math.min(100, 100 * sleepShare(asleep, goal));

/** Whether saving `value` would replace a shared goal the owner did not see when they started typing.
 *  @param {number|null} seen @param {number|null} current @param {number} value */
export const sleepGoalConflict = (seen, current, value) => current !== null && current !== seen && current !== value;

/** Sessions per week against the two weekly targets. `met` is null when no target is set.
 * @param {{kind:string,day:string,minutes:number|null}[]} sessions @param {string[]} mondays
 * @param {number|null} gymTarget @param {number|null} runTarget */
export function weeksOf(sessions, mondays, gymTarget, runTarget) {
  return mondays.map((monday, i) => {
    const next = mondays[i + 1] ?? "9999", own = sessions.filter(s => s.day >= monday && s.day < next);
    const gym = own.filter(s => s.kind === "gym").length, run = own.filter(s => s.kind === "run").length;
    const short = Math.max(0, (gymTarget ?? 0) - gym) + Math.max(0, (runTarget ?? 0) - run);
    return { monday, gym, run, short, minutes: own.reduce((sum, s) => sum + (s.minutes ?? 0), 0), met: gymTarget === null && runTarget === null ? null : short === 0 };
  });
}

/** Logged lifts per exercise: the best set by estimated maximum, the progress, and the gain of each entry over the one before it.
 * @param {{id:string,exerciseName:string,performedAt:string,weightKg:number,reps:number,sets:number}[]} lifts @param {string} today */
export function liftsByExercise(lifts, today) {
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const lift of [...lifts].sort((a, b) => a.performedAt.localeCompare(b.performedAt))) {
    const key = lift.exerciseName.trim().toLowerCase(), list = groups.get(key) ?? [];
    const max = oneRepMax(lift.weightKg, lift.reps);
    list.push({ ...lift, max, day: trainingDay(lift.performedAt), gain: list.length ? max - list.at(-1).max : null });
    groups.set(key, list);
  }
  const ago = days => { const d = new Date(today + "T12:00:00"); d.setDate(d.getDate() - days); return dayKey(d); };
  const top = list => list.reduce((best, entry) => !best || entry.max > best.max ? entry : best, null);
  return [...groups.values()].map(entries => {
    const best = top(entries), before = top(entries.filter(e => e.day < ago(90)));
    return { name: best.exerciseName, best, entries, year: entries.filter(e => e.day >= ago(365)), last: entries.at(-1), change90: before ? best.max - before.max : null };
  }).sort((a, b) => b.best.max - a.best.max);
}

const activityNames = { walk: "walking", run: "running", cycle: "cycling", ride: "cycling", "strength training": "strength training" };
/** One name for an Apple Health activity however it was written: old imports say "Outdoor Walk" or "Traditional Strength
 *  Training", new syncs "walking" or "traditional_strength_training". Indoor and outdoor are the same activity;
 *  functional strength keeps its own name, because it is not a gym session. */
export function activityName(raw) {
  const plain = String(raw ?? "").replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase().replace(/^(indoor|outdoor|traditional)\s+/, "");
  const name = activityNames[plain] ?? plain;
  return name ? name[0].toUpperCase() + name.slice(1) : "";
}
/** Muscles count the training days that name them, with or without a workout. Activity counts use the same sessions as Home. */
export function workoutTypes({ logged, synced, from, to = "" }) {
  const groups = { split: new Map(), activity: new Map() };
  const add = (group, name, day) => { const rows = groups[group], row = rows.get(name) ?? { group, name, count: 0, last: "" }; row.count++; if (day > row.last) row.last = day; rows.set(name, row); };
  const within = day => day >= from && (!to || day <= to);
  for (const { day, kind } of sessionsOf(synced, logged)) {
    if (within(day)) add("activity", kind === "gym" ? "Strength training" : "Running", day);
  }
  for (const [day, { groups: muscles }] of muscleDays(logged)) {
    if (within(day)) for (const muscle of muscles.length ? muscles : ["No muscle group"]) add("split", muscle, day);
  }
  const sorted = rows => [...rows.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return [...sorted(groups.split), ...sorted(groups.activity)];
}