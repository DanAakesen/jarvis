import { mailNote, type MailSnapshot } from '../google/mail-selection.js';
import { bindWindowsTurn, blockWindowsActionsForTurn, markWindowsScopeUnbound, releaseWindowsTurn, windowsTurnRequest, type WindowsTurnOrigin } from '../core/windows-origin.js';
import { bindPhoneTurn, releasePhoneTurn, type PhoneTurnOrigin } from '../core/phone-origin.js';
import type { FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { failureCopy } from '@jarvis/contracts';
import { PiGatewayError } from '../pi/errors.js';
import { failureWords } from '../pi/tool-telling.js';
import { detectLanguage } from '../proactive/language.js';
import type { PiGateway, PiToolActivity } from '../pi/gateway.js';
import type { PiTurnWriteOutcome } from '../pi/turns.js';

/** A voice turn that has run this long is stopped and said so; the gateway's own deadline is longer than anyone waits on a call. */
export const PI_VOICE_TURN_DEADLINE_MS = 90_000;
const superseded = new DOMException('Voice turn superseded', 'AbortError');

/** The PI agent as the voice relay uses it: a turn, and an optional warm-up that primes the shared conversation. */
export interface PiVoiceAgent {
  stream: PiGateway['stream'];
  warm?(signal: AbortSignal): Promise<unknown>;
}

export interface PiVoiceTurn {
  readonly text: string;
  /** The stored owner message of this utterance; PI's tools attribute their writes to it. */
  readonly messageId: string;
  readonly sessionId: string;
  /**
   * The id spoken commentary is addressed under: the outer GPT-Live delegation id when the Voice model supplied one, otherwise
   * the Realtime function call id (Realtime has no outer delegation and never speaks it). It is not the id a tool result is
   * submitted under, and a call id is never a Live `delegation_id`.
   */
  readonly delegationId?: string;
  readonly proactiveContext?: string | undefined;
  /** Bounded preceding Voice conversation turns (Dan's actual speech and Jarvis's completed replies) for follow-up continuity. */
  readonly voiceConversationContext?: string | undefined;
  readonly voiceSurface?: 'carplay';
  readonly windowsOrigin?: WindowsTurnOrigin;
  readonly mail?: MailSnapshot;
  readonly homeBriefing?: import('../home/briefing.js').BriefingTurn;
  /**
   * The authenticated owner request of this Voice connection. Only it lets `control_windows` act for a Windows-origin PI turn;
   * without it the tool refuses before dispatch. Bound for this message only and released when the turn ends.
   */
  readonly windowsOwnerRequest?: FastifyRequest;
  /** When set, Windows/browser/PC action tools are hard-blocked server-side for this PI turn. */
  readonly windowsActionsBlocked?: { readonly ownerId: string; readonly reason: string };
  /**
   * A Windows-scoped Voice connection whose Windows app origin was never validated. The scope names the surface, not authority,
   * so implicit workspace commands are refused for this message; explicit devices still work.
   */
  readonly windowsScopeUnbound?: { readonly ownerId: string };
  /** The iPhone this Voice turn came from; its tools answer on that phone only, bound for this message and released when the turn ends. */
  readonly phoneOrigin?: PhoneTurnOrigin;
  /** The originating Windows screen and its visible controls when the turn started (see WorkspaceCommandBroker.windowsScreen). */
  readonly windowsScreen?: string;
  /** Foreground Jarvis UI screen context or a verified reviewed local draft save request for PI. */
  readonly uiNavigationContext?: string;
  /**
   * The settled Windows Decision fast path for this message: a finished reply is spoken as the whole answer and PI never
   * starts; a note tells PI what was already done.
   */
  readonly fastPath?: import('../core/reflex.js').WindowsFastPathOutcome;
  readonly visualContext?: import('../core/visual-context.js').VisualContext;
  /**
   * When the turn started, read from the same clock as `now` (the relay passes its own), so the log can say how long Dan waited.
   * A turn the fast path answered starts when Decision started; any other turn when PI is handed the request.
   */
  readonly startedAt: number;
}

/** A tool of a voice turn started or finished. `toolCallId` is minted here and only pairs the two: no name, arguments or results. */
export interface PiVoiceToolActivity {
  readonly state: 'started' | 'finished';
  readonly toolCallId: string;
}

export interface PiVoiceTurnLog {
  readonly reqId: string;
  /** `fast_path` when the Decision fast path answered the turn and PI did not run. */
  readonly engine: 'pi' | 'fast_path';
  readonly outcome: 'ok' | 'failed' | 'timeout' | 'cancelled' | 'superseded';
  readonly terminalStatus?: import('../core/reflex.js').WindowsCommandTerminalStatus;
  readonly transcriptToFirstTextMs: number | null;
  readonly transcriptToDoneMs: number;
  readonly acknowledged: boolean;
  /** Set when the reply was a verified read told from its own result (see `PiVoiceTurnResult.answeredFromResult`). */
  readonly answeredFromResult?: boolean;
  /** Whether this turn's Windows origin carried the authenticated Voice owner request `control_windows` needs. */
  readonly windowsBinding?: 'authenticated' | 'origin_only';
}

export interface PiVoiceTurnsOptions {
  readonly agent: PiVoiceAgent;
  /** Ends with the voice session. */
  readonly signal: AbortSignal;
  /** Optional callback for streaming finished sentences (unused when awaiting `run()` for Realtime tool output). */
  readonly speak: (text: string, delegationId?: string) => void;
  /** True while a PI turn is in flight, so the relay keeps the session open and shows that Jarvis is thinking. */
  readonly busy: (active: boolean) => void;
  readonly log: (turn: PiVoiceTurnLog) => void;
  /**
   * Told when a tool of a turn starts and finishes. Every start gets exactly one finish: from the gateway, or at the latest when
   * the turn is cancelled, superseded, times out or ends. Called synchronously; it must not wait.
   */
  readonly tool?: (activity: PiVoiceToolActivity) => void;
  readonly deadlineMs?: number;
  readonly now?: () => number;
}

export interface PiVoiceTurnResult {
  readonly outcome: PiVoiceTurnLog['outcome'];
  readonly reply?: string;
  readonly acknowledged: boolean;
  /** True when PI executed at least one tool call during this turn. */
  readonly hadToolActivity?: boolean;
  /** True when the turn ended with no words because a visual on Dan's screen is the whole answer; nothing is spoken. */
  readonly visualShown?: boolean;
  /**
   * True when the reply is a verified read told from its own result because the model wrote no text: the words are the answer, nothing
   * changed and no step was unverified. `outcome` stays `failed` (the model did fail to write), so a caller that wants to treat the
   * turn as answered reads this field.
   */
  readonly answeredFromResult?: boolean;
  /** Server-observed write tool receipts recorded by PI during this turn (never inferred from reply text or read tools). */
  readonly writeReceipts?: readonly PiTurnWriteOutcome[];
}

export interface PiVoiceTurns {
  /** Starts a fire-and-forget turn that speaks via `options.speak`. Every turn still in flight is cancelled first. */
  start(turn: PiVoiceTurn): void;
  /**
   * Runs a turn and returns its verified reply so the Realtime tool handler can send `function_call_output`. Turns started this way
   * do not cancel one another: the shared conversation runs them one after the other, and each ends only through `cancel`, its
   * deadline or the session.
   */
  run(turn: PiVoiceTurn): Promise<PiVoiceTurnResult>;
  /** Stops the turn started for that delegation and says nothing more, or every turn in flight when none is named. */
  cancel(delegationId?: string): void;
  /** Primes the shared conversation when the voice session opens, so the first turn does not pay the cold start alone. */
  warm(): void;
}

/**
 * Runs Voice turns routed to the PI agent (via the Realtime `ask_jarvis` function) in its shared conversation.
 * Streams tool activity for client orb feedback, enforces the turn deadline, and reports failures plainly without
 * falling back to another engine.
 */
export function createPiVoiceTurns(options: PiVoiceTurnsOptions): PiVoiceTurns {
  const now = options.now ?? (() => performance.now());
  const deadlineMs = options.deadlineMs ?? PI_VOICE_TURN_DEADLINE_MS;
  const inFlight = new Map<AbortController, { delegationId: string | undefined; speaks: boolean }>();
  let running = 0;

  async function execute(
    turn: PiVoiceTurn,
    controller: AbortController,
    speakResult: boolean,
  ): Promise<PiVoiceTurnResult> {
    const requestId = randomUUID();
    const deadlineAt = performance.now() + deadlineMs;
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = AbortSignal.any([options.signal, controller.signal, deadline]);
    // Gateway id to the id Dan's app sees, for the calls of this turn that have started and not finished.
    const openTools = new Map<string, string>();
    let toolsClosed = false;
    let hadToolActivity = false;
    const writeReceipts: PiTurnWriteOutcome[] = [];
    const finishTools = () => {
      toolsClosed = true;
      for (const toolCallId of openTools.values()) options.tool?.({ state: 'finished', toolCallId });
      openTools.clear();
    };
    const onToolActivity = (activity: PiToolActivity) => {
      if (activity.state === 'started') {
        hadToolActivity = true;
        if (toolsClosed || signal.aborted || openTools.has(activity.id)) return;
        const toolCallId = `tool_${randomUUID().replaceAll('-', '')}`;
        openTools.set(activity.id, toolCallId);
        options.tool?.({ state: 'started', toolCallId });
        return;
      }
      const toolCallId = openTools.get(activity.id);
      if (toolCallId === undefined) return;
      openTools.delete(activity.id);
      options.tool?.({ state: 'finished', toolCallId });
    };
    // "Part of it may already be done" needs something that could have run. The engine's own tool ledger says so when it reports it;
    // otherwise it can only be ruled out when tool starts are reported.
    let effectsPossible: boolean | undefined;
    const nothingRan = () => writeReceipts.length === 0 &&
      (effectsPossible === undefined ? Boolean(options.tool || turn.uiNavigationContext) && !hadToolActivity : !effectsPossible);
    // An interruption, the deadline or the call ending stops the wait at once, not when the stream has unwound.
    signal.addEventListener('abort', finishTools, { once: true });
    let outcome: PiVoiceTurnLog['outcome'];
    let firstTextMs: number | null = null;
    let acknowledged = false;
    let timeoutSpoken = false;
    let reply: string | undefined;
    let visualShown = false;
    let answeredFromResult = false;
    const engine = turn.fastPath?.reply ? 'fast_path' : 'pi';
    try {
      signal.throwIfAborted();
      const fastPathNote = turn.fastPath?.note;
      let partial = '';
      // The fast path already did the whole request and wrote the answer from its receipt: PI does not start.
      if (turn.fastPath?.reply) {
        firstTextMs = Math.round(now() - turn.startedAt);
        partial = turn.fastPath.reply;
      } else {
        for await (const chunk of options.agent.stream({
          messageId: turn.messageId, requestId, sessionId: turn.sessionId, text: turn.text, channel: 'voice', deadlineAt,
          ...(turn.voiceSurface ? { voiceSurface: turn.voiceSurface } : {}),
          ...(turn.visualContext ? {visualContext:turn.visualContext} : {}),
          ...(turn.windowsOrigin?.grant ? { windowsVoiceTabShared: true } : {}),
          ...(turn.windowsOrigin ? { windowsSurface: turn.windowsOrigin.surface } : {}),
          ...(turn.windowsOrigin && (turn.windowsScreen || turn.mail)
            ? { windowsScreen:[turn.windowsScreen,turn.mail ? mailNote : undefined].filter(Boolean).join('\n') } : {}),
          ...(turn.uiNavigationContext ? { uiNavigationContext: turn.uiNavigationContext } : {}),
          ...(fastPathNote ? { fastPathNote } : {}),
          ...(turn.homeBriefing ? { homeBriefing: turn.homeBriefing } : {}),
          ...(turn.proactiveContext ? { proactiveContext: turn.proactiveContext } : {}),
          ...(turn.voiceConversationContext ? { voiceConversationContext: turn.voiceConversationContext } : {}),
          ...(options.tool || turn.uiNavigationContext ? { onToolActivity } : {}),
          ...(turn.uiNavigationContext
            ? {
                onWriteReceipts(receipts) {
                  writeReceipts.push(...receipts);
                },
              }
            : {}),
          onVisualAnswer() { visualShown = true; },
          onEffects(possible) { effectsPossible = possible; },
          onTurnDeadline(text) {
            if (timeoutSpoken || options.signal.aborted || controller.signal.aborted) return;
            timeoutSpoken = true;
            if (speakResult) options.speak(text, turn.delegationId);
          },
        }, '', signal)) {
          signal.throwIfAborted();
          if (typeof chunk === 'string') {
            firstTextMs ??= Math.round(now() - turn.startedAt);
            partial += chunk;
            continue;
          }
          // The note before a tool call is also part of the streamed text; take it out of the answer wherever it sits. A note is
          // sent only for a short segment, so text before it may be an unannounced longer one that stays in the answer.
          const note = chunk.text.trimStart();
          const at = partial.indexOf(note);
          if (at >= 0) partial = partial.slice(0, at) + partial.slice(at + note.length);
          if (chunk.type === 'acknowledgment' && !acknowledged && chunk.text.trim() && at >= 0) {
            acknowledged = true;
            if (speakResult) options.speak(chunk.text.trim(), turn.delegationId);
          }
        }
      }
      signal.throwIfAborted();
      reply = partial.trim();
      outcome = 'ok';
    } catch (error) {
      if (options.signal.aborted) outcome = 'cancelled';
      else if (controller.signal.aborted) outcome = controller.signal.reason === superseded ? 'superseded' : 'cancelled';
      else {
        const gatewayFailure = error instanceof PiGatewayError ? error : undefined;
        outcome = deadline.aborted || gatewayFailure?.code === 'pi_timeout' ? 'timeout' : 'failed';
        answeredFromResult = gatewayFailure?.answered === true;
        // An error nobody expected says nothing about what ran: the engine's own ledger decides whether to warn.
        reply = gatewayFailure?.spokenMessage ??
          failureWords(detectLanguage([turn.text]), !nothingRan());
      }
    } finally {
      signal.removeEventListener('abort', finishTools);
      finishTools();
    }
    // A visual on Dan's screen can be the whole answer; the gateway says so only when nothing else still needs words.
    const visualOnly = outcome === 'ok' && !reply && visualShown;
    if (outcome === 'ok' && !reply && !visualOnly) {
      outcome = 'failed';
      reply = nothingRan() ? failureCopy.no_reply_stream.voice : failureWords(detectLanguage([turn.text]), true);
    }
    // A cancelled or superseded turn says nothing: the session ended, or Dan has already moved on.
    if (speakResult && reply && !timeoutSpoken && !options.signal.aborted && !controller.signal.aborted) {
      options.speak(reply, turn.delegationId);
    }
    options.log({
      reqId: requestId,
      engine,
      outcome,
      ...(turn.fastPath?.terminalStatus ? { terminalStatus: turn.fastPath.terminalStatus } : {}),
      transcriptToFirstTextMs: firstTextMs,
      transcriptToDoneMs: Math.round(now() - turn.startedAt),
      acknowledged,
      ...(answeredFromResult ? { answeredFromResult: true } : {}),
      ...(turn.windowsOrigin ? { windowsBinding: turn.windowsOwnerRequest ? 'authenticated' as const : 'origin_only' as const } : {}),
    });
    return {
      outcome,
      ...(reply !== undefined ? { reply } : {}),
      acknowledged,
      hadToolActivity,
      ...(visualOnly ? { visualShown: true } : {}),
      ...(answeredFromResult ? { answeredFromResult: true } : {}),
      writeReceipts,
    };
  }

  function launch(turn: PiVoiceTurn, speakResult: boolean): Promise<PiVoiceTurnResult> {
    // A spoken turn replaces the spoken turn before it; a Realtime tool turn is independent work that only an explicit stop ends.
    if (speakResult) for (const [other, entry] of inFlight) if (entry.speaks) other.abort(superseded);
    const controller = new AbortController();
    inFlight.set(controller, { delegationId: turn.delegationId, speaks: speakResult });
    running += 1;
    options.busy(true);
    if (turn.windowsActionsBlocked) {
      blockWindowsActionsForTurn(turn.messageId, turn.windowsActionsBlocked.ownerId, turn.windowsActionsBlocked.reason);
    } else if (turn.windowsOrigin) {
      bindWindowsTurn(
        turn.messageId,
        turn.mail ? { ...turn.windowsOrigin,mail:{...turn.mail,sessionId:turn.sessionId,
          active:()=>!controller.signal.aborted && !!turn.mail?.active()} } : turn.windowsOrigin,
        turn.windowsOwnerRequest ? windowsTurnRequest(turn.windowsOwnerRequest, turn.windowsOrigin) : undefined,
      );
    } else if (turn.windowsScopeUnbound) {
      markWindowsScopeUnbound(turn.messageId, turn.windowsScopeUnbound.ownerId);
    } else if (turn.phoneOrigin) {
      bindPhoneTurn(turn.messageId, turn.phoneOrigin);
    }
    return execute(turn, controller, speakResult).finally(() => {
      if (turn.windowsActionsBlocked || turn.windowsOrigin || turn.windowsScopeUnbound) releaseWindowsTurn(turn.messageId);
      if (turn.phoneOrigin) releasePhoneTurn(turn.messageId);
      running -= 1;
      inFlight.delete(controller);
      if (running === 0) options.busy(false);
    });
  }

  return {
    start(turn) {
      void launch(turn, true).catch(() => undefined);
    },
    run(turn) {
      return launch(turn, false);
    },
    cancel(delegationId) {
      for (const [controller, entry] of [...inFlight]) {
        if (delegationId === undefined || entry.delegationId === delegationId) controller.abort();
      }
    },
    warm() {
      const warm = options.agent.warm;
      if (!warm) return;
      // Spends nothing when the conversation is fresh or the cap is reached; a failure here is not Dan's to hear about, his turn will say it.
      void warm.call(options.agent, options.signal).catch(() => undefined);
    },
  };
}
