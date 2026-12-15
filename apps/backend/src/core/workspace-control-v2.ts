import { createHash, randomUUID } from 'node:crypto';
import {
  isWorkspaceCalendarAvailability,
  isWorkspaceCommand,
  isWorkspaceControlText,
  isWorkspaceNotePath,
  workspaceControlActions,
  workspaceControlExtendedActions,
  workspaceControlV1Actions,
  workspaceShowDataCalendarFreePeriods,
  workspaceShowDataFilters,
  workspaceShowDataScopes,
  workspaceShowDataTopicPeriods,
  workspaceShowDataTopics,
  type WorkspaceCalendarAvailability,
  type WorkspaceCommand,
  type WorkspaceControlAction,
  type WorkspaceControlContext,
  type WorkspaceControlShowDataCapability,
  type WorkspaceShowDataCalendarFreePeriod,
  type WorkspaceShowDataCalendarPeriod,
  type WorkspaceShowDataFilter,
  type WorkspaceShowDataPeriod,
  type WorkspaceShowDataScope,
  type WorkspaceShowDataStepsPeriod,
  type WorkspaceShowDataTaskPeriod,
  type WorkspaceShowDataTopic,
  type WorkspaceShowDataTrendPeriod,
  type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { isWindowsClientId, type WindowsSurface, type WindowsTurnOrigin } from './windows-origin.js';

const commandIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const controlTokenPattern = /^[A-Za-z0-9_-]{1,64}$/u;
const trainingMuscleMaxLength = 64;

const trustedNotePathBrand = Symbol('jarvis.trustedWindowsNotePath');
const trustedAvailabilityBrand = Symbol('jarvis.trustedCalendarAvailability');
const trustedNotePaths = new WeakSet<TrustedWindowsNotePath>();
const trustedAvailabilities = new WeakSet<TrustedCalendarAvailability>();

const extendedActionSet: ReadonlySet<string> = new Set(workspaceControlExtendedActions);
const v1ActionSet: ReadonlySet<string> = new Set(workspaceControlV1Actions);
const allActionSet: ReadonlySet<string> = new Set(workspaceControlActions);
const topicSet: ReadonlySet<string> = new Set(workspaceShowDataTopics);
const freePeriodSet: ReadonlySet<string> = new Set(workspaceShowDataCalendarFreePeriods);
const scopeSet: ReadonlySet<string> = new Set(workspaceShowDataScopes);
const filterSet: ReadonlySet<string> = new Set(workspaceShowDataFilters);

const controlBaseKeys = new Set(['commandId', 'revision', 'ref', 'action', 'target']);
const controlAppendKeys = new Set([...controlBaseKeys, 'text']);
const controlReplaceKeys = new Set([...controlBaseKeys, 'match', 'text', 'expectedSelection', 'expectedSelectionViewId']);
const controlMoveKeys = new Set([...controlBaseKeys, 'relativeRef']);

/**
 * Default snapshot freshness bound aligned with the Windows SSE stream lifetime (30 minutes in
 * `owner-service.mjs`; `useWorkspaceDisplay.ts` publishes on ready and state changes with no periodic timer).
 */
export const DEFAULT_WINDOWS_CONTROL_V2_MAX_SNAPSHOT_AGE_MS = 30 * 60_000;
/** Default bound on how long a single turn's v2 binding remains valid across async reads/lookups before dispatch. */
export const DEFAULT_WINDOWS_CONTROL_V2_MAX_BINDING_AGE_MS = 60_000;

export type WorkspaceControlContextV2 = WorkspaceControlContext & { readonly version: 2 };
type WorkspaceControlTargetEntry = WorkspaceControlContext['targets'][number];

export interface WindowsControlV2SnapshotSelection {
  readonly text: string;
  readonly viewId?: string;
}

export interface WindowsControlV2ConnectionView {
  readonly sessionId: string;
  readonly browser: boolean;
  readonly windowsClientId?: string;
  readonly snapshot?: WorkspaceSnapshot;
  readonly snapshotAt?: number;
  readonly snapshotUpdatedAtMs?: number;
}

export interface WindowsControlV2Binding {
  readonly ownerId: string;
  readonly clientId: string;
  readonly originSurface: WindowsSurface;
  readonly originTabId?: string;
  readonly originGrant?: string;
  readonly sessionId: string;
  readonly revision: string;
  readonly snapshotAt: number;
  readonly snapshotUpdatedAtMs: number;
  readonly boundAtMs: number;
  readonly maxBindingAgeMs: number;
  readonly maxSnapshotAgeMs: number;
  readonly surface: string;
  /** Real active-window selection captured at bind time (never `window.content`); used to detect same-revision drift on `replace`. */
  readonly snapshotSelection?: Readonly<WindowsControlV2SnapshotSelection>;
  /** Deep-frozen snapshot copy treated as model-untrusted screen text; labels are never instructions. */
  readonly controlContext: Readonly<WorkspaceControlContextV2>;
}

export interface WindowsControlV2BindOptions {
  readonly expectedSessionId?: string;
  readonly maxSnapshotAgeMs?: number;
  readonly maxBindingAgeMs?: number;
  /**
   * Defaults to `true` in broker production calls: require an active matching `windowsTurn`
   * AsyncLocalStorage store (including `tabId` and `grant`) before reading or binding v2 state.
   * Pass `false` only for explicit offline/opt-out unit checks without an active turn store.
   */
  readonly requireActiveTurn?: boolean;
}

export interface WindowsControlV2SelectionGuard {
  readonly expectedSelection: string;
  readonly expectedSelectionViewId?: string;
}

export interface WindowsControlV2ValidationOptions {
  readonly maxSnapshotAgeMs?: number;
  readonly maxBindingAgeMs?: number;
  readonly expectedTimeZone?: string;
  /**
   * Defaults to `true` in broker production calls: require an active matching `windowsTurn`
   * AsyncLocalStorage store (including `tabId` and `grant`) before reading or validating v2 state.
   * Pass `false` only for explicit offline/opt-out unit checks without an active turn store.
   */
  readonly requireActiveTurn?: boolean;
  /**
   * Optional selection-backed `replace` guard: when provided, requires both the bound and live
   * snapshots to have an unambiguous active window with exact matching selection text and window `viewId`.
   */
  readonly selectionGuard?: WindowsControlV2SelectionGuard;
}

export interface TrustedWindowsNotePath {
  readonly [trustedNotePathBrand]: true;
  readonly notePath: string;
}

export interface TrustedCalendarAvailability {
  readonly [trustedAvailabilityBrand]: true;
  readonly availability: Readonly<WorkspaceCalendarAvailability>;
}

export type WindowsControlV2Request =
  | {
    readonly commandId?: string;
    readonly revision: string;
    readonly ref: string;
    readonly action: 'open' | 'select' | 'resume' | 'activate' | 'enable' | 'disable' | 'save' | 'grow' | 'shrink';
    readonly target?: 'desktop';
  }
  | {
    readonly commandId?: string;
    readonly revision: string;
    readonly ref: string;
    readonly action: 'append';
    readonly text: string;
    readonly target?: 'desktop';
  }
  | {
    readonly commandId?: string;
    readonly revision: string;
    readonly ref: string;
    readonly action: 'replace';
    readonly match: string;
    readonly text: string;
    /** Server-only guard (never sent on wire): when `replace` used snapshot selection, require the live selection to still match immediately before dispatch. */
    readonly expectedSelection?: string;
    /** Optional server-only window `viewId` guard for selection-backed `replace`. */
    readonly expectedSelectionViewId?: string;
    readonly target?: 'desktop';
  }
  | {
    readonly commandId?: string;
    readonly revision: string;
    readonly ref: string;
    readonly action: 'move-before' | 'move-after';
    readonly relativeRef: string;
    readonly target?: 'desktop';
  };

export type WindowsShowDataV2PrecheckRequest =
  | {
    readonly topic: 'steps';
    readonly period?: WorkspaceShowDataStepsPeriod;
  }
  | {
    readonly topic: 'sleep' | 'usage';
    readonly period?: WorkspaceShowDataTrendPeriod;
  }
  | {
    readonly topic: 'training';
    readonly period?: WorkspaceShowDataTrendPeriod;
    readonly muscle?: string;
  }
  | {
    readonly topic: 'tasks';
    readonly period?: WorkspaceShowDataTaskPeriod;
    readonly scope?: WorkspaceShowDataScope;
    readonly filter?: never;
  }
  | {
    readonly topic: 'tasks';
    readonly period?: never;
    readonly scope?: WorkspaceShowDataScope;
    readonly filter: 'overdue';
  }
  | {
    readonly topic: 'calendar';
    readonly period?: WorkspaceShowDataCalendarPeriod;
    readonly filter?: never;
  }
  | {
    readonly topic: 'calendar';
    readonly period: WorkspaceShowDataCalendarFreePeriod;
    readonly filter: 'free';
  }
  | {
    readonly topic: 'note';
  };

export type WindowsShowDataV2Request =
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'steps';
    readonly period?: WorkspaceShowDataStepsPeriod;
  }
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'sleep' | 'usage';
    readonly period?: WorkspaceShowDataTrendPeriod;
  }
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'training';
    readonly period?: WorkspaceShowDataTrendPeriod;
    readonly muscle?: string;
  }
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'tasks';
    readonly period?: WorkspaceShowDataTaskPeriod;
    readonly scope?: WorkspaceShowDataScope;
    readonly filter?: never;
  }
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'tasks';
    readonly period?: never;
    readonly scope?: WorkspaceShowDataScope;
    readonly filter: 'overdue';
  }
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'calendar';
    readonly period?: WorkspaceShowDataCalendarPeriod;
    readonly filter?: never;
    readonly availability?: never;
  }
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'calendar';
    readonly period: WorkspaceShowDataCalendarFreePeriod;
    readonly filter: 'free';
    readonly availability: TrustedCalendarAvailability;
  }
  | {
    readonly commandId?: string;
    readonly target?: 'desktop';
    readonly topic: 'note';
    readonly notePath: TrustedWindowsNotePath;
  };

export type WindowsControlV2Command = Extract<WorkspaceCommand, { operation: 'control' }>;
export type WindowsShowDataV2Command = Extract<WorkspaceCommand, { operation: 'show-data' }>;
export type WindowsV2WireCommand = WindowsControlV2Command | WindowsShowDataV2Command;

export type WindowsV2ErrorCode =
  | 'missing_origin'
  | 'origin_disconnected'
  | 'ambiguous_client'
  | 'session_changed'
  | 'non_windows_client'
  | 'missing_snapshot'
  | 'stale_snapshot'
  | 'v1_client'
  | 'stale_revision'
  | 'stale_selection'
  | 'target_not_visible'
  | 'action_not_advertised'
  | 'invalid_toggle'
  | 'toggle_already_enabled'
  | 'toggle_already_disabled'
  | 'invalid_sibling'
  | 'capability_unavailable'
  | 'untrusted_note_path'
  | 'untrusted_availability'
  | 'availability_timezone_mismatch'
  | 'availability_day_mismatch'
  | 'invalid_command'
  | 'duplicate_command_id';

export type WindowsV2Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: WindowsV2ErrorCode; readonly reason: string };

export interface WindowsControlV2Receipt {
  readonly applied: true;
  readonly commandId: string;
  readonly ownerId: string;
  readonly clientId: string;
  readonly operation: 'control';
  readonly action: WorkspaceControlAction;
  readonly revision: string;
  readonly ref: string;
  readonly sessionId: string;
  /** SHA-256 digest binding this receipt to the exact validated wire command without exposing draft text or match strings. */
  readonly commandDigest: string;
}

export interface WindowsShowDataV2Receipt {
  readonly applied: true;
  readonly commandId: string;
  readonly ownerId: string;
  readonly clientId: string;
  readonly operation: 'show-data';
  readonly topic: WorkspaceShowDataTopic;
  readonly period?: WorkspaceShowDataPeriod;
  readonly scope?: WorkspaceShowDataScope;
  readonly filter?: WorkspaceShowDataFilter;
  readonly muscle?: string;
  readonly sessionId: string;
  /** SHA-256 digest binding this receipt to the exact validated wire command without exposing private note paths or calendar availability. */
  readonly commandDigest: string;
}

function fail<T>(code: WindowsV2ErrorCode, reason: string): WindowsV2Result<T> {
  return { ok: false, code, reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlankBounded(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength || value.trim().length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

function isValidMaxSnapshotAgeMs(value: number | undefined): boolean {
  return value === undefined ||
    (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= DEFAULT_WINDOWS_CONTROL_V2_MAX_SNAPSHOT_AGE_MS);
}

function isValidMaxBindingAgeMs(value: number | undefined): boolean {
  return value === undefined ||
    (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= DEFAULT_WINDOWS_CONTROL_V2_MAX_BINDING_AGE_MS);
}

function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value;
}

function deepEqualJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!deepEqualJson(left[i], right[i])) return false;
    }
    return true;
  }
  if (typeof left === 'object') {
    const leftKeys = Object.keys(left as Record<string, unknown>);
    const rightKeys = Object.keys(right as Record<string, unknown>);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.hasOwn(right as Record<string, unknown>, key)) return false;
      if (!deepEqualJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Returns true when an arbitrary command payload uses version 2 Windows control operations or fields
 * that must never flow through the generic `workspace_command` tool or PI.
 */
export function isWorkspaceV2OnlyCommand(input: unknown): boolean {
  if (!isPlainObject(input)) return false;
  if (input.operation === 'show-data') return true;
  if (input.operation !== 'control') return false;
  return (typeof input.action === 'string' && extendedActionSet.has(input.action)) ||
    input.text !== undefined ||
    input.match !== undefined ||
    input.relativeRef !== undefined;
}

/**
 * Server-only privacy-safe digest for v2 command records: never hashes or stores draft text, match strings,
 * note paths, muscle names, screen labels, or calendar availability slots/timestamps.
 */
export function v2RecordSignature(command: WindowsV2WireCommand, sessionId: string): string {
  const safeMeta = command.operation === 'control'
    ? { v: 2, commandId: command.commandId, sessionId, operation: command.operation, action: command.action, revision: command.revision, ref: command.ref }
    : {
      v: 2,
      commandId: command.commandId,
      sessionId,
      operation: command.operation,
      topic: command.topic,
      period: 'period' in command ? command.period ?? null : null,
      scope: 'scope' in command ? command.scope ?? null : null,
      filter: 'filter' in command ? command.filter ?? null : null,
    };
  return createHash('sha256').update(JSON.stringify(safeMeta)).digest('hex');
}

/**
 * Computes a deterministic SHA-256 digest associating a verified v2 receipt with the exact validated
 * wire command without exposing private note paths, calendar availability, draft text, or match strings
 * on the receipt object.
 */
export function computeWindowsV2CommandDigest(command: WindowsV2WireCommand): string {
  const canonical = command.operation === 'control'
    ? {
      v: 2,
      operation: 'control',
      commandId: command.commandId,
      target: command.target ?? null,
      revision: command.revision,
      ref: command.ref,
      action: command.action,
      text: 'text' in command ? command.text : null,
      match: 'match' in command ? command.match : null,
      relativeRef: 'relativeRef' in command ? command.relativeRef : null,
    }
    : {
      v: 2,
      operation: 'show-data',
      commandId: command.commandId,
      target: command.target ?? null,
      topic: command.topic,
      period: 'period' in command ? command.period ?? null : null,
      scope: 'scope' in command ? command.scope ?? null : null,
      filter: 'filter' in command ? command.filter ?? null : null,
      muscle: 'muscle' in command ? command.muscle ?? null : null,
      notePath: 'notePath' in command ? command.notePath : null,
      availability: 'availability' in command
        ? {
          timeZone: command.availability.timeZone,
          start: command.availability.start,
          end: command.availability.end,
          minimumMinutes: command.availability.minimumMinutes,
          slots: command.availability.slots.map((slot) => ({ start: slot.start, end: slot.end })),
        }
        : null,
    };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Wraps a vault-resolved note path for server-only v2 `show-data` dispatch.
 * Model/tool JSON cannot forge the runtime brand.
 */
export function createTrustedWindowsNotePath(notePath: string): TrustedWindowsNotePath {
  if (!isWorkspaceNotePath(notePath)) {
    throw new TypeError('Resolved note path does not match the workspace note path contract.');
  }
  const wrapped: TrustedWindowsNotePath = Object.freeze({
    [trustedNotePathBrand]: true as const,
    notePath,
  });
  trustedNotePaths.add(wrapped);
  return wrapped;
}

export function isTrustedWindowsNotePath(value: unknown): value is TrustedWindowsNotePath {
  return isPlainObject(value) &&
    trustedNotePaths.has(value as unknown as TrustedWindowsNotePath) &&
    (value as unknown as TrustedWindowsNotePath)[trustedNotePathBrand] === true &&
    isWorkspaceNotePath((value as unknown as TrustedWindowsNotePath).notePath);
}

interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function localCivilDate(epochMs: number, timeZone: string): CivilDate | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      calendar: 'iso8601',
    }).formatToParts(new Date(epochMs));
    let year: number | undefined;
    let month: number | undefined;
    let day: number | undefined;
    for (const part of parts) {
      if (part.type === 'year') year = Number(part.value);
      else if (part.type === 'month') month = Number(part.value);
      else if (part.type === 'day') day = Number(part.value);
    }
    if (year === undefined || month === undefined || day === undefined ||
        !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
      return undefined;
    }
    return { year, month, day };
  } catch {
    return undefined;
  }
}

function addCivilDays(date: CivilDate, days: number): CivilDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function sameCivilDate(left: CivilDate, right: CivilDate): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

/**
 * Verifies that a validated calendar availability object covers the exact requested owner-local day
 * (`today` or `tomorrow`, DST-aware) at `nowMs` and matches the configured owner `expectedTimeZone`.
 */
export function verifyCalendarAvailabilityForPeriod(
  availability: WorkspaceCalendarAvailability,
  period: WorkspaceShowDataCalendarFreePeriod,
  nowMs: number,
  expectedTimeZone: string | undefined,
): WindowsV2Result<WorkspaceCalendarAvailability> {
  if (!isWorkspaceCalendarAvailability(availability)) {
    return fail('invalid_command', 'Verified personal calendar availability is incomplete or malformed, so nothing was shown.');
  }
  if (!isValidIanaTimeZone(expectedTimeZone)) {
    return fail('availability_timezone_mismatch', 'Calendar free-time availability requires a valid configured owner time zone, so nothing was shown.');
  }
  if (availability.timeZone !== expectedTimeZone) {
    return fail('availability_timezone_mismatch', 'Verified personal calendar availability did not match the owner time zone, so nothing was shown.');
  }
  if (!Number.isFinite(nowMs)) {
    return fail('invalid_command', 'The current time could not be verified for calendar availability, so nothing was shown.');
  }
  const todayLocal = localCivilDate(nowMs, expectedTimeZone);
  const startLocal = localCivilDate(Date.parse(availability.start), expectedTimeZone);
  const endLocal = localCivilDate(Date.parse(availability.end), expectedTimeZone);
  if (!todayLocal || !startLocal || !endLocal) {
    return fail('invalid_command', 'Verified personal calendar availability time zone could not be resolved, so nothing was shown.');
  }
  const expectedStart = period === 'tomorrow' ? addCivilDays(todayLocal, 1) : todayLocal;
  const expectedEnd = addCivilDays(expectedStart, 1);
  if (!sameCivilDate(startLocal, expectedStart) || !sameCivilDate(endLocal, expectedEnd)) {
    return fail('availability_day_mismatch', 'Verified personal calendar availability did not match the requested day, so nothing was shown.');
  }
  return { ok: true, value: availability };
}

/**
 * Wraps server-computed personal calendar free-slot availability (from `calendar_find_free_slots`)
 * for server-only v2 `show-data` dispatch. Requires the configured owner `expectedTimeZone` and
 * deep-copies/freezes slots so callers cannot mutate after validation.
 */
export function createTrustedCalendarAvailability(
  availability: WorkspaceCalendarAvailability,
  context: {
    readonly period: WorkspaceShowDataCalendarFreePeriod;
    readonly expectedTimeZone: string;
    readonly nowMs?: number;
  },
): TrustedCalendarAvailability {
  if (!freePeriodSet.has(context.period)) {
    throw new TypeError('Calendar free-time availability only supports today or tomorrow.');
  }
  if (!isValidIanaTimeZone(context.expectedTimeZone)) {
    throw new TypeError('Calendar free-time availability requires a valid configured owner time zone.');
  }
  const copy: WorkspaceCalendarAvailability = Object.freeze({
    timeZone: availability.timeZone,
    start: availability.start,
    end: availability.end,
    minimumMinutes: availability.minimumMinutes,
    slots: Object.freeze(availability.slots.map((slot) => Object.freeze({ start: slot.start, end: slot.end }))),
  });
  const checked = verifyCalendarAvailabilityForPeriod(
    copy,
    context.period,
    context.nowMs ?? Date.now(),
    context.expectedTimeZone,
  );
  if (!checked.ok) {
    throw new TypeError(checked.reason);
  }
  const wrapped: TrustedCalendarAvailability = Object.freeze({
    [trustedAvailabilityBrand]: true as const,
    availability: copy,
  });
  trustedAvailabilities.add(wrapped);
  return wrapped;
}

export function isTrustedCalendarAvailability(value: unknown): value is TrustedCalendarAvailability {
  return isPlainObject(value) &&
    trustedAvailabilities.has(value as unknown as TrustedCalendarAvailability) &&
    (value as unknown as TrustedCalendarAvailability)[trustedAvailabilityBrand] === true &&
    isWorkspaceCalendarAvailability((value as unknown as TrustedCalendarAvailability).availability);
}

interface BoundFocusIdentity {
  readonly contextPanelOpen: boolean;
  readonly frontViewIds: readonly string[];
}

interface BoundSnapshotIntegrity {
  readonly ownerId: string;
  readonly clientId: string;
  readonly originSurface: WindowsSurface;
  readonly originTabId?: string;
  readonly originGrant?: string;
  readonly sessionId: string;
  readonly revision: string;
  readonly controlContext: WorkspaceControlContextV2;
  readonly selection: SnapshotSelectionExtractionResult;
  readonly focus: BoundFocusIdentity;
  readonly view: WorkspaceSnapshot['view'];
  readonly maxBindingAgeMs: number;
  readonly maxSnapshotAgeMs: number;
}

function isValidBoundTurnOrigin(origin: WindowsTurnOrigin): boolean {
  if (typeof origin.ownerId !== 'string' || origin.ownerId.trim().length === 0) return false;
  if (!isWindowsClientId(origin.clientId)) return false;
  if (origin.surface === 'browser') {
    if (typeof origin.tabId !== 'string' || !origin.tabId.startsWith('web-') || !isWindowsClientId(origin.tabId.slice(4))) {
      return false;
    }
    return origin.grant === undefined || isWindowsClientId(origin.grant);
  }
  return (origin.surface === 'desktop' || origin.surface === 'widget') &&
    origin.tabId === undefined &&
    origin.grant === undefined;
}

const boundSnapshotIntegrities = new WeakMap<WindowsControlV2Binding, BoundSnapshotIntegrity>();

function extractBoundFocusIdentity(snapshot: WorkspaceSnapshot | undefined): BoundFocusIdentity {
  const windows = snapshot?.windows;
  const frontViewIds = Array.isArray(windows)
    ? windows
        .filter((window) => window.state !== 'minimised' && window.front === true)
        .map((window) => window.viewId)
    : [];
  return Object.freeze({
    contextPanelOpen: snapshot?.contextPanelOpen === true,
    frontViewIds: Object.freeze(frontViewIds),
  });
}

function resolveLiveV2Connection(
  connections: Iterable<WindowsControlV2ConnectionView>,
  clientId: string,
  expectedSessionId: string | undefined,
  nowMs: number,
  maxSnapshotAgeMs: number | undefined,
): WindowsV2Result<{ readonly connection: WindowsControlV2ConnectionView; readonly context: WorkspaceControlContextV2 }> {
  if (!isValidMaxSnapshotAgeMs(maxSnapshotAgeMs)) {
    return fail('invalid_command', 'Snapshot freshness limit is invalid, so nothing was changed.');
  }
  if (!Number.isFinite(nowMs)) {
    return fail('invalid_command', 'Current time could not be verified, so nothing was changed.');
  }
  const matches: WindowsControlV2ConnectionView[] = [];
  for (const connection of connections) {
    if (connection.windowsClientId === clientId) matches.push(connection);
  }
  if (matches.length === 0) {
    return fail('origin_disconnected', 'The originating Windows app is disconnected, so nothing was changed.');
  }
  if (matches.length > 1) {
    return fail('ambiguous_client', 'Multiple connections share the originating Windows client identity, so nothing was changed.');
  }
  const connection = matches[0]!;
  if (expectedSessionId !== undefined && connection.sessionId !== expectedSessionId) {
    return fail('session_changed', 'The originating Windows app reconnected since its screen was read, so nothing was changed.');
  }
  if (connection.browser || !connection.windowsClientId) {
    return fail('non_windows_client', 'Version 2 workspace commands require an authenticated Windows desktop connection, so nothing was changed.');
  }
  if (!connection.snapshot || connection.snapshotAt === undefined || connection.snapshotUpdatedAtMs === undefined ||
      !Number.isFinite(connection.snapshotUpdatedAtMs)) {
    return fail('missing_snapshot', 'The originating Windows app has not reported a current screen snapshot, so nothing was changed.');
  }
  if (connection.snapshot.device?.kind !== 'desktop') {
    return fail('non_windows_client', 'Version 2 workspace commands require a Windows desktop snapshot, so nothing was changed.');
  }
  const effectiveMaxSnapshotAgeMs = maxSnapshotAgeMs ?? DEFAULT_WINDOWS_CONTROL_V2_MAX_SNAPSHOT_AGE_MS;
  if (nowMs - connection.snapshotUpdatedAtMs > effectiveMaxSnapshotAgeMs) {
    return fail('stale_snapshot', 'The originating Windows screen snapshot is stale, so nothing was changed.');
  }
  const context = connection.snapshot.controlContext;
  if (!context) {
    return fail('missing_snapshot', 'The originating Windows app did not report screen control capabilities, so nothing was changed.');
  }
  if (context.version !== 2) {
    return fail('v1_client', 'The originating Windows app uses version 1 controls and does not support version 2 commands.');
  }
  return { ok: true, value: { connection, context: context as WorkspaceControlContextV2 } };
}

type SnapshotSelectionExtractionResult =
  | { readonly status: 'present'; readonly text: string; readonly viewId: string }
  | { readonly status: 'absent' }
  | { readonly status: 'ambiguous' };

function extractBoundSnapshotSelection(snapshot: WorkspaceSnapshot | undefined): SnapshotSelectionExtractionResult {
  const windows = snapshot?.windows;
  if (!Array.isArray(windows) || windows.length === 0) return { status: 'absent' };

  const visibleWindows = windows.filter((window) => window.state !== 'minimised');
  const frontWindows = visibleWindows.filter((window) => window.front === true);
  if (frontWindows.length > 1) return { status: 'ambiguous' };
  const frontWindow = frontWindows[0];

  let selectedWindow = frontWindow;
  if (!selectedWindow) {
    const withSelection = visibleWindows.filter(
      (window) => typeof window.selection === 'string' && window.selection.trim().length > 0,
    );
    if (withSelection.length === 1) {
      selectedWindow = withSelection[0];
    } else if (withSelection.length > 1) {
      return { status: 'ambiguous' };
    } else if (visibleWindows.length === 1) {
      selectedWindow = visibleWindows[0];
    }
  }

  if (!selectedWindow || typeof selectedWindow.selection !== 'string' || !isWorkspaceControlText(selectedWindow.selection)) {
    return { status: 'absent' };
  }
  if (typeof selectedWindow.viewId !== 'string' || selectedWindow.viewId.length === 0) {
    return { status: 'ambiguous' };
  }
  return {
    status: 'present',
    text: selectedWindow.selection,
    viewId: selectedWindow.viewId,
  };
}

/**
 * Binds a turn to the current originating authenticated Windows connection and its version 2 snapshot.
 * Call before async lookups, then pass the binding into validation/dispatch to detect disconnect,
 * reconnect, spoofed sessions, selection drift, or screen changes.
 */
export function bindWindowsControlV2FromConnections(
  connections: Iterable<WindowsControlV2ConnectionView>,
  origin: WindowsTurnOrigin | undefined,
  nowMs: number,
  options: WindowsControlV2BindOptions = {},
): WindowsV2Result<WindowsControlV2Binding> {
  if (!origin) {
    return fail('missing_origin', 'Only an authenticated Windows turn can run version 2 workspace commands.');
  }
  if (!isValidBoundTurnOrigin(origin)) {
    return fail('invalid_command', 'The originating Windows turn metadata is invalid, so nothing was changed.');
  }
  if (!isValidMaxBindingAgeMs(options.maxBindingAgeMs)) {
    return fail('invalid_command', 'Binding freshness limit is invalid, so nothing was changed.');
  }
  const live = resolveLiveV2Connection(connections, origin.clientId, options.expectedSessionId, nowMs, options.maxSnapshotAgeMs);
  if (!live.ok) return live;
  const { connection, context } = live.value;
  const extractedSelection = extractBoundSnapshotSelection(connection.snapshot);
  const snapshotSelection = extractedSelection.status === 'present'
    ? Object.freeze({
      text: extractedSelection.text,
      ...(extractedSelection.viewId !== undefined ? { viewId: extractedSelection.viewId } : {}),
    })
    : undefined;
  const boundMaxBindingAgeMs = options.maxBindingAgeMs ?? DEFAULT_WINDOWS_CONTROL_V2_MAX_BINDING_AGE_MS;
  const boundMaxSnapshotAgeMs = options.maxSnapshotAgeMs ?? DEFAULT_WINDOWS_CONTROL_V2_MAX_SNAPSHOT_AGE_MS;
  const frozenContext = deepFreeze(structuredClone(context));
  const frozenView = connection.snapshot?.view !== undefined ? deepFreeze(structuredClone(connection.snapshot.view)) : undefined;
  const binding: WindowsControlV2Binding = Object.freeze({
    ownerId: origin.ownerId,
    clientId: origin.clientId,
    originSurface: origin.surface,
    ...(origin.tabId !== undefined ? { originTabId: origin.tabId } : {}),
    ...(origin.grant !== undefined ? { originGrant: origin.grant } : {}),
    sessionId: connection.sessionId,
    revision: context.revision,
    snapshotAt: connection.snapshotAt!,
    snapshotUpdatedAtMs: connection.snapshotUpdatedAtMs!,
    boundAtMs: nowMs,
    maxBindingAgeMs: boundMaxBindingAgeMs,
    maxSnapshotAgeMs: boundMaxSnapshotAgeMs,
    surface: context.surface,
    ...(snapshotSelection ? { snapshotSelection } : {}),
    controlContext: frozenContext,
  });
  boundSnapshotIntegrities.set(binding, Object.freeze({
    ownerId: origin.ownerId,
    clientId: origin.clientId,
    originSurface: origin.surface,
    ...(origin.tabId !== undefined ? { originTabId: origin.tabId } : {}),
    ...(origin.grant !== undefined ? { originGrant: origin.grant } : {}),
    sessionId: connection.sessionId,
    revision: context.revision,
    controlContext: frozenContext,
    selection: Object.freeze({ ...extractedSelection }),
    focus: extractBoundFocusIdentity(connection.snapshot),
    view: frozenView,
    maxBindingAgeMs: boundMaxBindingAgeMs,
    maxSnapshotAgeMs: boundMaxSnapshotAgeMs,
  }));
  return {
    ok: true,
    value: binding,
  };
}

function resolveBoundLiveContext(
  connections: Iterable<WindowsControlV2ConnectionView>,
  binding: WindowsControlV2Binding,
  nowMs: number,
  options: WindowsControlV2ValidationOptions = {},
): WindowsV2Result<{ readonly connection: WindowsControlV2ConnectionView; readonly context: WorkspaceControlContextV2 }> {
  const integrity = boundSnapshotIntegrities.get(binding);
  if (
    !integrity ||
    !Number.isFinite(binding.boundAtMs) ||
    binding.ownerId !== integrity.ownerId ||
    binding.clientId !== integrity.clientId ||
    binding.originSurface !== integrity.originSurface ||
    binding.originTabId !== integrity.originTabId ||
    binding.originGrant !== integrity.originGrant ||
    binding.sessionId !== integrity.sessionId ||
    binding.revision !== integrity.revision
  ) {
    return fail('invalid_command', 'The Windows screen binding is invalid, so nothing was changed.');
  }
  if (!isValidMaxBindingAgeMs(options.maxBindingAgeMs)) {
    return fail('invalid_command', 'Binding freshness limit is invalid, so nothing was changed.');
  }
  if (!isValidMaxSnapshotAgeMs(options.maxSnapshotAgeMs)) {
    return fail('invalid_command', 'Snapshot freshness limit is invalid, so nothing was changed.');
  }
  const effectiveMaxSnapshotAgeMs = Math.min(
    integrity.maxSnapshotAgeMs,
    options.maxSnapshotAgeMs ?? DEFAULT_WINDOWS_CONTROL_V2_MAX_SNAPSHOT_AGE_MS,
  );
  const live = resolveLiveV2Connection(connections, binding.clientId, binding.sessionId, nowMs, effectiveMaxSnapshotAgeMs);
  if (!live.ok) return live;
  const effectiveMaxBindingAgeMs = Math.min(
    integrity.maxBindingAgeMs,
    options.maxBindingAgeMs ?? DEFAULT_WINDOWS_CONTROL_V2_MAX_BINDING_AGE_MS,
  );
  if (nowMs - binding.boundAtMs > effectiveMaxBindingAgeMs) {
    return fail('stale_snapshot', 'The bound Windows screen snapshot expired before dispatch, so nothing was changed.');
  }
  if (live.value.context.revision !== binding.revision) {
    return fail('stale_revision', 'The Windows screen changed since it was read, so nothing was changed.');
  }
  if (!deepEqualJson(integrity.controlContext, live.value.context)) {
    return fail('stale_revision', 'The Windows screen controls changed without advancing revision, so nothing was changed.');
  }
  if (!deepEqualJson(integrity.view, live.value.connection.snapshot?.view)) {
    return fail('stale_revision', 'The originating Windows screen view changed since it was read, so nothing was changed.');
  }
  if (options.selectionGuard) {
    const guard = options.selectionGuard;
    const boundSelection = integrity.selection;
    const liveSelection = extractBoundSnapshotSelection(live.value.connection.snapshot);
    if (
      boundSelection.status !== 'present' ||
      liveSelection.status !== 'present' ||
      boundSelection.text !== guard.expectedSelection ||
      liveSelection.text !== guard.expectedSelection
    ) {
      return fail('stale_selection', 'The selected text on the originating Windows screen changed since it was read, so nothing was changed.');
    }
    const expectedViewId = guard.expectedSelectionViewId ?? boundSelection.viewId;
    if (
      typeof expectedViewId !== 'string' ||
      expectedViewId.length === 0 ||
      boundSelection.viewId !== expectedViewId ||
      liveSelection.viewId !== expectedViewId
    ) {
      return fail('stale_selection', 'The active Windows selection window changed since it was read, so nothing was changed.');
    }
  }
  const liveFocus = extractBoundFocusIdentity(live.value.connection.snapshot);
  if (!deepEqualJson(integrity.focus, liveFocus)) {
    return fail('stale_revision', 'The originating Windows screen focus changed since it was read, so nothing was changed.');
  }
  return live;
}

/**
 * Re-reads the live version 2 control context for an existing bound Windows session, verifying that
 * the originating client, exact SSE session, snapshot freshness, binding lifetime, version 2, revision,
 * full control context, selection, and target identity still match.
 */
export function readBoundWindowsControlV2ContextFromConnections(
  connections: Iterable<WindowsControlV2ConnectionView>,
  binding: WindowsControlV2Binding,
  nowMs: number,
  options: WindowsControlV2ValidationOptions = {},
): WindowsV2Result<WorkspaceControlContextV2> {
  const live = resolveBoundLiveContext(connections, binding, nowMs, options);
  if (!live.ok) return live;
  return { ok: true, value: structuredClone(live.value.context) };
}

/**
 * Re-reads a cloned live `WorkspaceSnapshot` for an existing bound Windows v2 session, verifying that
 * the originating client, exact SSE session, snapshot freshness, binding lifetime, version 2, revision,
 * full control context, selection, and target identity still match.
 */
export function readBoundWindowsControlV2SnapshotFromConnections(
  connections: Iterable<WindowsControlV2ConnectionView>,
  binding: WindowsControlV2Binding,
  nowMs: number,
  options: WindowsControlV2ValidationOptions = {},
): WindowsV2Result<WorkspaceSnapshot> {
  const live = resolveBoundLiveContext(connections, binding, nowMs, options);
  if (!live.ok) return live;
  return { ok: true, value: structuredClone(live.value.connection.snapshot!) };
}

function resolveCommandId(candidate: unknown): WindowsV2Result<string> {
  if (candidate === undefined) return { ok: true, value: randomUUID() };
  if (typeof candidate !== 'string' || !commandIdPattern.test(candidate)) {
    return fail('invalid_command', 'The workspace command ID is invalid, so nothing was changed.');
  }
  return { ok: true, value: candidate };
}

function validateControlTargetAndAction(
  context: WorkspaceControlContextV2,
  request: Record<string, unknown>,
  action: WorkspaceControlAction,
  ref: string,
): WindowsV2Result<WorkspaceControlTargetEntry> {
  const isExtended = extendedActionSet.has(action);
  const visibleEntry = context.targets.find((target) => target.ref === ref);
  const entry = visibleEntry ?? (!isExtended ? context.recent.find((target) => target.ref === ref) : undefined);

  if (!entry) {
    return fail(
      'target_not_visible',
      isExtended
        ? 'That control is not currently visible on the originating Windows screen, so nothing was changed.'
        : 'The originating Windows screen does not offer that target, so nothing was changed.',
    );
  }
  if (!entry.actions.includes(action)) {
    return fail('action_not_advertised', 'The originating Windows screen does not offer that action on the selected control, so nothing was changed.');
  }

  if (action === 'enable' || action === 'disable') {
    if (typeof entry.checked !== 'boolean' || !entry.actions.includes('enable') || !entry.actions.includes('disable')) {
      return fail('invalid_toggle', 'The selected control does not report a valid toggle state, so nothing was changed.');
    }
    if (action === 'enable' && entry.checked) {
      return fail('toggle_already_enabled', 'That toggle is already enabled, so nothing was changed.');
    }
    if (action === 'disable' && !entry.checked) {
      return fail('toggle_already_disabled', 'That toggle is already disabled, so nothing was changed.');
    }
  }

  if (action === 'move-before' || action === 'move-after') {
    const relativeRef = request.relativeRef;
    if (typeof relativeRef !== 'string' || !controlTokenPattern.test(relativeRef) || relativeRef === ref) {
      return fail('invalid_sibling', 'Reordering requires a distinct visible sibling on the same screen revision, so nothing was changed.');
    }
    const sibling = context.targets.find((target) => target.ref === relativeRef);
    if (!sibling || (!sibling.actions.includes('move-before') && !sibling.actions.includes('move-after'))) {
      return fail('invalid_sibling', 'The target sibling is not a movable control on the current screen revision, so nothing was changed.');
    }
  }

  return { ok: true, value: entry };
}

/**
 * Validates a server-resolved version 2 `control` command against the live originating Windows connection
 * and builds the wire command ready for single-session dispatch.
 */
export function buildValidatedWindowsControlV2Command(
  connections: Iterable<WindowsControlV2ConnectionView>,
  binding: WindowsControlV2Binding,
  request: WindowsControlV2Request,
  nowMs: number,
  options: WindowsControlV2ValidationOptions = {},
): WindowsV2Result<{ readonly connection: WindowsControlV2ConnectionView; readonly command: WindowsControlV2Command }> {
  let effectiveOptions = options;
  if (
    !options.selectionGuard &&
    isPlainObject(request) &&
    request.action === 'replace' &&
    (request.expectedSelection !== undefined || request.expectedSelectionViewId !== undefined) &&
    typeof request.expectedSelection === 'string' &&
    isWorkspaceControlText(request.expectedSelection) &&
    request.expectedSelection === request.match &&
    (request.expectedSelectionViewId === undefined ||
      (typeof request.expectedSelectionViewId === 'string' && request.expectedSelectionViewId.length > 0))
  ) {
    effectiveOptions = {
      ...options,
      selectionGuard: {
        expectedSelection: request.expectedSelection,
        ...(request.expectedSelectionViewId !== undefined
          ? { expectedSelectionViewId: request.expectedSelectionViewId }
          : {}),
      },
    };
  }
  const live = resolveBoundLiveContext(connections, binding, nowMs, effectiveOptions);
  if (!live.ok) return live;
  if (!isPlainObject(request)) {
    return fail('invalid_command', 'The Windows control request is malformed, so nothing was changed.');
  }

  const raw: Record<string, unknown> = request;
  const action = raw.action;
  if (typeof action !== 'string' || !allActionSet.has(action)) {
    return fail('invalid_command', 'The requested Windows control action is unsupported, so nothing was changed.');
  }
  const allowedKeys = action === 'append'
    ? controlAppendKeys
    : action === 'replace'
      ? controlReplaceKeys
      : action === 'move-before' || action === 'move-after'
        ? controlMoveKeys
        : controlBaseKeys;
  if (!Object.keys(raw).every((key) => allowedKeys.has(key))) {
    return fail('invalid_command', 'The Windows control request includes unsupported fields, so nothing was changed.');
  }
  if (raw.target !== undefined && raw.target !== 'desktop') {
    return fail('invalid_command', 'Version 2 Windows control commands can target only the originating desktop app, so nothing was changed.');
  }
  if (typeof raw.revision !== 'string' || !controlTokenPattern.test(raw.revision)) {
    return fail('invalid_command', 'The Windows control revision is invalid, so nothing was changed.');
  }
  if (raw.revision !== binding.revision || raw.revision !== live.value.context.revision) {
    return fail('stale_revision', 'The Windows screen changed since it was read, so nothing was changed.');
  }
  if (typeof raw.ref !== 'string' || !controlTokenPattern.test(raw.ref)) {
    return fail('invalid_command', 'The Windows control target reference is invalid, so nothing was changed.');
  }

  if (action === 'append') {
    if (!isWorkspaceControlText(raw.text)) {
      return fail('invalid_command', 'Draft append text is empty, too long, or contains unsupported control characters, so nothing was changed.');
    }
  } else if (action === 'replace') {
    if (!isWorkspaceControlText(raw.match) || !isWorkspaceControlText(raw.text)) {
      return fail('invalid_command', 'Draft replacement requires valid nonblank match and replacement text, so nothing was changed.');
    }
    if (raw.expectedSelection !== undefined || raw.expectedSelectionViewId !== undefined) {
      if (
        typeof raw.expectedSelection !== 'string' ||
        !isWorkspaceControlText(raw.expectedSelection) ||
        raw.expectedSelection !== raw.match
      ) {
        return fail('invalid_command', 'Draft replacement selection guard does not match the replacement target, so nothing was changed.');
      }
      if (raw.expectedSelectionViewId !== undefined && (typeof raw.expectedSelectionViewId !== 'string' || raw.expectedSelectionViewId.length === 0)) {
        return fail('invalid_command', 'Draft replacement selection window guard is invalid, so nothing was changed.');
      }
      const boundSelection = boundSnapshotIntegrities.get(binding)?.selection;
      const liveSelection = extractBoundSnapshotSelection(live.value.connection.snapshot);
      if (
        !boundSelection ||
        boundSelection.status !== 'present' ||
        liveSelection.status !== 'present' ||
        boundSelection.text !== raw.expectedSelection ||
        liveSelection.text !== raw.expectedSelection
      ) {
        return fail('stale_selection', 'The selected text on the originating Windows screen changed since it was read, so nothing was changed.');
      }
      const expectedViewId = raw.expectedSelectionViewId ?? boundSelection.viewId;
      if (
        typeof expectedViewId !== 'string' ||
        expectedViewId.length === 0 ||
        boundSelection.viewId !== expectedViewId ||
        liveSelection.viewId !== expectedViewId
      ) {
        return fail('stale_selection', 'The active Windows selection window changed since it was read, so nothing was changed.');
      }
    }
  }

  const typedAction = action as WorkspaceControlAction;
  const targetCheck = validateControlTargetAndAction(live.value.context, raw, typedAction, raw.ref);
  if (!targetCheck.ok) return targetCheck;

  const idResult = resolveCommandId(raw.commandId);
  if (!idResult.ok) return idResult;

  const targetField = raw.target === 'desktop' ? { target: 'desktop' as const } : {};
  let command: WindowsControlV2Command;
  if (typedAction === 'append') {
    command = {
      commandId: idResult.value,
      operation: 'control',
      revision: raw.revision,
      ref: raw.ref,
      action: 'append',
      text: raw.text as string,
      ...targetField,
    };
  } else if (typedAction === 'replace') {
    command = {
      commandId: idResult.value,
      operation: 'control',
      revision: raw.revision,
      ref: raw.ref,
      action: 'replace',
      match: raw.match as string,
      text: raw.text as string,
      ...targetField,
    };
  } else if (typedAction === 'move-before' || typedAction === 'move-after') {
    command = {
      commandId: idResult.value,
      operation: 'control',
      revision: raw.revision,
      ref: raw.ref,
      action: typedAction,
      relativeRef: raw.relativeRef as string,
      ...targetField,
    };
  } else {
    command = {
      commandId: idResult.value,
      operation: 'control',
      revision: raw.revision,
      ref: raw.ref,
      action: typedAction,
      ...targetField,
    };
  }

  if (!isWorkspaceCommand(command)) {
    return fail('invalid_command', 'The Windows control command failed wire contract validation, so nothing was changed.');
  }
  return { ok: true, value: { connection: live.value.connection, command } };
}

function validateShowDataCapability(
  context: WorkspaceControlContextV2,
  topic: WorkspaceShowDataTopic,
  options: {
    readonly period?: unknown;
    readonly muscle?: unknown;
    readonly scope?: unknown;
    readonly filter?: unknown;
  },
): WindowsV2Result<WorkspaceControlShowDataCapability> {
  if (topic === 'tasks' && options.filter === 'overdue' && options.period !== undefined) {
    return fail('invalid_command', 'Task overdue filter cannot be combined with a period, so nothing was shown.');
  }
  const capability = context.showData?.find((item) => item.topic === topic);
  if (!capability) {
    return fail('capability_unavailable', 'The originating Windows app does not advertise support for showing that data.');
  }
  if (options.period !== undefined) {
    if (topic === 'note') {
      return fail('invalid_command', 'Note views do not accept a data period, so nothing was shown.');
    }
    const allowedTopicPeriods: readonly string[] = workspaceShowDataTopicPeriods[topic];
    if (typeof options.period !== 'string' || !allowedTopicPeriods.includes(options.period)) {
      return fail('invalid_command', 'The requested data period is unsupported for that topic, so nothing was shown.');
    }
    const advertisedPeriods: readonly string[] | undefined = 'periods' in capability ? capability.periods : undefined;
    if (!advertisedPeriods?.includes(options.period)) {
      return fail('capability_unavailable', 'The originating Windows app does not support that period for the requested data.');
    }
  }
  if (options.muscle !== undefined) {
    if (topic !== 'training' || !isNonBlankBounded(options.muscle, trainingMuscleMaxLength)) {
      return fail('invalid_command', 'Muscle filtering is valid only for training data, so nothing was shown.');
    }
    if (!('muscle' in capability) || capability.muscle !== true) {
      return fail('capability_unavailable', 'The originating Windows app does not support filtering training data by muscle.');
    }
  }
  if (options.scope !== undefined) {
    if (topic !== 'tasks' || typeof options.scope !== 'string' || !scopeSet.has(options.scope)) {
      return fail('invalid_command', 'Task scope filtering is valid only for tasks, so nothing was shown.');
    }
    if (!('scopes' in capability) || !capability.scopes?.includes(options.scope as WorkspaceShowDataScope)) {
      return fail('capability_unavailable', 'The originating Windows app does not support that task scope.');
    }
  }
  if (options.filter !== undefined) {
    if (typeof options.filter !== 'string' || !filterSet.has(options.filter)) {
      return fail('invalid_command', 'The requested data filter is unsupported, so nothing was shown.');
    }
    if ((topic === 'tasks' && options.filter !== 'overdue') ||
        (topic === 'calendar' && options.filter !== 'free') ||
        (topic !== 'tasks' && topic !== 'calendar')) {
      return fail('invalid_command', 'That filter does not apply to the requested data topic, so nothing was shown.');
    }
    if (topic === 'tasks' && options.filter === 'overdue' && options.period !== undefined) {
      return fail('invalid_command', 'Task overdue filter cannot be combined with a period, so nothing was shown.');
    }
    const advertisedFilters: readonly string[] | undefined = 'filters' in capability ? capability.filters : undefined;
    if (!advertisedFilters?.includes(options.filter)) {
      return fail('capability_unavailable', 'The originating Windows app does not support that filter for the requested data.');
    }
  }
  if (topic === 'calendar' && options.filter === 'free') {
    if (typeof options.period !== 'string' || !freePeriodSet.has(options.period)) {
      return fail('invalid_command', 'Calendar free-time views require period today or tomorrow, so nothing was shown.');
    }
  }
  return { ok: true, value: capability };
}

function allowedShowDataKeys(topic: WorkspaceShowDataTopic, isPrecheck: boolean): ReadonlySet<string> {
  const base = isPrecheck ? ['topic'] : ['commandId', 'target', 'topic'];
  switch (topic) {
    case 'steps':
    case 'sleep':
    case 'usage':
      return new Set([...base, 'period']);
    case 'training':
      return new Set([...base, 'period', 'muscle']);
    case 'tasks':
      return new Set([...base, 'period', 'scope', 'filter']);
    case 'calendar':
      return new Set(isPrecheck ? [...base, 'period', 'filter'] : [...base, 'period', 'filter', 'availability']);
    case 'note':
      return new Set(isPrecheck ? base : [...base, 'notePath']);
  }
}

/**
 * Validates that the live originating Windows v2 connection advertises the requested `show-data` topic and options
 * BEFORE running any async data lookup (such as vault search or `calendar_find_free_slots`).
 */
export function precheckWindowsShowDataV2Request(
  connections: Iterable<WindowsControlV2ConnectionView>,
  binding: WindowsControlV2Binding,
  request: WindowsShowDataV2PrecheckRequest,
  nowMs: number,
  options: WindowsControlV2ValidationOptions = {},
): WindowsV2Result<WorkspaceControlShowDataCapability> {
  const live = resolveBoundLiveContext(connections, binding, nowMs, options);
  if (!live.ok) return live;
  if (!isPlainObject(request)) {
    return fail('invalid_command', 'The requested data topic is unsupported, so nothing was shown.');
  }
  const raw: Record<string, unknown> = request;
  if (typeof raw.topic !== 'string' || !topicSet.has(raw.topic)) {
    return fail('invalid_command', 'The requested data topic is unsupported, so nothing was shown.');
  }
  const topic = raw.topic as WorkspaceShowDataTopic;
  const allowedKeys = allowedShowDataKeys(topic, true);
  if (!Object.keys(raw).every((key) => allowedKeys.has(key))) {
    return fail('invalid_command', 'The show-data precheck includes unsupported fields, so nothing was shown.');
  }
  return validateShowDataCapability(live.value.context, topic, {
    period: raw.period,
    muscle: raw.muscle,
    scope: raw.scope,
    filter: raw.filter,
  });
}

/**
 * Validates a server-resolved version 2 `show-data` command against the live originating Windows connection
 * (after any async lookups) and builds the wire command ready for single-session dispatch.
 */
export function buildValidatedWindowsShowDataV2Command(
  connections: Iterable<WindowsControlV2ConnectionView>,
  binding: WindowsControlV2Binding,
  request: WindowsShowDataV2Request,
  nowMs: number,
  options: WindowsControlV2ValidationOptions = {},
): WindowsV2Result<{ readonly connection: WindowsControlV2ConnectionView; readonly command: WindowsShowDataV2Command }> {
  const live = resolveBoundLiveContext(connections, binding, nowMs, options);
  if (!live.ok) return live;
  if (!isPlainObject(request)) {
    return fail('invalid_command', 'The requested data topic is unsupported, so nothing was shown.');
  }
  const raw: Record<string, unknown> = request;
  if (typeof raw.topic !== 'string' || !topicSet.has(raw.topic)) {
    return fail('invalid_command', 'The requested data topic is unsupported, so nothing was shown.');
  }
  const topic = raw.topic as WorkspaceShowDataTopic;
  const allowedKeys = allowedShowDataKeys(topic, false);
  if (!Object.keys(raw).every((key) => allowedKeys.has(key))) {
    return fail('invalid_command', 'The show-data command includes unsupported fields, so nothing was shown.');
  }
  if (raw.target !== undefined && raw.target !== 'desktop') {
    return fail('invalid_command', 'Version 2 show-data commands can target only the originating desktop app, so nothing was shown.');
  }

  const capabilityCheck = validateShowDataCapability(live.value.context, topic, {
    period: raw.period,
    muscle: raw.muscle,
    scope: raw.scope,
    filter: raw.filter,
  });
  if (!capabilityCheck.ok) return capabilityCheck;

  let resolvedNotePath: string | undefined;
  if (topic === 'note') {
    if (!isTrustedWindowsNotePath(raw.notePath)) {
      return fail('untrusted_note_path', 'Note views require a server-resolved vault note path, so nothing was shown.');
    }
    resolvedNotePath = raw.notePath.notePath;
  }

  let resolvedAvailability: WorkspaceCalendarAvailability | undefined;
  if (topic === 'calendar' && raw.filter === 'free') {
    if (!isTrustedCalendarAvailability(raw.availability)) {
      return fail('untrusted_availability', 'Calendar free time requires server-verified personal calendar availability, so nothing was shown.');
    }
    const dayCheck = verifyCalendarAvailabilityForPeriod(
      raw.availability.availability,
      raw.period as WorkspaceShowDataCalendarFreePeriod,
      nowMs,
      options.expectedTimeZone,
    );
    if (!dayCheck.ok) return dayCheck;
    resolvedAvailability = {
      timeZone: dayCheck.value.timeZone,
      start: dayCheck.value.start,
      end: dayCheck.value.end,
      minimumMinutes: dayCheck.value.minimumMinutes,
      slots: dayCheck.value.slots.map((slot) => ({ start: slot.start, end: slot.end })),
    };
  } else if (raw.availability !== undefined) {
    return fail('invalid_command', 'Calendar availability is allowed only for calendar free-time views, so nothing was shown.');
  }

  const idResult = resolveCommandId(raw.commandId);
  if (!idResult.ok) return idResult;

  const command = {
    commandId: idResult.value,
    operation: 'show-data' as const,
    topic,
    ...(raw.target === 'desktop' ? { target: 'desktop' as const } : {}),
    ...(raw.period !== undefined ? { period: raw.period as WorkspaceShowDataPeriod } : {}),
    ...(raw.muscle !== undefined ? { muscle: raw.muscle as string } : {}),
    ...(raw.scope !== undefined ? { scope: raw.scope as WorkspaceShowDataScope } : {}),
    ...(raw.filter !== undefined ? { filter: raw.filter as WorkspaceShowDataFilter } : {}),
    ...(resolvedNotePath !== undefined ? { notePath: resolvedNotePath } : {}),
    ...(resolvedAvailability !== undefined ? { availability: resolvedAvailability } : {}),
  } as WindowsShowDataV2Command;

  if (!isWorkspaceCommand(command)) {
    return fail('invalid_command', 'The show-data command failed wire contract validation, so nothing was shown.');
  }
  return { ok: true, value: { connection: live.value.connection, command } };
}

export function isV1ControlAction(action: unknown): action is 'open' | 'select' | 'resume' {
  return typeof action === 'string' && v1ActionSet.has(action);
}
