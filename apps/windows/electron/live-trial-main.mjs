// The main-process side of the Live call: the one IPC surface through which a Windows renderer may enter, use and end a Live call. It ships in every package and registers nothing
// until Dan selects Live 1.2 as his Voice model and presses Voice: main.mjs hands `registerLiveTrial` to owner-service.mjs, and the Voice model choice (Settings → Voice, from the
// server's own availability) decides whether a Voice press asks for it. It imports no Electron module: every port is injected, so the same code runs against
// the real owner service in main and against synthetic ports in the offline check (scripts/live-webrtc/live-client-windows.fixture.ts).
//
// Authority stays here. The owner session token, the account key, the call's grant and its epoch, and the one-shot microphone grant never reach the renderer:
//   - the OWNER comes from the signed-in session (`owner()`: token and account name) and is read once, when Live starts; that snapshot is the account the call is made
//     for and the one History is read as. The account name is the session's own key, or for a session saved before sign-in kept one, a one-way hash of its token
//     (owner-service.mjs `liveAccount`); a session with no name at all still refuses Live.
//   - the MEDIA GRANT is the composer's own one-shot microphone intent (`takeMedia()`): each start consumes a fresh one, and an old grant is never carried to a new call.
//   - the renderer gets scoped controls and renderer-safe events only (`publicEvent`, live-transport.mjs): start, stop, type, stop speech or work, share, read the state,
//     settle from History, forget. Every argument is validated here, and every channel is refused for any window that is not the owner window (`owns`).
// The renderer owns the media: main asks it for the one offer and applies the host's answer through `owner:live-peer` / `owner:live-peer-result`, and the answer is
// matched to the request that is waiting for it.
//
// A message whose outcome is unknown is never evicted and never replayed. It is listed (`owner:live-state`), settled only by History read as its own account and judged
// by its whole storage binding (`owner:live-settle`), or forgotten by Dan (`owner:live-forget`). A press that the newest History page does not show is then asked for by
// its own id with the exact lookup Chat uses (shared/submission-lookup.mjs: the original Voice conversation, the `voice` channel and kind, the owner and an epoch that
// must not change): a stored press settles as storage only, and every other answer, a History conflict and a changed account leave it in doubt. A saved press whose
// reply the host called ambiguous is asked for the same way, held against its own conversation and its own message id as the root: only a stored answer id in that
// conversation (`answerMessageId`) is handed to the page, which finds the row in the original History and only then clears the notice. A stop never waits for
// a sign-in check. Sign-out ends the call and clears the doubts (`reset`).
import { createLiveTransport } from "./live-transport.mjs";
import { createLiveTrial } from "./live-trial.mjs";
import { stopTargets, historyMessages } from "../shared/live-wire.mjs";
import { validMailSelection } from "../shared/mail-routes.mjs";
import { validRef } from "../shared/home-briefing-wire.mjs";
import { validClientMessageId } from "../shared/voice-text-wire.mjs";
import { voiceExpectation, lookupSubmission } from "../shared/submission-lookup.mjs";

export const trialRefusals = Object.freeze({
  signedOut: "Sign in to start Live.",
  signInAgain: "Sign in again to use Live.",
  account: "The signed-in account changed.",
  peer: "The media peer did not answer.",
  control: "That Live control is not available.",
  history: "History could not be read.",
});

const afterTimer = (ms, run) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); };
const named = value => typeof value === "string" && value.length > 0 && value.length <= 200;

/**
 * ipcMain, owns, send        the main process's own IPC, the owner-window check and its sender
 * owner()                    -> { token, ownerId } for the signed-in session, or null; `ownerId` is the account name the call is bound to, and a port that cannot name one refuses Live
 * takeMedia()                -> the composer's one-shot media intent, consumed; throws when there is none
 * realtime                   { start(media), stop(), sendText(id, text) }: the shipped Voice path, used only for a provider switch (a Live Start never falls back to it)
 * history()                  -> the newest page of GET /conversation/history, read as the signed-in owner ({ messages } with the route's own field names); absent where no History reader exists
 * lookup(path)                -> the authenticated GET of one press by its own id (/conversation/submissions/{id}); a response for 404, 409 and 503, a throw for a lost connection; absent without it
 * frames(body, signal)        -> the authenticated POST /screen/frames of the one frame a typed message carries; its response; absent, a shared view is never sent
 * epoch()                     -> an opaque, synchronous name of the signed-in session, compared and never read: an answer that comes back after it changed settles nothing
 * origin, transport          the Live origin and the transport's own options (connect, timers)
 * windows                    `{ shared(captured), resolve(captured), follow(captured)?, place(captured)?, revoke(tabId, grant), holds(tabId, grant) }`; absent means no origin or share can be named (the offer is then exactly `{type, sdp}`):
 *                            `shared` -> `{ tabId, title }` of the tab THIS press shared (the composer's media intent, never the current focus) or nothing, synchronously; `resolve` -> `{ origin: {sessionId, surface,
 *                            tabId?}, grant? }` for that same capture, or throws; `follow` -> where that same Windows app is NOW (`{sessionId, surface, tabId?}`, never a grant), or nothing; `place` -> the same place without the session, synchronously, as one string (null when unknown), which a typed message is held to; `revoke` releases a grant; `holds` says whether the browser panel still shares that tab under that grant (a port without it cannot share:
 *                            the call is the ordinary one). The trial calls `resolve` with no share when the entry advertised `windowsContext` (origin only), and for a share only when it also advertised `windowsUnshare` (a video share grants no tab). The returned `shareChanged()` is how the
 *                            panel's own stop reaches an open call (owner-service `voiceContextChanged`); `contextChanged()` is how a move reaches it (owner-service's workspace snapshot).
 */
export function registerLiveTrial({ ipcMain, owns, send, origin, owner, takeMedia, realtime, history, lookup, frames, epoch, windows, transport: transportOptions = {}, after = afterTimer, peerWait = 30000 }) {
  // The account the next start was checked for: the transport reads it once, so a call is made for exactly the account that was checked.
  let pinned;
  let media;
  // The capture of the press this call began with, kept for the call: it names which Windows app `follow` may speak for.
  let pressed;
  let entering = false;
  let stopRequested = false;
  const transport = createLiveTransport({ origin, owner: async () => { const who = pinned; pinned = undefined; return who ?? null; }, emit: event => send("owner:live-event", event), frames, after, ...transportOptions });

  // The renderer's RTCPeerConnection is a port: each request is matched by its id, and none outlives a reset.
  const waiting = new Map();
  let requests = 0;
  function ask(op, sdp, extra) {
    const id = ++requests;
    const answered = new Promise((resolve, reject) => {
      const cancel = after(peerWait, () => { if (waiting.delete(id)) reject(new Error(trialRefusals.peer)); });
      waiting.set(id, { op, resolve, reject, cancel });
    });
    send("owner:live-peer", { id, op, ...(sdp === undefined ? {} : { sdp }), ...(extra ?? {}) });
    return answered;
  }
  // The offer is asked with the sources the host takes (`shares`) and whether it reserves a video section for Dan's later choice (`reserveVideo`), and the answer is applied with whether the host negotiated the video, so the renderer holds a video track only for a host that takes it.
  const peer = {
    createOffer: ({ shares, reserveVideo } = {}) => ask("offer", undefined, { shares: Array.isArray(shares) ? shares.filter(source => source === "camera" || source === "screen") : [], ...(reserveVideo === true ? { reserveVideo: true } : {}) }),
    applyAnswer: (sdp, { video } = {}) => ask("answer", sdp, { video: video === true }),
    close: () => { send("owner:live-peer", { id: ++requests, op: "close" }); },
  };
  const trial = createLiveTrial({
    transport,
    peer,
    realtime: { start: () => realtime.start(media), stop: () => realtime.stop(), sendText: (id, text) => realtime.sendText(id, text) },
    // The context is read from the capture this start was granted (`media`), which is spent when the start returns: a call never takes another one.
    ...(windows ? { windows: { shared: () => (media ? windows.shared(media) : undefined), resolve: async () => { const captured = media; if (!captured) throw new Error(trialRefusals.control); return windows.resolve(captured); }, ...(typeof windows.follow === "function" ? { follow: async () => (pressed ? windows.follow(pressed) : undefined) } : {}), ...(typeof windows.place === "function" ? { place: () => (pressed ? windows.place(pressed) : null) } : {}), revoke: (tabId, grant) => windows.revoke(tabId, grant), ...(typeof windows.holds === "function" ? { holds: (tabId, grant) => windows.holds(tabId, grant) } : {}) } } : {}),
  });

  /** The account a start, a message or History is for. It is checked here and is never handed to the renderer. */
  async function account() {
    const who = await owner();
    if (!who) throw new Error(trialRefusals.signedOut);
    if (typeof who.ownerId !== "string" || !who.ownerId || who.ownerId.length > 200) throw new Error(trialRefusals.signInAgain);
    return who;
  }

  function handle(name, run) {
    ipcMain.handle(`owner:live-${name}`, (event, ...args) => {
      if (!owns(event)) throw new Error("Unknown window.");
      return run(...args);
    });
  }
  ipcMain.on("owner:live-peer-result", (event, result) => {
    if (!owns(event) || !result || typeof result !== "object") return;
    const held = waiting.get(result.id);
    if (!held) return;
    waiting.delete(result.id);
    held.cancel();
    if (result.ok !== true || (held.op === "offer" && (typeof result.sdp !== "string" || (result.share !== undefined && result.share !== "camera" && result.share !== "screen") || (result.reserveVideo !== undefined && result.reserveVideo !== true)))) held.reject(new Error(trialRefusals.peer));
    else held.resolve(held.op === "offer" ? { sdp: result.sdp, ...(result.share === undefined ? {} : { share: result.share }), ...(result.reserveVideo === true ? { reserveVideo: true } : {}) } : undefined);
  });

  // The Home message Dan opened the call from, if any: only a plain `{id, revision}` of the exact bounded tokens (`validRef`) is taken from the page, and anything else is refused here, before an account, a microphone grant or a call is touched.
  handle("start", async briefing => {
    if (briefing !== undefined && !validRef(briefing)) throw new Error(trialRefusals.control);
    if (entering || ["starting", "live"].includes(trial.mode())) return { status: "busy", mode: trial.mode() === "idle" ? "starting" : trial.mode() };
    entering = true;
    stopRequested = false;
    try {
      const who = await account();
      const granted = takeMedia();
      // A provider switch is End, then the other start: Dan's Realtime call does not keep running beside the Live call.
      if (trial.mode() === "realtime") await trial.stop();
      else await realtime.stop();
      // A Stop that came before the call existed still wins.
      if (stopRequested) return { status: "ended", mode: "starting" };
      media = granted;
      pressed = granted;
      pinned = who;
      trial.arm();
      return await trial.start(briefing === undefined ? undefined : { id: briefing.id, revision: briefing.revision });
    } finally {
      entering = false;
      media = pinned = undefined;
      trial.disarm();
    }
  });
  handle("stop", () => { if (entering) stopRequested = true; return trial.stop(); });
  handle("text", (id, text, view, expectedMail) => {
    if (expectedMail !== undefined && !validMailSelection(expectedMail)) throw new Error(trialRefusals.control);
    if (!validClientMessageId(id) || typeof text !== "string" || (view !== undefined && typeof view?.frame !== "string")) throw new Error(trialRefusals.control);
    return trial.sendText(id, text, view, expectedMail);
  });
  handle("control", request => {
    const kind = request && typeof request === "object" ? request.kind : undefined;
    if (kind === "stop" && ["speech", "all_work"].includes(request.target)) return transport.stop(request.target === "speech" ? stopTargets.speech() : stopTargets.allWork());
    if (kind === "stop_work" && named(request.delegationId)) return transport.stop(stopTargets.work(request.delegationId));
    if (kind === "stop_retained" && named(request.callId)) return transport.stopRetained(request.callId);
    if (kind === "share" && ["camera", "screen"].includes(request.source) && ["started", "stopped"].includes(request.state)) return transport.share(request.source, request.state);
    throw new Error(trialRefusals.control);
  });
  handle("state", async () => {
    const who = await owner();
    return { ...transport.state(), mode: trial.mode(), doubts: who?.ownerId ? transport.doubtIds(who.ownerId) : [] };
  });
  // History is read through the injected port as the signed-in owner, and the page is stamped with that owner HERE: a window never says whose page it is. If the
  // account changed while it was read, nothing is settled. A press that the newest page does not show is then asked for by its own id (the exact lookup shared with
  // Chat): a stored press is settled as storage only, and everything else leaves it in doubt. Nothing is ever sent again.
  async function looked(who, verdict) {
    if (verdict.status !== "not_found" || !lookup || !epoch) return verdict;
    const held = transport.doubtFor(verdict.id, who.ownerId);
    const expect = held && voiceExpectation({ sessionId: held.conversationId });
    if (!expect) return verdict;
    const found = await lookupSubmission({ read: lookup, epoch }, verdict.id, expect);
    if ((await owner())?.ownerId !== who.ownerId) throw new Error(trialRefusals.account);
    if (found.state !== "stored" || !trial.settleStored(verdict.id, who.ownerId, held.conversationId)) return verdict;
    return { id: verdict.id, status: "saved", messageId: found.messageId, outcome: found.outcome, ...(found.dispatch ? { dispatch: found.dispatch } : {}) };
  }
  /**
   * A saved press whose answer the host could not confirm (`reply.unavailable{ambiguous}`) is asked for by its own submission id with the same exact lookup, held against
   * its ORIGINAL Voice conversation and its own message id as the root (`sourceTurnId`). Only a stored root press that names `answerMessageId` in that conversation locates
   * its answer; a differing root or conversation, no answer, a conflict and a changed account leave the notice standing. Located is storage and nothing more: never that
   * the work ran, was heard or succeeded. The page gets the ids and nothing else, and then finds the row in the original History.
   */
  async function located(who) {
    const answers = [];
    if (!lookup || !epoch) return answers;
    for (const messageId of transport.unsureIds(who.ownerId)) {
      const held = transport.unsureFor(messageId, who.ownerId);
      const expect = held && voiceExpectation({ sessionId: held.conversationId, root: messageId });
      if (!expect) continue;
      const found = await lookupSubmission({ read: lookup, epoch }, held.submissionId, expect);
      if ((await owner())?.ownerId !== who.ownerId) throw new Error(trialRefusals.account);
      if (found.state !== "stored" || found.outcome !== "answer_located" || !found.root || found.messageId !== messageId || found.sessionId !== held.conversationId) continue;
      if (transport.answered(messageId, who.ownerId)) answers.push({ messageId, answerMessageId: found.answerMessageId, sessionId: found.sessionId });
    }
    return answers;
  }
  handle("settle", async () => {
    const who = await account();
    const answers = await located(who);
    const result = (status, verdicts) => ({ status, verdicts, ...(answers.length > 0 ? { answers } : {}) });
    if (!history) return result("unavailable", []);
    const mine = transport.doubtIds(who.ownerId);
    if (mine.length === 0) return result("read", []);
    let read;
    try { read = await history(); } catch { throw new Error(trialRefusals.history); }
    const messages = historyMessages(read?.messages);
    if (!messages) throw new Error(trialRefusals.history);
    if ((await owner())?.ownerId !== who.ownerId) throw new Error(trialRefusals.account);
    const verdicts = [];
    for (const verdict of trial.settleFromHistory({ owner: who.ownerId, messages }).filter(each => mine.includes(each.id))) verdicts.push(await looked(who, verdict));
    return result("read", verdicts);
  });
  handle("forget", async id => {
    if (!validClientMessageId(id)) throw new Error(trialRefusals.control);
    const who = await account();
    return { forgotten: trial.forget(id, who.ownerId) };
  });

  return {
    selectMail: value => transport.selectMail(value),
    mode: () => trial.mode(),
    /** The call ends and the device stops; what is in doubt stays (a sleep, a lock or a lost window is not a sign-out). */
    end: () => { void trial.stop().catch(() => undefined); },
    /** The browser panel's share changed: a share the open call holds and the panel no longer does is taken back (local stop first, then the host). Never throws and never waits for the host. */
    shareChanged: () => { void trial.shareChanged().catch(() => undefined); },
    /** Dan's app says where he is may have changed: an open call is told. Never throws and never waits for the host. */
    contextChanged: () => { void trial.contextChanged(); },
    /** Sign-out: the call ends, nothing is armed, and no doubt survives for the next account. */
    reset() {
      trial.reset();
      transport.reset();
      for (const held of waiting.values()) { held.cancel(); held.reject(new Error(trialRefusals.peer)); }
      waiting.clear();
      pinned = media = pressed = undefined;
    },
  };
}
