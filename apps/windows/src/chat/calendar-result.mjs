// The week and day layout of a calendar answer in Chat. Pure: it lays out events that were read by identity from the owner
// service, in one time zone, and never guesses a field the read did not return.
import { isNativeResultScheduleData } from "@jarvis/contracts";
import { addCalendarDays, dayKeyInTimeZone, isValidIanaTimeZone, localDayStartMs } from "../calendar/calendar-availability.mjs";

const DAY = /^\d{4}-\d\d-\d\d$/;
const realDay = value => DAY.test(value) && new Date(value + "T00:00:00Z").toISOString().startsWith(value);

/** One event for display from a fresh `calendarEvent` read, or null when the read is not that event or its schedule is unreadable.
 * The edit version tag is not needed to show an event; opening it still goes through the strict reader.
 * @param {unknown} response
 * @param {{eventId:string,calendarId:string,readOnly:boolean}} identity */
export function displayEvent(response, identity) {
  const event = response && typeof response === "object" && "event" in response ? response.event : null;
  if (!event || typeof event !== "object" || event.id !== identity.eventId) return null;
  if (event.calendarId !== undefined && event.calendarId !== identity.calendarId) return null;
  const allDay = event.allDay === true;
  const start = typeof event.start === "string" ? event.start : "", end = typeof event.end === "string" ? event.end : "";
  if (allDay) {
    if (!realDay(start.slice(0, 10)) || !realDay(end.slice(0, 10)) || end.slice(0, 10) <= start.slice(0, 10)) return null;
  } else if (!(Date.parse(start) < Date.parse(end))) return null;
  return {
    identity,
    subject: typeof event.subject === "string" ? event.subject.trim() : "",
    start: allDay ? start.slice(0, 10) : start,
    end: allDay ? end.slice(0, 10) : end,
    allDay,
    location: typeof event.location === "string" && event.location.trim() ? event.location.trim() : undefined,
    readOnly: identity.readOnly || event.readOnly === true,
  };
}

const scheduleKeys = ["timeZone", "range", "complete", "events"];

/**
 * A server-built `calendar-schedule` result as display events, or null when it is not exactly the shared shape.
 * The shared validator checks the zone, the UTC range, the timed and all-day (date-only, exclusive end) events and their identities;
 * the exact key set here also refuses any other extra field. `viewId` is the one optional key: the live panel and the
 * Voice window's archived entry carry it, an inline view's does not. Nothing is derived from titles, dates or ids.
 * @param {unknown} data
 */
export function scheduleOf(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const keys = Object.keys(data), withView = Object.hasOwn(data, "viewId");
  if (keys.length !== scheduleKeys.length + (withView ? 1 : 0) || !scheduleKeys.every(key => Object.hasOwn(data, key))) return null;
  if (!isNativeResultScheduleData(data)) return null;
  const events = data.events.map(event => ({
    identity: { eventId: event.eventId, calendarId: event.calendarId, readOnly: event.readOnly },
    subject: event.title,
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    location: event.location,
    readOnly: event.readOnly,
  }));
  const first = dayKeyInTimeZone(Date.parse(data.range.start), data.timeZone);
  const last = dayKeyInTimeZone(Date.parse(data.range.end) - 1, data.timeZone);
  return { zone: data.timeZone, complete: data.complete, events, range: { first, last }, ...(withView ? { viewId: data.viewId } : {}) };
}

/** The zone every read agrees on, else the device's own. @param {unknown[]} zones */
export function resolveZone(zones) {
  const agreed = zones.length > 0 && zones.every(zone => zone === zones[0]) && isValidIanaTimeZone(zones[0]) ? zones[0] : null;
  return agreed ? { zone: agreed, device: false } : { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, device: true };
}

const weekdayOf = day => (new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7;
const weekStartOf = day => addCalendarDays(day, -weekdayOf(day));

/** The first and last day an event touches. A timed event that ends at midnight does not touch the day that starts there.
 * @param {ReturnType<typeof displayEvent> & {}} event @param {string} zone */
export function daysOf(event, zone) {
  if (event.allDay) return { first: event.start, last: addCalendarDays(event.end, -1) };
  return { first: dayKeyInTimeZone(Date.parse(event.start), zone), last: dayKeyInTimeZone(Date.parse(event.end) - 1, zone) };
}

/** How an event meets one day: "all" fills the day, "from" and "until" are the first and last day of a longer one.
 * @param {ReturnType<typeof displayEvent> & {}} event @param {string} day @param {string} zone */
function part(event, day, zone) {
  if (event.allDay) return "all";
  const dayStart = localDayStartMs(day, zone), dayEnd = localDayStartMs(addCalendarDays(day, 1), zone);
  const before = Date.parse(event.start) < dayStart, after = Date.parse(event.end) > dayEnd;
  return before && after ? "all" : before ? "until" : after ? "from" : "within";
}

/**
 * Lays events out in days. A range of up to seven days is one row of exactly those days (a single day is a day layout);
 * a longer one is Monday-based weeks, and only weeks that hold an event appear. All-day events (and nothing else) are bars
 * spanning their days, packed into lanes; timed events stay in their day by start time.
 * A requested range of up to seven days is shown whole, empty days included, and widened only if an event lies outside it.
 * @param {(ReturnType<typeof displayEvent> & {})[]} events @param {string} zone
 * @param {{first:string,last:string}} [range]
 */
export function layoutCalendar(events, zone, range) {
  const spans = events.map(event => ({ event, ...daysOf(event, zone) }));
  if (!spans.length) return { zone, layout: "day", weeks: [] };
  const narrow = range && addCalendarDays(range.first, 6) >= range.last;
  const first = [...spans.map(s => s.first), ...(narrow ? [range.first] : [])].sort()[0];
  const last = [...spans.map(s => s.last), ...(narrow ? [range.last] : [])].sort().at(-1);
  const short = addCalendarDays(first, 6) >= last;
  const starts = short ? [first] : [...new Set(spans.flatMap(s => {
    const out = [];
    for (let week = weekStartOf(s.first); week <= s.last; week = addCalendarDays(week, 7)) out.push(week);
    return out;
  }))].sort();
  const weeks = starts.map(start => {
    const count = short ? Math.min(7, Math.round((Date.parse(last) - Date.parse(first)) / 86400000) + 1) : 7;
    const days = Array.from({ length: count }, (_, i) => addCalendarDays(start, i));
    const touching = spans.filter(s => s.first <= days.at(-1) && s.last >= days[0]);
    const bars = [], ends = [];
    const sorted = touching.filter(s => s.event.allDay).sort((a, b) => a.first.localeCompare(b.first) || b.last.localeCompare(a.last) || a.event.subject.localeCompare(b.event.subject));
    for (const s of sorted) {
      const col = Math.max(0, days.indexOf(s.first < days[0] ? days[0] : s.first)), endCol = days.indexOf(s.last > days.at(-1) ? days.at(-1) : s.last);
      let lane = ends.findIndex(end => end < col);
      if (lane < 0) lane = ends.length;
      ends[lane] = endCol;
      bars.push({ event: s.event, col, span: endCol - col + 1, lane, before: s.first < days[0], after: s.last > days.at(-1) });
    }
    const dayItems = days.map(day => ({
      day,
      items: touching.filter(s => !s.event.allDay && s.first <= day && s.last >= day)
        .map(s => ({ event: s.event, part: part(s.event, day, zone) }))
        .sort((a, b) => Date.parse(a.event.start) - Date.parse(b.event.start) || a.event.subject.localeCompare(b.event.subject)),
    }));
    return { start: days[0], days: dayItems, bars, lanes: ends.length };
  });
  return { zone, layout: weeks.length === 1 && weeks[0].days.length === 1 ? "day" : "week", weeks };
}
