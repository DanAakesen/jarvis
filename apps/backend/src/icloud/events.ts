import ICAL from 'ical.js';
import { calendarLocalTime, localDateTimeUtc } from '../calendar-time.js';
import type { Appointment } from '../google/calendar-edit-routes.js';
import { eventKey, strongTag, unavailable, type Collection } from './caldav.js';
import { CalendarError } from './credentials.js';

type Time = InstanceType<typeof ICAL.Time>;
type Event = InstanceType<typeof ICAL.Event>;
type Component = InstanceType<typeof ICAL.Component>;
type Resource = { file: string; text: string; etag: string | undefined };

function zoneOf(event: Event, field: string, value: Time, fallback: string) {
  if (value.zone === ICAL.Timezone.utcTimezone) return 'UTC';
  const zone = event.component.getFirstProperty(field)?.getParameter('tzid');
  return typeof zone === 'string' ? zone : fallback;
}

function instant(value: Time, zone: string) {
  if (value.zone === ICAL.Timezone.utcTimezone) return value.toJSDate();
  const local = value.toString() + (value.isDate ? 'T00:00:00' : '');
  const date = localDateTimeUtc(local, zone);
  if (!date) throw unavailable();
  return date;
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
  window?: { from: Date; to: Date; query?: string | undefined }, occurrence?: string) {
  const { master, blocked } = parse(resource.text);
  const etag = strongTag.test(resource.etag ?? '') ? resource.etag : undefined;
  const events: Record<string, unknown>[] = [];
  const seriesZone = zoneOf(master, 'dtstart', master.startDate, timeZone);
  function add(item: Event, startDate: Time, endDate: Time, original?: Time) {
    if (item.component.getFirstPropertyValue('status') === 'CANCELLED') return;
    const zone = zoneOf(item, 'dtstart', startDate, timeZone);
    const start = instant(startDate, zone);
    const end = instant(endDate, zoneOf(item, 'dtend', endDate, zone));
    if (window && (start >= window.to || (end <= window.from && start < window.from))) return;
    if (window?.query && ![item.summary, item.location, item.description, ...item.attendees.map((p) => p.toICALString())]
      .some((value) => value?.toLowerCase().includes(window.query!.toLowerCase()))) return;
    const allDay = startDate.isDate;
    const id = eventKey(calendar.id, resource.file, original?.toICALString());
    events.push({
      id, source: 'icloud', calendarId: calendar.id, readOnly: calendar.readOnly || blocked || !etag,
      subject: item.summary || '(No title)', allDay, etag,
      start: allDay ? startDate.toString() : start.toISOString(),
      end: allDay ? endDate.toString() : end.toISOString(),
      ...(!allDay ? { startLocal: calendarLocalTime(start, timeZone), endLocal: calendarLocalTime(end, timeZone) } : {}),
      ...(item.location ? { location: item.location } : {}),
      transparency: item.component.getFirstPropertyValue('transp') === 'TRANSPARENT' ? 'free' : 'busy',
      ...(original ? { recurringEventId: eventKey(calendar.id, resource.file), originalStartTime: original.isDate
        ? { date: original.toString() } : { dateTime: instant(original, seriesZone).toISOString(), timeZone: seriesZone } } : {}),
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
  return data;
}

function writeTime(input: string, allDay: boolean, zone: string) {
  if (allDay) return ICAL.Time.fromDateString(input);
  const date = new Date(input);
  if (!Number.isFinite(date.getTime()) || date.getUTCMilliseconds()) throw new CalendarError(400, 'Use whole seconds in iCloud.');
  if (zone === 'UTC') return ICAL.Time.fromJSDate(date, true);
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(date).replace(' ', 'T');
  if (localDateTimeUtc(local, zone)?.getTime() !== date.getTime()) throw new CalendarError(400, 'Choose an unambiguous local time.');
  return ICAL.Time.fromDateTimeString(local);
}

export function serialize(input: Appointment, uid: string, now: Date, timeZone: string, existing?: { root: Component; master: Event }) {
  const root = existing?.root ?? new ICAL.Component('vcalendar');
  const event = existing?.master ?? new ICAL.Event();
  if (!existing) {
    root.addPropertyWithValue('version', '2.0');
    root.addPropertyWithValue('prodid', '-//Jarvis//Calendar//EN');
    event.uid = uid;
    root.addSubcomponent(event.component);
  }
  const part = event.component;
  for (const key of ['dtstart', 'dtend']) {
    const current = part.getFirstProperty(key);
    const old = current?.getFirstValue();
    const zone = old instanceof ICAL.Time && !old.isDate ? zoneOf(event, key, old, timeZone) : 'UTC';
    const value = writeTime(key === 'dtstart' ? input.start : input.end, input.allDay, zone);
    const tzid = current?.getParameter('tzid');
    part.removeAllProperties(key);
    const property = part.addPropertyWithValue(key, value);
    if (!input.allDay && typeof tzid === 'string' && zone !== 'UTC') property.setParameter('tzid', tzid);
  }
  const text = (value: string) => value.replace(/\r\n?/gu, '\n');
  event.summary = text(input.subject.trim());
  if (input.description !== undefined) event.description = text(input.description);
  if (input.location !== undefined) event.location = text(input.location);
  if (input.transparency !== undefined) part.updatePropertyWithValue('transp', input.transparency === 'free' ? 'TRANSPARENT' : 'OPAQUE');
  for (const key of ['dtstamp', 'last-modified']) part.updatePropertyWithValue(key, ICAL.Time.fromJSDate(now, true));
  return root.toString() + '\r\n';
}
