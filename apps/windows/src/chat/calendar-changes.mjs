// Calendar changes this app has confirmed, so a schedule drawn earlier can say it may be out of date.
// The wire carries no filters, account or query for a schedule, so it is never refreshed or widened: it is only marked.
const log = [];
const listeners = new Set();
let sequence = 0;
const KEEP = 200;
const dayOf = value => (typeof value === "string" && /^\d{4}-\d\d-\d\d/.test(value) ? value.slice(0, 10) : null);
const shift = (day, by) => new Date(Date.parse(day + "T00:00:00Z") + by * 86_400_000).toISOString().slice(0, 10);

/** The change counter. A view remembers it when it is drawn and asks `changedSince` later. */
export const calendarSequence = () => sequence;
export const subscribeCalendarChanges = listener => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/**
 * Records one confirmed save or delete. The days are the event's old and new days, one day wider each way for the time zone;
 * a change to a whole series (or to this and the following events) has no known days and affects every schedule.
 * @param {{start?:string;end?:string;original?:{start?:string;end?:string};editScope?:string}} event
 */
export function recordCalendarChange(event) {
  const days = [event?.start, event?.end, event?.original?.start, event?.original?.end].map(dayOf).filter(Boolean).sort();
  const wide = event?.editScope === "series" || event?.editScope === "following" || !days.length;
  sequence += 1;
  log.push({ at: sequence, first: wide ? null : shift(days[0], -1), last: wide ? null : shift(days.at(-1), 1) });
  if (log.length > KEEP) log.splice(0, log.length - KEEP);
  listeners.forEach(listener => listener());
}

/** Whether a change confirmed after `since` may have touched a schedule showing `range` (first and last day, inclusive).
 *  An overflowed log cannot say, so it answers yes. @param {number} since @param {{first:string;last:string}} range */
export function changedSince(since, range) {
  if (sequence <= since) return false;
  if (log.length && log[0].at > since + 1) return true;
  return log.some(change => change.at > since && (change.first === null || !(change.last < range.first || change.first > range.last)));
}
