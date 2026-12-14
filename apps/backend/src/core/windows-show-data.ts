import type { FastifyRequest } from 'fastify';
import {
  healthQuerySources,
  workoutMuscleGroups,
  type WorkoutMuscleGroup,
} from '@jarvis/contracts';
import { AuthenticationDenied } from '../auth/verify.js';
import type { AzureUsagePeriod } from '../operations/azure-cost.js';
import { VOICE_SUBPROTOCOL } from '../websocket.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import {
  DEFAULT_OWNER_TIME_ZONE,
  assertValidTimeZone,
  formatLocalTime,
  isCanonicalUtcIsoMillis,
  isValidDateKey,
  localDateKey,
  localDayStart,
  previousCalendarMonth,
  resolveCalendarDateRange,
  resolveHistoricalDateRange,
  shiftDateKey,
} from './windows-show-data-time.js';

export type WindowsShowDataTopic =
  | 'steps'
  | 'sleep'
  | 'training'
  | 'tasks'
  | 'calendar'
  | 'usage'
  | 'note';

export type WindowsShowDataPeriod =
  | 'today'
  | 'tomorrow'
  | 'last_month'
  | 'week'
  | 'month';

export type WindowsShowDataStepsPeriod = 'today' | 'week' | 'month';
export type WindowsShowDataTrendPeriod = 'week' | 'month' | 'last_month';
export type WindowsShowDataTaskPeriod = 'today' | 'tomorrow';
export type WindowsShowDataCalendarPeriod = 'today' | 'tomorrow' | 'week' | 'month' | 'last_month';
export type WindowsShowDataCalendarFreePeriod = 'today' | 'tomorrow';
export type WindowsShowDataTaskScope = 'work' | 'personal' | 'all';
export type WindowsShowDataTaskFilter = 'overdue';
export type WindowsShowDataCalendarFilter = 'free';
export type WindowsShowDataIntent = 'data' | 'view';

export interface WindowsCalendarAvailabilitySlot {
  readonly start: string;
  readonly end: string;
}

export interface WindowsCalendarAvailability {
  readonly timeZone: string;
  readonly start: string;
  readonly end: string;
  readonly minimumMinutes: number;
  readonly slots: readonly WindowsCalendarAvailabilitySlot[];
}

export interface WindowsShowDataTopicCapability {
  readonly topic: WindowsShowDataTopic;
  readonly periods?: readonly string[];
  readonly filters?: readonly string[];
  readonly scopes?: readonly string[];
  readonly muscles?: readonly string[] | boolean;
  readonly notePath?: boolean;
}

/** Version 2 Windows capability snapshot advertising actionable `show-data` topics and modifiers. */
export interface WindowsCapabilitySnapshotV2 {
  readonly version: 2;
  readonly showData: readonly WindowsShowDataTopicCapability[];
}

/**
 * Structural input for `resolveWindowsShowData` per #2563 v2 contract.
 * - Note targets accept only server-side `period: 'yesterday'` or `noteTitle`, never raw `notePath`.
 * - Calendar `filter: 'free'` accepts only `period: 'today' | 'tomorrow'` and optional server-only
 *   `durationMinutes` (integer 15..480); never accepts `availability` from caller/model/snapshot.
 */
export type WindowsDataRequest =
  | {
    readonly topic: 'steps';
    readonly period?: WindowsShowDataStepsPeriod;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'sleep';
    readonly period?: WindowsShowDataTrendPeriod;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'training';
    readonly period?: WindowsShowDataTrendPeriod;
    readonly muscle?: string;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'tasks';
    readonly period?: WindowsShowDataTaskPeriod;
    readonly filter?: undefined;
    readonly scope?: WindowsShowDataTaskScope;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'tasks';
    readonly period?: undefined;
    readonly filter: WindowsShowDataTaskFilter;
    readonly scope?: WindowsShowDataTaskScope;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'calendar';
    readonly period?: WindowsShowDataCalendarPeriod;
    readonly filter?: undefined;
    readonly durationMinutes?: undefined;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'calendar';
    readonly period: WindowsShowDataCalendarFreePeriod;
    readonly filter: 'free';
    readonly durationMinutes?: number;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'usage';
    readonly period?: WindowsShowDataTrendPeriod;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'note';
    readonly period: 'yesterday';
    readonly noteTitle?: undefined;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'note';
    readonly period?: undefined;
    readonly noteTitle: string;
    readonly intent?: WindowsShowDataIntent;
  };

/** Plain outgoing #2563 v2 `show-data` command without `commandId` (broker attaches `commandId`). */
export type WindowsShowDataCommand =
  | {
    readonly operation: 'show-data';
    readonly topic: 'steps';
    readonly period: WindowsShowDataStepsPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'sleep';
    readonly period: WindowsShowDataTrendPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'training';
    readonly period: WindowsShowDataTrendPeriod;
    readonly muscle?: WorkoutMuscleGroup;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'tasks';
    readonly period?: WindowsShowDataTaskPeriod;
    readonly scope?: WindowsShowDataTaskScope;
    readonly filter?: undefined;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'tasks';
    readonly period?: undefined;
    readonly scope?: WindowsShowDataTaskScope;
    readonly filter: WindowsShowDataTaskFilter;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'calendar';
    readonly period: WindowsShowDataCalendarPeriod;
    readonly filter?: undefined;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'calendar';
    readonly period: WindowsShowDataCalendarFreePeriod;
    readonly filter: 'free';
    readonly availability: WindowsCalendarAvailability;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'usage';
    readonly period: WindowsShowDataTrendPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'note';
    readonly notePath: string;
  };

export interface WindowsShowDataResolution {
  readonly command: WindowsShowDataCommand;
  readonly answer: string;
}

export interface WindowsShowDataOptions {
  readonly now?: () => Date;
  readonly timeZone?: string;
  /** Optional Windows v2 capability snapshot; when provided, only advertised capabilities and modifiers are actionable. */
  readonly snapshot?: WindowsCapabilitySnapshotV2;
}

export type WindowsShowDataErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'capability_unavailable'
  | 'upstream_unavailable'
  | 'not_found'
  | 'ambiguous'
  | 'aborted';

export class WindowsShowDataError extends Error {
  readonly code: WindowsShowDataErrorCode;
  readonly topic?: WindowsShowDataTopic;
  readonly candidateCount?: number;

  constructor(
    code: WindowsShowDataErrorCode,
    message: string,
    details?: { readonly topic?: WindowsShowDataTopic; readonly candidateCount?: number },
  ) {
    super(message);
    this.name = 'WindowsShowDataError';
    this.code = code;
    if (details?.topic !== undefined) this.topic = details.topic;
    if (details?.candidateCount !== undefined) this.candidateCount = details.candidateCount;
  }
}

const MAX_NOTE_PATH_LENGTH = 180;
const MAX_MUSCLE_LENGTH = 64;
const MAX_NOTE_TITLE_LENGTH = 200;
const MAX_HEALTH_PAGES = 5;
const MAX_NOTE_PAGES = 10;
const MAX_NOTE_TITLE_PAGES = 5;
const NOTES_PAGE_LIMIT = 100;
const LOOKUP_TIMEOUT_MS = 15_000;
const DEFAULT_FREE_SLOT_MINUTES = 15;
const MIN_FREE_SLOT_MINUTES = 15;
const MAX_FREE_SLOT_MINUTES = 480;
const MAX_AVAILABILITY_SLOTS = 100;
const VOICE_AUTH_PREFIX = 'jarvis.auth.';

const STEPS_PERIODS = new Set<string>(['today', 'week', 'month']);
const TREND_PERIODS = new Set<string>(['week', 'month', 'last_month']);
const TASK_PERIODS = new Set<string>(['today', 'tomorrow']);
const CALENDAR_PERIODS = new Set<string>(['today', 'tomorrow', 'week', 'month', 'last_month']);
const CALENDAR_FREE_PERIODS = new Set<string>(['today', 'tomorrow']);
const TASK_SCOPES = new Set<string>(['work', 'personal', 'all']);
const INTENTS = new Set<string>(['data', 'view']);

const CANONICAL_MUSCLES = new Map<string, WorkoutMuscleGroup>(
  workoutMuscleGroups.map((muscle) => [muscle.toLowerCase(), muscle]),
);

const FORBIDDEN_NOTE_PATH_CHARS = /[?#%\\]/u;
const DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const MARKDOWN_SUFFIX_PATTERN = /\.md$/iu;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates a resolved vault-relative note path against the #2563 wire contract:
 * NFC, 1..180 chars, slash-separated, case-insensitive `.md` suffix, no absolute/drive/backslash,
 * no empty/`.`/`..`/hidden segments, no control characters, and no `?`, `#`, or `%`.
 */
export function isValidNotePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_NOTE_PATH_LENGTH) return false;
  if (value.normalize('NFC') !== value) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  if (DRIVE_PREFIX_PATTERN.test(value)) return false;
  if (hasControlChar(value) || FORBIDDEN_NOTE_PATH_CHARS.test(value)) return false;
  if (!MARKDOWN_SUFFIX_PATTERN.test(value)) return false;
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) return false;
  }
  return true;
}

/**
 * Validates a server-populated calendar free-slot availability payload per #2563 v2:
 * valid IANA `timeZone`, canonical UTC millisecond ISO `Z` timestamps, range equal to one
 * owner-local day (DST-aware), integer `minimumMinutes` in 15..480, and 0..100 sorted,
 * disjoint, bounded slots each at least `minimumMinutes` long.
 */
export function isValidCalendarAvailability(value: unknown): value is WindowsCalendarAvailability {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 5) return false;
  if (
    !Object.hasOwn(value, 'timeZone') ||
    !Object.hasOwn(value, 'start') ||
    !Object.hasOwn(value, 'end') ||
    !Object.hasOwn(value, 'minimumMinutes') ||
    !Object.hasOwn(value, 'slots')
  ) {
    return false;
  }
  if (typeof value.timeZone !== 'string') return false;
  let timeZone: string;
  try {
    timeZone = assertValidTimeZone(value.timeZone);
  } catch {
    return false;
  }
  if (!isCanonicalUtcIsoMillis(value.start) || !isCanonicalUtcIsoMillis(value.end)) return false;
  const rangeStartMs = Date.parse(value.start);
  const rangeEndMs = Date.parse(value.end);
  if (rangeEndMs <= rangeStartMs) return false;

  const startDay = localDateKey(new Date(rangeStartMs), timeZone);
  const expectedStart = localDayStart(startDay, timeZone).toISOString();
  const expectedEnd = localDayStart(shiftDateKey(startDay, 1), timeZone).toISOString();
  if (value.start !== expectedStart || value.end !== expectedEnd) return false;

  const minimumMinutes = value.minimumMinutes;
  if (
    typeof minimumMinutes !== 'number' ||
    !Number.isInteger(minimumMinutes) ||
    minimumMinutes < MIN_FREE_SLOT_MINUTES ||
    minimumMinutes > MAX_FREE_SLOT_MINUTES
  ) {
    return false;
  }
  const minDurationMs = minimumMinutes * 60_000;

  if (!Array.isArray(value.slots) || value.slots.length > MAX_AVAILABILITY_SLOTS) return false;
  let previousEndMs = rangeStartMs;
  for (const slot of value.slots) {
    if (!isPlainRecord(slot)) return false;
    const slotKeys = Object.keys(slot);
    if (slotKeys.length !== 2 || !Object.hasOwn(slot, 'start') || !Object.hasOwn(slot, 'end')) return false;
    if (!isCanonicalUtcIsoMillis(slot.start) || !isCanonicalUtcIsoMillis(slot.end)) return false;
    const slotStartMs = Date.parse(slot.start);
    const slotEndMs = Date.parse(slot.end);
    if (slotStartMs < rangeStartMs || slotEndMs > rangeEndMs) return false;
    if (slotStartMs < previousEndMs) return false;
    if (slotEndMs - slotStartMs < minDurationMs) return false;
    previousEndMs = slotEndMs;
  }
  return true;
}

/**
 * Validates an outgoing #2563 v2 `show-data` command (without `commandId`).
 * Enforces that `availability` is required on `calendar` with `filter: 'free'` (`today` or `tomorrow`)
 * and rejected on every other command.
 */
export function isValidWindowsShowDataCommand(value: unknown): value is WindowsShowDataCommand {
  if (!isPlainRecord(value)) return false;
  if (value.operation !== 'show-data') return false;
  if (Object.hasOwn(value, 'commandId')) return false;
  const topic = value.topic;
  if (typeof topic !== 'string') return false;

  const hasOnlyKeys = (allowed: readonly string[]): boolean =>
    Object.keys(value).every((key) => allowed.includes(key));

  switch (topic) {
    case 'steps':
      return hasOnlyKeys(['operation', 'topic', 'period']) &&
        typeof value.period === 'string' &&
        STEPS_PERIODS.has(value.period);
    case 'sleep':
    case 'usage':
      return hasOnlyKeys(['operation', 'topic', 'period']) &&
        typeof value.period === 'string' &&
        TREND_PERIODS.has(value.period);
    case 'training':
      return hasOnlyKeys(['operation', 'topic', 'period', 'muscle']) &&
        typeof value.period === 'string' &&
        TREND_PERIODS.has(value.period) &&
        (value.muscle === undefined ||
          (typeof value.muscle === 'string' && workoutMuscleGroups.includes(value.muscle as WorkoutMuscleGroup)));
    case 'tasks': {
      if (!hasOnlyKeys(['operation', 'topic', 'period', 'filter', 'scope'])) return false;
      const hasPeriod = value.period !== undefined;
      const hasFilter = value.filter !== undefined;
      if (hasPeriod && hasFilter) return false;
      if (hasPeriod && (typeof value.period !== 'string' || !TASK_PERIODS.has(value.period))) return false;
      if (hasFilter && value.filter !== 'overdue') return false;
      if (value.scope !== undefined && (typeof value.scope !== 'string' || !TASK_SCOPES.has(value.scope))) return false;
      return true;
    }
    case 'calendar': {
      if (value.filter === 'free') {
        return hasOnlyKeys(['operation', 'topic', 'period', 'filter', 'availability']) &&
          typeof value.period === 'string' &&
          CALENDAR_FREE_PERIODS.has(value.period) &&
          isValidCalendarAvailability(value.availability);
      }
      if (Object.hasOwn(value, 'availability') || Object.hasOwn(value, 'filter')) return false;
      return hasOnlyKeys(['operation', 'topic', 'period']) &&
        typeof value.period === 'string' &&
        CALENDAR_PERIODS.has(value.period);
    }
    case 'note':
      return hasOnlyKeys(['operation', 'topic', 'notePath']) && isValidNotePath(value.notePath);
    default:
      return false;
  }
}

function assertSnapshotSupports(
  snapshot: unknown,
  target: {
    readonly topic: WindowsShowDataTopic;
    readonly period?: string;
    readonly filter?: string;
    readonly scope?: string;
    readonly muscle?: WorkoutMuscleGroup;
    readonly requiresNotePath?: boolean;
  },
): void {
  if (!isPlainRecord(snapshot) || snapshot.version !== 2 || !Array.isArray(snapshot.showData)) {
    throw new WindowsShowDataError(
      'capability_unavailable',
      'Windows client must advertise a valid version 2 capability snapshot.',
      { topic: target.topic },
    );
  }
  if (Object.hasOwn(snapshot, 'availability')) {
    throw new WindowsShowDataError(
      'capability_unavailable',
      'Capability snapshot must not supply calendar availability.',
      { topic: target.topic },
    );
  }
  let matchedEntry: Record<string, unknown> | undefined;
  for (const rawEntry of snapshot.showData) {
    if (!isPlainRecord(rawEntry)) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        'Windows capability snapshot contains an invalid show-data entry.',
        { topic: target.topic },
      );
    }
    if (Object.hasOwn(rawEntry, 'availability')) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        'Capability snapshot must not supply calendar availability.',
        { topic: target.topic },
      );
    }
    if (rawEntry.topic === target.topic) {
      matchedEntry = rawEntry;
    }
  }
  if (!matchedEntry) {
    throw new WindowsShowDataError(
      'capability_unavailable',
      `Windows client does not currently advertise the "${target.topic}" view.`,
      { topic: target.topic },
    );
  }
  if (target.period !== undefined) {
    if (!Array.isArray(matchedEntry.periods) || !matchedEntry.periods.includes(target.period)) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        `Windows client does not support period "${target.period}" for "${target.topic}".`,
        { topic: target.topic },
      );
    }
  }
  if (target.filter !== undefined) {
    if (!Array.isArray(matchedEntry.filters) || !matchedEntry.filters.includes(target.filter)) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        `Windows client does not support filter "${target.filter}" for "${target.topic}".`,
        { topic: target.topic },
      );
    }
  }
  if (target.scope !== undefined) {
    if (!Array.isArray(matchedEntry.scopes) || !matchedEntry.scopes.includes(target.scope)) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        `Windows client does not support scope "${target.scope}" for "${target.topic}".`,
        { topic: target.topic },
      );
    }
  }
  if (target.muscle !== undefined) {
    const supported = matchedEntry.muscles === true ||
      (Array.isArray(matchedEntry.muscles) && matchedEntry.muscles.includes(target.muscle));
    if (!supported) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        'Windows client does not support the requested muscle filter for training.',
        { topic: target.topic },
      );
    }
  }
  if (target.requiresNotePath && matchedEntry.notePath !== true) {
    throw new WindowsShowDataError(
      'capability_unavailable',
      'Windows client does not advertise note path display capability.',
      { topic: target.topic },
    );
  }
}

/**
 * Verifies that a Windows v2 capability snapshot advertises the exact command topic and every modifier
 * without silently dropping unsupported modifiers.
 */
export function assertSnapshotSupportsShowData(snapshot: unknown, command: WindowsShowDataCommand): void {
  if (!isValidWindowsShowDataCommand(command)) {
    throw new WindowsShowDataError('invalid_request', 'Windows show-data command failed v2 contract validation.');
  }
  switch (command.topic) {
    case 'steps':
    case 'sleep':
    case 'usage':
      assertSnapshotSupports(snapshot, { topic: command.topic, period: command.period });
      return;
    case 'training':
      assertSnapshotSupports(snapshot, {
        topic: 'training',
        period: command.period,
        ...(command.muscle ? { muscle: command.muscle } : {}),
      });
      return;
    case 'tasks':
      assertSnapshotSupports(snapshot, {
        topic: 'tasks',
        ...(command.period ? { period: command.period } : {}),
        ...(command.filter ? { filter: command.filter } : {}),
        ...(command.scope ? { scope: command.scope } : {}),
      });
      return;
    case 'calendar':
      assertSnapshotSupports(snapshot, {
        topic: 'calendar',
        period: command.period,
        ...(command.filter ? { filter: command.filter } : {}),
      });
      return;
    case 'note':
      assertSnapshotSupports(snapshot, { topic: 'note', requiresNotePath: true });
      return;
  }
}

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  topic?: WindowsShowDataTopic,
): void {
  if (Object.hasOwn(raw, 'notePath')) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Raw note paths are not accepted; specify period "yesterday" or noteTitle.',
      topic ? { topic } : undefined,
    );
  }
  if (Object.hasOwn(raw, 'availability')) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Calendar availability is populated only by the server and is not accepted as input.',
      topic ? { topic } : undefined,
    );
  }
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new WindowsShowDataError(
        'invalid_request',
        `Field "${key}" is not valid for this Windows data request.`,
        topic ? { topic } : undefined,
      );
    }
  }
}

function parseIntent(value: unknown, topic: WindowsShowDataTopic): WindowsShowDataIntent {
  if (value === undefined) return 'data';
  if (typeof value !== 'string' || !INTENTS.has(value)) {
    throw new WindowsShowDataError('invalid_request', 'Intent must be "data" or "view".', { topic });
  }
  return value as WindowsShowDataIntent;
}

function parseCanonicalMuscle(value: unknown): WorkoutMuscleGroup {
  if (typeof value !== 'string') {
    throw new WindowsShowDataError('invalid_request', 'Muscle must be a non-empty string.', { topic: 'training' });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_MUSCLE_LENGTH || hasControlChar(trimmed)) {
    throw new WindowsShowDataError('invalid_request', 'Muscle must be 1 to 64 non-blank characters.', { topic: 'training' });
  }
  const canonical = CANONICAL_MUSCLES.get(trimmed.toLowerCase());
  if (!canonical) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Muscle must be one of the supported workout muscle groups.',
      { topic: 'training' },
    );
  }
  return canonical;
}

function parseDurationMinutes(value: unknown): number {
  if (value === undefined) return DEFAULT_FREE_SLOT_MINUTES;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_FREE_SLOT_MINUTES ||
    value > MAX_FREE_SLOT_MINUTES
  ) {
    throw new WindowsShowDataError(
      'invalid_request',
      'durationMinutes must be a whole integer from 15 to 480.',
      { topic: 'calendar' },
    );
  }
  return value;
}

type ValidatedRequest =
  | { readonly topic: 'steps'; readonly period: WindowsShowDataStepsPeriod; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'sleep'; readonly period: WindowsShowDataTrendPeriod; readonly intent: WindowsShowDataIntent }
  | {
    readonly topic: 'training';
    readonly period: WindowsShowDataTrendPeriod;
    readonly muscle?: WorkoutMuscleGroup;
    readonly intent: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'tasks';
    readonly period?: WindowsShowDataTaskPeriod;
    readonly scope?: WindowsShowDataTaskScope;
    readonly filter?: undefined;
    readonly intent: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'tasks';
    readonly period?: undefined;
    readonly scope?: WindowsShowDataTaskScope;
    readonly filter: WindowsShowDataTaskFilter;
    readonly intent: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'calendar';
    readonly period: WindowsShowDataCalendarPeriod;
    readonly filter?: undefined;
    readonly intent: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'calendar';
    readonly period: WindowsShowDataCalendarFreePeriod;
    readonly filter: 'free';
    readonly durationMinutes: number;
    readonly explicitDuration: boolean;
    readonly intent: WindowsShowDataIntent;
  }
  | { readonly topic: 'usage'; readonly period: WindowsShowDataTrendPeriod; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'note'; readonly period: 'yesterday'; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'note'; readonly noteTitle: string; readonly intent: WindowsShowDataIntent };

/** Validates and normalizes an untrusted `WindowsDataRequest` against #2563 v2 rules. */
export function validateWindowsDataRequest(input: unknown): WindowsDataRequest {
  const parsed = parseRequest(input);
  switch (parsed.topic) {
    case 'steps':
      return { topic: 'steps', period: parsed.period, intent: parsed.intent };
    case 'sleep':
      return { topic: 'sleep', period: parsed.period, intent: parsed.intent };
    case 'usage':
      return { topic: 'usage', period: parsed.period, intent: parsed.intent };
    case 'training':
      return {
        topic: 'training',
        period: parsed.period,
        ...(parsed.muscle ? { muscle: parsed.muscle } : {}),
        intent: parsed.intent,
      };
    case 'tasks':
      if (parsed.filter === 'overdue') {
        return {
          topic: 'tasks',
          filter: 'overdue',
          ...(parsed.scope ? { scope: parsed.scope } : {}),
          intent: parsed.intent,
        };
      }
      return {
        topic: 'tasks',
        ...(parsed.period ? { period: parsed.period } : {}),
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        intent: parsed.intent,
      };
    case 'calendar':
      if (parsed.filter === 'free') {
        return {
          topic: 'calendar',
          period: parsed.period,
          filter: 'free',
          ...(parsed.explicitDuration ? { durationMinutes: parsed.durationMinutes } : {}),
          intent: parsed.intent,
        };
      }
      return {
        topic: 'calendar',
        period: parsed.period,
        intent: parsed.intent,
      };
    case 'note':
      return 'period' in parsed
        ? { topic: 'note', period: 'yesterday', intent: parsed.intent }
        : { topic: 'note', noteTitle: parsed.noteTitle, intent: parsed.intent };
  }
}

function parseRequest(input: unknown): ValidatedRequest {
  if (!isPlainRecord(input)) {
    throw new WindowsShowDataError('invalid_request', 'Windows data request must be a plain object.');
  }
  const topic = input.topic;
  if (typeof topic !== 'string') {
    throw new WindowsShowDataError('invalid_request', 'Windows data request requires a valid topic.');
  }
  switch (topic) {
    case 'steps': {
      assertAllowedKeys(input, ['topic', 'period', 'intent'], 'steps');
      const intent = parseIntent(input.intent, 'steps');
      const period = input.period === undefined ? 'today' : input.period;
      if (typeof period !== 'string' || !STEPS_PERIODS.has(period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "steps" must be today, week, or month.',
          { topic: 'steps' },
        );
      }
      return { topic: 'steps', period: period as WindowsShowDataStepsPeriod, intent };
    }
    case 'sleep':
    case 'usage': {
      assertAllowedKeys(input, ['topic', 'period', 'intent'], topic);
      const intent = parseIntent(input.intent, topic);
      const defaultPeriod: WindowsShowDataTrendPeriod = topic === 'sleep' ? 'week' : 'month';
      const period = input.period === undefined ? defaultPeriod : input.period;
      if (typeof period !== 'string' || !TREND_PERIODS.has(period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          `Period for "${topic}" must be week, month, or last_month.`,
          { topic },
        );
      }
      return { topic, period: period as WindowsShowDataTrendPeriod, intent };
    }
    case 'training': {
      assertAllowedKeys(input, ['topic', 'period', 'muscle', 'intent'], 'training');
      const intent = parseIntent(input.intent, 'training');
      const period = input.period === undefined ? 'month' : input.period;
      if (typeof period !== 'string' || !TREND_PERIODS.has(period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "training" must be week, month, or last_month.',
          { topic: 'training' },
        );
      }
      const muscle = input.muscle === undefined ? undefined : parseCanonicalMuscle(input.muscle);
      return {
        topic: 'training',
        period: period as WindowsShowDataTrendPeriod,
        ...(muscle ? { muscle } : {}),
        intent,
      };
    }
    case 'tasks': {
      assertAllowedKeys(input, ['topic', 'period', 'scope', 'filter', 'intent'], 'tasks');
      const intent = parseIntent(input.intent, 'tasks');
      if (input.scope !== undefined && (typeof input.scope !== 'string' || !TASK_SCOPES.has(input.scope))) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Task scope must be work, personal, or all.',
          { topic: 'tasks' },
        );
      }
      if (input.period !== undefined && input.filter !== undefined) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Task requests accept either period ("today"/"tomorrow") or filter "overdue", not both.',
          { topic: 'tasks' },
        );
      }
      if (input.filter !== undefined) {
        if (input.filter !== 'overdue') {
          throw new WindowsShowDataError(
            'invalid_request',
            'Task filter may only be "overdue".',
            { topic: 'tasks' },
          );
        }
        return {
          topic: 'tasks',
          filter: 'overdue',
          ...(input.scope !== undefined ? { scope: input.scope as WindowsShowDataTaskScope } : {}),
          intent,
        };
      }
      if (input.period !== undefined && (typeof input.period !== 'string' || !TASK_PERIODS.has(input.period))) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "tasks" must be today or tomorrow.',
          { topic: 'tasks' },
        );
      }
      return {
        topic: 'tasks',
        ...(input.period !== undefined ? { period: input.period as WindowsShowDataTaskPeriod } : {}),
        ...(input.scope !== undefined ? { scope: input.scope as WindowsShowDataTaskScope } : {}),
        intent,
      };
    }
    case 'calendar': {
      assertAllowedKeys(input, ['topic', 'period', 'filter', 'durationMinutes', 'intent'], 'calendar');
      const intent = parseIntent(input.intent, 'calendar');
      if (input.filter !== undefined) {
        if (input.filter !== 'free') {
          throw new WindowsShowDataError(
            'invalid_request',
            'Calendar filter may only be "free".',
            { topic: 'calendar' },
          );
        }
        if (typeof input.period !== 'string' || !CALENDAR_FREE_PERIODS.has(input.period)) {
          throw new WindowsShowDataError(
            'invalid_request',
            'Calendar filter "free" requires period "today" or "tomorrow".',
            { topic: 'calendar' },
          );
        }
        const explicitDuration = input.durationMinutes !== undefined;
        const durationMinutes = parseDurationMinutes(input.durationMinutes);
        return {
          topic: 'calendar',
          period: input.period as WindowsShowDataCalendarFreePeriod,
          filter: 'free',
          durationMinutes,
          explicitDuration,
          intent,
        };
      }
      if (input.durationMinutes !== undefined) {
        throw new WindowsShowDataError(
          'invalid_request',
          'durationMinutes is only valid for calendar requests with filter "free".',
          { topic: 'calendar' },
        );
      }
      const period = input.period === undefined ? 'today' : input.period;
      if (typeof period !== 'string' || !CALENDAR_PERIODS.has(period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "calendar" must be today, tomorrow, week, month, or last_month.',
          { topic: 'calendar' },
        );
      }
      return {
        topic: 'calendar',
        period: period as WindowsShowDataCalendarPeriod,
        intent,
      };
    }
    case 'note': {
      assertAllowedKeys(input, ['topic', 'period', 'noteTitle', 'intent'], 'note');
      const intent = parseIntent(input.intent, 'note');
      const hasPeriod = input.period !== undefined;
      const hasTitle = input.noteTitle !== undefined;
      if (hasPeriod === hasTitle) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Note lookup requires exactly one of period "yesterday" or noteTitle.',
          { topic: 'note' },
        );
      }
      if (hasPeriod) {
        if (input.period !== 'yesterday') {
          throw new WindowsShowDataError(
            'invalid_request',
            'Note period lookup supports only "yesterday".',
            { topic: 'note' },
          );
        }
        return { topic: 'note', period: 'yesterday', intent };
      }
      if (typeof input.noteTitle !== 'string') {
        throw new WindowsShowDataError('invalid_request', 'noteTitle must be a string.', { topic: 'note' });
      }
      const trimmed = input.noteTitle.normalize('NFC').trim();
      if (!trimmed || trimmed.length > MAX_NOTE_TITLE_LENGTH || hasControlChar(trimmed)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'noteTitle must be 1 to 200 printable characters.',
          { topic: 'note' },
        );
      }
      return { topic: 'note', noteTitle: trimmed, intent };
    }
    default:
      throw new WindowsShowDataError('invalid_request', 'Unsupported Windows data topic.');
  }
}

function assertNotAborted(signal: AbortSignal, topic?: WindowsShowDataTopic): void {
  if (signal.aborted) {
    throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', topic ? { topic } : undefined);
  }
}

function assertOwnerAuthorized(request: FastifyRequest, topic?: WindowsShowDataTopic): void {
  const owner = request.server?.ownerObjectId;
  const user = request.principal;
  const agent = request.agentPrincipal;
  if (
    !owner ||
    request.nutritionExportPrincipal ||
    request.runnerPrincipal ||
    request.pcBridgePrincipal ||
    request.phoneEventGridPrincipal ||
    request.deployPrincipal ||
    request.healthConnectorPrincipal ||
    request.piMcpAccess ||
    request.jarvisPi === 'wake' ||
    (user && agent)
  ) {
    throw new WindowsShowDataError(
      'unauthorized',
      'Only an authenticated owner turn may resolve Windows data.',
      topic ? { topic } : undefined,
    );
  }
  if (user && user.objectId.toLowerCase() === owner.toLowerCase()) return;
  if (agent?.kind === 'jarvis-agent') return;
  throw new WindowsShowDataError(
    'unauthorized',
    'Only an authenticated owner turn may resolve Windows data.',
    topic ? { topic } : undefined,
  );
}

/**
 * Extracts the originating caller's own bearer credential (HTTP Authorization header or
 * Voice WebSocket subprotocol token) for in-process `server.inject` calls to owner-only routes.
 * Never fabricates or elevates credentials.
 */
function extractOriginatingAuthorization(request: FastifyRequest): string | undefined {
  const header = request.headers?.authorization;
  if (typeof header === 'string' && header.trim().length > 0) {
    return header;
  }
  if (
    request.method === 'GET' &&
    request.routeOptions?.url === '/voice' &&
    request.headers?.upgrade?.toLowerCase() === 'websocket'
  ) {
    const rawHeaders = request.raw?.rawHeaders;
    if (Array.isArray(rawHeaders)) {
      const count = rawHeaders.filter(
        (_value, index) => index % 2 === 0 && rawHeaders[index]?.toLowerCase() === 'sec-websocket-protocol',
      ).length;
      if (count > 1) return undefined;
    }
    const protocolHeader = request.headers['sec-websocket-protocol'];
    if (typeof protocolHeader !== 'string' || protocolHeader.length > 16_384) return undefined;
    const protocols = protocolHeader.split(',').map((entry) => entry.trim());
    if (
      protocols.length !== 2 ||
      new Set(protocols).size !== 2 ||
      !protocols.includes(VOICE_SUBPROTOCOL) ||
      protocols.includes('jarvis.voice.v1')
    ) {
      return undefined;
    }
    const tokenEntry = protocols.find((entry) => entry.startsWith(VOICE_AUTH_PREFIX));
    const token = tokenEntry?.slice(VOICE_AUTH_PREFIX.length);
    if (token && /^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token)) {
      return `Bearer ${token}`;
    }
  }
  return undefined;
}

async function raceWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal,
  callerSignal: AbortSignal,
  topic: WindowsShowDataTopic,
): Promise<T> {
  assertNotAborted(callerSignal, topic);
  if (signal.aborted) {
    throw new WindowsShowDataError('upstream_unavailable', 'Windows data lookup timed out.', { topic });
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        callerSignal.aborted
          ? new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic })
          : new WindowsShowDataError('upstream_unavailable', 'Windows data lookup timed out.', { topic }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function getRequiredTool(
  request: FastifyRequest,
  toolName: string,
  topic: WindowsShowDataTopic,
  capabilityLabel: string,
): JarvisTool {
  const tool = request.server?.jarvisTools?.get(toolName);
  if (!tool) {
    throw new WindowsShowDataError('capability_unavailable', `${capabilityLabel} is unavailable.`, { topic });
  }
  return tool;
}

async function invokeTool(
  tool: JarvisTool,
  input: Record<string, unknown>,
  request: FastifyRequest,
  callerSignal: AbortSignal,
  topic: WindowsShowDataTopic,
  serviceLabel: string,
): Promise<unknown> {
  assertNotAborted(callerSignal, topic);
  const boundedSignal = AbortSignal.any([callerSignal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  try {
    const result = await raceWithSignal(
      tool.execute(input, request, boundedSignal),
      boundedSignal,
      callerSignal,
      topic,
    );
    assertNotAborted(callerSignal, topic);
    return result;
  } catch (error) {
    if (error instanceof WindowsShowDataError) throw error;
    if (callerSignal.aborted) {
      throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic });
    }
    if (error instanceof AuthenticationDenied) {
      throw new WindowsShowDataError('unauthorized', `${serviceLabel} access was denied.`, { topic });
    }
    if (error instanceof ToolRefusal) {
      throw new WindowsShowDataError('invalid_request', `${serviceLabel} rejected the request.`, { topic });
    }
    if (error instanceof ToolFailure) {
      throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} is currently unavailable.`, { topic });
    }
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} failed to return data.`, { topic });
  }
}

async function injectOwnerJsonGet(
  request: FastifyRequest,
  url: string,
  callerSignal: AbortSignal,
  topic: WindowsShowDataTopic,
  serviceLabel: string,
): Promise<unknown> {
  assertNotAborted(callerSignal, topic);
  if (!request.principal || request.agentPrincipal) {
    throw new WindowsShowDataError(
      'unauthorized',
      `${serviceLabel} requires originating owner credentials.`,
      { topic },
    );
  }
  const authorization = extractOriginatingAuthorization(request);
  if (!authorization) {
    throw new WindowsShowDataError(
      'unauthorized',
      `${serviceLabel} requires originating owner credentials.`,
      { topic },
    );
  }
  if (typeof request.server?.inject !== 'function') {
    throw new WindowsShowDataError('capability_unavailable', `${serviceLabel} is unavailable.`, { topic });
  }
  const boundedSignal = AbortSignal.any([callerSignal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  let response: Awaited<ReturnType<typeof request.server.inject>>;
  try {
    response = await raceWithSignal(
      Promise.resolve(request.server.inject({
        method: 'GET',
        url,
        headers: { authorization },
      })),
      boundedSignal,
      callerSignal,
      topic,
    );
  } catch (error) {
    if (error instanceof WindowsShowDataError) throw error;
    if (callerSignal.aborted) {
      throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic });
    }
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} failed to respond.`, { topic });
  }
  assertNotAborted(callerSignal, topic);
  if (response.statusCode === 401 || response.statusCode === 403) {
    throw new WindowsShowDataError('unauthorized', `${serviceLabel} access was denied.`, { topic });
  }
  if (response.statusCode === 404) {
    throw new WindowsShowDataError('capability_unavailable', `${serviceLabel} is unavailable.`, { topic });
  }
  if (response.statusCode !== 200) {
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} is temporarily unavailable.`, { topic });
  }
  try {
    return response.json();
  } catch {
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} returned an invalid response.`, { topic });
  }
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function formatHours(hours: number): string {
  const totalMinutes = Math.round(hours * 60);
  const wholeHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${wholeHours} h` : `${wholeHours} h ${minutes} min`;
}

function formatMoney(amount: number, currency: string): string {
  const rounded = Math.round(amount * 100) / 100;
  return `${rounded.toFixed(2)} ${currency.toUpperCase()}`;
}

function periodPhrase(period: WindowsShowDataPeriod): string {
  switch (period) {
    case 'today': return 'today';
    case 'tomorrow': return 'tomorrow';
    case 'week': return 'the past 7 days';
    case 'month': return 'this month';
    case 'last_month': return 'last month';
  }
}

function viewOnlyAnswer(parsed: Exclude<ValidatedRequest, { topic: 'note' }>): string {
  switch (parsed.topic) {
    case 'steps':
      return `Opening steps view for ${periodPhrase(parsed.period)}.`;
    case 'sleep':
      return `Opening sleep view for ${periodPhrase(parsed.period)}.`;
    case 'training':
      return parsed.muscle
        ? `Opening ${parsed.muscle} training view for ${periodPhrase(parsed.period)}.`
        : `Opening training view for ${periodPhrase(parsed.period)}.`;
    case 'tasks': {
      const parts: string[] = [];
      if (parsed.filter === 'overdue') parts.push('overdue');
      if (parsed.scope === 'work') parts.push('Work');
      else if (parsed.scope === 'personal') parts.push('Personal');
      const periodSuffix = parsed.period ? ` for ${periodPhrase(parsed.period)}` : '';
      return parts.length > 0
        ? `Opening ${parts.join(' ')} tasks${periodSuffix}.`
        : `Opening tasks view${periodSuffix}.`;
    }
    case 'calendar':
      return parsed.filter === 'free'
        ? `Opening personal calendar free periods for ${periodPhrase(parsed.period)}.`
        : `Opening calendar view for ${periodPhrase(parsed.period)}.`;
    case 'usage':
      return `Opening usage costs view for ${periodPhrase(parsed.period)}.`;
  }
}

async function queryAllHealthPages(
  tool: JarvisTool,
  baseInput: Record<string, unknown>,
  request: FastifyRequest,
  signal: AbortSignal,
  topic: WindowsShowDataTopic,
): Promise<{ readonly items: Record<string, unknown>[]; readonly truncated: boolean }> {
  const items: Record<string, unknown>[] = [];
  let cursor: unknown = undefined;
  let truncated = false;
  for (let page = 0; page < MAX_HEALTH_PAGES; page += 1) {
    const raw = await invokeTool(
      tool,
      { ...baseInput, limit: 100, ...(cursor !== undefined ? { cursor } : {}) },
      request,
      signal,
      topic,
      'Health service',
    );
    if (!isPlainRecord(raw) || !Array.isArray(raw.items)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Health service returned an invalid payload.', { topic });
    }
    for (const item of raw.items) {
      if (isPlainRecord(item)) items.push(item);
    }
    const next = raw.next ?? null;
    if (next === null) {
      truncated = false;
      break;
    }
    cursor = next;
    truncated = true;
  }
  return { items, truncated };
}

async function resolveSteps(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'steps' }>,
  todayKey: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'health_query', 'steps', 'Health query service');
  const command: WindowsShowDataCommand = { operation: 'show-data', topic: 'steps', period: parsed.period };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, parsed.period);
  const { items, truncated } = await queryAllHealthPages(
    tool,
    { source: healthQuerySources.metrics, startDate, endDate, metric: 'step_count' },
    request,
    signal,
    'steps',
  );
  const observations = items
    .map((row) => ({
      date: typeof row.metric_date === 'string' ? row.metric_date.slice(0, 10) : '',
      value: typeof row.value === 'number' && Number.isFinite(row.value) ? row.value : null,
    }))
    .filter((row) => isValidDateKey(row.date) && row.date >= startDate && row.date <= endDate && row.value !== null)
    .sort((left, right) => left.date.localeCompare(right.date));

  if (parsed.period === 'today') {
    const todayRows = observations.filter((row) => row.date === todayKey);
    const latest = todayRows.at(-1);
    if (!latest || latest.value === null) {
      return { command, answer: `No steps recorded for today (${todayKey}) yet.` };
    }
    return { command, answer: `Today (${todayKey}): ${formatInteger(latest.value)} steps.` };
  }

  if (observations.length === 0) {
    return { command, answer: `No step records found for ${startDate} to ${endDate}.` };
  }
  const total = observations.reduce((sum, row) => sum + row.value!, 0);
  const avg = total / observations.length;
  const latest = observations.at(-1)!;
  const partialNote = truncated ? ' (partial: pagination limit reached)' : '';
  return {
    command,
    answer: `Steps (${startDate} to ${endDate}): ${formatInteger(total)} total across ${observations.length} day${observations.length === 1 ? '' : 's'} (avg ${formatInteger(avg)}/day, latest ${latest.date}: ${formatInteger(latest.value!)})${partialNote}.`,
  };
}

async function resolveSleep(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'sleep' }>,
  todayKey: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'health_query', 'sleep', 'Health query service');
  const command: WindowsShowDataCommand = { operation: 'show-data', topic: 'sleep', period: parsed.period };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, parsed.period);
  const { items, truncated } = await queryAllHealthPages(
    tool,
    { source: healthQuerySources.sleep, startDate, endDate },
    request,
    signal,
    'sleep',
  );
  const nights = items
    .map((row) => {
      const date = typeof row.sleep_date === 'string' ? row.sleep_date.slice(0, 10) : '';
      const asleep = typeof row.asleep_hours === 'number' && Number.isFinite(row.asleep_hours)
        ? row.asleep_hours
        : typeof row.total_sleep_hours === 'number' && Number.isFinite(row.total_sleep_hours)
          ? row.total_sleep_hours
          : null;
      return { date, hours: asleep };
    })
    .filter((row): row is { date: string; hours: number } =>
      isValidDateKey(row.date) && row.date >= startDate && row.date <= endDate && row.hours !== null)
    .sort((left, right) => left.date.localeCompare(right.date));

  if (nights.length === 0) {
    return { command, answer: `No sleep records found for ${startDate} to ${endDate}.` };
  }
  if (nights.length === 1) {
    const only = nights[0]!;
    return { command, answer: `Sleep on ${only.date}: ${formatHours(only.hours)}.` };
  }
  const avg = nights.reduce((sum, night) => sum + night.hours, 0) / nights.length;
  const min = Math.min(...nights.map((night) => night.hours));
  const max = Math.max(...nights.map((night) => night.hours));
  const latest = nights.at(-1)!;
  const midpoint = Math.floor(nights.length / 2);
  const earlierAvg = nights.slice(0, midpoint).reduce((sum, night) => sum + night.hours, 0) / midpoint;
  const recentSlice = nights.slice(midpoint);
  const recentAvg = recentSlice.reduce((sum, night) => sum + night.hours, 0) / recentSlice.length;
  const delta = recentAvg - earlierAvg;
  const trendLabel = Math.abs(delta) < 0.25
    ? 'steady'
    : delta > 0
      ? `trending up (+${delta.toFixed(1)} h)`
      : `trending down (${delta.toFixed(1)} h)`;
  const partialNote = truncated ? ' (partial: pagination limit reached)' : '';
  return {
    command,
    answer: `Sleep trend (${startDate} to ${endDate}, ${nights.length} nights): average ${formatHours(avg)}, range ${formatHours(min)}–${formatHours(max)}, latest ${latest.date} ${formatHours(latest.hours)}, ${trendLabel}${partialNote}.`,
  };
}

async function resolveTraining(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'training' }>,
  todayKey: string,
  timeZone: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'gym_sessions', 'training', 'Training sessions service');
  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'training',
    period: parsed.period,
    ...(parsed.muscle ? { muscle: parsed.muscle } : {}),
  };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, parsed.period);
  const raw = await invokeTool(
    tool,
    {
      operation: 'list',
      limit: 100,
      ...(parsed.muscle ? { muscleGroup: parsed.muscle } : {}),
    },
    request,
    signal,
    'training',
    'Training sessions service',
  );
  if (!isPlainRecord(raw) || !Array.isArray(raw.items)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Training sessions service returned an invalid payload.', { topic: 'training' });
  }
  const limited = raw.limited === true || raw.hasMore === true;
  const activeEntries = raw.items
    .filter((item): item is Record<string, unknown> => isPlainRecord(item) && (item.deletedAt === null || item.deletedAt === undefined))
    .map((item) => {
      let day: string | null = null;
      if (typeof item.gymDay === 'string' && isValidDateKey(item.gymDay)) {
        day = item.gymDay;
      } else if (typeof item.startedAt === 'string') {
        const parsedMs = Date.parse(item.startedAt);
        if (Number.isFinite(parsedMs)) day = localDateKey(new Date(parsedMs), timeZone);
      }
      const muscleGroups = Array.isArray(item.muscleGroups)
        ? item.muscleGroups.filter((entry): entry is string => typeof entry === 'string')
        : [];
      const durationMinutes = typeof item.durationMinutes === 'number' && Number.isFinite(item.durationMinutes)
        ? item.durationMinutes
        : null;
      return { day, muscleGroups, durationMinutes };
    })
    .filter((entry): entry is { day: string; muscleGroups: string[]; durationMinutes: number | null } => entry.day !== null);

  const oldestDay = activeEntries.reduce<string | null>(
    (oldest, entry) => (oldest === null || entry.day < oldest ? entry.day : oldest),
    null,
  );
  // If bounded history stopped before even reaching the requested window, refuse rather than reporting a false zero.
  if (limited && oldestDay !== null && oldestDay > endDate) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Training history limit was reached before the requested period.',
      { topic: 'training' },
    );
  }
  const matching = activeEntries
    .filter((entry) =>
      entry.day >= startDate &&
      entry.day <= endDate &&
      (!parsed.muscle || entry.muscleGroups.includes(parsed.muscle)))
    .sort((left, right) => left.day.localeCompare(right.day));

  const periodLabel = parsed.period === 'last_month'
    ? `last month (${previousCalendarMonth(todayKey).monthKey})`
    : `${startDate} to ${endDate}`;
  const subject = parsed.muscle ? `${parsed.muscle} training` : 'training';
  const mayBeTruncated = limited && (oldestDay === null || oldestDay >= startDate);
  const truncationNote = mayBeTruncated ? ' (older sessions in this period may be omitted by history limit)' : '';

  if (matching.length === 0) {
    return {
      command,
      answer: `No ${subject} sessions recorded for ${periodLabel}${truncationNote}.`,
    };
  }
  const totalMinutes = matching.reduce((sum, entry) => sum + (entry.durationMinutes ?? 0), 0);
  const measuredDurations = matching.filter((entry) => entry.durationMinutes !== null).length;
  const dateSummary = matching.length <= 5
    ? ` (${matching.map((entry) => entry.day).join(', ')})`
    : ` (latest ${matching.at(-1)!.day})`;
  const durationSummary = measuredDurations === matching.length && totalMinutes > 0
    ? `, total ${totalMinutes} min`
    : measuredDurations > 0 && totalMinutes > 0
      ? `, ${totalMinutes} min across ${measuredDurations} timed session${measuredDurations === 1 ? '' : 's'}`
      : '';
  return {
    command,
    answer: `${matching.length} ${subject} session${matching.length === 1 ? '' : 's'} in ${periodLabel}${dateSummary}${durationSummary}${truncationNote}.`,
  };
}

interface NormalizedTask {
  readonly text: string;
  readonly scope: 'work' | 'personal' | null;
  readonly done: boolean;
  readonly dueDate: string | null;
  readonly dueAt: string | null;
}

function isTaskOverdue(task: NormalizedTask, todayKey: string, nowMs: number): boolean {
  if (task.done) return false;
  if (task.dueAt !== null) {
    const dueMs = Date.parse(task.dueAt);
    if (Number.isFinite(dueMs)) return dueMs < nowMs;
  }
  if (task.dueDate !== null && isValidDateKey(task.dueDate)) {
    return task.dueDate < todayKey;
  }
  return false;
}

function isTaskDueOnDate(task: NormalizedTask, targetDateKey: string, timeZone: string): boolean {
  if (task.done) return false;
  if (task.dueAt !== null) {
    const dueMs = Date.parse(task.dueAt);
    if (Number.isFinite(dueMs)) return localDateKey(new Date(dueMs), timeZone) === targetDateKey;
  }
  if (task.dueDate !== null && isValidDateKey(task.dueDate)) {
    return task.dueDate === targetDateKey;
  }
  return false;
}

async function resolveTasks(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'tasks' }>,
  todayKey: string,
  nowMs: number,
  timeZone: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const hasOwnerRoute = Boolean(
    request.principal &&
    !request.agentPrincipal &&
    extractOriginatingAuthorization(request) &&
    typeof request.server?.hasRoute === 'function' &&
    request.server.hasRoute({ method: 'GET', url: '/vault/tasks' }),
  );
  const vaultSearchTool = request.server?.jarvisTools?.get('vault_search');
  if (!hasOwnerRoute && !vaultSearchTool) {
    throw new WindowsShowDataError('capability_unavailable', 'Vault tasks service is unavailable.', { topic: 'tasks' });
  }
  const command: WindowsShowDataCommand = parsed.filter === 'overdue'
    ? {
      operation: 'show-data',
      topic: 'tasks',
      filter: 'overdue',
      ...(parsed.scope ? { scope: parsed.scope } : {}),
    }
    : {
      operation: 'show-data',
      topic: 'tasks',
      ...(parsed.period ? { period: parsed.period } : {}),
      ...(parsed.scope ? { scope: parsed.scope } : {}),
    };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const raw = hasOwnerRoute
    ? await injectOwnerJsonGet(request, '/vault/tasks?state=open', signal, 'tasks', 'Vault tasks service')
    : await invokeTool(
      vaultSearchTool!,
      { kind: 'tasks', state: 'open', k: 40 },
      request,
      signal,
      'tasks',
      'Vault tasks service',
    );
  if (!isPlainRecord(raw) || !Array.isArray(raw.items)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Vault tasks service returned an invalid payload.', { topic: 'tasks' });
  }
  const truncated = raw.truncated === true;
  const tasks: NormalizedTask[] = raw.items
    .filter(isPlainRecord)
    .map((item): NormalizedTask => {
      const scope: NormalizedTask['scope'] = item.scope === 'work'
        ? 'work'
        : item.scope === 'personal'
          ? 'personal'
          : null;
      return {
        text: typeof item.text === 'string' ? item.text.trim() : '',
        scope,
        done: item.done === true,
        dueDate: typeof item.dueDate === 'string' ? item.dueDate : null,
        dueAt: typeof item.dueAt === 'string' ? item.dueAt : null,
      };
    })
    .filter((item) => !item.done && item.text.length > 0);

  const scoped = parsed.scope === 'work' || parsed.scope === 'personal'
    ? tasks.filter((task) => task.scope === parsed.scope)
    : tasks;
  const targetDueKey = parsed.period === 'today'
    ? todayKey
    : parsed.period === 'tomorrow'
      ? shiftDateKey(todayKey, 1)
      : null;
  const matched = parsed.filter === 'overdue'
    ? scoped.filter((task) => isTaskOverdue(task, todayKey, nowMs))
    : targetDueKey !== null
      ? scoped.filter((task) => isTaskDueOnDate(task, targetDueKey, timeZone))
      : scoped;

  const descriptorParts: string[] = [];
  if (parsed.filter === 'overdue') descriptorParts.push('overdue');
  else descriptorParts.push('open');
  if (parsed.scope === 'work') descriptorParts.push('Work');
  else if (parsed.scope === 'personal') descriptorParts.push('Personal');
  const descriptor = descriptorParts.join(' ');
  const periodSuffix = parsed.period && targetDueKey ? ` due ${periodPhrase(parsed.period)} (${targetDueKey})` : '';
  const truncationNote = truncated ? ' (task list truncated)' : '';

  if (matched.length === 0) {
    return { command, answer: `No ${descriptor} tasks${periodSuffix} found${truncationNote}.` };
  }
  const preview = matched.slice(0, 5).map((task) =>
    task.dueDate ? `${task.text} (due ${task.dueDate})` : task.text,
  );
  const moreNote = matched.length > 5 ? ` and ${matched.length - 5} more` : '';
  return {
    command,
    answer: `${matched.length} ${descriptor} task${matched.length === 1 ? '' : 's'}${periodSuffix}: ${preview.join('; ')}${moreNote}${truncationNote}.`,
  };
}

async function resolveCalendar(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'calendar' }>,
  todayKey: string,
  timeZone: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  if (parsed.filter === 'free') {
    const tool = getRequiredTool(request, 'calendar_find_free_slots', 'calendar', 'Calendar free-slot service');
    const { startDate } = resolveCalendarDateRange(todayKey, parsed.period);
    const windowStart = localDayStart(startDate, timeZone);
    const windowEnd = localDayStart(shiftDateKey(startDate, 1), timeZone);
    const windowStartIso = windowStart.toISOString();
    const windowEndIso = windowEnd.toISOString();
    const minimumMinutes = parsed.durationMinutes;

    const raw = await invokeTool(
      tool,
      {
        startDateTime: windowStartIso,
        endDateTime: windowEndIso,
        durationMinutes: minimumMinutes,
      },
      request,
      signal,
      'calendar',
      'Calendar free-slot service',
    );
    if (!isPlainRecord(raw) || !Array.isArray(raw.slots)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an invalid payload.', { topic: 'calendar' });
    }
    if (raw.truncated === true || raw.partial === true) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot data was incomplete.', { topic: 'calendar' });
    }
    if (raw.durationMinutes !== undefined && raw.durationMinutes !== minimumMinutes) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an unexpected minimum duration.', { topic: 'calendar' });
    }
    if (raw.slots.length > MAX_AVAILABILITY_SLOTS) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service exceeded maximum slot limit.', { topic: 'calendar' });
    }
    let slotTz = timeZone;
    if (raw.timeZone !== undefined) {
      if (typeof raw.timeZone !== 'string' || !raw.timeZone.trim()) {
        throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an invalid time zone.', { topic: 'calendar' });
      }
      try {
        slotTz = assertValidTimeZone(raw.timeZone.trim());
      } catch {
        throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an invalid time zone.', { topic: 'calendar' });
      }
    }

    const slots: WindowsCalendarAvailabilitySlot[] = [];
    for (const rawSlot of raw.slots) {
      if (!isPlainRecord(rawSlot) || !isCanonicalUtcIsoMillis(rawSlot.start) || !isCanonicalUtcIsoMillis(rawSlot.end)) {
        throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an invalid interval.', { topic: 'calendar' });
      }
      slots.push({ start: rawSlot.start, end: rawSlot.end });
    }

    const availability: WindowsCalendarAvailability = {
      timeZone: slotTz,
      start: windowStartIso,
      end: windowEndIso,
      minimumMinutes,
      slots,
    };
    if (!isValidCalendarAvailability(availability)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned out-of-bounds or overlapping intervals.', { topic: 'calendar' });
    }

    const command: WindowsShowDataCommand = {
      operation: 'show-data',
      topic: 'calendar',
      period: parsed.period,
      filter: 'free',
      availability,
    };
    const periodLabel = `${periodPhrase(parsed.period)} (${startDate})`;
    if (slots.length === 0) {
      return {
        command,
        answer: `No free periods of at least ${minimumMinutes} minutes in your personal calendar ${periodLabel} (${slotTz}). Work calendar is not included.`,
      };
    }
    const formatted = slots.map(({ start, end }) => {
      const startDateObj = new Date(start);
      const endDateObj = new Date(end);
      const startDay = localDateKey(startDateObj, slotTz);
      const endDay = localDateKey(endDateObj, slotTz);
      const startClock = formatLocalTime(startDateObj, slotTz);
      const endClock = endDay !== startDay && formatLocalTime(endDateObj, slotTz) === '00:00'
        ? '24:00'
        : formatLocalTime(endDateObj, slotTz);
      return `${startClock}–${endClock}`;
    });
    return {
      command,
      answer: `Personal calendar free periods of at least ${minimumMinutes} minutes ${periodLabel} (${slotTz}): ${formatted.join(', ')}. Work calendar is not included.`,
    };
  }

  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'calendar',
    period: parsed.period,
  };
  const tool = getRequiredTool(request, 'calendar_list_events', 'calendar', 'Calendar events service');
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveCalendarDateRange(todayKey, parsed.period);
  const raw = await invokeTool(
    tool,
    { start: startDate, end: endDate, maxResults: 100 },
    request,
    signal,
    'calendar',
    'Calendar events service',
  );
  if (!isPlainRecord(raw) || !Array.isArray(raw.events)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Calendar events service returned an invalid payload.', { topic: 'calendar' });
  }
  const events = raw.events.filter(isPlainRecord);
  const periodLabel = startDate === endDate
    ? `${periodPhrase(parsed.period)} (${startDate})`
    : `${startDate} to ${endDate}`;
  const truncated = raw.truncated === true ? ' (truncated)' : '';
  if (events.length === 0) {
    return { command, answer: `No personal calendar events scheduled for ${periodLabel}.` };
  }
  const summary = events.slice(0, 5).map((event) => {
    const title = typeof event.summary === 'string' && event.summary.trim() ? event.summary.trim() : 'Untitled event';
    const when = typeof event.startLocal === 'string'
      ? event.startLocal
      : typeof event.start === 'string'
        ? event.start
        : '';
    return when ? `${when} ${title}` : title;
  });
  const more = events.length > 5 ? ` and ${events.length - 5} more` : '';
  return {
    command,
    answer: `${events.length} personal calendar event${events.length === 1 ? '' : 's'} for ${periodLabel}: ${summary.join('; ')}${more}${truncated}.`,
  };
}

function mapUsagePeriod(period: WindowsShowDataTrendPeriod): {
  readonly modelPeriod: '7d' | 'current_month' | 'last_month';
  readonly azurePeriod: AzureUsagePeriod;
} {
  switch (period) {
    case 'week': return { modelPeriod: '7d', azurePeriod: '7d' };
    case 'month': return { modelPeriod: 'current_month', azurePeriod: 'current_month' };
    case 'last_month': return { modelPeriod: 'last_month', azurePeriod: 'last_month' };
  }
}

async function resolveUsage(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'usage' }>,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const { modelPeriod, azurePeriod } = mapUsagePeriod(parsed.period);
  const usageTool = request.server?.jarvisTools?.get('get_usage');
  const billing = request.server?.usageBilling ?? null;
  if (!usageTool && !(billing && azurePeriod)) {
    throw new WindowsShowDataError('capability_unavailable', 'Usage cost service is unavailable.', { topic: 'usage' });
  }
  const command: WindowsShowDataCommand = { operation: 'show-data', topic: 'usage', period: parsed.period };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }

  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  const [modelRaw, azureRaw] = await Promise.all([
    usageTool
      ? invokeTool(usageTool, { period: modelPeriod }, request, signal, 'usage', 'Usage service')
      : Promise.resolve(undefined),
    billing && azurePeriod
      ? raceWithSignal(billing.azure(azurePeriod, 'service'), boundedSignal, signal, 'usage').catch((error) => {
        if (error instanceof WindowsShowDataError) throw error;
        if (signal.aborted) {
          throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic: 'usage' });
        }
        throw new WindowsShowDataError('upstream_unavailable', 'Azure billing service is currently unavailable.', { topic: 'usage' });
      })
      : Promise.resolve(undefined),
  ]);

  const segments: string[] = [];

  if (modelRaw !== undefined) {
    if (!isPlainRecord(modelRaw) || !isPlainRecord(modelRaw.total)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Usage service returned an invalid payload.', { topic: 'usage' });
    }
    const dkk = typeof modelRaw.total.dkk === 'number' && Number.isFinite(modelRaw.total.dkk) ? modelRaw.total.dkk : null;
    const usd = typeof modelRaw.total.usd === 'number' && Number.isFinite(modelRaw.total.usd) ? modelRaw.total.usd : null;
    if (dkk === null || usd === null) {
      throw new WindowsShowDataError('upstream_unavailable', 'Usage service returned incomplete totals.', { topic: 'usage' });
    }
    const notes: string[] = [];
    if (typeof modelRaw.total.estimatedEntries === 'number' && modelRaw.total.estimatedEntries > 0) {
      notes.push('includes estimates');
    }
    if (modelRaw.truncated === true) notes.push('truncated');
    const noteSuffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
    segments.push(`AI usage: ${formatMoney(dkk, 'DKK')} (${formatMoney(usd, 'USD')})${noteSuffix}`);
  }

  if (azureRaw !== undefined) {
    const bill = azureRaw.bill;
    if (bill.status === 'ok') {
      const currency = bill.currency ?? 'USD';
      const staleNote = bill.stale ? ' (cached)' : '';
      const throughNote = bill.billedThrough ? `, billed through ${bill.billedThrough}` : '';
      segments.push(`Azure bill: ${formatMoney(bill.total, currency)}${throughNote}${staleNote}`);
    } else if (bill.status === 'unavailable') {
      if (modelRaw === undefined) {
        throw new WindowsShowDataError('upstream_unavailable', 'Azure billing data is currently unavailable.', { topic: 'usage' });
      }
      segments.push('Azure bill: currently unavailable');
    } else if (bill.status === 'not_connected' && modelRaw === undefined) {
      throw new WindowsShowDataError('capability_unavailable', 'Usage billing is not connected.', { topic: 'usage' });
    }
  }

  if (segments.length === 0) {
    throw new WindowsShowDataError('capability_unavailable', 'Usage cost service is unavailable.', { topic: 'usage' });
  }
  return {
    command,
    answer: `Usage costs (${periodPhrase(parsed.period)}): ${segments.join('; ')}.`,
  };
}

interface IndexedNoteSummary {
  readonly path: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly updatedMs: number;
}

function parseNotesPage(raw: unknown): { readonly notes: IndexedNoteSummary[]; readonly hasMore: boolean } {
  if (!isPlainRecord(raw) || !Array.isArray(raw.notes) || typeof raw.hasMore !== 'boolean') {
    throw new WindowsShowDataError('upstream_unavailable', 'Vault notes index returned an invalid payload.', { topic: 'note' });
  }
  const notes: IndexedNoteSummary[] = [];
  for (const item of raw.notes) {
    if (!isPlainRecord(item) || typeof item.path !== 'string' || typeof item.title !== 'string' || typeof item.updatedAt !== 'string') {
      throw new WindowsShowDataError('upstream_unavailable', 'Vault notes index returned a malformed note entry.', { topic: 'note' });
    }
    const updatedMs = Date.parse(item.updatedAt);
    if (!Number.isFinite(updatedMs)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Vault notes index returned an invalid edit timestamp.', { topic: 'note' });
    }
    notes.push({ path: item.path, title: item.title, updatedAt: item.updatedAt, updatedMs });
  }
  return { notes, hasMore: raw.hasMore };
}

function fileStem(notePath: string): string {
  const base = notePath.slice(notePath.lastIndexOf('/') + 1);
  return base.replace(MARKDOWN_SUFFIX_PATTERN, '').normalize('NFC').trim().toLowerCase();
}

async function resolveNote(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'note' }>,
  todayKey: string,
  timeZone: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  if ('period' in parsed) {
    const yesterdayKey = shiftDateKey(todayKey, -1);
    const yesterdayStartMs = localDayStart(yesterdayKey, timeZone).getTime();
    const yesterdayEndExclusiveMs = localDayStart(todayKey, timeZone).getTime();

    const matches: IndexedNoteSummary[] = [];
    const seenPaths = new Set<string>();
    let offset = 0;
    let completedWindow = false;

    for (let page = 0; page < MAX_NOTE_PAGES; page += 1) {
      const raw = await injectOwnerJsonGet(
        request,
        `/notes?sort=updated&limit=${NOTES_PAGE_LIMIT}&offset=${offset}`,
        signal,
        'note',
        'Vault notes index',
      );
      const { notes, hasMore } = parseNotesPage(raw);
      for (const note of notes) {
        if (seenPaths.has(note.path)) continue;
        seenPaths.add(note.path);
        if (note.updatedMs >= yesterdayStartMs && note.updatedMs < yesterdayEndExclusiveMs) {
          matches.push(note);
        }
      }
      const reachedBeforeYesterday = notes.length === 0 || notes.at(-1)!.updatedMs < yesterdayStartMs;
      if (!hasMore || reachedBeforeYesterday) {
        completedWindow = true;
        break;
      }
      offset += notes.length;
    }

    if (!completedWindow) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Too many recently edited notes to determine a unique note edited yesterday.',
        { topic: 'note' },
      );
    }
    if (matches.length === 0) {
      throw new WindowsShowDataError('not_found', `No note was edited yesterday (${yesterdayKey}).`, { topic: 'note' });
    }
    if (matches.length > 1) {
      throw new WindowsShowDataError(
        'ambiguous',
        `Multiple notes (${matches.length}) were edited yesterday (${yesterdayKey}); specify which note to open.`,
        { topic: 'note', candidateCount: matches.length },
      );
    }
    const chosen = matches[0]!;
    if (!isValidNotePath(chosen.path)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Resolved note path failed safety validation.', { topic: 'note' });
    }
    return {
      command: { operation: 'show-data', topic: 'note', notePath: chosen.path },
      answer: `Opening the note edited yesterday (${yesterdayKey}): ${chosen.title}.`,
    };
  }

  const normalizedTarget = parsed.noteTitle.normalize('NFC').trim().toLowerCase();
  const candidates: IndexedNoteSummary[] = [];
  const seenPaths = new Set<string>();
  let offset = 0;
  let completedScan = false;

  for (let page = 0; page < MAX_NOTE_TITLE_PAGES; page += 1) {
    const raw = await injectOwnerJsonGet(
      request,
      `/notes?query=${encodeURIComponent(parsed.noteTitle)}&sort=updated&limit=${NOTES_PAGE_LIMIT}&offset=${offset}`,
      signal,
      'note',
      'Vault notes index',
    );
    const { notes, hasMore } = parseNotesPage(raw);
    for (const note of notes) {
      if (seenPaths.has(note.path)) continue;
      seenPaths.add(note.path);
      candidates.push(note);
    }
    if (!hasMore || notes.length === 0) {
      completedScan = true;
      break;
    }
    offset += notes.length;
  }

  if (!completedScan) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Too many matching notes to resolve a unique note by title.',
      { topic: 'note' },
    );
  }

  const exactMatches = candidates.filter((note) => {
    const titleNorm = note.title.normalize('NFC').trim().toLowerCase();
    return titleNorm === normalizedTarget || fileStem(note.path) === normalizedTarget;
  });
  const resolved = exactMatches.length > 0
    ? exactMatches
    : candidates.filter((note) => {
      const titleNorm = note.title.normalize('NFC').trim().toLowerCase();
      return titleNorm.includes(normalizedTarget) || fileStem(note.path).includes(normalizedTarget);
    });

  if (resolved.length === 0) {
    throw new WindowsShowDataError('not_found', 'No note matched the requested title.', { topic: 'note' });
  }
  if (resolved.length > 1) {
    throw new WindowsShowDataError(
      'ambiguous',
      `Multiple notes (${resolved.length}) match the requested title; specify a more exact title.`,
      { topic: 'note', candidateCount: resolved.length },
    );
  }
  const chosen = resolved[0]!;
  if (!isValidNotePath(chosen.path)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Resolved note path failed safety validation.', { topic: 'note' });
  }
  return {
    command: { operation: 'show-data', topic: 'note', notePath: chosen.path },
    answer: `Opening note: ${chosen.title}.`,
  };
}

/**
 * Resolves a structured #2563 Windows `show-data` request against authoritative backend services
 * under the originating owner's permissions. Returns a plain `show-data` command (without
 * `commandId`) and a factual owner-facing answer. Never logs personal data or performs writes.
 */
export async function resolveWindowsShowData(
  request: FastifyRequest,
  input: WindowsDataRequest,
  signal: AbortSignal,
  options?: WindowsShowDataOptions,
): Promise<WindowsShowDataResolution> {
  assertNotAborted(signal);
  let timeZone = DEFAULT_OWNER_TIME_ZONE;
  if (options?.timeZone !== undefined) {
    try {
      timeZone = assertValidTimeZone(options.timeZone);
    } catch {
      throw new WindowsShowDataError('invalid_request', 'Time zone must be a valid IANA identifier.');
    }
  }
  const parsed = parseRequest(input);
  assertOwnerAuthorized(request, parsed.topic);
  assertNotAborted(signal, parsed.topic);
  if (options?.snapshot !== undefined) {
    switch (parsed.topic) {
      case 'steps':
      case 'sleep':
      case 'usage':
        assertSnapshotSupports(options.snapshot, { topic: parsed.topic, period: parsed.period });
        break;
      case 'training':
        assertSnapshotSupports(options.snapshot, {
          topic: 'training',
          period: parsed.period,
          ...(parsed.muscle ? { muscle: parsed.muscle } : {}),
        });
        break;
      case 'tasks':
        assertSnapshotSupports(options.snapshot, {
          topic: 'tasks',
          ...(parsed.period ? { period: parsed.period } : {}),
          ...(parsed.filter ? { filter: parsed.filter } : {}),
          ...(parsed.scope ? { scope: parsed.scope } : {}),
        });
        break;
      case 'calendar':
        assertSnapshotSupports(options.snapshot, {
          topic: 'calendar',
          period: parsed.period,
          ...(parsed.filter ? { filter: parsed.filter } : {}),
        });
        break;
      case 'note':
        assertSnapshotSupports(options.snapshot, { topic: 'note', requiresNotePath: true });
        break;
    }
  }

  const now = options?.now ? options.now() : new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new WindowsShowDataError('upstream_unavailable', 'Server clock is invalid.', { topic: parsed.topic });
  }
  const todayKey = localDateKey(now, timeZone);

  switch (parsed.topic) {
    case 'steps':
      return resolveSteps(request, parsed, todayKey, signal);
    case 'sleep':
      return resolveSleep(request, parsed, todayKey, signal);
    case 'training':
      return resolveTraining(request, parsed, todayKey, timeZone, signal);
    case 'tasks':
      return resolveTasks(request, parsed, todayKey, now.getTime(), timeZone, signal);
    case 'calendar':
      return resolveCalendar(request, parsed, todayKey, timeZone, signal);
    case 'usage':
      return resolveUsage(request, parsed, signal);
    case 'note':
      return resolveNote(request, parsed, todayKey, timeZone, signal);
  }
}
