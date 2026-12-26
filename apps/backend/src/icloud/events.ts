import ICAL from 'ical.js';
import { calendarLocalTime } from '../calendar-time.js';
import { attachVerifiedCalendarIdentity } from '../core/native-results.js';
import type { Appointment } from '../google/calendar-edit-routes.js';
import { eventKey, strongTag, unavailable, type CalDav, type Collection } from './caldav.js';
import { CalendarError } from './credentials.js';
import { eventBlocks, instant, patchBlock, unsafeEdit, writeTime, zoneOf, type Time } from './ics.js';
import { recurringSeries } from './series.js';

type Event = InstanceType<typeof ICAL.Event>;
type Resource = { file: string; text: string; etag: string | undefined };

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
  window?: { from: Date; to: Date; query?: string | undefined }, occurrence?: string, personal?: Pick<CalDav, 'matches'>,
  seriesCapable = false) {
  const { master, blocked } = parse(resource.text);
  const etag = strongTag.test(resource.etag ?? '') ? resource.etag : undefined;
  const events: Record<string, unknown>[] = [];
  const seriesZone = zoneOf(master.component, 'dtstart', master.startDate, timeZone);
  const series = seriesCapable && master.isRecurring() && !calendar.readOnly && etag ? recurringSeries(resource.text) : undefined;
  const readOnly = calendar.readOnly || !etag || (blocked && !series);
  function add(item: Event, startDate: Time, endDate: Time, original?: Time) {
    if (item.component.getFirstPropertyValue('status') === 'CANCELLED') return;
    const zone = zoneOf(item.component, 'dtstart', startDate, timeZone);
    const start = instant(startDate, zone, 'earlier');
    const endZone = zoneOf(item.component, 'dtend', endDate, zone);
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
        readOnly,
      });
      events.push(personalEvent);
      return;
    }
    const id = eventKey(calendar.id, resource.file, original?.toICALString());
    events.push({
      id, source: 'icloud', calendarId: calendar.id, readOnly,
      // Recurring deletion stays with Apple Calendar.
      ...(series ? { editScopes: original ? ['this', 'following', 'series'] : ['series'], canDelete: false } : {}),
      subject: item.summary || '(No title)', allDay, etag,
      start: allDay ? startDate.toString() : start.toISOString(),
      end: allDay ? endDate.toString() : end.toISOString(),
      ...(!allDay ? { startLocal: calendarLocalTime(start, timeZone), endLocal: calendarLocalTime(end, timeZone) } : {}),
      ...(item.location ? { location: item.location } : {}),
      transparency: free ? 'free' : 'busy',
      ...(original ? { recurringEventId: eventKey(calendar.id, resource.file), originalStartTime } : {}),
      ...(!window ? {
        ...(item.description ? { description: item.description } : {}),
        // An editable series keeps its removed dates server-side, so only the rule goes to the editor.
        ...(!original && master.isRecurring() ? { recurrence: series ? [`RRULE:${series.rule}`] : master.component
          .getAllProperties().filter((p) => ['rrule', 'exdate', 'rdate', 'exrule'].includes(p.name))
          .map((p) => p.toICALString()) } : {}),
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

function patchEvent(original: string, changes: Map<string, string>) {
  const [block, ...rest] = eventBlocks(original);
  if (!block || rest.length) throw unsafeEdit();
  return original.slice(0, block.start) + patchBlock(block.text, changes) + original.slice(block.end);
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
    const zone = old instanceof ICAL.Time && !old.isDate ? zoneOf(event.component, key, old, timeZone) : 'UTC';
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
