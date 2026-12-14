import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { workspaceSettingsSections, type JarvisToolCallStatus, type WorkspaceSnapshot } from '@jarvis/contracts';
import { confirmToolCall, unexpectedToolFailure, type ToolCallOutcome } from './tool-calls.js';
import { declaredEffectOf, effectOf, ToolFailure, ToolRefusal, type RegisteredTool } from './tool-registry.js';
import { isWorkspaceFastPathOperation, maxWindowsScreenControls } from './workspace-commands.js';
import { quotedTitle } from './workspace-context.js';
import { runFastPathToolCall } from './tool-origin.js';
import { startWorkPresentation } from './work-presentation.js';
import { isOpenedUnverifiedBrowserResult } from './browser-agent.js';
import { namesTrustedWebDestination, webOpenRequest, type WebDestination } from './web-destinations.js';
import {
  isJevFailure,
  jevChoiceConfidenceThreshold,
  jevFailureFromStatus,
  reflexAddressedThreshold,
  reflexCompleteCommandThreshold,
  reflexConfirmationThreshold,
  type JevFailure,
} from './jev.js';
import type { DecisionProviderId, DecisionTarget, DecisionTargetResolver } from './decision-provider.js';
import { withConfirmationTurn } from './owner-interactions.js';
import { sharedVoiceTab, windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';

const requestTimeoutMs = 1_200;
const maxResponseBytes = 256 * 1024;
export interface ReflexTarget {
  readonly choice: string;
  readonly tool: RegisteredTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly description?: string;
  /**
   * Set on a target that answers the whole message by itself (opening one web destination): after it ran, the fast path
   * ends the turn with this reply, written from the receipt, instead of starting PI. Undefined for an outcome PI must
   * explain (a refusal).
   */
  readonly turnReply?: (outcome: ToolCallOutcome, result: unknown) => string | undefined;
  /** What a turn-ending target does, in words Decision can judge the whole message against (see `whole_request`). */
  readonly turnScope?: string;
}

export interface ReflexClassification {
  readonly addressed: boolean;
  readonly intent: 'action' | 'question' | 'other';
  readonly confidence: number;
  readonly needsConfirmation: boolean;
  readonly completeCommand?: boolean;
  readonly contradictedAction?: string | null;
  /** Decision's view that the chosen target alone does everything the message asks; asked only for turn-ending targets. */
  readonly wholeRequest?: boolean;
  readonly target: ReflexTarget | null;
  /** Which decision provider answered (for comparing providers in the logs). */
  readonly provider?: DecisionProviderId;
}

export interface ReflexContext {
  readonly executed: readonly string[];
  readonly executedActions?: readonly { readonly id: string; readonly summary: string }[];
  readonly partial?: boolean;
  readonly final?: boolean;
}

export interface ReflexClassifier {
  classify(
    text: string,
    targets: readonly ReflexTarget[],
    signal: AbortSignal,
    context?: ReflexContext,
  ): Promise<ReflexClassification | JevFailure | null>;
}

export interface ReflexActionResult {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly result: unknown;
  readonly outcome: ToolCallOutcome;
  readonly note: string;
  /** The finished reply for Dan when this action ends the turn without PI (see ReflexTarget.turnReply). */
  readonly reply?: string;
}

export interface ReflexActionReplay {
  readonly tool: string;
  readonly result: unknown;
  readonly outcome: ToolCallOutcome;
  readonly note: string;
}

interface StoredChatReflexReplay extends ReflexActionReplay {
  readonly argumentsFingerprint: string;
}

interface ChatReflexFlight {
  readonly result: Promise<StoredChatReflexReplay | null>;
  readonly resolve: (result: StoredChatReflexReplay | null) => void;
  readonly timer: NodeJS.Timeout;
  settled: boolean;
}

const chatReflexFlights = new Map<string, ChatReflexFlight>();
const chatReflexFlightTtlMs = 120_000;

function fingerprintArguments(value: unknown): string {
  const normalize = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(normalize).join(',')}]`;
    if (typeof item === 'object' && item !== null) {
      const object = item as Record<string, unknown>;
      return `{${Object.keys(object).sort().map((key) =>
        `${JSON.stringify(key)}:${normalize(object[key])}`,
      ).join(',')}}`;
    }
    return JSON.stringify(item) ?? 'null';
  };
  return createHash('sha256').update(normalize(value)).digest('hex');
}

function replayArguments(tool: string, arguments_: unknown): unknown {
  if (tool !== 'workspace_command' || !record(arguments_)) return arguments_;
  return Object.fromEntries(Object.entries(record(arguments_)!).filter(([key]) => key !== 'commandId'));
}

export function reflexActionSignature(target: ReflexTarget): string {
  return `${target.tool.name}:${fingerprintArguments(replayArguments(target.tool.name, target.arguments))}`;
}

export function registerChatReflex(messageId: string): (result: ReflexActionResult | null) => void {
  let resolve!: (result: StoredChatReflexReplay | null) => void;
  const result = new Promise<StoredChatReflexReplay | null>((complete) => { resolve = complete; });
  const entry: ChatReflexFlight = {
    result,
    resolve,
    timer: setTimeout(() => {
      if (chatReflexFlights.get(messageId) === entry) {
        chatReflexFlights.delete(messageId);
        entry.resolve(null);
      }
    }, chatReflexFlightTtlMs),
    settled: false,
  };
  entry.timer.unref();
  chatReflexFlights.set(messageId, entry);
  return (action) => {
    if (entry.settled) return;
    entry.settled = true;
    entry.resolve(action ? {
      tool: action.tool,
      result: action.result,
      outcome: action.outcome,
      note: action.note,
      argumentsFingerprint: fingerprintArguments(replayArguments(action.tool, action.arguments)),
    } : null);
  };
}

export async function findChatReflexReplay(
  messageId: string,
  tool: string,
  arguments_: unknown,
): Promise<ReflexActionReplay | null> {
  const entry = chatReflexFlights.get(messageId);
  if (!entry) return null;
  const action = await entry.result;
  if (!action) return null;
  if (action.tool === tool &&
      action.argumentsFingerprint === fingerprintArguments(replayArguments(tool, arguments_))) {
    return { tool: action.tool, result: action.result, outcome: action.outcome, note: action.note };
  }
  // Browser work the fast path already did, or may have done, for this message is not run again with other arguments:
  // the caller gets that receipt instead. Only a read-only look at the page still runs.
  if (browserTools.has(tool) && browserTools.has(action.tool) && action.outcome !== 'refused' &&
      record(arguments_)?.mode !== 'observe') {
    return {
      tool,
      outcome: 'refused',
      result: { refused: `Not repeated: the fast path already ran ${action.tool} for this message (${action.outcome}).`, fastPath: { outcome: action.outcome, result: action.result } },
      note: `Not repeated, so nothing new was done by this call. ${action.note} Tell Dan this outcome; if it is not confirmed, say so and ask before trying again.`,
    };
  }
  return null;
}

const browserTools = new Set(['browser_do', 'browser_do_shared']);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function answer(answers: Record<string, unknown>, name: string, type: string): Record<string, unknown> | undefined {
  const value = record(answers[name]);
  return value?.type === type ? value : undefined;
}

function validProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function retryDelay(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  const milliseconds = seconds * 1_000;
  return milliseconds <= 500 ? milliseconds : undefined;
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function readBounded(response: Response): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maxResponseBytes) {
    throw new Error('Jev response exceeded the size limit');
  }
  if (!response.body) throw new Error('Jev response was empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw new Error('Jev response exceeded the size limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

export function createJevReflexClassifier(
  resolveTarget: DecisionTargetResolver,
  fetcher: typeof fetch = fetch,
): ReflexClassifier {
  const decideWith = async (
    decision: DecisionTarget,
    text: string,
    targets: readonly ReflexTarget[],
    signal: AbortSignal,
    context?: ReflexContext,
  ): Promise<ReflexClassification | JevFailure | null> => {
    const endpoint = decision.endpoint;
    const model = decision.model;
    const apiKey = decision.token;

      const choices: Record<string, string> = { main_agent: 'Use the main Jarvis agent.' };
      for (const target of targets) {
        // The command ID is minted per choice and means nothing to Decision; leave it out of every choice.
        choices[target.choice] = `${target.description ?? target.tool.name} with arguments ${JSON.stringify(replayArguments(target.tool.name, target.arguments))}`;
      }
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      // A turn-ending target is judged against the message in its own words, so the question stands without the route.
      const turnScopes = targets.flatMap(({ turnReply, turnScope }) => turnReply && turnScope ? [turnScope] : []);
      const questions: Record<string, unknown> = {
        addressed: {
          type: 'noul',
          instructions: 'Is Dan directly addressing Jarvis with this turn? Natural spoken continuations or brief acknowledgements followed by a request (such as "Perfect. Now ...", "Great, ...", "Thanks, ...") in this active chat or voice session are addressed to Jarvis.',
        },
        intent: {
          type: 'choice',
          instructions: 'Classify the requested intent.',
          criteria: {
            action: 'Dan asks Jarvis to perform an action.',
            question: 'Dan asks Jarvis for information or an answer.',
            other: 'No clear request is present.',
          },
        },
        target: {
          type: 'choice',
          instructions: 'Choose one exact route. Use main_agent unless one listed safe action completely matches the request. ' +
            'If Dan only asks to list, read, or describe visible choices or options (such as Edit Home, Steps picker, or draft choices), use main_agent. ' +
            'An explicit request for the Chat page means the full Chat page control, never the context panel or a side/split/beside Chat control unless Dan explicitly asks for side or split Chat; Search uses its listed Search rail select control. ' +
            'For an ordinal such as "the second one" or a relative reference such as "the note below that" after a "(selected)" item, count only the listed items with the requested action in display order, as their descriptions number them; if none matches, nothing is below the selected item, or the reference is ambiguous, use main_agent.',
          criteria: choices,
        },
        ...(turnScopes.length > 0 ? {
          whole_request: {
            type: 'noul',
            instructions: `Is Dan's whole message only a request for Jarvis to ${turnScopes.join(', or to ')}? Answer 1 only if doing exactly that leaves nothing else in the message to do. Answer 0 if the message also or instead asks for anything else, such as a search, playing something, signing in, clicking or typing on a page, another website, Chrome or another browser, an app, an answer to a question, a reminder, a later time or a condition, or if it says not to open it.`,
          },
        } : {}),
        needs_confirmation: {
          type: 'noul',
          instructions: 'Would the requested action have an external effect or require explicit confirmation? Controlling Jarvis workspace windows and its context panel, moving the Jarvis app to one of its pages, opening, selecting or resuming an item its screen lists, and opening a web address Dan wrote or a listed website in a browser without doing anything on the page are reversible and need no confirmation.',
        },
      };
      if (context) {
        questions.complete_command = {
          type: 'noul',
          instructions: 'Does the latest stable transcript contain a new, complete command not already listed as executed?',
        };
        if (context.final && context.executed.length > 0) {
          const contradictedActionChoices: Record<string, string> = {
            none: 'No listed executed action is explicitly contradicted.',
          };
          for (const action of context.executedActions ?? []) {
            contradictedActionChoices[action.id] = action.summary;
          }
          questions.contradicted_action = {
            type: 'choice',
            instructions: 'Choose the one listed executed action explicitly contradicted by the final transcript, or none.',
            criteria: contradictedActionChoices,
          };
        }
      }
      const body = JSON.stringify({
        model,
        state: {
          text: text.trim(),
          // Without this, Jev judged every voice turn as "not addressed" (L105).
          situation: 'Dan is speaking or typing directly to Jarvis in Jarvis\'s own chat or voice interface, so his requests—including brief acknowledgements or continuations like "Perfect. Now ..."—are addressed to Jarvis unless he is clearly talking to someone else. Voice transcripts can contain background speech or noise fragments.',
          ...(context ? { already_executed: context.executed.slice(-8) } : {}),
        },
        questions,
      });

      let response: Response;
      try {
        response = await fetcher(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: 'Bearer '.concat(apiKey),
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body,
          signal: requestSignal,
        });
        if (response.status === 429) {
          const delay = retryDelay(response.headers.get('retry-after'));
          await response.body?.cancel().catch(() => {});
          if (delay === undefined || delay >= requestTimeoutMs) return jevFailureFromStatus(429);
          if (requestSignal.aborted) {
            return signal.aborted ? null : { failure: 'timeout' };
          }
          await wait(delay, requestSignal);
          response = await fetcher(endpoint, {
            method: 'POST',
            redirect: 'error',
            headers: {
              Authorization: 'Bearer '.concat(apiKey),
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body,
            signal: requestSignal,
          });
        }
      } catch {
        if (signal.aborted) return null;
        return requestSignal.aborted ? { failure: 'timeout' } : { failure: 'network_error' };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return jevFailureFromStatus(response.status);
      }
      if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
        await response.body?.cancel().catch(() => {});
        return { failure: 'invalid_answer' };
      }
      let payload: Record<string, unknown> | undefined;
      try {
        payload = record(await readBounded(response));
      } catch {
        if (signal.aborted) return null;
        return requestSignal.aborted ? { failure: 'timeout' } : { failure: 'invalid_answer' };
      }
      const answers = record(payload?.answers);
      if (!answers) return { failure: 'invalid_answer' };
      const addressed = answer(answers, 'addressed', 'noul')?.noul;
      const intentAnswer = answer(answers, 'intent', 'choice');
      const routeAnswer = answer(answers, 'target', 'choice');
      const confirmation = answer(answers, 'needs_confirmation', 'noul')?.noul;
      const wholeRequest = Object.hasOwn(questions, 'whole_request')
        ? answer(answers, 'whole_request', 'noul')?.noul
        : undefined;
      const completeCommand = context
        ? answer(answers, 'complete_command', 'noul')?.noul
        : undefined;
      const contradictionAnswer = context?.final && context.executed.length > 0
        ? answer(answers, 'contradicted_action', 'choice')
        : undefined;
      const contradictedAction = contradictionAnswer?.choice;
      const contradictionConfidence = contradictionAnswer?.confidence;
      const validContradictionConfidence = validProbability(contradictionConfidence)
        ? contradictionConfidence
        : undefined;
      const contradictedActionChoices = new Set([
        'none',
        ...(context?.executedActions ?? []).map(({ id }) => id),
      ]);
      let selectedContradiction = typeof contradictedAction === 'string' &&
        contradictedActionChoices.has(contradictedAction) ? contradictedAction : undefined;
      const intent = intentAnswer?.choice;
      const choice = routeAnswer?.choice;
      const routeConfidence = routeAnswer?.confidence;
      if (!validProbability(addressed) || !validProbability(confirmation) ||
          (context && !validProbability(completeCommand)) ||
          (Object.hasOwn(questions, 'whole_request') && !validProbability(wholeRequest)) ||
          (context?.final && context.executed.length > 0 &&
           (selectedContradiction === undefined || validContradictionConfidence === undefined)) ||
          (intent !== 'action' && intent !== 'question' && intent !== 'other') ||
          !validProbability(intentAnswer?.confidence) ||
          typeof choice !== 'string' || !Object.hasOwn(choices, choice) ||
          !validProbability(routeConfidence)) {
        return { failure: 'invalid_answer' };
      }

      if (context?.final && context.executed.length > 0 &&
          validContradictionConfidence !== undefined &&
          validContradictionConfidence < jevChoiceConfidenceThreshold) {
        selectedContradiction = 'none';
      }
      const completeCommandScore = validProbability(completeCommand) ? completeCommand : undefined;
      const target = choice === 'main_agent' ? null : targets.find((item) => item.choice === choice) ?? null;
      return {
        addressed: addressed >= reflexAddressedThreshold,
        intent,
        confidence: Math.min(intentAnswer.confidence, routeConfidence),
        needsConfirmation: confirmation >= reflexConfirmationThreshold,
        ...(completeCommandScore === undefined ? {} : { completeCommand: completeCommandScore >= reflexCompleteCommandThreshold }),
        ...(validProbability(wholeRequest) ? { wholeRequest: wholeRequest >= reflexCompleteCommandThreshold } : {}),
        ...(selectedContradiction === undefined ? {} : {
          contradictedAction: selectedContradiction === 'none' ? null : selectedContradiction,
        }),
        target,
      };
  };

  return {
    async classify(text, targets, signal, context) {
      if (typeof text !== 'string' || !text.trim() || text.length > 20_000 || signal.aborted) return null;
      let decision: DecisionTarget | undefined;
      try {
        decision = await resolveTarget(signal);
      } catch {
        return null;
      }
      if (!decision) return null;
      const result = await decideWith(decision, text, targets, signal, context);
      return result === null ? null : { ...result, provider: decision.provider };
    },
  };
}

export async function executeReflexAction(
  classification: ReflexClassification | null,
  request: FastifyRequest,
  messageId: string,
  signal: AbortSignal,
  mode: 'partial' | 'final' | 'undo' = 'final',
): Promise<ReflexActionResult | null> {
  if (reflexSkipReason(classification, request, signal, mode)) return null;
  const target = classification!.target!;

  const activityId = randomUUID();
  const activityMessage = /^[1-9][0-9]{0,18}$/.test(messageId) && BigInt(messageId) <= 9223372036854775807n
    ? { messageId } : {};
  request.server.jarvisActivityHub.publish({
    type: 'tool-call-started', activityId, source: request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat',
    toolName: target.tool.name, ...activityMessage,
  });
  let outcome: ToolCallOutcome = 'ok';
  let result: unknown;
  const presentation = startWorkPresentation(
    target.tool.name, target.arguments, request, randomUUID(), messageId, signal,
    request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat',
  );
  try {
    const execute = () => runFastPathToolCall(request, () => target.tool.execute(target.arguments, request, signal));
    result = /^[1-9][0-9]{0,18}$/u.test(messageId) &&
        BigInt(messageId) <= 9223372036854775807n
      ? await withConfirmationTurn(messageId, execute)
      : await execute();
    const serialized = JSON.stringify(result);
    if (serialized === undefined || Buffer.byteLength(serialized) > 1024 * 1024) {
      throw new Error('Invalid tool result');
    }
  } catch (error) {
    if (error instanceof ToolRefusal && !signal.aborted) {
      outcome = 'refused';
      result = { refused: error.message };
    } else if (error instanceof ToolFailure && !signal.aborted) {
      outcome = 'error';
      result = { failure: error.message, ...(error.outcomeUnknown ? { outcomeUnknown: true } : {}) };
    } else {
      const unexpected = unexpectedToolFailure(error, signal.aborted, effectOf(target.tool, target.arguments));
      outcome = 'error';
      result = unexpected.result;
      request.log.warn({ tool: target.tool.name, ...unexpected.log }, 'tool.execution_failed');
    }
  } finally {
    if (outcome === 'error') request.server.systemHealthDiagnostics.record('failed');
    presentation.finish(result, outcome === 'ok');
  }
  const toolCallStatus: JarvisToolCallStatus | undefined = outcome === 'ok' &&
    (target.tool.name === 'browser_do' || target.tool.name === 'browser_do_shared') &&
    isOpenedUnverifiedBrowserResult(result)
    ? 'opened_unverified'
    : undefined;
  try {
    await request.server.toolCallStore!.record({
      messageId,
      tool: target.tool.name,
      arguments: target.tool.sensitive ? { redacted: true } : target.arguments,
      result: target.tool.sensitive
        ? (toolCallStatus ? { redacted: true, status: toolCallStatus } : { redacted: true })
        : result,
      outcome,
    });
  } catch {
    request.server.jarvisActivityHub.publish({
      type: 'failed',
      activityId,
      source: request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat',
    });
    return {
      tool: target.tool.name,
      arguments: target.arguments,
      result,
      outcome: 'error',
      note: `Reflex action ${target.tool.name} may have completed, but its result could not be recorded. Check its status before retrying.`,
    };
  }
  request.server.jarvisActivityHub.publish({
    type: 'tool-call-finished', activityId,
    source: request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat',
    toolName: target.tool.name, outcome, ...activityMessage,
    ...(toolCallStatus === undefined ? {} : { status: toolCallStatus }),
  });
  const confirmation = confirmToolCall(target.tool.name, outcome, result, {
    effect: declaredEffectOf(target.tool, target.arguments),
    ...(target.tool.receipt ? { receipt: target.tool.receipt } : {}),
    input: target.arguments,
  });
  const reply = target.turnReply?.(outcome, result);
  return {
    tool: target.tool.name,
    arguments: target.arguments,
    result,
    outcome,
    note: `Reflex already did ${target.description ?? target.tool.name} (${outcome}): ${confirmation}`,
    ...(reply ? { reply } : {}),
  };
}

function isSafeAppOpenTarget(target: ReflexTarget | null | undefined): boolean {
  if (target?.tool.name !== 'pc_open' || target.arguments.target !== 'app' ||
      typeof target.arguments.value !== 'string') return false;
  const appName = target.arguments.value.trim();
  const normalized = appName.toLowerCase().replace(/[^a-z0-9]/gu, '');
  return appName.length > 0 && appName.length <= 128 &&
    !['edge', 'microsoftedge', 'msedge'].includes(normalized);
}

function reflexSkipReason(
  classification: ReflexClassification | null,
  request: FastifyRequest,
  signal: AbortSignal,
  mode: 'partial' | 'final' | 'undo',
): string | null {
  const target = classification?.target;
  const partialSafe = target?.tool.name === 'workspace_command' && workspaceReflexSafe(target) ||
    target?.tool.name === 'pause_task' && target.tool.reflexSafe === true ||
    isSafeAppOpenTarget(target) ||
    target?.tool.name === 'pc_media' && target.tool.reflexSafe === true &&
      ['play_pause', 'next', 'previous', 'volume_up', 'volume_down', 'mute'].includes(String(target.arguments.action)) ||
    target?.tool.name === 'pc_open' && target.arguments.target === 'url' &&
      typeof target.arguments.value === 'string' && safeHttpUrl(target.arguments.value);
  const modeSafe = mode === 'partial' ? partialSafe
    : mode === 'undo' ? target?.tool.name === 'resume_task'
      : target?.tool.reflexSafe === true || target?.tool.name === 'workspace_command' && workspaceReflexSafe(target) ||
        isSafeAppOpenTarget(target);
  if (signal.aborted) return 'cancelled';
  if (!classification) return 'unavailable';
  if (!classification.addressed) return 'not_addressed';
  if (classification.intent !== 'action') return 'not_action';
  if (classification.completeCommand === false) return 'incomplete_command';
  if (classification.confidence < jevChoiceConfidenceThreshold) return 'low_confidence';
  if (classification.needsConfirmation) return 'confirmation_required';
  if (!target) return 'no_target';
  // A turn-ending target never runs for part of a message: the rest would be lost with PI never starting.
  if (target.turnReply && classification.wholeRequest !== true) return 'partial_request';
  if (!modeSafe) return 'unsafe_target';
  if (!request.principal) return 'unauthorized';
  if (!request.server.toolCallStore) return 'audit_unavailable';
  const validateInput = request.compileValidationSchema(target.tool.inputSchema, 'body');
  return validateInput(target.arguments) ? null : 'invalid_arguments';
}

export function logReflexDecision(
  request: FastifyRequest,
  classification: ReflexClassification | null,
  source: 'chat' | 'voice-partial' | 'voice-final',
  startedAt: number,
  signal: AbortSignal,
  action: ReflexActionResult | null,
  reason?: string,
  provider: DecisionProviderId | undefined = classification?.provider,
  timings?: { readonly decisionMs: number; readonly actionMs?: number },
): void {
  const confidence = classification?.confidence ?? 0;
  const milliseconds = (value: number) => Math.round(Math.min(600_000, Math.max(0, value)));
  request.log.info({
    source,
    ...(provider ? { provider } : {}),
    addressed: classification?.addressed ?? false,
    intent: classification?.intent ?? 'other',
    tool: classification?.target?.tool.name ?? 'none',
    confidence: confidence < 0.5 ? '<0.5' : confidence <= 0.8 ? '0.5–0.8' : '>0.8',
    completeCommand: classification ? source === 'voice-partial'
      ? classification.completeCommand === true : classification.completeCommand !== false : false,
    executed: action?.outcome === 'ok',
    reason: reason ?? (action ? action.outcome === 'ok' ? 'executed' : action.outcome :
      reflexSkipReason(classification, request, signal, source === 'voice-partial' ? 'partial' : 'final') ?? 'execution_failed'),
    latencyMs: Math.min(600_000, Math.max(0, performance.now() - startedAt)),
    ...(timings ? { decisionMs: milliseconds(timings.decisionMs) } : {}),
    ...(timings?.actionMs === undefined ? {} : { actionMs: milliseconds(timings.actionMs) }),
    // The action wrote a finished reply. Whether the turn then ends with it, or steering or a stop hands it to PI or
    // ends it, is logged where the turn ends (chat.fast_path_turn, voice.fast_path_turn).
    ...(action?.reply ? { replyReady: true } : {}),
  }, 'reflex.decision');
}

export async function undoPartialReflexAction(
  original: ReflexTarget,
  request: FastifyRequest,
  messageId: string,
  signal: AbortSignal,
): Promise<ReflexActionResult | null> {
  if (original.tool.name === 'workspace_command' && original.arguments.operation === 'close' &&
      typeof original.arguments.viewId === 'string') {
    return executeReflexAction({
      addressed: true, intent: 'action', confidence: 1, needsConfirmation: false, completeCommand: true,
      target: {
        choice: `undo_${original.choice}`, tool: original.tool,
        arguments: { commandId: randomUUID(), operation: 'restore', viewId: original.arguments.viewId },
      },
    }, request, messageId, signal);
  }
  if (original.tool.name !== 'pause_task' || typeof original.arguments.taskId !== 'string') return null;
  const tool = request.server.jarvisTools.get('resume_task');
  if (!tool) return null;
  return executeReflexAction({
    addressed: true,
    intent: 'action',
    confidence: 1,
    needsConfirmation: false,
    completeCommand: true,
    target: { choice: `undo_${original.choice}`, tool, arguments: { taskId: original.arguments.taskId } },
  }, request, messageId, signal, 'undo');
}

function safeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export interface ReflexTargetOptions {
  /**
   * False when the turn carries an attachment or a picture or camera frame Dan chose: then no target may answer the turn
   * by itself (a web destination), so the whole message, with what he attached, reaches PI.
   */
  readonly turnEnding?: boolean;
}

export async function reflexTargets(request: FastifyRequest, browserGoal?: string, options: ReflexTargetOptions = {}): Promise<ReflexTarget[]> {
  const workspace = request.principal
    ? request.server.workspaceCommands.snapshot(request.principal.objectId) : undefined;
  let taskIds: string[] = [];
  if (request.server.jarvisTools.get('pause_task')?.reflexSafe && request.server.taskStore) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const running = request.server.taskStore.list({ state: 'Running', limit: 100, offset: 0 });
      const tasks = workspace ? await Promise.race([
        running,
        new Promise<[]>((resolve) => { timeout = setTimeout(() => resolve([]), 150); }),
      ]) : await running;
      taskIds = tasks.map(({ id }) => id);
    } catch {
      taskIds = [];
    } finally {
      clearTimeout(timeout);
    }
  }
  const origin = windowsTurn.getStore();
  const windows = origin !== undefined && origin.ownerId === request.principal?.objectId;
  // On Windows the internal browser can only act without a url in a tab shared with this turn. A message that is only a
  // request to open one web destination (an address Dan wrote, or a trusted site by name; see webOpenRequest) may instead
  // open exactly that destination in the internal browser: in the tab shared with this turn, the unshared originating tab
  // or a new tab. The compact widget has no internal browser, another shared screen leaves the turn to PI, and a turn with
  // an attachment or a chosen picture is PI's whole. Opening it is then the only browser choice: no generic browser task
  // or PC app may handle the same words, so nothing but the verified address can be opened. A message that names a
  // trusted site but asks for more or something else never gets a PC app choice for it either (unless it asks for an
  // app), so a mistaken Decision cannot open the site another way; a page task on a shared tab keeps its browser choice.
  const sharedTab = request.sharedScreenContext?.windowsTab !== undefined;
  const destination = windows && options.turnEnding !== false && (sharedTab || !request.requireSharedScreenContext) &&
    origin?.surface !== 'widget' && browserGoal !== undefined ? webOpenRequest(browserGoal) : undefined;
  const browserTarget = (!windows || sharedTab) && !destination;
  const appName = requestedAppName(browserGoal);
  const namesSite = windows && browserGoal !== undefined && namesTrustedWebDestination(browserGoal);
  return createReflexTargets(
    request.server.jarvisTools.list(), taskIds, browserTarget ? browserGoal : undefined, workspace,
    // An empty name offers no app (undefined would fall back to the default, read from the same words).
    namesSite && !(appName && explicitAppName(appName)) ? '' : appName,
    windows ? {
      windows: true,
      health: request.server.jarvisTools.get('health_query')?.moduleId === 'health',
      ...(sharedTab ? { sharedTab: true } : {}),
      ...(destination ? { webDestination: { ...destination, sharedTab } } : {}),
    } : undefined,
  );
}

export function workspaceReflexSafe(target: ReflexTarget): boolean {
  return target.tool.name === 'workspace_command' && isWorkspaceFastPathOperation(target.arguments);
}

export interface WindowsReflexOptions {
  readonly windows: true;
  /** Health is a page only when its module is enabled. */
  readonly health?: boolean;
  /** The one web destination the message only asks to open, on a non-widget turn with no shared screen or a shared tab (#2553). */
  readonly webDestination?: WebDestination & { readonly sharedTab: boolean };
  /** An internal browser tab is shared with this turn, so a generic browser task acts on its page. */
  readonly sharedTab?: boolean;
}

/**
 * What Dan hears after the fast path opened a web destination, from the receipt alone. It never claims more than the
 * receipt shows, and a refusal (nothing done, or a limit PI should explain) is left to PI.
 */
export function webOpenReply(name: string, outcome: ToolCallOutcome, result: unknown): string | undefined {
  const value = record(result);
  if (outcome === 'ok') {
    if (value?.status === 'completed' && value.navigated === true) return `Opened ${name}.`;
    if (value?.status === 'unverified' && value.navigated === true) {
      const stop = value.interstitial === 'login' ? 'a sign-in page'
        : value.interstitial === 'consent' ? 'a consent page'
          : value.interstitial === 'error' ? 'an error page' : undefined;
      return stop
        ? `Opened ${name}, but it is showing ${stop}. I left it there without clicking anything.`
        : `Opened ${name}, but I could not confirm that the right page loaded. I did nothing else.`;
    }
    return `I asked the browser to open ${name}, but could not confirm that it did. I did not try again; check the browser first.`;
  }
  if (outcome === 'error') {
    if (typeof value?.failure === 'string' && value.failure.startsWith('Opened ')) {
      // The open was confirmed; only the read after it failed or ran out of time.
      return /time limit/u.test(value.failure)
        ? `Opened ${name}, but the page did not finish loading in time for me to check it. I did nothing else and did not try again.`
        : `Opened ${name}, but I could not read the page to confirm it loaded. I did nothing else and did not try again.`;
    }
    if (value?.outcomeUnknown === true) {
      return `I asked the browser to open ${name}, but it did not confirm, so I cannot tell whether it opened. I did not try again; check the browser first.`;
    }
    return `I could not open ${name}: the browser did not accept the request.`;
  }
  return undefined;
}

/**
 * Opening the one web destination of the message in the internal browser, through the normal browser_do tool. The call
 * runs inside the fast path, so the tool opens and reads the page and stops before any action on it, and the turn ends
 * with a reply from that receipt.
 */
function createWebDestinationTargets(tool: RegisteredTool, windows: WindowsReflexOptions): ReflexTarget[] {
  const destination = windows.webDestination;
  if (!destination) return [];
  // Asked for a new tab: a fresh tab of the same Windows app, never the tab Dan is on or its share (browser_do newTab).
  const scope = destination.newTab
    ? `open ${destination.name} (${destination.url}) in a new tab of the Jarvis internal browser`
    : `open ${destination.name} (${destination.url}) in the Jarvis internal browser${destination.sharedTab ? ', in the tab Dan shared with this turn' : ''}`;
  return [{
    choice: 'open_web_address', tool,
    arguments: { goal: `Open ${destination.url}`, url: destination.url, ...(destination.newTab ? { newTab: true } : {}) },
    description: `${scope}, and nothing more`,
    turnScope: scope,
    turnReply: (outcome, result) => webOpenReply(destination.newTab ? `${destination.name} in a new tab` : destination.name, outcome, result),
  }];
}

/**
 * The pages the Windows app draws, by the name Dan sees: Calendar is the `daily` page. Workspaces is not a Windows page,
 * and Tasks is not a page either: the Tasks screen advertises its rail destination as a `select` entry in controlContext.
 */
const windowsNavigationPages: ReadonlyArray<readonly [name: string, page: string]> = [
  ['home', 'home'], ['calendar', 'daily'], ['factory', 'factory'], ['settings', 'settings'], ['usage', 'usage'],
  ['notes', 'notes'], ['knowledge', 'knowledge'], ['status', 'status'],
];

export function createWorkspaceReflexTargets(
  tool: RegisteredTool,
  snapshot: WorkspaceSnapshot,
  windows?: WindowsReflexOptions,
): ReflexTarget[] {
  const targets: ReflexTarget[] = [];
  const add = (description: string, arguments_: Record<string, unknown>) => {
    targets.push({
      choice: `workspace_${targets.length}`, tool, description,
      arguments: { commandId: randomUUID(), ...arguments_ },
    });
  };
  for (const { viewId, title } of snapshot.windows.slice(0, 32)) {
    for (const operation of ['show', 'focus', 'minimise', 'restore', 'close']) {
      add(`${operation} the Jarvis workspace window ${JSON.stringify(title)} (${viewId})`, { operation, viewId });
    }
    add(`make the Jarvis workspace window ${JSON.stringify(title)} bigger`, {
      operation: 'resize', viewId, width: 0.9, height: 0.9, x: 0.05, y: 0.05,
    });
  }
  for (const arrangement of ['tiled', 'layered']) {
    add(`arrange Jarvis workspace windows ${arrangement}${arrangement === 'tiled' ? ' / side by side' : ''}`,
      { operation: 'layout', arrangement });
  }
  for (const action of ['open', 'close']) {
    add(`${action} the Jarvis context panel`, { operation: 'context-panel', action });
  }
  if (!windows) return targets;
  // App page navigation and the items the focused Windows surface advertises (#2553). Decision may only pick one of these.
  for (const [name, page] of [...windowsNavigationPages, ...(windows.health ? [['health', 'health'] as const] : [])]) {
    add(`go to the Jarvis ${name} page`, { operation: 'navigate', page });
  }
  for (const section of workspaceSettingsSections) {
    add(`go to the ${section} section of Jarvis settings`, { operation: 'navigate', page: 'settings', section });
  }
  const context = snapshot.controlContext;
  if (context) {
    // Ordinals count only the entries offering the same action, in the order given: on Tasks the scope choices (select)
    // come before the rows (open), so "the second one" is the second row that can be opened. Decision does the
    // understanding; these descriptions only state the order. Labels are quoted as untrusted screen text.
    const describe = (list: 'visible' | 'recent', entries: typeof context.targets) => {
      for (const action of ['open', 'select', 'resume'] as const) {
        const offering = entries.filter(({ actions }) => actions.includes(action));
        offering.forEach(({ ref, label }, index) => {
          add(`${action} ${quotedTitle(label, 120)} on the ${context.surface} screen: ${list} item ${index + 1} of the ${offering.length} ${list} items that can be ${action === 'open' ? 'opened' : action === 'select' ? 'selected' : 'resumed'}${list === 'recent' ? ', most recent first' : ', in display order'}`,
            { operation: 'control', revision: context.revision, ref, action });
        });
      }
    };
    describe('visible', context.targets.slice(0, maxWindowsScreenControls));
    describe('recent', context.recent.slice(0, 10));
  }
  return targets;
}

export function createReflexTargets(
  tools: readonly RegisteredTool[],
  taskIds: readonly string[] = [],
  browserGoal?: string,
  workspace?: WorkspaceSnapshot,
  appName = requestedAppName(browserGoal),
  windows?: WindowsReflexOptions,
): ReflexTarget[] {
  const targets: ReflexTarget[] = [];
  for (const tool of tools) {
    if (tool.name === 'workspace_command' && workspace) {
      targets.push(...createWorkspaceReflexTargets(tool, workspace, windows));
      continue;
    }
    if (tool.name === 'pc_open') {
      if (appName && !isEdgeAppName(appName) && !windows?.webDestination) {
        targets.push({
          choice: `target_${targets.length}`,
          tool,
          arguments: { target: 'app', value: appName },
        });
      }
      continue;
    }
    if (tool.name === 'pc_media' && tool.reflexSafe === true) {
      for (const action of ['play_pause', 'next', 'previous', 'volume_up', 'volume_down', 'mute']) {
        targets.push({
          choice: `target_${targets.length}`,
          tool,
          arguments: { action },
        });
      }
      continue;
    }
    if (!tool.reflexSafe) continue;
    if (tool.name === 'browser_do' && windows?.webDestination) {
      targets.push(...createWebDestinationTargets(tool, windows));
      continue;
    }
    const required = Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : [];
    if (tool.name === 'browser_do' && typeof browserGoal === 'string' &&
        browserGoal.trim().length > 0 && browserGoal.length <= 4_000) {
      targets.push({
        choice: `target_${targets.length}`,
        tool,
        arguments: { goal: browserGoal.trim() },
        // On Windows this runs on the shared tab's current page only: it has no address to open.
        ...(windows?.sharedTab ? {
          description: 'do this on the page already in the internal browser tab Dan shared with this turn (it cannot open another website, browser or app)',
        } : {}),
      });
      continue;
    }
    if (required.length === 0) {
      targets.push({ choice: `target_${targets.length}`, tool, arguments: {} });
      continue;
    }
    if (tool.name === 'pause_task' && required.length === 1 && required[0] === 'taskId') {
      for (const taskId of taskIds) {
        targets.push({
          choice: `target_${targets.length}`,
          tool,
          arguments: { taskId },
        });
      }
    }
  }
  return targets;
}

function requestedAppName(text: string | undefined): string | undefined {
  if (!text || text.length > 4_000) return undefined;
  const match = /^(?:jarvis[,\s]+)?(?:(?:please|can you)\s+)?(?:open|launch|start|åbn)\s+(?:the\s+)?(.+?)\s*[.!?]*$/iu
    .exec(text.trim());
  if (!match) return undefined;
  const name = match[1]!.replace(/\s+(?:please|now|for me|tak|nu)$/iu, '').trim();
  if (!name || name.length > 128 || /[/:\\]/u.test(name) ||
      /\b(?:and|then|search|navigate|website|webpage|tab|browser)\b/iu.test(name) ||
      /\b[a-z0-9-]+\.[a-z]{2,}\b/iu.test(name) ||
      Array.from(name).some(character => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
      })) return undefined;
  return name;
}

/** An app name that says it is an app ("the Orca app"), not a website. */
function explicitAppName(value: string): boolean {
  return /\s(?:app|appen|application|program|programmet)$/iu.test(value.trim());
}

function isEdgeAppName(value: string): boolean {
  return ['edge', 'microsoftedge', 'msedge'].includes(value.toLowerCase().replace(/[^a-z0-9]/gu, ''));
}

export function createBrowserUrlTargets(tool: RegisteredTool | undefined, text: string): ReflexTarget[] {
  if (!tool) return [];
  const destination = /(?:\b(?:open|launch)\s+|\b(?:go|navigate)\s+to\s+|\b(?:åbn|start)\s+|\b(?:gå|naviger)\s+til\s+)([^\s,;!?]+)/iu
    .exec(text)?.[1]?.replace(/[.!?]+$/u, '');
  if (!destination) return [];

  const host = destination.replace(/^https?:\/\//iu, '').replace(/\/.*$/u, '').toLowerCase();
  const domain = host === 'google' ? 'www.google.com' : host.includes('.') ? host : undefined;
  if (!domain || !/^[a-z0-9.-]{1,253}$/u.test(domain)) return [];

  return [{
    choice: 'open_url',
    tool,
    arguments: { target: 'url', value: `https://${domain}/` },
  }];
}

async function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface ReflexTurnOptions {
  readonly source: 'chat' | 'voice-final';
  /** How long target building and the decision may take; the action itself runs to its own receipt. */
  readonly budgetMs: number;
  readonly onLatency?: (phase: 'reflex_targets' | 'jev' | 'reflex_action', startedAt: number) => void;
  /** See ReflexTargetOptions.turnEnding. */
  readonly turnEnding?: boolean;
}

/**
 * The Decision fast path for one owner message, shared by Chat and Voice: build the safe targets, ask Decision for one,
 * and run it only when every check passes. Best effort: any failure returns null and PI handles the message as usual.
 */
export async function runReflexTurn(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  messageId: string,
  signal: AbortSignal,
  options: ReflexTurnOptions,
): Promise<ReflexActionResult | null> {
  const budgetController = new AbortController();
  const timeout = setTimeout(() => budgetController.abort(), options.budgetMs);
  const classificationSignal = AbortSignal.any([signal, budgetController.signal]);
  const startedAt = performance.now();
  let attempted = false;
  let classification: ReflexClassification | null = null;
  let action: ReflexActionResult | null = null;
  let failureReason: string | undefined;
  let failedProvider: DecisionProviderId | undefined;
  let decisionMs: number | undefined;
  let actionMs: number | undefined;
  try {
    const targetsStartedAt = performance.now();
    let targets: ReflexTarget[];
    try {
      const resolvedTargets = await raceWithAbort(reflexTargets(request, text, { turnEnding: options.turnEnding !== false }), classificationSignal);
      if (resolvedTargets === undefined) return null;
      targets = resolvedTargets;
    } finally {
      options.onLatency?.('reflex_targets', targetsStartedAt);
    }
    if (classificationSignal.aborted) return null;

    const jevStartedAt = performance.now();
    attempted = true;
    try {
      const result = await raceWithAbort(
        classifier.classify(text, targets, classificationSignal),
        classificationSignal,
      );
      if (result === undefined) return null;
      if (isJevFailure(result)) {
        failureReason = result.failure;
        failedProvider = result.provider;
      } else classification = result;
    } finally {
      options.onLatency?.('jev', jevStartedAt);
    }
    if (classificationSignal.aborted) return null;
    decisionMs = performance.now() - startedAt;
    const actionStartedAt = performance.now();
    action = await executeReflexAction(classification, request, messageId, signal);
    // The action is timed apart from the decision: for a browser open it is the native open, its receipt and one read.
    if (action) {
      actionMs = performance.now() - actionStartedAt;
      options.onLatency?.('reflex_action', actionStartedAt);
    }
    return action;
  } catch {
    // Reflex is best effort; the agent stream owns the response.
    return null;
  } finally {
    if (attempted) {
      logReflexDecision(request, classification, options.source, startedAt, classificationSignal, action, failureReason, failedProvider,
        { decisionMs: decisionMs ?? performance.now() - startedAt, ...(actionMs === undefined ? {} : { actionMs }) });
    }
    clearTimeout(timeout);
  }
}

/** What the Windows fast path leaves for a turn: a finished reply (PI never starts), a note for PI, or nothing. */
export interface WindowsFastPathOutcome {
  readonly reply?: string;
  readonly note?: string;
  /** With a reply: what the next PI turn of the session is told about this one (fastPathAnswerNote). */
  readonly answerNote?: string;
}

/** The outcome of a fast-path action for its turn: its own reply when it ends the turn, otherwise PI's note. */
export function windowsFastPathOutcome(action: ReflexActionResult | null): WindowsFastPathOutcome {
  if (action?.reply) {
    const answerNote = fastPathAnswerNote(action);
    return { reply: action.reply, ...(answerNote ? { answerNote } : {}) };
  }
  const note = reflexTurnNote(action);
  return note ? { note } : {};
}

/**
 * The Voice side of the Windows fast path: the same Decision targets and checks as Chat, started as soon as the owner's
 * message is stored. The turn waits for the returned outcome. A tab shared with the call is the turn's shared tab, as it
 * is for PI's own tool calls.
 */
export function startWindowsVoiceFastPath(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  messageId: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
): Promise<WindowsFastPathOutcome> {
  const finish = registerChatReflex(messageId);
  const shared = sharedVoiceTab(origin);
  const turnRequest = shared
    ? Object.assign(Object.create(request) as FastifyRequest, { requireSharedScreenContext: true, sharedScreenContext: shared })
    : request;
  const run = windowsTurn.run(origin, () => runReflexTurn(turnRequest, classifier, text, messageId, signal, {
    source: 'voice-final', budgetMs: windowsReflexBudgetMs,
  }));
  void run.then(finish, () => finish(null));
  return run.then(windowsFastPathOutcome, () => ({}));
}

/** On Windows the turn waits for the fast path, which then also covers the Decision provider's own 1.2 s timeout. */
export const windowsReflexBudgetMs = 1_500;

/**
 * The trusted note PI gets when the fast path already acted on this message, so it reports that outcome instead of
 * repeating it. A refusal did nothing, so PI simply handles the message.
 */
export function reflexTurnNote(action: ReflexActionResult | null): string | undefined {
  if (!action) return undefined;
  if (action.outcome === 'refused') {
    // A browser refusal can come after the page was already opened, so PI hears it rather than starting over blind.
    if (!browserTools.has(action.tool)) return undefined;
    return `[The fast decision path tried ${action.tool} for this message and it was refused: ${action.note} ` +
      'Do not repeat the same browser work blindly; check the page or ask Dan before trying again.]';
  }
  return `[Already acted on for this message by the fast decision path, before this turn: ${action.note} ` +
    'Do not repeat it or redo it another way. Tell Dan the outcome as the receipt states it, and only handle any part of his request it did not cover. ' +
    'If the outcome is not confirmed, say so and check before retrying.]';
}

/**
 * The last turn the Windows fast path answered by itself, per owner, channel and conversation session (#2553). PI keeps
 * its own conversation and never saw that turn, so the next message PI handles in the same session is given it once, as
 * a trusted note built from the receipt: "search for jazz there" or "close it" then refers to the page that was opened.
 * It is held in memory only, never crosses sessions or owners, is replaced by a newer answered turn and expires.
 */
const answeredTurns = new Map<string, { readonly note: string; readonly at: number }>();
const answeredTurnTtlMs = 30 * 60_000;
const maxAnsweredTurns = 64;

function answeredTurnKey(ownerId: string, channel: 'chat' | 'voice', sessionId: string): string {
  return [ownerId.toLowerCase(), channel, sessionId].join('\u0000');
}

/** The trusted note about a turn the fast path answered without PI, built from its receipt and reply. */
export function fastPathAnswerNote(action: ReflexActionResult): string | undefined {
  if (!action.reply) return undefined;
  const value = record(action.result);
  const tabId = typeof value?.tabId === 'string' && /^web-[a-f0-9-]{36}$/iu.test(value.tabId) ? value.tabId : undefined;
  return `[Dan's previous message in this conversation was answered by the fast decision path without you, so it is not in your conversation. ${action.note}` +
    `${tabId ? ` The page is in internal browser tab ${tabId}.` : ''} Jarvis told Dan: ${JSON.stringify(action.reply)} ` +
    'If Dan now refers to "it", "there" or "that page", he means that page: check it before acting, and do not open it again unless he asks.]';
}

/** Remembers a turn the fast path answered without PI, for the next PI turn of the same session. */
export function rememberFastPathAnswer(ownerId: string, channel: 'chat' | 'voice', sessionId: string, note: string | undefined): void {
  if (!note) return;
  const key = answeredTurnKey(ownerId, channel, sessionId);
  answeredTurns.delete(key);
  answeredTurns.set(key, { note, at: Date.now() });
  while (answeredTurns.size > maxAnsweredTurns) answeredTurns.delete(answeredTurns.keys().next().value!);
}

/** The note for the turn the fast path answered just before this one in the same session, given once. */
export function takeFastPathAnswer(ownerId: string, channel: 'chat' | 'voice', sessionId: string): string | undefined {
  const key = answeredTurnKey(ownerId, channel, sessionId);
  const entry = answeredTurns.get(key);
  answeredTurns.delete(key);
  return entry && Date.now() - entry.at <= answeredTurnTtlMs ? entry.note : undefined;
}
