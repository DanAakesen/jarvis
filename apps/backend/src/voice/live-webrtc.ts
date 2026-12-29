import {
  createLiveDelegationAdapter,
  type LiveDelegationAdapter,
  type LiveDelegationAdapterOptions,
  type LiveDelegationSnapshot,
  type LiveFrame,
  type LiveDetachedCall,
  type LiveOwnerWords,
  type LiveOwnerWordsResult,
  type LiveSideTool,
  type LiveToolCall,
} from './live-delegation.js';
import { VOICE_TOOL_ASK_JARVIS, type VoiceToolExecutor, type VoiceToolIdentity, type VoiceToolOutput, type VoiceToolRun, type VoiceToolSettlement } from './tool-contract.js';
import { handOffToPi, serializeAskJarvis } from './tool-policy.js';

/*
 * Foundry GPT-Live over WebRTC: the transport broker, offline and unwired. No socket, no HTTP route, no Azure call, no token: every
 * edge is a port the host injects, so this module is exercised only against fakes. relay.ts, tool-contract.ts and the clients are
 * untouched; "what the host would call" is `connect`, `fromClient`, `revoke`, `revokeShare` and `close`, and nothing here is a
 * production switch. It composes the delegation adapter (live-delegation.ts), so tool identity, mixed-batch refusal, the
 * `ask_jarvis` lane and "a stopped call is answered, its late result dropped" are the adapter's, not repeated here.
 *
 * CONFIRMED by Microsoft Learn (2026-12-16 to 12-18; reread before building, the API is new):
 *  - GPT-Live is its own API (`/openai/v1/live`), not Realtime. WebRTC session: POST `/openai/v1/live/sessions` with
 *    `{session:{model,instructions,audio,delegation}, transport:{type:'webrtc', sdp}}` -> `{session:{id}, transport:{sdp}}`.
 *    Auth is an API key or an Entra token. GPT-Live has no ephemeral client key, so a server-side session proxy is the only path.
 *  - A server can join with `wss://<resource>/openai/v1/live/sessions/{id}/attach` (the sideband): JSON only, never audio, same
 *    session stream, attachable after creation. It carries `session.update`, `session.close`, `response.item.create`, mute and
 *    context events. There is no documented interrupt-speech command and no cancel-delegation event: barge-in is the service's.
 *  - `session.close` drains and ends in `session.closed {reason, usage}` (reasons: close_requested, expired, content, remote_hangup,
 *    connection_lost). `session.usage.updated` is cumulative: read the latest, never sum. 15 s minimum billing per WebRTC session.
 * ASSUMED, each decided by a real session and isolated where used (Wn):
 *  W1 The sideband can be attached before the SDP answer is returned to the device, so no event or tool call can precede it.
 *  W2 A sideband attached late or again gets no replay of earlier events. A re-sent tool call is deduplicated by the adapter.
 *  W3 Whether the device's own data channel (`oai-events`) can carry commands that act as authority is unknown, so the device
 *     never sends on it and `fromClient` is a closed allowlist of `jarvis.live.*` controls.
 *  W4 Video is documented by the Dec 18 announcement (gpt-live-1.2, WebRTC only) and by OpenAI's GPT-Live WebRTC guide, not by
 *     Foundry's Learn pages (audio only): not its resolution, rate, events, billing start or use with delegation, and not that
 *     Foundry accepts an unused send-only video section or a track swapped on its sender. OpenAI documents exactly that path: a
 *     send-only video transceiver added BEFORE the offer opens no camera, and the device later attaches a track with
 *     `sender.replaceTrack` (`replaceTrack(null)` stops it) on the same sender, so camera and screen need no new offer, while a call
 *     whose offer had no video section can only gain one in a new session. So video is decided by the SDP offer at creation: a call
 *     that neither carried nor reserved a video section never gains one (that is a new call Dan starts himself, never a hidden
 *     restart or a renegotiation). Dan's own sharing here is a Jarvis grant, not a Foundry feature.
 *     The offer carries his consent in one of two ways, both read from the host's own validated frame and never from a grant the
 *     device names. `LiveOffer.share` names the ONE source Dan is sharing on this offer, live from `ready`. `LiveOffer.reserveVideo`
 *     reserves the video section with nothing shared: each source then starts only when Dan's device sends
 *     `jarvis.live.share {state:'started'}` for it. A video section with neither, on a grant that allows no source, is denied
 *     `video_not_permitted`; a declaration or reservation with no video section shares nothing (`started` is then
 *     `video_not_negotiated`, and `ready.video` said so). The same holds when the answer does not receive video: its section is
 *     refused (port 0) or its effective direction is `sendonly` or `inactive`. The declaration and reservation belong to the epoch,
 *     so a reconnect that omits them carries no share and no reservation, and a connect still in flight never changes the epoch it
 *     replaces. One sender carries one source: a start of the other source is a switch, which records the first as stopped and the
 *     second as started (never two at once). Sharing
 *     ends with `jarvis.live.share {state:'stopped'}` (the same epoch may start it again), with `revokeShare` (the consent for that
 *     source is withdrawn: only a new offer that gives it again can share it) or with the epoch, and is told to the host as the
 *     `share` lifecycle event and in `snapshot().sharing`, the one record of what is being shared. Ending it here is the host's
 *     record only: it stops no work (nothing depends on a share unless `shareDependents` says so), it touches no Windows tab grant,
 *     and the provider's view of the track ends only when the device stops the track or the call ends, which `revokeShare` enforces
 *     (it asks the device to drop the share, then ends the call after `shareAckMs`). The server cannot see or cut RTP, so "no
 *     capture before Dan chooses" is the device's rule: it announces `started` before it attaches a track. The entry host does not
 *     call `revokeShare` and supplies no `shareDependents`. The backend never receives a frame: that the model perceives the track
 *     at all, and what it does on a cue, is the provider's and cannot be observed here.
 *  W4a Frames the model already received stay in its conversation after a Stop or a switch (OpenAI documents this for
 *     `replaceTrack(null)`), so what the model last saw is not what is shared now. Two records say which is current, and neither
 *     is an instruction. (1) For a host and a device: each applied change is one `share` lifecycle event, in order and with no
 *     sequence number, and `snapshot().sharing` already shows it when the event fires (a switch is `stopped` of the old source,
 *     then `started` of the new, and no event or snapshot ever shows two). An observation or a watch binds to `{source, epoch}`
 *     and ends on the `stopped` or `revoked` of its source, on a newer epoch's `ready`, or on `ended`; a reconnect is a new
 *     session with no memory of the old frames (W7), so nothing old can be answered into it. (2) For the model, only when the
 *     host sets `shareContext`: one quiet `appendContext` record per applied change, written after both halves of a switch,
 *     `{"jarvis_live_share":{"sharing":"screen"|null,"ended":"camera"}}` (`ended` only when a source ended; `sharing` null when
 *     nothing is shared), and for a declared share at `ready` `{"jarvis_live_share":{"sharing":"camera"}}`. Best effort: a refusal
 *     is the `context` event and never ends the call. It is disabled: it has no proven production caller and no host handles a refused
 *     write, so a refusal would be lost without a trace. It is turned on only with a caller and verified handling of a refusal, and
 *     then only once Dan approves the text.
 *  W5 There is no way to cut model speech from the server. A spoken stop is the device silencing its own playback; ending work on a
 *     spoken "Stop" is the host's (W8).
 *  W6 How fast `session.close` ends media and the provider session is unknown, so `revoke` is immediate on the server side and bounded
 *     only by what Foundry does after it.
 *  W6a No documented endpoint reads, lists or deletes a Foundry session, so nothing here can ask whether one is still open. Closed
 *     means Foundry's own `session.closed` was seen; a refused or silent attach to a session proves nothing (it may be over, or
 *     only unreachable), and is `unconfirmed`. The device closing its own peer connection is a second, documented way for the
 *     session to end (`remote_hangup`) and does not depend on this sideband.
 *  W7 A new Foundry session has no memory of an old one, so an old call id is never answered into it.
 *  W8 A spoken command never reaches `fromClient`. Dan's words go to the model, which selects a tool (`control_windows`, `ask_jarvis`,
 *     ...); the existing server route interprets them, and this module reads no word of them. `jarvis.live.stop` comes only from a
 *     tap or typed control. The one spoken exception is the host's: it reads Dan's standalone "Stop" from his transcript and calls
 *     `stopAllWork` (#2762). Silencing the device's own playback on barge-in is local to the device and is not a stop of work.
 *  W9 Only a device receipt proves a device stopped (Track A's `windows-device-receipt` contract). The server answering a stop, or
 *     aborting a call, proves nothing about motion: a stopped call that was dispatched is `unconfirmed` until the host reports a
 *     receipt through `reportEffect`. The host, not this module, can name the Live call a receipt answers.
 *  W10 A model-selected control arrives as its own delegation (its own response), not inside the call set of the lookup that is
 *     running. If the provider ever put both in one response, the set is refused as mixed (G3), as on Realtime.
 *  W11 Work kept past a lost session runs in this process only (no restart survival), and its result is handed to the host's sink,
 *     where it belongs in Chat. Nothing is replayed into the new session. A device's request ids are unique per Jarvis session.
 *  W12 Dan's typed text has no documented path to the live model. The only documented text-in events are the three `session.*.append`
 *     events (instructions: trusted application text, never Dan's; commentary: spoken aloud; thinking: quiet context, no reply,
 *     500 tokens, `delegation_id` null for the whole session). `appendContext` sends the quiet one, and its `*.appended` ack
 *     means "accepted for injection", never "the model used it". The host decides whether to call it at all. A typed Send uses it
 *     to carry the finished answer with an instruction to say it aloud (live-typed-input.ts T12), unverified on a real call.
 *  W13 `appendSpoken` sends `session.commentary.append` with `delegation_id` null: the documented "content the model should say aloud".
 *     UNVERIFIED: whether a session-level commentary with no delegation open is voiced at once, after the model's current turn, or
 *     not at all, and in what words. Nothing reports that it was heard: WebRTC audio is a media track with no output-audio-done
 *     event, and `session.commentary.appended` means "accepted for injection". So `acknowledged` is the strongest word either
 *     append can earn here. PI's note before a lookup's first tool is sent the same way while that lookup runs, spoken or
 *     typed (event ids `progress_*`). It is never queued: without a live sideband in the session it was asked in, after a later
 *     "stop speaking", or when the send fails, it is dropped. UNVERIFIED: whether it is voiced, with the delegation open or, for
 *     a typed Send, with none.
 *  W14 `askJarvis` runs one host-originated `ask_jarvis` turn (a typed Send) on this grant's one lane, behind running work and never
 *     in place of it (G9). It starts no Foundry event and no ledger entry, and its only provider frame is PI's progress note (W13): the
 *     model never made the call, so there is no `delegation_id` and nothing for Foundry to cancel. While a live or degraded session
 *     exists the lookup is listed
 *     by its own host id (`typed_<messageId>`, a namespace the provider's call ids never use) in `snapshot().lookups`, announced with
 *     `jarvis.live.work.started` and `.finished` (no `delegationId`), and listed in `session.resumed` while it runs. Dan stops it with
 *     the existing `retained_work {epoch, callId}` stop: the broker ends the host's wait, aborts the executor's signal and, only if
 *     the lookup had dispatched (the adapter's own rule), calls `stopRunningWork({callId}, tool)` so the host cancels its PI turn.
 *     Its effect is `unconfirmed` once dispatched and `never_started` before, never a claim that nothing happened. A stop is positive
 *     only while the lookup runs. Once the answer exists it finds `nothing_running`, but still suppresses a pending reply's
 *     delivery and further storage attempts without cancelling an insert already started. A result that
 *     arrives after the stop is withheld (`lateResultWithheld`), never stored or voiced. `all_work` stops every lookup of this grant that
 *     still runs, from any epoch, together with the current and kept provider work, each on its own terms and executor (a call id both
 *     share is stopped twice, listed once). `{work, delegationId}`, `speech`, hangup, revoke and reconnect never stop one, and a name both
 *     a lookup and a ledger entry answer to stops neither (`unknown_work`). One identity is one lookup: a call id already listed is
 *     refused (`onError`, 'tool'), never replaced, so the host's stop cannot reach the wrong executor; finished lookups are pruned
 *     oldest first beyond `bounds.maxRequestRecords`, and the host dedupes by message id. `reportEffect` answers `unknown_work` for
 *     them. With no live session, or an id Dan could not name, the lookup runs unlisted as before. The optional `hold` is the durable
 *     write of that turn's answer: it runs after the answer and BEFORE the lane is released, so a spoken follow-up queued behind the
 *     turn starts only after the answer is in the conversation, and sees it once. It is not a timer and not a limit: the lane waits for
 *     the write to end, and stops waiting only when the turn's own signal aborts (the write goes on and is still recorded). A write that
 *     fails is reported with `onError` and releases the lane; one that never ends holds it until that abort. Stop, revoke and hangup
 *     never wait for it.
 *     A lookup ends once, and the device is told its outcome in `work.finished`: `answered` only for a successful result (`ok` exactly
 *     `true`, a visual answer or a confirmed change receipt), never inferred from copy; `failed` for an executor that rejects, an ordinary
 *     `ok: false` result and a timeout (the typed reply still sends its single `reply.unavailable` for the timeout), with the effect
 *     `unconfirmed` once dispatched or reported `uncertainEffect`, else `never_started`; `session_ended` for a cancelled or abandoned
 *     one that was not Dan's stop, and for a failure that only arrives after the host's own signal ended it; `stopped` for Dan's stop,
 *     which wins every race above. `answered` says the executor returned a
 *     result: not that it was stored, handed to Live or heard, and not what a device did. A PROVIDER call is deliberately different:
 *     its output, `ok: false` included, is handed to the model as a recovery signal (`interrupted_after_dispatch`, `unavailable`,
 *     `already_executed`) and the model answers Dan, so its ledger outcome stays `answered` and never reads `failed`.
 *  W15 A device command that keeps moving after its start call returned (continuous scrolling, with a lookup still running) is not
 *     "work" to Live: the start call is `answered` and a stop of it answers `nothing_running`, which says nothing about the device.
 *     Cancelling a pending call and stopping a motion are different acts. The host stamps the call it dispatches to move a device
 *     (`words.windowsOrigin.liveWork` = this grant's id, the call's epoch and call id, read from `LiveGrantedToolCall`, never from
 *     the device), and this module reads only that stamp, never the tool name or Dan's words. A stamp naming anything else is a host
 *     mistake: it is reported (`onError`, 'tool') and taken off the words before the executor sees them, so no sibling grant's
 *     receipt route can adopt the motion. A `device_stopped` the host's own receipt route reports for exactly that call, with a
 *     valid receipt id, is recorded once against it, whatever the call's outcome (running, answered, detached) and from any later
 *     epoch, with the original epoch on its `jarvis.live.work.effect` frame. Not eligible, and answered `not_stopped` with nothing
 *     recorded: an unstamped call (any other settled work), a mistaken stamp, a call that never dispatched, `device_not_stopped`
 *     (only a call this transport stopped can be refused), a `device_stopped` without a valid receipt id (a call this transport
 *     stopped as well: it stays `unconfirmed` and a later valid receipt can still be recorded once), a revoked grant (any call,
 *     including one the revoke itself stopped, and whether or not the host has unbound its link yet; a receipt recorded before the
 *     revoke stays). A reconnect under a valid grant is not a revoke: a receipt for a kept call is still recorded under its original
 *     epoch. Nothing here ever infers `device_not_stopped`: a timeout, a cancel or `nothing_running` leaves a dispatched call
 *     `unconfirmed` (when it was stopped) or without an effect (when it was not).
 * Every bound is a PROPOSAL (`PROPOSED_LIVE_BOUNDS`): proposed and not confirmed by the owner, yet it IS what the trial host uses
 * (`createLiveEntryHost` defaults to it and `index.ts` injects none), unless a host passes its own `bounds`.
 *
 * Identity: `jarvisSessionId` is the server's, stable across reconnects. `epoch` counts Foundry sessions of it. `grantId` is minted per
 * grant of Dan's: the same Jarvis session granted again has a new one, so a frame from an earlier grant is stale even when the
 * session and epoch match. The Foundry session id never reaches a device. Every frame to the device carries all three, and every
 * control frame from it must match them. The `ready` result of a connect or a resume carries the same three, so a device can address
 * a hangup or a stop the moment the connection opens, before one stamped frame exists (a control sent while a connect is still in
 * flight has no session to act on and is `not_live`). Turn identity stays the host's (`resolveOwnerWords`, G1); the ledger is keyed
 * `epoch/callId` so no call id crosses an epoch.
 *
 * A Foundry session that may still be open is an orphan: created after its deadline, never attached, ended with no sideband to send
 * `session.close` on, or closed without Foundry's `session.closed` within `closeMs`. It is reported once (`onOrphan`) and, when the
 * host supplies `closeOrphan`, closed by the host's own attach and `session.close`; the answer is `closed` only on `session.closed`,
 * otherwise `unconfirmed`, and it outlives `close()` (`settled()` waits for it). Nothing here sets a deadline of its own, and the host's
 * closer retries a close that was not confirmed on the broker's own `reattachDelaysMs` (no new bound).
 *
 * Losing media is not losing work. When a session ends for a reason in `retainOn` (PROPOSED_RETAIN_ON: the peer, the sideband, expiry,
 * a replacing connect), a call whose words were verified and that reached the executor keeps running (`detach`), except one whose
 * delegation depends on a shared source, which ended with the media. Its answer goes to `onRetained`, never into a session. A
 * hangup, a revoked grant, a content close, a transport close and a failed connect stop everything, and `revoke` also stops what
 * was kept. The `ask_jarvis` lane is the transport's, not the epoch's, so kept work and the next session's requests never overlap
 * in PI (G9).
 */

export type LiveOrigin = 'iphone' | 'windows';
export type LiveShareSource = 'camera' | 'screen';

/** Minted by the server from the authenticated Jarvis session; never sent to or chosen by the device. */
export interface LiveCallGrant {
  readonly jarvisSessionId: string;
  /** One per grant of Dan's, never reused: a frame from an earlier grant of the same Jarvis session is stale. */
  readonly grantId: string;
  readonly origin: LiveOrigin;
  readonly deviceInstanceId: string;
  /** What Dan has allowed this call to see. Empty means audio only. */
  readonly video: readonly LiveShareSource[];
}

export interface LiveOffer {
  readonly sdp: string;
  /** The one source Dan is sharing on this offer (W4). Consent is per offer: leave it out and a video section needs a source the grant allows. */
  readonly share?: LiveShareSource;
  /** The offer's video section is Dan's to use later: nothing is shared until a source is started on the live call (W4). It carries no consent for capture by itself. */
  readonly reserveVideo?: boolean;
}

export interface LiveSessionPort {
  create(
    request: { readonly session: Readonly<Record<string, unknown>>; readonly sdpOffer: string },
    signal: AbortSignal,
  ): Promise<{ readonly sessionId: string; readonly sdpAnswer: string }>;
}

export interface LiveSidebandHandlers {
  /** The broker's number for the provider session these handlers belong to; an orphan's close attaches without one. */
  readonly epoch?: number;
  readonly event: (event: Record<string, unknown>) => void;
  /** The link ended without us closing it. `closeCode` is the WebSocket close code when there was one (1000 and 1001 are an orderly end, 1006 a lost connection). */
  readonly dropped: (reason: string, closeCode?: number) => void;
  /** How far the attach got, for diagnostics only. A port that cannot tell reports nothing. */
  readonly stage?: (stage: LiveAttachStage) => void;
}

/** What an attach is waiting for: the credential, the network connection (DNS, TCP, TLS), or Foundry's answer to the upgrade. */
export type LiveAttachStage = 'token' | 'connect' | 'upgrade';

/** Why one attach failed. It says nothing about whether the session is over. */
export interface LiveAttachFailure {
  readonly why: 'attach_timeout' | 'attach_rejected' | 'attach_error';
  readonly httpStatus?: number;
  readonly stage?: LiveAttachStage;
  /** How long the credential took, once it had answered. */
  readonly tokenMs?: number;
}

const ATTACH_HTTP = /^live_sideband_http_(\d{3})$/;

/** Follows one attach so that its failure, or its deadline (`failure()` with no error), can say what it was waiting for. */
export function watchAttach(clock: LiveClock) {
  const started = clock.now();
  let stage: LiveAttachStage | undefined;
  let tokenMs: number | undefined;
  return {
    stage(next: LiveAttachStage) {
      stage = next;
      if (next === 'connect') tokenMs = Math.round(clock.now() - started);
    },
    failure(rejected?: { readonly error: unknown }): LiveAttachFailure {
      const status = rejected?.error instanceof Error ? ATTACH_HTTP.exec(rejected.error.message)?.[1] : undefined;
      return {
        why: !rejected ? 'attach_timeout' : status === undefined ? 'attach_error' : 'attach_rejected',
        ...(status === undefined ? {} : { httpStatus: Number(status) }),
        ...(stage === undefined ? {} : { stage }),
        ...(tokenMs === undefined ? {} : { tokenMs }),
      };
    },
  };
}

export interface LiveSidebandLink {
  /** Throws when the link is down. */
  send(frame: LiveFrame): void;
  close(): void;
}

export interface LiveSidebandPort {
  attach(sessionId: string, handlers: LiveSidebandHandlers, signal: AbortSignal): Promise<LiveSidebandLink>;
}

export interface LiveClock {
  now(): number;
  /** Returns the canceller. */
  after(ms: number, run: () => void): () => void;
}

export interface LiveBounds {
  readonly createMs: number;
  readonly attachMs: number;
  readonly reattachDelaysMs: readonly number[];
  readonly closeMs: number;
  readonly shareAckMs: number;
  readonly maxOutbox: number;
  readonly maxLiveFailures: number;
  /** How many answered control request ids are remembered, so a retry is answered, not applied twice. */
  readonly maxRequestRecords: number;
  /** How long the entry host waits for a new offer after an epoch ended reconnectably, before it ends the call. */
  readonly reofferMs: number;
}

/**
 * PROPOSED and not confirmed by the owner, but the production default: when the trial is enabled, the entry host and its transport use
 * these values unless a host injects others. They bound only creation, attach, close, share, reattach, outbox, failures, request
 * memory and the wait for a new offer after a lost session; none is a call duration, idle or spend limit.
 */
export const PROPOSED_LIVE_BOUNDS: LiveBounds = {
  createMs: 8000,
  attachMs: 4000,
  reattachDelaysMs: [250, 1000, 3000],
  closeMs: 5000,
  shareAckMs: 2000,
  maxOutbox: 64,
  maxLiveFailures: 2,
  maxRequestRecords: 64,
  reofferMs: 5000,
};

export type LiveEndReason =
  | 'hangup'
  | 'replaced'
  | 'revoked'
  | 'foundry_closed'
  | 'peer_lost'
  | 'expired'
  | 'content'
  | 'sideband_lost'
  | 'outbox_overflow'
  | 'share_not_released'
  | 'transport_closed'
  | 'connect_failed';

export type LiveFallbackReason = 'create_failed' | 'sideband_unavailable' | 'live_unavailable';
export type LiveDeniedReason = 'revoked' | 'replaced' | 'invalid_offer' | 'video_not_permitted';

/**
 * PROPOSED: the session end reasons after which work that already started keeps running. It is the media that was lost, not Dan's
 * decision: a hangup, a revoked grant, a content close, the transport closing and a connect that never produced a session stop
 * what they own (a failed connect owns nothing: work kept from an earlier session is not its to stop).
 */
export const PROPOSED_RETAIN_ON: ReadonlySet<LiveEndReason> = new Set<LiveEndReason>([
  'peer_lost',
  'sideband_lost',
  'expired',
  'foundry_closed',
  'replaced',
  'outbox_overflow',
  'share_not_released',
]);

export type LiveAnswerVideoDirection = 'recvonly' | 'sendrecv' | 'sendonly' | 'inactive' | 'rejected' | 'missing';

export type LiveConnectResult =
  /**
   * The three identifiers every later control must carry, given at the moment the connection opens (connect and every resume, which is
   * a new epoch under the same grant): a device can hang up or stop before any stamped frame has reached it. `grantId` is the
   * server's, never the device's, and is the same value the transport stamps on every frame.
   */
  | {
    readonly status: 'ready';
    readonly jarvisSessionId: string;
    readonly grantId: string;
    readonly epoch: number;
    readonly sdpAnswer: string;
    readonly video: boolean;
    /** For the host's log when the offer had video; never sent to the device. */
    readonly videoDirection?: LiveAnswerVideoDirection;
  }
  | { readonly status: 'denied'; readonly reason: LiveDeniedReason }
  /** Nothing of Live exists for the device: the host answers with the existing Realtime path. */
  | { readonly status: 'fallback'; readonly reason: LiveFallbackReason };

export type LiveControlRejection =
  | 'not_allowed'
  | 'malformed'
  | 'revoked'
  | 'session_mismatch'
  | 'stale_grant'
  | 'request_id_reused'
  | 'not_live'
  | 'stale_epoch'
  | 'unknown_work'
  | 'video_not_permitted'
  | 'video_not_negotiated';

/**
 * What is known about the device-side effect of a call this transport stopped. Nothing here comes from the server answering: only
 * a device receipt, reported by the host through `reportEffect`, proves anything stopped (W9).
 * never_started: the call was stopped before the executor dispatched it, so there is no effect to stop.
 * unconfirmed: it was dispatched and was stopped; whether the device stopped is not known.
 */
export type LiveWorkEffect = 'never_started' | 'unconfirmed' | 'device_stopped' | 'device_not_stopped';

export interface LiveStopReceipt {
  /** `playback` is the device silencing its own speech: no work was touched. `work` is a stop of Dan's work. */
  readonly scope: 'playback' | 'work';
  readonly workTouched: boolean;
  readonly calls: readonly {
    readonly epoch: number;
    readonly callId: string;
    /** The provider's delegation. Absent for a lookup Dan typed (W14): it has none, and none is made up. */
    readonly delegationId?: string;
    readonly tool: string;
    readonly effect: LiveWorkEffect;
  }[];
}

export type LiveControlResult =
  | {
    readonly status: 'applied';
    readonly stoppedCallIds: readonly string[];
    readonly receipt?: LiveStopReceipt;
    /** The same request id was answered before: this is the recorded answer, nothing was applied again. */
    readonly duplicate?: true;
  }
  | { readonly status: 'nothing_running'; readonly duplicate?: true }
  | { readonly status: 'rejected'; readonly reason: LiveControlRejection };

export type LiveWorkOutcome = 'running' | 'answered' | 'stopped' | 'share_ended' | 'session_ended' | 'detached' | 'detached_done';

/**
 * A host lookup adds `failed`. A provider call never has it: its `function_call_output` goes back to the model, which reads an `ok: false`
 * result as a recovery signal and answers Dan itself, so `answered` there means only that the model has the output (W14).
 */
export type LiveLookupOutcome = LiveWorkOutcome | 'failed';

/** How a host lookup's settlement ends. A failed lookup can still carry a mixed receipt for History. */
export type LiveLookupEnd = 'answered' | 'timeout' | 'failed' | 'abandoned';

/**
 * A confirmed change or verified partial readout can give the host words even when the provider failed. Never infer this from copy.
 * That internal receipt does not change the provider outcome, or say that the answer was saved or heard.
 */
export function lookupEnd(settlement: VoiceToolSettlement): LiveLookupEnd {
  if (settlement.kind !== 'output') return 'abandoned';
  if (settlement.visualAnswer) return 'answered';
  const { ok, outcome } = settlement.output;
  if (ok === true) return 'answered';
  const retained = settlement.retainedResult === 'confirmed_change' || settlement.retainedResult === 'partial_readout';
  if (retained && (outcome === 'failed' || outcome === 'timeout') && !settlement.output.uncertainEffect &&
    typeof settlement.output.answer === 'string' && settlement.output.answer.trim()) return 'answered';
  if (outcome === 'timeout') return 'timeout';
  return outcome === 'cancelled' || outcome === 'superseded' ? 'abandoned' : 'failed';
}

/** The receipt can be saved alongside a failed lookup without declaring the unresolved step answered. */
export function hasMixedReceipt(settlement: VoiceToolSettlement): boolean {
  if (settlement.kind !== 'output' || (settlement.output.outcome !== 'failed' && settlement.output.outcome !== 'timeout')) return false;
  return (settlement.retainedResult === 'mixed_change' || settlement.retainedResult === 'unverified_booking') &&
    settlement.output.uncertainEffect === true ||
    (settlement.retainedResult === 'partial_change' || settlement.retainedResult === 'failed_booking') && !settlement.output.uncertainEffect;
}

export interface LiveLedgerEntry {
  readonly epoch: number;
  readonly callId: string;
  readonly delegationId: string;
  readonly tool: string;
  outcome: LiveWorkOutcome;
  /** The tool finished after its call was already answered or the session ended: the result was dropped, never sent. */
  lateResultWithheld: boolean;
  /** The executor dispatched it (its own signal, as the adapter reads it). */
  dispatched: boolean;
  /**
   * The host's `resolveOwnerWords` stamped this very call (`words.windowsOrigin.liveWork` = this grant, epoch and call id) as the one
   * whose dispatch may start a device motion. Only then can a later device receipt confirm it without this transport having stopped
   * the call (W15). Absent for every other call, and for a stamp that names another grant, epoch or call.
   */
  mayMoveDevice?: true;
  /** Set once the work was stopped, or once a device receipt confirmed its motion; absent while it runs or when it finished by itself. */
  effect?: LiveWorkEffect;
  /** The device's own stop id, when a receipt confirmed the motion (the id a later draft names the stopped passage by). */
  receiptId?: string;
}

/**
 * A lookup Dan typed that the host asked on this grant's lane (W14), named by its own epoch and call id (`typed_<messageId>`, the host's
 * namespace, never the provider's). It has no `delegationId`: that is Foundry's, and nothing here invents one. `running` covers both
 * waiting on the lane and running; `dispatched` says which. A device receipt for a motion it started is recorded here and never sent
 * to the device, which reads an effect only for a provider call.
 */
export interface LiveHostLookup {
  readonly epoch: number;
  readonly callId: string;
  readonly tool: string;
  outcome: LiveLookupOutcome;
  /** The executor finished after Dan stopped the lookup: the result was dropped, never stored or spoken. */
  lateResultWithheld: boolean;
  /** The executor dispatched it (its own signal, as the executor reads it). */
  dispatched: boolean;
  /**
   * Set once Dan stopped the lookup, it failed, or a device receipt confirmed a motion it started stopped. A failure says nothing
   * about what it did first: `unconfirmed` once dispatched or reported uncertain.
   */
  effect?: LiveWorkEffect;
  /** The device's own stop id, when a receipt confirmed the motion. */
  receiptId?: string;
}

export type LiveMarkName =
  | 'connect.received'
  | 'session.created'
  | 'sideband.attached'
  | 'answer.returned'
  | 'sideband.dropped'
  | 'sideband.reattached'
  | 'work.dispatched'
  | 'work.detached'
  | 'stop.received'
  | 'stop.applied'
  | 'effect.reported'
  | 'share.revoke.sent'
  | 'share.stopped'
  | 'revoke.received'
  | 'revoke.applied'
  | 'session.resumed'
  | 'session.ended';

/** Server-side marks only. A fake clock proves their order; it never measures latency. */
export interface LiveTraceMark {
  readonly mark: LiveMarkName;
  readonly at: number;
  readonly origin: LiveOrigin;
  readonly epoch?: number;
}

export type LiveLifecycleEvent =
  | { readonly kind: 'ready'; readonly epoch: number; readonly video: boolean; readonly providerSessionId: string }
  | { readonly kind: 'degraded'; readonly epoch: number; readonly closeCode?: number }
  /** A sent `session.close` got no `session.closed`: the deadline passed, or the link was lost first. The host's close follows. */
  | { readonly kind: 'close_unconfirmed'; readonly epoch: number; readonly why: 'no_confirmation' | 'link_lost'; readonly closeCode?: number }
  | { readonly kind: 'recovered'; readonly epoch: number }
  | ({ readonly kind: 'reattach_failed'; readonly epoch: number; readonly attempt: number } & LiveAttachFailure)
  /** Dan's share of one source began (`ready` or his own `started`), ended on his word (`stopped`), or was withdrawn by the server (`revoked`). The end of the session says `ended`. */
  | { readonly kind: 'share'; readonly epoch: number; readonly source: LiveShareSource; readonly state: 'started' | 'stopped' | 'revoked' }
  | { readonly kind: 'fallback'; readonly epoch: number; readonly reason: LiveFallbackReason }
  | {
    readonly kind: 'ended';
    readonly epoch: number;
    readonly reason: LiveEndReason;
    readonly reconnectable: boolean;
    /** False when the sideband was down: the host should close the Foundry session itself or let it expire. */
    readonly closeSent: boolean;
    readonly unfinishedCallIds: readonly string[];
    /** Work that started and keeps running without this session; its answer goes to `onRetained`, never into a session. */
    readonly retainedCallIds: readonly string[];
  }
  | { readonly kind: 'usage'; readonly epoch: number; readonly closeReason?: string; readonly usage: Readonly<Record<string, unknown>> }
  /**
   * Foundry's own answer to an `appendContext` (quiet) or `appendSpoken` (spoken) event. `acknowledged` is "accepted for injection":
   * nothing says the model used it, spoke it, or that Dan heard it.
   */
  | {
    readonly kind: 'context';
    readonly epoch: number;
    readonly channel: LiveContextChannel;
    readonly eventId: string;
    readonly status: 'acknowledged' | 'refused';
    readonly code?: string;
  };

/** quiet: `session.thinking.append`, context the model keeps and does not answer. spoken: `session.commentary.append`, content to say aloud. */
export type LiveContextChannel = 'quiet' | 'spoken';

/**
 * sent: written to the sideband. queued: the sideband is down and the frame waits for it (dropped if the session ends first).
 * unavailable: no session that can take it (none yet, ended, revoked, or the wait queue is full). invalid: the event id or the text.
 * None of them means the model has read it, and for a spoken one none means it was said or heard.
 */
export type LiveContextOutcome = 'sent' | 'queued' | 'unavailable' | 'invalid';

export interface LiveTransportSnapshot {
  readonly jarvisSessionId: string;
  /** The grant this transport was made under: what a host scopes anything it delivers into the session to. */
  readonly grantId: string;
  readonly revoked: boolean;
  readonly failures: number;
  readonly epoch?: number;
  readonly phase?: 'connecting' | 'live' | 'degraded' | 'ended';
  readonly video: boolean;
  /** The source Dan is sharing now (at most one: the video has one sender): what the current epoch's offer declared, or his device started on a reserved video, less what he stopped, switched from or the server revoked. Empty once the epoch ends. */
  readonly sharing: readonly LiveShareSource[];
  readonly outbox: number;
  readonly ledger: readonly LiveLedgerEntry[];
  /** The host-typed lookups (W14), in the order they were asked. Bounded: only finished ones are forgotten, oldest first. */
  readonly lookups: readonly LiveHostLookup[];
  readonly delegations: readonly LiveDelegationSnapshot[];
  readonly orphanSessions: readonly string[];
  /** Where the transport's own close of each orphan stands; empty without `closeOrphan`. */
  readonly orphanCloses: readonly LiveOrphanClose[];
}

/** The call the host must verify before work starts, with the grant it was made under so the executor's own route can refuse a stale one. */
export interface LiveGrantedToolCall extends LiveToolCall {
  readonly grantId: string;
  readonly epoch: number;
}

/** The answer of work that outlived its session. It is for the host's own store (Chat); it is never sent into a Foundry session. */
export interface LiveRetainedResult {
  readonly epoch: number;
  readonly callId: string;
  readonly delegationId: string;
  readonly tool: string;
  readonly output: VoiceToolOutput;
}

/** A device receipt the host has matched to a Live call. Only the host's own receipt route can say this; the broker never infers it. */
export interface LiveEffectReport {
  readonly epoch: number;
  readonly callId: string;
  readonly effect: 'device_stopped' | 'device_not_stopped';
  readonly receiptId?: string;
}

/**
 * recorded: the first report for a call that can have one. duplicate: it already has one (the first wins, whatever its receipt id).
 * not_stopped: not eligible, so nothing was recorded and nothing was sent: the call was never stopped by this transport and has no
 * host stamp that it was dispatched to move a device (W15), it never dispatched, the report is `device_stopped` without a valid
 * receipt id (the call stays as it was), or the grant is revoked. unknown_work: no such call. Neither outcome is ever a claim about the device.
 */
export type LiveEffectOutcome = 'recorded' | 'duplicate' | 'not_stopped' | 'unknown_work';

/**
 * The durable write of one host-originated turn's answer (W14), given the settlement it follows. It runs inside the ask lane, so the
 * lane is held until it ends. It should not reject; one that does is reported and the lane is released.
 */
export type LiveAnswerHold = (settlement: VoiceToolSettlement, stopped?: () => boolean) => Promise<void>;

/**
 * What the host's own close of an orphaned Foundry session reached. `closed` only when Foundry confirmed it (`session.closed`);
 * everything else is `unconfirmed`, which is the host not knowing whether the session is over (it may have expired, or still be
 * open) and is never presented as closed. `closeLiveSession` (live-foundry-trial.ts) returns exactly this shape.
 */
export type LiveOrphanOutcome =
  | { readonly status: 'closed'; readonly reason?: string; readonly usage?: Readonly<Record<string, unknown>>; readonly attempts?: number }
  | { readonly status: 'unconfirmed'; readonly why: string; readonly attempts?: number; readonly httpStatus?: number };

/** One orphan and where its close stands. `closing` is not an outcome: nothing has been confirmed yet. */
export type LiveOrphanClose =
  | { readonly sessionId: string; readonly status: 'closing' }
  | ({ readonly sessionId: string } & LiveOrphanOutcome);

export interface LiveTransportOptions extends Pick<LiveDelegationAdapterOptions, 'continuation' | 'afterSupersede' | 'freeLaneOn'> {
  /** Only on a validated deliberate End, before this grant's runs are cancelled. */
  readonly captureBookingAnswers?: () => void;
  /** The adapter's `stopRunningWork`, with the epoch the lookup was made in: a later provider session may reuse its ids. */
  readonly stopRunningWork?: (identity: VoiceToolIdentity, tool: string, epoch: number) => void;
  readonly grant: LiveCallGrant;
  readonly session: LiveSessionPort;
  readonly sideband: LiveSidebandPort;
  readonly clock: LiveClock;
  readonly bounds: LiveBounds;
  /** Authored by the server alone, per grant; nothing from the device reaches the session object. It may read a saved setting first. */
  readonly sessionConfig: (grant: LiveCallGrant) => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>;
  readonly client: (frame: LiveFrame) => void;
  readonly executor: VoiceToolExecutor;
  /**
   * The Live-only function tools of one session epoch (G11 of the delegation adapter), built when that epoch opens so each knows its
   * own epoch number. They never reach `executor`.
   */
  readonly sideTools?: (epoch: number) => readonly LiveSideTool[];
  /** G1, with the grant and epoch added. Dan's own words and their source, never the model's paraphrase. */
  readonly resolveOwnerWords: (call: LiveGrantedToolCall, signal: AbortSignal) => Promise<LiveOwnerWordsResult> | LiveOwnerWordsResult;
  /** Delegations whose work depends on a shared source and ends with it. The host knows this; the transport does not guess. */
  readonly shareDependents?: (source: LiveShareSource) => readonly string[];
  /**
   * Disabled (W4a): no host sets it, because it has no proven production caller and nothing handles a refused write. When on, each
   * change of what Dan's device sends is also written to the live model as one quiet, factual record (`appendContext`), so frames it
   * already holds are not mistaken for the current source. It is no instruction.
   */
  readonly shareContext?: boolean;
  /** Default PROPOSED_RETAIN_ON. An empty set stops all work whenever a session ends. */
  readonly retainOn?: ReadonlySet<LiveEndReason>;
  readonly onRetained?: (result: LiveRetainedResult) => void;
  readonly observe?: (mark: LiveTraceMark) => void;
  readonly onLifecycle?: (event: LiveLifecycleEvent) => void;
  /**
   * A Foundry session that may still be open: created after its deadline passed, never attached, ended while the sideband link was
   * down so `session.close` could not be sent, or ended with a `session.close` Foundry never confirmed within `bounds.closeMs`.
   * Reported once per session. With `closeOrphan` the transport then closes it itself; without it the host does.
   */
  readonly onOrphan?: (sessionId: string) => void;
  /**
   * The host's close of one orphan (attach, `session.close`, wait for `session.closed`), bounded by its own injected clock: the
   * transport adds no deadline of its own and does not retry (the host's closer may, on `reattachDelaysMs`). Started once per orphan,
   * whenever the orphan is found, and it outlives `close()` and `revoke()`: an ended call is exactly when the session needs closing.
   * A rejection is `unconfirmed`.
   */
  readonly closeOrphan?: (sessionId: string) => Promise<LiveOrphanOutcome>;
  /** Where each `closeOrphan` ended. `closed` is Foundry's confirmation and nothing less. */
  readonly onOrphanSettled?: (sessionId: string, outcome: LiveOrphanOutcome) => void;
  readonly onError?: (error: unknown, where: 'client' | 'session' | 'sideband' | 'tool' | 'sink') => void;
}

export interface LiveTransport {
  connect(offer: LiveOffer): Promise<LiveConnectResult>;
  /** One `jarvis.live.*` control frame from the device. Always answered with one `jarvis.live.control.result` frame as well. */
  fromClient(frame: Readonly<Record<string, unknown>>): LiveControlResult;
  /**
   * Stop all for the host's own trusted signal, Dan's standalone spoken "Stop" (#2762): what `all_work` stops, with no control
   * frame and no `control.result`. The device learns of each stopped item from its `work.finished`.
   */
  stopAllWork(): LiveControlResult;
  /** Dan's grant is withdrawn: immediate, final, later connects are denied, and work kept past a lost session stops too. */
  revoke(): void;
  /** One shared source is withdrawn. Work that depends on it stops; other work and the audio stay. */
  revokeShare(source: LiveShareSource, reason?: string): void;
  /** The host's receipt route says what a device did about a call this transport stopped (W9). */
  reportEffect(report: LiveEffectReport): LiveEffectOutcome;
  /** Quiet context for the live session (W12): the channel itself asks for no reply and starts no work. The answer arrives as a `context` lifecycle event. */
  appendContext(content: string, eventId: string): LiveContextOutcome;
  /** Content the live model should say aloud, session-level (W13). Acknowledged is not spoken, and nothing says it was heard. */
  appendSpoken(content: string, eventId: string): LiveContextOutcome;
  /**
   * One host-originated `ask_jarvis` turn on this grant's one lane (W14). `abandoned` for any other tool or once revoked. `hold`, when
   * given, runs inside the lane once the turn has an answer (never for an abandoned one), and the lane is released when it ends.
   * While a call is live the turn is listed as a host lookup under its own call id, announced with `work.started`, and Dan's stop of
   * it (`retained_work`) resolves this promise `abandoned` at once; a call id already listed (running or finished) is refused.
   */
  askJarvis(run: VoiceToolRun, hold?: LiveAnswerHold): Promise<VoiceToolSettlement>;
  /**
   * The host answers a running, undispatched typed lookup itself (a typed stop it carried out): it ends completed and leaves the
   * lane. Nothing is sent for a lookup that is not listed, already dispatched or ended.
   */
  answerLookup(callId: string): void;
  snapshot(): LiveTransportSnapshot;
  /** Resolves once every `closeOrphan` started so far has ended (so a host that closes the transport can wait before it exits). Never rejects. */
  settled(): Promise<void>;
  close(): void;
}

const MAX_SDP_CHARS = 65_536;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
/** `event_id` prefix of a running lookup's progress note, so the host can log what Foundry answered. */
export const LIVE_PROGRESS_EVENT_PREFIX = 'progress_';
const CONTROL_TYPES: ReadonlySet<string> = new Set(['jarvis.live.stop', 'jarvis.live.share', 'jarvis.live.hangup']);
const FOUNDRY_CLOSE: Readonly<Record<string, LiveEndReason>> = {
  close_requested: 'foundry_closed',
  expired: 'expired',
  content: 'content',
  remote_hangup: 'peer_lost',
  connection_lost: 'peer_lost',
};
const NOT_RECONNECTABLE: ReadonlySet<LiveEndReason> = new Set(['hangup', 'revoked', 'content', 'replaced']);
// Foundry itself said the session is over (`session.closed`: closed on request, expired, content, or its media connection ended),
// so there is nothing to close. This is only ever reached from that event; a silent or refused sideband never counts (W6a).
const SESSION_ALREADY_OVER: ReadonlySet<LiveEndReason> = new Set(['foundry_closed', 'content', 'peer_lost', 'expired']);

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

// Read through a function so a check after an await is not narrowed by what the epoch was before it.
const hasEnded = (epoch: { readonly phase: string }): boolean => epoch.phase === 'ended';

const sections = (sdp: string): readonly { readonly kind: string; readonly active: boolean }[] =>
  [...sdp.matchAll(/^m=([a-z]+) (\d+) /gmu)].map(match => ({ kind: match[1] ?? '', active: match[2] !== '0' }));

/** What the provider's answer does with video: the media section's direction, else the session's, else sendrecv (RFC 8866). */
function answerVideoDirection(sdp: string): LiveAnswerVideoDirection {
  const parts = sdp.split(/^(?=m=)/mu);
  const video = parts.find(part => part.startsWith('m=video '));
  if (!video) return 'missing';
  if (video.startsWith('m=video 0 ')) return 'rejected';
  const direction = (part = '') => /^a=(sendrecv|sendonly|recvonly|inactive)\r?$/mu.exec(part)?.[1] as LiveAnswerVideoDirection | undefined;
  return direction(video) ?? direction(parts.find(part => !part.startsWith('m='))) ?? 'sendrecv';
}

/** Only what a call needs: one audio section, at most one video and one data channel, nothing else, bounded in size. */
function inspectOffer(sdp: unknown): { readonly ok: true; readonly video: boolean } | { readonly ok: false } {
  if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_SDP_CHARS || !sdp.startsWith('v=0')) return { ok: false };
  const found = sections(sdp);
  const count = (kind: string) => found.filter(section => section.kind === kind).length;
  if (found.some(section => !['audio', 'video', 'application'].includes(section.kind))) return { ok: false };
  if (count('audio') !== 1 || count('video') > 1 || count('application') > 1) return { ok: false };
  if (!found.some(section => section.kind === 'audio' && section.active)) return { ok: false };
  return { ok: true, video: found.some(section => section.kind === 'video' && section.active) };
}

type Bounded<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: 'deadline' | 'error'; readonly error?: unknown };

/** Runs external work under a deadline and an abort. A result that arrives after the deadline goes to `onLate`, never to the caller. */
function bounded<T>(clock: LiveClock, ms: number, run: (signal: AbortSignal) => Promise<T>, onLate: (value: T) => void): Promise<Bounded<T>> {
  const controller = new AbortController();
  return new Promise(resolve => {
    let done = false;
    const cancel = clock.after(ms, () => {
      if (done) return;
      done = true;
      controller.abort();
      resolve({ ok: false, reason: 'deadline' });
    });
    let started: Promise<T>;
    try {
      started = run(controller.signal);
    } catch (error) {
      started = Promise.reject(error);
    }
    void started.then(
      value => {
        if (done) return onLate(value);
        done = true;
        cancel();
        resolve({ ok: true, value });
      },
      (error: unknown) => {
        if (done) return;
        done = true;
        cancel();
        resolve({ ok: false, reason: 'error', error });
      },
    );
  });
}

interface Epoch {
  readonly n: number;
  phase: 'connecting' | 'live' | 'degraded' | 'ended';
  readonly adapter: LiveDelegationAdapter;
  sessionId: string | undefined;
  link: LiveSidebandLink | undefined;
  linkGen: number;
  readonly outbox: LiveFrame[];
  readonly timers: Set<() => void>;
  readonly known: Set<string>;
  /** Ids of context events written and not yet answered by Foundry. Bounded; dropped with the epoch. */
  readonly contextPending: Map<string, LiveContextChannel>;
  video: boolean;
  /** What this epoch's offer declared Dan was sharing, while the declaration stands (W4). */
  declared: LiveShareSource | undefined;
  /** The sources the offer's reserved video may start, while that consent stands (W4). */
  readonly reserved: Set<LiveShareSource>;
  /** At most one source: the video has one sender. */
  readonly sharing: Set<LiveShareSource>;
  /** How many share records this epoch wrote to the model (`shareContext`); the count makes each event id its own. */
  shareNotes: number;
  stopReason: 'stopped' | 'share_ended' | undefined;
  /** Ends the wait for `session.closed` after a sent `session.close`; no argument means it arrived. */
  closeWait: ((why?: 'no_confirmation' | 'link_lost', closeCode?: number) => void) | undefined;
}

/** Work that outlived its session, owned by the transport until it finishes or is stopped. */
interface RetainedCall {
  readonly call: LiveDetachedCall;
  readonly entry: LiveLedgerEntry;
}

/** One host-typed lookup the transport lists (W14): its public view, the abort that reaches its executor, and the host's wait. */
interface HostLookupState {
  readonly lookup: LiveHostLookup;
  replyStopped?: true;
  readonly own: AbortController;
  /** Resolves the host's wait `abandoned` the moment Dan's stop is applied, without the executor's cooperation. */
  readonly release: () => void;
}

type RecordedOutcome = Exclude<LiveControlResult, { readonly status: 'rejected' }>;

const asText = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

/** Waits for the turn's answer write, or for the turn's own signal to abort, whichever comes first. The write is never cancelled. */
async function holdLane(signal: AbortSignal, hold: LiveAnswerHold, settlement: VoiceToolSettlement, onError: (error: unknown) => void): Promise<void> {
  let written: Promise<void>;
  try {
    written = hold(settlement);
  } catch (error) {
    written = Promise.reject(error);
  }
  let stopWatching: () => void = () => undefined;
  const aborted = new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    const listener = () => resolve();
    signal.addEventListener('abort', listener, { once: true });
    stopWatching = () => signal.removeEventListener('abort', listener);
  });
  try {
    // A write that an abort left behind and that fails later is still reported (once), and is never cancelled.
    await Promise.race([written.catch(onError), aborted]);
  } finally {
    stopWatching();
  }
}

/** What a request id answered: type and target only, so a retry matches and a reused id for something else does not. */
function fingerprint(frame: Readonly<Record<string, unknown>>): string {
  const target = record(frame.target);
  return JSON.stringify([
    asText(frame.type),
    asText(target?.kind),
    asText(target?.delegationId),
    asText(target?.epoch),
    asText(target?.callId),
    asText(frame.source),
    asText(frame.state),
  ]);
}

export function createLiveTransport(options: LiveTransportOptions): LiveTransport {
  const { grant, clock, bounds } = options;
  const ledger = new Map<string, LiveLedgerEntry>();
  const stoppedReplies = new WeakSet<LiveLedgerEntry>();
  const retained = new Map<string, RetainedCall>();
  const requests = new Map<string, { readonly fingerprint: string; readonly outcome: RecordedOutcome }>();
  const allowedVideo = new Set<LiveShareSource>(grant.video);
  const orphans: string[] = [];
  const orphanCloses = new Map<string, LiveOrphanClose>();
  const closing = new Set<Promise<void>>();
  const retainOn = options.retainOn ?? PROPOSED_RETAIN_ON;
  // One `ask_jarvis` lane for the whole grant, not per session: PI holds one turn per session (G9), so work kept from a lost
  // session and the next session's request must queue behind each other, not replace each other.
  const holds = new WeakMap<VoiceToolRun, LiveAnswerHold>();
  // The host's own lookups (W14) by call id: a namespace of its own, apart from the ledger of the provider's calls.
  const lookups = new Map<string, HostLookupState>();
  const lookupOf = new WeakMap<VoiceToolRun, HostLookupState>();
  let connecting: { readonly sdp: string; readonly share: LiveShareSource | undefined; readonly reserveVideo: boolean; readonly promise: Promise<LiveConnectResult> } | undefined;
  let current: Epoch | undefined;
  let epochCount = 0;
  let failures = 0;
  let revoked = false;

  const mark = (name: LiveMarkName, epoch?: { readonly n: number }) =>
    options.observe?.({ mark: name, at: clock.now(), origin: grant.origin, ...(epoch ? { epoch: epoch.n } : {}) });

  // Frames about a call carry the epoch the call was made in, not the current one, so a device names kept work as it was announced.
  const toClient = (epoch: number, frame: Record<string, unknown>) => {
    try {
      options.client({ ...frame, jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch });
    } catch (error) {
      options.onError?.(error, 'client');
    }
  };

  const closeQuietly = (link: LiveSidebandLink) => {
    try { link.close(); } catch (error) { options.onError?.(error, 'sideband'); }
  };

  // A host lookup ends once, by itself or by Dan's stop, and the device is told once. Nothing is announced for a lookup that already ended.
  const closeLookup = (state: HostLookupState, outcome: LiveLookupOutcome, uncertain = false) => {
    if (state.lookup.outcome !== 'running') return;
    state.lookup.outcome = outcome;
    if (outcome === 'failed') state.lookup.effect = state.lookup.dispatched || uncertain ? 'unconfirmed' : 'never_started';
    toClient(state.lookup.epoch, { type: 'jarvis.live.work.finished', callId: state.lookup.callId, outcome });
  };

  // What the device is told when a lookup's settlement arrives: an answer only for a successful result. A timeout or a failure is
  // `failed` (the typed reply keeps its own, single `reply.unavailable` for the timeout), and one that carries no answer for a reason
  // that was not Dan's stop is the end of the session, as an abandoned settlement always was. A result that was not a success and
  // arrives after the host's own signal ended the lookup is that end as well: a cancellation wins over a failure it caused.
  const endOf = (settlement: VoiceToolSettlement, aborted: boolean): { readonly outcome: LiveLookupOutcome; readonly uncertain: boolean } => {
    const end = lookupEnd(settlement);
    return {
      outcome: end === 'answered' ? 'answered' : end === 'abandoned' || aborted ? 'session_ended' : 'failed',
      uncertain: settlement.kind === 'output' && settlement.output.uncertainEffect === true,
    };
  };

  const lane = handOffToPi(serializeAskJarvis({
    async execute(run) {
      const state = lookupOf.get(run);
      const settlement = await options.executor.execute(run);
      if (state?.lookup.outcome === 'stopped') {
        // Dan stopped it: whatever the executor finishes with now is dropped. The host's wait has already ended, and nothing is written.
        state.lookup.lateResultWithheld = true;
        return { kind: 'abandoned' };
      }
      // The lookup has its answer before the write starts, so a stop that arrives during the write finds nothing running.
      if (state) {
        const { outcome, uncertain } = endOf(settlement, run.signal.aborted);
        closeLookup(state, outcome, uncertain);
      }
      const hold = holds.get(run);
      if (hold && settlement.kind === 'output') await holdLane(run.signal, hold, settlement, error => options.onError?.(error, 'tool'));
      return settlement;
    },
    arrive: run => options.executor.arrive?.(run),
  }, options.freeLaneOn ? { freeLaneOn: options.freeLaneOn } : {}));

  // A session is reported once, however many paths find it unclosed, and the host's close of it is started once.
  const orphan = (sessionId: string) => {
    if (orphans.includes(sessionId)) return;
    orphans.push(sessionId);
    options.onOrphan?.(sessionId);
    if (!options.closeOrphan) return;
    const run = cleanOrphan(options.closeOrphan, sessionId);
    closing.add(run);
    void run.then(() => closing.delete(run));
  };

  // Never claims a close Foundry did not confirm: a rejected closer is `unconfirmed`, and `closing` stays visible for as long as the
  // closer has not answered. Never rejects, so a failing host callback cannot become an unhandled rejection.
  const cleanOrphan = async (closer: (sessionId: string) => Promise<LiveOrphanOutcome>, sessionId: string): Promise<void> => {
    orphanCloses.set(sessionId, { sessionId, status: 'closing' });
    let outcome: LiveOrphanOutcome;
    try {
      outcome = await closer(sessionId);
    } catch (error) {
      outcome = { status: 'unconfirmed', why: 'close_failed' };
      try { options.onError?.(error, 'session'); } catch { /* the host's reporter failed; the outcome is still recorded below */ }
    }
    orphanCloses.set(sessionId, { sessionId, ...outcome });
    try {
      options.onOrphanSettled?.(sessionId, outcome);
    } catch (error) {
      try { options.onError?.(error, 'sink'); } catch { /* nothing left to tell */ }
    }
  };

  const later = (epoch: Epoch, ms: number, run: () => void) => {
    const cancel = clock.after(ms, () => {
      epoch.timers.delete(cancel);
      run();
    });
    epoch.timers.add(cancel);
  };

  const ledgerKey = (epoch: number, callId: string) => `${epoch}/${callId}`;
  // Per-epoch cancellers of "the device must confirm the share is released" deadlines.
  const shareAcks = new WeakMap<Epoch, Map<LiveShareSource, () => void>>();

  // The server aborting a call is never "the motion stopped" (W9): a dispatched call is only `unconfirmed`. A device receipt already
  // recorded for the call (W15) is a fact the stop does not undo.
  const markStopped = (entry: LiveLedgerEntry | LiveHostLookup, outcome: 'stopped' | 'share_ended' | 'session_ended') => {
    entry.outcome = outcome;
    if (entry.effect !== 'device_stopped') entry.effect = entry.dispatched ? 'unconfirmed' : 'never_started';
  };

  // Reads the host's own stamp of the call that may move a device (W15). Exactly this grant, epoch and call is `stamped`. A stamp
  // naming anything else (a sibling grant, another epoch or call, or no name at all) is a host mistake and earns nothing: it is
  // reported to the host, and taken off the words, so no motion can be registered on the device side under a name that is not this
  // call's (and no sibling grant's receipt route can adopt it).
  const readStamp = (owner: LiveOwnerWordsResult, epoch: number, callId: string): { readonly owner: LiveOwnerWordsResult; readonly stamped: boolean } => {
    if (owner.kind !== 'final') return { owner, stamped: false };
    const origin = record(owner.words.windowsOrigin);
    if (!origin || !('liveWork' in origin)) return { owner, stamped: false };
    const work = record(origin.liveWork);
    if (work && work.liveGrantId === grant.grantId && work.epoch === epoch && work.callId === callId) return { owner, stamped: true };
    options.onError?.(new Error('the Live work stamp names another grant, epoch or call'), 'tool');
    const unstamped = { ...origin };
    delete unstamped.liveWork;
    return { owner: { kind: 'final', words: { ...owner.words, windowsOrigin: unstamped } as unknown as LiveOwnerWords }, stamped: false };
  };

  const finished = (entry: LiveLedgerEntry) =>
    toClient(entry.epoch, { type: 'jarvis.live.work.finished', delegationId: entry.delegationId, callId: entry.callId, outcome: entry.outcome });

  const settleLedger = (epoch: Epoch, frame: LiveFrame) => {
    const item = record(frame.item);
    if (frame.type !== 'response.item.create' || item?.type !== 'function_call_output' || typeof item.call_id !== 'string') return;
    const entry = ledger.get(ledgerKey(epoch.n, item.call_id));
    if (!entry || entry.outcome !== 'running') return;
    if (epoch.stopReason) markStopped(entry, epoch.stopReason);
    else entry.outcome = 'answered';
    finished(entry);
  };

  const dependsOnShare = (delegationId: string) =>
    (['camera', 'screen'] as const).some(source => options.shareDependents?.(source).includes(delegationId) ?? false);

  // Work kept past its session ends here: Dan's stop, the grant, or the transport. Its answer is then never handed on.
  const stopRetained = (key: string, outcome: 'stopped' | 'share_ended' | 'session_ended'): LiveLedgerEntry | undefined => {
    const kept = retained.get(key);
    if (!kept || !kept.call.stop()) return undefined;
    retained.delete(key);
    markStopped(kept.entry, outcome);
    finished(kept.entry);
    return kept.entry;
  };

  const stopAllRetained = (outcome: 'stopped' | 'session_ended'): readonly LiveLedgerEntry[] =>
    [...retained.keys()].flatMap(key => stopRetained(key, outcome) ?? []);

  // The one hand-off of kept work: the host's own store. Never a Foundry session, whose call ids a new session does not know (W7).
  const finishRetained = (epoch: number, callId: string, output: VoiceToolOutput) => {
    const key = ledgerKey(epoch, callId);
    const kept = retained.get(key);
    if (!kept) return;
    retained.delete(key);
    kept.entry.outcome = 'detached_done';
    finished(kept.entry);
    try {
      options.onRetained?.({ epoch, callId, delegationId: kept.entry.delegationId, tool: kept.entry.tool, output });
    } catch (error) {
      options.onError?.(error, 'sink');
    }
  };

  const queue = (epoch: Epoch, frame: LiveFrame) => {
    if (epoch.outbox.length >= bounds.maxOutbox) return end(epoch, 'outbox_overflow');
    epoch.outbox.push(frame);
  };

  // Frames owed to Foundry: sent when the sideband is up, kept (bounded) while it is not, dropped once the epoch has ended.
  // A frame that is only worth sending now (`keep` false) is dropped when its send fails, never sent after a recovery.
  const outbound = (epoch: Epoch, frame: LiveFrame, keep = true) => {
    settleLedger(epoch, frame);
    if (epoch.phase === 'ended') return;
    if (epoch.phase === 'live' && epoch.link) {
      try {
        epoch.link.send(frame);
        return;
      } catch (error) {
        options.onError?.(error, 'sideband');
        if (keep) queue(epoch, frame);
        degrade(epoch);
        return;
      }
    }
    if (keep) queue(epoch, frame);
  };

  const flush = (epoch: Epoch) => {
    const pending = epoch.outbox.splice(0);
    for (const [index, frame] of pending.entries()) {
      try {
        epoch.link?.send(frame);
      } catch (error) {
        options.onError?.(error, 'sideband');
        epoch.outbox.unshift(...pending.slice(index));
        degrade(epoch);
        return;
      }
    }
  };

  // Foundry's answer to a context event, matched by the id this transport wrote and by the ack type of the channel it was sent on.
  // An unmatched id is none of this module's business.
  const ACK_TYPE: Readonly<Record<LiveContextChannel, string>> = { quiet: 'session.thinking.appended', spoken: 'session.commentary.appended' };
  const answerContext = (epoch: Epoch, event: Record<string, unknown>): boolean => {
    const refusal = event.type === 'error' ? record(event.error) : undefined;
    const id = refusal ? refusal.client_event_id : event.client_event_id;
    if (typeof id !== 'string') return false;
    const channel = epoch.contextPending.get(id);
    if (!channel || (!refusal && event.type !== ACK_TYPE[channel])) return false;
    epoch.contextPending.delete(id);
    const code = typeof refusal?.code === 'string' ? refusal.code : undefined;
    options.onLifecycle?.({ kind: 'context', epoch: epoch.n, channel, eventId: id, status: refusal ? 'refused' : 'acknowledged', ...(code ? { code } : {}) });
    return true;
  };

  const APPEND_TYPE: Readonly<Record<LiveContextChannel, string>> = { quiet: 'session.thinking.append', spoken: 'session.commentary.append' };
  const append = (channel: LiveContextChannel, content: string, eventId: string, keep = true): LiveContextOutcome => {
    if (content.trim().length === 0 || !ID_PATTERN.test(eventId)) return 'invalid';
    const epoch = current;
    if (revoked || !epoch || (epoch.phase !== 'live' && epoch.phase !== 'degraded')) return 'unavailable';
    // An id already awaiting its answer is a retry of the same event: it is not written twice.
    if (epoch.contextPending.has(eventId)) return 'invalid';
    // Context never ends a session: a full wait queue refuses it instead of overflowing.
    if (epoch.phase === 'degraded' && epoch.outbox.length >= bounds.maxOutbox) return 'unavailable';
    for (const oldest of epoch.contextPending.keys()) {
      if (epoch.contextPending.size < bounds.maxRequestRecords) break;
      epoch.contextPending.delete(oldest);
    }
    epoch.contextPending.set(eventId, channel);
    const wasLive = epoch.phase === 'live';
    outbound(epoch, { type: APPEND_TYPE[channel], event_id: eventId, delegation_id: null, content }, keep);
    return wasLive && epoch.phase === 'live' ? 'sent' : 'queued';
  };

  // A running lookup's progress note (W13): said in the session it was asked in, while that session is up, or not at all. `asOf`
  // is the count of Dan's "stop speaking" taps when the lookup was listed: one since then keeps its note unsaid.
  let progressNotes = 0;
  let speechStops = 0;
  // A model call is listed before the host has stored the owner's words, so its count cannot be read when it is run.
  const speechStopsAtListing = new WeakMap<LiveLedgerEntry, number>();
  const sayProgress = (epoch: number, asOf: number, note: string) => {
    if (current?.n !== epoch || current.phase !== 'live' || asOf !== speechStops) return;
    progressNotes += 1;
    append('spoken', note, `${LIVE_PROGRESS_EVENT_PREFIX}${epoch}_${progressNotes}`, false);
  };

  const handlersFor = (epoch: Epoch, gen: number): LiveSidebandHandlers => ({
    epoch: epoch.n,
    // A late or replaced link is ignored by generation, whatever it still says.
    event: event => { if (epoch.linkGen === gen) onFoundryEvent(epoch, event); },
    dropped: (_reason, closeCode) => {
      if (epoch.linkGen !== gen) return;
      // A lost link can no longer deliver `session.closed`, so the host's close starts now instead of at the deadline.
      if (epoch.closeWait) epoch.closeWait('link_lost', closeCode);
      else degrade(epoch, closeCode);
    },
  });

  // A sent `session.close` closes nothing until `session.closed`: a missed one is reported and handed to the host's close. `settled()`
  // does not cover this wait, whose bound is as long as the whole shutdown deadline.
  const awaitClosed = (epoch: Epoch, link: LiveSidebandLink) => {
    const sessionId = epoch.sessionId;
    const settleWait = (why?: 'no_confirmation' | 'link_lost', closeCode?: number) => {
      if (epoch.closeWait !== settleWait) return;
      epoch.closeWait = undefined;
      cancel();
      if (!why) return;
      closeQuietly(link);
      options.onLifecycle?.({ kind: 'close_unconfirmed', epoch: epoch.n, why, ...(closeCode === undefined ? {} : { closeCode }) });
      if (sessionId) orphan(sessionId);
    };
    const cancel = clock.after(bounds.closeMs, () => settleWait('no_confirmation'));
    epoch.closeWait = settleWait;
  };

  const onFoundryEvent = (epoch: Epoch, event: Record<string, unknown>) => {
    if (event.type === 'session.usage.updated') {
      const latest = record(event.usage);
      if (latest) options.onLifecycle?.({ kind: 'usage', epoch: epoch.n, usage: latest });
      return;
    }
    if (event.type === 'session.closed') {
      const reason = typeof event.reason === 'string' ? event.reason : undefined;
      const final = record(event.usage);
      if (epoch.phase !== 'ended') end(epoch, (reason && FOUNDRY_CLOSE[reason]) || 'foundry_closed');
      // Reported even when Foundry sent no `usage` or no `reason`: `session.closed` is the only per-session confirmation that the provider closed the session.
      options.onLifecycle?.({ kind: 'usage', epoch: epoch.n, closeReason: reason ?? 'unknown', usage: final ?? {} });
      epoch.closeWait?.();
      if (epoch.link) closeQuietly(epoch.link);
      return;
    }
    if (epoch.phase === 'ended') return;
    if (answerContext(epoch, event)) return;
    const signal = epoch.adapter.receive(event);
    if (signal.kind === 'delegation' || signal.kind === 'tool_call') epoch.known.add(signal.delegationId);
  };

  function degrade(epoch: Epoch, closeCode?: number) {
    if (epoch.phase !== 'live') return;
    epoch.phase = 'degraded';
    epoch.linkGen += 1;
    if (epoch.link) closeQuietly(epoch.link);
    epoch.link = undefined;
    mark('sideband.dropped', epoch);
    toClient(epoch.n, { type: 'jarvis.live.state', state: 'degraded' });
    options.onLifecycle?.({ kind: 'degraded', epoch: epoch.n, ...(closeCode === undefined ? {} : { closeCode }) });
    scheduleReattach(epoch, 0);
  }

  function scheduleReattach(epoch: Epoch, attempt: number) {
    if (epoch.phase !== 'degraded') return;
    const delay = bounds.reattachDelaysMs[attempt];
    if (delay === undefined) return end(epoch, 'sideband_lost');
    later(epoch, delay, () => { void reattach(epoch, attempt); });
  }

  async function reattach(epoch: Epoch, attempt: number) {
    if (epoch.phase !== 'degraded' || !epoch.sessionId) return;
    epoch.linkGen += 1;
    const gen = epoch.linkGen;
    const watch = watchAttach(clock);
    const result = await bounded(clock, bounds.attachMs, signal => options.sideband.attach(epoch.sessionId as string, { ...handlersFor(epoch, gen), stage: watch.stage }, signal), closeQuietly);
    if (epoch.phase !== 'degraded' || epoch.linkGen !== gen) {
      if (result.ok) closeQuietly(result.value);
      return;
    }
    if (!result.ok) {
      epoch.linkGen += 1;
      options.onLifecycle?.({ kind: 'reattach_failed', epoch: epoch.n, attempt: attempt + 1, ...watch.failure(result.reason === 'deadline' ? undefined : { error: result.error }) });
      return scheduleReattach(epoch, attempt + 1);
    }
    epoch.link = result.value;
    epoch.phase = 'live';
    mark('sideband.reattached', epoch);
    toClient(epoch.n, { type: 'jarvis.live.state', state: 'live' });
    options.onLifecycle?.({ kind: 'recovered', epoch: epoch.n });
    flush(epoch);
  }

  function end(epoch: Epoch, reason: LiveEndReason, notify = true) {
    if (epoch.phase === 'ended') return;
    epoch.phase = 'ended';
    // The end of the epoch is the end of what it shared; the `ended` event below says so, so no `share` event is sent per source.
    epoch.sharing.clear();
    // Same tick: nothing the tools finish from here on is sent, stored or spoken into this session. A call kept by `retainOn`
    // keeps running and answers to `onRetained`; every other unfinished call is stopped and its late result dropped.
    const retaining = retainOn.has(reason);
    const kept = epoch.adapter.detach(retaining ? (identity => !dependsOnShare(identity.delegationId)) : () => false);
    for (const cancel of epoch.timers) cancel();
    epoch.timers.clear();
    epoch.outbox.length = 0;
    epoch.contextPending.clear();
    const unfinished: string[] = [];
    const retainedIds: string[] = [];
    for (const call of kept) {
      const entry = ledger.get(ledgerKey(epoch.n, call.identity.callId));
      if (!entry) continue;
      entry.outcome = 'detached';
      retained.set(ledgerKey(epoch.n, entry.callId), { call, entry });
      retainedIds.push(entry.callId);
      mark('work.detached', epoch);
    }
    for (const entry of ledger.values()) {
      if (entry.epoch !== epoch.n || entry.outcome !== 'running') continue;
      // Work that depended on a share ended with the media it was looking at; the rest of it ended with the session.
      markStopped(entry, retaining && dependsOnShare(entry.delegationId) ? 'share_ended' : 'session_ended');
      unfinished.push(entry.callId);
    }
    let closeSent = false;
    const link = epoch.link;
    const sessionOver = SESSION_ALREADY_OVER.has(reason);
    if (link) {
      if (sessionOver) {
        closeQuietly(link);
        epoch.link = undefined;
      } else {
        try {
          link.send({ type: 'session.close' });
          closeSent = true;
          // The link stays up for the final `session.closed` (its usage), then is closed on arrival, at the deadline or when it is
          // lost. Without that event the session is unconfirmed, so it is reported like any other that may still be open.
          awaitClosed(epoch, link);
        } catch (error) {
          options.onError?.(error, 'sideband');
          closeQuietly(link);
        }
      }
    }
    // The session may still be open: the end could not tell Foundry (no sideband link) and nothing confirms it is over.
    if (!closeSent && !sessionOver && epoch.sessionId) orphan(epoch.sessionId);
    if (!notify) return;
    const reconnectable = !NOT_RECONNECTABLE.has(reason);
    mark('session.ended', epoch);
    toClient(epoch.n, { type: 'jarvis.live.session.ended', reason, reconnectable, retainedCallIds: retainedIds });
    options.onLifecycle?.({ kind: 'ended', epoch: epoch.n, reason, reconnectable, closeSent, unfinishedCallIds: unfinished, retainedCallIds: retainedIds });
  }

  const openEpoch = (declared: LiveShareSource | undefined, reserved: boolean): Epoch => {
    epochCount += 1;
    const n = epochCount;
    const tracked: VoiceToolExecutor = {
      async execute(run) {
        const entry = ledger.get(ledgerKey(n, run.request.callId));
        const asOf = (entry && speechStopsAtListing.get(entry)) ?? speechStops;
        const settlement = await lane.execute({
          ...run,
          replyStopped: () => !entry || stoppedReplies.has(entry),
          progress: note => {
            if (entry?.outcome === 'running' && run.isCurrent()) sayProgress(n, asOf, note);
          },
          dispatched: () => {
            if (entry && !entry.dispatched) {
              entry.dispatched = true;
              mark('work.dispatched', { n });
            }
            run.dispatched();
          },
        });
        // A kept call is not late: its answer is the retained one. Anything else already answered or stopped is dropped.
        if (entry && entry.outcome !== 'running' && entry.outcome !== 'detached') entry.lateResultWithheld = true;
        return settlement;
      },
    };
    const adapter = createLiveDelegationAdapter({
      executor: tracked,
      // The lane above is the transport's; a second one per session would let kept work and the next session's request overlap.
      serializeAskJarvis: false,
      send: frame => outbound(epoch, frame),
      onDetached: (identity, _tool, output) => finishRetained(n, identity.callId, output),
      // The device learns of work when its call set is released, with the id it must name to stop it.
      resolveOwnerWords: (call, signal) => {
        const entry: LiveLedgerEntry = {
          epoch: n,
          callId: call.identity.callId,
          delegationId: call.identity.delegationId,
          tool: call.tool,
          outcome: 'running',
          lateResultWithheld: false,
          dispatched: false,
        };
        ledger.set(ledgerKey(n, entry.callId), entry);
        speechStopsAtListing.set(entry, speechStops);
        toClient(n, { type: 'jarvis.live.work.started', delegationId: entry.delegationId, callId: entry.callId, tool: entry.tool });
        const owner = options.resolveOwnerWords({ ...call, grantId: grant.grantId, epoch: n }, signal);
        const noted = (words: LiveOwnerWordsResult) => {
          const read = readStamp(words, n, entry.callId);
          if (read.stamped) entry.mayMoveDevice = true;
          return read.owner;
        };
        return owner instanceof Promise ? owner.then(noted) : noted(owner);
      },
      ...(options.continuation ? { continuation: options.continuation } : {}),
      ...(options.afterSupersede ? { afterSupersede: options.afterSupersede } : {}),
      ...(options.stopRunningWork ? { stopRunningWork: (identity: VoiceToolIdentity, tool: string) => options.stopRunningWork!(identity, tool, n) } : {}),
      ...(options.sideTools ? { sideTools: options.sideTools(n) } : {}),
      onError: error => options.onError?.(error, 'tool'),
    });
    const epoch: Epoch = {
      n,
      phase: 'connecting',
      adapter,
      sessionId: undefined,
      link: undefined,
      linkGen: 0,
      outbox: [],
      timers: new Set(),
      known: new Set(),
      contextPending: new Map(),
      video: false,
      declared,
      reserved: new Set(reserved ? ['camera', 'screen'] : []),
      sharing: new Set(),
      shareNotes: 0,
      stopReason: undefined,
      closeWait: undefined,
    };
    return epoch;
  };

  const abandon = (epoch: Epoch, reason: LiveFallbackReason): LiveConnectResult => {
    failures += 1;
    end(epoch, 'connect_failed', false);
    options.onLifecycle?.({ kind: 'fallback', epoch: epoch.n, reason });
    return { status: 'fallback', reason };
  };

  const superseded = (): LiveConnectResult => ({ status: 'denied', reason: revoked ? 'revoked' : 'replaced' });

  const stopWork = (epoch: Epoch, reason: 'stopped' | 'share_ended', delegationIds?: readonly string[]): readonly string[] => {
    epoch.stopReason = reason;
    try {
      if (!delegationIds) return epoch.adapter.supersede();
      return delegationIds.flatMap(delegationId => (epoch.known.has(delegationId) ? epoch.adapter.supersede({ delegationId }) : []));
    } finally {
      epoch.stopReason = undefined;
    }
  };

  const result = (frame: Readonly<Record<string, unknown>>, outcome: LiveControlResult): LiveControlResult => {
    const requestId = typeof frame.requestId === 'string' && ID_PATTERN.test(frame.requestId) ? frame.requestId : undefined;
    toClient(current?.n ?? 0, {
      type: 'jarvis.live.control.result',
      for: typeof frame.type === 'string' ? frame.type.slice(0, 64) : 'unknown',
      ...(requestId ? { requestId } : {}),
      result: outcome,
    });
    return outcome;
  };
  const rejected = (reason: LiveControlRejection): LiveControlResult => ({ status: 'rejected', reason });

  // A stopped call is `unconfirmed` unless it never dispatched: the receipt never claims the motion stopped (W9).
  const workReceipt = (entries: readonly (LiveLedgerEntry | LiveHostLookup)[]): LiveStopReceipt => ({
    scope: 'work',
    workTouched: true,
    calls: entries.map(entry => ({
      epoch: entry.epoch,
      callId: entry.callId,
      ...('delegationId' in entry ? { delegationId: entry.delegationId } : {}),
      tool: entry.tool,
      effect: entry.effect ?? 'unconfirmed',
    })),
  });

  const stoppedResult = (entries: readonly (LiveLedgerEntry | LiveHostLookup)[]): LiveControlResult => (entries.length === 0
    ? { status: 'nothing_running' }
    // A provider call and a host lookup can share a call id; each is its own executor and its own receipt line, so the id is listed once.
    : { status: 'applied', stoppedCallIds: [...new Set(entries.map(entry => entry.callId))], receipt: workReceipt(entries) });

  const entriesOf = (epoch: Epoch, callIds: readonly string[]): readonly LiveLedgerEntry[] =>
    callIds.flatMap(callId => ledger.get(ledgerKey(epoch.n, callId)) ?? []);

  // Dan's stop of one host lookup (W14). Only a lookup still running is stopped: one that already has its answer (even if the write is
  // still going) finds nothing running, so no positive outcome is claimed for work that was not stopped. The host's wait ends here
  // without the executor's cooperation; the executor is told (its signal, and the host's cancel when it was dispatched) and its late
  // result is dropped. A lookup still waiting on the lane never reaches the executor, and the host's cancel, which would hit the
  // lookup that is running, is not called for it.
  const stopLookup = (state: HostLookupState): boolean => {
    const { lookup } = state;
    // The effect and lookup are settled before the answer is stored. Stop can still withdraw
    // delivery without changing either outcome or cancelling an unrelated executor.
    if (lookup.outcome !== 'running') {
      state.replyStopped = true;
      return false;
    }
    const dispatched = lookup.dispatched;
    markStopped(lookup, 'stopped');
    toClient(lookup.epoch, { type: 'jarvis.live.work.finished', callId: lookup.callId, outcome: 'stopped' });
    state.own.abort();
    state.release();
    if (dispatched) {
      try {
        options.stopRunningWork?.({ callId: lookup.callId }, lookup.tool, lookup.epoch);
      } catch (error) {
        options.onError?.(error, 'tool');
      }
    }
    return true;
  };

  const stopAllLookups = (): readonly LiveHostLookup[] =>
    [...lookups.values()].flatMap(state => (stopLookup(state) ? [state.lookup] : []));

  // Work kept past a lost session, or a host lookup (W14), is named by its own epoch and call, so Dan can stop it while no session is up.
  const stopNamedRetained = (target: Readonly<Record<string, unknown>>): LiveControlResult => {
    const { epoch, callId } = target;
    if (typeof epoch !== 'number' || !Number.isInteger(epoch) || typeof callId !== 'string' || !ID_PATTERN.test(callId)) return rejected('malformed');
    const key = ledgerKey(epoch, callId);
    const lookup = lookups.get(callId);
    if (lookup?.lookup.epoch === epoch) {
      // A name both namespaces answer to is a stop of neither: the right executor cannot be told apart.
      if (ledger.has(key)) return rejected('unknown_work');
      mark('stop.received', { n: epoch });
      const stopped = stopLookup(lookup);
      mark('stop.applied', { n: epoch });
      return stoppedResult(stopped ? [lookup.lookup] : []);
    }
    const entry = ledger.get(key);
    if (!entry) return rejected('unknown_work');
    stoppedReplies.add(entry);
    mark('stop.received', { n: epoch });
    const stopped = stopRetained(key, 'stopped');
    mark('stop.applied', { n: epoch });
    return stoppedResult(stopped ? [stopped] : []);
  };

  const applyStop = (epoch: Epoch, frame: Readonly<Record<string, unknown>>): LiveControlResult => {
    const target = record(frame.target);
    if (target?.kind === 'speech') {
      // The device silences its own playback; nothing is sent to Foundry and no work is touched (W5, W8).
      speechStops += 1;
      mark('stop.received', epoch);
      mark('stop.applied', epoch);
      return { status: 'applied', stoppedCallIds: [], receipt: { scope: 'playback', workTouched: false, calls: [] } };
    }
    if (target?.kind === 'all_work') return stopWorkIn(epoch);
    if (target?.kind !== 'work' || typeof target.delegationId !== 'string' || !ID_PATTERN.test(target.delegationId)) return rejected('malformed');
    if (!epoch.known.has(target.delegationId)) return rejected('unknown_work');
    return stopWorkIn(epoch, target.delegationId);
  };

  // Stops one delegation's work or, without one, everything (Stop all, tapped or spoken).
  const stopWorkIn = (epoch: Epoch, delegationId?: string): LiveControlResult => {
    mark('stop.received', epoch);
    // A settled delegation can still have an answer in storage. Withhold its retry without changing the work receipt.
    for (const entry of ledger.values()) {
      if (!delegationId || (entry.epoch === epoch.n && entry.delegationId === delegationId)) stoppedReplies.add(entry);
    }
    const own = entriesOf(epoch, stopWork(epoch, 'stopped', delegationId ? [delegationId] : undefined));
    // Stopping everything includes what this grant kept from a lost session and every host lookup this grant still has running, whichever
    // session asked for it (W14). A stop of one delegation touches neither. Each lookup is stopped on its own terms: one still queued
    // on the lane never started, so it is `never_started` and the host's cancel is not called for it.
    const kept = delegationId ? [] : stopAllRetained('stopped');
    const typed = delegationId ? [] : stopAllLookups();
    mark('stop.applied', epoch);
    return stoppedResult([...own, ...kept, ...typed]);
  };

  const shareEvent = (epoch: Epoch, source: LiveShareSource, state: 'started' | 'stopped' | 'revoked') =>
    options.onLifecycle?.({ kind: 'share', epoch: epoch.n, source, state });

  // W4a: one quiet, factual record per applied change of what the device sends. Facts only, no instruction, and best effort: an
  // `unavailable` or refused write leaves the call as it was. It is written after the whole change, so a switch is one record.
  const noteShare = (epoch: Epoch, sharing: LiveShareSource | null, ended?: LiveShareSource) => {
    if (options.shareContext !== true || current !== epoch) return;
    epoch.shareNotes += 1;
    append('quiet', JSON.stringify({ jarvis_live_share: { sharing, ...(ended ? { ended } : {}) } }), `share-${epoch.n}-${epoch.shareNotes}`);
  };

  // A source may be shared by what this offer declared or reserved, or (as before) by a source the grant itself allows. Nothing else is Dan's consent.
  const mayShare = (epoch: Epoch, source: LiveShareSource) => allowedVideo.has(source) || epoch.declared === source || epoch.reserved.has(source);

  // One end of a share: the device's own stop, or the first half of a switch. It releases what waited on the device's answer to a revoke
  // and stops only what is registered as depending on this source.
  const releaseShare = (epoch: Epoch, source: LiveShareSource): readonly LiveLedgerEntry[] => {
    const acks = shareAcks.get(epoch);
    acks?.get(source)?.();
    acks?.delete(source);
    if (epoch.sharing.delete(source)) shareEvent(epoch, source, 'stopped');
    return entriesOf(epoch, stopWork(epoch, 'share_ended', options.shareDependents?.(source) ?? []));
  };

  const applyShare = (epoch: Epoch, frame: Readonly<Record<string, unknown>>): LiveControlResult => {
    const source = frame.source;
    if ((source !== 'camera' && source !== 'screen') || (frame.state !== 'started' && frame.state !== 'stopped')) return rejected('malformed');
    if (frame.state === 'started') {
      const reason = !mayShare(epoch, source) ? 'video_not_permitted' : !epoch.video ? 'video_not_negotiated' : undefined;
      if (!reason) {
        // The video has one sender: the other source is replaced on it, so the first is stopped before the second starts, never both.
        // A repeat of the share already running changes nothing, and resuming in the same epoch is allowed.
        const other = [...epoch.sharing].find(held => held !== source);
        const replaced = other ? releaseShare(epoch, other) : [];
        if (!epoch.sharing.has(source)) {
          epoch.sharing.add(source);
          shareEvent(epoch, source, 'started');
          noteShare(epoch, source, other);
        }
        return { status: 'applied', stoppedCallIds: replaced.map(entry => entry.callId), ...(replaced.length > 0 ? { receipt: workReceipt(replaced) } : {}) };
      }
      // The device is told to drop it. A refused share is never silently kept.
      toClient(epoch.n, { type: 'jarvis.live.share.revoke', source, reason });
      return rejected(reason);
    }
    mark('share.stopped', epoch);
    const wasSharing = epoch.sharing.has(source);
    const stopped = releaseShare(epoch, source);
    if (wasSharing) noteShare(epoch, null, source);
    return { status: 'applied', stoppedCallIds: stopped.map(entry => entry.callId), ...(stopped.length > 0 ? { receipt: workReceipt(stopped) } : {}) };
  };

  const connectOnce = async (offer: LiveOffer): Promise<LiveConnectResult> => {
    if (revoked) return { status: 'denied', reason: 'revoked' };
    const inspected = inspectOffer(offer.sdp);
    if (!inspected.ok) return { status: 'denied', reason: 'invalid_offer' };
    if (inspected.video && offer.share === undefined && offer.reserveVideo !== true && allowedVideo.size === 0) return { status: 'denied', reason: 'video_not_permitted' };
    if (failures >= bounds.maxLiveFailures) return { status: 'fallback', reason: 'live_unavailable' };
    if (current && current.phase !== 'ended') end(current, 'replaced');
    const epoch = openEpoch(inspected.video ? offer.share : undefined, offer.reserveVideo === true);
    current = epoch;
    mark('connect.received', epoch);

    const created = await bounded(
      clock,
      bounds.createMs,
      signal => {
        // A saved setting may have to be read first; a plain config is used at once, as before.
        const config = options.sessionConfig(grant);
        const create = (session: Readonly<Record<string, unknown>>) => options.session.create({ session, sdpOffer: offer.sdp }, signal);
        return config instanceof Promise ? config.then(create) : create(config);
      },
      late => orphan(late.sessionId),
    );
    if (hasEnded(epoch)) {
      if (created.ok) orphan(created.value.sessionId);
      return superseded();
    }
    if (!created.ok) {
      if (created.reason === 'error') options.onError?.(created.error, 'session');
      return abandon(epoch, 'create_failed');
    }
    const sessionId = created.value.sessionId;
    epoch.sessionId = sessionId;
    const videoDirection = inspected.video ? answerVideoDirection(created.value.sdpAnswer) : undefined;
    // Only a section the provider receives on carries Dan's video: a nonzero port can still be sendonly or inactive.
    epoch.video = videoDirection === 'recvonly' || videoDirection === 'sendrecv';
    mark('session.created', epoch);

    // W1: the sideband is attached before the device is given the answer, so no event or tool call can precede it.
    epoch.linkGen += 1;
    const gen = epoch.linkGen;
    const attached = await bounded(clock, bounds.attachMs, signal => options.sideband.attach(sessionId, handlersFor(epoch, gen), signal), closeQuietly);
    if (hasEnded(epoch)) {
      if (attached.ok) closeQuietly(attached.value);
      orphan(sessionId);
      return superseded();
    }
    if (!attached.ok) {
      if (attached.reason === 'error') options.onError?.(attached.error, 'sideband');
      epoch.linkGen += 1;
      orphan(sessionId);
      return abandon(epoch, 'sideband_unavailable');
    }
    epoch.link = attached.value;
    epoch.phase = 'live';
    failures = 0;
    mark('sideband.attached', epoch);
    flush(epoch);
    mark('answer.returned', epoch);
    const running = [...lookups.values()].filter(state => state.lookup.outcome === 'running');
    if (retained.size > 0 || running.length > 0) {
      // What kept running without a session is told to the device once the new one is up, by the ids it can still stop. A lookup Dan
      // typed (W14) outlives the session it was asked in and is listed the same way, with no delegation because it never had one.
      mark('session.resumed', epoch);
      toClient(epoch.n, {
        type: 'jarvis.live.session.resumed',
        retained: [
          ...[...retained.values()].map(({ entry }) => ({
            epoch: entry.epoch,
            callId: entry.callId,
            delegationId: entry.delegationId,
            tool: entry.tool,
            state: 'running',
          })),
          ...running.map(({ lookup }) => ({ epoch: lookup.epoch, callId: lookup.callId, tool: lookup.tool, state: 'running' })),
        ],
      });
    }
    options.onLifecycle?.({ kind: 'ready', epoch: epoch.n, video: epoch.video, providerSessionId: sessionId });
    // The offer declared what Dan shares and the answer carries the video: that is his explicit share, live from this ready.
    if (epoch.video && epoch.declared && !hasEnded(epoch)) {
      epoch.sharing.add(epoch.declared);
      shareEvent(epoch, epoch.declared, 'started');
      noteShare(epoch, epoch.declared);
    }
    return {
      status: 'ready',
      jarvisSessionId: grant.jarvisSessionId,
      grantId: grant.grantId,
      epoch: epoch.n,
      sdpAnswer: created.value.sdpAnswer,
      video: epoch.video,
      ...(videoDirection ? { videoDirection } : {}),
    };
  };

  const rememberRequest = (requestId: string, print: string, outcome: RecordedOutcome) => {
    requests.delete(requestId);
    requests.set(requestId, { fingerprint: print, outcome });
    for (const oldest of requests.keys()) {
      if (requests.size <= bounds.maxRequestRecords) break;
      requests.delete(oldest);
    }
  };

  const decide = (frame: Readonly<Record<string, unknown>>, type: string): LiveControlResult => {
    const target = record(frame.target);
    // Work kept past a lost session is stopped by its own name, whatever the session is doing, so it is checked before the epoch.
    if (type === 'jarvis.live.stop' && target?.kind === 'retained_work') return stopNamedRetained(target);
    const epoch = current;
    if (!epoch) return rejected('not_live');
    if (frame.epoch !== epoch.n) return rejected('stale_epoch');
    if (epoch.phase !== 'live' && epoch.phase !== 'degraded') return rejected('not_live');
    if (type === 'jarvis.live.hangup') {
      options.captureBookingAnswers?.();
      end(epoch, 'hangup');
      stopAllRetained('session_ended');
      return { status: 'applied', stoppedCallIds: [] };
    }
    return type === 'jarvis.live.stop' ? applyStop(epoch, frame) : applyShare(epoch, frame);
  };

  return {
    connect(offer) {
      // The same offer while its connect is still in flight is the device retrying: one Foundry session, one answer.
      if (connecting?.sdp === offer.sdp && connecting.share === offer.share && connecting.reserveVideo === (offer.reserveVideo === true)) return connecting.promise;
      const promise = connectOnce(offer);
      const clear = () => {
        if (connecting?.promise === promise) connecting = undefined;
      };
      connecting = { sdp: offer.sdp, share: offer.share, reserveVideo: offer.reserveVideo === true, promise };
      promise.then(clear, clear);
      return promise;
    },

    fromClient(frame) {
      const type = typeof frame.type === 'string' ? frame.type : '';
      if (!CONTROL_TYPES.has(type)) return result(frame, rejected('not_allowed'));
      if (revoked) return result(frame, rejected('revoked'));
      if (frame.jarvisSessionId !== grant.jarvisSessionId) return result(frame, rejected('session_mismatch'));
      // A frame made under an earlier grant of the same session is refused whatever else it says.
      if (frame.grantId !== grant.grantId) return result(frame, rejected('stale_grant'));
      const requestId = frame.requestId;
      if (requestId !== undefined && (typeof requestId !== 'string' || !ID_PATTERN.test(requestId))) return result(frame, rejected('malformed'));
      const print = fingerprint(frame);
      if (typeof requestId === 'string') {
        const seen = requests.get(requestId);
        if (seen) return result(frame, seen.fingerprint === print ? { ...seen.outcome, duplicate: true } : rejected('request_id_reused'));
      }
      const outcome = decide(frame, type);
      if (typeof requestId === 'string' && outcome.status !== 'rejected') rememberRequest(requestId, print, outcome);
      return result(frame, outcome);
    },

    stopAllWork() {
      if (revoked) return rejected('revoked');
      return current ? stopWorkIn(current) : { status: 'nothing_running' };
    },

    revoke() {
      revoked = true;
      const epoch = current;
      mark('revoke.received', epoch);
      if (epoch) end(epoch, 'revoked');
      stopAllRetained('session_ended');
      mark('revoke.applied', epoch);
    },

    revokeShare(source, reason = 'revoked') {
      allowedVideo.delete(source);
      const epoch = current;
      // The consent the offer gave is withdrawn with the share: only a new offer that gives it again can share it.
      if (epoch?.declared === source) epoch.declared = undefined;
      epoch?.reserved.delete(source);
      if (epoch?.sharing.delete(source)) {
        shareEvent(epoch, source, 'revoked');
        noteShare(epoch, null, source);
      }
      const dependents = options.shareDependents?.(source) ?? [];
      for (const [key, kept] of retained) {
        if (dependents.includes(kept.entry.delegationId)) stopRetained(key, 'share_ended');
      }
      if (!epoch || (epoch.phase !== 'live' && epoch.phase !== 'degraded')) return;
      toClient(epoch.n, { type: 'jarvis.live.share.revoke', source, reason });
      mark('share.revoke.sent', epoch);
      stopWork(epoch, 'share_ended', dependents);
      if (!epoch.video) return;
      // With media negotiated, ending the session is the server's only lever on a device that does not release the share.
      let acks = shareAcks.get(epoch);
      if (!acks) shareAcks.set(epoch, acks = new Map());
      acks.get(source)?.();
      const cancel = clock.after(bounds.shareAckMs, () => {
        epoch.timers.delete(cancel);
        end(epoch, 'share_not_released');
      });
      epoch.timers.add(cancel);
      acks.set(source, () => { cancel(); epoch.timers.delete(cancel); });
    },

    reportEffect(report) {
      const entry = ledger.get(ledgerKey(report.epoch, report.callId));
      // A typed lookup (W14) is a call of this grant too: a motion it started is named by its own epoch and call id.
      const hosted = entry ? undefined : lookups.get(report.callId)?.lookup;
      const work = entry ?? (hosted?.epoch === report.epoch ? hosted : undefined);
      if (!work) return 'unknown_work';
      if (work.effect === 'device_stopped' || work.effect === 'device_not_stopped') return 'duplicate';
      // Authority ended: a call the revoke itself stopped is `unconfirmed` and no host unbinding is waited for, so no report is
      // recorded or sent for any call, whichever way it was stopped. A receipt already recorded stays (answered `duplicate` above).
      if (revoked) return 'not_stopped';
      const receiptId = report.receiptId !== undefined && ID_PATTERN.test(report.receiptId) ? report.receiptId : undefined;
      // A stopped device is claimed only on a valid receipt id, whichever way the call ended. Without one nothing is recorded or sent, the
      // call stays as it was and a later valid receipt can still be the one. `device_not_stopped` needs no id.
      if (report.effect === 'device_stopped' && receiptId === undefined) return 'not_stopped';
      if (work.effect !== 'unconfirmed') {
        // W15: a call this transport never stopped (it finished, or is still running) has a device effect only when the host stamped it
        // as the call that moved the device and the executor dispatched it, and only a verified stop receipt can say it stopped. A
        // refusal is never recorded here, and nothing the transport itself saw (a timeout, a cancel, `nothing_running`) is a report.
        // A typed lookup carries no stamp flag: only a motion the host started under its id is ever reported for it.
        const eligible = report.effect === 'device_stopped' && work.dispatched && (!entry || entry.mayMoveDevice === true);
        if (!eligible) return 'not_stopped';
      }
      work.effect = report.effect;
      if (receiptId) work.receiptId = receiptId;
      // A device reads an effect only for a provider call, so a typed lookup's receipt is recorded and nothing is sent.
      if (entry) {
        toClient(entry.epoch, {
          type: 'jarvis.live.work.effect',
          delegationId: entry.delegationId,
          callId: entry.callId,
          effect: report.effect,
          ...(receiptId ? { receiptId } : {}),
        });
      }
      mark('effect.reported', { n: work.epoch });
      return 'recorded';
    },

    answerLookup(callId) {
      const state = lookups.get(callId);
      if (!state || state.lookup.outcome !== 'running' || state.lookup.dispatched) return;
      closeLookup(state, 'answered');
      state.own.abort();
      state.release();
    },

    appendContext(content, eventId) {
      return append('quiet', content, eventId);
    },

    appendSpoken(content, eventId) {
      return append('spoken', content, eventId);
    },

    askJarvis(run, hold) {
      if (revoked || run.request.tool !== VOICE_TOOL_ASK_JARVIS) return Promise.resolve({ kind: 'abandoned' });
      const epoch = current;
      const callId = run.request.callId;
      const nameable = ID_PATTERN.test(callId);
      if (!epoch || (epoch.phase !== 'live' && epoch.phase !== 'degraded') || !nameable) {
        // No live session to name the lookup in, or an id Dan could not name to stop it: it still runs, as it always did, unlisted.
        if (epoch && !nameable) options.onError?.(new Error('the host lookup has a call id that cannot be named'), 'tool');
        if (hold) holds.set(run, hold);
        return lane.execute(run);
      }
      // One identity, one lookup: an id already listed (running, or finished and still remembered) is neither run nor listed again, so a
      // reused id can never replace a lookup that Dan's stop must still reach, and a name never means two executors.
      if (lookups.has(callId) || ledger.has(ledgerKey(epoch.n, callId))) {
        options.onError?.(new Error('the host lookup reuses a call id that is already in use'), 'tool');
        return Promise.resolve({ kind: 'abandoned' });
      }
      const own = new AbortController();
      let release: (settlement: VoiceToolSettlement) => void = () => undefined;
      const stopped = new Promise<VoiceToolSettlement>(resolve => { release = resolve; });
      const lookup: LiveHostLookup = { epoch: epoch.n, callId, tool: run.request.tool, outcome: 'running', lateResultWithheld: false, dispatched: false };
      const state: HostLookupState = { lookup, own, release: () => release({ kind: 'abandoned' }) };
      lookups.set(callId, state);
      for (const [id, older] of lookups) {
        if (lookups.size <= bounds.maxRequestRecords) break;
        if (older.lookup.outcome !== 'running') lookups.delete(id);
      }
      // The host's own signal still ends the lookup (its grant is over); Dan's stop ends it through this controller alone.
      const forward = () => own.abort();
      if (run.signal.aborted) own.abort();
      else run.signal.addEventListener('abort', forward, { once: true });
      const asOf = speechStops;
      const asked: VoiceToolRun = {
        ...run,
        signal: own.signal,
        isCurrent: () => run.isCurrent() && !own.signal.aborted,
        progress: note => {
          if (lookup.outcome === 'running' && asked.isCurrent()) sayProgress(epoch.n, asOf, note);
        },
        dispatched: () => {
          if (!lookup.dispatched) {
            lookup.dispatched = true;
            mark('work.dispatched', epoch);
          }
          run.dispatched();
        },
      };
      lookupOf.set(asked, state);
      if (hold) holds.set(asked, settlement => hold(settlement, () => state.replyStopped === true));
      toClient(epoch.n, { type: 'jarvis.live.work.started', callId, tool: lookup.tool });
      const done = lane.execute(asked).then(
        settlement => {
          const { outcome, uncertain } = endOf(settlement, own.signal.aborted);
          closeLookup(state, outcome, uncertain);
          return settlement;
        },
        (error: unknown) => {
          const afterStop = lookup.outcome === 'stopped';
          // A rejection is a failure, never an answer. An abort wins it: a lookup the host's own signal ended is the end of the session.
          closeLookup(state, own.signal.aborted ? 'session_ended' : 'failed');
          if (!afterStop) throw error;
          // Dan's stop already ended the host's wait; a failure the executor reports after it is only reported.
          options.onError?.(error, 'tool');
          return { kind: 'abandoned' } as const;
        },
      ).finally(() => run.signal.removeEventListener('abort', forward));
      return Promise.race([done, stopped]);
    },

    snapshot() {
      return {
        jarvisSessionId: grant.jarvisSessionId,
        grantId: grant.grantId,
        revoked,
        failures,
        ...(current ? { epoch: current.n, phase: current.phase } : {}),
        video: current?.video ?? false,
        sharing: current ? [...current.sharing] : [],
        outbox: current?.outbox.length ?? 0,
        ledger: [...ledger.values()].map(entry => ({ ...entry })),
        lookups: [...lookups.values()].map(({ lookup }) => ({ ...lookup })),
        delegations: current?.adapter.snapshot() ?? [],
        orphanSessions: [...orphans],
        orphanCloses: [...orphanCloses.values()],
      };
    },

    async settled() {
      while (closing.size > 0) await Promise.all([...closing]);
    },

    close() {
      if (current && current.phase !== 'ended') end(current, 'transport_closed');
      stopAllRetained('session_ended');
    },
  };
}
