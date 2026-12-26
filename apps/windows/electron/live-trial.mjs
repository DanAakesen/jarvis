// The injected trial of Live in front of Windows Voice. It is composed, never installed: only the injected entry (live-trial-main.mjs, handed to
// owner-service.mjs by main.mjs in every package) builds it, and a start is Realtime unless
// Dan armed ONE Live call (his Voice model choice, read fresh by the press); that arm is spent by the next start and is never kept or read from a setting.
// One End ends whichever call is running, including a Live call that is still being set up.
//
// Main owns the Live transport (live-transport.mjs: token, grant, epoch). The renderer owns the media, so the peer is a PORT here:
//   { createOffer({shares, reserveVideo?}): Promise<string | {sdp, share?, reserveVideo?}>, applyAnswer(sdp: string, {video}): Promise<void>, close(): void }
// `createOffer` returns the one non-trickle offer (a bare SDP for a peer with no video; `{sdp, share}` when it holds the video Dan explicitly shares, declared as `share`, only one of the entry's `shares`; `reserveVideo: true` when it keeps a
// video section with no capture so Dan can choose camera or screen mid-call, asked only of a host whose entry advertised `reserveVideo`), `applyAnswer` takes the
// host's answer and whether it negotiated the video, and `close` stops microphone, picture and Jarvis at once; the renderer peer keeps its silent connection for two more seconds, so the hangup main sends next goes out while it is still up. The tests use a fake
// peer with fake SDP; the real one is the renderer's RTCPeerConnection (scripts/live-webrtc/live-device-adapter.js), reached through the trial entry's peer
// request (live-trial-main.mjs, live-trial-preload.cjs). That renderer side is shared/live-voice.mjs, reached by src/chat/useLiveTrialVoice.ts only when `window.jarvisLive`
// exists (every package); it is exercised offline with a fake RTCPeerConnection and has not run in Chromium.
//
// A provider switch is End, then the other start. What survives it is Dan's: the typed draft lives with the composer, and a message whose outcome is unknown
// stays unknown. It is sent again only on the provider that has it in doubt; the other provider refuses it, because a second send there could save it twice.
// Realtime repeats it only on that connection; Live also after a reconnect or in a later call, exactly as first sent (each transport enforces that). It is NOT
// one conversation: a Live call opens its own conversation on the host.
//
// The Windows context is a second port: `windows: { shared(), resolve(), follow?(), revoke(tabId, grant), holds(tabId, grant) }`. `shared()` says, synchronously and
// before anything else, which tab the press shared (`{ tabId, title }`), or nothing. With no share the offer names only where Dan is (`windowsOrigin`, never a grant), and only to a host that advertised
// `windowsContext`: it is what lets Live move the app, as Realtime does, and it gives no control of a page. An origin that cannot be resolved is left out, and one the host denies is offered once more
// without it, so it never costs Dan the call; the started result then says `windows: "unavailable"`, because Live cannot move the app in this call and Dan is told. A share is named only when this call's entry frame advertised `windowsContext: true` (b871710ab) AND `windowsUnshare: true` (d6ba0e83d, a share Dan can
// take back; shared/live-wire.mjs `validEntry`, the host's own signals). Nothing else grants a tab: a video share, `screen` included, is Dan's picture and gives Jarvis no control of the browser, so a host that did not advertise both gets the ordinary call
// with exactly the offer it knew before (a `screen` video is still declared, with no origin and no grant), and the result says `sharing: "unavailable"` so Dan is told that Live
// cannot use the tab. The first context is resolved once, from the capture of the press (never from the current focus), after the entry and the peer's offer and before the offer;
// a share's context is never recomputed, retried or dropped to make a call start: one that cannot be resolved (the share ended, or no grant), or one the host denies, is an honest refusal
// (`windows_context_unavailable`) and Dan presses Live again for a new one. The grant it holds (the browser tab Dan shared) is released once on every way out of the call, which also mints a fresh
// one for the tab that stays shared, so no call, and no later one, reuses another's grant. `sharing: "taken"` on a started call says only that the host accepted the offer that named it.
//
// During a call that began with an origin, `contextChanged()` (owner-service, on each workspace snapshot) reads where Dan is now through `windows.follow()` and the transport tells a host that takes updates
// (`windowsContextUpdates`). Only the place moves: no grant is sent again, and a tab he shared stays the only tab the call may act on. A typed message with a view, or one sent again in a later call,
// goes only while the host holds the place `windows.place()` named at Send, so the frame and the active window never belong to different pages.
//
// Dan can take the tab back and keep the call: the browser panel's own stop (or closing the tab) is reported by owner-service as `shareChanged()`, and a tab whose grant the panel no longer holds (`windows.holds`,
// which is also false for a share that was ended and started again: a share is one call's) is unshared. The local stop comes first and is immediate: the held grant is dropped and released in the same
// turn, before anything is written, and this call never names a grant again. Only then is the host told (`transport.unshare()`, which waits for its word and ends the call visibly when it cannot get it).
// A tab is never shared during a call: re-sharing a tab is a new call. Dan's video is the renderer's (shared/live-voice.mjs) and is a separate grant from the tab: it stops the actual capture track first and only then tells the host
// (`jarvis.live.share`), may resume it in the same epoch, and after the host withdrew consent needs a new call, because this client has no reconnect and a fresh offer is a new Live start. Taking the tab back does not end the video and ending the
// video does not take the tab back: the host does neither for the other (it stops no work either), so each is stopped by its own control. A host that advertised `reserveVideo` (backend `0bd7fdf63`, main `515948461`) is offered a video section with nothing captured, and
// the started result names the sources Dan may then choose mid-call (`reserved`) only when the host negotiated the video; a call that reserved nothing, or whose answer took no video, is the ordinary audio call and offers no video control.
//
// A call about a Home message (backend `a3931ce29`, main `87c538ea4`): `start(briefing)` takes the `{id, revision}` Dan opened it from, and only a Live start uses it. It goes with the FIRST offer and only when this call's entry advertised `homeBriefingVersion: 1`; a host that did not
// is refused here (`briefing_capability`) before any offer is made. A card that is gone or replaced (`denied` `stale_briefing`) or that Home cannot check (`denied` `briefing_unavailable`) refuses the call with nothing started: it is never offered again without the message, never
// replaced by a plain Live call and never by Realtime, so what Dan hears is exactly what he is told. A call with no briefing is the call it always was.
import { lateReceiptType, refusals } from "../shared/voice-text-wire.mjs";

const windowsContextRefusal = "windows_context_unavailable";
const briefingCapabilityRefusal = "briefing_capability";

/** The peer's offer: the SDP string a peer without video returns, or `{sdp, share?, reserveVideo?}` from one that holds Dan's explicit camera or screen, or keeps a video section for his later choice. Anything else is no offer. */
const offerOf = made => {
  if (typeof made === "string") return { sdp: made };
  if (!made || typeof made !== "object" || typeof made.sdp !== "string" || (made.share !== undefined && made.share !== "camera" && made.share !== "screen") || (made.reserveVideo !== undefined && made.reserveVideo !== true)) return undefined;
  return { sdp: made.sdp, ...(made.share === undefined ? {} : { share: made.share }), ...(made.reserveVideo === true ? { reserveVideo: true } : {}) };
};

export function createLiveTrial({ transport, peer, realtime, windows, onEnded = () => {} }) {
  let armed = false;
  let mode = "idle";
  let starting;
  let ending = false;
  let peerOpen = false;
  // The tab and grant this call holds, if Dan shared a tab: released exactly once.
  let held;
  // Dan took the tab back during this call: no grant is named again, and the call does not say it took one.
  let unshared = false;
  // Whether the call began with an origin (the host has nothing to move without one), which call this is, and the updates in order.
  let placed = false;
  let calls = 0;
  let moving = Promise.resolve();
  // id -> the provider that has this message in doubt.
  const suspect = new Map();

  const release = () => {
    const grant = held;
    held = undefined;
    if (grant) try { windows.revoke(grant.tabId, grant.grant); } catch { /* the share is gone already */ }
  };
  /** Every way out of a call stops the device and releases what the call held, so the two go together. */
  const closePeer = () => {
    release();
    if (!peerOpen) return;
    peerOpen = false;
    try { peer.close(); } catch { /* the device is gone already */ }
  };

  /** Dan took his tab back: the local access stops in this turn, then the host is told and its word awaited. A failure ends the call (the transport has already ended it and `live.ended` below does the usual teardown). */
  async function unshare() {
    unshared = true;
    release();
    return transport.unshare().catch(() => ({ status: "failed" }));
  }
  /** Whether the panel still shares this tab under this very grant. A port that cannot say, or one that throws, says no: the safe direction is a share that is over. */
  const holds = share => { try { return windows?.holds?.(share.tabId, share.grant) === true; } catch { return false; } };
  /** The panel says a share changed: if the tab this call holds is no longer the one the panel shares under that grant, Dan stopped it. */
  function shareChanged() {
    const share = held;
    if (!share || unshared || holds(share)) return Promise.resolve({ status: "none" });
    return unshare();
  }

  /** Dan's app says where he is may have changed: the open call is told, one update at a time and each reading where he is then. */
  function contextChanged() {
    const call = calls;
    const open = () => call === calls && mode === "live";
    if (!open() || !placed || typeof windows?.follow !== "function") return moving;
    moving = moving.then(async () => {
      if (!open()) return;
      const origin = await windows.follow();
      if (origin && open()) transport.move(origin);
    }).catch(() => undefined);
    return moving;
  }

  transport.subscribe(event => {
    if (event.type === lateReceiptType) { suspect.delete(event.clientMessageId); return; }
    // The call ended by itself (the host, a lost socket, a revoked session): the device stops and the controls are idle again without an End press.
    if (event.type === "live.ended" && mode === "live") { mode = "idle"; closePeer(); onEnded(event.reason); }
  });
  realtime.subscribe?.(event => { if (event.type === lateReceiptType) suspect.delete(event.clientMessageId); });

  async function leave(result) {
    closePeer();
    await transport.end().catch(() => undefined);
    mode = "idle";
    return result;
  }

  async function begin(briefing) {
    unshared = false;
    placed = false;
    ++calls;
    // The tab this press shared, read before any await: the one share this call may name, never the current focus.
    const shared = windows?.shared?.();
    let entry;
    try { entry = await transport.start(); } catch (error) { mode = "idle"; return { status: "refused", reason: "entry_failed", message: error?.message }; }
    if (entry.status !== "entry") { mode = "idle"; return { status: "refused", reason: entry.reason }; }
    if (ending) return leave({ status: "ended", mode: "starting" });
    // A call about a Home message needs a host that says it can read Home. One that does not is an honest refusal before any offer: the ref is never sent to a host that did not advertise it, and nothing starts in its place.
    if (briefing && entry.homeBriefingVersion !== 1) return leave({ status: "refused", reason: briefingCapabilityRefusal });

    let offered;
    try { peerOpen = true; offered = offerOf(await peer.createOffer({ shares: entry.shares ?? [], ...(entry.reserveVideo === true ? { reserveVideo: true } : {}) })); } catch { return leave({ status: "refused", reason: "offer_failed" }); }
    // The share the peer declares must be one this host takes, and the peer may declare it only with video it really holds; it may reserve only on a host that advertised the reservation: anything else is the device's mistake and no offer is sent.
    if (!offered || (offered.share !== undefined && !entry.shares?.includes(offered.share)) || (offered.reserveVideo === true && entry.reserveVideo !== true)) return leave({ status: "refused", reason: "offer_failed" });
    const { sdp, share, reserveVideo } = offered;
    if (ending) return leave({ status: "ended", mode: "starting" });

    let context;
    // The host takes an origin and this call starts without one, so Live cannot move the app: Dan is told.
    let unplaced = false;
    // "unavailable": Dan shared a tab and this host cannot take it (it advertised no `windowsContext`), cannot let him take it back (no `windowsUnshare`, whatever video is declared), or this port cannot tell
    // when the panel stops it. The call is the ordinary one and Dan is told.
    const takesTab = entry.windowsContext === true && entry.windowsUnshare === true && typeof windows?.holds === "function";
    let sharing = shared && !takesTab ? "unavailable" : undefined;
    if (shared && !sharing) {
      let named;
      try { named = await windows.resolve(); } catch { named = undefined; }
      if (named?.grant && named.origin?.tabId) held = { tabId: named.origin.tabId, grant: named.grant };
      if (ending) return leave({ status: "ended", mode: "starting" });
      // The shared tab and its grant together, or nothing: a share that ended, moved or lost its grant (Dan may have stopped it while it was being resolved) is refused, never sent without the grant.
      if (named?.grant && named.origin?.surface === "browser" && named.origin.tabId === shared.tabId && holds(held)) context = { windowsOrigin: named.origin, windowsTabGrant: named.grant };
      if (!context) return leave({ status: "refused", reason: windowsContextRefusal });
    } else if (!shared && entry.windowsContext === true) {
      let named;
      try { named = await windows?.resolve?.(); } catch { unplaced = true; }
      if (ending) return leave({ status: "ended", mode: "starting" });
      if (named?.origin && !named.grant) context = { windowsOrigin: named.origin };
    }

    let answer;
    try {
      answer = await transport.offer(sdp, context, share, reserveVideo, briefing);
      // Only an origin with no share is dropped after a denial: a denied share stays refused.
      if (context && !context.windowsTabGrant && answer.status === "denied" && answer.reason === windowsContextRefusal && !ending) {
        context = undefined;
        unplaced = true;
        answer = await transport.offer(sdp, context, share, reserveVideo, briefing);
      }
    } catch { return leave({ status: "refused", reason: "offer_refused" }); }
    if (answer.status === "ready") {
      if (ending) return leave({ status: "ended", mode: "starting" });
      // A host that did not negotiate the video gets none: the peer drops it before the answer is applied, so no track is left sending to a call that does not take it.
      try { await peer.applyAnswer(answer.sdpAnswer, { video: answer.video }); } catch {
        closePeer();
        await transport.hangup().catch(() => undefined);
        mode = "idle";
        return { status: "refused", reason: "answer_failed" };
      }
      if (ending) return leave({ status: "ended", mode: "starting" });
      mode = "live";
      placed = context !== undefined;
      // Dan may have moved while the call was being set up.
      contextChanged();
      return { status: "started", mode: "live", video: answer.video, ...(share ? { share } : {}), ...(reserveVideo && answer.video === true ? { reserved: [...entry.shares] } : {}), ...(context?.windowsTabGrant && !unshared ? { sharing: "taken" } : sharing ? { sharing } : {}), ...(unplaced ? { windows: "unavailable" } : {}) };
    }
    closePeer();
    if (answer.status === "denied") return leave({ status: "refused", reason: answer.reason });
    if (answer.status === "fallback") {
      // No Live exists for this call. Dan pressed Live, so nothing else starts: Realtime stays as it was and he presses Voice himself.
      mode = "idle";
      if (ending) return { status: "ended", mode: "starting" };
      return { status: "refused", reason: answer.reason, unavailable: true };
    }
    mode = "idle";
    return { status: "ended", reason: answer.reason };
  }

  async function stop() {
    if (mode === "starting") {
      ending = true;
      // The device stops now; the host is told End without any stamped frame, so this works before the entry, the offer and `ready`.
      closePeer();
      const closed = transport.end();
      await Promise.all([closed, starting]);
      return { status: "ended", mode: "starting" };
    }
    if (mode === "realtime") { mode = "idle"; await realtime.stop(); return { status: "ended", mode: "realtime" }; }
    if (mode === "live") {
      mode = "idle";
      closePeer();
      const hangup = await transport.hangup().catch(() => ({ status: "failed" }));
      onEnded("end");
      return { status: "ended", mode: "live", hangup };
    }
    return { status: "idle" };
  }

  async function sendText(id, text, view, expectedMail) {
    const provider = mode === "live" ? transport : mode === "realtime" ? realtime : undefined;
    if (!provider) throw new Error(refusals.idle);
    if (suspect.has(id) && suspect.get(id) !== provider) throw new Error(refusals.unknown);
    // A call that told the host where Dan is also checks that it still holds the place he pressed Send in.
    const place = provider === transport && placed && typeof windows?.place === "function" ? { at: () => windows.place(), settled: contextChanged } : undefined;
    if (expectedMail !== undefined && provider !== transport) throw new Error(refusals.mail);
    const result = await provider.sendText(id, text, view, ...(expectedMail !== undefined ? [place, expectedMail] : place ? [place] : []));
    if (result?.status === "unconfirmed") suspect.set(id, provider);
    else suspect.delete(id);
    return result;
  }

  return {
    /** One explicit Live trial for the NEXT start only. Off by default and never persisted. */
    arm: () => { armed = true; },
    disarm: () => { armed = false; },
    armed: () => armed,
    mode: () => mode,
    async start(briefing) {
      if (mode !== "idle") return { status: "busy", mode };
      const wantLive = armed;
      armed = false;
      if (!wantLive) { mode = "realtime"; await realtime.start(); return { status: "started", mode: "realtime" }; }
      mode = "starting";
      ending = false;
      starting = begin(briefing).finally(() => { if (mode === "starting") mode = "idle"; });
      return starting;
    },
    stop,
    sendText,
    /** End, then the other provider's start. The typed draft and every message in doubt stay as they are. */
    async switchTo(target) {
      const ended = await stop();
      if (target === "live") armed = true;
      return { ended, started: await this.start() };
    },
    /**
     * History proved the message saved, or Dan said it is not there: it is no longer in doubt anywhere. Given an owner, only that account's Live doubt is
     * forgotten; another account's id is left alone.
     */
    forget: (id, ownerId) => {
      if (!transport.forget(id, ownerId) && ownerId !== undefined) return false;
      suspect.delete(id);
      return true;
    },
    /**
     * One History page read as the owner. Only a Live message in doubt can be settled here, and only by the whole storage binding (shared/live-wire.mjs
     * `historyVerdict`): the same words, another conversation, kind, owner or id, or an ambiguous page leave it in doubt. Settled means stored, nothing more.
     */
    settleFromHistory(page) {
      const verdicts = transport.settleFromHistory(page);
      for (const { id, status } of verdicts) if (status === "saved" && suspect.get(id) === transport) suspect.delete(id);
      return verdicts;
    },
    doubtIds: () => [...suspect.keys()],
    /** One exact lookup found the Live press stored: it is no longer in doubt anywhere. Stored, nothing more. */
    settleStored(id, ownerId, conversationId) {
      if (suspect.get(id) !== transport || !transport.settleStored(id, ownerId, conversationId)) return false;
      suspect.delete(id);
      return true;
    },
    /** Sign-out or a new account: nothing armed and no doubt survives. The call itself is ended by the transport's own reset. */
    reset: () => { armed = false; suspect.clear(); },
    /** The browser panel says a share changed (the tab's Share was turned off, or the tab closed): the shared tab Live holds is taken back if the panel no longer holds it. */
    shareChanged,
    contextChanged,
  };
}
