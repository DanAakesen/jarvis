import type { FastifyRequest } from 'fastify';
import type { BackendModule } from '../modules.js';
import type { BriefingTurn } from '../home/briefing.js';
import type { VisualContext } from '../core/visual-context.js';
import { rememberFastPathAnswer, startWindowsVoiceFastPath, takeFastPathAnswer, type WindowsVoiceFastPathOptions } from '../core/reflex.js';
import { executeUiNavigationToolRequest } from '../ui-navigation/tool.js';
import type { IphoneVoiceVision } from './iphone-vision.js';
import type { PiVoiceTurns } from './pi-voice.js';
import type { resolveVoiceScopeFromRequest } from './settings.js';
import {
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  refuseVoiceToolCall,
  voiceToolIdentity,
  type MotionAtCue,
  type VoiceToolExecutor,
  type VoiceToolOutput,
  type VoiceToolOutputSettlement,
  type VoiceToolRun,
} from './tool-contract.js';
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
  readonly uiNavSessionId: string;
  readonly voiceScope: ReturnType<typeof resolveVoiceScopeFromRequest>;
  readonly piTurns: PiVoiceTurns;
  readonly windowsControlTiming: ReturnType<typeof createWindowsVoiceControlTiming>;
  readonly iphoneVision: Pick<IphoneVoiceVision, 'capture'> | undefined;
  captureWindowsScreen(signal: AbortSignal, question: string): Promise<VisualContext | undefined> | undefined;
  getActiveUiNavSession(): { readonly bindingToken: string; readonly deviceInstanceId: string } | undefined;
  emitToolState(state: 'started' | 'finished', toolCallId: string): void;
  refreshProactiveContext(): Promise<string | undefined>;
  formatVoiceConversationContext(turnId: string): string | undefined;
}

// What a tool body decides; execute() puts the request's identity on it.
type Outcome = Omit<VoiceToolOutputSettlement, 'identity'> | typeof abandoned;

const output = (value: VoiceToolOutput, visualAnswer = false): Outcome => ({
  status: 'output',
  output: value,
  visualAnswer,
});
const abandoned = { status: 'abandoned' } as const;

export function createVoiceToolExecutor(host: VoiceToolHost): VoiceToolExecutor {
  const { app, request: ownerRequest, log, clock, language, ownerId, piTurns } = host;
  // One spoken utterance runs PI at most once, even when a resumed response brings a new call ID.
  const piStartedTurns = new Set<string>();
  // Same for Windows control: one spoken utterance reaches the Windows app at most once, keyed by the stable utterance.
  const windowsStartedTurns = new Map<string, { state: 'in_flight' | 'settled'; uncertain: boolean; status?: string }>();
  // UI navigation keeps no such ledger: repeating it within its own utterance is allowed, and only a competing tool kind is refused.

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
    if (!request.windowsOrigin) {
      log.info({ callId: request.callId, outcome: 'unbound_surface', language }, 'voice.control_windows_denied');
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
      // The cue travels as the caller captured it, never re-read here. `expectedMotion` is not an option of the core fast path yet, so
      // it is ignored there until the Decision owner's option lands; typing it here keeps that join to this one object.
      const options: WindowsVoiceFastPathOptions & { readonly expectedMotion?: MotionAtCue } = {
        mode: 'final',
        turnId: request.turnId,
        turnLedger: app.windowsAppTurnLedger,
        ...(timingAttempt ? { timingHooks: timingAttempt.hooks } : {}),
        ...(request.motionAtCue ? { expectedMotion: request.motionAtCue } : {}),
      };
      const fastPath = await startWindowsVoiceFastPath(
        ownerRequest,
        app.reflexClassifier,
        request.text,
        request.messageId,
        request.windowsOrigin,
        signal,
        options,
      );
      if (!run.isCurrent()) {
        timingAttempt?.finish({ kind: 'cancelled' }, { emitToClient: false });
        return abandoned;
      }
      timingAttempt?.finish({ kind: 'fast_path', fastPath });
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
      const uncertainEffect = fastPath?.terminalStatus === 'unverified' || fastPath?.uncertainEffect === true;
      windowsRun.state = 'settled';
      windowsRun.uncertain = uncertainEffect;
      windowsRun.status = fastPath?.terminalStatus ?? 'no_action';
      return output({
        ok: fastPath?.terminalStatus === 'completed',
        status: fastPath?.terminalStatus ?? 'no_action',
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
    const piClaim = app.uiNavigation.claimTurnExecution(ownerId, request.turnId, 'ask_jarvis');
    if (!piClaim.allowed) {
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
    try {
      const startedAt = clock.now();
      const proactivePromise = host.refreshProactiveContext();
      void proactivePromise.catch(() => {});
      const captureSignal = AbortSignal.any([signal, host.sessionSignal]);
      const iphoneCapture = !dispatchOrigin && host.iphoneVision
        ? await host.iphoneVision.capture(request.turnId, request.text, captureSignal, { typed: request.typed })
        : undefined;
      const windowsCapture = dispatchOrigin
        ? await host.captureWindowsScreen(captureSignal, request.text)
        : undefined;
      const visualContext = dispatchOrigin ? windowsCapture : iphoneCapture?.context;
      const turnProactiveContext = await proactivePromise;
      if (!run.isCurrent()) return abandoned;
      let homeBriefing: BriefingTurn | undefined;
      if (run.resolveBriefing) {
        const resolved = await run.resolveBriefing(captureSignal);
        if (resolved === 'abandon') return abandoned;
        homeBriefing = resolved;
      }
      iphoneCapture?.commit();
      const earlierAnswer = takeFastPathAnswer(ownerId, 'voice', request.sessionId);
      const screenNote = dispatchOrigin ? app.workspaceCommands.windowsScreen(dispatchOrigin) : undefined;
      const voiceConversationContext = host.formatVoiceConversationContext(request.turnId);
      // The owner session of this connection is the same one its iPhone's workspace stream uses, so it names the phone that asked.
      const phoneOrigin = !dispatchOrigin && host.voiceScope !== 'windows' && !request.carPlay
        ? app.workspaceCommands.phoneVoiceOrigin(ownerId, host.ownerSessionId, host.voiceScope === 'iphone') : undefined;
      run.dispatched();
      piRunStarted = true;
      const result = await piTurns.run({
        ...(visualContext ? { visualContext } : {}),
        text: request.text,
        messageId: request.messageId,
        sessionId: request.sessionId,
        // Commentary is addressed to the outer delegation when the provider supplied one (GPT-Live), never to the call inside it;
        // a Realtime call has no outer delegation, so it stays addressed by its call id.
        delegationId: request.delegationId ?? request.callId,
        ...(request.carPlay ? { voiceSurface: 'carplay' as const } : {}),
        ...(dispatchOrigin ? { windowsOrigin: dispatchOrigin, windowsOwnerRequest: ownerRequest } : {}),
        ...(homeBriefing ? { homeBriefing } : {}),
        ...(request.mail ? { mail: request.mail } : {}),
        ...(!dispatchOrigin && host.voiceScope === 'windows' ? { windowsScopeUnbound: { ownerId } } : {}),
        ...(phoneOrigin ? { phoneOrigin } : {}),
        ...(screenNote ? { windowsScreen: screenNote } : {}),
        ...(uiNavigationContext ? { uiNavigationContext } : {}),
        ...(earlierAnswer ? { fastPath: { note: earlierAnswer } } : {}),
        ...(turnProactiveContext ? { proactiveContext: turnProactiveContext } : {}),
        ...(voiceConversationContext ? { voiceConversationContext } : {}),
        startedAt,
      });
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
      const recovered = (result.outcome === 'failed' || result.outcome === 'timeout') && result.answeredFromResult === true &&
        (result.reply ?? '').trim() !== '' && draftCommitOutcome === undefined && !result.writeReceipts?.length;
      return output({
        ok: result.outcome === 'ok' || recovered,
        outcome: recovered ? 'ok' : result.outcome,
        ...(result.visualShown ? { visual: 'shown' } : { answer: result.reply }),
        ...(draftCommitOutcome ? { draftCommitOutcome } : {}),
        ...(draftCommitOutcome === 'uncertain' ? { uncertainEffect: true, doNotRetry: true } : {}),
      }, result.visualShown === true && result.outcome === 'ok');
    } finally {
      if (draftCommitToken && !draftCommitSettled) {
        // Once PI has started, a write may have been dispatched, so an interrupted turn stays uncertain and is never retried blindly.
        app.uiNavigation.settlePiDraftSave(draftCommitToken, piRunStarted ? 'uncertain' : 'failed_before_write');
      }
      app.uiNavigation.clearPinnedSnapshot(ownerId, request.turnId);
    }
  };

  return {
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
      if (outcome.status === 'abandoned' || !run.isCurrent()) return abandoned;
      return { ...outcome, identity: voiceToolIdentity(request) };
    },
  };
}
