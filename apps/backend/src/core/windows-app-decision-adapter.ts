import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isWorkspaceCommand } from '@jarvis/contracts';
import { isJevFailure, type JevFailure } from './jev.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import {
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
import { WindowsV2Refusal } from './workspace-commands.js';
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
 * Bounds combined base reflex + Windows v2 augmentation prompts so 40-control screens stay fast and never grow unbounded.
 */
export const DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES = 160 * 1024;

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

export interface WindowsAppDecisionPreparationOptions {
  readonly text: string;
  readonly channel?: WindowsAppDecisionChannel;
  readonly origin?: WindowsTurnOrigin;
  readonly expectedSessionId?: string;
  readonly maxSnapshotAgeMs?: number;
  readonly recentContext?: WindowsAppDecisionRecentContext;
  readonly commandTarget?: 'desktop';
  readonly maxRequestBytes?: number;
  /**
   * Optional base reflex target list (for example from `createReflexTargets` / `createWorkspaceReflexTargets`).
   * When provided for an eligible v2 turn, duplicate v1 `workspace_command` `operation: 'control'` choices
   * already covered by the bound v2 `controlContext` are stripped from the combined Decision request and
   * returned cleanly via `deduplicatedBaseTargets` so final routing never offers duplicate targets for the same v2 control.
   */
  readonly baseTargets?: readonly WindowsAppBaseReflexTarget[];
}

export type WindowsAppDecisionIneligibleReason =
  | 'missing_origin'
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
  readonly dispatched: boolean;
  readonly outcomeUnknown?: true;
}

export interface PreparedWindowsAppDecisionEligible<TRequest extends ReflexDecisionRequestShape> {
  readonly status: 'eligible';
  readonly origin: WindowsTurnOrigin;
  readonly binding: WindowsControlV2Binding;
  readonly augmentation: WindowsAppDecisionEligibleAugmentation;
  readonly request: TRequest;
  readonly metrics: WindowsAppDecisionRequestMetrics;
  /** Present when `options.baseTargets` was supplied: base reflex targets with duplicate v1 v2-control entries removed. */
  readonly deduplicatedBaseTargets?: readonly WindowsAppBaseReflexTarget[];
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
  | PreparedWindowsAppDecisionIneligible<TRequest>
  | PreparedWindowsAppDecisionError;

export interface BridgedShowDataResolverRequest {
  readonly resolverInput: WindowsDataRequest;
  readonly intent: 'view' | 'data';
  readonly mixedAnswerAndShow: boolean;
  readonly target?: 'desktop';
}

export type NativeDecisionResponseOrAnswers =
  | { readonly answers: Readonly<Record<string, unknown>> }
  | Readonly<Record<string, unknown>>
  | JevFailure
  | null
  | undefined;

export interface WindowsAppDecisionExecuteOptions {
  /** Actual owner IANA time zone (for example `Europe/Copenhagen`). Required for DST-accurate show-data day ranges. */
  readonly timeZone: string;
  readonly thresholds?: WindowsAppDecisionThresholds;
  readonly maxSnapshotAgeMs?: number;
  /** Optional mutable set tracking command fingerprints already attempted in this turn (enforces once-only dispatch). */
  readonly attemptedCommandFingerprints?: Set<string>;
  readonly now?: () => Date;
  readonly createCommandId?: () => string;
}

export type WindowsAppDecisionTurnOutcome =
  | {
    readonly kind: 'control_applied';
    readonly receipt: WindowsControlV2Receipt;
    readonly plan: WindowsAppControlPlanOutcome;
    readonly commandFingerprint: string;
    readonly observedState?: { readonly checked: boolean; readonly alreadyInRequestedState: boolean };
    readonly separatePiAnalysisRequested: boolean;
    readonly terminal: false;
    readonly retryable: false;
    readonly fallbackToPi: false;
    readonly dispatched: true;
  }
  | {
    readonly kind: 'show_data_applied';
    readonly receipt: WindowsShowDataV2Receipt;
    readonly answer: string;
    readonly mode: 'show' | 'query';
    readonly intent: 'view' | 'data';
    readonly mixedAnswerAndShow: boolean;
    readonly plan: WindowsAppShowDataPlanOutcome;
    readonly commandFingerprint: string;
    readonly separatePiAnalysisRequested: boolean;
    readonly terminal: false;
    readonly retryable: false;
    readonly fallbackToPi: false;
    readonly dispatched: true;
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
) => Promise<NativeDecisionResponseOrAnswers>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeTerminalError(
  code: WindowsAppDecisionErrorCode,
  reason: string,
  message: string,
  options?: { readonly dispatched?: boolean; readonly outcomeUnknown?: true },
): WindowsAppDecisionExecutionError {
  return Object.freeze({
    kind: 'error',
    code,
    reason,
    message,
    terminal: true,
    retryable: false,
    fallbackToPi: false,
    dispatched: options?.dispatched ?? false,
    ...(options?.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
  });
}

function fromPlannerError(error: WindowsAppDecisionError): WindowsAppDecisionExecutionError {
  return makeTerminalError(error.code, error.reason, error.message, { dispatched: false });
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
 * Strips duplicate v1 `workspace_command` `operation: 'control'` reflex targets whose `(ref, action)` is
 * already represented by the bound v2 `controlContext`, while preserving all non-control workspace targets
 * (window management, layout, context panel, page/settings navigation) and non-workspace targets.
 */
export function stripDuplicateV1ControlTargets<TTarget extends WindowsAppBaseReflexTarget>(
  targets: readonly TTarget[],
  controlContext: WorkspaceControlContextV2,
): {
  readonly targets: readonly TTarget[];
  readonly removedChoices: ReadonlySet<string>;
  readonly removedCount: number;
} {
  const covered = new Set<string>();
  for (const entry of [...controlContext.targets, ...controlContext.recent]) {
    for (const action of entry.actions) {
      if (action === 'open' || action === 'select' || action === 'resume') {
        covered.add(`${entry.ref}\0${action}`);
      }
    }
  }

  const kept: TTarget[] = [];
  const removedChoices = new Set<string>();
  for (const target of targets) {
    const args = target.arguments;
    const isDuplicateV1Control =
      target.tool.name === 'workspace_command' &&
      args.operation === 'control' &&
      typeof args.ref === 'string' &&
      typeof args.action === 'string' &&
      (args.revision === undefined || args.revision === controlContext.revision) &&
      covered.has(`${args.ref}\0${args.action}`);
    if (isDuplicateV1Control) {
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

function removeChoicesFromBaseDecisionRequest<TRequest extends ReflexDecisionRequestShape>(
  baseRequest: TRequest,
  removedChoices: ReadonlySet<string>,
): TRequest {
  if (removedChoices.size === 0) return baseRequest;
  const targetQuestion = baseRequest.questions.target;
  if (!isPlainRecord(targetQuestion) || targetQuestion.type !== 'choice' || !isPlainRecord(targetQuestion.criteria)) {
    return baseRequest;
  }
  const filteredCriteria: Record<string, unknown> = {};
  let changed = false;
  for (const [choice, description] of Object.entries(targetQuestion.criteria)) {
    if (removedChoices.has(choice)) {
      changed = true;
      continue;
    }
    filteredCriteria[choice] = description;
  }
  if (!changed) return baseRequest;
  return {
    ...baseRequest,
    questions: {
      ...baseRequest.questions,
      target: {
        ...targetQuestion,
        criteria: filteredCriteria,
      },
    },
  };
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

function resolveAuthenticatedOwnerOrigin(
  request: FastifyRequest,
  explicitOrigin: WindowsTurnOrigin | undefined,
): { readonly ok: true; readonly origin: WindowsTurnOrigin } | { readonly ok: false; readonly reason: 'missing_origin' | 'unauthorized' } {
  const activeOrigin = windowsTurn.getStore();
  const origin = explicitOrigin ?? activeOrigin;
  if (!origin) return { ok: false, reason: 'missing_origin' };
  if (
    activeOrigin &&
    (activeOrigin.ownerId !== origin.ownerId ||
      activeOrigin.clientId !== origin.clientId ||
      activeOrigin.surface !== origin.surface)
  ) {
    return { ok: false, reason: 'unauthorized' };
  }
  if (!hasAuthenticatedOwnerPrincipal(request, origin)) {
    return { ok: false, reason: 'unauthorized' };
  }
  return { ok: true, origin };
}

/**
 * Explicitly bridges planner `mode` (`'show' | 'query'`) to resolver `intent` (`'view' | 'data'`),
 * preserving mixed answer+show turns (factual query, base Decision `intent: 'question'`, or
 * `separatePiAnalysisRequested: true`) so authoritative data is fetched rather than downgraded to a view-only string.
 */
export function bridgeWindowsShowDataModeToIntent(
  mode: 'show' | 'query',
  options?: {
    readonly baseIntent?: 'action' | 'question' | 'other';
    readonly separatePiAnalysisRequested?: boolean;
  },
): { readonly intent: 'view' | 'data'; readonly mixedAnswerAndShow: boolean } {
  if (mode === 'query') {
    return Object.freeze({ intent: 'data', mixedAnswerAndShow: true });
  }
  if (options?.baseIntent === 'question' || options?.separatePiAnalysisRequested === true) {
    return Object.freeze({ intent: 'data', mixedAnswerAndShow: true });
  }
  return Object.freeze({ intent: 'view', mixedAnswerAndShow: false });
}

/**
 * Validates and bridges a planner `WindowsAppShowDataPlanOutcome` into a resolver `WindowsDataRequest`.
 *
 * Accepts BOTH:
 * 1. Direct `WindowsDataRequest` emitted by the corrected planner (`intent: 'data' | 'view'`, no `operation`/`target` wrappers).
 * 2. Pre-fix wrapped planner shape (`plan.mode` + `operation: 'show-data'` and optional `target: 'desktop'`), stripping ONLY
 *    those validated structural wrappers while forwarding all other keys verbatim into `validateWindowsDataRequest`.
 *
 * Model-supplied `notePath`, `availability`, and `timeZone` are always refused before handing off to the resolver validator.
 */
export function bridgeShowDataPlanToResolverRequest(
  plan: WindowsAppShowDataPlanOutcome,
  options?: {
    readonly baseIntent?: 'action' | 'question' | 'other';
  },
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

  const hasDirectIntent = Object.hasOwn(raw, 'intent');
  if (hasDirectIntent) {
    // Corrected planner emits WindowsDataRequest directly without operation/target wrappers.
    if (Object.hasOwn(raw, 'operation') || Object.hasOwn(raw, 'target')) {
      throw new WindowsShowDataError(
        'invalid_request',
        'Direct show-data requests must not carry operation or target wrappers, so nothing was shown.',
      );
    }
    if (raw.intent !== 'data' && raw.intent !== 'view') {
      throw new WindowsShowDataError(
        'invalid_request',
        'Planned show-data intent must be data or view, so nothing was shown.',
      );
    }
    const mixedAnswerAndShow =
      raw.intent === 'data' ||
      options?.baseIntent === 'question' ||
      plan.separatePiAnalysisRequested === true;
    const effectiveIntent: 'view' | 'data' = mixedAnswerAndShow ? 'data' : 'view';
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

  let validatedTarget: 'desktop' | undefined;
  if (Object.hasOwn(raw, 'operation') && raw.operation !== 'show-data') {
    throw new WindowsShowDataError(
      'invalid_request',
      'Planned show-data wrapper operation is invalid, so nothing was shown.',
    );
  }
  if (Object.hasOwn(raw, 'target') && raw.target !== undefined) {
    if (raw.target !== 'desktop') {
      throw new WindowsShowDataError(
        'invalid_request',
        'Planned show-data wrapper target is unsupported, so nothing was shown.',
      );
    }
    validatedTarget = 'desktop';
  }

  const { intent, mixedAnswerAndShow } = bridgeWindowsShowDataModeToIntent(plan.mode, {
    ...(options?.baseIntent !== undefined ? { baseIntent: options.baseIntent } : {}),
    separatePiAnalysisRequested: plan.separatePiAnalysisRequested,
  });

  // Strip ONLY validated structural wrappers (`operation`, `target`); copy every other property verbatim so
  // `validateWindowsDataRequest` rejects any unexpected/unsupported modifier instead of silently dropping it.
  const forwarded: Record<string, unknown> = { intent };
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'operation' || key === 'target') continue;
    forwarded[key] = value;
  }

  const resolverInput = preserveGenericViewPeriodOmission(
    raw as { readonly period?: unknown },
    validateWindowsDataRequest(forwarded),
  );
  return Object.freeze({
    resolverInput,
    intent,
    mixedAnswerAndShow,
    ...(validatedTarget ? { target: validatedTarget } : {}),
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

function unwrapNativeDecisionAnswers(
  responseOrFailure: NativeDecisionResponseOrAnswers,
): Readonly<Record<string, unknown>> | JevFailure | null | undefined {
  if (responseOrFailure === null || responseOrFailure === undefined || isJevFailure(responseOrFailure)) {
    return responseOrFailure;
  }
  if (!isPlainRecord(responseOrFailure)) return undefined;
  if (Object.hasOwn(responseOrFailure, 'answers')) {
    const nested = responseOrFailure.answers;
    return isPlainRecord(nested) ? nested : undefined;
  }
  return responseOrFailure;
}

function extractBaseDecisionIntent(
  answers: Readonly<Record<string, unknown>> | JevFailure | null | undefined,
): 'action' | 'question' | 'other' | undefined {
  if (!answers || isJevFailure(answers) || !isPlainRecord(answers)) return undefined;
  const intentAnswer = answers.intent;
  if (!isPlainRecord(intentAnswer) || intentAnswer.type !== 'choice') return undefined;
  if (intentAnswer.choice === 'action' || intentAnswer.choice === 'question' || intentAnswer.choice === 'other') {
    return intentAnswer.choice;
  }
  return undefined;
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
  options: WindowsAppDecisionPreparationOptions,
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

  const trimmedText = options.text.trim();
  if (!trimmedText) {
    return { status: 'ineligible', reason: 'empty_text', request: baseRequest, metrics: baseMetrics };
  }

  const ownerOrigin = resolveAuthenticatedOwnerOrigin(request, options.origin);
  if (!ownerOrigin.ok) {
    return { status: 'ineligible', reason: ownerOrigin.reason, request: baseRequest, metrics: baseMetrics };
  }

  const broker = request.server.workspaceCommands;
  if (!broker) {
    return { status: 'ineligible', reason: 'broker_unavailable', request: baseRequest, metrics: baseMetrics };
  }

  const bound = broker.bindWindowsControlV2(ownerOrigin.origin, {
    ...(options.expectedSessionId !== undefined ? { expectedSessionId: options.expectedSessionId } : {}),
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
  });
  if (!bound.ok) {
    if (bound.code === 'v1_client' || bound.code === 'missing_snapshot' || bound.code === 'missing_origin' || bound.code === 'non_windows_client') {
      return { status: 'ineligible', reason: bound.code, request: baseRequest, metrics: baseMetrics };
    }
    return {
      status: 'error',
      error: makeTerminalError(mapBrokerErrorCode(bound.code), bound.code, bound.reason),
      metrics: baseMetrics,
    };
  }

  const liveSnapshot = broker.readBoundWindowsControlV2Snapshot(
    bound.value,
    options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : undefined,
  );
  if (!liveSnapshot.ok) {
    return {
      status: 'error',
      error: makeTerminalError(mapBrokerErrorCode(liveSnapshot.code), liveSnapshot.code, liveSnapshot.reason),
      metrics: baseMetrics,
    };
  }

  const channel: WindowsAppDecisionChannel = options.channel ?? 'chat';
  const augmentation = buildWindowsAppDecisionAugmentation({
    text: trimmedText,
    snapshot: liveSnapshot.value,
    channel,
    clientId: bound.value.clientId,
    ...(options.recentContext ? { recentContext: options.recentContext } : {}),
    ...(options.commandTarget ? { commandTarget: options.commandTarget } : {}),
  });

  if (!augmentation.eligible) {
    if (augmentation.ineligibleReason === 'invalid_v2_context') {
      return {
        status: 'error',
        error: makeTerminalError(
          'unavailable',
          'invalid_control_context',
          'The originating Windows screen reported an invalid version 2 control context, so nothing was changed.',
        ),
        metrics: baseMetrics,
      };
    }
    const reason: WindowsAppDecisionIneligibleReason =
      augmentation.ineligibleReason === 'v1_context'
        ? 'v1_client'
        : augmentation.ineligibleReason === 'empty_input'
          ? 'empty_text'
          : 'missing_snapshot';
    return { status: 'ineligible', reason, request: baseRequest, metrics: baseMetrics };
  }

  let deduplicatedBaseTargets: readonly WindowsAppBaseReflexTarget[] | undefined;
  let deduplicatedCount = 0;
  let effectiveBaseRequest = baseRequest;
  if (options.baseTargets) {
    const stripped = stripDuplicateV1ControlTargets(options.baseTargets, bound.value.controlContext);
    deduplicatedBaseTargets = stripped.targets;
    deduplicatedCount = stripped.removedCount;
    effectiveBaseRequest = removeChoicesFromBaseDecisionRequest(baseRequest, stripped.removedChoices);
  }

  let mergedRequest: TRequest;
  try {
    mergedRequest = augmentDecisionRequest(effectiveBaseRequest, augmentation);
  } catch {
    return {
      status: 'error',
      error: makeTerminalError(
        'failed',
        'decision_request_collision',
        'The Windows app Decision augmentation collided with the base Decision request.',
      ),
      metrics: baseMetrics,
    };
  }

  const metrics = measureDecisionRequest(mergedRequest, baseMetrics.baseBytes, deduplicatedCount);
  if (metrics.augmentedBytes > maxRequestBytes) {
    return {
      status: 'error',
      error: makeTerminalError(
        'failed',
        'decision_request_too_large',
        'The combined Windows screen Decision request exceeded the configured size bound, so nothing was changed.',
      ),
      metrics,
    };
  }

  return Object.freeze({
    status: 'eligible',
    origin: ownerOrigin.origin,
    binding: bound.value,
    augmentation,
    request: mergedRequest,
    metrics,
    ...(deduplicatedBaseTargets !== undefined ? { deduplicatedBaseTargets } : {}),
  });
}

function didReplaceUseSnapshotSelection(
  decoded: WindowsAppControlPlanOutcome,
  answers: Readonly<Record<string, unknown>> | JevFailure | null | undefined,
): boolean {
  if (decoded.command.action !== 'replace') return false;
  const decodedRecord = decoded as unknown as Record<string, unknown>;
  if (decodedRecord.matchSource === 'snapshot_selection') return true;
  if (answers && !isJevFailure(answers) && isPlainRecord(answers)) {
    const matchSourceAnswer = answers.win_app_match_source;
    if (isPlainRecord(matchSourceAnswer) && matchSourceAnswer.choice === 'snapshot_selection') {
      return true;
    }
  }
  return false;
}

/**
 * Decodes the single native Decision response, re-validates the resulting plan against the live bound
 * originating Windows v2 snapshot/session/revision, and dispatches once (control via broker or show-data
 * via the server-only show-data adapter). All matched-command failures return terminal errors with zero PI retries.
 */
export async function executeWindowsAppDecisionOutcome<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  prepared: PreparedWindowsAppDecisionEligible<TRequest>,
  decisionResponseOrFailure: NativeDecisionResponseOrAnswers,
  signal: AbortSignal,
  options: WindowsAppDecisionExecuteOptions,
): Promise<WindowsAppDecisionTurnOutcome> {
  if (signal.aborted) {
    return makeTerminalError('unavailable', 'cancelled', 'The Windows command was cancelled before execution.');
  }

  const broker = request.server.workspaceCommands;
  if (!broker) {
    return makeTerminalError('unavailable', 'broker_unavailable', 'The workspace command broker is unavailable, so nothing was changed.');
  }

  const answers = unwrapNativeDecisionAnswers(decisionResponseOrFailure);
  const baseIntent = extractBaseDecisionIntent(answers);

  const decoded = decodeWindowsAppDecision(prepared.augmentation, answers, {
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

  // Re-verify active Windows turn origin and authenticated owner principal immediately before any side effect or async lookup.
  const activeOrigin = windowsTurn.getStore();
  if (!activeOrigin) {
    return makeTerminalError(
      'unavailable',
      'missing_origin',
      'Only an active authenticated Windows turn can execute version 2 workspace commands.',
    );
  }
  if (
    activeOrigin.ownerId !== prepared.binding.ownerId ||
    activeOrigin.clientId !== prepared.binding.clientId ||
    activeOrigin.surface !== prepared.binding.originSurface
  ) {
    return makeTerminalError(
      'stale',
      'origin_disconnected',
      'The originating Windows turn is no longer active, so nothing was changed.',
    );
  }
  if (!hasAuthenticatedOwnerPrincipal(request, activeOrigin)) {
    return makeTerminalError(
      'refused',
      'unauthorized',
      'Only an authenticated owner Chat or Voice turn can execute version 2 workspace commands, so nothing was changed.',
    );
  }

  // Re-read the EXACT originating bound SSE session's live v2 snapshot before any data lookup or dispatch.
  const liveSnapshot = broker.readBoundWindowsControlV2Snapshot(
    prepared.binding,
    options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : undefined,
  );
  if (!liveSnapshot.ok) {
    return makeTerminalError(mapBrokerErrorCode(liveSnapshot.code), liveSnapshot.code, liveSnapshot.reason);
  }

  // Re-validate plan via the shared planner validator against the fresh bound snapshot and originating clientId.
  const staleError = validateWindowsAppPlanAgainstSnapshot(decoded, liveSnapshot.value, {
    expectedClientId: prepared.binding.clientId,
    currentClientId: prepared.binding.clientId,
  });
  if (staleError) {
    return fromPlannerError(staleError);
  }

  // Enforce once-only dispatch per command fingerprint before any side effect or async lookup.
  if (options.attemptedCommandFingerprints?.has(decoded.commandFingerprint)) {
    return makeTerminalError(
      'refused',
      'duplicate_attempt',
      'That Windows app action was already attempted for this request and will not be repeated.',
    );
  }
  options.attemptedCommandFingerprints?.add(decoded.commandFingerprint);

  if (decoded.kind === 'control') {
    const commandId = (options.createCommandId ?? randomUUID)();
    const validatedBrokerRequest = buildValidatedBrokerControlRequest(decoded.command, commandId);
    if (!validatedBrokerRequest.ok) {
      return validatedBrokerRequest.error;
    }

    const brokerRequest: WindowsControlV2Request =
      validatedBrokerRequest.request.action === 'replace' && didReplaceUseSnapshotSelection(decoded, answers)
        ? {
          ...validatedBrokerRequest.request,
          expectedSelection: validatedBrokerRequest.request.match,
          ...(prepared.binding.snapshotSelection?.viewId !== undefined
            ? { expectedSelectionViewId: prepared.binding.snapshotSelection.viewId }
            : {}),
        }
        : validatedBrokerRequest.request;

    try {
      const receipt = await broker.dispatchWindowsControlV2(
        prepared.binding,
        brokerRequest,
        signal,
        options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : undefined,
      );
      if (!receipt.applied || receipt.sessionId !== prepared.binding.sessionId || receipt.commandId !== commandId) {
        return makeTerminalError(
          'failed',
          'unconfirmed_receipt',
          'The originating Windows app did not confirm applying that control command.',
          { dispatched: true },
        );
      }
      return Object.freeze({
        kind: 'control_applied',
        receipt,
        plan: decoded,
        commandFingerprint: decoded.commandFingerprint,
        ...(decoded.observedState ? { observedState: decoded.observedState } : {}),
        separatePiAnalysisRequested: decoded.separatePiAnalysisRequested,
        terminal: false,
        retryable: false,
        fallbackToPi: false,
        dispatched: true,
      });
    } catch (error) {
      if (error instanceof WindowsV2Refusal) {
        return makeTerminalError(mapBrokerErrorCode(error.v2Code), error.v2Code, error.message, { dispatched: false });
      }
      if (error instanceof ToolRefusal) {
        return makeTerminalError('refused', 'broker_refused', error.message, { dispatched: false });
      }
      if (error instanceof ToolFailure) {
        return makeTerminalError('failed', 'broker_failed', error.message, {
          dispatched: true,
          ...(error.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
        });
      }
      return makeTerminalError('failed', 'broker_failed', 'The Windows control command failed to execute.', { dispatched: true });
    }
  }

  // decoded.kind === 'show-data'
  let bridged: BridgedShowDataResolverRequest;
  try {
    bridged = bridgeShowDataPlanToResolverRequest(decoded, {
      ...(baseIntent !== undefined ? { baseIntent } : {}),
    });
  } catch (error) {
    if (error instanceof WindowsShowDataError) {
      return makeTerminalError(mapShowDataErrorCode(error.code), error.code, error.message, { dispatched: false });
    }
    return makeTerminalError('failed', 'invalid_show_data_plan', 'The planned Windows show-data request could not be validated.', {
      dispatched: false,
    });
  }

  try {
    const result = await resolveAndDispatchWindowsShowData(request, bridged.resolverInput, signal, {
      timeZone: options.timeZone,
      origin: prepared.origin,
      expectedSessionId: prepared.binding.sessionId,
      expectedRevision: prepared.binding.revision,
      ...(bridged.target ? { target: bridged.target } : {}),
      ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.createCommandId ? { createCommandId: options.createCommandId } : {}),
    });
    if (!result.receipt.applied || result.receipt.sessionId !== prepared.binding.sessionId) {
      return makeTerminalError(
        'failed',
        'unconfirmed_receipt',
        'The originating Windows app did not confirm showing that data.',
        { dispatched: true },
      );
    }
    return Object.freeze({
      kind: 'show_data_applied',
      receipt: result.receipt,
      answer: result.answer,
      mode: decoded.mode,
      intent: bridged.intent,
      mixedAnswerAndShow: bridged.mixedAnswerAndShow,
      plan: decoded,
      commandFingerprint: decoded.commandFingerprint,
      separatePiAnalysisRequested: decoded.separatePiAnalysisRequested,
      terminal: false,
      retryable: false,
      fallbackToPi: false,
      dispatched: true,
    });
  } catch (error) {
    if (error instanceof WindowsV2Refusal) {
      return makeTerminalError(mapBrokerErrorCode(error.v2Code), error.v2Code, error.message, { dispatched: false });
    }
    if (error instanceof WindowsShowDataError) {
      return makeTerminalError(mapShowDataErrorCode(error.code), error.code, error.message, { dispatched: false });
    }
    if (error instanceof ToolRefusal) {
      return makeTerminalError('refused', 'broker_refused', error.message, { dispatched: false });
    }
    if (error instanceof ToolFailure) {
      return makeTerminalError('failed', 'broker_failed', error.message, {
        dispatched: true,
        ...(error.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
      });
    }
    return makeTerminalError('failed', 'show_data_failed', 'The Windows show-data command failed to execute.', { dispatched: true });
  }
}

export interface RunWindowsAppDecisionTurnResult<TRequest extends ReflexDecisionRequestShape> {
  readonly prepared: PreparedWindowsAppDecisionResult<TRequest>;
  readonly decisionCalls: number;
  readonly decisionResponse?: NativeDecisionResponseOrAnswers;
  readonly outcome: WindowsAppDecisionTurnOutcome;
}

/**
 * End-to-end single-call Decision turn orchestrator for Windows v2 app commands.
 * Guarantees at most ONE Decision provider call (zero second model call) and once-only dispatch.
 */
export async function runWindowsAppDecisionTurn<TRequest extends ReflexDecisionRequestShape>(
  request: FastifyRequest,
  baseRequest: TRequest,
  sendDecisionRequest: DecisionRequestSender<TRequest>,
  signal: AbortSignal,
  options: WindowsAppDecisionPreparationOptions & WindowsAppDecisionExecuteOptions,
): Promise<RunWindowsAppDecisionTurnResult<TRequest>> {
  const prepared = prepareWindowsAppDecisionRequest(request, baseRequest, options);
  if (prepared.status === 'error') {
    return Object.freeze({ prepared, decisionCalls: 0, outcome: prepared.error });
  }

  if (prepared.status === 'ineligible') {
    // Still run the single base Decision call once when ineligible (e.g., v1 client), with zero v2 augmentation, zero data access, and zero v2 dispatch.
    const decisionResponse = await sendDecisionRequest(prepared.request, signal);
    return Object.freeze({
      prepared,
      decisionCalls: 1,
      decisionResponse,
      outcome: Object.freeze({
        kind: 'noncommand',
        reason: prepared.reason,
        dispatched: false,
        fallbackToPi: true,
      }),
    });
  }

  const attempted = options.attemptedCommandFingerprints ?? new Set<string>();
  const decisionResponse = await sendDecisionRequest(prepared.request, signal);
  const outcome = await executeWindowsAppDecisionOutcome(request, prepared, decisionResponse, signal, {
    ...options,
    attemptedCommandFingerprints: attempted,
  });

  return Object.freeze({
    prepared,
    decisionCalls: 1,
    decisionResponse,
    outcome,
  });
}
