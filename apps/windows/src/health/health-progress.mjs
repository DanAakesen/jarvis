// Pure maths of the Health progress view: comparison periods, body composition, habits, matched strength sets and the weekly
// briefing. Every unknown stays null. A day without a reading is never counted as zero.
import { addDays, daysBetween } from "../home/home-data.mjs";
import { calendarLastMonth } from "./guided-health.mjs";

export const known = values => values.filter(v => v !== null && v !== undefined && Number.isFinite(v));
export const total = values => { const list = known(values); return list.length ? list.reduce((a, b) => a + b, 0) : null; };
export const mean = values => { const list = known(values); return list.length ? total(list) / list.length : null; };

/** The period a selected period is compared with; null when the loaded year does not cover all of it.
 * @param {string} today @param {"day"|"week"|"month"|7|30|90|365|"last_month"} span @param {string} from first day of the selected period */
export function previousBounds(today, span, from) {
  let start, end, name;
  if (span === "day") { start = end = addDays(from, -1); name = "The day before"; }
  else if (span === "week") { start = addDays(from, -7); end = addDays(today, -7); name = "Last week"; }
  else if (span === "month" || span === "last_month") {
    const month = calendarLastMonth(from);
    start = month.from;
    end = span === "month" ? month.month + today.slice(7) : month.to;
    if (end > month.to) end = month.to;
    name = span === "month" ? "Last month" : "The month before";
  } else if (span === 365) return null;
  else { start = addDays(today, -2 * span + 1); end = addDays(today, -span); name = "The " + span + " days before"; }
  return start < addDays(today, -364) ? null : { from: start, to: end, name };
}

/** The values of a year (one per day of `year`) between two days, one per day; null where nothing is known. */
export function between(year, values, from, to) {
  const at = new Map(year.map((day, i) => [day, values[i] ?? null]));
  return daysBetween(from, to).map(day => at.get(day) ?? null);
}

/** Fat mass is weight times body fat from readings of the same day. */
export const fatMass = (weight, fat) => weight.map((kg, i) => kg === null || fat[i] === null || fat[i] === undefined ? null : kg * fat[i] / 100);

export function compare(current, previous = []) {
  const value = mean(current), before = mean(previous);
  return { value, previous: before, delta: value === null || before === null ? null : value - before, count: known(current).length, previousCount: known(previous).length };
}

export const direction = delta => delta === null || delta === undefined ? null : Math.abs(delta) < .05 ? "steady" : delta > 0 ? "up" : "down";

/** What the body block says first: whether fat went down and muscle up. Lean mass never stands in for muscle. */
export function bodyHeadline(fat, muscle, span) {
  if (span === "day") return "Daily weigh-in";
  const say = (name, stat) => stat.value === null ? name + " not measured" : stat.delta === null ? name + " not compared" : name + " " + direction(stat.delta);
  return say("Fat mass", fat) + " · " + say("Muscle mass", muscle);
}

export function habit(values) {
  const list = known(values);
  return { sum: total(values), known: list.length, days: values.length, perDay: mean(values) };
}

/** Budget of each day: resting target plus active energy minus the deficit goal; null when a part is unknown.
 * @param {(number|null)[]} active @param {number|null} resting @param {number|null} deficit */
export const budgets = (active, resting, deficit) => active.map(v => v === null || resting === null || deficit === null ? null : resting + v - deficit);

/** The best set of each lift in the period against the best set at the same reps in the period before.
 * @param {{exerciseName:string,weightKg:number,reps:number,day:string}[]} lifts */
export function matchedSets(lifts, period, previous) {
  const within = (lift, range) => !!range && lift.day >= range.from && lift.day <= range.to;
  const best = list => list.reduce((top, lift) => !top || lift.weightKg > top.weightKg || lift.weightKg === top.weightKg && lift.reps > top.reps ? lift : top, null);
  const byName = new Map();
  for (const lift of lifts) {
    if (!within(lift, period) && !within(lift, previous)) continue;
    const key = lift.exerciseName.trim().toLowerCase();
    byName.set(key, [...byName.get(key) ?? [], lift]);
  }
  return [...byName.values()].map(list => {
    const now = list.filter(l => within(l, period)), then = list.filter(l => within(l, previous));
    // Prefer the reps trained in both periods, so there is something to compare.
    const shared = now.filter(l => then.some(t => t.reps === l.reps));
    const current = best(shared.length ? shared : now);
    const before = current ? best(then.filter(l => l.reps === current.reps)) : best(then);
    return { name: (current ?? before).exerciseName, current, previous: before, change: current && before ? current.weightKg - before.weightKg : null };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** The muscle groups of logged workouts, counted once per session. */
export function trainedMuscles(sessions, log) {
  const byId = new Map(log.filter(row => !row.deletedAt).map(row => [String(row.id), row.muscleGroups ?? []]));
  const counts = new Map();
  for (const session of sessions) for (const muscle of new Set(byId.get(String(session.logId ?? "")) ?? [])) counts.set(muscle, (counts.get(muscle) ?? 0) + 1);
  return counts;
}

const one = v => v.toLocaleString(undefined, { maximumFractionDigits: 1 });
const whole = v => Math.round(v).toLocaleString();
const move = (stat, unit, format = one) => stat.value === null ? null
  : format(stat.value) + " " + unit + (stat.delta === null ? "" : direction(stat.delta) === "steady" ? ", steady" : ", " + direction(stat.delta) + " " + format(Math.abs(stat.delta)) + (unit === "%" ? " points" : " " + unit));
const hours = v => { const m = Math.round(v * 60); return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m"; };

/** The weekly Health Briefing: the last seven full days against the seven before them.
 * @param {{today:string, year:string[], weight:(number|null)[], fat:(number|null)[], muscle:(number|null)[], eaten:(number|null)[],
 *   protein:(number|null)[], steps:(number|null)[], sleep:(number|null)[], sessions:{day:string,kind:string,minutes:number|null}[],
 *   proteinTarget:number|null, stepTarget:number|null, sleepTarget:number|null}} input */
export function briefing(input) {
  const { today, year } = input;
  const week = { from: addDays(today, -7), to: addDays(today, -1) }, before = { from: addDays(today, -14), to: addDays(today, -8) };
  const pair = values => compare(between(year, values, week.from, week.to), between(year, values, before.from, before.to));
  const count = (values, range) => known(between(year, values, range.from, range.to)).length;
  const gaps = (name, values) => { const have = count(values, week); return have === 7 ? null : name + ": " + have + " of 7 days"; };

  const weight = pair(input.weight), fat = pair(fatMass(input.weight, input.fat)), share = pair(input.fat), muscle = pair(input.muscle);
  const body = {
    title: "Body",
    lines: [["Weight", move(weight, "kg")], ["Fat mass", move(fat, "kg")], ["Body fat", move(share, "%")], ["Muscle mass", move(muscle, "kg")]].filter(([, text]) => text).map(([name, text]) => name + " " + text),
    gaps: [weight.count ? null : "No weigh-in in the last 7 days", fat.count ? null : "Fat mass needs weight and body fat", muscle.count ? null : "Muscle mass is not measured"].filter(Boolean),
  };

  const protein = pair(input.protein), eaten = pair(input.eaten);
  const nutrition = {
    title: "Nutrition",
    lines: [eaten.value === null ? null : "Eaten " + move(eaten, "kcal", whole) + " per logged day",
      protein.value === null ? null : "Protein " + move(protein, "g", whole) + " per logged day" + (input.proteinTarget ? " (target " + whole(input.proteinTarget) + " g)" : "")].filter(Boolean),
    gaps: [gaps("Meals logged", input.eaten)].filter(Boolean),
  };

  const inRange = range => input.sessions.filter(s => s.day >= range.from && s.day <= range.to);
  const gym = range => inRange(range).filter(s => s.kind === "gym").length, run = range => inRange(range).filter(s => s.kind === "run").length;
  const minutes = total(inRange(week).map(s => s.minutes)), steps = pair(input.steps);
  const training = {
    title: "Training",
    lines: [gym(week) + " gym and " + run(week) + " run sessions (week before " + gym(before) + " and " + run(before) + ")" + (minutes === null ? "" : ", " + whole(minutes) + " min"),
      steps.value === null ? null : "Steps " + move(steps, "a day", whole) + (input.stepTarget ? " (target " + whole(input.stepTarget) + ")" : "")].filter(Boolean),
    gaps: [gaps("Steps", input.steps)].filter(Boolean),
  };

  const slept = pair(input.sleep), nights = known(between(year, input.sleep, week.from, week.to));
  const sleep = {
    title: "Sleep",
    lines: slept.value === null ? [] : ["Average " + hours(slept.value) + " a night" + (slept.delta === null ? "" : Math.abs(slept.delta) < 1 / 12 ? ", steady" : ", " + (slept.delta > 0 ? "up " : "down ") + Math.round(Math.abs(slept.delta) * 60) + " min"),
      ...(input.sleepTarget ? [nights.filter(v => v >= input.sleepTarget).length + " of " + nights.length + " nights reached " + hours(input.sleepTarget)] : [])],
    gaps: [gaps("Sleep", input.sleep)].filter(Boolean),
  };

  const headline = [];
  if (fat.delta !== null) headline.push("Fat mass " + direction(fat.delta));
  if (muscle.delta !== null) headline.push("muscle mass " + direction(muscle.delta));
  if (!headline.length && weight.delta !== null) headline.push("Weight " + direction(weight.delta));
  headline.push(gym(week) + run(week) + (gym(week) + run(week) === 1 ? " session" : " sessions"));
  if (slept.value !== null) headline.push(hours(slept.value) + " sleep");
  const sections = [body, nutrition, training, sleep];
  return { week, before, headline: headline.join(" · "), sections, gaps: sections.flatMap(s => s.gaps) };
}
