import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';
import { hasNonMirrorGuests, withSendUpdates, type MirrorEmails } from './calendar-mirror.js';

type Json = Record<string, unknown>;

/** Google calendar ids are addresses or opaque ids; `#` appears in the shared holiday calendars. */
export const calendarIdPattern = '^(?!\\.+$)[A-Za-z0-9._@#+-]{1,256}$';

/** The events collection of one calendar; `primary` is the owner's main calendar and what every caller used before. */
export function eventsPath(calendarId = 'primary'): string {
  return `/calendars/${encodeURIComponent(calendarId)}/events`;
}

/** A change a repeating event cannot take, in words for the owner. */
export class SeriesRefusal extends Error {}

const record = (value: unknown): Json | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined;
const instantOf = (value: Json | undefined): number =>
  typeof value?.dateTime === 'string' ? Date.parse(value.dateTime)
    : typeof value?.date === 'string' ? Date.parse(`${value.date}T00:00:00Z`) : Number.NaN;

/** The last moment before the occurrence, in the form an RRULE `UNTIL` takes for that kind of event. */
function untilBefore(original: Json): string {
  if (typeof original.date === 'string') {
    return new Date(instantOf(original) - 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
  }
  return new Date(instantOf(original) - 1000).toISOString().replace(/[-:]|\.\d{3}/gu, '');
}

/** Ends every repeat rule just before the occurrence; a `COUNT` becomes the equivalent `UNTIL`. */
export function endSeriesBefore(recurrence: readonly string[], until: string): string[] {
  return recurrence.map((line) => {
    if (!line.startsWith('RRULE:')) return line;
    const rule = line.slice(6).split(';').filter((part) => !/^(?:COUNT|UNTIL)=/u.test(part));
    return `RRULE:${[...rule, `UNTIL=${until}`].join(';')}`;
  });
}

/** The repeat rules for the new series: excluded and extra dates before the split stay behind, a `COUNT` shrinks to what is left. */
export function laterRecurrence(recurrence: readonly string[], splitDay: string, remainingCount?: number): string[] {
  return recurrence.flatMap((line) => {
    const dates = /^(EXDATE|RDATE)([^:]*):(.*)$/u.exec(line);
    if (dates) {
      const kept = dates[3]!.split(',').filter((value) => value.slice(0, 8) >= splitDay);
      return kept.length ? [`${dates[1]}${dates[2]}:${kept.join(',')}`] : [];
    }
    return line.startsWith('RRULE:') && remainingCount !== undefined
      ? [line.replace(/([:;])COUNT=\d+/u, `$1COUNT=${remainingCount}`)] : [line];
  });
}

function localWallClock(dateTime: string, timeZone: string): string {
  const parsed = new Date(dateTime);
  if (!Number.isFinite(parsed.getTime())) return '000000';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(parsed).map(({ type, value }) => [type, value]));
  return `${parts.hour ?? '00'}${parts.minute ?? '00'}${parts.second ?? '00'}`;
}

function localPartsInZone(utcDate: Date, timeZone: string): { date: string; clock: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(utcDate).map(({ type, value }) => [type, value]));
  return {
    date: `${parts.year}${parts.month}${parts.day}`,
    clock: `${parts.hour ?? '00'}${parts.minute ?? '00'}${parts.second ?? '00'}`,
  };
}

function previousCompactDate(compactDate: string): string {
  const year = Number(compactDate.slice(0, 4));
  const month = Number(compactDate.slice(4, 6));
  const day = Number(compactDate.slice(6, 8));
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10).replaceAll('-', '');
}

function parseCompactUtc(compact: string): Date | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(compact);
  if (!match) return undefined;
  const date = new Date(Date.UTC(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]), Number(match[5]), Number(match[6]),
  ));
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function endOfLocalDayUtcCompact(compactDate: string, timeZone: string): string {
  const year = Number(compactDate.slice(0, 4));
  const month = Number(compactDate.slice(4, 6));
  const day = Number(compactDate.slice(6, 8));
  const target = Date.UTC(year, month - 1, day + 1);
  let candidate = target;
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = Object.fromEntries(format.formatToParts(new Date(candidate)).map(({ type, value }) => [type, value]));
    const represented = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second),
    );
    const adjustment = target - represented;
    candidate += adjustment;
    if (adjustment === 0) break;
  }
  return new Date(candidate - 1000).toISOString().replace(/[-:]|\.\d{3}/gu, '');
}

/** Converts RRULE UNTIL and EXDATE/RDATE value kinds through the event's time zone when switching between all-day and timed. */
export function alignRecurrenceKind(
  recurrence: readonly string[],
  allDay: boolean,
  timeZone: string,
  timedStartDateTime?: string,
): string[] {
  const startClock = timedStartDateTime ? localWallClock(timedStartDateTime, timeZone) : undefined;
  const clock = startClock ?? '000000';
  return recurrence.map((line) => {
    if (line.startsWith('RRULE:')) {
      if (allDay) {
        return line.replace(/(^|;)UNTIL=(\d{8}T\d{6}Z?)(?=$|;)/u, (_match, prefix: string, value: string) => {
          const utc = parseCompactUtc(value);
          const { date, clock: untilClock } = utc
            ? localPartsInZone(utc, timeZone)
            : { date: value.slice(0, 8), clock: value.slice(9, 15) };
          const adjustedDate = startClock !== undefined && untilClock < startClock ? previousCompactDate(date) : date;
          return `${prefix}UNTIL=${adjustedDate}`;
        });
      }
      return line.replace(/(^|;)UNTIL=(\d{8})(?=$|;)/u, (_match, prefix: string, compactDate: string) =>
        `${prefix}UNTIL=${endOfLocalDayUtcCompact(compactDate, timeZone)}`);
    }
    const dates = /^(EXDATE|RDATE)([^:]*):(.*)$/u.exec(line);
    if (!dates) return line;
    const values = dates[3]!.split(',').map((value) => value.trim()).filter(Boolean);
    if (values.length === 0) return line;
    if (allDay) {
      const days = values.map((value) => {
        const utc = parseCompactUtc(value);
        return utc ? localPartsInZone(utc, timeZone).date : value.slice(0, 8);
      });
      return `${dates[1]};VALUE=DATE:${days.join(',')}`;
    }
    if (!timedStartDateTime || values.every((value) => value.includes('T'))) return line;
    const converted = values.map((value) => (value.includes('T') ? value : `${value.slice(0, 8)}T${clock}`));
    return `${dates[1]};TZID=${timeZone}:${converted.join(',')}`;
  });
}

export interface SeriesSplit {
  readonly instance: Json;
  readonly master: Json;
  readonly recurrence: string[];
  /** EXDATE lines for the occurrences deleted on or after the split, which the new series must not bring back. */
  readonly deleted: string[];
  readonly until: string;
  readonly splitDay: string;
  readonly first: boolean;
  /** Occurrences left from this one on when the series is counted; undefined for an open or dated series. */
  readonly remainingCount?: number;
  /** A fixed id for the new series, so a retry after a partial failure finds it instead of making a second. */
  readonly newId: string;
}

export function replacementRecurrence(
  split: SeriesSplit, change: { start: string; allDay: boolean; recurrence?: string[] }, timeZone: string,
): string[] {
  const prior = record(split.master.start);
  const wasAllDay = typeof prior?.date === 'string';
  const carried = [...laterRecurrence(split.recurrence, split.splitDay, split.remainingCount), ...split.deleted];
  const excluded = carried.filter(line => line.startsWith('EXDATE'));
  if (excluded.length) {
    const nextDay = change.allDay ? change.start.replaceAll('-', '') : localPartsInZone(new Date(change.start), timeZone).date;
    if (change.recurrence !== undefined || nextDay !== split.splitDay ||
        carried.some(line => /(?:FREQ=(?:HOURLY|MINUTELY|SECONDLY)|BY(?:HOUR|MINUTE|SECOND)=)/u.test(line))) {
      throw new SeriesRefusal('Changing these repeat days could restore a deleted occurrence. Change one occurrence or the whole series instead.');
    }
  }
  if (change.recurrence !== undefined) return change.recurrence;
  if (wasAllDay !== change.allDay) {
    const start = typeof prior?.dateTime === 'string' ? prior.dateTime : undefined;
    return alignRecurrenceKind(carried, change.allDay, timeZone, change.allDay ? start : change.start);
  }
  if (wasAllDay || !excluded.length) return carried;
  // Moving the start clock moves excluded occurrences too. Excluding the old hour brings them back.
  const days = alignRecurrenceKind(excluded, true, timeZone);
  return [...carried.filter(line => !line.startsWith('EXDATE')), ...alignRecurrenceKind(days, false, timeZone, change.start)];
}

// Neither list is safe to use as a prefix. A partial exception list can revive deleted dates.
async function seriesPages(google: GoogleApiClient, path: string, params: URLSearchParams, signal: AbortSignal): Promise<Json[]> {
  const items: Json[] = [];
  const tokens = new Set<string>();
  for (let page = 0; page < 10; page += 1) {
    const result = await google.request('calendar', path + '?' + params.toString(), { signal });
    if (Array.isArray(result.items)) {
      for (const value of result.items) {
        const item = record(value);
        if (!item) throw new SeriesRefusal('Calendar returned an unreadable occurrence. The series was left unchanged.');
        items.push(item);
      }
    }
    const next = result.nextPageToken;
    if (!next) return items;
    if (typeof next !== 'string' || tokens.has(next)) break;
    tokens.add(next);
    params.set('pageToken', next);
  }
  throw new SeriesRefusal('Calendar did not return the full series. Change one occurrence or the whole series instead.');
}

/** A collision is a retry only if the replacement still carries this edit. Ignore provider IDs and response metadata. */
export function matchesReplacement(saved: Json, planned: Json): boolean {
  const details = (event: Json) => {
    const when = (time: Json | undefined) => time?.date ?? [instantOf(time), time?.timeZone];
    return {
      start: when(record(event.start)), end: when(record(event.end)), summary: event.summary,
      recurrence: event.recurrence ?? [], description: event.description ?? '', location: event.location ?? '',
      reminders: event.reminders ?? { useDefault: true }, transparency: event.transparency ?? 'opaque',
      visibility: event.visibility ?? 'default', private: record(event.extendedProperties)?.private ?? {},
      guests: Array.isArray(event.attendees) ? event.attendees.map(record).filter(guest => guest?.self !== true)
        .map(guest => typeof guest?.email === 'string' ? guest.email.trim().toLowerCase() : undefined).sort() : [],
    };
  };
  return saved.status !== 'cancelled' && isDeepStrictEqual(details(saved), details(planned));
}

/** Reads the occurrence and its series and checks the occurrence still has the version the owner saw. */
export async function readSplit(
  google: GoogleApiClient, calendarId: string, id: string, ifMatch: string, signal: AbortSignal,
  mirrorEmails?: MirrorEmails,
): Promise<SeriesSplit> {
  const path = eventsPath(calendarId);
  const instance = await google.request('calendar', `${path}/${encodeURIComponent(id)}`, { signal });
  if (instance.etag !== ifMatch) throw new GoogleApiError('rejected', 412);
  if (typeof instance.recurringEventId !== 'string') throw new SeriesRefusal('Choose one occurrence of a repeating event.');
  const original = record(instance.originalStartTime);
  if (!Number.isFinite(instantOf(original))) throw new SeriesRefusal('Calendar did not say when this occurrence was due. Refresh and try again.');
  const master = await google.request('calendar', `${path}/${encodeURIComponent(instance.recurringEventId)}`, { signal });
  const recurrence = Array.isArray(master.recurrence) ? master.recurrence.filter((line): line is string => typeof line === 'string') : [];
  if (typeof master.etag !== 'string' || !master.etag || master.id !== instance.recurringEventId || instance.status === 'cancelled') {
    throw new SeriesRefusal('Calendar could not verify this series. Refresh and try again.');
  }
  const rules = recurrence.filter(line => line.startsWith('RRULE:'));
  const count = /(?:^|;)COUNT=(\d+)(?:;|$)/u.exec(rules[0]?.slice(6) ?? '')?.[1];
  // COUNT counts generated occurrences before exclusions. An RDATE would survive the old rule's UNTIL.
  if (rules.length !== 1 || recurrence.some(line => !line.startsWith('RRULE:') && (count || !/^EXDATE[;:]/u.test(line)))) {
    throw new SeriesRefusal('This series has extra dates or repeat rules that cannot be split safely. Change one occurrence or the whole series instead.');
  }
  if (hasNonMirrorGuests(master, mirrorEmails) || hasNonMirrorGuests(instance, mirrorEmails)) {
    throw new SeriesRefusal('Splitting a repeating event that has guests is not supported yet.');
  }
  const split = instantOf(original);
  const zone = record(master.start)?.timeZone;
  const day = typeof original!.date === 'string' ? original!.date.replaceAll('-', '')
    : typeof zone === 'string' && zone ? localPartsInZone(new Date(split), zone).date : String(original!.dateTime).slice(0, 10).replaceAll('-', '');
  // Google keeps a deleted or moved single occurrence as an exception event of the series, not as a date on the master.
  if (typeof master.iCalUID !== 'string' || !master.iCalUID) throw new SeriesRefusal('Calendar did not identify this series. Refresh and try again.');
  const exceptions = await seriesPages(google, path, new URLSearchParams({
    iCalUID: master.iCalUID, showDeleted: 'true', maxResults: '2500', fields: 'nextPageToken,items(id,status,recurringEventId,originalStartTime,start)',
  }), signal);
  const later = exceptions.filter(item => {
    if (item.recurringEventId !== master.id || item.id === instance.id) return false;
    const due = instantOf(record(item.originalStartTime));
    if (!Number.isFinite(due)) throw new SeriesRefusal('Calendar could not date an exception. The series was left unchanged.');
    return due >= split || (item.status !== 'cancelled' && instantOf(record(item.start)) >= split);
  });
  if (later.some(item => item.status !== 'cancelled')) {
    throw new SeriesRefusal('An occurrence was moved or edited across this part of the series. Change one occurrence or the whole series instead.');
  }
  const deleted = later.map((item) => record(item.originalStartTime)!).map((time) => typeof time.date === 'string'
    ? `EXDATE;VALUE=DATE:${time.date.replaceAll('-', '')}`
    : `EXDATE:${new Date(instantOf(time)).toISOString().replace(/[-:]|\.\d{3}/gu, '')}`);
  let remainingCount: number | undefined;
  if (count !== undefined) {
    const listed = await seriesPages(google, path + '/' + encodeURIComponent(instance.recurringEventId) + '/instances', new URLSearchParams({
      showDeleted: 'true', maxResults: '2500', timeMax: new Date(split + 36 * 3_600_000).toISOString(),
      fields: 'nextPageToken,items(originalStartTime)',
    }), signal);
    const starts = listed.map(item => instantOf(record(item.originalStartTime)));
    if (!starts.includes(split) || !starts.every(Number.isFinite)) {
      throw new SeriesRefusal('Calendar did not confirm the split occurrence. The series was left unchanged.');
    }
    const before = starts.filter(start => start < split).length;
    remainingCount = Number(count) - before;
    if (remainingCount < 1) throw new SeriesRefusal('Calendar did not return the occurrences of this series. Refresh and try again.');
  }
  return {
    instance, master, recurrence, deleted, until: untilBefore(original!), splitDay: day,
    first: instantOf(record(master.start)) === split,
    ...(remainingCount !== undefined ? { remainingCount } : {}),
    newId: createHash('sha256').update(`jarvis-series-split:${calendarId}:${String(master.id)}:${split}`).digest('hex').slice(0, 32),
  };
}

/** Closes the old series just before the occurrence, or deletes it when that occurrence was its first. */
export async function endSeries(
  google: GoogleApiClient,
  calendarId: string,
  split: SeriesSplit,
  signal: AbortSignal,
  options?: { sendUpdates?: 'all' | 'none' },
): Promise<void> {
  const path = withSendUpdates(`${eventsPath(calendarId)}/${encodeURIComponent(String(split.master.id))}`, options?.sendUpdates);
  const ifMatch = typeof split.master.etag === 'string' ? split.master.etag : undefined;
  if (split.first) {
    await google.request('calendar', path, { method: 'DELETE', ...(ifMatch ? { ifMatch } : {}), signal });
    return;
  }
  await google.request('calendar', path, {
    method: 'PATCH', ...(ifMatch ? { ifMatch } : {}), signal,
    body: { recurrence: endSeriesBefore(split.recurrence, split.until) },
  });
}
