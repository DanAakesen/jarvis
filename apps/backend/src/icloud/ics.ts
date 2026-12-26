import ICAL from 'ical.js';
import { localDateTimeUtc } from '../calendar-time.js';
import { unavailable } from './caldav.js';
import { CalendarError } from './credentials.js';

export type Time = InstanceType<typeof ICAL.Time>;
export type Component = InstanceType<typeof ICAL.Component>;
export type Changes = Map<string, string | string[]>;

export function zoneOf(component: Component, field: string, value: Time, fallback: string) {
  if (value.zone === ICAL.Timezone.utcTimezone) return 'UTC';
  const zone = component.getFirstProperty(field)?.getParameter('tzid');
  return typeof zone === 'string' ? zone : fallback;
}

export function instant(value: Time, zone: string, disambiguation?: 'earlier') {
  if (value.zone === ICAL.Timezone.utcTimezone) return value.toJSDate();
  const local = value.toString() + (value.isDate ? 'T00:00:00' : '');
  try {
    const date = localDateTimeUtc(local, zone, disambiguation ? { disambiguation } : undefined);
    if (!date) throw unavailable();
    return date;
  } catch (error) {
    // ICAL resolves VTIMEZONE against this resource only, including non-IANA names.
    if (error instanceof RangeError && value.zone.component && value.zone.tzid === zone) return value.toJSDate();
    throw error;
  }
}

export function writeTime(input: string, allDay: boolean, zone: string, previous?: Time) {
  if (allDay) return ICAL.Time.fromDateString(input);
  const date = new Date(input);
  if (!Number.isFinite(date.getTime()) || date.getUTCMilliseconds()) throw new CalendarError(400, 'Use whole seconds in iCloud.');
  if (zone === 'UTC') return ICAL.Time.fromJSDate(date, true);
  let local: string;
  try {
    local = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(date).replace(' ', 'T');
  } catch (error) {
    if (error instanceof RangeError && previous?.zone.component && previous.zone.tzid === zone) {
      const value = ICAL.Time.fromJSDate(date, true).convertToZone(previous.zone);
      if (value.toJSDate().getTime() === date.getTime()) return value;
    }
    throw new CalendarError(400, 'Cannot preserve this event’s time zone.');
  }
  if (localDateTimeUtc(local, zone)?.getTime() !== date.getTime() ||
      localDateTimeUtc(local, zone, { disambiguation: 'earlier' })?.getTime() !== date.getTime() ||
      localDateTimeUtc(local, zone, { disambiguation: 'later' })?.getTime() !== date.getTime()) {
    throw new CalendarError(400, 'Choose an unambiguous local time.');
  }
  return ICAL.Time.fromDateTimeString(local);
}

export function propertyLine(name: string, value: string | Time, tzid?: string) {
  const property = new ICAL.Property(name);
  property.setValue(value);
  if (tzid && value instanceof ICAL.Time && !value.isDate && value.zone !== ICAL.Timezone.utcTimezone) {
    property.setParameter('tzid', tzid);
  }
  return ICAL.helpers.foldline(property.toICALString());
}

export const unsafeEdit = () => new CalendarError(400, 'Cannot safely preserve this iCloud event’s properties.');

/** The exact source text of every VEVENT, so untouched calendar text is never re-serialised. */
export function eventBlocks(original: string) {
  const pattern = /(?<=\n)BEGIN:VEVENT\r?\n[\s\S]*?(?<=\n)END:VEVENT\r?\n/giu;
  return Array.from(original.matchAll(pattern), (match) => ({
    start: match.index, end: match.index + match[0].length, text: match[0],
  }));
}

// Re-emitting a full VCALENDAR through ICAL changes escaping, parameters and folding.
// Only splice complete logical lines inside one childless VEVENT.
export function patchBlock(block: string, changes: Changes) {
  const parts = /^(BEGIN:VEVENT(\r?\n))([\s\S]*?)(END:VEVENT\r?\n)$/iu.exec(block);
  if (!parts) throw unsafeEdit();
  const [, begin, eol, inner, end] = parts as unknown as [string, string, string, string, string];
  const seen = new Set<string>();
  const joined = (value: string | string[]) => [value].flat().filter(Boolean).map((line) => line + eol).join('');
  const body = inner.split(/(?<=\n)(?![ \t])/u).map((line) => {
    if (!line) return '';
    const key = /^([a-z0-9-]+)[:;]/iu.exec(line)?.[1]?.toLowerCase();
    if (!key || key === 'begin' || key === 'end') throw unsafeEdit();
    if (!changes.has(key)) return line;
    const repeated = seen.has(key);
    if (repeated && key !== 'x-apple-structured-location' && key !== 'exdate') throw unsafeEdit();
    seen.add(key);
    return repeated ? '' : joined(changes.get(key)!);
  });
  for (const [key, value] of changes) if (!seen.has(key)) body.push(joined(value));
  return begin + body.join('') + end;
}
