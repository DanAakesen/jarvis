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

/** The language of the owner's words; the same two the conversation store and the greeting use. */
export type CalendarReadoutLanguage = 'da' | 'en';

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

interface DayParts { readonly weekday: string; readonly day: string; readonly month: string }

/** Fixed words per language. Nothing from the calendar, the model or the owner is ever put into them except the event titles themselves. */
interface Wording {
  readonly locale: string;
  readonly noTitle: string;
  readonly dayName: (parts: DayParts) => string;
  readonly today: (day: string) => string;
  readonly on: (day: string) => string;
  readonly range: (from: string, to: string) => string;
  readonly between: (from: string, to: string) => string;
  readonly allDay: string;
  readonly allDayTo: (lastDay: string) => string;
  readonly timeRange: (from: string, to: string) => string;
  readonly empty: (label: string) => string;
  readonly emptyFiltered: (label: string) => string;
  readonly emptyPartial: (label: string) => string;
  readonly summary: (events: number, label: string) => string;
  readonly summaryFiltered: (events: number, label: string) => string;
  readonly restNotListed: (shown: number, rest: number) => string;
  readonly cutOff: (events: number) => string;
  readonly partial: string;
  readonly nextEvent: (line: string) => string;
  readonly nextEventFound: (line: string) => string;
  readonly nextEventEarlier: string;
  readonly noNextEvent: (days: number) => string;
  readonly nextEventUnknown: (days: number) => string;
  readonly freeSummary: (slots: number, minutes: number, label: string) => string;
  readonly noFreeSlot: (minutes: number, label: string) => string;
}

const wording: Record<CalendarReadoutLanguage, Wording> = {
  en: {
    locale: 'en-GB',
    noTitle: 'no title',
    dayName: ({ weekday, day, month }) => `${weekday} ${day} ${month}`,
    today: day => `today, ${day}`,
    on: day => `on ${day}`,
    range: (from, to) => `from ${from} to ${to}`,
    between: (from, to) => `between ${from} and ${to}`,
    allDay: 'all day',
    allDayTo: lastDay => `all day to ${lastDay}`,
    timeRange: (from, to) => `${from} to ${to}`,
    empty: label => `There is nothing in your calendar ${label}.`,
    emptyFiltered: label => `Nothing in your calendar ${label} matches that search.`,
    emptyPartial: label =>
      `I couldn't read all of your calendars, so I can't say whether there is anything in your calendar ${label}.`,
    summary: (events, label) => `You have ${events === 1 ? 'one event' : `${events} events`} ${label}.`,
    summaryFiltered: (events, label) =>
      `Your calendar ${label} has ${events === 1 ? 'one event' : `${events} events`} that ${events === 1 ? 'matches' : 'match'} that search.`,
    restNotListed: (shown, rest) => `That is only the first ${shown}; ${rest} more ${rest === 1 ? 'is' : 'are'} not listed.`,
    cutOff: events => `The list was cut off at ${events} events, so there may be more.`,
    partial: 'Some calendars could not be read, so this may be incomplete.',
    nextEvent: line => `Your next event is ${line}`,
    nextEventFound: line => `The next event I found is ${line}`,
    nextEventEarlier: 'Some calendars could not be read, so there may be an earlier one.',
    noNextEvent: days => `There is nothing in your calendar in the next ${days} days.`,
    nextEventUnknown: days =>
      `I couldn't find your next event in the part of your calendar I read, so I can't say whether there is one in the next ${days} days.`,
    freeSummary: (slots, minutes, label) =>
      `You have ${slots === 1 ? 'one open stretch' : `${slots} open stretches`} of at least ${minutes} minutes ${label}.`,
    noFreeSlot: (minutes, label) => `You have no open stretch of ${minutes} minutes ${label}.`,
  },
  da: {
    locale: 'da-DK',
    noTitle: 'uden titel',
    dayName: ({ weekday, day, month }) => `${weekday} den ${day}. ${month}`,
    today: day => `i dag, ${day}`,
    on: day => `på ${day}`,
    range: (from, to) => `fra ${from} til ${to}`,
    between: (from, to) => `mellem ${from} og ${to}`,
    allDay: 'hele dagen',
    allDayTo: lastDay => `hele dagen til ${lastDay}`,
    timeRange: (from, to) => `${from} til ${to}`,
    empty: label => `Der er ikke noget i din kalender ${label}.`,
    emptyFiltered: label => `Der er ikke noget i din kalender ${label}, som matcher den søgning.`,
    emptyPartial: label =>
      `Jeg kunne ikke læse alle dine kalendere, så jeg kan ikke sige, om der er noget i din kalender ${label}.`,
    summary: (events, label) => `Du har ${events === 1 ? 'én aftale' : `${events} aftaler`} ${label}.`,
    summaryFiltered: (events, label) =>
      `Din kalender ${label} har ${events === 1 ? 'én aftale' : `${events} aftaler`}, som matcher den søgning.`,
    restNotListed: (shown, rest) =>
      `Det er kun de første ${shown}; der er ${rest === 1 ? 'én mere' : `${rest} flere`}, som ikke er nævnt.`,
    cutOff: events => `Listen blev afkortet ved ${events} aftaler, så der kan være flere.`,
    partial: 'Nogle kalendere kunne ikke læses, så det kan være ufuldstændigt.',
    nextEvent: line => `Din næste aftale er ${line}`,
    nextEventFound: line => `Den næste aftale, jeg fandt, er ${line}`,
    nextEventEarlier: 'Nogle kalendere kunne ikke læses, så der kan være en tidligere.',
    noNextEvent: days => `Der er ikke noget i din kalender de næste ${days} dage.`,
    nextEventUnknown: days =>
      `Jeg kunne ikke finde din næste aftale i den del af din kalender, jeg læste, så jeg kan ikke sige, om der er en inden for de næste ${days} dage.`,
    freeSummary: (slots, minutes, label) =>
      `Du har ${slots === 1 ? 'ét ledigt tidsrum' : `${slots} ledige tidsrum`} på mindst ${minutes} minutter ${label}.`,
    noFreeSlot: (minutes, label) => `Du har ikke et ledigt tidsrum på ${minutes} minutter ${label}.`,
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Event titles are data from other people: drop control, formatting and markup characters and keep them short. */
function subjectOf(value: unknown, noTitle: string): string {
  const text = typeof value === 'string'
    ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}[\]<>`]/gu, ' ').replace(/\s+/gu, ' ').trim()
    : '';
  if (!text) return noTitle;
  const characters = Array.from(text);
  return characters.length > maxSubject ? `${characters.slice(0, maxSubject - 1).join('').trimEnd()}…` : text;
}

function readEvents(value: unknown, noTitle: string): ReadEvent[] | undefined {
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
    events.push({ subject: subjectOf(entry.subject, noTitle), allDay: entry.allDay, start: entry.start, end: entry.end });
  }
  return events;
}

/** Local calendar day and clock time of an instant, never read from locale-formatted text. */
function localParts(instant: Date, timeZone: string, words: Wording) {
  const parts = new Intl.DateTimeFormat(words.locale, {
    timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (type: string) => parts.find(candidate => candidate.type === type)?.value ?? '';
  return {
    key: `${part('year')}-${part('month')}-${part('day')}`,
    day: words.dayName({ weekday: part('weekday'), day: part('day'), month: part('month') }),
    time: `${part('hour')}:${part('minute')}`,
  };
}

/** A whole date from `YYYY-MM-DD` (an all-day event), with the same day label as a timed one. */
function dateLabel(value: string, words: Wording, offsetDays = 0): string {
  const [, year, month, day] = dayNumber.exec(value)!;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + offsetDays));
  return localParts(date, 'UTC', words).day;
}

function scopeLabel(scope: CalendarReadScope, words: Wording): { label: string; singleDay: boolean } {
  const first = localParts(scope.start, scope.timeZone, words);
  const last = localParts(new Date(scope.end.getTime() - 1), scope.timeZone, words);
  const midnight = (instant: Date) => localParts(instant, scope.timeZone, words).time === '00:00';
  const wholeDays = midnight(scope.start) && midnight(scope.end);
  const singleDay = first.key === last.key;
  if (scope.today) return { label: words.today(first.day), singleDay: true };
  if (wholeDays) return { label: singleDay ? words.on(first.day) : words.range(first.day, last.day), singleDay };
  const end = localParts(scope.end, scope.timeZone, words);
  return {
    label: singleDay
      ? `${words.on(first.day)} ${words.between(first.time, end.time)}`
      : words.between(`${first.day} ${first.time}`, `${end.day} ${end.time}`),
    singleDay,
  };
}

function eventText(event: ReadEvent, timeZone: string, singleDay: boolean, words: Wording): string {
  let when: string;
  let day: string;
  let spansDays: boolean;
  if (event.allDay) {
    day = dateLabel(event.start, words);
    const lastDay = dateLabel(event.end, words, -1);
    spansDays = lastDay !== day && event.end > event.start;
    when = spansDays ? words.allDayTo(lastDay) : words.allDay;
  } else {
    const start = new Date(event.start);
    const end = new Date(event.end);
    const from = localParts(start, timeZone, words);
    const to = localParts(end > start ? new Date(end.getTime() - 1) : end, timeZone, words);
    const finish = localParts(end, timeZone, words);
    day = from.day;
    spansDays = from.key !== to.key;
    when = spansDays ? words.timeRange(from.time, `${to.day} ${finish.time}`) : words.timeRange(from.time, finish.time);
  }
  // The day is left out only when the scope names it and the event stays inside it; an event that began on an earlier day keeps its start date.
  return singleDay && !spansDays ? `${when}, ${event.subject}` : `${day}, ${when}, ${event.subject}`;
}

/** Ends a sentence with a full stop unless the text, such as an event title, already ends one. */
const closed = (text: string) => (/[.!?…]$/u.test(text) ? text : `${text}.`);

function eventLine(event: ReadEvent, timeZone: string, singleDay: boolean, words: Wording): string {
  const line = eventText(event, timeZone, singleDay, words);
  return closed(`${line.charAt(0).toUpperCase()}${line.slice(1)}`);
}

/**
 * The owner-facing answer for a successful read of the personal calendar, or undefined when the result cannot be trusted as one.
 * It is said in the owner's language (English when that is unknown) and says plainly when it is not the whole calendar: an unreadable
 * calendar is never "clear", and only the first few events are named, with the rest counted and marked as not listed.
 */
export function calendarReadout(result: unknown, scope: CalendarReadScope, language: CalendarReadoutLanguage = 'en'): string | undefined {
  if (!isRecord(result) || Number.isNaN(scope.start.getTime()) || Number.isNaN(scope.end.getTime()) || scope.end <= scope.start) {
    return undefined;
  }
  const words = wording[language] ?? wording.en;
  const events = readEvents(result.events, words.noTitle);
  if (!events || (result.timeZone !== undefined && result.timeZone !== scope.timeZone)) return undefined;
  const partial = result.partial === true;
  let label: ReturnType<typeof scopeLabel>;
  try { label = scopeLabel(scope, words); } catch { return undefined; }
  if (events.length === 0) {
    if (partial) return words.emptyPartial(label.label);
    return scope.filtered ? words.emptyFiltered(label.label) : words.empty(label.label);
  }
  const sentences = [scope.filtered ? words.summaryFiltered(events.length, label.label) : words.summary(events.length, label.label)];
  for (const event of events.slice(0, shownEvents)) sentences.push(eventLine(event, scope.timeZone, label.singleDay, words));
  if (events.length > shownEvents) sentences.push(words.restNotListed(shownEvents, events.length - shownEvents));
  if (result.truncated === true) sentences.push(words.cutOff(events.length));
  if (partial) sentences.push(words.partial);
  return sentences.join(' ');
}

/** How far ahead the next-event search looks, so the tool and its words say the same number. */
export const nextEventLookAheadDays = 60;

/**
 * The words for a successful "what is next" read. No event is "nothing" only when the search covered every event it could see, on every
 * calendar; a search that stopped at its own limit or could not read a calendar says it could not tell, and a found event is then only
 * the next one that was seen.
 */
export function nextEventReadout(result: unknown, timeZone: string, language: CalendarReadoutLanguage = 'en'): string | undefined {
  if (!isRecord(result) || result.timeZone !== timeZone || !('event' in result)) return undefined;
  const words = wording[language] ?? wording.en;
  const partial = result.partial === true;
  if (result.event === null) {
    return result.truncated === true || partial ? words.nextEventUnknown(nextEventLookAheadDays) : words.noNextEvent(nextEventLookAheadDays);
  }
  const events = readEvents([result.event], words.noTitle);
  if (events?.length !== 1) return undefined;
  const line = eventText(events[0]!, timeZone, false, words);
  return partial ? `${closed(words.nextEventFound(line))} ${words.nextEventEarlier}` : closed(words.nextEvent(line));
}

/** The words for a successful free-time read: how many open stretches, and the first few by when they are. */
export function freeSlotsReadout(result: unknown, scope: CalendarReadScope, language: CalendarReadoutLanguage = 'en'): string | undefined {
  if (!isRecord(result) || result.timeZone !== scope.timeZone || result.truncated === true || !Array.isArray(result.slots) ||
      typeof result.durationMinutes !== 'number' || !Number.isInteger(result.durationMinutes) || result.slots.length > maxEvents ||
      Number.isNaN(scope.start.getTime()) || Number.isNaN(scope.end.getTime()) || scope.end <= scope.start) {
    return undefined;
  }
  const words = wording[language] ?? wording.en;
  const slots: { start: Date; end: Date }[] = [];
  for (const slot of result.slots) {
    if (!isRecord(slot) || typeof slot.start !== 'string' || typeof slot.end !== 'string') return undefined;
    const start = new Date(slot.start);
    const end = new Date(slot.end);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return undefined;
    slots.push({ start, end });
  }
  let label: ReturnType<typeof scopeLabel>;
  try { label = scopeLabel(scope, words); } catch { return undefined; }
  if (slots.length === 0) return words.noFreeSlot(result.durationMinutes, label.label);
  const sentences = [words.freeSummary(slots.length, result.durationMinutes, label.label)];
  for (const { start, end } of slots.slice(0, shownEvents)) {
    const from = localParts(start, scope.timeZone, words);
    const to = localParts(end, scope.timeZone, words);
    const when = words.timeRange(from.time, from.key === to.key ? to.time : `${to.day} ${to.time}`);
    const line = label.singleDay ? when : `${from.day}, ${when}`;
    sentences.push(`${line.charAt(0).toUpperCase()}${line.slice(1)}.`);
  }
  if (slots.length > shownEvents) sentences.push(words.restNotListed(shownEvents, slots.length - shownEvents));
  return sentences.join(' ');
}
