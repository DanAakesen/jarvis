import type { FastifyRequest } from 'fastify';
import {
  healthQuerySources,
  isWorkspaceCalendarAvailability,
  isWorkspaceCommand,
  isWorkspaceControlContext,
  isWorkspaceNotePath,
  isWorkspaceSnapshot,
  workoutMuscleGroups,
  type WorkspaceCalendarAvailability,
  type WorkspaceCalendarAvailabilitySlot,
  type WorkspaceControlContext,
  type WorkspaceControlShowDataCapability,
  type WorkspaceSnapshot,
  type WorkoutMuscleGroup,
} from '@jarvis/contracts';
import { AuthenticationDenied } from '../auth/verify.js';
import { classifyManualWorkout } from '../health/health/workout-type.js';
import type { AzureUsagePeriod } from '../operations/azure-cost.js';
import { VaultHistoryAuthorizationError } from '../vault/index.js';
import { VOICE_SUBPROTOCOL } from '../websocket.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import {
  DEFAULT_OWNER_TIME_ZONE,
  assertValidTimeZone,
  formatLocalTime,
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

export type WindowsCalendarAvailabilitySlot = WorkspaceCalendarAvailabilitySlot;
export type WindowsCalendarAvailability = WorkspaceCalendarAvailability;
export type WindowsShowDataTopicCapability = WorkspaceControlShowDataCapability;

/** Compact version 2 Windows capability snapshot advertising actionable `show-data` topics and modifiers. */
export interface WindowsCapabilitySnapshotV2 {
  readonly version: 2;
  readonly showData: readonly WorkspaceControlShowDataCapability[];
}

/** Accepted v2 snapshot inputs: full `WorkspaceSnapshot`, v2 `WorkspaceControlContext`, or compact `{ version: 2, showData }`. */
export type WindowsShowDataSnapshotInput =
  | WorkspaceSnapshot
  | WorkspaceControlContext
  | WindowsCapabilitySnapshotV2;

/**
 * Structural input for `resolveWindowsShowData` per #2563 v2 contract.
 *
 * Period semantics aligned with Windows views (`df73dd0ae`):
 * - `steps`, `sleep`, `training` (`DesktopHealth` / `guided-health.mjs`): `today` (steps only),
 *   `week` = rolling past 7 days, `month` = rolling past 30 days (default for `sleep` and `training`),
 *   `last_month` = previous calendar month.
 * - `usage` (`DesktopUsage`): `week` = rolling past 7 days (`7d`), `month` = month-to-date (`current_month`),
 *   `last_month` = previous calendar month (`last_month`).
 * - `calendar` (`DesktopCalendar` / `home-data.mjs` / `guided-data-views.mjs`): `today`, `tomorrow`,
 *   `week` = Monday–Sunday of the owner's current week, `month` = actual current calendar month,
 *   `last_month` = previous calendar month.
 * - `tasks` (`task-list.mjs`): optional `period` (`today` | `tomorrow`) mutually exclusive with
 *   `filter: 'overdue'` (due date strictly before owner-local today); omitted period targets all open tasks.
 * - `intent: 'view'` preserves omitted `period` on non-free topics without forcing an unsupported default;
 *   `intent: 'data'` (default) applies the topic's data default only when advertised by the snapshot.
 * - Note targets accept only server-side `period: 'yesterday'` (based on Vault Git commit timestamps)
 *   or `noteTitle`, never raw `notePath`.
 * - Calendar `filter: 'free'` accepts only `period: 'today' | 'tomorrow'` and optional server-only
 *   `durationMinutes` (integer 15..480, defaults to 15 when omitted); never accepts `availability` as input.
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

/**
 * Plain outgoing #2563 v2 `show-data` command without `commandId` (broker attaches `commandId`).
 * Non-free topics allow omitted `period` for `intent: 'view'` requests so view-only navigation never
 * forces an unadvertised default period. `calendar` with `filter: 'free'` always carries `period` and
 * server-populated `availability`.
 */
export type WindowsShowDataCommand =
  | {
    readonly operation: 'show-data';
    readonly topic: 'steps';
    readonly period?: WindowsShowDataStepsPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'sleep';
    readonly period?: WindowsShowDataTrendPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'training';
    readonly period?: WindowsShowDataTrendPeriod;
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
    readonly period?: WindowsShowDataCalendarPeriod;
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
    readonly period?: WindowsShowDataTrendPeriod;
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
  /** Optional Windows v2 snapshot or controlContext; when provided, only advertised capabilities and modifiers are actionable. */
  readonly snapshot?: WindowsShowDataSnapshotInput;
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
    details?: { readonly topic?: WindowsShowDataTopic; readonly candidateCount?: number; readonly cause?: unknown },
  ) {
    super(message, details?.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'WindowsShowDataError';
    this.code = code;
    if (details?.topic !== undefined) this.topic = details.topic;
    if (details?.candidateCount !== undefined) this.candidateCount = details.candidateCount;
  }
}

const MAX_MUSCLE_LENGTH = 64;
const MAX_NOTE_TITLE_LENGTH = 200;
const MAX_HEALTH_PAGES = 10;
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

const CONTROL_OR_SURROGATE_PATTERN = /[\p{Cc}\p{Cs}]/u;
const MARKDOWN_SUFFIX_PATTERN = /\.md$/iu;

function hasControlChar(value: string): boolean {
  return CONTROL_OR_SURROGATE_PATTERN.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates a resolved vault-relative note path via the shared `@jarvis/contracts` wire validator.
 */
export function isValidNotePath(value: unknown): value is string {
  return isWorkspaceNotePath(value);
}

/**
 * Validates a server-populated calendar free-slot availability payload via `@jarvis/contracts`.
 */
export function isValidCalendarAvailability(value: unknown): value is WindowsCalendarAvailability {
  return isWorkspaceCalendarAvailability(value);
}

/**
 * Validates an outgoing #2563 v2 `show-data` command (without `commandId` or `target`),
 * delegating wire validation to `@jarvis/contracts` (`isWorkspaceCommand`) and enforcing
 * resolver domain period/modifier rules.
 */
export function isValidWindowsShowDataCommand(value: unknown): value is WindowsShowDataCommand {
  if (!isPlainRecord(value) || value.operation !== 'show-data') return false;
  if (Object.hasOwn(value, 'commandId') || Object.hasOwn(value, 'target')) return false;
  if (!isWorkspaceCommand({ ...value, commandId: 'validate' })) return false;

  switch (value.topic) {
    case 'steps':
      return value.period === undefined || (typeof value.period === 'string' && STEPS_PERIODS.has(value.period));
    case 'sleep':
    case 'usage':
      return value.period === undefined || (typeof value.period === 'string' && TREND_PERIODS.has(value.period));
    case 'training':
      return (value.period === undefined || (typeof value.period === 'string' && TREND_PERIODS.has(value.period))) &&
        (value.muscle === undefined ||
          (typeof value.muscle === 'string' && workoutMuscleGroups.includes(value.muscle as WorkoutMuscleGroup)));
    case 'tasks': {
      const hasPeriod = value.period !== undefined;
      const hasFilter = value.filter !== undefined;
      if (hasPeriod && hasFilter) return false;
      if (hasPeriod && (typeof value.period !== 'string' || !TASK_PERIODS.has(value.period))) return false;
      return true;
    }
    case 'calendar':
      if (value.filter === 'free') return true;
      return value.period === undefined || (typeof value.period === 'string' && CALENDAR_PERIODS.has(value.period));
    case 'note':
      return true;
    default:
      return false;
  }
}

function extractShowDataCapabilities(
  snapshot: unknown,
  topic: WindowsShowDataTopic,
): readonly WorkspaceControlShowDataCapability[] {
  if (!isPlainRecord(snapshot)) {
    throw new WindowsShowDataError(
      'capability_unavailable',
      'Windows client must advertise a valid version 2 capability snapshot.',
      { topic },
    );
  }
  if (Object.hasOwn(snapshot, 'windows') || Object.hasOwn(snapshot, 'contextPanelOpen')) {
    if (
      !isWorkspaceSnapshot(snapshot) ||
      snapshot.controlContext === undefined ||
      snapshot.controlContext.version !== 2 ||
      !Array.isArray(snapshot.controlContext.showData)
    ) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        'Windows client must advertise a valid version 2 capability snapshot.',
        { topic },
      );
    }
    return snapshot.controlContext.showData;
  }
  if (
    Object.hasOwn(snapshot, 'revision') ||
    Object.hasOwn(snapshot, 'surface') ||
    Object.hasOwn(snapshot, 'targets') ||
    Object.hasOwn(snapshot, 'recent')
  ) {
    if (
      !isWorkspaceControlContext(snapshot) ||
      snapshot.version !== 2 ||
      !Array.isArray(snapshot.showData)
    ) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        'Windows client must advertise a valid version 2 capability snapshot.',
        { topic },
      );
    }
    return snapshot.showData;
  }
  const keys = Object.keys(snapshot);
  if (
    keys.length !== 2 ||
    snapshot.version !== 2 ||
    !Array.isArray(snapshot.showData) ||
    !isWorkspaceControlContext({
      version: 2,
      revision: 'v2',
      surface: 'home',
      targets: [],
      recent: [],
      showData: snapshot.showData,
    })
  ) {
    throw new WindowsShowDataError(
      'capability_unavailable',
      'Windows client must advertise a valid version 2 capability snapshot.',
      { topic },
    );
  }
  return snapshot.showData as readonly WorkspaceControlShowDataCapability[];
}

function assertSnapshotSupports(
  snapshot: unknown,
  target: {
    readonly topic: WindowsShowDataTopic;
    readonly period?: string;
    readonly filter?: string;
    readonly scope?: string;
    readonly muscle?: WorkoutMuscleGroup;
  },
): void {
  const capabilities = extractShowDataCapabilities(snapshot, target.topic);
  const matchedEntry = capabilities.find((entry) => entry.topic === target.topic);
  if (!matchedEntry) {
    throw new WindowsShowDataError(
      'capability_unavailable',
      `Windows client does not currently advertise the "${target.topic}" view.`,
      { topic: target.topic },
    );
  }
  if (target.period !== undefined) {
    if (
      matchedEntry.topic === 'note' ||
      !Array.isArray(matchedEntry.periods) ||
      !matchedEntry.periods.includes(target.period as WindowsShowDataPeriod)
    ) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        `Windows client does not support period "${target.period}" for "${target.topic}".`,
        { topic: target.topic },
      );
    }
  }
  if (target.filter !== undefined) {
    const filters = matchedEntry.topic === 'tasks' || matchedEntry.topic === 'calendar'
      ? matchedEntry.filters
      : undefined;
    if (!Array.isArray(filters) || !filters.includes(target.filter as never)) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        `Windows client does not support filter "${target.filter}" for "${target.topic}".`,
        { topic: target.topic },
      );
    }
  }
  if (target.scope !== undefined) {
    const scopes = matchedEntry.topic === 'tasks' ? matchedEntry.scopes : undefined;
    if (!Array.isArray(scopes) || !scopes.includes(target.scope as WindowsShowDataTaskScope)) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        `Windows client does not support scope "${target.scope}" for "${target.topic}".`,
        { topic: target.topic },
      );
    }
  }
  if (target.muscle !== undefined) {
    if (matchedEntry.topic !== 'training' || matchedEntry.muscle !== true) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        'Windows client does not support the requested muscle filter for training.',
        { topic: target.topic },
      );
    }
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
      assertSnapshotSupports(snapshot, {
        topic: command.topic,
        ...(command.period !== undefined ? { period: command.period } : {}),
      });
      return;
    case 'training':
      assertSnapshotSupports(snapshot, {
        topic: 'training',
        ...(command.period !== undefined ? { period: command.period } : {}),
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
        ...(command.period !== undefined ? { period: command.period } : {}),
        ...(command.filter ? { filter: command.filter } : {}),
      });
      return;
    case 'note':
      assertSnapshotSupports(snapshot, { topic: 'note' });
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
  | { readonly topic: 'steps'; readonly period?: WindowsShowDataStepsPeriod; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'sleep'; readonly period?: WindowsShowDataTrendPeriod; readonly intent: WindowsShowDataIntent }
  | {
    readonly topic: 'training';
    readonly period?: WindowsShowDataTrendPeriod;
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
    readonly period?: WindowsShowDataCalendarPeriod;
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
  | { readonly topic: 'usage'; readonly period?: WindowsShowDataTrendPeriod; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'note'; readonly period: 'yesterday'; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'note'; readonly noteTitle: string; readonly intent: WindowsShowDataIntent };

/** Validates and normalizes an untrusted `WindowsDataRequest` against #2563 v2 rules. */
export function validateWindowsDataRequest(input: unknown): WindowsDataRequest {
  const parsed = parseRequest(input);
  switch (parsed.topic) {
    case 'steps':
      return { topic: 'steps', ...(parsed.period !== undefined ? { period: parsed.period } : {}), intent: parsed.intent };
    case 'sleep':
      return { topic: 'sleep', ...(parsed.period !== undefined ? { period: parsed.period } : {}), intent: parsed.intent };
    case 'usage':
      return { topic: 'usage', ...(parsed.period !== undefined ? { period: parsed.period } : {}), intent: parsed.intent };
    case 'training':
      return {
        topic: 'training',
        ...(parsed.period !== undefined ? { period: parsed.period } : {}),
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
        ...(parsed.period !== undefined ? { period: parsed.period } : {}),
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
      if (input.period === undefined) {
        return { topic: 'steps', ...(intent === 'data' ? { period: 'today' as const } : {}), intent };
      }
      if (typeof input.period !== 'string' || !STEPS_PERIODS.has(input.period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "steps" must be today, week, or month.',
          { topic: 'steps' },
        );
      }
      return { topic: 'steps', period: input.period as WindowsShowDataStepsPeriod, intent };
    }
    case 'sleep':
    case 'usage': {
      assertAllowedKeys(input, ['topic', 'period', 'intent'], topic);
      const intent = parseIntent(input.intent, topic);
      // Both sleep (guided-health.mjs:257 rolling 30d) and usage default to 'month'.
      const defaultPeriod: WindowsShowDataTrendPeriod = 'month';
      if (input.period === undefined) {
        return { topic, ...(intent === 'data' ? { period: defaultPeriod } : {}), intent };
      }
      if (typeof input.period !== 'string' || !TREND_PERIODS.has(input.period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          `Period for "${topic}" must be week, month, or last_month.`,
          { topic },
        );
      }
      return { topic, period: input.period as WindowsShowDataTrendPeriod, intent };
    }
    case 'training': {
      assertAllowedKeys(input, ['topic', 'period', 'muscle', 'intent'], 'training');
      const intent = parseIntent(input.intent, 'training');
      const muscle = input.muscle === undefined ? undefined : parseCanonicalMuscle(input.muscle);
      if (input.period === undefined) {
        return {
          topic: 'training',
          ...(intent === 'data' ? { period: 'month' as const } : {}),
          ...(muscle ? { muscle } : {}),
          intent,
        };
      }
      if (typeof input.period !== 'string' || !TREND_PERIODS.has(input.period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "training" must be week, month, or last_month.',
          { topic: 'training' },
        );
      }
      return {
        topic: 'training',
        period: input.period as WindowsShowDataTrendPeriod,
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
      if (input.period === undefined) {
        return { topic: 'calendar', ...(intent === 'data' ? { period: 'today' as const } : {}), intent };
      }
      if (typeof input.period !== 'string' || !CALENDAR_PERIODS.has(input.period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "calendar" must be today, tomorrow, week, month, or last_month.',
          { topic: 'calendar' },
        );
      }
      return {
        topic: 'calendar',
        period: input.period as WindowsShowDataCalendarPeriod,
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
  if (
    !owner ||
    !user ||
    request.agentPrincipal ||
    request.nutritionExportPrincipal ||
    request.runnerPrincipal ||
    request.pcBridgePrincipal ||
    request.phoneEventGridPrincipal ||
    request.deployPrincipal ||
    request.healthConnectorPrincipal ||
    request.piMcpAccess ||
    request.jarvisPi === 'wake' ||
    user.objectId.toLowerCase() !== owner.toLowerCase()
  ) {
    throw new WindowsShowDataError(
      'unauthorized',
      'Only a verified signed-in owner turn may resolve Windows data.',
      topic ? { topic } : undefined,
    );
  }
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

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function preserveServiceMessage(error: Error, fallback: string): string {
  const normalized = error.message.replace(/[\r\n\t]+/gu, ' ').trim();
  if (!normalized || hasControlChars(normalized)) return fallback;
  return normalized.length <= 240 ? normalized : `${normalized.slice(0, 237)}...`;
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
      throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic, cause: error });
    }
    if (error instanceof AuthenticationDenied) {
      throw new WindowsShowDataError(
        'unauthorized',
        preserveServiceMessage(error, `${serviceLabel} access was denied.`),
        { topic, cause: error },
      );
    }
    if (error instanceof ToolRefusal) {
      throw new WindowsShowDataError(
        'invalid_request',
        preserveServiceMessage(error, `${serviceLabel} rejected the request.`),
        { topic, cause: error },
      );
    }
    if (error instanceof ToolFailure) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        preserveServiceMessage(error, `${serviceLabel} is currently unavailable.`),
        { topic, cause: error },
      );
    }
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} failed to return data.`, {
      topic,
      cause: error,
    });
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

function topicPeriodLabel(topic: Exclude<WindowsShowDataTopic, 'note'>, period: WindowsShowDataPeriod): string {
  if (topic === 'calendar') {
    switch (period) {
      case 'today': return 'today';
      case 'tomorrow': return 'tomorrow';
      case 'week': return 'this week';
      case 'month': return 'this month';
      case 'last_month': return 'last calendar month';
    }
  }
  if (topic === 'usage') {
    switch (period) {
      case 'week': return 'the past 7 days';
      case 'month': return 'month-to-date';
      case 'last_month': return 'last calendar month';
      case 'today': return 'today';
      case 'tomorrow': return 'tomorrow';
    }
  }
  switch (period) {
    case 'today': return 'today';
    case 'tomorrow': return 'tomorrow';
    case 'week': return 'the past 7 days';
    case 'month': return 'the past 30 days';
    case 'last_month': return 'last calendar month';
  }
}

function viewOnlyAnswer(parsed: Exclude<ValidatedRequest, { topic: 'note' }>): string {
  switch (parsed.topic) {
    case 'steps':
      return parsed.period
        ? `Opening steps view for ${topicPeriodLabel('steps', parsed.period)}.`
        : 'Opening steps view.';
    case 'sleep':
      return parsed.period
        ? `Opening sleep view for ${topicPeriodLabel('sleep', parsed.period)}.`
        : 'Opening sleep view.';
    case 'training': {
      const subject = parsed.muscle ? `${parsed.muscle} training` : 'training';
      return parsed.period
        ? `Opening ${subject} view for ${topicPeriodLabel('training', parsed.period)}.`
        : `Opening ${subject} view.`;
    }
    case 'tasks': {
      const parts: string[] = [];
      if (parsed.filter === 'overdue') parts.push('overdue');
      if (parsed.scope === 'work') parts.push('Work');
      else if (parsed.scope === 'personal') parts.push('Personal');
      const periodSuffix = parsed.period ? ` for ${topicPeriodLabel('tasks', parsed.period)}` : '';
      return parts.length > 0
        ? `Opening ${parts.join(' ')} tasks${periodSuffix}.`
        : `Opening tasks view${periodSuffix}.`;
    }
    case 'calendar':
      if (parsed.filter === 'free') {
        return `Opening personal calendar free periods for ${topicPeriodLabel('calendar', parsed.period)}.`;
      }
      return parsed.period
        ? `Opening calendar view for ${topicPeriodLabel('calendar', parsed.period)}.`
        : 'Opening calendar view.';
    case 'usage':
      return parsed.period
        ? `Opening usage costs view for ${topicPeriodLabel('usage', parsed.period)}.`
        : 'Opening usage costs view.';
  }
}

function canonicalCursorKey(cursor: Record<string, unknown>): string {
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (isPlainRecord(value)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        sorted[key] = canonicalize(value[key]);
      }
      return sorted;
    }
    return value;
  };
  return JSON.stringify(canonicalize(cursor));
}

async function queryAllHealthPages(
  tool: JarvisTool,
  baseInput: Record<string, unknown>,
  request: FastifyRequest,
  signal: AbortSignal,
  topic: WindowsShowDataTopic,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  const seenCursors = new Set<string>();
  let cursor: Record<string, unknown> | undefined = undefined;

  for (let page = 0; page < MAX_HEALTH_PAGES; page += 1) {
    assertNotAborted(signal, topic);
    const raw = await invokeTool(
      tool,
      { ...baseInput, limit: 100, ...(cursor !== undefined ? { cursor } : {}) },
      request,
      signal,
      topic,
      'Health service',
    );
    if (
      !isPlainRecord(raw) ||
      !Array.isArray(raw.items) ||
      (raw.status !== 'available' && raw.status !== 'empty' && raw.status !== 'partial') ||
      !isPlainRecord(raw.coverage) ||
      typeof raw.coverage.hasMore !== 'boolean'
    ) {
      throw new WindowsShowDataError('upstream_unavailable', 'Health service returned an invalid payload.', { topic });
    }
    if (raw.coverage.detailMetricsTruncated === true) {
      throw new WindowsShowDataError('upstream_unavailable', 'Health service returned truncated detail metrics.', { topic });
    }
    for (const item of raw.items) {
      if (isPlainRecord(item)) items.push(item);
    }

    const hasMore = raw.coverage.hasMore;
    const rawNext = raw.coverage.next;
    if (rawNext !== null && rawNext !== undefined && !isPlainRecord(rawNext)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Health service returned an invalid pagination cursor.', { topic });
    }
    const nextCursor = rawNext ?? null;

    if ((hasMore || raw.status === 'partial') && nextCursor === null) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Health service returned partial coverage without a continuation cursor.',
        { topic },
      );
    }
    if (!hasMore && nextCursor !== null) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Health service returned an inconsistent pagination cursor.',
        { topic },
      );
    }
    if (!hasMore) {
      return items;
    }

    const key = canonicalCursorKey(nextCursor!);
    if (seenCursors.has(key)) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Health service pagination repeated a cursor.',
        { topic },
      );
    }
    seenCursors.add(key);
    cursor = nextCursor!;
  }

  throw new WindowsShowDataError(
    'upstream_unavailable',
    'Health query exceeded the page limit; full coverage is unavailable.',
    { topic },
  );
}

async function resolveSteps(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'steps' }>,
  todayKey: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'health_query', 'steps', 'Health query service');
  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'steps',
    ...(parsed.period !== undefined ? { period: parsed.period } : {}),
  };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const period = parsed.period ?? 'today';
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, period);
  const items = await queryAllHealthPages(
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

  // Days whose rows are stored but cannot be read as a day total; they are unknown, not missing.
  const unknownDays = new Set(items
    .filter((row) => row.dailyTotal === 'unknown')
    .map((row) => (typeof row.metric_date === 'string' ? row.metric_date.slice(0, 10) : ''))
    .filter((date) => isValidDateKey(date) && date >= startDate && date <= endDate));

  if (period === 'today') {
    const todayRows = observations.filter((row) => row.date === todayKey);
    const latest = todayRows.at(-1);
    if (!latest || latest.value === null) {
      return { command, answer: unknownDays.has(todayKey)
        ? `Today's step total (${todayKey}) is unknown: the retained Apple Health upload is incomplete.`
        : `No retained Apple Health step records for today (${todayKey}) yet.` };
    }
    return { command, answer: `Today (${todayKey}): ${formatInteger(latest.value)} steps in retained Apple Health records.` };
  }

  const label = topicPeriodLabel('steps', period);
  const leftOut = unknownDays.size
    ? ` ${unknownDays.size} day${unknownDays.size === 1 ? ' has' : 's have'} an incomplete upload and an unknown total.`
    : '';
  if (observations.length === 0) {
    return { command, answer: `No ${unknownDays.size ? 'complete' : 'retained'} Apple Health step records found for ${label} (${startDate} to ${endDate}).${leftOut}` };
  }
  const total = observations.reduce((sum, row) => sum + row.value!, 0);
  const avg = total / observations.length;
  const latest = observations.at(-1)!;
  return {
    command,
    answer: `Steps over ${label} (${startDate} to ${endDate}, retained Apple Health records): ${formatInteger(total)} total across ${observations.length} day${observations.length === 1 ? '' : 's'} (avg ${formatInteger(avg)}/day, latest ${latest.date}: ${formatInteger(latest.value!)}).${leftOut}`,
  };
}

async function resolveSleep(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'sleep' }>,
  todayKey: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'health_query', 'sleep', 'Health query service');
  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'sleep',
    ...(parsed.period !== undefined ? { period: parsed.period } : {}),
  };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const period = parsed.period ?? 'month';
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, period);
  const items = await queryAllHealthPages(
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

  const label = topicPeriodLabel('sleep', period);
  if (nights.length === 0) {
    return { command, answer: `No retained Apple Health sleep records found for ${label} (${startDate} to ${endDate}).` };
  }
  if (nights.length === 1) {
    const only = nights[0]!;
    return { command, answer: `Retained Apple Health sleep on ${only.date} (${label}): ${formatHours(only.hours)}.` };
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
  return {
    command,
    answer: `Sleep trend over ${label} (${startDate} to ${endDate}, ${nights.length} retained Apple Health nights): average ${formatHours(avg)}, range ${formatHours(min)}–${formatHours(max)}, latest ${latest.date} ${formatHours(latest.hours)}, ${trendLabel}.`,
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
    ...(parsed.period !== undefined ? { period: parsed.period } : {}),
    ...(parsed.muscle ? { muscle: parsed.muscle } : {}),
  };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const period = parsed.period ?? 'month';
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, period);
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
  const activeEntries: { day: string; muscleGroups: string[]; durationMinutes: number | null; category: 'gym' | 'run' | null }[] = [];
  for (const item of raw.items) {
    if (!isPlainRecord(item)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Training sessions service returned a malformed session entry.', { topic: 'training' });
    }
    if (item.deletedAt !== null && item.deletedAt !== undefined) continue;
    if (typeof item.startedAt !== 'string') {
      throw new WindowsShowDataError('upstream_unavailable', 'Training sessions service returned a session without startedAt.', { topic: 'training' });
    }
    const parsedMs = Date.parse(item.startedAt);
    if (!Number.isFinite(parsedMs)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Training sessions service returned an invalid startedAt timestamp.', { topic: 'training' });
    }
    const day = localDateKey(new Date(parsedMs), timeZone);
    const muscleGroups = Array.isArray(item.muscleGroups)
      ? item.muscleGroups.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const durationMinutes = typeof item.durationMinutes === 'number' && Number.isFinite(item.durationMinutes)
      ? item.durationMinutes
      : null;
    const category = classifyManualWorkout({
      sessionType: item.sessionType,
      muscleGroups: Array.isArray(item.muscleGroups) ? item.muscleGroups : undefined,
      title: item.title,
    });
    activeEntries.push({ day, muscleGroups, durationMinutes, category });
  }

  const oldestDay = activeEntries.reduce<string | null>(
    (oldest, entry) => (oldest === null || entry.day < oldest ? entry.day : oldest),
    null,
  );
  // Bounded/truncated history cannot prove there were no workouts when it stopped before or inside the period.
  if (limited && activeEntries.length === 0) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Training history was truncated before returning sessions; cannot verify whether workouts occurred.',
      { topic: 'training' },
    );
  }
  if (limited && oldestDay !== null && oldestDay > endDate) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Training history limit was reached before the requested period.',
      { topic: 'training' },
    );
  }
  const matching = activeEntries
    .filter((entry) =>
      entry.category !== null &&
      entry.day >= startDate &&
      entry.day <= endDate &&
      (!parsed.muscle || entry.muscleGroups.includes(parsed.muscle)))
    .sort((left, right) => left.day.localeCompare(right.day));

  const mayBeTruncated = limited && (oldestDay === null || oldestDay >= startDate);
  if (matching.length === 0 && mayBeTruncated) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Training history limit was reached inside the requested period; cannot prove no training was logged.',
      { topic: 'training' },
    );
  }

  const label = topicPeriodLabel('training', period);
  const periodLabel = period === 'last_month'
    ? `${label} (${previousCalendarMonth(todayKey).monthKey})`
    : `${label} (${startDate} to ${endDate})`;
  const scopeCaveat = ' Muscle logs are not workouts; Apple Health workouts are not included.';

  if (matching.length === 0) {
    return {
      command,
      answer: `No ${parsed.muscle ? `${parsed.muscle} muscle training` : 'muscle training or manual runs'} logged for ${periodLabel}.${scopeCaveat}`,
    };
  }
  // A muscle counts once per training day, however many logs or sets that day holds.
  const muscleDays = [...new Set(matching.filter((entry) => parsed.muscle || entry.category === 'gym').map((entry) => entry.day))];
  const runs = parsed.muscle ? [] : matching.filter((entry) => entry.category === 'run');
  const atLeast = mayBeTruncated ? 'At least ' : '';
  const parts: string[] = [];
  if (muscleDays.length) {
    const dates = muscleDays.length <= 5 ? muscleDays.join(', ') : `latest ${muscleDays.at(-1)!}`;
    parts.push(`${parsed.muscle ?? 'Muscle training'} ${parsed.muscle ? 'trained' : 'logged'} on ${atLeast ? 'at least ' : ''}${muscleDays.length} day${muscleDays.length === 1 ? '' : 's'} in ${periodLabel} (${dates})`);
  }
  if (runs.length) {
    const minutes = runs.reduce((sum, entry) => sum + (entry.durationMinutes ?? 0), 0);
    const timed = runs.filter((entry) => entry.durationMinutes !== null).length;
    const duration = minutes <= 0 ? '' : timed === runs.length ? `, total ${minutes} min` : `, ${minutes} min across ${timed} timed`;
    parts.push(`${atLeast}${runs.length} manual run${runs.length === 1 ? '' : 's'}${muscleDays.length ? '' : ` in ${periodLabel}`}${duration}`);
  }
  const truncationNote = mayBeTruncated ? ' (older entries in this period may be omitted by history limit)' : '';
  return {
    command,
    answer: `${parts.join('; ')}${truncationNote}.${scopeCaveat}`,
  };
}

interface NormalizedTask {
  readonly text: string;
  readonly scope: 'work' | 'personal' | null;
  readonly done: boolean;
  readonly dueDate: string | null;
}

/**
 * Matches Windows `useLibrary.ts` (`due: t.dueDate || ""`) and `task-list.mjs` (`groupOf`/`matchesDay`):
 * classify and preview solely by the saved YYYY-MM-DD `dueDate`, never overriding across time zones
 * with `dueAt` or inventing a date match when `dueDate` is absent or invalid.
 */
function taskDueDateKey(task: NormalizedTask): string | null {
  if (task.done) return null;
  return task.dueDate !== null && isValidDateKey(task.dueDate) ? task.dueDate : null;
}

function isTaskOverdue(task: NormalizedTask, todayKey: string): boolean {
  const dueKey = taskDueDateKey(task);
  return dueKey !== null && dueKey < todayKey;
}

function isTaskDueOnDate(task: NormalizedTask, targetDateKey: string): boolean {
  const dueKey = taskDueDateKey(task);
  return dueKey !== null && dueKey === targetDateKey;
}

async function resolveTasks(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'tasks' }>,
  todayKey: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const hasOwnerRoute = Boolean(
    typeof request.server?.hasRoute === 'function' &&
    request.server.hasRoute({ method: 'GET', url: '/vault/tasks' }),
  );
  if (!hasOwnerRoute) {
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
  const raw = await injectOwnerJsonGet(request, '/vault/tasks?state=open', signal, 'tasks', 'Vault tasks service');
  if (!isPlainRecord(raw) || !Array.isArray(raw.items)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Vault tasks service returned an invalid payload.', { topic: 'tasks' });
  }
  if (raw.truncated === true) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Vault tasks list was truncated; cannot report complete task results.',
      { topic: 'tasks' },
    );
  }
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
    ? scoped.filter((task) => isTaskOverdue(task, todayKey))
    : targetDueKey !== null
      ? scoped.filter((task) => isTaskDueOnDate(task, targetDueKey))
      : scoped;

  const descriptorParts: string[] = [];
  if (parsed.filter === 'overdue') descriptorParts.push('overdue');
  else descriptorParts.push('open');
  if (parsed.scope === 'work') descriptorParts.push('Work');
  else if (parsed.scope === 'personal') descriptorParts.push('Personal');
  const descriptor = descriptorParts.join(' ');
  const periodSuffix = parsed.period && targetDueKey
    ? ` due ${topicPeriodLabel('tasks', parsed.period)} (${targetDueKey})`
    : '';

  if (matched.length === 0) {
    return { command, answer: `No ${descriptor} Vault tasks${periodSuffix} found.` };
  }
  const preview = matched.slice(0, 5).map((task) => {
    const dueKey = taskDueDateKey(task);
    return dueKey ? `${task.text} (due ${dueKey})` : task.text;
  });
  const moreNote = matched.length > 5 ? ` and ${matched.length - 5} more` : '';
  return {
    command,
    answer: `${matched.length} ${descriptor} Vault task${matched.length === 1 ? '' : 's'}${periodSuffix}: ${preview.join('; ')}${moreNote}.`,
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
    if (raw.truncated === true || raw.partial === true || raw.complete === false) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot data was incomplete.', { topic: 'calendar' });
    }
    if (raw.durationMinutes !== undefined && raw.durationMinutes !== minimumMinutes) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an unexpected minimum duration.', { topic: 'calendar' });
    }
    if (raw.slots.length > MAX_AVAILABILITY_SLOTS) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service exceeded maximum slot limit.', { topic: 'calendar' });
    }
    if (typeof raw.timeZone !== 'string' || !raw.timeZone.trim()) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service did not return a valid time zone.', { topic: 'calendar' });
    }
    let slotTz: string;
    try {
      slotTz = assertValidTimeZone(raw.timeZone.trim());
    } catch {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an invalid time zone.', { topic: 'calendar' });
    }
    if (slotTz !== timeZone) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        `Calendar free-slot time zone (${slotTz}) does not match owner time zone (${timeZone}).`,
        { topic: 'calendar' },
      );
    }
    const returnedStart = typeof raw.start === 'string'
      ? raw.start
      : typeof raw.startDateTime === 'string'
        ? raw.startDateTime
        : undefined;
    const returnedEnd = typeof raw.end === 'string'
      ? raw.end
      : typeof raw.endDateTime === 'string'
        ? raw.endDateTime
        : undefined;
    if (
      (returnedStart !== undefined && Date.parse(returnedStart) !== windowStart.getTime()) ||
      (returnedEnd !== undefined && Date.parse(returnedEnd) !== windowEnd.getTime())
    ) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Calendar free-slot service returned a range that does not match the requested owner day.',
        { topic: 'calendar' },
      );
    }

    const slots: WindowsCalendarAvailabilitySlot[] = [];
    for (const rawSlot of raw.slots) {
      if (!isPlainRecord(rawSlot) || typeof rawSlot.start !== 'string' || typeof rawSlot.end !== 'string') {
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
    const periodLabel = `${topicPeriodLabel('calendar', parsed.period)} (${startDate})`;
    const durationLabel = parsed.explicitDuration
      ? `at least ${minimumMinutes} minutes`
      : `at least ${minimumMinutes} minutes (default)`;
    if (slots.length === 0) {
      return {
        command,
        answer: `No free periods of ${durationLabel} in your personal calendar ${periodLabel} (${slotTz}). Work calendar is not included.`,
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
      answer: `Personal calendar free periods of ${durationLabel} ${periodLabel} (${slotTz}): ${formatted.join(', ')}. Work calendar is not included.`,
    };
  }

  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'calendar',
    ...(parsed.period !== undefined ? { period: parsed.period } : {}),
  };
  const tool = getRequiredTool(request, 'calendar_list_events', 'calendar', 'Calendar events service');
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const period = parsed.period ?? 'today';
  const { startDate, endDate } = resolveCalendarDateRange(todayKey, period);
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
  if (raw.partial === true || raw.complete === false) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Personal calendar coverage was incomplete.',
      { topic: 'calendar' },
    );
  }
  if (raw.timeZone !== undefined) {
    if (typeof raw.timeZone !== 'string' || !raw.timeZone.trim()) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar events service returned an invalid time zone.', { topic: 'calendar' });
    }
    let eventTz: string;
    try {
      eventTz = assertValidTimeZone(raw.timeZone.trim());
    } catch {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar events service returned an invalid time zone.', { topic: 'calendar' });
    }
    if (eventTz !== timeZone) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        `Calendar events time zone (${eventTz}) does not match owner time zone (${timeZone}).`,
        { topic: 'calendar' },
      );
    }
  }
  const events = raw.events.filter(isPlainRecord);
  const truncated = raw.truncated === true;
  if (truncated && events.length === 0) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Personal calendar events response was truncated before returning events.',
      { topic: 'calendar' },
    );
  }
  const label = topicPeriodLabel('calendar', period);
  const periodLabel = startDate === endDate
    ? `${label} (${startDate})`
    : `${label} (${startDate} to ${endDate})`;
  if (events.length === 0) {
    return {
      command,
      answer: `No personal calendar events scheduled for ${periodLabel}. Work calendar is not included.`,
    };
  }
  const summary = events.slice(0, 5).map((event) => {
    const title = typeof event.subject === 'string' && event.subject.trim()
      ? event.subject.trim()
      : 'Untitled event';
    const when = typeof event.startLocal === 'string'
      ? event.startLocal
      : typeof event.start === 'string'
        ? event.start
        : '';
    return when ? `${when} ${title}` : title;
  });
  const more = events.length > 5 ? ` and ${events.length - 5} more` : '';
  const countPrefix = truncated ? `At least ${events.length}` : `${events.length}`;
  const truncatedNote = truncated ? ' (list truncated)' : '';
  return {
    command,
    answer: `${countPrefix} personal calendar event${events.length === 1 ? '' : 's'} for ${periodLabel}: ${summary.join('; ')}${more}${truncatedNote}. Work calendar is not included.`,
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

function extractUtcDatePart(iso: unknown): string | null {
  if (typeof iso !== 'string') return null;
  const datePart = iso.slice(0, 10);
  return isValidDateKey(datePart) ? datePart : null;
}

function extractUtcEndDatePart(
  iso: unknown,
  fromIso: unknown,
  modelPeriod: '7d' | 'current_month' | 'last_month',
): string | null {
  if (typeof iso !== 'string') return null;
  const toMs = Date.parse(iso);
  if (!Number.isFinite(toMs)) return extractUtcDatePart(iso);
  // get_usage returns an exclusive UTC midnight upper bound for last_month (e.g. April 1 00:00Z for March).
  if (modelPeriod === 'last_month') {
    const fromMs = typeof fromIso === 'string' ? Date.parse(fromIso) : NaN;
    if (toMs % 86_400_000 === 0 && (!Number.isFinite(fromMs) || toMs > fromMs)) {
      return extractUtcDatePart(new Date(toMs - 1).toISOString());
    }
  }
  return extractUtcDatePart(iso);
}

function parseNonNegativeWholeBigInt(value: unknown): bigint | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/u.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

function summarizeUnpricedToolCalls(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  let totalCalls = 0n;
  for (const item of raw) {
    const count = isPlainRecord(item) ? parseNonNegativeWholeBigInt(item.count) : null;
    if (count === null) {
      return `${raw.length} unpriced tool group${raw.length === 1 ? '' : 's'} (cost unverified)`;
    }
    totalCalls += count;
  }
  if (totalCalls === 0n) return null;
  return `${totalCalls.toString()} unpriced tool call${totalCalls === 1n ? '' : 's'} (cost unverified)`;
}

async function resolveUsage(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'usage' }>,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const usageTool = request.server?.jarvisTools?.get('get_usage');
  const billing = request.server?.usageBilling ?? null;
  if (!usageTool && !billing) {
    throw new WindowsShowDataError('capability_unavailable', 'Usage cost service is unavailable.', { topic: 'usage' });
  }
  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'usage',
    ...(parsed.period !== undefined ? { period: parsed.period } : {}),
  };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  // Enforce verified signed-in owner before reading owner-only Azure billing.
  assertOwnerAuthorized(request, 'usage');
  assertNotAborted(signal, 'usage');

  const period = parsed.period ?? 'month';
  const { modelPeriod, azurePeriod } = mapUsagePeriod(period);
  const modelRaw = usageTool
    ? await invokeTool(usageTool, { period: modelPeriod }, request, signal, 'usage', 'Usage service')
    : undefined;
  assertNotAborted(signal, 'usage');

  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  const azureRaw = billing
    ? await raceWithSignal(billing.azure(azurePeriod, 'service'), boundedSignal, signal, 'usage').catch((error) => {
      if (error instanceof WindowsShowDataError) throw error;
      if (signal.aborted) {
        throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic: 'usage', cause: error });
      }
      throw new WindowsShowDataError('upstream_unavailable', 'Azure billing service is currently unavailable.', {
        topic: 'usage',
        cause: error,
      });
    })
    : undefined;
  assertNotAborted(signal, 'usage');

  const segments: string[] = [];
  let modelUtcRange: { readonly from: string; readonly to: string } | null = null;
  let azureLocalRange: { readonly from: string; readonly to: string; readonly timeZone: string } | null = null;

  if (modelRaw !== undefined) {
    if (!isPlainRecord(modelRaw) || !isPlainRecord(modelRaw.total)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Usage service returned an invalid payload.', { topic: 'usage' });
    }
    if (modelRaw.truncated === true) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'AI usage history was truncated; full spend total is unavailable.',
        { topic: 'usage' },
      );
    }
    const dkk = typeof modelRaw.total.dkk === 'number' && Number.isFinite(modelRaw.total.dkk) ? modelRaw.total.dkk : null;
    const usd = typeof modelRaw.total.usd === 'number' && Number.isFinite(modelRaw.total.usd) ? modelRaw.total.usd : null;
    if (dkk === null || usd === null) {
      throw new WindowsShowDataError('upstream_unavailable', 'Usage service returned incomplete totals.', { topic: 'usage' });
    }
    const fromDate = extractUtcDatePart(modelRaw.from);
    const toDate = extractUtcEndDatePart(modelRaw.to, modelRaw.from, modelPeriod);
    if (fromDate && toDate) {
      modelUtcRange = { from: fromDate, to: toDate };
    }
    const notes: string[] = [];
    const costStatus = modelRaw.total.costStatus;
    if (costStatus === 'unverified') {
      notes.push('unverified pricing');
    } else if (costStatus === 'estimated') {
      notes.push('estimated pricing');
    }
    if (typeof modelRaw.total.estimatedEntries === 'number' && modelRaw.total.estimatedEntries > 0) {
      notes.push(`${modelRaw.total.estimatedEntries} estimated entr${modelRaw.total.estimatedEntries === 1 ? 'y' : 'ies'}`);
    }
    if (typeof modelRaw.total.unverifiedEntries === 'number' && modelRaw.total.unverifiedEntries > 0) {
      notes.push(`${modelRaw.total.unverifiedEntries} unverified entr${modelRaw.total.unverifiedEntries === 1 ? 'y' : 'ies'}`);
    }
    const unpricedSummary = summarizeUnpricedToolCalls(modelRaw.unpricedToolCalls);
    if (unpricedSummary) {
      notes.push(unpricedSummary);
    }
    const rangeLabel = modelUtcRange ? ` (UTC ${modelUtcRange.from} to ${modelUtcRange.to})` : ' (UTC)';
    const noteSuffix = notes.length > 0 ? ` [${notes.join('; ')}]` : '';
    segments.push(`AI usage${rangeLabel}: ${formatMoney(dkk, 'DKK')} (${formatMoney(usd, 'USD')})${noteSuffix}`);
  }

  if (azureRaw !== undefined) {
    const bill = azureRaw.bill;
    const azureTz = typeof azureRaw.timeZone === 'string' && azureRaw.timeZone.trim()
      ? azureRaw.timeZone.trim()
      : DEFAULT_OWNER_TIME_ZONE;
    if (bill.status === 'ok') {
      if (isValidDateKey(bill.from) && isValidDateKey(bill.to)) {
        azureLocalRange = { from: bill.from, to: bill.to, timeZone: azureTz };
      }
      const azureRangeLabel = azureLocalRange
        ? ` (${azureLocalRange.timeZone} ${azureLocalRange.from} to ${azureLocalRange.to})`
        : ` (${azureTz})`;
      const currency = typeof bill.currency === 'string' && bill.currency.trim() ? bill.currency.trim() : null;
      const staleNote = bill.stale ? ' (cached)' : '';
      const throughNote = bill.billedThrough ? `, billed through ${bill.billedThrough}` : '';
      const amountLabel = currency
        ? formatMoney(bill.total, currency)
        : bill.total === 0
          ? 'no billed cost recorded (currency unspecified)'
          : `${(Math.round(bill.total * 100) / 100).toFixed(2)} (currency unspecified)`;
      segments.push(`Azure bill${azureRangeLabel}: ${amountLabel}${throughNote}${staleNote}`);
    } else if (bill.status === 'unavailable') {
      if (modelRaw === undefined) {
        throw new WindowsShowDataError('upstream_unavailable', 'Azure billing data is currently unavailable.', { topic: 'usage' });
      }
      segments.push(`Azure bill (${azureTz}): currently unavailable`);
    } else if (bill.status === 'not_connected' && modelRaw === undefined) {
      throw new WindowsShowDataError('capability_unavailable', 'Usage billing is not connected.', { topic: 'usage' });
    }
  }

  if (segments.length === 0) {
    throw new WindowsShowDataError('capability_unavailable', 'Usage cost service is unavailable.', { topic: 'usage' });
  }
  const rangeMismatchNote = modelUtcRange && azureLocalRange &&
    (modelUtcRange.from !== azureLocalRange.from || modelUtcRange.to !== azureLocalRange.to)
    ? ` Ranges differ between UTC AI usage and ${azureLocalRange.timeZone} Azure billing, so totals are reported separately and not combined.`
    : modelUtcRange && azureLocalRange
      ? ` Reported separately in UTC and ${azureLocalRange.timeZone} (not combined).`
      : '';
  return {
    command,
    answer: `Usage costs (${topicPeriodLabel('usage', period)}): ${segments.join('; ')}.${rangeMismatchNote}`,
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
    const history = request.server?.vaultNoteHistory;
    if (!history) {
      throw new WindowsShowDataError(
        'capability_unavailable',
        'Vault note commit history service is unavailable.',
        { topic: 'note' },
      );
    }
    const yesterdayKey = shiftDateKey(todayKey, -1);
    const startUtc = localDayStart(yesterdayKey, timeZone);
    const endUtcExclusive = localDayStart(todayKey, timeZone);
    const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);

    let historyResult;
    try {
      historyResult = await raceWithSignal(
        history.editedNotesInRange(request, startUtc, endUtcExclusive, boundedSignal),
        boundedSignal,
        signal,
        'note',
      );
    } catch (error) {
      if (error instanceof WindowsShowDataError) throw error;
      if (signal.aborted) {
        throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic: 'note', cause: error });
      }
      if (error instanceof VaultHistoryAuthorizationError || error instanceof AuthenticationDenied) {
        throw new WindowsShowDataError(
          'unauthorized',
          'Vault note history access was denied.',
          { topic: 'note', cause: error },
        );
      }
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Vault note commit history is temporarily unavailable.',
        { topic: 'note', cause: error },
      );
    }
    assertNotAborted(signal, 'note');

    if (!historyResult || historyResult.complete !== true || !Array.isArray(historyResult.notes)) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Vault commit history was incomplete; could not determine a unique note edited yesterday.',
        { topic: 'note' },
      );
    }
    if (historyResult.notes.length === 0) {
      throw new WindowsShowDataError(
        'not_found',
        `No note edit was recorded in Vault Git commit history for yesterday (${yesterdayKey}, based on Git commit timestamps).`,
        { topic: 'note' },
      );
    }
    if (historyResult.notes.length > 1) {
      throw new WindowsShowDataError(
        'ambiguous',
        `Multiple notes (${historyResult.notes.length}) were recorded as edited yesterday (${yesterdayKey}, based on Git commit timestamps); specify which note to open.`,
        { topic: 'note', candidateCount: historyResult.notes.length },
      );
    }
    const chosen = historyResult.notes[0]!;
    if (!isValidNotePath(chosen.path)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Resolved note path failed safety validation.', { topic: 'note' });
    }
    return {
      command: { operation: 'show-data', topic: 'note', notePath: chosen.path },
      answer: `Opening the note recorded as edited yesterday (${yesterdayKey}, based on Git commit timestamps): ${chosen.title}.`,
    };
  }

  const normalizedTarget = parsed.noteTitle.normalize('NFC').trim().toLowerCase();
  const candidates: IndexedNoteSummary[] = [];
  const seenPaths = new Set<string>();
  let offset = 0;
  let completedScan = false;

  for (let page = 0; page < MAX_NOTE_TITLE_PAGES; page += 1) {
    assertNotAborted(signal, 'note');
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
    if (!hasMore) {
      completedScan = true;
      break;
    }
    if (notes.length === 0) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Vault notes index returned an empty page while reporting more results.',
        { topic: 'note' },
      );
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
        assertSnapshotSupports(options.snapshot, {
          topic: parsed.topic,
          ...(parsed.period !== undefined ? { period: parsed.period } : {}),
        });
        break;
      case 'training':
        assertSnapshotSupports(options.snapshot, {
          topic: 'training',
          ...(parsed.period !== undefined ? { period: parsed.period } : {}),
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
          ...(parsed.period !== undefined ? { period: parsed.period } : {}),
          ...(parsed.filter ? { filter: parsed.filter } : {}),
        });
        break;
      case 'note':
        assertSnapshotSupports(options.snapshot, { topic: 'note' });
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
      return resolveTasks(request, parsed, todayKey, signal);
    case 'calendar':
      return resolveCalendar(request, parsed, todayKey, timeZone, signal);
    case 'usage':
      return resolveUsage(request, parsed, signal);
    case 'note':
      return resolveNote(request, parsed, todayKey, timeZone, signal);
  }
}
