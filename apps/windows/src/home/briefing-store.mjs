import { live, nextExpiry, parseBriefing } from "./home-briefing.mjs";
import { amountOf, validCeilingSave, validRefresh, validStatus } from "../../shared/home-briefing-wire.mjs";

// What the Home briefing widget knows, one store per signed-in owner. Nothing here reads on a timer: the page reads when the
// widget is shown and the memory copy is old, and again only when the owner asks or the items ran out. Sliding between
// messages, hovering and moving the window never reach the server. The one exception is a short, bounded watch of the status after
// the owner asked Jarvis to look again: at most five free reads, which stop on any answer that settles it, when the last
// listener leaves, when the window is hidden and when the owner changes.

const fresh = 5 * 60_000, quiet = 60_000, afterFailure = 30_000, between = 8_000, longest = 6 * 3_600_000, remembered = 200;
const polls = Object.freeze([2_000, 5_000, 10_000, 20_000, 40_000]), longestPoll = 10 * 60_000, statusFresh = 5_000;
// The runs that will not finish by themselves: reading the status again would only repeat the answer.
const settled = Object.freeze({ failed: "failed", paused: "paused", budget: "budget", unavailable: "unavailable" });
const instantMs = value => value ? Date.parse(value) : null;
const awakeNow = () => typeof document === "undefined" || !document.hidden;
const offline = error => /reach the server|offline|in time/i.test(String(error?.message ?? error));
const biggest = 2 ** 31 - 1;
const limiting = "Jarvis is limiting requests. Try again shortly.";
// Never a promise of when: "queued" is a request that Jarvis weighs at its next eligible check.
export const outcomes = {
  queued: "Jarvis will check at the next opportunity.",
  coalesced: "A check is already waiting. Jarvis will look at the next opportunity.",
  cooldown: "Jarvis checked recently. Try again later.",
  paused: "Jarvis is not checking right now.",
  budget: "Jarvis has reached its limit for now.",
  unavailable: "Jarvis cannot check right now.",
};

/** What the last request to look again came to: the server's own outcome, or why there was none.
 * `unconfirmed` means the request may have reached the server although no answer did.
 * @typedef {"queued"|"coalesced"|"cooldown"|"paused"|"budget"|"unavailable"|"limited"|"refused"|"unconfirmed"|"offline"|"old"} RefreshKind */
/** @typedef {import("./home-briefing.mjs").BriefingItem} Item */
/** The owner-only status. Every amount is null when the server does not know it: unknown is never shown as 0.
 * @typedef {{assessment:"never"|"ready"|"empty"|"expired"|"dismissed",run:"idle"|"queued"|"running"|"failed"|"paused"|"budget"|"unavailable",generatedAt:string|null,retryAfterSeconds:number|null,revision:string,monthlyCeilingDkk:number|null,spentDkk:number|null,reservedDkk:number|null}} HomeStatus */
/** Why the watch after a request to look again ended: `completed` only when the status shows a newer `generatedAt` than the request was made against.
 * @typedef {"completed"|"failed"|"paused"|"budget"|"unavailable"|"unconfirmed"|"stopped"|"old"|"offline"|"error"} WatchEnd */
/** @typedef {{loading:boolean,refreshing:boolean,server:"ready"|"empty"|"unavailable"|null,failure:"offline"|"error"|"old"|null,items:Item[],generatedAt:string|null,readAt:number|null,pending:Record<string,string>,notice:string,paused:boolean,coolUntil:number,lastRefresh?:{kind:RefreshKind,at:number}|null,status?:HomeStatus|null,statusFailure?:"offline"|"error"|"old"|null,statusLoading?:boolean,watching?:boolean,watchEnd?:WatchEnd|null,saving?:boolean,ceilingNotice?:string,ceilingHold?:boolean,holdUntil?:number}} BriefingState */

/** Whether a follow-up about this message may be offered: the server's answer is the one on screen (nothing failed since) and the
 * message has not expired. The server still checks the exact revision when the follow-up is sent.
 * @param {BriefingState} state @param {Item|undefined} item @param {number} at */
export const followUpReady = (state, item, at) => !!item && state.server === "ready" && state.failure === null && !state.loading && Date.parse(item.expiresAt) > at;

/** The words a page shows are chosen from this: what is in front of the owner, and why there may be nothing.
 * @param {BriefingState} state @returns {"ready"|"loading"|"empty"|"unavailable"|"old"|"offline"|"error"} */
export function viewOf(state) {
  if (state.items.length) return "ready";
  if (state.failure) return state.failure;
  if (state.server === "unavailable") return "unavailable";
  return state.server === null || state.loading ? "loading" : "empty";
}

/** One short line for each view without a message. Home draws it in a panel only in Edit Home; otherwise it stands in the page header, and only for a failure.
 * @type {Record<string,string>} */
export const quietWords = {
  signin: "Sign in to see Home.", loading: "", empty: "Nothing for Home right now.", unavailable: "Home is unavailable right now.",
  old: "This server does not offer Home yet.", offline: "Offline.", error: "Home could not be read.",
};

/** @param {{call:(operation:string,input:object)=>Promise<any>,now?:()=>number,schedule?:(run:()=>void,ms:number)=>any,cancel?:(handle:any)=>void,awake?:()=>boolean,onDismissed?:(id:string)=>void}} deps */
export function createBriefingStore({ call, now = Date.now, schedule = (run, ms) => setTimeout(run, ms), cancel = handle => clearTimeout(handle), awake = awakeNow, onDismissed = () => {} }) {
  /** @type {BriefingState} */
  let state = { loading: false, refreshing: false, server: null, failure: null, items: [], generatedAt: null, readAt: null, pending: {}, notice: "", paused: false, coolUntil: 0, lastRefresh: null, status: null, statusFailure: null, statusLoading: false, watching: false, watchEnd: null, saving: false, ceilingNotice: "", ceilingHold: false, holdUntil: 0 };
  const listeners = new Set(), passives = new Set();
  // Messages the owner dismissed: whatever read arrives later, slower or older, they do not come back.
  const gone = new Set();
  let disposed = false, outdated = false, epoch = 0, reading = null, readingEpoch = 0, refreshing = null, failedAt = 0, expiry = null, cool = null, retry = null;
  // Status reads: `statusSeq` drops answers that were overtaken by a save, a stop or a newer read; `reloadedFor` makes one canonical read per newer instant.
  let statusReading = null, statusSeq = 0, statusAt = 0, statusFailedAt = 0, reloadedFor = null, saving = null;
  // A wait the server named for a 429 or 503 on a free read: no read of the briefing or its status is sent before it ends, not even the owner's Reload.
  let holdUntil = 0, holdTimer = null;
  const held = () => now() < holdUntil;
  function hold(retryAfterSeconds) {
    if (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds <= 0) return;
    holdUntil = Math.max(holdUntil, now() + Math.min(retryAfterSeconds, 3600) * 1000);
    if (holdTimer !== null) cancel(holdTimer);
    holdTimer = schedule(() => { holdTimer = null; set({}); }, Math.min(biggest, holdUntil - now() + 5));
    set({ holdUntil });
  }
  // The watch after a request to look again: `watchGen` ends a watch that was replaced or stopped, `watchBase` is the instant the answer must pass.
  let watchTimer = null, watchGen = 0, watchStep = 0, watchBase = null, watchHint = 0;
  const set = changes => { if (disposed) return; state = { ...state, ...changes }; arm(); for (const listener of [...listeners]) listener(); };

  function arm() {
    if (expiry !== null) cancel(expiry);
    expiry = null;
    const next = nextExpiry(state.items, now());
    if (next !== null) expiry = schedule(expire, Math.min(biggest, Math.max(0, next - now()) + 5));
  }
  // An item leaves on time, also while the widget is paused or hidden. When the last one goes, one read is allowed after a quiet minute.
  function expire() {
    expiry = null;
    const items = live(state.items, now());
    if (items.length === state.items.length) { arm(); return; }
    set({ items });
    if (!items.length && retry === null) {
      retry = schedule(() => { retry = null; void ensure(); }, Math.max(0, (state.readAt ?? 0) + quiet - now()) + 5);
    }
  }

  /** The feed becomes what is shown only when it is newer than what is shown and was not overtaken by a confirmed change. */
  function adopt(feed, mark) {
    if (disposed || mark !== epoch) return false;
    if (state.generatedAt && feed.generatedAt && Date.parse(feed.generatedAt) < Date.parse(state.generatedAt)) return false;
    // An unavailable service says nothing about the messages already shown: they stay, marked as not confirmed, until they expire or a read succeeds.
    if (feed.state === "unavailable" && live(state.items, now()).length) { failedAt = now(); set({ loading: false, failure: "error" }); return true; }
    failedAt = 0; outdated = false;
    set({ server: feed.state, items: live(feed.items, now()).filter(item => !gone.has(item.id)), generatedAt: feed.state === "unavailable" ? state.generatedAt : feed.generatedAt, readAt: now(), failure: null, loading: false });
    return true;
  }
  function fail(error) {
    failedAt = now();
    set({ loading: false, failure: error === "old" ? "old" : offline(error) ? "offline" : "error" });
  }

  function load() {
    if (reading) return reading;
    if (held()) return Promise.resolve();
    const mark = readingEpoch = epoch;
    set({ loading: state.server === null });
    reading = (async () => {
      try {
        const result = await call("homeBriefing", {});
        if (disposed) return;
        if (result?.refused) {
          const { status, retryAfterSeconds } = result.refused;
          if ([404, 405, 501].includes(status)) fail("old");
          else { if (status === 429 || status === 503) hold(retryAfterSeconds); fail(new Error("error")); }
          return;
        }
        let feed;
        try { feed = parseBriefing(result); } catch { fail(new Error("error")); return; }
        if (!adopt(feed, mark)) set({ loading: false });
      } catch (error) { if (!disposed) fail(error); }
      finally { reading = null; }
    })();
    return reading;
  }

  /** Read when the widget is shown: not when the memory copy is still good, and not straight after a failure. */
  function ensure() {
    if (disposed) return Promise.resolve();
    // A read that began before a refusal is dropped when it lands, so one more follows it.
    if (reading) return outdated && readingEpoch !== epoch ? reading.then(ensure) : reading;
    const age = state.readAt === null ? Infinity : now() - state.readAt;
    if (!outdated && age < (state.items.length ? fresh : quiet) || failedAt && now() - failedAt < afterFailure) return Promise.resolve();
    return load();
  }

  /** The server refused a follow-up about a message held here: however young the copy is, it is read again, and a read already under way
   * is dropped. A page on screen does not wait for another visit; with none, the next `ensure` reads. */
  function outdate() {
    outdated = true; epoch++;
    if (listeners.size > passives.size && awake()) void ensure();
  }

  /** The owner asked for a new look. One request whose answer carries the current briefing: no second read. Again only after the pause the server names. */
  function refresh() {
    if (disposed) return Promise.resolve();
    if (refreshing) return refreshing;
    if (now() < state.coolUntil) return Promise.resolve();
    set({ refreshing: true, notice: "" });
    const mark = epoch;
    refreshing = (async () => {
      let wait = 0, kind = null, base = null;
      try {
        const result = await call("homeBriefingRefresh", {});
        if (disposed) return;
        if (result?.refused) {
          const { status, retryAfterSeconds } = result.refused;
          const named = Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0 ? Math.min(longest, retryAfterSeconds * 1000) : 0;
          if (status === 429) { set({ notice: limiting }); kind = "limited"; wait = Math.max(afterFailure, named); }
          else if (status === 404 || status === 405) { fail("old"); kind = "old"; }
          else { set({ notice: status === 503 ? "Jarvis could not look again right now." : "Jarvis could not look again. Try again shortly." }); kind = "refused"; wait = status === 503 ? Math.max(afterFailure, named) : afterFailure; }
        } else if (validRefresh(result)) {
          // What the server answers is what is true now, unless a newer change or read has overtaken it meanwhile.
          adopt(parseBriefing(result.current), mark);
          set({ notice: outcomes[result.outcome] });
          kind = result.outcome;
          if (kind === "queued" || kind === "coalesced") base = newest(result.current?.generatedAt, state.generatedAt, state.status?.generatedAt);
          // Never sooner than a moment after any answer, so a second click cannot repeat the request.
          wait = Math.max(between, result.retryAfterSeconds !== null ? Math.min(longest, result.retryAfterSeconds * 1000) : result.outcome === "queued" || result.outcome === "coalesced" ? between : afterFailure);
        } else { set({ notice: "Jarvis could not look again. Try again shortly." }); kind = "unconfirmed"; wait = afterFailure; }
      } catch (error) {
        if (disposed) return;
        // A request that got no answer may still have arrived, so it is not sent again at once.
        if (/^Offline\b|could not reach the server\.?$/i.test(String(error?.message ?? error))) { set({ notice: "Offline. Try again when connected." }); kind = "offline"; }
        else { set({ notice: "Jarvis could not confirm that request. It may still be queued. Wait a moment before asking again." }); kind = "unconfirmed"; wait = afterFailure; }
      } finally {
        refreshing = null;
        if (!disposed) {
          set({ refreshing: false, ...(kind ? { lastRefresh: { kind, at: now() } } : {}), ...(wait ? { coolUntil: now() + wait } : {}) });
          if (wait) { if (cool !== null) cancel(cool); cool = schedule(() => { cool = null; set({}); }, Math.min(biggest, wait + 5)); }
          if (kind === "queued" || kind === "coalesced") watch(base);
        }
      }
    })();
    return refreshing;
  }

  // ---- The owner-only status and the bounded watch after a request to look again. Every read here is a free GET; a refresh is never repeated.

  /** The latest of the given instants as milliseconds, or null when none is known. */
  function newest(...instants) {
    const known = instants.map(instantMs).filter(value => value !== null && Number.isFinite(value));
    return known.length ? Math.max(...known) : null;
  }
  const advanced = status => { const at = instantMs(status.generatedAt); return at !== null && (watchBase === null || at > watchBase); };

  /** One canonical briefing read when the status shows a newer assessment than the one on screen, even if the next run is paused or blocked.
   * Waits for a read already under way instead of starting a second one, and runs once per instant. */
  async function reloadFor(status) {
    const at = instantMs(status.generatedAt);
    if (at === null || reloadedFor === status.generatedAt) return;
    if (state.generatedAt && Date.parse(state.generatedAt) >= at) return;
    if (held()) return;
    reloadedFor = status.generatedAt;
    if (reading) await reading;
    if (disposed || (state.generatedAt && Date.parse(state.generatedAt) >= at)) return;
    failedAt = 0; epoch++;
    await load();
  }

  /** Reads the status, once at a time. Resolves with the status read, or why there was none; `null` when the answer was dropped as overtaken. */
  function readStatus(force = false) {
    if (disposed) return Promise.resolve(null);
    if (statusReading) return statusReading;
    if (held() || !force && (statusAt && now() - statusAt < statusFresh || statusFailedAt && now() - statusFailedAt < afterFailure)) return Promise.resolve(null);
    const seq = ++statusSeq;
    set({ statusLoading: true });
    statusReading = (async () => {
      let outcome = null;
      try {
        const result = await call("homeBriefingStatus", {});
        if (disposed || seq !== statusSeq) return null;
        if (result?.refused) {
          const { status, retryAfterSeconds } = result.refused;
          const old = [404, 405, 501].includes(status), transient = status === 429 || status === 503;
          statusFailedAt = now();
          // A wait the service named holds every read, the owner's Reload included; when it named none, only the usual pause applies and Reload stays allowed.
          if (transient) hold(retryAfterSeconds);
          set({ statusFailure: old ? "old" : "error" });
          outcome = { failure: old ? "old" : "error", transient, retryAfterSeconds: Number.isInteger(retryAfterSeconds) ? retryAfterSeconds : null };
        } else if (validStatus(result)) {
          const known = newest(state.status?.generatedAt, state.generatedAt);
          const at = instantMs(result.generatedAt);
          // An answer older than what is already known says nothing new: it is neither shown nor counted as progress.
          if (at !== null && known !== null && at < known) { outcome = { stale: true, status: result }; set({}); }
          else { statusAt = now(); statusFailedAt = 0; set({ status: result, statusFailure: null, ceilingHold: false }); outcome = { status: result }; await reloadFor(result); }
        } else { statusFailedAt = now(); set({ statusFailure: "error" }); outcome = { failure: "error", transient: false, retryAfterSeconds: null }; }
      } catch (error) {
        if (disposed || seq !== statusSeq) return null;
        statusFailedAt = now();
        const kind = offline(error) ? "offline" : "error";
        set({ statusFailure: kind });
        outcome = { failure: kind, transient: false, retryAfterSeconds: null };
      } finally {
        if (seq === statusSeq) statusReading = null;
        if (!disposed) set({ statusLoading: false });
      }
      return outcome;
    })();
    return statusReading;
  }

  function endWatch(end) {
    watchGen++;
    if (watchTimer !== null) cancel(watchTimer);
    watchTimer = null;
    set({ watching: false, ...(end ? { watchEnd: end } : {}) });
  }
  function stopWatch() { if (state.watching) endWatch("stopped"); }

  function watch(base) {
    if (disposed) return;
    if (listeners.size === passives.size) return;
    endWatch(null);
    watchBase = base; watchStep = 0; watchHint = 0;
    set({ watching: true, watchEnd: null });
    waitForNext();
  }
  function waitForNext() {
    if (watchStep >= polls.length) { endWatch("unconfirmed"); return; }
    const delay = Math.min(longestPoll, Math.max(polls[watchStep], watchHint * 1000));
    const generation = watchGen;
    watchTimer = schedule(() => { watchTimer = null; if (generation === watchGen) void tick(generation); }, delay);
  }
  async function tick(generation) {
    if (disposed || !state.watching) return;
    if (!awake()) { endWatch("stopped"); return; }
    watchStep++;
    const result = await readStatus(true);
    if (disposed || generation !== watchGen || !state.watching) return;
    if (result?.failure && !result.transient) { endWatch(result.failure); return; }
    watchHint = result?.retryAfterSeconds ?? result?.status?.retryAfterSeconds ?? 0;
    const status = result?.status;
    if (status && !result.stale) {
      if (advanced(status)) { endWatch("completed"); return; }
      if (status.run in settled) { endWatch(settled[status.run]); return; }
    }
    // Queued, running or idle with the same instant: not done yet, and never reported as done.
    waitForNext();
  }

  /** Saves the monthly ceiling for Home. Once: no retry after any answer or silence, and only against the revision last read.
   * @param {number|null} value */
  function saveCeiling(value) {
    if (disposed) return Promise.resolve();
    if (saving) return saving;
    const status = state.status;
    if (!status || state.statusFailure === "old" || state.ceilingHold || state.saving) return Promise.resolve();
    if (held()) { set({ ceilingNotice: "Jarvis asked the app to wait before saving again." }); return Promise.resolve(); }
    if (value !== null && !amountOf(value)) { set({ ceilingNotice: "Enter an amount from 0 to 1000 DKK, with at most four decimals." }); return Promise.resolve(); }
    // An older status read still on its way must not overwrite what this save answers.
    statusSeq++; statusReading = null; set({ statusLoading: false });
    set({ saving: true, ceilingNotice: "" });
    saving = (async () => {
      let notice = "", hold = false, refetch = false, adopted = null;
      try {
        const result = await call("homeBriefingSettings", { expectedRevision: status.revision, monthlyCeilingDkk: value });
        if (disposed) return;
        if (result?.refused) {
          const code = result.refused.status, current = result.refused.current;
          if (code === 409) {
            notice = "The budget was changed somewhere else. Showing the current values. Your entry is still here.";
            // The refusal names the current status: adopt it unless it is older than what is known, otherwise read it once. Never overwrite.
            const at = instantMs(current?.generatedAt), known = newest(state.status?.generatedAt, state.generatedAt);
            if (validStatus(current) && !(at !== null && known !== null && at < known)) {
              statusAt = now(); statusFailedAt = 0; adopted = current;
              set({ status: current, statusFailure: null, ceilingHold: false });
            } else refetch = true;
          }
          else if (code === 404 || code === 405) { set({ statusFailure: "old" }); notice = "This server does not support a Home budget."; }
          else if (code === 400 || code === 422) notice = "Jarvis did not accept that amount.";
          else { if (code === 429 || code === 503) hold(result.refused.retryAfterSeconds); notice = "Jarvis could not save the budget right now. Try again shortly."; }
        } else if (validStatus(result)) {
          statusAt = now(); statusFailedAt = 0; adopted = result;
          set({ status: result, statusFailure: null, ceilingHold: false });
          notice = result.monthlyCeilingDkk === value ? "Saved." : "Jarvis answered with a different budget than the one you entered. Check the value shown.";
        } else { notice = "Jarvis could not confirm the budget. Reload before saving again."; hold = true; }
      } catch (error) {
        if (disposed) return;
        if (/^Offline\b|could not reach the server\.?$/i.test(String(error?.message ?? error))) notice = "Offline. Try again when connected.";
        else { notice = "Jarvis could not confirm the budget. Reload before saving again."; hold = true; }
      } finally {
        saving = null;
        if (!disposed) set({ saving: false, ceilingNotice: notice, ...(hold ? { ceilingHold: true } : {}) });
      }
      if (disposed) return;
      if (refetch) await readStatus(true);
      else if (adopted) await reloadFor(adopted);
    })();
    return saving;
  }

  const forget = id => { gone.add(id); if (gone.size > remembered) gone.delete(gone.values().next().value); };

  /** Feedback or dismissal of one item, written once and applied only as the server confirms it. The answer is the canonical
   * briefing: the revision may change with a vote, and a stale revision comes back with the current briefing. */
  async function act(id, action) {
    const item = state.items.find(other => other.id === id);
    if (disposed || !item || state.pending[id] || action !== "dismiss" && item.feedback === action) return;
    // A read that began before this change must not overwrite it.
    epoch++;
    set({ pending: { ...state.pending, [id]: action }, notice: "" });
    let again = false;
    try {
      const result = await call("homeBriefingFeedback", { id, expectedRevision: item.revision, action });
      if (disposed) return;
      if (result?.refused) {
        const { status, current } = result.refused;
        if (status === 409) {
          let feed = null;
          try { feed = parseBriefing(current); } catch { /* no usable current briefing: read it once */ }
          epoch++;
          set({ notice: "That message changed. Showing the latest." });
          if (!feed || !adopt(feed, epoch)) again = true;
        }
        else if (status === 404 || status === 405) fail("old");
        else set({ notice: status === 429 ? limiting : status === 503 ? "Jarvis could not save that right now. Try again shortly." : "Could not save that. Try again." });
      } else {
        let feed = null;
        try { feed = parseBriefing(result); } catch { /* not the feed: read it once */ }
        if (feed && action === "dismiss") { forget(id); onDismissed(id); }
        epoch++;
        if (!feed || !adopt(feed, epoch)) again = true;
      }
    } catch { if (!disposed) set({ notice: "Could not save that. Try again." }); }
    finally {
      if (!disposed) { const { [id]: _done, ...pending } = state.pending; set({ pending }); }
    }
    if (again && !disposed) { epoch++; await load(); }
    // A dismissal can change what the status says ("you dismissed the latest messages"); read it once, free, only where it is already shown.
    if (action === "dismiss" && state.status && !disposed) void readStatus(true);
  }

  /** Before a follow-up: the message must still be in the server's current briefing. Reads once when the memory copy is old or outdated.
   * Returns the message as it is now, or null when it is gone, says something else than the owner pressed on, or cannot be confirmed. */
  async function confirm(id) {
    const seen = state.items.find(other => other.id === id);
    await ensure();
    const item = state.items.find(other => other.id === id);
    const reworded = seen && item && (item.headline !== seen.headline || item.body !== seen.body);
    return item && !reworded && !outdated && followUpReady(state, item, now()) ? item : null;
  }

  return {
    getState: () => state,
    // A passive listener (the handoff's own) keeps no watch alive: only a page that shows the status does.
    subscribe(listener, { passive = false } = {}) {
      listeners.add(listener);
      if (passive) passives.add(listener);
      return () => { listeners.delete(listener); passives.delete(listener); if (listeners.size === passives.size) stopWatch(); };
    },
    ensure, refresh, act, confirm, outdate, retry: () => { if (held()) return Promise.resolve(); failedAt = 0; epoch++; return load(); },
    readStatus: force => readStatus(force === true), saveCeiling,
    setPaused: paused => set({ paused }),
    notify: notice => set({ notice }),
    dismissNotice: () => set({ notice: "" }),
    dispose() {
      disposed = true; watchGen++; statusSeq++;
      for (const handle of [expiry, cool, retry, watchTimer, holdTimer]) if (handle !== null) cancel(handle);
      listeners.clear();
    },
  };
}

/** The message Home hands to a Chat follow-up: exactly the item that was open when the owner asked, frozen so no later item replaces it. */
export function createHandoff(onChange = () => {}) {
  /** @type {{id:string,revision:string,headline:string,body:string,changed?:boolean}|null} */
  let frozen = null, selections = 0;
  const listeners = new Set();
  const emit = () => { for (const listener of [...listeners]) listener(); onChange(); };
  return {
    get: () => frozen,
    /** Counts selections: a vote moves the same selection to a new revision, only `begin` makes a new one. */
    selection: () => selections,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    begin(item) { selections++; frozen = Object.freeze({ id: item.id, revision: item.revision, headline: item.headline, body: item.body }); emit(); },
    /** A vote changes the revision of the same message. The follow-up moves to it only when the words are exactly the same.
     * When a successful read no longer has those words, the selection stays, marked `changed`: its old reference is refused by the
     * server, so Dan's words never go without the message he chose unless he removes it. */
    reconcile(items, answered = false) {
      if (!frozen) return;
      const found = items.find(item => item.id === frozen.id);
      const same = !!found && found.headline === frozen.headline && found.body === frozen.body;
      const revision = same ? found.revision : frozen.revision;
      // Offline, held or unavailable says nothing new about the message.
      const changed = answered ? !same : !!frozen.changed;
      if (revision === frozen.revision && changed === !!frozen.changed) return;
      const { changed: _was, ...kept } = frozen;
      frozen = Object.freeze({ ...kept, revision, ...(changed ? { changed } : {}) });
      emit();
    },
    /** With a selection number, clears only that selection: a newer one chosen meanwhile stays. */
    clear(selection) { if (frozen && (selection === undefined || selection === selections)) { frozen = null; emit(); } },
    /** Lets go of the selection only when it is this message, whichever revision it holds: another message the owner chose stays. */
    clearMessage(id) { if (frozen && frozen.id === id) { frozen = null; emit(); } },
  };
}

// One store and one handoff for the signed-in owner. Another owner starts empty: nothing is carried across.
let owned = null;
const followListeners = new Set();
const announce = () => { for (const listener of [...followListeners]) listener(); };
/** The frozen message of a Chat follow-up in progress for the signed-in owner, or null. A composer shows it so the owner sees what the follow-up is about. */
export const currentFollowUp = () => owned?.handoff.get() ?? null;
export const forgetFollowUp = selection => owned?.handoff.clear(selection);
/** The server called a follow-up's message stale or unavailable, so Home reads again before it shows or sends it. */
export const outdateBriefing = () => owned?.store.outdate();
/** A Voice call named this message and it went stale or unavailable: no follow-up for that message stays selected, so nothing later carries it. */
export const forgetFollowUpOf = id => { owned?.handoff.clearMessage(id); outdateBriefing(); };
/** Which selection the follow-up is, for `forgetFollowUp`, so a turn forgets its own message and never a newer one. */
export const followUpSelection = () => owned?.handoff.selection() ?? 0;
/** The exact reference a Chat turn carries for that owner, or null. Never another owner's.
 * @param {string|null} owner */
export function followUpRef(owner) {
  const frozen = owner && owned?.owner === owner ? owned.handoff.get() : null;
  return frozen ? { id: frozen.id, revision: frozen.revision } : null;
}
export function subscribeFollowUp(listener) { followListeners.add(listener); return () => followListeners.delete(listener); }
/** @param {string} owner @param {(operation:string,input:object)=>Promise<any>} call */
export function briefingFor(owner, call) {
  if (owned?.owner !== owner) {
    owned?.store.dispose();
    // A dismissed message is let go, so a later Chat turn does not carry it and get refused.
    const handoff = createHandoff(announce), store = createBriefingStore({ call, onDismissed: handoff.clearMessage });
    store.subscribe(() => {
      const { items, server, failure } = store.getState();
      handoff.reconcile(items, failure === null && (server === "ready" || server === "empty"));
    }, { passive: true });
    owned = { owner, store, handoff };
    announce();
  }
  return owned;
}
/** Forget the owner's briefing, such as on sign-out. */
export function forgetBriefing() { owned?.store.dispose(); owned = null; announce(); }
