// The Home briefing wire, version 1, checked by hand so the app does not depend on the shared package being installed at this
// revision. A test holds every rule here against the pinned shared schemas (`homeBriefing*Schema` in `@jarvis/contracts`).
// Nothing is repaired: an answer that is off in any way is refused whole, so it is never drawn as a message.

export const maxItems = 7, maxHighlights = 2;
export const limits = Object.freeze({ token: 128, headline: 120, body: 400, highlight: 64 });
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactly = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** One-line, trimmed text of at most `max` characters, with no control, line or paragraph separator characters. */
export const textOf = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max && value.trim() === value && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
/** An opaque id or revision. */
export const tokenOf = value => textOf(value, limits.token);

/** A UTC instant: `Z`, a calendar date that exists, and no other offset. */
export function instantOf(value) {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d+)?Z$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** @param {unknown} value */
export const validRef = value => exactly(value, ["id", "revision"]) && tokenOf(value.id) && tokenOf(value.revision);

/** @param {unknown} value */
export function validItem(value) {
  if (!exactly(value, ["id", "revision", "headline", "body", "highlights", "expiresAt", "feedback"])) return false;
  const { id, revision, headline, body, highlights, expiresAt, feedback } = /** @type {Record<string, any>} */ (value);
  return tokenOf(id) && tokenOf(revision) && textOf(headline, limits.headline) && textOf(body, limits.body) && instantOf(expiresAt)
    && (feedback === null || feedback === "up" || feedback === "down")
    && Array.isArray(highlights) && highlights.length >= 1 && highlights.length <= maxHighlights
    && highlights.every(word => textOf(word, limits.highlight)) && new Set(highlights).size === highlights.length
    && highlights.every(word => headline.includes(word) || body.includes(word));
}

/** @param {unknown} value */
export function validBriefing(value) {
  if (!exactly(value, ["state", "generatedAt", "items"])) return false;
  const { state, generatedAt, items } = /** @type {Record<string, any>} */ (value);
  if (!["ready", "empty", "unavailable"].includes(state) || !(generatedAt === null || instantOf(generatedAt))) return false;
  if (!Array.isArray(items) || items.length > maxItems || !items.every(validItem)) return false;
  return (state === "ready") === (items.length > 0) && new Set(items.map(item => item.id)).size === items.length;
}

export const refreshOutcomes = Object.freeze(["queued", "coalesced", "cooldown", "paused", "budget", "unavailable"]);
/** @param {unknown} value */
export function validRefresh(value) {
  if (!exactly(value, ["outcome", "retryAfterSeconds", "current"])) return false;
  const { outcome, retryAfterSeconds, current } = /** @type {Record<string, any>} */ (value);
  return refreshOutcomes.includes(outcome) && (retryAfterSeconds === null || Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 0) && validBriefing(current);
}
/** @param {unknown} value */
export const validConflict = value => exactly(value, ["error", "current"]) && /** @type {any} */ (value).error === "stale_briefing" && validBriefing(/** @type {any} */ (value).current);

// The owner-only status of the Home briefing and its own monthly ceiling (`homeBriefingStatusSchema` in the shared contracts):
// a status that is off in any way is refused whole, and a missing amount stays unknown (null), never 0.
export const statusAssessments = Object.freeze(["never", "ready", "empty", "expired", "dismissed"]);
export const statusRuns = Object.freeze(["idle", "queued", "running", "failed", "paused", "budget", "unavailable"]);
/** A ceiling in DKK as the shared contract accepts it for a save: 0 to 1000, at most four decimals, no rounding. Zero is a real
 * amount (off), null is a different one (the existing limits).
 * @param {unknown} value */
export const amountOf = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000 && Math.round(value * 1e4) / 1e4 === value;
/** A ceiling the server reports: the same range, but any precision is shown as sent, never repaired. */
const ceilingOrNull = value => value === null || typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000;
const amountOrNull = value => value === null || typeof value === "number" && Number.isFinite(value) && value >= 0;
/** @param {unknown} value */
export function validStatus(value) {
  if (!exactly(value, ["assessment", "run", "generatedAt", "retryAfterSeconds", "revision", "monthlyCeilingDkk", "spentDkk", "reservedDkk"])) return false;
  const { assessment, run, generatedAt, retryAfterSeconds, revision, monthlyCeilingDkk, spentDkk, reservedDkk } = /** @type {Record<string, any>} */ (value);
  return statusAssessments.includes(assessment) && statusRuns.includes(run) && (generatedAt === null || instantOf(generatedAt))
    && (retryAfterSeconds === null || Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 0) && tokenOf(revision)
    && ceilingOrNull(monthlyCeilingDkk) && amountOrNull(spentDkk) && amountOrNull(reservedDkk);
}
/** A refused save whose settings revision was stale: the answer carries the current status. @param {unknown} value */
export const validSettingsConflict = value => exactly(value, ["error", "current"]) && /** @type {any} */ (value).error === "stale_settings" && validStatus(/** @type {any} */ (value).current);
/** What the owner sends to set the ceiling: the settings revision it was read at and the new ceiling (null inherits, 0 is off). @param {unknown} value */
export const validCeilingSave = value => exactly(value, ["expectedRevision", "monthlyCeilingDkk"]) && tokenOf(/** @type {any} */ (value).expectedRevision)
  && (/** @type {any} */ (value).monthlyCeilingDkk === null || amountOf(/** @type {any} */ (value).monthlyCeilingDkk));
/** @param {unknown} value */
export const validFeedback = value => exactly(value, ["expectedRevision", "action"]) && tokenOf(/** @type {any} */ (value).expectedRevision) && ["up", "down", "dismiss"].includes(/** @type {any} */ (value).action);
/** The whole event, with no key besides its type and status. @param {unknown} value */
export const validVoiceStatus = value => exactly(value, ["type", "status"]) && /** @type {any} */ (value).type === "jarvis.voice.home_briefing" && ["bound", "stale", "unavailable"].includes(/** @type {any} */ (value).status);

/** An id as one path component: any valid id, encoded, but never a dot segment or anything with a separator that a server or
 * proxy could read as a second component. */
export function pathId(id) {
  if (!tokenOf(id) || id === "." || id === ".." || /[\\/]/.test(id)) throw new Error("Invalid briefing ID.");
  return encodeURIComponent(id);
}

/** What a Voice call (Realtime 2.1 or Live 1.2) says when it cannot be about the Home message Dan chose: the server lacks the capability, the message changed, or Home cannot answer. The sentence is ours, never the server's. */
export const briefingCallRefusals = Object.freeze({
  capability: "This Jarvis server cannot talk about a Home message yet. Nothing was sent.",
  stale: "That Home message has changed. Start the call again from Home.",
  unavailable: "Jarvis cannot use that Home message right now. Start the call again from Home.",
});

/** What a Live call says when the host withheld its first question because the Home message changed or could not be checked: the call stays open and the next question runs without the message. */
export const briefingCallNotices = Object.freeze({
  stale: "That Home message has changed, so Jarvis did not answer. Ask again to go on without it, or start a call from Home.",
  unavailable: "Jarvis cannot use that Home message right now, so it did not answer. Ask again to go on without it, or start a call from Home.",
});
/** Any of the four sentences a Voice call gives when the Home message it named changed or cannot be used, at the offer, at the first question or on a call that is already bound. The page then lets go of that message. */
export const isBriefingCallLoss = message => message === briefingCallRefusals.stale || message === briefingCallRefusals.unavailable
  || message === briefingCallNotices.stale || message === briefingCallNotices.unavailable;

// A Chat turn that carries a Home message can be refused before the turn starts. These are the two sentences, so the page can tell
// them from any other failure: the draft is kept and the reference is dropped.
export const briefingChatRefusals = Object.freeze({
  stale: "That Home message has changed. Your draft is kept; send it again without the Home message.",
  unavailable: "Jarvis cannot use that Home message right now. Your draft is kept; send it again without the Home message.",
});
/** An `error` event inside a Chat stream names the same two causes by `code`; the sentence is ours, never the server's. */
export const briefingStreamRefusal = data => isObject(data) && data.code === "stale_briefing" ? briefingChatRefusals.stale
  : isObject(data) && data.code === "briefing_unavailable" ? briefingChatRefusals.unavailable : null;
export const isBriefingChatRefusal = message => Object.values(briefingChatRefusals).includes(message);
