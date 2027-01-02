import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { workspaceSettingsSections, type JarvisToolCallStatus, type WorkspaceSnapshot } from '@jarvis/contracts';
import { confirmToolCall, isOpenedUnverifiedPcResult, unexpectedToolFailure, type ToolCallOutcome } from './tool-calls.js';
import { declaredEffectOf, dispatchFieldsOf, effectOf, ToolFailure, ToolRefusal, type RegisteredTool } from './tool-registry.js';
import { isWorkspaceFastPathOperation, maxWindowsScreenControls } from './workspace-commands.js';
import { ambiguousViewIds, quotedTitle, windowFactsText, workspaceWindowFacts } from './workspace-context.js';
import { runFastPathToolCall } from './tool-origin.js';
import { attachedOwnerMessageId } from './owner-message.js';
import { startWorkPresentation } from './work-presentation.js';
import {
  isOpenedUnverifiedBrowserResult,
  stopSharedBrowserContinuousScroll,
  type BrowserActionOutcome,
} from './browser-agent.js';
import { BrowserTabBusyRefusal, type SharedTabScrollState } from './windows-browser.js';
import { describeStopEvidence, type StopEvidence, type StopMotion } from './work-context.js';
import {
  buildSpokenDomainTokenPlan,
  listWindowsWebDestinations,
  resolveSpokenWebDestination,
  type SpokenDomainTokenPlan,
  type WebDestination,
} from './web-destinations.js';
import {
  isJevFailure,
  jevChoiceConfidenceThreshold,
  jevFailureFromStatus,
  reflexAddressedThreshold,
  reflexCompleteCommandThreshold,
  reflexConfirmationThreshold,
  tagJevFailure,
  type JevFailure,
} from './jev.js';
import {
  jevDecisionModel,
  resolveSingleAttemptDecisionFetch,
  type DecisionProviderId,
  type DecisionTarget,
  type DecisionTargetResolver,
} from './decision-provider.js';
import { withConfirmationTurn } from './owner-interactions.js';
import {
  appLaunchNote, appLaunchOutcome, heldAppLaunch, isSameApp, listedApps, startAppLaunch, type AppLaunch, type AppLaunchOutcome,
} from './app-launch.js';
import { buildLiteralTextRequest, mayBatchLiteralText } from './literal-text.js';
import { chatDirectPcTools } from '../pc/action-registry.js';
import type { WindowsVoiceControlTimingHooks } from '../voice/windows-control-timing.js';
import {
  assertScrollStopStillMeant,
  motionPinBlock,
  scrollStopCue,
  windowsTurn,
  windowsTurnRequest,
  type WindowsTurnOrigin,
} from './windows-origin.js';
import type { WindowsControlV2Binding } from './workspace-control-v2.js';
import {
  DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES,
  executeWindowsAppDecisionOutcome,
  lookupSequentialWindowsAppDecisionOutcome,
  measureDecisionRequest,
  prepareWindowsAppDecisionRequest,
  recordFailedWindowsAppDecisionTurnAttempt,
  WindowsAppDecisionTurnLedger,
  type NativeDecisionResponseOrAnswers,
  type PreparedWindowsAppDecisionResult,
  type WindowsAppDecisionExecutionError,
  type WindowsAppDecisionRequestMetrics,
  type WindowsAppDecisionTurnOutcome,
  type WindowsAppVoiceMode,
} from './windows-app-decision-adapter.js';
import {
  DECISION_CHOICE_MAX_OPTIONS,
  WINDOWS_DECISION_MAX_REQUEST_BYTES,
  WINDOWS_OWNER_TEXT_MAX_CHARS,
  APP_AND_BROWSER_EXCLUSION,
  PC_APP_TARGET_NOTE,
  PC_APP_WHOLE_REQUEST_NOTE,
  type ReflexDecisionRequestShape,
  type WindowsAppDecisionChannel,
} from './windows-app-decision.js';
import { pcCommandFailed } from './desktop-pc.js';

const defaultRequestTimeoutMs = 1_200;
// Words to type are selected while the app opens, so the selection may take about as long as an open.
const literalTextTimeoutMs = 3_000;
const maxResponseBytes = 256 * 1024;
/** Upper bound on Decision request body size (matches browser-agent.ts and pc-act.ts). */
export const maxDecisionRequestBytes = 512 * 1024;
/** Provider schema hard maximum options per Decision `choice` question. */
export const maxDecisionChoices = 255;
/** Upper bound on parallel target partition questions in a single Decision request. */
export const maxDecisionTargetPartitions = 12;

export const spokenWebChoices = {
  current: 'open_web_spoken',
  newTab: 'open_web_spoken_new_tab',
} as const;

type DecisionTargetDomain = 'windows' | 'controls' | 'app' | 'tools';

interface DecisionTargetEntry {
  readonly choice: string;
  readonly description: string;
  readonly domain: DecisionTargetDomain;
}

interface DecisionTargetPartition {
  readonly key: string;
  readonly domain: DecisionTargetDomain;
  readonly criteria: Record<string, string>;
  readonly instructions: string;
}

interface DecisionTargetLayout {
  readonly targetChoices: Record<string, string>;
  readonly targetInstructions: string;
  readonly partitions: readonly DecisionTargetPartition[];
  readonly domainByGroupChoice: Readonly<Record<string, DecisionTargetDomain>>;
}

interface SpokenDomainChoiceState {
  readonly plan: SpokenDomainTokenPlan;
  readonly startChoices: Record<string, string>;
  readonly endChoices: Record<string, string>;
  readonly separatorChoices: Record<string, string>;
  readonly separatorById: ReadonlyMap<string, string>;
}

const decisionTargetDomainOrder: readonly DecisionTargetDomain[] = ['windows', 'controls', 'app', 'tools'];

const decisionDomainGroupChoice: Readonly<Record<DecisionTargetDomain, string>> = {
  windows: 'group_windows',
  controls: 'group_controls',
  app: 'group_app',
  tools: 'group_tools',
};

const decisionDomainGroupDescription: Readonly<Record<DecisionTargetDomain, string>> = {
  windows: 'Dan wants to control an open Jarvis workspace window (show, focus, minimise, restore, close, or resize one of the workspace windows).',
  controls: 'Dan wants to open, select, or resume a visible or recently viewed item/control on the active Jarvis screen (including ordinals like "the second one" or relative references like "the note below that").',
  app: 'Dan wants to navigate Jarvis (pages, settings, layout, context panel), open a website or explicit/spoken web address in the Jarvis internal browser, act on a shared internal browser tab, or run another Jarvis Windows app command.',
  tools: 'Dan wants a safe PC or task utility action (such as PC media controls, launching a listed PC app, pausing a task, or another safe tool).',
};

const windowManageOps = new Set(['show', 'focus', 'minimise', 'restore', 'close', 'resize']);

function classifyDecisionTargetDomain(target: ReflexTarget): DecisionTargetDomain {
  // Apps outside Jarvis: keep them out of the Jarvis screen groups and their missing/ambiguous verdicts.
  if (target.ownerTextArgument) return 'tools';
  if (target.tool.name === 'workspace_command') {
    const op = target.arguments.operation;
    if (op === 'control') return 'controls';
    if (typeof op === 'string' && windowManageOps.has(op)) return 'windows';
    return 'app';
  }
  if (target.tool.name === 'browser_do' || target.windowsCommand === true) return 'app';
  return 'tools';
}

function isReservedDecisionChoice(choice: string): boolean {
  return !choice ||
    choice.trim() !== choice ||
    choice === '__proto__' ||
    choice === 'prototype' ||
    choice === 'constructor' ||
    Object.hasOwn(Object.prototype, choice) ||
    choice === 'none' ||
    choice === 'main_agent' ||
    choice.startsWith('group_') ||
    choice.startsWith('windows_command_') ||
    choice === spokenWebChoices.current ||
    choice === spokenWebChoices.newTab;
}

function terminalReasonFromChoice(choice: string): WindowsCommandNoExecReason | undefined {
  return choice === windowsTerminalChoices.missing ? 'missing'
    : choice === windowsTerminalChoices.ambiguous ? 'ambiguous'
      : choice === windowsTerminalChoices.unsupported ? 'unsupported'
        : undefined;
}

function formatDecisionGroupList(groups: readonly string[]): string {
  if (groups.length === 0) return '';
  if (groups.length === 1) return groups[0]!;
  if (groups.length === 2) return `${groups[0]} or ${groups[1]}`;
  return `${groups.slice(0, -1).join(', ')}, or ${groups[groups.length - 1]}`;
}

function buildSpokenDomainChoiceState(plan: SpokenDomainTokenPlan | null): SpokenDomainChoiceState | null {
  if (!plan) return null;
  const startChoices: Record<string, string> = Object.create(null) as Record<string, string>;
  const endChoices: Record<string, string> = Object.create(null) as Record<string, string>;
  const separatorChoices: Record<string, string> = Object.create(null) as Record<string, string>;
  const separatorById = new Map<string, string>();
  startChoices.none = 'No website domain with a spoken dot separator or spaced literal "." is present in state.text.';
  endChoices.none = 'No website domain with a spoken dot separator or spaced literal "." is present in state.text.';
  separatorChoices.none = 'No website domain with a spoken dot separator or spaced literal "." is present in state.text.';
  for (let index = 0; index <= plan.tokens.length - 3; index += 1) {
    startChoices[`tok_${index}`] = `Token ${index}: ${JSON.stringify(plan.tokens[index])}`;
  }
  for (let index = 2; index < plan.tokens.length; index += 1) {
    endChoices[`tok_${index}`] = `Token ${index}: ${JSON.stringify(plan.tokens[index])}`;
  }
  for (const sep of plan.separators) {
    separatorChoices[sep.id] = `Separator token ${JSON.stringify(sep.display)}`;
    separatorById.set(sep.id, sep.value);
  }
  return {
    plan,
    startChoices,
    endChoices,
    separatorChoices,
    separatorById,
  };
}

function buildDecisionTerminalCriteria(hasWindowsCommands: boolean): Record<string, string> {
  if (!hasWindowsCommands) return {};
  return {
    [windowsTerminalChoices.missing]:
      'Dan gave a Windows app or internal browser command targeting a specific item, ordinal, relative item (such as "below that"), window, or control that is not present among the listed choices.',
    [windowsTerminalChoices.ambiguous]:
      'Dan gave a Windows app or internal browser command whose target is ambiguous among multiple listed controls, items, tabs, destinations, or options.',
    [windowsTerminalChoices.unsupported]:
      'Dan gave a Windows app or internal browser command that this screen, mode, or capability does not support (such as using the internal browser on the compact widget, performing an in-page action on an unshared internal browser tab when state.windows_tab_shared is false — NOT opening a listed open_web_* website or verified web address, which is supported on desktop even when state.windows_tab_shared is false — opening an invalid or unverified destination not listed here, or requesting a page or action not offered here).',
  };
}

function decisionPartitionInstructions(
  domain: DecisionTargetDomain,
  includeWindowsSentinels: boolean,
  chunkIndex: number,
  chunkCount: number,
): string {
  const scope = domain === 'windows'
    ? 'open Jarvis workspace window commands (show, focus, minimise, restore, close, resize); each window lists what the app reports for it now (open or minimised, focused, front), so a reference to the current window means the one listed focused, or when none is focused the only one listed front, and is ambiguous when that is not exactly one window'
    : domain === 'controls'
      ? 'active-screen visible and recently viewed item/control commands (open, select, resume; count ordinals such as "the second one" and relative references such as "the note below that" after a "(selected)" item strictly in listed display order for the requested action)'
      : domain === 'app'
        ? 'Jarvis app navigation, settings, layout, context panel, internal browser destinations/shared tab actions, and extra Jarvis Windows app commands (an explicit request for the Chat page means the full Chat page control, never side/split Chat or the context panel unless explicitly asked; Search uses its listed Search rail select control; opening a listed website or verified web address in any language without naming an external browser uses the matching open_web_* target on desktop even when state.windows_tab_shared is false)'
        : 'safe PC and task utility tool actions (such as PC media controls or pausing a running task)';
  const partPrefix = chunkCount > 1
    ? `This question lists only part ${chunkIndex + 1} of ${chunkCount} of the ${domain} targets; other targets in this category are listed in other parts. `
    : '';
  if (!includeWindowsSentinels) {
    return `${partPrefix}Looking only at state.text, evaluate only the ${scope} listed in this ${chunkCount > 1 ? 'part' : 'category'}. ` +
      `Choose one exact listed target if it completely matches Dan's request; otherwise choose none${chunkCount > 1 ? ' (including when the requested target is simply not listed in this part)' : ''}.`;
  }
  if (chunkCount > 1) {
    return `${partPrefix}Looking only at state.text, state.windows_surface, and state.windows_tab_shared, evaluate only the ${scope} listed in this part. ` +
      'Choose one exact listed target if it completely matches Dan\'s request; never substitute a different target. ' +
      'Choose none when the requested target is simply not listed in this part, belongs to another part or category, or is ordinary conversation/external work; do NOT choose windows_command_missing or windows_command_unsupported merely from absence in this subset. ' +
      'Choose windows_command_ambiguous only when multiple targets listed in this part match Dan\'s request, or windows_command_unsupported only when the request itself is clearly unsupported by state.windows_surface or state.windows_tab_shared (such as the internal browser on the compact widget or an in-page action on an unshared tab; opening a listed open_web_* destination works on desktop even when state.windows_tab_shared is false).';
  }
  return `Looking only at state.text, state.windows_surface, and state.windows_tab_shared, evaluate only ${scope}. ` +
    'Choose one exact listed target if it completely matches Dan\'s request; never substitute a different target. ' +
    'If Dan\'s request is in this category but cannot match one listed target cleanly, choose windows_command_missing (missing item/ordinal/relative target), windows_command_ambiguous (matches more than one target), or windows_command_unsupported (not supported in this screen/mode, in-page action on an unshared tab, or invalid/unlisted destination; opening a listed open_web_* destination works on desktop even when state.windows_tab_shared is false). ' +
    'Choose none if Dan\'s request is ordinary conversation, external work, or belongs to a different category.';
}

function decisionTargetDescription(target: ReflexTarget): string {
  const state = target.liveState ? ` (the app reports it now: ${target.liveState})` : '';
  return `${target.description ?? target.tool.name}${state} with arguments ${JSON.stringify(replayArguments(target.tool.name, target.arguments))}`;
}

const appNamePunctuation = /^[.,;:!?"'()[\]{}…«»“”‘’]+|[.,;:!?"'()[\]{}…«»“”‘’]+$/gu;

/** The longest message whose app can also be named for an open or close that is all it asks for. */
const appActionMaxWords = 40;

/**
 * Jev's confidence in a choice falls with the number of choices, and the spans starting at one word share their
 * probability. A name is therefore also taken when Jev is sure that one starts there (the standard of every other app
 * gate) and gives this ending at least this much, so no other ending gets more than a third of it.
 */
const appNameEndShare = 0.75;

/** How sure Jev is that any of the offered names starts at a word, and that the one it chose is the name. */
function appNameShares(given: Record<string, unknown> | undefined): { starts: number; chosen: number } | undefined {
  const probabilities = record(given?.probabilities);
  const none = probabilities?.none;
  const chosen = probabilities?.[String(given?.choice)];
  return validProbability(none) && validProbability(chosen) ? { starts: 1 - none, chosen } : undefined;
}

/** Whether writing Dan's own words into one new document is all he asks. */
const literalWriteQuestion = 'Looking only at state.text, apart from opening one app, is the only thing Dan asks to have words he gives verbatim in the message typed into a new, empty document there? Answer 0 if any of that text has to be composed, translated, looked up, calculated, chosen or changed, or if he asks for anything else, such as saving, sending, formatting or another app. Telling what not to do, such as not to save, asks for nothing else.';

interface AppNameChoices {
  readonly criteria: Readonly<Record<string, string>>;
  readonly names: ReadonlyMap<string, string>;
}

/** The word runs of up to four words that start at `start`, in Dan's own spelling. */
function appNameSpansAt(text: string, words: readonly RegExpExecArray[], start: number): readonly string[] {
  const spans: string[] = [];
  for (let end = start; end < Math.min(words.length, start + 4); end += 1) {
    const span = text.slice(words[start]!.index, words[end]!.index + words[end]![0].length)
      .replace(appNamePunctuation, '');
    if (span && span.length <= 128 && !/\p{Cc}/u.test(span)) spans.push(span);
  }
  return spans;
}

function appNameChoices(spans: readonly string[], none: string): AppNameChoices {
  const names = new Map(spans.map((span, index) => [`app_${index + 1}`, span]));
  return {
    criteria: Object.fromEntries([
      ['none', none],
      ...[...names].map(([id, span]) => [id, JSON.stringify(span)]),
    ]) as Record<string, string>,
    names,
  };
}

/** The app names a short message offers, for any app action; null when none can be offered. */
function buildAppNameChoices(text: string, maxChoices: number): AppNameChoices | null {
  const words = [...text.matchAll(/\S+/gu)];
  if (words.length === 0 || words.length > appActionMaxWords) return null;
  const spans = [...new Set(words.flatMap((_, start) => appNameSpansAt(text, words, start)))];
  return spans.length === 0 || spans.length >= maxChoices ? null
    : appNameChoices(spans, 'Dan names no app to open or close.');
}

interface AppOpenQuestions {
  readonly questions: Readonly<Record<string, unknown>>;
  /** One question for each word an app name may start at, in message order. */
  readonly positions: readonly {
    readonly key: string; readonly start: number; readonly names: ReadonlyMap<string, string>;
  }[];
}

/**
 * The questions that find every app a message asks to open now, in the one Decision request. Decision answers one choice
 * per question, so each word is asked whether a named app starts there. Null when the set would take more than `maxBytes`
 * of the request; the message then goes on as if nothing had been asked.
 */
function buildAppOpenQuestions(text: string, maxChoices: number, maxBytes: number): AppOpenQuestions | null {
  const words = [...text.matchAll(/\S+/gu)];
  if (maxChoices < 2 || words.length === 0) return null;
  const counts = Math.min(words.length, maxChoices - 1, DECISION_CHOICE_MAX_OPTIONS - 1);
  const questions: Record<string, unknown> = {
    independent_app_open: {
      type: 'noul',
      instructions: 'Looking only at state.text, does Dan ask for at least one app or installed browser on this PC to be opened now? Answer 1 if there is at least one such affirmative, immediate and unconditional request. Answer 0 if every opening he mentions is negated, conditional, for later, after other work, one of several alternatives, or depends on something still to be found out.',
    },
    app_opens_together: {
      type: 'noul',
      instructions: 'Looking only at state.text, may all the apps and browsers Dan asks to have opened now be started at the same moment? Answer 1 when nothing he says or needs makes one wait for another. Naming them together, such as joined by "and" or commas, does not by itself state an order. Answer 0 if he states an order among them, such as first, then, after that or before, or if one of them can only be opened or used after another has opened or after other work, whether he says so or it follows from what he asks.',
    },
    only_app_opens: {
      type: 'noul',
      instructions: 'Looking only at state.text, is Dan\'s whole message nothing but asking for apps or installed browsers on this PC to be opened now? Answer 0 if it asks for anything else, such as playing something, opening a website, a search, or anything to do inside an app.',
    },
    app_open_count: {
      type: 'choice',
      instructions: 'Looking only at state.text, how many different apps or installed browsers on this PC does Dan ask to have opened now?',
      criteria: Object.fromEntries(Array.from({ length: counts + 1 }, (_, count) => [`count_${count}`, String(count)])),
    },
  };
  let bytes = Buffer.byteLength(JSON.stringify(questions), 'utf8');
  const positions: AppOpenQuestions['positions'][number][] = [];
  for (let start = 0; start < words.length; start += 1) {
    const spans = appNameSpansAt(text, words, start).slice(0, maxChoices - 1);
    if (spans.length === 0) continue;
    const key = `app_at_${start + 1}`;
    const { criteria, names } = appNameChoices(spans, 'No such name starts there.');
    const question = {
      type: 'choice',
      instructions: `Looking only at state.text: if the full name of an app or installed browser Dan asks to have opened now on this PC begins at word ${start + 1} (${JSON.stringify(words[start]![0])}), choose it; otherwise none, also when that opening is negated, conditional or later. The name has no words that only join it to the next one or say what to do with it.`,
      criteria,
    };
    bytes += Buffer.byteLength(JSON.stringify({ [key]: question }), 'utf8');
    if (bytes > maxBytes) return null;
    questions[key] = question;
    positions.push({ key, start, names });
  }
  if (positions.length === 0) return null;
  // As many steps as there are places an app name can start, so no length of chain is left out.
  const steps = Math.min(positions.length, maxChoices - 1, DECISION_CHOICE_MAX_OPTIONS - 1);
  const stepCriteria = {
    step_1: 'At once: no other opening comes before it.',
    ...Object.fromEntries(Array.from({ length: steps - 1 }, (_, index) => [`step_${index + 2}`, `After ${index + 1} in turn.`])),
    blocked: 'It waits on other work, an answer, a condition or a later time.',
  };
  const followUps: Record<string, unknown>[] = [
    {
      app_order_needs_success: {
        type: 'noul',
        instructions: 'Looking only at state.text, does an app Dan asks to have opened later make sense only if an earlier one has actually opened? Answer 0 when he only states the order to open them in, or no order. Answer 1 when the later one needs the earlier one, or he asks for it only if the earlier one opens.',
      },
      ...Object.fromEntries(positions.map(({ start }) => [`app_step_at_${start + 1}`, {
        type: 'choice',
        instructions: `Looking only at state.text, suppose an app Dan asks to have opened begins at word ${start + 1} (${JSON.stringify(words[start]![0])}). When may it be opened, judged by the order he states and what the apps need from each other, not the order of the words?`,
        criteria: stepCriteria,
      }])),
    },
    {
      app_new_document: {
        type: 'choice',
        instructions: 'Looking only at state.text, in which app that Dan asks to have opened now does he want a new, empty document, tab or note, or new text of his typed into it when it is a plain-text note editor? Choose none if he asks for neither, or for more than one such app.',
        criteria: {
          ...Object.fromEntries(positions.map(({ start }) => [
            `word_${start + 1}`, `The app whose name begins at word ${start + 1} (${words[start]![0]}).`,
          ])),
          none: 'No such app.',
        },
      },
    },
    {
      app_literal_write: { type: 'noul', instructions: literalWriteQuestion },
    },
  ];
  // Each only when it fits beside every app name question. Without the steps, only apps Dan names together start at once.
  for (const followUp of followUps) {
    const size = Buffer.byteLength(JSON.stringify(followUp), 'utf8');
    if (bytes + size > maxBytes) continue;
    bytes += size;
    Object.assign(questions, followUp);
  }
  return { questions, positions };
}

function buildDecisionTargetLayout(
  targets: readonly ReflexTarget[],
  hasWindowsCommands: boolean,
  maxChoices: number,
  spokenState: SpokenDomainChoiceState | null,
): DecisionTargetLayout | null {
  const seenTargetChoices = new Set<string>();
  const targetEntries: DecisionTargetEntry[] = [];
  for (const target of targets) {
    if (isReservedDecisionChoice(target.choice) || seenTargetChoices.has(target.choice)) {
      return null;
    }
    seenTargetChoices.add(target.choice);
    // The command ID is minted per choice and means nothing to Decision; leave it out of every choice.
    targetEntries.push({
      choice: target.choice,
      description: decisionTargetDescription(target),
      domain: classifyDecisionTargetDomain(target),
    });
  }
  if (spokenState) {
    targetEntries.push(
      {
        choice: spokenWebChoices.current,
        description: 'open a spoken or spaced web domain from state.text (ONLY when domain labels are separated by a spoken dot word in any language or a spaced literal ".", including mixed literal-and-spoken addresses such as "news dot bbc.co.uk" or "docs.example punkt org"; NEVER choose this when a single complete literal URL or listed website is already among the open_web_* targets, and NOT an ordinary non-address phrase merely mentioning a dot) in the current or reused tab of the Jarvis internal browser, and nothing more',
        domain: 'app',
      },
      {
        choice: spokenWebChoices.newTab,
        description: 'open a spoken or spaced web domain from state.text (ONLY when domain labels are separated by a spoken dot word in any language or a spaced literal ".", including mixed literal-and-spoken addresses such as "news dot bbc.co.uk" or "docs.example punkt org"; NEVER choose this when a single complete literal URL or listed website is already among the open_web_* targets, and NOT an ordinary non-address phrase merely mentioning a dot) in a new tab of the Jarvis internal browser, and nothing more',
        domain: 'app',
      },
    );
  }

  const terminalCriteria = buildDecisionTerminalCriteria(hasWindowsCommands);
  const terminalCount = Object.keys(terminalCriteria).length;
  const flatChoiceCount = 1 + terminalCount + targetEntries.length;
  const offersPcApps = targets.some((target) => target.ownerTextArgument !== undefined);
  const pcAppNote = offersPcApps ? PC_APP_TARGET_NOTE : '';

  const flatTargetInstructions = hasWindowsCommands
    ? `Choose one exact route. Use main_agent for normal non-commands, questions, asking to read, list, or describe visible choices or options (such as Edit Home, Steps picker, or draft choices), external or non-app work (email, reminders, calendar reasoning, memory, web search${offersPcApps ? '' : ', installed PC apps, or an explicitly named external browser such as Chrome or Edge'}), or any request that includes separately requested analysis beyond app data. ` +
      'For a Windows app, internal browser, or eligible safe PC media/pause-task command (in any language, including polite question form such as "can you open ...?"), choose the one exact matching listed target. Never substitute a different target. ' +
      'When Dan asks to open a listed website or web address without naming an external browser or another task, choose the matching listed open_web_* target: listed open_web_* destinations are already verified and open on desktop even when state.windows_tab_shared is false (only in-page actions on an already-open tab require state.windows_tab_shared to be true). ' +
      'Only for a Windows app or internal browser command that cannot match one listed target cleanly, choose windows_command_missing (missing item/ordinal/relative target), windows_command_ambiguous (matches more than one target), or windows_command_unsupported (not supported in this screen/mode, in-page action on an unshared tab, or invalid/unlisted destination) instead of main_agent; for non-app utility actions that do not match, choose main_agent. ' +
      'An explicit request for the Chat page means the full Chat page control, never the context panel or a side/split/beside Chat control unless Dan explicitly asks for side or split Chat; Search uses its listed Search rail select control. ' +
      'A workspace window target lists what the app reports for the window now (open or minimised, focused, front): a reference to the current window means the one listed focused, or when none is focused the only one listed front; if that is not exactly one window, choose windows_command_ambiguous. ' +
      'For an ordinal such as "the second one" or a relative reference such as "the note below that" after a "(selected)" item, count only the listed items with the requested action in display order, as their descriptions number them; if none matches or nothing is below the selected item, choose windows_command_missing; if ambiguous, choose windows_command_ambiguous.'
    : 'Choose one exact route. Use main_agent unless one listed safe action completely matches the request. ' +
      'If Dan only asks to list, read, or describe visible choices or options (such as Edit Home, Steps picker, or draft choices), use main_agent. ' +
      'An explicit request for the Chat page means the full Chat page control, never the context panel or a side/split/beside Chat control unless Dan explicitly asks for side or split Chat; Search uses its listed Search rail select control. ' +
      'For an ordinal such as "the second one" or a relative reference such as "the note below that" after a "(selected)" item, count only the listed items with the requested action in display order, as their descriptions number them; if none matches, nothing is below the selected item, or the reference is ambiguous, use main_agent.';

  const targetChoices: Record<string, string> = Object.assign(
    Object.create(null) as Record<string, string>,
    { main_agent: 'Use the main Jarvis agent.' },
    terminalCriteria,
  );

  if (flatChoiceCount <= maxChoices) {
    for (const entry of targetEntries) {
      if (Object.hasOwn(targetChoices, entry.choice)) return null;
      targetChoices[entry.choice] = entry.description;
    }
    return {
      targetChoices,
      targetInstructions: `${flatTargetInstructions}${pcAppNote}`,
      partitions: [],
      domainByGroupChoice: Object.create(null) as Record<string, DecisionTargetDomain>,
    };
  }

  // Provider Choice criteria cap is 255 options. Partition large target sets by domain (and into
  // <= 255-option chunks when a single domain exceeds the cap) so one Decision request handles all
  // targets without dropping or re-querying.
  const partitions: DecisionTargetPartition[] = [];
  const domainByGroupChoice: Record<string, DecisionTargetDomain> = Object.create(null) as Record<string, DecisionTargetDomain>;

  for (const domain of decisionTargetDomainOrder) {
    const domainEntries = targetEntries.filter((entry) => entry.domain === domain);
    if (domainEntries.length === 0) continue;
    const groupChoice = decisionDomainGroupChoice[domain];
    if (Object.hasOwn(targetChoices, groupChoice)) return null;
    targetChoices[groupChoice] = decisionDomainGroupDescription[domain];
    domainByGroupChoice[groupChoice] = domain;
    // Never attach Windows terminal sentinels to ordinary/non-app utility tool partitions (`group_tools`).
    const includeWindowsSentinels = hasWindowsCommands && domain !== 'tools';
    const groupOverhead = 1 + (includeWindowsSentinels ? terminalCount : 0);
    const maxPerPartition = maxChoices - groupOverhead;
    if (maxPerPartition < 1) return null;
    const chunkCount = Math.ceil(domainEntries.length / maxPerPartition);
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const chunk = domainEntries.slice(chunkIndex * maxPerPartition, (chunkIndex + 1) * maxPerPartition);
      const questionKey = chunkCount === 1
        ? `target_${domain}`
        : `target_${domain}_${chunkIndex + 1}`;
      const partTerminalCriteria: Record<string, string> = !includeWindowsSentinels ? {}
        : chunkCount === 1 ? terminalCriteria
          : {
            [windowsTerminalChoices.missing]:
              `Never choose this merely because a target is absent from part ${chunkIndex + 1} of ${chunkCount} (choose none for absence in this subset). Choose only if the request explicitly targets an impossible item that cannot exist in any part.`,
            [windowsTerminalChoices.ambiguous]:
              `Dan gave a Windows app or internal browser command that is ambiguous among multiple targets listed in part ${chunkIndex + 1} of ${chunkCount}.`,
            [windowsTerminalChoices.unsupported]:
              `Never choose this merely because a target is absent from part ${chunkIndex + 1} of ${chunkCount} (choose none for absence in this subset). Choose only if the request itself is unsupported by state.windows_surface or state.windows_tab_shared.`,
          };
      const criteria: Record<string, string> = Object.assign(
        Object.create(null) as Record<string, string>,
        {
          none: chunkCount > 1
            ? `No listed action in part ${chunkIndex + 1} of ${chunkCount} matches Dan's request (the requested target is simply not listed in this part, belongs to another part or category, or is ordinary conversation/external work).`
            : 'Dan\'s request does not match any listed action in this category (it is ordinary conversation, external work, or belongs to a different category).',
        },
        partTerminalCriteria,
      );
      for (const entry of chunk) {
        if (Object.hasOwn(criteria, entry.choice)) return null;
        criteria[entry.choice] = entry.description;
      }
      if (Object.keys(criteria).length > maxChoices) return null;
      partitions.push({
        key: questionKey,
        domain,
        criteria,
        instructions: decisionPartitionInstructions(domain, includeWindowsSentinels, chunkIndex, chunkCount),
      });
    }
  }

  if (
    partitions.length === 0 ||
    partitions.length > maxDecisionTargetPartitions ||
    Object.keys(targetChoices).length > maxChoices
  ) {
    return null;
  }

  const windowsGroups = ['group_windows', 'group_controls', 'group_app'].filter((group) =>
    Object.hasOwn(domainByGroupChoice, group),
  );
  const windowsGroupClause = windowsGroups.length > 0 ? ` (${formatDecisionGroupList(windowsGroups)})` : '';
  const hasToolsGroup = Object.hasOwn(domainByGroupChoice, 'group_tools');
  const partitionedTargetInstructions = hasWindowsCommands
    ? `Choose one exact route category for Dan's request. Use main_agent for normal non-commands, questions, asking to read, list, or describe visible choices or options, external or non-app work (email, reminders, calendar reasoning, memory, web search${offersPcApps ? '' : ', installed PC apps, or Chrome/external browser'}), or any request that includes separately requested analysis beyond app data. ` +
      `For a Jarvis Windows app or internal browser command, choose the matching Windows category${windowsGroupClause}, or if it cannot match cleanly choose windows_command_missing, windows_command_ambiguous, or windows_command_unsupported instead of main_agent.` +
      (hasToolsGroup
        ? ' For an eligible safe PC media or pause-task utility command, choose group_tools (never use windows_command_* for non-app utility actions; choose main_agent if no safe utility action applies).'
        : '')
    : 'Choose one exact route category for Dan\'s request. Use main_agent unless Dan\'s request completely matches one safe action category (group_*).';

  return {
    targetChoices,
    targetInstructions: `${partitionedTargetInstructions}${pcAppNote}`,
    partitions,
    domainByGroupChoice,
  };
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
  /** The live state the app reports for the target right now (for a window: open or minimised, focused, front). Shown to Decision only, never in a receipt note, which would go stale once the action ran. */
  readonly liveState?: string;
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
  /** Filled from Dan's own words once Decision picks this target: an app name he said (`value`, `app`) or his whole message (`goal`). */
  readonly ownerTextArgument?: 'value' | 'app' | 'goal';
  /** An app open that waits for the receipts of these apps of the same message before it is sent. */
  readonly launchAfter?: { readonly step: number; readonly apps: readonly string[]; readonly needsSuccess: boolean };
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
  /** Exact number of HTTP provider attempts performed for this v2 Decision turn (0 on pre-provider error, 1 on live attempt). */
  readonly providerAttempts?: number;
  /** Typed Decision provider failure when the single v2 attempt failed (logged for telemetry while returning a terminal receipt). */
  readonly failure?: JevFailure;
}

export interface ClassificationAppOpens {
  /** One open per app that may start now or after another of these, earliest first. */
  readonly targets: readonly ReflexTarget[];
  /** Opening several apps is all Dan asked for, so their receipts answer the message without PI. */
  readonly complete: boolean;
  /** One app, and the only other thing asked is typing words Dan gave verbatim into its new document. */
  readonly literalWrite?: true;
  /** Undefined when not asked together. Null means the words were uncertain and must not be reselected. */
  readonly literalSelection?: string | null;
}

/** Score bands and counts only, never words from the message. `≥0.9` is what every app-open gate requires. */
export interface AppOpenGate {
  readonly appIntent: string;
  readonly appIndependent: string;
  readonly appTogether: string;
  readonly appOnly: string;
  readonly appCount: string;
  readonly appLiteral: string;
  /** How many apps Decision counted, when it gave a count. */
  readonly appsCounted?: number;
  /** Apps named with enough confidence, and names it chose with too little. */
  readonly appsNamed: number;
  readonly appsUnsure: number;
  /** The unsure names Jev was sure start where it said; only their ending was split. */
  readonly appsSplit: number;
  /** Named apps Jarvis does not start itself, and the steps the started ones run in. */
  readonly appsHeld?: number;
  readonly appSteps?: number;
}

function gateBand(score: unknown): string {
  return !validProbability(score) ? 'missing'
    : score >= reflexCompleteCommandThreshold ? '≥0.9'
      : score >= 0.8 ? '0.8–0.9' : score >= 0.5 ? '0.5–0.8' : '<0.5';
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
  /** Apps Dan asks to have opened now, each safe to start at once; see `startAppOpens`. */
  readonly appOpens?: ClassificationAppOpens;
  /** What each app-open judgment said, so the log can name the one that held a launch back. */
  readonly appGate?: AppOpenGate;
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
    readonly sharedTabScroll?: SharedTabScrollState;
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
  /**
   * The words Dan gave verbatim, one line each, selected from his message; null when not clearly placed.
   * With `onlyWrite`, also null unless writing them is all he asks.
   */
  literalText?(text: string, signal: AbortSignal, onlyWrite?: boolean): Promise<string | null>;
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
  /**
   * True when an active Windows v2 turn fell through to PI for safe conversation/clarification only
   * (unclassified pre-dispatch failure or genuine close noncommand winner). Windows/browser/PC actions
   * are hard-blocked server-side for the turn.
   */
  readonly safeConversationOnly?: true;
  /** Sanitized reason for entering the safe-conversation PI path. */
  readonly safeConversationReason?: string;
}

export interface ReflexActionReplay {
  readonly tool: string;
  readonly result: unknown;
  readonly outcome: ToolCallOutcome;
  readonly note: string;
}

export interface StoredChatReflexReplay extends ReflexActionReplay {
  readonly argumentsFingerprint: string;
  readonly terminalStatus?: WindowsCommandTerminalStatus;
  readonly reply?: string;
  readonly safeConversationOnly?: true;
  readonly safeConversationReason?: string;
  readonly requestFingerprint?: string;
}

interface ChatReflexFlight {
  readonly result: Promise<StoredChatReflexReplay | null>;
  readonly resolve: (result: StoredChatReflexReplay | null) => void;
  readonly timer: NodeJS.Timeout;
  settled: boolean;
}

const chatReflexFlights = new Map<string, ChatReflexFlight>();
const chatReflexFlightTtlMs = 120_000;

function fingerprintRequestText(text: string): string {
  return createHash('sha256')
    .update(text.trim().replace(/\s+/gu, ' ').toLowerCase())
    .digest('hex');
}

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

export function registerChatReflex(
  messageId: string,
  requestText?: string,
): (result: ReflexActionResult | null) => void {
  let resolve!: (result: StoredChatReflexReplay | null) => void;
  const result = new Promise<StoredChatReflexReplay | null>((complete) => { resolve = complete; });
  const requestFingerprint = requestText === undefined ? undefined : fingerprintRequestText(requestText);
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
      terminalStatus: deriveActionTerminalStatus(action),
      ...(action.reply !== undefined ? { reply: action.reply } : {}),
      ...(action.safeConversationOnly ? { safeConversationOnly: true as const } : {}),
      ...(action.safeConversationReason !== undefined ? { safeConversationReason: action.safeConversationReason } : {}),
      ...(requestFingerprint !== undefined ? { requestFingerprint } : {}),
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
  const actionResultRecord = record(action.result);
  const actionOutcomeUnknown = action.terminalStatus === 'unverified' ||
    actionResultRecord?.outcomeUnknown === true ||
    actionResultRecord?.uncertainEffect === true;
  if (browserTools.has(tool) && (browserTools.has(action.tool) || (action.tool === 'windows_command' && actionOutcomeUnknown)) &&
      action.outcome !== 'refused' && record(arguments_)?.mode !== 'observe') {
    return {
      tool,
      outcome: 'refused',
      result: { refused: `Not repeated: the fast path already ran ${action.tool} for this message (${action.outcome}).`, fastPath: { outcome: action.outcome, result: action.result } },
      note: `Not repeated, so nothing new was done by this call. ${action.note} Tell Dan this outcome; if it is not confirmed, say so and ask before trying again.`,
    };
  }
  // Windows v2 fast-path commands store redacted audit arguments, so fingerprint equality alone cannot match a raw PI
  // `workspace_command` call on the same message (for example when `separatePiAnalysisRequested` hands analysis to PI).
  // Never allow PI to dispatch a second `workspace_command` for a message the fast path already acted on or settled terminally.
  if (
    tool === 'workspace_command' &&
    (action.tool === 'workspace_command' || action.tool === 'windows_command') &&
    (action.outcome !== 'refused' ||
      actionResultRecord?.dispatched === true ||
      actionResultRecord?.terminal === true)
  ) {
    return {
      tool,
      outcome: 'refused',
      result: {
        refused: `Not repeated: the fast path already handled ${action.tool} for this message (${action.outcome}).`,
        fastPath: { outcome: action.outcome, result: action.result },
      },
      note: `Not repeated, so nothing new was done by this call. ${action.note} Tell Dan this outcome and do not dispatch another workspace command for this message.`,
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
  singleAttemptFetcher?: typeof fetch,
): ReflexClassifier {
  const requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;
  const maxRequestBytes = options.maxRequestBytes ?? maxDecisionRequestBytes;
  const v2MaxRequestBytes = options.maxRequestBytes !== undefined
    ? (!Number.isFinite(options.maxRequestBytes) || options.maxRequestBytes <= 0
        ? options.maxRequestBytes
        : Math.min(options.maxRequestBytes, WINDOWS_DECISION_MAX_REQUEST_BYTES))
    : Math.min(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES, WINDOWS_DECISION_MAX_REQUEST_BYTES);
  const maxChoices = Math.min(maxDecisionChoices, Math.max(1, Math.floor(options.maxChoices ?? maxDecisionChoices)));
  const singleAttemptTransport = singleAttemptFetcher ?? resolveSingleAttemptDecisionFetch(fetcher);

  const probeV2WithoutDecision = (
    text: string,
    signal: AbortSignal,
    context: ReflexContext | undefined,
    failure?: JevFailure,
    overrideError?: WindowsAppDecisionExecutionError,
  ): ReflexClassification | null => {
    const v2Context = context?.windowsV2;
    if (!v2Context || signal.aborted) return null;
    const v2OwnerText = v2Context.rawText ?? text;
    const probeBase: ReflexDecisionRequestShape = {
      model: jevDecisionModel,
      state: { text: v2OwnerText },
      questions: {
        addressed: { type: 'noul', instructions: 'Is Dan directly addressing Jarvis?' },
        intent: {
          type: 'choice',
          instructions: 'Classify intent.',
          criteria: { action: 'Action.', question: 'Question.', other: 'Other.' },
        },
        target: {
          type: 'choice',
          instructions: 'Choose one route.',
          criteria: { main_agent: 'Use the main Jarvis agent.' },
        },
        whole_request: {
          type: 'noul',
          instructions: 'Is Dan\'s whole message only a single standalone Jarvis Windows app or internal browser command?',
        },
        needs_confirmation: {
          type: 'noul',
          instructions: 'Would the requested action require explicit confirmation?',
        },
      },
    };
    let prepared: PreparedWindowsAppDecisionResult<ReflexDecisionRequestShape>;
    try {
      prepared = prepareWindowsAppDecisionRequest(v2Context.request, probeBase, {
        text: v2OwnerText,
        channel: v2Context.channel,
        ...(v2Context.voiceMode !== undefined ? { voiceMode: v2Context.voiceMode } : {}),
        turnId: v2Context.turnId,
        ...(v2Context.origin !== undefined ? { origin: v2Context.origin } : {}),
        ...(v2Context.turnLedger !== undefined ? { turnLedger: v2Context.turnLedger } : {}),
        maxRequestBytes: v2MaxRequestBytes,
      });
    } catch {
      const fallbackError: WindowsAppDecisionExecutionError = overrideError ?? {
        kind: 'error',
        code: 'failed',
        reason: 'augmentation_failed',
        message: 'Preparing the Windows app Decision request failed unexpectedly, so nothing was changed.',
        terminal: true,
        retryable: false,
        fallbackToPi: false,
        dispatched: false,
        dispatchState: 'not_sent',
      };
      const metrics = measureDecisionRequest(probeBase);
      return {
        addressed: true,
        intent: 'action',
        confidence: 0,
        needsConfirmation: false,
        target: null,
        windowsV2: {
          prepared: { status: 'error', error: fallbackError, metrics },
          rawResponse: undefined,
          metrics,
          providerAttempts: 0,
        },
      };
    }
    if (prepared.status === 'ineligible') return null;
    if (prepared.status === 'error') {
      return {
        addressed: true,
        intent: 'action',
        confidence: 0,
        needsConfirmation: false,
        target: null,
        windowsV2: {
          prepared,
          rawResponse: undefined,
          metrics: prepared.metrics ?? measureDecisionRequest(probeBase),
          providerAttempts: 0,
        },
      };
    }
    if (overrideError) {
      return {
        addressed: true,
        intent: 'action',
        confidence: 0,
        needsConfirmation: false,
        target: null,
        windowsV2: {
          prepared: {
            status: 'error',
            error: overrideError,
            metrics: prepared.metrics,
          },
          rawResponse: undefined,
          metrics: prepared.metrics,
          providerAttempts: 0,
        },
      };
    }
    if (!failure) return null;
    return {
      addressed: true,
      intent: 'action',
      confidence: 0,
      needsConfirmation: false,
      target: null,
      windowsV2: {
        prepared,
        rawResponse: failure,
        metrics: prepared.metrics,
        providerAttempts: 0,
        failure,
      },
    };
  };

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
      const spokenBrowserTool = hasWindowsCommands
        ? targets.find((target) => target.tool.name === 'browser_do' && target.choice.startsWith('open_web_'))?.tool
        : undefined;
      const baseSpokenState = buildSpokenDomainChoiceState(
        spokenBrowserTool ? buildSpokenDomainTokenPlan(text) : null,
      );
      if (!context?.windowsV2 && baseSpokenState && (
        Object.keys(baseSpokenState.startChoices).length > maxChoices ||
        Object.keys(baseSpokenState.endChoices).length > maxChoices ||
        Object.keys(baseSpokenState.separatorChoices).length > maxChoices
      )) {
        return { failure: 'invalid_answer' };
      }
      const baseLayout = buildDecisionTargetLayout(targets, hasWindowsCommands, maxChoices, baseSpokenState);
      if (!baseLayout && !context?.windowsV2) return { failure: 'invalid_answer' };
      const offersPcApps = targets.some((target) => target.ownerTextArgument !== undefined);
      const appNames = targets.some(({ ownerTextArgument }) => ownerTextArgument === 'value' || ownerTextArgument === 'app')
        ? buildAppNameChoices(text, maxChoices) : null;
      const offersAppOpen = !context?.partial && targets.some(({ choice }) => choice === 'pc_app_open');
      const appNameInstructions = 'Looking only at state.text, if Dan asks to open or close an app on his PC, choose the exact words that name that app, without the surrounding verb, article or other words. Choose none otherwise.';
      // Half the request is left for everything else, so a very long message loses only the early app opens.
      const appOpenQuestions = offersAppOpen
        ? buildAppOpenQuestions(text, maxChoices, Math.min(maxRequestBytes, WINDOWS_DECISION_MAX_REQUEST_BYTES) / 2)
        : null;

      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      // System One questions execute independently against shared `state` only — never reference `target` or "listed choices".
      const sharedScroll = context?.windows?.sharedTab ? context.windows.sharedTabScroll : undefined;
      const turnScopes = targets.flatMap(({ turnReply, turnScope }) => turnReply && turnScope ? [turnScope] : []);
      const askWholeRequest = hasWindowsCommands || turnScopes.length > 0;
      const priorFollowUpDirection = !sharedScroll?.continuousScrollActive ? sharedScroll?.lastScrollDirection : undefined;
      const sharedStateFields = priorFollowUpDirection
        ? 'state.text, state.situation, state.windows_surface, state.windows_tab_shared, and state.windows_shared_scroll'
        : sharedScroll
          ? 'state.text, state.windows_surface, state.windows_tab_shared, and state.windows_shared_scroll'
          : 'state.text, state.windows_surface, and state.windows_tab_shared';
      const sharedFollowUpItem = priorFollowUpDirection
        ? `, or a brief directionless follow-up continuation to keep scrolling ${priorFollowUpDirection} grounded by state.situation and state.windows_shared_scroll.lastScrollDirection`
        : sharedScroll?.lastScrollDirection
          ? `, or a brief ${sharedScroll.lastScrollDirection} scroll follow-up using state.windows_shared_scroll.lastScrollDirection`
          : '';
      const sharedFollowUpNote = priorFollowUpDirection
        ? ` Because state.situation records a prior ${priorFollowUpDirection} scroll on this shared page, a terse continuation asking to move further in that recorded direction is one complete affirmative command.`
        : '';
      const appExclusion = offersPcApps ? '' : APP_AND_BROWSER_EXCLUSION;
      const wholeRequestInstructions = turnScopes.length === 1 && !context?.windows
        ? `Looking only at state.text, is Dan's whole message only a request for Jarvis to ${turnScopes[0]}? Answer 1 only if doing exactly that leaves nothing else in the message to do. Answer 0 if the message also or instead asks for anything else, such as a search, playing something, signing in, clicking or typing on a page, another website, Chrome or another browser, an app, an answer to a question, a reminder, a later time or a condition, or if it says not to open it.`
        : context?.windows?.sharedTab
          ? `Looking only at ${sharedStateFields}, is Dan's entire message a single immediate, unconditional, affirmative command (in any language, including polite question phrasing) for the shared internal browser tab, the Jarvis Windows app, or a safe PC media/pause-task utility, with nothing else requested? Answer 1 for: (a) one action on the shared internal browser tab — scrolling (finite step, continuous/slow reading scroll, or stop${sharedFollowUpItem}), clicking or choosing a page or cookie/consent option (including a positive command to decline or reject a consent choice), typing, selecting, or pressing a key — even though page controls and scroll areas are inspected by the subsequent browser planner; (b) opening one website or web address in the internal browser; (c) one Jarvis Windows app navigation or workspace/panel/layout/screen control, including a standalone app/browser command whose target may be missing, ambiguous, or unsupported on this screen; or (d) one safe PC media or pause-task command. A purpose clause explaining why (such as reading along) does not make a single command into two actions.${sharedFollowUpNote} Answer 0 if the message negates or cancels an instruction by telling Jarvis not to act (as opposed to positively declining a page/consent choice), is conditional or delayed/later, combines multiple actions, is ordinary conversation, asks a question or read/list/describe request, or asks for external work (email, reminders, calendar, memory, web search${appExclusion}) or separate analysis/summary/follow-up work.`
          : 'Looking only at state.text, state.windows_surface, and state.windows_tab_shared, is Dan\'s whole message only a single standalone Jarvis Windows app or internal browser command, or an eligible safe PC media or pause-task utility command (such as navigating Jarvis, controlling a workspace window, panel, layout, or screen control, opening one website or web address in the internal browser, acting on the internal browser tab, adjusting PC media playback/volume, or pausing one running task — including a standalone Windows app/browser command whose target may be missing, ambiguous, or unsupported on this screen), with nothing else requested? Answer 1 if the entire message is only that single standalone command (in any language, including polite question phrasing such as "can you open ...?"; a plain request to open a website or web address without naming an external browser or another app counts as opening it in the internal browser even when state.windows_tab_shared is false). Answer 0 if the message is a mixed request combining multiple actions, ordinary conversation, a question or request to read/list/describe information, external work (email, reminders, calendar, memory, web search' + appExclusion + '), or asks for separate analysis, summary, or follow-up work in addition to or instead of a single command.';

      const buildRequestForLayout = (
        layout: DecisionTargetLayout,
        stateText: string,
        includeVoiceCompleteCommand: boolean,
        spokenState: SpokenDomainChoiceState | null,
      ): ReflexDecisionRequestShape => {
        const partitionQuestions: Record<string, unknown> = {};
        for (const partition of layout.partitions) {
          partitionQuestions[partition.key] = {
            type: 'choice',
            instructions: partition.instructions,
            criteria: partition.criteria,
          };
        }
        const questions: Record<string, unknown> = {
          addressed: {
            type: 'noul',
            instructions: 'Is Dan directly addressing Jarvis with this turn? Natural spoken continuations or brief acknowledgements followed by a request in this active chat or voice session are addressed to Jarvis.',
          },
          intent: {
            type: 'choice',
            instructions: sharedScroll?.lastScrollDirection
              ? 'Classify the requested intent using state.text, state.situation, and state.windows_shared_scroll.'
              : 'Classify the requested intent.',
            criteria: {
              action: sharedScroll?.lastScrollDirection
                ? `Dan asks Jarvis to perform an action (including a brief follow-up continuation in the recorded ${sharedScroll.lastScrollDirection} scroll direction from state.windows_shared_scroll.lastScrollDirection on the shared internal browser tab).`
                : 'Dan asks Jarvis to perform an action.',
              question: 'Dan asks Jarvis for information or an answer.',
              other: 'No clear request is present.',
            },
          },
          target: {
            type: 'choice',
            instructions: layout.targetInstructions,
            criteria: layout.targetChoices,
          },
          ...partitionQuestions,
          ...(askWholeRequest ? {
            whole_request: {
              type: 'noul',
              instructions: offersPcApps
                ? `${wholeRequestInstructions}${PC_APP_WHOLE_REQUEST_NOTE}`
                : wholeRequestInstructions,
            },
          } : {}),
          ...(appNames ? {
            app_name: { type: 'choice', instructions: appNameInstructions, criteria: appNames.criteria },
          } : {}),
          ...appOpenQuestions?.questions,
          ...(spokenState ? {
            spoken_domain_start: {
              type: 'choice',
              instructions: 'Looking only at state.text and state.text_tokens, if Dan is naming a website domain using a spoken dot-separator word (in any language) or a spaced literal "." between domain labels (including mixed literal-and-spoken addresses such as "news dot bbc.co.uk" or "docs.example punkt org", not already written as one complete literal URL, and NOT an ordinary non-address phrase merely mentioning a dot such as "put a dot in the middle" or "red dot on the screen"), choose the exact token where the full domain itself begins — excluding any surrounding verb, article, preposition, or qualifier even if it is a single letter, and never clipping a prefix or a mixed-separator continuation. Choose none otherwise.',
              criteria: spokenState.startChoices,
            },
            spoken_domain_end: {
              type: 'choice',
              instructions: 'Looking only at state.text and state.text_tokens, if Dan is naming a website domain using a spoken dot-separator word (in any language) or a spaced literal "." between domain labels (including mixed literal-and-spoken addresses, not already written as one complete literal URL, and NOT an ordinary non-address phrase merely mentioning a dot), choose the exact token where the full domain itself ends (the final token of its top-level domain) — excluding any trailing words, prepositions, or qualifiers even if single letters, and never clipping a suffix, a mixed-separator continuation (e.g. ". org"), or a spaced path/query/fragment/port ("/docs", "?lang=da", "#sec", ":8080"). Choose none otherwise.',
              criteria: spokenState.endChoices,
            },
            spoken_domain_separator: {
              type: 'choice',
              instructions: 'Looking only at state.text and state.text_tokens, if Dan is naming a website domain using a spoken dot-separator word (in any language) or a spaced literal "." between domain labels (including mixed literal-and-spoken addresses, not already written as one complete literal URL, and NOT an ordinary non-address phrase merely mentioning a dot), choose the exact token from state.text_tokens serving as the dot separator between labels. Choose none otherwise.',
              criteria: spokenState.separatorChoices,
            },
          } : {}),
          needs_confirmation: {
            type: 'noul',
            instructions: 'Would the requested action have an external effect or require explicit confirmation? Controlling Jarvis workspace windows and its context panel, moving the Jarvis app to one of its pages, opening, selecting or resuming an item its screen lists, staging a reversible Home layout draft widget add/remove control, opening a web address Dan wrote or spoke or a listed website in the internal browser, and non-destructive navigation, single or continuous scrolling, stopping scrolling, reading, clicking an explicitly requested page or cookie-consent button, or typing on a shared internal browser tab are reversible and need no confirmation.',
          },
        };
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
            situation: sharedScroll?.continuousScrollActive
              ? 'Dan is speaking or typing directly to Jarvis in Jarvis\'s own chat or voice interface, and continuous scrolling is currently running on the shared internal browser tab. Brief commands like "stop" or "hold" are addressed to Jarvis to stop scrolling unless Dan clearly means something else (such as media playback or a background task). Voice transcripts can contain background speech or noise fragments.'
              : sharedScroll?.lastScrollDirection
                ? `Dan is speaking or typing directly to Jarvis in Jarvis's own chat or voice interface, and the shared internal browser tab was just scrolled ${sharedScroll.lastScrollDirection} (recorded in state.windows_shared_scroll.lastScrollDirection). Brief follow-up continuations to keep moving further on that shared page are addressed to Jarvis as page scroll actions unless Dan clearly means something else. Voice transcripts can contain background speech or noise fragments.`
                : 'Dan is speaking or typing directly to Jarvis in Jarvis\'s own chat or voice interface, so his requests—including brief acknowledgements or continuations—are addressed to Jarvis unless he is clearly talking to someone else. Voice transcripts can contain background speech or noise fragments.',
            ...(spokenState ? { text_tokens: spokenState.plan.tokens.map((token, index) => `${index}: ${token}`) } : {}),
            ...(isStreaming ? { already_executed: context!.executed!.slice(-8) } : {}),
            ...(context?.windows ? {
              windows_surface: context.windows.surface,
              windows_tab_shared: context.windows.sharedTab,
              ...(sharedScroll ? {
                windows_shared_scroll: {
                  supportsContinuousScroll: sharedScroll.supportsContinuousScroll,
                  continuousScrollActive: sharedScroll.continuousScrollActive,
                  ...(sharedScroll.lastScrollDirection ? { lastScrollDirection: sharedScroll.lastScrollDirection } : {}),
                },
              } : {}),
            } : {}),
          },
          questions,
        };
      };

      const buildUnboundedFlatLayout = (): DecisionTargetLayout => {
        const flatChoices: Record<string, string> = Object.assign(
          Object.create(null) as Record<string, string>,
          { main_agent: 'Use the main Jarvis agent.' },
          buildDecisionTerminalCriteria(hasWindowsCommands),
        );
        for (const target of targets) {
          flatChoices[target.choice] = `${target.description ?? target.choice}${target.liveState ? ` (the app reports it now: ${target.liveState})` : ''}`;
        }
        return {
          targetChoices: flatChoices,
          targetInstructions: 'Choose one exact route.',
          partitions: [],
          domainByGroupChoice: Object.create(null) as Record<string, DecisionTargetDomain>,
        };
      };
      const effectiveInitialLayout = baseLayout ?? buildUnboundedFlatLayout();
      const baseRequest = buildRequestForLayout(effectiveInitialLayout, text.trim(), false, baseSpokenState);

      const v2Context = context?.windowsV2;
      let v2Prepared: PreparedWindowsAppDecisionResult<ReflexDecisionRequestShape> | undefined;
      let activeRequest: ReflexDecisionRequestShape = baseRequest;
      let activeTargets: readonly ReflexTarget[] = targets;
      let activeChoices: Record<string, string> = effectiveInitialLayout.targetChoices;
      let activePartitions: readonly DecisionTargetPartition[] = effectiveInitialLayout.partitions;
      let activeDomainByGroupChoice: Readonly<Record<string, DecisionTargetDomain>> =
        effectiveInitialLayout.domainByGroupChoice;
      let activeSpokenState: SpokenDomainChoiceState | null = baseSpokenState;
      // Scope strict single-attempt transport (1 POST, no 429 retry, no Foundry multi-host 404 loop) to Windows turns.
      let singleAttemptOnly = hasWindowsCommands;
      let expectCompleteCommand = isStreaming;

      if (v2Context) {
        // Anchor state.text, state.text_tokens, and v2 edit spans to the exact same raw owner text
        // (preserving leading whitespace and CRLF). Run dedup/degraded preparation BEFORE choice/byte
        // bound checks so discarded targets or degraded-stripped spoken_domain_* never spuriously reject.
        const v2OwnerText = v2Context.rawText ?? text;
        const v2SpokenState = buildSpokenDomainChoiceState(
          spokenBrowserTool ? buildSpokenDomainTokenPlan(v2OwnerText) : null,
        );
        const askV2CompleteCommand = isStreaming || v2Context.voiceMode === 'partial';
        const v2InitialLayout = buildDecisionTargetLayout(targets, hasWindowsCommands, maxChoices, v2SpokenState)
          ?? buildUnboundedFlatLayout();
        const v2CandidateBaseRequest = buildRequestForLayout(
          v2InitialLayout,
          v2OwnerText,
          askV2CompleteCommand,
          v2SpokenState,
        );
        let rebuiltV2Layout: DecisionTargetLayout | undefined;

        try {
          v2Prepared = prepareWindowsAppDecisionRequest(v2Context.request, v2CandidateBaseRequest, {
            text: v2OwnerText,
            channel: v2Context.channel,
            ...(v2Context.voiceMode !== undefined ? { voiceMode: v2Context.voiceMode } : {}),
            turnId: v2Context.turnId,
            origin: v2Context.origin,
            maxRequestBytes: v2MaxRequestBytes,
            maxChoices,
            baseTargets: targets,
            // Deduplicate v1 control/show-data targets BEFORE partitioning on eligible v2 turns only so
            // eligible turns collapse to flat when <= 255 or partition cleanly without phantom groups,
            // while ineligible v1 turns keep their untouched `#2553` layout.
            rebuildBaseRequestForTargets: (deduplicatedTargets) => {
              const rebuilt = buildDecisionTargetLayout(
                deduplicatedTargets as readonly ReflexTarget[],
                hasWindowsCommands,
                maxChoices,
                v2SpokenState,
              );
              if (!rebuilt) return null;
              rebuiltV2Layout = rebuilt;
              return buildRequestForLayout(rebuilt, v2OwnerText, askV2CompleteCommand, v2SpokenState);
            },
          });
        } catch {
          const fallbackMetrics = measureDecisionRequest(v2CandidateBaseRequest);
          v2Prepared = {
            status: 'error',
            error: {
              kind: 'error',
              code: 'failed',
              reason: 'augmentation_failed',
              message: 'Preparing the Windows app Decision request failed unexpectedly, so nothing was changed.',
              terminal: true,
              retryable: false,
              fallbackToPi: false,
              dispatched: false,
              dispatchState: 'not_sent',
            },
            metrics: fallbackMetrics,
          };
        }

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
              providerAttempts: 0,
            },
          };
        }

        if (v2Prepared.status === 'eligible') {
          activeRequest = v2Prepared.request;
          activeTargets = (v2Prepared.deduplicatedBaseTargets ?? targets) as readonly ReflexTarget[];
          activeSpokenState = v2SpokenState;
          const chosenLayout = rebuiltV2Layout ?? v2InitialLayout;
          const strippedCriteria = record(record(activeRequest.questions.target)?.criteria);
          activeChoices = strippedCriteria
            ? Object.assign(
              Object.create(null) as Record<string, string>,
              Object.fromEntries(
                Object.entries(strippedCriteria).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
              ),
            )
            : chosenLayout.targetChoices;
          activePartitions = chosenLayout.partitions.flatMap((partition) => {
            const partCriteria = record(record(activeRequest.questions[partition.key])?.criteria);
            if (!partCriteria) return [];
            return [{
              key: partition.key,
              domain: partition.domain,
              instructions: partition.instructions,
              criteria: Object.assign(
                Object.create(null) as Record<string, string>,
                Object.fromEntries(
                  Object.entries(partCriteria).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
                ),
              ),
            }];
          });
          activeDomainByGroupChoice = Object.assign(
            Object.create(null) as Record<string, DecisionTargetDomain>,
            Object.fromEntries(
              Object.entries(chosenLayout.domainByGroupChoice).filter(([groupKey]) => Object.hasOwn(activeChoices, groupKey)),
            ),
          );
          singleAttemptOnly = true;
          expectCompleteCommand = Object.hasOwn(activeRequest.questions, 'complete_command');
        } else if (v2Prepared.status === 'degraded') {
          activeRequest = v2Prepared.request;
          const chosenDegradedLayout = rebuiltV2Layout ?? v2InitialLayout;
          const degradedTargetCriteria = record(record(activeRequest.questions.target)?.criteria);
          activeChoices = degradedTargetCriteria
            ? Object.assign(
              Object.create(null) as Record<string, string>,
              Object.fromEntries(
                Object.entries(degradedTargetCriteria).filter(
                  (entry): entry is [string, string] => typeof entry[1] === 'string',
                ),
              ),
            )
            : Object.create(null) as Record<string, string>;
          activePartitions = chosenDegradedLayout.partitions.flatMap((partition) => {
            const partCriteria = record(record(activeRequest.questions[partition.key])?.criteria);
            if (!partCriteria) return [];
            return [{
              key: partition.key,
              domain: partition.domain,
              instructions: partition.instructions,
              criteria: Object.assign(
                Object.create(null) as Record<string, string>,
                Object.fromEntries(
                  Object.entries(partCriteria).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
                ),
              ),
            }];
          });
          activeDomainByGroupChoice = Object.assign(
            Object.create(null) as Record<string, DecisionTargetDomain>,
            Object.fromEntries(
              Object.entries(chosenDegradedLayout.domainByGroupChoice).filter(([groupKey]) =>
                Object.hasOwn(activeChoices, groupKey)),
            ),
          );
          const survivingChoiceKeys = new Set<string>(Object.keys(activeChoices));
          for (const partition of activePartitions) {
            for (const key of Object.keys(partition.criteria)) {
              survivingChoiceKeys.add(key);
            }
          }
          activeTargets = targets.filter((target) => survivingChoiceKeys.has(target.choice));
          activeSpokenState = null;
          singleAttemptOnly = true;
          expectCompleteCommand = Object.hasOwn(activeRequest.questions, 'complete_command');
        } else if (!baseLayout) {
          return { failure: 'invalid_answer' };
        }
      }

      const isActiveV2 = v2Prepared?.status === 'eligible' || v2Prepared?.status === 'degraded';
      let providerAttempts = 0;
      const v2FailureOrBare = (failure: JevFailure): ReflexClassification | JevFailure => {
        const tagged = tagJevFailure(failure, decision.provider) as JevFailure;
        if (v2Prepared && (v2Prepared.status === 'eligible' || v2Prepared.status === 'degraded')) {
          return {
            addressed: true,
            intent: 'action',
            confidence: 0,
            needsConfirmation: false,
            target: null,
            windowsV2: {
              prepared: v2Prepared,
              rawResponse: tagged,
              metrics: v2Prepared.metrics,
              providerAttempts,
              failure: tagged,
            },
          };
        }
        return failure;
      };

      const v2LimitErrorOrBare = (
        reason: 'decision_choice_limit_exceeded' | 'decision_request_too_large',
        message: string,
      ): ReflexClassification | JevFailure => {
        if (v2Prepared && (v2Prepared.status === 'eligible' || v2Prepared.status === 'degraded')) {
          return {
            addressed: true,
            intent: 'action',
            confidence: 0,
            needsConfirmation: false,
            target: null,
            windowsV2: {
              prepared: {
                status: 'error',
                error: {
                  kind: 'error',
                  code: 'failed',
                  reason,
                  message,
                  terminal: true,
                  retryable: false,
                  fallbackToPi: false,
                  dispatchState: 'not_sent',
                  dispatched: false,
                },
                metrics: v2Prepared.metrics,
              },
              metrics: v2Prepared.metrics,
              providerAttempts: 0,
            },
          };
        }
        return { failure: 'invalid_answer' };
      };

      const effectiveMaxChoices = isActiveV2 ? Math.min(maxChoices, DECISION_CHOICE_MAX_OPTIONS) : maxChoices;
      if (Object.keys(activeChoices).length > effectiveMaxChoices) {
        return v2LimitErrorOrBare(
          'decision_choice_limit_exceeded',
          'The combined Windows screen Decision request exceeded the provider choice-option limit, so nothing was changed.',
        );
      }
      for (const question of Object.values(activeRequest.questions)) {
        const q = record(question);
        const qCriteria = q?.type === 'choice' ? record(q.criteria) : undefined;
        if (qCriteria && Object.keys(qCriteria).length > effectiveMaxChoices) {
          return v2LimitErrorOrBare(
            'decision_choice_limit_exceeded',
            'The combined Windows screen Decision request exceeded the provider choice-option limit, so nothing was changed.',
          );
        }
      }
      const effectiveMaxRequestBytes = isActiveV2
        ? Math.min(v2MaxRequestBytes, WINDOWS_DECISION_MAX_REQUEST_BYTES)
        : maxRequestBytes;
      let body = JSON.stringify(activeRequest);
      if (
        !Number.isFinite(effectiveMaxRequestBytes) ||
        effectiveMaxRequestBytes <= 0 ||
        Buffer.byteLength(body, 'utf8') > effectiveMaxRequestBytes
      ) {
        return v2LimitErrorOrBare(
          'decision_request_too_large',
          'The combined Windows screen Decision request exceeded the single-request size bound, so nothing was changed.',
        );
      }

      if (signal.aborted) return null;
      // System One answers independent questions against the same text. Fit the existing
      // selection into the spare bytes only after the actual Windows layout has been chosen.
      // Neither this optimization nor its size can drop a target, delay a partial or grant a write.
      let selection;
      const ownerText = activeRequest.state.text;
      if (appOpenQuestions && typeof ownerText === 'string' && ownerText.trim() === text.trim() &&
          Object.hasOwn(activeRequest.questions, 'app_literal_write') &&
          Object.hasOwn(activeRequest.questions, 'app_new_document') && mayBatchLiteralText(ownerText)) {
        const words = buildLiteralTextRequest(ownerText, effectiveMaxChoices, jevChoiceConfidenceThreshold,
          reflexCompleteCommandThreshold);
        if (words) {
          const combined = { ...activeRequest, state: { ...activeRequest.state, tokens: words.state.tokens },
            questions: { ...activeRequest.questions, ...words.questions } };
          const encoded = JSON.stringify(combined);
          if (Buffer.byteLength(encoded, 'utf8') <= effectiveMaxRequestBytes) {
            selection = words;
            body = encoded;
            if (v2Prepared?.status === 'eligible' || v2Prepared?.status === 'degraded') {
              const { baseBytes, deduplicatedV1ControlTargets } = v2Prepared.metrics;
              v2Prepared = { ...v2Prepared, request: combined,
                metrics: measureDecisionRequest(combined, baseBytes, deduplicatedV1ControlTargets) };
            }
          }
        }
      }
      // Windows turns use a strict single-attempt transport: never loop Microsoft Foundry hosts on 404
      // and never automatically retry HTTP 429 inside a turn.
      const effectiveFetcher = singleAttemptOnly ? singleAttemptTransport : fetcher;

      let response: Response;
      try {
        providerAttempts += 1;
        response = await effectiveFetcher(endpoint, {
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
            return v2FailureOrBare(jevFailureFromStatus(429));
          }
          const delay = retryDelay(response.headers.get('retry-after'));
          await response.body?.cancel().catch(() => {});
          if (delay === undefined || delay >= requestTimeoutMs) return jevFailureFromStatus(429);
          if (requestSignal.aborted) {
            return signal.aborted ? null : { failure: 'timeout' };
          }
          await wait(delay, requestSignal);
          providerAttempts += 1;
          response = await effectiveFetcher(endpoint, {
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
        return v2FailureOrBare(requestSignal.aborted ? { failure: 'timeout' } : { failure: 'network_error' });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return v2FailureOrBare(jevFailureFromStatus(response.status));
      }
      if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
        await response.body?.cancel().catch(() => {});
        return v2FailureOrBare({ failure: 'invalid_answer' });
      }
      let payload: Record<string, unknown> | undefined;
      try {
        payload = record(await readBounded(response));
      } catch {
        if (signal.aborted) return null;
        return v2FailureOrBare(requestSignal.aborted ? { failure: 'timeout' } : { failure: 'invalid_answer' });
      }
      const answers = record(payload?.answers);
      if (!answers) return v2FailureOrBare({ failure: 'invalid_answer' });

      if (v2Prepared?.status === 'degraded' && !Object.hasOwn(activeRequest.questions, 'target')) {
        const degradedAddressed = Object.hasOwn(activeRequest.questions, 'addressed')
          ? answer(answers, 'addressed', 'noul')?.noul
          : undefined;
        const degradedComplete = expectCompleteCommand
          ? answer(answers, 'complete_command', 'noul')?.noul
          : undefined;
        if (
          (Object.hasOwn(activeRequest.questions, 'addressed') && !validProbability(degradedAddressed)) ||
          (expectCompleteCommand && !validProbability(degradedComplete))
        ) {
          return v2FailureOrBare({ failure: 'invalid_answer' });
        }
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
            providerAttempts,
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
      const hasTargetQuestion = Object.hasOwn(activeRequest.questions, 'target');
      const intent = intentAnswer?.choice;
      const choice = hasTargetQuestion ? routeAnswer?.choice : undefined;
      const routeConfidence = hasTargetQuestion ? routeAnswer?.confidence : intentAnswer?.confidence;
      if (!validProbability(addressed) ||
          (Object.hasOwn(activeRequest.questions, 'needs_confirmation') && !validProbability(confirmation)) ||
          (expectCompleteCommand && !validProbability(completeCommand)) ||
          (Object.hasOwn(activeRequest.questions, 'whole_request') && !validProbability(wholeRequest)) ||
          (isStreaming && context?.final && context.executed!.length > 0 &&
           (selectedContradiction === undefined || validContradictionConfidence === undefined)) ||
          (intent !== 'action' && intent !== 'question' && intent !== 'other') ||
          !validProbability(intentAnswer?.confidence) ||
          (hasTargetQuestion && (
            typeof choice !== 'string' || !Object.hasOwn(activeChoices, choice) ||
            !validProbability(routeConfidence)
          ))) {
        return v2FailureOrBare({ failure: 'invalid_answer' });
      }

      if (isStreaming && context?.final && context.executed!.length > 0 &&
          validContradictionConfidence !== undefined &&
          validContradictionConfidence < jevChoiceConfidenceThreshold) {
        selectedContradiction = 'none';
      }
      const completeCommandScore = validProbability(completeCommand) ? completeCommand : undefined;
      let terminalCommand: WindowsCommandNoExecReason | undefined =
        typeof choice === 'string' ? terminalReasonFromChoice(choice) : undefined;
      let confidence = validProbability(routeConfidence)
        ? Math.min(intentAnswer.confidence, routeConfidence)
        : intentAnswer.confidence;
      let resolvedChoice: string | undefined = typeof choice === 'string' ? choice : undefined;

      if (hasTargetQuestion && activePartitions.length > 0 && typeof choice === 'string') {
        const partitionResults: Array<{
          readonly partition: DecisionTargetPartition;
          readonly choice: string;
          readonly confidence: number;
          readonly terminal: WindowsCommandNoExecReason | undefined;
          readonly isConcrete: boolean;
        }> = [];
        for (const partition of activePartitions) {
          const partAnswer = answer(answers, partition.key, 'choice');
          const partChoice = partAnswer?.choice;
          const partConfidence = partAnswer?.confidence;
          if (typeof partChoice !== 'string' || !Object.hasOwn(partition.criteria, partChoice) ||
              !validProbability(partConfidence)) {
            return v2FailureOrBare({ failure: 'invalid_answer' });
          }
          const partTerminal = terminalReasonFromChoice(partChoice);
          partitionResults.push({
            partition,
            choice: partChoice,
            confidence: partConfidence,
            terminal: partTerminal,
            isConcrete: partChoice !== 'none' && partTerminal === undefined,
          });
        }
        const selectedDomain = activeDomainByGroupChoice[choice];
        if (selectedDomain) {
          const domainIsWindows = hasWindowsCommands && selectedDomain !== 'tools';
          const domainResults = partitionResults.filter((item) => item.partition.domain === selectedDomain);
          const otherConcreteItems = partitionResults.filter((item) =>
            item.partition.domain !== selectedDomain &&
            item.isConcrete &&
            item.confidence >= jevChoiceConfidenceThreshold);
          const concreteInDomain = domainResults.filter((item) => item.isConcrete);
          const terminalsInDomain = domainIsWindows
            ? domainResults.filter((item) => item.terminal !== undefined)
            : [];
          const confidentTerminals = terminalsInDomain.filter((item) => item.confidence >= jevChoiceConfidenceThreshold);
          const weakTerminals = terminalsInDomain.filter((item) => item.confidence < jevChoiceConfidenceThreshold);
          const confidentAmbiguous = confidentTerminals.filter((item) => item.terminal === 'ambiguous');

          if (otherConcreteItems.length > 0 || concreteInDomain.length > 1 || confidentAmbiguous.length > 0) {
            resolvedChoice = undefined;
            terminalCommand = domainIsWindows ? 'ambiguous' : undefined;
            const conflictScores = [
              ...otherConcreteItems.map((item) => item.confidence),
              ...concreteInDomain.map((item) => item.confidence),
              ...confidentAmbiguous.map((item) => item.confidence),
            ];
            if (conflictScores.length > 0) confidence = Math.min(confidence, ...conflictScores);
          } else if (concreteInDomain.length === 1) {
            const picked = concreteInDomain[0]!;
            if (domainIsWindows && terminalsInDomain.length > 0) {
              // Genuine conflict between a concrete target in one part and a terminal sentinel in another part: never silently execute.
              resolvedChoice = undefined;
              terminalCommand = 'ambiguous';
              confidence = Math.min(confidence, picked.confidence, ...terminalsInDomain.map((item) => item.confidence));
            } else {
              resolvedChoice = picked.choice;
              confidence = Math.min(confidence, picked.confidence);
            }
          } else {
            resolvedChoice = undefined;
            if (!domainIsWindows) {
              terminalCommand = undefined;
              if (domainResults.length > 0) {
                confidence = Math.min(confidence, ...domainResults.map((item) => item.confidence));
              }
            } else if (confidentTerminals.length > 0) {
              const distinctReasons = new Set(confidentTerminals.map((item) => item.terminal!));
              if (distinctReasons.size === 1) {
                terminalCommand = [...distinctReasons][0]!;
                confidence = Math.min(confidence, Math.max(...confidentTerminals.map((item) => item.confidence)));
              } else {
                // Confident disagreement between different terminal reasons across chunks -> ambiguous.
                terminalCommand = 'ambiguous';
                confidence = Math.min(confidence, ...confidentTerminals.map((item) => item.confidence));
              }
            } else if (weakTerminals.length > 0) {
              // Weak (< threshold) terminal answers cannot truthfully claim missing or unsupported.
              terminalCommand = 'ambiguous';
              confidence = Math.min(confidence, Math.max(...weakTerminals.map((item) => item.confidence)));
            } else {
              // Every part of this Windows domain returned `none`: truthful no-match across all parts.
              terminalCommand = 'missing';
              if (domainResults.length > 0) {
                confidence = Math.min(confidence, ...domainResults.map((item) => item.confidence));
              }
            }
          }
        } else {
          resolvedChoice = choice === 'main_agent' ? 'main_agent' : undefined;
        }
      }

      let target: ReflexTarget | null = null;
      const readSpokenDomainAnswers = () => {
        if (!activeSpokenState) return null;
        const startAnswer = answer(answers, 'spoken_domain_start', 'choice');
        const endAnswer = answer(answers, 'spoken_domain_end', 'choice');
        const sepAnswer = answer(answers, 'spoken_domain_separator', 'choice');
        const startChoice = startAnswer?.choice;
        const endChoice = endAnswer?.choice;
        const sepChoice = sepAnswer?.choice;
        const startConf = startAnswer?.confidence;
        const endConf = endAnswer?.confidence;
        const sepConf = sepAnswer?.confidence;
        if (typeof startChoice !== 'string' || !Object.hasOwn(activeSpokenState.startChoices, startChoice) ||
            typeof endChoice !== 'string' || !Object.hasOwn(activeSpokenState.endChoices, endChoice) ||
            typeof sepChoice !== 'string' || !Object.hasOwn(activeSpokenState.separatorChoices, sepChoice) ||
            !validProbability(startConf) || !validProbability(endConf) || !validProbability(sepConf)) {
          return null;
        }
        return { startChoice, endChoice, sepChoice, startConf, endConf, sepConf };
      };
      const isSpokenWebChoice = resolvedChoice === spokenWebChoices.current || resolvedChoice === spokenWebChoices.newTab;
      if (isSpokenWebChoice) {
        if (!activeSpokenState || !spokenBrowserTool) return v2FailureOrBare({ failure: 'invalid_answer' });
        const spoken = readSpokenDomainAnswers();
        if (!spoken) {
          // Malformed/missing/out-of-membership spoken_domain_* reply on an address decision: fail closed as
          // terminal ambiguous (no web dispatch, no PI retry) without affecting ordinary non-address turns.
          confidence = 0;
          terminalCommand = 'ambiguous';
        } else {
          confidence = Math.min(confidence, spoken.startConf, spoken.endConf, spoken.sepConf);
          if (spoken.startChoice === 'none' || spoken.endChoice === 'none' || spoken.sepChoice === 'none' ||
              spoken.startConf < jevChoiceConfidenceThreshold || spoken.endConf < jevChoiceConfidenceThreshold ||
              spoken.sepConf < jevChoiceConfidenceThreshold) {
            terminalCommand = 'ambiguous';
          } else {
            const startIndex = Number(spoken.startChoice.slice(4));
            const endIndex = Number(spoken.endChoice.slice(4));
            const separatorValue = activeSpokenState.separatorById.get(spoken.sepChoice);
            const resolved = separatorValue
              ? resolveSpokenWebDestination(activeSpokenState.plan, { startIndex, endIndex, separator: separatorValue })
              : null;
            if (!resolved) {
              terminalCommand = 'unsupported';
            } else {
              target = createWebDestinationTarget(
                spokenBrowserTool,
                resolved,
                resolvedChoice === spokenWebChoices.newTab,
                resolvedChoice,
                context?.windows?.sharedTab === true,
              );
            }
          }
        }
      } else if (resolvedChoice && resolvedChoice !== 'main_agent' && terminalCommand === undefined) {
        const candidate = activeTargets.find((item) => item.choice === resolvedChoice) ?? null;
        // Never allow a truncated literal URL fragment (`open_web_url*`) or partial match to execute unless all
        // three parallel `spoken_domain_*` answers are structurally valid, in-membership, finite-confidence, and
        // either all confidently `'none'` or unanimously resolved to the exact same canonical URL.
        if (candidate && activeSpokenState && candidate.tool.name === 'browser_do' && candidate.choice.startsWith('open_web_')) {
          const spoken = readSpokenDomainAnswers();
          if (!spoken) {
            confidence = 0;
            terminalCommand = 'ambiguous';
          } else if (spoken.startChoice === 'none' && spoken.endChoice === 'none' && spoken.sepChoice === 'none') {
            if (spoken.startConf < jevChoiceConfidenceThreshold ||
                spoken.endConf < jevChoiceConfidenceThreshold ||
                spoken.sepConf < jevChoiceConfidenceThreshold) {
              confidence = Math.min(confidence, spoken.startConf, spoken.endConf, spoken.sepConf);
              terminalCommand = 'ambiguous';
            } else {
              target = candidate;
            }
          } else if (spoken.startChoice === 'none' || spoken.endChoice === 'none' || spoken.sepChoice === 'none' ||
              spoken.startConf < jevChoiceConfidenceThreshold ||
              spoken.endConf < jevChoiceConfidenceThreshold ||
              spoken.sepConf < jevChoiceConfidenceThreshold) {
            confidence = Math.min(confidence, spoken.startConf, spoken.endConf, spoken.sepConf);
            terminalCommand = 'ambiguous';
          } else {
            const startIndex = Number(spoken.startChoice.slice(4));
            const endIndex = Number(spoken.endChoice.slice(4));
            const separatorValue = activeSpokenState.separatorById.get(spoken.sepChoice);
            const spokenResolved = separatorValue
              ? resolveSpokenWebDestination(activeSpokenState.plan, { startIndex, endIndex, separator: separatorValue })
              : null;
            if (!spokenResolved) {
              confidence = Math.min(confidence, spoken.startConf, spoken.endConf, spoken.sepConf);
              terminalCommand = 'unsupported';
            } else if (spokenResolved.url !== candidate.arguments.url) {
              confidence = Math.min(confidence, spoken.startConf, spoken.endConf, spoken.sepConf);
              terminalCommand = 'ambiguous';
            } else {
              target = candidate;
            }
          }
        } else if (candidate?.ownerTextArgument === 'goal') {
          const goal = text.trim();
          target = /\p{Cc}/u.test(goal) ? null : { ...candidate, arguments: { ...candidate.arguments, goal } };
        } else if (candidate?.ownerTextArgument) {
          // Without a confident app name there is nothing to open or close, so the main agent takes the turn.
          const named = appNames && Object.hasOwn(activeRequest.questions, 'app_name')
            ? answer(answers, 'app_name', 'choice') : undefined;
          const app = typeof named?.choice === 'string' ? appNames!.names.get(named.choice) : undefined;
          if (app && validProbability(named!.confidence) && named!.confidence >= jevChoiceConfidenceThreshold) {
            confidence = Math.min(confidence, named!.confidence);
            target = { ...candidate, arguments: { ...candidate.arguments, [candidate.ownerTextArgument]: app } };
          }
        } else {
          target = candidate;
        }
      }

      let appOpens: ClassificationAppOpens | undefined;
      let appGate: AppOpenGate | undefined;
      // Several apps in one message: no single control target can stand for it.
      let severalApps = false;
      let appsOnly = false;
      const appTarget = targets.find((item) => item.choice === 'pc_app_open');
      if (appOpenQuestions && appTarget?.ownerTextArgument &&
          Object.hasOwn(activeRequest.questions, 'independent_app_open')) {
        const confidently = (key: string): boolean => {
          const score = answer(answers, key, 'noul')?.noul;
          return validProbability(score) && score >= reflexCompleteCommandThreshold;
        };
        const confidentChoice = (key: string): string | undefined => {
          const given = answer(answers, key, 'choice');
          return typeof given?.choice === 'string' && validProbability(given.confidence) &&
              given.confidence >= jevChoiceConfidenceThreshold
            ? given.choice : undefined;
        };
        const names: string[] = [];
        const stepChoices = new Map<string, string | undefined>();
        const documentWord = confidentChoice('app_new_document');
        let newDocumentApp: string | undefined;
        let covered = 0;
        let unsure = 0;
        let split = 0;
        for (const { key, start, names: offered } of appOpenQuestions.positions) {
          if (start < covered) continue;
          const given = answer(answers, key, 'choice');
          const chosen = offered.get(String(given?.choice));
          const shares = appNameShares(given);
          const starts = shares !== undefined && shares.starts >= reflexCompleteCommandThreshold;
          const app = confidentChoice(key) !== undefined || starts && shares.chosen >= appNameEndShare
            ? chosen : undefined;
          if (!app) {
            if (chosen) {
              unsure += 1;
              if (starts) split += 1;
            }
            continue;
          }
          covered = start + app.split(/\s+/u).length;
          if (documentWord === `word_${start + 1}`) newDocumentApp = app;
          if (!names.some((name) => isSameApp(name, app))) {
            names.push(app);
            stepChoices.set(app, confidentChoice(`app_step_at_${start + 1}`));
          }
        }
        const countAnswer = answer(answers, 'app_open_count', 'choice');
        const rawCount = /^count_(\d+)$/u.exec(String(countAnswer?.choice))?.[1];
        appGate = {
          appIntent: gateBand(intentAnswer.confidence),
          appIndependent: gateBand(answer(answers, 'independent_app_open', 'noul')?.noul),
          appTogether: gateBand(answer(answers, 'app_opens_together', 'noul')?.noul),
          appOnly: gateBand(answer(answers, 'only_app_opens', 'noul')?.noul),
          appCount: gateBand(countAnswer?.confidence),
          appLiteral: gateBand(answer(answers, 'app_literal_write', 'noul')?.noul),
          ...(rawCount === undefined ? {} : { appsCounted: Number(rawCount) }),
          appsNamed: names.length,
          appsUnsure: unsure,
          appsSplit: split,
        };
        if (confidently('independent_app_open') && addressed >= reflexAddressedThreshold && intent === 'action' &&
            intentAnswer.confidence >= jevChoiceConfidenceThreshold &&
            (completeCommandScore === undefined || completeCommandScore >= reflexCompleteCommandThreshold)) {
          const counted = confidentChoice('app_open_count');
          const count = counted === undefined ? undefined : Number(counted.slice('count_'.length));
          severalApps = names.length > 1 || (count ?? 0) > 1;
          const namesComplete = unsure === 0 && count === names.length;
          const together = confidently('app_opens_together');
          const stepOf = (app: string): number | undefined => {
            const given = stepChoices.get(app);
            if (given) return given === 'blocked' ? undefined : Number(given.slice('step_'.length));
            // Unsure of the step: one app is simply opened; several only when Dan clearly gives them no order.
            return !severalApps || together && namesComplete ? 1 : undefined;
          };
          const stepped = names.flatMap((app) => {
            const step = stepOf(app);
            return step === undefined ? [] : [{ app, step }];
          }).sort((left, right) => left.step - right.step);
          // Leaning "not at once" while every step says at once: the order is uncertain, so none is taken.
          const togetherScore = answer(answers, 'app_opens_together', 'noul')?.noul;
          const contradicted = stepped.length > 1 && stepped.every(({ step }) => step === 1) &&
            validProbability(togetherScore) && togetherScore < 0.5;
          const launchable: typeof stepped = [];
          for (const item of contradicted ? [] : stepped) {
            // A later step starts only when every app is known and the step before it is started here too.
            if (item.step === 1 || namesComplete && launchable.some(({ step }) => step === item.step - 1)) {
              launchable.push(item);
            }
          }
          const needsSuccessScore = answer(answers, 'app_order_needs_success', 'noul')?.noul;
          const needsSuccess = !(validProbability(needsSuccessScore) &&
            needsSuccessScore <= 1 - reflexCompleteCommandThreshold);
          appGate = {
            ...appGate,
            appsHeld: names.length - launchable.length,
            appSteps: new Set(launchable.map(({ step }) => step)).size,
          };
          const complete = severalApps && launchable.length > 1 && count === launchable.length &&
            confidently('only_app_opens');
          // They only open apps: none carries a turn-ending reply or scope.
          const { choice: appChoice, tool, description, ownerTextArgument, arguments: args } = appTarget;
          const wantsNewDocument = (app: unknown): boolean => newDocumentApp !== undefined &&
            typeof app === 'string' && isSameApp(app, newDocumentApp);
          if (target?.choice === 'pc_app_open' && wantsNewDocument(target.arguments[ownerTextArgument])) {
            target = { ...target, arguments: { ...target.arguments, newDocument: true } };
          }
          const literalWrite = confidently('app_literal_write') && count === 1 && namesComplete &&
            launchable.length === 1 && wantsNewDocument(launchable[0]!.app) &&
            !(validProbability(confirmation) && confirmation >= reflexConfirmationThreshold);
          if (launchable.length > 0) {
            appOpens = {
              ...(literalWrite ? { literalWrite: true as const } : {}),
              ...(literalWrite && selection ? { literalSelection: selection.parse(answers) } : {}),
              targets: launchable.map(({ app, step }) => ({
                choice: appChoice, tool, ownerTextArgument,
                ...(description === undefined ? {} : { description }),
                arguments: { ...args, [ownerTextArgument]: app, ...(wantsNewDocument(app) ? { newDocument: true } : {}) },
                ...(step === 1 ? {} : {
                  launchAfter: {
                    step,
                    apps: launchable.filter((earlier) => earlier.step === step - 1).map((earlier) => earlier.app),
                    needsSuccess,
                  },
                }),
              })),
              complete,
            };
          }
          if (severalApps) {
            appsOnly = !target || target.choice === 'pc_app_open';
            target = null;
            terminalCommand = undefined;
          }
        }
      }
      const wholeRequestScore = severalApps ? (appOpens?.complete ? 1 : 0)
        : validProbability(wholeRequest) ? wholeRequest : undefined;
      return {
        addressed: addressed >= reflexAddressedThreshold,
        intent,
        confidence,
        // An app action replays no listed control; the PC tool's own approval stays the authority.
        needsConfirmation: !appsOnly && !target?.ownerTextArgument && validProbability(confirmation)
          ? confirmation >= reflexConfirmationThreshold : false,
        ...(completeCommandScore === undefined ? {} : { completeCommand: completeCommandScore >= reflexCompleteCommandThreshold }),
        ...(wholeRequestScore === undefined ? {} : {
          wholeRequest: wholeRequestScore >= reflexCompleteCommandThreshold,
          wholeRequestScore,
        }),
        ...(selectedContradiction === undefined ? {} : {
          contradictedAction: selectedContradiction === 'none' ? null : selectedContradiction,
        }),
        ...(terminalCommand ? { terminalCommand } : {}),
        ...(appOpens ? { appOpens } : {}),
        ...(appGate ? { appGate } : {}),
        ...(v2Prepared && (v2Prepared.status === 'eligible' || v2Prepared.status === 'degraded') ? {
          windowsV2: {
            prepared: v2Prepared,
            rawResponse: { answers },
            metrics: v2Prepared.metrics,
            providerAttempts,
          },
        } : {}),
        target,
      };
  };

  return {
    async classify(text, targets, signal, context) {
      if (typeof text !== 'string' || !text.trim() || signal.aborted) return null;
      const v2OwnerText = context?.windowsV2?.rawText ?? text;
      if (text.length > WINDOWS_OWNER_TEXT_MAX_CHARS || v2OwnerText.length > WINDOWS_OWNER_TEXT_MAX_CHARS) {
        return probeV2WithoutDecision(text, signal, context, undefined, {
          kind: 'error',
          code: 'unsupported',
          reason: 'input_exceeds_decision_bound',
          message: 'That message exceeds the maximum length supported for a single Windows app Decision request, so nothing was changed.',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatched: false,
          dispatchState: 'not_sent',
          unclassifiedPreDispatch: true,
        });
      }
      let decision: DecisionTarget | undefined;
      try {
        decision = await resolveTarget(signal);
      } catch {
        return probeV2WithoutDecision(text, signal, context, { failure: 'network_error' });
      }
      if (!decision) {
        return probeV2WithoutDecision(text, signal, context, { failure: 'network_error' });
      }
      const result = await decideWith(decision, text, targets, signal, context);
      return result === null ? null : { ...result, provider: decision.provider };
    },

    async literalText(text, signal, onlyWrite) {
      const request = buildLiteralTextRequest(text, maxChoices, jevChoiceConfidenceThreshold,
        reflexCompleteCommandThreshold, onlyWrite ? literalWriteQuestion : undefined);
      if (!request || signal.aborted) return null;
      try {
        const decision = await resolveTarget(signal);
        if (!decision) return null;
        const body = JSON.stringify({ model: decision.model, state: request.state, questions: request.questions });
        if (!(Buffer.byteLength(body, 'utf8') <= maxRequestBytes)) return null;
        const response = await singleAttemptTransport(decision.endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: 'Bearer '.concat(decision.token),
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(requestTimeoutMs, literalTextTimeoutMs))]),
        });
        if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const answers = record(record(await readBounded(response))?.answers);
        return answers ? request.parse(answers) : null;
      } catch {
        return null;
      }
    },
  };
}

export function windowsNoExecReply(status: WindowsCommandNoExecReason, surface?: WindowsTurnOrigin['surface']): string {
  if (status === 'missing') return 'Could not find that target on the current screen.';
  if (status === 'ambiguous') return 'That command is ambiguous on the current screen. Specify which target you want.';
  return surface === 'widget'
    ? 'That command is not supported in the compact widget.'
    : 'That command is not supported here.';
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

function isSharedBrowserTarget(target: ReflexTarget | null | undefined): boolean {
  return target?.choice === 'browser_shared_page' || target?.choice === 'browser_shared_scroll_stop';
}

/**
 * Resolves an identified Windows app command that cannot execute (missing, ambiguous, unsupported,
 * confirmation-required, or low-confidence command selection) into a clear terminal result with
 * zero tool dispatches and zero PI fallback.
 */
function resolveWindowsNoExecTerminal(
  classification: ReflexClassification | null,
  request: FastifyRequest,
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
      const sharedPageScopeAmbiguous = isSharedBrowserTarget(classification.target) &&
        classification.confidence >= jevChoiceConfidenceThreshold;
      const reply = sharedPageScopeAmbiguous
        ? 'Please ask for one browser action at a time on this page.'
        : windowsNoExecReply('ambiguous', origin?.surface);
      return windowsNoExecAction(
        'ambiguous',
        'ambiguous',
        reply,
        sharedPageScopeAmbiguous
          ? `Fast path resolved uncertain shared-page browser request as ambiguous action scope without running a tool: ${reply}`
          : `Fast path resolved uncertain Windows command as ambiguous without running a tool: ${reply}`,
      );
    }
    if (isSharedBrowserTarget(classification.target) && isVerifiedWindowsV2OwnerOrigin(request)) {
      return windowsV2SafeConversationResult(
        'shared_browser_whole_request_rejected',
        classification.windowsV2?.providerAttempts,
      );
    }
    // Genuine separate analysis beyond the single app command stays on PI.
    return null;
  }
  if (classification.needsConfirmation) {
    const reply = 'Did not run that command; it requires confirmation.';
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
  binding: WindowsControlV2Binding | undefined,
): string {
  const action = outcome.plan.command.action;
  const boundTargets = binding
    ? [...binding.controlContext.targets, ...(binding.controlContext.recent ?? [])]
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
      return `Moved ${safeTarget} earlier.`;
    case 'move-after':
      return `Moved ${safeTarget} later.`;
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

function formatReplayedWindowsV2ReflexResult(
  outcome: Extract<WindowsAppDecisionTurnOutcome, { kind: 'control_applied' | 'show_data_applied' }>,
  binding: WindowsControlV2Binding,
): ReflexActionResult {
  if (outcome.kind === 'control_applied') {
    const auditArgs = {
      redacted: true,
      operation: 'control',
      action: outcome.plan.command.action,
      ref: outcome.plan.command.ref,
    };
    const auditResult = {
      redacted: true,
      applied: true,
      replayed: true,
      action: outcome.receipt.action,
      ref: outcome.receipt.ref,
      ...(outcome.receipt.revision !== undefined ? { revision: outcome.receipt.revision } : {}),
    };
    const reply = windowsV2ControlReply(outcome, binding);
    const note = `Windows v2 control (${outcome.plan.command.action}) applied: ${reply}`;
    return {
      tool: 'workspace_command',
      arguments: auditArgs,
      result: auditResult,
      outcome: 'ok',
      note,
      ...(outcome.separatePiAnalysisRequested ? {} : { reply, terminalStatus: 'completed' as const }),
    };
  }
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
    replayed: true,
    topic: outcome.receipt.topic,
    intent: outcome.intent,
  };
  const reply = outcome.answer.trim() || `Showed ${showReq.topic}.`;
  const note = `Windows v2 show-data (${showReq.topic}) applied: ${reply}`;
  return {
    tool: 'workspace_command',
    arguments: auditArgs,
    result: auditResult,
    outcome: 'ok',
    note,
    ...(outcome.separatePiAnalysisRequested ? {} : { reply, terminalStatus: 'completed' as const }),
  };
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

const WINDOWS_V2_FALLBACK_REASON: Readonly<Record<'refused' | 'unverified' | 'failed', string>> = {
  refused: 'The Windows command was refused.',
  unverified: 'Sent the Windows command, but could not confirm its outcome. Check the Windows app before retrying.',
  failed: 'The Windows command failed.',
};

function sanitizeWindowsV2FailureReason(
  value: unknown,
  status: 'refused' | 'unverified' | 'failed',
): string {
  if (typeof value !== 'string') return WINDOWS_V2_FALLBACK_REASON[status];
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 300 || /[\p{Cc}]/u.test(trimmed)) {
    return WINDOWS_V2_FALLBACK_REASON[status];
  }
  if (status === 'unverified' && /^(?:done|not done)\b/iu.test(trimmed)) {
    return WINDOWS_V2_FALLBACK_REASON.unverified;
  }
  return trimmed;
}

function windowsV2ErrorResult(
  error: WindowsAppDecisionExecutionError,
  providerAttempts?: number,
): ReflexActionResult {
  const { terminalStatus, outcome, status } = windowsV2ErrorOutcomeAndStatus(error);
  const safeMessage = sanitizeWindowsV2FailureReason(error.message, status);
  const receiptBase = {
    redacted: true,
    code: error.code,
    reason: error.reason,
    terminal: true,
    retryable: false,
    fallbackToPi: false,
    dispatchState: error.dispatchState,
    dispatched: error.dispatched,
    ...(providerAttempts !== undefined ? { decisionCalls: providerAttempts } : {}),
  };
  return {
    tool: error.dispatched ? 'workspace_command' : 'windows_command',
    arguments: { redacted: true, status, reason: error.reason },
    result: outcome === 'refused'
      ? { ...receiptBase, status: 'refused', refused: safeMessage }
      : {
          ...receiptBase,
          status,
          failure: safeMessage,
          ...(status === 'unverified' ? { outcomeUnknown: true } : {}),
        },
    outcome,
    terminalStatus,
    reply: safeMessage,
    note: `Fast path resolved Windows v2 command as ${terminalStatus} (${error.reason}): ${safeMessage}`,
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
  activityStarted = false,
): Promise<boolean> {
  if (!request.server.toolCallStore) {
    if (activityStarted) {
      request.server.jarvisActivityHub.publish({ type: 'failed', activityId, source, ...activityMessage });
    }
    return false;
  }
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

function makeWindowsV2AuditUnavailableError(): WindowsAppDecisionExecutionError {
  return {
    kind: 'error',
    code: 'unavailable',
    reason: 'audit_unavailable',
    message: 'Could not run that Windows command because audit logging is unavailable.',
    terminal: true,
    retryable: false,
    fallbackToPi: false,
    dispatchState: 'not_sent',
    dispatched: false,
  };
}

function makeWindowsV2FailureFromJev(failure: JevFailure['failure']): WindowsAppDecisionExecutionError {
  if (failure === 'rate_limited') {
    return {
      kind: 'error',
      code: 'unavailable',
      reason: 'decision_rate_limited',
      message: 'The decision service is rate-limited right now, so that command did not run.',
      terminal: true,
      retryable: false,
      fallbackToPi: false,
      dispatchState: 'not_sent',
      dispatched: false,
    };
  }
  if (failure === 'timeout') {
    return {
      kind: 'error',
      code: 'unavailable',
      reason: 'decision_timeout',
      message: 'The Windows command timed out before running.',
      terminal: true,
      retryable: false,
      fallbackToPi: false,
      dispatchState: 'not_sent',
      dispatched: false,
    };
  }
  if (failure === 'invalid_answer') {
    return {
      kind: 'error',
      code: 'failed',
      reason: 'decision_invalid_answer',
      message: 'Could not resolve that Windows command.',
      terminal: true,
      retryable: false,
      fallbackToPi: false,
      dispatchState: 'not_sent',
      dispatched: false,
    };
  }
  return {
    kind: 'error',
    code: 'unavailable',
    reason: 'decision_unavailable',
    message: 'The decision service is unavailable right now, so that command did not run.',
    terminal: true,
    retryable: false,
    fallbackToPi: false,
    dispatchState: 'not_sent',
    dispatched: false,
  };
}

/** Decision never answered: it timed out or could not be reached. An error it did answer with is not this. */
const isUnansweredDecision = (reason: string | undefined): boolean =>
  reason !== undefined && /^(?:decision_)?(?:timeout|network_error)$/u.test(reason);

function windowsV2SafeConversationResult(
  reason: string,
  providerAttempts?: number,
): ReflexActionResult {
  const note =
    `[Fast Windows command classification did not confirm a safe Windows action on this turn (${reason}). ` +
    'Answer conversationally if this is ordinary conversation, a question, or text analysis. ' +
    'Windows app, browser, and PC action tools are disabled server-side on this turn — do not attempt, guess, or claim any Windows app, browser, or PC action. ' +
    'If Dan asked for a Windows app, browser, or PC action, briefly say you could not confirm or run it automatically and ask him to clarify or repeat the specific command.]';
  return {
    tool: 'windows_command',
    arguments: { redacted: true, status: 'refused', reason },
    result: {
      redacted: true,
      status: 'refused',
      reason,
      dispatched: false,
      dispatchState: 'not_sent',
      safeConversationOnly: true,
      ...(providerAttempts !== undefined ? { decisionCalls: providerAttempts } : {}),
    },
    outcome: 'refused',
    safeConversationOnly: true,
    safeConversationReason: reason,
    note,
  };
}

function isVerifiedWindowsV2OwnerOrigin(request: FastifyRequest): boolean {
  const origin = windowsTurn.getStore();
  const principalId = request.principal?.objectId;
  if (!origin || !principalId) return false;
  return origin.ownerId.toLowerCase() === principalId.toLowerCase();
}

function isUnclassifiedPreDispatchSafeError(
  error: WindowsAppDecisionExecutionError,
  request: FastifyRequest,
): boolean {
  return error.unclassifiedPreDispatch === true &&
    error.dispatched === false &&
    error.dispatchState === 'not_sent' &&
    isVerifiedWindowsV2OwnerOrigin(request);
}

function makeUnknownEffectWindowsReflexAction(reason = 'unexpected_error_after_dispatch'): ReflexActionResult {
  const message =
    'The Windows action may or may not have completed. Do not retry automatically; check Windows before trying again.';
  return {
    tool: 'windows_command',
    arguments: { redacted: true, status: 'unverified', reason },
    result: {
      redacted: true,
      status: 'unverified',
      reason,
      outcomeUnknown: true,
      uncertainEffect: true,
      dispatched: true,
      terminal: true,
      doNotRetry: true,
      failure: message,
    },
    outcome: 'error',
    terminalStatus: 'unverified',
    reply: message,
    note: `Windows control outcome is unknown after dispatch (${reason}); do not retry automatically.`,
  };
}

async function executeWindowsV2ReflexAction(
  classification: ReflexClassification,
  v2: WindowsV2ClassificationPayload,
  request: FastifyRequest,
  messageId: string,
  signal: AbortSignal,
  mode: 'partial' | 'final' | 'undo' = 'final',
  turnLedger?: WindowsAppDecisionTurnLedger,
  timingHooks?: WindowsVoiceControlTimingHooks,
  onDispatchStart?: () => void,
): Promise<{ readonly handled: false } | { readonly handled: true; readonly result: ReflexActionResult | null }> {
  if (signal.aborted) return { handled: true, result: null };
  if (v2.prepared.status === 'error') {
    if (!v2.prepared.error.dispatched) timingHooks?.onDecisionUnavailable?.();
    if (isUnclassifiedPreDispatchSafeError(v2.prepared.error, request)) {
      if (mode === 'partial') return { handled: true, result: null };
      return {
        handled: true,
        result: windowsV2SafeConversationResult(v2.prepared.error.reason, v2.providerAttempts ?? 0),
      };
    }
    return { handled: true, result: windowsV2ErrorResult(v2.prepared.error, v2.providerAttempts ?? 0) };
  }
  if (v2.prepared.status === 'ineligible') {
    return { handled: false };
  }
  if (v2.providerAttempts !== undefined && v2.providerAttempts > 1) {
    timingHooks?.onDecisionUnavailable?.();
    return {
      handled: true,
      result: windowsV2ErrorResult({
        kind: 'error',
        code: 'failed',
        reason: 'decision_multiple_attempts',
        message: 'Could not resolve that Windows command cleanly, so it did not run.',
        terminal: true,
        retryable: false,
        fallbackToPi: false,
        dispatchState: 'not_sent',
        dispatched: false,
      }, v2.providerAttempts),
    };
  }

  const source: 'chat' | 'voice' = request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat';
  const activityId = randomUUID();
  const activityMessage = /^[1-9][0-9]{0,18}$/.test(messageId) && BigInt(messageId) <= 9223372036854775807n
    ? { messageId } : {};
  let activityStarted = false;
  let dispatchStarted = false;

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
        onBeforeWork: () => {
          if (!request.server.toolCallStore) {
            return { ok: false, error: makeWindowsV2AuditUnavailableError() };
          }
          if (!activityStarted) {
            activityStarted = true;
            request.server.jarvisActivityHub.publish({
              type: 'tool-call-started',
              activityId,
              source,
              toolName: 'workspace_command',
              ...activityMessage,
            });
          }
          if (!dispatchStarted) {
            dispatchStarted = true;
            onDispatchStart?.();
            timingHooks?.onDispatchStart?.(timingHooks.now());
          }
          return { ok: true };
        },
      },
    );
  } catch {
    if (activityStarted) {
      request.server.jarvisActivityHub.publish({ type: 'failed', activityId, source, ...activityMessage });
    }
    if (dispatchStarted) {
      return {
        handled: true,
        result: makeUnknownEffectWindowsReflexAction(
          signal.aborted ? 'aborted_after_dispatch' : 'unexpected_error_after_dispatch',
        ),
      };
    }
    if (signal.aborted) return { handled: true, result: null };
    const failure = 'The Windows command failed unexpectedly.';
    return {
      handled: true,
      result: {
        tool: 'windows_command',
        arguments: { redacted: true, status: 'failed', reason: 'unexpected_error' },
        result: { redacted: true, status: 'failed', reason: 'unexpected_error', dispatched: false, failure },
        outcome: 'error',
        terminalStatus: 'failed',
        reply: failure,
        note: 'Fast path failed to execute Windows v2 command unexpectedly.',
      },
    };
  }

  if (outcome.kind === 'noncommand') {
    if (outcome.safeConversationOnly && isVerifiedWindowsV2OwnerOrigin(request)) {
      if (mode === 'partial') return { handled: true, result: null };
      return {
        handled: true,
        result: windowsV2SafeConversationResult(outcome.reason, v2.providerAttempts),
      };
    }
    return { handled: false };
  }
  if (outcome.kind === 'pi_analysis') {
    if (outcome.safeConversationOnly && isVerifiedWindowsV2OwnerOrigin(request)) {
      if (mode === 'partial') return { handled: true, result: null };
      return {
        handled: true,
        result: windowsV2SafeConversationResult(outcome.reason, v2.providerAttempts),
      };
    }
    if (
      isSharedBrowserTarget(classification.target) &&
      classification.wholeRequest !== true &&
      isVerifiedWindowsV2OwnerOrigin(request)
    ) {
      const guarded = resolveWindowsNoExecTerminal(classification, request, signal, mode);
      if (guarded) return { handled: true, result: guarded };
    }
    return { handled: true, result: null };
  }
  if (outcome.kind === 'deferred_partial') {
    return { handled: true, result: null };
  }
  if (outcome.kind === 'error') {
    if (dispatchStarted && outcome.dispatched && outcome.dispatchState !== 'uncertain') {
      timingHooks?.onReceipt?.(timingHooks.now());
    } else if (!outcome.dispatched && (outcome.reason.startsWith('decision_') || outcome.reason === 'audit_unavailable' || outcome.unclassifiedPreDispatch === true)) {
      timingHooks?.onDecisionUnavailable?.();
    }
    if (isUnclassifiedPreDispatchSafeError(outcome, request)) {
      if (activityStarted) {
        request.server.jarvisActivityHub.publish({
          type: 'tool-call-finished',
          activityId,
          source,
          toolName: 'workspace_command',
          outcome: 'refused',
          ...activityMessage,
        });
      }
      if (mode === 'partial') return { handled: true, result: null };
      return {
        handled: true,
        result: windowsV2SafeConversationResult(outcome.reason, v2.providerAttempts),
      };
    }
    const { outcome: toolOutcome, status } = windowsV2ErrorOutcomeAndStatus(outcome);
    if (outcome.dispatched) {
      const auditArgs = { redacted: true, operation: 'windows_v2', reason: outcome.reason };
      const auditResult = {
        redacted: true,
        status,
        reason: outcome.reason,
        dispatchState: outcome.dispatchState,
        ...(status === 'unverified' ? { outcomeUnknown: true } : {}),
      };
      const recorded = await recordWindowsV2Audit(
        request, messageId, source, activityId, activityMessage,
        auditArgs,
        auditResult,
        toolOutcome,
        activityStarted,
      );
      if (!recorded) {
        request.server.systemHealthDiagnostics.record('failed');
        const failure = 'Sent that Windows command, but could not record its result to confirm its status.';
        return {
          handled: true,
          result: {
            tool: 'workspace_command',
            arguments: auditArgs,
            result: { ...auditResult, status: 'unverified', failure, outcomeUnknown: true },
            outcome: 'error',
            terminalStatus: 'unverified',
            reply: failure,
            note: `Windows v2 command (${outcome.reason}) was dispatched, but its result could not be recorded.`,
          },
        };
      }
      if (toolOutcome === 'error') request.server.systemHealthDiagnostics.record('failed');
      if (activityStarted) {
        request.server.jarvisActivityHub.publish({
          type: 'tool-call-finished',
          activityId,
          source,
          toolName: 'workspace_command',
          outcome: toolOutcome,
          ...activityMessage,
        });
      }
    } else if (activityStarted) {
      request.server.jarvisActivityHub.publish({
        type: 'tool-call-finished',
        activityId,
        source,
        toolName: 'workspace_command',
        outcome: toolOutcome,
        ...activityMessage,
      });
    }
    return { handled: true, result: windowsV2ErrorResult(outcome, v2.providerAttempts) };
  }

  if (dispatchStarted) {
    timingHooks?.onReceipt?.(timingHooks.now());
  }

  if (!activityStarted) {
    activityStarted = true;
    request.server.jarvisActivityHub.publish({
      type: 'tool-call-started', activityId, source, toolName: 'workspace_command', ...activityMessage,
    });
  }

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
      request, messageId, source, activityId, activityMessage, auditArgs, auditResult, 'ok', activityStarted,
    );
    if (!recorded) {
      request.server.systemHealthDiagnostics.record('failed');
      const failure = 'Ran that Windows command, but could not record its result to confirm its status.';
      return {
        handled: true,
        result: {
          tool: 'workspace_command',
          arguments: auditArgs,
          result: {
            redacted: true,
            status: 'unverified',
            action: outcome.receipt.action,
            ref: outcome.receipt.ref,
            ...(outcome.receipt.revision !== undefined ? { revision: outcome.receipt.revision } : {}),
            failure,
            outcomeUnknown: true,
          },
          outcome: 'error',
          terminalStatus: 'unverified',
          reply: failure,
          note: 'Windows v2 control may have completed, but its result could not be recorded.',
        },
      };
    }
    request.server.jarvisActivityHub.publish({
      type: 'tool-call-finished', activityId, source, toolName: 'workspace_command', outcome: 'ok', ...activityMessage,
    });
    const reply = windowsV2ControlReply(outcome, v2.prepared.status === 'eligible' ? v2.prepared.binding : undefined);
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
    request, messageId, source, activityId, activityMessage, auditArgs, auditResult, 'ok', activityStarted,
  );
  if (!recorded) {
    request.server.systemHealthDiagnostics.record('failed');
    const failure = 'Opened that Windows data view, but could not record its result to confirm its status.';
    return {
      handled: true,
      result: {
        tool: 'workspace_command',
        arguments: auditArgs,
        result: {
          redacted: true,
          status: 'unverified',
          topic: outcome.receipt.topic,
          intent: outcome.intent,
          failure,
          outcomeUnknown: true,
        },
        outcome: 'error',
        terminalStatus: 'unverified',
        reply: failure,
        note: 'Windows v2 show-data may have completed, but its result could not be recorded.',
      },
    };
  }
  request.server.jarvisActivityHub.publish({
    type: 'tool-call-finished', activityId, source, toolName: 'workspace_command', outcome: 'ok', ...activityMessage,
  });
  const reply = outcome.answer.trim() || `Showed ${showReq.topic}.`;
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
  options?: {
    readonly turnLedger?: WindowsAppDecisionTurnLedger;
    readonly timingHooks?: WindowsVoiceControlTimingHooks;
    readonly onDispatchStart?: () => void;
  },
): Promise<ReflexActionResult | null> {
  if (signal.aborted || !request.principal) return null;
  if (classification?.windowsV2) {
    const v2Outcome = await executeWindowsV2ReflexAction(
      classification,
      classification.windowsV2,
      request,
      messageId,
      signal,
      mode,
      options?.turnLedger,
      options?.timingHooks,
      options?.onDispatchStart,
    );
    if (v2Outcome.handled) return v2Outcome.result;
  }
  if (!request.server.toolCallStore) return null;
  const noExecTerminal = resolveWindowsNoExecTerminal(classification, request, signal, mode);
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
    target.tool.name, target.arguments, request, activityId, messageId, signal,
    request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat',
  );
  try {
    options?.onDispatchStart?.();
    options?.timingHooks?.onDispatchStart?.(options.timingHooks.now());
    // A voice session request carries no message header, and pc_act reads Dan's message to type his words.
    const toolRequest = target.tool.name === 'pc_act' && !attachedOwnerMessageId(request)
      ? Object.assign(Object.create(request) as FastifyRequest, { jarvisMemorySourceMessageId: messageId })
      : request;
    const execute = () => runFastPathToolCall(toolRequest,
      () => target.tool.execute(target.arguments, toolRequest, signal));
    result = /^[1-9][0-9]{0,18}$/u.test(messageId) &&
        BigInt(messageId) <= 9223372036854775807n
      ? await withConfirmationTurn(messageId, execute)
      : await execute();
    const serialized = JSON.stringify(result);
    if (serialized === undefined || Buffer.byteLength(serialized) > 1024 * 1024) {
      throw new Error('Invalid tool result');
    }
    if (!signal.aborted && !isOpenedUnverifiedBrowserResult(result)) {
      options?.timingHooks?.onReceipt?.(options.timingHooks.now());
    }
  } catch (error) {
    if (error instanceof ToolRefusal && !signal.aborted) {
      options?.timingHooks?.onReceipt?.(options.timingHooks.now());
      outcome = 'refused';
      result = { refused: error.message, ...dispatchFieldsOf(error) };
    } else if (error instanceof ToolFailure && !signal.aborted) {
      if (!error.outcomeUnknown) options?.timingHooks?.onReceipt?.(options.timingHooks.now());
      outcome = 'error';
      result = { failure: error.message, ...(error.outcomeUnknown ? { outcomeUnknown: true } : {}), ...dispatchFieldsOf(error) };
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
    (((target.tool.name === 'browser_do' || target.tool.name === 'browser_do_shared') &&
      isOpenedUnverifiedBrowserResult(result)) || isOpenedUnverifiedPcResult(target.tool.name, result))
    ? 'opened_unverified'
    : undefined;
  const work = presentation.evidence(outcome === 'ok' ? result : undefined);
  try {
    await request.server.toolCallStore!.record({
      messageId,
      tool: target.tool.name,
      arguments: target.tool.sensitive ? { redacted: true } : target.arguments,
      result: target.tool.sensitive
        ? (toolCallStatus ? { redacted: true, status: toolCallStatus } : { redacted: true })
        : result,
      outcome,
    }, work);
  } catch {
    request.server.jarvisActivityHub.publish({
      type: 'failed',
      activityId,
      source: request.routeOptions.url?.includes('/voice') ? 'voice' : 'chat',
    });
    const fallbackReply = target.windowsCommand
      ? 'Ran that command, but could not record its result to confirm its status.'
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
    ...(work?.itemNames ? { itemNames: work.itemNames } : {}),
    ...(work?.incomplete ? { incomplete: true } : {}),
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
    note: reflexActionNote(target.description ?? target.tool.name, outcome, result, confirmation),
    ...(reply ? { reply } : {}),
    ...(terminalStatus ? { terminalStatus } : {}),
  };
}

const dispatchStateNotes = {
  not_sent: 'nothing was sent to a device',
  sent_refused: 'the device received the command and declined it',
  uncertain: 'the device may or may not have applied it',
} as const;

/** What the turn is told about a reflex action; a refusal or failure never reads as work already done. */
function reflexActionNote(description: string, outcome: string, result: unknown, confirmation: string): string {
  if (outcome === 'ok') {
    return record(result)?.status === 'unverified'
      ? `Reflex sent ${description} but could not confirm it (unverified): ${confirmation}`
      : `Reflex already did ${description} (ok): ${confirmation}`;
  }
  const state = record(result)?.dispatchState;
  const stateNote = typeof state === 'string' ? dispatchStateNotes[state as keyof typeof dispatchStateNotes] : undefined;
  return `Reflex tried ${description} but it was not done (${outcome}${stateNote ? `; ${stateNote}` : ''}): ${confirmation}`;
}

function isSafeAppOpenTarget(target: ReflexTarget | null | undefined): boolean {
  if (target?.tool.name !== 'pc_open' || target.arguments.target !== 'app' ||
      typeof target.arguments.value !== 'string') return false;
  const appName = target.arguments.value.trim();
  return appName.length > 0 && appName.length <= 128;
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
    // A PC app command ends the turn, so it waits for Dan's whole sentence.
    target?.windowsCommand !== true && isSafeAppOpenTarget(target) ||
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
  // Never execute any action when whole_request was evaluated and did not clear the high-confidence threshold
  // (including uncertain mixed-command scores such as 0.15) or for any turn-ending target without wholeRequest === true.
  if ((target.turnReply || classification.wholeRequest !== undefined) && classification.wholeRequest !== true) {
    return 'partial_request';
  }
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
    ...classification?.appGate,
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

function effectiveSharedTabOrigin(
  request: FastifyRequest,
  origin: WindowsTurnOrigin | undefined,
): WindowsTurnOrigin | undefined {
  if (!origin?.tabId) return undefined;
  if (origin.grant) return origin;
  const tab = request.sharedScreenContext?.windowsTab;
  if (tab && tab.id === origin.tabId) return { ...origin, grant: tab.grant };
  return undefined;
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
  const sharedOrigin = windows && sharedTab ? effectiveSharedTabOrigin(request, origin) : undefined;
  const sharedTabScroll = sharedOrigin?.tabId
    ? request.server.workspaceCommands.windowsBrowserScrollState?.(sharedOrigin, sharedOrigin.tabId)
    : undefined;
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
  // PC apps are offered only when the computer this turn came from is the one that would run the command.
  const desktopPc = request.server.workspaceCommands?.desktopPc;
  const pcApps = origin !== undefined && windows && turnEnding && desktopPc?.isOriginHost(origin)
    ? new Set(Object.entries(pcAppRoutes).flatMap(([tool, { command }]) => desktopPc.serves(command) ? [tool] : []))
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
      ...(sharedTabScroll ? { sharedTabScroll } : {}),
      ...(webDestinations.length > 0 ? { webDestinations } : {}),
      ...(extraTargets && extraTargets.length > 0 ? { extraTargets } : {}),
      ...(pcApps?.size ? { pcApps } : {}),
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
  /** Current same-tab, same-grant scroll capability and recent direction for the shared internal browser tab. */
  readonly sharedTabScroll?: SharedTabScrollState;
  /** Additive Windows command targets supplied by future #2563 modules (show-data/edits). */
  readonly extraTargets?: readonly ReflexTarget[];
  /** PC app tools the originating computer can run now; set only when it is the connected PC. */
  readonly pcApps?: ReadonlySet<string>;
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
        reply: stop ? `Opened ${name}, showing ${stop}.` : `Opened ${name}.`,
      };
    }
    return {
      status: 'unverified',
      reply: `Asked the browser to open ${name}, but could not confirm it opened. Check the browser.`,
    };
  }
  if (outcome === 'error') {
    if (typeof value?.failure === 'string' && value.failure.startsWith('Opened ')) {
      // The open was confirmed; only the follow-up read failed or ran out of time.
      return {
        status: 'unverified',
        reply: `Opened ${name}.`,
      };
    }
    if (value?.outcomeUnknown === true) {
      return {
        status: 'unverified',
        reply: `Asked the browser to open ${name}, but got no confirmation. Check the browser.`,
      };
    }
    return {
      status: 'failed',
      reply: `Could not open ${name}; the browser did not accept the request.`,
    };
  }
  const refusal = typeof value?.refused === 'string' && value.refused.trim() ? value.refused.trim() : undefined;
  const status: WindowsCommandTerminalStatus = /stale|changed|snapshot/iu.test(refusal ?? '') ? 'stale'
    : /widget|compact|no internal browser|not available|not supported|unsupported|has not reported/iu.test(refusal ?? '') ? 'unsupported'
      : 'refused';
  return {
    status,
    reply: refusal
      ? `Did not open ${name}: ${refusal}`
      : `Did not open ${name}; the request was refused.`,
  };
}

/** What Dan hears after the fast path attempted to open a web destination, from the receipt alone. */
export function webOpenReply(name: string, outcome: ToolCallOutcome, result: unknown): string {
  return webOpenTerminal(name, outcome, result).reply;
}

const browserActionOutcomeReplies: Readonly<Record<BrowserActionOutcome, string>> = {
  scrolled_down: 'Scrolled down.',
  scrolled_up: 'Scrolled up.',
  continuous_scroll_started_down: 'Scrolling down.',
  continuous_scroll_started_up: 'Scrolling up.',
  continuous_scroll_stopped: 'Stopped scrolling.',
  at_bottom: 'Already at the bottom.',
  at_top: 'Already at the top.',
  scroll_down_unverified: 'Sent scroll down.',
  scroll_up_unverified: 'Sent scroll up.',
  clicked: 'Clicked.',
  click_unchanged: 'Clicked the control, but the page did not appear to change.',
  verified: 'Done.',
  observed: 'Checked the page.',
  acted_unverified: 'Sent the browser action, but could not confirm the result.',
  not_completed: 'Could not complete that browser action.',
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
        return { status: 'completed', reply: 'Opened the page.' };
      }
      if (value.acted === false) {
        return { status: 'completed', reply: browserActionOutcomeReplies.observed };
      }
      return { status: 'completed', reply: browserActionOutcomeReplies.verified };
    }
    if (value?.status === 'unverified') {
      if (value.interstitial === 'login') {
        return {
          status: 'unverified',
          reply: value.acted === true
            ? 'Acted on the page, but reached a sign-in page.'
            : 'Reached a sign-in page and stopped.',
        };
      }
      if (value.interstitial === 'consent') {
        return {
          status: 'unverified',
          reply: value.acted === true
            ? 'Acted on the page, but reached a consent page.'
            : 'Reached a consent page and stopped.',
        };
      }
      if (value.interstitial === 'error') {
        return {
          status: 'unverified',
          reply: value.acted === true
            ? 'Acted on the page, but reached an error page.'
            : 'Reached an error page and stopped.',
        };
      }
      if (actionOutcome === 'scrolled_down') {
        return { status: 'unverified', reply: 'Scrolled down; nothing further ran.' };
      }
      if (actionOutcome === 'scrolled_up') {
        return { status: 'unverified', reply: 'Scrolled up; nothing further ran.' };
      }
      if (actionOutcome) return { status: 'unverified', reply: browserActionOutcomeReplies[actionOutcome] };
      if (value.acted === false) {
        return { status: 'unverified', reply: 'Could not verify the page, so did not act.' };
      }
      return { status: 'unverified', reply: browserActionOutcomeReplies.acted_unverified };
    }
    if (value?.status === 'not_completed') {
      if (actionOutcome) return { status: 'failed', reply: browserActionOutcomeReplies[actionOutcome] };
      if (value.acted === false) {
        return { status: 'failed', reply: 'Could not complete that; nothing ran on the page.' };
      }
      return { status: 'failed', reply: browserActionOutcomeReplies.not_completed };
    }
    return { status: 'unverified', reply: 'Could not confirm the browser result.' };
  }
  if (outcome === 'refused') {
    const refusal = typeof value?.refused === 'string' && value.refused.trim() ? value.refused.trim() : undefined;
    const status: WindowsCommandTerminalStatus = /stale|changed|snapshot/iu.test(refusal ?? '') ? 'stale'
      : /not shared|no shared|not supported|unsupported|widget/iu.test(refusal ?? '') ? 'unsupported'
        : 'refused';
    return {
      status,
      reply: refusal ?? 'The browser action was refused.',
    };
  }
  const failure = typeof value?.failure === 'string' && value.failure.trim() ? value.failure.trim() : undefined;
  if (value?.outcomeUnknown === true) {
    return { status: 'unverified', reply: failure ?? 'Sent the browser command, but could not confirm the result. Check the page.' };
  }
  return { status: 'failed', reply: failure ?? 'The browser command failed.' };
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
            ? 'Arranged the windows side by side.'
            : 'Layered the windows.',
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
      reply: 'Sent the Windows command.',
    };
  }
  if (outcome === 'refused') {
    const refusal = typeof value?.refused === 'string' && value.refused.trim() ? value.refused.trim() : undefined;
    return {
      status: classifyWorkspaceRefusalStatus(refusal),
      reply: refusal ?? 'The Windows command was refused.',
    };
  }
  const failure = typeof value?.failure === 'string' && value.failure.trim() ? value.failure.trim() : undefined;
  if (value?.outcomeUnknown === true) {
    return {
      status: 'unverified',
      reply: failure ?? 'Sent the Windows command, but could not confirm whether it was applied.',
    };
  }
  return { status: 'failed', reply: failure ?? 'The Windows command failed.' };
}

/**
 * Opening one of the allowed web destinations in the internal browser, through the normal browser_do tool. Both
 * current/shared-tab and new-tab variants are exposed as distinct typed choices so Decision decides semantically
 * without any phrase regexes.
 */
function createWebDestinationTarget(
  tool: RegisteredTool,
  destination: WebDestination,
  newTab: boolean,
  choice = newTab ? `open_web_${destination.id}_new_tab` : `open_web_${destination.id}`,
  sharedTab = false,
): ReflexTarget {
  const scope = newTab
    ? `open ${destination.name} (${destination.url}) in a new tab of the Jarvis internal browser`
    : `open ${destination.name} (${destination.url}) in the Jarvis internal browser${sharedTab ? ', in the tab Dan shared with this turn' : ''}`;
  const replyName = newTab ? `${destination.name} in a new tab` : destination.name;
  const isLiteralUrl = destination.id === 'url' || destination.id.startsWith('url_');
  const description = isLiteralUrl
    ? `${scope} (supported on desktop even when state.windows_tab_shared is false; ONLY when this exact literal URL is the complete address Dan asked for, never when it is a fragment of a wider spoken or spaced domain), and nothing more`
    : `${scope} (supported on desktop even when state.windows_tab_shared is false), and nothing more`;
  return {
    choice,
    tool,
    windowsCommand: true,
    arguments: newTab
      ? { goal: `Open ${destination.url}`, url: destination.url, newTab: true }
      : { goal: `Open ${destination.url}`, url: destination.url },
    description,
    turnScope: scope,
    turnReply: (outcome, result) => webOpenTerminal(replyName, outcome, result).reply,
    turnStatus: (outcome, result) => webOpenTerminal(replyName, outcome, result).status,
  };
}

function createWebDestinationTargets(tool: RegisteredTool, windows: WindowsReflexOptions): ReflexTarget[] {
  const destinations = windows.webDestinations;
  if (!destinations || destinations.length === 0) return [];
  const targets: ReflexTarget[] = [];
  for (const destination of destinations) {
    targets.push(createWebDestinationTarget(tool, destination, false, undefined, windows.sharedTab === true));
    targets.push(createWebDestinationTarget(tool, destination, true));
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
  const add = (description: string, arguments_: Record<string, unknown>, replyLabel: string, liveState?: string) => {
    targets.push({
      choice: `workspace_${targets.length}`, tool, description,
      ...(liveState ? { liveState } : {}),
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
  const windowFacts = workspaceWindowFacts(snapshot);
  const ambiguousViews = ambiguousViewIds(snapshot);
  for (const { viewId, title } of snapshot.windows.slice(0, 32)) {
    // A view id listed twice cannot be told apart, so neither entry is offered as a target.
    if (ambiguousViews.has(viewId)) continue;
    const displayTitle = title.trim() || viewId;
    // The app's live state, so a reference to the current window can be resolved; the title is untrusted screen text.
    const status = windowFactsText(windowFacts.get(viewId));
    for (const operation of ['show', 'focus', 'minimise', 'restore', 'close']) {
      add(`${operation} the Jarvis workspace window ${JSON.stringify(title)} (${viewId})`, { operation, viewId }, displayTitle, status);
    }
    add(`make the Jarvis workspace window ${JSON.stringify(title)} bigger`, {
      operation: 'resize', viewId, width: 0.9, height: 0.9, x: 0.05, y: 0.05,
    }, displayTitle, status);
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

/** PC app tools Decision may pick on a turn from the very computer that will run them. */
const pcAppRoutes: Readonly<Record<string, {
  readonly choice: string;
  /** The PC command the Windows app must serve for this tool to be offered. */
  readonly command: string;
  readonly ownerTextArgument: NonNullable<ReflexTarget['ownerTextArgument']>;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly description: string;
  readonly scope: string;
}>> = {
  pc_open: {
    choice: 'pc_app_open',
    command: 'open_app',
    ownerTextArgument: 'value',
    arguments: { target: 'app' },
    description: 'Open or switch to an installed app on Dan\'s PC, such as Spotify, Notepad or Word. Not a Jarvis page, window or panel, and not a website.',
    scope: 'open an installed app on Dan\'s PC',
  },
  pc_close: {
    choice: 'pc_app_close',
    command: 'close_app',
    ownerTextArgument: 'app',
    arguments: {},
    description: 'Close an open app on Dan\'s PC by asking its windows to close. Not a Jarvis window or panel, and not a browser tab.',
    scope: 'close an app on Dan\'s PC',
  },
  pc_act: {
    choice: 'pc_app_act',
    command: 'uia_act',
    ownerTextArgument: 'goal',
    arguments: {},
    description: 'Do one thing inside the app that is in front on Dan\'s PC, such as clicking a control, scrolling, pressing keys or typing text Dan quoted. Not a Jarvis screen control or a website.',
    scope: 'do one thing in the app in front on Dan\'s PC',
  },
};

/** What Dan hears after a fast-path PC app command, from the PC's receipt alone. */
export function pcAppTerminal(tool: string, outcome: ToolCallOutcome, result: unknown): WindowsCommandTerminalResolution {
  const value = record(result);
  if (outcome === 'refused') {
    return { status: 'refused', reply: typeof value?.refused === 'string' ? value.refused : 'The PC refused that action.' };
  }
  if (outcome === 'error') {
    const reply = typeof value?.failure === 'string' ? value.failure
      : typeof value?.error === 'string' ? value.error : pcCommandFailed;
    return { status: value?.outcomeUnknown === true ? 'unverified' : 'failed', reply };
  }
  if (tool === 'pc_open') {
    // Why no new empty document was made, so that nothing was typed.
    if (value?.newDocument === false && typeof value.note === 'string') return { status: 'unverified', reply: value.note };
    if (value?.inFront === false || value?.verified === false) {
      return { status: 'unverified', reply: confirmToolCall(tool, outcome, result) };
    }
    return { status: 'completed', reply: `Opened ${typeof value?.app === 'string' ? value.app : 'the app'}.` };
  }
  if (tool === 'pc_media') return { status: 'completed', reply: 'Sent the media key to your PC.' };
  if (tool === 'pc_close') {
    // The PC only posts the close request; the app may still be showing a save prompt.
    const count = value?.windows === 1 ? '1 window' : `${String(value?.windows)} windows`;
    return { status: 'unverified', reply: `Asked the app to close (${count}); I could not confirm that it closed.` };
  }
  if (value?.status === 'unverified') {
    return {
      status: 'unverified',
      // Without typed text the result itself says what was pressed and what could not be checked.
      reply: value.textEntered === false && typeof value.result === 'string' ? value.result
        : 'Typed it and pressed something in the app on your PC, but I cannot verify what was sent. Check the app.',
    };
  }
  if (value?.textEntered === true) {
    return { status: 'completed', reply: 'Typed it in the app on your PC; I pressed nothing after it.' };
  }
  return {
    status: 'completed',
    reply: value?.submission === 'unverified' ? 'Pressed it in the app on your PC.'
      : value?.steps === 1 ? 'Nothing was pressed: the app on your PC already showed that done.'
      : 'Done in the app on your PC.',
  };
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
    const pcApp = windows?.pcApps?.has(tool.name) ? pcAppRoutes[tool.name] : undefined;
    if (pcApp) {
      targets.push({
        choice: pcApp.choice,
        tool,
        description: pcApp.description,
        arguments: pcApp.arguments,
        ownerTextArgument: pcApp.ownerTextArgument,
        windowsCommand: true,
        turnScope: pcApp.scope,
        turnReply: (outcome, result) => pcAppTerminal(tool.name, outcome, result).reply,
        turnStatus: (outcome, result) => pcAppTerminal(tool.name, outcome, result).status,
      });
      continue;
    }
    if (tool.name === 'pc_open') {
      if (!windows && appName) {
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
            const scrollState = windows.sharedTabScroll;
            if (scrollState?.supportsContinuousScroll === true && scrollState.snapshotId) {
              const stopScope = 'stop continuous scrolling on the shared internal browser tab';
              const stopTool: RegisteredTool = {
                ...tool,
                async execute(_input, req, sig) {
                  const activeOrigin = effectiveSharedTabOrigin(req, windowsTurn.getStore());
                  if (!activeOrigin?.tabId || !activeOrigin.grant) {
                    throw new ToolRefusal('This turn has no shared internal browser tab to stop scrolling.');
                  }
                  assertScrollStopStillMeant(req, activeOrigin, activeOrigin.tabId);
                  const stopped = await stopSharedBrowserContinuousScroll(req, activeOrigin, sig);
                  if (!stopped) {
                    throw new ToolRefusal('The shared internal browser tab does not currently support continuous scrolling or has no current page snapshot.');
                  }
                  return {
                    status: 'completed',
                    acted: true,
                    navigated: false,
                    actionOutcome: stopped.actionOutcome,
                    browser: 'Jarvis internal browser',
                    tabId: stopped.tabId,
                    steps: 1,
                    result: stopped.detail,
                  };
                },
              };
              const stopDescription = scrollState.continuousScrollActive
                ? `${stopScope} (choose for "stop", "hold", "stop scrolling", "stop med at scrolle" while continuous scrolling is running; do NOT choose for unrelated stops such as pausing media playback, pausing a background task, or stopping Jarvis from speaking)`
                : `${stopScope} (choose ONLY when Dan explicitly asks to stop scrolling such as "stop scrolling" or "stop med at scrolle"; do NOT choose for bare "stop" or unrelated stops such as media playback or pausing a task)`;
              targets.push({
                choice: 'browser_shared_scroll_stop',
                tool: stopTool,
                arguments: { goal: 'stop continuous scrolling' },
                description: stopDescription,
                ...(terminalWindows ? {
                  windowsCommand: true,
                  turnScope: stopScope,
                  turnReply: (outcome, result) => browserSharedTerminal(outcome, result).reply,
                  turnStatus: (outcome, result) => browserSharedTerminal(outcome, result).status,
                } : {}),
              });
            }
            const scrollNote = scrollState?.supportsContinuousScroll
              ? ', including starting explicit continuous/slow reading scroll'
              : '';
            const followUpNote = scrollState?.lastScrollDirection
              ? ` or continuing a brief directionless follow-up scroll ${scrollState.lastScrollDirection}`
              : '';
            const scope = `perform a page action (scroll${scrollNote}${followUpNote}, click a visible page or cookie-consent button, type, select, or key) on the page already open in the shared internal browser tab`;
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
    const existingChoices = new Set(targets.map((target) => target.choice));
    const extraCounts = new Map<string, number>();
    for (const extra of windows.extraTargets) {
      extraCounts.set(extra.choice, (extraCounts.get(extra.choice) ?? 0) + 1);
    }
    for (const extra of windows.extraTargets) {
      if (isReservedDecisionChoice(extra.choice) ||
          existingChoices.has(extra.choice) ||
          (extraCounts.get(extra.choice) ?? 0) > 1) {
        continue;
      }
      existingChoices.add(extra.choice);
      targets.push(extra);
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
  /** Optional fingerprint-validated targets prepared during transcript deltas (#2581). */
  readonly precomputedTargets?: readonly ReflexTarget[];
  /** Optional monotonic stage hooks for P0 Windows Voice control timing v1 (#2581). */
  readonly timingHooks?: WindowsVoiceControlTimingHooks;
  /** Invoked at the exact boundary when downstream action dispatch begins so callers can distinguish pre- vs post-dispatch failures. */
  readonly onDispatchStart?: () => void;
  /** Dan asked for more than one control action and nothing was dispatched (`isBeyondOneCommand`). */
  readonly onBeyondOneCommand?: () => void;
  /** Decision could not place the words and nothing was dispatched (`isUnplaced`). */
  readonly onUnplaced?: () => void;
  /** Decision did not answer for Dan's final words and nothing was dispatched (`isUnansweredDecision`). */
  readonly onDecisionUnanswered?: () => void;
  /** Apps the message asks for now that PI should not wait for; the caller starts them if PI takes the message. */
  readonly onIndependentAppOpen?: (targets: readonly ReflexTarget[]) => void;
  /**
   * The caller can hand a message to PI after its app was opened here, so a word-for-word write may be tried directly.
   * Called when the words were not clearly placed, with the open the caller must give PI.
   */
  readonly onLiteralHandOff?: (targets: readonly ReflexTarget[]) => void;
}

const beyondOneCommandReasons = new Set(['compound_command', 'compound_edit_and_save', 'partial_request', 'whole_request_uncertain']);
const unplacedStatuses: ReadonlySet<WindowsCommandTerminalStatus> = new Set(['ambiguous', 'missing', 'unsupported']);

/** Heard as Dan's own complete request, with nothing sent anywhere and no effect in doubt. A confirmation never qualifies. */
function sentNothing(classification: ReflexClassification | null, action: ReflexActionResult | null): classification is ReflexClassification {
  if (!classification?.addressed || classification.windowsV2?.failure || classification.completeCommand === false ||
      classification.needsConfirmation) {
    return false;
  }
  if (!action) return true;
  if (action.safeConversationOnly || action.tool !== 'windows_command') return false;
  const result = record(action.result);
  return result?.dispatched !== true && result?.dispatchState !== 'uncertain' && result?.outcomeUnknown !== true;
}

/**
 * Whether the whole request is more than one control action can do and nothing was sent anywhere, so it may be given to PI once.
 * A confirmation, a denied or cancelled turn, anything dispatched and an unknown effect never qualify.
 */
function isBeyondOneCommand(classification: ReflexClassification | null, action: ReflexActionResult | null): boolean {
  if (!sentNothing(classification, action)) return false;
  if (!action) return classification.intent === 'action' && classification.wholeRequest === false;
  return beyondOneCommandReasons.has(String(record(action.result)?.reason)) ||
    classification.wholeRequest === false && (action.terminalStatus === 'ambiguous' || action.terminalStatus === 'unsupported');
}

/** Whether Decision could not tell what the words mean on their own, as with "No, the other one", and nothing was sent. */
function isUnplaced(classification: ReflexClassification | null, action: ReflexActionResult | null): boolean {
  return sentNothing(classification, action) &&
    (!action || action.terminalStatus !== undefined && unplacedStatuses.has(action.terminalStatus));
}

interface InFlightReflexV2Entry {
  readonly controller: AbortController;
  waiters: number;
  readonly promise: Promise<ReflexActionResult | null>;
}

const inFlightWindowsV2Turns = new WeakMap<WindowsAppDecisionTurnLedger, Map<string, InFlightReflexV2Entry>>();
const extraWindowsTargetProviderIds = new WeakMap<WindowsCommandTargetProvider, number>();
let nextExtraWindowsTargetProviderId = 1;

function extraWindowsTargetsDigest(provider: WindowsCommandTargetProvider | undefined): string {
  if (!provider) return '';
  let id = extraWindowsTargetProviderIds.get(provider);
  if (id === undefined) {
    id = nextExtraWindowsTargetProviderId++;
    extraWindowsTargetProviderIds.set(provider, id);
  }
  return `extra:${id}`;
}

function waitOnInFlightWindowsV2Entry(
  active: Map<string, InFlightReflexV2Entry>,
  coalesceKey: string,
  entry: InFlightReflexV2Entry,
  waiterSignal: AbortSignal,
): Promise<ReflexActionResult | null> {
  if (waiterSignal.aborted) {
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (entry.waiters === 0) {
      // Evict BEFORE aborting so a synchronous replacement triggered on abort never joins an aborted entry.
      if (active.get(coalesceKey) === entry) active.delete(coalesceKey);
      entry.controller.abort();
      return entry.promise;
    }
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        if (active.get(coalesceKey) === entry) active.delete(coalesceKey);
        entry.controller.abort();
        entry.promise.then(resolve, reject);
        return;
      }
      resolve(null);
    };
    waiterSignal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        waiterSignal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(result);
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

function coalesceWindowsV2Run(
  ledger: WindowsAppDecisionTurnLedger,
  coalesceKey: string,
  serialKey: string,
  waiterSignal: AbortSignal,
  work: (sharedSignal: AbortSignal) => Promise<ReflexActionResult | null>,
): Promise<ReflexActionResult | null> {
  if (waiterSignal.aborted) return Promise.resolve(null);
  let active = inFlightWindowsV2Turns.get(ledger);
  if (!active) {
    active = new Map();
    inFlightWindowsV2Turns.set(ledger, active);
  }
  const existing = active.get(coalesceKey);
  if (existing && !existing.controller.signal.aborted) {
    existing.waiters += 1;
    return waitOnInFlightWindowsV2Entry(active, coalesceKey, existing, waiterSignal);
  }
  const controller = new AbortController();
  const run = ledger.runSerialized(serialKey, () => work(controller.signal)).finally(() => {
    const current = inFlightWindowsV2Turns.get(ledger);
    if (current?.get(coalesceKey)?.controller === controller) current.delete(coalesceKey);
  });
  const entry: InFlightReflexV2Entry = { controller, waiters: 1, promise: run };
  active.set(coalesceKey, entry);
  return waitOnInFlightWindowsV2Entry(active, coalesceKey, entry, waiterSignal);
}

export function isActiveWindowsV2Origin(
  request: FastifyRequest,
  origin: WindowsTurnOrigin | undefined,
  options?: { readonly requireActiveTurn?: boolean },
): boolean {
  if (!origin) return false;
  const broker = request.server.workspaceCommands;
  if (!broker || typeof broker.bindWindowsControlV2 !== 'function') return false;
  const bound = broker.bindWindowsControlV2(origin, {
    requireActiveTurn: options?.requireActiveTurn ?? true,
  });
  if (bound.ok) return true;
  return (
    bound.code !== 'v1_client' &&
    bound.code !== 'missing_snapshot' &&
    bound.code !== 'missing_origin' &&
    bound.code !== 'non_windows_client'
  );
}

function reflexAuthorityDigest(request: FastifyRequest): string {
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

  const executeTurn = async (runSignal: AbortSignal): Promise<ReflexActionResult | null> => {
    const budgetController = new AbortController();
    const timeout = setTimeout(() => budgetController.abort(), options.budgetMs);
    const classificationSignal = AbortSignal.any([runSignal, budgetController.signal]);
    const startedAt = performance.now();
    let attempted = false;
    let classification: ReflexClassification | null = null;
    let action: ReflexActionResult | null = null;
    let failureReason: string | undefined;
    let failedProvider: DecisionProviderId | undefined;
    let decisionMs: number | undefined;
    let actionMs: number | undefined;
    let enteredExecution = false;
    let dispatchStarted = false;
    const activeV2Turn = () => windows && options.turnEnding !== false && isActiveWindowsV2Origin(request, origin);
    const v2SafeConversationOrPartial = (reason: string, providerAttempts: number): ReflexActionResult | null => {
      if (options.source === 'voice-partial') return null;
      return windowsV2SafeConversationResult(reason, providerAttempts);
    };
    const v2Channel: WindowsAppDecisionChannel = options.source === 'chat' ? 'chat' : 'voice';
    const v2VoiceMode: WindowsAppVoiceMode | undefined = options.source === 'voice-partial'
      ? 'partial'
      : options.source === 'voice-final'
        ? 'final'
        : undefined;
    const recordAndFailV2 = (
      error: WindowsAppDecisionExecutionError,
      providerAttempts: number,
    ): ReflexActionResult => {
      if (turnLedger && origin) {
        recordFailedWindowsAppDecisionTurnAttempt(
          request,
          {
            text: rawText,
            channel: v2Channel,
            ...(v2VoiceMode !== undefined ? { voiceMode: v2VoiceMode } : {}),
            turnId,
            origin,
            turnLedger,
          },
          error,
        );
      }
      return windowsV2ErrorResult(error, providerAttempts);
    };
    try {
      const targetsStartedAt = performance.now();
      let targets: ReflexTarget[];
      try {
        if (options.precomputedTargets !== undefined) {
          targets = [...options.precomputedTargets];
        } else {
          const resolvedTargets = await raceWithAbort(
            reflexTargets(request, text, {
              turnEnding: options.turnEnding !== false,
              ...(options.extraWindowsTargets ? { extraWindowsTargets: options.extraWindowsTargets } : {}),
            }),
            classificationSignal,
          );
          if (resolvedTargets === undefined) {
            if (budgetController.signal.aborted && !runSignal.aborted) {
              options.timingHooks?.onDecisionUnavailable?.();
              if (activeV2Turn()) {
                failureReason = 'timeout';
                action = v2SafeConversationOrPartial('decision_timeout', 0);
                return action;
              }
            }
            return null;
          }
          targets = resolvedTargets;
        }
      } finally {
        options.onLatency?.('reflex_targets', targetsStartedAt);
      }
      if (classificationSignal.aborted) {
        if (budgetController.signal.aborted && !runSignal.aborted && activeV2Turn()) {
          options.timingHooks?.onDecisionUnavailable?.();
          failureReason = 'timeout';
          action = v2SafeConversationOrPartial('decision_timeout', 0);
          return action;
        }
        return null;
      }

      const sharedTab = request.sharedScreenContext?.windowsTab !== undefined;
      const sharedOrigin = windows && sharedTab ? effectiveSharedTabOrigin(request, origin) : undefined;
      const sharedTabScroll = sharedOrigin?.tabId
        ? request.server.workspaceCommands.windowsBrowserScrollState?.(sharedOrigin, sharedOrigin.tabId)
        : undefined;
      const windowsContext: ReflexContext | undefined = windows && options.turnEnding !== false
        ? {
          windows: {
            surface: origin.surface,
            sharedTab,
            ...(sharedTabScroll ? { sharedTabScroll } : {}),
          },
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

      if (windowsContext?.windowsV2 && turnLedger) {
        const sequential = lookupSequentialWindowsAppDecisionOutcome(request, {
          text: rawText,
          channel: v2Channel,
          ...(v2VoiceMode !== undefined ? { voiceMode: v2VoiceMode } : {}),
          turnId,
          ...(origin !== undefined ? { origin } : {}),
          turnLedger,
        });
        if (sequential.status === 'replay') {
          if (!request.server.toolCallStore) {
            action = windowsV2ErrorResult(makeWindowsV2AuditUnavailableError(), 0);
            return action;
          }
          action = formatReplayedWindowsV2ReflexResult(sequential.outcome, sequential.binding);
          return action;
        }
        if (sequential.status === 'blocked') {
          action = windowsV2ErrorResult(sequential.error, 0);
          return action;
        }
      }

      const jevStartedAt = performance.now();
      options.timingHooks?.onDecisionStart?.(options.timingHooks.now());
      attempted = true;
      let bareFailure: JevFailure | undefined;
      try {
        const result = await raceWithAbort(
          classifier.classify(text, targets, classificationSignal, windowsContext),
          classificationSignal,
        );
        if (result === undefined) {
          if (budgetController.signal.aborted && !runSignal.aborted) {
            options.timingHooks?.onDecisionUnavailable?.();
            if (activeV2Turn()) {
              failureReason = 'timeout';
              action = v2SafeConversationOrPartial('decision_timeout', 0);
              return action;
            }
          }
          return null;
        }
        if (isJevFailure(result)) {
          bareFailure = result;
          failureReason = result.failure;
          failedProvider = result.provider;
          options.timingHooks?.onDecisionUnavailable?.();
        } else {
          classification = result;
          if (result?.windowsV2?.failure) {
            failureReason = result.windowsV2.failure.failure;
            failedProvider = result.windowsV2.failure.provider;
            options.timingHooks?.onDecisionUnavailable?.();
          }
        }
      } finally {
        if (!runSignal.aborted) options.timingHooks?.onDecisionEnd?.(options.timingHooks.now());
        options.onLatency?.('jev', jevStartedAt);
      }
      if (classificationSignal.aborted) {
        if (budgetController.signal.aborted && !runSignal.aborted) {
          options.timingHooks?.onDecisionUnavailable?.();
          if (activeV2Turn()) {
            failureReason = 'timeout';
            action = v2SafeConversationOrPartial('decision_timeout', 0);
            return action;
          }
        }
        return null;
      }
      if (bareFailure && activeV2Turn()) {
        const mapped = makeWindowsV2FailureFromJev(bareFailure.failure);
        action = v2SafeConversationOrPartial(mapped.reason, 1);
        return action;
      }
      if (classification === null && !runSignal.aborted) {
        options.timingHooks?.onDecisionUnavailable?.();
        if (activeV2Turn()) {
          failureReason = 'network_error';
          action = v2SafeConversationOrPartial('decision_network_error', 0);
          return action;
        }
      }
      decisionMs = performance.now() - startedAt;
      const actionStartedAt = performance.now();
      const executionMode: 'partial' | 'final' = options.source === 'voice-partial' ? 'partial' : 'final';
      enteredExecution = true;
      const dispatchStart = () => {
        dispatchStarted = true;
        options.onDispatchStart?.();
      };
      const whole = executionMode === 'final' && classification?.appOpens?.complete
        ? launchApps(request, classification.appOpens.targets, messageId, runSignal, dispatchStart)
        : undefined;
      const literal = executionMode === 'final' && options.onLiteralHandOff && classification?.appOpens?.literalWrite
        ? launchApps(request, classification.appOpens.targets, messageId, runSignal, dispatchStart)
        : undefined;
      action = whole ? await appOpensAction(whole.launches)
        : literal ? await writeLiteralAfterOpen(
          request, classifier, rawText, messageId, origin!, literal.launches, runSignal, classification?.appOpens?.literalSelection)
        : await executeReflexAction(classification, request, messageId, runSignal, executionMode, {
          ...(turnLedger ? { turnLedger } : {}),
          ...(options.timingHooks ? { timingHooks: options.timingHooks } : {}),
          onDispatchStart: dispatchStart,
        });
      if (literal && !action) {
        failureReason = 'app_opens_selected';
        options.onLiteralHandOff!(classification!.appOpens!.targets);
      }
      // The action is timed apart from the decision: for a browser open it is the native open, its receipt and one read.
      if (action && action.tool !== 'windows_command') {
        actionMs = performance.now() - actionStartedAt;
        options.onLatency?.('reflex_action', actionStartedAt);
      }
      if (options.source !== 'voice-partial' && !dispatchStarted && !runSignal.aborted && request.server.toolCallStore) {
        if (classification?.appOpens && classification.wholeRequest !== true && options.onIndependentAppOpen) {
          if (!action) failureReason = 'app_opens_selected';
          options.onIndependentAppOpen(classification.appOpens.targets);
        }
        if (isBeyondOneCommand(classification, action)) options.onBeyondOneCommand?.();
        else if (isUnplaced(classification, action)) options.onUnplaced?.();
      }
      return action;
    } catch {
      if (dispatchStarted) {
        failureReason = runSignal.aborted ? 'aborted_after_dispatch' : 'unexpected_error_after_dispatch';
        if (activeV2Turn()) {
          try {
            recordAndFailV2({
              kind: 'error',
              code: 'failed',
              reason: failureReason,
              message: 'The Windows action may or may not have completed. Do not retry automatically; check Windows before trying again.',
              terminal: true,
              retryable: false,
              fallbackToPi: false,
              dispatchState: 'uncertain',
              dispatched: true,
            }, 0);
          } catch {
            // Preserve unknown-effect receipt even if ledger recording fails.
          }
        }
        action = makeUnknownEffectWindowsReflexAction(failureReason);
        return action;
      }
      if (!runSignal.aborted && activeV2Turn()) {
        failureReason = 'unexpected_error';
        if (!enteredExecution) {
          options.timingHooks?.onDecisionUnavailable?.();
          action = v2SafeConversationOrPartial('unexpected_error', 0);
          return action;
        }
        action = recordAndFailV2({
          kind: 'error',
          code: 'failed',
          reason: 'unexpected_error',
          message: 'The Windows command failed unexpectedly.',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatchState: 'not_sent',
          dispatched: false,
        }, 0);
        return action;
      }
      // Reflex is best effort for legacy/non-v2 turns before dispatch; the agent stream owns the response.
      return null;
    } finally {
      if (attempted) {
        logReflexDecision(request, classification, options.source, startedAt, classificationSignal, action, failureReason, failedProvider,
          { decisionMs: decisionMs ?? performance.now() - startedAt, ...(actionMs === undefined ? {} : { actionMs }) });
      }
      if (options.source !== 'voice-partial' && !dispatchStarted && !runSignal.aborted &&
          (isUnansweredDecision(failureReason) || !enteredExecution && budgetController.signal.aborted)) {
        options.onDecisionUnanswered?.();
      }
      clearTimeout(timeout);
    }
  };

  if (windows && options.turnEnding !== false && turnLedger) {
    const serialKey = `${origin.ownerId.toLowerCase()}\u0000${origin.clientId}\u0000${turnId}`;
    const textDigest = createHash('sha256').update(rawText, 'utf8').digest('hex');
    const sharedTabId = request.sharedScreenContext?.windowsTab?.id ?? '';
    const extraTargetsKey = extraWindowsTargetsDigest(options.extraWindowsTargets);
    const coalesceKey = [
      serialKey,
      options.source,
      textDigest,
      reflexAuthorityDigest(request),
      origin.surface,
      origin.tabId ?? '',
      origin.grant ?? '',
      sharedTabId,
      extraTargetsKey,
      request.server.toolCallStore ? 'audit:1' : 'audit:0',
    ].join('\u0000');
    return coalesceWindowsV2Run(turnLedger, coalesceKey, serialKey, signal, executeTurn);
  }
  return executeTurn(signal);
}

/** What the Windows fast path leaves for a turn: a finished reply (PI never starts), a note for PI, or nothing. */
export interface WindowsFastPathOutcome {
  readonly reply?: string;
  readonly terminalStatus?: WindowsCommandTerminalStatus;
  /** True when dispatch may already have occurred and the final effect is unknown/unverified (must not auto-retry). */
  readonly uncertainEffect?: true;
  readonly note?: string;
  /** With a reply: what the next PI turn of the session is told about this one (fastPathAnswerNote). */
  readonly answerNote?: string;
  /**
   * True when the turn fell through to PI for safe conversation/clarification only (unclassified pre-dispatch failure or
   * genuine close noncommand winner). Windows/browser/PC action tools are disabled server-side for this turn.
   */
  readonly safeConversationOnly?: true;
  readonly safeConversationReason?: string;
  /** Nothing was dispatched and the request needs PI (more than one action, or a follow-up), so the caller may give it to PI once. */
  readonly piHandOff?: true;
  /** With `piHandOff`: Decision could not place the words, so they refer to the earlier action the caller named. */
  readonly followUpHandOff?: true;
  /** With `piHandOff`: the apps to open while PI handles the whole request (`startAppOpens`). */
  readonly independentAppOpens?: readonly ReflexTarget[];
}

function deriveActionTerminalStatus(action: ReflexActionResult): WindowsCommandTerminalStatus {
  if (action.terminalStatus) return action.terminalStatus;
  const resultRecord = record(action.result);
  if (resultRecord?.status === 'unverified' || resultRecord?.outcomeUnknown === true || resultRecord?.uncertainEffect === true) {
    return 'unverified';
  }
  if (action.outcome === 'ok') return 'completed';
  if (action.outcome === 'refused') return 'refused';
  return 'failed';
}

/** The outcome of a fast-path action for its turn: its own reply when it ends the turn, otherwise PI's note. */
export function windowsFastPathOutcome(action: ReflexActionResult | null): WindowsFastPathOutcome {
  if (action?.reply) {
    const answerNote = fastPathAnswerNote(action);
    const derivedStatus = action.terminalStatus ?? deriveActionTerminalStatus(action);
    const terminalStatus = action.terminalStatus ?? (derivedStatus === 'unverified' ? 'unverified' : undefined);
    return {
      reply: action.reply,
      ...(terminalStatus ? { terminalStatus } : {}),
      ...(answerNote ? { answerNote } : {}),
    };
  }
  if (action?.safeConversationOnly) {
    const note = reflexTurnNote(action);
    return {
      ...(note ? { note } : {}),
      safeConversationOnly: true,
      ...(action.safeConversationReason ? { safeConversationReason: action.safeConversationReason } : {}),
    };
  }
  const note = reflexTurnNote(action);
  if (!note || !action) return {};
  const terminalStatus = deriveActionTerminalStatus(action);
  const resultRecord = record(action.result);
  const uncertainEffect = terminalStatus === 'unverified' ||
    resultRecord?.outcomeUnknown === true ||
    resultRecord?.uncertainEffect === true;
  return {
    note,
    terminalStatus,
    ...(uncertainEffect ? { uncertainEffect: true as const } : {}),
  };
}

export interface WindowsVoiceFastPathOptions {
  readonly mode?: WindowsAppVoiceMode;
  readonly turnId?: string;
  readonly turnLedger?: WindowsAppDecisionTurnLedger;
  readonly precomputedTargets?: readonly ReflexTarget[];
  readonly timingHooks?: WindowsVoiceControlTimingHooks;
  /**
   * The scroll Dan meant, as the transport saw it when he began to speak (`scrollMotionAtCue`): the `StopMotion` that ran, `null` when
   * none ran (any scroll found later is newer), left out when unknown (the scroll running when the stop is sent is stopped, as before).
   * Only the shared-tab stop reads it. It is checked again in the tick the stop is sent, so a newer scroll is never stopped, and a
   * stop for one that ended, lost its share or lost its Windows app is refused with its own reply, even for a target built earlier.
   */
  readonly expectedMotion?: StopMotion | null;
  /** This connection has an earlier action a follow-up can refer to, so words Decision cannot place are given to PI. */
  readonly followUp?: true;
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
  const finish = registerChatReflex(messageId, text);
  const turnRequest = windowsTurnRequest(request, origin);
  const source: 'voice-partial' | 'voice-final' = options.mode === 'partial' ? 'voice-partial' : 'voice-final';
  let dispatchStarted = false;
  let beyondOneCommand = false;
  let unplaced = false;
  let independentAppOpens: readonly ReflexTarget[] | undefined;
  let literalHandOff = false;
  let unanswered = false;
  const cue = options.expectedMotion === undefined ? undefined : { expectedMotion: options.expectedMotion };
  const run = windowsTurn.run(origin, () => scrollStopCue.run(cue, () => runReflexTurn(turnRequest, classifier, text, messageId, signal, {
    source,
    budgetMs: windowsReflexBudgetMs,
    rawText: text,
    onDispatchStart: () => { dispatchStarted = true; },
    onBeyondOneCommand: () => { beyondOneCommand = true; },
    onUnplaced: () => { unplaced = true; },
    onDecisionUnanswered: () => { unanswered = true; },
    onIndependentAppOpen: (targets) => { independentAppOpens = targets; },
    onLiteralHandOff: (targets) => { independentAppOpens = targets; literalHandOff = true; },
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    ...(options.turnLedger !== undefined ? { turnLedger: options.turnLedger } : {}),
    ...(options.precomputedTargets !== undefined ? { precomputedTargets: options.precomputedTargets } : {}),
    ...(options.timingHooks !== undefined ? { timingHooks: options.timingHooks } : {}),
  })));
  return run.then(
    (action) => {
      // The open a literal write made is already reserved for the message, so PI cannot repeat it.
      const handOffAfterOpen = literalHandOff && !signal.aborted;
      if (action === null && dispatchStarted && !handOffAfterOpen) {
        const unknown = makeUnknownEffectWindowsReflexAction(
          signal.aborted ? 'aborted_after_dispatch' : 'unsettled_after_dispatch',
        );
        finish(unknown);
        return windowsFastPathOutcome(unknown);
      }
      const followUpHandOff = unplaced && options.followUp === true;
      // Nothing was judged or sent, so PI takes Dan's final words once, with its own grounded tools.
      if (unanswered && !dispatchStarted && !signal.aborted) {
        finish(null);
        return { piHandOff: true as const };
      }
      if (handOffAfterOpen || (beyondOneCommand || followUpHandOff) && !dispatchStarted && !signal.aborted) {
        // PI takes the whole request, so this attempt is not recorded as the message's answer.
        finish(null);
        return {
          ...windowsFastPathOutcome(action),
          piHandOff: true as const,
          ...(followUpHandOff ? { followUpHandOff: true as const } : {}),
          ...(independentAppOpens ? { independentAppOpens } : {}),
        };
      }
      finish(action);
      return windowsFastPathOutcome(action);
    },
    () => {
      if (dispatchStarted) {
        const unknown = makeUnknownEffectWindowsReflexAction(
          signal.aborted ? 'aborted_after_dispatch' : 'unexpected_error_after_dispatch',
        );
        finish(unknown);
        return windowsFastPathOutcome(unknown);
      }
      finish(null);
      if (signal.aborted) return {};
      return {
        terminalStatus: 'failed',
        reply: 'The Windows control action failed before dispatch. Nothing was changed.',
      };
    },
  );
}

export interface WindowsChatControlReplay {
  readonly replay: StoredChatReflexReplay;
  readonly sameRequest: boolean;
}

/**
 * The Chat side of Windows control, invoked only when PI explicitly selects the `control_windows` tool on an
 * authenticated bound Windows turn. Shares the exact same validated Decision, stale/grant, ledger, and receipt
 * execution core as Voice without blanket pre-classification on ordinary Chat turns.
 */
export async function runWindowsChatControl(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  messageId: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
  options: { readonly expectedMotion?: StopMotion | null } = {},
): Promise<{
  readonly action: ReflexActionResult | null;
  readonly outcome: WindowsFastPathOutcome;
  readonly replayed?: WindowsChatControlReplay;
}> {
  const existing = chatReflexFlights.get(messageId);
  if (existing) {
    const settled = await existing.result;
    if (settled) {
      const sameRequest = settled.requestFingerprint !== undefined &&
        settled.requestFingerprint === fingerprintRequestText(text);
      return { action: null, outcome: {}, replayed: { replay: settled, sameRequest } };
    }
  }
  const finish = registerChatReflex(messageId, text);
  let dispatchStarted = false;
  // Inside PI's tool door the turn's own cue is already set, so a scroll this control starts is one the turn can stop later.
  const cue = scrollStopCue.getStore() ??
    (options.expectedMotion === undefined ? undefined : { expectedMotion: options.expectedMotion });
  const run = windowsTurn.run(origin, () => scrollStopCue.run(cue, () => runReflexTurn(request, classifier, text, messageId, signal, {
    source: 'chat',
    budgetMs: windowsReflexBudgetMs,
    rawText: text,
    turnId: messageId,
    turnLedger: request.server.windowsAppTurnLedger,
    onDispatchStart: () => { dispatchStarted = true; },
  })));
  try {
    const action = await run;
    if (action === null && dispatchStarted) {
      const unknown = makeUnknownEffectWindowsReflexAction(
        signal.aborted ? 'aborted_after_dispatch' : 'unsettled_after_dispatch',
      );
      finish(unknown);
      return { action: unknown, outcome: windowsFastPathOutcome(unknown) };
    }
    finish(action);
    return { action, outcome: windowsFastPathOutcome(action) };
  } catch (error) {
    if (dispatchStarted) {
      const unknown = makeUnknownEffectWindowsReflexAction(
        signal.aborted ? 'aborted_after_dispatch' : 'unexpected_error_after_dispatch',
      );
      finish(unknown);
      throw new ToolFailure(unknown.reply!, { outcomeUnknown: true });
    }
    finish(null);
    throw error;
  }
}

/** True when this Windows turn is worth a Decision check before PI: it comes from the computer that can open the app. */
export function mayOpenWindowsApp(request: FastifyRequest, origin: WindowsTurnOrigin): boolean {
  const desktopPc = request.server.workspaceCommands?.desktopPc;
  return desktopPc?.isOriginHost(origin) === true && desktopPc.serves('open_app') && !desktopPc.controlPaused;
}

export interface IndependentAppOpen {
  /** Trusted note for PI, which handles the whole message meanwhile. */
  readonly note: string;
  readonly launches: readonly AppLaunch[];
}

/**
 * Starts every app that waits for no other before any receipt, and the rest once theirs are in, each reserved once for
 * its message. Call inside the Windows turn's origin. Undefined when none was started.
 */
function launchApps(
  turnRequest: FastifyRequest,
  targets: readonly ReflexTarget[],
  messageId: string,
  signal: AbortSignal,
  onDispatchStart?: () => void,
): IndependentAppOpen | undefined {
  const scope = turnRequest.server.toolCallStore;
  if (!scope) return undefined;
  const launches = new Map<string, AppLaunch>();
  const startedAt = performance.now();
  for (const target of targets) {
    const classification: ReflexClassification = {
      addressed: true, intent: 'action', confidence: 1, needsConfirmation: false, target,
    };
    if (reflexSkipReason(classification, turnRequest, signal, 'final')) continue;
    const app = String(target.arguments.value);
    const { launchAfter } = target;
    const step = launchAfter?.step ?? 1;
    const logStep = (state: 'dispatched' | AppLaunchOutcome['state']): void => turnRequest.log.info(
      { step, state, ms: Math.round(Math.min(600_000, performance.now() - startedAt)) }, 'app.open_step',
    );
    launches.set(app, startAppLaunch(scope, messageId, app, async () => {
      if (launchAfter) {
        const held = await heldAppLaunch(
          app, launchAfter.apps.map((earlier) => launches.get(earlier)), launchAfter.needsSuccess, signal,
        );
        if (held) {
          logStep(held.state);
          return held;
        }
      }
      let dispatched = false;
      const action = await executeReflexAction(classification, turnRequest, messageId, signal, 'final', {
        onDispatchStart: () => {
          dispatched = true;
          logStep('dispatched');
          onDispatchStart?.();
        },
      });
      const outcome = action ? appLaunchOutcome(app, action.outcome, action.result)
        : appLaunchOutcome(app, 'error', dispatched ? { outcomeUnknown: true } : { failure: 'nothing was sent to your PC.' });
      logStep(outcome.state);
      return outcome;
    }));
  }
  if (launches.size === 0) return undefined;
  const started = [...new Set(launches.values())];
  const blank = targets.flatMap((target) => target.arguments.newDocument === true ? [String(target.arguments.value)] : []);
  return {
    // A literal selection may hand off after the open has settled. Snapshot the evidence at
    // handoff, without ever making unrelated work wait for an outstanding receipt.
    get note() {
      const apps = started.map((launch) => launch.app);
      const documents = apps.filter((app) => blank.some((name) => isSameApp(name, app)));
      const outcome = started.length === 1 ? started[0]!.outcome : undefined;
      const confirmed = outcome?.state === 'opened' && outcome.receipt.opened === true &&
        outcome.receipt.newDocument === true && pcAppTerminal('pc_open', 'ok', outcome.receipt).status === 'completed';
      return appLaunchNote(apps, documents, confirmed);
    },
    launches: started,
  };
}

/** Opens the apps a message asks for now without waiting for them, while PI handles the whole message. */
export function startAppOpens(
  request: FastifyRequest,
  targets: readonly ReflexTarget[],
  messageId: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
): IndependentAppOpen | undefined {
  if (!mayOpenWindowsApp(request, origin)) return undefined;
  return windowsTurn.run(origin, () => launchApps(windowsTurnRequest(request, origin), targets, messageId, signal));
}

/** The answer to a message that asked only for these apps, from their receipts alone. */
export async function appOpensAction(launches: readonly AppLaunch[]): Promise<ReflexActionResult> {
  const settled = await Promise.all(launches.map(async (launch) => {
    const outcome = await launch.settled;
    if (outcome.state !== 'opened') {
      return { launch, state: outcome.state, name: launch.app, problem: outcome.message };
    }
    const terminal = pcAppTerminal('pc_open', 'ok', outcome.receipt);
    const name = typeof outcome.receipt.app === 'string' ? outcome.receipt.app : launch.app;
    return terminal.status === 'completed'
      ? { launch, state: 'opened' as const, name }
      : { launch, state: 'unknown' as const, name, problem: `${name}: ${terminal.reply}` };
  }));
  const opened = settled.filter(({ state }) => state === 'opened').map(({ name }) => name);
  const problems = settled.flatMap(({ problem }) => problem ? [problem] : []);
  const reply = [...opened.length ? [`Opened ${listedApps(opened)}.`] : [], ...problems].join(' ');
  const unknown = settled.some(({ state }) => state === 'unknown');
  // Only when nothing was sent at all does PI get the message; a held later app keeps Jarvis's own answer.
  const refused = settled.every(({ state }) => state === 'refused');
  return {
    tool: 'pc_open',
    arguments: { target: 'app', values: launches.map(({ app }) => app) },
    result: {
      apps: settled.map(({ name, state }) => ({ app: name, state })),
      ...(unknown ? { outcomeUnknown: true } : {}),
    },
    outcome: problems.length === 0 ? 'ok' : refused ? 'refused' : 'error',
    note: `Asked Dan's PC to open ${listedApps(launches.map(({ app }) => app))}: ${reply}`,
    reply,
    terminalStatus: problems.length === 0 ? 'completed' : unknown ? 'unverified' : refused ? 'refused' : 'failed',
  };
}

/**
 * Types the words Dan gave verbatim into the new document of the one app opened for them, without PI. Decision selects
 * them in the same request or while the app opens. Typing waits for proof of the empty document. Null leaves the
 * message to PI, which gets the same reserved open.
 */
export async function writeLiteralAfterOpen(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  messageId: string,
  origin: WindowsTurnOrigin,
  launches: readonly AppLaunch[],
  signal: AbortSignal,
  selection?: string | null,
): Promise<ReflexActionResult | null> {
  const tool = request.server.jarvisTools?.get('pc_act');
  const [launch] = launches;
  if (!classifier.literalText || !tool || !launch ||
      request.server.workspaceCommands?.desktopPc.serves('uia_act') !== true) return null;
  return windowsTurn.run(origin, async () => {
    const startedAt = performance.now();
    let selectionMs = 0;
    const selected = selection === undefined ? classifier.literalText!(text, signal).then((words) => {
      selectionMs = Math.round(Math.min(600_000, performance.now() - startedAt));
      return words;
    }) : selection;
    const outcome = await launch.settled;
    const opened = await appOpensAction([launch]);
    if (opened.outcome === 'refused') return null;
    if (opened.terminalStatus !== 'completed' || outcome.state !== 'opened' || outcome.receipt.newDocument !== true) {
      return opened;
    }
    const literal = await selected;
    // Why a direct write did not happen, without any of Dan's words.
    request.log.info({ state: literal === null ? 'unselected' : 'selected',
      ...(selection === undefined ? { ms: selectionMs } : { batched: true }) }, 'app.literal_write');
    if (literal === null) return null;
    // A call made here carries no message header, and pc_act reads Dan's message to see the words are his.
    const writeRequest = Object.assign(Object.create(windowsTurnRequest(request, origin)) as FastifyRequest,
      { jarvisMemorySourceMessageId: messageId });
    const written = await executeReflexAction({
      addressed: true, intent: 'action', confidence: 1, needsConfirmation: false, wholeRequest: true,
      target: {
        choice: pcAppRoutes.pc_act!.choice,
        tool,
        // Only words newDocumentWrite accepts, so the proven empty document needs no step decision.
        arguments: { goal: `Type ${JSON.stringify(literal)} into the text editor` },
        windowsCommand: true,
        turnScope: pcAppRoutes.pc_act!.scope,
        turnReply: (result, value) => pcAppTerminal('pc_act', result, value).reply,
        turnStatus: (result, value) => pcAppTerminal('pc_act', result, value).status,
      },
    }, writeRequest, messageId, signal, 'final');
    if (!written?.reply) return null;
    // The app is open by now, so nothing here may send the message to PI again.
    return {
      ...written,
      outcome: written.outcome === 'ok' ? 'ok' : 'error',
      reply: `${opened.reply} ${written.outcome === 'refused' ? 'Nothing was typed: ' : ''}${written.reply}`,
      terminalStatus: written.terminalStatus === 'refused' ? 'failed' : written.terminalStatus ?? 'unverified',
    };
  });
}

/** The one Decision check Chat and Live make before PI. It dispatches nothing. */
async function classifyWindowsAppOpen(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
  onLatency?: (phase: 'reflex_targets' | 'jev', startedAt: number) => void,
): Promise<ReflexClassification | JevFailure | null> {
  const startedAt = performance.now();
  const targets = await raceWithAbort(reflexTargets(request, text), signal);
  onLatency?.('reflex_targets', startedAt);
  if (!targets) return null;
  const jevStartedAt = performance.now();
  const result = await raceWithAbort(
    classifier.classify(text, targets, signal, { windows: { surface: origin.surface, sharedTab: false } }),
    signal,
  );
  onLatency?.('jev', jevStartedAt);
  return result ?? null;
}

/** For a spoken request that goes straight to PI: the apps, if any, that Decision says can open now. */
export function findAppOpens(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
): Promise<ClassificationAppOpens | undefined> {
  const turnRequest = windowsTurnRequest(request, origin);
  return windowsTurn.run(origin, async () => {
    const startedAt = performance.now();
    const decisionSignal = AbortSignal.any([signal, AbortSignal.timeout(windowsReflexBudgetMs)]);
    let classification: ReflexClassification | null = null;
    let failureReason: string | undefined;
    let provider: DecisionProviderId | undefined;
    try {
      const result = await classifyWindowsAppOpen(turnRequest, classifier, text, origin, decisionSignal);
      if (result && isJevFailure(result)) {
        failureReason = result.failure;
        provider = result.provider;
        return undefined;
      }
      classification = result;
      const opens = classification?.appOpens;
      // One app that is all the message asks for stays with PI, as before.
      if (!opens || !(opens.complete || opens.literalWrite || classification?.wholeRequest !== true)) return undefined;
      failureReason = 'app_opens_selected';
      return opens;
    } catch {
      failureReason = 'unexpected_error';
      return undefined;
    } finally {
      logReflexDecision(request, classification, 'voice-final', startedAt, decisionSignal, null, failureReason, provider);
    }
  });
}

/**
 * Chat's one Decision check before PI: opening installed apps on the Windows computer the message came from, and the
 * other direct PC tools of `pc/action-registry.ts` when they are all the message asks. It asks the same questions as
 * Voice. A message that is only those is answered by their receipts. A message that also asks for other work starts the
 * apps without waiting (`onIndependentOpen`) and returns null, so PI gets the whole message. Anything else, any doubt
 * and any failure before dispatch also returns null, and PI gets the turn as if nothing had been asked.
 */
export async function runWindowsChatAppOpen(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  messageId: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
  onLatency?: (phase: 'reflex_targets' | 'jev' | 'reflex_action', startedAt: number) => void,
  onIndependentOpen?: (opening: IndependentAppOpen) => void,
): Promise<ReflexActionResult | null> {
  return windowsTurn.run(origin, async () => {
    const startedAt = performance.now();
    const decisionSignal = AbortSignal.any([signal, AbortSignal.timeout(windowsReflexBudgetMs)]);
    let classification: ReflexClassification | null = null;
    let action: ReflexActionResult | null = null;
    let failureReason: string | undefined;
    let provider: DecisionProviderId | undefined;
    let decisionMs: number | undefined;
    let actionStartedAt: number | undefined;
    let dispatched = false;
    const onDispatchStart = () => { dispatched = true; };
    try {
      const result = await classifyWindowsAppOpen(request, classifier, text, origin, decisionSignal, onLatency);
      decisionMs = performance.now() - startedAt;
      if (result && isJevFailure(result)) {
        failureReason = result.failure;
        provider = result.provider;
        return null;
      }
      classification = result;
      const opens = classification?.appOpens;
      if (opens?.complete) {
        const launched = launchApps(request, opens.targets, messageId, signal, onDispatchStart);
        if (!launched) return null;
        actionStartedAt = performance.now();
        action = await appOpensAction(launched.launches);
      } else if (opens?.literalWrite && onIndependentOpen) {
        const launched = launchApps(request, opens.targets, messageId, signal, onDispatchStart);
        if (!launched) return null;
        actionStartedAt = performance.now();
        action = await writeLiteralAfterOpen(request, classifier, text, messageId, origin, launched.launches, signal,
          opens.literalSelection);
        if (!action) {
          failureReason = 'app_opens_selected';
          onIndependentOpen(launched);
          return null;
        }
      } else if (onIndependentOpen && opens && classification?.wholeRequest !== true) {
        const opening = startAppOpens(request, opens.targets, messageId, origin, signal);
        if (opening) {
          failureReason = 'app_opens_selected';
          onIndependentOpen(opening);
        }
        return null;
      } else {
        const target = classification?.target;
        const direct = target !== null && target !== undefined && (target.choice === 'pc_app_open' ||
          classification?.wholeRequest === true && chatDirectPcTools.has(target.tool.name));
        if (!direct || classification?.terminalCommand ||
            reflexSkipReason(classification, request, decisionSignal, 'final')) return null;
        actionStartedAt = performance.now();
        // The internal browser is the one this turn came from.
        const turnRequest = target.tool.name === 'browser_do' ? windowsTurnRequest(request, origin) : request;
        action = await executeReflexAction(classification, turnRequest, messageId, signal, 'final', { onDispatchStart });
        // A media key has no reply of its own, so it is given one here: PI must not press a toggle a second time.
        if (action && !action.reply && target.tool.name === 'pc_media') {
          action = { ...action, reply: pcAppTerminal('pc_media', action.outcome, action.result).reply };
        }
      }
    } catch {
      failureReason = 'unexpected_error';
      if (dispatched) action = makeUnknownEffectWindowsReflexAction('unexpected_error_after_dispatch');
    } finally {
      if (actionStartedAt !== undefined) onLatency?.('reflex_action', actionStartedAt);
      logReflexDecision(request, classification, 'chat', startedAt, decisionSignal, action, failureReason, provider, {
        decisionMs: decisionMs ?? performance.now() - startedAt,
        ...(actionStartedAt === undefined ? {} : { actionMs: performance.now() - actionStartedAt }),
      });
    }
    // A refusal launched nothing, so PI handles the message instead.
    return action?.outcome === 'refused' ? null : action;
  });
}

/** On Windows the turn waits for the fast path, which then also covers the Decision provider's own 1.2 s timeout. */
export const windowsReflexBudgetMs = 1_500;

/**
 * The trusted note PI gets when the fast path already acted on this message, so it reports that outcome instead of
 * repeating it. A refusal did nothing, so PI simply handles the message.
 */
export function reflexTurnNote(action: ReflexActionResult | null): string | undefined {
  if (!action) return undefined;
  if (action.safeConversationOnly) return action.note;
  if (action.outcome === 'refused') {
    // A browser refusal can come after the page was already opened, so PI hears it rather than starting over blind.
    if (browserTools.has(action.tool)) {
      return `[The fast decision path tried ${action.tool} for this message and it was refused: ${action.note} ` +
        'Do not repeat the same browser work blindly; check the page or ask Dan before trying again.]';
    }
    const resultRecord = record(action.result);
    if ((action.tool === 'windows_command' || action.tool === 'workspace_command') &&
        (resultRecord?.dispatched === true || resultRecord?.terminal === true)) {
      return `[The fast decision path already rejected or attempted this Windows command: ${action.note} ` +
        'Do not retry or dispatch another workspace command automatically; report the outcome clearly to Dan.]';
    }
    return undefined;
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

export interface ActiveScrollStopOutcome {
  readonly stopped: boolean;
  readonly wholeRequest: boolean;
  readonly reply: string;
  readonly note: string;
  /** The shared tab, the motion and stop command the stop ended, and where the page said it came to rest; each absent when not known. */
  readonly tabId?: string;
  readonly motion?: StopMotion;
  readonly stopId?: string;
  readonly evidence?: StopEvidence;
}

/**
 * Why a stop ended no scroll. Nothing was sent to the page unless the reason says the app answered, and the scroll Dan meant,
 * if it still runs, is untouched. Every reason is safe to repeat except `refused`, which a repeat will not change.
 */
export type ScrollStopRefusal =
  /** No continuous scroll runs on this exact shared tab, or the tab is not one this owner shares. */
  | 'not_running'
  /** The scroll the caller named has ended or been replaced by a newer one; the newer one was not stopped. */
  | 'stale_motion'
  /** Decision did not take the words as a stop of this scroll. */
  | 'not_addressed'
  /** Decision failed or timed out, so no stop was chosen. */
  | 'decision_unavailable'
  /** The share ended. */
  | 'revoked'
  /** The Windows app that owned the tab is no longer connected. */
  | 'session_gone'
  /** Another operation holds the tab; it was not interrupted. */
  | 'tab_busy'
  /** The app or the broker answered that it would not stop it. */
  | 'refused';

/**
 * `stopped` only on the app's confirmed receipt. `unconfirmed` is a stop that was asked for and not confirmed: with `outcomeUnknown`
 * it may have taken effect, so it is not claimed and not blindly repeated; without it the app answered that nothing stopped.
 */
export type ScrollStopResult =
  | { readonly status: 'stopped'; readonly outcome: ActiveScrollStopOutcome }
  | { readonly status: 'unconfirmed'; readonly outcome: ActiveScrollStopOutcome; readonly outcomeUnknown: boolean }
  | { readonly status: 'not_stopped'; readonly reason: ScrollStopRefusal };

/**
 * What a transport knows of the shared tab's scroll when Dan begins to speak, to pass on as `expectedMotion`: the scroll running,
 * `null` when none runs (a scroll found later is a newer one and is never stopped), `undefined` when this origin has no shared tab
 * or the broker holds no state for it, or a scroll runs that the broker has not yet named (the scroll running when the stop is sent is stopped).
 */
export function scrollMotionAtCue(request: FastifyRequest, origin: WindowsTurnOrigin): StopMotion | null | undefined {
  const effectiveOrigin = effectiveSharedTabOrigin(request, origin);
  if (!effectiveOrigin?.tabId || effectiveOrigin.ownerId !== request.principal?.objectId) return undefined;
  const known = request.server.workspaceCommands?.windowsBrowserScrollState?.(effectiveOrigin, effectiveOrigin.tabId);
  if (!known) return undefined;
  return known.continuousScrollActive ? known.motion : null;
}

/**
 * The continuous scroll running on this exact shared tab right now, or `undefined`. A caller that must also tell "none" from "not
 * known" uses `scrollMotionAtCue`.
 */
export function activeScrollMotion(request: FastifyRequest, origin: WindowsTurnOrigin): StopMotion | undefined {
  return scrollMotionAtCue(request, origin) ?? undefined;
}

/**
 * Promptly checks an active-turn utterance (Chat /steer) and stops active continuous scrolling on the exact same shared
 * Windows internal browser tab without waiting for PI or re-inspecting. Zero-cost no-op unless continuous scrolling is
 * currently active on this exact (owner, session, tabId, grant). A Chat turn needs only whether a stop happened; `null` is
 * every case where nothing was stopped and nothing is unconfirmed.
 */
export async function tryStopActiveWindowsContinuousScroll(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
  options?: { readonly timingHooks?: WindowsVoiceControlTimingHooks; readonly expectedMotion?: StopMotion | null },
): Promise<ActiveScrollStopOutcome | null> {
  const result = await resolveActiveScrollStop(request, classifier, text, origin, signal, options);
  return result.status === 'not_stopped' ? null : result.outcome;
}

/**
 * The same targeted stop with every outcome named, for a caller that must tell Dan or its own model what happened (the Live
 * adapter while ask_jarvis is busy). One Decision call against exactly one target, no PI, no inspect, and no other work cancelled.
 * With `expectedMotion` the stop is bound to the scroll Dan meant: it is checked before Decision is asked and again in the same
 * tick the stop is sent, so a newer scroll is never stopped. `null` means none ran when he began to speak, so any scroll found is
 * newer and nothing is stopped. Sharing and the Windows session are checked at both points too.
 */
export async function resolveActiveScrollStop(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  text: string,
  origin: WindowsTurnOrigin,
  signal: AbortSignal,
  options?: {
    readonly timingHooks?: WindowsVoiceControlTimingHooks;
    readonly expectedMotion?: StopMotion | null;
    /** The caller's own authority, read with the share and the scroll right before the stop is sent. False sends nothing. */
    readonly stillWanted?: () => boolean;
    /** Told when Decision took the words as this stop, before the share, the scroll and the authority are read again. */
    readonly onStopChosen?: (wholeRequest: boolean) => void;
  },
): Promise<ScrollStopResult> {
  const notStopped = (reason: ScrollStopRefusal): ScrollStopResult => ({ status: 'not_stopped', reason });
  const trimmed = text.trim();
  const effectiveOrigin = effectiveSharedTabOrigin(request, origin);
  if (!effectiveOrigin?.tabId || !effectiveOrigin.grant) return notStopped('not_running');
  if (!trimmed) return notStopped('not_addressed');
  if (effectiveOrigin.ownerId !== request.principal?.objectId) return notStopped('not_running');
  const broker = request.server.workspaceCommands;
  if (!broker) return notStopped('not_running');
  const tabId = effectiveOrigin.tabId;
  const expectedMotion = options?.expectedMotion;
  const gate = (): ScrollStopRefusal | SharedTabScrollState => {
    const unreachable = broker.windowsBrowserTabUnreachable?.(effectiveOrigin);
    if (unreachable) return unreachable;
    const state = broker.windowsBrowserScrollState?.(effectiveOrigin, tabId);
    if (!state?.supportsContinuousScroll || !state.continuousScrollActive || !state.snapshotId) return 'not_running';
    return motionPinBlock(state, expectedMotion) ?? state;
  };
  const known = gate();
  if (typeof known === 'string') return notStopped(known);
  const browserDo = request.server.jarvisTools.get('browser_do');
  if (!browserDo?.reflexSafe) return notStopped('not_running');
  const stopScope = 'stop continuous scrolling on the shared internal browser tab';
  const stopTarget: ReflexTarget = {
    choice: 'browser_shared_scroll_stop',
    tool: browserDo,
    arguments: { goal: 'stop continuous scrolling' },
    description: `${stopScope} (choose for "stop", "hold", "stop scrolling", "stop med at scrolle" while continuous scrolling is running; do NOT choose for unrelated stops such as pausing media playback, pausing a background task, cancelling a Jarvis reply, or any non-scroll request — choose main_agent instead)`,
    windowsCommand: true,
    turnScope: stopScope,
  };
  const classifySignal = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
  let classification: ReflexClassification | JevFailure | null;
  options?.timingHooks?.onDecisionStart?.(options.timingHooks.now());
  try {
    classification = await classifier.classify(trimmed, [stopTarget], classifySignal, {
      windows: { surface: effectiveOrigin.surface, sharedTab: true, sharedTabScroll: known },
    });
  } catch {
    options?.timingHooks?.onDecisionUnavailable?.();
    return notStopped('decision_unavailable');
  } finally {
    if (!signal.aborted) options?.timingHooks?.onDecisionEnd?.(options.timingHooks.now());
  }
  if (!classification || isJevFailure(classification)) {
    options?.timingHooks?.onDecisionUnavailable?.();
    return notStopped('decision_unavailable');
  }
  if (!classification.addressed ||
      classification.intent !== 'action' ||
      classification.needsConfirmation ||
      classification.confidence < reflexAddressedThreshold ||
      classification.target?.choice !== 'browser_shared_scroll_stop') {
    return notStopped('not_addressed');
  }
  const wholeRequest = classification.wholeRequest === true;
  options?.onStopChosen?.(wholeRequest);
  // Decision took up to 2.5 s: the share, the session and the scroll are read again, and the stop is sent in this same tick.
  const due = gate();
  if (typeof due === 'string') return notStopped(due);
  if (options?.stillWanted && !options.stillWanted()) return notStopped('revoked');
  try {
    options?.timingHooks?.onDispatchStart?.(options.timingHooks.now());
    const stopped = await stopSharedBrowserContinuousScroll(request, effectiveOrigin, signal);
    if (!stopped) return notStopped('not_running');
    if (!signal.aborted) options?.timingHooks?.onReceipt?.(options.timingHooks.now());
    const where = describeStopEvidence(stopped.stopEvidence);
    return {
      status: 'stopped',
      outcome: {
        stopped: true,
        wholeRequest,
        reply: browserActionOutcomeReplies.continuous_scroll_stopped,
        note: 'Fast path already stopped continuous scrolling on the shared internal browser tab (confirmed)' +
          `${where ? `, ${where}` : ''}. Do not repeat browser_do to stop scrolling.`,
        tabId: stopped.tabId,
        ...(stopped.stopMotion ? { motion: stopped.stopMotion } : {}),
        ...(stopped.stopId ? { stopId: stopped.stopId } : {}),
        ...(stopped.stopEvidence ? { evidence: stopped.stopEvidence } : {}),
      },
    };
  } catch (error) {
    if (error instanceof BrowserTabBusyRefusal) return notStopped('tab_busy');
    if (error instanceof ToolRefusal) {
      return notStopped(broker.windowsBrowserTabUnreachable?.(effectiveOrigin) ?? 'refused');
    }
    const outcomeUnknown = !(error instanceof ToolFailure) || error.outcomeUnknown;
    if (error instanceof ToolFailure && !error.outcomeUnknown && !signal.aborted) {
      options?.timingHooks?.onReceipt?.(options.timingHooks.now());
    }
    return {
      status: 'unconfirmed',
      outcomeUnknown,
      outcome: {
        stopped: false,
        wholeRequest,
        reply: browserActionOutcomeReplies.acted_unverified,
        note: 'Fast path attempted to stop continuous scrolling on the shared internal browser tab, but confirmation failed; do not claim it stopped or blindly repeat browser_do.',
      },
    };
  }
}
