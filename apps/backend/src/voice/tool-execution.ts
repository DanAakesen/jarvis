import type { FastifyRequest } from 'fastify';
import type { BackendModule } from '../modules.js';
import type { BriefingTurn } from '../home/briefing.js';
import type { VisualContext } from '../core/visual-context.js';
import {
  appOpensAction, fastPathAnswerNote, findAppOpens, mayOpenWindowsApp, rememberFastPathAnswer, startAppOpens,
  startWindowsVoiceFastPath, takeFastPathAnswer, writeLiteralAfterOpen, type ClassificationAppOpens, type ReflexTarget,
  type WindowsVoiceFastPathOptions,
} from '../core/reflex.js';
import { appLaunchProblem } from '../core/app-launch.js';
import {
  pcNotOriginComputer, pcTurn as pcTurnScope, pcUsedWindow, pcWords, type PcDocument, type PcOpening, type PcTurn, type PcWindowUse,
  type PcWritten,
} from '../pc/pc-tools.js';
import { executeUiNavigationToolRequest } from '../ui-navigation/tool.js';
import type { IphoneVoiceVision } from './iphone-vision.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { PiVoiceCorrection, PiVoiceTurns } from './pi-voice.js';
import type { resolveVoiceScopeFromRequest } from './settings.js';
import {
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  refuseVoiceToolCall,
  voiceToolIdentity,
  type VerifiedPcAction,
  type VoiceToolExecutor,
  type VoiceToolOutput,
  type VoiceToolOutputSettlement,
  type VoiceToolRequest,
  type VoiceToolRun,
} from './tool-contract.js';
import { whenAborted } from './tool-policy.js';
import type { createWindowsVoiceControlTiming } from './windows-control-timing.js';

type VoiceApp = Parameters<BackendModule['registerRoutes']>[0];

/** What one Voice connection lends to the tools it can run. */
export interface VoiceToolHost {
  readonly app: VoiceApp;
  readonly request: FastifyRequest;
  readonly log: { info(fields: Record<string, unknown>, message: string): void };
  readonly clock: { now(): number };
  readonly language: string;
  /** Ends with the Voice session. */
  readonly sessionSignal: AbortSignal;
  readonly ownerId: string;
  readonly ownerSessionId: string | undefined;
  readonly liveGrantId?: string;
  readonly uiNavSessionId: string;
  readonly voiceScope: ReturnType<typeof resolveVoiceScopeFromRequest>;
  readonly piTurns: PiVoiceTurns;
  readonly windowsControlTiming: ReturnType<typeof createWindowsVoiceControlTiming>;
  readonly iphoneVision: Pick<IphoneVoiceVision, 'capture' | 'prepareScreenTurn'> | undefined;
  captureWindowsScreen(signal: AbortSignal, question: string): Promise<VisualContext | undefined> | undefined;
  getActiveUiNavSession(): { readonly bindingToken: string; readonly deviceInstanceId: string } | undefined;
  emitToolState(state: 'started' | 'finished', toolCallId: string): void;
  refreshProactiveContext(currentMessageId?: string): Promise<string | undefined>;
  formatVoiceConversationContext(turnId: string): string | undefined;
  /** The History messages that context quotes, so PI is not given them a second time. A host that does not know them leaves it out. */
  voiceConversationMessageIds?(turnId: string): Promise<readonly string[]>;
}

/**
 * The origin identity of a Voice turn, as `PiVoiceTurns` compares it: the surface, the Windows origin (with its tab and share grant),
 * the iPhone that asked, or an unvalidated Windows scope. A PI run is started under it and a correction to that run is checked
 * against it, so both come from this one function and a drift between them cannot make two different origins look equal.
 */
export function voiceTurnOrigin(
  host: Pick<VoiceToolHost, 'app' | 'ownerId' | 'ownerSessionId' | 'voiceScope' | 'liveGrantId'> & { readonly uiNavSessionId?: string },
  from: { readonly windowsOrigin: WindowsTurnOrigin | undefined; readonly carPlay: boolean },
): Pick<PiVoiceCorrection, 'voiceSurface' | 'windowsOrigin' | 'phoneOrigin' | 'windowsScopeUnbound'> {
  const { windowsOrigin, carPlay } = from;
  // The owner session of this connection is the same one its iPhone's workspace stream uses, so it names the phone that asked.
  const phoneOrigin = !windowsOrigin && host.voiceScope !== 'windows' && !carPlay
    ? host.app.workspaceCommands.phoneVoiceOrigin(host.ownerId, host.ownerSessionId, host.voiceScope === 'iphone') : undefined;
  return {
    ...(carPlay ? { voiceSurface: 'carplay' as const } : {}),
    ...(windowsOrigin ? { windowsOrigin } : {}),
    ...(!windowsOrigin && host.voiceScope === 'windows' ? { windowsScopeUnbound: { ownerId: host.ownerId } } : {}),
    ...(phoneOrigin ? { phoneOrigin: host.liveGrantId && host.uiNavSessionId && host.voiceScope === 'iphone'
      ? { ...phoneOrigin, messages: { sessionId: host.uiNavSessionId, grantId: host.liveGrantId } } : phoneOrigin } : {}),
  };
}

// What a tool body decides; execute() puts the request's identity on it.
type Outcome = Omit<VoiceToolOutputSettlement, 'identity'> | typeof abandoned;
/** The PC's own account of a verified turn. Any input but one text write leaves no claim History can take as repeated. */
const verifiedPcAction = (turn: PcTurn): VerifiedPcAction => {
  const [only, ...more] = turn.inputs ?? [];
  const apps = turn.opened ?? [];
  if (only === undefined) return { apps };
  return typeof only === 'string' && !more.length && turn.typedIn
    ? { apps, typed: { text: only, app: turn.typedIn } } : { apps: [] };
};

const output = (value: VoiceToolOutput, visualAnswer = false): Omit<VoiceToolOutputSettlement, 'identity'> => ({
  kind: 'output',
  output: value,
  visualAnswer,
});
const abandoned = { kind: 'abandoned' } as const;

// A spoken correction follows its result closely; later words Decision cannot place keep their ordinary spoken refusal.
export const followUpWindowMs = 2 * 60_000;

/** A PI turn on Dan's PC, and the turn its PC tools write what they are on to. */
type PiPcRun = { readonly order: number; readonly sessionId: string; readonly clientId: string; readonly pcTurn: PcTurn };
// A request whose PC tools are at work. A control call's `opening` is known once it makes its first PC call.
// `supersededBy`: the oldest later request that finished an open, so its own no longer counts for requests after that.
type PcWork = PiPcRun & { readonly opening?: Promise<PcOpening | undefined>; supersededBy?: number };

// A tab an open named before Chrome showed a window is held without one; `unverified` lets no input through.
type HeldUse =
  | { readonly windowId: string; readonly document?: PcDocument }
  | { readonly windowId?: undefined; readonly document: PcDocument };

/** The window with its tab or document, or the tab alone, that a follow-up's PC input is held to, and since when. */
type HeldWindow = {
  readonly use: HeldUse;
  readonly at: number;
  /** A clarification already restarted the time, so the next one does not. */
  readonly asked?: true;
  /** The new document an earlier request typed into, so a follow-up does not replace another one's text. */
  readonly wrote?: PcWritten;
};
/** `referredAt`: when Dan last had something done or was asked to clarify, which makes his next words a follow-up. */
type LastControl = {
  readonly sessionId: string;
  readonly clientId: string;
  readonly referredAt?: number;
  readonly window?: HeldWindow;
};
/** A request's number and the window it was said over, taken as it arrives, so waiting in line changes neither. */
type Place = {
  readonly order: number;
  readonly claimsSeen: number;
  /** The request whose window this is, so an older one that lands later does not replace it. */
  readonly windowSince: number;
  readonly sessionId: string;
  readonly clientId: string | undefined;
  window: HeldWindow | undefined;
  /** When the request reached the executor, before any lane made it wait. */
  readonly arrivedAt: number;
};
/** A window a request left, for the requests after it that were already waiting. */
type Claim = {
  readonly nth: number;
  readonly order: number;
  readonly sessionId: string;
  readonly clientId: string;
  readonly window: HeldWindow | undefined;
};
const placeKey = (request: VoiceToolRequest): string => `${request.turnId}\n${request.callId}`;

const controlOf = (
  sessionId: string, clientId: string, referredAt: number | undefined, window: HeldWindow | undefined,
): LastControl | undefined => referredAt === undefined && !window ? undefined
  : { sessionId, clientId, ...(referredAt === undefined ? {} : { referredAt }), ...(window ? { window } : {}) };

// Unset when a PC call left the request on nothing.
const heldUse = ({ windowId, document }: PcWindowUse): HeldUse | undefined =>
  windowId ? { windowId, ...(document ? { document } : {}) } : document ? { document } : undefined;

// `use` is what the latest PC call left the request on, unset when none ran; a window and its tab or document are only
// ever replaced together. Only confirmed input or another window, tab or document renews the time, so refusals, looking
// and unrelated requests never keep an old window held for longer.
function heldAfter(
  previous: HeldWindow | undefined, use: PcWindowUse | undefined, acted: boolean, now: number,
): HeldWindow | undefined {
  if (!use) return previous;
  const next = heldUse(use);
  if (!next) return undefined;
  const same = previous && (previous.use.windowId
    ? previous.use.windowId === next.windowId
    : JSON.stringify(previous.use.document) === JSON.stringify(next.document));
  const kept = !acted && same ? previous : undefined;
  if (kept && JSON.stringify(kept.use) === JSON.stringify(next)) return kept;
  // Only now seeing which tab or document the held window shows, or which window shows the held tab, narrows the hold
  // without restarting its time.
  return kept && (!kept.use.document || !kept.use.windowId) ? { ...kept, use: next } : { use: next, at: now };
}

// Whether a request has a say over the window: it changed it, or its PC call proved there is none.
const setsWindow = (before: HeldWindow | undefined, after: HeldWindow | undefined, use: PcWindowUse | undefined): boolean =>
  after !== before || (use !== undefined && !heldUse(use));

// An unchanged window stays the same object, which `setsWindow` relies on.
const withWritten = (window: HeldWindow | undefined, wrote: PcWritten | undefined): HeldWindow | undefined =>
  window && wrote && window.wrote !== wrote ? { ...window, wrote } : window;

/** What a follow-up's PC input is held to, whether PI or the direct control performs it. */
const heldTo = (previous: LastControl | undefined): PcTurn | undefined => previous?.window
  ? { target: { ...previous.window.use, carried: true },
      ...(previous.window.wrote ? { wrote: previous.window.wrote } : {}) }
  : undefined;

export function createVoiceToolExecutor(host: VoiceToolHost): VoiceToolExecutor {
  const { app, request: ownerRequest, log, clock, language, ownerId, piTurns } = host;
  // One spoken utterance runs PI at most once, even when a resumed response brings a new call ID.
  const piStartedTurns = new Set<string>();
  // Same for Windows control: one spoken utterance reaches the Windows app at most once, keyed by the stable utterance.
  const windowsStartedTurns = new Map<string, { state: 'in_flight' | 'settled'; uncertain: boolean; status?: string }>();
  // The control call of an utterance that was handed to PI, by utterance: that one call may go on as `ask_jarvis`, under
  // its own place in line and the window it left.
  const handOffTurns = new Map<string, {
    readonly callId: string; readonly order: number; readonly claimsSeen: number; readonly windowSince: number;
    readonly window: HeldWindow | undefined; readonly independentAppOpens?: readonly ReflexTarget[];
  }>();
  // What Dan last had done on his PC, or was asked to clarify, whichever tool did it: what "No, the other one" refers to.
  let lastControl: LastControl | undefined;
  // The newest PI turn on his PC, whose tools may already have moved on while it runs.
  let runningPi: PiPcRun | undefined;
  // Requests are numbered as they arrive, so a result that lands late never replaces what a later request left.
  let requests = 0;
  let referredBy = 0;
  let windowBy = 0;
  let revokedBy = 0;
  // The newest request that opened or typed on his PC, or may have, whether or not it named a window.
  let touchedBy = 0;
  const places = new Map<string, Place>();
  const claims: Claim[] = [];
  let claimsMade = 0;
  // Requests whose PC tools are at work.
  const atWork = new Set<PcWork>();
  // UI navigation keeps no such ledger: repeating it within its own utterance is allowed, and only a competing tool kind is refused.

  const rememberControl = (
    order: number, sessionId: string, clientId: string,
    referredAt: number | undefined, window: HeldWindow | undefined, claimsWindow: boolean,
  ): void => {
    if (claimsWindow && order > revokedBy) {
      claims.push({ nth: ++claimsMade, order, sessionId, clientId, window });
      if (claims.length > 32) claims.shift();
    }
    const last = lastControl?.sessionId === sessionId && lastControl.clientId === clientId ? lastControl : undefined;
    const refers = order >= referredBy;
    const holds = claimsWindow && order >= windowBy;
    if (!refers && !holds) return;
    if (refers) referredBy = order;
    if (holds) {
      windowBy = order;
      if (runningPi && order >= runningPi.order) runningPi = undefined;
    }
    lastControl = controlOf(sessionId, clientId, refers ? referredAt : last?.referredAt, holds ? window : last?.window);
  };
  // Access is gone: nothing still at work may bring the window back.
  const forgetControl = (): void => {
    referredBy = windowBy = revokedBy = ++requests;
    claims.length = 0;
    for (const place of places.values()) place.window = undefined;
    lastControl = undefined;
    runningPi = undefined;
  };
  const previousControl = (sessionId: string, clientId: string): LastControl | undefined => {
    const now = clock.now();
    const last = lastControl?.sessionId === sessionId && lastControl.clientId === clientId ? lastControl : undefined;
    const running = runningPi?.sessionId === sessionId && runningPi.clientId === clientId ? runningPi.pcTurn : undefined;
    // A PI turn still at work: its latest window is where Dan's correction belongs.
    if (running?.used) {
      return controlOf(sessionId, clientId, now,
        withWritten(heldAfter(last?.window, running.used, running.acted === true, now), running.wrote));
    }
    const fresh = (at: number | undefined): boolean => at !== undefined && now - at <= followUpWindowMs;
    return controlOf(sessionId, clientId, fresh(last?.referredAt) ? last!.referredAt : undefined,
      fresh(last?.window?.at) ? last!.window : undefined);
  };
  // The order behind the window `previousControl` answers with now.
  const windowSince = (): number => runningPi?.pcTurn.used ? Math.max(windowBy, runningPi.order) : windowBy;
  const takePlace = (request: VoiceToolRequest): Place => {
    const { sessionId } = request;
    const clientId = request.windowsOrigin?.clientId;
    const arrivedAt = clock.now();
    const handOff = handOffTurns.get(request.turnId);
    if (handOff?.callId === request.callId) {
      const { order, claimsSeen, window } = handOff;
      return { order, claimsSeen, windowSince: handOff.windowSince, sessionId, clientId, window, arrivedAt };
    }
    return { order: ++requests, claimsSeen: claimsMade, windowSince: windowSince(), sessionId, clientId, arrivedAt,
      window: clientId === undefined ? undefined : previousControl(sessionId, clientId)?.window };
  };
  // For a request a later one has overtaken: what the requests before it left, those that landed while it waited included.
  const windowSaidOver = (place: Place, clientId: string): HeldWindow | undefined => {
    if (place.clientId !== clientId) return undefined;
    let latest: Claim | undefined;
    for (const claim of claims) {
      if (claim.nth > place.claimsSeen && claim.order < place.order && claim.order >= (latest?.order ?? place.windowSince) &&
          claim.sessionId === place.sessionId && claim.clientId === clientId) latest = claim;
    }
    return latest ? latest.window : place.window;
  };
  const touch = (order: number): void => { touchedBy = Math.max(touchedBy, order); };
  // Lets a request's PC tools see that a later one has had the PC since. A later command still at work counts from its
  // first PC call: a close names no target, yet changes what is in front.
  const overtakable = (order: number, turn: PcTurn): PcTurn => Object.assign(turn, {
    overtaken: (): boolean => windowBy > order || touchedBy > order || [...atWork].some(later =>
      later.order > order && later.pcTurn.used !== undefined),
  });
  // What earlier requests of this client are still opening, latest first: input said after them goes there.
  const opensBefore = (order: number, sessionId: string, clientId: string): Promise<PcOpening | undefined>[] =>
    [...atWork]
      .filter(job => job.sessionId === sessionId && job.clientId === clientId &&
        job.order > revokedBy && job.order < order && (job.supersededBy ?? order) >= order)
      .sort((a, b) => b.order - a.order)
      .flatMap(job => job.opening ? [job.opening] : job.pcTurn.opening ? [Promise.resolve(job.pcTurn.opening)] : []);
  const finishWork = (job: PcWork): void => {
    atWork.delete(job);
    if (!job.pcTurn.opening || job.pcTurn.opening.refused) return;
    for (const earlier of atWork) {
      if (earlier.order < job.order) earlier.supersededBy = Math.min(earlier.supersededBy ?? job.order, job.order);
    }
  };

  const navigateUi = async (run: VoiceToolRun): Promise<Outcome> => {
    const { request, signal } = run;
    const activeUiSession = host.getActiveUiNavSession();
    if (!activeUiSession) {
      return output({
        ok: false,
        outcome: 'unsupported',
        saved: false,
        message: 'Contextual UI navigation is not enabled on this Jarvis client session. Nothing was changed.',
      });
    }
    host.emitToolState('started', request.callId);
    run.dispatched();
    try {
      const navResult = await executeUiNavigationToolRequest({
        app,
        ownerId,
        sessionId: host.uiNavSessionId,
        turnId: request.turnId,
        bindingToken: activeUiSession.bindingToken,
        deviceInstanceId: activeUiSession.deviceInstanceId,
        ...(host.ownerSessionId ? { ownerSessionId: host.ownerSessionId } : {}),
        rawInput: { request: request.text },
        signal,
        decisionProvider: app.uiNavigationDecisionProvider,
      });
      if (!run.isCurrent()) return abandoned;
      return output({
        ...navResult,
        ...(navResult.outcome === 'unverified' ? { outcomeUnknown: true, doNotRetry: true } : {}),
      });
    } finally {
      app.uiNavigation.clearPinnedSnapshot(ownerId, request.turnId);
      host.emitToolState('finished', request.callId);
    }
  };

  const controlWindows = async (run: VoiceToolRun): Promise<Outcome> => {
    const { request, signal } = run;
    const claim = app.uiNavigation.claimTurnExecution(ownerId, request.turnId, 'control_windows');
    if (!claim.allowed) {
      return output({
        ok: false,
        status: 'refused_ambiguous',
        message: `Skipped Windows control because this turn is already owned by ${claim.existingOwner}.`,
      });
    }
    if (!request.windowsOrigin || request.windowsOrigin.held?.() === false) {
      log.info({ callId: request.callId, outcome: 'unbound_surface', language }, 'voice.control_windows_denied');
      forgetControl();
      return output({
        ok: false,
        status: 'unavailable',
        message: 'Windows control is only available on an authenticated Windows session.',
      });
    }
    if (!app.reflexClassifier) {
      return output({
        ok: false,
        status: 'unavailable',
        message: 'Windows control is not configured on this backend.',
      });
    }
    const startedAt = clock.now();
    // Consumed before the first await: a resumed response carries a new call ID but the same spoken utterance, so the
    // second request must never reach the Windows app again, whatever the first one is doing or did.
    const earlierWindowsRun = windowsStartedTurns.get(request.turnId);
    if (earlierWindowsRun) {
      const maybeDone = earlierWindowsRun.state === 'in_flight' || earlierWindowsRun.uncertain;
      return output({
        ok: false,
        status: 'already_executed',
        doNotRetry: true,
        ...(maybeDone ? { outcomeUnknown: true } : {}),
        ...(earlierWindowsRun.status ? { earlierStatus: earlierWindowsRun.status } : {}),
        message: maybeDone
          ? 'Jarvis already sent that spoken Windows request and it may or may not have completed. Do not run it again; check Windows before trying again.'
          : 'Jarvis already handled that spoken Windows request. Do not run it again; report the earlier result or ask Dan to repeat.',
      });
    }
    const windowsRun: { state: 'in_flight' | 'settled'; uncertain: boolean; status?: string } = { state: 'in_flight', uncertain: false };
    windowsStartedTurns.set(request.turnId, windowsRun);
    const timingAttempt = host.windowsControlTiming.beginAttempt(request.turnId, { quietShortened: false });
    host.emitToolState('started', request.callId);
    run.dispatched();
    try {
      // The cue travels as the caller captured it, never re-read here: `null` (known idle) is passed as `null`, and only an unknown cue
      // leaves the option out.
      const { clientId } = request.windowsOrigin;
      const order = ++requests;
      const claimsSeen = claimsMade;
      const since = windowSince();
      const previous = previousControl(request.sessionId, clientId);
      const options: WindowsVoiceFastPathOptions = {
        mode: 'final',
        turnId: request.turnId,
        turnLedger: app.windowsAppTurnLedger,
        ...(timingAttempt ? { timingHooks: timingAttempt.hooks } : {}),
        ...(request.expectedMotion !== undefined ? { expectedMotion: request.expectedMotion } : {}),
        ...(previous?.referredAt !== undefined ? { followUp: true as const } : {}),
      };
      const used: PcWindowUse = {};
      const { reflexClassifier } = app;
      const windowsOrigin = request.windowsOrigin;
      const start = () => startWindowsVoiceFastPath(
        ownerRequest,
        reflexClassifier,
        request.text,
        request.messageId,
        windowsOrigin,
        signal,
        options,
      );
      const held = heldTo(previous);
      const pcTurn = overtakable(order, held ?? {});
      const after = opensBefore(order, request.sessionId, clientId);
      if (after.length) pcTurn.after = after;
      const firstCall = new Promise<void>(resolve => { pcTurn.onCall = resolve; });
      const job = { order, sessionId: request.sessionId, clientId, pcTurn, opening: firstCall.then(() => pcTurn.opening) };
      atWork.add(job);
      let fastPath: Awaited<ReturnType<typeof start>>;
      try {
        fastPath = await pcUsedWindow.run(used, () => pcTurnScope.run(job.pcTurn, start));
      } finally {
        pcTurn.onCall?.();
        finishWork(job);
        if (job.pcTurn.acted) touch(order);
      }
      const uncertainEffect = fastPath?.terminalStatus === 'unverified' || fastPath?.uncertainEffect === true;
      if (uncertainEffect) touch(order);
      const now = clock.now();
      const use = held?.used ?? (heldUse(used) ? used : undefined);
      const window = withWritten(heldAfter(previous?.window, use, held?.acted === true, now), pcTurn.wrote);
      const claims = setsWindow(previous?.window, window, use);
      // A command that finished or may have typed on a window also speaks for it, although it stayed the same.
      const confirms = claims || (use !== undefined && heldUse(use) !== undefined);
      const remember = (referredAt: number | undefined, next: HeldWindow | undefined, claimsWindow: boolean): void =>
        rememberControl(order, request.sessionId, clientId, referredAt, next, claimsWindow);
      if (!run.isCurrent()) {
        // Dan talking over the result does not undo what the PC already did.
        if (claims) remember(now, window, true);
        timingAttempt?.finish({ kind: 'cancelled' }, { emitToClient: false });
        return abandoned;
      }
      const handOff = fastPath?.piHandOff === true && request.windowsOrigin.held?.() !== false;
      timingAttempt?.finish({ kind: 'fast_path', fastPath: handOff ? {} : fastPath });
      if (handOff) {
        log.info({ channel: 'voice', callId: request.callId, outcome: 'handed_to_pi', transcriptToDoneMs: Math.round(clock.now() - startedAt) },
          'voice.fast_path_turn');
        windowsRun.state = 'settled';
        windowsRun.uncertain = true;
        windowsRun.status = 'handed_to_pi';
        handOffTurns.set(request.turnId, {
          callId: request.callId, order, claimsSeen, windowSince: claims ? order : since, window,
          ...(fastPath.independentAppOpens ? { independentAppOpens: fastPath.independentAppOpens } : {}),
        });
        return {
          kind: 'output',
          output: { ok: false, status: 'handed_to_pi', doNotRetry: true, message: 'Jarvis is passing this request to PI.' },
          visualAnswer: false,
          handOff: VOICE_TOOL_ASK_JARVIS,
        };
      }
      if (fastPath?.answerNote) {
        rememberFastPathAnswer(ownerId, 'voice', request.sessionId, fastPath.answerNote);
      }
      log.info({
        channel: 'voice',
        callId: request.callId,
        outcome: fastPath?.reply || fastPath?.terminalStatus === 'completed' ? 'answered' : 'no_action',
        ...(fastPath?.terminalStatus ? { terminalStatus: fastPath.terminalStatus } : {}),
        transcriptToDoneMs: Math.round(clock.now() - startedAt),
      }, 'voice.fast_path_turn');
      // One-shot: report the actual Jev/Windows outcome back to the model with NO automatic PI retry.
      windowsRun.state = 'settled';
      windowsRun.uncertain = uncertainEffect;
      windowsRun.status = fastPath?.terminalStatus ?? 'no_action';
      if (request.windowsOrigin.held?.() === false) {
        forgetControl();
      } else if (uncertainEffect && !pcTurn.unconfirmed) {
        // Nothing to follow up on, but input still belongs only where it may already have gone.
        remember(undefined, window, confirms);
      } else if (fastPath?.terminalStatus === 'completed' || pcTurn.unconfirmed) {
        // A click that went in but showed no result is still what Dan's next words are about.
        remember(now, window, confirms);
      } else if (fastPath?.terminalStatus === 'ambiguous' && fastPath.reply) {
        remember(now, window, claims);
        // Jarvis asked Dan which he meant, so the window waits for his answer, once until input is confirmed again.
        // Only its time moves, so what an interrupted command still reports stays the newer word on the window.
        if (window && !window.asked && lastControl?.window === window) {
          lastControl = { ...lastControl, window: { ...window, at: now, asked: true } };
        }
      } else if (claims) {
        const referredAt = (held?.acted ? undefined : previous?.referredAt) ?? (window?.at === now ? now : undefined);
        remember(referredAt, window, true);
      }
      return output({
        ok: fastPath?.terminalStatus === 'completed',
        status: fastPath?.terminalStatus ?? 'no_action',
        ...(pcTurn.refusal && fastPath?.terminalStatus === 'refused' ? { doNotRetry: true } : {}),
        ...(uncertainEffect ? { uncertainEffect: true, outcomeUnknown: true, doNotRetry: true } : {}),
        message: fastPath?.reply ?? (
          fastPath?.terminalStatus === 'completed'
            ? 'Done.'
            : uncertainEffect
              ? 'The Windows action may or may not have completed. Do not retry automatically; check Windows before trying again.'
              : 'That Windows action could not be completed.'
        ),
        ...(fastPath?.note ? { note: fastPath.note } : {}),
      });
    } finally {
      host.emitToolState('finished', request.callId);
    }
  };

  // Direct PI path (zero Jev) using Dan's actual spoken words plus bounded preceding Voice context.
  const askJarvis = async (run: VoiceToolRun): Promise<Outcome> => {
    const { request, signal } = run;
    const dispatchOrigin = request.windowsOrigin;
    const arrived = places.get(placeKey(request));
    places.delete(placeKey(request));
    // A handed-off control call keeps the turn it already owns; every other call has to claim it.
    const handOff = handOffTurns.get(request.turnId);
    const handedOff = handOff?.callId === request.callId;
    const piClaim = handedOff ? undefined : app.uiNavigation.claimTurnExecution(ownerId, request.turnId, 'ask_jarvis');
    if (piClaim && !piClaim.allowed) {
      return output({
        ok: false,
        status: 'refused_ambiguous',
        message: `Skipped ask_jarvis because this turn is already owned by ${piClaim.existingOwner}.`,
      });
    }
    if (piStartedTurns.has(request.turnId)) {
      return output({
        ok: false,
        status: 'already_executed',
        doNotRetry: true,
        message: 'Jarvis already handled that spoken request. Do not run it again; report the earlier result or ask Dan to repeat.',
      });
    }
    let uiNavigationContext: string | undefined;
    let draftCommitToken: string | undefined;
    let draftCommitSettled = false;
    let piRunStarted = false;
    const activeUiSession = host.getActiveUiNavSession();
    if (activeUiSession) {
      if (app.uiNavigation.shouldGateDraftSave(ownerId, host.uiNavSessionId, request.text)) {
        const prepared = app.uiNavigation.preparePiDraftSave(ownerId, host.uiNavSessionId, {
          turnId: request.turnId,
          bindingToken: activeUiSession.bindingToken,
        });
        if (prepared.status !== 'ready_for_pi') {
          app.uiNavigation.clearPinnedSnapshot(ownerId, request.turnId);
          return output({
            ok: false,
            outcome: prepared.status,
            saved: false,
            reason: prepared.reason,
            message: prepared.message,
            ...(prepared.status === 'duplicate_write_blocked' ? { doNotRetry: true } : {}),
          });
        }
        draftCommitToken = prepared.commitToken;
        uiNavigationContext = prepared.piContextNote;
      } else {
        uiNavigationContext = app.uiNavigation.buildPiUiContextNote(ownerId, host.uiNavSessionId);
      }
    }
    // Consumed before the first await below, so a concurrent resumed response of the same utterance cannot start PI twice.
    piStartedTurns.add(request.turnId);
    const place = arrived ?? takePlace(request);
    const { order } = place;
    // A handed-off request is a control call to its adapter, so a stop reaches PI through the call's own signal.
    const stopPiTurn = () => piTurns.cancel(request.delegationId ?? request.callId);
    let screen: ReturnType<IphoneVoiceVision['prepareScreenTurn']>;
    if (handedOff) signal.addEventListener('abort', stopPiTurn, { once: true });
    try {
      const startedAt = clock.now();
      const proactivePromise = host.refreshProactiveContext(request.messageId);
      void proactivePromise.catch(() => {});
      const captureSignal = AbortSignal.any([signal, host.sessionSignal]);
      // The apps Dan asked to open now. A handed-off control call already asked Decision; any other asks once.
      const appOpensRequest: Promise<ClassificationAppOpens | undefined> = handedOff
        ? Promise.resolve(handOff.independentAppOpens && { targets: handOff.independentAppOpens, complete: false })
        : dispatchOrigin && dispatchOrigin.held?.() !== false && app.reflexClassifier && !draftCommitToken &&
            !request.mail && !run.resolveBriefing && !run.resolveVisual && app.workspaceCommands.desktopPc &&
            mayOpenWindowsApp(ownerRequest, dispatchOrigin)
          ? findAppOpens(ownerRequest, app.reflexClassifier, request.text, dispatchOrigin, captureSignal)
          : Promise.resolve(undefined);
      const captureStarted = clock.now();
      const iphoneCapture = !run.resolveVisual && !dispatchOrigin && host.iphoneVision
        ? await host.iphoneVision.capture(request.turnId, request.text, captureSignal, { typed: request.typed })
        : undefined;
      if (!run.resolveVisual && !dispatchOrigin && !request.typed && !iphoneCapture) {
        screen = host.iphoneVision?.prepareScreenTurn(request.turnId, captureSignal);
      }
      const windowsCapture = !run.resolveVisual && dispatchOrigin && dispatchOrigin.held?.() !== false
        ? await host.captureWindowsScreen(captureSignal, request.text)
        : undefined;
      let typedVisual: VisualContext | undefined;
      if (run.resolveVisual) {
        // A stopped lookup gives up its place at once; the caption belongs to Dan's message and finishes on its own.
        const aborting = whenAborted(captureSignal);
        const seen = await Promise.race([run.resolveVisual(captureSignal), aborting.aborted]).finally(aborting.stop);
        if (seen === true) return abandoned;
        typedVisual = seen;
      }
      // These reads overlap. Measure only the wait left at each join, separately from any PC work.
      const proactiveWait = clock.now();
      const turnProactiveContext = await proactivePromise;
      const proactiveWaitMs = Math.round(clock.now() - proactiveWait);
      if (!run.isCurrent()) return abandoned;
      let homeBriefing: BriefingTurn | undefined;
      if (run.resolveBriefing) {
        const resolved = await run.resolveBriefing(captureSignal);
        if (resolved === 'abandon') return abandoned;
        homeBriefing = resolved;
      }
      // Called together, so both name the same turns; the second may wait for those turns to be saved.
      const historyWait = clock.now();
      const voiceConversationContext = host.formatVoiceConversationContext(request.turnId);
      const voiceConversationMessageIds = await host.voiceConversationMessageIds?.(request.turnId);
      const decisionWait = clock.now();
      const appOpens = await appOpensRequest;
      const decisionWaitMs = Math.round(clock.now() - decisionWait);
      if (screen) await screen.ready;
      if (!run.isCurrent()) return abandoned;
      iphoneCapture?.commit();
      const earlierAnswer = takeFastPathAnswer(ownerId, 'voice', request.sessionId);
      // Access lost while preparing: Jarvis still answers, with no screen or owner authority. The turn keeps the lost origin,
      // so every Windows action is refused as it is when access ends during the run.
      const windowsOrigin = dispatchOrigin?.held?.() === false ? undefined : dispatchOrigin;
      const visualContext = run.resolveVisual ? typedVisual : dispatchOrigin ? windowsOrigin && windowsCapture : iphoneCapture?.context;
      if (request.mail && (!windowsOrigin || !request.mail.active())) {
        return output({ ok: false, status: 'refused', message: 'The selected email changed. Select it again.' });
      }
      const screenNote = windowsOrigin ? app.workspaceCommands.windowsScreen(windowsOrigin) : undefined;
      const turnOrigin = voiceTurnOrigin(host, { windowsOrigin: dispatchOrigin, carPlay: request.carPlay });
      // The last synchronous look before the handoff: Dan may have stopped sharing while the awaits above ran.
      const confirmedVisual = visualContext && run.confirmVisual ? run.confirmVisual(visualContext) : visualContext;
      run.dispatched();
      piRunStarted = true;
      // Whichever tool Dan's words came through, PI's screen actions stay on the window he was last using, unless PI opens another itself.
      // A later command that has already taken the window does not change which one these earlier words were about.
      if (runningPi?.pcTurn.used) windowBy = Math.max(windowBy, runningPi.order);
      const overtaken = windowBy > order;
      const previous = !windowsOrigin ? undefined
        : overtaken ? controlOf(request.sessionId, windowsOrigin.clientId, undefined, windowSaidOver(place, windowsOrigin.clientId))
          : previousControl(request.sessionId, windowsOrigin.clientId);
      // Without Windows access, as on the iPhone, it holds no window and only carries back what PI's tools could not confirm.
      const pcTurn: PcTurn = windowsOrigin ? overtakable(order, heldTo(previous) ?? {}) : {};
      const after = windowsOrigin ? opensBefore(order, request.sessionId, windowsOrigin.clientId) : [];
      if (after.length) pcTurn.after = after;
      const pcRun = windowsOrigin ? { order, sessionId: request.sessionId, clientId: windowsOrigin.clientId, pcTurn } : undefined;
      // Access Dan took back also ends what he was referring to.
      if (dispatchOrigin && !windowsOrigin) forgetControl();
      else if (pcRun && !overtaken) {
        // Until PI runs a PC tool, the window it was handed is still the one meant.
        lastControl = previous;
        runningPi = pcRun;
      }
      if (pcRun) atWork.add(pcRun);
      // PI's turn is what the next follow-up refers to, unless a later request has taken its place.
      const settlePcTurn = (answered: boolean): void => {
        if (!pcRun) return;
        finishWork(pcRun);
        if (pcTurn.acted) touch(pcRun.order);
        if (runningPi === pcRun) runningPi = undefined;
        if (windowsOrigin?.held?.() === false) return forgetControl();
        const now = clock.now();
        const window = withWritten(
          heldAfter(previous?.window, pcTurn.used, pcTurn.acted === true, now), pcTurn.wrote);
        // A failed turn is nothing to follow up on, but input still belongs where it was held or has already gone.
        rememberControl(pcRun.order, pcRun.sessionId, pcRun.clientId, answered ? now : undefined, window,
          setsWindow(previous?.window, window, pcTurn.used));
      };
      // Started inside this turn, so an app it opens is the window the turn is on. PI is not held up by them.
      const preparedAt = clock.now();
      const opening = appOpens && windowsOrigin && !draftCommitToken
        ? pcTurnScope.run(pcTurn, () => startAppOpens(
            ownerRequest, appOpens.targets, request.messageId, windowsOrigin, signal,
          ))
        : undefined;
      // Words that were only these opens, or one open and words to type as they were said, are answered by their
      // receipts; PI has nothing left to do.
      const direct = !opening ? null
        : appOpens!.complete ? await appOpensAction(opening.launches)
          : appOpens!.literalWrite && windowsOrigin ? await pcTurnScope.run(pcTurn, () => writeLiteralAfterOpen(
            ownerRequest, app.reflexClassifier!, request.text, request.messageId, windowsOrigin, opening.launches, signal,
            appOpens!.literalSelection,
          ))
            : null;
      log.info({ route: direct ? 'direct' : 'pi', handedOff,
        queuedMs: Math.round(startedAt - place.arrivedAt), prepareMs: Math.round(preparedAt - startedAt),
        captureWaitMs: Math.round(proactiveWait - captureStarted), proactiveWaitMs,
        historyWaitMs: Math.round(decisionWait - historyWait), decisionWaitMs,
        ...(opening ? { directActionMs: Math.round(clock.now() - preparedAt) } : {}) },
      'voice.ask_dispatch');
      if (direct) {
        const action = direct;
        settlePcTurn(action.outcome === 'ok');
        rememberFastPathAnswer(ownerId, 'voice', request.sessionId,
          [earlierAnswer, fastPathAnswerNote(action)].filter(Boolean).join('\n'));
        if (!run.isCurrent()) return abandoned;
        const uncertain = action.terminalStatus === 'unverified';
        const done = action.outcome === 'ok' && !uncertain;
        const settlement = output({
          ok: done,
          outcome: done ? 'ok' : 'failed',
          answer: action.reply,
          ...(uncertain ? { status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true } : {}),
        });
        return done ? { ...settlement, verifiedAction: verifiedPcAction(pcTurn) } : settlement;
      }
      const fastPathNote = [earlierAnswer, opening?.note].filter(Boolean).join('\n');
      const handedVisual = confirmedVisual ?? screen?.take();
      const result = await piTurns.run({
        ...(handedVisual ? { visualContext: handedVisual } : {}),
        // A control call can be made mid-sentence; what Dan has said since belongs to the request PI is given.
        text: (handedOff ? request.wholeWords?.() : undefined) ?? request.text,
        messageId: request.messageId,
        sessionId: request.sessionId,
        // The turn is keyed by the outer delegation when the provider supplied one (GPT-Live), never by the call inside it;
        // a Realtime call has no outer delegation, so it stays keyed by its call id.
        delegationId: request.delegationId ?? request.callId,
        ...(run.progress ? { onAcknowledgment: (note: string) => run.progress?.(note) } : {}),
        ...(opening ? { quietProgress: true as const } : {}),
        ...turnOrigin,
        ...(windowsOrigin ? { windowsOwnerRequest: ownerRequest } : {}),
        ...(windowsOrigin && request.expectedMotion !== undefined ? { expectedMotion: request.expectedMotion } : {}),
        ...(homeBriefing ? { homeBriefing } : {}),
        ...(request.mail ? { mail: request.mail } : {}),
        ...(screenNote ? { windowsScreen: screenNote } : {}),
        ...(uiNavigationContext ? { uiNavigationContext } : {}),
        ...(fastPathNote ? { fastPath: { note: fastPathNote } } : {}),
        ...(turnProactiveContext ? { proactiveContext: turnProactiveContext } : {}),
        ...(voiceConversationContext ? { voiceConversationContext } : {}),
        ...(voiceConversationMessageIds?.length ? { voiceConversationMessageIds } : {}),
        pcTurn,
        startedAt,
      }).catch((error: unknown) => {
        settlePcTurn(false);
        throw error;
      });
      const launchProblem = opening && await appLaunchProblem(opening.launches);
      // Dan can correct whatever PI just did or asked, even when no window stays pinned.
      settlePcTurn(result.outcome === 'ok');
      let draftCommitOutcome: 'committed' | 'not_saved' | 'uncertain' | 'failed_before_write' | undefined;
      if (draftCommitToken) {
        draftCommitSettled = true;
        draftCommitOutcome = app.uiNavigation.settlePiDraftSaveFromReceipts(
          draftCommitToken,
          result.writeReceipts ?? [],
          { turnCompleted: result.outcome === 'ok' },
        );
      }
      if (!run.isCurrent()) return abandoned;
      // A verified read the model never wrote up is handed over as the ordinary answer it is: the gateway says so with
      // `answeredFromResult` (a complete, confirmed, read-only turn). It also needs words, no write receipt and no draft save in
      // the turn at all, whatever its outcome. Provenance stays in `answeredFromResult` and the turn's own log and health record;
      // every other failure goes out as a failure with its words as they are.
      const recovered = !result.itemizedBooking && (result.outcome === 'failed' || result.outcome === 'timeout') &&
        result.answeredFromResult === true &&
        (result.reply ?? '').trim() !== '' && draftCommitOutcome === undefined && !result.writeReceipts?.length;
      // An unsupported "done" can contradict even an unverified receipt. Keep the PC's own account
      // unless another outcome also needs to reach Dan.
      const usePcReceipt = !launchProblem && !draftCommitOutcome && !result.visualShown &&
        !result.writeReceipts?.length && !result.retainedResult && !result.itemizedBooking;
      // Chrome's account stands beside PI's words only for what else was actually produced. Receipts do not show that: they
      // include reads and attempts that failed.
      const chromeKept = pcTurn.chrome !== undefined &&
        (pcTurn.elsewhere === true || Boolean(result.retainedResult) || result.itemizedBooking === true);
      if (usePcReceipt && pcTurn.refusal && !pcTurn.unconfirmed)
        return output({
          ok: false,
          message: [chromeKept ? result.reply : undefined, pcWords(pcTurn)].filter(Boolean).join('\n\n'),
          doNotRetry: true,
          ...(pcTurn.refusal !== pcNotOriginComputer
            ? { status: chromeKept || pcTurn.opened?.length || pcTurn.chrome?.clicked ? 'partial' : 'refused' } : {}),
        });
      // Otherwise the PC's account replaces PI's words when something is unproven or Chrome alone was worked in.
      const account = (pcTurn.chrome ? !result.visualShown : usePcReceipt && pcTurn.unverifiedResult !== undefined)
        ? pcWords(pcTurn) : undefined;
      const answer = account === undefined ? result.reply
        : chromeKept ? [result.reply, account].filter(Boolean).join('\n\n') : account;
      // PI can complete successfully even when some or all appointments remain unconfirmed.
      const outcome = recovered ? 'ok' : result.itemizedBooking && result.outcome === 'ok' ? 'failed' : result.outcome;
      // The model failed after every change was verified. Its failure stands, and the changes must not be made again.
      const changeConfirmed = outcome !== 'ok' && result.retainedResult === 'confirmed_change' && !pcTurn.unconfirmed &&
        draftCommitOutcome !== 'uncertain';
      const settlement = output({
        ok: outcome === 'ok',
        outcome,
        ...(result.visualShown ? { visual: 'shown' } : { answer }),
        ...(launchProblem ? { appLaunchProblem: launchProblem } : {}),
        ...(draftCommitOutcome ? { draftCommitOutcome } : {}),
        ...(changeConfirmed ? { changeConfirmed: true, doNotRetry: true } : {}),
        ...(draftCommitOutcome === 'uncertain' || result.retainedResult === 'mixed_change' || result.retainedResult === 'unverified_booking'
          ? { uncertainEffect: true, doNotRetry: true }
          : result.retainedResult === 'partial_change' || result.retainedResult === 'failed_booking' ? { doNotRetry: true } : {}),
        // A successful tool call can still describe an unverified effect.
        ...(pcTurn.unconfirmed
          ? { status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true } : {}),
      }, result.visualShown === true && result.outcome === 'ok' && !launchProblem);
      // Only a turn whose PC work was confirmed step by step, and that wrote nothing else, is a verified action.
      const verified = result.outcome === 'ok' && pcTurn.acted && !pcTurn.refusal && !pcTurn.unconfirmed &&
        !pcTurn.unverifiedResult && !pcTurn.failedStep && usePcReceipt;
      return result.retainedResult && draftCommitOutcome === undefined && !result.visualShown
        ? { ...settlement, retainedResult: result.retainedResult, ...(result.itemizedBooking ? { itemizedBooking: true } : {}) }
        : verified ? { ...settlement, verifiedAction: verifiedPcAction(pcTurn) } : settlement;
    } finally {
      screen?.cancel();
      signal.removeEventListener('abort', stopPiTurn);
      if (draftCommitToken && !draftCommitSettled) {
        // Once PI has started, a write may have been dispatched, so an interrupted turn stays uncertain and is never retried blindly.
        app.uiNavigation.settlePiDraftSave(draftCommitToken, piRunStarted ? 'uncertain' : 'failed_before_write');
      }
      app.uiNavigation.clearPinnedSnapshot(ownerId, request.turnId);
    }
  };

  return {
    arrive(run) {
      const key = placeKey(run.request);
      if (places.has(key)) return;
      places.set(key, takePlace(run.request));
      if (places.size > 64) places.delete(places.keys().next().value!);
    },
    async execute(run) {
      const { request } = run;
      // A request whose identity is already gone starts nothing and claims nothing, so the same utterance is still free to run.
      if (!run.isCurrent()) return abandoned;
      // The verified owner words are what a tool acts on. A request without them, or for a tool Jarvis does not offer, is
      // answered under its own identity and never run, so a model's call is not left waiting and nothing is dispatched.
      if (!request.text.trim() || !request.messageId || !request.turnId) {
        return refuseVoiceToolCall({ ...request, name: request.tool }, 'invalid_arguments');
      }
      let outcome: Outcome;
      switch (request.tool) {
        case VOICE_TOOL_NAVIGATE_JARVIS_UI:
          outcome = await navigateUi(run);
          break;
        case VOICE_TOOL_CONTROL_WINDOWS:
          outcome = await controlWindows(run);
          break;
        case VOICE_TOOL_ASK_JARVIS:
          outcome = await askJarvis(run);
          break;
        default:
          return refuseVoiceToolCall({ ...request, name: String(request.tool) }, 'unsupported_tool');
      }
      // A result that outlived its identity is never handed to the model.
      if (outcome.kind === 'abandoned' || !run.isCurrent()) return abandoned;
      return { ...outcome, identity: voiceToolIdentity(request) };
    },
  };
}
