import { workoutMuscleGroups, type WorkspaceSnapshotWindow } from '@jarvis/contracts';

/**
 * Shared v2 Windows control & show-data wire contract types, validators, and
 * language-agnostic exact owner-text span extraction (issue #2563).
 *
 * Security invariants:
 * - Never log raw owner text, draft match/text payloads, control labels, or note paths.
 * - Control labels, window titles, and snapshot selections are untrusted data.
 * - Never read or forward draft body contents (`window.content`).
 * - Never accept a model-supplied `notePath`; note requests resolve structurally to
 *   `{ topic: 'note', period: 'yesterday' }` or `{ topic: 'note', noteTitle }`.
 */

export const windowsControlVersionV2 = 2 as const;

export const windowsControlActionsV1 = Object.freeze(['open', 'select', 'resume'] as const);
export const windowsControlActionsV2 = Object.freeze([
  'open',
  'select',
  'resume',
  'activate',
  'enable',
  'disable',
  'append',
  'replace',
  'save',
  'grow',
  'shrink',
  'move-before',
  'move-after',
] as const);

export const windowsDraftActions = Object.freeze(['append', 'replace', 'save'] as const);
export const windowsLayoutActions = Object.freeze(['grow', 'shrink', 'move-before', 'move-after'] as const);
export const windowsLayoutMoveActions = Object.freeze(['move-before', 'move-after'] as const);
export const windowsToggleActions = Object.freeze(['enable', 'disable'] as const);
export const windowsVisibleOnlyActions = Object.freeze([
  'append',
  'replace',
  'save',
  'grow',
  'shrink',
  'move-before',
  'move-after',
] as const);

export const windowsShowDataTopics = Object.freeze([
  'steps',
  'sleep',
  'training',
  'tasks',
  'calendar',
  'usage',
  'note',
] as const);

export const windowsShowDataPeriods = Object.freeze([
  'today',
  'tomorrow',
  'last_month',
  'week',
  'month',
] as const);

export const windowsTaskScopes = Object.freeze(['work', 'personal', 'all'] as const);
export const windowsTaskFilters = Object.freeze(['overdue'] as const);
export const windowsCalendarFilters = Object.freeze(['free'] as const);
export const windowsShowDataFilters = Object.freeze(['overdue', 'free'] as const);
export const windowsTrainingMuscles = workoutMuscleGroups;

export const windowsStepsPeriods = Object.freeze(['today', 'week', 'month'] as const);
export const windowsSleepPeriods = Object.freeze(['week', 'month', 'last_month'] as const);
export const windowsTrainingPeriods = Object.freeze(['week', 'month', 'last_month'] as const);
export const windowsTasksPeriods = Object.freeze(['today', 'tomorrow'] as const);
export const windowsCalendarPeriods = Object.freeze(['today', 'tomorrow', 'week', 'month', 'last_month'] as const);
export const windowsCalendarFreePeriods = Object.freeze(['today', 'tomorrow'] as const);
export const windowsUsagePeriods = Object.freeze(['week', 'month', 'last_month'] as const);

export const WINDOWS_CONTROL_MAX_TARGETS = 40;
export const WINDOWS_CONTROL_MAX_RECENT = 10;
export const WINDOWS_CONTROL_MAX_ACTIONS_V2 = 8;
export const WINDOWS_CONTROL_MAX_LABEL_LENGTH = 120;
export const WINDOWS_CONTROL_MAX_SHOW_DATA_TOPICS = 7;
export const WINDOWS_DRAFT_TEXT_MAX_LENGTH = 4_000;
export const WINDOWS_NOTE_PATH_MAX_LENGTH = 180;
export const WINDOWS_NOTE_TITLE_MAX_LENGTH = 180;
export const WINDOWS_MUSCLE_MAX_LENGTH = 64;
export const WINDOWS_CALENDAR_FREE_MIN_MINUTES = 15;
export const WINDOWS_CALENDAR_FREE_MAX_MINUTES = 480;
export const WINDOWS_CALENDAR_FREE_MAX_SLOTS = 100;
export const WINDOWS_IANA_TIMEZONE_MAX_LENGTH = 64;

/** Decision provider hard limit on options per `choice` question. */
export const DECISION_CHOICE_MAX_OPTIONS = 255;
/** Bounded span budgets kept well below DECISION_CHOICE_MAX_OPTIONS (1 + 16 + 16 + 160 = 193 <= 255). */
export const OWNER_SPAN_MAX_QUOTES = 16;
export const OWNER_SPAN_MAX_BLOCKS = 16;
export const OWNER_SPAN_MAX_TOKENS = 160;
const OWNER_SPAN_STATE_PREVIEW_LIMIT = 200;

export type WindowsControlActionV1 = (typeof windowsControlActionsV1)[number];
export type WindowsControlActionV2 = (typeof windowsControlActionsV2)[number];
export type WindowsShowDataTopic = (typeof windowsShowDataTopics)[number];
export type WindowsNonNoteShowDataTopic = Exclude<WindowsShowDataTopic, 'note'>;
export type WindowsShowDataPeriod = (typeof windowsShowDataPeriods)[number];
export type WindowsCalendarFreePeriod = (typeof windowsCalendarFreePeriods)[number];
export type WindowsTaskScope = (typeof windowsTaskScopes)[number];
export type WindowsTaskFilter = (typeof windowsTaskFilters)[number];
export type WindowsCalendarFilter = (typeof windowsCalendarFilters)[number];
export type WindowsShowDataFilter = (typeof windowsShowDataFilters)[number];
export type WindowsTrainingMuscle = (typeof windowsTrainingMuscles)[number];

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

export interface WindowsControlEntryV2 {
  readonly ref: string;
  readonly label: string;
  readonly actions: readonly WindowsControlActionV2[];
  readonly checked?: boolean;
}

export interface WindowsShowDataCapability {
  readonly topic: WindowsShowDataTopic;
  readonly periods?: readonly WindowsShowDataPeriod[];
  readonly scopes?: readonly WindowsTaskScope[];
  readonly filters?: readonly WindowsShowDataFilter[];
  readonly muscle?: true;
}

export interface WindowsControlContextV2 {
  readonly version: typeof windowsControlVersionV2;
  readonly revision: string;
  readonly surface: string;
  readonly targets: readonly WindowsControlEntryV2[];
  readonly recent: readonly WindowsControlEntryV2[];
  readonly showData?: readonly WindowsShowDataCapability[];
}

export interface WindowsAppDecisionSnapshot {
  readonly windows?: readonly WorkspaceSnapshotWindow[];
  readonly contextPanelOpen?: boolean;
  readonly controlContext?: unknown;
}

/**
 * Executable `control` command plan without `commandId`.
 * Caller mints `commandId` at dispatch time.
 */
export interface WindowsControlCommandPlan {
  readonly operation: 'control';
  readonly target?: 'desktop';
  readonly revision: string;
  readonly ref: string;
  readonly action: WindowsControlActionV2;
  readonly text?: string;
  readonly match?: string;
  readonly relativeRef?: string;
}

/**
 * Executable wire `show-data` command plan (without `commandId`) for ordinary non-note topics.
 * Never carries `filter: 'free'`, `availability`, or `durationMinutes`.
 */
export interface WindowsShowDataCommandPlan {
  readonly operation: 'show-data';
  readonly target?: 'desktop';
  readonly topic: WindowsNonNoteShowDataTopic;
  readonly period?: WindowsShowDataPeriod;
  readonly muscle?: string;
  readonly scope?: WindowsTaskScope;
  readonly filter?: WindowsTaskFilter;
}

/**
 * Executable wire `show-data` command plan (without `commandId`) for calendar free slots.
 * `availability` MUST be populated strictly by the server from `calendar_find_free_slots`.
 */
export interface WindowsCalendarFreeShowDataCommandPlan {
  readonly operation: 'show-data';
  readonly target?: 'desktop';
  readonly topic: 'calendar';
  readonly period: WindowsCalendarFreePeriod;
  readonly filter: 'free';
  readonly availability: WindowsCalendarAvailability;
}

/**
 * Structural calendar free-time lookup handed to the separate authoritative server resolver.
 * Never carries model- or owner-supplied `availability` or `timeZone`.
 * `durationMinutes` is server-only (15..480 whole minutes) and never sent directly on the wire.
 */
export interface WindowsCalendarFreeDataLookup {
  readonly operation: 'show-data';
  readonly target?: 'desktop';
  readonly topic: 'calendar';
  readonly period: WindowsCalendarFreePeriod;
  readonly filter: 'free';
  readonly durationMinutes?: number;
}

/**
 * Executable wire `show-data` command plan (without `commandId`) for a resolved note.
 * Produced only after the separate authoritative resolver supplies a validated `notePath`.
 */
export interface WindowsNoteShowDataCommandPlan {
  readonly operation: 'show-data';
  readonly target?: 'desktop';
  readonly topic: 'note';
  readonly notePath: string;
}

/**
 * Structural note lookup handed to the separate authoritative resolver.
 * Never carries a model-supplied `notePath`.
 */
export type WindowsNoteDataLookup =
  | { readonly topic: 'note'; readonly period: 'yesterday' }
  | { readonly topic: 'note'; readonly noteTitle: string };

export type WindowsShowDataPlanRequest =
  | WindowsShowDataCommandPlan
  | WindowsCalendarFreeDataLookup
  | WindowsNoteDataLookup;

export type WindowsShowDataWireCommand =
  | WindowsShowDataCommandPlan
  | WindowsCalendarFreeShowDataCommandPlan
  | WindowsNoteShowDataCommandPlan;

export type WindowsControlContextValidation =
  | { readonly status: 'v2'; readonly context: WindowsControlContextV2 }
  | { readonly status: 'missing' }
  | { readonly status: 'v1' }
  | { readonly status: 'invalid_v2'; readonly reason: string };

export interface OwnerTextSpanCandidate {
  readonly id: string;
  readonly kind: 'quote' | 'block' | 'token';
  readonly text: string;
  readonly stateText: string;
  readonly start: number;
  readonly end: number;
  readonly exceedsDraftLimit: boolean;
}

export interface OwnerTextSpans {
  readonly sourceText: string;
  readonly quoted: readonly OwnerTextSpanCandidate[];
  readonly blocks: readonly OwnerTextSpanCandidate[];
  readonly tokens: readonly OwnerTextSpanCandidate[];
  readonly quotedTruncated: boolean;
  readonly blocksTruncated: boolean;
  readonly tokensTruncated: boolean;
  readonly totalTokens: number;
}

const tokenPattern = /^[A-Za-z0-9_-]{1,64}$/;
const surfacePattern = /^[a-z][a-z0-9-]{0,39}$/;
const notePathDrivePattern = /^[A-Za-z]:/u;
const notePathForbiddenQueryCharsPattern = /[?#%]/u;
const notePathMdSuffixPattern = /\.md$/iu;
const canonicalUtcIsoMillisPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ianaTimeZoneSyntaxPattern = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

function hasStrictControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasDraftForbiddenControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasNotePathForbiddenControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

const actionV2Set = new Set<string>(windowsControlActionsV2);
const showDataTopicSet = new Set<string>(windowsShowDataTopics);
const taskScopeSet = new Set<string>(windowsTaskScopes);
const taskFilterSet = new Set<string>(windowsTaskFilters);
const calendarFilterSet = new Set<string>(windowsCalendarFilters);
const calendarFreePeriodSet = new Set<string>(windowsCalendarFreePeriods);
const layoutActionSet = new Set<string>(windowsLayoutActions);

const allowedPeriodsByTopic: Readonly<Record<WindowsNonNoteShowDataTopic, ReadonlySet<string>>> = Object.freeze({
  steps: new Set<string>(windowsStepsPeriods),
  sleep: new Set<string>(windowsSleepPeriods),
  training: new Set<string>(windowsTrainingPeriods),
  tasks: new Set<string>(windowsTasksPeriods),
  calendar: new Set<string>(windowsCalendarPeriods),
  usage: new Set<string>(windowsUsagePeriods),
});

const controlContextV2Keys = new Set(['version', 'revision', 'surface', 'targets', 'recent', 'showData']);
const controlEntryV2Keys = new Set(['ref', 'label', 'actions', 'checked']);
const showDataCapabilityKeys = new Set(['topic', 'periods', 'scopes', 'filters', 'muscle']);
const availabilityKeys = new Set(['timeZone', 'start', 'end', 'minimumMinutes', 'slots']);
const availabilitySlotKeys = new Set(['start', 'end']);
const showDataWireKeys = new Set([
  'operation',
  'target',
  'topic',
  'period',
  'muscle',
  'scope',
  'filter',
  'notePath',
  'availability',
]);
const controlWireKeys = new Set([
  'operation',
  'target',
  'revision',
  'ref',
  'action',
  'text',
  'match',
  'relativeRef',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidWindowsControlToken(value: unknown): value is string {
  return typeof value === 'string' && tokenPattern.test(value);
}

export function isValidWindowsControlSurface(value: unknown): value is string {
  return typeof value === 'string' && surfacePattern.test(value);
}

export function isValidWindowsControlLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= WINDOWS_CONTROL_MAX_LABEL_LENGTH &&
    value.trim().length > 0 &&
    !hasStrictControlChars(value)
  );
}

/**
 * Validates draft `text` and `match` payloads per #2563:
 * 1..4000 JS UTF-16 code units, nonblank, allow LF/CR/tab, no other C0 or DEL.
 * Preserves exact supplied text (never trims).
 */
export function isValidWindowsDraftText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= WINDOWS_DRAFT_TEXT_MAX_LENGTH &&
    value.trim().length > 0 &&
    !hasDraftForbiddenControlChars(value)
  );
}

export function isValidWindowsMuscle(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= WINDOWS_MUSCLE_MAX_LENGTH &&
    value.trim().length > 0 &&
    !hasStrictControlChars(value)
  );
}

/**
 * Validates a structural `noteTitle` extracted from the owner's message.
 * Rejects path separators, traversal segments, query characters, and control chars
 * so a hostile title cannot smuggle a raw vault path.
 */
export function isValidWindowsNoteTitle(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > WINDOWS_NOTE_TITLE_MAX_LENGTH ||
    value.trim().length === 0 ||
    hasNotePathForbiddenControlChars(value)
  ) {
    return false;
  }
  if (
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    notePathDrivePattern.test(value) ||
    notePathForbiddenQueryCharsPattern.test(value) ||
    notePathMdSuffixPattern.test(value.trim())
  ) {
    return false;
  }
  return true;
}

/**
 * Validates a resolved `notePath` per #2563:
 * NFC vault-relative path <= 180, slash-separated, case-insensitive `.md` suffix,
 * no absolute/drive/backslash, no empty/./../hidden segments, no controls, no `?#%`.
 */
export function isValidWindowsNotePath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length < 4 ||
    value.length > WINDOWS_NOTE_PATH_MAX_LENGTH ||
    value.normalize('NFC') !== value ||
    !notePathMdSuffixPattern.test(value) ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    notePathDrivePattern.test(value) ||
    notePathForbiddenQueryCharsPattern.test(value) ||
    hasNotePathForbiddenControlChars(value)
  ) {
    return false;
  }
  const segments = value.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (
      segment === undefined ||
      segment.length === 0 ||
      segment.trim().length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.startsWith('.')
    ) {
      return false;
    }
    if (index === segments.length - 1) {
      const stem = segment.slice(0, -3);
      if (stem.trim().length === 0) return false;
    }
  }
  return true;
}

/**
 * Builds the wire `show-data` command (without `commandId`) once the separate
 * authoritative resolver has resolved a note request to a concrete `notePath`.
 */
export function buildNoteShowDataCommand(
  notePath: string,
  options?: { readonly target?: 'desktop' },
): WindowsNoteShowDataCommandPlan | null {
  if (!isValidWindowsNotePath(notePath)) return null;
  if (options?.target !== undefined && options.target !== 'desktop') return null;
  return Object.freeze({
    operation: 'show-data',
    ...(options?.target === 'desktop' ? { target: 'desktop' as const } : {}),
    topic: 'note',
    notePath,
  });
}

export function isValidWindowsFreeDurationMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= WINDOWS_CALENDAR_FREE_MIN_MINUTES &&
    value <= WINDOWS_CALENDAR_FREE_MAX_MINUTES
  );
}

export function isCanonicalUtcIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !canonicalUtcIsoMillisPattern.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString() === value;
}

export function isValidIanaTimeZone(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > WINDOWS_IANA_TIMEZONE_MAX_LENGTH ||
    value.trim() !== value ||
    hasStrictControlChars(value) ||
    !ianaTimeZoneSyntaxPattern.test(value)
  ) {
    return false;
  }
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    if (typeof resolved !== 'string' || resolved.length === 0) return false;
    if (resolved.startsWith('+') || resolved.startsWith('-')) return false;
    return true;
  } catch {
    return false;
  }
}

interface LocalCalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function getLocalCalendarDate(ms: number, timeZone: string): LocalCalendarDate | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    let year: number | undefined;
    let month: number | undefined;
    let day: number | undefined;
    for (const part of parts) {
      if (part.type === 'year') year = Number(part.value);
      else if (part.type === 'month') month = Number(part.value);
      else if (part.type === 'day') day = Number(part.value);
    }
    if (
      year === undefined ||
      month === undefined ||
      day === undefined ||
      !Number.isInteger(year) ||
      !Number.isInteger(month) ||
      !Number.isInteger(day)
    ) {
      return null;
    }
    return { year, month, day };
  } catch {
    return null;
  }
}

function sameLocalCalendarDate(a: LocalCalendarDate, b: LocalCalendarDate): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

function isNextLocalCalendarDate(day: LocalCalendarDate, nextDay: LocalCalendarDate): boolean {
  return Date.UTC(day.year, day.month - 1, day.day + 1) === Date.UTC(nextDay.year, nextDay.month - 1, nextDay.day);
}

/**
 * Verifies that `[startIso, endIso)` spans exactly one owner-local calendar day in `timeZone`,
 * accurately handling 23h spring-forward, 24h normal, and 25h fall-back DST transitions.
 */
export function isOneOwnerLocalDayRange(startIso: string, endIso: string, timeZone: string): boolean {
  if (!isCanonicalUtcIsoTimestamp(startIso) || !isCanonicalUtcIsoTimestamp(endIso) || !isValidIanaTimeZone(timeZone)) {
    return false;
  }
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (endMs <= startMs) return false;
  // Sanity bound: even extreme DST shifts stay within 20h..28h for one local day.
  const spanMs = endMs - startMs;
  if (spanMs < 20 * 3_600_000 || spanMs > 28 * 3_600_000) return false;

  const startDate = getLocalCalendarDate(startMs, timeZone);
  const beforeStartDate = getLocalCalendarDate(startMs - 1, timeZone);
  const beforeEndDate = getLocalCalendarDate(endMs - 1, timeZone);
  const endDate = getLocalCalendarDate(endMs, timeZone);
  if (!startDate || !beforeStartDate || !beforeEndDate || !endDate) return false;

  return (
    isNextLocalCalendarDate(beforeStartDate, startDate) &&
    sameLocalCalendarDate(beforeEndDate, startDate) &&
    isNextLocalCalendarDate(startDate, endDate)
  );
}

export type WindowsCalendarAvailabilityValidation =
  | { readonly ok: true; readonly value: WindowsCalendarAvailability }
  | { readonly ok: false; readonly reason: string };

/**
 * Strictly validates server-populated `availability` for `show-data` (`topic: 'calendar', filter: 'free'`).
 * Never includes timestamps, titles, IDs, or event details in returned error reasons.
 */
export function validateWindowsCalendarAvailability(value: unknown): WindowsCalendarAvailabilityValidation {
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'availability_not_object' };
  }
  if (!Object.keys(value).every((key) => availabilityKeys.has(key))) {
    return { ok: false, reason: 'unexpected_availability_key' };
  }
  if (!isValidIanaTimeZone(value.timeZone)) {
    return { ok: false, reason: 'invalid_availability_timezone' };
  }
  if (!isCanonicalUtcIsoTimestamp(value.start) || !isCanonicalUtcIsoTimestamp(value.end)) {
    return { ok: false, reason: 'invalid_availability_timestamp' };
  }
  if (!isOneOwnerLocalDayRange(value.start, value.end, value.timeZone)) {
    return { ok: false, reason: 'invalid_availability_day_range' };
  }
  if (!isValidWindowsFreeDurationMinutes(value.minimumMinutes)) {
    return { ok: false, reason: 'invalid_availability_minimum_minutes' };
  }
  if (!Array.isArray(value.slots) || value.slots.length > WINDOWS_CALENDAR_FREE_MAX_SLOTS) {
    return { ok: false, reason: 'invalid_availability_slots_array' };
  }

  const rangeStartMs = Date.parse(value.start);
  const rangeEndMs = Date.parse(value.end);
  const minDurationMs = value.minimumMinutes * 60_000;
  let prevEndMs: number | null = null;
  const validatedSlots: WindowsCalendarAvailabilitySlot[] = [];

  for (const rawSlot of value.slots) {
    if (!isPlainRecord(rawSlot) || !Object.keys(rawSlot).every((key) => availabilitySlotKeys.has(key))) {
      return { ok: false, reason: 'invalid_availability_slot_object' };
    }
    if (!isCanonicalUtcIsoTimestamp(rawSlot.start) || !isCanonicalUtcIsoTimestamp(rawSlot.end)) {
      return { ok: false, reason: 'invalid_availability_slot_timestamp' };
    }
    const slotStartMs = Date.parse(rawSlot.start);
    const slotEndMs = Date.parse(rawSlot.end);
    if (slotStartMs < rangeStartMs || slotEndMs > rangeEndMs) {
      return { ok: false, reason: 'availability_slot_out_of_range' };
    }
    if (slotEndMs <= slotStartMs || slotEndMs - slotStartMs < minDurationMs) {
      return { ok: false, reason: 'availability_slot_below_minimum_minutes' };
    }
    if (prevEndMs !== null && slotStartMs < prevEndMs) {
      return { ok: false, reason: 'availability_slots_unsorted_or_overlapping' };
    }
    prevEndMs = slotEndMs;
    validatedSlots.push(Object.freeze({ start: rawSlot.start, end: rawSlot.end }));
  }

  return {
    ok: true,
    value: Object.freeze({
      timeZone: value.timeZone,
      start: value.start,
      end: value.end,
      minimumMinutes: value.minimumMinutes,
      slots: Object.freeze(validatedSlots),
    }),
  };
}

export function isValidWindowsCalendarAvailability(value: unknown): value is WindowsCalendarAvailability {
  return validateWindowsCalendarAvailability(value).ok;
}

/**
 * Builds the wire `show-data` command (without `commandId`) for calendar free slots
 * ONLY after the server populates `availability` from `calendar_find_free_slots`.
 */
export function buildCalendarFreeShowDataCommand(
  period: WindowsCalendarFreePeriod,
  availability: WindowsCalendarAvailability,
  options?: { readonly target?: 'desktop' },
): WindowsCalendarFreeShowDataCommandPlan | null {
  if (!calendarFreePeriodSet.has(period)) return null;
  if (options?.target !== undefined && options.target !== 'desktop') return null;
  const checked = validateWindowsCalendarAvailability(availability);
  if (!checked.ok) return null;
  return Object.freeze({
    operation: 'show-data',
    ...(options?.target === 'desktop' ? { target: 'desktop' as const } : {}),
    topic: 'calendar',
    period,
    filter: 'free',
    availability: checked.value,
  });
}

export type WindowsShowDataWireCommandValidation =
  | { readonly ok: true; readonly value: WindowsShowDataWireCommand }
  | { readonly ok: false; readonly reason: string };

/**
 * Validates any wire `show-data` command (without `commandId`).
 * Requires `availability` ONLY for `topic: 'calendar', filter: 'free', period: 'today' | 'tomorrow'`
 * and strictly rejects `availability` on every other command.
 */
export function validateWindowsShowDataWireCommand(value: unknown): WindowsShowDataWireCommandValidation {
  if (!isPlainRecord(value)) return { ok: false, reason: 'show_data_command_not_object' };
  if (!Object.keys(value).every((key) => showDataWireKeys.has(key))) {
    return { ok: false, reason: 'unexpected_show_data_command_key' };
  }
  if (value.operation !== 'show-data') return { ok: false, reason: 'invalid_show_data_operation' };
  if (value.target !== undefined && value.target !== 'desktop') {
    return { ok: false, reason: 'invalid_show_data_target' };
  }
  const target = value.target === 'desktop' ? ('desktop' as const) : undefined;

  if (typeof value.topic !== 'string' || !showDataTopicSet.has(value.topic)) {
    return { ok: false, reason: 'invalid_show_data_topic' };
  }
  const topic = value.topic as WindowsShowDataTopic;

  if (topic === 'note') {
    if (
      value.availability !== undefined ||
      value.period !== undefined ||
      value.muscle !== undefined ||
      value.scope !== undefined ||
      value.filter !== undefined
    ) {
      return { ok: false, reason: 'unexpected_note_command_field' };
    }
    if (!isValidWindowsNotePath(value.notePath)) {
      return { ok: false, reason: 'invalid_note_path' };
    }
    return {
      ok: true,
      value: Object.freeze({
        operation: 'show-data',
        ...(target ? { target } : {}),
        topic: 'note',
        notePath: value.notePath,
      }),
    };
  }

  if (value.notePath !== undefined) {
    return { ok: false, reason: 'unexpected_note_path' };
  }

  const isCalendarFree = topic === 'calendar' && value.filter === 'free';
  if (isCalendarFree) {
    if (value.muscle !== undefined || value.scope !== undefined) {
      return { ok: false, reason: 'unexpected_calendar_free_field' };
    }
    if (typeof value.period !== 'string' || !calendarFreePeriodSet.has(value.period)) {
      return { ok: false, reason: 'invalid_calendar_free_period' };
    }
    const checkedAvailability = validateWindowsCalendarAvailability(value.availability);
    if (!checkedAvailability.ok) {
      return { ok: false, reason: checkedAvailability.reason };
    }
    return {
      ok: true,
      value: Object.freeze({
        operation: 'show-data',
        ...(target ? { target } : {}),
        topic: 'calendar',
        period: value.period as WindowsCalendarFreePeriod,
        filter: 'free',
        availability: checkedAvailability.value,
      }),
    };
  }

  // Strictly reject availability on every non-calendar-free command!
  if (value.availability !== undefined) {
    return { ok: false, reason: 'availability_not_allowed_on_command' };
  }

  const allowedPeriods = allowedPeriodsByTopic[topic];
  let period: WindowsShowDataPeriod | undefined;
  if (value.period !== undefined) {
    if (typeof value.period !== 'string' || !allowedPeriods.has(value.period)) {
      return { ok: false, reason: 'invalid_show_data_period' };
    }
    period = value.period as WindowsShowDataPeriod;
  }

  let scope: WindowsTaskScope | undefined;
  if (value.scope !== undefined) {
    if (topic !== 'tasks' || typeof value.scope !== 'string' || !taskScopeSet.has(value.scope)) {
      return { ok: false, reason: 'invalid_show_data_scope' };
    }
    scope = value.scope as WindowsTaskScope;
  }

  let filter: WindowsTaskFilter | undefined;
  if (value.filter !== undefined) {
    if (topic !== 'tasks' || typeof value.filter !== 'string' || !taskFilterSet.has(value.filter)) {
      return { ok: false, reason: 'invalid_show_data_filter' };
    }
    if (period !== undefined) {
      return { ok: false, reason: 'tasks_period_and_overdue_conflict' };
    }
    filter = value.filter as WindowsTaskFilter;
  }

  let muscle: string | undefined;
  if (value.muscle !== undefined) {
    if (topic !== 'training' || !isValidWindowsMuscle(value.muscle)) {
      return { ok: false, reason: 'invalid_show_data_muscle' };
    }
    muscle = value.muscle;
  }

  return {
    ok: true,
    value: Object.freeze({
      operation: 'show-data',
      ...(target ? { target } : {}),
      topic,
      ...(period ? { period } : {}),
      ...(muscle ? { muscle } : {}),
      ...(scope ? { scope } : {}),
      ...(filter ? { filter } : {}),
    }),
  };
}

/**
 * Validates that a `control` command plan (without `commandId`) carries only allowed control keys
 * and never carries `availability` or `show-data` fields.
 */
export function validateWindowsControlCommandPlan(
  value: unknown,
): { readonly ok: true; readonly value: WindowsControlCommandPlan } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(value)) return { ok: false, reason: 'control_command_not_object' };
  if ('availability' in value) return { ok: false, reason: 'availability_not_allowed_on_command' };
  if (!Object.keys(value).every((key) => controlWireKeys.has(key))) {
    return { ok: false, reason: 'unexpected_control_command_key' };
  }
  if (value.operation !== 'control') return { ok: false, reason: 'invalid_control_operation' };
  if (value.target !== undefined && value.target !== 'desktop') {
    return { ok: false, reason: 'invalid_control_target' };
  }
  if (!isValidWindowsControlToken(value.revision) || !isValidWindowsControlToken(value.ref)) {
    return { ok: false, reason: 'invalid_control_tokens' };
  }
  if (typeof value.action !== 'string' || !actionV2Set.has(value.action)) {
    return { ok: false, reason: 'invalid_control_action' };
  }
  if (value.text !== undefined && !isValidWindowsDraftText(value.text)) {
    return { ok: false, reason: 'invalid_control_text' };
  }
  if (value.match !== undefined && !isValidWindowsDraftText(value.match)) {
    return { ok: false, reason: 'invalid_control_match' };
  }
  if (value.relativeRef !== undefined && !isValidWindowsControlToken(value.relativeRef)) {
    return { ok: false, reason: 'invalid_control_relative_ref' };
  }
  return {
    ok: true,
    value: Object.freeze({
      operation: 'control',
      ...(value.target === 'desktop' ? { target: 'desktop' as const } : {}),
      revision: value.revision,
      ref: value.ref,
      action: value.action as WindowsControlActionV2,
      ...(typeof value.text === 'string' ? { text: value.text } : {}),
      ...(typeof value.match === 'string' ? { match: value.match } : {}),
      ...(typeof value.relativeRef === 'string' ? { relativeRef: value.relativeRef } : {}),
    }),
  };
}

export function isLayoutWidgetEntry(entry: WindowsControlEntryV2): boolean {
  return entry.actions.some((action) => layoutActionSet.has(action));
}

function validateControlEntriesV2(
  value: unknown,
  maxEntries: number,
  listName: 'targets' | 'recent',
): { readonly ok: true; readonly entries: readonly WindowsControlEntryV2[] } | { readonly ok: false; readonly reason: string } {
  if (!Array.isArray(value) || value.length > maxEntries) {
    return { ok: false, reason: `invalid_${listName}_array` };
  }
  const seenRefs = new Set<string>();
  const validated: WindowsControlEntryV2[] = [];
  for (const rawEntry of value) {
    if (!isPlainRecord(rawEntry)) {
      return { ok: false, reason: `invalid_${listName}_entry` };
    }
    if (!Object.keys(rawEntry).every((key) => controlEntryV2Keys.has(key))) {
      return { ok: false, reason: `unexpected_${listName}_entry_key` };
    }
    if (!isValidWindowsControlToken(rawEntry.ref) || seenRefs.has(rawEntry.ref)) {
      return { ok: false, reason: `invalid_or_duplicate_${listName}_ref` };
    }
    if (!isValidWindowsControlLabel(rawEntry.label)) {
      return { ok: false, reason: `invalid_${listName}_label` };
    }
    if (
      !Array.isArray(rawEntry.actions) ||
      rawEntry.actions.length < 1 ||
      rawEntry.actions.length > WINDOWS_CONTROL_MAX_ACTIONS_V2
    ) {
      return { ok: false, reason: `invalid_${listName}_actions_length` };
    }
    const actionSet = new Set<WindowsControlActionV2>();
    for (const rawAction of rawEntry.actions) {
      if (typeof rawAction !== 'string' || !actionV2Set.has(rawAction) || actionSet.has(rawAction as WindowsControlActionV2)) {
        return { ok: false, reason: `invalid_or_duplicate_${listName}_action` };
      }
      actionSet.add(rawAction as WindowsControlActionV2);
    }
    const hasEnable = actionSet.has('enable');
    const hasDisable = actionSet.has('disable');
    if (hasEnable || hasDisable) {
      if (!hasEnable || !hasDisable) {
        return { ok: false, reason: `incomplete_toggle_actions_in_${listName}` };
      }
      if (typeof rawEntry.checked !== 'boolean') {
        return { ok: false, reason: `missing_toggle_checked_in_${listName}` };
      }
    } else if (rawEntry.checked !== undefined) {
      return { ok: false, reason: `unexpected_checked_on_non_toggle_in_${listName}` };
    }

    seenRefs.add(rawEntry.ref);
    validated.push({
      ref: rawEntry.ref,
      label: rawEntry.label,
      actions: Object.freeze([...actionSet]),
      ...(typeof rawEntry.checked === 'boolean' ? { checked: rawEntry.checked } : {}),
    });
  }
  return { ok: true, entries: Object.freeze(validated) };
}

function validateUniqueStringList<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
): readonly T[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const seen = new Set<T>();
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.has(item) || seen.has(item as T)) {
      return null;
    }
    seen.add(item as T);
  }
  return Object.freeze([...seen]);
}

function validateShowDataV2(
  value: unknown,
): { readonly ok: true; readonly showData: readonly WindowsShowDataCapability[] | undefined } | { readonly ok: false; readonly reason: string } {
  if (value === undefined) return { ok: true, showData: undefined };
  if (!Array.isArray(value) || value.length > WINDOWS_CONTROL_MAX_SHOW_DATA_TOPICS) {
    return { ok: false, reason: 'invalid_show_data_array' };
  }
  const seenTopics = new Set<WindowsShowDataTopic>();
  const validated: WindowsShowDataCapability[] = [];
  for (const rawItem of value) {
    if (!isPlainRecord(rawItem) || !Object.keys(rawItem).every((key) => showDataCapabilityKeys.has(key))) {
      return { ok: false, reason: 'invalid_show_data_entry' };
    }
    if (typeof rawItem.topic !== 'string' || !showDataTopicSet.has(rawItem.topic)) {
      return { ok: false, reason: 'invalid_show_data_topic' };
    }
    const topic = rawItem.topic as WindowsShowDataTopic;
    if (seenTopics.has(topic)) {
      return { ok: false, reason: 'duplicate_show_data_topic' };
    }
    seenTopics.add(topic);

    if (topic === 'note') {
      if (
        rawItem.periods !== undefined ||
        rawItem.scopes !== undefined ||
        rawItem.filters !== undefined ||
        rawItem.muscle !== undefined
      ) {
        return { ok: false, reason: 'unexpected_note_show_data_options' };
      }
      validated.push(Object.freeze({ topic: 'note' }));
      continue;
    }

    let periods: readonly WindowsShowDataPeriod[] | undefined;
    if (rawItem.periods !== undefined) {
      const topicAllowedPeriods = allowedPeriodsByTopic[topic];
      const checked = validateUniqueStringList<WindowsShowDataPeriod>(rawItem.periods, topicAllowedPeriods);
      if (!checked) return { ok: false, reason: 'invalid_show_data_periods' };
      periods = checked;
    }

    let scopes: readonly WindowsTaskScope[] | undefined;
    if (rawItem.scopes !== undefined) {
      if (topic !== 'tasks') return { ok: false, reason: 'unexpected_show_data_scopes' };
      const checked = validateUniqueStringList<WindowsTaskScope>(rawItem.scopes, taskScopeSet);
      if (!checked) return { ok: false, reason: 'invalid_show_data_scopes' };
      scopes = checked;
    }

    let filters: readonly WindowsShowDataFilter[] | undefined;
    if (rawItem.filters !== undefined) {
      if (topic === 'tasks') {
        const checked = validateUniqueStringList<WindowsTaskFilter>(rawItem.filters, taskFilterSet);
        if (!checked) return { ok: false, reason: 'invalid_show_data_filters' };
        filters = checked;
      } else if (topic === 'calendar') {
        const checked = validateUniqueStringList<WindowsCalendarFilter>(rawItem.filters, calendarFilterSet);
        if (!checked) return { ok: false, reason: 'invalid_show_data_filters' };
        filters = checked;
      } else {
        return { ok: false, reason: 'unexpected_show_data_filters' };
      }
    }

    let muscle: true | undefined;
    if (rawItem.muscle !== undefined) {
      if (topic !== 'training' || rawItem.muscle !== true) {
        return { ok: false, reason: 'invalid_show_data_muscle' };
      }
      muscle = true;
    }

    validated.push(
      Object.freeze({
        topic,
        ...(periods ? { periods } : {}),
        ...(scopes ? { scopes } : {}),
        ...(filters ? { filters } : {}),
        ...(muscle ? { muscle } : {}),
      }),
    );
  }
  return { ok: true, showData: Object.freeze(validated) };
}

/**
 * Validates `snapshot.controlContext` against the #2563 v2 contract.
 * Distinguishes missing, v1 (unversioned), valid v2, and invalid v2.
 */
export function validateWindowsControlContextV2(value: unknown): WindowsControlContextValidation {
  if (value === undefined || value === null) return { status: 'missing' };
  if (!isPlainRecord(value)) return { status: 'invalid_v2', reason: 'control_context_not_object' };
  if (value.version === undefined) return { status: 'v1' };
  if (value.version !== windowsControlVersionV2) {
    return { status: 'invalid_v2', reason: 'unsupported_control_context_version' };
  }
  if (!Object.keys(value).every((key) => controlContextV2Keys.has(key))) {
    return { status: 'invalid_v2', reason: 'unexpected_control_context_key' };
  }
  if (!isValidWindowsControlToken(value.revision)) {
    return { status: 'invalid_v2', reason: 'invalid_revision' };
  }
  if (!isValidWindowsControlSurface(value.surface)) {
    return { status: 'invalid_v2', reason: 'invalid_surface' };
  }
  const targets = validateControlEntriesV2(value.targets, WINDOWS_CONTROL_MAX_TARGETS, 'targets');
  if (!targets.ok) return { status: 'invalid_v2', reason: targets.reason };

  const recent = validateControlEntriesV2(value.recent, WINDOWS_CONTROL_MAX_RECENT, 'recent');
  if (!recent.ok) return { status: 'invalid_v2', reason: recent.reason };

  const showData = validateShowDataV2(value.showData);
  if (!showData.ok) return { status: 'invalid_v2', reason: showData.reason };

  return {
    status: 'v2',
    context: Object.freeze({
      version: windowsControlVersionV2,
      revision: value.revision,
      surface: value.surface,
      targets: targets.entries,
      recent: recent.entries,
      ...(showData.showData !== undefined ? { showData: showData.showData } : {}),
    }),
  };
}

export function isWindowsControlContextV2(value: unknown): value is WindowsControlContextV2 {
  return validateWindowsControlContextV2(value).status === 'v2';
}

export interface SnapshotSelectionExtraction {
  readonly text?: string;
  readonly activeWindowViewId?: string;
  readonly selectionInvalidReason?: 'too_long' | 'forbidden_controls' | 'ambiguous_windows';
}

/**
 * Extracts real bounded `selection` from the originating snapshot's front window.
 * Never reads or forwards `window.content` (draft body contents).
 */
export function extractRealSnapshotSelection(
  snapshot: WindowsAppDecisionSnapshot | undefined,
): SnapshotSelectionExtraction {
  const windows = snapshot?.windows;
  if (!Array.isArray(windows) || windows.length === 0) return {};

  const visibleWindows = windows.filter((window) => window.state !== 'minimised');
  const frontWindow = visibleWindows.find((window) => window.front === true);

  let selectedWindow: WorkspaceSnapshotWindow | undefined = frontWindow;
  if (!selectedWindow) {
    const withSelection = visibleWindows.filter(
      (window) => typeof window.selection === 'string' && window.selection.trim().length > 0,
    );
    if (withSelection.length === 1) {
      selectedWindow = withSelection[0];
    } else if (withSelection.length > 1) {
      return { selectionInvalidReason: 'ambiguous_windows' };
    } else if (visibleWindows.length === 1) {
      selectedWindow = visibleWindows[0];
    }
  }

  if (!selectedWindow) return {};
  const activeWindowViewId = selectedWindow.viewId;
  if (typeof selectedWindow.selection !== 'string' || selectedWindow.selection.trim().length === 0) {
    return { activeWindowViewId };
  }
  if (selectedWindow.selection.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH) {
    return { activeWindowViewId, selectionInvalidReason: 'too_long' };
  }
  if (hasDraftForbiddenControlChars(selectedWindow.selection)) {
    return { activeWindowViewId, selectionInvalidReason: 'forbidden_controls' };
  }
  return {
    activeWindowViewId,
    text: selectedWindow.selection,
  };
}

function formatStatePreview(text: string): string {
  if (text.length <= OWNER_SPAN_STATE_PREVIEW_LIMIT) return text;
  return `${text.slice(0, OWNER_SPAN_STATE_PREVIEW_LIMIT)}... [utf16_length=${text.length}]`;
}

const outerPunctuationChars = new Set([
  '.', ',', '!', '?', ';', ':', '(', ')', '[', ']', '{', '}',
  '"', "'", '“', '”', '‘', '’', '«', '»', '`',
]);

function isWordBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/u.test(ch) || outerPunctuationChars.has(ch);
}

/**
 * Extracts exact verbatim candidate spans from the owner's message using purely
 * structural/lexical boundaries (quotes, multiline blocks, token offsets).
 * Zero language or keyword routing.
 */
export function extractOwnerTextSpans(ownerText: string): OwnerTextSpans {
  const quoted: OwnerTextSpanCandidate[] = [];
  let quotedTruncated = false;

  const quotePairs: readonly (readonly [string, string, boolean])[] = [
    ['"', '"', false],
    ['“', '”', false],
    ['«', '»', false],
    ['`', '`', false],
    ["'", "'", true],
  ];

  const seenQuoteRanges = new Set<string>();
  let cursor = 0;
  while (cursor < ownerText.length) {
    const ch = ownerText[cursor];
    const pair = quotePairs.find(([open]) => open === ch);
    if (!pair) {
      cursor += 1;
      continue;
    }
    const [, close, requireWordBoundary] = pair;
    if (requireWordBoundary && !isWordBoundaryChar(ownerText[cursor - 1])) {
      cursor += 1;
      continue;
    }
    let endIndex = -1;
    let search = cursor + 1;
    while (search < ownerText.length) {
      if (ownerText[search] === close) {
        if (!requireWordBoundary || isWordBoundaryChar(ownerText[search + 1])) {
          endIndex = search;
          break;
        }
      }
      search += 1;
    }
    if (endIndex === -1) {
      cursor += 1;
      continue;
    }
    const innerStart = cursor + 1;
    const innerEnd = endIndex;
    const inner = ownerText.slice(innerStart, innerEnd);
    if (inner.length > 0) {
      const rangeKey = `${innerStart}:${innerEnd}`;
      if (!seenQuoteRanges.has(rangeKey)) {
        seenQuoteRanges.add(rangeKey);
        if (quoted.length < OWNER_SPAN_MAX_QUOTES) {
          const exceedsDraftLimit = inner.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH;
          quoted.push({
            id: `quote_${quoted.length}`,
            kind: 'quote',
            text: inner,
            stateText: exceedsDraftLimit ? formatStatePreview(inner) : inner,
            start: innerStart,
            end: innerEnd,
            exceedsDraftLimit,
          });
        } else {
          quotedTruncated = true;
        }
      }
    }
    cursor = endIndex + 1;
  }

  // Multiline block candidates: preserve exact line tails and individual lines
  const blocks: OwnerTextSpanCandidate[] = [];
  let blocksTruncated = false;
  if (ownerText.includes('\n') || ownerText.includes('\r')) {
    const lineStarts: number[] = [0];
    for (let i = 0; i < ownerText.length; i += 1) {
      if (ownerText[i] === '\r') {
        if (ownerText[i + 1] === '\n') i += 1;
        if (i + 1 < ownerText.length) lineStarts.push(i + 1);
      } else if (ownerText[i] === '\n') {
        if (i + 1 < ownerText.length) lineStarts.push(i + 1);
      }
    }
    const seenBlockRanges = new Set<string>();
    const addBlock = (start: number, end: number): void => {
      if (end <= start) return;
      const slice = ownerText.slice(start, end);
      if (slice.trim().length === 0) return;
      const key = `${start}:${end}`;
      if (seenBlockRanges.has(key)) return;
      seenBlockRanges.add(key);
      if (blocks.length < OWNER_SPAN_MAX_BLOCKS) {
        const exceedsDraftLimit = slice.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH;
        blocks.push({
          id: `block_${blocks.length}`,
          kind: 'block',
          text: slice,
          stateText: exceedsDraftLimit ? formatStatePreview(slice) : slice,
          start,
          end,
          exceedsDraftLimit,
        });
      } else {
        blocksTruncated = true;
      }
    };
    // Tail blocks starting from each subsequent line (handles "Append:\nline 1\nline 2")
    for (let idx = 1; idx < lineStarts.length; idx += 1) {
      const lineStart = lineStarts[idx];
      if (lineStart !== undefined) {
        addBlock(lineStart, ownerText.length);
      }
    }
    // Individual lines
    for (let idx = 0; idx < lineStarts.length; idx += 1) {
      const start = lineStarts[idx];
      if (start === undefined) continue;
      const nextLineStart = lineStarts[idx + 1];
      let end = nextLineStart !== undefined ? nextLineStart : ownerText.length;
      while (end > start && (ownerText[end - 1] === '\n' || ownerText[end - 1] === '\r')) {
        end -= 1;
      }
      addBlock(start, end);
    }
  }

  // Whitespace- and outer-punctuation-delimited tokens with exact UTF-16 offsets
  const tokens: OwnerTextSpanCandidate[] = [];
  let totalTokens = 0;
  let tokensTruncated = false;

  const pushToken = (start: number, end: number): void => {
    if (end <= start) return;
    totalTokens += 1;
    if (tokens.length < OWNER_SPAN_MAX_TOKENS) {
      const text = ownerText.slice(start, end);
      const exceedsDraftLimit = text.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH;
      tokens.push({
        id: `tok_${tokens.length}`,
        kind: 'token',
        text,
        stateText: exceedsDraftLimit ? formatStatePreview(text) : text,
        start,
        end,
        exceedsDraftLimit,
      });
    } else {
      tokensTruncated = true;
    }
  };

  let i = 0;
  while (i < ownerText.length) {
    while (i < ownerText.length) {
      const ch = ownerText[i];
      if (ch === undefined || !/\s/u.test(ch)) break;
      i += 1;
    }
    if (i >= ownerText.length) break;
    const segStart = i;
    while (i < ownerText.length) {
      const ch = ownerText[i];
      if (ch === undefined || /\s/u.test(ch)) break;
      i += 1;
    }
    const segEnd = i;

    let lead = segStart;
    while (lead < segEnd) {
      const ch = ownerText[lead];
      if (ch === undefined || !outerPunctuationChars.has(ch)) break;
      pushToken(lead, lead + 1);
      lead += 1;
    }
    let trail = segEnd;
    while (trail > lead) {
      const ch = ownerText[trail - 1];
      if (ch === undefined || !outerPunctuationChars.has(ch)) break;
      trail -= 1;
    }
    if (lead < trail) {
      pushToken(lead, trail);
    }
    for (let p = trail; p < segEnd; p += 1) {
      pushToken(p, p + 1);
    }
  }

  return Object.freeze({
    sourceText: ownerText,
    quoted: Object.freeze(quoted),
    blocks: Object.freeze(blocks),
    tokens: Object.freeze(tokens),
    quotedTruncated,
    blocksTruncated,
    tokensTruncated,
    totalTokens,
  });
}
