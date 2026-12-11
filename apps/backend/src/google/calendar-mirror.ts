import { createHash } from 'node:crypto';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';
import type { SettingsStore } from '../core/settings.js';

type Json = Record<string, unknown>;

export const WORK_MIRROR_EMAIL_KEY = 'calendar.work_mirror_email';
export const WORK_MIRROR_PRIVATE_KEY = 'calendar.work_mirror_private';
export const WORK_MIRROR_BACKFILL_KEY = 'calendar.work_mirror_backfill';
export const WORK_MIRROR_BACKFILL_DAYS = 180;
export const WORK_MIRROR_BACKFILL_MAX_PAGES = 10;
export const WORK_MIRROR_BACKFILL_MAX_PATCHES = 100;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Valid setting value: empty string (feature off) or a trimmed email address without control characters. */
export function validWorkMirrorEmail(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254) return false;
  if (value === '') return true;
  if (value.trim() !== value) return false;
  if ([...value].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f)) return false;
  return EMAIL_PATTERN.test(value);
}

export function normalizeMirrorEmail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && validWorkMirrorEmail(trimmed) ? trimmed : undefined;
}

export function sameEmail(left: unknown, right: string | undefined): boolean {
  return typeof left === 'string' && right !== undefined &&
    left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function mirrorEmailHash(mirrorEmail: string): string {
  return createHash('sha256').update(mirrorEmail.trim().toLowerCase()).digest('hex');
}

export interface WorkMirrorSettings {
  readonly email?: string;
  readonly privateVisibility: boolean;
}

function parseSettingValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

export async function readWorkMirrorSettings(settingsStore?: SettingsStore | null): Promise<WorkMirrorSettings> {
  if (!settingsStore) return { privateVisibility: true };
  const values = await settingsStore.read();
  const email = values[WORK_MIRROR_EMAIL_KEY] === undefined
    ? undefined
    : normalizeMirrorEmail(parseSettingValue(values[WORK_MIRROR_EMAIL_KEY]));
  const rawPrivate = values[WORK_MIRROR_PRIVATE_KEY] === undefined
    ? undefined
    : parseSettingValue(values[WORK_MIRROR_PRIVATE_KEY]);
  const privateVisibility = typeof rawPrivate === 'boolean' ? rawPrivate : true;
  return { ...(email ? { email } : {}), privateVisibility };
}

export async function readWorkMirrorEmail(settingsStore?: SettingsStore | null): Promise<string | undefined> {
  return (await readWorkMirrorSettings(settingsStore)).email;
}

/**
 * Sets Google visibility to `private` (`CLASS:PRIVATE` in the invitation) when the mirror address is added,
 * leaving any visibility the owner already set untouched.
 */
export function mirrorVisibilityField(
  event: Json | undefined,
  privateVisibility: boolean,
): { visibility: 'private' } | Record<string, never> {
  if (!privateVisibility) return {};
  const existing = typeof event?.visibility === 'string' ? event.visibility.trim().toLowerCase() : '';
  if (existing && existing !== 'default') return {};
  return { visibility: 'private' };
}

export function isPrimaryCalendar(calendarId?: string): boolean {
  return calendarId === undefined || calendarId === 'primary';
}

export function isOwnerOrganised(event: Json): boolean {
  return isRecord(event.organizer) && event.organizer.self === true;
}

export function isBusyEvent(event: Json): boolean {
  return event.transparency !== 'transparent';
}

export function isActiveEvent(event: Json): boolean {
  return event.status !== 'cancelled';
}

export function isRecurringOccurrence(event: Json): boolean {
  return typeof event.recurringEventId === 'string' && event.recurringEventId.length > 0;
}

export function isMirrorAttendee(attendee: unknown, mirrorEmail: string | undefined): boolean {
  return isRecord(attendee) && sameEmail(attendee.email, mirrorEmail);
}

export function hasMirrorAttendee(event: Json | undefined, mirrorEmail: string | undefined): boolean {
  return mirrorEmail !== undefined && Array.isArray(event?.attendees) &&
    event.attendees.some((attendee) => isMirrorAttendee(attendee, mirrorEmail));
}

export function mirrorResponseStatus(event: Json | undefined, mirrorEmail: string | undefined): string | undefined {
  if (!mirrorEmail || !Array.isArray(event?.attendees)) return undefined;
  const found = event.attendees.find((attendee) => isMirrorAttendee(attendee, mirrorEmail));
  if (!isRecord(found)) return undefined;
  return typeof found.responseStatus === 'string' ? found.responseStatus : 'needsAction';
}

/** True when the event has at least one attendee who is neither the owner (`self`) nor the work mirror address. */
export function hasNonMirrorGuests(event: Json | undefined, mirrorEmail: string | undefined): boolean {
  return Array.isArray(event?.attendees) && event.attendees.some((attendee) =>
    isRecord(attendee) && attendee.self !== true && !isMirrorAttendee(attendee, mirrorEmail));
}

export function nonMirrorAttendeeEmails(attendees: unknown, mirrorEmail: string | undefined): string[] {
  if (!Array.isArray(attendees)) return [];
  const emails = new Set<string>();
  for (const attendee of attendees) {
    if (!isRecord(attendee) || attendee.self === true || isMirrorAttendee(attendee, mirrorEmail)) continue;
    if (typeof attendee.email === 'string' && attendee.email.trim()) {
      emails.add(attendee.email.trim().toLowerCase());
    }
  }
  return [...emails].sort();
}

/** Returns attendees with the mirror address included at most once, preserving existing attendee objects intact. */
export function withMirrorAttendee(existingAttendees: unknown, mirrorEmail: string): Json[] {
  const existing = Array.isArray(existingAttendees) ? existingAttendees.filter(isRecord) : [];
  if (existing.some((attendee) => isMirrorAttendee(attendee, mirrorEmail))) return existing;
  return [...existing, { email: mirrorEmail }];
}

/** Returns attendees with the mirror address removed, preserving all other attendees intact. */
export function withoutMirrorAttendee(existingAttendees: unknown, mirrorEmail: string): Json[] {
  if (!Array.isArray(existingAttendees)) return [];
  return existingAttendees.filter((attendee): attendee is Json =>
    isRecord(attendee) && !isMirrorAttendee(attendee, mirrorEmail));
}

/** Appends `sendUpdates` query parameter to a Google Calendar path, or leaves it unchanged when omitted. */
export function withSendUpdates(path: string, mode: 'all' | 'none' | undefined): string {
  if (!mode) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}sendUpdates=${mode}`;
}

function localDateIso(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch { /* Fall back to UTC date below. */ }
  return date.toISOString().slice(0, 10);
}

function parseInstant(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.dateTime === 'string') {
    const parsed = Date.parse(value.dateTime);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof value.date === 'string' && DATE_PATTERN.test(value.date)) {
    const parsed = Date.parse(`${value.date}T00:00:00Z`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseRruleUntil(raw: string): number | undefined {
  const dateTimeMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/u.exec(raw);
  if (dateTimeMatch) {
    const parsed = Date.parse(
      `${dateTimeMatch[1]}-${dateTimeMatch[2]}-${dateTimeMatch[3]}T${dateTimeMatch[4]}:${dateTimeMatch[5]}:${dateTimeMatch[6]}Z`,
    );
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const dateMatch = /^(\d{4})(\d{2})(\d{2})$/u.exec(raw);
  if (dateMatch) {
    // Date-only UNTIL is inclusive of that calendar day.
    const parsed = Date.parse(`${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T23:59:59Z`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const FREQ_UPPER_BOUND_MS: Record<string, number> = {
  DAILY: 86_400_000,
  WEEKLY: 7 * 86_400_000,
  MONTHLY: 31 * 86_400_000,
  YEARLY: 366 * 86_400_000,
};

function recurringMasterHasFuture(event: Json, now: Date): boolean {
  const recurrence = Array.isArray(event.recurrence)
    ? event.recurrence.filter((line): line is string => typeof line === 'string')
    : [];
  if (recurrence.length === 0) return false;
  const startMs = parseInstant(event.start) ?? parseInstant(event.end);
  for (const line of recurrence) {
    if (!line.startsWith('RRULE:')) continue;
    const parts = new Map<string, string>();
    for (const token of line.slice(6).split(';')) {
      const equals = token.indexOf('=');
      if (equals > 0) parts.set(token.slice(0, equals).toUpperCase(), token.slice(equals + 1));
    }
    const until = parts.get('UNTIL');
    if (until !== undefined) {
      const untilMs = parseRruleUntil(until);
      if (untilMs !== undefined && untilMs > now.getTime()) return true;
      continue;
    }
    const countRaw = parts.get('COUNT');
    if (countRaw !== undefined) {
      const count = Number.parseInt(countRaw, 10);
      const interval = Math.max(1, Number.parseInt(parts.get('INTERVAL') ?? '1', 10) || 1);
      const step = FREQ_UPPER_BOUND_MS[parts.get('FREQ') ?? ''] ?? 366 * 86_400_000;
      if (Number.isFinite(count) && count > 0 && startMs !== undefined && startMs + count * interval * step > now.getTime()) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

/** True when the event (or active recurring series) has not ended before `now`. */
export function isUpcomingEvent(
  event: Json,
  now: Date,
  timeZone: string,
  options?: { trustedFutureSeries?: boolean },
): boolean {
  const end = isRecord(event.end) ? event.end : undefined;
  if (typeof end?.date === 'string' && DATE_PATTERN.test(end.date)) {
    // Google all-day end dates are exclusive: an event on today ends tomorrow, so `end.date > today`.
    if (end.date > localDateIso(now, timeZone)) return true;
  } else if (typeof end?.dateTime === 'string') {
    const endMs = Date.parse(end.dateTime);
    if (Number.isFinite(endMs) && endMs > now.getTime()) return true;
  }
  if (!isRecurringOccurrence(event) && Array.isArray(event.recurrence) && event.recurrence.length > 0) {
    return options?.trustedFutureSeries === true || recurringMasterHasFuture(event, now);
  }
  return false;
}

/** Eligibility for a newly created event body on the owner's calendar. */
export function canMirrorNewEvent(body: Json, now: Date, timeZone: string, calendarId?: string): boolean {
  return isPrimaryCalendar(calendarId) && isBusyEvent(body) && isActiveEvent(body) &&
    !isRecurringOccurrence(body) && isUpcomingEvent(body, now, timeZone);
}

/** Eligibility for an existing event returned by Google Calendar. */
export function canMirrorExistingEvent(
  event: Json,
  now: Date,
  timeZone: string,
  options?: { calendarId?: string; trustedFutureSeries?: boolean },
): boolean {
  return isPrimaryCalendar(options?.calendarId) && isOwnerOrganised(event) && isBusyEvent(event) &&
    isActiveEvent(event) && !isRecurringOccurrence(event) && isUpcomingEvent(event, now, timeZone, options);
}

interface WorkMirrorBackfillState {
  readonly emailHash: string;
  readonly status: 'pending' | 'completed';
  readonly updatedAt: string;
  readonly completedAt?: string;
}

function parseBackfillState(raw: string | undefined): WorkMirrorBackfillState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return undefined;
    if (typeof parsed.emailHash !== 'string' || (parsed.status !== 'pending' && parsed.status !== 'completed')) return undefined;
    return {
      emailHash: parsed.emailHash,
      status: parsed.status,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      ...(typeof parsed.completedAt === 'string' ? { completedAt: parsed.completedAt } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function workMirrorNeedsBackfill(settingsStore: SettingsStore): Promise<{ needed: boolean; mirrorEmail?: string }> {
  const mirrorEmail = await readWorkMirrorEmail(settingsStore);
  if (!mirrorEmail) return { needed: false };
  const state = parseBackfillState(await settingsStore.readInternal?.(WORK_MIRROR_BACKFILL_KEY));
  if (state && state.emailHash === mirrorEmailHash(mirrorEmail) && state.status === 'completed') {
    return { needed: false };
  }
  return { needed: true, mirrorEmail };
}

export interface WorkMirrorBackfillResult {
  readonly status: 'skipped' | 'completed' | 'partial';
  readonly mirrored: number;
  readonly skipped: number;
  readonly failed: number;
  readonly truncated: boolean;
}

/**
 * Bounded, idempotent one-time pass over upcoming primary-calendar events when the owner saves a work mirror address.
 * Uses `singleEvents=false` so recurring series are mirrored on the master only, and persists completion by email hash
 * so restarts resume an interrupted pass and never repeat a completed pass.
 */
export async function runWorkCalendarMirrorBackfill(options: {
  google: GoogleApiClient;
  settingsStore: SettingsStore;
  timeZone: string;
  now?: () => Date;
  signal: AbortSignal;
  log?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
}): Promise<WorkMirrorBackfillResult> {
  const nowFn = options.now ?? (() => new Date());
  const check = await workMirrorNeedsBackfill(options.settingsStore);
  if (!check.needed || !check.mirrorEmail) {
    return { status: 'skipped', mirrored: 0, skipped: 0, failed: 0, truncated: false };
  }
  const { privateVisibility } = await readWorkMirrorSettings(options.settingsStore);
  const mirrorEmail = check.mirrorEmail;
  const emailHash = mirrorEmailHash(mirrorEmail);
  const startedAt = nowFn();
  const timeMax = new Date(startedAt.getTime() + WORK_MIRROR_BACKFILL_DAYS * 86_400_000);
  await options.settingsStore.writeInternal?.(WORK_MIRROR_BACKFILL_KEY, JSON.stringify({
    emailHash, status: 'pending', updatedAt: startedAt.toISOString(),
  } satisfies WorkMirrorBackfillState));

  let mirrored = 0;
  let skipped = 0;
  let failed = 0;
  let truncated = false;
  let pageToken: string | undefined;
  const seenTokens = new Set<string>();

  for (let page = 0; page < WORK_MIRROR_BACKFILL_MAX_PAGES; page += 1) {
    if (options.signal.aborted) {
      options.log?.warn({ outcome: 'partial', mirrored, skipped, failed }, 'calendar.work_mirror_backfill');
      return { status: 'partial', mirrored, skipped, failed, truncated: true };
    }
    const params = new URLSearchParams({
      singleEvents: 'false',
      timeMin: startedAt.toISOString(),
      timeMax: timeMax.toISOString(),
      maxResults: '100',
      fields: 'nextPageToken,items(id,etag,start,end,status,organizer(self),transparency,visibility,recurringEventId,recurrence,attendees(email,responseStatus,self))',
    });
    if (pageToken) params.set('pageToken', pageToken);
    let payload: Json;
    try {
      payload = await options.google.request('calendar', `/calendars/primary/events?${params.toString()}`, { signal: options.signal });
    } catch {
      failed += 1;
      options.log?.warn({ outcome: 'partial', mirrored, skipped, failed }, 'calendar.work_mirror_backfill');
      return { status: 'partial', mirrored, skipped, failed, truncated: true };
    }
    const items = Array.isArray(payload.items) ? payload.items.filter(isRecord) : [];
    for (const item of items) {
      if (options.signal.aborted) {
        options.log?.warn({ outcome: 'partial', mirrored, skipped, failed }, 'calendar.work_mirror_backfill');
        return { status: 'partial', mirrored, skipped, failed, truncated: true };
      }
      if (mirrored >= WORK_MIRROR_BACKFILL_MAX_PATCHES) {
        truncated = true;
        break;
      }
      const id = typeof item.id === 'string' && item.id ? item.id : undefined;
      if (!id || hasMirrorAttendee(item, mirrorEmail) ||
          !canMirrorExistingEvent(item, startedAt, options.timeZone, { trustedFutureSeries: true })) {
        skipped += 1;
        continue;
      }
      try {
        await options.google.request('calendar', `/calendars/primary/events/${encodeURIComponent(id)}?sendUpdates=all`, {
          method: 'PATCH',
          signal: options.signal,
          ...(typeof item.etag === 'string' && item.etag ? { ifMatch: item.etag } : {}),
          body: {
            attendees: withMirrorAttendee(item.attendees, mirrorEmail),
            ...mirrorVisibilityField(item, privateVisibility),
          },
        });
        mirrored += 1;
      } catch (error) {
        if (error instanceof GoogleApiError && (error.statusCode === 404 || error.statusCode === 409 || error.statusCode === 410 || error.statusCode === 412)) {
          skipped += 1;
          continue;
        }
        failed += 1;
        options.log?.warn({ outcome: 'partial', mirrored, skipped, failed }, 'calendar.work_mirror_backfill');
        return { status: 'partial', mirrored, skipped, failed, truncated: true };
      }
    }
    if (truncated) break;
    const next = typeof payload.nextPageToken === 'string' && payload.nextPageToken ? payload.nextPageToken : undefined;
    if (!next) break;
    if (seenTokens.has(next) || page === WORK_MIRROR_BACKFILL_MAX_PAGES - 1) {
      truncated = true;
      break;
    }
    seenTokens.add(next);
    pageToken = next;
  }

  // Only mark completed when the configured address has not changed while the pass ran.
  const latestEmail = await readWorkMirrorEmail(options.settingsStore);
  if (latestEmail && mirrorEmailHash(latestEmail) === emailHash) {
    const finishedAt = nowFn().toISOString();
    await options.settingsStore.writeInternal?.(WORK_MIRROR_BACKFILL_KEY, JSON.stringify({
      emailHash, status: 'completed', updatedAt: finishedAt, completedAt: finishedAt,
    } satisfies WorkMirrorBackfillState));
  }
  options.log?.info({ outcome: 'completed', mirrored, skipped, failed, truncated }, 'calendar.work_mirror_backfill');
  return { status: 'completed', mirrored, skipped, failed, truncated };
}
