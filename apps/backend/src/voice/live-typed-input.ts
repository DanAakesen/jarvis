import { createHash } from 'node:crypto';
import { voiceInputTextMaxChars, voiceInputVisualSchema, type VoiceInputVisual } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import { rememberFastPathAnswer, scrollMotionAtCue } from '../core/reflex.js';
import { stopSharedScrollForTurn } from '../core/scroll-stop.js';
import type { VisualContext } from '../core/visual-context.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { StopMotion } from '../core/work-context.js';
import type { LiveTypedVisualTurn } from './live-typed-visual.js';
import type { MailSnapshot } from '../google/mail-selection.js';
import type { LiveTypedSend } from './live-spoken-words.js';
import { hasMixedReceipt, lookupEnd, type LiveAnswerHold, type LiveContextOutcome, type LiveLifecycleEvent, type LiveTransport } from './live-webrtc.js';
import { VOICE_TOOL_ASK_JARVIS, type VoiceToolExecutor, type VoiceToolRun, type VoiceToolSettlement } from './tool-contract.js';
import { whenAborted } from './tool-policy.js';

/*
 * Typed text beside a Foundry GPT-Live call: the host side of `jarvis.voice.input_text`, offline and unwired. It is the existing
 * authenticated Voice path's typed turn (relay.ts `receiveTypedInput`, the contract in docs/ios/integration-contract.md and the
 * `@jarvis/contracts` schemas), kept frame for frame, with only the upstream hand-off replaced. It is separate from the transport
 * broker: typed frames never reach `broker.fromClient` (stop/share/hangup) or the peer data channel, and they never stop, start or
 * touch work. relay.ts is not edited; "what the relay would call" is `receive`, `lifecycle` and `closeSocket`.
 *
 * Aligned with 2941224f0 (typed Send after stalled speech) and 28fea0668 (its optional `microphoneSuspended` claim): the wire is
 * unchanged (ready, input_text, receipt), the busy reason stays a host log line, never a frame, and the only optional key is the
 * boolean `microphoneSuspended` that 28fea0668 added. See T2 and T8.
 *
 * CONFIRMED (Microsoft Learn, 2026-12; reread before building):
 *  - Live has no documented typed user turn to the live voice model. The only text-in events are `session.instructions.append`
 *    (trusted application text), `session.commentary.append` (spoken aloud, possibly paraphrased) and `session.thinking.append`
 *    (quiet context, no reply, 500 tokens, `delegation_id` null for the whole session). Their `*.appended` acks mean "accepted for
 *    injection", never "consumed" or "spoken". `response.item.create` and `response.create` are for Responses delegation only.
 *    So a typed turn has no native path, and this module never claims one. To have the answer said aloud it sends one
 *    `session.thinking.append` with `delegation_id` null carrying an owner-approved instruction (`liveTypedReplyAloud`, T12).
 *  - Nothing says an answer was heard: WebRTC audio is a media track, and there is no output-audio-done event. Four words are kept
 *    apart everywhere: SAVED (the receipt: Dan's message is persisted, nothing more), STORED (the Jarvis answer is persisted in the
 *    conversation, so Chat has it whatever Live does), INJECTED (Foundry acknowledged an append: accepted for injection, never
 *    "spoken") and HEARD (no signal exists, so it is never reported as heard: speech is `unknown` once an answer was handed on, and
 *    at most the transcript evidence of T12).
 * ASSUMED, to be decided by a real session (Tn):
 *  T1 Nothing in this worktree consumes `jarvis.voice.input_text` as a Live typed turn, so the fixture is aligned to the contract
 *     text, its schemas and the iPhone (c41045da2, 00ff77641) and Windows (04b44a9ce) wire assumptions, not to a capture.
 *  T2 The WebRTC session shows the host no speech-started or speech-stopped event, so the host cannot know that Dan is mid-sentence
 *     (`busy` is an injected port, default "not busy") and cannot cut model speech, so `interruptResponse` is advertised as false.
 *  T3 A typed turn that cancels nothing is safe beside running work, so assistant work never makes Send `busy` here. The relay
 *     refuses it only because a typed turn there starts a reply, which Live cannot do.
 *  T4 `ready` is sent again when a new media epoch is ready, and a client treats a repeat as idempotent. Between epochs there is no
 *     media, so a typed frame is `not_ready` and the draft stays with the client (the relay's own rule when the provider is down).
 *  T5 `jarvis.voice.reply.unavailable` keeps the meaning the relay gives it (relay.ts `flushReplyUnavailable`): an accepted turn that
 *     has no reply, `timeout` (the create watchdog) or `ambiguous` (the ownership guard), once per accepted message. Both clients show
 *     "Message saved. No reply received." for `timeout`; the Windows app words a Live `ambiguous` as an unconfirmed reply. This module
 *     sends it in three cases only, once, after the accepted receipt, stamped with the turn's binding, and never when the answer is
 *     stored: `timeout` for an actual no-reply timeout of the existing Jarvis turn (`outcome: 'timeout'`), `timeout` for a message
 *     saved while no call was live, which is not asked (T7), and `ambiguous` for an answer whose store was rejected (T15), where
 *     nothing says whether the reply landed in History. A failed, stopped or silent turn, an `existing` stored reply and a refused or
 *     undelivered audio handoff send no frame and are host-only outcomes in `snapshot()`.
 *     There is no new reason and no production prompt rule. In a Live call the relay must not run its own create watchdog for a typed
 *     turn (it has no Realtime response to wait for), or the clients would be told twice, or wrongly.
 *  T6 History has no `clientMessageId`, so after a reconnect the host cannot say whether an id was saved. Its dedupe memory ends with
 *     the connection (as the relay's does); the client reconciles from History and never resends blindly.
 *  T7 One append per stored answer, carrying Dan's message and that answer as quoted data, and nothing else: no typed user turn, no
 *     response request and no second append. Live starts a session without the earlier one's context (W7) and nothing is replayed into
 *     a new epoch: a turn is bound to the epoch and the grant it was accepted in, and an answer for a session that is gone is stored,
 *     reported `not_delivered` and never replayed.
 *     A reconnect of the same grant never drops a saved message: it is asked in the new call, without the old call's Windows origin,
 *     or, saved while no call is live, it is not asked and the client is told there is no reply (T5).
 *  T8 `microphoneSuspended` (boolean) is accepted on both scopes, as 28fea0668 does, and passed to `busy` as a hint. A client may
 *     send it only after a `ready` that carried `acceptsMicrophoneSuspended: true`; this module advertises that only when the host
 *     says its `busy` uses it (`acceptsMicrophoneSuspended`, default off), because Live shows no speech events (T2) and so
 *     nothing here has a stream gap to waive. A non-boolean value is `invalid`. The claim is per frame and never stored.
 *  T9 The binding is the host's, never a payload key: every frame handed to `send` carries `{jarvisSessionId, epoch, grantId}` as a
 *     second argument (a receipt: the epoch its turn was accepted in; ready: the new epoch). The epoch alone is not enough: it counts
 *     per transport, so two calls of one Jarvis session both have an epoch 1, and the grant tells them apart. A device host stamps what
 *     it receives with the binding its socket was opened under and drops what another call's binding owns (iPhone c41045da2, 55194c686).
 *  T10 The host verifies Windows context, including a press naming an already bound Mail selection. A refusal closes the socket.
 *  T11 A typed turn answered through the existing Jarvis turn is `ask_jarvis` with `typed: true` on the transport's one ask lane (W14),
 *     text only: the frame's Windows origin and Mail selection are bound by the host's `bindContext` and are never forwarded. The
 *     turn's Windows origin is the one the host verified for the call (`createLiveTypedWorkspace`).
 *  T12 A session-level `session.thinking.append` (`delegation_id: null`) that names the typed message and the finished answer and asks
 *     for it to be said aloud is assumed to make the live model say it. UNVERIFIED on a real call: OpenAI documents this "reply aloud"
 *     use of `thinking.append`, Microsoft Learn does not, and a `session.commentary.append` of the answer alone was silent in Dan's
 *     Live 1.2 calls. The text is JSON-quoted, so it cannot close its quotes and read as instruction. Nothing here runs it, but the
 *     model may delegate on reading it, and words Dan said earlier that nothing acted on would fall to that delegation: the join
 *     takes nothing said before the append and refuses a delegation with no words since (`live-spoken-words.ts`). If Live ignores or paraphrases
 *     it, the answer is in Chat either way. A paraphrase the transcript carries is stored as ordinary model speech (a second message;
 *     only a word-for-word repeat is recognised, `live-spoken-replies.ts`). The host never claims speech. What it can know is
 *     recorded from arrival order only (no clock, no timeline): each handoff transition (`onOutcome`), and, once Foundry
 *     acknowledged the append, whether model speech reached the sideband before Dan's next words or the end of the epoch
 *     (`LiveTypedSpeechEvidence`). That is evidence about the call, never "heard" and never that the speech was this answer.
 *  T13 The store (`answered.store`) writes the Jarvis answer to the conversation once per turn, under an `answerKey` derived from the saved
 *     message id of Dan's turn. This module calls it once per host instance; making the write idempotent by that key across a
 *     reconnect (a new instance sees the same clientMessageId again, T6) is the store's job. Nothing in this worktree reads a store
 *     that dedupes on it, so that is UNVERIFIED. The ask_jarvis executor does not persist an answer; the Realtime relay does.
 *  T14 Persisting Dan's message, the receipt and Stop never wait for the Jarvis turn. The turn itself runs on the transport's one ask lane
 *     (W14), so while an earlier lookup runs it is `asked`, not `running`: a typed correction is a QUEUED Jarvis turn, it does not steer
 *     or cancel work that is already running. Stop is `jarvis.live.stop`, not a typed frame and not on that lane: the broker lists the
 *     running typed lookup by its own call id and a `retained_work` stop reaches it (W14), so one typed lookup can be stopped alone, and
 *     a stop of all work stops it with everything else this grant runs (a queued one as `never_started`, never claimed as dispatched).
 *  T15 The store runs INSIDE the ask lane (W14 `hold`), after the answer and before the lane is released: a spoken follow-up queued
 *     behind a typed turn starts only after the answer is in the conversation, and sees it once. It is neither a timer nor a limit:
 *     the lane waits for the write to end, and stops waiting only when the turn's own signal aborts (the write still lands). A write
 *     that is rejected, whatever the error, is `store_failed`, reported host-side with `onError`; it releases the lane and voices
 *     nothing, and the client gets one `reply.unavailable` `ambiguous` (T5) only if the call is still the one the turn was accepted in
 *     when it settles: the socket open, the receipt sent, and the live epoch and grant the same (the host's `send` checks the grant,
 *     not the epoch). Otherwise the frame is `withheld`. The rejection says the write is unconfirmed, never that the reply is absent
 *     or that a tool effect failed, and nothing is retried or resent. A store that resolves `existing: true` found the one reply
 *     already in History: it is recorded as stored (`replySave: 'existing'`) and nothing is written, spoken or sent for it. A write
 *     still pending sends nothing. A validated Stop during that write suppresses delivery and the unavailable frame.
 *     No client frame exists for `failed`, `abandoned` or `silent`, so what the client shows then is the
 *     host's and the client's to settle. A `run` that ignores its `hold` gets the store after the lane, as before. Stop, revocation
 *     and the media path never wait for the write.
 *  T16 `persist` receives the validated, lower-cased `clientMessageId`. A host that already holds it answers `existing: true` with the
 *     owner's earlier message id: the receipt names that message and nothing runs, is stored or is spoken for it, on any socket. So
 *     is a second save that returns an owner message id this input already ran a turn for. The host is the persistence boundary, not
 *     this module and not the broker: the broker never sees a typed turn's save.
 *  T17 `joins` is an INTERNAL capability, off and unadvertised. The shared contract has no correction field (16dc06243: no Voice or
 *     Realtime consumer can steer a running turn yet, so a frame with `joins` is `invalid`), and so does this module by default: `joins`
 *     is an allowed key only when the entry sets `acceptsJoins`, which stays unset in every wiring until a real running-turn consumer
 *     accepts the exact scope and gives evidence. Nothing here is that consumer, and nothing here steers, stops or cuts running work.
 *     Only then may `persist` resolve a joined press as saved, and only with that consumer's evidence that the running work took it:
 *     `{ messageId }` is what the receipt `accepted` is built from. A store that merely saves the correction must resolve
 *     `{ refused: 'unavailable' }` (T18), which leaves the words with Dan, so a correction that was only saved is never acknowledged.
 *     The value is an optional string of 1 to 19 digits, the stored message id of the earlier press, set only by Dan's own action;
 *     nothing here infers, fills in or redirects it, and a malformed one is `invalid` (or closes the socket while that id's save is
 *     pending). A retry of a known id is the same press unless its text differs or it names a join the first send did not carry
 *     (`conflict`, or a close while pending); one that names no join asserts nothing. A retry never saves or runs again. A joined press
 *     has already reached its named lookup. Only that lookup owns the answer. Never run or speak the correction separately,
 *     or mark it undispatched. Without the capability, ordinary typed messages remain independent turns (T14).
 *  T18 `persist` may refuse (`{ refused }`) a turn it did not store: a conflicting id, a correction the store will not join (an
 *     answered, unknown or foreign press), or storage that cannot take it. The receipt is `rejected` (`conflict` or `unavailable`), the
 *     id is forgotten so the same id without `joins` is an ordinary press, the call stays open and nothing runs. This is the relay's
 *     own `pressFailed`. A `persist` that rejects is still an unknown outcome and closes the socket (1011).
 *  T19 `onUndispatched` names a press ONLY when this input was its first writer (`persist` returned a new message) and no Jarvis turn
 *     was dispatched for it or ever will be. `run` calls `onDispatched` before anything reaches Jarvis (and, for a typed stop
 *     that was all Dan asked, when that stop is sent to his PC), and the host calls
 *     `closeSocket` (hangup, End, revoke, lost socket) only after the call's authority is gone. So it is named when the save finished
 *     after the socket closed, when the socket closed while the turn still waited to be dispatched, or when `run` settled it
 *     `abandoned` without dispatching it (replaced or ended call, Dan's Stop, no longer current). It is called at most once per
 *     message, synchronously, and never awaited. Never for: a message the host already held, a save that was refused or rejected
 *     (unknown), or a turn that was dispatched, answered, timed out or failed. A reconnect on a valid grant and a replaced epoch
 *     leave the socket open: a turn accepted for the replaced epoch is named when `run` settles it `abandoned`.
 *  T20 The text hash alone does not identify a press (the relay at 16dc06243). A retry of a known id that names another Windows origin or
 *     Mail selection than the first send (`mailSelection: null` against a stored selection, or a malformed one, included) is a
 *     `conflict`, or a close while that id's save is pending; a retry that names neither asserts nothing and is the same press. The
 *     pieces are compared as sent (object keys sorted), never rebound, rewritten or forwarded again. Only the first send is bound.
 *  T21 A frame may name the picture of the running camera or screen share that Dan saw at Send (`visual`, live-typed-visual.ts), only when
 *     the host can read it (`answered.visual`), which is what `ready.acceptsVisualFrame` advertises; otherwise the key is `invalid`.
 *     `visual.turnId` is that frame's `clientMessageId`. It is part of the press (saved with it, and a retry naming another picture is a
 *     `conflict` as in T20) and is read once, as soon as the message is saved, for that message's one Jarvis turn. A picture that cannot
 *     be used reaches the turn as unavailable; the answer, receipt and speech are otherwise unchanged. A frame without `visual` carries
 *     no picture claim at all.
 * Every bound is a PROPOSAL (`PROPOSED_LIVE_TYPED_BOUNDS`): proposed and not confirmed by the owner, yet it IS what a typed Send uses
 * (`maxAppendBytes` and `maxTurns` below) unless a host passes `answered.bounds`; `index.ts` passes none.
 *
 * Two modes. Without `answered` this module is `unsupported` (its own default; the trial host passes `answered` unless told
 * otherwise): no `ready` frame, so a client has no Send, and a frame that
 * arrives anyway is `rejected unavailable` with nothing saved, nothing sent upstream, the id still unused and the draft kept.
 * With `answered` an explicit Send is one saved turn, one existing Jarvis turn and one answer:
 *  1. validate and de-duplicate by id and text (a duplicate never saves, asks or stores twice). The live epoch and the bound grant
 *     are captured here, and a Send with no live session or grant is `not_ready`;
 *  2. save it (`persist`), then send `accepted` with the id of the saved message: persisted, nothing more. The receipt can follow
 *     the first reply events, as the relay's does. Nothing here says Live used it or will answer it. A save the host already held
 *     (`existing`) is acknowledged the same way and ends here (T16);
 *  3. run the existing Jarvis turn ONCE (`run`). Its progress is `reply`: asked (handed to the ask lane, maybe waiting behind a
 *     lookup), running (dispatched), then stored, silent, abandoned, failed or no_reply (a real timeout);
 *  4. STORE the answer text (`store`) before anything is voiced, inside the ask lane so a queued follow-up sees it (T15). A store
 *     that is rejected voices nothing (Dan would hear an answer Chat does not have) and tells the client once, `ambiguous` (T5); one
 *     that resolves `existing` found the reply already in History, and nothing more happens for it;
 *  5. only then ask the SAME live session to say it (`speak`, T12), and only if that session is still live or degraded
 *     (`epoch()`), is still the epoch the turn was accepted in and is still under the grant it was accepted in. Otherwise it is
 *     `not_delivered` with the reason, and it is never replayed. A text is never cut or split: when both do not fit
 *     `maxAppendBytes`, the caller's sentence is left out whole, and an answer that still does not fit is `too_long`.
 *     `handoff` is what happened to the append: queued, sent, acknowledged (accepted for injection), refused (Foundry's error), or
 *     not_delivered (confirmed not written). `speech` is `unknown` once an append may have reached Live; after an acknowledgement it
 *     may become the transcript evidence of T12, and nothing here ever reports it heard.
 * No second Realtime conversation and no automatic retry. Dan's spoken follow-up reaches delegated work through
 * the saved conversation, not through this hand-off, so that holds even when Live ignores what was injected.
 */

export const PROPOSED_LIVE_TYPED_BOUNDS = {
  /**
   * UTF-8 bytes of the whole append (instruction, message and answer): about 500 tokens, Learn's cap for one append, at roughly
   * 3 bytes per token. Bytes, not characters, so text outside Latin script is not allowed three times the tokens.
   */
  maxAppendBytes: 1500,
  /** The relay's `MAX_TRANSCRIPTS_PER_SESSION`. */
  maxTurns: 1000,
} as const;

/**
 * The one append that asks Live to say a finished answer aloud (T12). The sentence is the owner-approved instruction. Both texts are
 * JSON-quoted, so neither can close its quotes and read as part of the instruction. With no `message`, the caller's sentence is left
 * out whole, so a long typed message does not keep a short answer from being said.
 */
export const liveTypedReplyAloud = (message: string | undefined, answer: string): string =>
  `${message === undefined ? '' : `The caller typed ${JSON.stringify(message)}. `}Jarvis answered ${JSON.stringify(answer)}. Say that answer aloud now.`;

export type LiveTypedBounds = { -readonly [K in keyof typeof PROPOSED_LIVE_TYPED_BOUNDS]: number };

export type LiveTypedScope = 'windows' | 'iphone';
export type LiveTypedRejection = 'invalid' | 'not_ready' | 'busy' | 'unavailable' | 'conflict';

/** The only context a frame may carry (iPhone: `visual` alone). The host interprets it; this module only passes it on. */
export interface LiveTypedContext {
  readonly windowsOrigin?: Readonly<Record<string, unknown>>;
  readonly windowsTabGrant?: string;
  readonly mailSelection?: unknown;
  /** Validated here and only present when the host reads pictures (T21). */
  readonly visual?: VoiceInputVisual;
}

export interface LiveTypedTurn {
  /**
   * The client's id for this message, as validated and lower-cased by this module: the same on every socket and every attempt. A host
   * that already saved it returns the owner's saved message and `existing: true` (see `persist`), so it never saves a second one.
   */
  readonly clientMessageId: string;
  readonly text: string;
  readonly context: LiveTypedContext;
  readonly jarvisSessionId: string;
  /** The media epoch when it was accepted: what the typed turn was scoped to, not a reason to drop its receipt. */
  readonly epoch: number | undefined;
  /**
   * The stored message id of the earlier press this one corrects, exactly as Dan's client named it (T17): present only on an explicit
   * correction, and only when the host declared `acceptsJoins`, which waits for a real running-turn consumer. The host passes it on
   * unchanged and never infers it. A `persist` that cannot show that consumer took it resolves `{ refused: 'unavailable' }`.
   */
  readonly joins?: string;
}

/** What `persist` resolves to: the saved message, or a refusal that stored nothing (T18). */
export type LiveTypedSave =
  | { readonly messageId: string; readonly existing?: true }
  | { readonly refused: 'conflict' | 'unavailable' };

/**
 * One press this input was the first writer of that no Jarvis turn was dispatched for, or ever will be (T19). The binding is the one
 * the press was accepted under, whatever the host's current call is. Evidence for the store's mark only: no retry, no dispatch.
 */
export interface LiveTypedUndispatched {
  readonly clientMessageId: string;
  /** Dan's saved message: the one the store may mark undispatched. */
  readonly messageId: string;
  /** Present for a correction: the root press it joined. The mark belongs to this message's own receipt, not to the root's. */
  readonly joins?: string;
  readonly jarvisSessionId: string;
  readonly epoch: number;
  readonly grantId: string;
}

export interface LiveTypedSavedTurn {
  readonly clientMessageId: string;
  readonly messageId: string;
  readonly text: string;
}

/**
 * Where the Jarvis turn for one saved message is, apart from whether Live was told. `asked`: handed to the transport's ask lane and not
 * yet dispatched, so it may be waiting behind a running lookup. `running`: dispatched. `stored`: the answer text is in the conversation
 * (`replyMessageId`). `store_failed`: there was an answer and its write was rejected, so nothing was voiced and nothing says whether it is in
 * History; the client is told once, while the call is the same, with `reply.unavailable` `ambiguous` (T15). `no_reply`: a real timeout of
 * the turn, with nothing to store. `silent`: a visual answer or nothing to say. `abandoned`: stopped, superseded or not current.
 * `failed`: it threw or reported failure. Nothing here is retried.
 */
export type LiveTypedReplyState = 'none' | 'asked' | 'running' | 'stored' | 'store_failed' | 'no_reply' | 'silent' | 'abandoned' | 'failed';

/**
 * What happened to the reply-aloud append of a STORED answer. `queued`: the sideband is down and the frame waits for it. `sent`: written to
 * the sideband (or flushed after a recovery); Foundry has not answered, so whether it arrived is unknown. `acknowledged`: Foundry
 * accepted it for injection. `refused`: Foundry's error. `not_delivered`: confirmed not written, see `why`. None of them is "spoken".
 */
export type LiveTypedHandoffState = 'none' | 'queued' | 'sent' | 'acknowledged' | 'refused' | 'not_delivered';
export type LiveTypedNotDelivered = 'not_live' | 'session_changed' | 'grant_changed' | 'too_long' | 'unavailable' | 'session_ended';

/**
 * What the provider's own transcript showed after Foundry accepted a reply-aloud append, in arrival order and with no clock (T12).
 * `model_speech_seen`: a model transcript fragment arrived before Dan's next words; it does not say the model said THIS answer, and
 * nothing says Dan heard it. `no_model_speech_seen`: Dan spoke first, or the epoch ended, with no model speech after the
 * acknowledgement, in a call whose model speech does reach the sideband. `unobservable`: the same end, but this call never showed any
 * model speech, so silence proves nothing. Never "heard".
 */
export type LiveTypedSpeechEvidence = 'model_speech_seen' | 'no_model_speech_seen' | 'unobservable';
export type LiveTypedSpeechEnd = 'dan_spoke_first' | 'session_ended';

/**
 * What the host may record, with no text: one transition of a stored answer's reply-aloud append (`handoff`), and, once, the evidence of
 * the provider's transcript for it (`speech`). Observational only: nothing is retried or changed because of it.
 */
export type LiveTypedOutcome =
  | {
    readonly kind: 'handoff';
    readonly epoch: number;
    readonly state: Exclude<LiveTypedHandoffState, 'none'>;
    readonly why?: LiveTypedNotDelivered;
    /** Foundry's own error code for a refusal. */
    readonly code?: string;
  }
  | { readonly kind: 'speech'; readonly epoch: number; readonly evidence: LiveTypedSpeechEvidence; readonly why?: LiveTypedSpeechEnd };

/** The host's own scoping of a frame: never a payload key (T9). */
export interface LiveTypedBinding {
  readonly jarvisSessionId: string;
  readonly epoch: number | undefined;
  /** The grant of the call that owns `epoch`. Undefined when no call is bound. */
  readonly grantId: string | undefined;
}

export interface LiveTypedTurnView {
  readonly clientMessageId: string;
  readonly state: 'saving' | 'saved' | 'failed';
  readonly messageId?: string;
  /** `existing`: the host already held this `clientMessageId`, so this turn was acknowledged and nothing was run for it. Only when `saved`. */
  readonly save?: 'new' | 'existing';
  /** withheld: it was saved after the socket closed or the session ended, so no receipt could be sent. */
  readonly receipt: 'pending' | 'sent' | 'withheld';
  readonly epoch: number | undefined;
  readonly grantId: string | undefined;
  readonly reply: LiveTypedReplyState;
  /** The message id of the stored answer. */
  readonly replyMessageId?: string;
  /** `existing`: the reply was already in History before this run (the host's store said so), so nothing was written and nothing is spoken. Only when `stored`. */
  readonly replySave?: 'new' | 'existing';
  readonly handoff: LiveTypedHandoffState;
  readonly why?: LiveTypedNotDelivered;
  /**
   * `unknown` once an append may have reached Live: no provider signal says it was spoken, and none says it was heard. Once Foundry
   * accepted it, the provider's transcript may add evidence (`LiveTypedSpeechEvidence`), still never "heard".
   */
  readonly speech: 'none' | 'unknown' | LiveTypedSpeechEvidence;
  /** What ended the observation of silence; absent for `model_speech_seen`. */
  readonly speechWhy?: LiveTypedSpeechEnd;
  /**
   * The `reply.unavailable` frame: only for a real no-reply timeout (`reply` `no_reply`) or for an answer whose store was rejected
   * (`reply` `store_failed`), and never when `reply` is `stored`. `withheld`: its call, socket or receipt was gone when it was due.
   */
  readonly noReplyFrame: 'none' | 'sent' | 'withheld';
  /** The reason the frame carried; present only when `noReplyFrame` is `sent`. */
  readonly noReplyReason?: 'timeout' | 'ambiguous';
}

export interface LiveTypedSnapshot {
  readonly mode: 'unsupported' | 'answered';
  readonly readySent: number;
  readonly turns: readonly LiveTypedTurnView[];
  /** Turns saved with no receipt sent because the socket was gone: their client must read History (T6). */
  readonly unreceipted: number;
}

/** What the existing Jarvis turn is asked: the saved typed message, once. */
export interface LiveTypedAnswerRequest {
  readonly clientMessageId: string;
  readonly messageId: string;
  readonly text: string;
  readonly jarvisSessionId: string;
  readonly epoch: number;
  readonly grantId: string;
  /** Present when the message named a picture (T21): the description, or that it is unavailable. */
  readonly resolveVisual?: () => Promise<VisualContext>;
  /** Asked at the handoff to the Jarvis turn: a description whose share ended since, or that is withheld, is unavailable. */
  readonly confirmVisual?: (context: VisualContext, withheld?: boolean) => VisualContext;
}

/**
 * text: something to say aloud. timeout: the turn ran out of time, so there is no answer (a canned failure copy is not one).
 * silent: a visual answer or nothing to say. abandoned: stopped, superseded or not current. failed: the turn did not succeed.
 */
export type LiveTypedAnswer =
  | { readonly status: 'text'; readonly text: string; readonly itemizedBooking?: true }
  | { readonly status: 'timeout' | 'silent' | 'abandoned' | 'failed' };

/** Stores one answer's text and hands it to the live session. Never rejects: a failed store is recorded on the turn (`store_failed`). */
export type LiveTypedAnswerHold = (text: string, itemizedBooking?: true, stopped?: () => boolean) => Promise<void>;

/** The Jarvis answer to write to the conversation. `answerKey` is the same for the same turn on every attempt (T13). */
export interface LiveTypedStoredReply {
  readonly itemizedBooking?: true;
  /** A validated Stop may withdraw a retry while the first write is pending. */
  readonly stopped?: () => boolean;
  readonly answerKey: string;
  readonly clientMessageId: string;
  /** The saved message of Dan's that this answers. */
  readonly messageId: string;
  /** Present when that message is a correction (T17): a joined press has no typed answer of its own, so the host stores this reply as an ordinary message. */
  readonly joins?: string;
  readonly text: string;
  readonly jarvisSessionId: string;
  readonly epoch: number;
  readonly grantId: string;
}

/**
 * What the host's store resolves once the answer is in the conversation: the message id of the one stored reply. `existing: true`: that
 * reply was already in History for this same owner, session and press before this run, so this run's answer was not written and is
 * never spoken. It is stored, not delivered, and not a failure. A rejection, whatever its name or text, means the write is unconfirmed.
 */
export interface LiveTypedStoreResult {
  readonly messageId: string;
  readonly existing?: true;
}

interface LiveTypedLiveSide {
  /** The live media epoch, only while its phase is live or degraded; undefined for none, connecting, ended or revoked. */
  readonly epoch: () => number | undefined;
  /** The grant of the call that owns `epoch()`. */
  readonly grantId: () => string | undefined;
  readonly newEventId: () => string;
  readonly bounds?: Partial<LiveTypedBounds>;
}

export interface LiveTypedInputOptions {
  readonly scope: LiveTypedScope;
  readonly jarvisSessionId: string;
  /**
   * Saves one turn to the host's conversation; the id it returns is the receipt's `messageId`. A rejection closes the socket (1011).
   * `existing: true` says the host already holds this `clientMessageId` (saved on an earlier socket or attempt): the receipt then names
   * the owner's earlier message and nothing is asked, stored or spoken for it here, so a repeated save can never run the Jarvis turn
   * (or any tool) again. Without it the turn is new. A second turn that returns a message id this input already ran is treated as
   * existing too.
   *
   * A host that stores nothing and wants the call kept resolves `{ refused }` instead of rejecting (T18): the receipt is `rejected` with
   * that reason, the id is freed and nothing runs. A rejection still closes the socket, because what the host holds is then unknown.
   */
  readonly persist: (turn: LiveTypedTurn) => Promise<LiveTypedSave>;
  /** One frame to the client on its authenticated Voice socket, with the host's binding for it (T9). */
  readonly send: (frame: Readonly<Record<string, unknown>>, binding: LiveTypedBinding) => void;
  readonly close: (code: 1008 | 1011, reason: string) => void;
  /** False on an iPhone call that is on CarPlay or has a Windows origin bound: neither takes typed text. */
  readonly surface?: () => boolean;
  /**
   * Dan's microphone is open (T2) or an earlier turn still awaits its answer. Default: not busy. `captureSuspended` is the frame's own
   * `microphoneSuspended` claim, false when absent (T8).
   */
  readonly busy?: (hint: { readonly captureSuspended: boolean }) => boolean;
  /** Whether this host's `busy` uses the `microphoneSuspended` claim. Only then does `ready` carry `acceptsMicrophoneSuspended: true`. Default off. */
  readonly acceptsMicrophoneSuspended?: boolean;
  /**
   * Whether this host has a real running-turn consumer that accepts a correction for the exact scope it names, with evidence (T17).
   * Only then is `joins` an allowed key; otherwise a frame that carries it is `invalid` and nothing is saved. Default off, and no
   * wiring sets it yet. Nothing is advertised on the wire. With it on, `persist` resolves a joined press with `{ messageId }` only
   * when that consumer took it, and `{ refused: 'unavailable' }` when it was at most saved.
   */
  readonly acceptsJoins?: boolean;
  /** A new typed message was taken for the call of this epoch. The returned handle is told what became of it. */
  readonly onSent?: (epoch: number) => LiveTypedSend | undefined;
  /**
   * Called once for a press this input was the first writer of that no Jarvis turn was dispatched for, or ever will be (T19). The host
   * may record that on the stored press; it is evidence, not a retry or a dispatch, and is never awaited. A throw or a rejection goes
   * to `onError`.
   */
  readonly onUndispatched?: (press: LiveTypedUndispatched) => void | Promise<void>;
  /** Validates and binds `windowsOrigin`, `windowsTabGrant` and `mailSelection` for a turn that will be saved. A string closes the socket (1008). */
  readonly bindContext?: (context: LiveTypedContext) => string | undefined;
  /** Mode `answered`: the typed text becomes one Jarvis turn, whose answer is stored and then spoken into the same live session. */
  readonly answered?: LiveTypedLiveSide & {
    /**
     * The existing Jarvis turn for one saved message (`createLiveTypedAnswer` over `broker.askJarvis`). Called once per saved turn;
     * `onDispatched` is called when the turn leaves the ask lane and starts, before anything reaches Jarvis (T19). `hold` stores the
     * answer (T13) and hands it to the live session: a `run` that has an answer calls it INSIDE the ask lane, before the lane is
     * released (T15). One that never calls it still gets the answer stored, after the lane.
     */
    readonly run: (request: LiveTypedAnswerRequest, onDispatched: () => void, hold: LiveTypedAnswerHold) => Promise<LiveTypedAnswer>;
    /**
     * Writes the answer to the conversation (T13). A rejection means it is not confirmed stored, and then it is not voiced either, and
     * the call's client is told once that no reply can be confirmed (`ambiguous`, T15). `{ existing: true }` is the one stored reply
     * already in History: recorded as stored, with nothing voiced and no frame.
     */
    readonly store: (reply: LiveTypedStoredReply) => Promise<LiveTypedStoreResult>;
    /** `broker.appendContext` with `liveTypedReplyAloud`: it asks Live to say the answer (T12). Never "heard". */
    readonly speak: (content: string, eventId: string, itemizedBooking?: true) => LiveContextOutcome;
    /** Reads the picture a message named (T21). Never rejects. Only with it does `ready` carry `acceptsVisualFrame` and `visual` pass. */
    readonly visual?: (turn: LiveTypedVisualTurn) => Promise<VisualContext>;
    /** The last look at what `visual` resolved, at the handoff to the Jarvis turn. */
    readonly confirmVisual?: (context: VisualContext, withheld?: boolean) => VisualContext;
  };
  /** Each transition of a stored answer's reply-aloud append and the provider-transcript evidence for it (T12). Never awaited; a throw goes to `onError`. */
  readonly onOutcome?: (outcome: LiveTypedOutcome) => void;
  readonly onError?: (error: unknown) => void;
}

export interface LiveTypedInput {
  /** One `jarvis.voice.input_text` frame from the authenticated Voice socket. Always answered with a receipt or a close, except a duplicate of a turn still being saved. */
  receive(frame: Readonly<Record<string, unknown>>): void;
  /** The broker's lifecycle: a ready epoch says `ready` again; Foundry's answers to a reply-aloud append, a recovery and an end are recorded. */
  lifecycle(event: LiveLifecycleEvent): void;
  /**
   * Every sideband event of the live session, in arrival order, read only for its transcript fragments: model speech and Dan's words.
   * The one thing it can add is `LiveTypedSpeechEvidence` for an append Foundry acknowledged. Never throws on an event it does not read.
   */
  providerEvent(event: Readonly<Record<string, unknown>>): void;
  /**
   * The Voice socket closed: no further frame is sent. Saves still in flight finish without a receipt. Call it only once the call's
   * authority is gone, so that no turn still waiting can be dispatched: such a turn is named undispatched here (T19).
   */
  closeSocket(): void;
  savedTurns(): readonly LiveTypedSavedTurn[];
  snapshot(): LiveTypedSnapshot;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// The stored message id of the press being corrected: the relay's own rule for `joins`, digits only and no leading zero.
const JOINS_PATTERN = /^[1-9]\d{0,18}$/u;
// One context piece as sent, object keys sorted, so the same piece compares equal however its keys were ordered (T20).
const piece = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner);
// A retry naming another Windows origin, Mail selection or picture than the first send is not that press (T20, T21); one naming
// none is.
const retryChangesContext = (
  frame: Readonly<Record<string, unknown>>,
  known: { readonly origin?: string; readonly mail?: string; readonly picture?: VoiceInputVisual },
): boolean => {
  if (frame.visual !== undefined && piece(frame.visual) !== piece(known.picture)) return true;
  if (frame.windowsOrigin !== undefined && piece(frame.windowsOrigin) !== known.origin) return true;
  if (frame.mailSelection === null) return known.mail !== undefined;
  return frame.mailSelection !== undefined && piece(frame.mailSelection) !== known.mail;
};
const KEYS: Readonly<Record<LiveTypedScope, ReadonlySet<string>>> = {
  windows: new Set(['type', 'clientMessageId', 'text', 'microphoneSuspended', 'windowsOrigin', 'windowsTabGrant', 'mailSelection']),
  // The iPhone has no Windows origin, tab grant or Mail selection to bind, so any of them is an invalid frame.
  iphone: new Set(['type', 'clientMessageId', 'text', 'microphoneSuspended']),
};

interface Turn {
  readonly clientMessageId: string;
  readonly rawId: string;
  readonly hash: string;
  readonly text: string;
  /** The press this one corrects, as first sent (T17). A retry that names a different one is a conflict; one that names none is the same press. */
  readonly joins?: string;
  /** The Windows origin and Mail selection the first send named, canonical: a retry that names another is a conflict (T20). */
  readonly origin?: string;
  readonly mail?: string;
  /** The picture the first send named (T21). */
  readonly picture?: VoiceInputVisual;
  /** The live epoch and grant the turn was accepted under: a Send with neither is `not_ready`, so a turn always has both. */
  readonly epoch: number;
  readonly grantId: string;
  state: 'saving' | 'saved' | 'failed';
  messageId?: string;
  save?: 'new' | 'existing';
  /** Set once the answer's write has started, whether the ask lane's hold or the fallback after it began it (T15). */
  storing?: true;
  receipt: 'pending' | 'sent' | 'withheld';
  reply: LiveTypedReplyState;
  replyMessageId?: string;
  replySave?: 'new' | 'existing';
  handoff: LiveTypedHandoffState;
  why?: LiveTypedNotDelivered;
  speech?: LiveTypedSpeechEvidence;
  speechWhy?: LiveTypedSpeechEnd;
  noReplyFrame: 'none' | 'sent' | 'withheld';
  noReplyReason?: 'timeout' | 'ambiguous';
  eventId?: string;
  sent?: LiveTypedSend | undefined;
}

export function createLiveTypedInput(options: LiveTypedInputOptions): LiveTypedInput {
  const answered = options.answered;
  const bounds: LiveTypedBounds = { ...PROPOSED_LIVE_TYPED_BOUNDS, ...answered?.bounds };
  const turns = new Map<string, Turn>();
  const byEvent = new Map<string, Turn>();
  // The owner message ids a Jarvis turn has been started for: a second save that returns one of them never starts another.
  const ran = new Set<string>();
  // The owner message ids already named as never dispatched (T19): a second save that returns one never names it again.
  const unrun = new Set<string>();
  // `joins` is allowed only when the host's store takes it (T17).
  const allowedKeys = new Set(KEYS[options.scope]);
  if (options.acceptsJoins === true) allowedKeys.add('joins');
  if (answered?.visual) allowedKeys.add('visual');
  let socketOpen = true;
  let readySent = 0;
  let unreceipted = 0;
  // The newest epoch and grant a `ready` named: a refusal with no live epoch is still scoped to the call it belongs to.
  let lastEpoch: number | undefined;
  let lastGrant: string | undefined;

  const send = (frame: Record<string, unknown>, epoch: number | undefined, grantId: string | undefined) => {
    if (!socketOpen) return;
    try {
      options.send(frame, { jarvisSessionId: options.jarvisSessionId, epoch, grantId });
    } catch (error) {
      options.onError?.(error);
    }
  };

  const reject = (rawId: string, reason: LiveTypedRejection) =>
    send(
      { type: 'jarvis.voice.input_text.receipt', clientMessageId: rawId, status: 'rejected', reason },
      answered?.epoch() ?? lastEpoch,
      answered?.grantId() ?? lastGrant,
    );

  const closeSession = (code: 1008 | 1011, reason: string) => {
    if (!socketOpen) return;
    socketOpen = false;
    options.close(code, reason);
  };

  const emit = (outcome: LiveTypedOutcome) => {
    try {
      options.onOutcome?.(outcome);
    } catch (error) {
      options.onError?.(error);
    }
  };

  const handoff = (turn: Turn, state: Exclude<LiveTypedHandoffState, 'none'>, detail: { readonly why?: LiveTypedNotDelivered; readonly code?: string } = {}) => {
    turn.handoff = state;
    if (detail.why) turn.why = detail.why;
    emit({ kind: 'handoff', epoch: turn.epoch, state, ...detail });
  };

  const notDelivered = (turn: Turn, why: LiveTypedNotDelivered) => handoff(turn, 'not_delivered', { why });

  // Called where a turn ends: one that was handed to Live has said so in `handoff`.
  const settle = (turn: Turn) => {
    if (turn.handoff === 'none' || turn.handoff === 'not_delivered') turn.sent?.unanswered();
  };

  // The epochs whose sideband has shown model speech at all: without it, no model speech after an append proves nothing (T12).
  const modelSpoke = new Set<number>();

  // The one evidence a turn gets, once: from the provider's transcript after Foundry accepted the append, never a clock.
  const observed = (turn: Turn, evidence: LiveTypedSpeechEvidence, why?: LiveTypedSpeechEnd) => {
    turn.speech = evidence;
    if (why) turn.speechWhy = why;
    emit({ kind: 'speech', epoch: turn.epoch, evidence, ...(why ? { why } : {}) });
  };
  const silentEnd = (turn: Turn, why: LiveTypedSpeechEnd) =>
    observed(turn, modelSpoke.has(turn.epoch) ? 'no_model_speech_seen' : 'unobservable', why);

  // Hands one STORED answer to the live session it was asked in, once, and only to that session: live or degraded, the epoch and the
  // grant the turn was accepted under. Whatever the outcome, it is not retried and not replayed: the answer is in the conversation.
  const deliver = (turn: Turn, text: string, itemizedBooking?: true) => {
    if (!answered) return;
    const epoch = answered.epoch();
    if (epoch === undefined) return notDelivered(turn, 'not_live');
    if (answered.grantId() !== turn.grantId) return notDelivered(turn, 'grant_changed');
    if (epoch !== turn.epoch) return notDelivered(turn, 'session_changed');
    const content = [turn.text, undefined].map(message => liveTypedReplyAloud(message, text))
      .find(candidate => Buffer.byteLength(candidate, 'utf8') <= bounds.maxAppendBytes);
    if (content === undefined) return notDelivered(turn, 'too_long');
    const eventId = answered.newEventId();
    let outcome: LiveContextOutcome;
    try {
      // The next speech could answer a newer spoken question. Keep the stored result,
      // but never let a silent typed append take that question's reply.
      const readback = itemizedBooking && !turn.sent?.hasLaterSpeech?.();
      outcome = readback ? answered.speak(content, eventId, true) : answered.speak(content, eventId);
    } catch (error) {
      options.onError?.(error);
      return notDelivered(turn, 'unavailable');
    }
    if (outcome !== 'sent' && outcome !== 'queued') return notDelivered(turn, 'unavailable');
    turn.eventId = eventId;
    byEvent.set(eventId, turn);
    handoff(turn, outcome);
  };

  // The one frame a Live typed turn can owe for "no reply" (T5): after the accepted receipt, on an open socket. A turn reaches it once: a
  // timeout has no answer to store, and a turn stores its answer once. `timeout` is a real timeout of the Jarvis turn. `ambiguous` is an
  // answer whose write was rejected: it says no reply can be confirmed, not that the row is absent or that anything failed. A frame that
  // cannot go (the socket gone, no receipt yet) is withheld, never sent late.
  const unavailable = (turn: Turn, reason: 'timeout' | 'ambiguous') => {
    if (!socketOpen || turn.receipt !== 'sent') {
      turn.noReplyFrame = 'withheld';
      return;
    }
    turn.noReplyFrame = 'sent';
    turn.noReplyReason = reason;
    send({ type: 'jarvis.voice.reply.unavailable', messageId: turn.messageId, reason }, turn.epoch, turn.grantId);
  };

  // The host's `send` checks the grant and not the epoch, so the call the turn was accepted in is checked here, against the live one.
  const sameCall = (turn: Turn): boolean => !!answered && answered.epoch() === turn.epoch && answered.grantId() === turn.grantId;

  // The answer goes into the conversation before it is voiced, so Chat has whatever Dan hears, and a failed store voices nothing. It
  // never rejects: a failure is recorded on the turn, so it can sit inside the ask lane as the lane's hold without breaking it (T15).
  const store = async (turn: Turn, text: string, itemizedBooking?: true, stopped?: () => boolean): Promise<void> => {
    if (!answered || turn.storing) return;
    turn.storing = true;
    let pending: Promise<LiveTypedStoreResult>;
    try {
      pending = answered.store({
        ...(itemizedBooking ? { itemizedBooking, ...(stopped ? { stopped } : {}) } : {}),
        answerKey: `typed-answer:${turn.messageId as string}`,
        clientMessageId: turn.clientMessageId,
        messageId: turn.messageId as string,
        ...(turn.joins !== undefined ? { joins: turn.joins } : {}),
        text,
        jarvisSessionId: options.jarvisSessionId,
        epoch: turn.epoch,
        grantId: turn.grantId,
      });
    } catch (error) {
      pending = Promise.reject(error);
    }
    await pending.then(
      result => {
        turn.reply = 'stored';
        turn.replyMessageId = result.messageId;
        // The one reply this press already has: it is in History, so it is neither written nor spoken again, and it is not a failure.
        turn.replySave = result.existing === true ? 'existing' : 'new';
        if (result.existing !== true && !stopped?.()) deliver(turn, text, itemizedBooking);
      },
      (error: unknown) => {
        turn.reply = 'store_failed';
        // Only the call the turn was accepted in is told. Whatever the cause, the write is unconfirmed, so nothing is said about it.
        if (!stopped?.() && sameCall(turn)) unavailable(turn, 'ambiguous');
        else turn.noReplyFrame = 'withheld';
        options.onError?.(error);
      },
    ).catch((error: unknown) => options.onError?.(error));
    settle(turn);
  };

  // The existing Jarvis turn for one saved message, started once: `persisted` runs once per accepted id, and a duplicate Send meets the
  // known-id check in `receive` before it gets here. The answer is stored by the `hold` the turn is given, inside the ask lane.
  const answer = (turn: Turn) => {
    if (!answered) return;
    turn.reply = 'asked';
    ran.add(turn.messageId as string);
    let pending: Promise<LiveTypedAnswer>;
    try {
      // The frame is short-lived and the ask lane may be busy, so it is read now, once, for this message only (T21).
      const picture = turn.picture && answered.visual?.({
        visual: turn.picture,
        messageId: turn.messageId as string,
        text: turn.text,
        epoch: turn.epoch,
        grantId: turn.grantId,
      });
      pending = answered.run({
        clientMessageId: turn.clientMessageId,
        messageId: turn.messageId as string,
        text: turn.text,
        jarvisSessionId: options.jarvisSessionId,
        epoch: turn.epoch,
        grantId: turn.grantId,
        ...(picture ? { resolveVisual: () => picture, ...(answered.confirmVisual ? { confirmVisual: answered.confirmVisual } : {}) } : {}),
      }, () => {
        if (turn.reply === 'asked') turn.reply = 'running';
      }, (text, itemized, stopped) => store(turn, text, itemized, stopped));
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      result => {
        // Still `asked` means it was never dispatched, and a turn that ends like this never will be (T19).
        if (result.status === 'abandoned' && turn.reply === 'asked') reportUndispatched(turn, turn.messageId as string);
        // A `run` that did not call the hold still gets its answer stored, here and after the lane.
        if (result.status === 'text' && result.text.trim()) return turn.storing ? undefined : store(turn, result.text, result.itemizedBooking);
        // A write already started settles the turn when it ends.
        if (!turn.storing) settle(turn);
        if (result.status === 'timeout') {
          turn.reply = 'no_reply';
          return unavailable(turn, 'timeout');
        }
        turn.reply = result.status === 'text' ? 'silent' : result.status;
      },
      (error: unknown) => {
        if (turn.reply === 'asked') reportUndispatched(turn, turn.messageId as string);
        turn.reply = 'failed';
        if (!turn.storing) settle(turn);
        options.onError?.(error);
      },
    );
  };

  const saved = (): Turn[] => [...turns.values()].filter(turn => turn.state === 'saved');

  // Names a press no Jarvis turn was dispatched for, or ever will be (T19). Synchronous and never awaited: the host's callback cannot
  // delay the caller, and a failure of it is reported and changes nothing here.
  const reportUndispatched = (turn: Turn, messageId: string) => {
    if (!options.onUndispatched || unrun.has(messageId)) return;
    unrun.add(messageId);
    try {
      void Promise.resolve(options.onUndispatched({
        clientMessageId: turn.clientMessageId,
        messageId,
        ...(turn.joins !== undefined ? { joins: turn.joins } : {}),
        jarvisSessionId: options.jarvisSessionId,
        epoch: turn.epoch,
        grantId: turn.grantId,
      })).catch((error: unknown) => options.onError?.(error));
    } catch (error) {
      options.onError?.(error);
    }
  };

  // The host's store took nothing (T18): the receipt is the refusal, stamped with the call the turn was accepted in, and the id is
  // forgotten, so the same id without a join is an ordinary press. Nothing is asked, stored, spoken or named undispatched.
  const refused = (turn: Turn, reason: 'conflict' | 'unavailable') => {
    turns.delete(turn.clientMessageId);
    settle(turn);
    send({ type: 'jarvis.voice.input_text.receipt', clientMessageId: turn.rawId, status: 'rejected', reason }, turn.epoch, turn.grantId);
  };

  const persisted = (turn: Turn, messageId: string, owned: boolean) => {
    turn.state = 'saved';
    turn.messageId = messageId;
    // A save the host already held, or an owner message this input has already run a turn for, is acknowledged and never run again.
    const existing = owned || ran.has(messageId);
    turn.save = existing ? 'existing' : 'new';
    if (existing) turn.sent?.replayed();
    // T17: only a consumer that already took the correction can resolve this join. Its root owns the answer.
    // Claim the message before reporting acceptance, including when the socket closed while it was being taken.
    if (!existing && turn.joins !== undefined) {
      ran.add(messageId);
      settle(turn);
    }
    if (!socketOpen) {
      turn.receipt = 'withheld';
      unreceipted += 1;
      // Only the press's first writer can say nothing was dispatched, and only because the call ended before the turn was handed over.
      if (!existing && turn.joins === undefined) reportUndispatched(turn, messageId);
      return;
    }
    turn.receipt = 'sent';
    send({ type: 'jarvis.voice.input_text.receipt', clientMessageId: turn.rawId, status: 'accepted', messageId }, turn.epoch, turn.grantId);
    if (existing || turn.joins !== undefined) return;
    // Saved while no call was live: asked now it would run unlisted, where Stop cannot reach it, so it is not asked and Dan is told.
    if (answered && answered.epoch() === undefined) {
      turn.reply = 'abandoned';
      ran.add(messageId);
      return unavailable(turn, 'timeout');
    }
    answer(turn);
  };

  const accept = (turn: Turn, context: LiveTypedContext) => {
    turns.set(turn.clientMessageId, turn);
    try {
      // Before the save: a delegation can be read while it is still pending.
      turn.sent = options.onSent?.(turn.epoch);
    } catch (error) {
      options.onError?.(error);
    }
    let pending: Promise<LiveTypedSave>;
    try {
      pending = options.persist({
        clientMessageId: turn.clientMessageId,
        text: turn.text,
        context,
        jarvisSessionId: options.jarvisSessionId,
        epoch: turn.epoch,
        ...(turn.joins !== undefined ? { joins: turn.joins } : {}),
      });
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      result => ('refused' in result ? refused(turn, result.refused) : persisted(turn, result.messageId, result.existing === true)),
      (error: unknown) => {
        turn.state = 'failed';
        settle(turn);
        options.onError?.(error);
        closeSession(1011, 'Voice turn could not be saved');
      },
    );
  };

  return {
    receive(frame) {
      if (!socketOpen) return;
      const rawId = frame.clientMessageId;
      if (typeof rawId !== 'string' || !UUID_PATTERN.test(rawId.toLowerCase())) return closeSession(1008, 'Invalid voice event');
      const id = rawId.toLowerCase();
      if (!answered) return reject(rawId, 'unavailable');

      const known = turns.get(id);
      const awaiting = known !== undefined && known.messageId === undefined;
      const text = frame.text;
      const named = frame.joins;
      if (
        typeof text !== 'string' || text.length > voiceInputTextMaxChars || /\p{Surrogate}/u.test(text) ||
        !text.trim() || !Object.keys(frame).every(key => allowedKeys.has(key)) ||
        (frame.microphoneSuspended !== undefined && typeof frame.microphoneSuspended !== 'boolean') ||
        (named !== undefined && (typeof named !== 'string' || !JOINS_PATTERN.test(named)))
      ) {
        if (awaiting) return closeSession(1008, 'Invalid voice event');
        return reject(rawId, 'invalid');
      }
      const joins = named as string | undefined;
      // The picture is this message's own: the handle must have been uploaded under its clientMessageId (T21).
      const picture = frame.visual === undefined ? undefined : voiceInputVisualSchema.safeParse(frame.visual).data;
      if (frame.visual !== undefined && picture?.turnId !== rawId) {
        if (awaiting) return closeSession(1008, 'Invalid voice event');
        return reject(rawId, 'invalid');
      }
      const trimmed = text.trim();
      const hash = createHash('sha256').update(trimmed).digest('hex');
      if (known) {
        // The same id must be the same press: other words, other context, or a join the first send did not name is a conflict. A retry
        // that names no join or context asserts nothing about one and is the same press (T17, T20).
        if (known.hash !== hash || retryChangesContext(frame, known) || (joins !== undefined && known.joins !== joins)) {
          // A rejection under an id whose save is still pending could be taken for that save's receipt: the outcome is left unknown.
          if (awaiting) return closeSession(1008, 'Invalid voice event');
          return reject(rawId, 'conflict');
        }
        // A duplicate of a turn still being saved is dropped: the original receipt follows. A saved one is acknowledged again,
        // and never saves, answers or speaks a second time.
        if (known.messageId !== undefined && known.receipt === 'sent') {
          send(
            { type: 'jarvis.voice.input_text.receipt', clientMessageId: rawId, status: 'accepted', messageId: known.messageId },
            known.epoch,
            known.grantId,
          );
        }
        return;
      }
      if (options.scope === 'iphone' && options.surface?.() === false) return reject(rawId, 'unavailable');
      // Live, degraded and bound to a grant: a Send with no call to answer into is `not_ready`, not a saved turn nobody can speak.
      const epoch = answered.epoch();
      const grantId = answered.grantId();
      if (epoch === undefined || grantId === undefined) return reject(rawId, 'not_ready');
      if (options.busy?.({ captureSuspended: frame.microphoneSuspended === true })) return reject(rawId, 'busy');
      if (turns.size >= bounds.maxTurns) return reject(rawId, 'unavailable');
      const bindable: LiveTypedContext = {
        ...(frame.windowsOrigin !== undefined ? { windowsOrigin: frame.windowsOrigin as Readonly<Record<string, unknown>> } : {}),
        ...(frame.windowsTabGrant !== undefined ? { windowsTabGrant: frame.windowsTabGrant as string } : {}),
        ...(frame.mailSelection !== undefined ? { mailSelection: frame.mailSelection } : {}),
      };
      if (Object.keys(bindable).length > 0) {
        const refusal = options.bindContext?.(bindable);
        if (refusal !== undefined) return closeSession(1008, refusal);
      }
      accept({
        clientMessageId: id,
        rawId,
        hash,
        text: trimmed,
        ...(joins !== undefined ? { joins } : {}),
        ...(frame.windowsOrigin !== undefined ? { origin: piece(frame.windowsOrigin) } : {}),
        ...(frame.mailSelection !== undefined && frame.mailSelection !== null ? { mail: piece(frame.mailSelection) } : {}),
        ...(picture ? { picture } : {}),
        epoch,
        grantId,
        state: 'saving',
        receipt: 'pending',
        reply: 'none',
        handoff: 'none',
        noReplyFrame: 'none',
      }, picture ? { ...bindable, visual: picture } : bindable);
    },

    lifecycle(event) {
      if (!answered) return;
      if (event.kind === 'ready') {
        lastEpoch = event.epoch;
        lastGrant = answered.grantId();
        if (!socketOpen) return;
        readySent += 1;
        send({
          type: 'jarvis.voice.input_text.ready',
          maxChars: voiceInputTextMaxChars,
          interruptResponse: false,
          ...(options.acceptsMicrophoneSuspended ? { acceptsMicrophoneSuspended: true } : {}),
          ...(answered.visual ? { acceptsVisualFrame: true } : {}),
        }, event.epoch, lastGrant);
        return;
      }
      if (event.kind === 'context') {
        const turn = byEvent.get(event.eventId);
        if (!turn || event.channel !== 'quiet' || turn.epoch !== event.epoch || turn.eventId !== event.eventId) return;
        if (event.status === 'acknowledged') handoff(turn, 'acknowledged');
        else handoff(turn, 'refused', event.code !== undefined ? { code: event.code } : {});
        return;
      }
      if (event.kind !== 'recovered' && event.kind !== 'ended') return;
      // One typed input is fed the lifecycle of the one transport its grant belongs to (T9): the epoch alone does not name a call.
      for (const turn of turns.values()) {
        if (turn.epoch !== event.epoch) continue;
        // Accepted by Foundry and the epoch is over with no model speech after it: the observation ends here.
        if (event.kind === 'ended' && turn.handoff === 'acknowledged' && !turn.speech) silentEnd(turn, 'session_ended');
        if (turn.handoff !== 'queued') continue;
        if (event.kind === 'recovered') {
          // The broker flushes its wait queue right after this event; a flush that fails again is not told apart, so it stays `sent`.
          handoff(turn, 'sent');
        } else {
          // The broker clears its wait queue at the end without writing it: this one is known not to have reached Live.
          notDelivered(turn, 'session_ended');
        }
      }
    },

    providerEvent(event) {
      if (!answered) return;
      const model = event.type === 'session.output_transcript.delta';
      if (!model && event.type !== 'session.input_transcript.delta') return;
      // An empty fragment is no speech from either side.
      if (typeof event.delta !== 'string' || event.delta.trim().length === 0) return;
      const epoch = answered.epoch();
      if (epoch === undefined) return;
      if (model) modelSpoke.add(epoch);
      for (const turn of turns.values()) {
        // Only an append Foundry accepted is watched: speech that arrived before the acknowledgement is not this append's.
        if (turn.epoch !== epoch || turn.handoff !== 'acknowledged' || turn.speech) continue;
        if (model) observed(turn, 'model_speech_seen');
        else silentEnd(turn, 'dan_spoke_first');
      }
    },

    closeSocket() {
      socketOpen = false;
      // Named now, not when the lane settles, so a History read after the drop does not take the press for one still to be answered.
      for (const turn of turns.values()) {
        if (turn.reply === 'asked') reportUndispatched(turn, turn.messageId as string);
      }
    },

    savedTurns() {
      return saved().map(turn => ({ clientMessageId: turn.clientMessageId, messageId: turn.messageId as string, text: turn.text }));
    },

    snapshot() {
      return {
        mode: answered ? 'answered' : 'unsupported',
        readySent,
        turns: [...turns.values()].map(turn => ({
          clientMessageId: turn.clientMessageId,
          state: turn.state,
          ...(turn.messageId !== undefined ? { messageId: turn.messageId } : {}),
          ...(turn.save ? { save: turn.save } : {}),
          receipt: turn.receipt,
          epoch: turn.epoch,
          grantId: turn.grantId,
          reply: turn.reply,
          ...(turn.replyMessageId !== undefined ? { replyMessageId: turn.replyMessageId } : {}),
          ...(turn.replySave ? { replySave: turn.replySave } : {}),
          handoff: turn.handoff,
          ...(turn.why ? { why: turn.why } : {}),
          speech: turn.speech ?? (turn.handoff === 'queued' || turn.handoff === 'sent' || turn.handoff === 'acknowledged' ? 'unknown' as const : 'none' as const),
          ...(turn.speechWhy ? { speechWhy: turn.speechWhy } : {}),
          noReplyFrame: turn.noReplyFrame,
          ...(turn.noReplyReason ? { noReplyReason: turn.noReplyReason } : {}),
        })),
        unreceipted,
      };
    },
  };
}

/**
 * The host's side of the existing Jarvis turn for one saved typed message (T11): `ask_jarvis` with `typed: true`, run on the
 * transport's one ask lane (`broker.askJarvis`), so it queues behind running work and never aborts or replaces it. A visual
 * is silent. A confirmed change receipt is an answer even if the provider failed. A failure sentence alone is not. `onDispatched` is
 * the moment the turn leaves the lane's wait. `signal` and `isCurrent` are the host's own view of the identity the turn runs under
 * (for example the grant's lifetime). Called once per saved turn by the module above.
 */
export function createLiveTypedAnswer(options: {
  readonly askJarvis: (run: VoiceToolRun, hold?: LiveAnswerHold) => Promise<VoiceToolSettlement>;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}): (request: LiveTypedAnswerRequest, onDispatched: () => void, keep?: LiveTypedAnswerHold) => Promise<LiveTypedAnswer> {
  const answerOf = (settlement: VoiceToolSettlement): LiveTypedAnswer => {
    // A mixed receipt keeps both what was done and what remains uncertain, even though the lookup reports failure.
    // A failure sentence alone never counts as an answer.
    const end = lookupEnd(settlement);
    if (end !== 'answered' && !hasMixedReceipt(settlement)) return { status: end };
    if (settlement.kind !== 'output' || settlement.visualAnswer) return { status: 'silent' };
    const { answer } = settlement.output;
    return typeof answer === 'string' && answer.trim() ? {
      status: 'text', text: answer, ...(settlement.itemizedBooking ? { itemizedBooking: true } : {}),
    } : { status: 'silent' };
  };
  return async (request, onDispatched, keep) => {
    const settlement = await options.askJarvis({
      request: {
        tool: VOICE_TOOL_ASK_JARVIS,
        callId: typedCallId(request.messageId),
        turnId: request.clientMessageId,
        text: request.text,
        messageId: request.messageId,
        sessionId: request.jarvisSessionId,
        carPlay: false,
        typed: true,
      },
      signal: options.signal,
      isCurrent: options.isCurrent,
      dispatched: onDispatched,
      ...(keep ? { keepTypedBooking: (text: string) => keep(text, true) } : {}),
      ...(request.resolveVisual ? { resolveVisual: request.resolveVisual } : {}),
      ...(request.confirmVisual ? { confirmVisual: request.confirmVisual } : {}),
    }, keep && (async (held, stopped) => {
      // The lane runs this after the answer and before it frees the lane, so a spoken follow-up behind this turn sees the stored answer.
      const answer = answerOf(held);
      if (answer.status === 'text' && answer.text.trim()) await keep(answer.text, answer.itemizedBooking, stopped);
    }));
    return answerOf(settlement);
  };
}

/**
 * The `answered` side of `createLiveTypedInput`, wired to one grant's `LiveTransport` and nothing else: the phase, the epoch and the
 * grant are read from the transport's own snapshot at the time of each check, so a replaced or ended call never receives a turn that
 * was accepted for another. The transport is read through `transport()` so the host can drop it on a replacing connect or a revoke.
 */
export function answeredFromTransport(options: {
  readonly transport: () => LiveTransport | undefined;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly newEventId: () => string;
  readonly store: (reply: LiveTypedStoredReply) => Promise<LiveTypedStoreResult>;
  readonly bounds?: Partial<LiveTypedBounds>;
}): NonNullable<LiveTypedInputOptions['answered']> {
  const snapshot = () => {
    const live = options.transport();
    const view = live?.snapshot();
    return live && view && !view.revoked && (view.phase === 'live' || view.phase === 'degraded') ? { live, view } : undefined;
  };
  const ask = createLiveTypedAnswer({
    askJarvis: (run, hold) => {
      const live = options.transport();
      return live ? live.askJarvis(run, hold) : Promise.resolve({ kind: 'abandoned' as const });
    },
    signal: options.signal,
    isCurrent: options.isCurrent,
  });
  return {
    epoch: () => snapshot()?.view.epoch,
    grantId: () => snapshot()?.view.grantId,
    newEventId: options.newEventId,
    ...(options.bounds ? { bounds: options.bounds } : {}),
    run: (request, onDispatched, hold) => {
      // Asked only under the grant it was accepted for. After a reconnect it is still asked, without a Windows origin and unspoken.
      const current = snapshot();
      if (!current || current.view.grantId !== request.grantId) {
        return Promise.resolve({ status: 'abandoned' as const });
      }
      return ask(request, onDispatched, hold);
    },
    store: options.store,
    speak: (content, eventId) => options.transport()?.appendContext(content, eventId) ?? 'unavailable',
  };
}

/** The call id the transport lists a typed turn's lookup under. */
export const typedCallId = (messageId: string): string => `typed_${messageId}`;

interface TypedSend {
  readonly mail?: MailSnapshot;
  /** Absent without a verified Windows origin: the turn then only has to be cancellable. */
  readonly origin?: WindowsTurnOrigin;
  readonly expectedMotion?: StopMotion | null;
  /** The grant and epoch the turn was accepted under, and its stored message, known once it is asked. */
  call?: Pick<LiveTypedAnswerRequest, 'grantId' | 'epoch' | 'messageId'>;
  /** Pending while Decision says whether the message is a stop. The turn's lookup waits for it before it is dispatched. */
  decision?: Promise<string | undefined>;
  /** The host's own reply, once a stop was all Dan asked. */
  reply?: string;
  /** Dan's Stop. */
  cancelled?: true;
}

/**
 * Binds a typed turn to the Windows workspace Dan typed it in. The origin and the running scroll are read when Send is accepted, from
 * the host's verified call and never from the frame. The turn gets them only if, when its lookup runs, the call is still in the same
 * epoch and the share has not been revoked; otherwise it gets no Windows origin at all, not a narrower one. Without an origin (an
 * iPhone call, or no verified origin) it is only made cancellable.
 *
 * While a scroll runs on the shared tab, a typed stop goes to the Windows app at once, past a busy lookup, bound to that scroll. The
 * turn joins the ask lane before Decision, so it is listed in Send order and Dan's Stop reaches it, and it is not dispatched before
 * Decision has answered. Dan's Stop, a reconnect or a revoke during Decision sends nothing. A stop that was all Dan asked and was lost
 * to a reconnect or a revoke is answered by the host; any other message goes on to Jarvis without a Windows origin.
 */
export function createLiveTypedWorkspace(options: {
  /** The entry socket's authenticated request. Absent: no scroll is read and no targeted stop is sent. */
  readonly request?: FastifyRequest | undefined;
  readonly ownerId: string;
  /** The call's signal. */
  readonly signal: AbortSignal;
  /** The origin a spoken ask of this call would carry now. */
  readonly origin: () => WindowsTurnOrigin | undefined;
  readonly mail?: () => MailSnapshot | undefined;
  readonly isRevoked: (grant: string) => boolean;
  /** Whether this grant and epoch are still the live call. */
  readonly isCurrent: (grantId: string, epoch: number) => boolean;
  /** The origin with this turn's Live name on it, as a spoken call's carries one, so Dan's Stop finds what the turn leaves moving. */
  readonly named?: (origin: WindowsTurnOrigin, turn: Pick<LiveTypedAnswerRequest, 'grantId' | 'epoch' | 'messageId'>) => WindowsTurnOrigin;
  /** The host carried out a typed stop that was all Dan asked, so the turn's lookup is over. */
  readonly answeredByHost?: (messageId: string) => void;
  readonly onError?: (error: unknown) => void;
}): {
  readonly persist: (inner: LiveTypedInputOptions['persist']) => LiveTypedInputOptions['persist'];
  readonly answered: (inner: NonNullable<LiveTypedInputOptions['answered']>) => NonNullable<LiveTypedInputOptions['answered']>;
  readonly executor: (inner: VoiceToolExecutor) => VoiceToolExecutor;
  /** Dan's Live Stop, once the transport applied it: typed turns still saving, deciding or waiting are never dispatched. */
  readonly stop: (target: Readonly<Record<string, unknown>>) => void;
} {
  const sends = new Map<string, TypedSend>();
  const inCall = (send: TypedSend): boolean =>
    !options.signal.aborted && send.call !== undefined && options.isCurrent(send.call.grantId, send.call.epoch);
  const shareEnded = (send: TypedSend): boolean => send.origin?.grant !== undefined && options.isRevoked(send.origin.grant);
  const mayStop = (send: TypedSend): boolean => !send.cancelled && inCall(send) && !shareEnded(send);
  // Why a stop Decision chose could not be sent, when the turn lost the right to send it. Jarvis would have no tab to stop it on.
  const lostStop = (send: TypedSend): string | undefined => {
    if (send.cancelled || options.signal.aborted) return undefined;
    if (shareEnded(send)) return 'Sharing that tab has ended, so nothing was stopped.';
    return inCall(send) ? undefined : 'The call connection changed before the stop was sent, so nothing was stopped.';
  };

  // Resolves to the reply when the stop was all Dan asked, and to `undefined` when the message still belongs to Jarvis.
  const stopAtSend = (turn: LiveTypedAnswerRequest, send: TypedSend, onDispatched: () => void): Promise<string | undefined> | undefined => {
    const { request } = options;
    const classifier = request?.server.reflexClassifier;
    const { origin, expectedMotion } = send;
    // Only a scroll known to be running at Send is stopped: with none, or none known, one found later is newer.
    if (!request || !classifier || !origin?.tabId || !origin.grant || !expectedMotion || send.cancelled || options.signal.aborted) return undefined;
    let whole = false;
    return stopSharedScrollForTurn(request, classifier, {
      text: turn.text,
      origin,
      turnId: turn.clientMessageId,
      signal: options.signal,
      expectedMotion,
      stillWanted: () => mayStop(send),
      onStopChosen: wholeRequest => { whole = wholeRequest; },
      // A stop that was all Dan asked is now going to his PC, so this press is not one that never ran (T19).
      timingHooks: { now: Date.now, onDispatchStart: () => { if (whole) onDispatched(); } },
    }).then(
      result => {
        if (result.status === 'not_stopped') return whole ? lostStop(send) : undefined;
        rememberFastPathAnswer(options.ownerId, 'voice', turn.jarvisSessionId, result.outcome.note);
        return result.outcome.wholeRequest ? result.outcome.reply : undefined;
      },
      (error: unknown) => {
        options.onError?.(error);
        return undefined;
      },
    );
  };

  // What the turn is dispatched with, decided when its lookup runs; `null` when it is not dispatched at all.
  const bind = (incoming: VoiceToolRun): VoiceToolRun | null | Promise<VoiceToolRun | null> => {
    const send = incoming.request.typed ? sends.get(incoming.request.turnId) : undefined;
    if (!send) return incoming;
    const bound = (): VoiceToolRun | null => {
      if (send.cancelled) return null;
      // Keep even an expired snapshot on this request so it cannot become an unscoped lookup.
      const run = send.mail ? { ...incoming, request: { ...incoming.request, mail: send.mail } } : incoming;
      const { origin, expectedMotion, call } = send;
      if (!origin) return run;
      const held = () => inCall(send) && !shareEnded(send);
      // The message's picture goes with that Windows access: lost before the handoff, it is withheld.
      const { confirmVisual } = run;
      const seen = confirmVisual ? { ...run, confirmVisual: (context: VisualContext) => confirmVisual(context, !held()) } : run;
      if (!held()) return seen;
      // The call or its tab share can end after this check, while Jarvis is still preparing or running the turn.
      const windowsOrigin = { ...(call ? options.named?.(origin, call) ?? origin : origin), held };
      return { ...seen, request: { ...seen.request, windowsOrigin, ...(expectedMotion !== undefined ? { expectedMotion } : {}) } };
    };
    if (!send.decision) return bound();
    const aborting = whenAborted(incoming.signal);
    return Promise.race([send.decision, aborting.aborted]).finally(aborting.stop)
      .then(() => (incoming.signal.aborted || send.reply !== undefined ? null : bound()));
  };

  return {
    persist: inner => turn => {
      // A joined press never starts an independent Windows turn or Stop decision.
      if (turn.joins !== undefined) return inner(turn);
      const origin = options.origin();
      const expectedMotion = origin && options.request ? scrollMotionAtCue(options.request, origin) : undefined;
      const mail = options.mail?.();
      sends.set(turn.clientMessageId, { ...(mail ? { mail } : {}), ...(origin ? { origin } : {}), ...(expectedMotion !== undefined ? { expectedMotion } : {}) });
      return inner(turn);
    },
    answered: inner => ({
      ...inner,
      run: (turn, onDispatched, hold) => {
        const send = sends.get(turn.clientMessageId);
        if (!send) return inner.run(turn, onDispatched, hold);
        const forget = () => { if (sends.get(turn.clientMessageId) === send) sends.delete(turn.clientMessageId); };
        if (send.cancelled) {
          forget();
          return Promise.resolve({ status: 'abandoned' as const });
        }
        send.call = { grantId: turn.grantId, epoch: turn.epoch, messageId: turn.messageId };
        const stopping = stopAtSend(turn, send, onDispatched);
        if (stopping) {
          send.decision = stopping.then(reply => {
            if (reply === undefined) return undefined;
            send.reply = reply;
            options.answeredByHost?.(turn.messageId);
            return reply;
          });
        }
        const asked = inner.run(turn, onDispatched, hold).finally(forget);
        if (!send.decision) return asked;
        const decided = send.decision.then(reply => (reply === undefined ? asked : { status: 'text' as const, text: reply }));
        // Dan's Stop ends the wait at once, without Decision; the host's own reply outlives the lookup it closed.
        const stopped = asked.then(result => (result.status === 'abandoned' && send.reply === undefined ? result : decided));
        return Promise.race([decided, stopped]);
      },
    }),
    executor: inner => ({
      execute: run => {
        const dispatch = (bound: VoiceToolRun | null): Promise<VoiceToolSettlement> =>
          bound ? inner.execute(bound) : Promise.resolve({ kind: 'abandoned' });
        const bound = bind(run);
        return bound instanceof Promise ? bound.then(dispatch) : dispatch(bound);
      },
      // A typed request gets its Windows origin only after the lane, so its place is taken with the message's own.
      arrive: run => {
        const origin = run.request.typed ? sends.get(run.request.turnId)?.origin : undefined;
        inner.arrive?.(origin ? { ...run, request: { ...run.request, windowsOrigin: origin } } : run);
      },
    }),
    stop: target => {
      for (const send of sends.values()) {
        const named = target.kind === 'retained_work' && send.call !== undefined && target.callId === typedCallId(send.call.messageId);
        if (target.kind === 'all_work' || named) send.cancelled = true;
      }
    },
  };
}
