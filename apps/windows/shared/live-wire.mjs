// The wire of the optional Live entry (`/voice/live`) as the Windows client speaks it, in this one module so a contract change lands here and
// nowhere else. Pin: backend 56fb60c66 (the host `live-entry.ts` with the typed press storage of b39e68d24 and the device's stopped-motion
// receipt of 0be5e8d7c), the broker of 7ff62c2f3 on d7609e19f on 7ad4ddd9c on 02325b73a (the typed lookup `typed_<messageId>`, retained across an epoch, stopped by a
// grant-wide `all_work`, and ended by `failed` when its executor failed), the reference client rules of c74e7717c `live-entry-client.testkit.ts` (blob 71939adc) and a04ce632a
// `live-typed-client.testkit.ts` (blob a15e016c, the History binding of a press), the broker handshake of fc93067a5 (`ready` carries
// jarvisSessionId, grantId and epoch; the hangup `requestId` is optional). Typed frames are voice-text-wire.mjs's and travel on this same socket
// unchanged and unstamped.
//
// Work has one of two executors, and the EXECUTOR is what the frame says, never what its call id looks like: a frame with a `delegationId` is provider work (any
// call id, even one that starts with `typed_`), and a frame with NONE is a lookup Dan typed, whose call id must then be `typed_<messageId>` (the broker's W14). A
// lookup with another call id, or a `delegationId` that is null or empty, is malformed and is never repaired or completed with an invented id. The same call id and
// epoch can name one provider call and one lookup, so an identity is the epoch, the call id AND the executor: it is that for `work.started`, `work.finished`,
// `work.effect`, each `session.resumed.retained[]` item and each `receipt.calls[]` entry of a control result (two lines for one epoch and call id are valid only when
// the executors differ). `failed` is a lookup outcome only: a provider call that fails is still `answered` on the wire, so a provider `failed` is malformed.
//
// Nothing here is a provider command. A client frame is one of: `jarvis.live.offer {sdp}` (and `share`, the one video source Dan explicitly shares, only when the entry advertised it in `shares` and the SDP has an active video section;
// and, only when the entry frame advertised `windowsContext: true` (b871710ab) and `windowsUnshare: true` (d6ba0e83d), whatever `share` says, and Dan shared a tab, the Windows `windowsOrigin` and `windowsTabGrant`: `offerContext`),
// `jarvis.live.windows.unshare {requestId?}` (Dan stopped sharing: it names no grant, session or epoch, `unshareFrame`),
// `jarvis.live.windows.context {revision, windowsOrigin}` (Dan moved to another surface or tab: the origin only, `windowsContextFrame`),
// `jarvis.live.end`, a stamped control
// (`stop`, `share`, `hangup`: the grant, session and epoch of the latest `ready`) or a typed frame. Every decoder returns a fresh object holding only
// the fields it knows, or null; nothing is repaired. The renderer never sees a grant or an epoch: `publicEvent` is the one way a frame leaves main.
//
// The Home message Dan opened a call from (backend `a3931ce29`, merged as `87c538ea4`): `jarvis.live.entry` carries `homeBriefingVersion: 1` only when the host can read Home, and only then may the FIRST offer of a call carry
// `homeBriefingRef {id, revision}` (`offerFrame`). The host answers an offer naming a card that is gone or replaced `denied` `stale_briefing`, and one it cannot check `denied` `briefing_unavailable`, before anything is
// created; the entry stays open and nothing starts by itself. After `ready` the host tells the device once per outcome, in `jarvis.voice.home_briefing {status}` (`validBriefingNotice`), whether the first ask met the card (`bound`), a card that
// changed (`stale`) or one Home could not answer for (`unavailable`): the ask is then withheld and the call stays open. The card's text never travels to this client.
import { validRef, validVoiceStatus } from "./home-briefing-wire.mjs";

export const liveRoute = "/voice/live";
export const liveMaxSdpChars = 65536;
export const liveScope = "windows";

export const liveTypes = Object.freeze({
  entry: "jarvis.live.entry",
  offer: "jarvis.live.offer",
  ready: "jarvis.live.ready",
  refused: "jarvis.live.refused",
  end: "jarvis.live.end",
  ended: "jarvis.live.ended",
  stop: "jarvis.live.stop",
  share: "jarvis.live.share",
  hangup: "jarvis.live.hangup",
  controlResult: "jarvis.live.control.result",
  state: "jarvis.live.state",
  sessionEnded: "jarvis.live.session.ended",
  sessionResumed: "jarvis.live.session.resumed",
  workStarted: "jarvis.live.work.started",
  workFinished: "jarvis.live.work.finished",
  workEffect: "jarvis.live.work.effect",
  shareRevoke: "jarvis.live.share.revoke",
  // The server's handle for one running share (backend `9a8943c95`); a typed message's frame upload names it.
  shareBound: "jarvis.live.share.bound",
  windowsUnshare: "jarvis.live.windows.unshare",
  windowsUnshared: "jarvis.live.windows.unshared",
  windowsContext: "jarvis.live.windows.context",
  windowsContextResult: "jarvis.live.windows.context.result",
});
export const controlTypes = Object.freeze([liveTypes.stop, liveTypes.share, liveTypes.hangup]);
/** The terminal outcome of a typed lookup whose executor threw, answered `ok:false` or timed out (7ff62c2f3). It says the lookup did not succeed and nothing about an effect. */
export const lookupFailed = "failed";

const requestIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
export const validRequestId = value => typeof value === "string" && requestIdPattern.test(value);
const name = value => typeof value === "string" && value.length > 0 && value.length <= 200;
const epochOf = value => Number.isInteger(value) && value > 0;
export const validBinding = value => !!value && name(value.jarvisSessionId) && name(value.grantId) && epochOf(value.epoch);
const stamp = frame => ({ jarvisSessionId: frame.jarvisSessionId, grantId: frame.grantId, epoch: frame.epoch });

const typedCallPattern = /^typed_[A-Za-z0-9_-]{1,122}$/;
/** The call id of a lookup Dan typed on the host (`typed_<messageId>`, within the broker's 128 characters). */
export const isTypedCall = callId => typeof callId === "string" && typedCallPattern.test(callId);
/** The executor is the explicit evidence: a delegation id means the provider's work, none means a lookup. The call id never decides it. */
export const executorOf = item => (item.delegationId === undefined ? "lookup" : "provider");
/** A lookup has no delegation id at all (not null, not empty) and the call id of a typed message; provider work has a delegation id. */
const identified = item => (item.delegationId === undefined ? isTypedCall(item.callId) : name(item.delegationId));
const identity = item => (item.delegationId === undefined ? {} : { delegationId: item.delegationId });
/** One work identity: epoch, call id and executor. Two executors may share the first two, and that is two works. */
export const workKey = item => `${item.epoch}:${item.callId}:${executorOf(item)}`;
/** The typed message a lookup answers (`typed_<messageId>`), for one notice per message and for nothing else: it never says who the executor is. */
export const lookupMessageId = callId => (isTypedCall(callId) ? callId.slice("typed_".length) : undefined);
/**
 * A lookup the host says is no longer running, with no word on how it ended (its `work.finished` never came): it leaves the running list and nothing is claimed about it.
 * It is neither a success nor a failure, neither a stop nor a delivery, and it says nothing about a device. A later exact `work.finished` for it refines it once.
 */
export const lookupEnded = callId => ({ type: "live.work", phase: "ended", callId, outcome: "unknown" });

/**
 * The frame that opens the entry: nothing is minted yet. Another scope than `windows` is not for this client. `windowsContext: true` is the host's only signal that
 * the first offer may name the Windows origin (b871710ab), `windowsUnshare: true` its only signal that it answers `jarvis.live.windows.unshare` (d6ba0e83d) and `shares` (merged host `2b0cd93e3`) the only video sources
 * an offer may declare. `reserveVideo: true` (backend `0bd7fdf63`, main `515948461`) is the host's only signal that the offer may keep a video section with nothing shared and the device may then start either source mid-call. A host without a flag sends no key (or `false`),
 * so a missing key is "not advertised" and never a guess (a host with no `shares` takes no video at all), and a key of any other kind is a malformed entry. Extra keys are ignored. A reservation is
 * meaningful only beside `shares`, so it is reported only then. A tab Dan shared may be named only by a host that advertised both `windowsContext` and `windowsUnshare`; neither `shares` nor `reserveVideo` grants a tab.
 * `homeBriefingVersion: 1` (backend `a3931ce29`, main `87c538ea4`) is the host's only signal that the first offer may name a Home message (`homeBriefingRef`); it is reported only for the number 1, and any other value (a version this client does not speak) is "not advertised", never a guess.
 */
export function validEntry(frame) {
  if (frame?.type !== liveTypes.entry || frame.experimental !== true || frame.scope !== liveScope) return null;
  for (const flag of [frame.windowsContext, frame.windowsUnshare, frame.windowsContextUpdates, frame.windowsMail, frame.reserveVideo]) if (flag !== undefined && typeof flag !== "boolean") return null;
  const shares = sharesOf(frame.shares);
  if (shares === null) return null;
  return Number.isInteger(frame.maxSdpChars) && frame.maxSdpChars > 0
    ? { maxSdpChars: frame.maxSdpChars, windowsContext: frame.windowsContext === true, windowsUnshare: frame.windowsUnshare === true, ...(frame.windowsContextUpdates === true && frame.windowsContext === true ? { windowsContextUpdates: true, ...(frame.windowsMail === true ? { windowsMail: true } : {}) } : {}), ...(shares ? { shares } : {}), ...(frame.reserveVideo === true && shares?.length ? { reserveVideo: true } : {}), ...(frame.homeBriefingVersion === 1 ? { homeBriefingVersion: 1 } : {}) }
    : null;
}

export const shareSources = Object.freeze(["camera", "screen"]);
/** The video sources a host takes on an offer (merged host `2b0cd93e3` `shares`): `undefined` when the entry says nothing (a host that takes no video), a fresh list of unique sources, or null for anything else. */
function sharesOf(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > shareSources.length || !value.every(source => shareSources.includes(source)) || new Set(value).size !== value.length) return null;
  return [...value];
}

/** The answer and the identity of one epoch. */
export function validLiveReady(frame) {
  if (frame?.type !== liveTypes.ready || !validBinding(frame)) return null;
  if (typeof frame.sdpAnswer !== "string" || frame.sdpAnswer.length === 0 || frame.sdpAnswer.length > 200_000 || typeof frame.video !== "boolean") return null;
  return { binding: stamp(frame), sdpAnswer: frame.sdpAnswer, video: frame.video };
}

/** `denied` leaves the entry open for a corrected offer; `fallback` means no Live exists and the ordinary Voice route is the one to use. */
export function validRefused(frame) {
  if (frame?.type !== liveTypes.refused || !["denied", "fallback"].includes(frame.status)) return null;
  return typeof frame.reason === "string" && frame.reason.length > 0 && frame.reason.length <= 64 ? { status: frame.status, reason: frame.reason } : null;
}

export function validEnded(frame) {
  if (frame?.type !== liveTypes.ended || typeof frame.reason !== "string" || frame.reason.length === 0 || frame.reason.length > 64) return null;
  return {
    reason: frame.reason,
    ...(name(frame.jarvisSessionId) ? { jarvisSessionId: frame.jarvisSessionId } : {}),
    ...(name(frame.grantId) ? { grantId: frame.grantId } : {}),
  };
}

const resultStatuses = new Set(["applied", "nothing_running", "rejected"]);
const receiptCall = call => !!call && epochOf(call.epoch) && name(call.callId) && name(call.tool) && typeof call.effect === "string" && call.effect.length > 0 && call.effect.length <= 64 && identified(call);
/**
 * The host's receipt of a stop (`scope`, `workTouched`, the calls it touched), or null when any part is malformed. A call is named by its ORIGINAL epoch, call id and
 * executor: a provider call and a lookup that share an epoch and call id keep BOTH lines (the host dedupes only `stoppedCallIds`), the same executor twice is ambiguous,
 * and `effect` is the host's word ("unconfirmed" means dispatched and stopped, device unknown; "never_started" means queued): it is never taken for a device Stop.
 */
function validStopReceipt(receipt) {
  if (!receipt || typeof receipt !== "object" || !["playback", "work"].includes(receipt.scope) || typeof receipt.workTouched !== "boolean") return null;
  if (!Array.isArray(receipt.calls) || receipt.calls.length > 64 || !receipt.calls.every(receiptCall)) return null;
  if (new Set(receipt.calls.map(workKey)).size !== receipt.calls.length) return null;
  return { scope: receipt.scope, workTouched: receipt.workTouched, calls: receipt.calls.map(call => ({ epoch: call.epoch, callId: call.callId, ...identity(call), tool: call.tool, effect: call.effect })) };
}
/** The host's answer to one control. It is matched by request id (or by `for`, when none was sent) before any stale check. */
export function validControlResult(frame) {
  if (frame?.type !== liveTypes.controlResult || !controlTypes.includes(frame.for)) return null;
  if (frame.requestId !== undefined && !validRequestId(frame.requestId)) return null;
  const result = frame.result;
  if (!result || !resultStatuses.has(result.status)) return null;
  if (result.status === "rejected" && (typeof result.reason !== "string" || result.reason.length === 0 || result.reason.length > 64)) return null;
  const receipt = result.status === "applied" && result.receipt !== undefined ? validStopReceipt(result.receipt) : undefined;
  if (result.status === "applied" && result.receipt !== undefined && !receipt) return null;
  return {
    for: frame.for,
    ...(frame.requestId ? { requestId: frame.requestId } : {}),
    result: {
      status: result.status,
      ...(result.status === "rejected" ? { reason: result.reason } : {}),
      ...(Array.isArray(result.stoppedCallIds) ? { stoppedCallIds: result.stoppedCallIds.filter(name) } : {}),
      ...(receipt ? { receipt } : {}),
      ...(result.duplicate === true ? { duplicate: true } : {}),
    },
  };
}
/** What may leave main: the receipt names a call by call id (and delegation id when it has one) and never by epoch. */
export function publicResult(result) {
  const { receipt, ...rest } = result;
  return receipt ? { ...rest, receipt: { scope: receipt.scope, workTouched: receipt.workTouched, calls: receipt.calls.map(({ epoch, ...call }) => call) } } : rest;
}

const retainedWork = item => item && epochOf(item.epoch) && name(item.callId) && name(item.tool) && identified(item);
const kept = item => ({ epoch: item.epoch, callId: item.callId, ...identity(item), tool: item.tool });

/**
 * A frame the broker stamped with the grant, session and epoch it was made in, or null. Its `binding` is what the stale rule compares;
 * the rest is what it says. `control.result` is not one of these: it is matched by its request id first.
 */
export function validBroker(frame) {
  if (!frame || !validBinding(frame)) return null;
  const binding = stamp(frame);
  switch (frame.type) {
    case liveTypes.state:
      return frame.state === "live" || frame.state === "degraded" ? { type: frame.type, binding, state: frame.state } : null;
    case liveTypes.sessionEnded:
      // The retained call ids are provider work the session end left running; a lookup is listed by `session.resumed` only, so a call id here never names one.
      return typeof frame.reason === "string" && frame.reason.length > 0 && frame.reason.length <= 64 && typeof frame.reconnectable === "boolean"
        && Array.isArray(frame.retainedCallIds) && frame.retainedCallIds.length <= 64 && frame.retainedCallIds.every(name)
        ? { type: frame.type, binding, reason: frame.reason, reconnectable: frame.reconnectable, retainedCallIds: [...frame.retainedCallIds] } : null;
    case liveTypes.sessionResumed:
      // Provider work and lookups running past an epoch, each once per executor: two entries for one epoch, call and executor are ambiguous. A lookup is older than the epoch that resumes it.
      return Array.isArray(frame.retained) && frame.retained.length <= 64 && frame.retained.every(retainedWork)
        && new Set(frame.retained.map(workKey)).size === frame.retained.length
        && frame.retained.every(item => executorOf(item) === "provider" || item.epoch < frame.epoch)
        ? { type: frame.type, binding, retained: frame.retained.map(kept) } : null;
    case liveTypes.workStarted:
      return name(frame.callId) && name(frame.tool) && identified(frame)
        ? { type: frame.type, binding, ...identity(frame), callId: frame.callId, tool: frame.tool } : null;
    case liveTypes.workFinished:
      // `failed` is the outcome of a lookup whose executor failed or timed out. A provider call never ends that way, so it is not repaired into one.
      return name(frame.callId) && identified(frame) && typeof frame.outcome === "string" && frame.outcome.length <= 64
        && (frame.outcome !== lookupFailed || frame.delegationId === undefined)
        ? { type: frame.type, binding, ...identity(frame), callId: frame.callId, outcome: frame.outcome } : null;
    case liveTypes.workEffect:
      // A lookup is never device motion: its effect decodes (so it is counted, not lost) and the ledger, which never starts one, judges it `unknown`.
      return name(frame.callId) && identified(frame) && typeof frame.effect === "string" && frame.effect.length <= 64
        ? { type: frame.type, binding, ...identity(frame), callId: frame.callId, effect: frame.effect, ...(name(frame.receiptId) ? { receiptId: frame.receiptId } : {}) } : null;
    case liveTypes.shareRevoke:
      return ["camera", "screen"].includes(frame.source) && typeof frame.reason === "string" && frame.reason.length <= 64
        ? { type: frame.type, binding, source: frame.source, reason: frame.reason } : null;
    case liveTypes.shareBound:
      // Main keeps the handle; it is never forwarded by `publicEvent`.
      return ["camera", "screen"].includes(frame.source) && typeof frame.shareId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(frame.shareId)
        ? { type: frame.type, binding, source: frame.source, shareId: frame.shareId } : null;
    default:
      return null;
  }
}

const clientId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isClientId = value => typeof value === "string" && clientId.test(value);

/**
 * Where Dan is, as the FIRST offer of a call may name it, once the entry advertised `windowsContext: true` (b871710ab; `isWindowsOriginInput` and `readOfferContext`): `windowsOrigin
 * {sessionId, surface, tabId?}` and, only for a browser tab he explicitly shares, `windowsTabGrant` (named only when the entry advertised `windowsUnshare: true` too, d6ba0e83d: a share Dan can take back). The shape is exactly the host's, so a shape the host would end the call
 * for is refused here and never sent: the Windows app's session and a desktop or widget surface with no tab, or a browser surface with a `web-` tab id; a grant only on a browser tab. It returns a fresh
 * object with the known fields only, `undefined` for no context, and null for one that cannot be sent. It is the app's own words, never a permission: the host verifies them, and a context the
 * host does not hold is `denied`. Nothing here invents a field, a signal or a credential: the grant is the one the browser panel issued for Dan's Share. Whether a host takes it is the transport's
 * to decide from the entry frame, never this module's.
 */
export function offerContext(context) {
  if (context === undefined) return undefined;
  if (!context || typeof context !== "object" || Array.isArray(context)) return null;
  const { windowsOrigin: origin, windowsTabGrant: grant } = context;
  if (origin === undefined && grant === undefined) return undefined;
  if (!origin || typeof origin !== "object" || Array.isArray(origin) || !Object.keys(origin).every(key => ["sessionId", "surface", "tabId"].includes(key)) || !isClientId(origin.sessionId)) return null;
  const browser = origin.surface === "browser";
  const placed = browser
    ? typeof origin.tabId === "string" && origin.tabId.startsWith("web-") && isClientId(origin.tabId.slice(4))
    : (origin.surface === "desktop" || origin.surface === "widget") && origin.tabId === undefined;
  if (!placed || (grant !== undefined && (!browser || !isClientId(grant)))) return null;
  return {
    windowsOrigin: { sessionId: origin.sessionId, surface: origin.surface, ...(browser ? { tabId: origin.tabId } : {}) },
    ...(grant === undefined ? {} : { windowsTabGrant: grant }),
  };
}

/** What a context says, so that a repeat of it can be told from a change. Words only, never a permission. */
export const contextKey = context => {
  const named = offerContext(context);
  return named ? JSON.stringify([named.windowsOrigin.sessionId, named.windowsOrigin.surface, named.windowsOrigin.tabId ?? null, named.windowsTabGrant ?? null]) : undefined;
};

/** Whether an SDP carries an active video section (a port other than 0), as the host reads it: a section Dan turned off is no video. */
export const hasActiveVideo = sdp => typeof sdp === "string" && [...sdp.matchAll(/^m=video (\d+) /gmu)].some(match => match[1] !== "0");

/**
 * The one offer of an epoch. A host that did not advertise `windowsContext` on its entry reads only `type` and `sdp` (an older one ends the call for any other key), so this
 * frame names a context only when the caller learned from the entry that the host takes it; the transport refuses a context otherwise, and a call that names none is exactly
 * `{type, sdp}`. A host that advertised it also reads `windowsOrigin` and `windowsTabGrant` (`offerContext`).
 *
 * `share` (merged host `2b0cd93e3`) is the ONE source Dan is explicitly sharing on this offer, `camera` or `screen`. It is declared exactly when the SDP carries an active video section and the host takes it
 * (the transport checks the entry's `shares`): a video section with no declaration is `video_not_permitted` on the host, and a declaration with no video would only claim a share that does not exist,
 * so neither is built. The declaration belongs to the offer, hence to its epoch: a new offer declares it again.
 *
 * `reserve` (`reserveVideo: true`, backend `0bd7fdf63`, main `515948461`) keeps the video section with nothing shared: Dan's consent is given later, per source, by the device's own `jarvis.live.share started`. It needs an active video section
 * (the host reads a reservation without one as no video), the transport sends it only to a host whose entry advertised it, and the key is absent otherwise so a host that does not read it never sees it. A video section is then
 * either declared (`share`), reserved, or both; with neither it is `video_not_permitted` on the host.
 *
 * `briefing` (backend `a3931ce29`, main `87c538ea4`) is the Home message Dan opened the call from, `{id, revision}` exactly as `validRef` reads it (a ref the host would end the entry for is refused here and never sent). It belongs to the FIRST offer of a call only and is
 * sent only to a host whose entry advertised `homeBriefingVersion: 1` (the transport checks; this frame never invents it), so a call with no briefing is exactly the frame it was before and an older host never sees the key.
 */
export function offerFrame(sdp, context, share, reserve, briefing) {
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > liveMaxSdpChars) return null;
  const named = offerContext(context);
  if (named === null) return null;
  if (share !== undefined && !shareSources.includes(share)) return null;
  if (reserve !== undefined && reserve !== true) return null;
  if (briefing !== undefined && !validRef(briefing)) return null;
  const video = hasActiveVideo(sdp);
  if (reserve === true ? !video : (share !== undefined) !== video) return null;
  return { type: liveTypes.offer, sdp, ...(named ?? {}), ...(share === undefined ? {} : { share }), ...(reserve === true ? { reserveVideo: true } : {}), ...(briefing === undefined ? {} : { homeBriefingRef: { id: briefing.id, revision: briefing.revision } }) };
}

export const briefingNoticeType = "jarvis.voice.home_briefing";
/** The host's word on whether the first ask met the card Dan opened the call from: `bound` (it did), `stale` (the card changed), `unavailable` (Home could not answer). Exactly `type` and `status`; anything else is malformed and is never repaired. */
export function validBriefingNotice(frame) {
  return frame?.type === briefingNoticeType && validVoiceStatus(frame) ? { status: frame.status } : null;
}

export const endFrame = () => ({ type: liveTypes.end });

/**
 * Dan stopped sharing his tab and keeps the call (d6ba0e83d). The host reads only `type` and an optional `requestId`: it names no grant, session or epoch, because it revokes
 * every share of this entry and is never stale, and an older host ends the entry for the unknown frame, so the transport sends it only when the entry advertised `windowsUnshare: true`. Null for a request id the host would refuse.
 */
export function unshareFrame(requestId) {
  if (requestId !== undefined && !validRequestId(requestId)) return null;
  return { type: liveTypes.windowsUnshare, ...(requestId === undefined ? {} : { requestId }) };
}

/**
 * The host's answer to an unshare, sent only after the app confirmed the grants are revoked: `ended` (a share was ended) or `none` (there was none to end: never shared, origin only, or ended already).
 * It never echoes a grant. Anything else, or a request id that is not a valid one, is malformed; an extra key is ignored and never passed on.
 */
export function validUnshared(frame) {
  if (frame?.type !== liveTypes.windowsUnshared || (frame.status !== "ended" && frame.status !== "none")) return null;
  if (frame.requestId !== undefined && !validRequestId(frame.requestId)) return null;
  return { status: frame.status, ...(frame.requestId === undefined ? {} : { requestId: frame.requestId }) };
}

/** Where Dan is now, during a call: the origin only, never a grant. Only a host whose entry advertised `windowsContextUpdates: true` reads it (an older one ends the entry). Null for anything it would refuse. */
export function windowsContextFrame(revision, origin) {
  const named = offerContext({ windowsOrigin: origin });
  return Number.isSafeInteger(revision) && revision > 0 && named?.windowsOrigin ? { type: liveTypes.windowsContext, revision, windowsOrigin: named.windowsOrigin } : null;
}
/** Whether the host took that place. `applied: false` for a verification failure leaves the call with no origin until a later update is taken. */
export function validContextResult(frame) {
  return frame?.type === liveTypes.windowsContextResult && Number.isSafeInteger(frame.revision) && typeof frame.applied === "boolean" ? { revision: frame.revision, applied: frame.applied } : null;
}

/** The one effect that proves a physical Stop, and the one that says it did not happen. Any other string is another valid effect and proves nothing. */
export const deviceEffects = Object.freeze({ stopped: "device_stopped", notStopped: "device_not_stopped" });

/**
 * The motion this run has seen start, so a later effect frame is judged against a start and not against the call that is still open. A record is
 * bound to the call's ORIGINAL epoch, its call id and its delegation id, and nothing but an effect frame ever concludes it: `work.finished`, a cancel,
 * a timeout, `session.ended`, a lost transport and a control result say nothing about the device, so none of them touches a record, and an effect
 * after any of them is still judged. One receipt id (the host's stopId) proves one stop: it is accepted once per run, for one call.
 *
 * `judge` takes a decoded `work.effect` broker frame and returns `{ ok, verdict }`. A frame that is not `ok` is dropped by the caller and never
 * reaches the renderer. The verdicts: `unknown` (no such start at that epoch and call), `mismatch` (another delegation), `other` (an effect that is neither
 * of the two: valid, and it concludes nothing), `duplicate` (the call is already concluded, or the receipt was used), `unreceipted` (a `device_stopped` with
 * no receipt id), `stopped` and `not_stopped`.
 */
export function createMotionLedger() {
  const motion = new Map();
  const receipts = new Set();
  const key = (epoch, callId) => `${epoch}:${callId}`;
  return {
    start(epoch, callId, delegationId) {
      if (!epochOf(epoch) || !name(callId) || !name(delegationId) || motion.has(key(epoch, callId))) return;
      motion.set(key(epoch, callId), { delegationId });
    },
    has: (epoch, callId) => motion.has(key(epoch, callId)),
    judge(frame) {
      // A lookup is not device motion, whatever epoch and call id it shares with a provider call that is.
      if (frame.delegationId === undefined) return { ok: false, verdict: "unknown" };
      const record = motion.get(key(frame.binding.epoch, frame.callId));
      if (!record) return { ok: false, verdict: "unknown" };
      if (record.delegationId !== frame.delegationId) return { ok: false, verdict: "mismatch" };
      if (frame.effect !== deviceEffects.stopped && frame.effect !== deviceEffects.notStopped) return { ok: true, verdict: "other" };
      if (record.receiptId !== undefined || record.notStopped) return { ok: false, verdict: "duplicate" };
      if (frame.effect === deviceEffects.notStopped) { record.notStopped = true; return { ok: true, verdict: "not_stopped" }; }
      if (frame.receiptId === undefined) return { ok: false, verdict: "unreceipted" };
      if (receipts.has(frame.receiptId)) return { ok: false, verdict: "duplicate" };
      record.receiptId = frame.receiptId;
      receipts.add(frame.receiptId);
      return { ok: true, verdict: "stopped" };
    },
    /** The call ids whose Stop the device receipted. */
    stopped: () => [...motion].filter(([, record]) => record.receiptId !== undefined).map(([at]) => at.slice(at.indexOf(":") + 1)),
  };
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether one History page proves a message the client was unsure about is stored (a04ce632a `history_binding`, the rule of the typed-client testkit). It is the
 * whole storage binding and nothing else: the page was read as `owner`, one message is on the call's original conversation, has kind `voice`, carries
 * `submissionId` equal to the client's own message id (a UUID, compared without regard to case), carries a `sourceTurnId`, and has a message id of its own.
 * The same words, an entry with no binding, another kind, conversation, owner or id, or no entry never settle it. Two different messages for one id are `ambiguous`.
 * Windows asks one thing more than the reference client: the one message must also show Dan's own words (trimmed), or it is a `conflict` and the doubt stays.
 * `saved` is storage and nothing more: it does not say the press was dispatched, injected or spoken. Only the row's explicit `submissionDispatch:"undispatched"`
 * rides along, as `dispatch`: stored, but never handed to Jarvis.
 */
export function historyVerdict(page, { owner, conversationId, id, text }) {
  const none = { status: "not_found" };
  if (!name(owner) || !name(conversationId) || !name(id) || typeof text !== "string") return none;
  if (!page || typeof page !== "object" || page.owner !== owner || !Array.isArray(page.messages)) return none;
  const own = id.toLowerCase();
  const stored = new Map();
  for (const message of page.messages) {
    if (!message || typeof message !== "object" || !name(message.messageId) || message.conversationId !== conversationId || message.submissionKind !== "voice") continue;
    const submission = typeof message.submissionId === "string" ? message.submissionId.toLowerCase() : "";
    if (!uuidPattern.test(submission) || submission !== own || !name(message.sourceTurnId)) continue;
    stored.set(message.messageId, message);
  }
  if (stored.size === 0) return none;
  if (stored.size > 1) return { status: "ambiguous" };
  const [[messageId, message]] = stored;
  if (typeof message.text !== "string" || message.text.trim() !== text.trim()) return { status: "conflict", messageId };
  return { status: "saved", messageId, ...(message.submissionDispatch === "undispatched" ? { dispatch: "undispatched" } : {}) };
}

/**
 * The rows of the server's `GET /conversation/history` page as `historyVerdict` reads them. The route names a stored message `id` and its conversation `sessionId`
 * (and carries `text`, `submissionId`, `submissionKind` and `sourceTurnId` under the names `historyVerdict` already uses); the binding of a04ce632a names them
 * `messageId` and `conversationId`. This is that rename and nothing else: a row that is not an object is dropped, a field is never invented, and anything that is
 * not an array is null so that a malformed page settles nothing.
 */
export function historyMessages(rows) {
  if (!Array.isArray(rows)) return null;
  return rows.filter(row => row && typeof row === "object").map(({ id, sessionId, messageId: _messageId, conversationId: _conversationId, ...rest }) => ({ ...rest, messageId: id, conversationId: sessionId }));
}

export const stopTargets = Object.freeze({
  speech: () => ({ kind: "speech" }),
  allWork: () => ({ kind: "all_work" }),
  work: delegationId => (name(delegationId) ? { kind: "work", delegationId } : null),
  retainedWork: (epoch, callId) => (epochOf(epoch) && name(callId) ? { kind: "retained_work", epoch, callId } : null),
});

/** A control stamped with the latest `ready`. The request id is left out when none is given: a hangup needs none. */
export function controlFrame(type, binding, fields = {}, requestId) {
  if (!controlTypes.includes(type) || !validBinding(binding)) return null;
  if (requestId !== undefined && !validRequestId(requestId)) return null;
  return { type, jarvisSessionId: binding.jarvisSessionId, grantId: binding.grantId, epoch: binding.epoch, ...(requestId === undefined ? {} : { requestId }), ...fields };
}

/** What may leave main for the renderer: no grant, no epoch and no session identity. Retained work is named by its call id only. */
export function publicEvent(frame) {
  switch (frame.type) {
    case liveTypes.state: return { type: "live.state", state: frame.state };
    case liveTypes.sessionEnded: return { type: "live.session.ended", reason: frame.reason, reconnectable: frame.reconnectable, retained: frame.retainedCallIds };
    case liveTypes.sessionResumed: return { type: "live.session.resumed", retained: frame.retained.map(({ callId, tool, ...rest }) => ({ callId, ...identity(rest), tool })) };
    case liveTypes.workStarted: return { type: "live.work", phase: "started", callId: frame.callId, ...identity(frame), tool: frame.tool };
    case liveTypes.workFinished: return { type: "live.work", phase: "finished", callId: frame.callId, ...identity(frame), outcome: frame.outcome };
    case liveTypes.workEffect: return { type: "live.work", phase: "effect", callId: frame.callId, ...identity(frame), effect: frame.effect, ...(frame.receiptId ? { receiptId: frame.receiptId } : {}) };
    case liveTypes.shareRevoke: return { type: "live.share.revoke", source: frame.source, reason: frame.reason };
    default: return null;
  }
}
