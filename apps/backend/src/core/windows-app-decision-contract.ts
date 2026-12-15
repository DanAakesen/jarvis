import {
  isWorkspaceCalendarAvailability,
  isWorkspaceCommand,
  isWorkspaceControlContext,
  isWorkspaceControlText,
  isWorkspaceNotePath,
  workoutMuscleGroups,
  workspaceWireCommandProblems,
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
  workspaceWireCommandProblems,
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
/** Max raw owner message chars kept once in `state.text` (matches `core/reflex.ts` base bound). */
export const WINDOWS_OWNER_TEXT_MAX_CHARS = 20_000;
/** Max serialized UTF-8 bytes for a single merged Decision request. */
export const WINDOWS_DECISION_MAX_REQUEST_BYTES = 256 * 1024;

/** Decision provider hard limit on options per `choice` question. */
export const DECISION_CHOICE_MAX_OPTIONS = 255;
/** Compact span budgets keep single-request choice counts small while full payloads use verbatim quotes/blocks/tails. */
export const OWNER_SPAN_MAX_QUOTES = 8;
export const OWNER_SPAN_MAX_BLOCKS = 8;
export const OWNER_SPAN_MAX_TAILS = 8;
export const OWNER_SPAN_MAX_TOKENS = 48;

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
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly exceedsDraftLimit: boolean;
}

export interface OwnerTextSpans {
  readonly sourceText: string;
  readonly quoted: readonly OwnerTextSpanCandidate[];
  readonly blocks: readonly OwnerTextSpanCandidate[];
  readonly tails: readonly OwnerTextSpanCandidate[];
  readonly tokens: readonly OwnerTextSpanCandidate[];
  readonly quotedAmbiguous: boolean;
  readonly hasOpenerAmbiguousInchSpan: boolean;
  readonly firstTopLevelStraightQuoteOffset?: number;
  readonly nonStraightQuotePairs?: Int32Array;
  readonly quoteScanSteps: number;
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
  sleep: 'month',
  training: 'month',
  calendar: 'today',
  usage: 'month',
});

/** Matches Unicode C0/C1 control characters and lone UTF-16 surrogates (aligned with resolver `windows-show-data.ts`). */
const noteTitleControlOrSurrogatePattern = /[\p{Cc}\p{Cs}]/u;
/** Blocks Windows drive paths (`C:`, `C:\...`, `C:/...`, `C:drive`) without blocking titles like `Q: Standup`. */
const notePathDriveRootPattern = /^[A-Za-z]:(?:$|\S)/u;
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
 * aligned with resolver `windows-show-data.ts` (`1..200` NFC printable chars, rejecting
 * Unicode control characters and lone surrogates, allowing titles such as `Q: Standup`,
 * `Waiting...`, `Q4 Goals?`, `Sprint #2`, `100% Focus`) while blocking raw vault/file paths.
 */
export function normalizeWindowsNoteTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFC').trim();
  if (
    normalized.length < 1 ||
    normalized.length > WINDOWS_NOTE_TITLE_MAX_LENGTH ||
    noteTitleControlOrSurrogatePattern.test(normalized)
  ) {
    return null;
  }
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.includes('/') ||
    normalized.includes('\\') ||
    notePathDriveRootPattern.test(normalized) ||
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
    const firstProblem = workspaceWireCommandProblems(synthetic)[0];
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

/**
 * Post-lookup validator for a resolver-produced `show-data` wire command (without `commandId`).
 * Delegates structural, `notePath`, and `availability` validation to shared `@jarvis/contracts`
 * `isWorkspaceCommand` using a trusted synthetic `commandId` after rejecting caller `commandId`,
 * and checks confirmed per-topic period tables.
 */
export function validateWindowsShowDataCommand(
  value: unknown,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(value)) return { ok: false, reason: 'show_data_command_not_object' };
  if (Object.hasOwn(value, 'commandId')) return { ok: false, reason: 'caller_command_id_forbidden' };
  if (value.operation !== 'show-data') return { ok: false, reason: 'invalid_show_data_operation' };
  if (value.target !== undefined && value.target !== 'desktop') {
    return { ok: false, reason: 'invalid_show_data_target' };
  }

  const synthetic = { ...value, commandId: syntheticValidationCommandId };
  if (!isWorkspaceCommand(synthetic)) {
    const firstProblem = workspaceWireCommandProblems(synthetic)[0];
    return {
      ok: false,
      reason: firstProblem ? `invalid_show_data_command:${firstProblem.path}` : 'invalid_show_data_command',
    };
  }

  const topic = value.topic as WindowsShowDataTopic;
  if (topic !== 'note' && typeof value.period === 'string') {
    const allowed = allowedPeriodsByTopic[topic];
    if (!allowed.has(value.period)) {
      return { ok: false, reason: 'invalid_show_data_period' };
    }
  }
  return { ok: true };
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
  const frontWindows = visibleWindows.filter((window) => window.front === true);
  if (frontWindows.length > 1) {
    return { selectionInvalidReason: 'ambiguous_windows' };
  }
  const frontWindow = frontWindows[0];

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
  '「', '」', '『', '』', '《', '》', '〈', '〉', '【', '】', '〝', '〞', '＂', '＇',
  '：', '，', '。', '！', '？', '；', '（', '）',
]);

const letterOrDigitPattern = /[\p{L}\p{N}]/u;
const digitPattern = /\p{N}/u;
const nonSpacingScriptPattern =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const closePunctuationPattern = /\p{Pe}/u;
const finalQuotePunctuationPattern = /\p{Pf}/u;
const openPrefixPunctOrSymbolPattern = /[\p{P}\p{S}\p{Extended_Pictographic}]/u;
const combiningMarkPattern = /\p{M}/u;
const emojiModifierPattern = /\p{Emoji_Modifier}/u;
const quoteBoundaryCharPattern = /[\s\p{P}\p{S}\p{Extended_Pictographic}]/u;

const closingQuoteDelimiterChars = new Set([
  ')', ']', '}', '）', '」', '』', '》', '〉', '】',
]);
const sentenceTerminalPunctuationChars = new Set([
  '.', '!', '?', '…', '。', '！', '？', '．',
]);
const finalQuoteOrPrimeChars = new Set(["'", '’', '′']);

function prevCodePointBefore(
  text: string,
  index: number,
): { readonly char: string; readonly start: number } | undefined {
  if (index <= 0) return undefined;
  const prevUnit = text.charCodeAt(index - 1);
  if (prevUnit >= 0xdc00 && prevUnit <= 0xdfff && index >= 2) {
    const highUnit = text.charCodeAt(index - 2);
    if (highUnit >= 0xd800 && highUnit <= 0xdbff) {
      return { char: text.slice(index - 2, index), start: index - 2 };
    }
  }
  const ch = text[index - 1];
  return ch !== undefined ? { char: ch, start: index - 1 } : undefined;
}

function prevCodePointChar(text: string, index: number): string | undefined {
  return prevCodePointBefore(text, index)?.char;
}

interface PrevQuoteContext {
  readonly immediate: string | undefined;
  readonly effective: string | undefined;
  readonly isEmojiSuffix: boolean;
}

/**
 * Resolves the immediate previous code point (used for inch-digit checks so keycap emoji like
 * `1️⃣"` are never treated as digits) and the effective base code point before any combining
 * marks / variation selectors (e.g. `➡️` -> `➡`, NFD `e\u0301` -> `e`). Across all straight
 * quotes in a string, combining-mark walks are disjoint and strictly O(n) total.
 */
function getPrevQuoteContext(
  text: string,
  index: number,
  onStep?: () => void,
): PrevQuoteContext {
  const first = prevCodePointBefore(text, index);
  if (!first) {
    return { immediate: undefined, effective: undefined, isEmojiSuffix: false };
  }
  if (first.char === '\u20e3' || emojiModifierPattern.test(first.char)) {
    return { immediate: first.char, effective: first.char, isEmojiSuffix: true };
  }
  let cur: { readonly char: string; readonly start: number } | undefined = first;
  while (cur !== undefined && combiningMarkPattern.test(cur.char)) {
    onStep?.();
    cur = prevCodePointBefore(text, cur.start);
  }
  return {
    immediate: first.char,
    effective: cur?.char,
    isEmojiSuffix: false,
  };
}

function nextCodePointChar(text: string, index: number): string | undefined {
  if (index < 0 || index + 1 >= text.length) return undefined;
  const nextUnit = text.charCodeAt(index + 1);
  if (nextUnit >= 0xd800 && nextUnit <= 0xdbff && index + 2 < text.length) {
    const lowUnit = text.charCodeAt(index + 2);
    if (lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
      return text.slice(index + 1, index + 3);
    }
  }
  return text[index + 1];
}

function isKeycapEmojiAt(text: string, index: number): boolean {
  const ch = text[index];
  if (ch === undefined) return false;
  if (!((ch >= '0' && ch <= '9') || ch === '#' || ch === '*')) return false;
  const after = text[index + 1];
  return after === '\u20e3' || (after === '\ufe0f' && text[index + 2] === '\u20e3');
}

function isQuoteBoundaryChar(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    quoteBoundaryCharPattern.test(ch) ||
    outerPunctuationChars.has(ch) ||
    nonSpacingScriptPattern.test(ch)
  );
}

function isStraightDoubleQuoteOpener(
  prev: PrevQuoteContext,
  next: string | undefined,
): boolean {
  if (next === undefined) return false;
  if (prev.immediate === undefined || /\s/u.test(prev.immediate)) return true;
  if (prev.isEmojiSuffix) return true;
  const eff = prev.effective;
  if (eff === undefined) return false;
  if (eff === '"' || eff === '＂') return false;
  if (
    closingQuoteDelimiterChars.has(eff) ||
    closePunctuationPattern.test(eff) ||
    sentenceTerminalPunctuationChars.has(eff) ||
    finalQuoteOrPrimeChars.has(eff) ||
    finalQuotePunctuationPattern.test(eff)
  ) {
    return false;
  }
  if (letterOrDigitPattern.test(eff)) {
    return nonSpacingScriptPattern.test(eff);
  }
  return openPrefixPunctOrSymbolPattern.test(eff);
}

function isStraightDoubleQuoteCloser(
  prev: string | undefined,
  next: string | undefined,
  nextIsKeycapEmoji = false,
): boolean {
  return prev !== undefined && (nextIsKeycapEmoji || isQuoteBoundaryChar(next));
}

/**
 * General closing invariant once a straight-quoted span has already absorbed an unescaped
 * inch mark: only a genuine payload terminator (letter, digit, closing bracket, sentence-
 * terminal punctuation, foot/prime/final-quote mark, or backslash-escaped quote) at a valid
 * closing boundary may close the span. Trailing whitespace, separator punctuation/symbols,
 * open brackets, dashes, arrows, and emoji prefixes cannot close an inch-containing span,
 * preventing 3-quote missing-closer inputs from fabricating a merged span while preserving
 * ordinary measurement sentences and CJK/fullwidth/bracketed measurements.
 */
function isStraightDoubleQuoteCloserAfterInch(
  prev: PrevQuoteContext,
  next: string | undefined,
  nextIsKeycapEmoji = false,
  prevIsEscapedQuote = false,
): boolean {
  if (!isStraightDoubleQuoteCloser(prev.immediate, next, nextIsKeycapEmoji)) return false;
  if (prev.isEmojiSuffix || prev.effective === undefined || prev.immediate === undefined) return false;
  if (/\s/u.test(prev.immediate)) return false;
  return (
    prevIsEscapedQuote ||
    letterOrDigitPattern.test(prev.effective) ||
    closingQuoteDelimiterChars.has(prev.effective) ||
    closePunctuationPattern.test(prev.effective) ||
    finalQuoteOrPrimeChars.has(prev.effective) ||
    finalQuotePunctuationPattern.test(prev.effective) ||
    sentenceTerminalPunctuationChars.has(prev.effective)
  );
}

function isStraightDoubleQuoteInchCandidate(prev: string | undefined): boolean {
  return prev !== undefined && digitPattern.test(prev);
}

interface QuoteSpec {
  readonly open: string;
  readonly closes: readonly string[];
  readonly boundaryMode: 'none' | 'word' | 'straight_double';
  readonly allowBackslashEscape: boolean;
}

const asciiStraightQuoteSpec: QuoteSpec = Object.freeze({
  open: '"',
  closes: ['"'],
  boundaryMode: 'straight_double',
  allowBackslashEscape: true,
});

const fullwidthStraightQuoteSpec: QuoteSpec = Object.freeze({
  open: '＂',
  closes: ['＂'],
  boundaryMode: 'straight_double',
  allowBackslashEscape: true,
});

const nonStraightQuoteSpecs: readonly QuoteSpec[] = Object.freeze([
  { open: '“', closes: ['”'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '„', closes: ['”', '“'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '»', closes: ['«'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '«', closes: ['»'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '「', closes: ['」'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '『', closes: ['』'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '《', closes: ['》'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '〈', closes: ['〉'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '【', closes: ['】'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '〝', closes: ['〞'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '`', closes: ['`'], boundaryMode: 'none', allowBackslashEscape: false },
  { open: '‘', closes: ['’'], boundaryMode: 'word', allowBackslashEscape: false },
  { open: "'", closes: ["'"], boundaryMode: 'word', allowBackslashEscape: true },
  { open: '＇', closes: ['＇'], boundaryMode: 'word', allowBackslashEscape: true },
]);

const nonStraightOpenIndexByChar = new Map<string, number>(
  nonStraightQuoteSpecs.map((spec, idx) => [spec.open, idx]),
);

const nonStraightCloseIndicesByChar = (() => {
  const map = new Map<string, number[]>();
  nonStraightQuoteSpecs.forEach((spec, idx) => {
    for (const closeCh of spec.closes) {
      const list = map.get(closeCh);
      if (list) {
        list.push(idx);
      } else {
        map.set(closeCh, [idx]);
      }
    }
  });
  return map;
})();

type RawQuoteMarker =
  | {
      readonly kind: 'straight';
      readonly pos: number;
      readonly quoteChar: '"' | '＂';
      readonly prevIsEscapedQuote: boolean;
    }
  | {
      readonly kind: 'other';
      readonly pos: number;
      readonly openSpecIdx: number;
      readonly closeMask: number;
    };

type QuoteEvent =
  | {
      readonly kind: 'straight';
      readonly pos: number;
      readonly quoteChar: '"' | '＂';
      readonly spec: QuoteSpec;
      readonly canOpen: boolean;
      readonly canClose: boolean;
      readonly canCloseAfterInch: boolean;
      readonly canInch: boolean;
    }
  | {
      readonly kind: 'other';
      readonly pos: number;
      readonly endPos: number;
      readonly spec: QuoteSpec;
    };

interface ResolvedQuoteMatch {
  readonly openPos: number;
  readonly closePos: number;
  readonly spec: QuoteSpec;
}

interface ResolvedQuoteResult {
  readonly matches: readonly ResolvedQuoteMatch[];
  readonly ambiguous: boolean;
  readonly hasOpenerAmbiguousInchSpan: boolean;
  readonly firstTopLevelStraightQuoteOffset?: number;
  readonly nonStraightQuotePairs?: Int32Array;
  readonly scanSteps: number;
}

/**
 * Resolves all quoted spans (non-straight delimiters plus straight `"` and `＂`) in strictly
 * O(n) worst-case time:
 * 1. Forward pass records unescaped straight quotes and valid non-straight opener/closer
 *    markers using O(1) backslash-run tracking.
 * 2. Backward pass links each non-straight opener to its nearest valid closer in O(m) with
 *    no repeated forward rescans (preventing quadratic blowup on repeated openers).
 * 3. Linear `firstEventAtOrAfter` lookup builds `jumpIndex` in O(n + m) (no binary search).
 * 4. 5-state min-inch DP (`outside`, `inside_clean` for `"`/`＂`, `inside_with_inch` for `"`/`＂`)
 *    preserves exact trailing-space/open-bracket closers before punctuation in clean spans
 *    while requiring `canCloseAfterInch` to close a span that already absorbed an inch mark
 *    (blocking 3-quote missing-closer fabrications while keeping genuine CJK/fullwidth/bracketed
 *    measurements intact).
 */
function resolveQuotedSpans(text: string): ResolvedQuoteResult {
  let scanSteps = 0;
  const rawMarkers: RawQuoteMarker[] = [];
  let backslashRun = 0;
  let lastEscapedStraightQuotePos = -2;
  let lastEscapedStraightQuoteChar: '"' | '＂' | undefined;

  for (let i = 0; i < text.length; i += 1) {
    scanSteps += 1;
    const ch = text[i];
    if (ch === undefined) continue;
    const escaped = (backslashRun & 1) === 1;
    if (ch === '\\') {
      backslashRun += 1;
      continue;
    }
    backslashRun = 0;

    if (ch === '"' || ch === '＂') {
      if (escaped) {
        lastEscapedStraightQuotePos = i;
        lastEscapedStraightQuoteChar = ch;
      } else {
        rawMarkers.push({
          kind: 'straight',
          pos: i,
          quoteChar: ch,
          prevIsEscapedQuote: i === lastEscapedStraightQuotePos + 1 && ch === lastEscapedStraightQuoteChar,
        });
      }
      continue;
    }

    const openSpecIdx = nonStraightOpenIndexByChar.get(ch);
    let validOpenSpecIdx = -1;
    if (openSpecIdx !== undefined) {
      const spec = nonStraightQuoteSpecs[openSpecIdx];
      if (
        spec !== undefined &&
        !(spec.allowBackslashEscape && escaped) &&
        (spec.boundaryMode !== 'word' || isQuoteBoundaryChar(prevCodePointChar(text, i)))
      ) {
        validOpenSpecIdx = openSpecIdx;
      }
    }

    const closeIndices = nonStraightCloseIndicesByChar.get(ch);
    let validCloseMask = 0;
    if (closeIndices !== undefined) {
      for (const cIdx of closeIndices) {
        const spec = nonStraightQuoteSpecs[cIdx];
        if (!spec) continue;
        if (spec.allowBackslashEscape && escaped) continue;
        if (spec.boundaryMode === 'word' && !isQuoteBoundaryChar(nextCodePointChar(text, i))) {
          continue;
        }
        validCloseMask |= 1 << cIdx;
      }
    }

    if (validOpenSpecIdx !== -1 || validCloseMask !== 0) {
      rawMarkers.push({
        kind: 'other',
        pos: i,
        openSpecIdx: validOpenSpecIdx,
        closeMask: validCloseMask,
      });
    }
  }

  if (rawMarkers.length === 0) {
    return { matches: [], ambiguous: false, hasOpenerAmbiguousInchSpan: false, scanSteps };
  }

  const nextCloser = new Int32Array(nonStraightQuoteSpecs.length);
  nextCloser.fill(-1);
  const reversedEvents: QuoteEvent[] = [];
  let hasOtherEvent = false;

  for (let r = rawMarkers.length - 1; r >= 0; r -= 1) {
    scanSteps += 1;
    const marker = rawMarkers[r];
    if (!marker) continue;
    if (marker.kind === 'straight') {
      const prev = getPrevQuoteContext(text, marker.pos, () => {
        scanSteps += 1;
      });
      const next = nextCodePointChar(text, marker.pos);
      const nextIsKeycapEmoji = isKeycapEmojiAt(text, marker.pos + 1);
      const spec = marker.quoteChar === '"' ? asciiStraightQuoteSpec : fullwidthStraightQuoteSpec;
      reversedEvents.push({
        kind: 'straight',
        pos: marker.pos,
        quoteChar: marker.quoteChar,
        spec,
        canOpen: isStraightDoubleQuoteOpener(prev, next),
        canClose: isStraightDoubleQuoteCloser(prev.immediate, next, nextIsKeycapEmoji),
        canCloseAfterInch: isStraightDoubleQuoteCloserAfterInch(
          prev,
          next,
          nextIsKeycapEmoji,
          marker.prevIsEscapedQuote,
        ),
        canInch: isStraightDoubleQuoteInchCandidate(prev.immediate),
      });
      continue;
    }

    if (marker.openSpecIdx !== -1) {
      const endPos = nextCloser[marker.openSpecIdx] ?? -1;
      const spec = nonStraightQuoteSpecs[marker.openSpecIdx];
      if (endPos !== -1 && spec !== undefined) {
        hasOtherEvent = true;
        reversedEvents.push({
          kind: 'other',
          pos: marker.pos,
          endPos,
          spec,
        });
      }
    }

    let mask = marker.closeMask;
    while (mask !== 0) {
      const bit = mask & -mask;
      const cIdx = 31 - Math.clz32(bit);
      nextCloser[cIdx] = marker.pos;
      mask ^= bit;
    }
  }

  reversedEvents.reverse();
  const events = reversedEvents;
  const m = events.length;
  if (m === 0) {
    return { matches: [], ambiguous: false, hasOpenerAmbiguousInchSpan: false, scanSteps };
  }

  // Build jumpIndex past each non-straight quote span in strict O(n + m) time.
  const jumpIndex = new Int32Array(m);
  if (hasOtherEvent) {
    const firstEventAtOrAfter = new Int32Array(text.length + 1);
    let evCursor = m;
    for (let p = text.length; p >= 0; p -= 1) {
      scanSteps += 1;
      while (evCursor > 0 && (events[evCursor - 1]?.pos ?? -1) >= p) {
        evCursor -= 1;
        scanSteps += 1;
      }
      firstEventAtOrAfter[p] = evCursor;
    }
    for (let e = 0; e < m; e += 1) {
      const ev = events[e];
      if (ev && ev.kind === 'other') {
        jumpIndex[e] = firstEventAtOrAfter[ev.endPos + 1] ?? m;
      } else {
        jumpIndex[e] = e + 1;
      }
    }
  } else {
    for (let e = 0; e < m; e += 1) {
      jumpIndex[e] = e + 1;
    }
  }

  const INF = 0x3fffffff;
  const STATES = 5;
  // Flat (m + 1) x 5 tables:
  // 0 = outside, 1 = inside '"' (clean), 2 = inside '＂' (clean),
  // 3 = inside '"' (>=1 embedded inch), 4 = inside '＂' (>=1 embedded inch).
  const minInch = new Int32Array((m + 1) * STATES);
  const countAtMin = new Int8Array((m + 1) * STATES);
  minInch.fill(INF);
  minInch[m * STATES] = 0;
  countAtMin[m * STATES] = 1;

  for (let e = m - 1; e >= 0; e -= 1) {
    scanSteps += 1;
    const ev = events[e];
    if (!ev) continue;
    const base = e * STATES;
    const nextBase = (e + 1) * STATES;

    if (ev.kind === 'other') {
      const targetBase = (jumpIndex[e] ?? m) * STATES;
      minInch[base] = minInch[targetBase] ?? INF;
      countAtMin[base] = countAtMin[targetBase] ?? 0;
      for (let s = 1; s < STATES; s += 1) {
        minInch[base + s] = minInch[nextBase + s] ?? INF;
        countAtMin[base + s] = countAtMin[nextBase + s] ?? 0;
      }
      continue;
    }

    const cleanState = ev.quoteChar === '"' ? 1 : 2;
    const inchState = ev.quoteChar === '"' ? 3 : 4;
    const otherCleanState = ev.quoteChar === '"' ? 2 : 1;
    const otherInchState = ev.quoteChar === '"' ? 4 : 3;

    // state = 0 (outside): open straight quote (+0 inch) or standalone inch mark (+1 inch)
    let outMin = INF;
    let outCnt = 0;
    if (ev.canOpen) {
      const cMin = minInch[nextBase + cleanState] ?? INF;
      const cCnt = countAtMin[nextBase + cleanState] ?? 0;
      if (cCnt > 0 && cMin < INF) {
        outMin = cMin;
        outCnt = cCnt;
      }
    }
    if (ev.canInch) {
      const nextMin = minInch[nextBase] ?? INF;
      const nextCnt = countAtMin[nextBase] ?? 0;
      if (nextCnt > 0 && nextMin < INF) {
        const cMin = nextMin + 1;
        if (cMin < outMin) {
          outMin = cMin;
          outCnt = nextCnt;
        } else if (cMin === outMin) {
          outCnt = outCnt + nextCnt > 2 ? 2 : outCnt + nextCnt;
        }
      }
    }
    minInch[base] = outMin;
    countAtMin[base] = outCnt > 2 ? 2 : outCnt;

    // state = cleanState (inside matching straight quote, 0 embedded inches):
    // close (+0 inch) or absorb embedded inch (+1 inch -> inchState)
    let cleanMin = INF;
    let cleanCnt = 0;
    if (ev.canClose) {
      const cMin = minInch[nextBase] ?? INF;
      const cCnt = countAtMin[nextBase] ?? 0;
      if (cCnt > 0 && cMin < INF) {
        cleanMin = cMin;
        cleanCnt = cCnt;
      }
    }
    if (ev.canInch) {
      const nextMin = minInch[nextBase + inchState] ?? INF;
      const nextCnt = countAtMin[nextBase + inchState] ?? 0;
      if (nextCnt > 0 && nextMin < INF) {
        const cMin = nextMin + 1;
        if (cMin < cleanMin) {
          cleanMin = cMin;
          cleanCnt = nextCnt;
        } else if (cMin === cleanMin) {
          cleanCnt = cleanCnt + nextCnt > 2 ? 2 : cleanCnt + nextCnt;
        }
      }
    }
    minInch[base + cleanState] = cleanMin;
    countAtMin[base + cleanState] = cleanCnt > 2 ? 2 : cleanCnt;

    // state = inchState (inside matching straight quote, >=1 embedded inch):
    // close only at a verified payload terminator (+0 inch) or absorb another embedded inch (+1 inch)
    let inInchMin = INF;
    let inInchCnt = 0;
    if (ev.canCloseAfterInch) {
      const cMin = minInch[nextBase] ?? INF;
      const cCnt = countAtMin[nextBase] ?? 0;
      if (cCnt > 0 && cMin < INF) {
        inInchMin = cMin;
        inInchCnt = cCnt;
      }
    }
    if (ev.canInch) {
      const nextMin = minInch[nextBase + inchState] ?? INF;
      const nextCnt = countAtMin[nextBase + inchState] ?? 0;
      if (nextCnt > 0 && nextMin < INF) {
        const cMin = nextMin + 1;
        if (cMin < inInchMin) {
          inInchMin = cMin;
          inInchCnt = nextCnt;
        } else if (cMin === inInchMin) {
          inInchCnt = inInchCnt + nextCnt > 2 ? 2 : inInchCnt + nextCnt;
        }
      }
    }
    minInch[base + inchState] = inInchMin;
    countAtMin[base + inchState] = inInchCnt > 2 ? 2 : inInchCnt;

    // inside the other straight quote char: ignore as literal text
    minInch[base + otherCleanState] = minInch[nextBase + otherCleanState] ?? INF;
    countAtMin[base + otherCleanState] = countAtMin[nextBase + otherCleanState] ?? 0;
    minInch[base + otherInchState] = minInch[nextBase + otherInchState] ?? INF;
    countAtMin[base + otherInchState] = countAtMin[nextBase + otherInchState] ?? 0;
  }

  const bestInch = minInch[0] ?? INF;
  const bestCount = countAtMin[0] ?? 0;

  if (bestCount !== 1 || bestInch >= INF) {
    // Preserve exact non-straight quotes strictly preceding the first top-level straight double quote.
    const prefixMatches: ResolvedQuoteMatch[] = [];
    let firstTopLevelStraightQuoteOffset: number | undefined;
    let e = 0;
    while (e < m) {
      scanSteps += 1;
      const ev = events[e];
      if (!ev) break;
      if (ev.kind === 'other') {
        prefixMatches.push({ openPos: ev.pos, closePos: ev.endPos, spec: ev.spec });
        e = jumpIndex[e] ?? m;
      } else {
        firstTopLevelStraightQuoteOffset = ev.pos;
        break;
      }
    }
    let nonStraightQuotePairs: Int32Array | undefined;
    if (hasOtherEvent) {
      let otherCount = 0;
      for (let i = 0; i < m; i += 1) {
        if (events[i]?.kind === 'other') otherCount += 1;
      }
      if (otherCount > 0) {
        const pairs = new Int32Array(otherCount * 2);
        let p = 0;
        for (let i = 0; i < m; i += 1) {
          const ev = events[i];
          if (ev?.kind === 'other') {
            pairs[p] = ev.pos;
            pairs[p + 1] = ev.endPos;
            p += 2;
          }
        }
        nonStraightQuotePairs = pairs;
      }
    }
    return {
      matches: prefixMatches,
      ambiguous: true,
      hasOpenerAmbiguousInchSpan: false,
      ...(firstTopLevelStraightQuoteOffset !== undefined ? { firstTopLevelStraightQuoteOffset } : {}),
      ...(nonStraightQuotePairs !== undefined ? { nonStraightQuotePairs } : {}),
      scanSteps,
    };
  }

  const matches: ResolvedQuoteMatch[] = [];
  let hasOpenerAmbiguousInchSpan = false;
  let state: 0 | 1 | 2 | 3 | 4 = 0;
  let openPos = -1;
  let openSpec: QuoteSpec | undefined;
  let e = 0;
  while (e < m) {
    scanSteps += 1;
    const ev = events[e];
    if (!ev) break;
    if (ev.kind === 'other') {
      if (state === 0) {
        matches.push({ openPos: ev.pos, closePos: ev.endPos, spec: ev.spec });
        e = jumpIndex[e] ?? m;
      } else {
        e += 1;
      }
      continue;
    }

    const curMin = minInch[e * STATES + state] ?? INF;
    const nextBase = (e + 1) * STATES;
    const cleanState: 1 | 2 = ev.quoteChar === '"' ? 1 : 2;
    const inchState: 3 | 4 = ev.quoteChar === '"' ? 3 : 4;

    if (state === 0) {
      if (
        ev.canOpen &&
        (minInch[nextBase + cleanState] ?? INF) === curMin &&
        (countAtMin[nextBase + cleanState] ?? 0) === 1
      ) {
        state = cleanState;
        openPos = ev.pos;
        openSpec = ev.spec;
      }
      e += 1;
    } else if (state === cleanState) {
      if (
        ev.canClose &&
        (minInch[nextBase] ?? INF) === curMin &&
        (countAtMin[nextBase] ?? 0) === 1 &&
        openSpec !== undefined
      ) {
        matches.push({ openPos, closePos: ev.pos, spec: openSpec });
        state = 0;
        openPos = -1;
        openSpec = undefined;
      } else {
        state = inchState;
      }
      e += 1;
    } else if (state === inchState) {
      if (
        ev.canCloseAfterInch &&
        (minInch[nextBase] ?? INF) === curMin &&
        (countAtMin[nextBase] ?? 0) === 1 &&
        openSpec !== undefined
      ) {
        if (ev.canOpen) {
          hasOpenerAmbiguousInchSpan = true;
        }
        matches.push({ openPos, closePos: ev.pos, spec: openSpec });
        state = 0;
        openPos = -1;
        openSpec = undefined;
      }
      e += 1;
    } else {
      e += 1;
    }
  }

  return { matches, ambiguous: false, hasOpenerAmbiguousInchSpan, scanSteps };
}

/**
 * O(m) two-pointer check for whether any top-level paired non-straight quoted region in
 * `nonStraightQuotePairs` starts strictly before `offset` and closes at or after `offset`,
 * ignoring inner delimiters enclosed inside an already-closed prefix quote match.
 */
function hasTopLevelNonStraightQuoteCrossing(
  pairs: Int32Array | undefined,
  offset: number,
  prefixMatches: readonly ResolvedQuoteMatch[],
): boolean {
  if (!pairs || pairs.length === 0) return false;
  let mIdx = 0;
  for (let i = 0; i < pairs.length; i += 2) {
    const openPos = pairs[i] ?? -1;
    if (openPos >= offset) break;
    const closePos = pairs[i + 1] ?? -1;
    if (closePos < offset) continue;
    while (mIdx < prefixMatches.length && (prefixMatches[mIdx]?.closePos ?? -1) < openPos) {
      mIdx += 1;
    }
    const enclosing = prefixMatches[mIdx];
    if (enclosing !== undefined && enclosing.openPos <= openPos && openPos <= enclosing.closePos) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Checks whether a selected non-token span (`quote_*`, `tail_*`, `block_*`) is structurally
 * isolated from straight-double-quote ambiguity so exact delimited payloads (e.g. colon tails
 * `Append: Use " for inches` or multiline blocks after clean lines) remain usable while
 * ambiguous token ranges, post-quote tails, and spans starting inside any paired quoted
 * region are refused.
 */
export function isSpanSafeUnderQuoteAmbiguity(
  spans: OwnerTextSpans,
  span: OwnerTextSpanCandidate,
): boolean {
  if (!spans.quotedAmbiguous) return true;
  if (span.kind === 'quote') return true;
  if (span.kind === 'tail') {
    if (
      spans.firstTopLevelStraightQuoteOffset !== undefined &&
      span.start > spans.firstTopLevelStraightQuoteOffset
    ) {
      return false;
    }
    const prefixResolved = resolveQuotedSpans(spans.sourceText.slice(0, span.start));
    if (prefixResolved.ambiguous) return false;
    return !hasTopLevelNonStraightQuoteCrossing(
      spans.nonStraightQuotePairs,
      span.start,
      prefixResolved.matches,
    );
  }
  if (span.kind === 'block') {
    if (span.lineStart < 2) return false;
    const prefixResolved = resolveQuotedSpans(spans.sourceText.slice(0, span.start));
    if (prefixResolved.ambiguous) return false;
    return !hasTopLevelNonStraightQuoteCrossing(
      spans.nonStraightQuotePairs,
      span.start,
      prefixResolved.matches,
    );
  }
  return false;
}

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

function computeLineStarts(text: string): readonly number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\r') {
      if (text[i + 1] === '\n') i += 1;
      if (i + 1 < text.length) starts.push(i + 1);
    } else if (text[i] === '\n') {
      if (i + 1 < text.length) starts.push(i + 1);
    }
  }
  return starts;
}

function lineNumberAtOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const lineStart = lineStarts[mid] ?? 0;
    if (lineStart <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

/**
 * Extracts exact verbatim candidate spans from the raw owner message (no trim mutation)
 * using purely structural/lexical boundaries:
 * - Quoted spans (`"..."`, `'...'`, `“...”`, `‘…’`, `„…”`, `„…“`, `»…«`, `«…»`, CJK
 *   `「…」`/`『…』`/`《…》`/`〈…〉`/`【…】`/`〝…〞`/`＂…＂`, `` `…` ``) with inch-mark (`10"`),
 *   possessive-apostrophe, and backslash-escape handling.
 * - Multiline block spans preserving exact tabs (`\t`) and newlines (`\r\n`/`\n`).
 * - Full bounded tail spans after line-1 structural delimiters (`:`, `：`, `—`, `–`) so long
 *   unquoted payloads are preserved verbatim without token clipping.
 * - Compact leading token offsets (`<= 48` tokens) with char offsets and 1-based line numbers
 *   to disambiguate long nearly-identical spans without duplicating text in state or criteria.
 * Every `stateText` preview is strictly capped to `<= 200` chars while `text` preserves
 * the full original verbatim span server-side. Zero language or keyword routing.
 */
export function extractOwnerTextSpans(ownerText: string): OwnerTextSpans {
  const lineStarts = computeLineStarts(ownerText);
  const makeSpan = (
    id: string,
    kind: OwnerTextSpanCandidate['kind'],
    text: string,
    start: number,
    end: number,
  ): OwnerTextSpanCandidate => {
    const lastOffset = end > start ? end - 1 : start;
    return {
      id,
      kind,
      text,
      stateText: formatBoundedStatePreview(text),
      start,
      end,
      lineStart: lineNumberAtOffset(lineStarts, start),
      lineEnd: lineNumberAtOffset(lineStarts, lastOffset),
      exceedsDraftLimit: text.length > WINDOWS_DRAFT_TEXT_MAX_LENGTH,
    };
  };

  const quoted: OwnerTextSpanCandidate[] = [];
  let quotedTruncated = false;

  const resolvedQuotes = resolveQuotedSpans(ownerText);
  const quotedAmbiguous = resolvedQuotes.ambiguous;

  const seenQuoteRanges = new Set<string>();
  for (const match of resolvedQuotes.matches) {
    const innerStart = match.openPos + 1;
    const innerEnd = match.closePos;
    const rawInner = ownerText.slice(innerStart, innerEnd);
    const inner = match.spec.allowBackslashEscape
      ? unescapeStraightQuotedText(rawInner, match.spec.open)
      : rawInner;
    if (inner.length > 0) {
      const rangeKey = `${innerStart}:${innerEnd}`;
      if (!seenQuoteRanges.has(rangeKey)) {
        seenQuoteRanges.add(rangeKey);
        if (quoted.length < OWNER_SPAN_MAX_QUOTES) {
          quoted.push(makeSpan(`quote_${quoted.length}`, 'quote', inner, innerStart, innerEnd));
        } else {
          quotedTruncated = true;
        }
      }
    }
  }

  // Multiline block candidates: preserve exact tabs, CRLF/LF, and full line tails
  const blocks: OwnerTextSpanCandidate[] = [];
  let blocksTruncated = false;
  const seenStructuralRanges = new Set<string>();

  if (ownerText.includes('\n') || ownerText.includes('\r')) {
    const addBlock = (start: number, end: number): void => {
      if (end <= start) return;
      const slice = ownerText.slice(start, end);
      if (slice.trim().length === 0) return;
      const key = `${start}:${end}`;
      if (seenStructuralRanges.has(key)) return;
      seenStructuralRanges.add(key);
      if (blocks.length < OWNER_SPAN_MAX_BLOCKS) {
        blocks.push(makeSpan(`block_${blocks.length}`, 'block', slice, start, end));
      } else {
        blocksTruncated = true;
      }
    };
    const individualLines: Array<{ readonly idx: number; readonly start: number; readonly end: number }> = [];
    for (let idx = 0; idx < lineStarts.length; idx += 1) {
      const start = lineStarts[idx];
      if (start === undefined) continue;
      const nextLineStart = lineStarts[idx + 1];
      let end = nextLineStart !== undefined ? nextLineStart : ownerText.length;
      while (end > start && (ownerText[end - 1] === '\n' || ownerText[end - 1] === '\r')) {
        end -= 1;
      }
      if (end > start && ownerText.slice(start, end).trim().length > 0) {
        individualLines.push({ idx, start, end });
      }
    }

    // Priority 1: Whole multiline payload tails (after 1-line instruction, plus after 2-line/blank preamble)
    // so long multiline payloads are preserved verbatim without starving individual line choices.
    if (lineStarts[1] !== undefined) {
      addBlock(lineStarts[1], ownerText.length);
    }
    const firstNonBlankAfterLine0 = individualLines.find((line) => line.idx >= 1);
    if (firstNonBlankAfterLine0 !== undefined && firstNonBlankAfterLine0.start !== lineStarts[1]) {
      addBlock(firstNonBlankAfterLine0.start, ownerText.length);
    }
    if (lineStarts[2] !== undefined) {
      addBlock(lineStarts[2], ownerText.length);
    }

    // Priority 2: Key individual lines (first payload line, last non-blank line, second payload line,
    // line 0, then remaining individual lines) preserving exact leading tabs/spaces.
    if (firstNonBlankAfterLine0 !== undefined) {
      addBlock(firstNonBlankAfterLine0.start, firstNonBlankAfterLine0.end);
    }
    const lastNonBlankLine = individualLines[individualLines.length - 1];
    if (lastNonBlankLine !== undefined) {
      addBlock(lastNonBlankLine.start, lastNonBlankLine.end);
    }
    const secondNonBlankAfterLine0 = individualLines.find(
      (line) => firstNonBlankAfterLine0 !== undefined && line.idx > firstNonBlankAfterLine0.idx,
    );
    if (secondNonBlankAfterLine0 !== undefined) {
      addBlock(secondNonBlankAfterLine0.start, secondNonBlankAfterLine0.end);
    }
    const line0 = individualLines.find((line) => line.idx === 0);
    if (line0 !== undefined) {
      addBlock(line0.start, line0.end);
    }
    for (const line of individualLines) {
      addBlock(line.start, line.end);
    }

    // Priority 3: Remaining intermediate suffix tails (only after key individual lines have been reserved).
    for (let idx = 3; idx < lineStarts.length; idx += 1) {
      const lineStart = lineStarts[idx];
      if (lineStart !== undefined) {
        addBlock(lineStart, ownerText.length);
      }
    }
  }

  // Full bounded tail candidates after structural line-1 delimiters (`:`, `：`, `—`, `–`)
  const tails: OwnerTextSpanCandidate[] = [];
  let tailsTruncated = false;
  const firstNewlineIdx = ownerText.search(/[\r\n]/u);
  const firstLineEnd = firstNewlineIdx === -1 ? ownerText.length : firstNewlineIdx;
  const tailDelimiters = new Set([':', '：', '—', '–']);
  for (let i = 0; i < firstLineEnd; i += 1) {
    const ch = ownerText[i];
    if (ch === undefined || !tailDelimiters.has(ch)) continue;
    let tailStart = i + 1;
    // Skip at most one literal ASCII space separator immediately after ASCII/dash delimiters;
    // fullwidth CJK colon (`：`) already carries visual separation, so preserve any leading spaces verbatim.
    if (ch !== '：' && tailStart < ownerText.length && ownerText[tailStart] === ' ') {
      tailStart += 1;
    }
    if (tailStart >= ownerText.length) continue;
    const slice = ownerText.slice(tailStart);
    if (slice.trim().length === 0) continue;
    const key = `${tailStart}:${ownerText.length}`;
    if (seenStructuralRanges.has(key)) continue;
    seenStructuralRanges.add(key);
    if (tails.length < OWNER_SPAN_MAX_TAILS) {
      tails.push(makeSpan(`tail_${tails.length}`, 'tail', slice, tailStart, ownerText.length));
    } else {
      tailsTruncated = true;
    }
  }

  // Compact whitespace- and outer-punctuation-delimited tokens with exact UTF-16 offsets and line numbers
  const tokens: OwnerTextSpanCandidate[] = [];
  let totalTokens = 0;
  let tokensTruncated = false;

  const pushToken = (start: number, end: number): void => {
    if (end <= start) return;
    totalTokens += 1;
    if (tokens.length < OWNER_SPAN_MAX_TOKENS) {
      const text = ownerText.slice(start, end);
      tokens.push(makeSpan(`tok_${tokens.length}`, 'token', text, start, end));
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
      // Keep measurement/inch marks (`10"`, `5'`) attached to a preceding digit token.
      const prevCh = prevCodePointChar(ownerText, trail - 1);
      if (
        (ch === '"' || ch === "'") &&
        trail - 2 >= lead &&
        prevCh !== undefined &&
        digitPattern.test(prevCh)
      ) {
        break;
      }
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
    quotedAmbiguous,
    hasOpenerAmbiguousInchSpan: resolvedQuotes.hasOpenerAmbiguousInchSpan,
    ...(resolvedQuotes.firstTopLevelStraightQuoteOffset !== undefined
      ? { firstTopLevelStraightQuoteOffset: resolvedQuotes.firstTopLevelStraightQuoteOffset }
      : {}),
    ...(resolvedQuotes.nonStraightQuotePairs !== undefined
      ? { nonStraightQuotePairs: resolvedQuotes.nonStraightQuotePairs }
      : {}),
    quoteScanSteps: resolvedQuotes.scanSteps,
    quotedTruncated,
    blocksTruncated,
    tailsTruncated,
    tokensTruncated,
    totalTokens,
  });
}
