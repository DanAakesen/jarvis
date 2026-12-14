import {
  isWorkspaceCalendarAvailability,
  isWorkspaceCommand,
  isWorkspaceControlContext,
  isWorkspaceControlText,
  isWorkspaceNotePath,
  workoutMuscleGroups,
  workspaceCommandProblems,
  workspaceControlActions,
  workspaceControlExtendedActions,
  workspaceControlV1Actions,
  workspaceShowDataCalendarFreePeriods,
  workspaceShowDataFilters,
  workspaceShowDataPeriods,
  workspaceShowDataScopes,
  workspaceShowDataTopics,
  type WorkoutMuscleGroup,
  type WorkspaceCalendarAvailability,
  type WorkspaceCalendarAvailabilitySlot,
  type WorkspaceControlAction,
  type WorkspaceControlContext,
  type WorkspaceControlEntry,
  type WorkspaceControlExtendedAction,
  type WorkspaceControlShowDataCapability,
  type WorkspaceControlV1Action,
  type WorkspaceShowDataCalendarFreePeriod,
  type WorkspaceShowDataFilter,
  type WorkspaceShowDataPeriod,
  type WorkspaceShowDataScope,
  type WorkspaceShowDataTopic,
  type WorkspaceSnapshotWindow,
} from '@jarvis/contracts';

export {
  isWorkspaceCalendarAvailability,
  isWorkspaceCommand,
  isWorkspaceControlContext,
  isWorkspaceControlText,
  isWorkspaceNotePath,
  workspaceCommandProblems,
};

/**
 * Shared v2 Windows control & show-data contract types, shared `@jarvis/contracts`
 * validators, resolver-compatible `WindowsDataRequest`, and language-agnostic exact
 * owner-text span extraction (issue #2563).
 *
 * Security invariants:
 * - Never log raw owner text, draft match/text payloads, control labels, or note paths.
 * - Control labels, window titles, and snapshot selections are untrusted data.
 * - Never read or forward draft body contents (`window.content`).
 * - Never accept a model-supplied `notePath`; note requests resolve structurally to
 *   `{ topic: 'note', period: 'yesterday', intent }` or `{ topic: 'note', noteTitle, intent }`.
 * - Resolver owns `availability` construction and `show-data` wire commands.
 */

export const windowsControlVersionV2 = 2 as const;

export const windowsControlActionsV1 = workspaceControlV1Actions;
export const windowsControlActionsV2 = workspaceControlActions;
export const windowsControlExtendedActions = workspaceControlExtendedActions;
/** All extended v2 actions (`activate`, `enable`, `disable`, draft & layout) require a visible target. */
export const windowsVisibleOnlyActions = workspaceControlExtendedActions;

export const windowsDraftActions = Object.freeze(['append', 'replace', 'save'] as const);
export const windowsLayoutActions = Object.freeze(['grow', 'shrink', 'move-before', 'move-after'] as const);
export const windowsLayoutMoveActions = Object.freeze(['move-before', 'move-after'] as const);
export const windowsToggleActions = Object.freeze(['enable', 'disable'] as const);

export const windowsShowDataTopics = workspaceShowDataTopics;
export const windowsShowDataPeriods = workspaceShowDataPeriods;
export const windowsTaskScopes = workspaceShowDataScopes;
export const windowsTaskFilters = Object.freeze(['overdue'] as const);
export const windowsCalendarFilters = Object.freeze(['free'] as const);
export const windowsShowDataFilters = workspaceShowDataFilters;
export const windowsTrainingMuscles = workoutMuscleGroups;

export const windowsStepsPeriods = Object.freeze(['today', 'week', 'month'] as const);
export const windowsSleepPeriods = Object.freeze(['week', 'month', 'last_month'] as const);
export const windowsTrainingPeriods = Object.freeze(['week', 'month', 'last_month'] as const);
export const windowsTasksPeriods = Object.freeze(['today', 'tomorrow'] as const);
export const windowsCalendarPeriods = Object.freeze(['today', 'tomorrow', 'week', 'month', 'last_month'] as const);
export const windowsCalendarFreePeriods = workspaceShowDataCalendarFreePeriods;
export const windowsUsagePeriods = Object.freeze(['week', 'month', 'last_month'] as const);

export const WINDOWS_CONTROL_MAX_TARGETS = 40;
export const WINDOWS_CONTROL_MAX_RECENT = 10;
export const WINDOWS_CONTROL_MAX_ACTIONS_V2 = 8;
export const WINDOWS_CONTROL_MAX_LABEL_LENGTH = 120;
export const WINDOWS_CONTROL_MAX_SHOW_DATA_TOPICS = 7;
export const WINDOWS_DRAFT_TEXT_MAX_LENGTH = 4_000;
export const WINDOWS_SNAPSHOT_SELECTION_MAX_UTF8_BYTES = 2 * 1024;
export const WINDOWS_NOTE_PATH_MAX_LENGTH = 180;
export const WINDOWS_NOTE_TITLE_MAX_LENGTH = 200;
export const WINDOWS_MUSCLE_MAX_LENGTH = 64;
export const WINDOWS_CALENDAR_FREE_MIN_MINUTES = 15;
export const WINDOWS_CALENDAR_FREE_MAX_MINUTES = 480;
export const WINDOWS_STATE_PREVIEW_MAX_CHARS = 200;

/** Decision provider hard limit on options per `choice` question. */
export const DECISION_CHOICE_MAX_OPTIONS = 255;
/** Compact span budgets keep single-request choice counts small while full payloads use verbatim quotes/blocks/tails. */
export const OWNER_SPAN_MAX_QUOTES = 8;
export const OWNER_SPAN_MAX_BLOCKS = 8;
export const OWNER_SPAN_MAX_TAILS = 8;
export const OWNER_SPAN_MAX_TOKENS = 24;

export type WindowsControlActionV1 = WorkspaceControlV1Action;
export type WindowsControlActionV2 = WorkspaceControlAction;
export type WindowsControlExtendedAction = WorkspaceControlExtendedAction;
export type WindowsShowDataTopic = WorkspaceShowDataTopic;
export type WindowsNonNoteShowDataTopic = Exclude<WindowsShowDataTopic, 'note'>;
export type WindowsShowDataPeriod = WorkspaceShowDataPeriod;
export type WindowsStepsPeriod = (typeof windowsStepsPeriods)[number];
export type WindowsTrendPeriod = (typeof windowsSleepPeriods)[number];
export type WindowsTasksPeriod = (typeof windowsTasksPeriods)[number];
export type WindowsCalendarPeriod = (typeof windowsCalendarPeriods)[number];
export type WindowsCalendarFreePeriod = WorkspaceShowDataCalendarFreePeriod;
export type WindowsTaskScope = WorkspaceShowDataScope;
export type WindowsTaskFilter = (typeof windowsTaskFilters)[number];
export type WindowsCalendarFilter = (typeof windowsCalendarFilters)[number];
export type WindowsShowDataFilter = WorkspaceShowDataFilter;
export type WindowsTrainingMuscle = WorkoutMuscleGroup;
export type WindowsDataRequestIntent = 'data' | 'view';

export type WindowsCalendarAvailabilitySlot = WorkspaceCalendarAvailabilitySlot;
export type WindowsCalendarAvailability = WorkspaceCalendarAvailability;
export type WindowsControlEntryV2 = WorkspaceControlEntry;
export type WindowsShowDataCapability = WorkspaceControlShowDataCapability;

export interface WindowsControlContextV2 extends WorkspaceControlContext {
  readonly version: typeof windowsControlVersionV2;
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
 * Resolver-compatible structural request matching `WindowsDataRequest` in `windows-show-data.ts`
 * (no `operation` or `target` wire wrappers).
 * - Factual and mixed (view + factual) requests carry `intent: 'data'`; pure view/highlight carries `intent: 'view'`.
 * - Note requests carry only `period: 'yesterday'` or `noteTitle`, never raw `notePath`.
 * - Calendar free-slot requests carry only `period: 'today' | 'tomorrow'`, `filter: 'free'`,
 *   and optional server-only `durationMinutes` (15..480); resolver owns `availability` construction.
 */
export type WindowsDataRequest =
  | {
      readonly topic: 'steps';
      readonly period?: WindowsStepsPeriod;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'sleep';
      readonly period?: WindowsTrendPeriod;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'training';
      readonly period?: WindowsTrendPeriod;
      readonly muscle?: WindowsTrainingMuscle;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'tasks';
      readonly period?: WindowsTasksPeriod;
      readonly filter?: undefined;
      readonly scope?: WindowsTaskScope;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'tasks';
      readonly period?: undefined;
      readonly filter: WindowsTaskFilter;
      readonly scope?: WindowsTaskScope;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'calendar';
      readonly period?: WindowsCalendarPeriod;
      readonly filter?: undefined;
      readonly durationMinutes?: undefined;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'calendar';
      readonly period: WindowsCalendarFreePeriod;
      readonly filter: 'free';
      readonly durationMinutes?: number;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'usage';
      readonly period?: WindowsTrendPeriod;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'note';
      readonly period: 'yesterday';
      readonly noteTitle?: undefined;
      readonly intent: WindowsDataRequestIntent;
    }
  | {
      readonly topic: 'note';
      readonly period?: undefined;
      readonly noteTitle: string;
      readonly intent: WindowsDataRequestIntent;
    };

/** Alias preserved for callers referring to the planner's show-data request union. */
export type WindowsShowDataPlanRequest = WindowsDataRequest;

export type WindowsControlContextValidation =
  | { readonly status: 'v2'; readonly context: WindowsControlContextV2 }
  | { readonly status: 'missing' }
  | { readonly status: 'v1' }
  | { readonly status: 'invalid_v2'; readonly reason: string };

export interface OwnerTextSpanCandidate {
  readonly id: string;
  readonly kind: 'quote' | 'block' | 'tail' | 'token';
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
  readonly tails: readonly OwnerTextSpanCandidate[];
  readonly tokens: readonly OwnerTextSpanCandidate[];
  readonly quotedTruncated: boolean;
  readonly blocksTruncated: boolean;
  readonly tailsTruncated: boolean;
  readonly tokensTruncated: boolean;
  readonly totalTokens: number;
}

export const windowsDefaultPeriodByTopic: Readonly<
  Partial<Record<WindowsNonNoteShowDataTopic, WindowsShowDataPeriod>>
> = Object.freeze({
  steps: 'today',
  sleep: 'week',
  training: 'month',
  calendar: 'today',
  usage: 'month',
});

const notePathDrivePattern = /^[A-Za-z]:/u;
const notePathMdSuffixPattern = /\.md$/iu;
const layoutActionSet = new Set<string>(windowsLayoutActions);
const muscleLookup = new Map<string, WindowsTrainingMuscle>(
  workoutMuscleGroups.map((muscle) => [muscle.toLowerCase(), muscle]),
);

const allowedPeriodsByTopic: Readonly<Record<WindowsNonNoteShowDataTopic, ReadonlySet<string>>> = Object.freeze({
  steps: new Set<string>(windowsStepsPeriods),
  sleep: new Set<string>(windowsSleepPeriods),
  training: new Set<string>(windowsTrainingPeriods),
  tasks: new Set<string>(windowsTasksPeriods),
  calendar: new Set<string>(windowsCalendarPeriods),
  usage: new Set<string>(windowsUsagePeriods),
});

const syntheticValidationCommandId = 'cmd_win_app_plan_validation';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasNoteTitleControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Formats any untrusted or long text preview strictly within `<= maxChars` (default 200)
 * UTF-16 code units, preserving head and tail cues while keeping the exact original server-side.
 */
export function formatBoundedStatePreview(
  text: string,
  maxChars: number = WINDOWS_STATE_PREVIEW_MAX_CHARS,
): string {
  const limit = Math.max(16, Math.min(maxChars, WINDOWS_STATE_PREVIEW_MAX_CHARS));
  if (text.length <= limit) return text;
  const separator = ' … ';
  const remaining = limit - separator.length;
  const headLength = Math.ceil(remaining * 0.6);
  const tailLength = remaining - headLength;
  return `${text.slice(0, headLength)}${separator}${text.slice(text.length - tailLength)}`;
}

/**
 * Validates draft `text` and `match` payloads using the shared `@jarvis/contracts` guard:
 * 1..4000 JS UTF-16 code units, nonblank, allows LF/CR/tab, no other C0 or DEL.
 * Preserves exact supplied text (never trims).
 */
export function isValidWindowsDraftText(value: unknown): value is string {
  return isWorkspaceControlText(value);
}

/**
 * Validates a resolved `notePath` using the shared `@jarvis/contracts` guard.
 */
export function isValidWindowsNotePath(value: unknown): value is string {
  return isWorkspaceNotePath(value);
}

/**
 * Validates server-populated calendar availability using the shared `@jarvis/contracts` guard.
 */
export function isValidWindowsCalendarAvailability(value: unknown): value is WindowsCalendarAvailability {
  return isWorkspaceCalendarAvailability(value);
}

export function resolveCanonicalWindowsMuscle(value: unknown): WindowsTrainingMuscle | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > WINDOWS_MUSCLE_MAX_LENGTH) return null;
  return muscleLookup.get(trimmed.toLowerCase()) ?? null;
}

export function isValidWindowsMuscle(value: unknown): value is WindowsTrainingMuscle {
  return resolveCanonicalWindowsMuscle(value) !== null;
}

/**
 * Normalizes and validates a structural `noteTitle` extracted from the owner's message,
 * matching resolver `windows-show-data.ts` (`1..200` NFC printable chars, allowing titles
 * such as `Q4 Goals?`, `Sprint #2`, `100% Focus`) while rejecting raw vault paths.
 */
export function normalizeWindowsNoteTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFC').trim();
  if (
    normalized.length < 1 ||
    normalized.length > WINDOWS_NOTE_TITLE_MAX_LENGTH ||
    hasNoteTitleControlChars(normalized)
  ) {
    return null;
  }
  if (
    normalized.includes('/') ||
    normalized.includes('\\') ||
    normalized.includes('..') ||
    notePathDrivePattern.test(normalized) ||
    notePathMdSuffixPattern.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

export function isValidWindowsNoteTitle(value: unknown): value is string {
  return normalizeWindowsNoteTitle(value) !== null;
}

export function isValidWindowsFreeDurationMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= WINDOWS_CALENDAR_FREE_MIN_MINUTES &&
    value <= WINDOWS_CALENDAR_FREE_MAX_MINUTES
  );
}

/**
 * Validates a `control` command plan (without `commandId`) using `@jarvis/contracts`
 * `isWorkspaceCommand` with a trusted synthetic `commandId` after explicitly rejecting
 * any caller-supplied `commandId`. Also enforces required/forbidden per-action fields
 * and distinct sibling (`relativeRef !== ref`, no self-move).
 */
export function validateWindowsControlCommandPlan(
  value: unknown,
): { readonly ok: true; readonly value: WindowsControlCommandPlan } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(value)) return { ok: false, reason: 'control_command_not_object' };
  if (Object.hasOwn(value, 'commandId')) return { ok: false, reason: 'caller_command_id_forbidden' };
  if (Object.hasOwn(value, 'availability')) return { ok: false, reason: 'availability_not_allowed_on_command' };
  if (value.operation !== 'control') return { ok: false, reason: 'invalid_control_operation' };
  if (value.target !== undefined && value.target !== 'desktop') {
    return { ok: false, reason: 'invalid_control_target' };
  }

  const synthetic = { ...value, commandId: syntheticValidationCommandId };
  if (!isWorkspaceCommand(synthetic)) {
    const firstProblem = workspaceCommandProblems(synthetic)[0];
    return {
      ok: false,
      reason: firstProblem ? `invalid_control_command:${firstProblem.path}` : 'invalid_control_command',
    };
  }

  const action = value.action as WindowsControlActionV2;
  if ((action === 'move-before' || action === 'move-after') && value.relativeRef === value.ref) {
    return { ok: false, reason: 'relative_target_same_as_target' };
  }

  return {
    ok: true,
    value: Object.freeze({
      operation: 'control',
      ...(value.target === 'desktop' ? { target: 'desktop' as const } : {}),
      revision: value.revision as string,
      ref: value.ref as string,
      action,
      ...(typeof value.text === 'string' ? { text: value.text } : {}),
      ...(typeof value.match === 'string' ? { match: value.match } : {}),
      ...(typeof value.relativeRef === 'string' ? { relativeRef: value.relativeRef } : {}),
    }),
  };
}

export function isLayoutWidgetEntry(entry: WindowsControlEntryV2): boolean {
  return entry.actions.some((action) => layoutActionSet.has(action));
}

function validateConfirmedShowDataPeriods(
  showData: readonly WindowsShowDataCapability[] | undefined,
): string | null {
  if (showData === undefined) return null;
  for (const item of showData) {
    if (item.topic === 'note') continue;
    if (item.periods !== undefined) {
      const allowed = allowedPeriodsByTopic[item.topic];
      for (const period of item.periods) {
        if (!allowed.has(period)) {
          return 'invalid_show_data_periods';
        }
      }
    }
  }
  return null;
}

/**
 * Validates `snapshot.controlContext` against `@jarvis/contracts` `isWorkspaceControlContext`
 * plus the confirmed Windows v2 per-topic period tables.
 * Distinguishes missing, v1 (unversioned), valid v2, and invalid v2.
 */
export function validateWindowsControlContextV2(value: unknown): WindowsControlContextValidation {
  if (value === undefined || value === null) return { status: 'missing' };
  if (!isPlainRecord(value)) return { status: 'invalid_v2', reason: 'control_context_not_object' };
  if (value.version === undefined) return { status: 'v1' };
  if (value.version !== windowsControlVersionV2) {
    return { status: 'invalid_v2', reason: 'unsupported_control_context_version' };
  }
  if (!isWorkspaceControlContext(value)) {
    return { status: 'invalid_v2', reason: 'invalid_control_context' };
  }
  const periodIssue = validateConfirmedShowDataPeriods(value.showData);
  if (periodIssue !== null) {
    return { status: 'invalid_v2', reason: periodIssue };
  }
  return {
    status: 'v2',
    context: value as WindowsControlContextV2,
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
 * Enforces the 2048 UTF-8 byte cap and shared `isWorkspaceControlText` guard.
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
  if (
    selectedWindow.selection.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH ||
    Buffer.byteLength(selectedWindow.selection, 'utf8') > WINDOWS_SNAPSHOT_SELECTION_MAX_UTF8_BYTES
  ) {
    return { activeWindowViewId, selectionInvalidReason: 'too_long' };
  }
  if (!isWorkspaceControlText(selectedWindow.selection)) {
    return { activeWindowViewId, selectionInvalidReason: 'forbidden_controls' };
  }
  return {
    activeWindowViewId,
    text: selectedWindow.selection,
  };
}

const outerPunctuationChars = new Set([
  '.', ',', '!', '?', ';', ':', '(', ')', '[', ']', '{', '}',
  '"', "'", '“', '”', '„', '‘', '’', '«', '»', '`',
]);

function isWordBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/u.test(ch) || outerPunctuationChars.has(ch);
}

interface QuoteSpec {
  readonly open: string;
  readonly closes: readonly string[];
  readonly requireWordBoundary: boolean;
  readonly allowBackslashEscape: boolean;
}

const quoteSpecs: readonly QuoteSpec[] = Object.freeze([
  { open: '"', closes: ['"'], requireWordBoundary: false, allowBackslashEscape: true },
  { open: '“', closes: ['”'], requireWordBoundary: false, allowBackslashEscape: false },
  { open: '„', closes: ['”', '“'], requireWordBoundary: false, allowBackslashEscape: false },
  { open: '»', closes: ['«'], requireWordBoundary: false, allowBackslashEscape: false },
  { open: '«', closes: ['»'], requireWordBoundary: false, allowBackslashEscape: false },
  { open: '`', closes: ['`'], requireWordBoundary: false, allowBackslashEscape: false },
  { open: '‘', closes: ['’'], requireWordBoundary: true, allowBackslashEscape: false },
  { open: "'", closes: ["'"], requireWordBoundary: true, allowBackslashEscape: true },
]);

function unescapeStraightQuotedText(raw: string, quoteChar: string): string {
  if (!raw.includes('\\')) return raw;
  let result = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === quoteChar || next === '\\') {
        result += next;
        i += 1;
        continue;
      }
    }
    result += ch ?? '';
  }
  return result;
}

/**
 * Extracts exact verbatim candidate spans from the raw owner message (no trim mutation)
 * using purely structural/lexical boundaries:
 * - Quoted spans (`"..."`, `'...'`, `“...”`, `‘…’`, `„…”`, `„…“`, `»…«`, `«…»`, `` `…` ``)
 *   with backslash-escaped quote support inside straight quotes.
 * - Multiline block spans preserving exact tabs (`\t`) and newlines (`\r\n`/`\n`).
 * - Full bounded tail spans after line-1 structural delimiters (`:`, `—`, `–`) so long
 *   unquoted payloads are preserved verbatim without token clipping.
 * - Compact leading token offsets (`<= 24` tokens) for short unquoted spans.
 * Every `stateText` preview is strictly capped to `<= 200` chars while `text` preserves
 * the full original verbatim span server-side. Zero language or keyword routing.
 */
export function extractOwnerTextSpans(ownerText: string): OwnerTextSpans {
  const quoted: OwnerTextSpanCandidate[] = [];
  let quotedTruncated = false;

  const seenQuoteRanges = new Set<string>();
  let cursor = 0;
  while (cursor < ownerText.length) {
    const ch = ownerText[cursor];
    const spec = quoteSpecs.find((item) => item.open === ch);
    if (!spec) {
      cursor += 1;
      continue;
    }
    if (spec.requireWordBoundary && !isWordBoundaryChar(ownerText[cursor - 1])) {
      cursor += 1;
      continue;
    }
    let endIndex = -1;
    let search = cursor + 1;
    while (search < ownerText.length) {
      const current = ownerText[search];
      if (spec.allowBackslashEscape && current === '\\' && search + 1 < ownerText.length) {
        const next = ownerText[search + 1];
        if (next === '\\' || (next !== undefined && spec.closes.includes(next))) {
          search += 2;
          continue;
        }
      }
      if (current !== undefined && spec.closes.includes(current)) {
        if (!spec.requireWordBoundary || isWordBoundaryChar(ownerText[search + 1])) {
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
    const rawInner = ownerText.slice(innerStart, innerEnd);
    const inner = spec.allowBackslashEscape ? unescapeStraightQuotedText(rawInner, spec.open) : rawInner;
    if (inner.length > 0) {
      const rangeKey = `${innerStart}:${innerEnd}`;
      if (!seenQuoteRanges.has(rangeKey)) {
        seenQuoteRanges.add(rangeKey);
        if (quoted.length < OWNER_SPAN_MAX_QUOTES) {
          quoted.push({
            id: `quote_${quoted.length}`,
            kind: 'quote',
            text: inner,
            stateText: formatBoundedStatePreview(inner),
            start: innerStart,
            end: innerEnd,
            exceedsDraftLimit: inner.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH,
          });
        } else {
          quotedTruncated = true;
        }
      }
    }
    cursor = endIndex + 1;
  }

  // Multiline block candidates: preserve exact tabs, CRLF/LF, and full line tails
  const blocks: OwnerTextSpanCandidate[] = [];
  let blocksTruncated = false;
  const seenStructuralRanges = new Set<string>();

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
    const addBlock = (start: number, end: number): void => {
      if (end <= start) return;
      const slice = ownerText.slice(start, end);
      if (slice.trim().length === 0) return;
      const key = `${start}:${end}`;
      if (seenStructuralRanges.has(key)) return;
      seenStructuralRanges.add(key);
      if (blocks.length < OWNER_SPAN_MAX_BLOCKS) {
        blocks.push({
          id: `block_${blocks.length}`,
          kind: 'block',
          text: slice,
          stateText: formatBoundedStatePreview(slice),
          start,
          end,
          exceedsDraftLimit: slice.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH,
        });
      } else {
        blocksTruncated = true;
      }
    };
    // Tail blocks starting from each subsequent line (handles "Append:\n\tline 1\n\tline 2")
    for (let idx = 1; idx < lineStarts.length; idx += 1) {
      const lineStart = lineStarts[idx];
      if (lineStart !== undefined) {
        addBlock(lineStart, ownerText.length);
      }
    }
    // Individual lines (preserving leading tabs/spaces and exact line body)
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

  // Full bounded tail candidates after structural line-1 delimiters (`:`, `—`, `–`)
  const tails: OwnerTextSpanCandidate[] = [];
  let tailsTruncated = false;
  const firstNewlineIdx = ownerText.search(/[\r\n]/u);
  const firstLineEnd = firstNewlineIdx === -1 ? ownerText.length : firstNewlineIdx;
  const tailDelimiters = new Set([':', '—', '–']);
  for (let i = 0; i < firstLineEnd; i += 1) {
    const ch = ownerText[i];
    if (ch === undefined || !tailDelimiters.has(ch)) continue;
    let tailStart = i + 1;
    // Skip at most one literal space separator immediately after the delimiter; preserve tabs/newlines/extra spaces.
    if (tailStart < ownerText.length && ownerText[tailStart] === ' ') {
      tailStart += 1;
    }
    if (tailStart >= ownerText.length) continue;
    const slice = ownerText.slice(tailStart);
    if (slice.trim().length === 0) continue;
    const key = `${tailStart}:${ownerText.length}`;
    if (seenStructuralRanges.has(key)) continue;
    seenStructuralRanges.add(key);
    if (tails.length < OWNER_SPAN_MAX_TAILS) {
      tails.push({
        id: `tail_${tails.length}`,
        kind: 'tail',
        text: slice,
        stateText: formatBoundedStatePreview(slice),
        start: tailStart,
        end: ownerText.length,
        exceedsDraftLimit: slice.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH,
      });
    } else {
      tailsTruncated = true;
    }
  }

  // Compact whitespace- and outer-punctuation-delimited tokens with exact UTF-16 offsets
  const tokens: OwnerTextSpanCandidate[] = [];
  let totalTokens = 0;
  let tokensTruncated = false;

  const pushToken = (start: number, end: number): void => {
    if (end <= start) return;
    totalTokens += 1;
    if (tokens.length < OWNER_SPAN_MAX_TOKENS) {
      const text = ownerText.slice(start, end);
      tokens.push({
        id: `tok_${tokens.length}`,
        kind: 'token',
        text,
        stateText: formatBoundedStatePreview(text),
        start,
        end,
        exceedsDraftLimit: text.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH,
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
    tails: Object.freeze(tails),
    tokens: Object.freeze(tokens),
    quotedTruncated,
    blocksTruncated,
    tailsTruncated,
    tokensTruncated,
    totalTokens,
  });
}
