// The Windows client of the optional Live call (`/voice/live`). It lives in main, like the Voice transport it follows (voice-transport.mjs, whose socket,
// scope header and typed-text rules it reuses): the owner session token, the call's grant and its epoch never reach the renderer. The renderer is handed
// events without a grant or an epoch (`publicEvent` in shared/live-wire.mjs) and the answer SDP only as the result of `offer()`.
//
// One call per socket. `start()` opens the entry (nothing is minted, nothing is paid), `offer(sdp, context?, share?, reserve?, briefing?)` mints the grant and returns the host's answer (the optional context is the
// Windows origin of the first offer, and the tab Dan shared only when the entry frame advertised `windowsContext: true` AND `windowsUnshare: true`: shared/live-wire.mjs `offerContext`; the optional `briefing` is the Home card
// `{id, revision}` Dan opened the call from, on the first offer only and only when the entry frame advertised `homeBriefingVersion: 1`: `homeBriefingRef`, which the host resolves before anything is created and which this client never repeats
// or changes on a bound call; the host's `jarvis.voice.home_briefing` `stale` or `unavailable` for the first ask reaches the renderer once each as `live.briefing`, and `bound` never does), `unshare()`
// takes that tab back while the call goes on (`jarvis.live.windows.unshare`, answered by `jarvis.live.windows.unshared` only after the host confirmed the grants revoked), and the latest
// `jarvis.live.ready` is the binding every stamped control is built from. There is no reconnect: a lost socket ends the call, and the next `start()` is a new
// entry with a new grant. Everything is checked against the reference client rules of c74e7717c `live-entry-client.testkit.ts` and a04ce632a
// `live-typed-client.testkit.ts` (pin: shared/live-wire.mjs), and is stricter where a mistake would cost Dan a message or a call:
//   - End needs no stamped frame: before the entry, before the offer and before `ready` it is `jarvis.live.end` (or a local close when no socket is open yet).
//     A `ready` that arrives after End is never bound and its answer is never handed out.
//   - A frame stamped with another grant, session or an older epoch than the latest `ready` is dropped, EXCEPT the finish or effect of work that was announced
//     as retained under its ORIGINAL epoch and call id, and the effect of work this run saw START at that epoch (the host stamps an effect with the epoch of the
//     call it is about). A `control.result` is matched by its request id first, as the reference client does.
//   - A device effect is evidence of a physical Stop only as the host's own frame for motion this run saw start (0be5e8d7c): the same session, grant, original
//     epoch, call id and delegation id, `device_stopped` and a receipt id (the host's stopId). It is accepted once, and it is never inferred: a cancel, a timeout,
//     `work.finished`, `session.ended`, a lost socket and a control result conclude nothing, and an effect that is unknown, for another delegation, repeated,
//     without a receipt or with a receipt already used is dropped and never reaches the renderer (`createMotionLedger`, shared/live-wire.mjs). It does not matter
//     that the start settled, or that the call has since reconnected: the controls (stop, stopRetained, share, hangup) never wait for it.
//   - Typed text is one message at a time on this socket; `accepted` means saved and nothing more (never dispatched, never heard). A message whose receipt
//   - Typed text is one message at a time on this socket; `accepted` means saved and nothing more (never dispatched, never heard). A message whose receipt
//     is lost, or whose call ends, is `unconfirmed` and its id stays in doubt across calls. While Dan shares on a call whose typed-ready frame said
//     `acceptsVisualFrame: true`, the message carries one frame of that share (shared/voice-text-wire.mjs): it is uploaded first through the `frames` port, and only
//     for the share that is running here (`jarvis.live.share.bound`, numbered per generation) and naming its `shareId`, so a frame read before a Stop, switch,
//     revoke, reconnect, restart or End, or for another source, never leaves even when it arrives late. Any of those, or a failed upload, drops it with nothing
//     sent. Only the host's `frame_rate_limited` (a second typed message within its window) is waited out and the same upload made once more. Dan's next Send of it, on this socket or a later call, repeats the same id, text and `visual` block as first sent: no new frame, no upload and no age
//     limit. On a later connection only `accepted` answers it, because the host can refuse `busy` or `not_ready` before it looks the id up, and a stored press
//     conflicts with the new conversation: any rejection there stays `unconfirmed`. It is settled only by the host's receipt for that id, by `settleFromHistory`
//     (the whole storage binding of a04ce632a: the owner, the original conversation, kind `voice`, its own id and a sourceTurnId; the same words alone never settle
//     it), or by Dan saying it is not there (`forget`). Another accepted press, with the same words or others, never settles it. Every unresolved id is kept,
//     however many there are: nothing is evicted to make room and nothing replaces the old cap. Only a sign-out or a new account (`reset`) clears them, and the
//     owner an id was sent for decides who may list, settle or forget it.
//   - A lookup Dan typed is work under its own executor: the call id `typed_<messageId>` and NO delegation id, in `work.started`, `work.finished`, `session.resumed.retained[]`
//     and a stop receipt's `calls[]`. What decides the executor is the delegation id on the frame, never the call id: provider work may carry any call id, and a lookup and a
//     provider call may share an epoch and call id. Every map is keyed by the epoch, the call id AND the executor, so one never ends, overwrites or lists the other. A mixed,
//     malformed, repeated or stale identity is dropped, never repaired. A lookup is kept in `lookups`, never in the motion ledger, so it is never device motion, and only
//     its own `work.finished` ends it (never a stop receipt, a quiet socket or a session end; Outcome unknown below is the one other way off the active list). `stopRetained(callId)` names it (or provider work kept past its session) by the ORIGINAL
//     epoch and call id and stamps the CURRENT grant, session and epoch; one match sends one frame, none or two (a provider call and a lookup under one call id, or one call id
//     at two epochs) send nothing and are never a success, and the host's receipt must name only that work, with that executor, or the result is `unconfirmed`. It touches neither
//     audio, the peer, another lookup nor other provider work, and a late finish or receipt is counted and dropped. A separate `stop({kind:"all_work"})` is the host's: its receipt may
//     hold both a provider line and a lookup line (`never_started` when it was queued, `unconfirmed` once dispatched) and is published as it is; a second one while the first waits is
//     the first one's answer, not another frame. The lookup itself ends by its own `work.finished` (`stopped` for Dan's stop), or as OUTCOME UNKNOWN (below).
//   - OUTCOME UNKNOWN is how a lookup whose `work.finished` never came leaves the active list, and it claims nothing else. Only a FRESH `nothing_running` answer to the
//     `stopRetained` of exactly that lookup does it: the still-pending unique request id (never a duplicate, a stale or an unmatched result, `unknown_work`, a timeout, a lost
//     socket, a bulk stop or provider motion), the same grant, session and epoch, the original epoch and call id, the `retained_work` target and the lookup executor, and the SAME tracked
//     instance (not work that was replaced). A COMPLETE `session.resumed` list does it too, but only for an OLDER lookup of the same grant that the list no longer names (the broker never
//     sends an empty list, so Stop is the way to clear the last one). It notifies `live.work {phase:"ended", outcome:"unknown"}`: never success, failure, a successful stop, delivery or the end
//     of physical motion, and never a `live.notice`. The press, its history and every effect stay as they were. A later exact `work.finished` of that lookup is still taken once and refines
//     it; nothing is resurrected, nothing is said twice, and new or replaced work, provider work sharing the id and the audio are untouched. Nothing is polled, resent or added to the wire.
//   - A lookup that FAILED ends with `work.finished{failed}` (an executor that threw, answered `ok:false`, or timed out; a provider call never ends that way). Dan hears of it ONCE:
//     a `live.notice {kind:"failed", callId}` for the lookup, which says nothing about an effect, never says nothing changed and never asks him to try again. A timeout also sends
//     `reply.unavailable` for the same message: whichever comes first is the one notice of that message and the other adds none. `reply.unavailable{reason:"ambiguous"}` (the answer finished and
//     its store may have committed) keeps its reason and is forwarded once per saved press, bound to its own accepted press even after a newer one was accepted (shared/chat.mjs words it as
//     uncertainty). That press is kept with the voice submission UUID, the owner and the decimal conversation id of its call, so the Voice answer can be looked up later by an exact lookup
//     (see electron/live-trial-main.mjs). `answered` is the executor's success and no proof of delivery or speech, `stopped` (Dan's own stop) and `session_ended` (abandoned or superseded work) are no failure, and
//     none of them ends the call or touches other work.
//   - UNSHARE: Dan takes his tab back and keeps the call. `unshare()` is one unstamped frame, `jarvis.live.windows.unshare {requestId}`, sent only to a host whose entry advertised `windowsUnshare: true` (an older host ends
//     the entry for it); it names no grant. From the moment it is called this call never sends a grant again (a later offer that names one, or repeats the context a grant came with, is refused HERE, `shareEnded`, so a reconnect cannot bring a
//     revoked share back). It resolves only with the host's `jarvis.live.windows.unshared` for that request id (`ended` or `none`), which the host sends only after the app confirmed the revocation; an answer for
//     another id is dropped. No answer within `controlWait`, a send that throws, or a close while it waits (the host's 1011 for a revocation it could not confirm) ENDS the call as `unshare_failed`: the frame is
//     never sent twice and nothing is retried, so a share that may still be live is never left running behind a call that looks ordinary. A second unshare while one waits is the first one's answer.
//   - MOVE: Dan goes to another surface or tab while the call runs. `move(origin)` sends `jarvis.live.windows.context {revision, windowsOrigin}` to a host whose entry advertised `windowsContextUpdates: true`, only for a call bound
//     with an origin, only when the place differs from the last one sent, and never with a grant. One the host does not take (`applied: false`) leaves the call with no origin, so the next move is sent even for the same place.
//   - VIDEO (merged host `2b0cd93e3`, reservation: backend `0bd7fdf63`, main `515948461`): an entry that lists `shares` takes Dan's explicit camera or screen on the offer. `offer(sdp, context, share, reserve)` sends `share` only for a listed source and only with an active video section (and the section
//     only with the `share` or the reservation), so a host that listed none never sees either. An entry that also says `reserveVideo: true` takes `reserveVideo: true` on the offer: the video section is kept with nothing shared and Dan chooses camera or
//     screen mid-call, the device announcing each `started` itself (a host that did not advertise it never sees the key). A video share is no grant of the browser: the tab's grant travels only with `windowsUnshare` (above), whatever `share` or `reserve` says. `ready` says whether the host negotiated
//     the video. `share(source, "stopped")` only tells the host the device stopped its capture (the host stops no work and does not cut the provider's view of the track, which only the device's own stop does) and `started` in the same epoch
//     resumes it, or on a reservation starts the other source (a switch the host records as one `stopped` then one `started`). `jarvis.live.share.revoke` withdraws the consent for that source in that epoch: `share(source, "started")` is then refused
//     HERE (`revoked`) and only a new offer that declares or reserves the source can share again. `jarvis.live.share.bound` is the host's handle for one running share: main keeps it, the renderer gets only a generation number (`live.share.bound`).
//     The backend never sees the video track (only the one frame of a typed message above), so nothing here says the model perceived it.
// Nothing here is a provider command, and nothing says the call was heard: no playback or speech frame exists on this wire.
import { WINDOWS_VOICE_SCOPE_HEADER, connectVoiceWebSocket } from "./voice-transport.mjs";
import { validMailSelection } from "../shared/mail-routes.mjs";
import { acceptsVisualFrames, inputTextFrame, inputTextReadyType, interruptsResponse, lateReceiptType, receiptType, receiptWaitMs, refusals, replyUnavailableType, validReady as validTypedReady, validReceipt, validReplyUnavailable, validView, visualRef, withView } from "../shared/voice-text-wire.mjs";
import { briefingNoticeType, contextKey, controlFrame, createMotionLedger, endFrame, executorOf, historyVerdict, liveRoute, liveTypes, lookupEnded, lookupFailed, lookupMessageId, offerFrame, publicEvent, publicResult, stopTargets, unshareFrame, validBriefingNotice, validBroker, validContextResult, validControlResult, validEnded, validEntry, validLiveReady, validRefused, validRequestId, validUnshared, windowsContextFrame, workKey } from "../shared/live-wire.mjs";

export const liveRefusals = Object.freeze({
  signedOut: "Sign in to start Live.",
  secure: "Live requires a secure Jarvis server.",
  running: "A Live call is already running.",
  notReady: "Live is not ready for an offer yet.",
  invalidOffer: "That offer cannot be sent to Live.",
  noContext: "This Jarvis host does not take the shared page.",
  noShare: "This Jarvis host cannot take the shared page back.",
  noVideo: "This Jarvis host does not take that video.",
  noBriefing: "This Jarvis host cannot talk about a Home message.",
  shareEnded: "The shared page was stopped for this call.",
});

const afterTimer = (ms, run) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); };
const closeCodes = new Map([[1008, "unauthorized"], [1012, "shutdown"], [1011, "failed"]]);
const retainedKey = (epoch, callId) => `${epoch}:${callId}`;
const placeOf = origin => JSON.stringify([origin.sessionId, origin.surface, origin.tabId ?? null]);
/** The longest `retryAfterMs` a rate-limited frame upload is waited out for; the host asks for 3 seconds. */
const maxRateWait = 5000;
const sameBinding = (a, b) => !!a && !!b && a.jarvisSessionId === b.jarvisSessionId && a.grantId === b.grantId && a.epoch === b.epoch;
/** Whether a context key names a shared tab's grant. The host compares a reconnect's context with the first one whole, grant included, so a call that was bound with a grant can repeat nothing once Dan stopped sharing. */
const holdsShare = key => key !== undefined && JSON.parse(key)[3] !== null;
// The ends that are about the call and not about an unshare: these become `unshare_failed` while an unshare is waiting for the host's word.
const unshareLost = new Set(["failed", "disconnected", "timeout"]);

export function createLiveTransport({ origin, owner, emit = () => {}, connect = connectVoiceWebSocket, frames, receiptWait = receiptWaitMs, controlWait = 5000, endWait = 3000, entryWait = 15000, offerWait = 45000, frameWait = 15000, after = afterTimer }) {
  const url = new URL(liveRoute, origin);
  if (url.protocol !== "https:") throw new Error(liveRefusals.secure);
  url.protocol = "wss:";
  const listeners = new Set();
  const notify = event => { emit(event); for (const listener of [...listeners]) listener(event); };

  let run;
  let calls = 0;
  let requests = 0;
  // One number per share the host has bound, never reused: what a sampled frame was read under.
  let generations = 0;
  // Typed text: the message waiting for its receipt, the ids whose outcome is unknown (across calls) and the ids this socket accepted.
  let pending;
  let mail = null;
  const mailKey = value => value ? JSON.stringify([value.accountId, value.threadId, value.messageId, value.revision]) : "";
  /** Why a retry cannot go: it stays with the Mail selection its press was first sent with and is never moved to the one selected now. */
  const mailRetryRefusal = (first, now) => {
    if (!first) return refusals.mailRetryNone;
    const [accountId, threadId, messageId] = JSON.parse(first);
    return now && now.accountId === accountId && now.threadId === threadId && now.messageId === messageId
      ? refusals.mailRetryChanged : refusals.mailRetryOther;
  };
  function selectMail(value) {
    const next = validMailSelection(value) ? { ...value } : null;
    if (mailKey(mail) === mailKey(next)) return;
    mail = next;
    const current = live();
    if (current?.windowsMail && current.origin) move(current.origin);
  }
  // Selection changes, expiry and call replacement never release a waiting Send into another context.
  async function confirmMail(current) {
    if (!current.windowsMail || !current.origin) throw new Error(refusals.mail);
    move(current.origin);
    const revision = current.revision;
    if (current.placeKey === null || current.mailKey !== mailKey(mail)) throw new Error(refusals.mail);
    if (current.appliedRevision === revision) return;
    const applied = await new Promise(resolve => {
      const settle = ok => {
        if (current.waitMail !== settle) return;
        current.waitMail = undefined;
        cancel();
        resolve(ok);
      };
      current.waitMail = settle;
      const cancel = after(controlWait, () => {
        if (current.waitMail !== settle) return;
        current.placeKey = null; // A deliberate retry needs a fresh revision.
        settle(false);
      });
    });
    if (!applied || current.revision !== revision) throw new Error(refusals.mail);
  }
  const doubt = new Map();
  const accepted = new Map();
  const noticed = new Set();
  // Saved presses whose answer the host could not confirm (`reply.unavailable{ambiguous}`), by their canonical message id, each with what an exact lookup needs: the voice
  // submission UUID, the owner and the decimal conversation id of the call it was sent in. They survive the call (the answer is found later, in that conversation) and leave
  // only when the lookup located the answer, or at a sign-out. Bounded: a press pushed out keeps its uncertainty notice and is simply never looked up.
  const unsure = new Map();

  const live = () => (run && !run.finished ? run : undefined);
  const phase = (current, next) => { current.phase = next; if (next !== "ended") notify({ type: "live.phase", phase: next }); };

  // ---- typed text -------------------------------------------------------------------------------------------------------------------------------------
  function accept(id, ws, press) { accepted.set(id, { ws, ...press }); if (accepted.size > 64) accepted.delete(accepted.keys().next().value); }
  function settleText(result) {
    const held = pending;
    if (!held) return;
    pending = undefined;
    held.cancel();
    const answer = held.crossed && result.status === "rejected" ? { status: "unconfirmed" } : result;
    if (answer.status === "accepted") accept(answer.messageId, held.ws, { submissionId: held.id, owner: held.owner, conversationId: held.sentIn });
    if (answer.status === "unconfirmed") doubt.set(held.id, { text: held.text, mailKey: held.mailKey, visual: held.visual, at: held.at, ws: held.ws, owner: held.owner, conversationId: held.conversationId, sentIn: held.sentIn, crossed: held.crossed });
    else doubt.delete(held.id);
    held.resolve(answer);
  }
  function textReceipt(frame, ws) {
    const receipt = validReceipt(frame);
    if (!receipt) return;
    const { clientMessageId: id, ...rest } = receipt;
    if (pending?.id === id && pending.ws === ws) { settleText(rest); return; }
    const late = doubt.get(id);
    if (late?.ws === ws) {
      if (late.crossed && rest.status !== "accepted") return;
      doubt.delete(id);
      if (rest.status === "accepted") accept(rest.messageId, ws, { submissionId: id, owner: late.owner, conversationId: late.sentIn });
      notify({ ...rest, clientMessageId: id, type: lateReceiptType });
    }
  }
  /** Dan hears of one typed message's failure once: a timeout sends `reply.unavailable` AND `work.finished{failed}`, and whichever comes first is its one notice. */
  function tell(messageId, event) {
    if (noticed.has(messageId)) return;
    noticed.add(messageId);
    if (noticed.size > 64) noticed.delete(noticed.values().next().value);
    notify(event);
  }
  function replyUnavailable(frame, ws) {
    const notice = validReplyUnavailable(frame);
    const held = notice && accepted.get(notice.messageId);
    if (!held || held.ws !== ws) return;
    // Recorded before the page hears of it: its first look for the answer follows the notice at once.
    if (notice.reason === "ambiguous" && !noticed.has(notice.messageId) && held.owner && held.conversationId) {
      unsure.set(notice.messageId, { submissionId: held.submissionId, owner: held.owner, conversationId: held.conversationId });
      if (unsure.size > 64) unsure.delete(unsure.keys().next().value);
    }
    tell(notice.messageId, notice);
  }
  /** The canonical ids of one account's saved presses whose answer is still to be located, earliest first. */
  const unsureIds = ownerId => [...unsure].filter(([, held]) => held.owner === ownerId).map(([id]) => id);
  /** What an exact lookup of one such press is made with: its voice submission UUID and the conversation it was sent in. Carries none of Dan's words. */
  const unsureFor = (id, ownerId) => { const held = unsure.get(id); return held && held.owner === ownerId ? { submissionId: held.submissionId, conversationId: held.conversationId } : undefined; };
  /** The exact lookup located this press's answer: it is not looked for again. Resolves whether it was still waiting, so one answer is handed on once. */
  function answered(id, ownerId) {
    return unsure.get(id)?.owner === ownerId && unsure.delete(id);
  }

  /** Drops a frame still being uploaded: its message is not sent. */
  const dropView = current => current.viewing?.abort();

  /**
   * Uploads the one frame a typed message carries and returns its `visual` block. Nothing leaves unless the share the frame was read under (`view.generation`) is still the one running
   * for that source, and it throws with nothing sent when that fails, or the share or the call changed meanwhile.
   * The host's `429 frame_rate_limited` is waited out and the identical upload made once more, within the same `frameWait`; dropping the frame ends that wait at once.
   * Nothing else is retried: another answer is final, and after a lost one the frame may already be there.
   * `left()` is asked when that wait ends: it names why the message may no longer go from where Dan is now, and then nothing is uploaded again.
   */
  async function upload(current, turnId, view, left) {
    if (!frames || !validView(view)) throw new Error(refusals.view);
    const share = current.bound.get(view.source);
    if (!share || share.generation !== view.generation) throw new Error(refusals.view);
    const binding = current.binding;
    const aborter = current.viewing = new AbortController();
    const cancel = after(frameWait, () => aborter.abort());
    const dropped = new Promise((_, reject) => aborter.signal.addEventListener("abort", () => reject(new Error()), { once: true }));
    const running = () => !aborter.signal.aborted && live() === current && current.phase === "live" && current.binding === binding && current.bound.get(view.source) === share;
    let refusal = refusals.view;
    try {
      const body = { sessionId: binding.jarvisSessionId, frame: view.frame, turnId, mode: "handle", liveShareId: share.shareId };
      const post = () => Promise.race([dropped, Promise.resolve(frames(body, aborter.signal)).then(async response => ({ status: response.status, answer: await response.json() }))]);
      let { status, answer } = await post();
      const delay = answer?.retryAfterMs;
      if (status === 429 && answer?.code === "frame_rate_limited" && Number.isInteger(delay) && delay > 0 && delay <= maxRateWait) {
        let stopWaiting;
        try { await Promise.race([dropped, new Promise(resolve => { stopWaiting = after(delay, resolve); })]); } finally { stopWaiting(); }
        if (!running()) throw new Error();
        const gone = left();
        if (gone) { refusal = gone; throw new Error(); }
        ({ answer } = await post());
      }
      const visual = visualRef(view.source, turnId, answer);
      if (!visual || !running()) throw new Error();
      return visual;
    } catch {
      throw new Error(refusal);
    } finally {
      cancel();
      current.viewing = undefined;
    }
  }

  /**
   * The host binds a typed message to the place it was last told, so a message with a frame, or one sent again in a later call, goes only while the host holds the place Dan
   * pressed Send in (`at`, without the session). Throws, having sent nothing, when he moved since or the host could not be told.
   */
  async function placeHeld(current, ws, at, place) {
    const aborter = current.viewing = new AbortController();
    const cancel = after(frameWait, () => aborter.abort());
    const dropped = new Promise(resolve => aborter.signal.addEventListener("abort", resolve, { once: true }));
    try { await Promise.race([dropped, Promise.resolve(place.settled()).catch(() => undefined)]); }
    finally { cancel(); current.viewing = undefined; }
    if (aborter.signal.aborted || at === null || live() !== current || current.phase !== "live" || current.ws !== ws) throw new Error(refusals.reconnecting);
    const told = current.windowsContextUpdates && typeof current.placeKey === "string" ? JSON.stringify(JSON.parse(current.placeKey).slice(1)) : at;
    if (place.at() !== at || told !== at) throw new Error(refusals.moved);
  }

  /**
   * Types into the running call. Resolves with the receipt (`accepted` = saved, or `rejected`) or `unconfirmed`; throws, having sent nothing. `view` is one frame of what the call is sharing,
   * `{source, frame, generation}`. `place` is given by a call that told the host where Dan is: `at()` names where he is now (or null when that is unknown), `settled()` waits until the host was told.
   */
  async function sendText(clientMessageId, text, view, place, expectedMail) {
    const frame = inputTextFrame(clientMessageId, text);
    if (!frame) throw new Error(refusals.invalid);
    const current = live();
    if (!current || current.ending) throw new Error(refusals.idle);
    if (current.phase === "connecting" || current.phase === "entry" || current.phase === "offering") throw new Error(refusals.connecting);
    if (current.phase === "between") throw new Error(refusals.reconnecting);
    if (!current.typedReady) throw new Error(refusals.waiting);
    if (pending || current.viewing || current.waitMail) throw new Error(refusals.pending);
    const earlier = doubt.get(clientMessageId);
    if (earlier && earlier.text !== text) throw new Error(refusals.invalid);
    const binding = current.binding;
    const selected = current.windowsMail && current.origin ? mail : null;
    const key = mailKey(selected);
    if (earlier && earlier.mailKey !== key) throw new Error(mailRetryRefusal(earlier.mailKey, selected));
    if (expectedMail !== undefined && (!validMailSelection(expectedMail) || key !== mailKey(expectedMail))) throw new Error(refusals.mail);
    const ws = current.ws;
    // The account and the conversation the press was first sent in: the only ones History may settle it for, whatever call is running when it is read.
    const owner = earlier?.owner ?? current.ownerId;
    const conversationId = earlier?.conversationId ?? current.binding?.jarvisSessionId;
    const sentIn = current.binding?.jarvisSessionId;
    const crossed = !!earlier && (earlier.crossed || earlier.ws !== ws);
    // Where Dan pressed Send. A retry keeps the first one, and a later call gets it only there: the host would bind a message it never saved to wherever he is now.
    const now = place?.at();
    const at = earlier ? earlier.at : now ?? undefined;
    if (crossed && place && at !== undefined && at !== now) throw new Error(now === null ? refusals.reconnecting : refusals.movedRetry);
    // `placeHeld` refuses a message Dan has left behind, so the host gets no second frame for one either.
    const left = () => (!place ? undefined : now === null ? refusals.reconnecting : place.at() !== now ? refusals.moved : undefined);
    // A retry repeats the view its first frame carried and never takes another.
    const visual = earlier ? earlier.visual : view && current.acceptsVisualFrame ? await upload(current, clientMessageId, view, left) : undefined;
    if (place && (crossed || selected || (visual && !earlier))) await placeHeld(current, ws, now, place);
    if (current.windowsMail && current.origin && (selected || current.mailKey !== undefined)) {
      if (mail !== selected || current.waitMail || pending || current.binding !== binding) throw new Error(refusals.mail);
      await confirmMail(current);
      if (live() !== current || current.ending || current.phase !== "live" || current.binding !== binding ||
          mail !== selected || current.appliedRevision !== current.revision || left()) throw new Error(refusals.mail);
      if (selected) frame.mailSelection = selected;
    }
    if (pending || current.viewing) throw new Error(refusals.pending);
    try { ws.send(JSON.stringify(withView(frame, visual))); } catch { throw new Error(refusals.reconnecting); }
    return new Promise(resolve => {
      const held = { id: clientMessageId, text, mailKey: key, visual, at, ws, owner, conversationId, sentIn, crossed, resolve, cancel: () => {} };
      held.cancel = after(receiptWait, () => { if (pending === held) settleText({ status: "unconfirmed" }); });
      pending = held;
    });
  }
  /**
   * Dan said the message is not there: the id leaves the doubt (and a duplicate is his risk). Given an owner, only that account's doubt can be forgotten;
   * another account's id is left alone. Resolves whether anything was removed.
   */
  function forget(id, ownerId) {
    if (ownerId !== undefined && doubt.get(id)?.owner !== ownerId) return false;
    return doubt.delete(id);
  }
  /** Every id in doubt, earliest first, or only the ids of one account when an owner is given. Nothing is ever dropped to make room. */
  const doubtIds = ownerId => [...doubt].filter(([, held]) => ownerId === undefined || held.owner === ownerId).map(([id]) => id);
  /** The conversation one account's press in doubt was sent in: what an exact lookup of that press is held against. It carries none of Dan's words. */
  const doubtFor = (id, ownerId) => { const held = doubt.get(id); return held && held.owner === ownerId ? { conversationId: held.conversationId } : undefined; };
  /**
   * An exact lookup of the press (shared/submission-lookup.mjs) found it stored under this account and this conversation. That is storage and nothing more, so the doubt
   * ends; a press that was forgotten or is another account's meanwhile is left as it is. Nothing is sent.
   */
  function settleStored(id, ownerId, conversationId) {
    const held = doubt.get(id);
    if (!held || held.owner !== ownerId || held.conversationId !== conversationId) return false;
    return doubt.delete(id);
  }
  /**
   * One History page, read as the owner: every message in doubt is judged by `historyVerdict` against its OWN owner and conversation, and only a `saved`
   * one leaves the doubt. Nothing else does: the same words, a missing binding, another kind, conversation, owner or id, an ambiguous page. The result is
   * storage and nothing more. It never says the press was dispatched, injected or spoken, and it never sends anything.
   */
  function settleFromHistory(page) {
    const verdicts = [];
    for (const [id, held] of [...doubt]) {
      const verdict = historyVerdict(page, { owner: held.owner, conversationId: held.conversationId, id, text: held.text });
      if (verdict.status === "saved") doubt.delete(id);
      verdicts.push({ id, ...verdict });
    }
    return verdicts;
  }

  // ---- the call ---------------------------------------------------------------------------------------------------------------------------------------
  function settleControls(current, result) {
    const waiting = [...current.controls.values()];
    current.controls.clear();
    for (const control of waiting) { control.cancel(); control.resolve(result); }
  }

  /** The one terminal step. Whatever was waiting is settled, a typed message in flight is in doubt, and the renderer hears of the end once, unless a newer call replaces it (`quiet`). */
  function finish(current, reason, quiet = false) {
    if (current.finished) return;
    // A close or a lost socket while Dan's unshare waits for the host is the unshare that failed (the host closes 1011 for a revocation it could not confirm): the call ends visibly as that.
    const unsharing = current.unsharing;
    current.unsharing = undefined;
    if (unsharing && unshareLost.has(reason)) reason = "unshare_failed";
    current.finished = true;
    current.reason = reason;
    dropView(current);
    current.bound.clear();
    for (const cancel of [current.entryTimer, current.offerTimer, current.endTimer, unsharing?.cancel]) cancel?.();
    if (pending?.ws === current.ws) settleText({ status: "unconfirmed" });
    settleControls(current, { status: "unconfirmed" });
    const result = { status: "ended", reason, ...unconfirmed(current) };
    current.phase = "ended";
    current.waitMail?.(false);
    current.binding = undefined;
    const waiting = [current.starting, current.offering?.resolve, current.endResolve];
    current.starting = current.offering = current.endResolve = undefined;
    try { if (current.ws && current.ws.readyState <= 1) current.ws.close(1000, "Live ended"); } catch { /* the socket is gone already */ }
    if (!quiet) notify({ type: "live.ended", reason });
    for (const resolve of waiting) resolve?.(result);
    unsharing?.resolve({ status: reason === "unshare_failed" ? "failed" : "closed", reason });
  }
  /** Dan asked for the end and nothing from the host says it took it: no `ended`, no applied hangup, no closing handshake. */
  const unconfirmed = current => (current.asked && !current.acknowledged ? { confirmed: false } : {});
  /** A frame this client cannot use ends the call: End goes first when a socket is open, so the host does not keep a call nobody holds. */
  function fail(current, reason) {
    try { if (current.ws?.readyState === 1) current.ws.send(JSON.stringify(endFrame())); } catch { /* closed below */ }
    finish(current, reason);
  }

  async function start() {
    // A call Dan already asked to end never holds the next one back while its answer is awaited. The host replaces anything it still holds.
    if (live() && (run.asked || run.ending)) finish(run, "end", true);
    if (live()) throw new Error(liveRefusals.running);
    const current = run = { n: ++calls, phase: "connecting", controls: new Map(), retained: new Map(), work: new Map(), lookups: new Map(), motion: createMotionLedger(), effectsRejected: 0, stale: 0, typedReady: false, bound: new Map(), off: new Set() };
    const entered = new Promise(resolve => { current.starting = resolve; });
    const value = await owner();
    if (current.finished) return entered;
    if (!value) { finish(current, "signed_out"); throw new Error(liveRefusals.signedOut); }
    // The account the call is made for, when main knows it. History is read as this account only; without it nothing is ever settled from History.
    current.ownerId = typeof value.ownerId === "string" && value.ownerId.length > 0 && value.ownerId.length <= 200 ? value.ownerId : undefined;
    let ws;
    try { ws = connect(url.href, ["jarvis.voice.v2", "jarvis.auth." + value.token], WINDOWS_VOICE_SCOPE_HEADER); } catch { finish(current, "failed"); return entered; }
    current.ws = ws;
    current.entryTimer = after(entryWait, () => fail(current, "timeout"));
    ws.addEventListener("message", event => onMessage(current, ws, event.data));
    ws.addEventListener("close", event => onClose(current, ws, event));
    ws.addEventListener("error", () => undefined);
    return entered;
  }

  function onClose(current, ws, event) {
    if (current.ws !== ws || current.finished) return;
    // 1006 is a line that dropped; any other code is the host's own closing handshake.
    if (event.code !== 1006) current.acknowledged = true;
    finish(current, current.ending ? "end" : closeCodes.get(event.code) ?? "disconnected");
  }

  function onMessage(current, ws, data) {
    if (current.ws !== ws || current.finished || typeof data !== "string" || data.length > 2_000_000) return;
    let frame;
    try { frame = JSON.parse(data); } catch { return; }
    if (!frame || typeof frame.type !== "string") return;
    switch (frame.type) {
      case liveTypes.entry: return onEntry(current, frame);
      case liveTypes.ready: return onReady(current, frame);
      case liveTypes.refused: return onRefused(current, frame);
      case liveTypes.ended: return onEnded(current, frame);
      case liveTypes.controlResult: return onControlResult(current, frame);
      case liveTypes.windowsUnshared: return onUnshared(current, frame);
      case liveTypes.windowsContextResult: return onContextResult(current, frame);
      case inputTextReadyType: return onTypedReady(current, frame);
      case receiptType: return textReceipt(frame, ws);
      case replyUnavailableType: return replyUnavailable(frame, ws);
      case briefingNoticeType: return onBriefing(current, frame);
      default: return onBroker(current, frame);
    }
  }

  function onEntry(current, frame) {
    if (current.phase !== "connecting") return;
    current.entryTimer?.();
    const entry = validEntry(frame);
    if (!entry) { fail(current, "failed"); return; }
    current.windowsContext = entry.windowsContext;
    current.windowsUnshare = entry.windowsUnshare;
    current.windowsContextUpdates = entry.windowsContextUpdates === true;
    current.windowsMail = entry.windowsMail === true;
    current.shares = entry.shares;
    current.reserveVideo = entry.reserveVideo === true;
    current.homeBriefingVersion = entry.homeBriefingVersion;
    phase(current, "entry");
    const resolve = current.starting;
    current.starting = undefined;
    resolve?.({ status: "entry", windowsContext: entry.windowsContext, windowsUnshare: entry.windowsUnshare, ...(entry.shares ? { shares: entry.shares } : {}), ...(entry.reserveVideo ? { reserveVideo: true } : {}), ...(entry.homeBriefingVersion === 1 ? { homeBriefingVersion: 1 } : {}) });
  }

  /**
   * The host's word on the first ask of a call that named a Home message (`jarvis.voice.home_briefing`). Only a call whose first offer carried the ref, and only once it is bound, hears it: anywhere else the frame is not about this call and is dropped. `bound` says the ask
   * carried the card and shows Dan nothing; `stale` and `unavailable` mean the host withheld that ask before PI and the call stays open, so each is told ONCE (`live.briefing`) and nothing is asked again or sent in its place. The card's text never reaches this client.
   */
  function onBriefing(current, frame) {
    const notice = validBriefingNotice(frame);
    if (!notice || !current.briefed || !current.binding || current.ending || notice.status === "bound") return;
    current.briefingTold ??= new Set();
    if (current.briefingTold.has(notice.status)) return;
    current.briefingTold.add(notice.status);
    notify({ type: "live.briefing", status: notice.status });
  }

  /** The host's word that Dan's share is ended, after the app confirmed it. Only the answer to the pending request counts; anything else is not about this unshare and is dropped. */
  function onUnshared(current, frame) {
    const answer = validUnshared(frame);
    const waiting = current.unsharing;
    if (!answer || !waiting || answer.requestId !== waiting.requestId) return;
    current.unsharing = undefined;
    waiting.cancel();
    waiting.resolve({ status: answer.status });
  }

  function onRefused(current, frame) {
    const refused = validRefused(frame);
    if (!refused || !current.offering || current.ending) return;
    current.offerTimer?.();
    const { resolve, from } = current.offering;
    current.offering = undefined;
    // `denied` leaves the entry open for a corrected offer; `fallback` means no Live exists and this call is over.
    phase(current, from);
    notify({ type: "live.refused", ...refused });
    resolve({ status: refused.status, reason: refused.reason });
    if (refused.status === "fallback") finish(current, refused.reason);
  }

  function onReady(current, frame) {
    // A ready nobody asked for, or one that comes after End, is never bound and its answer is never handed out.
    if (current.ending || !current.offering) return;
    const ready = validLiveReady(frame);
    if (!ready) { fail(current, "failed"); return; }
    const before = current.binding;
    // One call keeps one session and one grant; only the epoch moves, and only forward.
    if (before && (before.jarvisSessionId !== ready.binding.jarvisSessionId || before.grantId !== ready.binding.grantId || ready.binding.epoch <= before.epoch)) { fail(current, "failed"); return; }
    current.offerTimer?.();
    dropView(current);
    current.bound.clear();
    current.binding = ready.binding;
    if (!before) {
      current.contextKey = current.offering.key;
      current.placeKey = current.offering.place;
      current.briefed = current.offering.briefed;
      current.origin = current.offering.origin;
      current.windowsMail &&= !current.briefed && !!current.origin;
      if (current.windowsMail && mail) move(current.origin);
    }
    // The declaration belongs to the epoch this answer opens, and so does a withdrawal of it: a new epoch starts with none withdrawn.
    current.revoked = new Set();
    const { resolve, share, reserve } = current.offering;
    current.offering = undefined;
    phase(current, "live");
    notify({ type: "live.ready", video: ready.video });
    resolve({ status: "ready", sdpAnswer: ready.sdpAnswer, video: ready.video, ...(share ? { share } : {}), ...(reserve ? { reserveVideo: true } : {}) });
  }

  function onEnded(current, frame) {
    const ended = validEnded(frame);
    if (!ended) return;
    // `ended` names the call it ends; one about another grant is not about this one.
    if (ended.grantId !== undefined && current.binding && ended.grantId !== current.binding.grantId) return;
    current.acknowledged = true;
    finish(current, ended.reason);
  }

  function onTypedReady(current, frame) {
    if (!validTypedReady(frame) || !current.binding) return;
    current.typedReady = true;
    current.acceptsVisualFrame = acceptsVisualFrames(frame);
    notify({ type: inputTextReadyType, maxChars: frame.maxChars, interruptResponse: interruptsResponse(frame), ...(current.acceptsVisualFrame ? { acceptsVisualFrame: true } : {}) });
  }

  function onControlResult(current, frame) {
    const result = validControlResult(frame);
    if (!result) return;
    const key = result.requestId ?? `for:${result.for}`;
    const control = current.controls.get(key);
    if (!control || control.for !== result.for) return;
    current.controls.delete(key);
    control.cancel();
    const answer = control.check ? control.check(result.result) : result.result;
    control.learn?.(result.result, { requestId: control.requestId, answered: result.requestId, binding: control.binding });
    control.resolve(publicResult(answer));
  }

  // The stale rule of the reference client: another grant or session, or an epoch older than the latest `ready`, is not about this call. The exceptions are work
  // announced as retained (its finish and effect carry the epoch it was started in), the effect of work this run saw start at that very epoch, and the finish of a
  // lookup Dan typed that this run saw start (or the host listed as running) at that very epoch. The executor is the delegation id the frame carries: a frame without one
  // is a lookup (the decoder has already required its `typed_` call id), is never device motion, is kept in `current.lookups` under its epoch and call id, and only its own
  // `work.finished` ends it (never a stop receipt, a session end or a quiet socket). Provider work is looked up under its own keys, so a lookup that shares its epoch and
  // call id is never its start, its retention, its finish or its effect.
  function onBroker(current, frame) {
    const broker = validBroker(frame);
    const bound = current.binding;
    if (!broker) return;
    if (!bound || broker.binding.grantId !== bound.grantId || broker.binding.jarvisSessionId !== bound.jarvisSessionId) { current.stale += 1; return; }
    const older = broker.binding.epoch < bound.epoch;
    const lookup = broker.callId !== undefined && executorOf(broker) === "lookup";
    const own = lookup ? current.lookups.get(retainedKey(broker.binding.epoch, broker.callId)) : undefined;
    const kept = !lookup && (broker.type === liveTypes.workFinished || broker.type === liveTypes.workEffect) ? current.retained.get(retainedKey(broker.binding.epoch, broker.callId)) : undefined;
    const keptLookup = lookup && broker.type === liveTypes.workFinished && own && !own.finished ? own : undefined;
    const started = !lookup && broker.type === liveTypes.workEffect && current.motion.has(broker.binding.epoch, broker.callId);
    if (older && !kept && !started && !keptLookup) { current.stale += 1; return; }
    let shown = broker;
    // Older lookups a complete resume list does not name (see below), told once the list itself is public.
    let gone = [];
    switch (broker.type) {
      case liveTypes.state:
        if (broker.state === "live" && current.phase === "between") phase(current, "live");
        break;
      case liveTypes.workStarted:
        if (lookup) {
          // The host refuses a reused call id, so a second start for one (at any epoch) is not about a new lookup.
          if (lookupsOf(current, broker.callId).length > 0) { current.stale += 1; return; }
          current.lookups.set(retainedKey(broker.binding.epoch, broker.callId), { epoch: broker.binding.epoch, callId: broker.callId, tool: broker.tool, finished: false });
          break;
        }
        current.work.set(broker.callId, { epoch: broker.binding.epoch, delegationId: broker.delegationId, tool: broker.tool });
        current.motion.start(broker.binding.epoch, broker.callId, broker.delegationId);
        break;
      case liveTypes.sessionEnded:
        for (const callId of broker.retainedCallIds) {
          const known = current.work.get(callId);
          current.retained.set(retainedKey(broker.binding.epoch, callId), { epoch: broker.binding.epoch, callId, delegationId: known?.delegationId, tool: known?.tool, finished: false });
        }
        dropView(current);
        current.bound.clear();
        if (current.phase === "live") { current.typedReady = false; phase(current, "between"); }
        break;
      case liveTypes.sessionResumed: {
        const listed = [];
        for (const item of broker.retained) {
          if (executorOf(item) === "lookup") {
            if (!listLookup(current, item)) { current.stale += 1; continue; }
          } else {
            current.retained.set(retainedKey(item.epoch, item.callId), { ...item, finished: current.retained.get(retainedKey(item.epoch, item.callId))?.finished === true });
            current.motion.start(item.epoch, item.callId, item.delegationId);
          }
          listed.push(item);
        }
        shown = { ...broker, retained: listed };
        // The host lists everything it still runs (it sends no list at all when nothing runs, and the decoder refuses one over 64), so a lookup of an OLDER epoch of this
        // very grant that the list does not name is no longer running. That is membership and nothing more: its outcome is unknown, and provider work is never touched.
        {
          const named = new Set(broker.retained.filter(item => executorOf(item) === "lookup").map(workKey));
          gone = [...current.lookups.values()].filter(item => item.epoch < broker.binding.epoch && !item.finished && !item.ended && !named.has(workKey({ epoch: item.epoch, callId: item.callId })));
        }
        break;
      }
      case liveTypes.workFinished:
        if (lookup) {
          // Unknown, already finished (the first finish wins) or about another epoch's lookup: not this lookup's end.
          if (!keptLookup) { current.stale += 1; return; }
          keptLookup.finished = true;
          break;
        }
        if (kept) kept.finished = true;
        break;
      case liveTypes.workEffect:
        // Evidence of motion, judged against the start it names. Whatever is not accepted is counted and never published.
        if (!current.motion.judge(broker).ok) { current.effectsRejected += 1; return; }
        break;
      case liveTypes.shareRevoke:
        // Consent is withdrawn for this epoch: this call never sends `started` for it again (`share`), and only a new offer that declares the source can share it.
        current.revoked?.add(broker.source);
        current.bound.delete(broker.source);
        dropView(current);
        break;
      case liveTypes.shareBound: {
        // Only this epoch's, for a share Dan has not stopped and the host has not withdrawn. The renderer learns the generation, never the handle.
        if (broker.binding.epoch !== bound.epoch || current.off.has(broker.source) || current.revoked?.has(broker.source)) { current.stale += 1; return; }
        const generation = ++generations;
        current.bound.set(broker.source, { shareId: broker.shareId, generation });
        notify({ type: "live.share.bound", source: broker.source, generation });
        return;
      }
      default:
        break;
    }
    const event = publicEvent(shown);
    if (event) notify(kept || (keptLookup && older) ? { ...event, retained: true } : event);
    for (const item of gone) endUnknown(current, item);
    // One notice for a failed lookup, after its finish is public. No other outcome is a failure, and nothing here says whether an action happened.
    if (keptLookup && broker.outcome === lookupFailed) tell(lookupMessageId(broker.callId), { type: "live.notice", kind: "failed", callId: broker.callId });
  }

  const lookupsOf = (current, callId) => [...current.lookups.values()].filter(item => item.callId === callId);
  /**
   * A lookup the host lists as running past an epoch: the one this run saw start (same epoch and tool, not finished), or one it names first under this grant. A call id
   * already known at another epoch is a reused id, not this lookup, and a lookup that was told as no longer running is never listed back: nothing is resurrected.
   */
  function listLookup(current, item) {
    const known = current.lookups.get(retainedKey(item.epoch, item.callId));
    if (known) return !known.finished && !known.ended && known.tool === item.tool;
    if (lookupsOf(current, item.callId).length > 0) return false;
    current.lookups.set(retainedKey(item.epoch, item.callId), { epoch: item.epoch, callId: item.callId, tool: item.tool, finished: false });
    return true;
  }
  /**
   * The host has no such lookup running and gave no outcome for it (its finish was lost): it leaves the running list as `unknown`, once, and the renderer is told so.
   * Nothing else changes: the lookup stays tracked (a later exact `work.finished` refines it once and a start or a listing never revives it), its press, its history and any effect stay
   * as they are, and nothing says it succeeded, failed or was stopped, delivered or spoken. It is the same tracked instance, not finished and not already unknown, or nothing happens.
   */
  function endUnknown(current, item) {
    if (live() !== current || current.lookups.get(retainedKey(item.epoch, item.callId)) !== item || item.finished || item.ended) return false;
    item.ended = "unknown";
    notify(lookupEnded(item.callId));
    return true;
  }

  // ---- offer, controls, end ---------------------------------------------------------------------------------------------------------------------------
  /**
   * Sends the one offer of an epoch. Resolves `ready` (with the answer), `denied` (the entry stays open), `fallback` (no Live: use Realtime) or `ended`.
   * `context` is optional (`offerContext`, shared/live-wire.mjs) and is only ever the words of the first offer. The Windows origin is sent only when this call's entry advertised `windowsContext: true`, and a
   * shared tab's grant only when it advertised `windowsUnshare: true` too (Dan can take it back), whatever video the offer declares: for a host that did
   * not, a context is refused HERE (`noContext`, `noShare`) and never sent, so an older host never sees a key it ends the call for. Once Dan unshared, no offer of this call names a grant again and a call that was bound with one repeats no context at all (`shareEnded`: the host compares a reconnect's context with the
   * first one whole, so the only offer it takes for such a call is one that names none). Once a call is bound, an offer may repeat the context it was bound with or name none, and
   * one that names another or adds one is refused HERE and never sent, so a call is never silently retargeted. Nothing is kept of it but its key.
   *
   * `share` (merged host `2b0cd93e3`) is `camera` or `screen`, the one source Dan explicitly shares on THIS offer. It is sent only to a host whose entry listed that source in `shares` and only with an active video section in the SDP
   * (`offerFrame`); a host that listed none (an older one) gets no `share` and no video, and an offer that would send either is refused HERE (`noVideo`), never sent. The declaration belongs to the epoch: a new offer says it again,
   * and the answer repeats it (`share`) so the caller can tell a share that was declared from one that was never offered. Whether the host negotiated the video is the answer's `video`.
   *
   * `reserve` (backend `0bd7fdf63`, main `515948461`) is `true` when the offer keeps a video section with nothing shared, so Dan can choose camera or screen mid-call: the device then announces `share(source, "started")` itself. It is sent only to a host whose
   * entry advertised `reserveVideo: true` and only with an active video section; any other offer that asks for it is refused HERE (`noVideo`) and never sent, so a host that does not read the key never sees it. The answer repeats it (`reserveVideo`), and
   * it is the answer's `video` that says whether the reservation is usable: a reservation with `video: false` shares nothing.
   *
   * `briefing` (backend `a3931ce29`, main `87c538ea4`) is the Home message Dan opened the call from, `{id, revision}`. It is the first offer's alone and is sent only to a host whose entry advertised `homeBriefingVersion: 1`: for any other host it is refused HERE (`noBriefing`)
   * and never sent, so an older host never sees the key, and a call that is already bound never adds one (`invalidOffer`: the host would end it). The host checks the exact card before it creates anything and may answer `denied` `stale_briefing` or `briefing_unavailable`: that is the answer
   * of this offer, the entry stays open, and nothing here offers again without the message or in any other way (the caller decides, and Dan is told). Once the call is bound the host's `jarvis.voice.home_briefing` frames are `live.briefing` events (`onBriefing`).
   */
  async function offer(sdp, context, share, reserve, briefing) {
    const current = live();
    if (!current) return { status: "closed", reason: "idle" };
    if (current.ending) return { status: "ended", reason: "end" };
    if (current.offering || !["entry", "live", "between"].includes(current.phase)) throw new Error(liveRefusals.notReady);
    const frame = offerFrame(sdp, context, share, reserve, briefing);
    if (!frame) throw new Error(liveRefusals.invalidOffer);
    if (frame.share !== undefined && !current.shares?.includes(frame.share)) throw new Error(liveRefusals.noVideo);
    if (frame.reserveVideo === true && current.reserveVideo !== true) throw new Error(liveRefusals.noVideo);
    if (frame.homeBriefingRef !== undefined && current.homeBriefingVersion !== 1) throw new Error(liveRefusals.noBriefing);
    if (frame.homeBriefingRef !== undefined && current.binding) throw new Error(liveRefusals.invalidOffer);
    const key = contextKey(frame);
    if (key !== undefined && current.windowsContext !== true) throw new Error(liveRefusals.noContext);
    if (frame.windowsTabGrant !== undefined && current.windowsUnshare !== true) throw new Error(liveRefusals.noShare);
    if (current.unshared && key !== undefined && (frame.windowsTabGrant !== undefined || holdsShare(current.contextKey))) throw new Error(liveRefusals.shareEnded);
    if (current.binding && key !== undefined && key !== current.contextKey) throw new Error(liveRefusals.invalidOffer);
    const from = current.phase;
    try { current.ws.send(JSON.stringify(frame)); } catch { fail(current, "disconnected"); return { status: "ended", reason: "disconnected" }; }
    // A new offer declares what Dan shares from here on, so an earlier Stop no longer applies to it.
    current.off.clear();
    return new Promise(resolve => {
      current.offering = { resolve, from, key, origin: frame.windowsOrigin, place: frame.windowsOrigin ? placeOf(frame.windowsOrigin) : undefined, share: frame.share, reserve: frame.reserveVideo === true, briefed: frame.homeBriefingRef !== undefined };
      current.offerTimer = after(offerWait, () => fail(current, "timeout"));
      phase(current, "offering");
    });
  }

  /**
   * Dan took his shared tab back and keeps the call. One frame, `jarvis.live.windows.unshare {requestId}`, sent at once and never again; it names no grant. Resolves `ended` or `none` only with the host's
   * `jarvis.live.windows.unshared` for that request id, which the host sends only after the app confirmed every grant revoked. A host that did not advertise `windowsUnshare` is sent nothing (an older one ends
   * the entry for the frame) and the answer is a local `rejected`: such a host was never offered a grant. From the call to this method no offer names a grant (`offer`), so a reconnect cannot bring the share back.
   * A send that fails, no answer within `controlWait` or a close while it waits ends the call as `unshare_failed` (`finish`); there is no silent retry and no ordinary call is left running on a share that may
   * still be live. A second call while one waits is the first one's answer, and one after it was answered finds nothing left to end.
   */
  function unshare() {
    const current = live();
    if (!current || current.ending || current.phase === "connecting") return Promise.resolve({ status: "closed" });
    if (current.windowsUnshare !== true) return Promise.resolve({ status: "rejected", reason: "unsupported", local: true });
    if (current.unsharing) return current.unsharing.promise;
    if (current.unshared) return Promise.resolve({ status: "none", local: true });
    current.unshared = true;
    const waiting = { requestId: nextRequest(), cancel: () => {} };
    waiting.promise = new Promise(resolve => { waiting.resolve = resolve; });
    waiting.cancel = after(controlWait, () => { if (current.unsharing === waiting) fail(current, "unshare_failed"); });
    current.unsharing = waiting;
    try {
      if (current.ws?.readyState !== 1) throw new Error("closed");
      current.ws.send(JSON.stringify(unshareFrame(waiting.requestId)));
    } catch { fail(current, "unshare_failed"); }
    return waiting.promise;
  }

  /** Tells the host where Dan is now: the origin only, never a grant, so a tab he shared stays the only tab this call may act on. Says whether a frame went. */
  function move(origin) {
    const current = live();
    // `placeKey` is undefined for a call bound with no origin, which the host has nothing to move.
    if (!current || current.ending || !current.binding || current.windowsContextUpdates !== true || current.placeKey === undefined || current.ws?.readyState !== 1) return false;
    const frame = windowsContextFrame((current.revision ?? 0) + 1, origin);
    if (!frame) return false;
    const withMail = current.windowsMail && (mail || current.mailKey !== undefined);
    if (placeOf(frame.windowsOrigin) === current.placeKey && (!withMail || current.mailKey === mailKey(mail))) return false;
    if (withMail) frame.mailSelection = mail;
    current.waitMail?.(false);
    try { current.ws.send(JSON.stringify(frame)); } catch {
      // If the host might still hold the previous email, no further speech can safely use this call.
      if (withMail && current.mailKey) fail(current, "disconnected");
      return false;
    }
    current.revision = frame.revision;
    current.origin = frame.windowsOrigin;
    if (withMail) current.mailKey = mailKey(mail);
    current.placeKey = placeOf(frame.windowsOrigin);
    return true;
  }
  function onContextResult(current, frame) {
    const answer = validContextResult(frame);
    // The host has no origin for this call now; `null` matches no place, so the next move is sent.
    if (!answer || answer.revision !== current.revision) return;
    if (answer.applied) current.appliedRevision = answer.revision;
    else current.placeKey = null;
    current.waitMail?.(answer.applied);
  }

  /** A stamped control. Resolves with the host's answer, `unconfirmed` when none came, or a local `rejected` when no call is bound (nothing is sent). `check` judges the decoded answer; `learn` is told of an answer that matched this exact pending request, with the binding it was sent under. */
  function control(type, fields, requestId, check, learn) {
    const current = live();
    const rejected = reason => Promise.resolve({ status: "rejected", reason, local: true });
    if (!current || current.ending || !current.binding || current.ws.readyState !== 1) return rejected("not_live");
    const frame = controlFrame(type, current.binding, fields, requestId);
    if (!frame) return rejected("malformed");
    const key = requestId ?? `for:${type}`;
    if (current.controls.has(key)) return rejected("pending");
    try { current.ws.send(JSON.stringify(frame)); } catch { return rejected("not_live"); }
    const binding = current.binding;
    return new Promise(resolve => {
      const held = { for: type, resolve, check, learn, requestId, binding, cancel: () => {} };
      held.cancel = after(controlWait, () => { if (current.controls.get(key) === held) { current.controls.delete(key); resolve({ status: "unconfirmed" }); } });
      current.controls.set(key, held);
    });
  }
  const nextRequest = () => `live-${++requests}`;
  /**
   * Stops the device's own speech, one piece of work, or all work. Nothing here touches the provider. A second `all_work` while the first still waits is the first one's
   * answer: Stop all asks the host once, so it cancels the work once.
   */
  function stop(target) {
    if (!target || typeof target.kind !== "string" || target.kind === "retained_work") return Promise.resolve({ status: "rejected", reason: "malformed", local: true });
    const current = live();
    if (target.kind === "all_work" && current?.allWork) return current.allWork;
    const sent = control(liveTypes.stop, { target }, nextRequest());
    if (target.kind === "all_work" && current) {
      current.allWork = sent;
      sent.then(() => { if (current.allWork === sent) current.allWork = undefined; });
    }
    return sent;
  }
  /**
   * Stops one named piece of work that is not the call's current speech: provider work kept past its session, or a lookup Dan typed (running now or kept past
   * an epoch). It is named by the epoch and call id the work was announced with, never the current epoch, and the stop is stamped with the CURRENT session,
   * grant and epoch, so the call keeps its identity. One frame is sent for one match: no match is `unknown_work` and more than one is `ambiguous` (a provider call and a lookup
   * can share a call id, and the wire target has no executor to tell them apart), and neither sends anything or counts as a stop. It never touches audio, the peer, another
   * lookup or other provider work, and a late answer is dropped. The host's receipt is its word: it must name only this work, as the same executor (else `unconfirmed`,
   * `receipt_mismatch`), and it is neither an end (only `work.finished` ends a lookup) nor proof of an effect.
   */
  function stopRetained(callId) {
    const current = live();
    const rejected = reason => Promise.resolve({ status: "rejected", reason, local: true });
    const held = current ? [
      ...[...current.retained.values()].filter(item => item.callId === callId && !item.finished).map(item => ({ epoch: item.epoch, executor: "provider", delegationId: item.delegationId })),
      ...[...current.lookups.values()].filter(item => item.callId === callId && !item.finished && !item.ended).map(item => ({ epoch: item.epoch, executor: "lookup", item })),
    ] : [];
    if (held.length === 0) return rejected("unknown_work");
    if (held.length > 1) return rejected("ambiguous");
    const [target] = held;
    const check = result => {
      if (result.status !== "applied") return result;
      const calls = result.receipt?.calls ?? [];
      const [call] = calls;
      const executor = call ? executorOf(call) : undefined;
      const named = calls.length === 1 && call.epoch === target.epoch && call.callId === callId && executor === target.executor && (target.delegationId === undefined || call.delegationId === target.delegationId);
      const ids = result.stoppedCallIds ?? [];
      return named && result.receipt.scope === "work" && ids.length === 1 && ids[0] === callId ? result : { status: "unconfirmed", reason: "receipt_mismatch" };
    };
    // The one word this stop can have about the lookup beyond its receipt: the host found nothing of it running. It is only that, and it never reads as a success.
    const learn = (result, sent) => {
      if (target.executor !== "lookup" || result.status !== "nothing_running" || result.duplicate === true || sent.requestId === undefined || sent.answered !== sent.requestId) return;
      if (live() !== current || current.ending || !sameBinding(current.binding, sent.binding)) return;
      endUnknown(current, target.item);
    };
    return control(liveTypes.stop, { target: stopTargets.retainedWork(target.epoch, callId) }, nextRequest(), check, learn);
  }
  /**
   * Dan's share of one video source, `started` or `stopped`, stamped like every control. `stopped` is always sent (it tells the host what the device did; the host stops no work and never ends the call for it), and a `started` in the epoch
   * the share was declared in resumes it. After the host withdrew consent for the source (`jarvis.live.share.revoke`) `started` is refused HERE and never sent: only a new offer that declares the source can share again.
   */
  function share(source, state) {
    if (!["camera", "screen"].includes(source) || !["started", "stopped"].includes(state)) return Promise.resolve({ status: "rejected", reason: "malformed", local: true });
    if (state === "started" && live()?.revoked?.has(source)) return Promise.resolve({ status: "rejected", reason: "revoked", local: true });
    // Stop or a switch: a frame of the old share must not leave after it, whether it is being uploaded or still on its way here.
    const current = live();
    if (current) {
      dropView(current);
      current.bound.delete(source);
      if (state === "stopped") current.off.add(source);
      else current.off.delete(source);
    }
    return control(liveTypes.share, { source, state }, nextRequest());
  }

  /** Ends the call whatever stage it is at. No stamped frame is needed: it is idempotent, and the host is asked once. */
  function end() {
    const current = live();
    if (!current) return Promise.resolve({ status: "ended", reason: "end" });
    if (current.ending) return current.endPromise;
    // A socket that never opened holds no call, so there is nothing the host has to confirm.
    if (current.ws && current.ws.readyState !== 0) current.asked = true;
    const settled = closing(current, "end");
    // Nothing is stamped on this path, so End is possible before the entry, before the offer and before `ready`.
    if (current.ws?.readyState !== 1) { finish(current, "end"); return settled; }
    try { current.ws.send(JSON.stringify(endFrame())); } catch { finish(current, "end"); }
    return settled;
  }
  /** The call is going away: nothing new is sent on it, and a host that says nothing does not hold Dan's End. */
  function closing(current, reason) {
    current.ending = true;
    dropView(current);
    current.endPromise = new Promise(resolve => { current.endResolve = resolve; });
    current.endTimer = after(endWait, () => finish(current, reason));
    return current.endPromise;
  }

  /**
   * The immediate hangup. It is the stamped control only when a call is live and bound; in every other stage, and when the host refuses or does not
   * answer it, it is End, so a hangup is never lost. `requestId` is optional.
   */
  async function hangup(requestId) {
    const current = live();
    if (!current || current.ending) return end();
    if (current.phase !== "live" || !current.binding || (requestId !== undefined && !validRequestId(requestId))) return end();
    dropView(current);
    current.asked = true;
    const result = await control(liveTypes.hangup, {}, requestId);
    if (result.status === "applied") current.acknowledged = true;
    const still = live();
    if (still !== current) return { status: "ended", reason: current.reason ?? "hangup", ...unconfirmed(current) };
    if (result.status === "applied" && !still.ending) return closing(still, "hangup");
    return end();
  }

  /** Sign-out or a new account: the socket closes, and nothing about the call or an unknown message survives. */
  function reset() {
    const current = live();
    if (current) finish(current, "reset");
    mail = null;
    doubt.clear();
    accepted.clear();
    noticed.clear();
    unsure.clear();
  }

  return {
    start, offer, unshare, move, selectMail, end, hangup, stop, stopRetained, share, sendText, forget, settleFromHistory, doubtIds, doubtFor, settleStored, unsureIds, unsureFor, answered, reset,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    /** What the renderer may know: the stage and counts. Never a grant, an epoch or a session id. */
    state: () => ({ call: run?.n, phase: run?.phase ?? "idle", bound: !!run?.binding, typedReady: !!run?.typedReady, retained: run ? [...run.retained.values()].filter(item => !item.finished).map(item => item.callId) : [], lookups: run ? [...run.lookups.values()].filter(item => !item.finished && !item.ended).map(item => item.callId) : [], unknown: run ? [...run.lookups.values()].filter(item => item.ended && !item.finished).map(item => item.callId) : [], stopped: run?.motion.stopped() ?? [], effectsRejected: run?.effectsRejected ?? 0, staleDropped: run?.stale ?? 0 }),
  };
}
