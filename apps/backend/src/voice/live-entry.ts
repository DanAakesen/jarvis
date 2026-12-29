import { randomUUID } from 'node:crypto';
import {
  homeBriefingRefSchema, isVoiceSettingsScope, mailSelectionSchema,
  type HomeBriefingRef, type HomeBriefingVoiceStatus, type MailSelection,
} from '@jarvis/contracts';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import WebSocket from 'ws';
import type { ConversationStore } from '../core/conversation-store.js';
import { createLiveUsageRecorder, type LiveUsageSink } from '../core/live-usage.js';
import { conversationNotice, stopOtherOwnerWork, unclearStopNotice, type OwnerWork, type OwnerWorkRegistry } from '../core/owner-work.js';
import {
  markVoicePressUndispatched,
  saveTypedAnswer,
  saveVoicePress,
  voicePressContext,
  type VoicePressContext,
} from '../core/voice-press.js';
import { linkWindowsStopsToLive } from '../core/windows-live-effect.js';
import type { MailSnapshot } from '../google/mail-selection.js';
import { isWindowsClientId, isWindowsOriginInput, withVoiceTab, type WindowsOriginInput, type WindowsTurnOrigin } from '../core/windows-origin.js';
import type { RequestPin, RequestView, WorkContext } from '../core/work-context.js';
import type { HomeBriefingService } from '../home/briefing.js';
import type { BackendModule } from '../modules.js';
import type { LiveFrame, LiveOwnerWordsResult } from './live-delegation.js';
import {
  bindLiveGrantStops,
  liveWorkName,
  type LiveGrantStops,
  type LiveStopLinkFactory,
} from './live-device-stop.js';
import { closeLiveSession, type LiveFoundryTrialPorts } from './live-foundry-trial.js';
import {
  callsHere, countCall, createCallRecovery, holdCallPresence, loginOf, type CallPresence, type CallPresenceHold, type CallRecovery,
} from '../core/call-presence.js';
import { interruptedTurn, tellInterrupted, type LiveSpokenRequest } from './live-interrupted.js';
import type { LiveTypedSend } from './live-spoken-words.js';
import type { VoiceFrameCaptioner } from './iphone-vision.js';
import {
  answeredFromTransport,
  createLiveTypedInput,
  createLiveTypedWorkspace,
  typedCallId,
  type LiveTypedContext,
  type LiveTypedInput,
  type LiveTypedSave,
  type LiveTypedScope,
  type LiveTypedStoredReply,
  type LiveTypedTurn,
  type LiveTypedUndispatched,
} from './live-typed-input.js';
import { createLiveTypedVisuals, type LiveTypedVisuals } from './live-typed-visual.js';
import {
  createLiveTransport,
  LIVE_PROGRESS_EVENT_PREFIX,
  PROPOSED_LIVE_BOUNDS,
  type LiveBounds,
  type LiveCallGrant,
  type LiveClock,
  type LiveConnectResult,
  type LiveControlResult,
  type LiveGrantedToolCall,
  type LiveLedgerEntry,
  type LiveLifecycleEvent,
  type LiveOrphanOutcome,
  type LiveSidebandPort,
  type LiveShareSource,
  type LiveTransport,
  type LiveTransportOptions,
} from './live-webrtc.js';
import { dataSize, parseVoiceEvent } from './realtime-protocol.js';
import { resolveVoiceScopeFromRequest } from './settings.js';
import { VOICE_TOOL_ASK_JARVIS, type VoiceToolIdentity } from './tool-contract.js';

/*
 * The authenticated host entry to the GPT-Live trial: how Dan deliberately enters and ends ONE Live call from the iPhone or the
 * Windows app on top of the existing authenticated Voice scope, and the smallest handshake both clients use.
 *
 * EXPERIMENTAL and OPT-IN. Only `live-entry-trial.ts` imports this module in production, and `index.ts` mounts that only when the
 * Live trial deployments are configured (`config.liveTrial`): the Fastify module below registers nothing unless the host passes
 * `enabled: true`, and a backend that is not given the module has no `/voice/live` route. The ordinary Realtime `/voice` route is
 * neither read nor changed by it, so Realtime 2.1 stays the default and the only voice a client reaches by default.
 *
 * No authority comes from the client. The provider ports (credential, endpoint, deployment), the session config, the executor and
 * Dan's verified words are injected by the host; the grant (Jarvis session, grant id, origin, device instance) is minted here from
 * the authenticated socket and is never read from a frame. The client sends only an SDP offer (on Windows it may name its app session
 * and tab, which the host verifies and never trusts), the closed controls the broker
 * already allows, an End, and typed text.
 *
 * What each word means here, kept apart because they are different evidence:
 *   delivery    a frame was sent to, or received from, a socket. It is not an effect.
 *   persistence a typed turn saved to the conversation (the `accepted` receipt), and a Jarvis answer saved under
 *               `typed-answer:<stored owner message id>` before it is voiced. Neither is "injected" and neither is "heard".
 *   speech      never confirmed. Nothing in Live says a model spoke or Dan heard anything.
 *   effect      only a device receipt reported through the broker's `reportEffect` says motion stopped. This module reports none of its own:
 *               it only routes the Windows stop link's report, for the app's accepted stop receipt of a motion this grant's call started.
 * `jarvis.live.ended` means the host stopped the call. The broker owns the Foundry session's cleanup: it sends `session.close` over its
 * sideband and, for a session it could not close (created late, never attached, ended with no sideband, or never confirmed), runs the
 * host's `closeOrphan` (`closeLiveSession`), once per session, bounded by the injected clock and retried only on the broker's own
 * `reattachDelaysMs`. `onOrphan` is only observational.
 * `settled()` and `shutdown()` wait for those closers. Whether Foundry confirmed (`closed`) or the host does not know (`unconfirmed`)
 * is in the server log only, never claimed to the device. Only Foundry's `session.closed` is `closed`: a refused or silent sideband,
 * and the device closing its own peer connection, do not confirm that the provider closed the session.
 *
 * An epoch that ends reconnectably (a lost sideband or peer, an expiry) leaves the call open for a new offer. If none comes within
 * `bounds.reofferMs`, the host ends the call (`jarvis.live.ended` `session_lost`), so a client that does not reconnect is not left
 * holding a dead call. Work the broker kept running is waited for first. This does not wait for, or claim, the provider's closure,
 * and the conversation stays open for Dan's return (see "Returning after a lost connection").
 * `sessionConfig` is read once, for the first offer: a new offer on the same call reuses it, so a saved change never reaches a
 * running call. A new call (a new socket, including a return to a lost conversation) reads it again.
 *
 * Typed text is always an answered turn (the broker's single ask lane); there is no context-only mode. Dan's typed message is saved
 * ONCE through the shared Voice press storage (`saveVoicePress`), under his own press id (`clientMessageId`, which the broker hands
 * to `persist`) and BEFORE any model or tool effect, and only a `stored` result may dispatch. The press hashes the context both
 * transports share (`voicePressContext`: the Windows origin and Mail selection, and a typed Send's picture handle, exactly as sent,
 * never a grant, call or epoch), and
 * the broker's `bindContext` still revalidates the current tab grant on every frame. A `saved` result (the same press, same
 * conversation) proves STORAGE only: it is acknowledged with `existing: true` and the message it saved, nothing is dispatched,
 * pinned or voiced for it, and it is never read as acceptance, dispatch, completion, speech or permission to replay. A definitive
 * refusal (a reused id with other words, another context, conversation or explicit `joins` target; a context that is not the shared
 * shape; a join or storage the store cannot take) stored nothing and resolves `{ refused }`: the typed input shows a `rejected`
 * receipt (`conflict` or `unavailable`), frees the id and keeps the call open with the draft kept on the device, and nothing runs,
 * is bound or is marked. A failure whose outcome is unknown (a lost acknowledgement, a thrown store error) is not a refusal: it
 * rejects, which ends the call, and nothing is retried here. The broker remembers a press's context only for the life of its call,
 * so after a host replacement (a return) the durable press evidence decides: the same words under the same context are `saved`,
 * another context is a `conflict`, and a context left out of a retry hashes as another press (the store cannot recover the original).
 * The Jarvis answer is stored once per press
 * (`saveTypedAnswer`, inside the broker's ask lane) before it is voiced; an answer that already exists is kept in History and is
 * not voiced again, because storage cannot say whether it was heard.
 *
 * A saved press that never ran. If the call ends while the save is still in flight or the saved turn still waits to be dispatched
 * (hangup, End or a lost socket), or the turn is abandoned before dispatch, the press never reaches the model, and the typed input
 * names it once through `onUndispatched`: only its first writer, never for a `saved`, refused or dispatched press. The entry then
 * records it through the shared store (`markVoicePressUndispatched`, evidence only), so History can say the message was stored and
 * never sent instead of leaving it as an unanswered message. The record never blocks or delays the call's end, retries nothing and
 * starts nothing; a refused or failed record stays logged and the press stays unknown. A press that was dispatched or that no mark
 * covers (an uncertain save, a crash) is unknown, never "sent". A press recorded this way that the client sends again is `saved`: it
 * is acknowledged and never run. `acceptsJoins` is left off, so a correction (`joins`) is `invalid` with nothing stored until a Live
 * consumer can take it into running work.
 *
 * The stop Dan had in view. When a typed frame arrives (before any await of its own save) the entry takes the opaque
 * `WorkContext.acceptRequest` view for it, and binds it with `noteRequest(owner, message.id, view)` only for the attempt whose
 * `saveVoicePress` returned `stored`. A `saved`, refused, conflicting or failed attempt never binds, so a slow first write cannot
 * take a stop that landed meanwhile and a later fresh request sees it. Spoken words reach the host only at `resolveOwnerWords`,
 * after transcription and long after Dan started speaking, and the broker offers no utterance-start hook: the entry therefore
 * takes no view for speech. The join owner's bind context carries `acceptRequest()` and `anchorRequest(messageId, view)` for a
 * spoken request, and a request that has no view stays unknown (a stop is never assumed to be the one meant).
 *
 * The device stop. The entry builds ONE stop binding per grant (`bindLiveGrantStops`) when the transport is made, on the app's own Windows
 * channel (`linkWindowsStopsToLive(app.workspaceCommands.windowsBrowser, ...)`, unless the host injects `stopLink`), and closes it
 * exactly once, before the transport is closed or revoked, when the grant ends for any reason (replaced, revoked, End, hangup, shutdown,
 * failure, socket loss). A reconnect of the same grant, with a new epoch, keeps it: that grant is still authorized. A device receipt
 * reaches only that grant's `transport.reportEffect` and only for the exact call (the link keeps the motions stamped with its own grant,
 * and the report names that epoch and call); a receipt after the close is `not_stopped`. The Windows app's own Stop, which is the
 * receipt route itself, is never intercepted, delayed or ended by this link, so it stays available before, during and after a Live call.
 * On the Windows scope, `resolveOwnerWords` stamps `windowsOrigin.liveWork = liveWorkName(call)` on every call that carries a
 * host-built origin of this owner: Live cannot say which tool moves a device, and an unstamped call can never be confirmed. Nothing a
 * client sends is read as a stamp. The stamp is not a stop: Dan's tap-stop of the motion, cancelling a call that has not returned
 * (`jarvis.live.stop`, which is the broker's own and is never sent to Realtime) and stopping unrelated work are different things, and
 * only the device's own accepted receipt says the motion stopped. A stop that was refused, cancelled, late or cut off by a
 * disconnect reports nothing. Dan's `jarvis.live.stop` (all work, one delegation or one retained call) also asks the link to stop
 * the motion those calls are still moving, after the broker has cancelled what was running; the receipt remains the only proof.
 *
 * Returning after a lost connection. A call is one socket's grant; the conversation it was in is not. Three ends are a lost
 * connection and nobody's decision: a socket that closes without an End (`socket`), a lost session that no new offer replaced
 * (`session_lost`) and a return or reconnect the provider could not serve (a `fallback` answer, `provider_unavailable`). Once the
 * client has learned the conversation id (the `ready` it sent, or the id a return offer named), each ends only that call: its grant,
 * Foundry session, stop link, runs and media consent are closed as for any end, and the conversation stays open and saved. A call
 * Dan hung up is never kept, even when its ended session refused the hang-up, and every other end (End, replaced, revoked, content,
 * shutdown, a failure, an invalid frame) ends the conversation. A new socket then chooses between two intentions and the wire says
 * which: `jarvis.live.offer {sdp}` is a NEW call (it ends the kept conversation and starts another), and
 * `jarvis.live.offer {sdp, jarvisSessionId}` is a RETURN to that conversation. A return is
 * granted only to the same owner, the same device kind and the same login (owner session) that the host holds the conversation for, and
 * only when it is retained after a lost connection or is held by a call whose socket is half open (which is replaced, not ended). Anything
 * else (an unknown, ended, replaced, revoked or other login's conversation, another device kind, another active call) is refused with
 * `jarvis.live.refused {status: "denied", reason: "conversation_unavailable"}`: nothing is created, replaced, ended or started, and
 * there is no silent new conversation. The new connection gets its own grant, Foundry session, stop link and media consent from its own
 * offer; the old grant's authority is never copied (its stop link reports `not_stopped`, its controls are `stale_grant`), and nothing is
 * sent to a model or tool again. The same press sent again on the same conversation is `saved` and never runs twice. The host keeps at
 * most one retained conversation, in memory, with no time bound: it ends when a new call starts, when a return takes it, or when the
 * service stops. A restart or another replica loses it, and logout leaves it unreachable until the next new call.
 * A request the loss or a service stop cut off, with no saved answer, is told once in History under Dan's words
 * (`live-interrupted.ts`).
 *
 * The stop of one typed lookup. The broker lists the Jarvis turn Dan typed as a host lookup under `typed_<messageId>` (no provider `delegationId`,
 * no `responseId`) and Dan stops just that one from either device with `jarvis.live.stop {target: {kind: 'retained_work', epoch, callId}}`,
 * at the epoch it started in, while other lookups, playback and a reconnect go on (a delegation stop, `speech` and a hangup never touch
 * it; `all_work` stops it together with the grant's other work: queued is `never_started`, dispatched is `unconfirmed`, across epochs).
 * A Stop during an answer insert leaves the completed lookup and its insert alone. It withholds speech and any storage retry.
 * For a running lookup the broker ends its own wait, withholds a late result and, only if the turn had
 * been dispatched, calls the join's `stopRunningWork({callId}, tool)`; a turn still queued on the lane is never started and nothing is
 * cancelled for it. The entry wraps that one callback so it can only reach the typed turn it ran itself: it keeps a record (grant, epoch,
 * dispatched) of each typed turn it hands to the broker and forwards the cancel at most once, only for a record whose grant is still this
 * call's, that was dispatched, and whose broker lookup agrees on epoch and tool and is `stopped`. A `typed_` id that no record of this
 * grant backs is refused and logged (`voice.live_entry.typed_stop`); the prefix alone is never read as a turn. A provider call (it names
 * its `delegationId` or `responseId`) passes through to the join unchanged and never reads or marks a typed record, so a provider call
 * and a lookup that share an id (across epochs, or a lookup first in one epoch) are each cancelled once, by their own identity.
 * The join's callback is the join owner's, and the entry is not an executor: it passes the exact identity (`{callId}` for a typed
 * lookup, the full provider identity for a provider call) and never a global cancel. Which turn that aborts is the join's executor
 * key, which this entry cannot see (it forwards the broker's epoch with the identity); the trial join keys a model's ask by epoch and
 * delegation and a typed lookup by its call id, so a reused id is never another turn's key. A join that cannot tell two turns apart
 * must refuse rather than abort another turn. A stopped or cancelled turn is not a claim about the effect: the broker's receipt says
 * `unconfirmed` (dispatched) or `never_started`.
 * A turn that ignores its abort after the call was replaced, revoked or ended never starts its answer write (`grant_ended`): only a
 * write already started is left to finish.
 * The typed work frames carry no `delegationId` (the call id is `typed_<messageId>`) and the iPhone and Windows Live clients decode that
 * shape, current and resumed; nothing here invents a `delegationId`.
 *
 * Where Dan is, for a spoken ask on Windows. The FIRST offer of a Windows call may carry `windowsOrigin {sessionId, surface, tabId?}` (the
 * shared binding's own shape: the Windows app session, its surface, and for a browser surface the `web-` tab) and, for a shared tab only,
 * `windowsTabGrant` (the client's own uuid for the one tab Dan shares). The host never keeps the frame as an origin. Before the call begins
 * it asks the app's own Windows channel (`LiveWindowsOriginPort`, by default `resolveWindowsOrigin` and `withVoiceTab` over
 * `app.workspaceCommands`) and binds only an origin of THIS owner's connected app, with a snapshot that lists the tab and does not hold it
 * minimised, and a grant not yet revoked. Anything else is `jarvis.live.refused {status: "denied", reason: "windows_context_unavailable"}`:
 * the entry stays open, nothing is created, replaced or ended (a call this owner already has is untouched), and the origin is never
 * guessed. A shape the shared binding would not take, or any of it on the iPhone scope, ends the entry as `invalid`. A reconnect may repeat
 * the same context or say nothing, never change or add one. The bound origin reaches the join owner as `bindContext.windowsOrigin()`
 * (the trial puts it on Dan's spoken words, where `resolveOwnerWords` stamps the call's name on it); a grant that has been revoked since
 * is left off it, and the grant is revoked when the call ends however it ends, as a Realtime connection's close does. The iPhone origin
 * needs no frame: the shared executor derives it server-side. Mail arrives separately on revisioned Windows updates. Unproven: screenshots,
 * UI navigation and draft context. A typed press gets the same verified origin, read at Send and dropped whole if the share is revoked or the epoch is
 * replaced before its turn runs (`createLiveTypedWorkspace`). Its motions are named `typed_<messageId>` in the epoch it was sent
 * on, so a device receipt joins its lookup and Dan's Live Stop reaches them; the Windows app is sent no frame to confirm, as it
 * never had a typed lookup.
 *
 * Where Dan goes during the call. `jarvis.live.windows.context {revision, windowsOrigin}` on the entry socket moves the bound origin to
 * the surface and tab Dan is on now (advertised by `windowsContextUpdates: true`; a host without it ends the entry as `invalid`, so a
 * client sends it only after seeing that). It takes the same origin shape, never a grant, a selection or a shared tab: it can neither add
 * nor move authority. `revision` is a positive safe integer; only a newer one applies. It is verified like the first offer and must name
 * the same app runtime that started the call, or the call has NO origin until a later update verifies (a command then says the app could not
 * be identified; it never lands where Dan no longer is). The shared tab's grant travels only when Dan is on that very tab. The host answers
 * `jarvis.live.windows.context.result {revision, applied}`. A spoken request keeps the place Dan was at when his words first arrived, so
 * a tab change during or after his sentence never retargets it.
 *
 * The Home briefing Dan discusses. The FIRST offer of either scope may carry `homeBriefingRef {id, revision}`, the shared ref (`homeBriefingRefSchema`)
 * of the one Home card he opened Live from. The entry frame says `homeBriefingVersion: 1` (the Realtime ready frame's word) only when the host can read Home
 * (`LiveEntryHostOptions.homeBriefing`, `app.homeBriefing` on the app), and a client sends the key only when it sees that. Before the call
 * begins the host asks Home (`resolve`, the same exact-revision check Chat and Realtime make): a card that is gone or replaced is
 * `jarvis.live.refused {status: "denied", reason: "stale_briefing"}`, and a Home that cannot answer, or a host with no Home, is
 * `reason: "briefing_unavailable"`. The entry stays open, nothing is created, replaced or ended, no newer card is bound in its place and no
 * model is called. A malformed ref ends the entry as `invalid`; a reconnect may repeat the same ref or say nothing, never change or add one
 * (a return to a lost conversation is a new first offer and may carry one). The join receives it as `bindContext.homeBriefing`; Home is
 * asked again when the ask runs, which is where a card replaced since the tap is caught. `report` sends the contract's own
 * `jarvis.voice.home_briefing {status: "bound" | "stale" | "unavailable"}` frame, so Dan's client shows the notice, because the model
 * says nothing about a withheld ask. This host chooses no wording and gives the model no instruction about the briefing.
 *
 * What Dan shares. An offer that carries video (a camera or a shared tab) is refused `video_not_permitted` unless it declares
 * `share: "camera" | "screen"`, the ONE source Dan is explicitly sharing on THIS offer, or `reserveVideo: true`, the video section
 * he keeps in the offer with nothing shared so he can start a source later in the same call (the entry frame says
 * `shares: ["camera","screen"]` and `reserveVideo: true`, so a client that does not see them never sends them). The declaration is
 * the consent: it is read from the offer, never from an earlier one, and the transport records it only for an answer that negotiated
 * video (`snapshot().sharing`, the `share` lifecycle event). A call whose offer had no video section never gains one: that is a new
 * call, which only Dan starts. With a reservation, the device's own `jarvis.live.share {source, state: "started"}` starts a source and
 * a started source while another shares is a switch (the first one stopped, the second started, never both), with no new offer, call
 * or restart. The grant is still minted with no media of its own. What removes the record: the device's own `jarvis.live.share
 * {state: "stopped"}`, a switch, a new offer that does not declare it, and the end of the call. That changes what the host knows,
 * and nothing more. It does not cut the provider's view of the track (only the device stopping its track, or the call ending, does),
 * it does not revoke the Windows tab grant, and it stops no work, because no work is registered as depending on a share
 * (`shareDependents` is not supplied): a lookup or a scroll keeps running through a start, a switch and a stop. The transport's
 * `revokeShare`, which asks the device to drop a share and ends the call when it does not, has no caller in this host. The model
 * keeps frames it already received after a Stop or a switch. The transport's `shareContext` (one quiet factual record per change,
 * never an instruction, W4a) is disabled: this host does not set it, because it has no proven production caller and nothing here
 * handles a refused write, so a refusal would be lost without a trace.
 * What the model perceives in the video, and whether it acts on it, are Foundry's and cannot be observed here: the backend never
 * receives a frame from the media track, and an `ask_jarvis` call with no spoken request stays `uncorrelated` ("please repeat"), never a
 * stop, whatever is shared. The shared-view tool `report_observation` needs no spoken words, and a call it makes still carries no authority.
 * A typed Send is Jarvis's alone to answer, so its client may name the picture it shows at Send (`input_text.visual`): a `/screen/frames`
 * handle that is captioned once for that message, while the same share runs, and handed to the turn as text (live-typed-visual.ts, only when
 * the host has `vision`). Nothing is captured or kept without that Send.
 *
 * Ending a share in mid-call. `jarvis.live.windows.unshare {requestId?}` on the entry socket (the owner's authenticated session; it is
 * not a control, so it names no grant or epoch and is never ignored as stale) revokes the ONE shared tab the host verified for this
 * call, on the app's own channel (`LiveWindowsOriginPort.revoke`): reads and actions waiting under it stop as "sharing ended", a later
 * request that still carries it is refused, and the next spoken ask carries the origin without the grant (`windowsOriginNow`). The
 * host answers `jarvis.live.windows.unshared {requestId?, status}`: `ended` (the share is revoked, confirmed on the channel before the
 * word is sent) or `none` (the call carries no shared tab: never shared, origin only, already ended, or no offer yet). Both mean there
 * is no tab grant on this call from now on, and it never echoes the grant. A port that does not confirm the revocation fails the call
 * (`failed`, the grant ends with it); success is never reported unverified. It only ever ends a share: it never adds, changes or
 * revives one, a reconnect that repeats the first offer's context keeps the share ended, and a new share is a new call (a return to the
 * conversation included) with a fresh grant. A typed press still waiting under the ended share runs with no Windows origin, and one
 * sent afterwards gets the origin without the grant, so neither a muted nor a typed turn can use it. The frame is for the Windows
 * scope only and is advertised by `windowsUnshare: true` on the entry
 * frame; an older host ends the entry as `invalid` for it, so a client sends it, and offers a `windowsTabGrant`, only after seeing
 * that flag.
 *
 * Assumptions, all unverified against a real service: L1 one active Live entry per owner is enough (a second socket replaces the
 * first); L2 a client that lost its socket sends a return offer once and never falls back to a new call unasked (a socket lost before
 * `ready` has nothing to return to); L3 a client sends the next offer only after the previous one answered or refused.
 */

export const LIVE_ENTRY_ROUTE = '/voice/live';
export const LIVE_ENTRY_MODULE_ID = 'voice-live-entry';
export const LIVE_ENTRY_MAX_SDP_CHARS = 65_536;
const MAX_MESSAGE_BYTES = 262_144;
const MAX_HELD_FRAMES = 256;

/** What the join owner supplies per grant: the existing Jarvis executor and Dan's verified words, never a new prompt or tool list. */
export type LiveEntryBindings = Omit<
LiveTransportOptions,
| 'grant' | 'session' | 'sideband' | 'clock' | 'bounds' | 'sessionConfig' | 'client' | 'onLifecycle' | 'onOrphan' | 'closeOrphan'
| 'onOrphanSettled' | 'onError'
> & {
  /**
   * Every event this grant's Foundry sideband delivers, seen just before the broker reads it, with the broker's epoch of the provider
   * session it came from, for a join that must keep the provider's transcript of Dan's audio (the only record of his spoken words).
   * Observation only: it cannot answer, stop or send, and a throw is logged and never reaches the broker. Orphan closes attach their
   * own sideband and are not observed.
   */
  readonly observeProvider?: (event: Readonly<Record<string, unknown>>, epoch: number) => void;
  /**
   * Every lifecycle event of this grant's transport (share started, stopped or revoked, an epoch ended, the call ended), seen after
   * the host's own handling, for a join that keeps state tied to the shared source. Observation only: a throw is logged and goes no
   * further, and it cannot change what the transport or the client sees.
   */
  readonly onLifecycle?: (event: LiveLifecycleEvent) => void;
  /** Awaited before a typed message of this call is saved, so what was said before it is in History first. */
  /** Snapshot only. Never flush speech or start work after the grant ends. */
  readonly pendingAnswers?: () => readonly Promise<unknown>[];
  readonly beforeTypedSave?: () => Promise<unknown>;
  /** Called once a typed turn's answer is in History, with the turn's `clientMessageId` and the answer's message id. */
  readonly typedAnswerStored?: (clientMessageId: string, messageId: string) => void;
  /** Called as a typed message of that epoch is accepted; the returned handle is told how its turn ended. */
  readonly typedMessageSent?: (epoch: number) => LiveTypedSend | undefined;
  /** Called once a typed answer is written, or queued, to that epoch's model as append `eventId`, before any later provider event. */
  readonly typedAnswerHandedOff?: (epoch: number, eventId: string, itemizedBooking?: true) => void;
  /** Dan's Stop all, tapped or spoken: ends the join's waiting work that the broker does not hold (shared-view watches). */
  readonly stopPending?: () => void;
  /** A Stop all that was not said in this call's words: what Dan finished saying before it asks for nothing more. */
  readonly cutHeard?: () => void;
  /** Whether Jarvis is saying "stop" in this call now. */
  readonly saysStop?: () => boolean;
  /** Called before a typed message is taken, so a spoken "Stop" still being waited out ends only what came before it. */
  readonly flushSpokenStop?: () => void;
  /** Dan's stored words for a delegated request, so a lost connection can be told under them; nothing when none were stored. */
  readonly spokenRequest?: (epoch: number, delegationId: string) => Promise<LiveSpokenRequest | undefined> | undefined;
  /**
   * Resolves once what this call heard and said is in History. `everything` also writes what is still being said, for a service
   * that is stopping and will not hear the rest.
   */
  readonly historyWritten?: (everything: boolean) => Promise<unknown>;
  /** The connection is being lost: what Jarvis is still saying is stored as cut off. Resolves once it is in History. */
  readonly cutOffSpeech?: () => Promise<unknown>;
};

export interface LiveEntryBindContext {
  readonly ownerObjectId: string;
  readonly scope: LiveTypedScope;
  readonly store: ConversationStore;
  readonly grant: LiveCallGrant;
  /** Aborts when the entry ends, for any reason. */
  readonly signal: AbortSignal;
  /** Storage only, for an accepted itemized answer reaching the queue head or retrying once. */
  readonly canRetryBookingAnswer: (stopped?: () => boolean) => boolean;
  /**
   * The hooks for a spoken owner message. Call `acceptRequest()` when the request is accepted, before any await of its own storage,
   * and keep the opaque view for that request only. Where the join owner's storage CREATES Dan's message (never for one it found
   * already stored or one that failed), call `anchorRequest(messageId, view)` right after that write and before the words reach a
   * tool; a message this grant stored from its own transcript and that the request then takes is anchored the same way. The shared
   * `WorkContext` binds the view to the message and keeps the first pin; with no view nothing is pinned and the message stays
   * unknown. The entry itself takes no view for speech, because the broker has no utterance-start hook.
   */
  readonly acceptRequest: () => RequestView | undefined;
  readonly anchorRequest: (messageId: string, view: RequestView | undefined) => RequestPin | 'no_view';
  /** The authenticated request of the socket that opened this call, for a join whose tools act for that owner session. Absent on a host built without one. */
  readonly request?: FastifyRequest | undefined;
  /**
   * Where Dan is for this Windows call: the origin the host verified for its first offer, moved by each verified
   * `jarvis.live.windows.context` update (undefined after an update that did not verify). It is read again at each use; `at` reads it as
   * it was at an earlier moment, such as when Dan's words began. The shared tab's grant is on it only on that very tab and is dropped once
   * revoked. Undefined for a call that named none, so a request is then `windowsScopeUnbound`. A typed turn gets it from the host at Send, never from its frame.
   */
  readonly mail?: () => MailSnapshot | undefined;
  readonly windowsOrigin?: (at?: WindowsTurnOrigin) => WindowsTurnOrigin | undefined;
  /** Whether Dan is sharing this source right now (camera or screen), read from the transport's own record and never from a frame. False before the transport exists. */
  readonly sharing: (source: LiveShareSource) => boolean;
  /**
   * Dan's standalone spoken "Stop" (#2762), read by the join from its transcript of provider session `epoch`: what Stop all ends
   * here ends, and so does his other running work. A replaced session's words are ignored and the call goes on.
   */
  readonly spokenStop: (epoch: number) => void;
  /** A spoken "Stop" that Jarvis's own words may explain ended nothing: Dan is told so. */
  readonly unclearStop: (epoch: number) => void;
  /** Whether Jarvis is saying "stop" in another of Dan's calls now, so this microphone hearing it is not Dan. */
  readonly saidElsewhere: () => boolean;
  /**
   * The Home briefing this call's first offer named, already found current at the offer (see the header). Absent for a call that named
   * none. The join resolves it again for the ask it binds it to, and says what happened through `report`.
   */
  readonly homeBriefing?: LiveHomeBriefing;
}

/**
 * How the host reads Home for the briefing a first offer names: only an exact `{id, revision}` that Home still holds is an item,
 * anything else is `'stale'` (replaced or dismissed) or `'unavailable'`. `createLiveEntryModule` supplies `app.homeBriefing`; a host
 * built directly has none, and then an offer that names a briefing is refused, never ignored.
 */
export type LiveHomeBriefingPort = Pick<HomeBriefingService, 'resolve'>;

export interface LiveHomeBriefing {
  readonly ref: HomeBriefingRef;
  readonly port: LiveHomeBriefingPort;
  /** Tells Dan's client what became of the briefing with the shared `jarvis.voice.home_briefing` frame. Fixed words only; the card's text never goes in it. */
  readonly report: (status: HomeBriefingVoiceStatus['status']) => void;
}

/**
 * How the host verifies the Windows origin a first offer names. `createLiveEntryModule` supplies one on `app.workspaceCommands`; a host
 * built directly has none, and then an offer that names an origin is refused, never trusted.
 */
export interface LiveWindowsOriginPort {
  /** The origin for this owner, or undefined when the app session, its snapshot, the tab or the grant does not check out. Never throws. */
  resolve(ownerObjectId: string, origin: WindowsOriginInput, tabGrant: string | undefined): WindowsTurnOrigin | undefined;
  isRevoked(tabGrant: string): boolean;
  /** Ends a shared-tab grant for good. Called once when the call that carried it ends. */
  revoke(tabGrant: string): void;
}

export interface LiveEntryHostOptions {
  /** Provider ports. Loopback only unless the host that built them opted out; this module never builds them. */
  readonly ports: LiveFoundryTrialPorts;
  /**
   * Authored by the server alone (`createLiveTrialSessionConfig`); it never sees the device. `windows` says the first offer named a
   * Windows origin this host verified. It may read a saved setting first. Read once per call.
   */
  readonly sessionConfig: (grant: LiveCallGrant, call: { readonly windows: boolean; readonly origin?: WindowsTurnOrigin }) => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>;
  readonly bind: (context: LiveEntryBindContext) => LiveEntryBindings;
  /** Validates and binds a Windows typed frame's `windowsOrigin`, `windowsTabGrant` and `mailSelection`. Default: refuse any of them. */
  readonly bindContext?: (context: LiveTypedContext) => string | undefined;
  /** Verifies the Windows origin (and shared tab) a first offer names. Default: none, so such an offer is refused. */
  readonly windowsOrigin?: LiveWindowsOriginPort;
  /**
   * Reads Home for the briefing a first offer names, when the host can. Called when an offer arrives, because Home registers its port
   * after this module is built; undefined means no briefing can be discussed, the entry frame does not advertise it and an offer
   * that names one is refused `briefing_unavailable`. `createLiveEntryModule` supplies `() => app.homeBriefing` unless given another.
   */
  readonly homeBriefing?: () => LiveHomeBriefingPort | undefined;
  /**
   * The Windows stop link. `createLiveEntryModule` supplies one per grant on `app.workspaceCommands.windowsBrowser` unless it is given
   * another (`(binding, report) => linkWindowsStopsToLive(channel, binding, report)`); a host built directly has none unless it passes
   * one. Built once per grant and closed once when it ends.
   */
  readonly stopLink?: LiveStopLinkFactory;
  readonly clock?: LiveClock;
  readonly bounds?: LiveBounds;
  /** `answered` (default): saved text becomes one `ask_jarvis` turn on the broker's lane. `unsupported`: no typed input; it is never announced. */
  readonly typed?: 'answered' | 'unsupported';
  /**
   * Reads the picture a typed Send names (`input_text.visual`, live-typed-visual.ts): the app's `/screen/frames` captioner that Chat and
   * Voice use. Absent: typed input never advertises or accepts a picture.
   */
  readonly vision?: VoiceFrameCaptioner;
  readonly newId?: () => string;
  /**
   * Records each call's provider-reported seconds and closure once per provider session, so the Usage report can show them next to
   * the confirmed or unconfirmed close. The provider session id stays inside this module and the store; it reaches no frame and no log.
   * Absent: nothing is recorded.
   */
  readonly usage?: LiveUsageSink;
  /** The app's running work for each owner (#2762), which this call joins and Dan's Stop all here also ends. */
  readonly ownerWork?: () => OwnerWorkRegistry | undefined;
  /** Told after the host itself writes a History line, so open Chats read it. */
  readonly messagesChanged?: () => void;
  /** Dan's running calls and the conversation a recovery may continue; absent without a database (#2910). */
  readonly calls?: () => { readonly presence: CallPresence | null | undefined; readonly records: CallRecovery | undefined } | undefined;
}

type LiveEntryLog = Pick<FastifyBaseLogger, 'info' | 'warn'>;

export interface LiveEntryConnection {
  readonly scope: LiveTypedScope;
  readonly ownerObjectId: string;
  /** The owner session this socket authenticated with; absent for an Entra token. A conversation is only ever returned to by the same one. */
  readonly ownerSessionId?: string | undefined;
  readonly store: ConversationStore;
  /** The server's shared record of the stops Dan has in view. Absent: nothing is pinned (a request then stays unknown). */
  readonly workContext?: Pick<WorkContext, 'acceptRequest' | 'noteRequest'>;
  /** The authenticated request of this socket, handed to the join as it is. The entry itself reads nothing from it. */
  readonly request?: FastifyRequest;
  readonly log: LiveEntryLog;
  readonly send: (frame: LiveFrame) => void;
  readonly close: (code: number, reason: string) => void;
}

export interface LiveEntry {
  /** One parsed JSON object from the authenticated socket. */
  receive(frame: Readonly<Record<string, unknown>>): void;
  /** Ends the call synchronously. Keep revocation registered until the bounded answer drain finishes. */
  socketClosed(): Promise<void>;
  /** Dan's owner session was revoked. */
  revoke(): void;
  /**
   * The service is stopping. Resolves after the call is closed, its History and Usage writes made so far have settled and every orphan
   * close the transport has started has ended, or `closerWaitMs` has passed since the stop began, whatever is still running. A closer
   * the transport starts later, for a create still pending or a close timer not yet fired, is not waited for.
   */
  shutdown(closerWaitMs?: number): Promise<void>;
}

// The service stops at its 5 s deadline (shutdown.ts) whatever still runs, so it waits less than that for a host close.
const SHUTDOWN_CLOSER_WAIT_MS = 3_000;

export interface LiveEntryHost {
  open(connection: LiveEntryConnection): LiveEntry;
  /** Resolves when every transport's session cleanup (`settled()`) that this host has started has finished. */
  idle(): Promise<void>;
  /**
   * Ends the one conversation a lost socket left open for its owner to return to, if there is one. While this server is
   * `stopping`, one another server's recovery goes on in stays open. Never rejects.
   */
  endRetained(stopping?: boolean): Promise<void>;
}

export const systemLiveClock: LiveClock = {
  now: () => performance.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

// The error class only: a message can carry an endpoint, a header or a provider's words.
const safeFailure = (error: unknown): string => (error instanceof Error ? error.name.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 60) || 'Error' : 'unknown');

type EndReason =
  | 'end' | 'hangup' | 'content' | 'replaced' | 'revoked' | 'shutdown' | 'failed' | 'refused' | 'invalid' | 'typed' | 'socket' | 'session_lost'
  | 'provider_unavailable' | 'not_idle';

// A lost connection, a provider that could not serve a return or a recovery another call overtook, never anyone's decision: the
// conversation waits for Dan's return.
const RETAINABLE: ReadonlySet<EndReason> = new Set<EndReason>(['socket', 'session_lost', 'provider_unavailable', 'not_idle']);

// A reason the client is told about with `jarvis.live.ended`. A refused offer already said so, and a gone socket cannot hear.
const NOTIFIED: ReadonlySet<EndReason> = new Set<EndReason>(['end', 'hangup', 'content', 'replaced', 'revoked', 'shutdown', 'failed', 'session_lost']);
// Foundry's own `session.closed` reasons, so a provider string never reaches a log field.
const FOUNDRY_CLOSE_REASONS: ReadonlySet<string> = new Set(['close_requested', 'expired', 'content', 'remote_hangup', 'connection_lost']);
const closeReasonWord = (reason: string | undefined): string =>
  reason !== undefined && FOUNDRY_CLOSE_REASONS.has(reason) ? reason : reason === undefined || reason === 'unknown' ? 'unknown' : 'other';
const CLOSE: Readonly<Record<EndReason, readonly [number, string]>> = {
  end: [1000, 'Live ended'],
  hangup: [1000, 'Live ended'],
  content: [1000, 'Live ended'],
  replaced: [1000, 'Live replaced'],
  revoked: [1008, 'Session ended'],
  shutdown: [1012, 'Service restarting; reconnect'],
  failed: [1011, 'Live failed'],
  refused: [1000, 'Live refused'],
  invalid: [1008, 'Invalid live event'],
  typed: [1008, 'Invalid typed input'],
  socket: [1000, 'Socket closed'],
  session_lost: [1000, 'Live ended'],
  provider_unavailable: [1000, 'Live refused'],
  not_idle: [1000, 'Live refused'],
};
const CONTROL_TYPES: ReadonlySet<string> = new Set(['jarvis.live.stop', 'jarvis.live.share', 'jarvis.live.hangup']);
const TYPED = 'jarvis.voice.input_text';
const UNSHARE = 'jarvis.live.windows.unshare';
const CONTEXT = 'jarvis.live.windows.context';
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const hasOnlyKeys = (frame: Readonly<Record<string, unknown>>, allowed: readonly string[]) =>
  Object.keys(frame).every(key => allowed.includes(key));

const refuseWindowsContext = () => 'Typed context is not supported on a Live call';

// What a first offer says about where Dan is, exactly as the shared Voice binding takes it (`isWindowsOriginInput`, and a tab grant
// only for a browser surface): the Windows app session, its surface and tab, and optionally the grant of the one tab he shares.
// A shape the shared binding would not accept is `invalid`, and so is any of it on the iPhone scope. `key` is these words, never a
// permission: the origin is only ever built by the host (`LiveWindowsOriginPort`).
interface OfferContext {
  readonly origin: WindowsOriginInput;
  readonly tab: string | undefined;
  readonly key: string;
}
interface VerifiedOfferContext {
  readonly origin: WindowsTurnOrigin;
  readonly key: string;
}

// An allow-list, not a pass-through: `share` names only what the transport knows how to declare, and `reserveVideo` is a plain boolean.
// Anything else ends the entry as invalid.
interface OfferVideo {
  readonly share: LiveShareSource | undefined;
  readonly reserve: boolean;
}

function readOfferVideo(frame: Readonly<Record<string, unknown>>): OfferVideo | 'invalid' {
  const { share, reserveVideo } = frame;
  if (share !== undefined && share !== 'camera' && share !== 'screen') return 'invalid';
  if (reserveVideo !== undefined && typeof reserveVideo !== 'boolean') return 'invalid';
  return { share, reserve: reserveVideo === true };
}

function readOfferContext(frame: Readonly<Record<string, unknown>>, scope: LiveTypedScope): OfferContext | undefined | 'invalid' {
  const { windowsOrigin: origin, windowsTabGrant: tab } = frame;
  if (origin === undefined && tab === undefined) return undefined;
  if (scope !== 'windows' || !isWindowsOriginInput(origin)) return 'invalid';
  if (tab === undefined) return { origin, tab: undefined, key: JSON.stringify([origin.sessionId, origin.surface, origin.tabId ?? null, null]) };
  if (origin.surface !== 'browser' || !isWindowsClientId(tab)) return 'invalid';
  return { origin, tab, key: JSON.stringify([origin.sessionId, origin.surface, origin.tabId ?? null, tab]) };
}

// The Home card a first offer names, in the shared ref's own shape (`homeBriefingRefSchema`, strict, bounded tokens). `key` is only for
// comparing two offers' words; it is never a permission, and nothing is bound until Home confirms the exact revision.
interface OfferBriefing {
  readonly ref: HomeBriefingRef;
  readonly key: string;
}

function readOfferBriefing(frame: Readonly<Record<string, unknown>>): OfferBriefing | undefined | 'invalid' {
  if (frame.homeBriefingRef === undefined) return undefined;
  const parsed = homeBriefingRefSchema.safeParse(frame.homeBriefingRef);
  return parsed.success ? { ref: parsed.data, key: JSON.stringify([parsed.data.id, parsed.data.revision]) } : 'invalid';
}

export const LIVE_BRIEFING_READ_MS = 5_000;

// Home's answer for the exact revision, bounded as Chat's and Realtime's are. Only a card Home still holds is `bound`; a replaced or
// dismissed one is `stale`; a Home that cannot answer, throws or runs out of time is `unavailable`. The card's text is never kept here.
async function readBriefing(port: LiveHomeBriefingPort, ref: HomeBriefingRef, signal: AbortSignal): Promise<HomeBriefingVoiceStatus['status']> {
  try {
    const item = await port.resolve(ref, AbortSignal.any([signal, AbortSignal.timeout(LIVE_BRIEFING_READ_MS)]));
    return item === 'stale' ? 'stale' : item === 'unavailable' ? 'unavailable' : 'bound';
  } catch {
    return 'unavailable';
  }
}

// An answer storage did not store as new. Named so the typed input's error log tells it apart from a thrown storage failure.
class LiveTypedAnswerNotStored extends Error {
  override readonly name = 'LiveTypedAnswerNotStored';
  constructor(readonly outcome: string) { super(`Voice answer ${outcome}`); }
}

const isPromise = <T>(value: Promise<T> | T): value is Promise<T> =>
  typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';

// A Jarvis conversation id as the store mints it. The client names one only to RETURN to it; the host decides whether that is allowed.
const CONVERSATION_ID = /^[1-9][0-9]{0,18}$/u;

// The call id the broker lists a host-typed lookup under (live-webrtc.ts W14, built in live-typed-input.ts): a namespace the provider's
// own call ids never use. The entry never reads it as a permission: a stop reaches a turn only through a record of its own (below).
const TYPED_CALL_PREFIX = 'typed_';

// One typed Jarvis turn this entry handed to the broker for ONE grant, under the grant and epoch it was accepted for. It is what lets
// `stopRunningWork` name that turn and no other: the broker's call carries only a call id and a tool.
interface TypedTurn {
  readonly grantId: string;
  readonly epoch: number;
  dispatched: boolean;
  cancelled: boolean;
}

// The conversation a call holds and who it belongs to: the owner, the device kind and the owner session that opened it.
interface LiveConversationRef {
  readonly id: string;
  readonly owner: string;
  readonly scope: LiveTypedScope;
  readonly ownerSession: string | undefined;
}

// The conversation of a call whose socket was lost after the client learned its id. The call itself is gone (grant, transport, stop
// link and every run ended with the socket); only the conversation stays open, here, for its owner to return to.
interface RetainedConversation extends LiveConversationRef {
  readonly store: ConversationStore;
  readonly log: LiveEntryLog;
}

interface ActiveCall {
  /** Ends the call. With `handover` the conversation is not ended: the caller takes it over. */
  replace(handover?: boolean): Promise<void>;
  /** Ends it as Dan's own End does. */
  end(): void;
  /** Whether no other call of Dan's runs, here or on another server; rejects when that cannot be established. */
  alone(): Promise<boolean>;
  conversation(): LiveConversationRef | undefined;
}

export function createLiveEntryHost(options: LiveEntryHostOptions): LiveEntryHost {
  const clock = options.clock ?? systemLiveClock;
  const bounds = options.bounds ?? PROPOSED_LIVE_BOUNDS;
  const newId = options.newId ?? randomUUID;
  const typedMode = options.typed ?? 'answered';
  // One active entry per owner (L1): a new first offer replaces it, and its work stops with it. At most ONE conversation is kept for a
  // return after a lost connection, and only while no call is active: a new call, a return or a shutdown ends or takes it, so it never grows.
  const slot: { active: ActiveCall | undefined; retained: RetainedConversation | undefined } = { active: undefined, retained: undefined };
  const settling = new Set<Promise<void>>();

  // Writes of what a lost connection cut off still under way; a conversation is not ended under one.
  const notices = new Set<Promise<unknown>>();
  // Presence of ended calls still being released, awaited before a recovery asks whether anything runs.
  const releases = new Set<Promise<void>>();
  // Names this server process in the recovery record.
  const instance = randomUUID();
  // A recovery on another server (a deploy) goes on in this conversation, so stopping this one leaves it open.
  const continuedElsewhere = async (owner: string, scope: string, id: string): Promise<boolean> => {
    const record = await options.calls?.()?.records?.read(owner, scope).catch(() => undefined);
    return record?.jarvisSessionId === id && !record.ended && record.holder !== instance;
  };

  const endRetained = async (stopping = false): Promise<void> => {
    const retained = slot.retained;
    slot.retained = undefined;
    if (!retained) return;
    await Promise.allSettled([...notices]);
    try {
      if (stopping && await continuedElsewhere(retained.owner, retained.scope, retained.id)) return;
      await retained.store.endSession(retained.id, { allowWallClockFallback: false });
    } catch (error) {
      retained.log.warn({ failure: safeFailure(error) }, 'voice.live_entry.conversation_end_failed');
    }
  };

  // The broker owns every orphan close (`closeOrphan` below); the host only waits for what a transport has started. `settled()` never
  // rejects and covers only the closers running when it is called, so it is called again once a connect attempt has ended.
  const settle = (target: LiveTransport | undefined) => {
    if (!target) return;
    const run = target.settled();
    settling.add(run);
    void run.then(() => { settling.delete(run); });
  };

  const idle = async (): Promise<void> => {
    while (settling.size > 0) await Promise.all([...settling]);
  };

  // The close of a Foundry session the broker could not close (attach, `session.close`, wait for `session.closed`), bounded by the
  // injected clock and retried only on the broker's own `reattachDelaysMs` (no new limit). `closed` is Foundry's own confirmation;
  // anything else is `unconfirmed`. Each attempt is logged, so a close that needed a retry (or never reached Foundry) shows why.
  const closeOrphanFor = (log: LiveEntryLog) => (sessionId: string): Promise<LiveOrphanOutcome> =>
    closeLiveSession(options.ports.sideband, sessionId, {
      clock,
      attachMs: bounds.attachMs,
      closeMs: bounds.closeMs,
      retryDelaysMs: bounds.reattachDelaysMs,
      onAttempt: (attempt, result) => {
        if (result.status === 'closed') log.info({ outcome: 'closed', attempt }, 'voice.live_entry.orphan_attempt');
        else {
          const { why, httpStatus, stage, tokenMs } = result;
          log.warn({ outcome: 'unconfirmed', attempt, why, httpStatus, stage, tokenMs }, 'voice.live_entry.orphan_attempt');
        }
      },
    });

  const open = (connection: LiveEntryConnection): LiveEntry => {
    const { scope, ownerObjectId, store, log } = connection;
    const abort = new AbortController();
    const held: Array<() => void> = [];
    const inFlight = new Set<Promise<unknown>>();
    let finished = false;
    let opening = false;
    let openingSdp: string | undefined;
    let openingVideo: OfferVideo | undefined;
    let openingIdle: unknown;
    let transport: LiveTransport | undefined;
    // The Live usage hook for this call's grant. Its writes outlive the call (a close receipt and an orphan close arrive after it).
    let usageRecorder: ReturnType<typeof createLiveUsageRecorder> | undefined;
    let typed: LiveTypedInput | undefined;
    // The pictures this grant's typed Sends name, and which share each belongs to.
    let visuals: LiveTypedVisuals | undefined;
    let grant: LiveCallGrant | undefined;
    let conversation: Promise<string> | undefined;
    let teardown: Promise<void> = Promise.resolve();
    let connecting = 0;
    let connectSeq = 0;
    let inFlightSdp: string | undefined;
    // True while the broker answers a control the client just sent: its frames go out at once, in order, never held.
    let immediate = false;
    let pendingFinish: EndReason | undefined;
    // The canceller of the wait for a new offer after an epoch ended and left the call open.
    let cancelReoffer: (() => void) | undefined;
    // True while the broker handles a `jarvis.live.hangup`: it stops the call's runs before it reports the end, and the call is final
    // from the first of those callbacks, but `finish` waits for the control result. A receipt is HTTP and never lands inside that
    // synchronous window, so a report made in it can only be the transport's own re-entry: it is refused, never recorded or sent.
    let hangingUp = false;
    // The conversation this call holds, set once the call has one. `returned` is true for a call that took one over: its client named it.
    let own: LiveConversationRef | undefined;
    let returned = false;
    // True once a `ready` went out: the client then knows the conversation and may return to it.
    let readySent = false;
    // This call's presence among Dan's running calls, and the recovery record it keeps (#2910).
    let presence: CallPresenceHold | undefined;
    // Whether a return's call is still the only one of Dan's, asked again when its grant is given.
    let idleCheck: (() => Promise<boolean>) | undefined;
    // Whether no call of Dan's runs beside this one, once the calls ended here have let go.
    const soleCall = async (): Promise<boolean> => {
      const held = presence;
      await Promise.allSettled([...releases]);
      if (!held) throw new Error('Call presence lost');
      return held.alone();
    };
    // The conversation a return under way has proven to be this login's, and whether Dan ended this entry: his End during the
    // proof ends it.
    let proven: string | undefined;
    let closedByDan = false;
    let recorded = false;
    let records = Promise.resolve();
    const recordCall = (write: (to: CallRecovery) => Promise<void>): void => {
      const to = options.calls?.()?.records;
      if (!to) return;
      records = records.then(() => write(to)).catch(error => {
        log.warn({ where: 'record', failure: safeFailure(error) }, 'voice.call_presence_failed');
      });
    };
    // True when the call that replaces this one is taking its conversation over, so this call does not end it.
    let handedOver = false;
    // Dan hung this call up. It stays ended even when the ended session refused the frame and the call is lost afterwards.
    let hungUp = false;
    const ownerKey = ownerObjectId.toLowerCase();
    let stops: LiveGrantStops | undefined;
    // Cancels the typed turns still unfinished when Dan's Live Stop applies (`createLiveTypedWorkspace`).
    let stopTyped: ReturnType<typeof createLiveTypedWorkspace>['stop'] | undefined;
    // The join's own waiting work, ended by every Stop all, and its waiting spoken "Stop", decided before a typed message.
    let stopPending: (() => void) | undefined;
    let historyWritten: ((everything: boolean) => Promise<unknown>) | undefined;
    let cutOffSpeech: (() => Promise<unknown>) | undefined;
    let flushSpokenStop: (() => void) | undefined;
    let cutHeard: (() => void) | undefined;
    let saysStopHere: (() => boolean) | undefined;
    // Set with the transport: tell what a lost connection cut off (`live-interrupted.ts`).
    let tellCutOff: ((calls: (entry: LiveLedgerEntry) => boolean, typed: boolean) => Promise<void>) | undefined;
    // This call's part of Dan's Stop all when he says or presses it in another place.
    const ownWork: OwnerWork = {
      gap: { key: 'call', en: 'work in another call', da: 'arbejde i et andet opkald' },
      stop: owner => (owner === ownerKey ? stopAllHere(true) : 0),
      saysStop: owner => owner === ownerKey && saysStopHere?.() === true,
    };
    let leaveOwnerWork: (() => void) | undefined;
    // The Windows origin this call's first offer named and the host verified, with the offer's own words for it (`key`), so a reconnect
    // offer can only repeat them. Set once, when the grant is minted; no later offer rebinds it, and the client's words are never a stamp.
    let windowsContext: VerifiedOfferContext | undefined;
    // Where the latest context update says Dan is; its origin is undefined when that update did not verify.
    let here: { readonly origin: WindowsTurnOrigin | undefined } | undefined;
    let contextRevision = 0;
    const windowsMail = scope === 'windows' && !!options.windowsOrigin && !!connection.request?.server.mailService;
    let mail: MailSnapshot | undefined;
    // A later epoch can take a new turn on this socket, but cannot renew the old turn's access.
    const mailForTurn = (): MailSnapshot | undefined => {
      const current = mail;
      if (!current) return undefined;
      const epoch = transport?.snapshot().epoch;
      return {
        selection: current.selection,
        active: () => {
          const view = transport?.snapshot();
          return !!view && !view.revoked && view.epoch === epoch &&
            (view.phase === 'live' || view.phase === 'degraded') && current.active();
        },
      };
    };
    // A typed press can name the current selection, never install or replace it. Lapsed access does not end the call here:
    // the turn keeps its snapshot and `tool-execution` refuses it.
    const bindsMail = (value: unknown) => {
      const parsed = mailSelectionSchema.safeParse(value);
      const selected = mail?.selection;
      return parsed.success && selected &&
        parsed.data.accountId === selected.accountId && parsed.data.threadId === selected.threadId &&
        parsed.data.messageId === selected.messageId && parsed.data.revision === selected.revision;
    };
    // The shared-tab grants the host verified for this entry's offers (one, or more when an offer was refused after it checked out), kept
    // only so `unshare` can end them. Never a client's word and never sent back.
    const sharedTabs = new Set<string>();
    let openingContext: string | undefined;
    // The Home briefing this call's first offer named, by the offer's own words, so a reconnect offer can only repeat them. It is only
    // a record of what was named: nothing is bound from it after the call begins, and `begin` has already found it current.
    let briefing: OfferBriefing | undefined;
    let openingBriefing: string | undefined;
    // The view taken when a typed frame arrived, for the one `persist` the broker calls synchronously inside that `receive`. It is
    // spent there, before any await, so it belongs to that request only and a later write can never reuse it.
    let accepting: { readonly id: string; readonly view: RequestView } | undefined;
    let pendingAnswers: LiveEntryBindings['pendingAnswers'];
    let captureBookingAnswers: LiveEntryBindings['captureBookingAnswers'];
    const typedWrites = new Set<Promise<unknown>>();
    // Set only while a deliberate End or hang-up drains writes already accepted by this grant.
    let answerDrain: { readonly deadline: number; readonly done: Promise<void> } | undefined;
    const canRetryBookingAnswer = (stopped?: () => boolean) =>
      !stopped?.() && (!finished || (answerDrain !== undefined && clock.now() < answerDrain.deadline));
    let beforeTypedSave: LiveEntryBindings['beforeTypedSave'];
    let typedAnswerStored: LiveEntryBindings['typedAnswerStored'];

    const acceptRequest = (): RequestView | undefined => connection.workContext?.acceptRequest(ownerKey);
    const anchorRequest = (messageId: string, view: RequestView | undefined): RequestPin | 'no_view' => {
      if (view === undefined || !connection.workContext) return 'no_view';
      return connection.workContext.noteRequest(ownerKey, messageId, view);
    };

    // The call's name on the host-built Windows origin, which is how a device receipt is later joined to this call (W15). Only the
    // Windows scope and an origin built for THIS owner carry it, and every call that has such an origin does: Live cannot tell which
    // tool moves a device, and an unstamped call can never be confirmed. Anything already on the origin is overwritten or, where
    // this call may not carry one, removed: a name never comes from a client, and the transport accepts only this grant, epoch and call.
    const namedOrigin = (origin: WindowsTurnOrigin, name: ReturnType<typeof liveWorkName>): WindowsTurnOrigin => {
      const unnamed = { ...origin };
      delete unnamed.liveWork;
      const trusted = scope === 'windows' && typeof origin.ownerId === 'string' && origin.ownerId.toLowerCase() === ownerKey;
      return trusted ? { ...unnamed, liveWork: name } : unnamed;
    };
    const stampLiveWork = (call: LiveGrantedToolCall, owner: LiveOwnerWordsResult): LiveOwnerWordsResult => {
      if (owner.kind !== 'final') return owner;
      const origin = owner.words.windowsOrigin;
      if (origin === undefined) return owner;
      return { kind: 'final', words: { ...owner.words, windowsOrigin: namedOrigin(origin, liveWorkName(call)) } };
    };

    // What a press means besides its words, in the one shape both transports hash (`voicePressContext`): the Windows origin, the Mail
    // selection and the picture handle exactly as the client sent them. The tab grant is a per-connection authorization that `bindContext` revalidates
    // on every frame, so it is neither part of the press nor of its hash (neither are grant, call or epoch). A context the host's
    // `bindContext` let through but that is not that shape is `malformed`, never silently dropped from the press's identity.
    const pressContext = (context: LiveTypedContext): VoicePressContext | undefined | 'malformed' => {
      let windowsOrigin: WindowsOriginInput | undefined;
      let mailSelection: MailSelection | undefined;
      if (context.windowsOrigin !== undefined) {
        if (!isWindowsOriginInput(context.windowsOrigin)) return 'malformed';
        windowsOrigin = context.windowsOrigin;
      }
      if (context.mailSelection !== undefined) {
        const parsed = mailSelectionSchema.safeParse(context.mailSelection);
        if (!parsed.success) return 'malformed';
        mailSelection = parsed.data;
      }
      return voicePressContext({
        ...(windowsOrigin ? { windowsOrigin } : {}),
        ...(mailSelection ? { mailSelection } : {}),
        ...(context.visual ? { visual: context.visual } : {}),
      });
    };

    // Dan's typed message is committed once, through the shared Voice press storage, under his press id and BEFORE any model or tool
    // effect. Only `stored` may dispatch, and only that attempt binds the view taken when the frame arrived to the message it stored
    // (a view is read before the first await below and never taken again here). `saved` proves storage only: the message is
    // acknowledged as existing and nothing runs, is bound or is voiced for it, so a retry after a lost socket or a replaced host
    // reconciles the receipt without a new turn. A DEFINITIVE refusal stored nothing and is resolved as `{ refused }`, which the typed
    // input shows as a `rejected` receipt on a call that stays open: a reused id with other words or another context or conversation
    // (`conflict`, and a context that is not the shared shape, which no retry can make the same press), and a press storage cannot
    // take (`unavailable`, which includes a join it will not make). A failure whose outcome is unknown (a lost acknowledgement, a
    // thrown store error) is NOT a refusal: it rejects, which ends the call, and nothing retries here.
    const persistTurn = async (turn: LiveTypedTurn): Promise<LiveTypedSave> => {
      const view = accepting?.id === turn.clientMessageId ? accepting.view : undefined;
      accepting = undefined;
      const context = pressContext(turn.context);
      if (context === 'malformed') {
        log.warn({ outcome: 'context' }, 'voice.live_entry.typed_refused');
        return { refused: 'conflict' };
      }
      if (beforeTypedSave) await beforeTypedSave();
      const result = await saveVoicePress(store, {
        owner: ownerKey,
        id: turn.clientMessageId,
        sessionId: turn.jarvisSessionId,
        text: turn.text,
        ...(context ? { context } : {}),
      });
      if (result.status === 'stored') {
        const pinned = anchorRequest(result.message.id, view);
        log.info({ outcome: 'created', why: pinned }, 'voice.live_entry.typed_saved');
        return { messageId: result.message.id };
      }
      if (result.status === 'saved') {
        log.info({ outcome: 'replayed', ...(result.saved.dispatch ? { dispatch: result.saved.dispatch } : {}) }, 'voice.live_entry.typed_saved');
        return { messageId: result.saved.messageId, existing: true };
      }
      log.warn(
        { outcome: result.status, ...('reason' in result ? { reason: result.reason } : {}) },
        'voice.live_entry.typed_refused',
      );
      return { refused: result.status === 'conflict' ? 'conflict' : 'unavailable' };
    };

    // The typed input names a saved press no Jarvis turn was dispatched for, or ever will be (its T19). The store records that as
    // evidence on Dan's own message and does nothing else: no retry, no dispatch, no new press. Nothing waits for it, as nothing waits for
    // the press's own save, and a refusal (no press, already answered, no store) or a failure only leaves the press unknown.
    const markUndispatched = (press: LiveTypedUndispatched): Promise<void> =>
      markVoicePressUndispatched(store, {
        owner: ownerKey,
        sessionId: press.jarvisSessionId,
        requestMessageId: press.messageId,
      }).then(
        result => {
          log.info(
            { outcome: result.status, ...(result.status === 'unavailable' ? { reason: result.reason } : {}) },
            'voice.live_entry.typed_undispatched',
          );
        },
        (error: unknown) => {
          log.warn({ failure: safeFailure(error) }, 'voice.live_entry.typed_undispatched_failed');
        },
      );

    // The Jarvis answer, stored once per press and before it is voiced. An answer that already exists (another run of the press, or a
    // reply committed before this one finished) stays the answer in History and resolves `existing: true` with that message: the
    // broker records it as stored and this run's text is never voiced on top of it, nor reported as a failure. Whether it was heard is
    // unknown to storage. Every other refusal, and a store that throws, rejects, which voices nothing and which the broker reports once.
    const storeAnswer = async (reply: LiveTypedStoredReply): Promise<{ readonly messageId: string; readonly existing?: true }> => {
      // A write that has not started when the grant ends (replaced, revoked, End, lost socket) never starts: a turn that ignored its
      // abort cannot write an answer into the conversation of an authority that is gone. A write already started is never cancelled.
      if (finished) {
        log.warn({ outcome: 'grant_ended' }, 'voice.live_entry.typed_answer');
        throw new LiveTypedAnswerNotStored('grant_ended');
      }
      const save = () => saveTypedAnswer(store, {
        owner: ownerKey,
        sessionId: reply.jarvisSessionId,
        requestMessageId: reply.messageId,
        text: reply.text,
        model: null,
      });
      // A lost acknowledgement and a rejected insert look alike. Finish the same authorized
      // owner/session/press write once, even during a deliberate close. Never restart the turn.
      const write = save().catch(error => {
        if (!reply.itemizedBooking || !canRetryBookingAnswer(reply.stopped)) throw error;
        return save();
      });
      typedWrites.add(write);
      const result = await write.finally(() => typedWrites.delete(write));
      if (result.status === 'stored') {
        typedAnswerStored?.(reply.clientMessageId, result.message.id);
        log.info({ outcome: 'stored' }, 'voice.live_entry.typed_answer');
        return { messageId: result.message.id };
      }
      if (result.status === 'existing') {
        typedAnswerStored?.(reply.clientMessageId, result.message.id);
        log.info({ outcome: 'existing' }, 'voice.live_entry.typed_answer');
        return { messageId: result.message.id, existing: true };
      }
      log.warn(
        { outcome: result.status, ...(result.status === 'unavailable' ? { reason: result.reason } : {}) },
        'voice.live_entry.typed_answer',
      );
      throw new LiveTypedAnswerNotStored(result.status);
    };

    const send = (frame: LiveFrame) => {
      if (finished) return;
      try { connection.send(frame); } catch (error) { log.warn({ failure: safeFailure(error) }, 'voice.live_entry.send_failed'); }
    };

    // While a connect is in flight every frame about the call waits until its outcome frame is sent, so a frame about an epoch
    // never reaches the client before that epoch's `jarvis.live.ready`.
    const hold = (run: () => void) => {
      if (connecting > 0 && !immediate) {
        if (held.length >= MAX_HELD_FRAMES) {
          finish('failed');
          return;
        }
        held.push(run);
        return;
      }
      run();
    };
    const release = () => {
      const queued = held.splice(0);
      for (const run of queued) {
        if (finished) return;
        run();
      }
    };

    const endConversation = async (reason: EndReason): Promise<void> => {
      if (!conversation) return;
      try {
        // A replacement may need to enter before the old writer settles. Only a deliberate hang-up
        // drains already-authorized saves. Finishing the grant never waits to close its sockets.
        const pending = reason === 'end' || reason === 'hangup' ? [...typedWrites, ...(pendingAnswers?.() ?? [])] : [];
        if (pending.length) {
          const deadline = clock.now() + bounds.closeMs;
          const done = new Promise<void>(resolve => {
            const cancel = clock.after(bounds.closeMs, resolve);
            void Promise.allSettled(pending).then(() => { cancel(); resolve(); });
          });
          answerDrain = { deadline, done };
          try { await done; } finally { answerDrain = undefined; }
        }
        const id = await conversation;
        if (reason === 'shutdown' && await continuedElsewhere(ownerKey, scope, id)) return;
        await store.endSession(id, { allowWallClockFallback: false });
      } catch (error) {
        log.warn({ failure: safeFailure(error) }, 'voice.live_entry.conversation_end_failed');
      }
    };

    function finish(reason: EndReason, close?: { readonly code: number; readonly reason: string }): void {
      if (finished) return;
      // The broker takes the same snapshot inside a validated hang-up before cancelling the delegation.
      if (reason === 'end') captureBookingAnswers?.();
      finished = true;
      // Only Dan's own end stops a recovery from going on in the conversation: a loss, a failed rejoin or another call taking its
      // place does not.
      const deliberate = hungUp || reason === 'end' || reason === 'hangup' || reason === 'content' || reason === 'revoked' ||
        reason === 'invalid';
      closedByDan = deliberate;
      // Register the drain before abort or close can synchronously re-enter socketClosed and drop revocation.
      // Only a lost connection or an unreachable provider can leave this conversation open for the owner's return.
      const retain = RETAINABLE.has(reason) && !hungUp && own !== undefined && (readySent || returned);
      // A lost connection, a service stop or another call taking its place cuts work off (a stale socket is only known to be dead
      // then); Dan ending the call does not. Read before anything is aborted or closed, which would end it like any other work
      // of the session.
      const lost = !hungUp && (RETAINABLE.has(reason) || reason === 'shutdown' || reason === 'replaced');
      const cutOff = lost ? tellCutOff?.(entry => entry.outcome === 'running' || entry.outcome === 'detached' || entry.outcome === 'answered', true) : undefined;
      // The reply cut off now is stored once Dan's words before it are; a call that goes on here waits for it.
      const written = lost ? cutOffSpeech?.().catch(() => undefined) : undefined;
      if (written) {
        notices.add(written);
        void written.finally(() => notices.delete(written));
      }
      // A conversation that ends takes no reply, so the line is written under Dan's words first.
      teardown = retain ? Promise.resolve() : handedOver ? cutOff ?? Promise.resolve()
        : cutOff ? cutOff.then(() => endConversation(reason)) : endConversation(reason);
      // The grant's stop binding ends first, once and whatever ended the grant (replaced, revoked, End, failure, lost socket): nothing the
      // transport does while it closes can then be joined to a device receipt, a receipt after this is `not_stopped`, and Dan's stop of
      // its motion refuses. A reconnect of the same grant never reaches here, and the Windows app's own Stop is not this link's to end.
      try {
        stops?.close();
      } catch (error) {
        log.warn({ where: 'stop_link', failure: safeFailure(error) }, 'voice.live_entry.error');
      }
      cancelReoffer?.();
      leaveOwnerWork?.();
      // Before `abort`, which would discard the frames a return to this conversation may still need.
      visuals?.close(retain || (reason === 'replaced' && handedOver));
      abort.abort();
      if (slot.active === entry) slot.active = undefined;
      held.length = 0;
      log.info({ reason, session: grant !== undefined }, 'voice.live_entry.ended');
      try {
        // The transport owns the Foundry session: it sends `session.close`, stops every call it started and runs the host's one
        // `closeOrphan` for a session it could not close. A revoked grant is final, so a later connect on it is denied.
        if (reason === 'revoked') transport?.revoke();
        else transport?.close();
      } catch (error) {
        log.warn({ failure: safeFailure(error) }, 'voice.live_entry.close_failed');
      }
      settle(transport);
      typed?.closeSocket();
      const [code, text] = close ? [close.code, close.reason] as const : CLOSE[reason];
      // Recorded before anything awaits, so a return that arrives at once finds it; the call's own grant, transport, stop link and runs
      // are closed above and are never carried over.
      if (retain) slot.retained = { ...own!, store, log };
      if (deliberate && own) {
        const ended = own.id;
        recordCall(to => to.end(ownerKey, scope, ended));
      }
      // Presence is held until this call has written what it writes, so a recovery never runs beside it or reads an older record.
      const holding = presence;
      presence = undefined;
      if (holding) {
        const written = records;
        const released = Promise.allSettled([teardown, written]).then(() => holding.release()).catch(() => undefined);
        releases.add(released);
        void released.finally(() => releases.delete(released));
      }
      if (reason !== 'socket') {
        try {
          if (NOTIFIED.has(reason)) {
            connection.send({
              type: 'jarvis.live.ended',
              reason,
              ...(grant ? { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId } : {}),
            });
          }
        } catch { /* the socket is already gone */ }
        try { connection.close(code, text); } catch { /* the socket is already gone */ }
      }
    }

    const fail = (error: unknown) => {
      log.warn({ failure: safeFailure(error) }, 'voice.live_entry.failed');
      finish('failed');
    };

    // Logged before the `finished` guard: Foundry's `session.closed` and a sideband drop often arrive after the call ended, and
    // `session.closed` alone confirms that the provider closed the session. `callSeconds` is what this host measured from ready to the
    // end and `seconds` is Foundry's provider-reported duration. Azure's delayed `RealtimeUsageTime` aggregate is a cross-check against
    // them; neither it nor a `session_usage` row shows whether the session is still running.
    const readyAt = new Map<number, number>();
    const callSecondsOf = new Map<number, number>();
    const logEpoch = (event: LiveLifecycleEvent) => {
      if (event.kind === 'ready') {
        readyAt.set(event.epoch, clock.now());
      } else if (event.kind === 'degraded') {
        log.warn({ outcome: 'dropped', epoch: event.epoch, ...(event.closeCode !== undefined ? { closeCode: event.closeCode } : {}) }, 'voice.live_entry.sideband');
      } else if (event.kind === 'recovered') {
        log.info({ outcome: 'recovered', epoch: event.epoch }, 'voice.live_entry.sideband');
      } else if (event.kind === 'context' && event.eventId.startsWith(LIVE_PROGRESS_EVENT_PREFIX)) {
        log.info({ outcome: event.status, epoch: event.epoch, ...(event.code ? { reason: event.code } : {}) }, 'voice.live_entry.progress');
      } else if (event.kind === 'close_unconfirmed') {
        log.warn({ epoch: event.epoch, why: event.why, closeCode: event.closeCode }, 'voice.live_entry.close_unconfirmed');
      } else if (event.kind === 'reattach_failed') {
        const { kind, ...failure } = event;
        log.warn({ outcome: kind, ...failure }, 'voice.live_entry.sideband');
      } else if (event.kind === 'ended') {
        const started = readyAt.get(event.epoch);
        if (started !== undefined) callSecondsOf.set(event.epoch, (clock.now() - started) / 1000);
        const callSeconds = callSecondsOf.get(event.epoch);
        log.info({
          reason: event.reason,
          epoch: event.epoch,
          closeSent: event.closeSent,
          ...(callSeconds !== undefined ? { callSeconds } : {}),
        }, 'voice.live_entry.epoch_ended');
      } else if (event.kind === 'usage') {
        const seconds = event.usage.seconds;
        const provider = typeof seconds === 'number' ? { seconds } : {};
        if (event.closeReason === undefined) {
          log.info({ epoch: event.epoch, ...provider }, 'voice.live_entry.session_usage');
        } else {
          const callSeconds = callSecondsOf.get(event.epoch);
          log.info({
            reason: closeReasonWord(event.closeReason),
            epoch: event.epoch,
            ...provider,
            ...(callSeconds !== undefined ? { callSeconds } : {}),
          }, 'voice.live_entry.session_closed');
        }
      }
    };

    // A lost session leaves the call open for a new offer, but a client that sends none would keep a dead call (and its microphone)
    // open for ever, so the host ends it. Work the broker kept running and a lookup still running are waited for first, because
    // ending the call would stop them; Dan's End still ends it at once.
    const awaitReoffer = () => {
      cancelReoffer?.();
      cancelReoffer = clock.after(bounds.reofferMs, () => {
        if (finished || !transport) return;
        const view = transport.snapshot();
        const working = view.ledger.some(entry => entry.outcome === 'detached') || view.lookups.some(lookup => lookup.outcome === 'running');
        if (connecting > 0 || (view.phase === 'ended' && working)) awaitReoffer();
        else if (view.phase === 'ended') finish('session_lost');
      });
    };

    const lifecycle = (event: LiveLifecycleEvent) => {
      logEpoch(event);
      if (finished) return;
      // Recorded at once, never held: a typed Send checks its picture against the share running now.
      visuals?.lifecycle(event);
      // Only these two end the whole call at once. Every other end of an epoch leaves it open for a new offer.
      if (event.kind === 'ended' && (event.reason === 'hangup' || event.reason === 'content')) {
        const reason = event.reason;
        hold(() => typed?.lifecycle(event));
        if (immediate) pendingFinish = reason;
        else finish(reason);
        return;
      }
      hold(() => typed?.lifecycle(event));
      if (event.kind === 'ended' && event.reconnectable) awaitReoffer();
      // Calls a lost session ended before they were kept; the next session never knows of them.
      if (event.kind === 'ended' && !hungUp && event.reason !== 'hangup' && event.reason !== 'content' && event.reason !== 'revoked' &&
          event.unfinishedCallIds.length) {
        const ended = new Set(event.unfinishedCallIds);
        void tellCutOff?.(entry => entry.epoch === event.epoch && ended.has(entry.callId) && entry.outcome === 'session_ended', false);
      }
    };

    const shareCutOff = async (active: LiveTransport, sessionId: string, epoch: number): Promise<void> => {
      try {
        await Promise.allSettled([...notices]);
        const content = await interruptedTurn(store, sessionId);
        if (content && !finished && active.snapshot().epoch === epoch) active.appendContext(content, `jarvis-cut-off-${epoch}`);
      } catch (error) {
        log.warn({ where: 'interrupted_context', failure: safeFailure(error) }, 'voice.live_entry.error');
      }
    };

    const connect = async (sdp: string, video: OfferVideo): Promise<void> => {
      const active = transport;
      if (!active || finished) return;
      // The same offer is the same SDP declaring the same share and reservation: a different declaration is not a retry.
      const offered = `${video.share ?? ''}|${video.reserve ? 'reserve' : ''}|${sdp}`;
      if (inFlightSdp === offered) return;
      inFlightSdp = offered;
      connectSeq += 1;
      const seq = connectSeq;
      connecting += 1;
      const attempt = active.connect({ sdp, ...(video.share ? { share: video.share } : {}), ...(video.reserve ? { reserveVideo: true } : {}) });
      inFlight.add(attempt);
      let result: LiveConnectResult;
      try {
        result = await attempt;
      } catch (error) {
        connecting -= 1;
        inFlight.delete(attempt);
        settle(active);
        fail(error);
        return;
      }
      connecting -= 1;
      inFlight.delete(attempt);
      // A failed attach or a create that resolved after the end is an orphan the transport found while this attempt ran: its closer is
      // already running, so waiting on it now covers it. A closer found later is covered by the next `settle` (the end, the shutdown).
      settle(active);
      // An End, a revocation or a newer offer took over while this one was in flight: its answer is for nobody.
      if (finished) return;
      if (seq !== connectSeq) return;
      inFlightSdp = undefined;
      const check = idleCheck;
      if (result.status === 'ready' && check) {
        // Another process may have started a call since this recovery was let in: then it is refused, not run beside it.
        let alone: boolean | undefined;
        try {
          alone = await check();
        } catch (error) {
          log.warn({ where: 'recovery_grant', failure: safeFailure(error) }, 'voice.call_presence_failed');
        }
        if (finished || seq !== connectSeq) return;
        idleCheck = undefined;
        if (!alone) {
          const reason = alone === false ? 'call_active' : 'call_state_unknown';
          log.info({ outcome: 'denied', reason }, 'voice.live_entry.offer');
          send({ type: 'jarvis.live.refused', status: 'denied', reason });
          finish('not_idle');
          return;
        }
      }
      if (result.status === 'ready') {
        log.info({ outcome: 'ready', epoch: result.epoch, video: result.video, videoDirection: result.videoDirection }, 'voice.live_entry.offer');
        readySent = true;
        if (!recorded) {
          recorded = true;
          recordCall(to => to.write(ownerKey, scope, {
            jarvisSessionId: result.jarvisSessionId, login: loginOf(connection.ownerSessionId), holder: instance, ended: false,
          }));
        }
        // The session, the grant and the epoch are the broker's own, on a first connect and on every resume.
        send({
          type: 'jarvis.live.ready',
          jarvisSessionId: result.jarvisSessionId,
          grantId: result.grantId,
          epoch: result.epoch,
          sdpAnswer: result.sdpAnswer,
          video: result.video,
        });
        release();
        // A new provider session on this conversation is told, quietly, what the lost connection cut off.
        if (returned || result.epoch > 1) void shareCutOff(active, result.jarvisSessionId, result.epoch);
        return;
      }
      log.info({ outcome: result.status, reason: result.reason }, 'voice.live_entry.offer');
      send({ type: 'jarvis.live.refused', status: result.status, reason: result.reason });
      release();
      // Nothing of Live exists for the device (or its grant is gone): it uses the ordinary Voice route. A return or a reconnect the
      // provider could not serve ends this call only, so Dan's next tap can return to the conversation.
      if (result.status === 'fallback' && (readySent || returned)) finish('provider_unavailable');
      else if (result.status === 'fallback' || result.reason === 'replaced' || result.reason === 'revoked') finish('refused');
    };

    // The one answer to an offer that asks to return to a conversation this host cannot hand back: the entry stays open, nothing was
    // created, replaced or ended, and Dan's client decides whether a NEW call is what he wants. It never starts one by itself.
    const denyReturn = (reason: 'conversation_unavailable' | 'call_active' | 'call_state_unknown' = 'conversation_unavailable') => {
      opening = false;
      openingSdp = undefined;
      log.info({ outcome: 'denied', reason }, 'voice.live_entry.offer');
      send({ type: 'jarvis.live.refused', status: 'denied', reason });
    };

    const canRecover = () => {
      const calls = options.calls?.();
      return !!(calls?.presence && calls.records && store.reopenSession);
    };

    // A return that takes over no call starts only where no call of Dan's runs anywhere, in a conversation this login lost. Idle is
    // proven first, so `conversation_unavailable`, after which a client may start a new call, is never said while another call runs.
    // It holds the presence it proved that with, and replaces nothing.
    const claimIdle = async (wanted: string, retained: boolean): Promise<'call_active' | 'call_state_unknown' | 'conversation_unavailable' | undefined> => {
      if (slot.active) return 'call_active';
      const kept = slot.retained;
      if (retained) proven = wanted;
      const calls = options.calls!()!;
      let held: CallPresenceHold | undefined;
      try {
        await Promise.allSettled([...releases]);
        // This process's own calls count even where their lock failed or was lost.
        if (callsHere(calls.presence!, ownerKey)) return 'call_active';
        const entered = await calls.presence!.enter(ownerKey, true);
        if (entered === 'busy') return 'call_active';
        held = entered;
        const refuse = async (reason: 'call_active' | 'conversation_unavailable') => {
          await held!.release();
          return reason;
        };
        // An End stands, also one made on another server. Otherwise this server kept it for this login, or the record says this
        // login lost it.
        const record = await calls.records!.read(ownerKey, scope);
        if (record?.jarvisSessionId === wanted && record.ended) return await refuse('conversation_unavailable');
        if (!retained && (record?.jarvisSessionId !== wanted || record.login !== loginOf(connection.ownerSessionId))) {
          return await refuse('conversation_unavailable');
        }
        proven = wanted;
        // A call that began here while this one asked goes first.
        if (finished || slot.active) return await refuse('call_active');
        // Said before reopening, so a server stopping meanwhile leaves the conversation open.
        await calls.records!.write(ownerKey, scope, {
          jarvisSessionId: wanted, login: loginOf(connection.ownerSessionId), holder: instance, ended: false,
        });
        // A kept conversation is still open.
        if (!retained && !await store.reopenSession!(wanted)) return await refuse('conversation_unavailable');
        if (finished || slot.active) return await refuse('call_active');
        // A new call here that ran meanwhile ended what was kept.
        if (retained && slot.retained !== kept) return await refuse('conversation_unavailable');
        const uncount = countCall(calls.presence!, ownerKey);
        presence = {
          alone: async () => callsHere(calls.presence!, ownerKey) === 1 && entered.alone(),
          release: async () => { await entered.release(); uncount(); },
        };
        idleCheck = soleCall;
        return undefined;
      } catch (error) {
        await held?.release().catch(() => undefined);
        log.warn({ where: 'recovery', failure: safeFailure(error) }, 'voice.call_presence_failed');
        return 'call_state_unknown';
      }
    };

    // Ends a conversation Dan ended while the return to it was still being let in, as once in it.
    const giveUp = async (id: string): Promise<void> => {
      if (slot.retained?.id === id) slot.retained = undefined;
      recordCall(to => to.end(ownerKey, scope, id));
      try {
        await store.endSession(id, { allowWallClockFallback: false });
      } catch (error) {
        log.warn({ failure: safeFailure(error) }, 'voice.live_entry.conversation_end_failed');
      }
    };

    // The one answer to an offer whose Windows origin the host could not verify (no such app session of this owner, a tab that is gone
    // or minimised, a revoked or foreign grant, or a host with nothing to verify it with): the entry stays open, nothing was created,
    // replaced or ended, and the origin is never guessed. Dan's client decides whether to offer again, with a context it can still stand behind.
    const denyContext = () => {
      log.info({ outcome: 'denied', reason: 'windows_context_unavailable' }, 'voice.live_entry.offer');
      send({ type: 'jarvis.live.refused', status: 'denied', reason: 'windows_context_unavailable' });
    };

    // The one answer to an offer whose Home briefing is gone, replaced or unreadable (or that names one on a host with no Home): the entry
    // stays open, nothing was created, replaced or ended, no newer card is bound in its place, and no call starts by itself. The words
    // are Chat's own (`stale_briefing`, `briefing_unavailable`); the client decides whether to offer again without the briefing.
    const denyBriefing = (reason: 'stale_briefing' | 'briefing_unavailable') => {
      opening = false;
      openingSdp = undefined;
      openingBriefing = undefined;
      log.info({ scope, outcome: 'denied', reason }, 'voice.live_entry.offer');
      send({ type: 'jarvis.live.refused', status: 'denied', reason });
    };

    // What became of the briefing at an ask: the shared voice frame, in order with the transport's own frames (held while a connect is in
    // flight), and a log of the fixed word only. The model says nothing about a withheld ask, so this frame is how Dan's client knows.
    const reportBriefing = (status: HomeBriefingVoiceStatus['status']) => {
      if (finished) return;
      log.info({ scope, outcome: status, where: 'ask' }, 'voice.live_entry.home_briefing');
      hold(() => { send({ type: 'jarvis.voice.home_briefing', status }); });
    };

    // The origin a spoken request carries: where Dan was `at` (his words), or is now. The first offer's shared-tab grant goes only with
    // that tab, and not once revoked (the Windows app ended the share, or the call that carried it ended). No update adds one. A share
    // that ended after Dan spoke leaves that request no Windows access, never the access an unshared request has.
    const windowsOriginNow = (at?: WindowsTurnOrigin): WindowsTurnOrigin | undefined => {
      const bound = windowsContext?.origin;
      const place = at ?? (here ? here.origin : bound);
      if (!bound || !place) return undefined;
      const grant = bound.grant !== undefined && place.surface === 'browser' && place.tabId === bound.tabId && !options.windowsOrigin?.isRevoked(bound.grant)
        ? bound.grant : undefined;
      const ended = at?.grant !== undefined && options.windowsOrigin?.isRevoked(at.grant) === true;
      return { clientId: place.clientId, ownerId: place.ownerId, surface: place.surface, ...(place.tabId ? { tabId: place.tabId } : {}), ...(grant ? { grant } : {}), ...(ended ? { held: () => false } : {}) };
    };

    // Whether `wanted` is a conversation this very owner, on this device kind and owner session, may return to: the one a lost socket
    // left open, or the one of a call still held by a socket that has not been seen to close yet. Never another call's, never one that
    // ended, and nothing a client says about itself decides it.
    const claimReturn = (wanted: string): 'active' | 'retained' | undefined => {
      const mine = (candidate: LiveConversationRef | undefined) =>
        candidate !== undefined && candidate.id === wanted && candidate.owner === ownerKey && candidate.scope === scope &&
        candidate.ownerSession === connection.ownerSessionId;
      if (mine(slot.active?.conversation())) return 'active';
      if (slot.active === undefined && mine(slot.retained)) return 'retained';
      return undefined;
    };

    const begin = async (
      sdp: string,
      wanted: string | undefined,
      verified: VerifiedOfferContext | undefined,
      video: OfferVideo,
      named: { readonly briefing: OfferBriefing; readonly port: LiveHomeBriefingPort } | undefined,
      onlyIfIdle: boolean,
    ): Promise<void> => {
      try {
        // Home is asked before anything is created, replaced or ended, so a card that is gone leaves a call this owner already has as it
        // was. The exact `{id, revision}` is all that is checked: a newer card never stands in for it, and nothing falls back.
        if (named) {
          const found = await readBriefing(named.port, named.briefing.ref, abort.signal);
          if (finished) return;
          if (found !== 'bound') {
            denyBriefing(found === 'stale' ? 'stale_briefing' : 'briefing_unavailable');
            return;
          }
        }
        let source = wanted === undefined ? undefined : claimReturn(wanted);
        // A call still half open is replaced only while it is Dan's sole call, so a return never joins one begun since its socket
        // was lost, as Windows `/voice`. Its own shared lock is the one left out, so calls on other servers count.
        if (wanted !== undefined && source === 'active' && canRecover()) {
          const previous = slot.active!;
          let refusal: 'call_active' | 'call_state_unknown' | undefined;
          try {
            if (!await previous.alone()) refusal = 'call_active';
          } catch (error) {
            log.warn({ where: 'recovery', failure: safeFailure(error) }, 'voice.call_presence_failed');
            refusal = 'call_state_unknown';
          }
          if (finished) {
            // Dan's End while it asked ends the call he was returning to, and its conversation.
            if (closedByDan) {
              previous.end();
              await giveUp(wanted);
            }
            return;
          }
          // It may have been seen to close meanwhile, and is then returned to as a kept one.
          source = claimReturn(wanted);
          if (source === 'active' && refusal) {
            denyReturn(refusal);
            return;
          }
        }
        // Any other return proves first that no call of Dan's runs, where that can be read, so a call elsewhere is never joined by a
        // second one.
        if (wanted !== undefined && source !== 'active' && (onlyIfIdle || (source === 'retained' && canRecover()))) {
          let refusal = await claimIdle(wanted, source === 'retained');
          if (finished) {
            if (closedByDan && proven === wanted) await giveUp(wanted);
            return;
          }
          // Nothing may have begun between that answer and this turn: a return never takes the slot from a call.
          if (!refusal && slot.active) {
            await presence?.release();
            presence = undefined;
            refusal = 'call_active';
          }
          if (refusal) {
            denyReturn(refusal);
            return;
          }
        } else if (wanted !== undefined && source === undefined) {
          denyReturn();
          return;
        }
        // A return takes the conversation before anything awaits, so a second return of it finds it taken.
        if (wanted !== undefined) {
          returned = true;
          own = { id: wanted, owner: ownerKey, scope, ownerSession: connection.ownerSessionId };
          conversation = Promise.resolve(wanted);
          if (source === 'retained') slot.retained = undefined;
        }
        const previous = slot.active;
        slot.active = entry;
        presence ??= holdCallPresence(options.calls?.()?.presence, ownerKey,
          error => log.warn({ where: 'live', failure: safeFailure(error) }, 'voice.call_presence_failed'));
        if (previous) await previous.replace(source === 'active');
        if (finished) return;
        // Checked again at the grant: a call may have begun elsewhere since.
        if (source === 'active' && canRecover()) idleCheck = soleCall;
        // A recovery is a new call: a conversation another device left open does not outlive it either.
        if (onlyIfIdle && source === undefined) await endRetained();
        if (finished) return;
        if (wanted === undefined) {
          // A new call is Dan's choice of a new conversation, and ends the one a lost socket left open.
          await endRetained();
          if (finished) return;
          conversation = store.createSession({ channel: 'voice', language: 'en', ownerObjectId }).then(session => String(session.id));
        }
        const jarvisSessionId = await conversation!;
        if (finished) return;
        own = { id: jarvisSessionId, owner: ownerKey, scope, ownerSession: connection.ownerSessionId };
        const minted: LiveCallGrant = {
          jarvisSessionId,
          grantId: newId(),
          origin: scope,
          deviceInstanceId: newId(),
          video: [],
        };
        grant = minted;
        windowsContext = verified;
        briefing = named?.briefing;
        const recorder = createLiveUsageRecorder({
          sink: options.usage,
          jarvisSessionId,
          now: () => clock.now(),
          // Only the error class is logged: never the provider session id, the seconds or a message that may carry either.
          onError: error => { log.warn({ where: 'usage', failure: safeFailure(error) }, 'voice.live_entry.error'); },
        });
        usageRecorder = recorder;
        const bindings = options.bind({
          ownerObjectId,
          scope,
          store,
          grant: minted,
          signal: abort.signal,
          canRetryBookingAnswer,
          acceptRequest,
          anchorRequest,
          request: connection.request,
          windowsOrigin: windowsOriginNow,
          mail: mailForTurn,
          sharing: source => transport?.snapshot().sharing.includes(source) ?? false,
          spokenStop,
          unclearStop,
          saidElsewhere: () => options.ownerWork?.()?.saysStop(ownerKey, ownWork) === true,
          ...(named ? { homeBriefing: { ref: named.briefing.ref, port: named.port, report: reportBriefing } } : {}),
        });
        if (verified) {
          log.info({ scope, outcome: 'bound', why: verified.origin.grant ? 'shared_tab' : 'origin_only' }, 'voice.live_entry.windows_context');
        }
        // The typed turns this grant handed to the broker, by the call id the broker lists them under, for as long as their run is open.
        const typedTurns = new Map<string, TypedTurn>();
        const refuseTypedStop = (why: string) => { log.warn({ outcome: 'refused', why }, 'voice.live_entry.typed_stop'); };
        // The broker calls `stopRunningWork({callId}, tool)` once Dan's named stop ended a lookup it had already dispatched; its identity
        // carries no grant, epoch or delegation. Dan's stop of a typed lookup reaches the join's cancel only for the typed turn THIS
        // entry ran for THIS grant: its own record, dispatched, under the grant and epoch the broker's lookup names, and at most once.
        // The call id's prefix is never enough: an id nothing of this grant backs is refused and cancels nothing. A provider call (it
        // names its delegation or response) is the delegation adapter's own: it passes through whatever the call id is, and never reads
        // or marks a typed record, so a provider call and a lookup that share a call id are each cancelled once, by their own identity.
        function guardTypedStop(cancel: NonNullable<LiveEntryBindings['stopRunningWork']>): NonNullable<LiveEntryBindings['stopRunningWork']> {
          const refusal = (turn: TypedTurn, identity: VoiceToolIdentity, tool: string): string | undefined => {
            if (tool !== VOICE_TOOL_ASK_JARVIS) return 'not_ask_jarvis';
            if (turn.cancelled) return 'repeated';
            if (!turn.dispatched) return 'not_dispatched';
            const view = created.snapshot();
            if (finished || hangingUp || transport !== created || turn.grantId !== minted.grantId || view.grantId !== minted.grantId) return 'grant_ended';
            // The broker ended the lookup (`stopped`) before it called here, and only a dispatched one calls at all.
            const lookup = view.lookups.find(item => item.callId === identity.callId);
            if (!lookup || lookup.epoch !== turn.epoch || lookup.tool !== tool || !lookup.dispatched || lookup.outcome !== 'stopped') return 'lookup_mismatch';
            return undefined;
          };
          return (identity, tool, epoch) => {
            if (identity.delegationId !== undefined || identity.responseId !== undefined) {
              cancel(identity, tool, epoch);
              return;
            }
            const turn = typedTurns.get(identity.callId);
            if (!turn) {
              if (!identity.callId.startsWith(TYPED_CALL_PREFIX)) cancel(identity, tool, epoch);
              else refuseTypedStop('unknown_turn');
              return;
            }
            const why = refusal(turn, identity, tool);
            if (why) {
              refuseTypedStop(why);
              return;
            }
            turn.cancelled = true;
            log.info({ outcome: 'forwarded' }, 'voice.live_entry.typed_stop');
            cancel(identity, tool, epoch);
          };
        }
        const { observeProvider, onLifecycle: observeLifecycle, pendingAnswers: pendingSpoken, beforeTypedSave: saidFirst, typedAnswerStored: answerNamed, typedMessageSent, typedAnswerHandedOff, stopPending: endPending, flushSpokenStop: flushStop, cutHeard: cutWords, saysStop: jarvisSaysStop, spokenRequest, historyWritten: written, cutOffSpeech: cutSpeech, ...transportBindings } = bindings;
        stopPending = endPending;
        historyWritten = written;
        cutOffSpeech = cutSpeech;
        flushSpokenStop = flushStop;
        cutHeard = cutWords;
        saysStopHere = jarvisSaysStop;
        pendingAnswers = pendingSpoken;
        captureBookingAnswers = bindings.captureBookingAnswers;
        beforeTypedSave = saidFirst;
        typedAnswerStored = answerNamed;
        // Every provider event also reaches the typed input, which reads only transcript fragments, so a stored answer's reply-aloud append
        // can be measured whether or not the trial supplied `observeProvider`. Nothing it does changes what the transport sees.
        const sideband: LiveSidebandPort = {
          attach: (sessionId, handlers, signal) => options.ports.sideband.attach(sessionId, {
            ...handlers,
            event: event => {
              if (observeProvider) {
                // The broker names the epoch on every session it attaches; only an orphan's close, which is not this port, has none.
                try { observeProvider(event, handlers.epoch!); } catch (error) { log.warn({ where: 'observe', failure: safeFailure(error) }, 'voice.live_entry.error'); }
              }
              try { typed?.providerEvent(event); } catch (error) { log.warn({ where: 'typed_observe', failure: safeFailure(error) }, 'voice.live_entry.error'); }
              handlers.event(event);
            },
          }, signal),
        };
        // The Jarvis turn for a saved typed message, on the transport's one ask lane. A message a `saved` press found already stored
        // belongs to an earlier dispatch: the broker acknowledges it as existing and never runs it here a second time.
        const answeredTurn = answeredFromTransport({
          transport: () => transport,
          signal: abort.signal,
          isCurrent: () => !finished,
          newEventId: newId,
          store: storeAnswer,
        });
        // A typed turn reaches the Windows workspace verified for this call, never one that has been revoked before it runs.
        const typedWorkspace = createLiveTypedWorkspace({
          request: connection.request,
          ownerId: ownerObjectId,
          signal: abort.signal,
          origin: windowsOriginNow,
          mail: mailForTurn,
          isRevoked: grant => options.windowsOrigin?.isRevoked(grant) === true,
          isCurrent: (grantId, epoch) => answeredTurn.grantId() === grantId && answeredTurn.epoch() === epoch,
          named: (origin, { grantId, epoch, messageId }) =>
            namedOrigin(origin, liveWorkName({ grantId, epoch, identity: { callId: typedCallId(messageId) } })),
          answeredByHost: messageId => { created.answerLookup(typedCallId(messageId)); },
          onError: error => { log.warn({ where: 'typed_stop', failure: safeFailure(error) }, 'voice.live_entry.error'); },
        });
        stopTyped = typedWorkspace.stop;
        // Like a typed turn, spoken words act on Windows only while the connection that heard them, and any share they carried, are held.
        const holdSpoken = (call: LiveGrantedToolCall, owner: LiveOwnerWordsResult): LiveOwnerWordsResult => {
          const stamped = stampLiveWork(call, owner);
          if (stamped.kind !== 'final' || stamped.words.windowsOrigin === undefined) return stamped;
          const origin = stamped.words.windowsOrigin;
          const held = () => origin.held?.() !== false && !abort.signal.aborted && answeredTurn.grantId() === call.grantId &&
            answeredTurn.epoch() === call.epoch && !(origin.grant !== undefined && options.windowsOrigin?.isRevoked(origin.grant) === true);
          return { kind: 'final', words: { ...stamped.words, windowsOrigin: { ...origin, held } } };
        };
        // Read once per call: a reconnect keeps what the call started with, and a saved change reaches the next call.
        let callSession: ReturnType<LiveEntryHostOptions['sessionConfig']> | undefined;
        const created: LiveTransport = createLiveTransport({
          ...transportBindings,
          executor: typedWorkspace.executor(transportBindings.executor),
          ...(bindings.stopRunningWork ? { stopRunningWork: guardTypedStop(bindings.stopRunningWork) } : {}),
          // The host's trusted words, with this call's name on the Windows origin when (and only when) this grant may stamp it.
          resolveOwnerWords: (call, signal) => {
            const resolved = bindings.resolveOwnerWords(call, signal);
            return isPromise(resolved) ? resolved.then(owner => holdSpoken(call, owner)) : holdSpoken(call, resolved);
          },
          grant: minted,
          session: options.ports.session,
          sideband,
          clock,
          bounds,
          sessionConfig: callGrant => callSession ??= options.sessionConfig(callGrant, { windows: windowsContext !== undefined, ...(windowsContext ? { origin: windowsContext.origin } : {}) }),
          client: frame => { hold(() => { send(frame); }); },
          // Work kept past a lost session answers nobody there, so what Dan asked gets one line unless its answer was saved.
          onRetained: result => {
            transportBindings.onRetained?.(result);
            void tellCutOff?.(entry => entry.epoch === result.epoch && entry.callId === result.callId, false);
          },
          // The usage hook sees every event first: Foundry's `session.closed` often arrives after the call ended, and `lifecycle` drops it then.
          onLifecycle: event => {
            recorder.lifecycle(event);
            lifecycle(event);
            if (observeLifecycle) {
              try { observeLifecycle(event); } catch (error) { log.warn({ where: 'observe_lifecycle', failure: safeFailure(error) }, 'voice.live_entry.error'); }
            }
          },
          // The broker reports each orphan once and runs the host's ONE closer for it; the host records it (one row per provider session)
          // and logs it without the id.
          onOrphan: sessionId => { recorder.orphanReported(sessionId); log.warn({ scope }, 'voice.live_entry.orphan_reported'); },
          closeOrphan: closeOrphanFor(log),
          onOrphanSettled: (sessionId, outcome) => {
            recorder.orphanSettled(sessionId, outcome);
            const attempts = outcome.attempts !== undefined ? { attempts: outcome.attempts } : {};
            if (outcome.status === 'closed') {
              // Foundry's own `session.closed` from the closer's attach: its reason and provider-reported duration, the same pair a sideband close logs.
              const seconds = outcome.usage?.seconds;
              log.info({ outcome: 'closed', reason: closeReasonWord(outcome.reason), ...(typeof seconds === 'number' ? { seconds } : {}), ...attempts }, 'voice.live_entry.orphan_closed');
            } else {
              log.warn({ outcome: 'unconfirmed', why: outcome.why, ...attempts, ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}) }, 'voice.live_entry.orphan_unconfirmed');
            }
          },
          onError: (error, where) => { log.warn({ where, failure: safeFailure(error) }, 'voice.live_entry.error'); },
        });
        transport = created;
        tellCutOff = (wanted, withTyped) => {
          const view = created.snapshot();
          const calls = view.ledger.filter(wanted);
          // A typed turn still listed here has not finished, whatever its lookup already says: its answer may still be saving.
          const cutTyped = withTyped ? [...typedTurns].flatMap(([callId, turn]) => {
            const outcome = view.lookups.find(item => item.callId === callId)?.outcome;
            return turn.dispatched && !turn.cancelled && outcome !== 'stopped' && outcome !== 'session_ended'
              ? [callId.slice(TYPED_CALL_PREFIX.length)] : [];
          }) : [];
          if (!calls.length && !cutTyped.length) return Promise.resolve();
          const notice = tellInterrupted({
            store, owner: ownerKey, sessionId: jarvisSessionId, calls, spokenRequest, typed: cutTyped,
            writes: [...typedWrites, ...(pendingAnswers?.() ?? [])],
            written: () => options.messagesChanged?.(),
            onError: error => { log.warn({ where: 'interrupted_notice', failure: safeFailure(error) }, 'voice.live_entry.error'); },
          });
          notices.add(notice);
          void notice.finally(() => notices.delete(notice));
          return notice;
        };
        leaveOwnerWork = options.ownerWork?.()?.add(ownWork);
        if (options.vision?.openShare && typedMode === 'answered') {
          visuals = createLiveTypedVisuals({
            captioner: options.vision,
            ownerObjectId,
            sessionId: jarvisSessionId,
            grantId: minted.grantId,
            snapshot: () => transport?.snapshot(),
            signal: abort.signal,
            announce: frame => { hold(() => { send({ ...frame }); }); },
            record: (messageId, visualContext) => store.setVisualContext?.({ sessionId: jarvisSessionId, messageId, visualContext }),
            log: (outcome, captionMs) => { log.info({ outcome, ...(captionMs !== undefined ? { captionMs } : {}) }, 'voice.live_entry.typed_picture'); },
            onError: error => { log.warn({ where: 'typed_picture', failure: safeFailure(error) }, 'voice.live_entry.error'); },
          });
        }
        // ONE stop binding for this grant, before the first connect so no receipt can arrive earlier. It lives until the grant ends
        // (`finish`); a reconnect of the same grant keeps it. A receipt reaches only this transport.
        if (options.stopLink) {
          stops = bindLiveGrantStops({
            transport: { snapshot: () => created.snapshot(), reportEffect: report => hangingUp ? 'not_stopped' : created.reportEffect(report) },
            link: options.stopLink,
            onReport: (_report, outcome) => { log.info({ outcome }, 'voice.live_entry.device_stop'); },
            onError: error => { log.warn({ where: 'stop_link', failure: safeFailure(error) }, 'voice.live_entry.error'); },
          });
        }
        // The same turn, recorded for the one thing the broker's stop cannot tell the join: which turn it was, for which grant and epoch.
        // A record is made only for an id with no open record, so a reused id never replaces the turn Dan's stop must still reach, and it
        // is dropped when its run settles. The broker settles a stopped lookup after it has called `stopRunningWork`, so a stop finds it.
        const answered: typeof answeredTurn = {
          ...answeredTurn,
          ...(visuals ? { visual: visuals.resolve, confirmVisual: visuals.confirm } : {}),
          speak: (content, eventId, itemizedBooking) => {
            const epoch = answeredTurn.epoch();
            const outcome = answeredTurn.speak(content, eventId);
            if (epoch !== undefined && (outcome === 'sent' || outcome === 'queued')) {
              try { typedAnswerHandedOff?.(epoch, eventId, itemizedBooking); } catch (error) { log.warn({ where: 'typed_handed_off', failure: safeFailure(error) }, 'voice.live_entry.error'); }
            }
            return outcome;
          },
          run: (request, onDispatched, hold) => {
            const callId = `${TYPED_CALL_PREFIX}${request.messageId}`;
            if (typedTurns.has(callId)) return answeredTurn.run(request, onDispatched, hold);
            // The broker lists the lookup under the epoch live when it is asked, which a reconnect since Send has moved on.
            const turn: TypedTurn = { grantId: request.grantId, epoch: answeredTurn.epoch() ?? request.epoch, dispatched: false, cancelled: false };
            typedTurns.set(callId, turn);
            return answeredTurn.run(request, () => { turn.dispatched = true; onDispatched(); }, hold).finally(() => {
              if (typedTurns.get(callId) === turn) typedTurns.delete(callId);
            });
          },
        };
        typed = createLiveTypedInput({
          scope,
          jarvisSessionId,
          persist: typedWorkspace.persist(persistTurn),
          onUndispatched: markUndispatched,
          send: (frame, binding) => {
            // The binding is the host's scoping and never leaves the server; a frame another call owns is not this socket's to send.
            if (binding.jarvisSessionId !== jarvisSessionId || (binding.grantId !== undefined && binding.grantId !== minted.grantId)) return;
            send(frame);
          },
          close: (code, reason) => { finish('typed', { code, reason }); },
          onSent: epoch => typedMessageSent?.(epoch),
          bindContext: options.bindContext ?? (context =>
            context.windowsOrigin === undefined && context.windowsTabGrant === undefined && bindsMail(context.mailSelection)
              ? undefined : refuseWindowsContext()),
          ...(typedMode === 'answered' ? { answered: typedWorkspace.answered(answered) } : {}),
          // What happened to a stored answer's reply-aloud append, and what the provider's transcript showed after it: fixed words and the
          // epoch only, never the text. It records and changes nothing, so a missing row means nothing was observed.
          onOutcome: outcome => {
            if (outcome.kind === 'handoff') {
              log.info(
                { outcome: outcome.state, ...(outcome.why ? { why: outcome.why } : {}), ...(outcome.code ? { reason: outcome.code } : {}), epoch: outcome.epoch },
                'voice.live_entry.typed_handoff',
              );
            } else {
              log.info(
                { outcome: outcome.evidence, ...(outcome.why ? { why: outcome.why } : {}), epoch: outcome.epoch },
                'voice.live_entry.typed_speech',
              );
            }
          },
          onError: error => { log.warn({ failure: safeFailure(error) }, 'voice.live_entry.typed_error'); },
        });
        await connect(sdp, video);
      } catch (error) {
        fail(error);
      }
    };

    const offer = (frame: Readonly<Record<string, unknown>>) => {
      const sdp = frame.sdp;
      const wanted = frame.jarvisSessionId;
      if (!hasOnlyKeys(frame, ['type', 'sdp', 'jarvisSessionId', 'onlyIfIdle', 'windowsOrigin', 'windowsTabGrant', 'homeBriefingRef', 'share', 'reserveVideo']) || typeof sdp !== 'string' || sdp.length === 0 || sdp.length > LIVE_ENTRY_MAX_SDP_CHARS) {
        finish('invalid');
        return;
      }
      // A recovery Dan asked for: a return that may also go on in a conversation this host no longer holds, only while idle.
      const onlyIfIdle = frame.onlyIfIdle;
      if (onlyIfIdle !== undefined && (onlyIfIdle !== true || wanted === undefined || !canRecover())) {
        finish('invalid');
        return;
      }
      // What Dan declares on THIS offer for the video this very SDP carries: a source he shares now, a reserved video section he may
      // switch later, both or neither. Never read from an earlier offer, and the transport accepts it only for an answer that
      // negotiated video: a call without a video section never gains one (that is a new call, which only Dan starts).
      const video = readOfferVideo(frame);
      if (video === 'invalid') {
        finish('invalid');
        return;
      }
      // The optional `jarvisSessionId` is the client asking to RETURN to the conversation of a call it lost; without it the offer is a
      // new call. It carries no authority: the host checks it against what it kept for this owner (`claimReturn`).
      if (wanted !== undefined && (typeof wanted !== 'string' || !CONVERSATION_ID.test(wanted))) {
        finish('invalid');
        return;
      }
      // Where Dan is, for a Windows call that says so. A shape the shared binding would not take (or any of it on the iPhone) ends the entry.
      const named = readOfferContext(frame, scope);
      if (named === 'invalid') {
        finish('invalid');
        return;
      }
      // The Home card Dan opened Live from, in the shared ref's own shape; a malformed one ends the entry.
      const card = readOfferBriefing(frame);
      if (card === 'invalid') {
        finish('invalid');
        return;
      }
      if (transport) {
        // A later offer on the same call is a reconnect: the same grant, a new epoch, the old epoch ended as `replaced`. It may name
        // only this call's own conversation, and only repeat the Windows context and the Home briefing it was bound with (or say
        // nothing, and keep them): it can never change or add one. The briefing is not read again here: it was found current when the call began.
        if (wanted !== undefined && wanted !== own?.id) {
          finish('invalid');
          return;
        }
        if (named !== undefined && named.key !== windowsContext?.key) {
          finish('invalid');
          return;
        }
        if (card !== undefined && card.key !== briefing?.key) {
          finish('invalid');
          return;
        }
        void connect(sdp, video);
        return;
      }
      if (opening) {
        // The same offer again while the call is opening is a retry; anything else waits for the answer (L3).
        if (
          sdp !== openingSdp || named?.key !== openingContext || card?.key !== openingBriefing ||
          video.share !== openingVideo?.share || video.reserve !== openingVideo?.reserve || onlyIfIdle !== openingIdle
        ) finish('invalid');
        return;
      }
      // A briefing is never silently dropped: a host with no Home refuses the offer, so Dan's client does not believe it is discussing it.
      const homePort = card === undefined ? undefined : options.homeBriefing?.();
      if (card !== undefined && !homePort) {
        denyBriefing('briefing_unavailable');
        return;
      }
      // The context is checked before the call begins, because beginning replaces the call this owner already has: a context that does
      // not check out refuses this offer and leaves that call as it was. The host builds the origin; nothing of the frame is kept as one.
      let verified: VerifiedOfferContext | undefined;
      if (named !== undefined) {
        const port = options.windowsOrigin;
        let origin: WindowsTurnOrigin | undefined;
        try {
          origin = port?.resolve(ownerObjectId, named.origin, named.tab);
        } catch {
          origin = undefined;
        }
        if (!port || !origin || origin.ownerId.toLowerCase() !== ownerKey || (origin.grant !== undefined && port.isRevoked(origin.grant))) {
          denyContext();
          return;
        }
        const tabGrant = origin.grant;
        // A shared tab lasts as long as the call that carried it, however the call ends: the same rule as a Realtime connection's close.
        if (tabGrant) {
          abort.signal.addEventListener('abort', () => { port.revoke(tabGrant); }, { once: true });
          sharedTabs.add(tabGrant);
        }
        verified = { origin, key: named.key };
      }
      opening = true;
      openingSdp = sdp;
      openingVideo = video;
      openingContext = named?.key;
      openingBriefing = card?.key;
      openingIdle = onlyIfIdle;
      void begin(sdp, wanted, verified, video, card && homePort ? { briefing: card, port: homePort } : undefined, onlyIfIdle === true);
    };

    // Dan's stop also ends the device motion this grant's calls are still moving, a finished call's included: stopping only the call
    // would leave the page scrolling. Only the app's receipt says it stopped; a refusal (nothing moving, busy tab) claims nothing.
    const stopDeviceMotion = (target: Readonly<Record<string, unknown>>): Promise<unknown> => {
      if (!stops || !transport || target.kind === 'speech') return Promise.resolve();
      const bound = stops;
      const ledger = transport.snapshot().ledger;
      const signal = new AbortController().signal;
      const calls = () => target.kind === 'retained_work'
        ? [{ epoch: target.epoch as number, callId: target.callId as string }]
        : ledger.filter(entry => entry.delegationId === target.delegationId && entry.mayMoveDevice === true);
      const sent = target.kind === 'all_work'
        ? [bound.stopAll(ownerObjectId, signal)]
        : calls().map(call => bound.stop(ownerObjectId, call, signal));
      return Promise.allSettled(sent.map(stop => stop.catch((error: unknown) => {
        log.info({ failure: safeFailure(error) }, 'voice.live_entry.device_stop_not_sent');
      })));
    };

    // What a stop ends beyond the broker: typed turns still being saved, the join's waiting work and the motion those calls still move.
    const stopBeyondBroker = (target: Readonly<Record<string, unknown>>): Promise<unknown> => {
      stopTyped?.(target);
      if (target.kind === 'all_work') stopPending?.();
      return stopDeviceMotion(target);
    };

    // Everything Stop all ends in this call, which goes on. `elsewhere` says it was not said in this call's own words.
    const stopAllHere = (elsewhere: boolean): number => {
      if (finished || hangingUp || !transport) return 0;
      if (elsewhere) cutHeard?.();
      const outcome = transport.stopAllWork();
      if (outcome.status === 'rejected') return 0;
      void stopBeyondBroker({ kind: 'all_work' });
      return outcome.status === 'applied' ? outcome.stoppedCallIds.length : 0;
    };

    // Dan's Stop all here ends his other running work too (#2762); this call's own is already ended.
    const stopNoticeHere = () => conversationNotice(store, () => options.messagesChanged?.(), () => own?.id, 'en');
    const stopOwnerElsewhere = () => {
      const registry = options.ownerWork?.();
      if (registry) void stopOtherOwnerWork(registry, ownerKey, ownWork, log, 'en', stopNoticeHere());
    };

    const unclearStop = (epoch: number) => {
      if (finished || hangingUp || !transport || transport.snapshot().epoch !== epoch) return;
      void stopNoticeHere()(unclearStopNotice('en')).catch((error: unknown) => log.warn(
        { where: 'owner_stop_notice', failure: error instanceof Error ? error.name : 'unknown' }, 'voice.live_entry.error'));
    };

    // Dan's standalone spoken "Stop" is Stop all.
    const spokenStop = (epoch: number) => {
      if (finished || hangingUp || !transport || transport.snapshot().epoch !== epoch) return;
      try {
        log.info({ stopped: stopAllHere(false), language: 'en' }, 'voice.work_stopped');
        stopOwnerElsewhere();
      } catch (error) {
        fail(error);
      }
    };

    const control = (frame: Readonly<Record<string, unknown>>) => {
      if (!transport) {
        const requestId = typeof frame.requestId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(frame.requestId) ? frame.requestId : undefined;
        send({
          type: 'jarvis.live.control.result',
          for: typeof frame.type === 'string' ? frame.type.slice(0, 64) : 'unknown',
          ...(requestId ? { requestId } : {}),
          result: { status: 'rejected', reason: 'not_live' },
        });
        return;
      }
      if (frame.type === 'jarvis.live.hangup' && frame.grantId === grant?.grantId) hungUp = true;
      immediate = true;
      hangingUp = frame.type === 'jarvis.live.hangup';
      let outcome: LiveControlResult | undefined;
      try {
        outcome = transport.fromClient(frame);
      } catch (error) {
        fail(error);
      } finally {
        immediate = false;
        hangingUp = false;
      }
      // After the broker: it has just cancelled what was still running on the tab, so the stop is not refused as busy.
      if (frame.type === 'jarvis.live.stop' && outcome && outcome.status !== 'rejected' && !outcome.duplicate) {
        const target = frame.target !== null && typeof frame.target === 'object' ? frame.target as Readonly<Record<string, unknown>> : undefined;
        if (target) void stopBeyondBroker(target);
        // The pressed Stop all is the same command as the spoken one; a targeted stop stays in this call.
        if (target?.kind === 'all_work') {
          cutHeard?.();
          stopOwnerElsewhere();
        }
      }
      // A hangup or content close ends the call after its control result went out, not before.
      const reason = pendingFinish;
      pendingFinish = undefined;
      if (reason) finish(reason);
    };

    const typedInput = (frame: Readonly<Record<string, unknown>>) => {
      if (typed) {
        flushSpokenStop?.();
        // The request is accepted here, before any await of its own save, so the stop Dan has in view is the one on record NOW. The
        // broker calls `persist` synchronously inside `receive`, which spends this view; a duplicate frame never calls it again.
        const id = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.toLowerCase() : undefined;
        const view = id === undefined ? undefined : acceptRequest();
        accepting = id !== undefined && view !== undefined ? { id, view } : undefined;
        try {
          // Keep the verified selection in the press identity even for a normal composer Send.
          typed.receive(mail && frame.mailSelection === undefined ? { ...frame, mailSelection: mail.selection } : frame);
        } finally {
          accepting = undefined;
        }
        return;
      }
      // No call yet: the client sends typed text only after a `jarvis.voice.input_text.ready`, which only a live epoch announces.
      if (typeof frame.clientMessageId !== 'string') {
        finish('invalid');
        return;
      }
      send({ type: `${TYPED}.receipt`, clientMessageId: frame.clientMessageId, status: 'rejected', reason: 'not_ready' });
    };

    // Dan stops sharing a tab in mid-call. It ends every shared-tab grant this entry verified, on the app's own channel, and answers only
    // after the channel confirms each one is revoked: a port that does not fails the call (its grants end with it) instead of reporting
    // an unverified success. It answers over the entry socket's own authority, names nothing and echoes nothing, and it never shares.
    const unshare = (frame: Readonly<Record<string, unknown>>) => {
      const requestId = frame.requestId;
      if (scope !== 'windows' || !hasOnlyKeys(frame, ['type', 'requestId']) || (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)))) {
        finish('invalid');
        return;
      }
      const port = options.windowsOrigin;
      const ending = [...sharedTabs];
      let confirmed: boolean;
      try {
        for (const grant of ending) port?.revoke(grant);
        confirmed = ending.every(grant => port?.isRevoked(grant) === true);
      } catch {
        confirmed = false;
      }
      if (!confirmed) {
        log.warn({ scope, outcome: 'unconfirmed' }, 'voice.live_entry.windows_context');
        finish('failed');
        return;
      }
      sharedTabs.clear();
      const status = ending.length > 0 ? 'ended' : 'none';
      log.info({ scope, outcome: 'unshared', why: status }, 'voice.live_entry.windows_context');
      send({ type: 'jarvis.live.windows.unshared', ...(requestId === undefined ? {} : { requestId }), status });
    };

    // Dan moved to another surface or tab. The place is verified as the first offer's was, and must be in the same app runtime; one that is
    // not leaves the call with no origin rather than the old one.
    const moveContext = (frame: Readonly<Record<string, unknown>>) => {
      const { revision, windowsOrigin: input, mailSelection } = frame;
      const selection = mailSelection == null ? undefined : mailSelectionSchema.safeParse(mailSelection);
      if (scope !== 'windows' || !options.windowsOrigin || !hasOnlyKeys(frame, ['type', 'revision', 'windowsOrigin', 'mailSelection']) ||
        (mailSelection !== undefined && (!windowsMail || briefing !== undefined || selection?.success === false)) ||
        typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || !isWindowsOriginInput(input)) {
        finish('invalid');
        return;
      }
      const bound = windowsContext?.origin;
      let applied = false;
      if (bound && revision > contextRevision) {
        contextRevision = revision;
        let moved: WindowsTurnOrigin | undefined;
        try {
          moved = options.windowsOrigin.resolve(ownerObjectId, input, undefined);
        } catch {
          moved = undefined;
        }
        applied = moved !== undefined && moved.clientId === bound.clientId && moved.ownerId.toLowerCase() === ownerKey;
        mail = undefined;
        if (applied && selection?.success) {
          const snapshot: MailSnapshot = {
            selection: selection.data,
            active: () => mail === snapshot && !finished &&
              !!connection.request?.server.workspaceCommands.resolveWindowsContextUpdate(bound, input),
          };
          mail = snapshot;
          if (!snapshot.active()) {
            mail = undefined;
            applied = false;
          }
        }
        here = { origin: applied ? moved : undefined };
        log.info({ scope, outcome: applied ? 'moved' : 'unverified' }, 'voice.live_entry.windows_context');
      }
      send({ type: `${CONTEXT}.result`, revision, applied });
    };

    const entry: LiveEntry & ActiveCall = {
      receive(frame) {
        if (finished) return;
        const type = frame.type;
        if (type === 'jarvis.live.offer') offer(frame);
        else if (type === 'jarvis.live.end') {
          if (!hasOnlyKeys(frame, ['type'])) finish('invalid');
          else finish('end');
        } else if (typeof type === 'string' && CONTROL_TYPES.has(type)) control(frame);
        else if (type === TYPED) typedInput(frame);
        else if (type === UNSHARE) unshare(frame);
        else if (type === CONTEXT) moveContext(frame);
        else finish('invalid');
      },
      socketClosed() {
        finish('socket');
        return answerDrain?.done ?? Promise.resolve();
      },
      revoke() {
        answerDrain = undefined;
        finish('revoked');
      },
      async shutdown(closerWaitMs) {
        finish('shutdown');
        // Only the service's own stop bounds the wait. It also hands over what is still being said, before the database closes.
        const written = historyWritten?.(closerWaitMs !== undefined);
        const drained = (async () => {
          await Promise.allSettled([...inFlight]);
          // A create or an attach that ended after the first `settle` has started its closer by now.
          settle(transport);
          await Promise.allSettled([teardown, written, idle(), records]);
          // The Usage writes made so far (a closer's outcome, a late `session.closed`) finish before the process may stop.
          await usageRecorder?.idle();
        })();
        // One wait for all of it, so a create or a write that never ends cannot hold the service past it.
        await (closerWaitMs === undefined ? drained : new Promise<void>((resolve, reject) => {
          const cancel = clock.after(closerWaitMs, resolve);
          drained.then(() => { cancel(); resolve(); }, error => { cancel(); reject(error); });
        }));
      },
      async replace(handover = false) {
        answerDrain = undefined;
        handedOver = handover;
        finish('replaced');
        // A return waits, so it can be told what was cut off. Another call never waits on this one's writes.
        if (handover) await teardown;
      },
      end() { finish('end'); },
      alone: soleCall,
      conversation: () => own,
    };

    log.info({ scope }, 'voice.live_entry.opened');
    // `windowsContext` says this host can verify the Windows origin a first offer names. A client that does not see it names none: an older
    // host ends the entry as invalid for the unknown offer key, and a host built without a verifier refuses it. `homeBriefingVersion: 1`
    // (the word the Realtime ready frame uses) says the first offer may name the Home card Dan opened Live from (`homeBriefingRef`), on
    // either scope; a client that does not see it sends none. `shares` says an offer may declare the one source Dan shares (`share`), and
    // `reserveVideo` says it may keep a video section with nothing shared and switch sources later in the same call. A client that does
    // not see them never sends them.
    send({
      type: 'jarvis.live.entry',
      experimental: true,
      scope,
      maxSdpChars: LIVE_ENTRY_MAX_SDP_CHARS,
      ...(scope === 'windows' && options.windowsOrigin ? { windowsContext: true, windowsUnshare: true, windowsContextUpdates: true, ...(windowsMail ? { windowsMail: true } : {}) } : {}),
      ...(options.homeBriefing?.() ? { homeBriefingVersion: 1 } : {}),
      shares: ['camera', 'screen'],
      reserveVideo: true,
      // Says an offer may recover a lost conversation only while no call runs (`onlyIfIdle`).
      ...(canRecover() ? { onlyIfIdle: true } : {}),
    });
    return entry;
  };

  return { open, idle, endRetained };
}

export interface LiveEntryModuleOptions extends LiveEntryHostOptions {
  /** Nothing is registered unless this is exactly `true`. A production backend is never given this module. */
  readonly enabled: boolean;
}

type LiveEntryApp = Parameters<BackendModule['registerRoutes']>[0];

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
  else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
}

const firstHeaderValue = (raw: string | readonly string[] | undefined): string | undefined => {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  return undefined;
};

function registerLiveEntryRoute(app: LiveEntryApp, host: LiveEntryHost): void {
  app.get(LIVE_ENTRY_ROUTE, { websocket: true }, (socket, request) => {
    const log = request.log as FastifyBaseLogger;
    if (app.isStopping) {
      closeSocket(socket, 1012, 'Service restarting; reconnect');
      return;
    }
    if (request.principal === null) {
      closeSocket(socket, 1008, 'Unauthorized');
      return;
    }
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).some(key => key !== 'scope')) {
      closeSocket(socket, 1008, 'Unsupported voice query parameter');
      return;
    }
    const rawScope = query.scope;
    if (rawScope !== undefined && !isVoiceSettingsScope(rawScope)) {
      closeSocket(socket, 1008, 'Invalid voice scope');
      return;
    }
    const windowsHeader = firstHeaderValue(request.headers['x-jarvis-windows-client']);
    const scope = resolveVoiceScopeFromRequest({
      explicitScope: rawScope,
      headerScope: firstHeaderValue(request.headers['x-jarvis-voice-scope']),
      windowsClient: typeof windowsHeader === 'string' && windowsHeader.trim().length > 0,
      deviceLabel: request.ownerSession?.deviceLabel,
      userAgent: firstHeaderValue(request.headers['user-agent']),
    });
    const store = app.conversationStore;
    if (!store) {
      closeSocket(socket, 1011, 'Conversation storage unavailable');
      return;
    }
    if (request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      closeSocket(socket, 1008, 'Forbidden');
      return;
    }
    // The grant's origin is the device kind, so a call that cannot say which device it is on is refused rather than guessed.
    if (scope === 'shared') {
      closeSocket(socket, 1008, 'Live needs an iPhone or Windows voice scope');
      return;
    }

    const entry = host.open({
      scope,
      ownerObjectId: request.principal.objectId,
      ownerSessionId: request.ownerSession?.id,
      store,
      workContext: app.workContext,
      request,
      log,
      send: frame => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
      },
      close: (code, reason) => { closeSocket(socket, code, reason); },
    });

    const unregisterSessionConnection = request.ownerSession
      ? app.ownerSessionConnections?.register(request.ownerSession.id, () => { entry.revoke(); }) ?? (() => {})
      : () => {};
    const shutdown = () => entry.shutdown(SHUTDOWN_CLOSER_WAIT_MS);
    app.shutdownConnections.add(shutdown);

    socket.on('message', (data, binary) => {
      if (dataSize(data) > MAX_MESSAGE_BYTES) {
        closeSocket(socket, 1009, 'Live message too large');
        return;
      }
      const frame = parseVoiceEvent(data, binary);
      if (!frame || typeof frame.type !== 'string') {
        closeSocket(socket, 1008, 'Invalid live event');
        return;
      }
      entry.receive(frame);
    });
    let disconnected = false;
    const gone = () => {
      if (disconnected) return;
      disconnected = true;
      // End closes the socket before its answer write settles. Sign-out can still revoke that
      // write's retry until the drain ends. The provider's separate close never extends this wait.
      void entry.socketClosed().finally(unregisterSessionConnection);
      // A closer the broker already runs for this call keeps the shutdown hook until Foundry answers or the close deadline passes.
      void entry.shutdown().finally(() => { app.shutdownConnections.delete(shutdown); });
    };
    socket.once('close', gone);
    socket.once('error', gone);
  });
}

/** The opt-in Fastify module for `/voice/live`. Registers nothing unless `enabled` is exactly `true`. */
export function createLiveEntryModule(options: LiveEntryModuleOptions): BackendModule {
  return {
    id: LIVE_ENTRY_MODULE_ID,
    tools: [],
    registerRoutes: async app => {
      if (options.enabled !== true) return;
      // The stop link is one per grant on the app's own Windows channel, unless the host injected another: the same channel that
      // takes the Windows app's receipts, so a Stop the app makes itself is observed and never routed through this module.
      const stopLink: LiveStopLinkFactory = options.stopLink ??
        ((binding, report) => linkWindowsStopsToLive(app.workspaceCommands.windowsBrowser, binding, report));
      // The Windows origin (and shared tab) a first offer names is verified on the app's own Windows channel, the same checks the
      // Realtime relay makes, unless the host injected another: an offer is never trusted for it.
      const windowsOrigin: LiveWindowsOriginPort = options.windowsOrigin ?? {
        resolve: (owner, input, tab) => {
          const origin = withVoiceTab(app.workspaceCommands.resolveWindowsOrigin(owner, input), tab);
          return origin?.grant !== undefined && app.workspaceCommands.windowsBrowser.isRevoked(origin.grant) ? undefined : origin;
        },
        isRevoked: grant => app.workspaceCommands.windowsBrowser.isRevoked(grant),
        revoke: grant => { app.workspaceCommands.windowsBrowser.revokeGrant(grant); },
      };
      const host = createLiveEntryHost({ ...options, stopLink, windowsOrigin, homeBriefing: options.homeBriefing ?? (() => app.homeBriefing), ownerWork: options.ownerWork ?? (() => app.ownerWork),
        messagesChanged: options.messagesChanged ?? (() => app.nowEventHub.publish({ type: 'refresh' })),
        calls: options.calls ?? (() => ({ presence: app.callPresence, records: createCallRecovery(app.settingsStore) })) });
      registerLiveEntryRoute(app, host);
      // A conversation a lost connection left open for its owner is not any connection's to end, so the app's own shutdown ends it.
      app.shutdownConnections.add(() => host.endRetained(true));
    },
  };
}
