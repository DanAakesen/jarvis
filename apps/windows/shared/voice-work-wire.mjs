// The work-control wire of a live Voice call (Windows scope, not a Home briefing): stopping ONE running lookup while Dan keeps
// typing or speaking, kept in this one module so a contract change lands here and nowhere else. Contract pin (local, joined
// trial): packages/contracts/src/voice-typed-input.js and docs/ios/integration-contract.md "Stop one running lookup" at
// 86f720d28. Nothing here is released: a server without the frames below simply never offers a stop.
//
//   capability  server `{type:"jarvis.voice.control.ready", workStop:true, joins?:true}`: its own frame, once per call, after
//               `input_text.ready`, never on a Home briefing. It is the ONLY thing that allows `work.stop` on that connection:
//               `input_text.ready`, `jarvis.session.ready` and a `work.active` never do. `joins` is never used or inferred (no
//               server advertises it; the withdrawn correction field was 16dc06243): a typed frame never carries one.
//   announce    server `{type:"jarvis.voice.work.active", work:[{callId, responseId}]}`: the lookups running in this call, sent
//               whenever that set changes. The array REPLACES the set (it is never merged) and `[]` clears it. A lookup that
//               only waits to be spoken is not listed. Only a pair named here may be stopped.
//   client      `{type:"jarvis.voice.work.stop", callId, responseId}` with the ids exactly as announced. The owner, the call and
//               the delegation come from the authenticated connection, never from the frame. A call that never had
//               `control.ready{workStop:true}` (an older server, a briefing) is never sent one: a strict server ends it.
//   result      server `{type:"jarvis.voice.work.stop.result", status:"stopped"|"not_running", callId, responseId?}` or
//               `status:"rejected"` with `reason:"not_ready"` (ids echoed) or `reason:"invalid"` (no ids). A result counts only on
//               the connection and for the pair it names; a missing, late, stale or invalid one is never success.
//   scope       A stop ends that one lookup. It cuts no audio, stops no scroll or other work, corrects no message, and nothing
//               retries it by itself, on this connection or a new call.

export const controlReadyType = "jarvis.voice.control.ready";
export const workActiveType = "jarvis.voice.work.active";
export const workStopType = "jarvis.voice.work.stop";
export const workStopResultType = "jarvis.voice.work.stop.result";
export const workStopWaitMs = 8000;
const maxWork = 200;

const id = /^[A-Za-z0-9_-]{1,128}$/;
const validId = value => typeof value === "string" && id.test(value);
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => plain(value) && Object.keys(value).every(key => keys.includes(key));
export const pairKey = (callId, responseId) => callId + " " + responseId;

/** True only for exactly `{type, workStop:true}` with an optional `joins:true`, which is never used. */
export function validControlReady(event) {
  return only(event, ["type", "workStop", "joins"]) && event.type === controlReadyType && event.workStop === true
    && (event.joins === undefined || event.joins === true);
}

/** The announced set as fresh `{callId, responseId}` pairs (a repeated pair once), or null when the frame is not exactly one. */
export function validWorkActive(event) {
  if (!only(event, ["type", "work"]) || event.type !== workActiveType || !Array.isArray(event.work) || event.work.length > maxWork) return null;
  const pairs = new Map();
  for (const entry of event.work) {
    if (!only(entry, ["callId", "responseId"]) || !validId(entry.callId) || !validId(entry.responseId)) return null;
    pairs.set(pairKey(entry.callId, entry.responseId), { callId: entry.callId, responseId: entry.responseId });
  }
  return [...pairs.values()];
}

/** The frame that stops one announced lookup, or null for ids the server would not take. Both ids always go: the response id guards against a stale pair. */
export function stopFrame(callId, responseId) {
  return validId(callId) && validId(responseId) ? { type: workStopType, callId, responseId } : null;
}

/**
 * A result from the server, or null when it is not exactly one: `{status, callId, responseId?}` for `stopped` and `not_running`,
 * `{status:"rejected", reason:"not_ready", callId, responseId?}`, or `{status:"rejected", reason:"invalid"}` with no ids.
 */
export function validStopResult(event) {
  if (!only(event, ["type", "status", "callId", "responseId", "reason"]) || event.type !== workStopResultType) return null;
  const { status, reason, callId, responseId } = event;
  if (responseId !== undefined && !validId(responseId)) return null;
  if (status === "stopped" || status === "not_running") {
    return reason === undefined && validId(callId) ? { status, callId, ...(responseId ? { responseId } : {}) } : null;
  }
  if (status !== "rejected") return null;
  if (reason === "not_ready") return validId(callId) ? { status, reason, callId, ...(responseId ? { responseId } : {}) } : null;
  return reason === "invalid" && callId === undefined && responseId === undefined ? { status, reason } : null;
}

export const workRefusals = Object.freeze({
  idle: "Start Voice before stopping a lookup.",
  connecting: "Voice is still connecting. Nothing was stopped.",
  reconnecting: "Voice is reconnecting. Nothing was stopped.",
  briefing: "A call about a Home message has no lookup to stop.",
  capability: "This Jarvis server cannot stop a single lookup. Nothing was stopped.",
  notRunning: "That lookup is not running any more. Nothing was stopped.",
  invalid: "Jarvis could not name that lookup. Nothing was stopped.",
  changed: "The signed-in account changed. Nothing was stopped.",
});
export const workStopNotice = Object.freeze({
  not_ready: "Jarvis was not ready to stop that lookup. Nothing was stopped.",
  invalid: "Jarvis could not use that stop. Nothing was stopped.",
  unconfirmed: "Jarvis did not confirm the stop. The lookup may still be running; the call and your message are untouched.",
});

/**
 * The lookups a call shows, after the server announced `work`: the announced set replaces the shown one, a stop that is waiting
 * for its result stays waiting, and a lookup that is gone (finished, stopped, or the set cleared) leaves with it.
 * @typedef {"running"|"stopping"|"stopped"|"finished"} LookupState
 * @typedef {{callId:string,responseId:string,state:LookupState}} Lookup
 * @param {Lookup[]} shown
 * @param {{callId:string,responseId:string}[]} work
 * @returns {Lookup[]}
 */
export function lookupsAfterActive(shown, work) {
  const before = new Map(shown.map(row => [pairKey(row.callId, row.responseId), row.state]));
  return work.map(pair => ({ ...pair, state: /** @type {LookupState} */ (before.get(pairKey(pair.callId, pair.responseId)) === "stopping" ? "stopping" : "running") }));
}

/**
 * One lookup moves to `state`; any other row, and a lookup the set no longer names, is unchanged.
 * @param {Lookup[]} shown
 * @param {string} callId
 * @param {string} responseId
 * @param {LookupState} state
 * @returns {Lookup[]}
 */
export function lookupsAfterStop(shown, callId, responseId, state) {
  return shown.map(row => row.callId === callId && row.responseId === responseId ? { ...row, state } : row);
}

/**
 * What a settled stop means for its row: only a correlated `stopped` or `not_running` ends it; anything else leaves it running.
 * @param {{status:string}} result
 * @returns {LookupState}
 */
export function lookupStateAfter(result) {
  return result.status === "stopped" ? "stopped" : result.status === "not_running" ? "finished" : "running";
}

/** The sentence for an outcome that did not end the lookup, or "" when it did. */
export function stopNotice(result) {
  if (result.status === "rejected") return workStopNotice[result.reason] ?? workStopNotice.invalid;
  if (result.status === "unconfirmed") return result.stale ? "" : workStopNotice.unconfirmed;
  return "";
}
