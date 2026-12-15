import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { workspaceSettingsSections, type JarvisToolCallStatus, type WorkspaceSnapshot } from '@jarvis/contracts';
import { confirmToolCall, unexpectedToolFailure, type ToolCallOutcome } from './tool-calls.js';
import { declaredEffectOf, effectOf, ToolFailure, ToolRefusal, type RegisteredTool } from './tool-registry.js';
import { isWorkspaceFastPathOperation, maxWindowsScreenControls } from './workspace-commands.js';
import { quotedTitle } from './workspace-context.js';
import { runFastPathToolCall } from './tool-origin.js';
import { startWorkPresentation } from './work-presentation.js';
import { isOpenedUnverifiedBrowserResult, type BrowserActionOutcome } from './browser-agent.js';
import { listWindowsWebDestinations, type WebDestination } from './web-destinations.js';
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
import {
  DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES,
  executeWindowsAppDecisionOutcome,
  measureDecisionRequest,
  prepareWindowsAppDecisionRequest,
  WindowsAppDecisionTurnLedger,
  type NativeDecisionResponseOrAnswers,
  type PreparedWindowsAppDecisionResult,
  type WindowsAppDecisionExecutionError,
  type WindowsAppDecisionRequestMetrics,
  type WindowsAppDecisionTurnOutcome,
  type WindowsAppVoiceMode,
} from './windows-app-decision-adapter.js';
import type {
  ReflexDecisionRequestShape,
  WindowsAppDecisionChannel,
} from './windows-app-decision.js';

const defaultRequestTimeoutMs = 1_200;
const maxResponseBytes = 256 * 1024;
/** Upper bound on Decision request body size (matches browser-agent.ts and pc-act.ts). */
export const maxDecisionRequestBytes = 512 * 1024;
/** Upper bound on Decision Choice options per question (System One schema max is 255). */
export const maxDecisionChoices = 255;
/** Maximum parallel target-partition questions added when a turn has more than `maxDecisionChoices` targets. */
const maxDecisionTargetPartitions = 12;

type DecisionTargetDomain = 'windows' | 'controls' | 'app' | 'tools';

interface DecisionTargetPartition {
  readonly key: string;
  readonly domain: DecisionTargetDomain;
  readonly criteria: Record<string, string>;
}

interface DecisionTargetLayout {
  readonly targetChoices: Record<string, string>;
  readonly targetInstructions: string;
  readonly partitions: readonly DecisionTargetPartition[];
  readonly domainByGroupChoice: Readonly<Record<string, DecisionTargetDomain>>;
}

const decisionTargetDomainOrder: readonly DecisionTargetDomain[] = ['windows', 'controls', 'app', 'tools'];

const decisionTargetGroupMeta: Readonly<
  Record<DecisionTargetDomain, { readonly choice: string; readonly description: string; readonly label: string }>
> = {
  windows: {
    choice: 'group_windows',
    description: 'Window management command (show, focus, minimise, restore, close, or resize a Jarvis workspace window).',
    label: 'window management',
  },
  controls: {
    choice: 'group_controls',
    description: 'Jarvis screen control command (activate, toggle, open, select, or resume a listed visible or recent control/item).',
    label: 'screen control',
  },
  app: {
    choice: 'group_app',
    description: 'Jarvis app navigation, panel, layout, settings, or internal browser command (opening a website/URL or acting on the shared browser tab).',
    label: 'app navigation, panel, layout, settings, or internal browser',
  },
  tools: {
    choice: 'group_tools',
    description: 'Other listed safe Jarvis tool action.',
    label: 'other safe tool',
  },
};

const windowManageOps = new Set(['show', 'focus', 'minimise', 'restore', 'close', 'resize']);

function classifyDecisionTargetDomain(target: ReflexTarget): DecisionTargetDomain {
  if (target.tool.name === 'workspace_command') {
    const op = target.arguments.operation;
    if (op === 'control') return 'controls';
    if (typeof op === 'string' && windowManageOps.has(op)) return 'windows';
    return 'app';
  }
  if (target.tool.name === 'browser_do' || target.windowsCommand === true) return 'app';
  return 'tools';
}

function formatDecisionGroupList(groups: readonly string[]): string {
  if (groups.length === 0) return '';
  if (groups.length === 1) return groups[0]!;
  if (groups.length === 2) return `${groups[0]} or ${groups[1]}`;
  return `${groups.slice(0, -1).join(', ')}, or ${groups[groups.length - 1]}`;
}

function buildDecisionTerminalCriteria(hasWindowsCommands: boolean): Record<string, string> {
  if (!hasWindowsCommands) return {};
  return {
    [windowsTerminalChoices.missing]:
      'Dan gave a Windows app or internal browser command targeting a specific item, ordinal, relative item (such as "below that"), window, or control that is not present among the listed choices.',
    [windowsTerminalChoices.ambiguous]:
      'Dan gave a Windows app or internal browser command whose target is ambiguous among multiple listed controls, items, tabs, destinations, or options.',
    [windowsTerminalChoices.unsupported]:
      'Dan gave a Windows app or internal browser command that this screen, mode, or capability does not support (such as using the internal browser on the compact widget, acting on an unshared internal browser tab, opening an invalid or unverified destination, or requesting a page or action not offered here).',
  };
}

function buildDecisionTargetLayout(
  targets: readonly ReflexTarget[],
  hasWindowsCommands: boolean,
  maxChoices: number,
): DecisionTargetLayout | null {
  const terminalCriteria = buildDecisionTerminalCriteria(hasWindowsCommands);
  const terminalCount = Object.keys(terminalCriteria).length;
  const targetEntries: Array<readonly [string, string]> = targets.map((target) => [
    target.choice,
    `${target.description ?? target.tool.name} with arguments ${JSON.stringify(replayArguments(target.tool.name, target.arguments))}`,
  ]);
  const flatChoiceCount = 1 + terminalCount + targetEntries.length;

  const flatTargetInstructions = hasWindowsCommands
    ? 'Choose one exact route. Use main_agent for normal non-commands, questions, asking to read, list, or describe visible choices or options (such as Edit Home, Steps picker, or draft choices), external or non-app work (email, reminders, calendar reasoning, memory, web search, installed PC apps, or Chrome/external browser), or any request that includes separately requested analysis beyond app data. ' +
      'For a Windows app or internal browser command, choose the one exact matching listed target. Never substitute a different target. If it is a Windows app or internal browser command that cannot match one listed target cleanly, choose windows_command_missing (missing item/ordinal/relative target), windows_command_ambiguous (matches more than one target), or windows_command_unsupported (not supported in this screen/mode/unshared tab or invalid destination) instead of main_agent. ' +
      'An explicit request for the Chat page means the full Chat page control, never the context panel or a side/split/beside Chat control unless Dan explicitly asks for side or split Chat; Search uses its listed Search rail select control. ' +
      'For an ordinal such as "the second one" or a relative reference such as "the note below that" after a "(selected)" item, count only the listed items with the requested action in display order, as their descriptions number them; if none matches or nothing is below the selected item, choose windows_command_missing; if ambiguous, choose windows_command_ambiguous.'
    : 'Choose one exact route. Use main_agent unless one listed safe action completely matches the request. ' +
      'If Dan only asks to list, read, or describe visible choices or options (such as Edit Home, Steps picker, or draft choices), use main_agent. ' +
      'An explicit request for the Chat page means the full Chat page control, never the context panel or a side/split/beside Chat control unless Dan explicitly asks for side or split Chat; Search uses its listed Search rail select control. ' +
      'For an ordinal such as "the second one" or a relative reference such as "the note below that" after a "(selected)" item, count only the listed items with the requested action in display order, as their descriptions number them; if none matches, nothing is below the selected item, or the reference is ambiguous, use main_agent.';

  if (flatChoiceCount <= maxChoices) {
    const targetChoices: Record<string, string> = {
      main_agent: 'Use the main Jarvis agent.',
      ...terminalCriteria,
    };
    for (const [choiceKey, description] of targetEntries) {
      targetChoices[choiceKey] = description;
    }
    return {
      targetChoices,
      targetInstructions: flatTargetInstructions,
      partitions: [],
      domainByGroupChoice: {},
    };
  }

  // Provider Choice criteria cap is 255 options. Partition large target sets by domain (and into
  // <= 255-option chunks when a single domain exceeds the cap) so one Decision request handles all
  // targets without dropping or re-querying.
  const maxPerPartition = maxChoices - (1 + terminalCount);
  if (maxPerPartition < 1) return null;

  const grouped: Record<DecisionTargetDomain, Array<readonly [string, string]>> = {
    windows: [],
    controls: [],
    app: [],
    tools: [],
  };
  for (let i = 0; i < targets.length; i += 1) {
    grouped[classifyDecisionTargetDomain(targets[i]!)].push(targetEntries[i]!);
  }

  const targetChoices: Record<string, string> = {
    main_agent: 'Use the main Jarvis agent.',
    ...terminalCriteria,
  };
  const partitions: DecisionTargetPartition[] = [];
  const domainByGroupChoice: Record<string, DecisionTargetDomain> = {};

  for (const domain of decisionTargetDomainOrder) {
    const list = grouped[domain];
    if (list.length === 0) continue;
    const meta = decisionTargetGroupMeta[domain];
    targetChoices[meta.choice] = meta.description;
    domainByGroupChoice[meta.choice] = domain;
    const chunkCount = Math.ceil(list.length / maxPerPartition);
    for (let c = 0; c < chunkCount; c += 1) {
      const slice = list.slice(c * maxPerPartition, (c + 1) * maxPerPartition);
      const partCriteria: Record<string, string> = {
        none: 'No target in this group matches the request.',
        ...terminalCriteria,
      };
      for (const [choiceKey, description] of slice) {
        partCriteria[choiceKey] = description;
      }
      partitions.push({
        key: chunkCount === 1 ? `target_${domain}` : `target_${domain}_${c + 1}`,
        domain,
        criteria: partCriteria,
      });
    }
  }

  if (partitions.length > maxDecisionTargetPartitions || Object.keys(targetChoices).length > maxChoices) {
    return null;
  }

  const activeGroupList = formatDecisionGroupList(Object.keys(domainByGroupChoice));
  const groupClause = activeGroupList ? ` (${activeGroupList})` : '';
  const partitionedTargetInstructions = hasWindowsCommands
    ? `Choose the high-level route group. Use main_agent for normal non-commands, questions, asking to read, list, or describe visible choices or options, external or non-app work (email, reminders, calendar reasoning, memory, web search, installed PC apps, or Chrome/external browser), or any request that includes separately requested analysis beyond app data. ` +
      `For a Windows app or internal browser command, choose the matching command group${groupClause}, or choose windows_command_missing / windows_command_ambiguous / windows_command_unsupported if the command clearly cannot match any group.`
    : `Choose the matching safe action group${groupClause}, or main_agent for ordinary conversation or requests to list, read, or describe visible options.`;

  return {
    targetChoices,
    targetInstructions: partitionedTargetInstructions,
    partitions,
    domainByGroupChoice,
  };
}

function buildDecisionPartitionInstructions(
  partition: DecisionTargetPartition,
  hasWindowsCommands: boolean,
): string {
  const label = decisionTargetGroupMeta[partition.domain].label;
  return hasWindowsCommands
    ? `Choose the one exact ${label} target in this group that matches Dan's command, or none if Dan's request is not for a target in this group. Never substitute a different target. ` +
      'If Dan gave a command clearly meant for this group that cannot match one listed target cleanly, choose windows_command_missing (missing item/ordinal/relative target), windows_command_ambiguous (matches more than one target), or windows_command_unsupported (not supported in this screen/mode/unshared tab or invalid destination). ' +
      'An explicit request for the Chat page means the full Chat page control, never the context panel or a side/split/beside Chat control unless Dan explicitly asks for side or split Chat; Search uses its listed Search rail select control. ' +
      'For an ordinal or relative reference after a "(selected)" item, count only listed items with the requested action in display order as their descriptions number them.'
    : `Choose the one exact ${label} target in this group that completely matches Dan's request, or none if no target in this group matches.`;
}

export interface JevReflexClassifierOptions {
  readonly requestTimeoutMs?: number;
  readonly maxRequestBytes?: number;
  readonly maxChoices?: number;
}

/**
 * Typed terminal status for every Windows app or internal browser command resolved on the fast Decision path.
 * Once identified as a Windows command, every status below ends the turn directly with zero PI fallback,
 * substitute, silent target change, or retry.
 */
export type WindowsCommandTerminalStatus =
  | 'completed'
  | 'missing'
  | 'ambiguous'
  | 'unsupported'
  | 'stale'
  | 'refused'
  | 'failed'
  | 'unverified';

/** Model-driven terminal command verdict when Decision identifies a Windows command that cannot execute. */
export type WindowsCommandNoExecReason = 'missing' | 'ambiguous' | 'unsupported';

export interface WindowsCommandTerminalResolution {
  readonly status: WindowsCommandTerminalStatus;
  readonly reply: string;
}

export interface WindowsCommandExtensionContext {
  readonly request: FastifyRequest;
  readonly text: string;
  readonly origin: WindowsTurnOrigin;
  readonly workspace: WorkspaceSnapshot | undefined;
  readonly tools: readonly RegisteredTool[];
  readonly sharedTab: boolean;
  readonly turnEnding: boolean;
}

/**
 * Extension hook for #2563 (`windows-app-decision.ts` / `windows-show-data.ts`) to plug additional model-driven
 * Windows app command targets (such as show-data queries or typed edits) into shared Chat & Voice fast-path routing.
 */
export type WindowsCommandTargetProvider = (
  context: WindowsCommandExtensionContext,
) => Promise<readonly ReflexTarget[]> | readonly ReflexTarget[];

export const windowsTerminalChoices = {
  missing: 'windows_command_missing',
  ambiguous: 'windows_command_ambiguous',
  unsupported: 'windows_command_unsupported',
} as const;

export interface ReflexTarget {
  readonly choice: string;
  readonly tool: RegisteredTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly description?: string;
  /**
   * True for every Windows app command (navigation, visible/recent controls, workspace windows/panel/layout,
   * internal browser opens & shared-tab actions, and future #2563 show-data/edit targets). Once identified as
   * the whole request, every outcome ends the turn cleanly with zero PI fallback, substitute, or retry.
   */
  readonly windowsCommand?: true;
  /**
   * Builds the terminal reply for Dan from the typed receipt when this action ends the turn without PI.
   * For `windowsCommand: true` targets, every outcome (`ok`, `refused`, `error`) returns a clear terminal reply.
   */
  readonly turnReply?: (outcome: ToolCallOutcome, result: unknown) => string | undefined;
  /** Typed terminal status derived from the tool outcome and receipt for `windowsCommand: true` targets. */
  readonly turnStatus?: (outcome: ToolCallOutcome, result: unknown) => WindowsCommandTerminalStatus;
  /** What a turn-ending target does, in words Decision can judge the whole message against (see `whole_request`). */
  readonly turnScope?: string;
}

export interface WindowsV2ReflexContext {
  readonly request: FastifyRequest;
  readonly channel: WindowsAppDecisionChannel;
  readonly voiceMode?: WindowsAppVoiceMode;
  readonly turnId: string;
  readonly origin: WindowsTurnOrigin;
  /** Exact untrimmed owner text so draft append/replace commands preserve leading/trailing whitespace and newlines. */
  readonly rawText?: string;
  readonly turnLedger?: WindowsAppDecisionTurnLedger;
}

export interface WindowsV2ClassificationPayload {
  readonly prepared: PreparedWindowsAppDecisionResult<ReflexDecisionRequestShape>;
  readonly rawResponse?: NativeDecisionResponseOrAnswers;
  readonly metrics: WindowsAppDecisionRequestMetrics;
}

export interface ReflexClassification {
  readonly addressed: boolean;
  readonly intent: 'action' | 'question' | 'other';
  readonly confidence: number;
  readonly needsConfirmation: boolean;
  readonly completeCommand?: boolean;
  readonly contradictedAction?: string | null;
  /** Decision's view that the message is only a single standalone command; asked for turn-ending targets. */
  readonly wholeRequest?: boolean;
  /** Raw probability for `whole_request` (0..1) so uncertain standalone-ness can refuse as ambiguous instead of falling back to PI. */
  readonly wholeRequestScore?: number;
  readonly target: ReflexTarget | null;
  /** Set when Decision identifies a Windows app or browser command that cannot execute (zero tool calls, zero PI). */
  readonly terminalCommand?: WindowsCommandNoExecReason;
  /** Set on negotiated Windows v2 turns so executeReflexAction resolves v2 control/show-data from the same Decision response. */
  readonly windowsV2?: WindowsV2ClassificationPayload;
  /** Which decision provider answered (for comparing providers in the logs). */
  readonly provider?: DecisionProviderId;
}

export interface ReflexContext {
  readonly executed?: readonly string[];
  readonly executedActions?: readonly { readonly id: string; readonly summary: string }[];
  readonly partial?: boolean;
  readonly final?: boolean;
  /** Present on Windows turns eligible for fast-path terminal command routing. */
  readonly windows?: {
    readonly surface: WindowsTurnOrigin['surface'];
    readonly sharedTab: boolean;
  };
  /** Present on Windows turns so Decision augments the same single request with #2563 v2 control/show-data questions when negotiated. */
  readonly windowsV2?: WindowsV2ReflexContext;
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
  /** The finished reply for Dan when this action (or terminal command verdict) ends the turn without PI. */
  readonly reply?: string;
  /** Typed terminal status when the Windows fast path resolved a command directly without PI. */
  readonly terminalStatus?: WindowsCommandTerminalStatus;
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
  options: JevReflexClassifierOptions = {},
): ReflexClassifier {
  const requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;
  const maxRequestBytes = options.maxRequestBytes ?? maxDecisionRequestBytes;
  const maxChoices = Math.min(maxDecisionChoices, Math.max(1, Math.floor(options.maxChoices ?? maxDecisionChoices)));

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

      const hasWindowsCommands = context?.windows !== undefined ||
        targets.some((target) => target.windowsCommand === true);
      const isStreaming = context?.executed !== undefined;
      const baseLayout = buildDecisionTargetLayout(targets, hasWindowsCommands, maxChoices);
      if (!baseLayout && !context?.windowsV2) return { failure: 'invalid_answer' };

      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      // System One questions execute independently against shared `state` only — never reference `target` or "listed choices".
      const turnScopes = targets.flatMap(({ turnReply, turnScope }) => turnReply && turnScope ? [turnScope] : []);
      const askWholeRequest = hasWindowsCommands || turnScopes.length > 0;
      const wholeRequestInstructions = turnScopes.length === 1 && !context?.windows
        ? `Looking only at state.text, is Dan's whole message only a request for Jarvis to ${turnScopes[0]}? Answer 1 only if doing exactly that leaves nothing else in the message to do. Answer 0 if the message also or instead asks for anything else, such as a search, playing something, signing in, clicking or typing on a page, another website, Chrome or another browser, an app, an answer to a question, a reminder, a later time or a condition, or if it says not to open it.`
        : 'Looking only at state.text, state.windows_surface, and state.windows_tab_shared, is Dan\'s whole message only a single standalone Jarvis Windows app or internal browser command (such as navigating Jarvis, controlling a workspace window, panel, layout, or screen control, opening one website or web address in the internal browser, or acting on the internal browser tab — including a standalone command whose target may be missing, ambiguous, or unsupported on this screen), with nothing else requested? Answer 1 if the entire message is only that standalone app or browser command. Answer 0 if the message is ordinary conversation, a question or request to read/list/describe information, external work (email, reminders, calendar, memory, web search, Chrome or another external browser, or another installed PC app), or asks for separate analysis, summary, or follow-up work in addition to or instead of an app or browser command.';

      const buildRequestForLayout = (
        layout: DecisionTargetLayout,
        stateText: string,
        includeVoiceCompleteCommand: boolean,
      ): ReflexDecisionRequestShape => {
        const questions: Record<string, unknown> = {
          addressed: {
            type: 'noul',
            instructions: 'Is Dan directly addressing Jarvis with this turn? Natural spoken continuations or brief acknowledgements followed by a request in this active chat or voice session are addressed to Jarvis.',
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
            instructions: layout.targetInstructions,
            criteria: layout.targetChoices,
          },
          ...(askWholeRequest ? {
            whole_request: {
              type: 'noul',
              instructions: wholeRequestInstructions,
            },
          } : {}),
          needs_confirmation: {
            type: 'noul',
            instructions: 'Would the requested action have an external effect or require explicit confirmation? Controlling Jarvis workspace windows and its context panel, moving the Jarvis app to one of its pages, opening, selecting or resuming an item its screen lists, opening a web address Dan wrote or spoke or a listed website in the internal browser, and non-destructive navigation/scroll/read/click/type actions on a shared internal browser tab are reversible and need no confirmation.',
          },
        };
        for (const partition of layout.partitions) {
          questions[partition.key] = {
            type: 'choice',
            instructions: buildDecisionPartitionInstructions(partition, hasWindowsCommands),
            criteria: partition.criteria,
          };
        }
        if (isStreaming || includeVoiceCompleteCommand) {
          questions.complete_command = {
            type: 'noul',
            instructions: 'Does the latest stable transcript contain a new, complete command not already listed as executed?',
          };
        }
        if (isStreaming && context?.final && context.executed!.length > 0) {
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
        return {
          model,
          state: {
            text: stateText,
            // Without this, Jev judged every voice turn as "not addressed" (L105).
            situation: 'Dan is speaking or typing directly to Jarvis in Jarvis\'s own chat or voice interface, so his requests—including brief acknowledgements or continuations—are addressed to Jarvis unless he is clearly talking to someone else. Voice transcripts can contain background speech or noise fragments.',
            ...(isStreaming ? { already_executed: context!.executed!.slice(-8) } : {}),
            ...(context?.windows ? { windows_surface: context.windows.surface, windows_tab_shared: context.windows.sharedTab } : {}),
          },
          questions,
        };
      };

      const placeholderLayout: DecisionTargetLayout = {
        targetChoices: {
          main_agent: 'Use the main Jarvis agent.',
          ...buildDecisionTerminalCriteria(hasWindowsCommands),
        },
        targetInstructions: 'Choose one exact route.',
        partitions: [],
        domainByGroupChoice: {},
      };
      const effectiveInitialLayout = baseLayout ?? placeholderLayout;
      const baseRequest = buildRequestForLayout(effectiveInitialLayout, text.trim(), false);

      const v2Context = context?.windowsV2;
      let v2Prepared: PreparedWindowsAppDecisionResult<ReflexDecisionRequestShape> | undefined;
      let activeRequest: ReflexDecisionRequestShape = baseRequest;
      let activeTargets: readonly ReflexTarget[] = targets;
      let activeChoices: Record<string, string> = effectiveInitialLayout.targetChoices;
      let activePartitions: readonly DecisionTargetPartition[] = effectiveInitialLayout.partitions;
      let activeDomainByGroupChoice: Readonly<Record<string, DecisionTargetDomain>> =
        effectiveInitialLayout.domainByGroupChoice;
      let singleAttemptOnly = false;
      let expectCompleteCommand = isStreaming;

      if (v2Context) {
        const v2OwnerText = v2Context.rawText ?? text;
        const v2CandidateBaseRequest = buildRequestForLayout(
          effectiveInitialLayout,
          v2OwnerText,
          v2Context.channel === 'voice',
        );
        let rebuiltV2Layout: DecisionTargetLayout | undefined;

        v2Prepared = prepareWindowsAppDecisionRequest(v2Context.request, v2CandidateBaseRequest, {
          text: v2OwnerText,
          channel: v2Context.channel,
          ...(v2Context.voiceMode !== undefined ? { voiceMode: v2Context.voiceMode } : {}),
          turnId: v2Context.turnId,
          origin: v2Context.origin,
          maxRequestBytes: Math.min(maxRequestBytes, DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES),
          baseTargets: targets,
          // Deduplicate v1 control/show-data targets BEFORE partitioning on eligible v2 turns only so
          // eligible turns collapse to flat when <= 255 or partition cleanly without phantom groups,
          // while ineligible v1 turns keep their untouched `#2553` layout.
          rebuildBaseRequestForTargets: (deduplicatedTargets) => {
            const rebuilt = buildDecisionTargetLayout(
              deduplicatedTargets as readonly ReflexTarget[],
              hasWindowsCommands,
              maxChoices,
            );
            if (!rebuilt) return null;
            rebuiltV2Layout = rebuilt;
            return buildRequestForLayout(rebuilt, v2OwnerText, v2Context.channel === 'voice');
          },
        });

        if (v2Prepared.status === 'error') {
          return {
            addressed: true,
            intent: 'action',
            confidence: 1,
            needsConfirmation: false,
            target: null,
            windowsV2: {
              prepared: v2Prepared,
              metrics: v2Prepared.metrics ?? measureDecisionRequest(baseRequest),
            },
          };
        }

        if (v2Prepared.status === 'eligible') {
          activeRequest = v2Prepared.request;
          activeTargets = (v2Prepared.deduplicatedBaseTargets ?? targets) as readonly ReflexTarget[];
          const chosenLayout = rebuiltV2Layout ?? effectiveInitialLayout;
          const strippedCriteria = record(record(activeRequest.questions.target)?.criteria);
          activeChoices = strippedCriteria
            ? Object.fromEntries(
              Object.entries(strippedCriteria).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            )
            : chosenLayout.targetChoices;
          activePartitions = chosenLayout.partitions.flatMap((partition) => {
            const partCriteria = record(record(activeRequest.questions[partition.key])?.criteria);
            if (!partCriteria) return [];
            return [{
              key: partition.key,
              domain: partition.domain,
              criteria: Object.fromEntries(
                Object.entries(partCriteria).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
              ),
            }];
          });
          activeDomainByGroupChoice = Object.fromEntries(
            Object.entries(chosenLayout.domainByGroupChoice).filter(([groupKey]) => Object.hasOwn(activeChoices, groupKey)),
          );
          singleAttemptOnly = true;
          expectCompleteCommand = isStreaming || v2Context.channel === 'voice';
        } else if (v2Prepared.status === 'degraded') {
          activeRequest = v2Prepared.request;
          activePartitions = [];
          activeDomainByGroupChoice = {};
          singleAttemptOnly = true;
          expectCompleteCommand = v2Context.channel === 'voice';
        } else if (!baseLayout) {
          return { failure: 'invalid_answer' };
        }
      }

      if (Object.keys(activeChoices).length > maxChoices) return { failure: 'invalid_answer' };
      for (const question of Object.values(activeRequest.questions)) {
        const q = record(question);
        const qCriteria = q?.type === 'choice' ? record(q.criteria) : undefined;
        if (qCriteria && Object.keys(qCriteria).length > maxChoices) return { failure: 'invalid_answer' };
      }
      const body = JSON.stringify(activeRequest);
      if (Buffer.byteLength(body) > maxRequestBytes) return { failure: 'invalid_answer' };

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
          if (singleAttemptOnly) {
            await response.body?.cancel().catch(() => {});
            return jevFailureFromStatus(429);
          }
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

      if (v2Prepared?.status === 'degraded') {
        const degradedAddressed = answer(answers, 'addressed', 'noul')?.noul;
        const degradedComplete = expectCompleteCommand
          ? answer(answers, 'complete_command', 'noul')?.noul
          : undefined;
        return {
          addressed: validProbability(degradedAddressed) ? degradedAddressed >= reflexAddressedThreshold : true,
          intent: 'action',
          confidence: 1,
          needsConfirmation: false,
          ...(validProbability(degradedComplete)
            ? { completeCommand: degradedComplete >= reflexCompleteCommandThreshold }
            : {}),
          target: null,
          windowsV2: {
            prepared: v2Prepared,
            rawResponse: { answers },
            metrics: v2Prepared.metrics,
          },
        };
      }

      const addressed = answer(answers, 'addressed', 'noul')?.noul;
      const intentAnswer = answer(answers, 'intent', 'choice');
      const routeAnswer = answer(answers, 'target', 'choice');
      const confirmation = answer(answers, 'needs_confirmation', 'noul')?.noul;
      const wholeRequest = Object.hasOwn(activeRequest.questions, 'whole_request')
        ? answer(answers, 'whole_request', 'noul')?.noul
        : undefined;
      const completeCommand = expectCompleteCommand
        ? answer(answers, 'complete_command', 'noul')?.noul
        : undefined;
      const contradictionAnswer = isStreaming && context?.final && context.executed!.length > 0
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
          (expectCompleteCommand && !validProbability(completeCommand)) ||
          (Object.hasOwn(activeRequest.questions, 'whole_request') && !validProbability(wholeRequest)) ||
          (isStreaming && context?.final && context.executed!.length > 0 &&
           (selectedContradiction === undefined || validContradictionConfidence === undefined)) ||
          (intent !== 'action' && intent !== 'question' && intent !== 'other') ||
          !validProbability(intentAnswer?.confidence) ||
          typeof choice !== 'string' || !Object.hasOwn(activeChoices, choice) ||
          !validProbability(routeConfidence)) {
        return { failure: 'invalid_answer' };
      }

      if (isStreaming && context?.final && context.executed!.length > 0 &&
          validContradictionConfidence !== undefined &&
          validContradictionConfidence < jevChoiceConfidenceThreshold) {
        selectedContradiction = 'none';
      }
      const completeCommandScore = validProbability(completeCommand) ? completeCommand : undefined;
      let resolvedChoice: string | undefined = choice;
      let resolvedConfidence = routeConfidence;
      let terminalCommand: WindowsCommandNoExecReason | undefined =
        choice === windowsTerminalChoices.missing ? 'missing'
          : choice === windowsTerminalChoices.ambiguous ? 'ambiguous'
            : choice === windowsTerminalChoices.unsupported ? 'unsupported'
              : undefined;

      if (activePartitions.length > 0) {
        const partitionSelections: Array<{
          readonly domain: DecisionTargetDomain;
          readonly choice: string;
          readonly confidence: number;
        }> = [];
        for (const partition of activePartitions) {
          const partAnswer = answer(answers, partition.key, 'choice');
          const partChoice = partAnswer?.choice;
          const partConfidence = partAnswer?.confidence;
          if (typeof partChoice !== 'string' || !Object.hasOwn(partition.criteria, partChoice) ||
              !validProbability(partConfidence)) {
            return { failure: 'invalid_answer' };
          }
          partitionSelections.push({ domain: partition.domain, choice: partChoice, confidence: partConfidence });
        }
        const selectedDomain = activeDomainByGroupChoice[choice];
        if (selectedDomain) {
          const isTerminal = (candidate: string): boolean =>
            candidate === windowsTerminalChoices.missing ||
            candidate === windowsTerminalChoices.ambiguous ||
            candidate === windowsTerminalChoices.unsupported;
          const inDomain = partitionSelections.filter((p) => p.domain === selectedDomain);
          const concreteInDomain = inDomain.filter((p) => p.choice !== 'none' && !isTerminal(p.choice));
          const otherConcrete = partitionSelections.some(
            (p) => p.domain !== selectedDomain && p.choice !== 'none' && !isTerminal(p.choice) && p.confidence >= jevChoiceConfidenceThreshold,
          );
          const ambiguousInDomain = inDomain.some(
            (p) => p.choice === windowsTerminalChoices.ambiguous && p.confidence >= jevChoiceConfidenceThreshold,
          );
          if (otherConcrete || ambiguousInDomain || concreteInDomain.length > 1) {
            resolvedChoice = undefined;
            terminalCommand = hasWindowsCommands ? 'ambiguous' : undefined;
          } else if (concreteInDomain.length === 1) {
            const picked = concreteInDomain[0]!;
            resolvedChoice = picked.choice;
            resolvedConfidence = Math.min(routeConfidence, picked.confidence);
          } else {
            resolvedChoice = undefined;
            if (hasWindowsCommands) {
              const terminalPriority: readonly WindowsCommandNoExecReason[] = ['ambiguous', 'unsupported', 'missing'];
              terminalCommand = terminalPriority.find((reason) =>
                inDomain.some((p) => p.choice === windowsTerminalChoices[reason]),
              ) ?? 'missing';
            }
          }
        }
      }

      const target = !resolvedChoice || resolvedChoice === 'main_agent' || terminalCommand !== undefined
        ? null
        : activeTargets.find((item) => item.choice === resolvedChoice) ?? null;
      return {
        addressed: addressed >= reflexAddressedThreshold,
        intent,
        confidence: Math.min(intentAnswer.confidence, resolvedConfidence),
        needsConfirmation: confirmation >= reflexConfirmationThreshold,
        ...(completeCommandScore === undefined ? {} : { completeCommand: completeCommandScore >= reflexCompleteCommandThreshold }),
        ...(validProbability(wholeRequest) ? {
          wholeRequest: wholeRequest >= reflexCompleteCommandThreshold,
          wholeRequestScore: wholeRequest,
        } : {}),
        ...(selectedContradiction === undefined ? {} : {
          contradictedAction: selectedContradiction === 'none' ? null : selectedContradiction,
        }),
        ...(terminalCommand ? { terminalCommand } : {}),
        ...(v2Prepared?.status === 'eligible' ? {
          windowsV2: {
            prepared: v2Prepared,
            rawResponse: { answers },
            metrics: v2Prepared.metrics,
          },
        } : {}),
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

export function windowsNoExecReply(status: WindowsCommandNoExecReason, surface?: WindowsTurnOrigin['surface']): string {
  if (status === 'missing') return 'I could not find that target on the current screen, so nothing was changed.';
  if (status === 'ambiguous') return 'That command is ambiguous on the current screen, so I did not act. Please specify which target you want.';
  return surface === 'widget'
    ? 'That command is not supported in the compact widget, so nothing was changed.'
    : 'That Windows app or browser command is not supported here, so nothing was changed.';
}

function windowsNoExecAction(
  terminalStatus: WindowsCommandNoExecReason | 'refused',
  reason: WindowsCommandNoExecReason | 'confirmation_required',
  reply: string,
  note: string,
): ReflexActionResult {
  return {
    tool: 'windows_command',
    arguments: { status: 'refused', reason },
    result: { status: 'refused', reason, refused: reply },
    outcome: 'refused',
    terminalStatus,
    reply,
    note,
  };
}

const reflexWholeRequestNegativeThreshold = 0.1;

function isWholeRequestUncertain(classification: ReflexClassification): boolean {
  return classification.wholeRequest !== true &&
    typeof classification.wholeRequestScore === 'number' &&
    classification.wholeRequestScore > reflexWholeRequestNegativeThreshold &&
    classification.wholeRequestScore < reflexCompleteCommandThreshold;
}

/**
 * Resolves an identified Windows app command that cannot execute (missing, ambiguous, unsupported,
 * confirmation-required, or low-confidence command selection) into a clear terminal result with
 * zero tool dispatches and zero PI fallback.
 */
function resolveWindowsNoExecTerminal(
  classification: ReflexClassification | null,
  signal: AbortSignal,
  mode: 'partial' | 'final' | 'undo',
): ReflexActionResult | null {
  if (mode !== 'final' || signal.aborted || !classification) return null;
  if (!classification.addressed || classification.intent !== 'action' || classification.completeCommand === false) return null;
  const origin = windowsTurn.getStore();
  if (classification.terminalCommand) {
    if (classification.wholeRequest !== true) {
      if (isWholeRequestUncertain(classification)) {
        const reply = windowsNoExecReply('ambiguous', origin?.surface);
        return windowsNoExecAction(
          'ambiguous',
          'ambiguous',
          reply,
          `Fast path resolved uncertain Windows command as ambiguous without running a tool: ${reply}`,
        );
      }
      // Genuine separate analysis or non-command request stays on PI.
      return null;
    }
    const reason: WindowsCommandNoExecReason = classification.confidence >= jevChoiceConfidenceThreshold
      ? classification.terminalCommand
      : 'ambiguous';
    const reply = windowsNoExecReply(reason, origin?.surface);
    return windowsNoExecAction(
      reason,
      reason,
      reply,
      `Fast path resolved Windows command as ${reason} without running a tool: ${reply}`,
    );
  }
  if (classification.target?.windowsCommand !== true) return null;
  if (classification.wholeRequest !== true) {
    if (isWholeRequestUncertain(classification)) {
      const reply = windowsNoExecReply('ambiguous', origin?.surface);
      return windowsNoExecAction(
        'ambiguous',
        'ambiguous',
        reply,
        `Fast path resolved uncertain Windows command as ambiguous without running a tool: ${reply}`,
      );
    }
    // Genuine separate analysis beyond the single app command stays on PI.
    return null;
  }
  if (classification.needsConfirmation) {
    const reply = 'I did not run that command because it requires explicit confirmation. Nothing was changed.';
    return windowsNoExecAction(
      'refused',
      'confirmation_required',
      reply,
      `Fast path refused Windows command (confirmation required) without running a tool: ${reply}`,
    );
  }
  if (classification.confidence < jevChoiceConfidenceThreshold) {
    const reply = windowsNoExecReply('ambiguous', origin?.surface);
    return windowsNoExecAction(
      'ambiguous',
      'ambiguous',
      reply,
      `Fast path resolved Windows command as ambiguous (low confidence) without running a tool: ${reply}`,
    );
  }
  return null;
}

function mapWindowsV2ErrorTerminalStatus(error: WindowsAppDecisionExecutionError): WindowsCommandTerminalStatus {
  if (error.dispatchState === 'uncertain' || error.outcomeUnknown === true) return 'unverified';
  switch (error.code) {
    case 'stale':
      return 'stale';
    case 'ambiguous':
      return 'ambiguous';
    case 'unsupported':
      return 'unsupported';
    case 'refused':
      return 'refused';
    case 'unavailable':
      return error.reason === 'target_not_visible' ||
        error.reason === 'not_found' ||
        error.reason === 'target_not_advertised'
        ? 'missing'
        : 'failed';
    case 'failed':
    default:
      return 'failed';
  }
}

function windowsV2ControlReply(
  outcome: Extract<WindowsAppDecisionTurnOutcome, { kind: 'control_applied' }>,
  prepared: WindowsV2ClassificationPayload['prepared'],
): string {
  const action = outcome.plan.command.action;
  const boundTargets = prepared.status === 'eligible'
    ? [...prepared.binding.controlContext.targets, ...(prepared.binding.controlContext.recent ?? [])]
    : [];
  const label = boundTargets.find((entry) => entry.ref === outcome.receipt.ref)?.label?.trim();
  const safeTarget = label && label.length <= 120 ? label : 'that control';
  switch (action) {
    case 'activate':
      return `Activated ${safeTarget}.`;
    case 'enable':
      return `Turned on ${safeTarget}.`;
    case 'disable':
      return `Turned off ${safeTarget}.`;
    case 'grow':
      return `Made ${safeTarget} larger.`;
    case 'shrink':
      return `Made ${safeTarget} smaller.`;
    case 'move-before':
      return `Moved ${safeTarget} earlier in the layout.`;
    case 'move-after':
      return `Moved ${safeTarget} later in the layout.`;
    case 'append':
      return `Added text to ${safeTarget}.`;
    case 'replace':
      return `Updated text in ${safeTarget}.`;
    case 'save':
      return `Saved ${safeTarget}.`;
    case 'select':
      return `Selected ${safeTarget}.`;
    case 'resume':
      return `Resumed ${safeTarget}.`;
    case 'open':
    default:
      return `Opened ${safeTarget}.`;
  }
}

function windowsV2ErrorOutcomeAndStatus(error: WindowsAppDecisionExecutionError): {
  readonly terminalStatus: WindowsCommandTerminalStatus;
  readonly outcome: ToolCallOutcome;
  readonly status: 'refused' | 'unverified' | 'failed';
} {
  const terminalStatus = mapWindowsV2ErrorTerminalStatus(error);
  if (terminalStatus === 'unverified') {
    return { terminalStatus, outcome: 'error', status: 'unverified' };
  }
  const outcome: ToolCallOutcome = error.code === 'failed' || error.code === 'unavailable' ? 'error' : 'refused';
  return { terminalStatus, outcome, status: outcome === 'refused' ? 'refused' : 'failed' };
}

function windowsV2ErrorResult(error: WindowsAppDecisionExecutionError): ReflexActionResult {
  const { terminalStatus, outcome, status } = windowsV2ErrorOutcomeAndStatus(error);
  return {
    tool: error.dispatched ? 'workspace_command' : 'windows_command',
    arguments: { redacted: true, status, reason: error.reason },
    result: outcome === 'refused'
      ? { redacted: true, status: 'refused', reason: error.reason, refused: error.message, dispatched: error.dispatched }
      : { redacted: true, status, reason: error.reason, dispatched: error.dispatched },
    outcome,
    terminalStatus,
    reply: error.message,
    note: `Fast path resolved Windows v2 command as ${terminalStatus} (${error.reason}): ${error.message}`,
  };
}

async function recordWindowsV2Audit(
  request: FastifyRequest,
  messageId: string,
  source: 'chat' | 'voice',
  activityId: string,
  activityMessage: { readonly messageId?: string },
  auditArguments: Readonly<Record<string, unknown>>,
  auditResult: Readonly<Record<string, unknown>>,
  outcome: ToolCallOutcome,
): Promise<boolean> {
  if (!request.server.toolCallStore) return true;
  try {
    await request.server.toolCallStore.record({
      messageId,
      tool: 'workspace_command',
      arguments: auditArguments,
      result: auditResult,
      outcome,
    });
    return true;
  } catch {
    request.server.jarvisActivityHub.publish({ type: 'failed', activityId, source, ...activityMessage });
    return false;
  }
}

async function executeWindowsV2ReflexAction(
  v2: WindowsV2ClassificationPayload,
  request: FastifyRequest,
  messageId: string,
  signal: AbortSignal,
  turnLedger?: WindowsAppDecisionTurnLedger,
): Promise<{ readonly handled: false } | { readonly handled: true; readonly result: ReflexActionResult | null }> {
  if (signal.aborted) return { handled: true, result: null };
  if (v2.prepared.status === 'error') {
    return { handled: true, result: windowsV2ErrorResult(v2.prepared.error) };
  }
  if (v2.prepared.status === 'ineligible') {
    return { handled: false };
  }

  const source: 'chat' | 'voice' = request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat';
  const activityId = randomUUID();
  const activityMessage = /^[1-9][0-9]{0,18}$/.test(messageId) && BigInt(messageId) <= 9223372036854775807n
    ? { messageId } : {};

  let outcome: WindowsAppDecisionTurnOutcome;
  try {
    outcome = await executeWindowsAppDecisionOutcome(
      request,
      v2.prepared,
      v2.rawResponse,
      signal,
      {
        timeZone: request.server.ownerTimeZone ?? 'Europe/Copenhagen',
        turnLedger: turnLedger ?? request.server.windowsAppTurnLedger,
      },
    );
  } catch {
    if (signal.aborted) return { handled: true, result: null };
    return {
      handled: true,
      result: {
        tool: 'windows_command',
        arguments: { redacted: true, status: 'failed', reason: 'unexpected_error' },
        result: { redacted: true, status: 'failed', reason: 'unexpected_error' },
        outcome: 'error',
        terminalStatus: 'failed',
        reply: 'The Windows app command failed unexpectedly. Nothing was retried.',
        note: 'Fast path failed to execute Windows v2 command unexpectedly.',
      },
    };
  }

  if (outcome.kind === 'noncommand') {
    return { handled: false };
  }
  if (outcome.kind === 'pi_analysis' || outcome.kind === 'deferred_partial') {
    return { handled: true, result: null };
  }
  if (outcome.kind === 'error') {
    if (outcome.dispatched) {
      const { outcome: toolOutcome, status } = windowsV2ErrorOutcomeAndStatus(outcome);
      await recordWindowsV2Audit(
        request, messageId, source, activityId, activityMessage,
        { redacted: true, operation: 'windows_v2', reason: outcome.reason },
        { redacted: true, status, reason: outcome.reason, dispatchState: outcome.dispatchState },
        toolOutcome,
      );
      if (toolOutcome === 'error') request.server.systemHealthDiagnostics.record('failed');
    }
    return { handled: true, result: windowsV2ErrorResult(outcome) };
  }

  request.server.jarvisActivityHub.publish({
    type: 'tool-call-started', activityId, source, toolName: 'workspace_command', ...activityMessage,
  });

  if (outcome.kind === 'control_applied') {
    // Privacy: audit stores only redacted structural metadata, never draft text or selection match.
    const auditArgs = {
      redacted: true,
      operation: 'control',
      action: outcome.plan.command.action,
      ref: outcome.plan.command.ref,
    };
    const auditResult = {
      redacted: true,
      applied: true,
      action: outcome.receipt.action,
      ref: outcome.receipt.ref,
      ...(outcome.receipt.revision !== undefined ? { revision: outcome.receipt.revision } : {}),
    };
    const recorded = await recordWindowsV2Audit(
      request, messageId, source, activityId, activityMessage, auditArgs, auditResult, 'ok',
    );
    if (!recorded) {
      return {
        handled: true,
        result: {
          tool: 'workspace_command',
          arguments: auditArgs,
          result: auditResult,
          outcome: 'error',
          terminalStatus: 'unverified',
          reply: 'I ran that Windows command, but could not record its result, so I cannot confirm its status. I did not try again.',
          note: 'Windows v2 control may have completed, but its result could not be recorded.',
        },
      };
    }
    request.server.jarvisActivityHub.publish({
      type: 'tool-call-finished', activityId, source, toolName: 'workspace_command', outcome: 'ok', ...activityMessage,
    });
    const reply = windowsV2ControlReply(outcome, v2.prepared);
    const note = `Windows v2 control (${outcome.plan.command.action}) applied: ${reply}`;
    return {
      handled: true,
      result: {
        tool: 'workspace_command',
        arguments: auditArgs,
        result: auditResult,
        outcome: 'ok',
        note,
        ...(outcome.separatePiAnalysisRequested ? {} : { reply, terminalStatus: 'completed' as const }),
      },
    };
  }

  // outcome.kind === 'show_data_applied'
  // Privacy: audit stores only redacted topic/period/scope/filter metadata, never notePath or availability slots.
  const showReq = outcome.plan.request;
  const auditArgs = {
    redacted: true,
    operation: 'show-data',
    topic: showReq.topic,
    ...('period' in showReq && showReq.period !== undefined ? { period: showReq.period } : {}),
    ...('scope' in showReq && showReq.scope !== undefined ? { scope: showReq.scope } : {}),
    ...('filter' in showReq && showReq.filter !== undefined ? { filter: showReq.filter } : {}),
  };
  const auditResult = {
    redacted: true,
    applied: true,
    topic: outcome.receipt.topic,
    intent: outcome.intent,
  };
  const recorded = await recordWindowsV2Audit(
    request, messageId, source, activityId, activityMessage, auditArgs, auditResult, 'ok',
  );
  if (!recorded) {
    return {
      handled: true,
      result: {
        tool: 'workspace_command',
        arguments: auditArgs,
        result: auditResult,
        outcome: 'error',
        terminalStatus: 'unverified',
        reply: 'I opened that Windows data view, but could not record its result, so I cannot confirm its status. I did not try again.',
        note: 'Windows v2 show-data may have completed, but its result could not be recorded.',
      },
    };
  }
  request.server.jarvisActivityHub.publish({
    type: 'tool-call-finished', activityId, source, toolName: 'workspace_command', outcome: 'ok', ...activityMessage,
  });
  const reply = outcome.answer.trim() || `Showed ${showReq.topic} in the Windows app.`;
  const note = `Windows v2 show-data (${showReq.topic}) applied: ${reply}`;
  return {
    handled: true,
    result: {
      tool: 'workspace_command',
      arguments: auditArgs,
      result: auditResult,
      outcome: 'ok',
      note,
      ...(outcome.separatePiAnalysisRequested ? {} : { reply, terminalStatus: 'completed' as const }),
    },
  };
}

export async function executeReflexAction(
  classification: ReflexClassification | null,
  request: FastifyRequest,
  messageId: string,
  signal: AbortSignal,
  mode: 'partial' | 'final' | 'undo' = 'final',
  options?: { readonly turnLedger?: WindowsAppDecisionTurnLedger },
): Promise<ReflexActionResult | null> {
  if (signal.aborted || !request.principal || !request.server.toolCallStore) return null;
  if (classification?.windowsV2) {
    const v2Outcome = await executeWindowsV2ReflexAction(
      classification.windowsV2,
      request,
      messageId,
      signal,
      options?.turnLedger,
    );
    if (v2Outcome.handled) return v2Outcome.result;
  }
  const noExecTerminal = resolveWindowsNoExecTerminal(classification, signal, mode);
  if (noExecTerminal) return noExecTerminal;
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
    const fallbackReply = target.windowsCommand
      ? 'I ran that command, but could not record its result, so I cannot confirm its status. I did not try again.'
      : undefined;
    return {
      tool: target.tool.name,
      arguments: target.arguments,
      result,
      outcome: 'error',
      note: `Reflex action ${target.tool.name} may have completed, but its result could not be recorded. Check its status before retrying.`,
      ...(fallbackReply ? { reply: fallbackReply, terminalStatus: 'unverified' as const } : {}),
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
  const terminalStatus = target.turnStatus?.(outcome, result);
  return {
    tool: target.tool.name,
    arguments: target.arguments,
    result,
    outcome,
    note: `Reflex already did ${target.description ?? target.tool.name} (${outcome}): ${confirmation}`,
    ...(reply ? { reply } : {}),
    ...(terminalStatus ? { terminalStatus } : {}),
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
  if (!request.principal) return 'unauthorized';
  if (!request.server.toolCallStore) return 'audit_unavailable';
  if (!classification.addressed) return 'not_addressed';
  if (classification.intent !== 'action') return 'not_action';
  if (classification.completeCommand === false) return 'incomplete_command';
  if (classification.confidence < jevChoiceConfidenceThreshold) return 'low_confidence';
  if (classification.needsConfirmation) return 'confirmation_required';
  if (!target) return 'no_target';
  // A turn-ending target never runs for part of a message: the rest would be lost with PI never starting.
  if (target.turnReply && classification.wholeRequest !== true) return 'partial_request';
  if (!modeSafe) return 'unsafe_target';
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
    tool: action?.tool ?? classification?.target?.tool.name ?? (classification?.terminalCommand ? 'windows_command' : 'none'),
    confidence: confidence < 0.5 ? '<0.5' : confidence <= 0.8 ? '0.5–0.8' : '>0.8',
    completeCommand: classification ? source === 'voice-partial'
      ? classification.completeCommand === true : classification.completeCommand !== false : false,
    executed: action?.outcome === 'ok',
    reason: reason ?? (action ? (action.outcome === 'ok' ? 'executed' : (action.terminalStatus ?? action.outcome)) :
      reflexSkipReason(classification, request, signal, source === 'voice-partial' ? 'partial' : 'final') ?? 'execution_failed'),
    ...(action?.terminalStatus ? { terminalStatus: action.terminalStatus } : {}),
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
   * by itself, so the whole message, with what he attached, reaches PI.
   */
  readonly turnEnding?: boolean;
  /** Optional additive Windows command targets supplied by future #2563 modules (show-data/edits). */
  readonly extraWindowsTargets?: WindowsCommandTargetProvider;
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
  const tools = request.server.jarvisTools.list();
  const sharedTab = request.sharedScreenContext?.windowsTab !== undefined;
  const turnEnding = options.turnEnding !== false;
  // On Windows desktop/browser turns (not the compact widget, and not when another non-browser screen is required),
  // expose all allowed web destinations (trusted sites + any explicit URLs in the message) as typed choices so Decision
  // decides semantically with zero language-phrase matching. When a tab is shared, also expose browser_shared_page.
  const canOpenWeb = windows && turnEnding && (sharedTab || !request.requireSharedScreenContext) &&
    origin?.surface !== 'widget';
  const webDestinations = canOpenWeb ? listWindowsWebDestinations(browserGoal) : [];
  const browserTarget = !windows || sharedTab;
  const extraTargets = origin !== undefined && windows && turnEnding && options.extraWindowsTargets
    ? await options.extraWindowsTargets({ request, origin, sharedTab, workspace, tools, text: browserGoal ?? '', turnEnding })
    : undefined;
  return createReflexTargets(
    tools, taskIds, browserTarget ? browserGoal : undefined, workspace,
    // Never run hardcoded English/Danish app-name regex scraping on Windows turns.
    windows ? '' : requestedAppName(browserGoal),
    windows ? {
      windows: true,
      turnEnding,
      health: request.server.jarvisTools.get('health_query')?.moduleId === 'health',
      ...(sharedTab ? { sharedTab: true } : {}),
      ...(webDestinations.length > 0 ? { webDestinations } : {}),
      ...(extraTargets && extraTargets.length > 0 ? { extraTargets } : {}),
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
  /** True when the turn may end directly on the fast path (false when attachments/chosen pictures must reach PI). */
  readonly turnEnding?: boolean;
  /** Allowed web destinations Decision may open (trusted sites plus any explicit URLs in the message). */
  readonly webDestinations?: readonly WebDestination[];
  /** An internal browser tab is shared with this turn, so a browser page task acts on its current page. */
  readonly sharedTab?: boolean;
  /** Additive Windows command targets supplied by future #2563 modules (show-data/edits). */
  readonly extraTargets?: readonly ReflexTarget[];
}

/**
 * Classifies a web-open receipt into a terminal status and plain reply. Always returns a clear terminal result —
 * never falls back to PI or retries silently.
 */
export function webOpenTerminal(name: string, outcome: ToolCallOutcome, result: unknown): WindowsCommandTerminalResolution {
  const value = record(result);
  if (outcome === 'ok') {
    if (value?.status === 'completed' && value.navigated === true) {
      return { status: 'completed', reply: `Opened ${name}.` };
    }
    if (value?.status === 'unverified' && value.navigated === true) {
      const stop = value.interstitial === 'login' ? 'a sign-in page'
        : value.interstitial === 'consent' ? 'a consent page'
          : value.interstitial === 'error' ? 'an error page' : undefined;
      return {
        status: 'unverified',
        reply: stop
          ? `Opened ${name}, but it is showing ${stop}. I left it there without clicking anything.`
          : `Opened ${name}, but I could not confirm that the right page loaded. I did nothing else.`,
      };
    }
    return {
      status: 'unverified',
      reply: `I asked the browser to open ${name}, but could not confirm that it did. I did not try again; check the browser first.`,
    };
  }
  if (outcome === 'error') {
    if (typeof value?.failure === 'string' && value.failure.startsWith('Opened ')) {
      // The open was confirmed; only the read after it failed or ran out of time.
      return {
        status: 'unverified',
        reply: /time limit/u.test(value.failure)
          ? `Opened ${name}, but the page did not finish loading in time for me to check it. I did nothing else and did not try again.`
          : `Opened ${name}, but I could not read the page to confirm it loaded. I did nothing else and did not try again.`,
      };
    }
    if (value?.outcomeUnknown === true) {
      return {
        status: 'unverified',
        reply: `I asked the browser to open ${name}, but it did not confirm, so I cannot tell whether it opened. I did not try again; check the browser first.`,
      };
    }
    return {
      status: 'failed',
      reply: `I could not open ${name}: the browser did not accept the request.`,
    };
  }
  const refusal = typeof value?.refused === 'string' && value.refused.trim() ? value.refused.trim() : undefined;
  const status: WindowsCommandTerminalStatus = /stale|changed|snapshot/iu.test(refusal ?? '') ? 'stale'
    : /widget|compact|no internal browser|not available|not supported|unsupported|has not reported/iu.test(refusal ?? '') ? 'unsupported'
      : 'refused';
  return {
    status,
    reply: refusal
      ? `I did not open ${name}: ${refusal}`
      : `I did not open ${name} because the request was refused. Nothing was changed.`,
  };
}

/** What Dan hears after the fast path attempted to open a web destination, from the receipt alone. */
export function webOpenReply(name: string, outcome: ToolCallOutcome, result: unknown): string {
  return webOpenTerminal(name, outcome, result).reply;
}

const browserActionOutcomeReplies: Readonly<Record<BrowserActionOutcome, string>> = {
  scrolled_down: 'Scrolled down on the shared browser page.',
  scrolled_up: 'Scrolled up on the shared browser page.',
  at_bottom: 'The shared browser page is already at the bottom, so nothing was scrolled.',
  at_top: 'The shared browser page is already at the top, so nothing was scrolled.',
  scroll_down_unverified: 'I sent one scroll down command on the shared browser page, but could not verify movement. I did not scroll again.',
  scroll_up_unverified: 'I sent one scroll up command on the shared browser page, but could not verify movement. I did not scroll again.',
  clicked: 'Clicked the requested control on the shared browser page.',
  click_unchanged: 'I clicked the requested control once on the shared browser page, but the page did not appear to change. I did not click it again.',
  verified: 'Completed the requested action on the shared browser page.',
  observed: 'Read the shared browser page without changing anything.',
  acted_unverified: 'I acted on the shared browser page, but could not confirm the result. I did not try again.',
  not_completed: 'I could not complete that on the shared browser page. I did not try again.',
};

/**
 * Classifies a shared internal browser page task receipt into a terminal status and concise server-authored reply.
 * Never echoes untrusted observed page text or element labels from `BrowserTaskResult.result` / `observed`.
 */
export function browserSharedTerminal(outcome: ToolCallOutcome, result: unknown): WindowsCommandTerminalResolution {
  const value = record(result);
  if (outcome === 'ok') {
    const actionOutcome = typeof value?.actionOutcome === 'string' &&
      Object.hasOwn(browserActionOutcomeReplies, value.actionOutcome)
      ? value.actionOutcome as BrowserActionOutcome
      : undefined;
    if (value?.status === 'completed') {
      if (actionOutcome) return { status: 'completed', reply: browserActionOutcomeReplies[actionOutcome] };
      if (value.navigated === true) {
        return { status: 'completed', reply: 'Opened the requested page in the shared browser tab.' };
      }
      if (value.acted === false) {
        return { status: 'completed', reply: browserActionOutcomeReplies.observed };
      }
      return { status: 'completed', reply: browserActionOutcomeReplies.verified };
    }
    if (value?.status === 'unverified') {
      if (actionOutcome) return { status: 'unverified', reply: browserActionOutcomeReplies[actionOutcome] };
      if (value.interstitial === 'login') {
        return { status: 'unverified', reply: 'Reached a sign-in page in the shared browser tab and stopped before acting.' };
      }
      if (value.interstitial === 'consent') {
        return { status: 'unverified', reply: 'Reached a consent page in the shared browser tab and stopped before acting.' };
      }
      if (value.interstitial === 'error') {
        return { status: 'unverified', reply: 'Reached an error page in the shared browser tab and stopped before acting.' };
      }
      if (value.acted === false) {
        return { status: 'unverified', reply: 'I could not verify the shared browser page, so nothing was changed.' };
      }
      return { status: 'unverified', reply: browserActionOutcomeReplies.acted_unverified };
    }
    if (value?.status === 'not_completed') {
      if (actionOutcome) return { status: 'failed', reply: browserActionOutcomeReplies[actionOutcome] };
      if (value.acted === false) {
        return { status: 'failed', reply: 'I could not complete that on the shared browser page, so nothing was changed.' };
      }
      return { status: 'failed', reply: browserActionOutcomeReplies.not_completed };
    }
    return { status: 'unverified', reply: 'I could not confirm the result on the shared browser page. I did not try again.' };
  }
  if (outcome === 'refused') {
    const refusal = typeof value?.refused === 'string' && value.refused.trim() ? value.refused.trim() : undefined;
    const status: WindowsCommandTerminalStatus = /stale|changed|snapshot/iu.test(refusal ?? '') ? 'stale'
      : /not shared|no shared|not supported|unsupported|widget/iu.test(refusal ?? '') ? 'unsupported'
        : 'refused';
    return {
      status,
      reply: refusal ?? 'I could not run that command on the shared browser page because it was refused. Nothing was changed.',
    };
  }
  const failure = typeof value?.failure === 'string' && value.failure.trim() ? value.failure.trim() : undefined;
  if (value?.outcomeUnknown === true) {
    return { status: 'unverified', reply: failure ?? 'I could not confirm whether the browser command completed. I did not try again.' };
  }
  return { status: 'failed', reply: failure ?? 'The browser command failed. I did not try again.' };
}

/**
 * Maps real Windows client and broker refusal receipts (preserving v1 and `df73dd0ae` receipts) into typed terminal
 * statuses without utterance heuristics.
 */
function classifyWorkspaceRefusalStatus(refusal: string | undefined): WindowsCommandTerminalStatus {
  if (!refusal) return 'refused';
  if (/^The screen changed\b/u.test(refusal) ||
      /\b(?:changed before|is no longer (?:on screen|visible|shown|in edit mode|open|active|available)|are no longer available|no longer exists|has closed|is closed)\b/iu.test(refusal)) {
    return 'stale';
  }
  if (/^The screen does not offer\b/u.test(refusal)) {
    return 'missing';
  }
  if (/^Only a visible\b/u.test(refusal) ||
      /\b(?:is not available|is unavailable|are unavailable|is not supported|not supported)\b/iu.test(refusal)) {
    return 'unsupported';
  }
  return 'refused';
}

/** Classifies a workspace_command receipt into a terminal status and plain reply. */
export function workspaceCommandTerminal(
  targetLabel: string,
  arguments_: Record<string, unknown>,
  outcome: ToolCallOutcome,
  result: unknown,
): WindowsCommandTerminalResolution {
  const value = record(result);
  if (outcome === 'ok') {
    if (value?.applied === true) {
      const operation = typeof arguments_.operation === 'string' ? arguments_.operation : '';
      if (operation === 'navigate') {
        const section = typeof arguments_.section === 'string' ? arguments_.section : undefined;
        return {
          status: 'completed',
          reply: section ? `Opened ${section} in Settings.` : `Opened ${targetLabel}.`,
        };
      }
      if (operation === 'control') {
        const action = arguments_.action === 'select' ? 'Selected'
          : arguments_.action === 'resume' ? 'Resumed' : 'Opened';
        return { status: 'completed', reply: `${action} ${targetLabel}.` };
      }
      if (operation === 'context-panel') {
        return {
          status: 'completed',
          reply: arguments_.action === 'close' ? 'Closed the context panel.' : 'Opened the context panel.',
        };
      }
      if (operation === 'layout') {
        return {
          status: 'completed',
          reply: arguments_.arrangement === 'tiled'
            ? 'Arranged the workspace windows side by side.'
            : 'Layered the workspace windows.',
        };
      }
      const verb = operation === 'close' ? 'Closed'
        : operation === 'focus' ? 'Focused'
          : operation === 'minimise' ? 'Minimised'
            : operation === 'restore' ? 'Restored'
              : operation === 'resize' ? 'Resized'
                : 'Opened';
      return { status: 'completed', reply: `${verb} ${targetLabel}.` };
    }
    return {
      status: 'unverified',
      reply: 'I sent that Windows app command, but could not confirm that it was applied. I did not try again.',
    };
  }
  if (outcome === 'refused') {
    const refusal = typeof value?.refused === 'string' && value.refused.trim() ? value.refused.trim() : undefined;
    return {
      status: classifyWorkspaceRefusalStatus(refusal),
      reply: refusal ?? 'I could not run that Windows app command because it was refused. Nothing was changed.',
    };
  }
  const failure = typeof value?.failure === 'string' && value.failure.trim() ? value.failure.trim() : undefined;
  if (value?.outcomeUnknown === true) {
    return {
      status: 'unverified',
      reply: failure ?? 'I sent that Windows app command, but could not confirm whether it was applied. I did not try again.',
    };
  }
  return { status: 'failed', reply: failure ?? 'The Windows app command failed. Nothing was retried.' };
}

/**
 * Opening one of the allowed web destinations in the internal browser, through the normal browser_do tool. Both
 * current/shared-tab and new-tab variants are exposed as distinct typed choices so Decision decides semantically
 * without any phrase regexes.
 */
function createWebDestinationTargets(tool: RegisteredTool, windows: WindowsReflexOptions): ReflexTarget[] {
  const destinations = windows.webDestinations;
  if (!destinations || destinations.length === 0) return [];
  const targets: ReflexTarget[] = [];
  for (const destination of destinations) {
    const currentScope = `open ${destination.name} (${destination.url}) in the Jarvis internal browser${windows.sharedTab ? ', in the tab Dan shared with this turn' : ''}`;
    targets.push({
      choice: `open_web_${destination.id}`,
      tool,
      windowsCommand: true,
      arguments: { goal: `Open ${destination.url}`, url: destination.url },
      description: `${currentScope}, and nothing more`,
      turnScope: currentScope,
      turnReply: (outcome, result) => webOpenTerminal(destination.name, outcome, result).reply,
      turnStatus: (outcome, result) => webOpenTerminal(destination.name, outcome, result).status,
    });
    const newTabScope = `open ${destination.name} (${destination.url}) in a new tab of the Jarvis internal browser`;
    targets.push({
      choice: `open_web_${destination.id}_new_tab`,
      tool,
      windowsCommand: true,
      arguments: { goal: `Open ${destination.url}`, url: destination.url, newTab: true },
      description: `${newTabScope}, and nothing more`,
      turnScope: newTabScope,
      turnReply: (outcome, result) => webOpenTerminal(`${destination.name} in a new tab`, outcome, result).reply,
      turnStatus: (outcome, result) => webOpenTerminal(`${destination.name} in a new tab`, outcome, result).status,
    });
  }
  return targets;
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
  const terminal = windows !== undefined && windows.turnEnding !== false;
  const add = (description: string, arguments_: Record<string, unknown>, replyLabel: string) => {
    targets.push({
      choice: `workspace_${targets.length}`, tool, description,
      arguments: { commandId: randomUUID(), ...arguments_ },
      ...(terminal ? {
        windowsCommand: true,
        turnScope: description,
        turnReply: (outcome: ToolCallOutcome, result: unknown) =>
          workspaceCommandTerminal(replyLabel, arguments_, outcome, result).reply,
        turnStatus: (outcome: ToolCallOutcome, result: unknown) =>
          workspaceCommandTerminal(replyLabel, arguments_, outcome, result).status,
      } : {}),
    });
  };
  for (const { viewId, title } of snapshot.windows.slice(0, 32)) {
    const displayTitle = title.trim() || viewId;
    for (const operation of ['show', 'focus', 'minimise', 'restore', 'close']) {
      add(`${operation} the Jarvis workspace window ${JSON.stringify(title)} (${viewId})`, { operation, viewId }, displayTitle);
    }
    add(`make the Jarvis workspace window ${JSON.stringify(title)} bigger`, {
      operation: 'resize', viewId, width: 0.9, height: 0.9, x: 0.05, y: 0.05,
    }, displayTitle);
  }
  for (const arrangement of ['tiled', 'layered']) {
    add(`arrange Jarvis workspace windows ${arrangement}${arrangement === 'tiled' ? ' / side by side' : ''}`,
      { operation: 'layout', arrangement }, arrangement);
  }
  for (const action of ['open', 'close']) {
    add(`${action} the Jarvis context panel`, { operation: 'context-panel', action }, 'the context panel');
  }
  if (!windows) return targets;
  // App page navigation and the items the focused Windows surface advertises (#2553). Decision may only pick one of these.
  for (const [name, page] of [...windowsNavigationPages, ...(windows.health ? [['health', 'health'] as const] : [])]) {
    const pageTitle = name.charAt(0).toUpperCase() + name.slice(1);
    add(`go to the Jarvis ${name} page`, { operation: 'navigate', page }, pageTitle);
  }
  for (const section of workspaceSettingsSections) {
    add(`go to the ${section} section of Jarvis settings`, { operation: 'navigate', page: 'settings', section }, section);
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
            { operation: 'control', revision: context.revision, ref, action }, label.trim() || ref);
        });
      }
    };
    describe('visible', (context.targets ?? []).slice(0, maxWindowsScreenControls));
    describe('recent', (context.recent ?? []).slice(0, 10));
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
  const terminalWindows = windows !== undefined && windows.turnEnding !== false;
  for (const tool of tools) {
    if (tool.name === 'workspace_command' && workspace) {
      targets.push(...createWorkspaceReflexTargets(tool, workspace, windows));
      continue;
    }
    if (tool.name === 'pc_open') {
      if (!windows && appName && !isEdgeAppName(appName)) {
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
    if (tool.name === 'browser_do') {
      if (windows?.webDestinations && windows.webDestinations.length > 0) {
        targets.push(...createWebDestinationTargets(tool, windows));
      }
      if (typeof browserGoal === 'string' && browserGoal.trim().length > 0 && browserGoal.length <= 4_000) {
        if (windows) {
          if (windows.sharedTab) {
            const scope = 'perform a page action (scroll, click, type, select, or key) on the page already open in the shared internal browser tab';
            targets.push({
              choice: 'browser_shared_page',
              tool,
              arguments: { goal: browserGoal.trim() },
              description: `${scope} (cannot open another website, browser, or app)`,
              ...(terminalWindows ? {
                windowsCommand: true,
                turnScope: scope,
                turnReply: (outcome, result) => browserSharedTerminal(outcome, result).reply,
                turnStatus: (outcome, result) => browserSharedTerminal(outcome, result).status,
              } : {}),
            });
          }
        } else {
          targets.push({
            choice: `target_${targets.length}`,
            tool,
            arguments: { goal: browserGoal.trim() },
          });
        }
      }
      continue;
    }
    const required = Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : [];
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
  if (windows?.extraTargets && windows.extraTargets.length > 0) {
    targets.push(...windows.extraTargets);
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
  readonly source: 'chat' | 'voice-partial' | 'voice-final';
  /** How long target building and the decision may take; the action itself runs to its own receipt. */
  readonly budgetMs: number;
  readonly onLatency?: (phase: 'reflex_targets' | 'jev' | 'reflex_action', startedAt: number) => void;
  /** See ReflexTargetOptions.turnEnding. */
  readonly turnEnding?: boolean;
  /** Optional additive Windows command targets supplied by future #2563 modules (show-data/edits). */
  readonly extraWindowsTargets?: WindowsCommandTargetProvider;
  /** Exact untrimmed owner text so v2 draft append/replace commands preserve formatting. */
  readonly rawText?: string;
  /** Logical turn ID used for once-only dispatch across Voice partial/final or overlapping calls (defaults to messageId). */
  readonly turnId?: string;
  /** Explicit turn ledger override (defaults to request.server.windowsAppTurnLedger). */
  readonly turnLedger?: WindowsAppDecisionTurnLedger;
}

const inFlightWindowsV2Turns = new WeakMap<WindowsAppDecisionTurnLedger, Map<string, Promise<ReflexActionResult | null>>>();

function coalesceWindowsV2Run(
  ledger: WindowsAppDecisionTurnLedger,
  coalesceKey: string,
  serialKey: string,
  work: () => Promise<ReflexActionResult | null>,
): Promise<ReflexActionResult | null> {
  let active = inFlightWindowsV2Turns.get(ledger);
  if (!active) {
    active = new Map();
    inFlightWindowsV2Turns.set(ledger, active);
  }
  const existing = active.get(coalesceKey);
  if (existing) return existing;
  const run = ledger.runSerialized(serialKey, work).finally(() => {
    const current = inFlightWindowsV2Turns.get(ledger);
    if (current?.get(coalesceKey) === run) current.delete(coalesceKey);
  });
  active.set(coalesceKey, run);
  return run;
}

/**
 * The Decision fast path for one owner message, shared by Chat and Voice: build the safe targets, ask Decision for one,
 * and run it (or return a clear terminal non-execution status for identified Windows commands) without PI fallback.
 */
export async function runReflexTurn(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  messageId: string,
  signal: AbortSignal,
  options: ReflexTurnOptions,
): Promise<ReflexActionResult | null> {
  const origin = windowsTurn.getStore();
  const windows = origin !== undefined && origin.ownerId === request.principal?.objectId;
  const turnId = options.turnId ?? messageId;
  const rawText = options.rawText ?? text;
  const turnLedger = options.turnLedger ?? request.server.windowsAppTurnLedger;

  const executeTurn = async (): Promise<ReflexActionResult | null> => {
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
        const resolvedTargets = await raceWithAbort(
          reflexTargets(request, text, {
            turnEnding: options.turnEnding !== false,
            ...(options.extraWindowsTargets ? { extraWindowsTargets: options.extraWindowsTargets } : {}),
          }),
          classificationSignal,
        );
        if (resolvedTargets === undefined) return null;
        targets = resolvedTargets;
      } finally {
        options.onLatency?.('reflex_targets', targetsStartedAt);
      }
      if (classificationSignal.aborted) return null;

      const sharedTab = request.sharedScreenContext?.windowsTab !== undefined;
      const v2Channel: WindowsAppDecisionChannel = options.source === 'chat' ? 'chat' : 'voice';
      const v2VoiceMode: WindowsAppVoiceMode | undefined = options.source === 'voice-partial'
        ? 'partial'
        : options.source === 'voice-final'
          ? 'final'
          : undefined;
      const windowsContext: ReflexContext | undefined = windows && options.turnEnding !== false
        ? {
          windows: { surface: origin.surface, sharedTab },
          windowsV2: {
            request,
            channel: v2Channel,
            ...(v2VoiceMode !== undefined ? { voiceMode: v2VoiceMode } : {}),
            turnId,
            origin,
            rawText,
            ...(turnLedger ? { turnLedger } : {}),
          },
        }
        : undefined;

      const jevStartedAt = performance.now();
      attempted = true;
      try {
        const result = await raceWithAbort(
          classifier.classify(text, targets, classificationSignal, windowsContext),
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
      const executionMode: 'partial' | 'final' = options.source === 'voice-partial' ? 'partial' : 'final';
      action = await executeReflexAction(classification, request, messageId, signal, executionMode, {
        ...(turnLedger ? { turnLedger } : {}),
      });
      // The action is timed apart from the decision: for a browser open it is the native open, its receipt and one read.
      if (action && action.tool !== 'windows_command') {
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
  };

  if (windows && options.turnEnding !== false && turnLedger) {
    const serialKey = `${origin.ownerId.toLowerCase()}\u0000${origin.clientId}\u0000${turnId}`;
    const textDigest = createHash('sha256').update(rawText, 'utf8').digest('hex');
    const coalesceKey = `${serialKey}\u0000${options.source}\u0000${textDigest}`;
    return coalesceWindowsV2Run(turnLedger, coalesceKey, serialKey, executeTurn);
  }
  return executeTurn();
}

/** What the Windows fast path leaves for a turn: a finished reply (PI never starts), a note for PI, or nothing. */
export interface WindowsFastPathOutcome {
  readonly reply?: string;
  readonly terminalStatus?: WindowsCommandTerminalStatus;
  readonly note?: string;
  /** With a reply: what the next PI turn of the session is told about this one (fastPathAnswerNote). */
  readonly answerNote?: string;
}

/** The outcome of a fast-path action for its turn: its own reply when it ends the turn, otherwise PI's note. */
export function windowsFastPathOutcome(action: ReflexActionResult | null): WindowsFastPathOutcome {
  if (action?.reply) {
    const answerNote = fastPathAnswerNote(action);
    return {
      reply: action.reply,
      ...(action.terminalStatus ? { terminalStatus: action.terminalStatus } : {}),
      ...(answerNote ? { answerNote } : {}),
    };
  }
  const note = reflexTurnNote(action);
  return note ? { note } : {};
}

export interface WindowsVoiceFastPathOptions {
  readonly mode?: WindowsAppVoiceMode;
  readonly turnId?: string;
  readonly turnLedger?: WindowsAppDecisionTurnLedger;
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
  options: WindowsVoiceFastPathOptions = {},
): Promise<WindowsFastPathOutcome> {
  const finish = registerChatReflex(messageId);
  const shared = sharedVoiceTab(origin);
  const turnRequest = shared
    ? Object.assign(Object.create(request) as FastifyRequest, { requireSharedScreenContext: true, sharedScreenContext: shared })
    : request;
  const source: 'voice-partial' | 'voice-final' = options.mode === 'partial' ? 'voice-partial' : 'voice-final';
  const run = windowsTurn.run(origin, () => runReflexTurn(turnRequest, classifier, text, messageId, signal, {
    source,
    budgetMs: windowsReflexBudgetMs,
    rawText: text,
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    ...(options.turnLedger !== undefined ? { turnLedger: options.turnLedger } : {}),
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
  const followUp = browserTools.has(action.tool)
    ? 'If Dan now refers to "it", "there" or "that page", he means that page: check it before acting, and do not open it again unless he asks.'
    : 'Do not repeat or undo it unless Dan asks.';
  return `[Dan's previous message in this conversation was answered by the fast decision path without you, so it is not in your conversation. ${action.note}` +
    `${tabId ? ` The page is in internal browser tab ${tabId}.` : ''} Jarvis told Dan: ${JSON.stringify(action.reply)} ${followUp}]`;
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
