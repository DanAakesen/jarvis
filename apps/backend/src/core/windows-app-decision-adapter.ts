import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isWorkspaceCommand, workspaceControlExtendedActions } from '@jarvis/contracts';
import {
  isJevFailure,
  jevChoiceConfidenceThreshold,
  reflexAddressedThreshold,
  reflexCompleteCommandThreshold,
  reflexConfirmationThreshold,
  type JevFailure,
} from './jev.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { isWindowsClientId, windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import { WINDOWS_DECISION_MAX_REQUEST_BYTES } from './windows-app-decision-contract.js';
import {
  BASE_TARGET_GROUP_KEY_PATTERN,
  DECISION_CHOICE_MAX_OPTIONS,
  WINDOWS_APP_DECISION_STATE_KEY,
  WINDOWS_APP_V2_ACTION_ENUM_TEXT,
  WINDOWS_OWNER_TEXT_MAX_CHARS,
  WindowsAppDecisionBudgetError,
  alignWholeRequestQuestionForV2,
  augmentDecisionRequest,
  buildWindowsAppDecisionAugmentation,
  decodeWindowsAppDecision,
  hasSurvivingBaseTargetPartition,
  isBaseTargetPartitionQuestionKey,
  isBaseTargetQuestionKey,
  isBaseV1ControlOrShowDataChoice,
  rewritePrunedBaseGroupInstructions,
  validateWindowsAppPlanAgainstSnapshot,
  type ReflexDecisionRequestShape,
  type WindowsAppControlPlanOutcome,
  type WindowsAppDecisionChannel,
  type WindowsAppDecisionEligibleAugmentation,
  type WindowsAppDecisionError,
  type WindowsAppDecisionErrorCode,
  type WindowsAppDecisionRecentContext,
  type WindowsAppDecisionThresholds,
  type WindowsAppShowDataPlanOutcome,
  type WindowsControlCommandPlan,
} from './windows-app-decision.js';
import {
  WindowsShowDataError,
  validateWindowsDataRequest,
  type WindowsDataRequest,
} from './windows-show-data.js';
import {
  hasAuthenticatedOwnerPrincipal,
  preserveGenericViewPeriodOmission,
  resolveAndDispatchWindowsShowData,
} from './windows-show-data-adapter.js';
import {
  WindowsV2ClientRefusal,
  WindowsV2DispatchError,
  WindowsV2Refusal,
  type WindowsV2DispatchState,
} from './workspace-commands.js';
import {
  computeWindowsV2CommandDigest,
  type WindowsControlV2Binding,
  type WindowsControlV2Receipt,
  type WindowsControlV2Request,
  type WindowsShowDataV2Receipt,
  type WindowsV2ErrorCode,
  type WindowsV2WireCommand,
  type WorkspaceControlContextV2,
} from './workspace-control-v2.js';

/**
 * Default UTF-8 byte ceiling for a combined single Decision HTTP request payload.
 * Matches the planner's hard `WINDOWS_DECISION_MAX_REQUEST_BYTES` (`256 KiB`) bound so maximized 40-control +
 * 10-recent + 32-window screens with large multibyte UTF-8 owner text stay within one shared byte bound; when
 * only v2 augmentation overflows the effective cap (default or custom), the adapter degrades to one bounded
 * classification request if minimal classification fits, while genuinely overlong owner/base input fails terminally.
 */
export const DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES = WINDOWS_DECISION_MAX_REQUEST_BYTES;

/** Maximum character length of a caller-supplied stable turn identifier. */
export const MAX_WINDOWS_APP_TURN_ID_LENGTH = 128;

/** Explicit Voice transcript stage required whenever `channel === 'voice'`. */
export type WindowsAppVoiceMode = 'partial' | 'final';

const VOICE_PARTIAL_DEFERRED_ACTIONS = new Set<string>(workspaceControlExtendedActions);
const DEGRADED_ROUTE_QUESTION_KEY = 'win_app_route';
const DEFAULT_AMBIGUITY_MARGIN = 0.15;
const WHOLE_REQUEST_NEGATIVE_THRESHOLD = 0.1;
const DEFAULT_TURN_LEDGER_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TURN_LEDGER_MAX_ENTRIES = 2048;
const DEFAULT_TURN_LEDGER_MAX_ACTIONS_PER_TURN = 32;
const DEFAULT_TURN_LEDGER_MAX_REQUEST_OUTCOMES_PER_TURN = 32;
const DEGRADED_MAX_SITUATION_CHARS = 512;
const CANONICAL_VOICE_ADDRESSED_SITUATION =
  "Dan is speaking directly to Jarvis in Jarvis's own voice interface, so his requests—including brief acknowledgements or continuations—are addressed to Jarvis unless he is clearly talking to someone else. Voice transcripts can contain background speech or noise fragments.";
const DEGRADED_MAX_EXECUTED_ITEMS = 8;
const DEGRADED_MAX_EXECUTED_ITEM_CHARS = 160;
const CANONICAL_VOICE_COMPLETE_COMMAND_QUESTION = Object.freeze({
  type: 'noul' as const,
  instructions: 'Does the latest stable transcript contain a new, complete command not already listed as executed?',
});
const DEGRADED_ROUTE_INSTRUCTIONS =
  'The originating Windows app screen state is currently unavailable. Choose noncommand for ordinary conversation or eligible non-app PC utility requests, analysis_only for analysis or planning beyond what the app displays, or show_data / control / unsupported_app_command / ambiguous_app_command if the owner is trying to read or act on the Jarvis Windows app itself.';
const WINDOWS_BROWSER_TAB_ID_PATTERN = /^web-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const WINDOWS_ORIGIN_GRANT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const DEGRADED_STRIPPED_APP_CHOICE_PATTERN =
  /^(?:workspace_|open_web_|open_url$|browser_|windows_command_|group_windows$|group_controls$|group_app$|group_browser$)/u;
const DEGRADED_STRIPPED_APP_PARTITION_PATTERN = /^target_(?:windows|controls|app|browser)(?:_\d+)?$/u;
const DEGRADED_STRIPPED_SPOKEN_DOMAIN_PATTERN = /^spoken_domain_/u;
const COMMAND_DIGEST_HEX_PATTERN = /^[a-f0-9]{64}$/u;

const DEGRADED_ROUTE_CRITERIA: Readonly<Record<string, string>> = Object.freeze({
  noncommand: `Not a Windows app v2 data or screen-control command (${WINDOWS_APP_V2_ACTION_ENUM_TEXT}).`,
  analysis_only: 'Analysis, advice, or planning beyond showing/reading app data, with no app command.',
  show_data: 'Show, highlight, or answer a factual question from one of the 7 app data topics.',
  control: `Act on a Windows screen control (${WINDOWS_APP_V2_ACTION_ENUM_TEXT}).`,
  unsupported_app_command: 'Windows app command that is unsupported, destructive, or impossible.',
  ambiguous_app_command: 'Windows app command whose target, action, or value is ambiguous.',
});

/**
 * Single-attempt routing contract required from `#2553` Decision provider callers for Windows v2 turns:
 * - Never retry 429 rate-limit responses inside a v2 turn (`maxAttempts: 1`).
 * - Never loop through multiple Microsoft/provider fallback hosts on 404 inside a v2 turn.
 * - Return typed `JevFailure` (`rate_limited`, `timeout`, `invalid_answer`, etc.) on failure so the adapter
 *   returns a terminal outcome without a second model call or PI fallback.
 */
export interface DecisionRequestSenderContext {
  readonly maxAttempts: 1;
}

/** Minimal structural shape of a base reflex target (`ReflexTarget`) needed to deduplicate v1 control entries covered by v2. */
export interface WindowsAppBaseReflexTarget {
  readonly choice: string;
  readonly tool: { readonly name: string };
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface WindowsAppDecisionRequestMetrics {
  readonly baseBytes: number;
  readonly augmentedBytes: number;
  readonly addedBytes: number;
  readonly questionCount: number;
  readonly totalChoiceOptions: number;
  readonly largestChoiceQuestionOptions: number;
  readonly deduplicatedV1ControlTargets: number;
}

export interface WindowsAppDecisionPreparationOptions<
  TRequest extends ReflexDecisionRequestShape = ReflexDecisionRequestShape,
> {
  readonly text: string;
  readonly channel?: WindowsAppDecisionChannel;
  /** Required when `channel === 'voice'`; must be omitted for `channel === 'chat'`. */
  readonly voiceMode?: WindowsAppVoiceMode;
  /**
   * Stable caller turn identifier scoped with `(ownerId, sessionId)` to coalesce concurrent identical calls
   * and block same-turn replay across revision updates (`rev-1` -> `rev-2`) without suppressing intentional new turns.
   */
  readonly turnId?: string;
  readonly origin?: WindowsTurnOrigin;
  readonly expectedSessionId?: string;
  readonly maxSnapshotAgeMs?: number;
  readonly recentContext?: WindowsAppDecisionRecentContext;
  readonly commandTarget?: 'desktop';
  readonly maxRequestBytes?: number;
  readonly maxChoices?: number;
  /**
   * Optional base reflex target list (for example from `createReflexTargets` / `createWorkspaceReflexTargets`).
   * When provided for an eligible v2 turn, v1 `workspace_command` `operation: 'control'` (including stale-revision
   * controls) and `operation: 'show-data'` choices—plus any base choices removed by `augmentDecisionRequest`—are
   * stripped from the combined Decision request and returned cleanly via `deduplicatedBaseTargets` so final routing
   * stays aligned with merged criteria while preserving PC, navigation/window, and browser targets.
   */
  readonly baseTargets?: readonly WindowsAppBaseReflexTarget[];
  /**
   * Optional callback invoked ONLY after v2 eligibility is confirmed and duplicate v1 control/show-data
   * targets have been stripped from `baseTargets`. Lets callers such as `core/reflex.ts` deduplicate
   * before target partitioning so eligible v2 turns stay flat when <= 255 or partition cleanly with no
   * phantom groups, while ineligible v1 turns keep their full untouched base layout.
   * Return `null` when even deduplicated targets exceed provider choice/partition limits.
   */
  readonly rebuildBaseRequestForTargets?: (
    deduplicatedTargets: readonly WindowsAppBaseReflexTarget[],
  ) => TRequest | null;
}

export type WindowsAppDecisionIneligibleReason =
  | 'missing_origin'
  | 'invalid_origin'
  | 'unauthorized'
  | 'broker_unavailable'
  | 'v1_client'
  | 'missing_snapshot'
  | 'non_windows_client'
  | 'empty_text';

export interface WindowsAppDecisionExecutionError {
  readonly kind: 'error';
  readonly code: WindowsAppDecisionErrorCode;
  readonly reason: string;
  readonly message: string;
  readonly terminal: true;
  readonly retryable: false;
  readonly fallbackToPi: false;
  readonly dispatchState: WindowsV2DispatchState;
  readonly dispatched: boolean;
  readonly outcomeUnknown?: true;
  readonly contradictedAction?: string;
  /**
   * True ONLY for unclassified pre-dispatch failures (provider timeout, 404/429/network/malformed pre-route answer,
   * or >20k input bound) before Decision ever recognised a command route or dispatched anything.
   * Never set on auth/origin/audit failures, recognised command errors, or post-dispatch outcomes.
   */
  readonly unclassifiedPreDispatch?: true;
}

export interface PreparedWindowsAppDecisionEligible<TRequest extends ReflexDecisionRequestShape> {
  readonly status: 'eligible';
  readonly origin: WindowsTurnOrigin;
  readonly sessionId: string;
  readonly turnId: string;
  readonly channel: WindowsAppDecisionChannel;
  readonly voiceMode?: WindowsAppVoiceMode;
  readonly rawTextHash: string;
  readonly binding: WindowsControlV2Binding;
  readonly augmentation: WindowsAppDecisionEligibleAugmentation;
  readonly request: TRequest;
  readonly metrics: WindowsAppDecisionRequestMetrics;
  /** Present when `options.baseTargets` was supplied: base reflex targets with duplicate v1 v2-control entries removed. */
  readonly deduplicatedBaseTargets?: readonly WindowsAppBaseReflexTarget[];
}

export interface PreparedWindowsAppDecisionDegraded<TRequest extends ReflexDecisionRequestShape> {
  readonly status: 'degraded';
  readonly origin: WindowsTurnOrigin;
  readonly sessionId: string;
  readonly turnId: string;
  readonly channel: WindowsAppDecisionChannel;
  readonly voiceMode?: WindowsAppVoiceMode;
  readonly commandTarget?: 'desktop';
  readonly rawTextHash: string;
  readonly degradedReason: string;
  readonly degradedError: WindowsAppDecisionExecutionError;
  readonly request: TRequest;
  readonly metrics: WindowsAppDecisionRequestMetrics;
}

export interface PreparedWindowsAppDecisionIneligible<TRequest extends ReflexDecisionRequestShape> {
  readonly status: 'ineligible';
  readonly reason: WindowsAppDecisionIneligibleReason;
  readonly request: TRequest;
  readonly metrics: WindowsAppDecisionRequestMetrics;
}

export interface PreparedWindowsAppDecisionError {
  readonly status: 'error';
  readonly error: WindowsAppDecisionExecutionError;
  readonly metrics?: WindowsAppDecisionRequestMetrics;
}

export type PreparedWindowsAppDecisionResult<TRequest extends ReflexDecisionRequestShape> =
  | PreparedWindowsAppDecisionEligible<TRequest>
  | PreparedWindowsAppDecisionDegraded<TRequest>
  | PreparedWindowsAppDecisionIneligible<TRequest>
  | PreparedWindowsAppDecisionError;

export interface BridgedShowDataResolverRequest {
  readonly resolverInput: WindowsDataRequest;
  readonly intent: 'view' | 'data';
  readonly mixedAnswerAndShow: boolean;
}

export type NativeDecisionResponseOrAnswers =
  | { readonly answers: Readonly<Record<string, unknown>> }
  | Readonly<Record<string, unknown>>
  | JevFailure
  | null
  | undefined;

export type DecisionRequestSenderResult =
  | NativeDecisionResponseOrAnswers
  | {
    readonly response: NativeDecisionResponseOrAnswers;
    readonly providerAttempts?: number;
  };

export interface WindowsAppDecisionExecuteOptions {
  /** Actual owner IANA time zone (for example `Europe/Copenhagen`). Required for DST-accurate show-data day ranges. */
  readonly timeZone: string;
  readonly thresholds?: WindowsAppDecisionThresholds;
  readonly maxSnapshotAgeMs?: number;
  /** Optional mutable set tracking command fingerprints already attempted in this turn (enforces once-only dispatch). */
  readonly attemptedCommandFingerprints?: Set<string>;
  /** Optional turn ledger for isolated testing; defaults to the bounded shared server turn ledger. */
  readonly turnLedger?: WindowsAppDecisionTurnLedger;
  readonly now?: () => Date;
  readonly createCommandId?: () => string;
  /**
   * Optional pre-work hook invoked immediately before any backend read (show-data) or broker dispatch (control).
   * Returning `{ ok: false, error }` fails closed before any read or dispatch without recording a permanent action block.
   */
  readonly onBeforeWork?: () =>
    | { readonly ok: true }
    | { readonly ok: false; readonly error: WindowsAppDecisionExecutionError };
}

export type WindowsAppDecisionTurnOutcome =
  | {
    readonly kind: 'control_applied';
    readonly receipt: WindowsControlV2Receipt;
    readonly plan: WindowsAppControlPlanOutcome;
    readonly commandFingerprint: string;
    readonly turnActionFingerprint: string;
    readonly observedState?: { readonly checked: boolean; readonly alreadyInRequestedState: boolean };
    readonly separatePiAnalysisRequested: boolean;
    readonly terminal: false;
    readonly retryable: false;
    readonly fallbackToPi: false;
    readonly dispatchState: 'applied';
    readonly dispatched: true;
  }
  | {
    readonly kind: 'show_data_applied';
    readonly receipt: WindowsShowDataV2Receipt;
    readonly answer: string;
    readonly intent: 'view' | 'data';
    readonly mixedAnswerAndShow: boolean;
    readonly plan: WindowsAppShowDataPlanOutcome;
    readonly commandFingerprint: string;
    readonly turnActionFingerprint: string;
    readonly separatePiAnalysisRequested: boolean;
    readonly terminal: false;
    readonly retryable: false;
    readonly fallbackToPi: false;
    readonly dispatchState: 'applied';
    readonly dispatched: true;
  }
  | {
    readonly kind: 'deferred_partial';
    readonly reason: 'partial_mutation_deferred' | 'incomplete_voice_command';
    readonly action?: string;
    readonly dispatched: false;
    readonly dispatchState: 'not_sent';
    readonly fallbackToPi: false;
  }
  | {
    readonly kind: 'noncommand';
    readonly reason: string;
    readonly dispatched: false;
    readonly fallbackToPi: true;
    readonly safeConversationOnly?: true;
  }
  | {
    readonly kind: 'pi_analysis';
    readonly reason: 'analysis_beyond_app_data';
    readonly relatedTopic?: string;
    readonly dispatched: false;
    readonly fallbackToPi: true;
    readonly safeConversationOnly?: true;
  }
  | WindowsAppDecisionExecutionError;

export type DecisionRequestSender<TRequest extends ReflexDecisionRequestShape> = (
  request: TRequest,
  signal: AbortSignal,
  context?: DecisionRequestSenderContext,
) => Promise<DecisionRequestSenderResult>;

type TurnActionAttemptState = 'in_flight' | 'applied' | 'sent_refused' | 'uncertain';

interface RecordedTurnRequestOutcome {
  readonly outcome: WindowsAppDecisionTurnOutcome;
  readonly sessionId: string;
  readonly revision?: string;
  readonly ownerId: string;
  readonly clientId: string;
  readonly originSurface: WindowsTurnOrigin['surface'];
  readonly originTabId?: string;
  readonly originGrant?: string;
}

interface TurnLedgerRecord {
  expiresAtMs: number;
  readonly attemptedActions: Map<string, TurnActionAttemptState>;
  readonly attemptedRequestOutcomes: Map<string, RecordedTurnRequestOutcome>;
}

interface InFlightTurnEntry {
  readonly turnKey: string;
  readonly controller: AbortController;
  waiters: number;
  readonly promise: Promise<RunWindowsAppDecisionTurnResult<ReflexDecisionRequestShape>>;
}

export class WindowsAppTurnLedgerCapacityError extends Error {
  constructor(message = 'The Windows turn ledger is at active capacity, so nothing was changed.') {
    super(message);
    this.name = 'WindowsAppTurnLedgerCapacityError';
  }
}

/**
 * Bounded, clock-driven turn ledger enforcing:
 * - Waiter-isolated pre-provider coalescing of concurrent identical `(owner, client, turnId, channel, voiceMode, text)` calls.
 * - Serialization of overlapping non-identical calls on the same `(owner, client, turnId)` (for example Voice partial + final)
 *   so queued calls bind fresh live snapshot state after queue delay.
 * - Revision-independent once-only attempt protection across snapshot revision changes (`rev-1` -> `rev-2`)
 *   without confusing pre-send cancellation / `not_sent` errors with completed or sent actions.
 * - Bounded active and per-turn state that never evicts live in-flight work at capacity.
 */
export class WindowsAppDecisionTurnLedger {
  private readonly records = new Map<string, TurnLedgerRecord>();
  private readonly inFlightRequests = new Map<string, InFlightTurnEntry>();
  private readonly turnQueues = new Map<string, Promise<void>>();
  private readonly activeTurns = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxActionsPerTurn: number;
  private readonly maxRequestOutcomesPerTurn: number;
  private readonly clock: () => number;
  readonly hasCustomClock: boolean;

  constructor(options?: {
    readonly ttlMs?: number;
    readonly maxEntries?: number;
    readonly maxActionsPerTurn?: number;
    readonly maxRequestOutcomesPerTurn?: number;
    readonly now?: () => number;
  }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_TURN_LEDGER_TTL_MS;
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_TURN_LEDGER_MAX_ENTRIES);
    this.maxActionsPerTurn = Math.max(1, options?.maxActionsPerTurn ?? DEFAULT_TURN_LEDGER_MAX_ACTIONS_PER_TURN);
    this.maxRequestOutcomesPerTurn = Math.max(
      1,
      options?.maxRequestOutcomesPerTurn ?? DEFAULT_TURN_LEDGER_MAX_REQUEST_OUTCOMES_PER_TURN,
    );
    this.hasCustomClock = typeof options?.now === 'function';
    this.clock = options?.now ?? (() => Date.now());
  }

  currentTimeMs(): number {
    return this.clock();
  }

  private hasInFlightAction(entry: TurnLedgerRecord | undefined): boolean {
    if (!entry) return false;
    for (const state of entry.attemptedActions.values()) {
      if (state === 'in_flight') return true;
    }
    return false;
  }

  private isTurnActive(turnKey: string): boolean {
    if ((this.activeTurns.get(turnKey) ?? 0) > 0) return true;
    if (this.turnQueues.has(turnKey)) return true;
    return this.hasInFlightAction(this.records.get(turnKey));
  }

  private incrementActiveTurn(turnKey: string): void {
    this.activeTurns.set(turnKey, (this.activeTurns.get(turnKey) ?? 0) + 1);
  }

  private decrementActiveTurn(turnKey: string): void {
    const next = (this.activeTurns.get(turnKey) ?? 0) - 1;
    if (next <= 0) {
      this.activeTurns.delete(turnKey);
    } else {
      this.activeTurns.set(turnKey, next);
    }
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.records) {
      if (entry.expiresAtMs <= nowMs && !this.hasInFlightAction(entry)) {
        this.records.delete(key);
      }
    }
  }

  private evictOneInactiveOrThrow(): void {
    for (const key of this.records.keys()) {
      if (!this.isTurnActive(key)) {
        this.records.delete(key);
        return;
      }
    }
    throw new WindowsAppTurnLedgerCapacityError();
  }

  private getOrCreate(turnKey: string, nowMs: number): TurnLedgerRecord {
    this.pruneExpired(nowMs);
    const existing = this.records.get(turnKey);
    if (existing) {
      existing.expiresAtMs = nowMs + this.ttlMs;
      // Refresh MRU order without evicting any live or settled entry at capacity.
      this.records.delete(turnKey);
      this.records.set(turnKey, existing);
      return existing;
    }
    while (this.records.size >= this.maxEntries) {
      this.evictOneInactiveOrThrow();
    }
    const created: TurnLedgerRecord = {
      expiresAtMs: nowMs + this.ttlMs,
      attemptedActions: new Map(),
      attemptedRequestOutcomes: new Map(),
    };
    this.records.set(turnKey, created);
    return created;
  }

  getActionState(turnKey: string, actionFingerprint: string, nowMs: number): TurnActionAttemptState | undefined {
    this.pruneExpired(nowMs);
    const entry = this.records.get(turnKey);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= nowMs && !this.hasInFlightAction(entry)) {
      this.records.delete(turnKey);
      return undefined;
    }
    return entry.attemptedActions.get(actionFingerprint);
  }

  hasAttemptedAction(turnKey: string, actionFingerprint: string, nowMs: number): boolean {
    return this.getActionState(turnKey, actionFingerprint, nowMs) !== undefined;
  }

  hasAnyTerminalAction(turnKey: string, nowMs: number): boolean {
    this.pruneExpired(nowMs);
    const entry = this.records.get(turnKey);
    if (!entry) return false;
    if (entry.expiresAtMs <= nowMs && !this.hasInFlightAction(entry)) {
      this.records.delete(turnKey);
      return false;
    }
    for (const state of entry.attemptedActions.values()) {
      if (state === 'applied' || state === 'sent_refused' || state === 'uncertain') {
        return true;
      }
    }
    return false;
  }

  recordAttemptedAction(
    turnKey: string,
    actionFingerprint: string,
    nowMs: number,
    state: TurnActionAttemptState = 'in_flight',
  ): void {
    const entry = this.getOrCreate(turnKey, nowMs);
    if (entry.attemptedActions.has(actionFingerprint)) {
      entry.attemptedActions.delete(actionFingerprint);
      entry.attemptedActions.set(actionFingerprint, state);
      return;
    }
    while (entry.attemptedActions.size >= this.maxActionsPerTurn) {
      let evicted = false;
      for (const [existingKey, existingState] of entry.attemptedActions) {
        if (existingState !== 'in_flight') {
          entry.attemptedActions.delete(existingKey);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        throw new WindowsAppTurnLedgerCapacityError(
          'The per-turn action limit is full of in-flight Windows commands, so nothing was changed.',
        );
      }
    }
    entry.attemptedActions.set(actionFingerprint, state);
  }

  clearInFlightAction(turnKey: string, actionFingerprint: string, nowMs: number): void {
    const entry = this.records.get(turnKey);
    if (!entry) return;
    if (entry.attemptedActions.get(actionFingerprint) === 'in_flight') {
      entry.attemptedActions.delete(actionFingerprint);
    }
    if (entry.attemptedActions.size === 0 && entry.attemptedRequestOutcomes.size === 0 && !this.isTurnActive(turnKey)) {
      this.records.delete(turnKey);
    } else if (entry.expiresAtMs <= nowMs && !this.hasInFlightAction(entry)) {
      this.records.delete(turnKey);
    }
  }

  getAttemptedRequestOutcome(turnKey: string, requestKey: string, nowMs: number): RecordedTurnRequestOutcome | undefined {
    this.pruneExpired(nowMs);
    const entry = this.records.get(turnKey);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= nowMs && !this.hasInFlightAction(entry)) {
      this.records.delete(turnKey);
      return undefined;
    }
    return entry.attemptedRequestOutcomes.get(requestKey);
  }

  recordAttemptedRequestOutcome(
    turnKey: string,
    requestKey: string,
    record: RecordedTurnRequestOutcome,
    nowMs: number,
  ): void {
    const entry = this.getOrCreate(turnKey, nowMs);
    if (entry.attemptedRequestOutcomes.has(requestKey)) {
      entry.attemptedRequestOutcomes.delete(requestKey);
      entry.attemptedRequestOutcomes.set(requestKey, record);
      return;
    }
    while (entry.attemptedRequestOutcomes.size >= this.maxRequestOutcomesPerTurn) {
      const oldestKey = entry.attemptedRequestOutcomes.keys().next().value;
      if (oldestKey === undefined) break;
      entry.attemptedRequestOutcomes.delete(oldestKey);
    }
    entry.attemptedRequestOutcomes.set(requestKey, record);
  }

  private waitOnEntry<TRequest extends ReflexDecisionRequestShape>(
    requestKey: string,
    entry: InFlightTurnEntry,
    waiterSignal: AbortSignal,
    isLeader: boolean,
  ): Promise<
    | { readonly cancelled: true }
    | { readonly cancelled: false; readonly joined: boolean; readonly result: RunWindowsAppDecisionTurnResult<TRequest> }
  > {
    if (waiterSignal.aborted) {
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        if (this.inFlightRequests.get(requestKey) === entry) {
          this.inFlightRequests.delete(requestKey);
        }
        entry.controller.abort();
        return entry.promise.then((result) => ({
          cancelled: false as const,
          joined: !isLeader,
          result: result as RunWindowsAppDecisionTurnResult<TRequest>,
        }));
      }
      return Promise.resolve({ cancelled: true });
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0) {
          // Evict BEFORE aborting so a synchronous replacement triggered by abort never joins an aborted entry.
          if (this.inFlightRequests.get(requestKey) === entry) {
            this.inFlightRequests.delete(requestKey);
          }
          entry.controller.abort();
          // Last waiter aborted: await the shared run's settled result so a post-send abort
          // preserves `dispatchState: 'uncertain'` (`dispatched: true`) instead of reporting `not_sent`.
          entry.promise.then(
            (result) =>
              resolve({
                cancelled: false,
                joined: !isLeader,
                result: result as RunWindowsAppDecisionTurnResult<TRequest>,
              }),
            (error) => reject(error),
          );
          return;
        }
        resolve({ cancelled: true });
      };
      waiterSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (result) => {
          if (settled) return;
          settled = true;
          waiterSignal.removeEventListener('abort', onAbort);
          entry.waiters = Math.max(0, entry.waiters - 1);
          resolve({
            cancelled: false,
            joined: !isLeader,
            result: result as RunWindowsAppDecisionTurnResult<TRequest>,
          });
        },
        (error) => {
          if (settled) return;
          settled = true;
          waiterSignal.removeEventListener('abort', onAbort);
          entry.waiters = Math.max(0, entry.waiters - 1);
          reject(error);
        },
      );
    });
  }

  joinOrStartInFlight<TRequest extends ReflexDecisionRequestShape>(
    turnKey: string,
    requestKey: string,
    waiterSignal: AbortSignal,
    startFn: (sharedSignal: AbortSignal) => Promise<RunWindowsAppDecisionTurnResult<TRequest>>,
  ): Promise<
    | { readonly cancelled: true }
    | { readonly cancelled: false; readonly joined: boolean; readonly result: RunWindowsAppDecisionTurnResult<TRequest> }
  > {
    if (waiterSignal.aborted) {
      return Promise.resolve({ cancelled: true });
    }
    const existing = this.inFlightRequests.get(requestKey);
    if (existing && !existing.controller.signal.aborted) {
      existing.waiters += 1;
      return this.waitOnEntry<TRequest>(requestKey, existing, waiterSignal, false);
    }
    if (this.inFlightRequests.size >= this.maxEntries) {
      return Promise.reject(new WindowsAppTurnLedgerCapacityError());
    }
    const controller = new AbortController();
    this.incrementActiveTurn(turnKey);
    const promise = this.runSerialized(turnKey, () => startFn(controller.signal)).finally(() => {
      this.decrementActiveTurn(turnKey);
      const current = this.inFlightRequests.get(requestKey);
      if (current?.controller === controller) {
        this.inFlightRequests.delete(requestKey);
      }
    });
    const entry: InFlightTurnEntry = {
      turnKey,
      controller,
      waiters: 1,
      promise: promise as Promise<RunWindowsAppDecisionTurnResult<ReflexDecisionRequestShape>>,
    };
    this.inFlightRequests.set(requestKey, entry);
    return this.waitOnEntry<TRequest>(requestKey, entry, waiterSignal, true);
  }

  runSerialized<T>(turnKey: string, fn: () => Promise<T>): Promise<T> {
    if (!this.turnQueues.has(turnKey) && this.turnQueues.size >= this.maxEntries) {
      return Promise.reject(new WindowsAppTurnLedgerCapacityError());
    }
    this.incrementActiveTurn(turnKey);
    const previous = this.turnQueues.get(turnKey) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.turnQueues.set(turnKey, tail);
    void tail.finally(() => {
      this.decrementActiveTurn(turnKey);
      if (this.turnQueues.get(turnKey) === tail) {
        this.turnQueues.delete(turnKey);
      }
    });
    return run;
  }
}

const defaultWindowsAppDecisionTurnLedger = new WindowsAppDecisionTurnLedger();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hashSha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function resolveConsistentNowMs(
  options: { readonly now?: () => Date },
  broker: { readonly currentTimeMs?: () => number } | undefined,
  turnLedger: WindowsAppDecisionTurnLedger,
): number {
  if (options.now) return options.now().getTime();
  if (turnLedger.hasCustomClock) return turnLedger.currentTimeMs();
  if (broker && typeof broker.currentTimeMs === 'function') return broker.currentTimeMs();
  return turnLedger.currentTimeMs();
}

function buildTurnKey(ownerId: string, scopeId: string, turnId: string): string {
  return `${ownerId.toLowerCase()}\0${scopeId}\0${turnId}`;
}

function buildAuthorityDigest(request: FastifyRequest): string {
  const reqRecord = request as unknown as Record<string, unknown>;
  const principalId =
    typeof request.principal?.objectId === 'string' ? request.principal.objectId.toLowerCase() : '';
  const tenantId =
    typeof request.principal?.tenantId === 'string' ? request.principal.tenantId.toLowerCase() : '';
  const hasAgent = reqRecord.agentPrincipal != null ? '1' : '0';
  const hasRunner = reqRecord.runnerPrincipal != null ? '1' : '0';
  const hasPiMcp = reqRecord.piMcpAccess === true ? '1' : '0';
  const jarvisPi = typeof reqRecord.jarvisPi === 'string' ? reqRecord.jarvisPi : '';
  const ownerSessionId = typeof request.ownerSession?.id === 'string' ? request.ownerSession.id : '';
  return [principalId, tenantId, hasAgent, hasRunner, hasPiMcp, jarvisPi, ownerSessionId].join(':');
}

function buildRequestCoalesceKey(
  turnKey: string,
  channel: WindowsAppDecisionChannel,
  voiceMode: WindowsAppVoiceMode | undefined,
  rawTextHash: string,
  origin: WindowsTurnOrigin,
  authority: string,
  commandTarget: string | undefined,
  hasAuditStore: boolean,
): string {
  return [
    turnKey,
    channel,
    voiceMode ?? 'chat',
    rawTextHash,
    authority,
    origin.surface,
    origin.tabId ?? '',
    origin.grant ?? '',
    commandTarget ?? '',
    hasAuditStore ? 'audit:1' : 'audit:0',
  ].join('\0');
}

/**
 * Session- and revision-independent per-turn request dedup key scoped under `(ownerId, clientId, turnId)`.
 * Keeps replay/dedup aligned across SSE session reconnects and snapshot revision bumps while still verifying
 * full 5-field origin and live session/revision on replay.
 */
function buildTurnRequestOutcomeKey(
  channel: WindowsAppDecisionChannel,
  voiceMode: WindowsAppVoiceMode | undefined,
  rawTextHash: string,
  commandTarget: string | undefined,
): string {
  return [channel, voiceMode ?? 'chat', rawTextHash, commandTarget ?? ''].join('\0');
}

const NON_DEDUPED_ERROR_REASONS = new Set<string>([
  'cancelled',
  'turn_ledger_capacity',
  'unauthorized',
  'originating_client_mismatch',
  'audit_unavailable',
  'owner_text_mismatch',
  'decision_request_collision',
]);

function shouldRecordAttemptedOutcome(outcome: WindowsAppDecisionTurnOutcome): boolean {
  if (outcome.kind === 'control_applied' || outcome.kind === 'show_data_applied') {
    return true;
  }
  if (outcome.kind === 'error') {
    return !NON_DEDUPED_ERROR_REASONS.has(outcome.reason);
  }
  return false;
}

function safeRecordAttemptedRequestOutcome(
  turnLedger: WindowsAppDecisionTurnLedger,
  leaseTurnKey: string,
  requestOutcomeKey: string,
  record: RecordedTurnRequestOutcome,
  nowMs: number,
): void {
  try {
    turnLedger.recordAttemptedRequestOutcome(leaseTurnKey, requestOutcomeKey, record, nowMs);
  } catch (error) {
    if (!(error instanceof WindowsAppTurnLedgerCapacityError)) {
      throw error;
    }
  }
}

function resolveStableTurnId(
  request: FastifyRequest,
  explicitTurnId: string | undefined,
  hasExplicitTurnId: boolean,
  channel: WindowsAppDecisionChannel,
): { readonly ok: true; readonly turnId: string } | { readonly ok: false } {
  if (hasExplicitTurnId && explicitTurnId !== undefined) {
    if (
      typeof explicitTurnId !== 'string' ||
      explicitTurnId.length === 0 ||
      explicitTurnId !== explicitTurnId.trim() ||
      explicitTurnId.length > MAX_WINDOWS_APP_TURN_ID_LENGTH ||
      hasAsciiControlChar(explicitTurnId)
    ) {
      return { ok: false };
    }
    return { ok: true, turnId: explicitTurnId };
  }
  if (channel === 'voice') {
    return { ok: false };
  }
  const rawReqId = (request as { readonly id?: unknown }).id;
  if (typeof rawReqId === 'string') {
    const trimmed = rawReqId.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= MAX_WINDOWS_APP_TURN_ID_LENGTH - 4 &&
      !hasAsciiControlChar(trimmed)
    ) {
      return { ok: true, turnId: `req:${trimmed}` };
    }
  } else if (typeof rawReqId === 'number' && Number.isFinite(rawReqId) && Number.isInteger(rawReqId) && rawReqId >= 0) {
    return { ok: true, turnId: `req:${String(rawReqId)}` };
  }
  return { ok: false };
}

/**
 * Computes a revision-independent SHA-256 fingerprint for a decoded Windows v2 plan
 * (excluding `revision` and `commandId`) so a revision bump (`rev-1` -> `rev-2`) within
 * the same `(ownerId, sessionId, turnId)` cannot replay an already-attempted command.
 */
export function computeWindowsAppTurnActionFingerprint(
  plan: WindowsAppControlPlanOutcome | WindowsAppShowDataPlanOutcome,
): string {
  if (plan.kind === 'control') {
    const cmd = plan.command;
    return hashSha256(
      JSON.stringify([
        'control',
        cmd.ref,
        cmd.action,
        cmd.relativeRef ?? null,
        cmd.match ?? null,
        cmd.text ?? null,
      ]),
    );
  }
  const req = plan.request;
  if (req.topic === 'note') {
    return hashSha256(
      JSON.stringify([
        'show-data-note',
        req.intent,
        'period' in req && req.period === 'yesterday' ? ['period', 'yesterday'] : ['title', req.noteTitle],
      ]),
    );
  }
  if (req.topic === 'calendar' && req.filter === 'free') {
    return hashSha256(
      JSON.stringify([
        'show-data-calendar-free',
        req.intent,
        req.period,
        req.durationMinutes ?? null,
      ]),
    );
  }
  return hashSha256(
    JSON.stringify([
      'show-data',
      req.topic,
      req.intent,
      'period' in req ? req.period ?? null : null,
      'scope' in req ? req.scope ?? null : null,
      'filter' in req ? req.filter ?? null : null,
      'muscle' in req ? req.muscle ?? null : null,
    ]),
  );
}

function makeTerminalError(
  code: WindowsAppDecisionErrorCode,
  reason: string,
  message: string,
  options?: {
    readonly dispatchState?: WindowsV2DispatchState;
    readonly contradictedAction?: string;
    readonly unclassifiedPreDispatch?: true;
  },
): WindowsAppDecisionExecutionError {
  const dispatchState: WindowsV2DispatchState = options?.dispatchState ?? 'not_sent';
  return Object.freeze({
    kind: 'error',
    code,
    reason,
    message,
    terminal: true,
    retryable: false,
    fallbackToPi: false,
    dispatchState,
    dispatched: dispatchState !== 'not_sent',
    ...(dispatchState === 'uncertain' ? { outcomeUnknown: true as const } : {}),
    ...(options?.contradictedAction !== undefined ? { contradictedAction: options.contradictedAction } : {}),
    ...(options?.unclassifiedPreDispatch && dispatchState === 'not_sent' ? { unclassifiedPreDispatch: true as const } : {}),
  });
}

function fromPlannerError(error: WindowsAppDecisionError): WindowsAppDecisionExecutionError {
  return makeTerminalError(error.code, error.reason, error.message, {
    dispatchState: 'not_sent',
    ...(error.unclassifiedPreDispatch ? { unclassifiedPreDispatch: true as const } : {}),
  });
}

function mapBrokerErrorCode(code: WindowsV2ErrorCode): WindowsAppDecisionErrorCode {
  switch (code) {
    case 'stale_revision':
    case 'stale_selection':
    case 'stale_snapshot':
    case 'session_changed':
    case 'origin_disconnected':
      return 'stale';
    case 'v1_client':
    case 'action_not_advertised':
    case 'capability_unavailable':
      return 'unsupported';
    case 'target_not_visible':
    case 'missing_snapshot':
    case 'missing_origin':
    case 'non_windows_client':
    case 'ambiguous_client':
      return 'unavailable';
    case 'toggle_already_enabled':
    case 'toggle_already_disabled':
    case 'invalid_toggle':
    case 'invalid_sibling':
    case 'untrusted_note_path':
    case 'untrusted_availability':
    case 'availability_timezone_mismatch':
    case 'availability_day_mismatch':
    case 'duplicate_command_id':
      return 'refused';
    case 'invalid_command':
      return 'failed';
  }
}

function mapShowDataErrorCode(code: WindowsShowDataError['code']): WindowsAppDecisionErrorCode {
  switch (code) {
    case 'capability_unavailable':
    case 'invalid_request':
      return 'unsupported';
    case 'ambiguous':
      return 'ambiguous';
    case 'unauthorized':
      return 'refused';
    case 'not_found':
    case 'upstream_unavailable':
    case 'aborted':
      return 'unavailable';
  }
}

/**
 * Strips v2-owned `workspace_command` `operation: 'control'` (including stale-revision controls) and
 * `operation: 'show-data'` reflex targets, while preserving all non-v2 workspace targets (window management,
 * layout, context panel, page/settings navigation), PC targets, and browser targets.
 */
export function stripDuplicateV1ControlTargets<TTarget extends WindowsAppBaseReflexTarget>(
  targets: readonly TTarget[],
  controlContext: WorkspaceControlContextV2,
): {
  readonly targets: readonly TTarget[];
  readonly removedChoices: ReadonlySet<string>;
  readonly removedCount: number;
} {
  if (controlContext.version !== 2) {
    return {
      targets: [...targets],
      removedChoices: new Set<string>(),
      removedCount: 0,
    };
  }
  const kept: TTarget[] = [];
  const removedChoices = new Set<string>();
  for (const target of targets) {
    const args = target.arguments;
    const isV2OwnedWorkspaceTarget =
      target.tool.name === 'workspace_command' &&
      (args.operation === 'control' || args.operation === 'show-data');
    if (isV2OwnedWorkspaceTarget) {
      removedChoices.add(target.choice);
    } else {
      kept.push(target);
    }
  }

  return Object.freeze({
    targets: Object.freeze(kept),
    removedChoices,
    removedCount: removedChoices.size,
  });
}

const BASE_PARTITION_SENTINEL_KEYS = new Set<string>([
  'main_agent',
  'none',
  'windows_command_missing',
  'windows_command_ambiguous',
  'windows_command_unsupported',
]);
const BASE_NON_TARGET_CHOICE_KEYS = BASE_PARTITION_SENTINEL_KEYS;

function collectBaseChoiceKeys(
  questions: Readonly<Record<string, unknown>>,
  baseQuestionKeys: ReadonlySet<string>,
): Set<string> {
  const keys = new Set<string>();
  for (const [questionKey, question] of Object.entries(questions)) {
    if (!isBaseTargetQuestionKey(questionKey) || !baseQuestionKeys.has(questionKey)) continue;
    if (!isPlainRecord(question) || question.type !== 'choice' || !isPlainRecord(question.criteria)) {
      continue;
    }
    for (const choiceKey of Object.keys(question.criteria)) {
      if (BASE_NON_TARGET_CHOICE_KEYS.has(choiceKey) || BASE_TARGET_GROUP_KEY_PATTERN.test(choiceKey)) {
        continue;
      }
      keys.add(choiceKey);
    }
  }
  return keys;
}

function removeChoicesFromBaseDecisionRequest<TRequest extends ReflexDecisionRequestShape>(
  baseRequest: TRequest,
  removedChoices: ReadonlySet<string>,
): TRequest {
  const nextQuestions: Record<string, unknown> = { ...baseRequest.questions };
  let changed = false;
  for (const [questionKey, question] of Object.entries(baseRequest.questions)) {
    if (!isBaseTargetQuestionKey(questionKey)) continue;
    if (!isPlainRecord(question) || question.type !== 'choice' || !isPlainRecord(question.criteria)) {
      continue;
    }
    const isPartition = isBaseTargetPartitionQuestionKey(questionKey);
    const filteredCriteria: Record<string, unknown> = {};
    let questionChanged = false;
    for (const [choice, description] of Object.entries(question.criteria)) {
      if (removedChoices.has(choice)) {
        questionChanged = true;
        continue;
      }
      filteredCriteria[choice] = description;
    }
    const concreteRemainingCount = Object.keys(filteredCriteria).filter(
      (key) => !BASE_PARTITION_SENTINEL_KEYS.has(key) && !BASE_TARGET_GROUP_KEY_PATTERN.test(key),
    ).length;
    if (isPartition && concreteRemainingCount === 0) {
      delete nextQuestions[questionKey];
      changed = true;
      continue;
    }
    if (!questionChanged) continue;
    changed = true;
    nextQuestions[questionKey] = {
      ...question,
      criteria: filteredCriteria,
    };
  }
  const targetQuestion = nextQuestions.target;
  if (isPlainRecord(targetQuestion) && targetQuestion.type === 'choice' && isPlainRecord(targetQuestion.criteria)) {
    const survivingGroups: string[] = [];
    const prunedGroups: string[] = [];
    const nextTargetCriteria: Record<string, unknown> = {};
    for (const [choiceKey, description] of Object.entries(targetQuestion.criteria)) {
      const groupMatch = BASE_TARGET_GROUP_KEY_PATTERN.exec(choiceKey);
      if (groupMatch) {
        const domain = groupMatch[1]!;
        if (hasSurvivingBaseTargetPartition(nextQuestions, domain)) {
          survivingGroups.push(choiceKey);
          nextTargetCriteria[choiceKey] = description;
        } else {
          prunedGroups.push(choiceKey);
        }
        continue;
      }
      nextTargetCriteria[choiceKey] = description;
    }
    if (prunedGroups.length > 0) {
      const targetPresentTerminals = (['windows_command_missing', 'windows_command_ambiguous', 'windows_command_unsupported'] as const)
        .filter((key) => Object.hasOwn(nextTargetCriteria, key));
      const targetInstructions = typeof targetQuestion.instructions === 'string'
        ? rewritePrunedBaseGroupInstructions(targetQuestion.instructions, survivingGroups, targetPresentTerminals)
        : undefined;
      nextQuestions.target = {
        ...targetQuestion,
        ...(targetInstructions !== undefined ? { instructions: targetInstructions } : {}),
        criteria: nextTargetCriteria,
      };
      changed = true;
    }
  }
  if (!changed) return baseRequest;
  return {
    ...baseRequest,
    questions: nextQuestions,
  };
}

function countConcreteBaseTargetChoiceOptions(
  questions: Readonly<Record<string, unknown>>,
  baseQuestionKeys?: ReadonlySet<string>,
): number {
  let count = 0;
  for (const [key, question] of Object.entries(questions)) {
    if (!isBaseTargetQuestionKey(key)) continue;
    if (baseQuestionKeys && !baseQuestionKeys.has(key)) continue;
    if (isPlainRecord(question) && question.type === 'choice' && isPlainRecord(question.criteria)) {
      for (const choiceKey of Object.keys(question.criteria)) {
        if (BASE_NON_TARGET_CHOICE_KEYS.has(choiceKey) || BASE_TARGET_GROUP_KEY_PATTERN.test(choiceKey)) {
          continue;
        }
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Measures the serialized UTF-8 byte size and choice-question counts of a native Decision request.
 */
export function measureDecisionRequest(
  request: ReflexDecisionRequestShape,
  baseBytes?: number,
  deduplicatedV1ControlTargets = 0,
): WindowsAppDecisionRequestMetrics {
  const augmentedBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
  let questionCount = 0;
  let totalChoiceOptions = 0;
  let largestChoiceQuestionOptions = 0;
  for (const question of Object.values(request.questions)) {
    questionCount += 1;
    if (isPlainRecord(question) && question.type === 'choice' && isPlainRecord(question.criteria)) {
      const count = Object.keys(question.criteria).length;
      totalChoiceOptions += count;
      if (count > largestChoiceQuestionOptions) largestChoiceQuestionOptions = count;
    }
  }
  const effectiveBaseBytes = baseBytes ?? augmentedBytes;
  return Object.freeze({
    baseBytes: effectiveBaseBytes,
    augmentedBytes,
    addedBytes: Math.max(0, augmentedBytes - effectiveBaseBytes),
    questionCount,
    totalChoiceOptions,
    largestChoiceQuestionOptions,
    deduplicatedV1ControlTargets,
  });
}

function isValidWindowsTurnOrigin(origin: unknown): origin is WindowsTurnOrigin {
  if (!isPlainRecord(origin)) return false;
  if (typeof origin.ownerId !== 'string' || origin.ownerId.trim().length === 0 || origin.ownerId !== origin.ownerId.trim()) {
    return false;
  }
  if (!isWindowsClientId(origin.clientId)) return false;
  if (origin.surface !== 'widget' && origin.surface !== 'desktop' && origin.surface !== 'browser') {
    return false;
  }
  if (origin.surface === 'browser') {
    if (typeof origin.tabId !== 'string' || !WINDOWS_BROWSER_TAB_ID_PATTERN.test(origin.tabId)) {
      return false;
    }
    if (origin.grant !== undefined && (typeof origin.grant !== 'string' || !WINDOWS_ORIGIN_GRANT_PATTERN.test(origin.grant))) {
      return false;
    }
  } else {
    if (origin.tabId !== undefined || origin.grant !== undefined) {
      return false;
    }
  }
  return true;
}

function resolveAuthenticatedOwnerOrigin(
  request: FastifyRequest,
  explicitOrigin: WindowsTurnOrigin | undefined,
):
  | { readonly ok: true; readonly origin: WindowsTurnOrigin }
  | { readonly ok: false; readonly reason: 'missing_origin' | 'invalid_origin' | 'unauthorized' } {
  // Verify authenticated owner principal BEFORE reading active origin or touching any broker/data state.
  if (!hasAuthenticatedOwnerPrincipal(request)) {
    return { ok: false, reason: 'unauthorized' };
  }
  const activeOrigin = windowsTurn.getStore();
  if (!activeOrigin) return { ok: false, reason: 'missing_origin' };
  if (!isValidWindowsTurnOrigin(activeOrigin)) {
    return { ok: false, reason: 'invalid_origin' };
  }
  if (
    explicitOrigin !== undefined &&
    (!isValidWindowsTurnOrigin(explicitOrigin) ||
      activeOrigin.ownerId !== explicitOrigin.ownerId ||
      activeOrigin.clientId !== explicitOrigin.clientId ||
      activeOrigin.surface !== explicitOrigin.surface ||
      (activeOrigin.tabId ?? null) !== (explicitOrigin.tabId ?? null) ||
      (activeOrigin.grant ?? null) !== (explicitOrigin.grant ?? null))
  ) {
    return { ok: false, reason: 'unauthorized' };
  }
  if (!hasAuthenticatedOwnerPrincipal(request, activeOrigin)) {
    return { ok: false, reason: 'unauthorized' };
  }
  return { ok: true, origin: activeOrigin };
}

function verifyActiveOriginMatchesPrepared(
  request: FastifyRequest,
  expectedOrigin: WindowsTurnOrigin,
  expectedClientId: string,
  expectedOwnerId: string,
  expectedSurface: WindowsTurnOrigin['surface'],
):
  | { readonly ok: true; readonly activeOrigin: WindowsTurnOrigin }
  | { readonly ok: false; readonly error: WindowsAppDecisionExecutionError } {
  const activeOrigin = windowsTurn.getStore();
  if (!activeOrigin) {
    return {
      ok: false,
      error: makeTerminalError(
        'refused',
        'originating_client_mismatch',
        'Only an active authenticated Windows turn can execute version 2 workspace commands.',
      ),
    };
  }
  if (
    !isValidWindowsTurnOrigin(activeOrigin) ||
    !isValidWindowsTurnOrigin(expectedOrigin) ||
    expectedOrigin.ownerId !== expectedOwnerId ||
    expectedOrigin.clientId !== expectedClientId ||
    expectedOrigin.surface !== expectedSurface
  ) {
    return {
      ok: false,
      error: makeTerminalError(
        'refused',
        'invalid_origin',
        'The active Windows turn origin is invalid, so nothing was changed.',
      ),
    };
  }
  if (activeOrigin.ownerId !== expectedOwnerId || !hasAuthenticatedOwnerPrincipal(request, activeOrigin)) {
    return {
      ok: false,
      error: makeTerminalError(
        'refused',
        'unauthorized',
        'Only an authenticated owner Chat or Voice turn can execute version 2 workspace commands, so nothing was changed.',
      ),
    };
  }
  if (activeOrigin.clientId !== expectedClientId) {
    return {
      ok: false,
      error: makeTerminalError(
        'refused',
        'originating_client_mismatch',
        'The originating Windows client is no longer active, so nothing was changed.',
      ),
    };
  }
  if (
    activeOrigin.surface !== expectedSurface ||
    (activeOrigin.tabId ?? null) !== (expectedOrigin.tabId ?? null) ||
    (activeOrigin.grant ?? null) !== (expectedOrigin.grant ?? null)
  ) {
    return {
      ok: false,
      error: makeTerminalError(
        'stale',
        'origin_disconnected',
        'The originating Windows turn is no longer active, so nothing was changed.',
      ),
    };
  }
  return { ok: true, activeOrigin };
}

function isValidNoulAnswer(value: unknown): value is { readonly type: 'noul'; readonly noul: number } {
  return (
    isPlainRecord(value) &&
    value.type === 'noul' &&
    typeof value.noul === 'number' &&
    Number.isFinite(value.noul) &&
    value.noul >= 0 &&
    value.noul <= 1
  );
}

function parseChoiceAnswer(value: unknown):
  | {
    readonly ok: true;
    readonly choice: string;
    readonly confidence: number;
    readonly probabilities?: Readonly<Record<string, number>>;
  }
  | { readonly ok: false } {
  if (!isPlainRecord(value) || value.type !== 'choice') return { ok: false };
  if (typeof value.choice !== 'string' || !value.choice) return { ok: false };
  if (
    typeof value.confidence !== 'number' ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1
  ) {
    return { ok: false };
  }
  let probabilities: Readonly<Record<string, number>> | undefined;
  if (value.probabilities !== undefined) {
    if (!isPlainRecord(value.probabilities)) return { ok: false };
    const validated: Record<string, number> = {};
    for (const [key, prob] of Object.entries(value.probabilities)) {
      if (typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0 || prob > 1) {
        return { ok: false };
      }
      validated[key] = prob;
    }
    probabilities = validated;
  }
  return {
    ok: true,
    choice: value.choice,
    confidence: value.confidence,
    ...(probabilities ? { probabilities } : {}),
  };
}

function isCertainChoice(
  parsed: {
    readonly choice: string;
    readonly confidence: number;
    readonly probabilities?: Readonly<Record<string, number>>;
  },
  minConfidence: number,
  minMargin: number,
): boolean {
  if (parsed.confidence < minConfidence) return false;
  if (!parsed.probabilities) return true;
  const chosenProb = parsed.probabilities[parsed.choice];
  if (chosenProb === undefined) return false;
  let runnerUp = 0;
  for (const [key, prob] of Object.entries(parsed.probabilities)) {
    if (key === parsed.choice) continue;
    if (prob > runnerUp) runnerUp = prob;
  }
  return chosenProb - runnerUp >= minMargin;
}

function resolveThresholds(thresholds: Partial<WindowsAppDecisionThresholds> | undefined): {
  readonly choiceConfidence: number;
  readonly choiceMargin: number;
  readonly addressed: number;
  readonly confirmation: number;
  readonly completeCommand: number;
} {
  return {
    choiceConfidence: thresholds?.choiceConfidence ?? jevChoiceConfidenceThreshold,
    choiceMargin: thresholds?.ambiguityMargin ?? DEFAULT_AMBIGUITY_MARGIN,
    addressed: thresholds?.addressed ?? reflexAddressedThreshold,
    confirmation: thresholds?.confirmation ?? reflexConfirmationThreshold,
    completeCommand: thresholds?.completeCommand ?? reflexCompleteCommandThreshold,
  };
}

/**
 * Validates and bridges a flat planner `WindowsAppShowDataPlanOutcome` (`plan.request` as a
 * direct `WindowsDataRequest` with `intent: 'data' | 'view'` and no `operation`/`target` wrappers)
 * into a validated resolver input.
 *
 * Model-supplied `notePath`, `availability`, and `timeZone` are always refused before handing off to the resolver validator.
 */
export function bridgeShowDataPlanToResolverRequest(
  plan: WindowsAppShowDataPlanOutcome,
): BridgedShowDataResolverRequest {
  const raw = plan.request as unknown as Record<string, unknown>;
  if (!isPlainRecord(raw)) {
    throw new WindowsShowDataError('invalid_request', 'Planned show-data request must be an object.');
  }

  // Explicitly refuse model-supplied server-resolved fields before handing off to the shared resolver validator.
  if (
    Object.hasOwn(raw, 'notePath') ||
    Object.hasOwn(raw, 'availability') ||
    Object.hasOwn(raw, 'timeZone')
  ) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Model-supplied note paths, availability slots, and time zones are not permitted.',
    );
  }

  // Flat WindowsDataRequest must never carry operation/target wrappers or legacy mode fields.
  if (Object.hasOwn(raw, 'operation') || Object.hasOwn(raw, 'target')) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Planned show-data requests must be flat WindowsDataRequest objects without operation or target wrappers, so nothing was shown.',
    );
  }
  if (Object.hasOwn(plan, 'mode') && (plan as unknown as Record<string, unknown>).mode !== undefined) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Legacy show-data mode is not supported; use canonical intent data or view, so nothing was shown.',
    );
  }

  if (plan.intent !== 'data' && plan.intent !== 'view') {
    throw new WindowsShowDataError(
      'invalid_request',
      'Planned show-data intent must be data or view, so nothing was shown.',
    );
  }
  // Align omitted request.intent with resolver default ('data') instead of downgrading to 'view'.
  const rawIntent = raw.intent === undefined ? 'data' : raw.intent;
  if (rawIntent !== 'data' && rawIntent !== 'view') {
    throw new WindowsShowDataError(
      'invalid_request',
      'Planned show-data request intent must be data or view, so nothing was shown.',
    );
  }
  if (rawIntent !== plan.intent) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Planned show-data request intent did not match the outcome intent, so nothing was shown.',
    );
  }

  // Preserve planner-decided intent verbatim (do not coerce pure view -> data from baseIntent or separatePiAnalysisRequested).
  const effectiveIntent: 'view' | 'data' = plan.intent;
  const mixedAnswerAndShow = effectiveIntent === 'data';
  const forwarded: Record<string, unknown> = { ...raw, intent: effectiveIntent };
  const resolverInput = preserveGenericViewPeriodOmission(
    raw as { readonly period?: unknown },
    validateWindowsDataRequest(forwarded),
  );
  return Object.freeze({
    resolverInput,
    intent: effectiveIntent,
    mixedAnswerAndShow,
  });
}

const allowedControlCommandKeys = new Set([
  'operation',
  'target',
  'revision',
  'ref',
  'action',
  'text',
  'match',
  'relativeRef',
]);

function buildValidatedBrokerControlRequest(
  command: WindowsControlCommandPlan,
  commandId: string,
): { readonly ok: true; readonly request: WindowsControlV2Request } | { readonly ok: false; readonly error: WindowsAppDecisionExecutionError } {
  const raw = command as unknown as Record<string, unknown>;
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      error: makeTerminalError('failed', 'invalid_control_plan', 'The planned Windows control command is malformed, so nothing was changed.'),
    };
  }
  if (raw.operation !== 'control') {
    return {
      ok: false,
      error: makeTerminalError('unsupported', 'invalid_control_wrapper', 'The planned control operation wrapper is invalid, so nothing was changed.'),
    };
  }
  if (Object.hasOwn(raw, 'target') && raw.target !== undefined && raw.target !== 'desktop') {
    return {
      ok: false,
      error: makeTerminalError('unsupported', 'invalid_control_target', 'The planned control target wrapper is unsupported, so nothing was changed.'),
    };
  }
  for (const key of Object.keys(raw)) {
    if (!allowedControlCommandKeys.has(key)) {
      return {
        ok: false,
        error: makeTerminalError('unsupported', 'unsupported_control_modifier', 'The planned control command contained an unsupported modifier, so nothing was changed.'),
      };
    }
  }

  const wireCandidate: Record<string, unknown> = { ...raw, commandId };
  if (!isWorkspaceCommand(wireCandidate)) {
    return {
      ok: false,
      error: makeTerminalError('failed', 'wire_contract_invalid', 'The planned Windows control command failed shared wire contract validation, so nothing was changed.'),
    };
  }

  // Strip ONLY the validated structural `operation: 'control'` wrapper; broker sets `operation: 'control'` and checks every remaining field.
  const rest: Record<string, unknown> = { ...raw, commandId };
  delete rest.operation;
  return {
    ok: true,
    request: rest as unknown as WindowsControlV2Request,
  };
}

type UnwrappedNativeDecisionAnswers =
  | { readonly ok: true; readonly answers: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly error: WindowsAppDecisionExecutionError };

function mapJevFailureToTerminalError(failure: JevFailure): WindowsAppDecisionExecutionError {
  switch (failure.failure) {
    case 'rate_limited':
      return makeTerminalError(
        'unavailable',
        'decision_rate_limited',
        'The fast Decision classifier is rate limited right now, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      );
    case 'timeout':
      return makeTerminalError(
        'unavailable',
        'decision_timeout',
        'The fast Decision classifier timed out, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      );
    case 'invalid_answer':
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The fast Decision classifier returned a malformed answer, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      );
    case 'billing':
    case 'auth':
    case 'network_error':
      return makeTerminalError(
        'unavailable',
        `decision_${failure.failure}`,
        'The fast Decision classifier is unavailable, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      );
    default:
      return makeTerminalError(
        'unavailable',
        `decision_${failure.failure}`,
        'The fast Decision classifier failed, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      );
  }
}

function unwrapNativeDecisionAnswersStrict(
  responseOrFailure: NativeDecisionResponseOrAnswers,
): UnwrappedNativeDecisionAnswers {
  if (responseOrFailure === null || responseOrFailure === undefined) {
    return {
      ok: false,
      error: makeTerminalError(
        'unavailable',
        'decision_unavailable',
        'The fast Decision classifier did not return an answer, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      ),
    };
  }
  if (isJevFailure(responseOrFailure)) {
    return { ok: false, error: mapJevFailureToTerminalError(responseOrFailure) };
  }
  if (!isPlainRecord(responseOrFailure)) {
    return {
      ok: false,
      error: makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The fast Decision classifier returned a malformed response, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      ),
    };
  }
  if (Object.hasOwn(responseOrFailure, 'answers')) {
    const nested = responseOrFailure.answers;
    if (!isPlainRecord(nested)) {
      return {
        ok: false,
        error: makeTerminalError(
          'failed',
          'decision_invalid_answer',
          'The fast Decision classifier returned a malformed answers object, so nothing was changed.',
          { unclassifiedPreDispatch: true },
        ),
      };
    }
    return { ok: true, answers: nested };
  }
  return { ok: true, answers: responseOrFailure };
}

function collectFallbackDuplicateV1ControlChoices(
  questions: Readonly<Record<string, unknown>>,
): ReadonlySet<string> {
  const removed = new Set<string>();
  for (const [questionKey, question] of Object.entries(questions)) {
    if (!isBaseTargetQuestionKey(questionKey)) continue;
    if (!isPlainRecord(question) || question.type !== 'choice' || !isPlainRecord(question.criteria)) continue;
    for (const [choiceKey, description] of Object.entries(question.criteria)) {
      if (BASE_NON_TARGET_CHOICE_KEYS.has(choiceKey) || BASE_TARGET_GROUP_KEY_PATTERN.test(choiceKey)) {
        continue;
      }
      if (isBaseV1ControlOrShowDataChoice(choiceKey, description)) {
        removed.add(choiceKey);
      }
    }
  }
  return removed;
}

function isWindowsAppBaseTarget(target: WindowsAppBaseReflexTarget): boolean {
  const toolName = target.tool?.name;
  return toolName === 'workspace_command' || toolName === 'browser_do' || toolName === 'browser_do_shared';
}

function buildDegradedDecisionRequest<TRequest extends ReflexDecisionRequestShape>(
  baseRequest: TRequest,
  channel: WindowsAppDecisionChannel,
  voiceMode: WindowsAppVoiceMode | undefined,
  rawText: string,
  degradedReason: string,
  baseTargets?: readonly WindowsAppBaseReflexTarget[],
  includeEligibleNonAppRoutes = true,
): TRequest {
  const questions: Record<string, unknown> = {};
  for (const key of ['addressed', 'intent', 'needs_confirmation', 'whole_request', 'contradicted_action'] as const) {
    if (Object.hasOwn(baseRequest.questions, key)) {
      questions[key] =
        key === 'whole_request'
          ? alignWholeRequestQuestionForV2(baseRequest.questions[key])
          : baseRequest.questions[key];
    }
  }
  if (channel === 'voice') {
    if (Object.hasOwn(baseRequest.questions, 'complete_command')) {
      questions.complete_command = baseRequest.questions.complete_command;
    } else if (voiceMode === 'partial') {
      questions.complete_command = CANONICAL_VOICE_COMPLETE_COMMAND_QUESTION;
    }
  }

  if (includeEligibleNonAppRoutes && Object.hasOwn(baseRequest.questions, 'target')) {
    const appChoiceKeys = new Set<string>();
    const nonAppChoiceKeys = new Set<string>();
    if (baseTargets) {
      for (const target of baseTargets) {
        if (isWindowsAppBaseTarget(target)) {
          appChoiceKeys.add(target.choice);
        } else {
          nonAppChoiceKeys.add(target.choice);
        }
      }
    }

    const candidateQuestions: Record<string, unknown> = {};
    for (const [key, question] of Object.entries(baseRequest.questions)) {
      if (
        key === 'addressed' ||
        key === 'intent' ||
        key === 'needs_confirmation' ||
        key === 'whole_request' ||
        key === 'contradicted_action' ||
        key === 'complete_command' ||
        DEGRADED_STRIPPED_SPOKEN_DOMAIN_PATTERN.test(key) ||
        DEGRADED_STRIPPED_APP_PARTITION_PATTERN.test(key)
      ) {
        continue;
      }
      if (isBaseTargetQuestionKey(key)) {
        candidateQuestions[key] = question;
        if (isPlainRecord(question) && question.type === 'choice' && isPlainRecord(question.criteria)) {
          for (const choiceKey of Object.keys(question.criteria)) {
            if (BASE_NON_TARGET_CHOICE_KEYS.has(choiceKey)) continue;
            if (DEGRADED_STRIPPED_APP_CHOICE_PATTERN.test(choiceKey)) {
              appChoiceKeys.add(choiceKey);
            } else if (baseTargets && !BASE_TARGET_GROUP_KEY_PATTERN.test(choiceKey) && !nonAppChoiceKeys.has(choiceKey)) {
              // Unknown concrete target choice not present in non-app baseTargets -> strip defensively.
              appChoiceKeys.add(choiceKey);
            }
          }
        }
      }
    }

    if (Object.keys(candidateQuestions).length > 0) {
      const sanitized = removeChoicesFromBaseDecisionRequest(
        { ...baseRequest, questions: candidateQuestions } as TRequest,
        appChoiceKeys,
      );
      const sanitizedKeys = new Set(Object.keys(sanitized.questions));
      if (countConcreteBaseTargetChoiceOptions(sanitized.questions, sanitizedKeys) > 0) {
        for (const [key, question] of Object.entries(sanitized.questions)) {
          questions[key] = question;
        }
      }
    }
  }

  questions[DEGRADED_ROUTE_QUESTION_KEY] = {
    type: 'choice',
    instructions: DEGRADED_ROUTE_INSTRUCTIONS,
    criteria: { ...DEGRADED_ROUTE_CRITERIA },
  };

  const preservedState: Record<string, unknown> = {
    text: rawText,
  };
  if (typeof baseRequest.state.situation === 'string' && baseRequest.state.situation.trim().length > 0) {
    preservedState.situation = baseRequest.state.situation.slice(0, DEGRADED_MAX_SITUATION_CHARS);
  } else if (channel === 'voice' && Object.hasOwn(questions, 'addressed')) {
    preservedState.situation = CANONICAL_VOICE_ADDRESSED_SITUATION;
  }
  if (Array.isArray(baseRequest.state.already_executed)) {
    const boundedExecuted = baseRequest.state.already_executed
      .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      .slice(-DEGRADED_MAX_EXECUTED_ITEMS)
      .map((entry) => entry.slice(0, DEGRADED_MAX_EXECUTED_ITEM_CHARS));
    if (boundedExecuted.length > 0) {
      preservedState.already_executed = boundedExecuted;
    }
  }
  preservedState[WINDOWS_APP_DECISION_STATE_KEY] = {
    version: 2,
    channel,
    ...(voiceMode ? { voiceMode } : {}),
    degraded: true,
    reason: degradedReason,
  };

  return {
    ...baseRequest,
    state: preservedState,
    questions,
  };
}

function mapBudgetErrorToTerminalError(error: WindowsAppDecisionBudgetError): WindowsAppDecisionExecutionError {
  switch (error.code) {
    case 'owner_text_exceeds_bound':
      return makeTerminalError(
        'unsupported',
        'input_exceeds_decision_bound',
        'That message exceeds the maximum length supported for a single Windows app Decision request, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      );
    case 'choice_option_limit_exceeded':
      return makeTerminalError(
        'failed',
        'decision_choice_limit_exceeded',
        'The combined Windows screen Decision request exceeded the provider choice-option limit, so nothing was changed.',
      );
    case 'request_bytes_exceeded':
      return makeTerminalError(
        'failed',
        'decision_request_too_large',
        'The combined Windows screen Decision request exceeded the single-request size bound, so nothing was changed.',
      );
  }
}

function classifyMergeFailure(
  baseRequest: ReflexDecisionRequestShape,
  augmentation: WindowsAppDecisionEligibleAugmentation,
): WindowsAppDecisionExecutionError {
  const hasStateKeyCollision = Object.keys(augmentation.statePatch).some((key) =>
    Object.hasOwn(baseRequest.state, key),
  );
  const hasQuestionKeyCollision = Object.keys(augmentation.questions).some((key) =>
    Object.hasOwn(baseRequest.questions, key),
  );
  if (!hasStateKeyCollision && !hasQuestionKeyCollision && Object.hasOwn(baseRequest.state, 'text')) {
    const existingText = baseRequest.state.text;
    if (
      existingText !== undefined &&
      (typeof existingText !== 'string' ||
        (existingText !== augmentation.ownerText && existingText !== augmentation.ownerText.trim()))
    ) {
      return makeTerminalError(
        'failed',
        'owner_text_mismatch',
        'The base Decision request text did not match the Windows owner message, so nothing was changed.',
      );
    }
  }
  return makeTerminalError(
    'failed',
    'decision_request_collision',
    'The Windows app Decision augmentation collided with the base Decision request.',
  );
}

function prepareDegradedDecisionResult<TRequest extends ReflexDecisionRequestShape>(
  baseRequest: TRequest,
  baseMetrics: WindowsAppDecisionRequestMetrics,
  maxRequestBytes: number,
  maxChoices: number,
  origin: WindowsTurnOrigin,
  sessionId: string,
  turnId: string,
  channel: WindowsAppDecisionChannel,
  voiceMode: WindowsAppVoiceMode | undefined,
  rawText: string,
  rawTextHash: string,
  degradedError: WindowsAppDecisionExecutionError,
  baseTargets?: readonly WindowsAppBaseReflexTarget[],
  commandTarget?: 'desktop',
): PreparedWindowsAppDecisionDegraded<TRequest> | PreparedWindowsAppDecisionError {
  if (rawText.length > WINDOWS_OWNER_TEXT_MAX_CHARS) {
    return {
      status: 'error',
      error: makeTerminalError(
        'unsupported',
        'input_exceeds_decision_bound',
        'That message exceeds the maximum length supported for a single Windows app Decision request, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      ),
      metrics: baseMetrics,
    };
  }
  const effectiveMaxRequestBytes = Math.min(maxRequestBytes, WINDOWS_DECISION_MAX_REQUEST_BYTES);
  const effectiveMaxChoices = Math.min(maxChoices, DECISION_CHOICE_MAX_OPTIONS);
  let degradedRequest = buildDegradedDecisionRequest(
    baseRequest,
    channel,
    voiceMode,
    rawText,
    degradedError.reason,
    baseTargets,
    true,
  );
  let metrics = measureDecisionRequest(degradedRequest, baseMetrics.baseBytes, 0);
  if (
    metrics.augmentedBytes > effectiveMaxRequestBytes ||
    metrics.largestChoiceQuestionOptions > effectiveMaxChoices
  ) {
    // Under a tight byte or choice ceiling, drop optional non-app route tables before giving up so
    // bounded owner context (`text`, `situation`, `already_executed`) and `win_app_route` stay intact.
    degradedRequest = buildDegradedDecisionRequest(
      baseRequest,
      channel,
      voiceMode,
      rawText,
      degradedError.reason,
      baseTargets,
      false,
    );
    metrics = measureDecisionRequest(degradedRequest, baseMetrics.baseBytes, 0);
    if (
      metrics.augmentedBytes > effectiveMaxRequestBytes ||
      metrics.largestChoiceQuestionOptions > effectiveMaxChoices
    ) {
      const terminalError =
        metrics.largestChoiceQuestionOptions > effectiveMaxChoices
          ? makeTerminalError(
              'failed',
              'decision_choice_limit_exceeded',
              'The combined Windows screen Decision request exceeded the provider choice-option limit, so nothing was changed.',
            )
          : makeTerminalError(
              'failed',
              'decision_request_too_large',
              'The combined Windows screen Decision request exceeded the single-request size bound, so nothing was changed.',
            );
      return {
        status: 'error',
        error: terminalError,
        metrics,
      };
    }
  }
  return Object.freeze({
    status: 'degraded',
    origin,
    sessionId,
    turnId,
    channel,
    ...(voiceMode ? { voiceMode } : {}),
    ...(commandTarget ? { commandTarget } : {}),
    rawTextHash,
    degradedReason: degradedError.reason,
    degradedError,
    request: degradedRequest,
    metrics,
  });
}

function isDegradableBrokerCode(code: WindowsV2ErrorCode): boolean {
  switch (code) {
    case 'stale_snapshot':
    case 'origin_disconnected':
    case 'session_changed':
    case 'ambiguous_client':
    case 'stale_revision':
      return true;
    default:
      return false;
  }
}

/**
 * Binds the originating authenticated v2 Windows session and merges the Windows app v2 augmentation
 * into the SAME single native Decision request (`{ model, state, questions }`).
 *
 * Never accesses backend data and never sends an unbounded request payload.
 */
function validateStaticPreparationOptions<TRequest extends ReflexDecisionRequestShape>(
  options: WindowsAppDecisionPreparationOptions<TRequest>,
  baseMetrics: WindowsAppDecisionRequestMetrics,
): { ok: true; maxRequestBytes: number; maxChoices: number; channel: WindowsAppDecisionChannel } | { ok: false; result: PreparedWindowsAppDecisionError } {
  const requestedMaxRequestBytes = options.maxRequestBytes ?? DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES;
  if (!Number.isFinite(requestedMaxRequestBytes) || requestedMaxRequestBytes <= 0) {
    return {
      ok: false,
      result: {
        status: 'error',
        error: makeTerminalError('failed', 'invalid_request_limit', 'The Decision request size limit is invalid.'),
        metrics: baseMetrics,
      },
    };
  }
  // Hard 256 KiB serialized ceiling cannot be raised by caller configuration (including degraded paths).
  const maxRequestBytes = Math.min(requestedMaxRequestBytes, WINDOWS_DECISION_MAX_REQUEST_BYTES);

  const requestedMaxChoices = options.maxChoices ?? DECISION_CHOICE_MAX_OPTIONS;
  if (!Number.isInteger(requestedMaxChoices) || requestedMaxChoices <= 0) {
    return {
      ok: false,
      result: {
        status: 'error',
        error: makeTerminalError('failed', 'invalid_choice_limit', 'The Decision choice-option limit is invalid.'),
        metrics: baseMetrics,
      },
    };
  }
  // Hard 255-option per-choice ceiling cannot be raised by caller configuration (including degraded paths).
  const maxChoices = Math.min(requestedMaxChoices, DECISION_CHOICE_MAX_OPTIONS);

  const channel: WindowsAppDecisionChannel = options.channel ?? 'chat';
  if (channel !== 'chat' && channel !== 'voice') {
    return {
      ok: false,
      result: {
        status: 'error',
        error: makeTerminalError('unsupported', 'invalid_channel', 'The Windows Decision channel is unsupported, so nothing was changed.'),
        metrics: baseMetrics,
      },
    };
  }
  if (channel === 'voice') {
    if (options.voiceMode !== 'partial' && options.voiceMode !== 'final') {
      return {
        ok: false,
        result: {
          status: 'error',
          error: makeTerminalError(
            'unsupported',
            'missing_voice_mode',
            'Voice Windows turns must specify whether the transcript is partial or final, so nothing was changed.',
          ),
          metrics: baseMetrics,
        },
      };
    }
  } else if (options.voiceMode !== undefined) {
    return {
      ok: false,
      result: {
        status: 'error',
        error: makeTerminalError(
          'unsupported',
          'invalid_voice_mode',
          'Chat Windows turns must not set a voice transcript mode, so nothing was changed.',
        ),
        metrics: baseMetrics,
      },
    };
  }
  if (
    Object.hasOwn(options, 'commandTarget') &&
    options.commandTarget !== undefined &&
    options.commandTarget !== 'desktop'
  ) {
    return {
      ok: false,
      result: {
        status: 'error',
        error: makeTerminalError(
          'unsupported',
          'invalid_control_target',
          'The requested Windows command target is unsupported, so nothing was changed.',
        ),
        metrics: baseMetrics,
      },
    };
  }
  return { ok: true, maxRequestBytes, maxChoices, channel };
}

export function prepareWindowsAppDecisionRequest<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  baseRequest: TRequest,
  options: WindowsAppDecisionPreparationOptions<TRequest>,
): PreparedWindowsAppDecisionResult<TRequest> {
  const baseMetrics = measureDecisionRequest(baseRequest);
  const validatedOptions = validateStaticPreparationOptions(options, baseMetrics);
  if (!validatedOptions.ok) {
    return validatedOptions.result;
  }
  const { maxRequestBytes, maxChoices, channel } = validatedOptions;

  const ownerOrigin = resolveAuthenticatedOwnerOrigin(request, options.origin);
  if (!ownerOrigin.ok) {
    return { status: 'ineligible', reason: ownerOrigin.reason, request: baseRequest, metrics: baseMetrics };
  }

  const resolvedTurnId = resolveStableTurnId(
    request,
    options.turnId,
    Object.hasOwn(options, 'turnId'),
    channel,
  );
  if (!resolvedTurnId.ok) {
    return {
      status: 'error',
      error: makeTerminalError(
        'failed',
        'invalid_turn_id',
        'A valid, stable Windows turn identifier is required, so nothing was changed.',
      ),
      metrics: baseMetrics,
    };
  }
  const turnId = resolvedTurnId.turnId;

  if (!options.text.trim()) {
    return { status: 'ineligible', reason: 'empty_text', request: baseRequest, metrics: baseMetrics };
  }

  const broker = request.server.workspaceCommands;
  if (!broker || typeof broker.bindWindowsControlV2 !== 'function') {
    return { status: 'ineligible', reason: 'broker_unavailable', request: baseRequest, metrics: baseMetrics };
  }

  const rawTextHash = hashSha256(options.text);
  const degradedSessionScope = options.expectedSessionId ?? ownerOrigin.origin.clientId;

  const bound = broker.bindWindowsControlV2(ownerOrigin.origin, {
    ...(options.expectedSessionId !== undefined ? { expectedSessionId: options.expectedSessionId } : {}),
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
    requireActiveTurn: true,
  });
  if (!bound.ok) {
    if (
      bound.code === 'v1_client' ||
      bound.code === 'missing_snapshot' ||
      bound.code === 'missing_origin' ||
      bound.code === 'non_windows_client'
    ) {
      return { status: 'ineligible', reason: bound.code, request: baseRequest, metrics: baseMetrics };
    }
    const brokerErr = makeTerminalError(mapBrokerErrorCode(bound.code), bound.code, bound.reason);
    if (isDegradableBrokerCode(bound.code)) {
      return prepareDegradedDecisionResult(
        baseRequest,
        baseMetrics,
        maxRequestBytes,
        maxChoices,
        ownerOrigin.origin,
        degradedSessionScope,
        turnId,
        channel,
        options.voiceMode,
        options.text,
        rawTextHash,
        brokerErr,
        options.baseTargets,
        options.commandTarget,
      );
    }
    return {
      status: 'error',
      error: brokerErr,
      metrics: baseMetrics,
    };
  }

  const prepSelectionGuard =
    bound.value.snapshotSelection?.viewId
      ? {
          expectedSelection: bound.value.snapshotSelection.text,
          expectedSelectionViewId: bound.value.snapshotSelection.viewId,
        }
      : undefined;

  const liveSnapshot = broker.readBoundWindowsControlV2Snapshot(bound.value, {
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
    ...(prepSelectionGuard ? { selectionGuard: prepSelectionGuard } : {}),
    requireActiveTurn: true,
  });
  if (!liveSnapshot.ok) {
    const snapErr = makeTerminalError(mapBrokerErrorCode(liveSnapshot.code), liveSnapshot.code, liveSnapshot.reason);
    if (isDegradableBrokerCode(liveSnapshot.code)) {
      return prepareDegradedDecisionResult(
        baseRequest,
        baseMetrics,
        maxRequestBytes,
        maxChoices,
        ownerOrigin.origin,
        bound.value.sessionId,
        turnId,
        channel,
        options.voiceMode,
        options.text,
        rawTextHash,
        snapErr,
        options.baseTargets,
        options.commandTarget,
      );
    }
    return {
      status: 'error',
      error: snapErr,
      metrics: baseMetrics,
    };
  }

  // Pass exact raw owner text (untrimmed, preserving \r\n / \n and leading/trailing spaces) strictly server-side.
  let augmentation: ReturnType<typeof buildWindowsAppDecisionAugmentation>;
  try {
    augmentation = buildWindowsAppDecisionAugmentation({
      text: options.text,
      snapshot: liveSnapshot.value,
      channel,
      clientId: bound.value.clientId,
      ...(options.recentContext ? { recentContext: options.recentContext } : {}),
      ...(options.commandTarget ? { commandTarget: options.commandTarget } : {}),
    });
  } catch (error) {
    if (error instanceof WindowsAppDecisionBudgetError) {
      return {
        status: 'error',
        error: mapBudgetErrorToTerminalError(error),
        metrics: baseMetrics,
      };
    }
    return {
      status: 'error',
      error: makeTerminalError(
        'failed',
        'augmentation_failed',
        'Preparing the Windows app Decision request failed unexpectedly, so nothing was changed.',
        { dispatchState: 'not_sent' },
      ),
      metrics: baseMetrics,
    };
  }

  if (!augmentation.eligible) {
    if (augmentation.ineligibleReason === 'input_too_long') {
      return {
        status: 'error',
        error: makeTerminalError(
          'unsupported',
          'input_exceeds_decision_bound',
          'That message exceeds the maximum length supported for a single Windows app Decision request, so nothing was changed.',
          { unclassifiedPreDispatch: true },
        ),
        metrics: baseMetrics,
      };
    }
    if (augmentation.ineligibleReason === 'invalid_v2_context') {
      const invalidErr = makeTerminalError(
        'unavailable',
        'invalid_control_context',
        'The originating Windows screen reported an invalid version 2 control context, so nothing was changed.',
      );
      return prepareDegradedDecisionResult(
        baseRequest,
        baseMetrics,
        maxRequestBytes,
        maxChoices,
        ownerOrigin.origin,
        bound.value.sessionId,
        turnId,
        channel,
        options.voiceMode,
        options.text,
        rawTextHash,
        invalidErr,
        options.baseTargets,
        options.commandTarget,
      );
    }
    const reason: WindowsAppDecisionIneligibleReason =
      augmentation.ineligibleReason === 'v1_context'
        ? 'v1_client'
        : augmentation.ineligibleReason === 'empty_input'
          ? 'empty_text'
          : 'missing_snapshot';
    return { status: 'ineligible', reason, request: baseRequest, metrics: baseMetrics };
  }

  // Ensure bound snapshot selection and planner augmentation selection share one coherent active window viewId.
  if (augmentation.snapshotSelection !== undefined) {
    const boundSelection = bound.value.snapshotSelection;
    const augViewId =
      typeof augmentation.selectionWindowViewId === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(augmentation.selectionWindowViewId)
        ? augmentation.selectionWindowViewId
        : undefined;
    if (
      !boundSelection ||
      !boundSelection.viewId ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(boundSelection.viewId) ||
      !augViewId ||
      boundSelection.text !== augmentation.snapshotSelection ||
      boundSelection.viewId !== augViewId
    ) {
      return {
        status: 'error',
        error: makeTerminalError(
          'stale',
          'stale_selection',
          'The active Windows selection window changed while preparing the command, so nothing was changed.',
        ),
        metrics: baseMetrics,
      };
    }
  }

  const initialBaseQuestionKeys = new Set(Object.keys(baseRequest.questions));
  const initialConcreteChoicesBefore = countConcreteBaseTargetChoiceOptions(
    baseRequest.questions,
    initialBaseQuestionKeys,
  );

  let deduplicatedBaseTargets: readonly WindowsAppBaseReflexTarget[] | undefined;
  let deduplicatedCount = 0;
  let effectiveBaseRequest = baseRequest;
  if (options.baseTargets) {
    const stripped = stripDuplicateV1ControlTargets(options.baseTargets, bound.value.controlContext);
    deduplicatedBaseTargets = stripped.targets;
    deduplicatedCount = stripped.removedCount;
    if (options.rebuildBaseRequestForTargets) {
      const rebuilt = options.rebuildBaseRequestForTargets(deduplicatedBaseTargets);
      if (!rebuilt) {
        return {
          status: 'error',
          error: makeTerminalError(
            'failed',
            'decision_choice_limit_exceeded',
            'The combined Windows screen Decision request exceeded the provider choice limit, so nothing was changed.',
          ),
          metrics: baseMetrics,
        };
      }
      effectiveBaseRequest = rebuilt;
    } else {
      effectiveBaseRequest = removeChoicesFromBaseDecisionRequest(baseRequest, stripped.removedChoices);
    }
  } else {
    // Missing structured target metadata fallback: strip real `#2553` `workspace_0..N` v1 screen control
    // and show-data choices across flat `target` and target partitions and prune empty/sentinel-only
    // partitions + dangling `group_*` choices.
    const fallbackRemoved = collectFallbackDuplicateV1ControlChoices(baseRequest.questions);
    effectiveBaseRequest = removeChoicesFromBaseDecisionRequest(baseRequest, fallbackRemoved);
  }

  // Validate per-question choice bounds on non-target Choice questions (such as `contradicted_action`,
  // `spoken_domain_*`, `intent`, or any unrelated Choice question) independently of target dedup and
  // before size-overflow degradation can drop them.
  for (const [questionKey, question] of Object.entries(effectiveBaseRequest.questions)) {
    if (isBaseTargetQuestionKey(questionKey)) continue;
    if (isPlainRecord(question) && question.type === 'choice' && isPlainRecord(question.criteria)) {
      const optionCount = Object.keys(question.criteria).length;
      if (optionCount > maxChoices || optionCount > DECISION_CHOICE_MAX_OPTIONS) {
        return {
          status: 'error',
          error: makeTerminalError(
            'failed',
            'decision_choice_limit_exceeded',
            `Choice question "${questionKey}" exceeded the provider choice-option limit (${optionCount} > ${Math.min(maxChoices, DECISION_CHOICE_MAX_OPTIONS)}), so nothing was changed.`,
          ),
          metrics: measureDecisionRequest(effectiveBaseRequest, baseMetrics.baseBytes, deduplicatedCount),
        };
      }
    }
  }

  // Align what is asked with what is validated on Voice partial turns (partial transcripts always require complete_command).
  if (
    channel === 'voice' &&
    options.voiceMode === 'partial' &&
    !Object.hasOwn(effectiveBaseRequest.questions, 'complete_command')
  ) {
    effectiveBaseRequest = {
      ...effectiveBaseRequest,
      questions: {
        ...effectiveBaseRequest.questions,
        complete_command: CANONICAL_VOICE_COMPLETE_COMMAND_QUESTION,
      },
    };
  }

  const effectiveBaseQuestionKeys = new Set(Object.keys(effectiveBaseRequest.questions));
  const effectiveBaseChoiceKeysBefore = collectBaseChoiceKeys(
    effectiveBaseRequest.questions,
    effectiveBaseQuestionKeys,
  );
  const effectiveBaseBytes = Buffer.byteLength(JSON.stringify(effectiveBaseRequest), 'utf8');
  if (effectiveBaseBytes > WINDOWS_DECISION_MAX_REQUEST_BYTES) {
    return {
      status: 'error',
      error: makeTerminalError(
        'failed',
        'decision_request_too_large',
        'The base Decision request exceeded the single-request size bound, so nothing was changed.',
      ),
      metrics: {
        ...baseMetrics,
        baseBytes: effectiveBaseBytes,
        augmentedBytes: effectiveBaseBytes,
      },
    };
  }

  const degradeForSizeOverflow = (): PreparedWindowsAppDecisionDegraded<TRequest> | PreparedWindowsAppDecisionError => {
    const sizeErr = makeTerminalError(
      'failed',
      'decision_request_too_large',
      'The combined Windows screen Decision request exceeded the configured size bound, so nothing was changed.',
    );
    return prepareDegradedDecisionResult(
      effectiveBaseRequest,
      baseMetrics,
      maxRequestBytes,
      maxChoices,
      ownerOrigin.origin,
      bound.value.sessionId,
      turnId,
      channel,
      options.voiceMode,
      options.text,
      rawTextHash,
      sizeErr,
      deduplicatedBaseTargets ?? options.baseTargets,
      options.commandTarget,
    );
  };

  let mergedRequest: TRequest;
  try {
    mergedRequest = augmentDecisionRequest(effectiveBaseRequest, augmentation);
  } catch (error) {
    if (error instanceof WindowsAppDecisionBudgetError) {
      if (error.code === 'request_bytes_exceeded') {
        // Base input is already verified <= WINDOWS_DECISION_MAX_REQUEST_BYTES, so only v2 augmentation
        // pushed the merged request over the 256 KiB ceiling; preserve one bounded degraded classification
        // consistently for default (256 KiB) and custom caps whenever minimal classification fits.
        return degradeForSizeOverflow();
      }
      return {
        status: 'error',
        error: mapBudgetErrorToTerminalError(error),
        metrics: baseMetrics,
      };
    }
    return {
      status: 'error',
      error: classifyMergeFailure(effectiveBaseRequest, augmentation),
      metrics: baseMetrics,
    };
  }

  // Align deduplicatedBaseTargets with any additional concrete base choices stripped by augmentDecisionRequest.
  if (deduplicatedBaseTargets !== undefined && effectiveBaseChoiceKeysBefore.size > 0) {
    const mergedBaseChoiceKeys = collectBaseChoiceKeys(mergedRequest.questions, effectiveBaseQuestionKeys);
    const removedByMerge = new Set<string>();
    for (const choiceKey of effectiveBaseChoiceKeysBefore) {
      if (!mergedBaseChoiceKeys.has(choiceKey)) {
        removedByMerge.add(choiceKey);
      }
    }
    if (removedByMerge.size > 0) {
      deduplicatedBaseTargets = Object.freeze(
        deduplicatedBaseTargets.filter((target) => !removedByMerge.has(target.choice)),
      );
      deduplicatedCount = (options.baseTargets?.length ?? 0) - deduplicatedBaseTargets.length;
    }
  }

  const mergedConcreteChoicesAfter = countConcreteBaseTargetChoiceOptions(
    mergedRequest.questions,
    effectiveBaseQuestionKeys,
  );
  const totalDeduplicated = options.baseTargets !== undefined
    ? deduplicatedCount
    : Math.max(0, initialConcreteChoicesBefore - mergedConcreteChoicesAfter);

  const metrics = measureDecisionRequest(mergedRequest, baseMetrics.baseBytes, totalDeduplicated);
  if (metrics.largestChoiceQuestionOptions > maxChoices) {
    return {
      status: 'error',
      error: makeTerminalError(
        'failed',
        'decision_choice_limit_exceeded',
        'The combined Windows screen Decision request exceeded the provider choice-option limit, so nothing was changed.',
      ),
      metrics,
    };
  }
  if (metrics.augmentedBytes > maxRequestBytes) {
    return degradeForSizeOverflow();
  }

  return Object.freeze({
    status: 'eligible',
    origin: ownerOrigin.origin,
    sessionId: bound.value.sessionId,
    turnId,
    channel,
    ...(options.voiceMode ? { voiceMode: options.voiceMode } : {}),
    rawTextHash,
    binding: bound.value,
    augmentation,
    request: mergedRequest,
    metrics,
    ...(deduplicatedBaseTargets !== undefined ? { deduplicatedBaseTargets } : {}),
  });
}

function didReplaceUseSnapshotSelection(decoded: WindowsAppControlPlanOutcome): boolean {
  return decoded.command.action === 'replace' && decoded.selectionMatchRequired === true;
}

function isConfirmedControlReceipt(
  receipt: WindowsControlV2Receipt,
  binding: WindowsControlV2Binding,
  brokerRequest: WindowsControlV2Request,
): boolean {
  if (!receipt.applied) return false;
  if (typeof brokerRequest.commandId !== 'string' || receipt.commandId !== brokerRequest.commandId) return false;
  if (receipt.ownerId !== binding.ownerId) return false;
  if (receipt.clientId !== binding.clientId) return false;
  if (receipt.sessionId !== binding.sessionId) return false;
  if (receipt.operation !== 'control') return false;
  if (receipt.action !== brokerRequest.action) return false;
  if (receipt.ref !== brokerRequest.ref) return false;
  if (receipt.revision !== brokerRequest.revision) return false;
  if (Object.hasOwn(receipt, 'text') || Object.hasOwn(receipt, 'match')) return false;
  const expectedWireCommand = {
    ...brokerRequest,
    commandId: brokerRequest.commandId,
    operation: 'control' as const,
  } as WindowsV2WireCommand;
  if (receipt.commandDigest !== computeWindowsV2CommandDigest(expectedWireCommand)) return false;
  return true;
}

function isConfirmedShowDataReceiptForPlan(
  receipt: WindowsShowDataV2Receipt,
  binding: WindowsControlV2Binding,
  resolverInput: WindowsDataRequest,
  expectedCommandId: string,
): boolean {
  if (!receipt.applied) return false;
  if (receipt.commandId !== expectedCommandId) return false;
  if (receipt.ownerId !== binding.ownerId) return false;
  if (receipt.clientId !== binding.clientId) return false;
  if (receipt.sessionId !== binding.sessionId) return false;
  if (receipt.operation !== 'show-data') return false;
  if (receipt.topic !== resolverInput.topic) return false;
  if (!COMMAND_DIGEST_HEX_PATTERN.test(receipt.commandDigest)) return false;
  if (Object.hasOwn(receipt, 'notePath') || Object.hasOwn(receipt, 'availability')) return false;
  if (resolverInput.topic === 'note') {
    return (
      receipt.period === undefined &&
      receipt.scope === undefined &&
      receipt.filter === undefined &&
      receipt.muscle === undefined
    );
  }
  if ((receipt.period ?? undefined) !== (resolverInput.period ?? undefined)) return false;
  const expectedScope = 'scope' in resolverInput ? resolverInput.scope : undefined;
  const expectedFilter = 'filter' in resolverInput ? resolverInput.filter : undefined;
  const expectedMuscle = resolverInput.topic === 'training' ? resolverInput.muscle : undefined;
  if ((receipt.scope ?? undefined) !== (expectedScope ?? undefined)) return false;
  if ((receipt.filter ?? undefined) !== (expectedFilter ?? undefined)) return false;
  if ((receipt.muscle ?? undefined) !== (expectedMuscle ?? undefined)) return false;
  return true;
}

function doesRecordedOutcomeMatchOrigin(
  recorded: RecordedTurnRequestOutcome,
  activeOrigin: WindowsTurnOrigin,
): boolean {
  return (
    recorded.ownerId === activeOrigin.ownerId &&
    recorded.clientId === activeOrigin.clientId &&
    recorded.originSurface === activeOrigin.surface &&
    (recorded.originTabId ?? null) === (activeOrigin.tabId ?? null) &&
    (recorded.originGrant ?? null) === (activeOrigin.grant ?? null)
  );
}

function isReplayableVerifiedReceiptOutcome(
  recorded: RecordedTurnRequestOutcome,
  activeOrigin: WindowsTurnOrigin,
  sessionId: string,
  revision: string | undefined,
): boolean {
  if (
    !doesRecordedOutcomeMatchOrigin(recorded, activeOrigin) ||
    recorded.sessionId !== sessionId ||
    (recorded.revision ?? null) !== (revision ?? null)
  ) {
    return false;
  }
  const outcome = recorded.outcome;
  if (outcome.kind === 'control_applied') {
    const receipt = outcome.receipt;
    return (
      receipt.applied === true &&
      receipt.ownerId === activeOrigin.ownerId &&
      receipt.clientId === activeOrigin.clientId &&
      receipt.sessionId === sessionId &&
      COMMAND_DIGEST_HEX_PATTERN.test(receipt.commandDigest) &&
      !Object.hasOwn(receipt, 'text') &&
      !Object.hasOwn(receipt, 'match')
    );
  }
  if (outcome.kind === 'show_data_applied') {
    const receipt = outcome.receipt;
    return (
      receipt.applied === true &&
      receipt.ownerId === activeOrigin.ownerId &&
      receipt.clientId === activeOrigin.clientId &&
      receipt.sessionId === sessionId &&
      COMMAND_DIGEST_HEX_PATTERN.test(receipt.commandDigest) &&
      !Object.hasOwn(receipt, 'notePath') &&
      !Object.hasOwn(receipt, 'availability')
    );
  }
  return false;
}

function mapDispatchExceptionToTerminalError(
  error: unknown,
  defaultReason: string,
  defaultMessage: string,
): WindowsAppDecisionExecutionError {
  if (error instanceof WindowsV2Refusal) {
    return makeTerminalError(mapBrokerErrorCode(error.v2Code), error.v2Code, error.message, {
      dispatchState: 'not_sent',
    });
  }
  if (error instanceof WindowsV2ClientRefusal) {
    return makeTerminalError(
      'refused',
      'client_refused',
      'The Windows app could not apply that command.',
      { dispatchState: 'sent_refused' },
    );
  }
  if (error instanceof WindowsV2DispatchError) {
    const code: WindowsAppDecisionErrorCode =
      error.dispatchReason === 'cancelled_before_send' || error.dispatchReason === 'cancelled_after_send'
        ? 'unavailable'
        : 'failed';
    const safeMessage =
      error.dispatchReason === 'client_error'
        ? 'The Windows app failed while applying that command.'
        : error.message;
    return makeTerminalError(code, error.dispatchReason, safeMessage, {
      dispatchState: error.dispatchState,
    });
  }
  if (error instanceof WindowsShowDataError) {
    return makeTerminalError(mapShowDataErrorCode(error.code), error.code, error.message, {
      dispatchState: 'not_sent',
    });
  }
  if (error instanceof ToolRefusal) {
    return makeTerminalError('refused', 'broker_refused', error.message, {
      dispatchState: 'not_sent',
    });
  }
  if (error instanceof ToolFailure) {
    const dispatchState: WindowsV2DispatchState = error.outcomeUnknown ? 'uncertain' : 'not_sent';
    return makeTerminalError('failed', defaultReason, error.message, {
      dispatchState,
    });
  }
  return makeTerminalError('failed', defaultReason, defaultMessage, {
    dispatchState: 'uncertain',
  });
}

function recordPreDispatchTurnOutcome(
  turnLedger: WindowsAppDecisionTurnLedger,
  broker: { readonly currentTimeMs?: () => number } | undefined,
  options: { readonly now?: () => Date },
  prepared: PreparedWindowsAppDecisionEligible<ReflexDecisionRequestShape> | PreparedWindowsAppDecisionDegraded<ReflexDecisionRequestShape>,
  outcome: WindowsAppDecisionTurnOutcome,
): WindowsAppDecisionTurnOutcome {
  if (!shouldRecordAttemptedOutcome(outcome)) {
    return outcome;
  }
  const leaseTurnKey = buildTurnKey(prepared.origin.ownerId, prepared.origin.clientId, prepared.turnId);
  const commandTarget = prepared.status === 'eligible' ? prepared.augmentation.commandTarget : prepared.commandTarget;
  const requestOutcomeKey = buildTurnRequestOutcomeKey(
    prepared.channel,
    prepared.voiceMode,
    prepared.rawTextHash,
    commandTarget,
  );
  const nowMs = resolveConsistentNowMs(options, broker, turnLedger);
  safeRecordAttemptedRequestOutcome(
    turnLedger,
    leaseTurnKey,
    requestOutcomeKey,
    {
      outcome,
      sessionId: prepared.sessionId,
      ...(prepared.status === 'eligible' ? { revision: prepared.binding.revision } : {}),
      ownerId: prepared.origin.ownerId,
      clientId: prepared.origin.clientId,
      originSurface: prepared.origin.surface,
      ...(prepared.origin.tabId !== undefined ? { originTabId: prepared.origin.tabId } : {}),
      ...(prepared.origin.grant !== undefined ? { originGrant: prepared.origin.grant } : {}),
    },
    nowMs,
  );
  return outcome;
}

function evaluateDegradedDecisionOutcome<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  prepared: PreparedWindowsAppDecisionDegraded<TRequest>,
  decisionResponseOrFailure: NativeDecisionResponseOrAnswers,
  signal: AbortSignal,
  options: WindowsAppDecisionExecuteOptions,
): WindowsAppDecisionTurnOutcome {
  const turnLedger = options.turnLedger ?? defaultWindowsAppDecisionTurnLedger;
  const recordIfTerminal = (outcome: WindowsAppDecisionTurnOutcome): WindowsAppDecisionTurnOutcome =>
    recordPreDispatchTurnOutcome(turnLedger, request.server.workspaceCommands, options, prepared, outcome);

  if (signal.aborted) {
    return makeTerminalError('unavailable', 'cancelled', 'The Windows command was cancelled before execution.');
  }

  const verifiedOrigin = verifyActiveOriginMatchesPrepared(
    request,
    prepared.origin,
    prepared.origin.clientId,
    prepared.origin.ownerId,
    prepared.origin.surface,
  );
  if (!verifiedOrigin.ok) {
    return verifiedOrigin.error;
  }

  const unwrapped = unwrapNativeDecisionAnswersStrict(decisionResponseOrFailure);
  if (!unwrapped.ok) {
    return recordIfTerminal(unwrapped.error);
  }
  const answers = unwrapped.answers;
  const thresholds = resolveThresholds(options.thresholds);

  if (Object.hasOwn(prepared.request.questions, 'addressed') || answers.addressed !== undefined) {
    if (!isValidNoulAnswer(answers.addressed)) {
      return recordIfTerminal(
        makeTerminalError(
          'failed',
          'decision_invalid_answer',
          'The fast Decision classifier returned an invalid addressed score, so nothing was changed.',
          { unclassifiedPreDispatch: true },
        ),
      );
    }
    if (answers.addressed.noul < thresholds.addressed) {
      return Object.freeze({
        kind: 'noncommand',
        reason: 'not_addressed',
        dispatched: false,
        fallbackToPi: true,
      });
    }
  }

  const shouldValidateCompleteCommand =
    prepared.channel === 'voice' &&
    (prepared.voiceMode === 'partial' ||
      Object.hasOwn(prepared.request.questions, 'complete_command') ||
      answers.complete_command !== undefined);
  if (shouldValidateCompleteCommand) {
    if (!isValidNoulAnswer(answers.complete_command)) {
      return recordIfTerminal(
        makeTerminalError(
          'failed',
          'decision_invalid_answer',
          'The Voice Decision response omitted a valid complete_command score, so nothing was changed.',
          { unclassifiedPreDispatch: true },
        ),
      );
    }
    if (answers.complete_command.noul < thresholds.completeCommand) {
      if (prepared.voiceMode === 'partial') {
        return Object.freeze({
          kind: 'deferred_partial',
          reason: 'incomplete_voice_command',
          dispatched: false,
          dispatchState: 'not_sent',
          fallbackToPi: false,
        });
      }
      return Object.freeze({
        kind: 'noncommand',
        reason: 'incomplete_voice_command',
        dispatched: false,
        fallbackToPi: true,
      });
    }
  }

  if (Object.hasOwn(prepared.request.questions, 'whole_request') || answers.whole_request !== undefined) {
    if (!isValidNoulAnswer(answers.whole_request)) {
      return recordIfTerminal(
        makeTerminalError(
          'failed',
          'decision_invalid_answer',
          'The degraded Windows Decision response returned an invalid whole_request score, so nothing was changed.',
          { unclassifiedPreDispatch: true },
        ),
      );
    }
  }

  const route = parseChoiceAnswer(answers[DEGRADED_ROUTE_QUESTION_KEY]);
  if (!route.ok || !Object.hasOwn(DEGRADED_ROUTE_CRITERIA, route.choice)) {
    return recordIfTerminal(
      makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The degraded Windows Decision route answer was malformed, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      ),
    );
  }
  if (route.choice === 'noncommand' || route.choice === 'analysis_only') {
    const clearNonCommand = isCertainChoice(route, Math.min(0.75, thresholds.choiceConfidence), 0.25) &&
      (!route.probabilities || Math.max(0, ...Object.entries(route.probabilities).filter(([k]) => k !== route.choice).map(([, v]) => v)) <= 0.20);
    const closeNonCommand = !clearNonCommand && (
      route.probabilities
        ? (() => {
          const chosenProb = route.probabilities[route.choice] ?? route.confidence;
          let maxCompeting = 0;
          for (const [k, v] of Object.entries(route.probabilities)) {
            if (k !== route.choice && v > maxCompeting) maxCompeting = v;
          }
          return chosenProb >= 0.70 && chosenProb - maxCompeting >= 0.25 && maxCompeting <= 0.25;
        })()
        : route.confidence >= 0.70
    );
    if (!clearNonCommand && !closeNonCommand) {
      return recordIfTerminal(prepared.degradedError);
    }
    if (route.choice === 'noncommand') {
      return Object.freeze({
        kind: 'noncommand',
        reason: closeNonCommand ? 'close_noncommand_safe_conversation' : 'ordinary_conversation_while_degraded',
        dispatched: false,
        fallbackToPi: true,
        ...(closeNonCommand ? { safeConversationOnly: true as const } : {}),
      });
    }
    return Object.freeze({
      kind: 'pi_analysis',
      reason: 'analysis_beyond_app_data',
      dispatched: false,
      fallbackToPi: true,
      ...(closeNonCommand ? { safeConversationOnly: true as const } : {}),
    });
  }
  // App command while degraded -> stop explicitly with the underlying degraded error, zero PI fallback, zero second call.
  return recordIfTerminal(prepared.degradedError);
}

/**
 * Decodes the single native Decision response, re-validates the resulting plan against the live bound
 * originating Windows v2 snapshot/session/revision, and dispatches once (control via broker or show-data
 * via the server-only show-data adapter). All matched-command failures return terminal errors with zero PI retries.
 */
export async function executeWindowsAppDecisionOutcome<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  prepared: PreparedWindowsAppDecisionEligible<TRequest> | PreparedWindowsAppDecisionDegraded<TRequest>,
  decisionResponseOrFailure: NativeDecisionResponseOrAnswers,
  signal: AbortSignal,
  options: WindowsAppDecisionExecuteOptions,
): Promise<WindowsAppDecisionTurnOutcome> {
  if (prepared.status === 'degraded') {
    return evaluateDegradedDecisionOutcome(request, prepared, decisionResponseOrFailure, signal, options);
  }

  if (signal.aborted) {
    return makeTerminalError('unavailable', 'cancelled', 'The Windows command was cancelled before execution.');
  }

  const broker = request.server.workspaceCommands;
  if (!broker) {
    return makeTerminalError('unavailable', 'broker_unavailable', 'The workspace command broker is unavailable, so nothing was changed.');
  }

  // Re-verify active Windows turn origin and authenticated owner principal BEFORE decoding, live state read, or execution.
  const verifiedOrigin = verifyActiveOriginMatchesPrepared(
    request,
    prepared.origin,
    prepared.binding.clientId,
    prepared.binding.ownerId,
    prepared.binding.originSurface,
  );
  if (!verifiedOrigin.ok) {
    return verifiedOrigin.error;
  }
  const activeOrigin = verifiedOrigin.activeOrigin;

  const turnLedger = options.turnLedger ?? defaultWindowsAppDecisionTurnLedger;
  const recordPreDispatch = <TOutcome extends WindowsAppDecisionTurnOutcome>(outcome: TOutcome): TOutcome => {
    recordPreDispatchTurnOutcome(turnLedger, broker, options, prepared, outcome);
    return outcome;
  };

  const unwrapped = unwrapNativeDecisionAnswersStrict(decisionResponseOrFailure);
  if (!unwrapped.ok) {
    return recordPreDispatch(unwrapped.error);
  }
  const answers = unwrapped.answers;
  const thresholds = resolveThresholds(options.thresholds);

  // Explicit Voice completeness gate aligned with what was asked (always required on partial;
  // on final, required whenever complete_command was asked or answered, while non-streaming #2553 final omits it).
  const shouldValidateCompleteCommand =
    prepared.channel === 'voice' &&
    (prepared.voiceMode === 'partial' ||
      Object.hasOwn(prepared.request.questions, 'complete_command') ||
      answers.complete_command !== undefined);
  if (shouldValidateCompleteCommand) {
    if (!isValidNoulAnswer(answers.complete_command)) {
      return recordPreDispatch(
        makeTerminalError(
          'failed',
          'decision_invalid_answer',
          'Voice Windows turns require a valid complete_command score, so nothing was changed.',
          { unclassifiedPreDispatch: true },
        ),
      );
    }
    if (answers.complete_command.noul < thresholds.completeCommand) {
      if (prepared.voiceMode === 'partial') {
        return Object.freeze({
          kind: 'deferred_partial',
          reason: 'incomplete_voice_command',
          dispatched: false,
          dispatchState: 'not_sent',
          fallbackToPi: false,
        });
      }
      return Object.freeze({
        kind: 'noncommand',
        reason: 'incomplete_voice_command',
        dispatched: false,
        fallbackToPi: true,
      });
    }
  }

  const hasWholeRequestGate =
    Object.hasOwn(prepared.request.questions, 'whole_request') || answers.whole_request !== undefined;
  if (hasWholeRequestGate && !isValidNoulAnswer(answers.whole_request)) {
    return recordPreDispatch(
      makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The Decision response returned an invalid whole_request score, so nothing was changed.',
        { unclassifiedPreDispatch: true },
      ),
    );
  }

  const decoded = decodeWindowsAppDecision(prepared.augmentation, answers, {
    currentClientId: activeOrigin.clientId,
    ...(options.thresholds ? { thresholds: options.thresholds } : {}),
    ...(options.attemptedCommandFingerprints
      ? { attemptedCommandFingerprints: [...options.attemptedCommandFingerprints] }
      : {}),
  });

  if (decoded.kind === 'noncommand') {
    return Object.freeze({
      kind: 'noncommand',
      reason: decoded.reason,
      dispatched: false,
      fallbackToPi: true,
      ...(decoded.safeConversationOnly ? { safeConversationOnly: true as const } : {}),
    });
  }

  if (decoded.kind === 'pi_analysis') {
    return Object.freeze({
      kind: 'pi_analysis',
      reason: decoded.reason,
      ...(decoded.relatedTopic ? { relatedTopic: decoded.relatedTopic } : {}),
      dispatched: false,
      fallbackToPi: true,
      ...(decoded.safeConversationOnly ? { safeConversationOnly: true as const } : {}),
    });
  }

  if (decoded.kind === 'error') {
    return recordPreDispatch(fromPlannerError(decoded));
  }

  // Enforce Voice final contradiction rule on matched commands.
  if (
    prepared.channel === 'voice' &&
    prepared.voiceMode === 'final' &&
    (Object.hasOwn(prepared.request.questions, 'contradicted_action') || answers.contradicted_action !== undefined)
  ) {
    const contradicted = parseChoiceAnswer(answers.contradicted_action);
    if (!contradicted.ok) {
      return recordPreDispatch(
        makeTerminalError(
          'failed',
          'decision_invalid_answer',
          'The Voice final transcript returned an invalid contradicted_action answer, so nothing was changed.',
        ),
      );
    }
    if (contradicted.choice !== 'none') {
      if (isCertainChoice(contradicted, thresholds.choiceConfidence, thresholds.choiceMargin)) {
        return recordPreDispatch(
          makeTerminalError(
            'refused',
            'contradicted_by_final_transcript',
            'The final Voice transcript contradicted the Windows command, so nothing was changed.',
            { contradictedAction: contradicted.choice },
          ),
        );
      }
      return recordPreDispatch(
        makeTerminalError(
          'ambiguous',
          'contradicted_action_uncertain',
          'The final Voice transcript might have contradicted the Windows command, so nothing was changed.',
        ),
      );
    }
  }

  // Enforce base needs_confirmation rule on matched commands (no generic bypass).
  if (Object.hasOwn(prepared.request.questions, 'needs_confirmation') || answers.needs_confirmation !== undefined) {
    if (!isValidNoulAnswer(answers.needs_confirmation)) {
      return recordPreDispatch(
        makeTerminalError(
          'failed',
          'decision_invalid_answer',
          'The Decision response returned an invalid needs_confirmation score, so nothing was changed.',
        ),
      );
    }
    if (answers.needs_confirmation.noul >= thresholds.confirmation) {
      return recordPreDispatch(
        makeTerminalError(
          'refused',
          'requires_confirmation',
          'That Windows command requires explicit confirmation before running, so nothing was changed.',
        ),
      );
    }
  }

  // Enforce whole_request unconditionally on ALL matched commands — including when `separatePiAnalysisRequested` is true,
  // so separate analysis can never bypass negation, conditional/delayed requests, external actions, or authorization.
  // Distinguish uncertain whole_request (`0.10 < noul < 0.85` -> terminal `ambiguous`) from clear negative
  // (`<= 0.10` -> terminal `unsupported` / `partial_request`), and never send a matched mutation to PI on a negative.
  if (hasWholeRequestGate && isValidNoulAnswer(answers.whole_request)) {
    if (answers.whole_request.noul <= WHOLE_REQUEST_NEGATIVE_THRESHOLD) {
      return recordPreDispatch(
        makeTerminalError(
          'unsupported',
          'partial_request',
          'Only part of the request matched a Windows command, so nothing was changed.',
        ),
      );
    }
    if (answers.whole_request.noul < thresholds.completeCommand) {
      return recordPreDispatch(
        makeTerminalError(
          'ambiguous',
          'whole_request_uncertain',
          'It was unclear whether the whole request was a single Windows command, so nothing was changed.',
        ),
      );
    }
  }

  // Explicit Voice partial mode: never run speculative control mutations or saves on partial transcripts.
  // Do NOT record in turnLedger/attemptedCommandFingerprints so the final transcript executes once.
  if (
    prepared.channel === 'voice' &&
    prepared.voiceMode === 'partial' &&
    decoded.kind === 'control' &&
    VOICE_PARTIAL_DEFERRED_ACTIONS.has(decoded.command.action)
  ) {
    return Object.freeze({
      kind: 'deferred_partial',
      reason: 'partial_mutation_deferred',
      action: decoded.command.action,
      dispatched: false,
      dispatchState: 'not_sent',
      fallbackToPi: false,
    });
  }

  let selectionGuard: { readonly expectedSelection: string; readonly expectedSelectionViewId: string } | undefined;
  if (
    decoded.kind === 'control' &&
    decoded.command.action === 'replace' &&
    didReplaceUseSnapshotSelection(decoded)
  ) {
    const boundSelection = prepared.binding.snapshotSelection;
    const boundViewId =
      typeof boundSelection?.viewId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(boundSelection.viewId)
        ? boundSelection.viewId
        : undefined;
    const augmentationViewId =
      typeof prepared.augmentation.selectionWindowViewId === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(prepared.augmentation.selectionWindowViewId)
        ? prepared.augmentation.selectionWindowViewId
        : undefined;
    const plannedViewId =
      typeof decoded.selectionWindowViewId === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(decoded.selectionWindowViewId)
        ? decoded.selectionWindowViewId
        : undefined;
    if (
      typeof decoded.command.match !== 'string' ||
      decoded.command.match.length === 0 ||
      !boundSelection ||
      boundSelection.text !== decoded.command.match ||
      !boundViewId ||
      !augmentationViewId ||
      !plannedViewId ||
      boundViewId !== augmentationViewId ||
      plannedViewId !== boundViewId
    ) {
      return recordPreDispatch(
        makeTerminalError(
          'stale',
          'stale_selection',
          'The active Windows selection window changed since it was read, so nothing was changed.',
          { dispatchState: 'not_sent' },
        ),
      );
    }
    selectionGuard = {
      expectedSelection: decoded.command.match,
      expectedSelectionViewId: boundViewId,
    };
  }

  // Re-read the EXACT originating bound SSE session's live v2 snapshot with active-turn enforcement before any data lookup or dispatch.
  const liveSnapshot = broker.readBoundWindowsControlV2Snapshot(prepared.binding, {
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
    ...(selectionGuard ? { selectionGuard } : {}),
    requireActiveTurn: true,
  });
  if (!liveSnapshot.ok) {
    return recordPreDispatch(
      makeTerminalError(mapBrokerErrorCode(liveSnapshot.code), liveSnapshot.code, liveSnapshot.reason),
    );
  }

  // Re-validate plan via the shared planner validator against the fresh bound snapshot and live active clientId.
  const staleError = validateWindowsAppPlanAgainstSnapshot(decoded, liveSnapshot.value, {
    expectedClientId: prepared.binding.clientId,
    currentClientId: activeOrigin.clientId,
  });
  if (staleError) {
    return recordPreDispatch(fromPlannerError(staleError));
  }

  // Enforce once-only dispatch per stable (owner, client, turnId) lease using a revision-independent action fingerprint
  // so rev-1 -> rev-2 retries, SSE session reconnects, or overlapping replays on the same turn never duplicate side effects,
  // while pre-send cancellations / `not_sent` refusals are distinguished from completed or sent actions.
  const turnActionFingerprint = computeWindowsAppTurnActionFingerprint(decoded);
  const nowMs = resolveConsistentNowMs(options, broker, turnLedger);
  const leaseTurnKey = buildTurnKey(prepared.binding.ownerId, prepared.binding.clientId, prepared.turnId);

  const priorActionState = turnLedger.getActionState(leaseTurnKey, turnActionFingerprint, nowMs);
  if (
    priorActionState !== undefined ||
    options.attemptedCommandFingerprints?.has(decoded.commandFingerprint) ||
    options.attemptedCommandFingerprints?.has(turnActionFingerprint)
  ) {
    return makeTerminalError(
      'refused',
      'duplicate_attempt',
      'That Windows app action was already attempted for this turn and will not be repeated.',
    );
  }

  try {
    turnLedger.recordAttemptedAction(leaseTurnKey, turnActionFingerprint, nowMs, 'in_flight');
  } catch (error) {
    if (error instanceof WindowsAppTurnLedgerCapacityError) {
      return makeTerminalError('unavailable', 'turn_ledger_capacity', error.message, {
        dispatchState: 'not_sent',
      });
    }
    throw error;
  }

  const requestOutcomeKey = buildTurnRequestOutcomeKey(
    prepared.channel,
    prepared.voiceMode,
    prepared.rawTextHash,
    prepared.augmentation.commandTarget,
  );

  const settleActionAttempt = (
    state: 'applied' | 'sent_refused' | 'uncertain' | 'not_sent',
    recordedOutcome?: WindowsAppDecisionTurnOutcome,
  ): void => {
    const settleNowMs = resolveConsistentNowMs(options, broker, turnLedger);
    if (state === 'not_sent') {
      turnLedger.clearInFlightAction(leaseTurnKey, turnActionFingerprint, settleNowMs);
      if (recordedOutcome && shouldRecordAttemptedOutcome(recordedOutcome)) {
        safeRecordAttemptedRequestOutcome(
          turnLedger,
          leaseTurnKey,
          requestOutcomeKey,
          {
            outcome: recordedOutcome,
            sessionId: prepared.sessionId,
            revision: prepared.binding.revision,
            ownerId: prepared.origin.ownerId,
            clientId: prepared.origin.clientId,
            originSurface: prepared.origin.surface,
            ...(prepared.origin.tabId !== undefined ? { originTabId: prepared.origin.tabId } : {}),
            ...(prepared.origin.grant !== undefined ? { originGrant: prepared.origin.grant } : {}),
          },
          settleNowMs,
        );
      }
      return;
    }
    turnLedger.recordAttemptedAction(leaseTurnKey, turnActionFingerprint, settleNowMs, state);
    options.attemptedCommandFingerprints?.add(decoded.commandFingerprint);
    options.attemptedCommandFingerprints?.add(turnActionFingerprint);
    if (recordedOutcome) {
      safeRecordAttemptedRequestOutcome(
        turnLedger,
        leaseTurnKey,
        requestOutcomeKey,
        {
          outcome: recordedOutcome,
          sessionId: prepared.sessionId,
          revision: prepared.binding.revision,
          ownerId: prepared.origin.ownerId,
          clientId: prepared.origin.clientId,
          originSurface: prepared.origin.surface,
          ...(prepared.origin.tabId !== undefined ? { originTabId: prepared.origin.tabId } : {}),
          ...(prepared.origin.grant !== undefined ? { originGrant: prepared.origin.grant } : {}),
        },
        settleNowMs,
      );
    }
  };

  if (decoded.kind === 'control') {
    const commandId = (options.createCommandId ?? randomUUID)();
    const validatedBrokerRequest = buildValidatedBrokerControlRequest(decoded.command, commandId);
    if (!validatedBrokerRequest.ok) {
      settleActionAttempt('not_sent', validatedBrokerRequest.error);
      return validatedBrokerRequest.error;
    }

    if (options.onBeforeWork) {
      const preCheck = options.onBeforeWork();
      if (!preCheck.ok) {
        settleActionAttempt('not_sent');
        return preCheck.error;
      }
    }

    const brokerRequest: WindowsControlV2Request =
      selectionGuard && validatedBrokerRequest.request.action === 'replace'
        ? {
            ...validatedBrokerRequest.request,
            expectedSelection: selectionGuard.expectedSelection,
            expectedSelectionViewId: selectionGuard.expectedSelectionViewId,
          }
        : validatedBrokerRequest.request;

    try {
      const receipt = await broker.dispatchWindowsControlV2(prepared.binding, brokerRequest, signal, {
        ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
        ...(selectionGuard ? { selectionGuard } : {}),
        requireActiveTurn: true,
      });
      if (!isConfirmedControlReceipt(receipt, prepared.binding, brokerRequest)) {
        const unconfirmed = makeTerminalError(
          'failed',
          'unconfirmed_receipt',
          'The originating Windows app did not confirm applying that control command.',
          { dispatchState: 'uncertain' },
        );
        settleActionAttempt('uncertain', unconfirmed);
        return unconfirmed;
      }
      const appliedControl = Object.freeze({
        kind: 'control_applied' as const,
        receipt,
        plan: decoded,
        commandFingerprint: decoded.commandFingerprint,
        turnActionFingerprint,
        ...(decoded.observedState ? { observedState: decoded.observedState } : {}),
        separatePiAnalysisRequested: decoded.separatePiAnalysisRequested,
        terminal: false as const,
        retryable: false as const,
        fallbackToPi: false as const,
        dispatched: true as const,
        dispatchState: 'applied' as const,
      });
      settleActionAttempt('applied', appliedControl);
      return appliedControl;
    } catch (error) {
      const mapped = mapDispatchExceptionToTerminalError(
        error,
        'broker_failed',
        'The Windows control command failed to execute.',
      );
      settleActionAttempt(mapped.dispatchState, mapped);
      return mapped;
    }
  }

  // decoded.kind === 'show-data'
  let bridged: BridgedShowDataResolverRequest;
  try {
    bridged = bridgeShowDataPlanToResolverRequest(decoded);
  } catch (error) {
    const planErr =
      error instanceof WindowsShowDataError
        ? makeTerminalError(mapShowDataErrorCode(error.code), error.code, error.message, {
            dispatchState: 'not_sent',
          })
        : makeTerminalError(
            'failed',
            'invalid_show_data_plan',
            'The planned Windows show-data request could not be validated.',
            { dispatchState: 'not_sent' },
          );
    settleActionAttempt('not_sent', planErr);
    return planErr;
  }

  if (options.onBeforeWork) {
    const preCheck = options.onBeforeWork();
    if (!preCheck.ok) {
      settleActionAttempt('not_sent');
      return preCheck.error;
    }
  }

  const showDataCommandId = (options.createCommandId ?? randomUUID)();
  try {
    const effectiveTarget = prepared.augmentation.commandTarget;
    const result = await resolveAndDispatchWindowsShowData(request, bridged.resolverInput, signal, {
      timeZone: options.timeZone,
      origin: prepared.origin,
      expectedSessionId: prepared.binding.sessionId,
      expectedRevision: prepared.binding.revision,
      ...(effectiveTarget ? { target: effectiveTarget } : {}),
      ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
      ...(options.now ? { now: options.now } : {}),
      createCommandId: () => showDataCommandId,
    });
    if (!isConfirmedShowDataReceiptForPlan(result.receipt, prepared.binding, bridged.resolverInput, showDataCommandId)) {
      const unconfirmed = makeTerminalError(
        'failed',
        'unconfirmed_receipt',
        'The originating Windows app did not confirm showing that data.',
        { dispatchState: 'uncertain' },
      );
      settleActionAttempt('uncertain', unconfirmed);
      return unconfirmed;
    }
    const appliedShowData = Object.freeze({
      kind: 'show_data_applied' as const,
      receipt: result.receipt,
      answer: result.answer,
      intent: bridged.intent,
      mixedAnswerAndShow: bridged.mixedAnswerAndShow,
      plan: decoded,
      commandFingerprint: decoded.commandFingerprint,
      turnActionFingerprint,
      separatePiAnalysisRequested: decoded.separatePiAnalysisRequested,
      terminal: false as const,
      retryable: false as const,
      fallbackToPi: false as const,
      dispatched: true as const,
      dispatchState: 'applied' as const,
    });
    settleActionAttempt('applied', appliedShowData);
    return appliedShowData;
  } catch (error) {
    const mapped = mapDispatchExceptionToTerminalError(
      error,
      'show_data_failed',
      'The Windows show-data command failed to execute.',
    );
    settleActionAttempt(mapped.dispatchState, mapped);
    return mapped;
  }
}

export type SequentialWindowsAppDecisionLookupResult =
  | { readonly status: 'none' }
  | {
      readonly status: 'replay';
      readonly outcome: Extract<WindowsAppDecisionTurnOutcome, { kind: 'control_applied' | 'show_data_applied' }>;
      readonly binding: WindowsControlV2Binding;
    }
  | {
      readonly status: 'blocked';
      readonly error: WindowsAppDecisionExecutionError;
    };

function resolvePriorTurnRequestOutcome(
  request: FastifyRequest,
  expectedOrigin: WindowsTurnOrigin,
  priorRecorded: RecordedTurnRequestOutcome,
  liveBinding: WindowsControlV2Binding | undefined,
): SequentialWindowsAppDecisionLookupResult {
  const revalidated = verifyActiveOriginMatchesPrepared(
    request,
    expectedOrigin,
    expectedOrigin.clientId,
    expectedOrigin.ownerId,
    expectedOrigin.surface,
  );
  if (!revalidated.ok) {
    return { status: 'blocked', error: revalidated.error };
  }
  if (!doesRecordedOutcomeMatchOrigin(priorRecorded, revalidated.activeOrigin)) {
    return {
      status: 'blocked',
      error: makeTerminalError(
        'refused',
        'originating_client_mismatch',
        'That Windows app turn belongs to a different originating tab or grant, so it will not be replayed.',
        { dispatchState: 'not_sent' },
      ),
    };
  }
  if (
    priorRecorded.outcome.kind === 'control_applied' ||
    priorRecorded.outcome.kind === 'show_data_applied'
  ) {
    if (
      liveBinding &&
      isReplayableVerifiedReceiptOutcome(
        priorRecorded,
        revalidated.activeOrigin,
        liveBinding.sessionId,
        liveBinding.revision,
      )
    ) {
      return {
        status: 'replay',
        outcome: priorRecorded.outcome,
        binding: liveBinding,
      };
    }
    return {
      status: 'blocked',
      error: makeTerminalError(
        'refused',
        'duplicate_attempt',
        'That Windows app turn request was already executed on an earlier session or snapshot revision and will not be repeated.',
        { dispatchState: 'not_sent' },
      ),
    };
  }
  if (priorRecorded.outcome.kind === 'error') {
    if (priorRecorded.outcome.dispatchState !== 'not_sent') {
      return {
        status: 'blocked',
        error: makeTerminalError(
          'refused',
          'duplicate_attempt',
          'That Windows app turn request was already sent or has an uncertain outcome and will not be retried.',
          { dispatchState: priorRecorded.outcome.dispatchState },
        ),
      };
    }
    return {
      status: 'blocked',
      error: priorRecorded.outcome,
    };
  }
  return { status: 'none' };
}

/**
 * Checks whether an identical sequential Windows v2 request can replay a verified applied receipt
 * (after revalidating authenticated owner principal and full 5-field active origin) or must be
 * blocked before calling Decision because this `(owner, client, turnId)` lease already attempted,
 * refused, failed, or sent an action — including across SSE session reconnects and revision updates.
 */
export function lookupSequentialWindowsAppDecisionOutcome(
  request: FastifyRequest,
  options: {
    readonly text: string;
    readonly channel: WindowsAppDecisionChannel;
    readonly voiceMode?: WindowsAppVoiceMode;
    readonly commandTarget?: 'desktop';
    readonly turnId: string;
    readonly origin?: WindowsTurnOrigin;
    readonly turnLedger?: WindowsAppDecisionTurnLedger;
    readonly expectedSessionId?: string;
    readonly maxSnapshotAgeMs?: number;
    readonly now?: () => Date;
  },
): SequentialWindowsAppDecisionLookupResult {
  const ownerOrigin = resolveAuthenticatedOwnerOrigin(request, options.origin);
  if (!ownerOrigin.ok) {
    return { status: 'none' };
  }
  const broker = request.server.workspaceCommands;
  if (!broker || typeof broker.bindWindowsControlV2 !== 'function') {
    return { status: 'none' };
  }
  const bound = broker.bindWindowsControlV2(ownerOrigin.origin, {
    ...(options.expectedSessionId !== undefined ? { expectedSessionId: options.expectedSessionId } : {}),
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
    requireActiveTurn: true,
  });
  const liveBinding = bound.ok ? bound.value : undefined;
  const turnLedger = options.turnLedger ?? defaultWindowsAppDecisionTurnLedger;
  const leaseTurnKey = buildTurnKey(ownerOrigin.origin.ownerId, ownerOrigin.origin.clientId, options.turnId);
  const requestOutcomeKey = buildTurnRequestOutcomeKey(
    options.channel,
    options.voiceMode,
    hashSha256(options.text),
    options.commandTarget,
  );
  const nowMs = resolveConsistentNowMs(options, broker, turnLedger);
  const priorRecorded = turnLedger.getAttemptedRequestOutcome(leaseTurnKey, requestOutcomeKey, nowMs);
  if (priorRecorded) {
    return resolvePriorTurnRequestOutcome(request, ownerOrigin.origin, priorRecorded, liveBinding);
  }
  if (turnLedger.hasAnyTerminalAction(leaseTurnKey, nowMs)) {
    const revalidated = verifyActiveOriginMatchesPrepared(
      request,
      ownerOrigin.origin,
      ownerOrigin.origin.clientId,
      ownerOrigin.origin.ownerId,
      ownerOrigin.origin.surface,
    );
    if (!revalidated.ok) {
      return { status: 'blocked', error: revalidated.error };
    }
    return {
      status: 'blocked',
      error: makeTerminalError(
        'refused',
        'duplicate_attempt',
        'A Windows app command was already executed or sent for this turn, so it will not be run again.',
        { dispatchState: 'not_sent' },
      ),
    };
  }
  return { status: 'none' };
}

/**
 * Records a pre-execution terminal failure (such as Decision budget timeout, transport failure, or
 * invalid answer before `executeWindowsAppDecisionOutcome` runs) in the per-turn ledger so replays
 * of the same `(ownerId, clientId, turnId, channel, voiceMode, rawTextHash)` after a reconnect or
 * revision bump are deduped BEFORE sending another Decision request.
 */
export function recordFailedWindowsAppDecisionTurnAttempt(
  request: FastifyRequest,
  options: {
    readonly text: string;
    readonly channel: WindowsAppDecisionChannel;
    readonly voiceMode?: WindowsAppVoiceMode;
    readonly commandTarget?: 'desktop';
    readonly turnId: string;
    readonly origin?: WindowsTurnOrigin;
    readonly turnLedger?: WindowsAppDecisionTurnLedger;
    readonly now?: () => Date;
  },
  error: WindowsAppDecisionExecutionError,
): void {
  if (!shouldRecordAttemptedOutcome(error)) return;
  const ownerOrigin = resolveAuthenticatedOwnerOrigin(request, options.origin);
  if (!ownerOrigin.ok) return;
  const broker = request.server.workspaceCommands;
  const turnLedger = options.turnLedger ?? defaultWindowsAppDecisionTurnLedger;
  const leaseTurnKey = buildTurnKey(ownerOrigin.origin.ownerId, ownerOrigin.origin.clientId, options.turnId);
  const requestOutcomeKey = buildTurnRequestOutcomeKey(
    options.channel,
    options.voiceMode,
    hashSha256(options.text),
    options.commandTarget,
  );
  const nowMs = resolveConsistentNowMs(options, broker, turnLedger);
  safeRecordAttemptedRequestOutcome(
    turnLedger,
    leaseTurnKey,
    requestOutcomeKey,
    {
      outcome: error,
      ownerId: ownerOrigin.origin.ownerId,
      clientId: ownerOrigin.origin.clientId,
      sessionId: ownerOrigin.origin.clientId,
      originSurface: ownerOrigin.origin.surface,
      ...(ownerOrigin.origin.tabId !== undefined ? { originTabId: ownerOrigin.origin.tabId } : {}),
      ...(ownerOrigin.origin.grant !== undefined ? { originGrant: ownerOrigin.origin.grant } : {}),
    },
    nowMs,
  );
}

export interface RunWindowsAppDecisionTurnResult<TRequest extends ReflexDecisionRequestShape> {
  readonly prepared: PreparedWindowsAppDecisionResult<TRequest>;
  readonly decisionCalls: number;
  readonly coalesced?: boolean;
  readonly decisionResponse?: NativeDecisionResponseOrAnswers;
  readonly outcome: WindowsAppDecisionTurnOutcome;
}

function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === 'AbortError' || code === 'ABORT_ERR';
}

function isTimeoutLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT';
}

function isSenderEnvelope(
  value: unknown,
): value is { readonly response: NativeDecisionResponseOrAnswers; readonly providerAttempts?: number } {
  return (
    isPlainRecord(value) &&
    Object.hasOwn(value, 'response') &&
    (!Object.hasOwn(value, 'providerAttempts') || typeof value.providerAttempts === 'number')
  );
}

async function invokeSingleAttemptDecisionSender<TRequest extends ReflexDecisionRequestShape>(
  sendDecisionRequest: DecisionRequestSender<TRequest>,
  requestPayload: TRequest,
  signal: AbortSignal,
): Promise<
  | { readonly ok: true; readonly decisionCalls: number; readonly response: NativeDecisionResponseOrAnswers }
  | { readonly ok: false; readonly decisionCalls: number; readonly error: WindowsAppDecisionExecutionError; readonly response?: NativeDecisionResponseOrAnswers }
> {
  if (signal.aborted) {
    return {
      ok: false,
      decisionCalls: 0,
      error: makeTerminalError('unavailable', 'cancelled', 'The Windows command was cancelled before classification.'),
    };
  }

  let rawResult: DecisionRequestSenderResult;
  try {
    rawResult = await sendDecisionRequest(requestPayload, signal, { maxAttempts: 1 });
  } catch (error) {
    if (signal.aborted || isAbortLikeError(error)) {
      return {
        ok: false,
        decisionCalls: 1,
        error: makeTerminalError(
          'unavailable',
          'cancelled',
          'The Windows command was cancelled while waiting for classification, so nothing was changed.',
        ),
      };
    }
    if (isJevFailure(error)) {
      return {
        ok: false,
        decisionCalls: 1,
        error: mapJevFailureToTerminalError(error),
      };
    }
    if (isTimeoutLikeError(error)) {
      return {
        ok: false,
        decisionCalls: 1,
        error: makeTerminalError(
          'unavailable',
          'decision_timeout',
          'The fast Decision classifier timed out, so nothing was changed.',
        ),
      };
    }
    return {
      ok: false,
      decisionCalls: 1,
      error: makeTerminalError(
        'unavailable',
        'decision_provider_error',
        'The fast Decision classifier failed, so nothing was changed.',
      ),
    };
  }

  let response: NativeDecisionResponseOrAnswers;
  let attempts = 1;
  if (isSenderEnvelope(rawResult)) {
    response = rawResult.response;
    attempts = rawResult.providerAttempts ?? 1;
  } else {
    response = rawResult;
  }

  if (!Number.isInteger(attempts) || attempts < 0) {
    return {
      ok: false,
      decisionCalls: 0,
      response,
      error: makeTerminalError(
        'failed',
        'invalid_provider_attempts',
        'The Decision transport reported an invalid attempt count, so nothing was changed.',
      ),
    };
  }

  if (attempts > 1) {
    return {
      ok: false,
      decisionCalls: attempts,
      response,
      error: makeTerminalError(
        'refused',
        'multiple_decision_attempts',
        'The Decision transport retried the request beyond the single-attempt limit, so nothing was changed.',
      ),
    };
  }

  return { ok: true, decisionCalls: attempts, response };
}

/**
 * End-to-end single-call Decision turn orchestrator for Windows v2 app commands.
 * Guarantees at most ONE Decision provider attempt (zero retries or second model call),
 * pre-provider coalescing for concurrent identical turn requests, serialized turn execution,
 * and once-only dispatch per `(owner, session, turnId)`.
 */
export async function runWindowsAppDecisionTurn<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  baseRequest: TRequest,
  sendDecisionRequest: DecisionRequestSender<TRequest>,
  signal: AbortSignal,
  options: WindowsAppDecisionPreparationOptions<TRequest> & WindowsAppDecisionExecuteOptions,
): Promise<RunWindowsAppDecisionTurnResult<TRequest>> {
  const baseMetrics = measureDecisionRequest(baseRequest);
  if (signal.aborted) {
    const cancelled = makeTerminalError('unavailable', 'cancelled', 'The Windows command was cancelled before preparation.');
    return Object.freeze({
      prepared: { status: 'error' as const, error: cancelled, metrics: baseMetrics },
      decisionCalls: 0,
      outcome: cancelled,
    });
  }

  // Enforce verified owner principal BEFORE any provider call, broker lookup, or queue entry,
  // including when the call would otherwise be ineligible (no Windows origin, v1 client, or empty text).
  if (!hasAuthenticatedOwnerPrincipal(request)) {
    const unauthorized = makeTerminalError(
      'refused',
      'unauthorized',
      'Only an authenticated owner Chat or Voice turn can invoke Windows Decision routing, so nothing was changed.',
    );
    return Object.freeze({
      prepared: { status: 'ineligible' as const, reason: 'unauthorized' as const, request: baseRequest, metrics: baseMetrics },
      decisionCalls: 0,
      outcome: unauthorized,
    });
  }

  const validatedOptions = validateStaticPreparationOptions(options, baseMetrics);
  if (!validatedOptions.ok) {
    return Object.freeze({
      prepared: validatedOptions.result,
      decisionCalls: 0,
      outcome: validatedOptions.result.error,
    });
  }
  const { channel } = validatedOptions;

  const ownerOrigin = resolveAuthenticatedOwnerOrigin(request, options.origin);
  if (!ownerOrigin.ok) {
    if (ownerOrigin.reason === 'unauthorized') {
      const unauthorized = makeTerminalError(
        'refused',
        'unauthorized',
        'Only an authenticated owner Chat or Voice turn can invoke Windows Decision routing, so nothing was changed.',
      );
      return Object.freeze({
        prepared: { status: 'ineligible' as const, reason: 'unauthorized' as const, request: baseRequest, metrics: baseMetrics },
        decisionCalls: 0,
        outcome: unauthorized,
      });
    }
    const preparedIneligible = prepareWindowsAppDecisionRequest(request, baseRequest, options);
    if (preparedIneligible.status === 'error') {
      return Object.freeze({ prepared: preparedIneligible, decisionCalls: 0, outcome: preparedIneligible.error });
    }
    const sent = await invokeSingleAttemptDecisionSender(sendDecisionRequest, preparedIneligible.request, signal);
    if (!sent.ok) {
      return Object.freeze({
        prepared: preparedIneligible,
        decisionCalls: sent.decisionCalls,
        ...(sent.response !== undefined ? { decisionResponse: sent.response } : {}),
        outcome: sent.error,
      });
    }
    return Object.freeze({
      prepared: preparedIneligible,
      decisionCalls: sent.decisionCalls,
      decisionResponse: sent.response,
      outcome: Object.freeze({
        kind: 'noncommand',
        reason: preparedIneligible.status === 'ineligible' ? preparedIneligible.reason : 'noncommand',
        dispatched: false,
        fallbackToPi: true,
      }),
    });
  }

  const resolvedTurnId = resolveStableTurnId(
    request,
    options.turnId,
    Object.hasOwn(options, 'turnId'),
    channel,
  );
  if (!resolvedTurnId.ok) {
    const invalidTurn = makeTerminalError(
      'failed',
      'invalid_turn_id',
      'A valid, stable Windows turn identifier is required, so nothing was changed.',
    );
    return Object.freeze({
      prepared: { status: 'error' as const, error: invalidTurn, metrics: baseMetrics },
      decisionCalls: 0,
      outcome: invalidTurn,
    });
  }
  const turnId = resolvedTurnId.turnId;

  const turnLedger = options.turnLedger ?? defaultWindowsAppDecisionTurnLedger;
  const broker = request.server.workspaceCommands;
  const rawTextHash = hashSha256(options.text);
  // Key serialization and concurrent coalescing by stable (owner, client, turnId) lease BEFORE binding so queued turns
  // (e.g., overlapping Voice partial + final or SSE reconnect) bind fresh live snapshot/revision state AFTER queue delay.
  // Coalesce key isolates authority, surface, tab, grant, commandTarget, and audit-store presence.
  const leaseTurnKey = buildTurnKey(ownerOrigin.origin.ownerId, ownerOrigin.origin.clientId, turnId);
  const coalesceKey = buildRequestCoalesceKey(
    leaseTurnKey,
    channel,
    options.voiceMode,
    rawTextHash,
    ownerOrigin.origin,
    buildAuthorityDigest(request),
    options.commandTarget,
    Boolean(request.server.toolCallStore),
  );
  const requestOutcomeKey = buildTurnRequestOutcomeKey(channel, options.voiceMode, rawTextHash, options.commandTarget);

  const runCore = async (sharedSignal: AbortSignal): Promise<RunWindowsAppDecisionTurnResult<TRequest>> => {
    if (sharedSignal.aborted) {
      const cancelled = makeTerminalError('unavailable', 'cancelled', 'The Windows command was cancelled before preparation.');
      return Object.freeze({
        prepared: { status: 'error' as const, error: cancelled, metrics: baseMetrics },
        decisionCalls: 0,
        outcome: cancelled,
      });
    }

    // Bind fresh live state AFTER queue delay.
    const prepared = prepareWindowsAppDecisionRequest(request, baseRequest, { ...options, turnId });
    if (prepared.status === 'error') {
      return Object.freeze({ prepared, decisionCalls: 0, outcome: prepared.error });
    }
    if (prepared.status === 'ineligible') {
      if (prepared.reason === 'unauthorized') {
        const unauthorized = makeTerminalError(
          'refused',
          'unauthorized',
          'Only an authenticated owner Chat or Voice turn can invoke Windows Decision routing, so nothing was changed.',
        );
        return Object.freeze({ prepared, decisionCalls: 0, outcome: unauthorized });
      }
      // Verified owner on an ineligible surface (e.g., v1 client): run base Decision once with zero v2 augmentation/dispatch.
      const sent = await invokeSingleAttemptDecisionSender(sendDecisionRequest, prepared.request, sharedSignal);
      if (!sent.ok) {
        return Object.freeze({
          prepared,
          decisionCalls: sent.decisionCalls,
          ...(sent.response !== undefined ? { decisionResponse: sent.response } : {}),
          outcome: sent.error,
        });
      }
      return Object.freeze({
        prepared,
        decisionCalls: sent.decisionCalls,
        decisionResponse: sent.response,
        outcome: Object.freeze({
          kind: 'noncommand',
          reason: prepared.reason,
          dispatched: false,
          fallbackToPi: true,
        }),
      });
    }

    const nowMsInner = resolveConsistentNowMs(options, broker, turnLedger);
    const liveBinding = prepared.status === 'eligible' ? prepared.binding : undefined;
    const priorRecorded = turnLedger.getAttemptedRequestOutcome(leaseTurnKey, requestOutcomeKey, nowMsInner);

    if (priorRecorded) {
      const resolvedPrior = resolvePriorTurnRequestOutcome(request, prepared.origin, priorRecorded, liveBinding);
      if (resolvedPrior.status === 'replay') {
        return Object.freeze({
          prepared,
          decisionCalls: 0,
          coalesced: true,
          outcome: resolvedPrior.outcome,
        });
      }
      if (resolvedPrior.status === 'blocked') {
        return Object.freeze({
          prepared,
          decisionCalls: 0,
          ...(resolvedPrior.error === priorRecorded.outcome ? { coalesced: true } : {}),
          outcome: resolvedPrior.error,
        });
      }
    }

    if (turnLedger.hasAnyTerminalAction(leaseTurnKey, nowMsInner)) {
      return Object.freeze({
        prepared,
        decisionCalls: 0,
        outcome: makeTerminalError(
          'refused',
          'duplicate_attempt',
          'A Windows app command was already executed or sent for this turn, so it will not be run again.',
          { dispatchState: 'not_sent' },
        ),
      });
    }

    const sent = await invokeSingleAttemptDecisionSender(sendDecisionRequest, prepared.request, sharedSignal);
    if (!sent.ok) {
      recordPreDispatchTurnOutcome(turnLedger, broker, options, prepared, sent.error);
      return Object.freeze({
        prepared,
        decisionCalls: sent.decisionCalls,
        ...(sent.response !== undefined ? { decisionResponse: sent.response } : {}),
        outcome: sent.error,
      });
    }

    const attempted = options.attemptedCommandFingerprints ?? new Set<string>();
    const outcome = await executeWindowsAppDecisionOutcome(request, prepared, sent.response, sharedSignal, {
      ...options,
      turnLedger,
      attemptedCommandFingerprints: attempted,
    });

    return Object.freeze({
      prepared,
      decisionCalls: sent.decisionCalls,
      decisionResponse: sent.response,
      outcome,
    });
  };

  let joinedResult:
    | { readonly cancelled: true }
    | { readonly cancelled: false; readonly joined: boolean; readonly result: RunWindowsAppDecisionTurnResult<TRequest> };
  try {
    joinedResult = await turnLedger.joinOrStartInFlight<TRequest>(leaseTurnKey, coalesceKey, signal, runCore);
  } catch (error) {
    if (error instanceof WindowsAppTurnLedgerCapacityError) {
      const capErr = makeTerminalError('unavailable', 'turn_ledger_capacity', error.message, {
        dispatchState: 'not_sent',
      });
      return Object.freeze({
        prepared: { status: 'error' as const, error: capErr, metrics: baseMetrics },
        decisionCalls: 0,
        outcome: capErr,
      });
    }
    throw error;
  }

  if (joinedResult.cancelled) {
    const cancelled = makeTerminalError(
      'unavailable',
      'cancelled',
      'The Windows command was cancelled before completion.',
      { dispatchState: 'not_sent' },
    );
    return Object.freeze({
      prepared: { status: 'error' as const, error: cancelled, metrics: baseMetrics },
      decisionCalls: 0,
      outcome: cancelled,
    });
  }

  if (joinedResult.joined) {
    // Revalidate the joining waiter's own owner principal and active 5-field origin before returning shared result.
    const waiterCheck = resolveAuthenticatedOwnerOrigin(request, options.origin);
    if (!waiterCheck.ok) {
      const unauthorized = makeTerminalError(
        'refused',
        'unauthorized',
        'Only an authenticated owner Chat or Voice turn can receive Windows command outcomes, so nothing was returned.',
      );
      return Object.freeze({
        prepared: { status: 'ineligible' as const, reason: waiterCheck.reason, request: baseRequest, metrics: baseMetrics },
        decisionCalls: 0,
        outcome: unauthorized,
      });
    }
    return Object.freeze({
      ...joinedResult.result,
      decisionCalls: 0,
      coalesced: true,
    });
  }

  return joinedResult.result;
}
