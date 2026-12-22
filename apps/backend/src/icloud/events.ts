import ICAL from 'ical.js';
import { calendarLocalTime, localDateTimeUtc } from '../calendar-time.js';
import { attachVerifiedCalendarIdentity } from '../core/native-results.js';
import type { Appointment } from '../google/calendar-edit-routes.js';
import { eventKey, strongTag, unavailable, type CalDav, type Collection } from './caldav.js';
import { CalendarError } from './credentials.js';

type Time = InstanceType<typeof ICAL.Time>;
type Event = InstanceType<typeof ICAL.Event>;
type Resource = { file: string; text: string; etag: string | undefined };

function zoneOf(event: Event, field: string, value: Time, fallback: string) {
  if (value.zone === ICAL.Timezone.utcTimezone) return 'UTC';
  const zone = event.component.getFirstProperty(field)?.getParameter('tzid');
  return typeof zone === 'string' ? zone : fallback;
}

function instant(value: Time, zone: string, disambiguation?: 'earlier') {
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

function parse(text: string) {
  const root = new ICAL.Component(ICAL.parse(text));
  const parts = root.getAllSubcomponents('vevent');
  const masters = parts.filter((part) => !part.hasProperty('recurrence-id'));
  if (root.name !== 'vcalendar' || masters.length !== 1 || !masters[0]!.hasProperty('uid')) throw unavailable();
  const master = new ICAL.Event(masters[0]!, { strictExceptions: true });
  const blocked = master.isRecurring() || parts.length !== 1 || root.hasProperty('method') ||
    master.component.getAllSubcomponents().length > 0 ||
    ['attendee', 'organizer', 'attach', 'exrule', 'exdate', 'duration'].some((key) => master.component.hasProperty(key));
  return { root, master, blocked };
}

export function readEvents(resource: Resource, calendar: Collection, timeZone: string,
  window?: { from: Date; to: Date; query?: string | undefined }, occurrence?: string, personal?: Pick<CalDav, 'matches'>) {
  const { master, blocked } = parse(resource.text);
  const etag = strongTag.test(resource.etag ?? '') ? resource.etag : undefined;
  const events: Record<string, unknown>[] = [];
  const seriesZone = zoneOf(master, 'dtstart', master.startDate, timeZone);
  function add(item: Event, startDate: Time, endDate: Time, original?: Time) {
    if (item.component.getFirstPropertyValue('status') === 'CANCELLED') return;
    const zone = zoneOf(item, 'dtstart', startDate, timeZone);
    const start = instant(startDate, zone, 'earlier');
    const endZone = zoneOf(item, 'dtend', endDate, zone);
    const end = instant(endDate, endZone, 'earlier');
    const allDay = startDate.isDate;
    const malformed = allDay !== endDate.isDate || end < start || !Number.isFinite(+start) || !Number.isFinite(+end) ||
      (allDay && +end === +start);
    if (malformed) {
      if (!window || !Number.isFinite(+start) || !Number.isFinite(+end)) throw unavailable();
      const dayEnd = (value: Time, tz: string) => {
        const next = value.clone();
        next.adjust(1, 0, 0, 0);
        return +instant(next, tz, 'earlier');
      };
      const lo = Math.min(+start, +end);
      const hi = Math.max(
        +start,
        +end,
        ...(startDate.isDate ? [dayEnd(startDate, zone)] : []),
        ...(endDate.isDate ? [dayEnd(endDate, endZone)] : []),
      );
      if (lo < +window.to && hi > +window.from) throw unavailable();
      return;
    }
    if (window && (start >= window.to || (end <= window.from && start < window.from))) return;
    if (window?.query && ![item.summary, item.location, item.description, ...item.attendees.map((p) => p.toICALString())]
      .some((value) => value?.toLowerCase().includes(window.query!.toLowerCase()))) return;
    const originalStartTime = original && (original.isDate
      ? { date: original.toString() } : { dateTime: instant(original, seriesZone, 'earlier').toISOString(), timeZone: seriesZone });
    const free = item.component.getFirstPropertyValue('transp') === 'TRANSPARENT';
    if (personal) {
      // The shared reader qualifies these resource-local IDs and deduplicates copies by UID and slot.
      if (item.summary && typeof item.summary !== 'string') throw unavailable();
      const self = item.attendees.find(p => personal.matches(String(p.getFirstValue()).replace(/^mailto:/iu, '')));
      const answer = String(self?.getParameter('partstat') ?? 'NEEDS-ACTION').toLowerCase();
      const personalEvent: Record<string, unknown> = {
        id: (original?.toICALString() ?? '') + '_' + resource.file, iCalUID: master.uid,
        summary: item.summary || '(No title)', location: item.location, description: item.description,
        start: allDay ? { date: startDate.toString() } : { dateTime: start.toISOString() },
        end: allDay ? { date: endDate.toString() } : { dateTime: end.toISOString() },
        transparency: free ? 'transparent' : 'opaque', status: 'confirmed',
        ...(self ? { attendees: [{ self: true, responseStatus: answer === 'needs-action' ? 'needsAction' : answer }] } : {}),
        ...(original ? { recurringEventId: '_' + resource.file, originalStartTime } : {}),
      };
      attachVerifiedCalendarIdentity(personalEvent, {
        calendarId: calendar.id,
        eventId: eventKey(calendar.id, resource.file, original?.toICALString()),
        readOnly: calendar.readOnly || blocked || !etag,
      });
      events.push(personalEvent);
      return;
    }
    const id = eventKey(calendar.id, resource.file, original?.toICALString());
    events.push({
      id, source: 'icloud', calendarId: calendar.id, readOnly: calendar.readOnly || blocked || !etag,
      subject: item.summary || '(No title)', allDay, etag,
      start: allDay ? startDate.toString() : start.toISOString(),
      end: allDay ? endDate.toString() : end.toISOString(),
      ...(!allDay ? { startLocal: calendarLocalTime(start, timeZone), endLocal: calendarLocalTime(end, timeZone) } : {}),
      ...(item.location ? { location: item.location } : {}),
      transparency: free ? 'free' : 'busy',
      ...(original ? { recurringEventId: eventKey(calendar.id, resource.file), originalStartTime } : {}),
      ...(!window ? {
        ...(item.description ? { description: item.description } : {}),
        ...(!original && master.isRecurring() ? { recurrence: master.component.getAllProperties()
          .filter((p) => ['rrule', 'exdate', 'rdate', 'exrule'].includes(p.name)).map((p) => p.toICALString()) } : {}),
        timeZone: zone,
      } : {}),
    });
  }

  if (!master.isRecurring() || (!window && !occurrence)) {
    if (!occurrence) add(master, master.startDate, master.endDate);
  } else {
    // Limit expansion of untrusted rules and include detached occurrences moved into this window.
    const lastDay = window && new Date(window.to.getTime() + 86400000).toISOString().slice(0, 10);
    const firstDay = window && new Date(window.from.getTime() - 86400000 - Math.abs(master.duration.toSeconds()) * 1000).toISOString().slice(0, 10);
    const iterator = master.iterator();
    const seen = new Set<string>();
    for (let count = 0; ; count++) {
      if (count >= 20_000 || events.length > 2000) throw unavailable();
      const next = iterator.next();
      if (!next) break;
      const day = next.toString().slice(0, 10);
      if (lastDay && day > lastDay) break;
      if (firstDay && day < firstDay) continue;
      if (occurrence && next.toICALString() !== occurrence) {
        if (next.toICALString() > occurrence) break;
        continue;
      }
      const details = master.getOccurrenceDetails(next);
      seen.add(next.toICALString());
      if (details.item.component.getFirstPropertyValue('status') !== 'CANCELLED') {
        add(details.item, details.startDate, details.endDate, next);
      }
      if (occurrence) break;
    }
    for (const exception of Object.values(master.exceptions)) {
      const key = exception.recurrenceId.toICALString();
      if (!seen.has(key) && (!occurrence || occurrence === key)) add(exception, exception.startDate, exception.endDate, exception.recurrenceId);
    }
  }
  return events;
}

export function checkWritable(text: string) {
  const data = parse(text);
  if (data.blocked) throw new CalendarError(400, 'Repeating events, invitations, alarms, attachments and duration-based events are read-only in iCloud.');
  return { ...data, text };
}

function writeTime(input: string, allDay: boolean, zone: string, previous?: Time) {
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

// Re-emitting a full VCALENDAR through ICAL changes escaping, parameters and folding.
// Only splice complete logical lines inside the one validated, childless VEVENT.
function patchEvent(original: string, changes: Map<string, string>) {
  const refuse = () => new CalendarError(400, 'Cannot safely preserve this iCloud event’s properties.');
  const begin = /(?<=\n)BEGIN:VEVENT\r?\n/giu;
  const end = /(?<=\n)END:VEVENT(?=\r?\n)/giu;
  const first = begin.exec(original);
  const last = end.exec(original);
  if (!first || !last || first.index >= last.index || begin.test(original) || end.test(original)) throw refuse();
  const offset = first.index + first[0].length;
  const eol = first[0].endsWith('\r\n') ? '\r\n' : '\n';
  const lines = original.slice(offset, last.index).split(/(?<=\n)(?![ \t])/u);
  const seen = new Set<string>();
  const body = lines.map((line) => {
    if (!line) return '';
    const key = /^([a-z0-9-]+)[:;]/iu.exec(line)?.[1]?.toLowerCase();
    if (!key || key === 'begin' || key === 'end') throw refuse();
    if (!changes.has(key)) return line;
    if (seen.has(key) && key !== 'x-apple-structured-location') throw refuse();
    seen.add(key);
    const replacement = changes.get(key)!;
    return replacement ? replacement + eol : '';
  });
  for (const [key, line] of changes) if (!seen.has(key) && line) body.push(line + eol);
  return original.slice(0, offset) + body.join('') + original.slice(last.index);
}

export function serialize(input: Appointment, uid: string, now: Date, timeZone: string, existing?: ReturnType<typeof checkWritable>) {
  const root = existing?.root ?? new ICAL.Component('vcalendar');
  const event = existing?.master ?? new ICAL.Event();
  if (!existing) {
    root.addPropertyWithValue('version', '2.0');
    root.addPropertyWithValue('prodid', '-//Jarvis//Calendar//EN');
    event.uid = uid;
    root.addSubcomponent(event.component);
  }
  const part = event.component;
  const changes = new Map<string, string>();
  const change = (key: string, value: string | Time) => {
    const property = part.updatePropertyWithValue(key, value);
    changes.set(key, ICAL.helpers.foldline(property.toICALString()));
  };
  for (const key of ['dtstart', 'dtend']) {
    const current = part.getFirstProperty(key);
    const old = current?.getFirstValue() ?? (existing && key === 'dtend' ? event.endDate : undefined);
    const zone = old instanceof ICAL.Time && !old.isDate ? zoneOf(event, key, old, timeZone) : 'UTC';
    const requested = key === 'dtstart' ? input.start : input.end;
    if (old instanceof ICAL.Time && old.isDate === input.allDay &&
      (old.isDate ? old.toString() === requested : instant(old, zone, 'earlier').getTime() === Date.parse(requested))) continue;
    const value = writeTime(requested, input.allDay, zone, old instanceof ICAL.Time ? old : undefined);
    const tzid = current?.getParameter('tzid');
    part.removeAllProperties(key);
    const property = part.addPropertyWithValue(key, value);
    if (!input.allDay && typeof tzid === 'string' && zone !== 'UTC') property.setParameter('tzid', tzid);
    changes.set(key, ICAL.helpers.foldline(property.toICALString()));
  }
  const text = (value: string) => value.replace(/\r\n?/gu, '\n');
  if (!existing || input.subject !== (event.summary || '(No title)')) change('summary', text(input.subject.trim()));
  if (input.description !== undefined && text(input.description) !== (event.description ?? '')) change('description', text(input.description));
  if (input.location !== undefined && text(input.location) !== (event.location ?? '')) {
    change('location', text(input.location));
    changes.set('x-apple-structured-location', '');
  }
  const transparency = input.transparency === 'free' ? 'TRANSPARENT' : 'OPAQUE';
  if (input.transparency !== undefined && transparency !== (part.getFirstPropertyValue('transp') ?? 'OPAQUE')) change('transp', transparency);
  if (existing && !changes.size) return existing.text;
  for (const key of ['dtstamp', 'last-modified']) change(key, ICAL.Time.fromJSDate(now, true));
  return existing ? patchEvent(existing.text, changes) : root.toString() + '\r\n';
}
