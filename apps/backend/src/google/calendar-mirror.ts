import { createHash, randomUUID } from 'node:crypto';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';
import type { InternalSettingWrite, SettingsStore } from '../core/settings.js';

type Json = Record<string, unknown>;

export const WORK_MIRROR_EMAIL_KEY = 'calendar.work_mirror_email';
export const WORK_MIRROR_PRIVATE_KEY = 'calendar.work_mirror_private';
export const WORK_MIRROR_BACKFILL_KEY = 'calendar.work_mirror_backfill';
export const WORK_MIRROR_CLEANUP_KEY = 'calendar.work_mirror_cleanup';
export const WORK_MIRROR_PROPERTY = 'jarvisWorkMirror';
export const WORK_MIRROR_OPT_OUT_VALUE = 'off';
export const WORK_MIRROR_CLEARED = 'cleared';
export const WORK_MIRROR_FREE_REFUSAL = 'Free events cannot be added to the work calendar. Mark the event as busy first.';
export const WORK_MIRROR_INELIGIBLE_REFUSAL = 'This event cannot be mirrored to the work calendar.';
const PRIMARY_CALENDAR_CACHE_TTL_MS = 60 * 60_000;
export const WORK_MIRROR_BACKFILL_DAYS = 180;
export const WORK_MIRROR_BACKFILL_MAX_PAGES = 10;
export const WORK_MIRROR_BACKFILL_MAX_PATCHES = 100;
export const WORK_MIRROR_PATCH_DELAY_MS = 300;
export const WORK_MIRROR_FOLLOWUP_CAPPED_MS = 5 * 60_000;
export const WORK_MIRROR_FOLLOWUP_RATE_LIMIT_MS = 15 * 60_000;
export const WORK_MIRROR_MAX_PASSES_PER_HOUR = 4;
const MAX_PENDING_CLEANUP_EMAILS = 10;

const mirrorStateLocks = new WeakMap<SettingsStore, Promise<void>>();

/** Serializes read-modify-write updates to internal work-mirror keys per settings store in this process. */
async function withMirrorStateLock<T>(settingsStore: SettingsStore, run: () => Promise<T>): Promise<T> {
  const previous = mirrorStateLocks.get(settingsStore) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.catch(() => undefined).then(() => gate);
  mirrorStateLocks.set(settingsStore, tail);
  await previous.catch(() => undefined);
  try {
    return await run();
  } finally {
    release();
    if (mirrorStateLocks.get(settingsStore) === tail) mirrorStateLocks.delete(settingsStore);
  }
}

export type MirrorEmails = string | readonly string[] | undefined;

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

export function mirrorEmailList(mirrorEmails: MirrorEmails): readonly string[] {
  if (typeof mirrorEmails === 'string') return mirrorEmails ? [mirrorEmails] : [];
  return Array.isArray(mirrorEmails) ? mirrorEmails : [];
}

export function mirrorEmailHash(mirrorEmail: string): string {
  return createHash('sha256').update(mirrorEmail.trim().toLowerCase()).digest('hex');
}

export interface WorkMirrorSettings {
  readonly email?: string;
  readonly privateVisibility: boolean;
  /** Previous mirror addresses still waiting to be removed from upcoming events. */
  readonly retiringEmails: readonly string[];
  /** Cleanup token per retiring address (lowercase key), empty for entries queued before tokens existed. */
  readonly retiringTokens: Readonly<Record<string, string>>;
  /** Active mirror address (if set) plus any retiring addresses still treated as mirror addresses by guards. */
  readonly guardEmails: readonly string[];
}

const EMPTY_WORK_MIRROR_SETTINGS: WorkMirrorSettings = Object.freeze({
  privateVisibility: true,
  retiringEmails: [],
  retiringTokens: {},
  guardEmails: [],
});

interface WorkMirrorCleanupState {
  readonly pendingEmails: readonly string[];
  readonly updatedAt: string;
  /** One token per pending address, replaced whenever the address is queued again, so a stale pass cannot clear a newer cleanup. */
  readonly tokens?: Readonly<Record<string, string>>;
}

function cleanupTokenKey(email: string): string {
  return email.trim().toLowerCase();
}

function parseCleanupState(raw: string | undefined): WorkMirrorCleanupState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.pendingEmails)) return undefined;
    const seen = new Set<string>();
    const pendingEmails: string[] = [];
    for (const item of parsed.pendingEmails) {
      const normalized = normalizeMirrorEmail(item);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      pendingEmails.push(normalized);
    }
    const kept = pendingEmails.slice(-MAX_PENDING_CLEANUP_EMAILS);
    const tokens: Record<string, string> = {};
    if (isRecord(parsed.tokens)) {
      for (const email of kept) {
        const token = parsed.tokens[cleanupTokenKey(email)];
        if (typeof token === 'string' && token.length > 0 && token.length <= 64) tokens[cleanupTokenKey(email)] = token;
      }
    }
    return {
      pendingEmails: kept,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      tokens,
    };
  } catch {
    return undefined;
  }
}

function parseSettingValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

export async function readWorkMirrorSettings(settingsStore?: SettingsStore | null): Promise<WorkMirrorSettings> {
  if (!settingsStore) return EMPTY_WORK_MIRROR_SETTINGS;
  const values = await settingsStore.read();
  const email = values[WORK_MIRROR_EMAIL_KEY] === undefined
    ? undefined
    : normalizeMirrorEmail(parseSettingValue(values[WORK_MIRROR_EMAIL_KEY]));
  const rawPrivate = values[WORK_MIRROR_PRIVATE_KEY] === undefined
    ? undefined
    : parseSettingValue(values[WORK_MIRROR_PRIVATE_KEY]);
  const privateVisibility = typeof rawPrivate === 'boolean' ? rawPrivate : true;
  const cleanup = parseCleanupState(await settingsStore.readInternal?.(WORK_MIRROR_CLEANUP_KEY));
  const retiringEmails = (cleanup?.pendingEmails ?? []).filter((candidate) => !sameEmail(candidate, email));
  const retiringTokens: Record<string, string> = {};
  for (const candidate of retiringEmails) {
    const token = cleanup?.tokens?.[cleanupTokenKey(candidate)];
    if (token) retiringTokens[cleanupTokenKey(candidate)] = token;
  }
  const guardEmails = [...(email ? [email] : []), ...retiringEmails];
  return { ...(email ? { email } : {}), privateVisibility, retiringEmails, retiringTokens, guardEmails };
}

/**
 * Reads work-mirror settings for calendar writes/reads without letting a settings store failure block the operation.
 * On failure, falls back to mirror-off so the write proceeds as on main and the sync can mirror it later.
 */
export async function readWorkMirrorSettingsSafe(
  settingsStore?: SettingsStore | null,
  onError?: (error: unknown) => void,
): Promise<WorkMirrorSettings> {
  try {
    return await readWorkMirrorSettings(settingsStore);
  } catch (error) {
    onError?.(error);
    return EMPTY_WORK_MIRROR_SETTINGS;
  }
}

export async function readWorkMirrorEmail(settingsStore?: SettingsStore | null): Promise<string | undefined> {
  return (await readWorkMirrorSettings(settingsStore)).email;
}

export type WorkMirrorStatePlan = {
  readonly writes: readonly InternalSettingWrite[];
  readonly runBackground: boolean;
};

/**
 * Plans the internal cleanup and backfill markers for a work-mirror address change so they commit in the
 * same store transaction as the setting itself. The cleanup write is guarded by the raw value read here;
 * a competing change makes the commit throw `InternalSettingConflict` and the caller re-plans.
 */
export async function planWorkMirrorEmailChange(
  settingsStore: SettingsStore,
  previousEmail: unknown,
  nextEmail: unknown,
  now: Date = new Date(),
): Promise<WorkMirrorStatePlan> {
  const previous = normalizeMirrorEmail(previousEmail);
  const next = normalizeMirrorEmail(nextEmail);
  const emailChanged = !sameEmail(previous, next) && (previous !== undefined || next !== undefined);
  const rawCleanup = await settingsStore.readInternal?.(WORK_MIRROR_CLEANUP_KEY);
  const existingState = parseCleanupState(rawCleanup);
  const existing = existingState?.pendingEmails ?? [];
  const updated = existing.filter((candidate) => !sameEmail(candidate, next));
  const tokens: Record<string, string> = {};
  for (const candidate of updated) {
    const token = existingState?.tokens?.[cleanupTokenKey(candidate)];
    if (token) tokens[cleanupTokenKey(candidate)] = token;
  }
  if (previous && !sameEmail(previous, next) && !updated.some((candidate) => sameEmail(candidate, previous))) {
    updated.push(previous);
    tokens[cleanupTokenKey(previous)] = randomUUID();
  }
  const bounded = updated.slice(-MAX_PENDING_CLEANUP_EMAILS);
  const boundedTokens: Record<string, string> = {};
  for (const candidate of bounded) {
    const token = tokens[cleanupTokenKey(candidate)];
    if (token) boundedTokens[cleanupTokenKey(candidate)] = token;
  }
  const cleanupChanged = bounded.length !== existing.length || bounded.some((item, index) => item !== existing[index]);
  const writes: InternalSettingWrite[] = [];
  if (cleanupChanged) {
    writes.push({
      key: WORK_MIRROR_CLEANUP_KEY,
      expected: rawCleanup ?? null,
      value: JSON.stringify({ pendingEmails: bounded, updatedAt: now.toISOString(), tokens: boundedTokens } satisfies WorkMirrorCleanupState),
    });
  }
  if (emailChanged) {
    writes.push({
      key: WORK_MIRROR_BACKFILL_KEY,
      value: JSON.stringify({
        emailHash: next ? mirrorEmailHash(next) : '',
        status: 'pending',
        updatedAt: now.toISOString(),
        generation: randomUUID(),
      } satisfies WorkMirrorBackfillState),
    });
  }
  return { writes, runBackground: bounded.length > 0 || next !== undefined };
}

/** Marker for a `PATCH /settings` address save that must not trigger retroactive work; commits with the setting. */
export function planWorkMirrorDefaultsWithoutBackfill(nextEmail: unknown, now: Date = new Date()): readonly InternalSettingWrite[] {
  const next = normalizeMirrorEmail(nextEmail);
  return [{
    key: WORK_MIRROR_BACKFILL_KEY,
    value: JSON.stringify({
      emailHash: next ? mirrorEmailHash(next) : '',
      status: 'completed',
      updatedAt: now.toISOString(),
      completedAt: now.toISOString(),
      generation: randomUUID(),
    } satisfies WorkMirrorBackfillState),
  }];
}

/**
 * Records a change or clear of `calendar.workMirrorEmail` so invitations Jarvis added can be removed
 * from upcoming events in a restart-safe pass (and stays excluded from guest guards until that pass completes), and
 * resets backfill completion whenever the configured address changes so switching A -> B -> A re-mirrors A.
 * Returns `true` when background cleanup or backfill should run.
 */
export async function recordWorkMirrorEmailChange(
  settingsStore: SettingsStore,
  previousEmail: unknown,
  nextEmail: unknown,
  now: Date = new Date(),
): Promise<boolean> {
  return withMirrorStateLock(settingsStore, async () => {
    const plan = await planWorkMirrorEmailChange(settingsStore, previousEmail, nextEmail, now);
    for (const entry of plan.writes) await settingsStore.writeInternal?.(entry.key, entry.value);
    return plan.runBackground;
  });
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

export interface PrimaryCalendarResolver {
  /** Seeds or refreshes the cached primary calendar id from an already-fetched calendar list entry. */
  remember(id: string): void;
  /** Resolves the owner's primary calendar id from cache or Google Calendar (`calendarList/primary`). */
  resolve(): Promise<string | undefined>;
}

/**
 * In-memory cache for the owner's real primary calendar id so clients passing it instead of `'primary'`
 * get the same mirror eligibility. Never logs or persists the address.
 */
export function createPrimaryCalendarResolver(
  google: GoogleApiClient,
  now: () => Date = () => new Date(),
): PrimaryCalendarResolver {
  let cachedId: string | undefined;
  let cachedAt = 0;
  let inFlight: Promise<string | undefined> | undefined;

  return {
    remember(id: string) {
      const trimmed = id.trim();
      if (!trimmed || trimmed === 'primary') return;
      cachedId = trimmed;
      cachedAt = now().getTime();
    },
    async resolve() {
      const nowMs = now().getTime();
      if (cachedId && nowMs - cachedAt < PRIMARY_CALENDAR_CACHE_TTL_MS) return cachedId;
      cachedId = undefined;
      cachedAt = 0;
      if (!inFlight) {
        inFlight = (async () => {
          try {
            const payload = await google.request('calendar', '/users/me/calendarList/primary?fields=id', {
              signal: AbortSignal.timeout(10_000),
            });
            const id = typeof payload.id === 'string' ? payload.id.trim() : '';
            if (id && id !== 'primary') {
              cachedId = id;
              cachedAt = now().getTime();
              return id;
            }
          } catch {
            // Token may lack calendarList scope or Google may be transiently unavailable; fail closed.
          }
          return undefined;
        })().finally(() => { inFlight = undefined; });
      }
      return inFlight;
    },
  };
}

export function isPrimaryCalendar(calendarId?: string, primaryCalendarId?: string): boolean {
  if (calendarId === undefined || calendarId === 'primary') return true;
  return typeof primaryCalendarId === 'string' && primaryCalendarId.trim().length > 0 &&
    calendarId.trim().toLowerCase() === primaryCalendarId.trim().toLowerCase();
}

export function isOwnerOrganised(event: Json): boolean {
  return isRecord(event.organizer) && event.organizer.self === true;
}

/** True when an existing event can participate in work-calendar mirroring (primary calendar, active, default eventType, owner-organised). */
export function isWorkMirrorEligibleEvent(
  event: Json,
  options?: { calendarId?: string | undefined; primaryCalendarId?: string | undefined },
): boolean {
  return isPrimaryCalendar(options?.calendarId, options?.primaryCalendarId) &&
    isActiveEvent(event) && isDefaultEventType(event) && isOwnerOrganised(event);
}

export function isBusyEvent(event: Json): boolean {
  return event.transparency !== 'transparent';
}

export function isActiveEvent(event: Json): boolean {
  return event.status !== 'cancelled';
}

/** Distinguish an owner opt-out, a proven invitation and Jarvis clearing its own invitation. */
export function workMirrorMark(event: Json | undefined): unknown {
  const ext = isRecord(event?.extendedProperties) ? event.extendedProperties : undefined;
  const priv = isRecord(ext?.private) ? ext.private : undefined;
  return priv?.[WORK_MIRROR_PROPERTY];
}

function invitationMark(email: string): string {
  return 'added:' + mirrorEmailHash(email);
}

export function addedMirrorInvitation(event: Json, email: string): boolean {
  return workMirrorMark(event) === invitationMark(email);
}

export function isWorkMirrorOptedOut(event: Json | undefined): boolean {
  const mark = workMirrorMark(event);
  if (mark === WORK_MIRROR_OPT_OUT_VALUE) return true;
  // A hand removal in Google leaves our private mark behind. Respect it even before the next sync.
  if (typeof mark !== 'string' || !mark.startsWith('added:')) return false;
  return !Array.isArray(event?.attendees) || !event.attendees.some(attendee =>
    isRecord(attendee) && typeof attendee.email === 'string' && invitationMark(attendee.email) === mark);
}

/** Set the private opt-out or invitation proof, or clear it on PATCH. Preserve the other fields in the write. */
export function withWorkMirrorExtendedProperty(
  existingExtendedProperties: unknown,
  value: string | null,
): { private: Record<string, unknown> } {
  const ext = isRecord(existingExtendedProperties) ? existingExtendedProperties : undefined;
  const priv = isRecord(ext?.private) ? ext.private : undefined;
  return { private: { ...(priv ?? {}), [WORK_MIRROR_PROPERTY]: value } };
}

/** Only default calendar events (absent counts as default) are mirrored; special types such as out-of-office, focus-time, working-location and birthday are skipped. */
export function isDefaultEventType(event: Json): boolean {
  return event.eventType === undefined || event.eventType === 'default';
}

export function isRecurringOccurrence(event: Json): boolean {
  return typeof event.recurringEventId === 'string' && event.recurringEventId.length > 0;
}

export function isMirrorAttendee(attendee: unknown, mirrorEmails: MirrorEmails): boolean {
  if (!isRecord(attendee)) return false;
  const list = mirrorEmailList(mirrorEmails);
  return list.some((email) => sameEmail(attendee.email, email));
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

/** True when the event has at least one attendee who is neither the owner (`self`) nor a configured/retiring work mirror address. */
export function hasNonMirrorGuests(event: Json | undefined, mirrorEmails: MirrorEmails): boolean {
  return Array.isArray(event?.attendees) && event.attendees.some((attendee) =>
    isRecord(attendee) && attendee.self !== true && !isMirrorAttendee(attendee, mirrorEmails));
}

export function nonMirrorAttendeeEmails(attendees: unknown, mirrorEmails: MirrorEmails): string[] {
  if (!Array.isArray(attendees)) return [];
  const emails = new Set<string>();
  for (const attendee of attendees) {
    if (!isRecord(attendee) || attendee.self === true || isMirrorAttendee(attendee, mirrorEmails)) continue;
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

// Only cleanup may exchange the proven invitation for a new one, in one conditional write.
export function pendingMirrorSwap(event: Json | undefined, retiring: readonly string[]): boolean {
  return !!event && retiring.some(email => addedMirrorInvitation(event, email) && hasMirrorAttendee(event, email));
}

// Write the proof with the invitation itself. An address the owner already supplied earns no proof.
export function mirrorInvitation(event: Json, email: string): Json {
  if (hasMirrorAttendee(event, email)) return {};
  return {
    attendees: withMirrorAttendee(event.attendees, email),
    extendedProperties: withWorkMirrorExtendedProperty(event.extendedProperties, invitationMark(email)),
  };
}

/** Returns attendees with the mirror address(es) removed, preserving all other attendees intact. */
export function withoutMirrorAttendee(existingAttendees: unknown, mirrorEmails: MirrorEmails): Json[] {
  if (!Array.isArray(existingAttendees)) return [];
  return existingAttendees.filter((attendee): attendee is Json =>
    isRecord(attendee) && !isMirrorAttendee(attendee, mirrorEmails));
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
export function canMirrorNewEvent(
  body: Json,
  now: Date,
  timeZone: string,
  calendarId?: string,
  primaryCalendarId?: string,
): boolean {
  return isPrimaryCalendar(calendarId, primaryCalendarId) && isBusyEvent(body) && isActiveEvent(body) && isDefaultEventType(body) &&
    !isWorkMirrorOptedOut(body) && !isRecurringOccurrence(body) && isUpcomingEvent(body, now, timeZone);
}

/** Eligibility for an existing event returned by Google Calendar. */
export function canMirrorExistingEvent(
  event: Json,
  now: Date,
  timeZone: string,
  options?: { calendarId?: string | undefined; primaryCalendarId?: string | undefined; trustedFutureSeries?: boolean; allowOccurrence?: boolean },
): boolean {
  return isWorkMirrorEligibleEvent(event, options) && isBusyEvent(event) && !isWorkMirrorOptedOut(event) &&
    (options?.allowOccurrence === true || !isRecurringOccurrence(event)) &&
    isUpcomingEvent(event, now, timeZone, options);
}

/**
 * Owner Calendar read value for `workMirror`:
 * - `true`: event is or will be mirrored to the work calendar
 * - `false`: event is opted out or excluded because it is "Show as Free" (transparent)
 * - `undefined`: mirror is not configured or the event can never be mirrored
 */
export function workMirrorReadValue(
  event: Json,
  mirrorEmail: string | undefined,
  now: Date,
  timeZone: string,
  options?: { calendarId?: string | undefined; primaryCalendarId?: string | undefined; readOnly?: boolean },
): boolean | undefined {
  if (!mirrorEmail || options?.readOnly === true || !isWorkMirrorEligibleEvent(event, options)) return undefined;
  if (!isBusyEvent(event) || isWorkMirrorOptedOut(event)) return false;
  if (hasMirrorAttendee(event, mirrorEmail) || isUpcomingEvent(event, now, timeZone)) return true;
  return undefined;
}

interface WorkMirrorBackfillState {
  readonly emailHash: string;
  readonly status: 'pending' | 'completed';
  readonly updatedAt: string;
  readonly completedAt?: string;
  /** Minted for every address change; a pass may only write or finish the marker it started from. */
  readonly generation?: string;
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
      ...(typeof parsed.generation === 'string' && parsed.generation ? { generation: parsed.generation } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Writes the backfill marker only while it still holds the raw value this pass read, so an older pass cannot overwrite a newer edit. */
async function writeBackfillStateIfUnchanged(settingsStore: SettingsStore, expected: string | undefined, value: string): Promise<boolean> {
  if (settingsStore.compareAndWriteInternal) return (await settingsStore.compareAndWriteInternal(WORK_MIRROR_BACKFILL_KEY, expected, value)).ok;
  return withMirrorStateLock(settingsStore, async () => {
    if ((await settingsStore.readInternal?.(WORK_MIRROR_BACKFILL_KEY)) !== expected) return false;
    await settingsStore.writeInternal?.(WORK_MIRROR_BACKFILL_KEY, value);
    return true;
  });
}

export async function workMirrorNeedsBackfill(settingsStore: SettingsStore): Promise<{
  needed: boolean;
  mirrorEmail?: string;
  retiringEmails?: readonly string[];
  /** Cleanup token per retiring address as read with the list; the pass may only clear the entry it read. */
  retiringTokens?: Readonly<Record<string, string>>;
  /** The marker as read when a pass is needed, for the conditional write that starts it. */
  marker?: { readonly raw: string | undefined; readonly generation: string };
}> {
  const settings = await readWorkMirrorSettings(settingsStore);
  const retiringEmails = settings.retiringEmails;
  let needsAdd = false;
  const rawMarker = await settingsStore.readInternal?.(WORK_MIRROR_BACKFILL_KEY);
  const state = parseBackfillState(rawMarker);
  if (settings.email) {
    needsAdd = !(state && state.emailHash === mirrorEmailHash(settings.email) && state.status === 'completed');
  }
  const needed = retiringEmails.length > 0 || needsAdd;
  return {
    needed,
    ...(needsAdd && settings.email ? { mirrorEmail: settings.email } : {}),
    ...(retiringEmails.length > 0 ? { retiringEmails, retiringTokens: settings.retiringTokens } : {}),
    ...(needed ? { marker: { raw: rawMarker, generation: state?.generation ?? '' } } : {}),
  };
}

export type WorkMirrorPartialReason = 'capped' | 'rate_limited' | 'error' | 'aborted';

export interface WorkMirrorBackfillResult {
  readonly status: 'skipped' | 'completed' | 'partial';
  readonly reason?: WorkMirrorPartialReason;
  readonly mirrored: number;
  readonly removed: number;
  readonly skipped: number;
  readonly refused: number;
  readonly failed: number;
  readonly truncated: boolean;
}

const BACKFILL_LIST_FIELDS =
  'nextPageToken,items(id,etag,start,end,status,eventType,organizer(self),transparency,visibility,recurringEventId,recurrence,extendedProperties(private),attendees)';

function isIgnorableRaceError(error: unknown): boolean {
  return error instanceof GoogleApiError &&
    (error.statusCode === 404 || error.statusCode === 409 || error.statusCode === 410 || error.statusCode === 412);
}

/** Only malformed/ineligible per-event responses are skipped; 403 and 429 stop the pass as rate/invite limits. */
function isPerEventRefusalError(error: unknown): boolean {
  return error instanceof GoogleApiError &&
    (error.statusCode === 400 || error.statusCode === 422);
}

function isRateLimitError(error: unknown): boolean {
  return error instanceof GoogleApiError &&
    (error.statusCode === 403 || error.statusCode === 429);
}

function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Bounded, idempotent maintenance pass over upcoming primary-calendar events when the owner sets, changes or clears
 * `calendar.workMirrorEmail`. First removes any retiring mirror address(es), then mirrors the current address (if set).
 * Uses `singleEvents=false` so recurring series are updated on the master only, reads full `attendees` so other guests'
 * details are preserved, spaces PATCHes with a short delay, skips 400/422 per-event refusals, stops as `partial` on
 * 403/429 or cap exhaustion without marking completion or dropping unfinished cleanup addresses, and persists completion
 * only when the full pass finishes without truncation.
 */
export async function runWorkCalendarMirrorBackfill(options: {
  google: GoogleApiClient;
  settingsStore: SettingsStore;
  timeZone: string;
  now?: () => Date;
  signal: AbortSignal;
  maxPatches?: number;
  patchDelayMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
}): Promise<WorkMirrorBackfillResult> {
  const nowFn = options.now ?? (() => new Date());
  const maxPatches = Math.max(1, options.maxPatches ?? WORK_MIRROR_BACKFILL_MAX_PATCHES);
  const patchDelayMs = Math.max(0, options.patchDelayMs ?? WORK_MIRROR_PATCH_DELAY_MS);
  const sleepFn = options.sleep ?? delayWithSignal;
  const check = await workMirrorNeedsBackfill(options.settingsStore);
  if (!check.needed) {
    return { status: 'skipped', mirrored: 0, removed: 0, skipped: 0, refused: 0, failed: 0, truncated: false };
  }
  const { privateVisibility } = await readWorkMirrorSettings(options.settingsStore);
  const startedAt = nowFn();
  const timeMax = new Date(startedAt.getTime() + WORK_MIRROR_BACKFILL_DAYS * 86_400_000);
  // Every invitation this pass sends must belong to the address and marker generation it started from.
  let generation = check.marker?.generation ?? '';
  const isCurrentGeneration = async (email: string): Promise<boolean> => {
    const latest = await readWorkMirrorEmail(options.settingsStore);
    if (!latest || mirrorEmailHash(latest) !== mirrorEmailHash(email)) return false;
    const state = parseBackfillState(await options.settingsStore.readInternal?.(WORK_MIRROR_BACKFILL_KEY));
    return (state?.generation ?? '') === generation;
  };

  // A retired address is only removed while the cleanup entry this pass read is still the queued one; an edit that restored
  // the address, or queued it again, hands the work to that edit's own pass.
  const isRetirementCurrent = async (email: string): Promise<boolean> => {
    const latest = await readWorkMirrorSettings(options.settingsStore);
    if (!latest.retiringEmails.some((candidate) => sameEmail(candidate, email))) return false;
    return (latest.retiringTokens[cleanupTokenKey(email)] ?? '') === (check.retiringTokens?.[cleanupTokenKey(email)] ?? '');
  };

  let mirrored = 0;
  let removed = 0;
  let skipped = 0;
  let refused = 0;
  let failed = 0;
  let patchesSent = 0;

  const partialResult = (reason: WorkMirrorPartialReason): WorkMirrorBackfillResult => {
    options.log?.warn({ outcome: 'partial', reason, mirrored, removed, skipped, refused, failed }, 'calendar.work_mirror_backfill');
    return { status: 'partial', reason, mirrored, removed, skipped, refused, failed, truncated: true };
  };

  for (const oldEmail of check.retiringEmails ?? []) {
    let pageToken: string | undefined;
    const seenTokens = new Set<string>();
    for (let page = 0; page < WORK_MIRROR_BACKFILL_MAX_PAGES; page += 1) {
      if (options.signal.aborted) return partialResult('aborted');
      const params = new URLSearchParams({
        singleEvents: 'false',
        timeMin: startedAt.toISOString(),
        timeMax: timeMax.toISOString(),
        maxResults: '250',
        fields: BACKFILL_LIST_FIELDS,
      });
      if (pageToken) params.set('pageToken', pageToken);
      let payload: Json;
      try {
        payload = await options.google.request('calendar', `/calendars/primary/events?${params.toString()}`, { signal: options.signal });
      } catch (error) {
        if (options.signal.aborted) return partialResult('aborted');
        failed += 1;
        return partialResult(isRateLimitError(error) ? 'rate_limited' : 'error');
      }
      const items = Array.isArray(payload.items) ? payload.items.filter(isRecord) : [];
      for (const item of items) {
        if (options.signal.aborted) return partialResult('aborted');
        const id = typeof item.id === 'string' && item.id ? item.id : undefined;
        // Already-cleaned or ineligible events never count toward the per-pass cap.
        if (!id || !addedMirrorInvitation(item, oldEmail) || !hasMirrorAttendee(item, oldEmail) || !isOwnerOrganised(item) || !isActiveEvent(item) ||
            isRecurringOccurrence(item) || !isUpcomingEvent(item, startedAt, options.timeZone, { trustedFutureSeries: true })) {
          skipped += 1;
          continue;
        }
        if (typeof item.etag !== 'string' || !item.etag) return partialResult('error');
        if (patchesSent >= maxPatches) return partialResult('capped');
        if (patchesSent > 0 && patchDelayMs > 0) {
          await sleepFn(patchDelayMs, options.signal);
          if (options.signal.aborted) return partialResult('aborted');
        }
        // Replace a retired invitation in one conditional change so the other guests get just one update. The new address is
        // only invited while it is still the saved address and the marker generation this pass started from is unchanged.
        // Immediately before the write: an edit during the listing or the delay may have restored or re-queued this address.
        if (!(await isRetirementCurrent(oldEmail))) return partialResult('aborted');
        const nextEmail = check.mirrorEmail;
        const replace = nextEmail && !hasMirrorAttendee(item, nextEmail) &&
          canMirrorExistingEvent(item, startedAt, options.timeZone, { trustedFutureSeries: true }) &&
          await isCurrentGeneration(nextEmail);
        const attendees = withoutMirrorAttendee(item.attendees, oldEmail);
        try {
          await options.google.request('calendar', `/calendars/primary/events/${encodeURIComponent(id)}?sendUpdates=all`, {
            method: 'PATCH',
            signal: options.signal,
            ifMatch: item.etag,
            body: replace ? {
              ...mirrorInvitation({ attendees }, nextEmail),
              ...mirrorVisibilityField(item, privateVisibility),
            } : { attendees, extendedProperties: withWorkMirrorExtendedProperty(undefined, WORK_MIRROR_CLEARED) },
          });
          removed += 1;
          if (replace) mirrored += 1;
          patchesSent += 1;
        } catch (error) {
          if (options.signal.aborted) return partialResult('aborted');
          if (isIgnorableRaceError(error)) {
            skipped += 1;
            continue;
          }
          if (isPerEventRefusalError(error)) {
            skipped += 1;
            refused += 1;
            continue;
          }
          failed += 1;
          return partialResult(isRateLimitError(error) ? 'rate_limited' : 'error');
        }
      }
      const next = typeof payload.nextPageToken === 'string' && payload.nextPageToken ? payload.nextPageToken : undefined;
      if (!next) break;
      if (seenTokens.has(next) || page === WORK_MIRROR_BACKFILL_MAX_PAGES - 1) {
        return partialResult('capped');
      }
      seenTokens.add(next);
      pageToken = next;
    }
    const abortedDuringSave = await withMirrorStateLock(options.settingsStore, async () => {
      if (options.signal.aborted) return true;
      const latestState = parseCleanupState(await options.settingsStore.readInternal?.(WORK_MIRROR_CLEANUP_KEY));
      const latestPending = latestState?.pendingEmails ?? [];
      // Only the entry this pass read may be cleared; a newer queueing of the same address keeps its own cleanup.
      const queuedToken = latestState?.tokens?.[cleanupTokenKey(oldEmail)] ?? '';
      if (latestPending.some((candidate) => sameEmail(candidate, oldEmail)) &&
          queuedToken !== (check.retiringTokens?.[cleanupTokenKey(oldEmail)] ?? '')) {
        return false;
      }
      const remaining = latestPending.filter((candidate) => !sameEmail(candidate, oldEmail));
      const remainingTokens: Record<string, string> = {};
      for (const candidate of remaining) {
        const token = latestState?.tokens?.[cleanupTokenKey(candidate)];
        if (token) remainingTokens[cleanupTokenKey(candidate)] = token;
      }
      await options.settingsStore.writeInternal?.(WORK_MIRROR_CLEANUP_KEY, JSON.stringify({
        pendingEmails: remaining,
        updatedAt: nowFn().toISOString(),
        tokens: remainingTokens,
      } satisfies WorkMirrorCleanupState));
      return false;
    });
    if (abortedDuringSave) return partialResult('aborted');
  }

  if (check.mirrorEmail) {
    const mirrorEmail = check.mirrorEmail;
    // The cleanup loop has retired addresses since the initial settings read.
    const { retiringEmails } = await readWorkMirrorSettings(options.settingsStore);
    const emailHash = mirrorEmailHash(mirrorEmail);
    const pendingAt = nowFn().toISOString();
    generation = generation || randomUUID();
    const pendingRaw = JSON.stringify({
      emailHash, status: 'pending', updatedAt: pendingAt, generation,
    } satisfies WorkMirrorBackfillState);
    // Only the marker this pass read may become pending; a newer edit keeps its own marker and this pass stops.
    if (!(await writeBackfillStateIfUnchanged(options.settingsStore, check.marker?.raw, pendingRaw))) return partialResult('aborted');

    let pageToken: string | undefined;
    const seenTokens = new Set<string>();

    for (let page = 0; page < WORK_MIRROR_BACKFILL_MAX_PAGES; page += 1) {
      if (options.signal.aborted) return partialResult('aborted');
      const params = new URLSearchParams({
        singleEvents: 'false',
        timeMin: startedAt.toISOString(),
        timeMax: timeMax.toISOString(),
        maxResults: '250',
        fields: BACKFILL_LIST_FIELDS,
      });
      if (pageToken) params.set('pageToken', pageToken);
      let payload: Json;
      try {
        payload = await options.google.request('calendar', `/calendars/primary/events?${params.toString()}`, { signal: options.signal });
      } catch (error) {
        if (options.signal.aborted) return partialResult('aborted');
        failed += 1;
        return partialResult(isRateLimitError(error) ? 'rate_limited' : 'error');
      }
      const items = Array.isArray(payload.items) ? payload.items.filter(isRecord) : [];
      for (const item of items) {
        if (options.signal.aborted) return partialResult('aborted');
        const id = typeof item.id === 'string' && item.id ? item.id : undefined;
        // Already-mirrored or ineligible events never count toward the per-pass cap.
        if (!id || hasMirrorAttendee(item, mirrorEmail) || pendingMirrorSwap(item, retiringEmails) ||
            !canMirrorExistingEvent(item, startedAt, options.timeZone, { trustedFutureSeries: true })) {
          skipped += 1;
          continue;
        }
        if (typeof item.etag !== 'string' || !item.etag) return partialResult('error');
        if (patchesSent >= maxPatches) return partialResult('capped');
        if (patchesSent > 0 && patchDelayMs > 0) {
          await sleepFn(patchDelayMs, options.signal);
          if (options.signal.aborted) return partialResult('aborted');
        }
        // An edit made while this pass was listing or waiting stops it before any invitation to the stale address.
        if (!(await isCurrentGeneration(mirrorEmail))) return partialResult('aborted');
        try {
          await options.google.request('calendar', `/calendars/primary/events/${encodeURIComponent(id)}?sendUpdates=all`, {
            method: 'PATCH',
            signal: options.signal,
            ifMatch: item.etag,
            body: {
              ...mirrorInvitation(item, mirrorEmail),
              ...mirrorVisibilityField(item, privateVisibility),
            },
          });
          mirrored += 1;
          patchesSent += 1;
        } catch (error) {
          if (options.signal.aborted) return partialResult('aborted');
          if (isIgnorableRaceError(error)) {
            skipped += 1;
            continue;
          }
          if (isPerEventRefusalError(error)) {
            skipped += 1;
            refused += 1;
            continue;
          }
          failed += 1;
          return partialResult(isRateLimitError(error) ? 'rate_limited' : 'error');
        }
      }
      const next = typeof payload.nextPageToken === 'string' && payload.nextPageToken ? payload.nextPageToken : undefined;
      if (!next) break;
      if (seenTokens.has(next) || page === WORK_MIRROR_BACKFILL_MAX_PAGES - 1) {
        return partialResult('capped');
      }
      seenTokens.add(next);
      pageToken = next;
    }

    // Only mark completed when the pass finished in full and no edit replaced the marker it wrote.
    if (options.signal.aborted) return partialResult('aborted');
    const latestEmail = await readWorkMirrorEmail(options.settingsStore);
    if (latestEmail && mirrorEmailHash(latestEmail) === emailHash) {
      const finishedAt = nowFn().toISOString();
      await writeBackfillStateIfUnchanged(options.settingsStore, pendingRaw, JSON.stringify({
        emailHash, status: 'completed', updatedAt: finishedAt, completedAt: finishedAt, generation,
      } satisfies WorkMirrorBackfillState));
    }
  }
  options.log?.info({ outcome: 'completed', mirrored, removed, skipped, refused, failed, truncated: false }, 'calendar.work_mirror_backfill');
  return { status: 'completed', mirrored, removed, skipped, refused, failed, truncated: false };
}

/**
 * Coordinates single-flight execution and bounded automatic follow-ups (at most `maxPassesPerHour` per rolling hour,
 * with a longer pause after 403/429 than after a plain cap stop) for `runWorkCalendarMirrorBackfill`.
 */
export function createWorkCalendarMirrorRunner(options: {
  google: GoogleApiClient;
  settingsStore: SettingsStore;
  timeZone: string;
  now?: () => Date;
  maxPassesPerHour?: number;
  cappedDelayMs?: number;
  rateLimitDelayMs?: number;
  log?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
  onError?: (error: unknown) => void;
}): { trigger: () => void; stop: () => Promise<void> } {
  const nowFn = options.now ?? (() => new Date());
  const maxPassesPerHour = Math.max(1, options.maxPassesPerHour ?? WORK_MIRROR_MAX_PASSES_PER_HOUR);
  const cappedDelayMs = options.cappedDelayMs ?? WORK_MIRROR_FOLLOWUP_CAPPED_MS;
  const rateLimitDelayMs = options.rateLimitDelayMs ?? WORK_MIRROR_FOLLOWUP_RATE_LIMIT_MS;
  let active: { readonly controller: AbortController; readonly pending: Promise<void> } | undefined;
  let followUpTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const recentRuns: number[] = [];

  const clearFollowUp = () => {
    if (followUpTimer !== undefined) {
      clearTimeout(followUpTimer);
      followUpTimer = undefined;
    }
  };

  const scheduleFollowUp = (reason: WorkMirrorPartialReason) => {
    if (stopped || reason === 'aborted') return;
    clearFollowUp();
    const nowMs = nowFn().getTime();
    const hourAgo = nowMs - 60 * 60_000;
    while (recentRuns.length > 0 && recentRuns[0]! <= hourAgo) recentRuns.shift();
    let delay = reason === 'capped' ? cappedDelayMs : rateLimitDelayMs;
    if (recentRuns.length >= maxPassesPerHour) {
      delay = Math.max(delay, recentRuns[0]! + 60 * 60_000 - nowMs);
    }
    followUpTimer = setTimeout(() => {
      followUpTimer = undefined;
      if (!stopped) trigger();
    }, Math.max(1_000, delay));
    followUpTimer.unref?.();
  };

  const trigger = () => {
    if (stopped) return;
    clearFollowUp();
    const previous = active;
    previous?.controller.abort();
    const controller = new AbortController();
    const run = async () => {
      if (previous) await previous.pending.catch(() => undefined);
      if (stopped || controller.signal.aborted) return;
      recentRuns.push(nowFn().getTime());
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]);
      const result = await runWorkCalendarMirrorBackfill({
        google: options.google,
        settingsStore: options.settingsStore,
        timeZone: options.timeZone,
        now: nowFn,
        signal,
      });
      if (result.status !== 'skipped') {
        options.log?.info({
          status: result.status,
          ...(result.reason ? { reason: result.reason } : {}),
          mirrored: result.mirrored,
          removed: result.removed,
          skipped: result.skipped,
          refused: result.refused,
          failed: result.failed,
          truncated: result.truncated,
        }, 'calendar.work_mirror_backfill');
      }
      if (result.status === 'partial' && result.reason && result.reason !== 'aborted') {
        scheduleFollowUp(result.reason);
      }
    };
    const pending = run().catch((error: unknown) => {
      options.onError?.(error);
      if (!stopped && !controller.signal.aborted) scheduleFollowUp('error');
    });
    active = { controller, pending };
    const clearActive = () => {
      if (active?.controller === controller) active = undefined;
    };
    void pending.then(clearActive, clearActive);
  };

  const stop = async () => {
    stopped = true;
    clearFollowUp();
    active?.controller.abort();
    await active?.pending;
  };

  return { trigger, stop };
}
