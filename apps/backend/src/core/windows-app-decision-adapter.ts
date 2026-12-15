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
  DECISION_CHOICE_MAX_OPTIONS,
  WINDOWS_APP_DECISION_STATE_KEY,
  WINDOWS_OWNER_TEXT_MAX_CHARS,
  WindowsAppDecisionBudgetError,
  augmentDecisionRequest,
  buildWindowsAppDecisionAugmentation,
  decodeWindowsAppDecision,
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
import type {
  WindowsControlV2Binding,
  WindowsControlV2Receipt,
  WindowsControlV2Request,
  WindowsShowDataV2Receipt,
  WindowsV2ErrorCode,
  WorkspaceControlContextV2,
} from './workspace-control-v2.js';

/**
 * Default UTF-8 byte ceiling for a combined single Decision HTTP request payload.
 * Matches the planner's `WINDOWS_DECISION_MAX_REQUEST_BYTES` (`256 KiB`) so maximized 40-control + 10-recent +
 * 32-window screens with large multibyte UTF-8 owner text stay within one shared byte bound without premature degradation.
 */
export const DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES = WINDOWS_DECISION_MAX_REQUEST_BYTES;

/** Maximum character length of a caller-supplied stable turn identifier. */
export const MAX_WINDOWS_APP_TURN_ID_LENGTH = 128;

/** Explicit Voice transcript stage required whenever `channel === 'voice'`. */
export type WindowsAppVoiceMode = 'partial' | 'final';

const VOICE_PARTIAL_DEFERRED_ACTIONS = new Set<string>(workspaceControlExtendedActions);
const DEGRADED_ROUTE_QUESTION_KEY = 'win_app_route';
const DEFAULT_AMBIGUITY_MARGIN = 0.15;
const DEFAULT_TURN_LEDGER_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TURN_LEDGER_MAX_ENTRIES = 2048;

const DEGRADED_ROUTE_CRITERIA: Readonly<Record<string, string>> = Object.freeze({
  noncommand: 'Not a Windows app v2 data, control, toggle, draft, or layout command.',
  analysis_only: 'Analysis, advice, or planning beyond showing/reading app data, with no app command.',
  show_data: 'Show, highlight, or answer a factual question from one of the 7 app data topics.',
  control: 'Act on a Windows control, toggle, picker/chart item, draft edit/save, or layout edit/save.',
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
  }
  | {
    readonly kind: 'pi_analysis';
    readonly reason: 'analysis_beyond_app_data';
    readonly relatedTopic?: string;
    readonly dispatched: false;
    readonly fallbackToPi: true;
  }
  | WindowsAppDecisionExecutionError;

export type DecisionRequestSender<TRequest extends ReflexDecisionRequestShape> = (
  request: TRequest,
  signal: AbortSignal,
  context?: DecisionRequestSenderContext,
) => Promise<DecisionRequestSenderResult>;

interface TurnLedgerRecord {
  expiresAtMs: number;
  readonly attemptedActions: Set<string>;
  readonly attemptedRequestOutcomes: Map<string, WindowsAppDecisionTurnOutcome>;
}

/**
 * Bounded, clock-driven turn ledger enforcing:
 * - Pre-provider coalescing of concurrent identical `(owner, session, turnId, channel, voiceMode, text)` calls.
 * - Serialization of overlapping non-identical calls on the same `(owner, session, turnId)` (for example Voice partial + final).
 * - Revision-independent once-only attempt protection across snapshot revision changes (`rev-1` -> `rev-2`)
 *   without suppressing intentional identical commands on a new `turnId`.
 */
export class WindowsAppDecisionTurnLedger {
  private readonly records = new Map<string, TurnLedgerRecord>();
  private readonly inFlightRequests = new Map<string, Promise<RunWindowsAppDecisionTurnResult<ReflexDecisionRequestShape>>>();
  private readonly turnQueues = new Map<string, Promise<void>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options?: { readonly ttlMs?: number; readonly maxEntries?: number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_TURN_LEDGER_TTL_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_TURN_LEDGER_MAX_ENTRIES;
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.records) {
      if (entry.expiresAtMs <= nowMs) {
        this.records.delete(key);
      }
    }
    while (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey === undefined) break;
      this.records.delete(oldestKey);
    }
  }

  private getOrCreate(turnKey: string, nowMs: number): TurnLedgerRecord {
    this.prune(nowMs);
    const existing = this.records.get(turnKey);
    if (existing) {
      existing.expiresAtMs = nowMs + this.ttlMs;
      return existing;
    }
    const created: TurnLedgerRecord = {
      expiresAtMs: nowMs + this.ttlMs,
      attemptedActions: new Set(),
      attemptedRequestOutcomes: new Map(),
    };
    this.records.set(turnKey, created);
    return created;
  }

  hasAttemptedAction(turnKey: string, actionFingerprint: string, nowMs: number): boolean {
    this.prune(nowMs);
    return this.records.get(turnKey)?.attemptedActions.has(actionFingerprint) ?? false;
  }

  recordAttemptedAction(turnKey: string, actionFingerprint: string, nowMs: number): void {
    const entry = this.getOrCreate(turnKey, nowMs);
    entry.attemptedActions.add(actionFingerprint);
  }

  getAttemptedRequestOutcome(turnKey: string, requestKey: string, nowMs: number): WindowsAppDecisionTurnOutcome | undefined {
    this.prune(nowMs);
    return this.records.get(turnKey)?.attemptedRequestOutcomes.get(requestKey);
  }

  recordAttemptedRequestOutcome(
    turnKey: string,
    requestKey: string,
    outcome: WindowsAppDecisionTurnOutcome,
    nowMs: number,
  ): void {
    const entry = this.getOrCreate(turnKey, nowMs);
    entry.attemptedRequestOutcomes.set(requestKey, outcome);
  }

  getInFlight<TRequest extends ReflexDecisionRequestShape>(
    requestKey: string,
  ): Promise<RunWindowsAppDecisionTurnResult<TRequest>> | undefined {
    return this.inFlightRequests.get(requestKey) as Promise<RunWindowsAppDecisionTurnResult<TRequest>> | undefined;
  }

  setInFlight<TRequest extends ReflexDecisionRequestShape>(
    requestKey: string,
    promise: Promise<RunWindowsAppDecisionTurnResult<TRequest>>,
  ): void {
    this.inFlightRequests.set(requestKey, promise as Promise<RunWindowsAppDecisionTurnResult<ReflexDecisionRequestShape>>);
    void promise.finally(() => {
      if (this.inFlightRequests.get(requestKey) === promise) {
        this.inFlightRequests.delete(requestKey);
      }
    });
  }

  runSerialized<T>(turnKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.turnQueues.get(turnKey) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.turnQueues.set(turnKey, tail);
    void tail.finally(() => {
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

function buildTurnKey(ownerId: string, sessionId: string, turnId: string): string {
  return `${ownerId.toLowerCase()}\0${sessionId}\0${turnId}`;
}

function buildRequestCoalesceKey(
  turnKey: string,
  channel: WindowsAppDecisionChannel,
  voiceMode: WindowsAppVoiceMode | undefined,
  rawTextHash: string,
): string {
  return `${turnKey}\0${channel}\0${voiceMode ?? 'chat'}\0${rawTextHash}`;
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
  });
}

function fromPlannerError(error: WindowsAppDecisionError): WindowsAppDecisionExecutionError {
  return makeTerminalError(error.code, error.reason, error.message, { dispatchState: 'not_sent' });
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
  'none',
  'windows_command_missing',
  'windows_command_ambiguous',
  'windows_command_unsupported',
]);
const BASE_NON_TARGET_CHOICE_KEYS = new Set<string>([
  'main_agent',
  ...BASE_PARTITION_SENTINEL_KEYS,
]);
const BASE_PARTITION_GROUP_KEY_PATTERN = /^group_([a-z0-9_]+)$/u;
const BASE_PARTITION_GROUP_LIST_PATTERN = /\((?:group_[a-z0-9_]+(?:,\s*(?:or\s+)?|\s+or\s+))*group_[a-z0-9_]+\)/gu;

function formatAdapterGroupList(keys: readonly string[]): string {
  if (keys.length === 0) return '';
  if (keys.length === 1) return keys[0]!;
  if (keys.length === 2) return `${keys[0]} or ${keys[1]}`;
  return `${keys.slice(0, -1).join(', ')}, or ${keys[keys.length - 1]}`;
}

function hasSurvivingBasePartition(
  questions: Readonly<Record<string, unknown>>,
  domain: string,
): boolean {
  const exactKey = `target_${domain}`;
  const numberedPrefix = `${exactKey}_`;
  for (const [key, value] of Object.entries(questions)) {
    if (!isPlainRecord(value) || value.type !== 'choice' || !isPlainRecord(value.criteria)) {
      continue;
    }
    if (key === exactKey) return true;
    if (key.startsWith(numberedPrefix) && /^\d+$/u.test(key.slice(numberedPrefix.length))) {
      return true;
    }
  }
  return false;
}

const BASE_NON_TARGET_QUESTION_KEYS = new Set<string>([
  'intent',
  'spoken_domain_start',
  'spoken_domain_end',
  'spoken_domain_separator',
  'contradicted_action',
]);

function rewriteAdapterPrunedGroupInstructions(
  instructions: string,
  survivingGroups: readonly string[],
): string {
  const listedGroups = instructions.includes('choose group_tools')
    ? survivingGroups.filter((group) => group !== 'group_tools')
    : survivingGroups;
  if (listedGroups.length === 0) {
    return instructions.replace(/\s*\((?:group_[a-z0-9_]+(?:,\s*(?:or\s+)?|\s+or\s+))*group_[a-z0-9_]+\)/gu, '');
  }
  return instructions.replace(BASE_PARTITION_GROUP_LIST_PATTERN, `(${formatAdapterGroupList(listedGroups)})`);
}

function collectBaseChoiceKeys(
  questions: Readonly<Record<string, unknown>>,
  baseQuestionKeys: ReadonlySet<string>,
): Set<string> {
  const keys = new Set<string>();
  for (const [questionKey, question] of Object.entries(questions)) {
    if (BASE_NON_TARGET_QUESTION_KEYS.has(questionKey) || !baseQuestionKeys.has(questionKey)) continue;
    if (!isPlainRecord(question) || question.type !== 'choice' || !isPlainRecord(question.criteria)) {
      continue;
    }
    for (const choiceKey of Object.keys(question.criteria)) {
      if (BASE_NON_TARGET_CHOICE_KEYS.has(choiceKey) || BASE_PARTITION_GROUP_KEY_PATTERN.test(choiceKey)) {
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
  if (removedChoices.size === 0) return baseRequest;
  const nextQuestions: Record<string, unknown> = { ...baseRequest.questions };
  let changed = false;
  for (const [questionKey, question] of Object.entries(baseRequest.questions)) {
    if (BASE_NON_TARGET_QUESTION_KEYS.has(questionKey)) continue;
    if (!isPlainRecord(question) || question.type !== 'choice' || !isPlainRecord(question.criteria)) {
      continue;
    }
    const filteredCriteria: Record<string, unknown> = {};
    let questionChanged = false;
    for (const [choice, description] of Object.entries(question.criteria)) {
      if (removedChoices.has(choice)) {
        questionChanged = true;
        continue;
      }
      filteredCriteria[choice] = description;
    }
    if (!questionChanged) continue;
    changed = true;
    const concreteRemainingCount = Object.keys(filteredCriteria).filter(
      (key) => !BASE_PARTITION_SENTINEL_KEYS.has(key),
    ).length;
    if (questionKey !== 'target' && concreteRemainingCount === 0) {
      delete nextQuestions[questionKey];
    } else {
      nextQuestions[questionKey] = {
        ...question,
        criteria: filteredCriteria,
      };
    }
  }
  const targetQuestion = nextQuestions.target;
  if (isPlainRecord(targetQuestion) && targetQuestion.type === 'choice' && isPlainRecord(targetQuestion.criteria)) {
    const survivingGroups: string[] = [];
    const prunedGroups: string[] = [];
    const nextTargetCriteria: Record<string, unknown> = {};
    for (const [choiceKey, description] of Object.entries(targetQuestion.criteria)) {
      const groupMatch = BASE_PARTITION_GROUP_KEY_PATTERN.exec(choiceKey);
      if (groupMatch) {
        const domain = groupMatch[1]!;
        if (hasSurvivingBasePartition(nextQuestions, domain)) {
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
      const targetInstructions = typeof targetQuestion.instructions === 'string'
        ? rewriteAdapterPrunedGroupInstructions(targetQuestion.instructions, survivingGroups)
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
    if (BASE_NON_TARGET_QUESTION_KEYS.has(key)) continue;
    if (baseQuestionKeys && !baseQuestionKeys.has(key)) continue;
    if (isPlainRecord(question) && question.type === 'choice' && isPlainRecord(question.criteria)) {
      for (const choiceKey of Object.keys(question.criteria)) {
        if (BASE_NON_TARGET_CHOICE_KEYS.has(choiceKey) || BASE_PARTITION_GROUP_KEY_PATTERN.test(choiceKey)) {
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
    if (typeof origin.tabId !== 'string' || origin.tabId.trim().length === 0 || origin.tabId !== origin.tabId.trim()) {
      return false;
    }
  } else if (
    origin.tabId !== undefined &&
    (typeof origin.tabId !== 'string' || origin.tabId.trim().length === 0 || origin.tabId !== origin.tabId.trim())
  ) {
    return false;
  }
  if (
    origin.grant !== undefined &&
    (typeof origin.grant !== 'string' || origin.grant.trim().length === 0 || origin.grant !== origin.grant.trim())
  ) {
    return false;
  }
  return true;
}

function resolveAuthenticatedOwnerOrigin(
  request: FastifyRequest,
  explicitOrigin: WindowsTurnOrigin | undefined,
):
  | { readonly ok: true; readonly origin: WindowsTurnOrigin }
  | { readonly ok: false; readonly reason: 'missing_origin' | 'invalid_origin' | 'unauthorized' } {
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
      );
    case 'timeout':
      return makeTerminalError(
        'unavailable',
        'decision_timeout',
        'The fast Decision classifier timed out, so nothing was changed.',
      );
    case 'invalid_answer':
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The fast Decision classifier returned a malformed answer, so nothing was changed.',
      );
    case 'billing':
    case 'auth':
    case 'network_error':
      return makeTerminalError(
        'unavailable',
        `decision_${failure.failure}`,
        'The fast Decision classifier is unavailable, so nothing was changed.',
      );
    default:
      return makeTerminalError(
        'unavailable',
        `decision_${failure.failure}`,
        'The fast Decision classifier failed, so nothing was changed.',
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
        ),
      };
    }
    return { ok: true, answers: nested };
  }
  return { ok: true, answers: responseOrFailure };
}

function buildDegradedDecisionRequest<TRequest extends ReflexDecisionRequestShape>(
  baseRequest: TRequest,
  channel: WindowsAppDecisionChannel,
  voiceMode: WindowsAppVoiceMode | undefined,
  rawText: string,
  degradedReason: string,
): TRequest {
  const questions: Record<string, unknown> = {};
  if (Object.hasOwn(baseRequest.questions, 'addressed')) {
    questions.addressed = baseRequest.questions.addressed;
  }
  if (channel === 'voice' && Object.hasOwn(baseRequest.questions, 'complete_command')) {
    questions.complete_command = baseRequest.questions.complete_command;
  }
  questions[DEGRADED_ROUTE_QUESTION_KEY] = {
    type: 'choice',
    criteria: { ...DEGRADED_ROUTE_CRITERIA },
  };
  const preservedText = typeof baseRequest.state.text === 'string' ? baseRequest.state.text : rawText;
  return {
    ...baseRequest,
    state: {
      text: preservedText,
      [WINDOWS_APP_DECISION_STATE_KEY]: {
        version: 2,
        channel,
        ...(voiceMode ? { voiceMode } : {}),
        degraded: true,
        reason: degradedReason,
      },
    },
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
  origin: WindowsTurnOrigin,
  sessionId: string,
  turnId: string,
  channel: WindowsAppDecisionChannel,
  voiceMode: WindowsAppVoiceMode | undefined,
  rawText: string,
  rawTextHash: string,
  degradedError: WindowsAppDecisionExecutionError,
): PreparedWindowsAppDecisionDegraded<TRequest> | PreparedWindowsAppDecisionError {
  const preservedText = typeof baseRequest.state.text === 'string' ? baseRequest.state.text : rawText;
  if (rawText.length > WINDOWS_OWNER_TEXT_MAX_CHARS || preservedText.length > WINDOWS_OWNER_TEXT_MAX_CHARS) {
    return {
      status: 'error',
      error: makeTerminalError(
        'unsupported',
        'input_exceeds_decision_bound',
        'That message exceeds the maximum length supported for a single Windows app Decision request, so nothing was changed.',
      ),
      metrics: baseMetrics,
    };
  }
  const degradedRequest = buildDegradedDecisionRequest(
    baseRequest,
    channel,
    voiceMode,
    rawText,
    degradedError.reason,
  );
  const metrics = measureDecisionRequest(degradedRequest, baseMetrics.baseBytes, 0);
  if (
    metrics.augmentedBytes > maxRequestBytes ||
    metrics.largestChoiceQuestionOptions > DECISION_CHOICE_MAX_OPTIONS
  ) {
    return {
      status: 'error',
      error: degradedError,
      metrics,
    };
  }
  return Object.freeze({
    status: 'degraded',
    origin,
    sessionId,
    turnId,
    channel,
    ...(voiceMode ? { voiceMode } : {}),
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
export function prepareWindowsAppDecisionRequest<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  baseRequest: TRequest,
  options: WindowsAppDecisionPreparationOptions<TRequest>,
): PreparedWindowsAppDecisionResult<TRequest> {
  const baseMetrics = measureDecisionRequest(baseRequest);
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES;
  if (!Number.isFinite(maxRequestBytes) || maxRequestBytes <= 0) {
    return {
      status: 'error',
      error: makeTerminalError('failed', 'invalid_request_limit', 'The Decision request size limit is invalid.'),
      metrics: baseMetrics,
    };
  }

  const channel: WindowsAppDecisionChannel = options.channel ?? 'chat';
  if (channel !== 'chat' && channel !== 'voice') {
    return {
      status: 'error',
      error: makeTerminalError('unsupported', 'invalid_channel', 'The Windows Decision channel is unsupported, so nothing was changed.'),
      metrics: baseMetrics,
    };
  }
  if (channel === 'voice') {
    if (options.voiceMode !== 'partial' && options.voiceMode !== 'final') {
      return {
        status: 'error',
        error: makeTerminalError(
          'unsupported',
          'missing_voice_mode',
          'Voice Windows turns must specify whether the transcript is partial or final, so nothing was changed.',
        ),
        metrics: baseMetrics,
      };
    }
  } else if (options.voiceMode !== undefined) {
    return {
      status: 'error',
      error: makeTerminalError(
        'unsupported',
        'invalid_voice_mode',
        'Chat Windows turns must not set a voice transcript mode, so nothing was changed.',
      ),
      metrics: baseMetrics,
    };
  }
  if (
    Object.hasOwn(options, 'commandTarget') &&
    options.commandTarget !== undefined &&
    options.commandTarget !== 'desktop'
  ) {
    return {
      status: 'error',
      error: makeTerminalError(
        'unsupported',
        'invalid_control_target',
        'The requested Windows command target is unsupported, so nothing was changed.',
      ),
      metrics: baseMetrics,
    };
  }
  let turnId: string;
  if (Object.hasOwn(options, 'turnId') && options.turnId !== undefined) {
    const trimmedTurnId = typeof options.turnId === 'string' ? options.turnId.trim() : '';
    if (!trimmedTurnId || trimmedTurnId.length > MAX_WINDOWS_APP_TURN_ID_LENGTH) {
      return {
        status: 'error',
        error: makeTerminalError(
          'failed',
          'invalid_turn_id',
          'The Windows turn identifier is invalid, so nothing was changed.',
        ),
        metrics: baseMetrics,
      };
    }
    turnId = trimmedTurnId;
  } else {
    turnId = randomUUID();
  }

  if (!options.text.trim()) {
    return { status: 'ineligible', reason: 'empty_text', request: baseRequest, metrics: baseMetrics };
  }

  const ownerOrigin = resolveAuthenticatedOwnerOrigin(request, options.origin);
  if (!ownerOrigin.ok) {
    return { status: 'ineligible', reason: ownerOrigin.reason, request: baseRequest, metrics: baseMetrics };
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
        ownerOrigin.origin,
        degradedSessionScope,
        turnId,
        channel,
        options.voiceMode,
        options.text,
        rawTextHash,
        brokerErr,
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
        ownerOrigin.origin,
        bound.value.sessionId,
        turnId,
        channel,
        options.voiceMode,
        options.text,
        rawTextHash,
        snapErr,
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
    throw error;
  }

  if (!augmentation.eligible) {
    if (augmentation.ineligibleReason === 'input_too_long') {
      return {
        status: 'error',
        error: makeTerminalError(
          'unsupported',
          'input_exceeds_decision_bound',
          'That message exceeds the maximum length supported for a single Windows app Decision request, so nothing was changed.',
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
        ownerOrigin.origin,
        bound.value.sessionId,
        turnId,
        channel,
        options.voiceMode,
        options.text,
        rawTextHash,
        invalidErr,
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
      typeof augmentation.selectionWindowViewId === 'string' && augmentation.selectionWindowViewId.length > 0
        ? augmentation.selectionWindowViewId
        : undefined;
    if (
      !boundSelection ||
      !boundSelection.viewId ||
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
  }

  const effectiveBaseQuestionKeys = new Set(Object.keys(effectiveBaseRequest.questions));
  const effectiveBaseChoiceKeysBefore = collectBaseChoiceKeys(
    effectiveBaseRequest.questions,
    effectiveBaseQuestionKeys,
  );

  let mergedRequest: TRequest;
  try {
    mergedRequest = augmentDecisionRequest(effectiveBaseRequest, augmentation);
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
  if (metrics.augmentedBytes > maxRequestBytes) {
    const sizeErr = makeTerminalError(
      'failed',
      'decision_request_too_large',
      'The combined Windows screen Decision request exceeded the configured size bound, so nothing was changed.',
    );
    return prepareDegradedDecisionResult(
      baseRequest,
      baseMetrics,
      maxRequestBytes,
      ownerOrigin.origin,
      bound.value.sessionId,
      turnId,
      channel,
      options.voiceMode,
      options.text,
      rawTextHash,
      sizeErr,
    );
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
  if (receipt.commandId !== brokerRequest.commandId) return false;
  if (receipt.ownerId !== binding.ownerId) return false;
  if (receipt.sessionId !== binding.sessionId) return false;
  if (receipt.operation !== 'control') return false;
  if (receipt.action !== brokerRequest.action) return false;
  if (receipt.ref !== brokerRequest.ref) return false;
  if (receipt.revision !== brokerRequest.revision) return false;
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
  if (receipt.sessionId !== binding.sessionId) return false;
  if (receipt.operation !== 'show-data') return false;
  if (receipt.topic !== resolverInput.topic) return false;
  if (resolverInput.topic === 'note') {
    return receipt.period === undefined && receipt.scope === undefined && receipt.filter === undefined;
  }
  if ((receipt.period ?? undefined) !== (resolverInput.period ?? undefined)) return false;
  const expectedScope = 'scope' in resolverInput ? resolverInput.scope : undefined;
  const expectedFilter = 'filter' in resolverInput ? resolverInput.filter : undefined;
  if ((receipt.scope ?? undefined) !== (expectedScope ?? undefined)) return false;
  if ((receipt.filter ?? undefined) !== (expectedFilter ?? undefined)) return false;
  return true;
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
    return makeTerminalError('refused', 'client_refused', error.message, {
      dispatchState: 'sent_refused',
    });
  }
  if (error instanceof WindowsV2DispatchError) {
    const code: WindowsAppDecisionErrorCode =
      error.dispatchReason === 'cancelled_before_send' || error.dispatchReason === 'cancelled_after_send'
        ? 'unavailable'
        : 'failed';
    return makeTerminalError(code, error.dispatchReason, error.message, {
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

function evaluateDegradedDecisionOutcome<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  prepared: PreparedWindowsAppDecisionDegraded<TRequest>,
  decisionResponseOrFailure: NativeDecisionResponseOrAnswers,
  signal: AbortSignal,
  options: WindowsAppDecisionExecuteOptions,
): WindowsAppDecisionTurnOutcome {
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
    return unwrapped.error;
  }
  const answers = unwrapped.answers;
  const thresholds = resolveThresholds(options.thresholds);

  if (Object.hasOwn(prepared.request.questions, 'addressed') || answers.addressed !== undefined) {
    if (!isValidNoulAnswer(answers.addressed)) {
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The fast Decision classifier returned an invalid addressed score, so nothing was changed.',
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

  if (prepared.channel === 'voice') {
    if (!isValidNoulAnswer(answers.complete_command)) {
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The Voice Decision response omitted a valid complete_command score, so nothing was changed.',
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

  const route = parseChoiceAnswer(answers[DEGRADED_ROUTE_QUESTION_KEY]);
  if (!route.ok || !Object.hasOwn(DEGRADED_ROUTE_CRITERIA, route.choice)) {
    return makeTerminalError(
      'failed',
      'decision_invalid_answer',
      'The degraded Windows Decision route answer was malformed, so nothing was changed.',
    );
  }
  if (!isCertainChoice(route, thresholds.choiceConfidence, thresholds.choiceMargin)) {
    return prepared.degradedError;
  }
  if (route.choice === 'noncommand') {
    return Object.freeze({
      kind: 'noncommand',
      reason: 'ordinary_conversation_while_degraded',
      dispatched: false,
      fallbackToPi: true,
    });
  }
  if (route.choice === 'analysis_only') {
    return Object.freeze({
      kind: 'pi_analysis',
      reason: 'analysis_beyond_app_data',
      dispatched: false,
      fallbackToPi: true,
    });
  }
  // App command while degraded -> stop explicitly with the underlying degraded error, zero PI fallback, zero second call.
  return prepared.degradedError;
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

  const unwrapped = unwrapNativeDecisionAnswersStrict(decisionResponseOrFailure);
  if (!unwrapped.ok) {
    return unwrapped.error;
  }
  const answers = unwrapped.answers;
  const thresholds = resolveThresholds(options.thresholds);

  // Explicit Voice completeness gate before trusting any matched command.
  if (prepared.channel === 'voice') {
    if (!isValidNoulAnswer(answers.complete_command)) {
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'Voice Windows turns require a valid complete_command score, so nothing was changed.',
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
    });
  }

  if (decoded.kind === 'pi_analysis') {
    return Object.freeze({
      kind: 'pi_analysis',
      reason: decoded.reason,
      ...(decoded.relatedTopic ? { relatedTopic: decoded.relatedTopic } : {}),
      dispatched: false,
      fallbackToPi: true,
    });
  }

  if (decoded.kind === 'error') {
    return fromPlannerError(decoded);
  }

  // Enforce af1044f43 Voice final contradiction rule on matched commands.
  if (
    prepared.channel === 'voice' &&
    prepared.voiceMode === 'final' &&
    (Object.hasOwn(prepared.request.questions, 'contradicted_action') || answers.contradicted_action !== undefined)
  ) {
    const contradicted = parseChoiceAnswer(answers.contradicted_action);
    if (!contradicted.ok) {
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The Voice final transcript returned an invalid contradicted_action answer, so nothing was changed.',
      );
    }
    if (contradicted.choice !== 'none') {
      if (isCertainChoice(contradicted, thresholds.choiceConfidence, thresholds.choiceMargin)) {
        return makeTerminalError(
          'refused',
          'contradicted_by_final_transcript',
          'The final Voice transcript contradicted the Windows command, so nothing was changed.',
          { contradictedAction: contradicted.choice },
        );
      }
      return makeTerminalError(
        'ambiguous',
        'contradicted_action_uncertain',
        'The final Voice transcript might have contradicted the Windows command, so nothing was changed.',
      );
    }
  }

  // Enforce base needs_confirmation rule on matched commands (no generic bypass).
  if (Object.hasOwn(prepared.request.questions, 'needs_confirmation') || answers.needs_confirmation !== undefined) {
    if (!isValidNoulAnswer(answers.needs_confirmation)) {
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The Decision response returned an invalid needs_confirmation score, so nothing was changed.',
      );
    }
    if (answers.needs_confirmation.noul >= thresholds.confirmation) {
      return makeTerminalError(
        'refused',
        'requires_confirmation',
        'That Windows command requires explicit confirmation before running, so nothing was changed.',
      );
    }
  }

  // Enforce af1044f43 whole_request rule on matched commands (compound requests must not silently execute only a fragment).
  // When Decision explicitly signaled `separatePiAnalysisRequested`, the caller executes the v2 command and hands
  // the remaining requested analysis to PI via fastPathNote rather than rejecting the turn as a partial fragment.
  if (Object.hasOwn(prepared.request.questions, 'whole_request') || answers.whole_request !== undefined) {
    if (!isValidNoulAnswer(answers.whole_request)) {
      return makeTerminalError(
        'failed',
        'decision_invalid_answer',
        'The Decision response returned an invalid whole_request score, so nothing was changed.',
      );
    }
    if (!decoded.separatePiAnalysisRequested && answers.whole_request.noul < thresholds.completeCommand) {
      return makeTerminalError(
        'unsupported',
        'partial_request',
        'Only part of the request matched a Windows command, so nothing was changed.',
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
      typeof boundSelection?.viewId === 'string' && boundSelection.viewId.length > 0
        ? boundSelection.viewId
        : undefined;
    const augmentationViewId =
      typeof prepared.augmentation.selectionWindowViewId === 'string' &&
      prepared.augmentation.selectionWindowViewId.length > 0
        ? prepared.augmentation.selectionWindowViewId
        : undefined;
    const plannedViewId =
      typeof decoded.selectionWindowViewId === 'string' && decoded.selectionWindowViewId.length > 0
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
      return makeTerminalError(
        'stale',
        'stale_selection',
        'The active Windows selection window changed since it was read, so nothing was changed.',
        { dispatchState: 'not_sent' },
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
    return makeTerminalError(mapBrokerErrorCode(liveSnapshot.code), liveSnapshot.code, liveSnapshot.reason);
  }

  // Re-validate plan via the shared planner validator against the fresh bound snapshot and live active clientId.
  const staleError = validateWindowsAppPlanAgainstSnapshot(decoded, liveSnapshot.value, {
    expectedClientId: prepared.binding.clientId,
    currentClientId: activeOrigin.clientId,
  });
  if (staleError) {
    return fromPlannerError(staleError);
  }

  // Enforce once-only dispatch per (owner, session, turnId) using a revision-independent action fingerprint
  // so rev-1 -> rev-2 retries or overlapping replays on the same turn never duplicate side effects, while
  // intentional identical commands on a NEW turnId are allowed.
  const turnActionFingerprint = computeWindowsAppTurnActionFingerprint(decoded);
  const turnLedger = options.turnLedger ?? defaultWindowsAppDecisionTurnLedger;
  const nowMs = (options.now?.() ?? new Date()).getTime();
  const turnKey = buildTurnKey(prepared.binding.ownerId, prepared.binding.sessionId, prepared.turnId);

  if (
    turnLedger.hasAttemptedAction(turnKey, turnActionFingerprint, nowMs) ||
    options.attemptedCommandFingerprints?.has(decoded.commandFingerprint) ||
    options.attemptedCommandFingerprints?.has(turnActionFingerprint)
  ) {
    return makeTerminalError(
      'refused',
      'duplicate_attempt',
      'That Windows app action was already attempted for this turn and will not be repeated.',
    );
  }

  turnLedger.recordAttemptedAction(turnKey, turnActionFingerprint, nowMs);
  options.attemptedCommandFingerprints?.add(decoded.commandFingerprint);
  options.attemptedCommandFingerprints?.add(turnActionFingerprint);

  if (decoded.kind === 'control') {
    const commandId = (options.createCommandId ?? randomUUID)();
    const validatedBrokerRequest = buildValidatedBrokerControlRequest(decoded.command, commandId);
    if (!validatedBrokerRequest.ok) {
      return validatedBrokerRequest.error;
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
        return makeTerminalError(
          'failed',
          'unconfirmed_receipt',
          'The originating Windows app did not confirm applying that control command.',
          { dispatchState: 'uncertain' },
        );
      }
      return Object.freeze({
        kind: 'control_applied',
        receipt,
        plan: decoded,
        commandFingerprint: decoded.commandFingerprint,
        turnActionFingerprint,
        ...(decoded.observedState ? { observedState: decoded.observedState } : {}),
        separatePiAnalysisRequested: decoded.separatePiAnalysisRequested,
        terminal: false,
        retryable: false,
        fallbackToPi: false,
        dispatched: true,
        dispatchState: 'applied',
      });
    } catch (error) {
      return mapDispatchExceptionToTerminalError(
        error,
        'broker_failed',
        'The Windows control command failed to execute.',
      );
    }
  }

  // decoded.kind === 'show-data'
  let bridged: BridgedShowDataResolverRequest;
  try {
    bridged = bridgeShowDataPlanToResolverRequest(decoded);
  } catch (error) {
    if (error instanceof WindowsShowDataError) {
      return makeTerminalError(mapShowDataErrorCode(error.code), error.code, error.message, {
        dispatchState: 'not_sent',
      });
    }
    return makeTerminalError(
      'failed',
      'invalid_show_data_plan',
      'The planned Windows show-data request could not be validated.',
      { dispatchState: 'not_sent' },
    );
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
      return makeTerminalError(
        'failed',
        'unconfirmed_receipt',
        'The originating Windows app did not confirm showing that data.',
        { dispatchState: 'uncertain' },
      );
    }
    return Object.freeze({
      kind: 'show_data_applied',
      receipt: result.receipt,
      answer: result.answer,
      intent: bridged.intent,
      mixedAnswerAndShow: bridged.mixedAnswerAndShow,
      plan: decoded,
      commandFingerprint: decoded.commandFingerprint,
      turnActionFingerprint,
      separatePiAnalysisRequested: decoded.separatePiAnalysisRequested,
      terminal: false,
      retryable: false,
      fallbackToPi: false,
      dispatched: true,
      dispatchState: 'applied',
    });
  } catch (error) {
    return mapDispatchExceptionToTerminalError(
      error,
      'show_data_failed',
      'The Windows show-data command failed to execute.',
    );
  }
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

  const prepared = prepareWindowsAppDecisionRequest(request, baseRequest, options);
  if (prepared.status === 'error') {
    return Object.freeze({ prepared, decisionCalls: 0, outcome: prepared.error });
  }

  if (prepared.status === 'ineligible') {
    // Still run the single base Decision call once when ineligible (e.g., v1 client), with zero v2 augmentation, zero data access, and zero v2 dispatch.
    const sent = await invokeSingleAttemptDecisionSender(sendDecisionRequest, prepared.request, signal);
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

  const turnLedger = options.turnLedger ?? defaultWindowsAppDecisionTurnLedger;
  const turnKey = buildTurnKey(prepared.origin.ownerId, prepared.sessionId, prepared.turnId);
  const coalesceKey = buildRequestCoalesceKey(
    turnKey,
    prepared.channel,
    prepared.voiceMode,
    prepared.rawTextHash,
  );

  const existingInFlight = turnLedger.getInFlight<TRequest>(coalesceKey);
  if (existingInFlight) {
    const shared = await existingInFlight;
    return Object.freeze({
      ...shared,
      decisionCalls: 0,
      coalesced: true,
    });
  }

  const nowMsBefore = (options.now?.() ?? new Date()).getTime();
  const priorOutcome = turnLedger.getAttemptedRequestOutcome(turnKey, coalesceKey, nowMsBefore);
  if (priorOutcome && priorOutcome.kind !== 'deferred_partial') {
    return Object.freeze({
      prepared,
      decisionCalls: 0,
      outcome: makeTerminalError(
        'refused',
        'duplicate_attempt',
        'That Windows app turn request was already attempted and will not be replayed.',
      ),
    });
  }

  const runCore = async (): Promise<RunWindowsAppDecisionTurnResult<TRequest>> => {
    const nowMsInner = (options.now?.() ?? new Date()).getTime();
    const priorInside = turnLedger.getAttemptedRequestOutcome(turnKey, coalesceKey, nowMsInner);
    if (priorInside && priorInside.kind !== 'deferred_partial') {
      return Object.freeze({
        prepared,
        decisionCalls: 0,
        outcome: makeTerminalError(
          'refused',
          'duplicate_attempt',
          'That Windows app turn request was already attempted and will not be replayed.',
        ),
      });
    }

    const sent = await invokeSingleAttemptDecisionSender(sendDecisionRequest, prepared.request, signal);
    if (!sent.ok) {
      if (sent.decisionCalls > 0) {
        const recordNowMs = (options.now?.() ?? new Date()).getTime();
        turnLedger.recordAttemptedRequestOutcome(turnKey, coalesceKey, sent.error, recordNowMs);
      }
      return Object.freeze({
        prepared,
        decisionCalls: sent.decisionCalls,
        ...(sent.response !== undefined ? { decisionResponse: sent.response } : {}),
        outcome: sent.error,
      });
    }

    const attempted = options.attemptedCommandFingerprints ?? new Set<string>();
    const outcome = await executeWindowsAppDecisionOutcome(request, prepared, sent.response, signal, {
      ...options,
      turnLedger,
      attemptedCommandFingerprints: attempted,
    });

    if (
      outcome.kind === 'control_applied' ||
      outcome.kind === 'show_data_applied' ||
      outcome.kind === 'error'
    ) {
      const recordNowMs = (options.now?.() ?? new Date()).getTime();
      turnLedger.recordAttemptedRequestOutcome(turnKey, coalesceKey, outcome, recordNowMs);
    }

    return Object.freeze({
      prepared,
      decisionCalls: sent.decisionCalls,
      decisionResponse: sent.response,
      outcome,
    });
  };

  const inFlight = turnLedger.runSerialized(turnKey, runCore);
  turnLedger.setInFlight(coalesceKey, inFlight);
  return await inFlight;
}
