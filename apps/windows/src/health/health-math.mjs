// Figures the Health page derives from synced and logged records. Nothing here invents a value:
// a day without a reading stays null and is never counted as zero.
import { dayKey, sessionKind } from "../home/home-data.mjs";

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

const number = value => typeof value === "number" && Number.isFinite(value) ? value : null;

/** Every training session, oldest first. A logged session counts only when no synced session of the same kind starts
 * within two hours of it, which is the rule the weekly counts on Home use.
 * @param {Record<string,unknown>[]} synced rows of daily.health.workouts
 * @param {{id:string,sessionType:string,startedAt:string,durationMinutes?:number|null,deletedAt?:string|null}[]} logged */
export function sessionsOf(synced, logged) {
  /** @type {{id:string,kind:"gym"|"run"|"other",day:string,at:number,minutes:number|null,activeKcal:number|null,avg:number|null,max:number|null,km:number|null,synced:boolean}[]} */
  const sessions = [];
  const seen = new Set();
  for (const row of synced) {
    const at = Date.parse(String(row.start_at)), day = String(row.workout_date ?? "").slice(0, 10);
    if (seen.has(row.id) || !day) continue;
    seen.add(row.id);
    const seconds = number(row.duration_seconds), metres = number(row.distance_value);
    sessions.push({
      id: String(row.id), kind: sessionKind(row.workout_type ?? row.activity_identifier) ?? "other", day, at,
      minutes: seconds === null ? null : seconds / 60, activeKcal: row.active_energy_unit === "kcal" ? number(row.active_energy_value) : null,
      avg: number(row.avg_heart_rate), max: number(row.max_heart_rate),
      km: metres === null || row.distance_unit !== "m" ? null : metres / 1000, synced: true,
    });
  }
  const measured = sessions.slice();
  for (const row of logged) {
    const at = Date.parse(row.startedAt), kind = sessionKind(row.sessionType) ?? "other";
    if (row.deletedAt || !Number.isFinite(at)) continue;
    if (measured.some(s => s.kind === kind && Math.abs(s.at - at) <= 2 * 3_600_000)) continue;
    sessions.push({ id: row.id, kind, day: dayKey(new Date(at)), at, minutes: number(row.durationMinutes), activeKcal: null, avg: null, max: null, km: null, synced: false });
  }
  return sessions.sort((a, b) => a.day.localeCompare(b.day) || a.at - b.at);
}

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
    list.push({ ...lift, max, day: dayKey(new Date(lift.performedAt)), gain: list.length ? max - list.at(-1).max : null });
    groups.set(key, list);
  }
  const ago = days => { const d = new Date(today + "T12:00:00"); d.setDate(d.getDate() - days); return dayKey(d); };
  const top = list => list.reduce((best, entry) => !best || entry.max > best.max ? entry : best, null);
  return [...groups.values()].map(entries => {
    const best = top(entries), before = top(entries.filter(e => e.day < ago(90)));
    return { name: best.exerciseName, best, entries, year: entries.filter(e => e.day >= ago(365)), last: entries.at(-1), change90: before ? best.max - before.max : null };
  }).sort((a, b) => b.best.max - a.best.max);
}
