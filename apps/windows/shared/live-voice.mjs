// The renderer half of the Live call. Two pieces, both pure and injected so the same code runs in the page and in the offline check
// (scripts/live-webrtc/live-client-windows.fixture.ts):
//   - `createLivePeer`: the media peer the main process asks for (`owner:live-peer`: createOffer, applyAnswer, close). One audio sendrecv section and exactly one
//     `oai-events` data channel that the device never writes to, the platform's default RTC configuration (no server-supplied ICE, no credential), and
//     one non-trickle offer made once. A video section (sendonly) is added only for a feed Dan explicitly selected before the call whose source the host's entry takes (merged host `2b0cd93e3` `shares`),
//     and the offer then names that `share`. A host whose entry advertised `reserveVideo` (backend `0bd7fdf63`, main `515948461`) is also offered a sendonly video section that carries NO track (`reserveVideo: true`): nothing is captured until Dan
//     chooses a source during the call. A second offer, an answer before an offer, a second answer and anything after close are refused, never replayed.
//   - `createLiveVoice`: the shared Voice controls' Live path. It has the same shape as the Realtime hook's controls (start, stop, mute, sendText) and is reached
//     only when `window.jarvisLive` exists (every package). It never holds a token, an account key, a grant, an epoch or a session id: the page
//     opens the microphone and supplies the peer, and everything else stays in main (electron/live-trial-main.mjs).
// What the controller shows comes from the page-safe events main forwards (`publicEvent`, shared/live-wire.mjs). Those carry no session, grant or epoch, so a work
// event is never tied to a call by its call id alone: the controller keeps one list of the work THIS call announced, keyed by executor and call id (and delegation id for provider
// work, so a provider call and a lookup that share a call id stay two lines), and publishes it as `liveWork` for the shared Voice controls. A line leaves the running list only on an
// EVENT: `work.finished` removes it, a lookup's `ended`/`unknown` keeps it as "Outcome unknown" (no spinner, no Stop), a later exact finish removes that once, and a start or
// a resume list never revives either. A stop RESULT is only a note: it never removes a line, never says a lookup ended and never says anything moved or stopped. The two stops
// (all work, one uniquely named item) go through the page's `jarvisLive` controls, and a line whose name is shared offers no single stop: only Stop all names it. The microphone is
// the only mute (`mute`): it disables the outgoing track on this device and nothing else, so Jarvis's voice keeps playing, typing keeps reaching the call and no work is touched.
import { deviceEffects, executorOf } from "./live-wire.mjs";
import { briefingCallNotices, briefingCallRefusals } from "./home-briefing-wire.mjs";
import { acceptsVisualFrames, lateReceiptType, refusals, validReady, validReplyUnavailable } from "./voice-text-wire.mjs";

export const liveMessages = Object.freeze({
  failed: "That didn't work.",
  start: "Live could not start this call.",
  unavailable: "Live is not available right now. You can use Voice instead.",
  ending: "Live is still ending the last call. Try again in a moment.",
  ended: "The Live call ended unexpectedly.",
  // The call about a Home message is open and the host withheld the FIRST question it met, before Jarvis answered: the call stays up, and the next question is asked without the message.
  briefingStale: briefingCallNotices.stale,
  briefingUnavailable: briefingCallNotices.unavailable,
  lost: "Live lost the connection. Start Live again.",
  // Another device started its own Live call, which the server allows once per person. A calm notice, never an error.
  replaced: "Live moved to your other device, so this call ended here.",
  confirm: "Could not confirm the end of voice.",
  route: "Live could not find a route to Jarvis. Check the network and try again.",
  microphone: "Live needs the microphone.",
  context: "Live could not use the shared page. Share it again, or stop sharing and start Live without it.",
  sharingUnavailable: "Live cannot use the page you shared with this host.",
  windowsUnavailable: "Live cannot control the app in this call. Start Live again to retry.",
  unshare: "Live ended because Jarvis could not confirm it stopped using the page you shared.",
  videoUnavailable: "This Jarvis host does not take that video.",
  videoNotTaken: "Jarvis did not take the video, so nothing is shared.",
  videoRevoked: "Jarvis ended the video. Start a new Live call to share again.",
  videoStopUnconfirmed: "Video stopped on this PC. Jarvis did not confirm it.",
  videoRefused: "Jarvis did not accept the video again. It stays off.",
  videoSource: "Resume with the same source you started with.",
  videoResume: "The video could not be started. It stays off.",
  videoBetween: "Live is reconnecting. Choose the video again when it is back.",
});

/**
 * The one line under the stop controls. Every word is about what was ASKED or what the host SAID: nothing here says a device stopped, a lookup was delivered or a stop
 * succeeded (a device's own report is its own line, below).
 */
export const liveStopMessages = Object.freeze({
  notConnected: "Not connected to Jarvis yet.",
  pending: "A stop is already waiting for Jarvis.",
  notSent: "The stop could not be sent. Work may still be running.",
  gone: "That item is no longer running.",
  shared: "Another item shares its name. Use Stop all work.",
  unknown: "Jarvis does not list that item as running.",
  refused: "Jarvis refused the stop.",
  all: Object.freeze({
    none: "Stop sent. Nothing was running in this call.",
    nothing: "Stop sent. Nothing was running in this call.",
    unconfirmed: "Jarvis did not answer. Work may still be running.",
  }),
  movement: "Movement is not confirmed.",
  device: Object.freeze({ stopped: "Device reports it stopped", not_stopped: "Device reports it did not stop" }),
});
/** What a line says about itself: its state, then the last thing asked of it. */
export const liveWorkWords = Object.freeze({
  running: "Running",
  unknown: "Outcome unknown",
  requested: "Stop requested",
  sent: "Stop sent",
  never_started: "Never started",
  no_answer: "No answer",
  not_sent: "Stop not sent",
  refused: "Stop refused",
  nothing_running: "Nothing running",
  mismatch: "Answer did not match",
});

const EVENTS_CHANNEL = "oai-events";
const CANDIDATE = /^a=candidate:/mu;
// A call that ends because Dan, the app or the account ended it needs no notice.
const deliberateEnd = new Set(["end", "hangup", "reset", "signed_out"]);
const WORK_LIMIT = 128;
const NOTE_MS = 10_000;
// How long a new start waits for the host's word on the last live call's end.
const END_WAIT_MS = 2000;
const windowsContextReason = "windows_context_unavailable";
// The refusals of a call about a Home message, as the trial reports them (electron/live-trial.mjs `briefing_capability`, the host's own `stale_briefing` and `briefing_unavailable`). Each ends the press with nothing started, in the words Realtime uses for the same cause.
const briefingRefusals = Object.freeze({ briefing_capability: briefingCallRefusals.capability, stale_briefing: briefingCallRefusals.stale, briefing_unavailable: briefingCallRefusals.unavailable });
const idle = Object.freeze({ voice: false, input: "typing", muted: false, voicePhase: "idle", voiceWork: null, voiceText: null, voiceSend: null, micWait: false, transcript: "", liveCall: false, liveWork: Object.freeze([]), liveNote: null, liveShare: null, liveVideo: null });

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
/** The host's answer to a stop in the words of what it said, never of what happened. */
function stopNote(result, subject) {
  const status = result?.status;
  if (status === "rejected" && result.local === true) {
    return { not_live: liveStopMessages.notConnected, pending: liveStopMessages.pending, unknown_work: liveStopMessages.unknown, ambiguous: liveStopMessages.shared }[result.reason] ?? liveStopMessages.notSent;
  }
  if (status === "rejected") return liveStopMessages.refused;
  if (status === "nothing_running") return subject.kind === "one" ? `${subject.label}: Jarvis found nothing running.${subject.executor === "lookup" ? " Outcome unknown." : ""}` : liveStopMessages.all.nothing;
  if (status !== "applied") {
    if (result?.reason === "send_failed") return liveStopMessages.notSent;
    return subject.kind === "one" ? `${subject.label}: Jarvis did not answer. It may still be running.` : liveStopMessages.all.unconfirmed;
  }
  const calls = Array.isArray(result.receipt?.calls) ? result.receipt.calls : [];
  const never = calls.filter(call => call?.effect === "never_started").length;
  if (subject.kind === "one") return never > 0 ? `${subject.label} never started.` : `Stop sent for ${subject.label}. ${liveStopMessages.movement}`;
  if (calls.length === 0) return liveStopMessages.all.none;
  return `Stop sent for ${plural(calls.length, "item")}${never > 0 ? `, ${never} never started` : ""}. ${liveStopMessages.movement}`;
}
/** The short word a line keeps about the last stop asked of it. */
function stopWord(result) {
  if (result?.status === "rejected") return result.local === true && result.reason === "pending" ? "requested" : "refused";
  if (result?.status === "nothing_running") return "nothing_running";
  if (result?.status === "unconfirmed") return result.reason === "receipt_mismatch" ? "mismatch" : result.reason === "send_failed" ? "not_sent" : "no_answer";
  return result?.status === "applied" && result.receipt?.calls?.length === 1 && result.receipt.calls[0]?.effect === "never_started" ? "never_started" : "sent";
}

/**
 * @param {object} options
 * @param {new (config: object) => any} options.RTCPeerConnection
 * @param {{getTracks(): any[], getAudioTracks(): any[]}} options.stream the microphone; it is stopped with the peer
 * @param {(track: any, streams: any[]) => void} options.onRemote Jarvis's audio, to be played
 * @param {(ms: number, run: () => void) => () => void} options.after timer that returns its cancel
 * @param {number} [options.gatherMs] how long the offer waits for its own candidates
 * @param {number} [options.releaseMs] how long a closed, silent connection is kept so the host and the provider can end the session before this PC leaves it
 * @param {{source: "camera" | "screen", stream: {getVideoTracks(): any[]}}} [options.video] the feed Dan explicitly selected before the call: it is offered only when the host's entry takes its source (`createOffer({shares})`)
 */
export function createLivePeer({ RTCPeerConnection, stream, onRemote, after, gatherMs = 3000, releaseMs = 2000, video }) {
  let pc;
  let channel;
  let closed = false;
  let offer;
  let answered = false;
  let offering = false;
  let videoLine;
  let sender;
  let taken;
  let refused = false;
  let changed = () => {};
  const gone = () => { if (closed) throw new Error("The Live peer is closed."); };
  const liveVideoTrack = feed => feed?.getVideoTracks().find(track => track.readyState !== "ended");
  /** The capture stops at once and nothing more is sent: the track ends here, then the sender lets go of it. */
  const stopVideo = () => {
    const track = taken;
    taken = undefined;
    try { track?.stop(); } catch { /* the capture is gone already */ }
    try { void sender?.replaceTrack(null).catch(() => undefined); } catch { /* the sender is gone already */ }
  };

  const gathered = connection => (connection.iceGatheringState === "complete" ? Promise.resolve() : new Promise(resolve => {
    const check = () => { if (connection.iceGatheringState === "complete") done(); };
    const cancel = after(gatherMs, () => done());
    const done = () => { cancel(); connection.removeEventListener?.("icegatheringstatechange", check); resolve(); };
    connection.addEventListener("icegatheringstatechange", check);
  }));

  return {
    /**
     * The one offer. With `shares` naming the feed's source and a live video track it carries one sendonly video section and returns `{sdp, share}`; otherwise it is the audio offer and returns the bare SDP.
     * With `reserveVideo` (asked only of a host that advertised it) it keeps a sendonly video section that carries no track, so nothing is captured until Dan chooses a source, and adds `reserveVideo: true`.
     */
    async createOffer({ shares = [], reserveVideo = false } = {}) {
      gone();
      if (offering) throw new Error("The Live peer already made its offer.");
      offering = true;
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error(liveMessages.microphone);
      pc = new RTCPeerConnection({});
      pc.ontrack = event => { if (!closed && event.track?.kind === "audio") onRemote(event.track, event.streams ?? []); };
      pc.onconnectionstatechange = () => { if (!closed) changed(pc.connectionState); };
      pc.addTransceiver(track, { direction: "sendrecv", streams: [stream] });
      const picture = video && shares.includes(video.source) ? liveVideoTrack(video.stream) : undefined;
      const reserved = reserveVideo === true && shares.length > 0;
      if (picture) {
        videoLine = pc.addTransceiver(picture, { direction: "sendonly", streams: [video.stream] });
        taken = picture;
      } else if (reserved) {
        videoLine = pc.addTransceiver("video", { direction: "sendonly" });
      }
      sender = videoLine?.sender;
      channel = pc.createDataChannel(EVENTS_CHANNEL);
      const description = await pc.createOffer();
      gone();
      await pc.setLocalDescription(description);
      await gathered(pc);
      gone();
      const sdp = pc.localDescription?.sdp;
      // An offer with no candidate has no route to Jarvis: say so now instead of waiting for a call that cannot connect.
      if (typeof sdp !== "string" || !CANDIDATE.test(sdp)) throw new Error(liveMessages.route);
      offer = sdp;
      return picture || reserved ? { sdp, ...(picture ? { share: video.source } : {}), ...(reserved ? { reserveVideo: true } : {}) } : sdp;
    },
    async applyAnswer(sdp, { video: negotiated } = {}) {
      gone();
      if (offer === undefined) throw new Error("The Live peer has no offer to answer.");
      if (answered) throw new Error("The Live offer was already answered.");
      if (typeof sdp !== "string" || sdp === "") throw new Error("The Live answer is not a description.");
      answered = true;
      // A host that did not negotiate the video shares nothing, so the capture it was offered stops now and a later choice finds no video to use.
      if (negotiated === false) { refused = true; stopVideo(); }
      await pc.setRemoteDescription({ type: "answer", sdp });
      gone();
      // An answer can keep the video section and still not receive it (`a=inactive`): replaceTrack then succeeds while nothing leaves this PC.
      if (["inactive", "recvonly", "stopped"].includes(videoLine?.currentDirection)) { refused = true; stopVideo(); }
    },
    /** True once a video section went into the offer: from then on the capture is the call's to stop. */
    offeredVideo() { return sender !== undefined; },
    /** True when the answer takes no video, whatever the host reported: nothing chosen on this call can be sent. */
    videoRefused() { return refused; },
    stopVideo,
    /** Hears the media route's own state (`disconnected`, `connected`, `failed`) until the peer is closed. */
    onConnection(listener) { changed = listener; },
    /** Puts a capture on the video section the offer opened (a stop's resume, or Dan's later choice on a reserved call), with no new offer. A swap replaces what was sent before. */
    async attachVideo(feed) {
      gone();
      const track = liveVideoTrack(feed);
      if (!sender || refused || !track) throw new Error("The Live call has no video to resume.");
      await sender.replaceTrack(track);
      gone();
      taken = track;
    },
    setMuted(value) { for (const track of stream.getAudioTracks()) track.enabled = !value; },
    /** What the microphone itself says: every audio track disabled. Nothing on the wire carries this, so it is the only truth of the mute. */
    muted() { const tracks = stream.getAudioTracks(); return tracks.length > 0 && tracks.every(track => !track.enabled); },
    /** The microphone, the picture and Jarvis's voice stop at once; the connection itself is dropped later (`releaseMs`), so the hangup reaches the host while this PC is still there. */
    close() {
      if (closed) return;
      closed = true;
      if (pc) pc.ontrack = pc.onconnectionstatechange = null;
      stopVideo();
      for (const track of stream.getTracks()) track.stop();
      for (const { track } of pc?.getReceivers?.() ?? []) { track.enabled = false; track.stop(); }
      const drop = () => {
        try { channel?.close(); } catch { /* the channel is gone already */ }
        try { pc?.close(); } catch { /* the connection is gone already */ }
      };
      // The host answers a hangup before the provider confirms the close, so no answer releases it early. A connection with no answer yet has no media to leave.
      if (answered) after(releaseMs, drop); else drop();
    },
  };
}

/**
 * @typedef {object} LiveVoiceCallbacks the Realtime hook's own callbacks, so one set of Voice controls drives both paths
 * @property {(values: Record<string, unknown>) => void} patch
 * @property {(text: string) => void} status
 * @property {(text: string) => void} error
 * @property {() => void} ended
 * @property {(receipt: {clientMessageId: string, status: "accepted" | "rejected", messageId?: string, reason?: string}) => void} [late]
 * @property {(notice: {messageId: string, reason: "timeout" | "ambiguous"}) => void} [unavailable]
 * @property {(found: {messageId: string, answerMessageId: string, sessionId: string}) => void} [answered] main's exact lookup located the answer of a press called ambiguous: its ids, to be found in the original History
 * @property {() => void} [began]
 * @property {(text: string) => void} [replaced] another device took the account's one Live call (`live.ended` with reason `replaced`): said once, as a notice and not as an error; without it the same words go to `error`
 * @property {(tab: {id: string, title: string} | null) => void} [shared] the tab the Live call took, for the visible "Sharing" row: given only once the host accepted the offer that named it, and `null` when the call is over
 */

/**
 * The feed Dan explicitly selected (a window, a display or the camera) as the page holds it. `stop` ends the capture and clears what the page shows of it.
 * @typedef {{source: "camera" | "screen", stream: {getVideoTracks(): any[]}, label: string, stop: () => void}} LiveFeed
 */

/**
 * @param {object} options
 * @param {object} options.live window.jarvisLive (electron/live-trial-preload.cjs)
 * @param {() => Promise<unknown>} options.prepareMicrophone the composer's one-shot microphone intent (jarvisWindow.prepareMicrophone)
 * @param {() => Promise<any>} options.openMicrophone getUserMedia for the chosen device
 * @param {(stream: any, video?: {source: "camera" | "screen", stream: any}) => ReturnType<typeof createLivePeer>} options.createPeer the feed Dan selected before the press, if any: the peer offers it only to a host that takes its source
 * @param {LiveVoiceCallbacks} options.callbacks
 * @param {(ms: number, run: () => void) => () => void} [options.after] timer that returns its cancel; with it the note under the stop controls clears after a while, without it the note stays until the next stop
 * @param {{current: () => LiveFeed | null | undefined, began?: () => void, over?: () => void}} [options.video] the page's one selected feed; `began` and `over` tell the page when the call starts and, however it ends, when the host has let go (so a choice still being made for it stops with it)
 */
export function createLiveVoice({ live, prepareMicrophone, openMicrophone, createPeer, callbacks, after, video }) {
  let run = null;
  // The last call started: what an earlier call's end has to say is not said over a newer press.
  let latest = null;
  // A stop in flight: the next start waits for main to have ended the last call, so a quick End and Start never meets "busy".
  let leaving = Promise.resolve();

  /** The call's capture stops at once: the peer lets go of it, then the page clears its own feed. Idempotent, and never touches a feed the call did not take. */
  function releaseFeed(mine) {
    const feed = mine.feed;
    if (!feed || !mine.peer?.offeredVideo?.()) return;
    mine.feed = null;
    try { mine.peer.stopVideo?.(); } catch { /* the capture is gone already */ }
    try { feed.stop(); } catch { /* the page's feed is gone already */ }
  }
  function release(mine) {
    mine.noteOff?.();
    // A choice still waiting for the host's word is dropped with the call: its capture stops here and nothing of it was ever attached.
    if (mine.starting) {
      const attempt = mine.starting;
      mine.starting = null;
      attempt.ended = true;
      for (const feed of [attempt.feed, attempt.next]) try { feed?.stop(); } catch { /* the page's feed is gone already */ }
    }
    releaseFeed(mine);
    try { mine.peer?.close(); } catch { /* the device is gone already */ }
    for (const track of mine.stream?.getTracks() ?? []) track.stop();
    // The page lets go of any choice it was still making for this call, whichever way the call ends (a pick that completes later must not leave a capture running).
    try { video?.over?.(); } catch { /* the page is gone already */ }
  }
  function teardown(mine) {
    if (run !== mine) return false;
    run = null;
    release(mine);
    if (mine.shared) { mine.shared = false; callbacks.shared?.(null); }
    callbacks.patch(idle);
    callbacks.status("");
    return true;
  }
  const fail = (mine, message) => {
    if (teardown(mine)) callbacks.error(message);
    return "failed";
  };

  const within = (promise, ms) => new Promise(resolve => {
    const cancel = after(ms, resolve);
    void promise.then(() => { cancel(); resolve(); });
  });
  /**
   * Tells main to end the call. The next start waits for that, but only briefly for a call that was live: a dead line must not hold Dan's restart,
   * and main drops the unanswered call when the new one begins. A call still being set up is waited for in full, or main would answer "busy".
   */
  function hangUp(mine, report) {
    const stopped = live.stop().then(
      result => { if (report && latest === mine && result?.hangup?.confirmed === false) callbacks.error(liveMessages.confirm); },
      () => { if (report && latest === mine) callbacks.error(liveMessages.confirm); },
    );
    leaving = mine.live && after ? within(stopped, END_WAIT_MS) : stopped;
    void stopped.then(() => settle());
  }
  /** The call is over on this PC at once, microphone included. Nothing starts again by itself. */
  function lose(mine, message) {
    if (!teardown(mine)) return;
    callbacks.error(message);
    hangUp(mine, false);
    callbacks.ended();
  }
  /**
   * The media route is what this PC can see itself: a dead network ends nothing on the wire, so without this the call would keep listening to nobody.
   * Between the host's sessions the route is the host's, and it says how that ends.
   */
  function connection(mine, state) {
    if (run !== mine || mine.between) return;
    if (state === "failed") lose(mine, mine.connected ? liveMessages.lost : liveMessages.route);
    else if (state === "connected") {
      mine.connected = true;
      if (!mine.interrupted) return;
      mine.interrupted = false;
      callbacks.status(mine.peer.muted?.() ? "Microphone muted" : "Listening");
    } else if (state === "disconnected" && mine.live) {
      mine.interrupted = true;
      callbacks.status("Reconnecting…");
    }
  }

  /**
   * History proves a press saved only as storage: it clears Dan's draft like a receipt would, and anything else stays in doubt, never sent again. The same read also
   * hands on the answer ids that an exact lookup located for a press whose reply the host called ambiguous (`answered`): the page then looks for that exact row in the
   * original History, and only the row clears the notice. An id is never taken from the event stream, and nothing here says the work ran or was heard.
   */
  async function settle() {
    try {
      const result = await live.settleFromHistory();
      for (const verdict of result?.verdicts ?? []) {
        if (verdict?.status === "saved" && typeof verdict.id === "string" && typeof verdict.messageId === "string") callbacks.late?.({ clientMessageId: verdict.id, status: "accepted", messageId: verdict.messageId, ...(verdict.dispatch === "undispatched" ? { dispatch: "undispatched" } : {}) });
      }
      for (const found of result?.answers ?? []) {
        if (found && typeof found.messageId === "string" && typeof found.answerMessageId === "string" && typeof found.sessionId === "string") callbacks.answered?.({ messageId: found.messageId, answerMessageId: found.answerMessageId, sessionId: found.sessionId });
      }
    } catch { /* an unread History settles nothing: the message stays in doubt */ }
  }

  /** The call is over only if main says no Live call is running: an event about an older call never ends a newer one. */
  async function over(mine, reason) {
    const state = await live.state().catch(() => null);
    if (run !== mine || state?.mode === "live") return;
    teardown(mine);
    if (reason === "replaced") {
      // The calm channel when the page has one; the same words in the error slot otherwise, so the call never ends silently.
      if (callbacks.replaced) callbacks.replaced(liveMessages.replaced);
      else callbacks.error(liveMessages.replaced);
    } else if (!deliberateEnd.has(reason)) callbacks.error(reason === "unshare_failed" ? liveMessages.unshare : reason === "disconnected" || reason === "session_lost" ? liveMessages.lost : liveMessages.ended);
    callbacks.ended();
    void settle();
  }

  /** `briefing` is the Home message `{id, revision}` Dan opened the call from, handed to main untouched: main checks it, and the host decides whether it is still the card. */
  async function start(briefing) {
    if (run) return "busy";
    const mine = latest = run = { stream: null, peer: null, live: false, ready: false, looks: false, between: false, endedEarly: undefined, work: new Map(), feed: null, share: null, revoked: new Set(), reserved: new Set(), starting: null, bound: new Map() };
    video?.began?.();
    callbacks.error("");
    callbacks.began?.();
    callbacks.patch({ voice: true, input: "voice", voicePhase: "idle", voiceWork: null, voiceText: "connecting", muted: false, transcript: "", speaker: "user", liveWork: idle.liveWork, liveNote: null, liveShare: null, liveVideo: null });
    callbacks.status("Opening microphone…");
    try {
      await leaving;
      if (run !== mine) return "stopped";
      // The tab Dan shared for this press, if any; whether Live took it is only known from the started result.
      const tab = await prepareMicrophone();
      if (run !== mine) return "stopped";
      const stream = await openMicrophone();
      if (run !== mine) { for (const track of stream.getTracks()) track.stop(); return "stopped"; }
      mine.stream = stream;
      callbacks.status("Connecting to Jarvis…");
      // The feed Dan selected before this press, if any: the peer offers it only when the host's entry takes its source, and the offer is the only moment video can begin.
      const picture = video?.current() ?? null;
      mine.peer = createPeer(stream, picture ? { source: picture.source, stream: picture.stream } : undefined);
      mine.feed = picture;
      mine.peer.onConnection?.(state => connection(mine, state));
      live.providePeer(mine.peer);
      const result = await live.start(briefing);
      if (run !== mine) return "stopped";
      if (result?.status === "started" && result.mode === "live") {
        mine.live = true;
        if (mine.endedEarly !== undefined) {
          await over(mine, mine.endedEarly);
          if (run !== mine) return "stopped";
        }
        callbacks.patch({ voiceText: mine.ready ? "ready" : "waiting", liveCall: true });
        callbacks.status("Listening");
        // The row is shown only for what the host took: "taken" is the host's own acceptance of the offer that named the tab, and the title is the page's own words.
        if (result.sharing === "taken" && tab && typeof tab.id === "string" && typeof tab.title === "string") { mine.shared = true; callbacks.shared?.({ id: tab.id, title: tab.title }); }
        else if (result.sharing === "unavailable") callbacks.patch({ liveNote: liveMessages.sharingUnavailable });
        if (result.windows === "unavailable") callbacks.patch({ liveNote: liveMessages.windowsUnavailable });
        mine.reserved = reservedBy(result);
        shareBegan(mine, result, picture);
        publishShare(mine);
        // The offered feed may have ended while the call was connecting, before anything could report it.
        if (mine.share?.state === "running" && video?.current() !== mine.feed) void stopVideo();
        // A feed Dan selected while the call was connecting missed the offer: on a call that reserved video it is his choice now, and goes through the same mid-call path.
        const later = video?.current();
        if (later && later !== picture && mine.reserved.size > 0) void startVideo(later);
        void settle();
        return "live";
      }
      if (result?.status === "started") {
        // Main never starts Realtime for a Live press, so this is not expected. Whatever it opened with no page attached to it is ended, and the press fails instead of continuing in standard Voice.
        try { await live.stop(); } catch { return fail(mine, liveMessages.confirm); }
        return fail(mine, liveMessages.start);
      }
      if (result?.status === "busy") return fail(mine, liveMessages.ending);
      // The host has no Live for this call: nothing else starts and Dan chooses Voice himself. A shared page the host would not take is its own refusal, never retried without the page, and a Home message the host cannot use is its own refusal too:
      // never retried without the message, never replaced by a plain call.
      if (result?.status === "refused") return fail(mine, result.unavailable === true ? liveMessages.unavailable : result.reason === windowsContextReason ? liveMessages.context : briefingRefusals[result.reason] ?? liveMessages.start);
      teardown(mine);
      return "stopped";
    } catch (error) {
      return fail(mine, error instanceof Error && error.message ? error.message : liveMessages.start);
    }
  }

  function stop() {
    const mine = run;
    if (!mine) return;
    teardown(mine);
    hangUp(mine, true);
    callbacks.ended();
  }

  function mute(value) {
    const mine = run;
    if (!mine?.peer) return;
    mine.peer.setMuted(value);
    // The microphone's own tracks are the truth: nothing on the wire carries the mute, so the state shown is read back from them.
    const muted = typeof mine.peer.muted === "function" ? mine.peer.muted() : value;
    callbacks.patch({ muted });
    callbacks.status(muted ? "Microphone muted" : mine.between || mine.interrupted ? "Reconnecting…" : "Listening");
  }

  // ---- continuous video (merged host `2b0cd93e3`; mid-call choice: backend `0bd7fdf63`, main `515948461`) ------------------------------------------------------------
  // Video begins only in the offer: the page's explicitly selected feed goes into it when the host's entry takes its source, and the offer then declares that one `share`. Here the call
  // only follows the share: Dan's Stop ends the actual capture track on this PC FIRST (the host cannot: ending a share changes only what it knows, never the provider's view of the track, and stops no work) and then tells the host
  // (`stopped`: the call, the tab's grant and any running work stay); `started` in the same epoch resumes it with a new capture of the
  // SAME source; and when the host withdraws consent (`live.share.revoke`) the capture stops at once, `started` is never sent and only a new Live call can share again. The video is no grant of the browser (live-trial.mjs).
  // A host that advertised `reserveVideo` and negotiated the video (the started result's `reserved`) also lets Dan choose camera or screen AFTER the call began: the offer kept a video section with no capture, the device announces
  // `started` FIRST and attaches the capture only once the host applied it, so nothing leaves this PC before the host accepted it. Dan switches source by stopping, then choosing the other one: the page offers no
  // direct switch. Any call without that reservation keeps exactly the behaviour above: nothing can be chosen after the offer.
  const shareView = share => ({ source: share.source, label: share.label, state: share.state });
  /** What Dan may still choose mid-call: the reserved sources the host has not withdrawn, or null when this call reserved nothing. */
  const choosable = mine => (mine.reserved.size === 0 ? null : ["camera", "screen"].filter(source => mine.reserved.has(source) && !mine.revoked.has(source)));
  const publishShare = mine => { if (run === mine) callbacks.patch({ liveShare: mine.share ? shareView(mine.share) : null, liveVideo: choosable(mine) }); };
  /** The sources the host reserved for this call: only when it advertised the reservation, took the offer's video and negotiated it. */
  const reservedBy = result => new Set(result?.video === true && Array.isArray(result.reserved) ? result.reserved.filter(source => source === "camera" || source === "screen") : []);
  const tellStopped = (mine, source) => {
    if (mine.revoked.has(source)) return;
    try { void Promise.resolve(live.share(source, "stopped")).catch(() => undefined); } catch { /* the call is gone already */ }
  };

  /** What the started result and the offer settled about the video. */
  function shareBegan(mine, result, picture) {
    if (typeof result.share !== "string") {
      // A feed was selected but the host takes no video of that kind: it stays the page's own and nothing of it is shared.
      if (picture && result.sharing !== "unavailable") say(mine, liveMessages.videoUnavailable);
      return;
    }
    const unsent = mine.peer.videoRefused?.() === true;
    if (!mine.feed || mine.feed.source !== result.share || result.video !== true || unsent) {
      // Declared but not negotiated: the host shares nothing, so the capture it was offered stops now.
      releaseFeed(mine);
      // A host that reported video counts the declared share as running, so it is told it stopped.
      if (unsent && result.video === true) tellStopped(mine, result.share);
      say(mine, liveMessages.videoNotTaken);
      return;
    }
    mine.share = { source: result.share, label: mine.feed.label, state: mine.revoked.has(result.share) ? "revoked" : "running" };
    if (mine.share.state === "revoked") { releaseFeed(mine); say(mine, liveMessages.videoRevoked); }
    publishShare(mine);
  }

  /** Dan's Stop: the capture ends on this PC before the host is asked, and the call goes on. */
  async function stopVideo() {
    const mine = run;
    const share = mine?.share;
    if (!mine || !share || share.state !== "running") return;
    share.state = "stopped";
    releaseFeed(mine);
    publishShare(mine);
    let result;
    try { result = await live.share(share.source, "stopped"); } catch { result = { status: "unconfirmed", reason: "send_failed" }; }
    if (run === mine && result?.status !== "applied") say(mine, liveMessages.videoStopUnconfirmed);
  }

  /** The page's feed ended by itself (the window closed, the picker's own stop, the camera unplugged): the same stop, or the end of a choice the host was still being asked about. */
  function videoEnded(feed) {
    const mine = run;
    if (mine?.starting?.feed === feed) mine.starting.ended = true;
    if (mine?.starting && mine.starting.next === feed) mine.starting.next = undefined;
    if (mine?.share?.state === "running" && mine.feed === feed) void stopVideo();
  }

  /**
   * A feed Dan selected after the offer. A call that reserved video lets him choose either reserved source (never one the host withdrew), at the start or after a Stop; any other call resumes only the
   * source it declared after a Stop. The host is asked first and the capture is attached only when it applied: a refusal, a failed attach, the feed ending or the call ending first leaves nothing attached and the
   * capture stopped, and a host that already applied `started` is told `stopped` so it never keeps a share this device does not send.
   */
  async function startVideo(feed) {
    const mine = run;
    const source = feed?.source;
    if (!mine?.live || (source !== "camera" && source !== "screen")) return;
    // Chosen while the host still owes its answer about a choice Dan already stopped: it is asked for next, after that one is told `stopped`.
    if (mine.starting) { if (mine.starting.ended) mine.starting.next = feed; return; }
    const share = mine.share;
    if (share?.state === "running" || share?.state === "revoked") return;
    const drop = () => { try { feed.stop(); } catch { /* gone already */ } };
    if (mine.reserved.size > 0) {
      if (!choosable(mine).includes(source)) { drop(); say(mine, liveMessages.videoRevoked); return; }
    } else {
      if (!share) return;
      if (source !== share.source) { drop(); say(mine, liveMessages.videoSource); return; }
    }
    if (mine.between) { drop(); say(mine, liveMessages.videoBetween); return; }
    if (mine.peer.videoRefused?.()) { drop(); say(mine, liveMessages.videoNotTaken); return; }
    const attempt = mine.starting = { feed, ended: false };
    const finish = () => { if (mine.starting === attempt) mine.starting = null; };
    const startNext = () => { if (attempt.next) void startVideo(attempt.next); };
    let result;
    try { result = await live.share(source, "started"); } catch { result = { status: "unconfirmed", reason: "send_failed" }; }
    if (run !== mine) { drop(); return; }
    if (attempt.ended || mine.revoked.has(source)) { finish(); drop(); if (result?.status === "applied") tellStopped(mine, source); startNext(); return; }
    if (result?.status !== "applied") { finish(); drop(); say(mine, liveMessages.videoRefused); return; }
    let attached = true;
    try { await mine.peer.attachVideo(feed.stream); } catch { attached = false; }
    if (run !== mine) { drop(); return; }
    if (!attached || attempt.ended || mine.revoked.has(source)) {
      finish();
      try { mine.peer.stopVideo?.(); } catch { /* the capture is gone already */ }
      drop();
      tellStopped(mine, source);
      if (!attached && !attempt.ended && !mine.revoked.has(source)) say(mine, liveMessages.videoResume);
      startNext();
      return;
    }
    finish();
    mine.feed = feed;
    mine.share = { source, label: feed.label, state: "running" };
    publishShare(mine);
  }

  /** The host withdrew consent for a source: the capture stops at once, `started` is never sent and only a new call re-declares it. The host waits for the device to confirm it let go (the same `stopped`) and ends the call if it does not, so that is sent and never a resume. */
  function videoRevoked(mine, source) {
    mine.revoked.add(source);
    const share = mine.share;
    if (share?.source === source && share.state !== "revoked") {
      share.state = "revoked";
      releaseFeed(mine);
      say(mine, liveMessages.videoRevoked);
    }
    publishShare(mine);
    try { void Promise.resolve(live.share(source, "stopped")).catch(() => undefined); } catch { /* the call is gone already */ }
  }

  // ---- work and stops ---------------------------------------------------------------------------------------------------------------------------
  const keyOf = event => (executorOf(event) === "provider" ? `provider:${event.callId}:${event.delegationId}` : `lookup:${event.callId}`);
  const named = value => typeof value === "string" && value !== "";
  const identified = event => !!event && named(event.callId) && (event.delegationId === undefined || named(event.delegationId));
  const runningOf = mine => [...mine.work.values()].filter(item => item.phase === "running");
  /**
   * A stop may name one line only when nothing else shares what names it. A lookup, and provider work kept past its session (named by its call id, like a lookup), are
   * ambiguous with any other running line of that call id; current provider work is named by its delegation id.
   */
  const nameable = (mine, item) => item.phase === "running"
    && runningOf(mine).filter(other => (item.executor === "provider" && !item.kept ? other.executor === "provider" && other.delegationId === item.delegationId : other.callId === item.callId)).length === 1;
  // A result is a reading of one moment, so its note clears after a while instead of standing as the current state of the work.
  const say = (mine, text) => {
    if (run !== mine) return;
    mine.noteOff?.();
    mine.noteOff = after?.(NOTE_MS, () => { if (run === mine) callbacks.patch({ liveNote: null }); });
    callbacks.patch({ liveNote: text });
  };
  function publish(mine) {
    if (run !== mine) return;
    callbacks.patch({
      liveWork: [...mine.work.values()].filter(item => item.phase !== "finished").map(item => ({
        key: item.key, executor: item.executor, tool: item.tool, phase: item.phase, stoppable: nameable(mine, item),
        ...(item.note ? { note: item.note } : {}), ...(item.effect ? { effect: item.effect } : {}),
      })),
    });
  }
  function add(mine, event, phase, kept = false) {
    if (mine.work.size >= WORK_LIMIT) {
      const oldest = [...mine.work.entries()].find(([, item]) => item.phase === "finished");
      if (!oldest) return undefined;
      mine.work.delete(oldest[0]);
    }
    const key = keyOf(event);
    const item = { key, executor: executorOf(event), callId: event.callId, ...(event.delegationId === undefined ? {} : { delegationId: event.delegationId }), tool: typeof event.tool === "string" ? event.tool : "", phase, kept: kept && event.delegationId !== undefined };
    mine.work.set(key, item);
    return item;
  }
  function work(mine, event) {
    if (!identified(event)) return;
    const item = mine.work.get(keyOf(event));
    switch (event.phase) {
      // A start never revives a line that already ended, and a repeat is the same line.
      case "started":
        if (!item && typeof event.tool === "string") add(mine, event, "running");
        break;
      // Only the host's own finish removes a line, and the first one wins; a finish for work this call never saw is kept finished so a late start cannot list it.
      case "finished":
        if (item) { item.phase = "finished"; delete item.note; } else add(mine, event, "finished");
        break;
      // A lookup the host no longer runs and gave no outcome for: still listed, no longer running, no Stop.
      case "ended":
        if (item?.phase === "running" && item.executor === "lookup" && event.outcome === "unknown") { item.phase = "unknown"; delete item.note; }
        break;
      // The device's own report, as its own line: it is relayed as said and concludes nothing else.
      case "effect": {
        const word = event.effect === deviceEffects.stopped ? "stopped" : event.effect === deviceEffects.notStopped ? "not_stopped" : undefined;
        if (!word) return;
        if (item) item.effect = word;
        say(mine, `${liveStopMessages.device[word]}${item?.tool ? `: ${item.tool}` : ""}.`);
        break;
      }
      default:
        return;
    }
    publish(mine);
  }
  /** A resume list names work the host still runs: a line this call never saw is added as running, and nothing already listed changes (main ends an older lookup it no longer names). */
  function resumed(mine, event) {
    if (!Array.isArray(event.retained)) return;
    for (const entry of event.retained) {
      if (!identified(entry) || !named(entry.tool)) continue;
      const item = mine.work.get(keyOf(entry));
      if (!item) add(mine, entry, "running", true);
      else if (item.phase === "running" && item.executor === "provider") item.kept = true;
    }
    publish(mine);
  }
  /** The session ended with provider work kept past it: that work is now named by its call id, and nothing about it ended. */
  function sessionEnded(mine, event) {
    if (!Array.isArray(event.retained)) return;
    for (const item of mine.work.values()) if (item.executor === "provider" && item.phase === "running" && event.retained.includes(item.callId)) item.kept = true;
    publish(mine);
  }
  async function ask(mine, subject, send, item) {
    if (run !== mine) return undefined;
    if (!mine.live) { say(mine, liveStopMessages.notConnected); return undefined; }
    if (item) { item.note = "requested"; publish(mine); }
    let result;
    try { result = await send(); } catch { result = { status: "unconfirmed", reason: "send_failed" }; }
    // The call ended while it waited: its controls are gone and nothing here may speak for it.
    if (run !== mine) return result;
    if (item && item.phase === "running") item.note = stopWord(result);
    say(mine, stopNote(result, subject));
    publish(mine);
    return result;
  }
  const stopAll = () => { const mine = run; return mine ? ask(mine, { kind: "all" }, () => live.stopAllWork()) : Promise.resolve(undefined); };
  /** One line by its key. The controller judges the line itself, not what the page drew: a line that ended or shares its name since is refused here, before anything is sent. */
  function stopOne(key) {
    const mine = run;
    if (!mine) return Promise.resolve(undefined);
    const item = mine.work.get(key);
    if (!item || item.phase !== "running") { say(mine, liveStopMessages.gone); return Promise.resolve(undefined); }
    if (!nameable(mine, item)) { say(mine, liveStopMessages.shared); return Promise.resolve(undefined); }
    const subject = { kind: "one", label: item.tool || "Work", executor: item.executor };
    return ask(mine, subject, () => (item.executor === "provider" && !item.kept ? live.stopWork(item.delegationId) : live.stopRetained(item.callId)), item);
  }

  /**
   * `look` reads one frame `{source, frame}` from the page's preview of what is shared. It is asked at once on Send, only when the call takes a view and is sharing; nothing new is captured.
   * The frame is stamped with the running share's generation (`live.share.bound`), so main refuses it once that share has ended.
   */
  async function sendText(clientMessageId, text, look, expectedMail) {
    const mine = run;
    const refused = message => ({ status: "refused", message });
    if (!mine?.live) return refused(mine ? refusals.connecting : refusals.idle);
    if (mine.between) return refused(refusals.reconnecting);
    if (!mine.ready) return refused(refusals.waiting);
    let view;
    // A share still being started has no view to take yet, and the words alone would be answered without the view Dan is choosing.
    const starting = mine.starting;
    const pending = starting && (starting.ended ? starting.next : starting.feed);
    if (look && mine.looks && pending && !mine.revoked.has(pending.source)) return refused(refusals.view);
    if (look && mine.looks && mine.share?.state === "running") {
      // The preview must be of the very feed this call is sending: a sharing call never sends a message without it unsaid.
      try { if (video?.current() === mine.feed) view = look(); } catch { /* refused below */ }
      const generation = mine.bound.get(mine.share.source);
      if (view?.source !== mine.share.source || generation === undefined) return refused(refusals.view);
      view = { ...view, generation };
    }
    try {
      const result = await live.sendText(clientMessageId, text, ...(expectedMail !== undefined ? [view, expectedMail] : view ? [view] : []));
      // The call ended or another began while it waited: only the server's own receipt may still say what happened to the message.
      if (run !== mine) return result?.status === "accepted" || result?.status === "rejected" ? { ...result, stale: true } : { status: "unconfirmed", stale: true };
      if (result?.status === "unconfirmed") void settle();
      return result;
    } catch (error) {
      return run === mine ? refused(error instanceof Error && error.message ? error.message : refusals.connecting) : { status: "refused", stale: true, message: refusals.changed };
    }
  }

  /** An event main forwarded (`owner:live-event`). */
  function receive(event) {
    if (!event || typeof event.type !== "string") return;
    const mine = run;
    switch (event.type) {
      // These two answer the press by its own id and need no running call: a late receipt for a call that is gone is still Dan's message.
      case lateReceiptType:
        if (typeof event.clientMessageId === "string" && (event.status === "accepted" || event.status === "rejected")) {
          callbacks.late?.({ clientMessageId: event.clientMessageId, status: event.status, ...(typeof event.messageId === "string" ? { messageId: event.messageId } : {}), ...(typeof event.reason === "string" ? { reason: event.reason } : {}) });
        }
        return;
      case "jarvis.voice.reply.unavailable": {
        const notice = validReplyUnavailable(event);
        if (notice) {
          callbacks.unavailable?.({ messageId: notice.messageId, reason: notice.reason });
          // The answer may already be stored: one look now, and again whenever a call ends or settles.
          if (notice.reason === "ambiguous") void settle();
        }
        return;
      }
      default:
    }
    if (!mine) return;
    switch (event.type) {
      case "jarvis.voice.input_text.ready":
        if (validReady(event)) { mine.ready = true; mine.looks = acceptsVisualFrames(event); if (mine.live && !mine.between) callbacks.patch({ voiceText: "ready" }); }
        return;
      case "live.phase":
        if (event.phase === "between") { mine.between = true; mine.ready = false; mine.interrupted = false; if (mine.live) { callbacks.patch({ voiceText: "reconnecting" }); callbacks.status("Reconnecting…"); } }
        else if (event.phase === "live" && mine.between) { mine.between = false; if (mine.live) { callbacks.patch({ voiceText: "waiting" }); callbacks.status("Listening"); } }
        return;
      case "live.ended":
        if (mine.live) void over(mine, event.reason);
        else mine.endedEarly = event.reason ?? "";
        return;
      // The lookup failed: one brief notice. Main already folds a timeout's two frames into one; this says nothing about an effect and never asks Dan to try again.
      case "live.notice":
        if (event.kind === "failed" && mine.live) callbacks.error(liveMessages.failed);
        return;
      // The first question of a call about a Home message met a card that changed or that Home could not answer for: the host withheld it before Jarvis answered and the call stays open. Told once per cause and never retried here.
      case "live.briefing":
        if (mine.live && event.status === "stale") callbacks.error(liveMessages.briefingStale);
        else if (mine.live && event.status === "unavailable") callbacks.error(liveMessages.briefingUnavailable);
        return;
      // Work events are kept from the moment the call exists: main can forward a resume list while the start still waits for its answer.
      case "live.work":
        work(mine, event);
        return;
      case "live.session.resumed":
        resumed(mine, event);
        return;
      case "live.session.ended":
        sessionEnded(mine, event);
        return;
      case "live.share.bound":
        mine.bound.set(event.source, event.generation);
        return;
      // The host withdrew consent for a source: the capture stops at once, and a new call is the only way to share again.
      case "live.share.revoke":
        if (event.source === "camera" || event.source === "screen") videoRevoked(mine, event.source);
        return;
      default:
    }
  }

  return {
    start, stop, mute, sendText, receive, stopAll, stopOne, stopVideo, videoEnded, startVideo,
    active: () => run !== null,
    /** The page is going away: the device and the stream stop, and no callback runs. */
    dispose() {
      const mine = run;
      if (!mine) return;
      run = null;
      release(mine);
      void live.stop().catch(() => undefined);
    },
  };
}
