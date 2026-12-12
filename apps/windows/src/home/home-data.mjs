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
/** First day of a period that ends today: today, the last 7 days or the last 30. @param {"Day"|"Week"|"Month"} period @param {string} today */
export function periodStart(period, today) {
  return period === "Day" ? today : addDays(today, period === "Week" ? -6 : -29);
}

/** The backend's own rule for the weekly training counts (proactive/sources/context.ts): a run, a gym session, or neither.
 * @param {unknown} text @returns {"run"|"gym"|null} */
export function sessionKind(text) {
  const value = String(text ?? "").toLowerCase();
  if (/running|\brun\b/.test(value)) return "run";
  if (/strength|gym|chest|back_biceps|arms_shoulders|legs_core/.test(value)) return "gym";
  return null;
}

/** Sessions between two days. A logged session counts only when no synced session of the same kind starts within two hours of it.
 * @param {Record<string,unknown>[]} synced rows of daily.health.workouts
 * @param {{sessionType:string,startedAt:string,deletedAt?:string|null}[]} logged rows of the workout log
 * @param {string} from @param {string} to */
export function countSessions(synced, logged, from, to) {
  /** @type {{kind:"run"|"gym",at:number}[]} */
  const sessions = [];
  const seen = new Set();
  for (const row of synced) {
    const kind = sessionKind(row.workout_type ?? row.activity_identifier), day = String(row.workout_date ?? "").slice(0, 10);
    if (!kind || day < from || day > to || seen.has(row.id)) continue;
    seen.add(row.id);
    sessions.push({ kind, at: Date.parse(String(row.start_at)) });
  }
  const measured = sessions.slice();
  for (const row of logged) {
    const kind = sessionKind(row.sessionType), at = Date.parse(row.startedAt);
    if (!kind || row.deletedAt || !Number.isFinite(at)) continue;
    const day = dayKey(new Date(at));
    if (day < from || day > to) continue;
    if (measured.some(s => s.kind === kind && Math.abs(s.at - at) <= 2 * 3_600_000)) continue;
    sessions.push({ kind, at });
  }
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
