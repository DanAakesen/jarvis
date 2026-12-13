// Layout and time maths of the Calendar page. Pure, so the hour grid, the drag and the editor agree on one rule each.
import { dayKey, fieldTime } from "../../shared/event-time.mjs";

/** The columns that entries which overlap in time share side by side. Entries that touch end to start do not overlap.
 * @param {{id:string,from:number,to:number}[]} items hours from midnight
 * @returns {Map<string,{lane:number,lanes:number}>} the column of each entry and how many columns its group has */
export function lanes(items) {
  const placed = new Map();
  let group = [], ends = [], groupEnd = -Infinity;
  const close = () => { for (const id of group) placed.get(id).lanes = ends.length; group = []; ends = []; };
  for (const item of [...items].sort((a, b) => a.from - b.from || b.to - a.to)) {
    if (item.from >= groupEnd) close();
    let lane = ends.findIndex(end => end <= item.from);
    if (lane < 0) lane = ends.length;
    ends[lane] = item.to;
    placed.set(item.id, { lane, lanes: 1 });
    group.push(item.id);
    groupEnd = Math.max(groupEnd, item.to);
  }
  close();
  return placed;
}

/** ISO week number of a local day. @param {string} day */
export function isoWeek(day) {
  const [y, m, d] = day.split("-").map(Number), date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + 3 - (date.getUTCDay() + 6) % 7);
  const first = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((date.getTime() - first.getTime()) / 86400000 - 3 + (first.getUTCDay() + 6) % 7) / 7);
}

/** The editor fields of an entry dragged from one day to another. With minutes (from local midnight) a timed entry starts
 *  there and keeps its length; without, every entry keeps its time of day and moves by whole days.
 * @param {{start:string,end:string,allDay:boolean}} item @param {string} from @param {string} to @param {number|null} [minutes] */
export function moved(item, from, to, minutes = null) {
  // Date-only timestamps are UTC, so the difference counts whole days across a clock change.
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
  const shift = stamp => { const d = new Date(stamp); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, d.getHours(), d.getMinutes()); };
  if (item.allDay) {
    const date = stamp => { const [y, m, d] = stamp.slice(0, 10).split("-").map(Number); return dayKey(new Date(y, m - 1, d + days)); };
    return { start: date(item.start), end: date(item.end) };
  }
  if (minutes === null) return { start: fieldTime(shift(item.start)), end: fieldTime(shift(item.end)) };
  const [y, m, d] = to.split("-").map(Number), start = new Date(y, m - 1, d, 0, minutes);
  return { start: fieldTime(start), end: fieldTime(new Date(start.getTime() + Date.parse(item.end) - Date.parse(item.start))) };
}

/** The repeat rules the editor offers, as Google Calendar recurrence lines. */
export const repeats = [
  ["", "Does not repeat"], ["RRULE:FREQ=DAILY", "Every day"], ["RRULE:FREQ=WEEKLY", "Every week"],
  ["RRULE:FREQ=WEEKLY;INTERVAL=2", "Every 2 weeks"], ["RRULE:FREQ=MONTHLY", "Every month"], ["RRULE:FREQ=YEARLY", "Every year"],
];

/** How many of the editable fields differ between a draft and the entry it started from.
 * @param {Record<string, unknown>} draft @param {Record<string, unknown>|null|undefined} initial */
export function changed(draft, initial) {
  if (!initial) return 0;
  return ["subject", "start", "end", "allDay", "location", "recurrence", "workMirror"].filter(key => JSON.stringify(draft[key] ?? "") !== JSON.stringify(initial[key] ?? "")).length;
}
