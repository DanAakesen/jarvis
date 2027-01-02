import type { BookingResult, RetainedResult } from '../pi/tool-telling.js';
import { mailNote, type MailSnapshot } from '../google/mail-selection.js';
import { bindWindowsTurn, blockWindowsActionsForTurn, markWindowsScopeUnbound, releaseWindowsTurn, windowsTurnRequest, type WindowsTurnOrigin } from '../core/windows-origin.js';
import { bindPhoneTurn, releasePhoneTurn, type PhoneTurnOrigin } from '../core/phone-origin.js';
import type { FastifyRequest } from 'fastify';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { failureCopy } from '@jarvis/contracts';
import { PiGatewayError } from '../pi/errors.js';
import { failureWords } from '../pi/tool-telling.js';
import { detectLanguage } from '../proactive/language.js';
import type { PiContinuationItem, PiContinuationOutcome, PiGateway, PiToolActivity } from '../pi/gateway.js';
import type { PiTurnWriteOutcome } from '../pi/turns.js';

/** A voice turn that has run this long is stopped and said so; the gateway's own deadline is longer than anyone waits on a call. */
export const PI_VOICE_TURN_DEADLINE_MS = 90_000;
const superseded = new DOMException('Voice turn superseded', 'AbortError');

/** The PI agent as the voice relay uses it: a turn, and an optional warm-up that primes the shared conversation. */
export interface PiVoiceAgent {
  stream: PiGateway['stream'];
  warm?(signal: AbortSignal): Promise<unknown>;
  /** Set only by an agent whose `stream` honours `PiTurnInput.continuation`. Without it no correction is ever held. */
  readonly takesCorrections?: true;
}

export interface PiVoiceTurn {
  readonly text: string;
  /** The stored owner message of this utterance; PI's tools attribute their writes to it. */
  readonly messageId: string;
  readonly sessionId: string;
  /** Realtime function call identifier correlated with this voice turn. */
  readonly delegationId?: string;
  /** Told PI's note before its first tool while the turn still runs, also for `run()`. The reply never contains it. */
  readonly onAcknowledgment?: (note: string) => void;
  /** Jarvis already started what Dan can see for this message, so PI's note is not spoken and Dan hears one report. */
  readonly quietProgress?: true;
  readonly proactiveContext?: string | undefined;
  /** Bounded preceding Voice conversation turns (Dan's actual speech and Jarvis's completed replies) for follow-up continuity. */
  readonly voiceConversationContext?: string | undefined;
  /** The History messages `voiceConversationContext` quotes. */
  readonly voiceConversationMessageIds?: readonly string[];
  readonly voiceSurface?: 'carplay';
  readonly windowsOrigin?: WindowsTurnOrigin;
  /**
   * The Live call this turn belongs to, the same for iPhone and Windows. The host that owns the Live call supplies it from its own
   * state, never from a caller's fresh origin or text, and never the call id. Only a correction that carries the identical grant
   * and epoch can name the turn, so a Live call that was replaced or advanced cannot correct what an earlier one started.
   */
  readonly live?: PiVoiceLiveIdentity;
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
  /** The shared-tab scroll Dan saw when he said this (`scrollMotionAtCue`), so a PI stop never ends a newer one. */
  readonly expectedMotion?: import('../core/work-context.js').StopMotion | null;
  /** The iPhone this Voice turn came from; its tools answer on that phone only, bound for this message and released when the turn ends. */
  readonly phoneOrigin?: PhoneTurnOrigin;
  /** Where PI keeps the PC window this turn's screen actions act on. Set for a control request handed to PI. */
  readonly pcTurn?: import('../pc/pc-tools.js').PcTurn;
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
  readonly onIncompleteCalendarBatch?: (messageId: string) => void;
  /** Called once per dispatched batch. The returned observer ends the pending interval at the provider outcome. */
  readonly onCalendarBatchDispatch?: (messageId: string) => (confirmed: boolean) => void;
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
  /** A receipt or partial readout, distinct from a complete read or a successful model turn. */
  readonly retainedResult?: RetainedResult;
  readonly itemizedBooking?: true;
  /** A calendar event this turn saved whose drive is still unconfirmed or missing, whatever the reply says. */
  readonly travelGap?: 'unverified' | 'missing';
  /** Server-observed write tool receipts recorded by PI during this turn (never inferred from reply text or read tools). */
  readonly writeReceipts?: readonly PiTurnWriteOutcome[];
}

/**
 * Something Dan said or typed to correct a lookup that was still running, while the same connection may be running others.
 * It is never a request: it starts no turn, opens no second conversation and is attributed to no new message of its own.
 */
export interface PiVoiceCorrection {
  /** The stored owner message of the correction. It is the idempotency key, so a resend of the same message never counts twice. */
  readonly messageId: string;
  /** The `messageId` of the running turn it names. It must belong to a turn of this connection that is still running. */
  readonly rootMessageId: string;
  readonly sessionId: string;
  readonly text: string;
  /**
   * The origin of the correction. It has to be the origin of the turn it names, including a Windows tab's share grant; an omitted
   * origin never matches one that is set, and a resend with another origin is refused even after its turn is over. A caller that
   * regards two origins as the same (say a later revision of one share) resolves that itself and passes the turn's own origin.
   */
  readonly voiceSurface?: 'carplay';
  readonly windowsOrigin?: WindowsTurnOrigin;
  readonly phoneOrigin?: PhoneTurnOrigin;
  readonly windowsScopeUnbound?: { readonly ownerId: string };
  /** The Live grant and epoch the turn was started under (see `PiVoiceTurn.live`). One that differs, or is missing or added, is refused. */
  readonly live?: PiVoiceLiveIdentity;
}

/** What identifies one Live call's authority on either platform. It is compared, never kept, logged or returned as received. */
export interface PiVoiceLiveIdentity {
  readonly liveGrantId: string;
  readonly epoch: number;
}

/** Why a correction was held but could not reach its turn: nothing was sent to the provider for it, so it was not delivered. */
export type PiVoiceCorrectionTooLate = 'turn_ended' | 'cancelled' | 'replaced' | 'session_ended' | 'timeout' | 'failed';

/** Why a correction was not even held. */
export type PiVoiceCorrectionRefusal =
  | 'empty' | 'no_running_turn' | 'ambiguous_root' | 'session_mismatch' | 'origin_mismatch' | 'unsupported' | 'conflict';

type PiVoiceCorrectionResult =
  /** The provider answered the follow-up request that carried it to the end, so the conversation holds it. It does not say the answer used it. */
  | { readonly status: 'delivered'; readonly round: number }
  | { readonly status: 'too_late'; readonly reason: PiVoiceCorrectionTooLate }
  /** It was sent in a follow-up request and the provider's answer is unconfirmed, so it may or may not be in the conversation. It is not sent again. */
  | { readonly status: 'unknown'; readonly reason: 'unconfirmed' }
  | { readonly status: 'refused'; readonly reason: PiVoiceCorrectionRefusal };

/**
 * What became of a correction. Only `delivered` means the running turn took it. In every other status it was not delivered, and
 * `text` is carried so Dan's words are kept for him rather than lost or replayed as a request.
 */
export type PiVoiceCorrectionOutcome = {
  readonly messageId: string;
  readonly rootMessageId: string;
  readonly text: string;
} & PiVoiceCorrectionResult;

export type PiVoiceCorrectionState = 'held' | 'sent' | PiVoiceCorrectionOutcome['status'];

export interface PiVoiceCorrectionTicket {
  /**
   * `admitted`: the connection holds it for the turn's next follow-up request, which is not delivery. `duplicate`: this message was
   * admitted before and this is that same correction. `refused`: it was not held and `outcome` already says why.
   */
  readonly admission: 'admitted' | 'duplicate' | 'refused';
  /** Settles once, when the correction is delivered or can no longer be, at the latest when the turn ends. It never rejects. */
  readonly outcome: Promise<PiVoiceCorrectionOutcome>;
  state(): PiVoiceCorrectionState;
}

export interface PiVoiceTurns {
  /** Starts a fire-and-forget turn that speaks via `options.speak`. Every turn still in flight is cancelled first. */
  start(turn: PiVoiceTurn): void;
  /**
   * Runs a turn and returns its verified reply so the Realtime tool handler can send `function_call_output`. Turns started this way
   * do not cancel one another: the shared conversation runs them one after the other, and each ends only through `cancel`, its
   * deadline or the session. A saved message is one route: one already admitted as a correction (see `correct`) starts nothing, cancels
   * nothing and answers `failed` with no tool run, and a second turn of a message that already started one is still allowed.
   */
  run(turn: PiVoiceTurn): Promise<PiVoiceTurnResult>;
  /** Snapshot only for the exact authorized job. No interaction with the model or the speaker. */
  bookingAtEnd(messageId: string, delegationId: string): string | undefined;
  /** Stops the turn started for that delegation and says nothing more, or every turn in flight when none is named. */
  cancel(delegationId?: string): void;
  /**
   * Offers a correction to the running turn it names. It returns at once and never waits on storage, the provider or the turn: it
   * starts no turn, cancels or replaces nothing (other turns of the connection are untouched) and speaks nothing, so Dan's first
   * audio interruption is not held up by it. The turn takes it at its next follow-up request to the provider; a turn that has no
   * such request, or that has already ended, never does. Only an `outcome` of `delivered` means the turn took it. Every other
   * status leaves Dan's words with the caller, to keep for him; nothing is replayed. A saved message is one route, never both: one that
   * already started as its own turn (waiting, running, cancelled or over) is refused as `conflict`, and once admitted it can never run
   * as a turn here. A refusal claims nothing, so a message refused for another reason may still run as a turn. The outcomes live in
   * this connection's memory: a caller that needs one after a reconnect stores it itself, and a reconnect never carries a correction
   * to another turn.
   */
  correct(correction: PiVoiceCorrection): PiVoiceCorrectionTicket;
  /** Primes the shared conversation when the voice session opens, so the first turn does not pay the cold start alone. */
  warm(): void;
}

interface Correction {
  readonly item: PiContinuationItem;
  readonly rootMessageId: string;
  readonly sessionId: string;
  /** The origin identity it was admitted under, so a resend from another origin never gets its receipt. */
  readonly origin: string;
  readonly outcome: Promise<PiVoiceCorrectionOutcome>;
  state: PiVoiceCorrectionState;
  /** The follow-up round that carried it, set when it was last offered. */
  round: number;
  /** Settles once; a correction that already has an outcome keeps it. */
  settle(result: PiVoiceCorrectionResult): void;
}

function createCorrection(input: PiVoiceCorrection, origin: string): Correction {
  let resolve!: (outcome: PiVoiceCorrectionOutcome) => void;
  const outcome = new Promise<PiVoiceCorrectionOutcome>(done => { resolve = done; });
  const correction: Correction = {
    item: { id: input.messageId, text: input.text },
    rootMessageId: input.rootMessageId,
    sessionId: input.sessionId,
    origin,
    outcome,
    state: 'held',
    round: 0,
    settle(result) {
      if (correction.state !== 'held' && correction.state !== 'sent') return;
      correction.state = result.status;
      resolve({ messageId: input.messageId, rootMessageId: input.rootMessageId, text: input.text, ...result });
    },
  };
  return correction;
}

type OriginIdentity = (origin: Pick<PiVoiceTurn, 'voiceSurface' | 'windowsOrigin' | 'phoneOrigin' | 'windowsScopeUnbound' | 'live'>) => string;

/**
 * The identity a correction must share with the turn it names: owner and session, the tab and its share grant, and for a Live call
 * the Live grant and its epoch on either platform (never the call id, which every call has of its own). A new share of the same tab has a new grant,
 * so it is a different origin and cannot reach, or be answered from, what an earlier share held. Mail is
 * the turn's own captured authority and is not compared. The identity is a digest keyed with a secret that lives only in this
 * connection's memory, so the grant is compared but never kept, logged or returned as it was received.
 */
function originIdentity(salt: Buffer): OriginIdentity {
  return origin => {
    const { windowsOrigin: windows, phoneOrigin: phone } = origin;
    return createHmac('sha256', salt).update(JSON.stringify([
      windows ? [
        windows.clientId, windows.ownerId, windows.surface, windows.tabId ?? null, windows.grant ?? null,
        windows.liveWork ? [windows.liveWork.liveGrantId, windows.liveWork.epoch] : null,
      ] : null,
      phone ? [phone.ownerId, phone.ownerSessionId ?? null] : null,
      origin.voiceSurface ?? null,
      origin.windowsScopeUnbound?.ownerId ?? null,
      origin.live ? [origin.live.liveGrantId, origin.live.epoch] : null,
    ])).digest('base64url');
  };
}

/**
 * The corrections held for one running turn. It alone decides what became of each: held until the turn takes it at a follow-up
 * request, then delivered only when the provider answered that request, unknown when that is unconfirmed, and too late when the
 * turn ends, is stopped or has no further request first. Nothing in it starts a turn or touches another turn.
 */
function createCorrectionLane(turn: PiVoiceTurn, origin: string) {
  const corrections: Correction[] = [];
  let closed: PiVoiceCorrectionTooLate | undefined;
  const lane = {
    messageId: turn.messageId,
    sessionId: turn.sessionId,
    origin,
    add(correction: Correction) {
      if (closed) correction.settle({ status: 'too_late', reason: closed });
      else corrections.push(correction);
    },
    /** The turn's next follow-up request carries what is held; a closed lane offers nothing. */
    take(round: number): readonly PiContinuationItem[] {
      if (closed) return [];
      const items: PiContinuationItem[] = [];
      for (const correction of corrections) {
        if (correction.state !== 'held') continue;
        correction.state = 'sent';
        correction.round = round;
        items.push(correction.item);
      }
      return items;
    },
    settle(items: readonly PiContinuationItem[], result: PiContinuationOutcome) {
      for (const item of items) {
        const correction = corrections.find(candidate => candidate.item.id === item.id && candidate.state === 'sent');
        if (!correction) continue;
        if (result === 'accepted') correction.settle({ status: 'delivered', round: correction.round });
        else if (result === 'unknown') correction.settle({ status: 'unknown', reason: 'unconfirmed' });
        else if (closed) correction.settle({ status: 'too_late', reason: closed });
        else correction.state = 'held';
      }
    },
    /** No further request will be offered: whatever is still held is too late. One already sent waits for the provider's answer. */
    close(reason: PiVoiceCorrectionTooLate) {
      closed ??= reason;
      for (const correction of corrections) if (correction.state === 'held') correction.settle({ status: 'too_late', reason: closed });
    },
    /** The turn is over. A correction still marked sent was never confirmed either way. */
    end(reason: PiVoiceCorrectionTooLate) {
      lane.close(reason);
      for (const correction of corrections) if (correction.state === 'sent') correction.settle({ status: 'unknown', reason: 'unconfirmed' });
    },
  };
  return lane;
}

type CorrectionLane = ReturnType<typeof createCorrectionLane>;

/**
 * Runs Voice turns routed to the PI agent (via the Realtime `ask_jarvis` function) in its shared conversation.
 * Streams tool activity for client orb feedback, enforces the turn deadline, and reports failures plainly without
 * falling back to another engine.
 */
export function createPiVoiceTurns(options: PiVoiceTurnsOptions): PiVoiceTurns {
  const now = options.now ?? (() => performance.now());
  const deadlineMs = options.deadlineMs ?? PI_VOICE_TURN_DEADLINE_MS;
  const inFlight = new Map<AbortController, {
    delegationId: string | undefined; speaks: boolean; lane: CorrectionLane; booking?: () => string | undefined;
  }>();
  const identity = originIdentity(randomBytes(32));
  // Every admitted correction of this connection by its message id, so a resend gets the same answer after its turn is gone.
  const admitted = new Map<string, Correction>();
  // The stored messages this connection started as ordinary turns. A saved message is one route, its own turn or a correction of
  // another, never both: each is claimed synchronously (before the conversation lock, a cancel or any other wait can intervene) and
  // stays claimed after its turn waited, was cancelled or ended. A second turn of the same message is still one more tool call of it.
  const started = new Set<string>();
  let running = 0;

  async function execute(
    turn: PiVoiceTurn,
    controller: AbortController,
    speakResult: boolean,
    lane: CorrectionLane,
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
    const abortReason = (): PiVoiceCorrectionTooLate =>
      options.signal.aborted ? 'session_ended'
        : controller.signal.aborted ? (controller.signal.reason === superseded ? 'replaced' : 'cancelled')
          : 'timeout';
    // A held correction is told it is too late the moment the turn is stopped, not when the stream has unwound.
    const closeCorrections = () => lane.close(abortReason());
    signal.addEventListener('abort', closeCorrections, { once: true });
    let endReason: PiVoiceCorrectionTooLate = 'turn_ended';
    let outcome: PiVoiceTurnLog['outcome'];
    let firstTextMs: number | null = null;
    let acknowledged = false;
    let timeoutSpoken = false;
    let reply: string | undefined;
    let visualShown = false;
    let answeredFromResult = false;
    let itemizedBooking = false;
    let retainedResult: RetainedResult | undefined;
    let travelGap: PiVoiceTurnResult['travelGap'];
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
          ...(turn.pcTurn ? { pcTurn: turn.pcTurn } : {}),
          ...(turn.homeBriefing ? { homeBriefing: turn.homeBriefing } : {}),
          ...(turn.proactiveContext ? { proactiveContext: turn.proactiveContext } : {}),
          ...(turn.voiceConversationContext ? { voiceConversationContext: turn.voiceConversationContext } : {}),
          ...(turn.voiceConversationMessageIds ? { voiceConversationMessageIds: turn.voiceConversationMessageIds } : {}),
          ...(options.tool || turn.uiNavigationContext ? { onToolActivity } : {}),
          ...(options.agent.takesCorrections === true ? { continuation: { take: lane.take, settle: lane.settle } } : {}),
          ...(turn.uiNavigationContext
            ? {
                onWriteReceipts(receipts) {
                  writeReceipts.push(...receipts);
                },
              }
            : {}),
          onVisualAnswer() { visualShown = true; },
          onTravelGap(state) { travelGap = state; },
          onEffects(possible) { effectsPossible = possible; },
          ...(options.onIncompleteCalendarBatch ? { onIncompleteCalendarBatch: () => options.onIncompleteCalendarBatch?.(turn.messageId) } : {}),
          ...(options.onCalendarBatchDispatch ? { onCalendarBatchDispatch: () => options.onCalendarBatchDispatch!(turn.messageId) } : {}),
          ...(turn.delegationId !== undefined ? {
            onBookingRecovery(read: () => string | undefined) {
              const active = inFlight.get(controller);
              if (active) active.booking = read;
            },
            onBookingAnswer(kind: BookingResult) {
              itemizedBooking = true;
              retainedResult = kind;
            },
          } : {}),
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
          if (chunk.type === 'acknowledgment' && !acknowledged && !turn.quietProgress && chunk.text.trim() && at >= 0) {
            acknowledged = true;
            turn.onAcknowledgment?.(chunk.text.trim());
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
        endReason = outcome === 'timeout' ? 'timeout' : 'failed';
        answeredFromResult = gatewayFailure?.answered === true;
        itemizedBooking = gatewayFailure?.itemizedBooking === true;
        retainedResult = gatewayFailure?.retainedResult;
        // An error nobody expected says nothing about what ran: the engine's own ledger decides whether to warn.
        reply = gatewayFailure?.spokenMessage ??
          failureWords(detectLanguage([turn.text]), !nothingRan());
      }
    } finally {
      signal.removeEventListener('abort', finishTools);
      signal.removeEventListener('abort', closeCorrections);
      finishTools();
      lane.end(signal.aborted ? abortReason() : endReason);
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
      ...(itemizedBooking ? { itemizedBooking: true } : {}),
      ...(retainedResult ? { retainedResult } : {}),
      ...(travelGap ? { travelGap } : {}),
      writeReceipts,
    };
  }

  function launch(turn: PiVoiceTurn, speakResult: boolean): Promise<PiVoiceTurnResult> {
    // A message already admitted as a correction never also runs: nothing starts, nothing is superseded or cancelled, nothing is
    // logged or spoken, and no grant or origin is bound for it. Its words were offered to another turn and stay with that route.
    if (admitted.has(turn.messageId)) {
      return Promise.resolve({
        outcome: 'failed', reply: failureWords(detectLanguage([turn.text]), false), acknowledged: false, hadToolActivity: false, writeReceipts: [],
      });
    }
    started.add(turn.messageId);
    // A spoken turn replaces the spoken turn before it; a Realtime tool turn is independent work that only an explicit stop ends.
    if (speakResult) for (const [other, entry] of inFlight) if (entry.speaks) other.abort(superseded);
    const controller = new AbortController();
    const lane = createCorrectionLane(turn, identity(turn));
    inFlight.set(controller, { delegationId: turn.delegationId, speaks: speakResult, lane });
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
        turn.expectedMotion,
      );
    } else if (turn.windowsScopeUnbound) {
      markWindowsScopeUnbound(turn.messageId, turn.windowsScopeUnbound.ownerId);
    } else if (turn.phoneOrigin) {
      bindPhoneTurn(turn.messageId, turn.phoneOrigin);
    }
    return execute(turn, controller, speakResult, lane).finally(() => {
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
    bookingAtEnd(messageId, delegationId) {
      for (const [controller, active] of inFlight) {
        if (!controller.signal.aborted && active.lane.messageId === messageId && active.delegationId === delegationId) {
          return active.booking?.();
        }
      }
      return undefined;
    },
    cancel(delegationId) {
      for (const [controller, entry] of [...inFlight]) {
        if (delegationId === undefined || entry.delegationId === delegationId) controller.abort();
      }
    },
    correct(input) {
      const ticket = (correction: Correction, admission: PiVoiceCorrectionTicket['admission']): PiVoiceCorrectionTicket =>
        ({ admission, outcome: correction.outcome, state: () => correction.state });
      const origin = identity(input);
      const refuse = (reason: PiVoiceCorrectionRefusal) => {
        const refused = createCorrection(input, origin);
        refused.settle({ status: 'refused', reason });
        return ticket(refused, 'refused');
      };
      if (!input.text.trim()) return refuse('empty');
      // The utterance that started a turn is that turn's request; saying it again is a resend, not a correction of it.
      if (input.messageId === input.rootMessageId) return refuse('conflict');
      // A message that already started as its own turn, whether that turn is waiting, running, cancelled or over, is that turn's request.
      if (started.has(input.messageId)) return refuse('conflict');
      const earlier = admitted.get(input.messageId);
      if (earlier) {
        // A resend from another origin, such as a new share of the same tab, never gets the receipt of the original, even once its turn is over.
        if (earlier.origin !== origin) return refuse('origin_mismatch');
        const same = earlier.rootMessageId === input.rootMessageId && earlier.sessionId === input.sessionId &&
          earlier.item.text === input.text;
        return same ? ticket(earlier, 'duplicate') : refuse('conflict');
      }
      const roots = [...inFlight.values()].filter(entry => entry.lane.messageId === input.rootMessageId);
      const root = roots[0];
      if (!root) return refuse('no_running_turn');
      if (roots.length > 1) return refuse('ambiguous_root');
      if (root.lane.sessionId !== input.sessionId) return refuse('session_mismatch');
      if (root.lane.origin !== origin) return refuse('origin_mismatch');
      if (options.agent.takesCorrections !== true) return refuse('unsupported');
      const correction = createCorrection(input, origin);
      admitted.set(input.messageId, correction);
      root.lane.add(correction);
      return ticket(correction, 'admitted');
    },
    warm() {
      const warm = options.agent.warm;
      if (!warm) return;
      // Spends nothing when the conversation is fresh or the cap is reached; a failure here is not Dan's to hear about, his turn will say it.
      void warm.call(options.agent, options.signal).catch(() => undefined);
    },
  };
}
