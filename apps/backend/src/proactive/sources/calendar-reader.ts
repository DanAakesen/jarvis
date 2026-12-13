import { isMirrorAttendee, type MirrorEmails } from '../../google/calendar-mirror.js';
import { calendarViewPath } from '../../google/tools.js';
import type { GoogleApiClient } from '../../google/api-client.js';
import { copenhagenDateStart } from '../time.js';

const MAX_EVENTS = 50;
const MAX_PAGES = 2;

export interface CalendarEvent {
  id?: string;
  title: string;
  location: string;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  attendeeCount: number;
  /** The series slot of a recurring instance (Google's `originalStartTime`), part of its travel block ids. */
  originalStart?: string;
  /** Marked free (Google's default for an all-day entry, a stay included). */
  free?: true;
  /** Dan's own answer to an invitation he has not accepted: `needsAction` or `tentative` (declined entries are left out). */
  response?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(0);
  const [year, month, day] = value.split('-').map(Number);
  parsed.setUTCFullYear(year!, month! - 1, day!);
  parsed.setUTCHours(0, 0, 0, 0);
  return parsed.toISOString().slice(0, 10) === value;
}

function eventInstant(value: unknown): { date: Date; allDay: boolean } | undefined {
  const input = record(value);
  if (typeof input?.date === 'string') {
    if (!validCalendarDate(input.date)) return undefined;
    return { date: copenhagenDateStart(input.date), allDay: true };
  }
  if (typeof input?.dateTime !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(input.dateTime) ||
      !validCalendarDate(input.dateTime.slice(0, 10))) return undefined;
  const date = new Date(input.dateTime);
  return Number.isFinite(date.getTime()) ? { date, allDay: false } : undefined;
}

function normalizeEvent(value: unknown, includeFree = false, mirrorEmail?: MirrorEmails): CalendarEvent | undefined {
  const event = record(value);
  if (!event || event.status === 'cancelled' || (event.transparency === 'transparent' && !includeFree)) return undefined;
  const attendees = Array.isArray(event.attendees) ? event.attendees : [];
  if (attendees.some((attendee) => {
    const item = record(attendee);
    return item?.self === true && item.responseStatus === 'declined';
  })) return undefined;

  const start = eventInstant(event.start);
  const end = eventInstant(event.end);
  if (!start || !end || start.allDay !== end.allDay || end.date <= start.date) return undefined;
  const title = typeof event.summary === 'string' ? event.summary : '';
  const location = typeof event.location === 'string' ? event.location : '';
  const original = record(event.originalStartTime);
  const response = attendees.map(record).find((item) => item?.self === true)?.responseStatus;
  const originalStart = typeof original?.dateTime === 'string' ? original.dateTime : typeof original?.date === 'string' ? original.date : '';
  return {
    ...(typeof event.id === 'string' && event.id ? { id: event.id } : {}),
    ...(originalStart ? { originalStart } : {}),
    ...(event.transparency === 'transparent' ? { free: true as const } : {}),
    ...(response === 'needsAction' || response === 'tentative' ? { response } : {}),
    title,
    location,
    startsAt: start.date,
    endsAt: end.date,
    allDay: start.allDay,
    attendeeCount: attendees.filter((attendee) => {
      const item = record(attendee);
      return item && item.self !== true && !isMirrorAttendee(item, mirrorEmail);
    }).length,
  };
}

export async function readCalendarEvents(
  google: GoogleApiClient,
  { from, to, signal, includeFree = false, mirrorEmail }: {
    from: Date; to: Date; signal: AbortSignal;
    /** Keep events marked free, such as an all-day stay (Google's default for all-day events). */
    includeFree?: boolean;
    /** Optional active or retiring work mirror email(s) excluded from attendee counts. */
    mirrorEmail?: MirrorEmails;
  },
): Promise<CalendarEvent[]> {
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
    throw new RangeError('Invalid calendar range');
  }
  const events: CalendarEvent[] = [];
  const session = await google.openReadSession?.('calendar', signal);
  const get = session?.get ?? ((path: string) => google.request('calendar', path, { method: 'GET', signal }));
  let remaining = MAX_EVENTS;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES && remaining > 0; page += 1) {
    const payload = await get(calendarViewPath(from, to, MAX_EVENTS, undefined, pageToken));
    if (payload.items !== undefined && !Array.isArray(payload.items)) throw new TypeError('Invalid calendar response');
    const items = Array.isArray(payload.items) ? payload.items.slice(0, remaining) : [];
    remaining -= items.length;
    for (const item of items) {
      const event = normalizeEvent(item, includeFree, mirrorEmail);
      if (event && event.startsAt < to && event.endsAt > from) events.push(event);
    }
    pageToken = typeof payload.nextPageToken === 'string' && payload.nextPageToken
      ? payload.nextPageToken
      : undefined;
    if (!pageToken) break;
  }
  return events.sort((left, right) => left.startsAt.getTime() - right.startsAt.getTime());
}
