/**
 * The words for a calendar read that succeeded, used only when the model never wrote its answer. They come from the recorded tool
 * result alone, so a verified "nothing today" or the real agenda reaches Dan in Chat and Voice alike. They are never sent to the model,
 * logged or stored apart from the reply Dan gets. A result that does not look exactly like a calendar read gives nothing.
 */

export interface CalendarReadScope {
  /** The first instant the read covered. */
  readonly start: Date;
  /** The first instant after the read. */
  readonly end: Date;
  readonly timeZone: string;
  /** The read was "today"; the answer says so as well as the date. */
  readonly today?: boolean;
  /** A text search narrowed the read, so an empty list says nothing about the rest of the calendar. */
  readonly filtered?: boolean;
}

const maxEvents = 100;
const shownEvents = 6;
const maxSubject = 60;
const dayNumber = /^(\d{4})-(\d{2})-(\d{2})$/u;

interface ReadEvent {
  readonly subject: string;
  readonly allDay: boolean;
  readonly start: string;
  readonly end: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Event titles are data from other people: drop control, formatting and markup characters and keep them short. */
function subjectOf(value: unknown): string {
  const text = typeof value === 'string'
    ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}[\]<>`]/gu, ' ').replace(/\s+/gu, ' ').trim()
    : '';
  if (!text) return 'no title';
  const characters = Array.from(text);
  return characters.length > maxSubject ? `${characters.slice(0, maxSubject - 1).join('').trimEnd()}…` : text;
}

function readEvents(value: unknown): ReadEvent[] | undefined {
  if (!Array.isArray(value) || value.length > maxEvents) return undefined;
  const events: ReadEvent[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.start !== 'string' || typeof entry.end !== 'string' || typeof entry.allDay !== 'boolean') {
      return undefined;
    }
    const valid = entry.allDay
      ? dayNumber.test(entry.start) && dayNumber.test(entry.end)
      : !Number.isNaN(Date.parse(entry.start)) && !Number.isNaN(Date.parse(entry.end));
    if (!valid) return undefined;
    events.push({ subject: subjectOf(entry.subject), allDay: entry.allDay, start: entry.start, end: entry.end });
  }
  return events;
}

/** Local calendar day and clock time of an instant, never read from locale-formatted text. */
function localParts(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (type: string) => parts.find(candidate => candidate.type === type)?.value ?? '';
  return {
    key: `${part('year')}-${part('month')}-${part('day')}`,
    day: `${part('weekday')} ${part('day')} ${part('month')}`,
    time: `${part('hour')}:${part('minute')}`,
  };
}

/** A whole date from `YYYY-MM-DD` (an all-day event), with the same day label as a timed one. */
function dateLabel(value: string, offsetDays = 0): string {
  const [, year, month, day] = dayNumber.exec(value)!;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + offsetDays));
  return localParts(date, 'UTC').day;
}

function scopeLabel(scope: CalendarReadScope): { label: string; singleDay: boolean } {
  const first = localParts(scope.start, scope.timeZone);
  const last = localParts(new Date(scope.end.getTime() - 1), scope.timeZone);
  const midnight = (instant: Date) => localParts(instant, scope.timeZone).time === '00:00';
  const wholeDays = midnight(scope.start) && midnight(scope.end);
  const singleDay = first.key === last.key;
  if (scope.today) return { label: `today, ${first.day}`, singleDay: true };
  if (wholeDays) return { label: singleDay ? `on ${first.day}` : `from ${first.day} to ${last.day}`, singleDay };
  const end = localParts(scope.end, scope.timeZone);
  return {
    label: singleDay ? `on ${first.day} between ${first.time} and ${end.time}` : `between ${first.day} ${first.time} and ${end.day} ${end.time}`,
    singleDay,
  };
}

function eventLine(event: ReadEvent, timeZone: string, singleDay: boolean): string {
  let when: string;
  let day: string;
  if (event.allDay) {
    day = dateLabel(event.start);
    const lastDay = dateLabel(event.end, -1);
    when = lastDay === day || event.end <= event.start ? 'all day' : `all day to ${lastDay}`;
  } else {
    const start = new Date(event.start);
    const end = new Date(event.end);
    const from = localParts(start, timeZone);
    const to = localParts(end > start ? new Date(end.getTime() - 1) : end, timeZone);
    const finish = localParts(end, timeZone);
    day = from.day;
    when = from.key === to.key ? `${from.time} to ${finish.time}` : `${from.time} to ${to.day} ${finish.time}`;
  }
  const line = singleDay ? `${when}, ${event.subject}` : `${day}, ${when}, ${event.subject}`;
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}.`;
}

/** The owner-facing answer for a successful read of the personal calendar, or undefined when the result cannot be trusted as one. */
export function calendarReadout(result: unknown, scope: CalendarReadScope): string | undefined {
  if (!isRecord(result) || Number.isNaN(scope.start.getTime()) || Number.isNaN(scope.end.getTime()) || scope.end <= scope.start) {
    return undefined;
  }
  const events = readEvents(result.events);
  if (!events || (result.timeZone !== undefined && result.timeZone !== scope.timeZone)) return undefined;
  const partial = result.partial === true;
  let label: ReturnType<typeof scopeLabel>;
  try { label = scopeLabel(scope); } catch { return undefined; }
  if (events.length === 0) {
    if (partial) return `I couldn't read all of your calendars, so I can't say whether there is anything in your calendar ${label.label}.`;
    return scope.filtered
      ? `Nothing in your calendar ${label.label} matches that search.`
      : `There is nothing in your calendar ${label.label}.`;
  }
  const count = events.length === 1 ? 'one event' : `${events.length} events`;
  const sentences = [scope.filtered
    ? `Your calendar ${label.label} has ${count} that ${events.length === 1 ? 'matches' : 'match'} that search.`
    : `You have ${count} ${label.label}.`];
  for (const event of events.slice(0, shownEvents)) sentences.push(eventLine(event, scope.timeZone, label.singleDay));
  if (events.length > shownEvents) sentences.push(`And ${events.length - shownEvents} more.`);
  if (result.truncated === true) sentences.push(`The list was cut off at ${events.length} events, so there may be more.`);
  if (partial) sentences.push('Some calendars could not be read, so this may be incomplete.');
  return sentences.join(' ');
}
