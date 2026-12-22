import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isMirrorAttendee, mirrorEmailList, type MirrorEmails } from '../../google/calendar-mirror.js';
import { attachVerifiedCalendarIdentity, readVerifiedCalendarIdentity } from '../../core/native-results.js';
import { ToolFailure } from '../../core/tool-registry.js';
import { GoogleApiError, type GoogleApiClient } from '../../google/api-client.js';
import { copenhagenDateStart } from '../time.js';

export function calendarViewPath(
  start: Date,
  end: Date,
  maxResults = 50,
  searchQuery?: string,
  pageToken?: string,
  /** Reads another calendar than `primary`; the response then also names the owner's access role on it. */
  calendarId?: string,
  personal = false,
): string {
  const params = new URLSearchParams({
    timeMin: start.toISOString(),
    timeMax: end.toISOString(),
    maxResults: String(maxResults),
    singleEvents: 'true',
    orderBy: 'startTime',
    fields: `items(id,${personal ? 'iCalUID,description,' : ''}etag,summary,start,end,location,recurringEventId,originalStartTime,transparency,status,eventType,organizer(self),extendedProperties(private),attendees(email,responseStatus,self)),nextPageToken${calendarId ? ',accessRole' : ''}`,
  });
  if (searchQuery) params.set('q', searchQuery);
  if (pageToken) params.set('pageToken', pageToken);
  return `/calendars/${encodeURIComponent(calendarId ?? 'primary')}/events?${params}`;
}

type Row = Record<string, unknown>;
type Get = (path: string) => Promise<Row>;
type Window = { from: Date; to: Date; query?: string | undefined };
type Page = { events: Row[]; incomplete: boolean; truncated: boolean };

export interface PersonalCalendar {
  /** Stable provider-scoped key. Only the Google primary uses the literal 'primary'. */
  key: string;
  range(window: Window): Promise<Page>;
  exact(id: string): Promise<Row | undefined>;
  /** Provider-specific incremental read, with a durable cursor per calendar. */
  changes?(params: URLSearchParams): Promise<Row>;
  hasThread?(thread: string): Promise<boolean>;
}

export interface CalendarProvider {
  /** Count failures without invalidating Google coverage or deferring a Google write. */
  bestEffort?: boolean;
  /** Opt out of discovery for the incremental change tick. */
  pollChanges?: boolean;
  /** Verify ownership without reading events. Bind the read signal when the collections are used. */
  discover(signal: AbortSignal, work: readonly string[]): Promise<
    { state: 'connected'; calendars: (signal: AbortSignal) => PersonalCalendar[] } | { state: 'not_connected' | 'needs_sign_in' | 'unavailable' }
  >;
}

export type CalendarCounts = Partial<Record<'primaryOnly' | 'calendarsSkipped' | 'calendarsTried' | 'incompleteReads' | 'duplicatesRefused' | 'legsSkipped' | 'retries', number>>;

export interface CalendarReadOptions {
  /** Refuse partial discovery, skipped calendars, truncated/incomplete pages or malformed events. */
  strict?: boolean;
}

export function incompleteCalendar(google: GoogleApiClient): never {
  google.calendarCounts?.({ incompleteReads: 1 });
  // An error leaves a wake's job open for reconciliation. A refusal would close it.
  const failure = new ToolFailure('Personal calendar coverage is incomplete. Check Google Calendar and connected calendars again later.');
  // The pending Google write has not started. Its receipt must allow retry in this turn, too.
  failure.cause = new GoogleApiError('unavailable');
  throw failure;
}

function token(page: Row) {
  const next = page.nextPageToken;
  if (next === undefined) return undefined;
  if (typeof next !== 'string' || !next) throw new Error('Invalid calendar page');
  return next;
}

function googleReadOnly(accessRole: unknown): boolean | undefined {
  if (accessRole === 'owner' || accessRole === 'writer') return false;
  if (
    accessRole === 'reader' ||
    accessRole === 'freeBusyReader' ||
    accessRole === 'none' ||
    accessRole === 'writerWithoutPrivateAccess'
  ) {
    return true;
  }
  return undefined;
}

function withGoogleIdentity(event: Row, calendarId: string, readOnly: boolean | undefined): Row {
  if (readOnly === undefined || typeof event.id !== 'string' || !event.id) return event;
  const tagged: Row = { ...event };
  attachVerifiedCalendarIdentity(tagged, { calendarId, eventId: event.id, readOnly });
  return tagged;
}

// A calendar manager need not be its data owner. Use provider identities, never labels, colours or selection.
// Only native consumer calendars qualify. In particular, imported ICS feeds can have an owner role too.
async function googleCalendars(get: Get, work: readonly string[]) {
  const params = new URLSearchParams({ showHidden: 'true', maxResults: '250',
    fields: 'nextPageToken,items(id,primary,accessRole,dataOwner,deleted)' });
  let primary: string | undefined;
  const owners = new Map<string, string>();
  const roles = new Map<string, string>();
  const canonical = (address: string) => address.toLowerCase().replace(/@googlemail\.com$/u, '@gmail.com')
    .replace(/\+[^@]*@/u, '@').replace(/\.(?=[^@]*@)/gu, '');
  const consumer = (id: unknown) => typeof id === 'string' && /^[a-z0-9._+-]+@(?:gmail|googlemail)\.com$/iu.test(id) &&
    !work.some(address => canonical(address) === canonical(id));
  for (let page = 0; page < 10; page++) {
    let result: Row;
    try { result = await get('/users/me/calendarList?' + params); }
    catch (error) {
      // A grant without list access (or an unsupported metadata field) still permits primary reads.
      if (error instanceof GoogleApiError && (error.kind === 'forbidden' || (error.kind === 'rejected' && error.statusCode === 400))) return undefined;
      throw error;
    }
    if (!record(result) || !Array.isArray(result.items)) throw new Error('Invalid calendar list');
    for (const raw of result.items) {
      const row = record(raw);
      if (!row || typeof row.id !== 'string' || !row.id) throw new Error('Invalid calendar');
      if (row.deleted || !['owner', 'writer', 'reader', 'writerWithoutPrivateAccess'].includes(String(row.accessRole))) continue;
      if (row.primary === true) {
        if (row.accessRole === 'owner' && consumer(row.id)) {
          primary = canonical(row.id);
          roles.set('primary', String(row.accessRole));
        }
      } else if (/^[a-z0-9_-]+@group\.calendar\.google\.com$/iu.test(row.id) && typeof row.dataOwner === 'string' && consumer(row.dataOwner)) {
        owners.set(row.id, canonical(row.dataOwner));
        roles.set(row.id, String(row.accessRole));
      }
    }
    const next = token(result);
    if (!next) {
      return primary
        ? { secondary: [...owners].filter(([, owner]) => owner === primary).map(([id]) => id), roles }
        : undefined;
    }
    params.set('pageToken', next);
  }
  throw new Error('Incomplete calendar discovery');
}

function googleCollection(get: Get, id: string, knownAccessRole?: string): PersonalCalendar {
  const path = '/calendars/' + encodeURIComponent(id) + '/events';
  return {
    key: id === 'primary' ? id : 'google:' + id,
    changes: params => get(path + '?' + params),
    async hasThread(thread) {
      const params = new URLSearchParams({ privateExtendedProperty: 'jarvisMailThread=' + thread,
        showDeleted: 'true', maxResults: '10', fields: 'nextPageToken,items(id)' });
      const page = await get(path + '?' + params);
      if (!Array.isArray(page.items) || (!page.items.length && token(page))) throw new Error('Incomplete thread check');
      // A deleted match can be returned without its properties.
      return page.items.length > 0;
    },
    async exact(eventId) {
      try {
        const event = await get(path + '/' + encodeURIComponent(eventId));
        return withGoogleIdentity(event, id, googleReadOnly(knownAccessRole));
      }
      catch (error) {
        if (error instanceof GoogleApiError && error.kind === 'not-found') return undefined;
        throw error;
      }
    },
    async range({ from, to, query }) {
      const events: Row[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await get(calendarViewPath(from, to, 100, query, cursor, id, true));
        if (!record(page) || !Array.isArray(page.items) || page.items.length > 100) throw new Error('Invalid calendar page');
        const readOnly = googleReadOnly(page.accessRole ?? knownAccessRole);
        for (const raw of page.items) {
          const row = record(raw);
          events.push(row ? withGoogleIdentity(row, id, readOnly) : raw as Row);
        }
        cursor = token(page);
        if (!cursor) return { events, incomplete: false, truncated: false };
        if (seen.has(cursor)) break;
        seen.add(cursor);
      } while (seen.size < 10);
      return { events, incomplete: true, truncated: true };
    },
  };
}

function readFailure(google: GoogleApiClient, error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) throw signal.reason;
  if (error instanceof ToolFailure) throw error;
  if (error instanceof GoogleApiError && error.kind !== 'unavailable' && error.kind !== 'throttled') throw error;
  return incompleteCalendar(google);
}

export function isStaleCalendar(calendar: PersonalCalendar, error: unknown) {
  return calendar.key !== 'primary' && error instanceof GoogleApiError &&
    (error.kind === 'forbidden' || error.kind === 'not-found');
}

// Only metadata lives for the wake or tool chain. Each read binds a fresh session and signal,
// so the short wake preparation timeout cannot cancel the final checks before a write.
export interface CalendarDiscovery {
  current?: {
    google: GoogleApiClient;
    key: string;
    secondary: ReturnType<typeof googleCalendars>;
    providers: Map<CalendarProvider, ReturnType<CalendarProvider['discover']>>;
  };
}
export const calendarDiscovery = new AsyncLocalStorage<CalendarDiscovery>();

async function discoverProvider(
  entry: NonNullable<CalendarDiscovery['current']>,
  provider: CalendarProvider,
  signal: AbortSignal,
  work: readonly string[],
  strict: boolean,
) {
  const owned = !entry.providers.has(provider);
  const pending = entry.providers.get(provider) ?? provider.discover(signal, work);
  if (owned) entry.providers.set(provider, pending);
  try {
    const result = await pending;
    if (signal.aborted) throw signal.reason;
    if (result.state === 'connected') return { complete: true as const, bind: result.calendars, bestEffort: provider.bestEffort };
    if (result.state === 'not_connected') {
      if (entry.providers.get(provider) === pending) entry.providers.delete(provider);
      return { complete: true as const };
    }
    throw new Error('Calendar unavailable');
  } catch (error) {
    if (signal.aborted) {
      if (owned && entry.providers.get(provider) === pending) entry.providers.delete(provider);
      throw signal.reason;
    }
    // A slow or failed provider can recover later. Retry just that provider on the next read.
    if (entry.providers.get(provider) === pending) entry.providers.delete(provider);
    if (!provider.bestEffort) throw error;
    if (!strict) entry.google.calendarCounts?.({ calendarsSkipped: 1 });
    return { complete: false as const };
  }
}

export async function discoverCalendars(
  google: GoogleApiClient,
  signal: AbortSignal,
  work: readonly string[],
  pinned?: Get,
  options?: CalendarReadOptions,
) {
  signal.throwIfAborted();
  const strict = options?.strict === true;
  try {
    const session = pinned ? undefined : await google.openReadSession?.('calendar', signal);
    signal.throwIfAborted();
    const get = pinned ?? session?.get ?? ((path: string) => google.request('calendar', path, { method: 'GET', signal }));
    const scope = pinned ? undefined : calendarDiscovery.getStore();
    const key = JSON.stringify([session?.grantKey ?? session?.cacheKey, work]);
    let entry = scope?.current;
    if (!entry || entry.google !== google || entry.key !== key) {
      const secondary = googleCalendars(get, work).then(ids => {
        if (!ids) google.calendarCounts?.({ primaryOnly: 1 });
        return ids;
      });
      entry = { google, key, secondary, providers: new Map() };
      if (scope) scope.current = entry;
    }
    const enabled = (google.calendarProviders ?? []).filter(provider => !pinned || provider.pollChanges !== false);
    const [discovered, ...providers] = await Promise.all([
      entry.secondary, ...enabled.map(provider => discoverProvider(entry, provider, signal, work, strict)),
    ] as const).catch(error => {
      if (scope?.current === entry) delete scope.current;
      throw error;
    });
    signal.throwIfAborted();
    const complete = discovered !== undefined && providers.every(provider => provider.complete);
    if (strict && !complete) return incompleteCalendar(google);
    const calendars = ['primary', ...(discovered?.secondary ?? [])].map(
      id => googleCollection(get, id, discovered?.roles.get(id)),
    );
    const optional = new Set<PersonalCalendar>();
    for (const provider of providers) {
      if (!provider.bind) continue;
      for (const calendar of provider.bind(signal)) {
        calendars.push(calendar);
        if (provider.bestEffort) optional.add(calendar);
      }
    }
    if (new Set(calendars.map(c => c.key)).size !== calendars.length) throw new Error('Ambiguous calendar');
    return { calendars, optional, complete, signal };
  } catch (error) { return readFailure(google, error, signal); }
}

type Selection = Awaited<ReturnType<typeof discoverCalendars>>;

// Preserve existing primary IDs (and the travel IDs derived from them). A secondary ID is only
// resolved against this wake or turn's discovery, never taken from the caller as a provider path.
function prefix(key: string) {
  return key === 'primary' ? '' : 'pc_' + createHash('sha256').update(key).digest('hex').slice(0, 20) + '_';
}

export function calendarRef(key: string, id: string) {
  return prefix(key) + id;
}

function qualify(key: string, event: Row): Row {
  if (typeof event.id !== 'string' || !event.id) throw new Error('Invalid calendar event');
  const qualified: Row = { ...event, id: calendarRef(key, event.id),
    ...(typeof event.recurringEventId === 'string' ? { recurringEventId: calendarRef(key, event.recurringEventId) } : {}) };
  const identity = readVerifiedCalendarIdentity(event);
  if (identity) attachVerifiedCalendarIdentity(qualified, identity);
  return qualified;
}

export async function personalEvent(google: GoogleApiClient, { calendars, optional, signal }: Selection, ref: string) {
  signal.throwIfAborted();
  const source = /^pc_[a-f0-9]{20}_/u.exec(ref)?.[0] ?? '';
  const calendar = calendars.find(c => prefix(c.key) === source);
  const id = ref.slice(source.length);
  if (!calendar || !id || id === '.' || id === '..') return incompleteCalendar(google);
  try {
    const event = await calendar.exact(id);
    signal.throwIfAborted();
    if (event && event.id !== id) throw new Error('Invalid event');
    return event && qualify(calendar.key, event);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (!optional.has(calendar)) return readFailure(google, error, signal);
    // Missing is an explicit result from exact(). A failed lookup cannot settle a linked job.
    return incompleteCalendar(google);
  }
}

export function occurrenceKey(event: Row) {
  if (typeof event.iCalUID !== 'string' || !event.iCalUID) return undefined;
  const occurrence = event.originalStartTime || event.recurringEventId
    ? (eventInstant(event.originalStartTime) ?? eventInstant(event.start))?.date.toISOString() : '';
  return JSON.stringify([event.iCalUID, occurrence]);
}

export async function personalRange(
  google: GoogleApiClient,
  { calendars, optional, complete: discoveredComplete, signal }: Selection,
  window: Window,
  thread?: string,
  options?: CalendarReadOptions,
) {
  signal.throwIfAborted();
  const strict = options?.strict === true;
  if (strict && !discoveredComplete) return incompleteCalendar(google);
  const copies: Row[] = [];
  const starts = new Map<Row, number>();
  let threadFound = false;
  let complete = discoveredComplete;
  try {
    for (let i = 0; i < calendars.length; i += 4) {
      signal.throwIfAborted();
      const batch = calendars.slice(i, i + 4);
      google.calendarCounts?.({ calendarsTried: batch.length });
      const pages = await Promise.all(batch.map(async calendar => {
        const [match, range] = await Promise.allSettled([thread && calendar.hasThread?.(thread), calendar.range(window)]);
        if (signal.aborted) throw signal.reason;
        if (match.status === 'fulfilled' && match.value) threadFound = true;
        for (const result of [range, match]) {
          if (result.status !== 'rejected') continue;
          if (strict) {
            if (calendar.key === 'primary' || (result.reason instanceof GoogleApiError && result.reason.kind === 'credentials-expired')) {
              throw result.reason;
            }
            throw new Error('Incomplete calendar');
          }
          if (!optional.has(calendar) && !isStaleCalendar(calendar, result.reason)) throw result.reason;
        }
        if (match.status === 'rejected') complete = false;
        if (range.status === 'rejected') {
          complete = false;
          google.calendarCounts?.({ calendarsSkipped: 1 });
          return [];
        }
        const page = range.value;
        if (!record(page) || !Array.isArray(page.events)) {
          if (strict || !optional.has(calendar)) throw new Error('Invalid calendar page');
          complete = false;
          google.calendarCounts?.({ incompleteReads: 1 });
          return [];
        }
        if (page.incomplete || page.truncated) {
          if (strict || !optional.has(calendar)) throw new Error('Incomplete calendar');
          complete = false;
          google.calendarCounts?.({ incompleteReads: 1 });
        }
        return page.events.flatMap(raw => {
          const e = record(raw);
          if (!e) {
            if (strict || !optional.has(calendar)) throw new Error('Invalid calendar event');
            complete = false;
            google.calendarCounts?.({ incompleteReads: 1 });
            return [];
          }
          if (e.status === 'cancelled') return [];
          const start = eventInstant(e.start);
          const end = eventInstant(e.end);
          if (!start || !end || start.allDay !== end.allDay || start.date > end.date) {
            if (strict || !optional.has(calendar)) throw new Error('Invalid event time');
            complete = false;
            google.calendarCounts?.({ incompleteReads: 1 });
            return [];
          }
          if (+start.date === +end.date) {
            if (!start.allDay) return [];
            if (strict) throw new Error('Invalid event time');
            complete = false;
            google.calendarCounts?.({ incompleteReads: 1 });
            return [];
          }
          const event = qualify(calendar.key, e);
          starts.set(event, start.date.getTime());
          return [event];
        });
      }));
      for (const page of pages) copies.push(...page);
    }
    const seen = new Set<string>();
    const events = copies.filter(event => {
      const key = occurrenceKey(event) ?? event.id as string;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => starts.get(a)! - starts.get(b)!);
    return { events, copies, threadFound, complete };
  } catch (error) { return readFailure(google, error, signal); }
}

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
) {
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
    throw new RangeError('Invalid calendar range');
  }
  const calendars = await discoverCalendars(google, signal, mirrorEmailList(mirrorEmail));
  const { events } = await personalRange(google, calendars, { from, to });
  const normalized = events.flatMap(item => {
    const event = normalizeEvent(item, includeFree, mirrorEmail);
    return event && event.startsAt < to && event.endsAt > from ? [event] : [];
  });
  return { events: normalized };
}
