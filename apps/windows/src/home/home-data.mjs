// Figures the Home widgets derive from records the app already reads. Nothing here invents a value:
// a day without a reading stays null and a count that cannot be known stays null.

const pad = n => String(n).padStart(2, "0");
/** @param {Date} d */
export const dayKey = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
/** @param {string} day */
const noon = day => new Date(day + "T12:00:00");

/** @param {string} day @param {number} count */
export function addDays(day, count) {
  const d = noon(day);
  d.setDate(d.getDate() + count);
  return dayKey(d);
}
/** Monday of the week that holds the day. @param {string} day */
export function weekStart(day) {
  return addDays(day, -((noon(day).getDay() + 6) % 7));
}
/** Every day from the first to the last, both included. @param {string} from @param {string} to */
export function daysBetween(from, to) {
  const days = [];
  for (let day = from; day <= to && days.length < 400; day = addDays(day, 1)) days.push(day);
  return days;
}
/** First day of a period that ends today, the same calendar dates Health shows: today, this week from Monday or this month.
 * @param {"Day"|"Week"|"Month"} period @param {string} today */
export function periodStart(period, today) {
  return period === "Day" ? today : period === "Week" ? weekStart(today) : today.slice(0, 8) + "01";
}

const activityKey = text => String(text ?? "").trim().toLowerCase().replace(/^hkworkoutactivitytype/, "")
  .replace(/[^a-z0-9]/g, "").replace(/^(?:init)?(?:rawvalue|healthkit)([0-9]+)$/, "$1").replaceAll("strenght", "strength");

const unspecific = /^(?:other|3000|unknown|treadmill)?$/;
const genericStrength = /^(strength|strengthtraining|gym(?:workout|session)?|weighttraining|weightlifting)$/;
const traditionalStrength = /^(50|traditionalstrengthtraining)$/;

/** What a synced workout is. A gym session is only Apple Health's Traditional Strength Training, by name or HealthKit
 * number 50. Generic strength wording ("gym", "strength") does not prove it. Only such wording or an ambiguous source
 * type may defer to the watch identifier. */
export function sessionKind(text, identifier = undefined) {
  let key = activityKey(text);
  if (genericStrength.test(key)) return traditionalStrength.test(activityKey(identifier)) ? "gym" : null;
  if (unspecific.test(key)) key = activityKey(identifier);
  if (/^(37|runs|(?:outdoor|indoor|trail|track|treadmill)?run(?:ning)?)$/.test(key)) return "run";
  return traditionalStrength.test(key) ? "gym" : null;
}

/** A synced workout labelled only as strength work, with nothing that says which HealthKit type it was. */
function unconfirmedStrength(text, identifier) {
  const id = activityKey(identifier);
  return genericStrength.test(activityKey(text)) && (unspecific.test(id) || genericStrength.test(id));
}

const splits = new Set(["chest","back","arms","legs","chest_triceps_core","back_biceps_core","arms_shoulders","legs_core"]);
const excluded = /(?:^|[^\p{L}\p{N}])(?:walk|walking|walks|gå|gåtur|hike|hiking|cycle|cycling|bike|biking|swim|swimming|hiit|cross\s*training|core\s*training|yoga|pilates|rowing|elliptical|stair\s*climbing|stairmaster|mobility|stretch|stretching|sauna)(?:$|[^\p{L}\p{N}])/iu;

export function loggedKind(row) {
  const groups = Array.isArray(row.muscleGroups) ? row.muscleGroups.filter(g => typeof g === "string" && g.trim()) : [];
  if (groups.some(g => g.trim().toLowerCase() !== "cardio")) return "gym";
  const type = String(row.sessionType ?? "").trim().toLowerCase();
  if (splits.has(type) || type === "gym" || type === "strength") return "gym";
  const cardio = groups.length > 0 || type === "cardio";
  // His own log is not watch evidence, so strength wording still marks it as a muscle log.
  if (!cardio && type && type !== "other") return genericStrength.test(activityKey(type)) ? "gym" : sessionKind(type);
  const title = String(row.title ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/strenght/gi, "strength");
  if (excluded.test(title)) return null;
  const words = title.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  if (words.some(w => /^(run|running|løb|løbetur)$/.test(w))) return "run";
  if (cardio) return null;
  if (words.some(w => /^(strength|weighttraining|weightlifting|styrke|styrketræning)$/.test(w)) || /\bweight\s+training\b/i.test(title)) return "gym";
  return words.includes("gym") && !/\b(to|from|til|fra)\s+(the\s+)?gym\b/i.test(title) ? "gym" : null;
}

const number = value => typeof value === "number" && Number.isFinite(value) ? value : null;

const copenhagen = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Copenhagen", year: "numeric", month: "2-digit", day: "2-digit" });
/** The local training date of a moment, in the zone of a synced workout's workout_date; "" when the moment is unreadable. */
export const trainingDay = iso => { const at = Date.parse(iso); return Number.isFinite(at) ? copenhagen.format(at) : ""; };

const groupsOf = row => Array.isArray(row.muscleGroups) ? row.muscleGroups.filter(g => typeof g === "string" && g.trim()) : [];
/** Whether a log records muscles trained. A logged run does not. */
export function isMuscleLog(row) {
  const kind = loggedKind(row);
  return kind === "gym" || (kind === null && groupsOf(row).length > 0);
}

/** The muscle logs of each local training date, with each muscle once however many logs or sets name it.
 * @template {{startedAt:string,deletedAt?:string|null,muscleGroups?:string[],sessionType?:string,title?:string}} T
 * @param {T[]} logged
 * @returns {Map<string,{groups:string[],logs:T[]}>} */
export function muscleDays(logged) {
  const days = new Map();
  for (const row of [...logged].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const day = trainingDay(row.startedAt);
    if (row.deletedAt || !day || !isMuscleLog(row)) continue;
    const entry = days.get(day) ?? { groups: [], logs: [] };
    entry.logs.push(row);
    for (const group of groupsOf(row)) if (!entry.groups.includes(group)) entry.groups.push(group);
    days.set(day, entry);
  }
  return days;
}

/** Every training session, oldest first. Each synced workout counts once. A muscle log is never a session and adds no
 * time or calories: its muscles belong to its training date (`muscleDays`), however far in time from that date's
 * workouts. A logged run pairs once with the nearest watch run strictly less than two hours away. All of it is worked
 * out on each read and never saved, so a late sync or a changed date shows at once.
 * @param {Record<string,unknown>[]} synced rows of daily.health.workouts
 * @param {{id?:string,sessionType?:string,title?:string,muscleGroups?:string[],startedAt:string,durationMinutes?:number|null,deletedAt?:string|null}[]} logged */
export function sessionsOf(synced, logged, includeActivities = false) {
  /** @type {{id:string,logId?:string,name:string,kind:"gym"|"run"|"other",day:string,at:number,minutes:number|null,activeKcal:number|null,avg:number|null,max:number|null,km:number|null,synced:boolean,unconfirmed?:boolean}[]} */
  const sessions = [];
  const seen = new Set(), watchRuns = [];
  for (const row of synced) {
    const at = Date.parse(String(row.start_at));
    const day = String(row.workout_date ?? "").slice(0, 10);
    const raw = String(row.workout_type ?? "").trim() || row.activity_identifier;
    const kind = sessionKind(raw, row.activity_identifier);
    if ((!kind && !includeActivities) || (row.id != null && seen.has(row.id)) || !day) continue;
    seen.add(row.id);
    const seconds = number(row.duration_seconds), metres = number(row.distance_value);
    sessions.push({
      id: String(row.id), name: String(raw ?? "Other"), kind: kind ?? "other", day, at,
      minutes: seconds === null ? null : seconds / 60, activeKcal: row.active_energy_unit === "kcal" ? number(row.active_energy_value) : null,
      avg: number(row.avg_heart_rate), max: number(row.max_heart_rate),
      km: metres === null || row.distance_unit !== "m" ? null : metres / 1000, synced: true,
      ...(unconfirmedStrength(raw, row.activity_identifier) && { unconfirmed: true }),
    });
    if (kind === "run") watchRuns.push(sessions[sessions.length - 1]);
  }
  const manual = [], unused = new Set();
  for (const row of logged) {
    const at = Date.parse(row.startedAt);
    if (row.deletedAt || !Number.isFinite(at) || isMuscleLog(row)) continue;
    const kind = loggedKind(row) ?? "other";
    if (kind === "other" && !includeActivities) continue;
    const session = { id: String(row.id), logId: row.id, name: row.sessionType ?? "Other", kind, day: dayKey(new Date(at)), at, minutes: number(row.durationMinutes), activeKcal: null, avg: null, max: null, km: null, synced: false };
    manual.push(session);
    if (kind === "run") unused.add(session);
  }
  for (const watch of watchRuns) {
    let nearest, distance = 7_200_000;
    for (const entry of unused) {
      const delta = Math.abs(entry.at - watch.at);
      if (delta < distance) {
        nearest = entry;
        distance = delta;
      }
    }
    if (nearest) {
      unused.delete(nearest);
      manual.splice(manual.indexOf(nearest), 1);
      watch.logId = nearest.logId;
      watch.day = nearest.day;
    }
  }
  sessions.push(...manual);
  return sessions.sort((a, b) => a.day.localeCompare(b.day) || a.at - b.at);
}

/** Watch reads for the sessions of from..to, a day wider on each side: a time-matched watch run counts
 * on its log's day. Split so no read spans more than the query's 366 days.
 * @param {string} from @param {string} to */
export function watchRanges(from, to) {
  const startDate = addDays(from, -1), endDate = addDays(to, 1), last = addDays(startDate, 366);
  return endDate <= last ? [{ startDate, endDate }] : [{ startDate, endDate: last }, { startDate: addDays(last, 1), endDate }];
}

/** Sessions between two days. A watch run and its time-matched log count once.
 * @param {Record<string,unknown>[]} synced rows of daily.health.workouts
 * @param {{sessionType:string,startedAt:string,deletedAt?:string|null}[]} logged rows of the workout log
 * @param {string} from @param {string} to */
export function countSessions(synced, logged, from, to) {
  const sessions = sessionsOf(synced, logged).filter(s => s.day >= from && s.day <= to);
  return { gym: sessions.filter(s => s.kind === "gym").length, run: sessions.filter(s => s.kind === "run").length };
}

/** One value per day; null where there is no reading.
 * @param {any[]} rows @param {string} dateField @param {(row:any)=>unknown} valueOf @param {string[]} days
 * @returns {(number|null)[]} */
export function perDay(rows, dateField, valueOf, days) {
  const byDay = new Map();
  for (const row of rows) {
    const value = valueOf(row);
    if (typeof value === "number" && Number.isFinite(value)) byDay.set(String(row[dateField]).slice(0, 10), value);
  }
  return days.map(day => byDay.get(day) ?? null);
}
/** Mean of the readings that exist; null when there are none. @param {(number|null)[]} values */
export function mean(values) {
  const known = values.filter(v => v !== null);
  return known.length ? known.reduce((sum, v) => sum + v, 0) / known.length : null;
}
/** @param {(number|null)[]} values */
export const latest = values => values.findLast(v => v !== null) ?? null;

/** Share of a target reached, 0 to 100; null when either side is unknown. @param {number|null|undefined} value @param {number|null|undefined} target */
export function progress(value, target) {
  return typeof value === "number" && typeof target === "number" && target > 0 ? Math.max(0, Math.min(100, 100 * value / target)) : null;
}

/** "1 h 15", "45 min". @param {number} minutes */
export function length(minutes) {
  const total = Math.max(0, Math.round(minutes)), hours = Math.floor(total / 60), rest = total % 60;
  return hours ? hours + " h" + (rest ? " " + pad(rest) : "") : rest + " min";
}
/** "6 h 54". @param {number} hours */
export const hoursText = hours => { const m = Math.round(hours * 60); return Math.floor(m / 60) + " h " + pad(m % 60); };

/** Whether a calendar entry touches a local day. All-day entries carry dates and an exclusive end.
 * @param {{start:string,end:string,allDay?:boolean}} event @param {string} day */
export function onDay(event, day) {
  if (event.allDay) return event.start.slice(0, 10) <= day && day < event.end.slice(0, 10);
  const start = new Date(day + "T00:00:00"), end = new Date(start);
  end.setDate(end.getDate() + 1);
  return new Date(event.start) < end && new Date(event.end) > start;
}
/** Where a timed entry sits in a window of hours on one day, in hours from the window's start, clipped to the window; null when it is outside.
 * @param {{start:string,end:string,allDay?:boolean}} event @param {string} day @param {number} first @param {number} last */
export function placeInDay(event, day, first, last) {
  if (event.allDay || !onDay(event, day)) return null;
  const base = new Date(day + "T00:00:00").getTime();
  const from = Math.max(first, (new Date(event.start).getTime() - base) / 3_600_000);
  const to = Math.min(last, (new Date(event.end).getTime() - base) / 3_600_000);
  return to > from ? { from: from - first, length: to - from } : null;
}
/** Minutes an entry books on a day; all-day entries book none. @param {{start:string,end:string,allDay?:boolean}} event @param {string} day */
export function bookedMinutes(event, day) {
  const slot = placeInDay(event, day, 0, 24);
  return slot ? slot.length * 60 : 0;
}

/** Cost per source for each of the last days, from the entries of a usage report. Days are UTC, as in the report.
 * @param {{at:string,source:string,costDkk:number|null,metric:string,quantity:number,estimated?:boolean,costStatus?:string}[]} entries
 * @param {string[]} days UTC days, oldest first */
export function usageBySource(entries, days) {
  const index = new Map(days.map((day, i) => [day, i]));
  /** @type {Map<string,{name:string,values:number[],total:number,tokens:number}>} */
  const sources = new Map();
  let estimated = 0;
  for (const entry of entries) {
    const at = index.get(entry.at.slice(0, 10));
    if (at === undefined) continue;
    let source = sources.get(entry.source);
    if (!source) sources.set(entry.source, source = { name: entry.source, values: days.map(() => 0), total: 0, tokens: 0 });
    if (entry.costDkk !== null) {
      source.values[at] += entry.costDkk;
      source.total += entry.costDkk;
      if (entry.estimated || entry.costStatus === "estimated") estimated++;
    }
    if (/tokens$/.test(entry.metric)) source.tokens += entry.quantity;
  }
  return { sources: [...sources.values()].sort((a, b) => b.total - a.total), estimated };
}

/** How the Activity tiles share the widget: the columns and rows whose tiles come nearest a wide, low shape. The tiles
 * always fill the widget exactly and never scroll: when it is too small for every tile at a readable size, the
 * arrangement that shrinks them least is used and each tile drops its smaller lines.
 * @param {number} width @param {number} height @param {number} count */
export function tileGrid(width, height, count) {
  const minWidth = 140, minHeight = 104, shape = 2.2;
  if (!(width > 0 && height > 0) || count < 1) return { columns: Math.max(1, count), tileWidth: 0, tileHeight: 0 };
  const options = [];
  for (let columns = count; columns >= 1; columns--) {
    const rows = Math.ceil(count / columns);
    // One arrangement per number of rows: the fewest columns that give it, so no row is left half empty for nothing.
    if (columns > 1 && Math.ceil(count / (columns - 1)) === rows) continue;
    options.push({ columns, tileWidth: width / columns, tileHeight: height / rows, empty: columns * rows - count });
  }
  const pick = option => ({ columns: option.columns, tileWidth: option.tileWidth, tileHeight: option.tileHeight });
  const roomy = options.filter(option => option.tileHeight >= minHeight && option.tileWidth >= minWidth);
  if (!roomy.length) {
    const room = option => Math.min(option.tileWidth / minWidth, option.tileHeight / minHeight);
    return pick(options.reduce((best, option) => room(option) > room(best) ? option : best));
  }
  // A tile is best either compact or tall enough for a chart below its figures; in between it only holds empty room.
  const off = option => Math.abs(Math.log(option.tileWidth / option.tileHeight / shape)) + (option.tileHeight > 124 && option.tileHeight < 170 ? 1 : 0) + option.empty * .25;
  return pick(roomy.reduce((best, option) => off(option) < off(best) ? option : best));
}

/** Sessions on each of the given days, by the same rule as countSessions; null for a day that has not come yet.
 * @param {Record<string,unknown>[]} synced @param {{sessionType:string,startedAt:string,deletedAt?:string|null}[]} logged
 * @param {string[]} days @param {string} today @param {"gym"|"run"} kind @returns {(number|null)[]} */
export function sessionsPerDay(synced, logged, days, today, kind) {
  return days.map(day => day > today ? null : countSessions(synced, logged, day, day)[kind]);
}
