// Presentation of the server's Health progress: which period to ask for, and how its comparisons and weekly facts read.
// Every unknown stays null. A day without a reading is never counted as zero.
import { addDays, daysBetween } from "../home/home-data.mjs";
import { calendarLastMonth } from "./guided-health.mjs";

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

/** The request for the selected period; null for periods Health progress does not cover (90 days and a year).
 * @param {"day"|"week"|"month"|7|30|90|365|"last_month"} span @param {string} today @param {string} [selected] the day "Day" shows
 * @returns {{period:"day"|"week"|"month"|"7d"|"30d",date?:string}|null} */
export function progressQuery(span, today, selected) {
  if (span === "day") return selected && selected < today ? { period: "day", date: selected } : { period: "day" };
  if (span === "week" || span === "month") return { period: span };
  if (span === 7 || span === 30) return { period: span === 7 ? "7d" : "30d" };
  // The month of the last day before this one, which the server cuts at that month's end.
  if (span === "last_month") return { period: "month", date: addDays(today.slice(0, 7) + "-01", -1) };
  return null;
}

export const direction = delta => delta === null || delta === undefined ? null : Math.abs(delta) < .05 ? "steady" : delta > 0 ? "up" : "down";

/** How one body figure moved, in words. */
function moved(name, summary) {
  if (summary.current.average === null) return name + " not measured";
  if (summary.averageChange !== null) return name + " " + direction(summary.averageChange);
  return name + (summary.previous.average === null ? " not compared" : " too different to compare");
}

/** What the body block says first: whether fat went down and muscle up. Lean mass is named as lean mass, never as muscle. */
export function bodyHeadline(summaries, span) {
  if (span === "day") return "Daily weigh-in";
  const has = summary => summary.current.average !== null || summary.previous.average !== null;
  const second = has(summaries.muscleMassKg) ? ["Muscle mass", summaries.muscleMassKg] : has(summaries.leanBodyMassKg) ? ["Lean mass", summaries.leanBodyMassKg] : null;
  return [moved("Fat mass", summaries.fatMassKg), ...(second ? [moved(second[0], second[1])] : [])].join(" · ");
}

const sections = [
  ["Body", ["fatMass", "leanBodyMass", "muscleMass", "weight"]],
  ["Nutrition", ["protein"]],
  ["Training", ["activeKcal", "steps", "gymSessions", "runs", "strength"]],
  ["Sleep", ["sleep"]],
];
const names = { fatMass: "fat mass", leanBodyMass: "lean mass", weight: "weight", activeKcal: "Active energy", protein: "Protein", steps: "Steps", sleep: "Sleep" };
const daily = ["activeKcal", "protein", "steps", "sleep"];
const hours = v => { const m = Math.round(v * 60); return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m"; };

/** The weekly Health Briefing as sections: the server's factual lines, and what the week has no or only part data for.
 * Muscle mass is not supplied by Apple Health, so its absence is not listed as a gap.
 * @param {import("@jarvis/contracts").HealthWeeklyAssessment} weekly
 * @returns {{headline:string,sections:{title:string,lines:string[],gaps:string[]}[],gaps:string[]}} */
export function briefingView(weekly) {
  const facts = new Map(weekly.facts.map(fact => [fact.key, fact]));
  const missing = new Set(weekly.missing);
  const gap = key => {
    if (missing.has(key)) {
      if (key === "muscleMass" || key === "runs") return null;
      if (key === "gymSessions") return "No workouts recorded in either week";
      if (key === "strength") return "No lifts logged";
      return daily.includes(key) ? names[key] + ": nothing recorded" : "No " + names[key] + " reading";
    }
    const days = facts.get(key)?.currentDays;
    return daily.includes(key) && days < weekly.current.days ? names[key] + ": " + days + " of " + weekly.current.days + (key === "sleep" ? " nights" : " days") : null;
  };
  const view = sections.map(([title, keys]) => ({
    title,
    lines: keys.flatMap(key => facts.has(key) ? [facts.get(key).text] : []),
    gaps: keys.map(gap).filter(Boolean),
  }));
  const trend = (key, name) => {
    const comparison = facts.get(key)?.comparison;
    return comparison === "up" || comparison === "down" || comparison === "unchanged" ? name + " " + (comparison === "unchanged" ? "steady" : comparison) : null;
  };
  const headline = [trend("fatMass", "Fat mass"), trend("muscleMass", "muscle mass") ?? trend("leanBodyMass", "lean mass")].filter(Boolean);
  if (!headline.length) headline.push(...[trend("weight", "Weight")].filter(Boolean));
  const gym = facts.get("gymSessions"), runs = facts.get("runs");
  if (gym && runs) { const count = gym.current + runs.current; headline.push(count + (count === 1 ? " session" : " sessions")); }
  if (facts.get("sleep")) headline.push(hours(facts.get("sleep").current) + " sleep");
  const text = headline.join(" · ");
  return { headline: text ? text[0].toUpperCase() + text.slice(1) : "Not enough data yet", sections: view, gaps: view.flatMap(section => section.gaps) };
}
