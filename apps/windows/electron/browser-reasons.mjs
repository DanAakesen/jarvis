// Why a browser command from the server did not succeed, as a short fixed code. Only the app's own refusals are named;
// anything else, a page's own text included, is "failed", so a website never supplies words for the receipt.

const reasons = new Map([
  ["The browser operation expired.", "expired"],
  ["Sharing ended for this tab.", "sharing_ended"],
  ["Tab already exists.", "tab_exists"],
  ["Open the full Jarvis window to browse.", "widget_mode"],
  ["Close a browser tab to open another.", "tab_limit"],
  ["The browser pane did not open.", "pane_unavailable"],
  ["The originating tab is unavailable.", "tab_unavailable"],
  ["Invalid browser address.", "invalid_address"],
  ["The browser could not load this address.", "load_failed"],
  ["A newer address replaced this one.", "superseded"],
  ["This action is unavailable in the Jarvis reading pane.", "action_unavailable"],
  ["The link changed.", "page_changed"],
  ["The shared control changed.", "page_changed"],
  ["The page changed.", "page_changed"],
  ["This step waits for the owner's yes.", "confirmation_required"],
  ["Something covers this control.", "covered"],
  ["Jarvis does not type there.", "blocked"],
]);

/** @param {unknown} error @param {AbortSignal} [signal] the command's own signal: an abort names itself */
export function browserReason(error, signal) {
  if (signal?.aborted) return signal.reason === "cancelled" ? "cancelled" : "expired";
  return reasons.get(/** @type {{message?: string}} */ (error)?.message ?? "") ?? "failed";
}

/** Runs the commands of one tab one after another, so a read never races the load before it. A new `open` on a tab
 *  ends the wait of an `open` still loading there: the newer address wins and the earlier one is told so. */
export function tabLanes() {
  /** @type {Map<string, {tail: Promise<void>, open: AbortController | null, waiting: number}>} */
  const lanes = new Map();
  /** @template T @param {string} id @param {boolean} isOpen @param {AbortSignal} signal @param {(replaced: AbortSignal) => Promise<T>} work @returns {Promise<T>} */
  return async function run(id, isOpen, signal, work) {
    const lane = lanes.get(id) ?? { tail: Promise.resolve(), open: null, waiting: 0 };
    lanes.set(id, lane);
    if (isOpen) lane.open?.abort();
    const mine = new AbortController(), before = lane.tail;
    let release = () => {};
    const gate = new Promise(resolve => { release = resolve; });
    lane.tail = before.then(() => gate);
    lane.waiting++;
    if (isOpen) lane.open = mine;
    try {
      // The command's own end (expiry, cancel, sharing ended) also ends its wait in the line.
      await Promise.race([before, new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))]);
      signal.throwIfAborted();
      if (mine.signal.aborted) throw Error("A newer address replaced this one.");
      return await work(mine.signal);
    } finally {
      if (lane.open === mine) lane.open = null;
      // The line moves on once the commands before this one are done, also when this one gave up while waiting.
      release();
      if (--lane.waiting === 0) lanes.delete(id);
    }
  };
}
