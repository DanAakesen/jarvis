// What Settings says about the Home briefing: what is on Home now, when Jarvis last looked, and how the last request to look again
// came out. Pure, so each rule can be tested without a window. It states only what the server sent or what this app did; it
// never promises when Jarvis will look next.
import { outcomes } from "./briefing-store.mjs";

const requestWords = {
  ...outcomes,
  limited: "Jarvis is limiting requests. Try again shortly.",
  refused: "Jarvis could not look again.",
  unconfirmed: "The request was not confirmed and may still be queued.",
  offline: "Offline. The request was not sent.",
  old: "This server cannot look again yet.",
};

const plural = (count, word) => count + " " + word + (count === 1 ? "" : "s");
/** Whole kroner without decimals; up to four decimals exactly as sent; anything finer is marked as approximate rather than shown as exact.
 * An amount the server did not send is "not known", never zero. */
export const dkk = amount => {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "not known";
  if (Number.isInteger(amount) || Math.round(amount * 1e4) / 1e4 === amount) return String(amount) + " DKK";
  return "about " + amount.toFixed(4).replace(/0+$/, "") + " DKK";
};

const runWords = {
  queued: "A look is queued. Jarvis weighs it at its next eligible check.",
  running: "Jarvis is looking now.",
  failed: "The last look did not finish. The messages on Home stay as they are.",
  paused: "Proactive checks are paused, so Jarvis is not looking.",
  budget: "The Home budget is used up for now.",
  unavailable: "Jarvis cannot look right now.",
};
const watchWords = {
  unconfirmed: "Jarvis has not reported back yet. Reload to check.",
  stopped: "Stopped checking while this page or window was away. Reload to check.",
  old: "This server cannot report on a look yet.",
  offline: "Offline. Could not check whether Jarvis looked.",
  error: "Could not check whether Jarvis looked. Reload to try again.",
};

/**
 * @param {import("./briefing-store.mjs").BriefingState} state
 * @param {number} now
 * @param {(at:number|string)=>string} when how a moment is written for the owner
 * @returns {{headline:string, lines:string[], request:string, canAsk:boolean, why:string, run:string[], budget:{ceiling:string,spent:string,reserved:string}|null, reloadWait:string}}
 */
export function briefingStatus(state, now, when) {
  const { items, server, failure, lastRefresh, status } = state;
  const generatedAt = state.generatedAt ?? status?.generatedAt ?? null;
  const lines = [];
  let headline;
  if (items.length) {
    headline = plural(items.length, "message") + " on Home";
    lines.push(generatedAt ? "Jarvis last looked " + when(generatedAt) : "The server did not say when these were made.");
    if (failure === "old") lines.push("This server does not offer Home yet.");
    else if (failure) lines.push("Jarvis could not confirm these just now. They are the last messages it sent.");
  } else if (failure === "old") headline = "This server does not offer Home yet.";
  else if (failure === "offline") headline = "Offline. Home could not be read.";
  else if (failure === "error") headline = "Home could not be read.";
  else if (server === null || state.loading) headline = "Reading Home…";
  else if (server === "unavailable") headline = "Home is unavailable right now.";
  else if (server === "ready") { headline = "Earlier Home messages have expired."; if (generatedAt) lines.push("Last made " + when(generatedAt)); }
  // A server that did look and chose to say nothing is different from one that has not looked at all.
  else if (status?.assessment === "never") headline = "Jarvis has not made a Home briefing yet.";
  else if (status?.assessment === "expired") { headline = "Earlier Home messages have expired."; if (generatedAt) lines.push("Last made " + when(generatedAt)); }
  else if (status?.assessment === "dismissed") headline = "You dismissed the latest Home messages.";
  else if (generatedAt) headline = "Jarvis looked " + when(generatedAt) + " and had nothing for Home.";
  else headline = "Jarvis has not made a Home briefing yet.";

  const request = lastRefresh ? requestWords[lastRefresh.kind] + " (" + when(lastRefresh.at) + ")" : "";
  const run = [];
  if (status && status.run in runWords) run.push(runWords[status.run]);
  if (state.watching) run.push("Checking whether Jarvis has looked…");
  else if (state.watchEnd && state.watchEnd in watchWords) run.push(watchWords[state.watchEnd]);
  // Nothing is promised about the Home budget beyond what the server sent: no value is guessed and unknown stays unknown.
  const budget = status ? {
    ceiling: status.monthlyCeilingDkk === null ? "No separate Home ceiling. Home looks stay within Jarvis's existing limits." : status.monthlyCeilingDkk === 0 ? "Off. Home makes no paid looks of its own." : dkk(status.monthlyCeilingDkk) + " a month",
    spent: dkk(status.spentDkk),
    reserved: dkk(status.reservedDkk),
  } : null;
  let canAsk = true, why = "";
  if (state.refreshing) { canAsk = false; why = "Asking Jarvis…"; }
  else if (now < state.coolUntil) { canAsk = false; why = "You can ask again at " + when(state.coolUntil) + "."; }
  else if (failure === "old" && !items.length) { canAsk = false; why = "This server does not offer Home yet."; }
  // A wait the server named for a free read holds Reload as well; it says until when instead of leaving the button dead.
  const reloadWait = now < (state.holdUntil ?? 0) ? "Jarvis asked the app to wait. Reload and Save are available again at " + when(state.holdUntil) + "." : "";
  return { headline, lines, request, canAsk, why, run, budget, reloadWait };
}
