"use strict";
// The decisions of the Windows Live device that need no browser API, kept apart from the harness so that the SAME code runs in the hidden page
// (peer-page.js, as a classic script before it) and in a plain Node test (live-handoff-windows.fixture.ts loads this file in a vm). It is the
// adapter side of the pinned handshake fixture (fc93067a5 live-handshake.fixture.json, hostInputs) and is never part of the app. Everything the
// loopback harness needs only to run offline lives in peer-page.js, not here.
//
// PROPOSED platform defaults, all of them assumptions the fixture lists and does not prove (P1, P2, P3):
//   - RTCConfiguration: the platform default. No iceServers, no credential and no transport policy come from the server or from this file.
//   - Non-trickle: the device waits for its own candidates and posts its offer once.
//   - Exactly one `oai-events` data channel, which carries Foundry-to-device events only. The device sends nothing on it.
//   - audio sendrecv (one section); video sendonly (at most one section, only when the grant allows a share): Foundry sends no video.
// Identity: `ready` of a connect and of every resume carries jarvisSessionId, grantId and epoch. The device takes its identity from that and from
// nothing else, so a hangup or a stop can be built before one stamped frame has arrived. Controls go to the authenticated Jarvis host, never on
// the data channel and never to Foundry; typed text never passes through here.
(function define(root) {
  const EVENTS_CHANNEL = "oai-events";
  const PLATFORM_RTC_CONFIG = Object.freeze({});
  const RETAINED_TYPES = new Set(["jarvis.live.work.finished"]);
  const EFFECT_TYPE = "jarvis.live.work.effect";
  const STOPPED = "device_stopped";
  const NOT_STOPPED = "device_not_stopped";
  const named = value => typeof value === "string" && value.length > 0 && value.length <= 200;
  // The work the server told this device about is kept under its epoch, its call id AND its executor: a frame with no delegation id is a typed lookup (shared/live-wire.mjs
  // `executorOf`), and a lookup may share an epoch and call id with provider work, which keeps the unprefixed key (so the page's own `work` map is read as before).
  const slot = item => (item.delegationId === undefined ? `lookup:${item.epoch}:${item.callId}` : `${item.epoch}:${item.callId}`);

  const rtcConfig = (harness = {}) => ({ ...PLATFORM_RTC_CONFIG, ...harness });

  const offerPlan = video => Object.freeze({
    trickle: false,
    audio: "sendrecv",
    video: video ? "sendonly" : null,
    channels: Object.freeze([EVENTS_CHANNEL]),
  });

  // What a device may hold of a call: the three ids of `ready`. `requireGrant` is true at every revision whose connect result carries the grant
  // (fc93067a5 and later); only an older pin, which has no `ready.grantId`, is bound without one.
  function identityFromReady(ready, { requireGrant = false } = {}) {
    const { jarvisSessionId, grantId, epoch } = ready ?? {};
    if (typeof jarvisSessionId !== "string" || jarvisSessionId === "") throw new Error("ready carries no jarvisSessionId");
    if (!Number.isInteger(epoch)) throw new Error("ready carries no epoch");
    if (requireGrant && (typeof grantId !== "string" || grantId === "")) throw new Error("ready carries no grantId");
    return { jarvisSessionId, ...(grantId ? { grantId } : {}), epoch };
  }

  // One call as the device sees it. `log` and `work` belong to the caller (the page reports them): the work the server told this device about is
  // keyed by epoch and call id, and outlives one call's epoch, which is how a later frame about a kept lookup is known to be genuine.
  class LiveCall {
    constructor({ log, work }) {
      this.log = log;
      this.work = work;
      this.session = undefined;
      this.requests = 0;
    }

    bind(ready, options) {
      this.session = identityFromReady(ready, options);
      return this.session;
    }

    release() { this.session = undefined; }

    // A control carries the identity of `ready` and a request id: the device's own, unless the caller names one. A caller may name another identity
    // with `as` (an older grant, epoch or session), which is how a frame built under a binding that has since been replaced is reproduced.
    stamp(frame, as = {}) {
      if (!this.session) throw new Error("No session yet");
      return { ...frame, ...this.session, ...(frame.grantId ? { grantId: frame.grantId } : {}), ...as, requestId: frame.requestId ?? `r${++this.requests}` };
    }

    // The final control, addressed from `ready` alone. The pinned fixture's hangup carries no request id.
    hangup(as = {}) {
      if (!this.session) throw new Error("No session yet");
      return { type: "jarvis.live.hangup", ...this.session, ...as };
    }

    // A frame is this call's when it names this session, this grant (once the device knows it) and this epoch. The one exception: the final word about
    // work the server itself listed as kept from an earlier epoch, which the broker stamps with the epoch the work started in. Nothing else of an older
    // epoch counts, and kept work is only ever known by the epoch and call id it was made under.
    retained(frame) {
      return RETAINED_TYPES.has(frame.type) && frame.epoch < this.session.epoch && this.work.get(slot(frame))?.retained === true;
    }

    // The verdict on a device effect, against the motion this device was told started (the same rule as createMotionLedger in shared/live-wire.mjs, which main
    // applies; this file is a classic script and cannot import it, and the offline fixture holds the two to one case table). The record is bound to the ORIGINAL
    // epoch, call id and delegation id of the start. Only an effect concludes it: a finish, a cancel, a timeout, a lost transport say nothing about the
    // device. `device_stopped` needs a receipt id, is accepted once, and a receipt id proves one stop. A lookup (no delegation id) is never device motion, even
    // when it shares an epoch and call id with a provider call that is.
    motion(frame) {
      if (frame.delegationId === undefined) return "unknown";
      const known = this.work.get(slot(frame));
      if (!known || known.started !== true) return "unknown";
      if (known.delegationId !== frame.delegationId) return "mismatch";
      if (frame.effect !== STOPPED && frame.effect !== NOT_STOPPED) return "other";
      if (known.stopped !== undefined || known.effect === NOT_STOPPED) return "duplicate";
      if (frame.effect === NOT_STOPPED) return "not_stopped";
      if (!named(frame.receiptId)) return "unreceipted";
      for (const other of this.work.values()) if (other.stopped === frame.receiptId) return "duplicate";
      return "stopped";
    }

    accept(frame) {
      const session = this.session;
      const ours = !!session && frame.jarvisSessionId === session.jarvisSessionId && (!session.grantId || frame.grantId === session.grantId);
      if (ours && frame.type === EFFECT_TYPE) {
        const verdict = this.motion(frame);
        if (["unknown", "mismatch", "duplicate", "unreceipted"].includes(verdict)) {
          this.log.staleFramesDropped.push({ type: frame.type, epoch: frame.epoch, why: verdict });
          return { accepted: false, retained: false };
        }
        const kept = frame.epoch !== session.epoch && this.work.get(slot(frame))?.retained === true;
        this.log.received.push(frame.type);
        if (kept) this.log.retainedAccepted.push({ type: frame.type, epoch: frame.epoch, callId: frame.callId });
        return { accepted: true, retained: kept };
      }
      const retained = ours && frame.epoch !== session.epoch && this.retained(frame);
      if (!ours || (frame.epoch !== session.epoch && !retained)) {
        this.log.staleFramesDropped.push({ type: frame.type, epoch: frame.epoch });
        return { accepted: false, retained: false };
      }
      this.log.received.push(frame.type);
      if (retained) this.log.retainedAccepted.push({ type: frame.type, epoch: frame.epoch, callId: frame.callId });
      return { accepted: true, retained };
    }

    // The work the server reports, kept for the rest of the device's life.
    note(frame) {
      const key = slot(frame);
      // A start is recorded once: a second start for the same epoch and call never rebinds the delegation (the ledger of shared/live-wire.mjs does the same).
      if (frame.type === "jarvis.live.work.started" && this.work.get(key)?.started !== true) this.work.set(key, { ...this.work.get(key), delegationId: frame.delegationId, tool: frame.tool, state: "running", started: true });
      if (frame.type === "jarvis.live.work.finished") this.work.set(key, { ...this.work.get(key), delegationId: this.work.get(key)?.delegationId ?? frame.delegationId, state: frame.outcome });
      if (frame.type === EFFECT_TYPE) {
        // Only an effect that was accepted changes the record; `other` is kept only while nothing has concluded it.
        const verdict = this.motion(frame);
        const prior = this.work.get(key);
        if (verdict === "stopped") this.work.set(key, { ...prior, effect: STOPPED, stopped: frame.receiptId });
        else if (verdict === "not_stopped") this.work.set(key, { ...prior, effect: NOT_STOPPED });
        else if (verdict === "other" && prior.stopped === undefined && prior.effect !== NOT_STOPPED) this.work.set(key, { ...prior, effect: frame.effect });
      }
      if (frame.type === "jarvis.live.session.resumed") {
        for (const kept of frame.retained ?? []) {
          const at = slot(kept);
          const prior = this.work.get(at);
          this.work.set(at, { delegationId: prior?.started === true ? prior.delegationId : kept.delegationId, tool: kept.tool, state: kept.state, retained: true, started: true, ...(prior?.effect ? { effect: prior.effect } : {}), ...(prior?.stopped !== undefined ? { stopped: prior.stopped } : {}) });
        }
      }
    }
  }

  root.LiveDevice = Object.freeze({ EVENTS_CHANNEL, PLATFORM_RTC_CONFIG, rtcConfig, offerPlan, identityFromReady, LiveCall });
})(globalThis);
