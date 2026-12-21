// The Home briefing: one short message from Jarvis, or a few to page through. The server writes and approves every word; this file
// only checks the shape of what arrives (strictly, by the shared wire rules), finds the phrases to highlight by exact match, and
// keeps time (expiry and dwell). Pure functions, so the rules can be tested without a window.
import { maxHighlights, maxItems, validBriefing } from "../../shared/home-briefing-wire.mjs";

/**
 * @typedef {"up"|"down"|null} Feedback
 * @typedef {{id:string,revision:string,headline:string,body:string,highlights:string[],expiresAt:string,feedback:Feedback}} BriefingItem
 * @typedef {{state:"ready"|"empty"|"unavailable",generatedAt:string|null,items:BriefingItem[]}} Briefing
 */

export { maxItems, maxHighlights };

/** Accepts the briefing the server sends and nothing else: nothing is repaired or cut, so a broken answer is never shown.
 * @param {unknown} value @returns {Briefing} */
export function parseBriefing(value) {
  if (!validBriefing(value)) throw new Error("The briefing is not valid.");
  return /** @type {Briefing} */ (value);
}

/** Does the match start and end on whole characters? A phrase never cuts a surrogate pair in half. */
const whole = (text, from, to) => !(from > 0 && /[\ud800-\udbff]/.test(text[from - 1]) && /[\udc00-\udfff]/.test(text[from])) && !(to < text.length && /[\ud800-\udbff]/.test(text[to - 1]) && /[\udc00-\udfff]/.test(text[to]));

/** Cuts a text into plain runs and accent runs. Each phrase is found by exact, case-sensitive match, so what is lit is
 * what the server named. At most `maxHighlights` phrases across the headline and the body, the headline first.
 * @param {{headline:string,body:string,highlights:string[]}} item */
export function accents(item) {
  let left = maxHighlights;
  const runs = (text, phrases) => {
    /** @type {{from:number,to:number}[]} */
    const found = [];
    for (const phrase of phrases) {
      if (left <= 0) break;
      for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
        const to = at + phrase.length;
        if (whole(text, at, to) && !found.some(other => at < other.to && other.from < to)) { found.push({ from: at, to }); left--; break; }
      }
    }
    found.sort((a, b) => a.from - b.from);
    const out = [];
    let cursor = 0;
    for (const { from, to } of found) { if (from > cursor) out.push({ text: text.slice(cursor, from), accent: false }); out.push({ text: text.slice(from, to), accent: true }); cursor = to; }
    if (cursor < text.length) out.push({ text: text.slice(cursor), accent: false });
    return out.length ? out : [{ text, accent: false }];
  };
  // A phrase that is in the headline is not looked for again in the body.
  const phrases = item.highlights.filter((phrase, index, all) => all.indexOf(phrase) === index);
  const headline = runs(item.headline, phrases);
  const used = new Set(headline.filter(run => run.accent).map(run => run.text));
  return { headline, body: runs(item.body, phrases.filter(phrase => !used.has(phrase))) };
}

/** Items that have not expired yet. Expiry is the server's `expiresAt` against the clock, also while the page is paused.
 * @template {{expiresAt:string}} T @param {T[]} items @param {number} now */
export const live = (items, now) => items.filter(item => Date.parse(item.expiresAt) > now);

/** The moment the next item expires, or null.
 * @param {{expiresAt:string}[]} items @param {number} now */
export function nextExpiry(items, now) {
  const times = items.map(item => Date.parse(item.expiresAt)).filter(time => time > now);
  return times.length ? Math.min(...times) : null;
}

/** How long a message stays: 18 to 25 seconds, longer for a longer text.
 * @param {{headline:string,body:string}} item */
export const dwellMs = item => Math.max(18_000, Math.min(25_000, 14_000 + 60 * (item.headline.length + item.body.length)));

/** One step through the pages, wrapping at both ends. */
export const stepIndex = (index, count, direction) => count > 0 ? (index + direction + count) % count : 0;

/** Where the selection goes after the items changed: the same item when it is still there, else the nearest place.
 * @param {{id:string}[]} items @param {string|null} id @param {number} index */
export const reselect = (items, id, index) => {
  const at = id === null ? -1 : items.findIndex(item => item.id === id);
  return at >= 0 ? at : Math.max(0, Math.min(index, items.length - 1));
};
