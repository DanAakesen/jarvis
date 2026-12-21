// The injected trial of Live in front of Windows Voice. It is composed, never installed: only an explicit, injected trial entry (live-trial-main.mjs, handed to
// owner-service.mjs by main.mjs in a private preview package built with --live-preview, or an unpackaged run that sets JARVIS_WINDOWS_LIVE_TRIAL=1) builds it, and Realtime stays the default. A start is Realtime unless
// Dan armed ONE Live call; that arm is spent by the next start and is never kept or read from a setting.
// One End ends whichever call is running, including a Live call that is still being set up.
//
// Main owns the Live transport (live-transport.mjs: token, grant, epoch). The renderer owns the media, so the peer is a PORT here:
//   { createOffer(): Promise<string>, applyAnswer(sdp: string): Promise<void>, close(): void }
// `createOffer` returns the one non-trickle offer, `applyAnswer` takes the host's answer, and `close` stops the device at once. The tests use a fake
// peer with fake SDP; the real one is the renderer's RTCPeerConnection (scripts/live-webrtc/live-device-adapter.js), reached through the trial entry's peer
// request (live-trial-main.mjs, live-trial-preload.cjs). That renderer side is shared/live-voice.mjs, reached by src/chat/useLiveTrialVoice.ts only when `window.jarvisLive`
// exists (the private preview package or the unpackaged opt-in trial); it is exercised offline with a fake RTCPeerConnection and has not run in Chromium.
//
// A provider switch is End, then the other start. What survives it is Dan's: the typed draft lives with the composer, and a message whose outcome is unknown
// stays unknown. It is sent again only on the provider that has it in doubt, and only on that connection (each transport enforces that); the other provider
// refuses it, because a second send there could save it twice. It is NOT one conversation: a Live call opens its own conversation on the host.
import { lateReceiptType, refusals } from "../shared/voice-text-wire.mjs";

export function createLiveTrial({ transport, peer, realtime, onEnded = () => {} }) {
  let armed = false;
  let mode = "idle";
  let starting;
  let ending = false;
  let peerOpen = false;
  // id -> the provider that has this message in doubt.
  const suspect = new Map();

  const closePeer = () => {
    if (!peerOpen) return;
    peerOpen = false;
    try { peer.close(); } catch { /* the device is gone already */ }
  };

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

  async function begin() {
    let entry;
    try { entry = await transport.start(); } catch (error) { mode = "idle"; return { status: "refused", reason: "entry_failed", message: error?.message }; }
    if (entry.status !== "entry") { mode = "idle"; return { status: "refused", reason: entry.reason }; }
    if (ending) return leave({ status: "ended", mode: "starting" });

    let sdp;
    try { peerOpen = true; sdp = await peer.createOffer(); } catch { return leave({ status: "refused", reason: "offer_failed" }); }
    if (ending) return leave({ status: "ended", mode: "starting" });

    let answer;
    try { answer = await transport.offer(sdp); } catch { return leave({ status: "refused", reason: "offer_refused" }); }
    if (answer.status === "ready") {
      if (ending) return leave({ status: "ended", mode: "starting" });
      try { await peer.applyAnswer(answer.sdpAnswer); } catch {
        closePeer();
        await transport.hangup().catch(() => undefined);
        mode = "idle";
        return { status: "refused", reason: "answer_failed" };
      }
      if (ending) return leave({ status: "ended", mode: "starting" });
      mode = "live";
      return { status: "started", mode: "live", video: answer.video };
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

  async function sendText(id, text) {
    const provider = mode === "live" ? transport : mode === "realtime" ? realtime : undefined;
    if (!provider) throw new Error(refusals.idle);
    if (suspect.has(id) && suspect.get(id) !== provider) throw new Error(refusals.unknown);
    const result = await provider.sendText(id, text);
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
    async start() {
      if (mode !== "idle") return { status: "busy", mode };
      const wantLive = armed;
      armed = false;
      if (!wantLive) { mode = "realtime"; await realtime.start(); return { status: "started", mode: "realtime" }; }
      mode = "starting";
      ending = false;
      starting = begin().finally(() => { if (mode === "starting") mode = "idle"; });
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
  };
}
