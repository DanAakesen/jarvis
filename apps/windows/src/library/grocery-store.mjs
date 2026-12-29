// Windows' side of the shared grocery list: Jarvis' last answer plus this PC's own edits.
// Jarvis owns the queue to the iPhone. Each edit has one requestId, so sending it again never queues it twice, and this PC keeps it
// until Apple confirmed it or Dan dismissed what happened instead, because Jarvis lists only its newest results.
import { groceryChangeBody, parseGroceries } from "../../shared/groceries.mjs";

/** @typedef {import("./grocery-types").GroceryState} GroceryState */
/** @typedef {import("./grocery-types").GroceryEntry} GroceryEntry */
/** @typedef {import("./grocery-types").GroceryKind} GroceryKind */
/** @typedef {import("./grocery-types").GrocerySnapshot} GrocerySnapshot */

const retryDelays = [3000, 10000, 30000, 60000];
// Jarvis may not have these yet.
const isUnsent = entry => entry.phase === "waiting" || entry.phase === "sending" || entry.phase === "unconfirmed";
// `lookup` sends an edit Jarvis already answered once more, only to ask what became of it.
const sendable = entry => entry.phase === "waiting" || entry.phase === "unconfirmed" || !!entry.lookup;
const body = ({ linkId, requestId, kind, itemId, title, expectedRevision, afterRequestId }) => ({ linkId, requestId, kind, ...(itemId ? { itemId } : {}),
  ...(title !== undefined ? { title } : {}), ...(expectedRevision ? { expectedRevision } : {}), ...(afterRequestId ? { afterRequestId } : {}) });
const messageOf = error => error instanceof Error && error.message ? error.message : "Jarvis could not be reached.";

const problemText = {
  conflict: "Changed in Apple first, so this was not applied.",
  failed: "Apple Reminders did not save this.",
  uncertain: "The iPhone could not confirm this.",
  moved: "The linked list changed before the iPhone confirmed this. Check Apple Reminders.",
  unlinked: "The list was unlinked before the iPhone confirmed this. Check Apple Reminders.",
  unknown: "Jarvis cannot say whether this was saved. Check Apple Reminders.",
};
const outcomeText = (status, kind) => status === "uncertain" && kind === "add" ? "The iPhone could not confirm this. Check Apple Reminders before adding it again." : problemText[status];
// Adding again after an unknown outcome could put the item on the list twice.
const repeatable = (status, kind) => !(kind === "add" && (status === "uncertain" || status === "unknown"));
const staleLink = link => link ? "The linked list changed, so this was not sent." : "The list was unlinked, so this was not sent.";
const brokenChain = "The change before it did not go through, so this was not sent.";
const tooLong = "Too long for Jarvis, so it was not saved.";
const refusals = {
  grocery_link_changed: "The linked list changed, so this was not sent.",
  grocery_payload_too_large: tooLong,
};
const refusalText = ({ status, message }) => refusals[message] ?? (status === 413 ? tooLong : "Jarvis did not accept this change.");
const queueFull = "The iPhone has too many changes waiting. This PC keeps the rest and sends them when there is room.";

/** Where one of this PC's edits stands after an answer from Jarvis: what is kept of it, if anything. */
function followUp(entry, change, link) {
  if (change) {
    // Settled by a later confirmed edit: nothing is left to warn about, and its own outcome is not called saved.
    if (change.status === "confirmed" || change.superseded) return [];
    const held = { ...entry, sent: true, lookup: false };
    return [change.status === "pending" ? { ...held, phase: "accepted" } : { ...held, phase: "settled", status: change.status }];
  }
  if (link?.id !== entry.linkId) {
    // Nothing is asked about another list. What may have reached Jarvis may also have reached the old one.
    const maybe = entry.phase === "accepted" || entry.sent && isUnsent(entry);
    return [maybe ? { ...entry, phase: "settled", status: link ? "moved" : "unlinked", lookup: false } : { ...entry, lookup: false }];
  }
  // Only an answered edit leaves Jarvis' list, and one not confirmed may have been resolved or superseded as it left: ask once.
  const unsettled = entry.phase === "settled" && ["conflict", "failed", "uncertain"].includes(entry.status);
  return [entry.phase === "accepted" || unsettled && !entry.final ? { ...entry, lookup: true } : entry];
}

/** Items with their unconfirmed changes laid over them, adds still on their way, and the changes that are not confirmed. */
export function groceryView({ data, outbox, hidden }) {
  const link = data?.link ?? null, items = data?.items ?? [];
  const known = new Set((data?.changes ?? []).map(change => change.requestId));
  const server = (data?.changes ?? []).filter(change => change.status !== "confirmed" && !change.superseded && !hidden.includes(change.requestId));
  const local = outbox.filter(entry => !known.has(entry.requestId));
  const onThisList = entry => !data || entry.linkId === link?.id;
  // In Jarvis' queue order, with what it does not have yet after it: the last one for a row is the one a new edit follows.
  const active = [
    ...server.filter(change => change.status === "pending").map(change => ({ ...change, phase: "pending" })),
    ...local.filter(entry => isUnsent(entry) && onThisList(entry)),
  ];
  const rows = items.map(item => {
    const chain = active.filter(change => change.itemId === item.id);
    let shownTitle = item.title, shownDone = item.completed;
    for (const change of chain) {
      if (change.kind === "rename") shownTitle = change.title ?? shownTitle;
      else shownDone = change.kind === "complete";
    }
    // `change` is the newest one Dan sees; a further edit follows it.
    return { ...item, change: chain.at(-1), checking: chain.some(change => change.kind === "complete" || change.kind === "reopen"), shownTitle, shownDone };
  });
  const titleOf = change => change.title ?? items.find(item => item.id === change.itemId)?.title ?? change.name ?? "";
  const applicable = change => change.kind === "add" || items.some(item => item.id === change.itemId);
  const problems = [
    ...server.filter(change => change.status !== "pending").map(change => ({
      requestId: change.requestId, kind: change.kind, title: titleOf(change), message: outcomeText(change.status, change.kind),
      retry: link?.status === "linked" && applicable(change) && repeatable(change.status, change.kind),
    })),
    ...local.filter(entry => entry.phase === "refused" || entry.phase === "settled" || isUnsent(entry) && !onThisList(entry)).map(entry => ({
      requestId: entry.requestId, kind: entry.kind, title: titleOf(entry),
      message: entry.phase === "settled" ? outcomeText(entry.status, entry.kind) : entry.phase === "refused" && entry.reason ? entry.reason : staleLink(link),
      list: entry.linkId !== link?.id ? entry.listName : undefined,
      retry: link?.status === "linked" && entry.linkId === link.id && applicable(entry) && repeatable(entry.status, entry.kind),
    })),
  ];
  // An add that left Jarvis' list before this PC saw what became of it stays shown until it has asked.
  const asking = local.filter(entry => entry.phase === "accepted" && entry.kind === "add").map(entry => ({ ...entry, phase: "checking" }));
  return {
    open: rows.filter(row => !row.completed),
    done: rows.filter(row => row.completed),
    adds: [...active.filter(change => change.kind === "add"), ...asking],
    problems,
    waiting: active.length,
  };
}

/** True when the item being renamed now shows something Dan had not seen when he started, so saving needs his word. */
export function editOutdated(state) {
  const edit = state.edit;
  if (!edit) return false;
  const view = groceryView(state);
  const row = [...view.open, ...view.done].find(candidate => candidate.id === edit.itemId);
  return !!row && (row.shownTitle !== edit.title || !!row.change && row.change.requestId !== edit.after);
}

/** Restores the sealed copy of an earlier run. An edit that was on its way may or may not have arrived, so it is sent again with the same id. */
function restored(saved) {
  if (!saved || saved.v !== 1) return null;
  const data = saved.data ? parseGroceries(saved.data) : null;
  const outbox = (Array.isArray(saved.outbox) ? saved.outbox : []).flatMap(entry =>
    entry && groceryChangeBody(body(entry)) && ["waiting", "sending", "unconfirmed", "refused", "accepted", "settled"].includes(entry.phase)
      ? [{ ...entry, phase: entry.phase === "sending" ? "unconfirmed" : entry.phase }] : []);
  return { data, readAt: data ? Number(saved.readAt) || 0 : 0, outbox, hidden: (Array.isArray(saved.hidden) ? saved.hidden : []).filter(id => typeof id === "string") };
}

/**
 * One store per signed-in owner. A store of an earlier owner is stopped and its late answers are dropped.
 * @param {{account?: string|null, api?: {workspace: (operation: string, input?: Record<string, unknown>) => Promise<any>}|null, newId?: () => string, now?: () => number,
 *   online?: () => boolean, hidden?: () => boolean, timers?: {setTimeout: (run: () => void, ms: number) => any, clearTimeout: (id: any) => void}}} [options]
 */
export function createGroceryStore({ account = null, api = null, newId = () => crypto.randomUUID(), now = () => Date.now(),
  online = () => typeof navigator === "undefined" || navigator.onLine !== false,
  hidden = () => typeof document !== "undefined" && document.hidden,
  timers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: id => clearTimeout(id) } } = {}) {
  /** @type {GrocerySnapshot} */
  let state = { available: !!api && !!account, loaded: false, data: null, readAt: 0, saved: false, reading: false, refreshing: false, error: "",
    unsupported: false, outbox: [], hidden: [], unkept: false, view: "tasks", viewDraft: null, addText: "", addLinkId: null, edit: null };
  const listeners = new Set();
  let life = 0, issued = 0, applied = 0, watchers = 0, failures = 0, woke = -Infinity, again = false, held = false;
  let reading = null, flushing = null, retryTimer, pollTimer;
  let writing = Promise.resolve(), written = "", unreadable = false;

  function set(patch) {
    state = { ...state, ...patch };
    listeners.forEach(run => run());
  }
  const patchEntry = (requestId, patch) => set({ outbox: state.outbox.map(entry => entry.requestId === requestId ? { ...entry, ...patch } : entry) });

  function persist() {
    if (!state.available || !state.loaded) return Promise.resolve();
    // A copy that could not be read is not overwritten: it may still hold edits.
    if (unreadable) { if (!state.unkept) set({ unkept: true }); return Promise.resolve(); }
    const value = { v: 1, data: state.data, readAt: state.readAt, outbox: state.outbox, hidden: state.hidden };
    const text = JSON.stringify(value);
    if (text === written) return writing;
    written = text;
    writing = writing.then(() => api.workspace("saveLocal", { owner: account, key: "grocery-edit", value })).then(
      () => { if (state.unkept) set({ unkept: false }); },
      () => { written = ""; set({ unkept: true }); });
    return writing;
  }

  /** An answer from Jarvis, and what it says about this PC's own edits. */
  function apply(data, order) {
    if (order <= applied) return;
    applied = order;
    const listed = new Map(data.changes.map(change => [change.requestId, change]));
    set({ data, readAt: now(), saved: false, error: "", unsupported: false,
      outbox: state.outbox.flatMap(entry => followUp(entry, listed.get(entry.requestId), data.link)),
      hidden: state.hidden.filter(id => listed.has(id)) });
    void persist();
  }

  /** `hold` keeps polls from resending before the back-off has passed, after a send was not taken. */
  function retryLater(hold = false) {
    held ||= hold;
    if (retryTimer !== undefined) return;
    const epoch = life;
    retryTimer = timers.setTimeout(() => {
      retryTimer = undefined;
      held = false;
      if (epoch === life && online()) void read();
    }, retryDelays[Math.min(failures++, retryDelays.length - 1)]);
  }

  function read() {
    if (!state.available || !state.loaded) return Promise.resolve();
    if (reading) { again = true; return reading; }
    const epoch = life, order = ++issued;
    set({ reading: true });
    reading = (async () => {
      try {
        const value = await api.workspace("groceries", {});
        if (epoch !== life) return;
        if (value?.refused) {
          set({ unsupported: true, error: "", saved: !!state.data });
          return;
        }
        const data = parseGroceries(value);
        if (!data) throw new Error("Jarvis returned an incomplete grocery list. Refresh to try again.");
        apply(data, order);
        if (!state.outbox.some(sendable)) failures = 0;
        void flush();
      } catch (error) {
        if (epoch !== life) return;
        set({ error: messageOf(error), saved: !!state.data });
        if (state.outbox.some(sendable)) retryLater();
      } finally {
        if (epoch === life) {
          reading = null;
          set({ reading: false });
          if (again) { again = false; void read(); }
        }
      }
    })();
    return reading;
  }

  function flush() {
    if (flushing) return flushing;
    const epoch = life;
    flushing = (async () => {
      while (epoch === life && state.loaded && !state.unsupported && !held && online()) {
        const entry = state.outbox.find(sendable);
        if (!entry) return;
        const link = state.data?.link;
        const lookup = !!entry.lookup, sentBefore = !!entry.sent;
        // Never retarget: an edit made on one list is not sent to another.
        if (state.data && link?.id !== entry.linkId) {
          patchEntry(entry.requestId, sentBefore ? { phase: "settled", status: link ? "moved" : "unlinked", lookup: false } : { phase: "refused", reason: staleLink(link) });
          void persist();
          continue;
        }
        const previous = entry.afterRequestId && state.outbox.find(other => other.requestId === entry.afterRequestId);
        const followed = state.data?.changes.find(change => change.requestId === entry.afterRequestId)?.status;
        // A follow-up that never left is not sent past a change that did not happen. One that may have is Jarvis' to answer.
        if (!sentBefore && (previous && (previous.phase === "refused" || previous.phase === "settled") || ["conflict", "failed", "uncertain"].includes(followed))) {
          patchEntry(entry.requestId, { phase: "refused", reason: brokenChain });
          void persist();
          continue;
        }
        if (!lookup) {
          patchEntry(entry.requestId, { phase: "sending", sent: true });
          await persist(); // The requestId is on this PC before it can reach Jarvis.
          if (epoch !== life) return;
        }
        try {
          const value = await api.workspace("groceryChange", body(entry));
          if (epoch !== life) return;
          if (value?.refused) {
            const { status, message } = value.refused;
            // A full queue, or a server without the route, stored nothing: the edit stays here and goes later.
            if (status === 404 || status === 501 || status === 429 && !lookup) {
              if (!lookup) patchEntry(entry.requestId, { phase: "waiting", sent: sentBefore, reason: status === 429 ? queueFull : "" });
              if (status !== 429) set({ unsupported: true, saved: !!state.data });
              void persist();
              retryLater(true);
              return;
            }
            // Refusing a repeat does not say what became of the first send.
            patchEntry(entry.requestId, lookup || sentBefore && status === 409
              ? { phase: "settled", status: message === "grocery_link_changed" ? "moved" : "unknown", lookup: false }
              : { phase: "refused", reason: refusalText(value.refused) });
            void persist();
            void read();
            continue;
          }
          const data = parseGroceries(value);
          if (!data) throw new Error("Jarvis returned an incomplete answer.");
          apply(data, ++issued);
          // Jarvis names the request it answers, and what it says to a lookup no longer changes.
          if (!data.changes.some(change => change.requestId === entry.requestId)) {
            const kept = state.outbox.find(other => other.requestId === entry.requestId);
            if (kept && kept.phase !== "settled") patchEntry(entry.requestId, { phase: "settled", status: "unknown", lookup: false });
          } else if (lookup) patchEntry(entry.requestId, { lookup: false, final: true });
          void persist();
          failures = 0;
        } catch (error) {
          if (epoch !== life) return;
          // A read may have listed it meanwhile; then only this reply was lost.
          if (state.outbox.find(other => other.requestId === entry.requestId)?.phase === "sending") patchEntry(entry.requestId, { phase: "unconfirmed", reason: messageOf(error) });
          void persist();
          retryLater(true);
          return;
        }
      }
    })().finally(() => { if (epoch === life) flushing = null; });
    return flushing;
  }

  function schedulePoll() {
    if (pollTimer !== undefined) timers.clearTimeout(pollTimer);
    pollTimer = undefined;
    if (!watchers) return;
    const fast = groceryView(state).waiting > 0 || now() - woke < 30000;
    const epoch = life;
    pollTimer = timers.setTimeout(() => {
      pollTimer = undefined;
      if (epoch !== life) return;
      void (hidden() ? Promise.resolve() : read()).then(() => { if (epoch === life) schedulePoll(); });
    }, fast ? 5000 : 30000);
  }

  /** Asks the iPhone to sync (best effort), then reads what Jarvis has. */
  async function refresh() {
    const epoch = life, link = state.data?.link;
    held = false;
    set({ refreshing: true });
    if (link && state.available) {
      woke = now();
      try {
        const value = await api.workspace("groceryRefresh", { linkId: link.id });
        const data = value && !value.refused ? parseGroceries(value) : null;
        if (epoch === life && data) apply(data, ++issued);
      } catch { /* The read below says what is wrong with the connection. */ }
    }
    if (epoch !== life) return;
    await read();
    if (epoch !== life) return;
    set({ refreshing: false });
    schedulePoll();
  }

  /** An open view with a list not synced for a minute asks the iPhone once; otherwise it just keeps polling. */
  function freshen() {
    const link = state.data?.link;
    if (watchers && link?.status === "linked" && !state.saved && now() - woke > 60000 && now() - (link.syncedAt ? Date.parse(link.syncedAt) : 0) > 60000) void refresh();
    else schedulePoll();
  }

  function rowOf(itemId) {
    const { open, done } = groceryView(state);
    return [...open, ...done].find(row => row.id === itemId);
  }

  /**
   * Records one edit against the exact linked list and last confirmed item revision, then hands it to Jarvis.
   * An edit of an item that already shows a pending change follows that change, because it is what Dan saw.
   */
  function submit(kind, { itemId, title } = {}) {
    const link = state.data?.link;
    if (!state.loaded || !link || link.status !== "linked") return false;
    let row;
    if (kind !== "add") {
      row = rowOf(itemId);
      if (!row) return false;
    }
    /** @type {GroceryEntry} */
    const entry = { requestId: newId(), linkId: link.id, listName: link.name, kind, phase: "waiting",
      ...(row ? { itemId: row.id, name: row.shownTitle, expectedRevision: row.revision, ...(row.change ? { afterRequestId: row.change.requestId } : {}) } : {}),
      ...(title !== undefined ? { title } : {}) };
    if (!groceryChangeBody(body(entry))) return false;
    held = false;
    set({ outbox: [...state.outbox, entry] });
    void persist();
    void flush();
    schedulePoll();
    return true;
  }

  return {
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    async start() {
      const epoch = ++life;
      reading = flushing = null;
      held = false;
      if (!state.available) { set({ loaded: true }); return; }
      if (!state.loaded) {
        try {
          const saved = restored(await api.workspace("loadLocal", { owner: account, key: "grocery-edit" }));
          if (epoch !== life) return;
          set({ loaded: true, ...(saved ? { ...saved, saved: !!saved.data } : {}) });
        } catch {
          if (epoch !== life) return;
          unreadable = true;
          set({ loaded: true, error: "Grocery changes saved on this PC could not be read." });
        }
      }
      if (watchers || state.outbox.some(sendable)) await read();
      if (epoch === life) freshen();
    },
    stop() {
      life++;
      reading = flushing = null;
      again = false;
      for (const timer of [retryTimer, pollTimer]) if (timer !== undefined) timers.clearTimeout(timer);
      retryTimer = pollTimer = undefined;
    },
    /** While a grocery view is open the list is kept fresh. */
    watch() {
      watchers++;
      const epoch = life;
      void read().then(() => { if (epoch === life) freshen(); });
      return () => { watchers--; if (!watchers) schedulePoll(); };
    },
    /** Something may have changed: the window came back, the network did, or a Chat or Voice turn ended. */
    wake() {
      held = false;
      if (watchers || state.outbox.some(sendable)) void read();
    },
    read,
    refresh,
    /** @param {"tasks"|"groceries"} view @param {string|null} [draftId] the task open on the Tasks page when the view was chosen */
    show(view, draftId = null) { set({ view, viewDraft: draftId }); },
    setAddText(addText) {
      set({ addText, addLinkId: addText && state.addText ? state.addLinkId : state.data?.link?.id ?? null });
    },
    add() {
      const title = state.addText.trim();
      if (!title || !submit("add", { title })) return false;
      set({ addText: "", addLinkId: null });
      return true;
    },
    startEdit(itemId) {
      const row = rowOf(itemId);
      if (row && state.data?.link?.status === "linked") set({ edit: { itemId, linkId: state.data.link.id, text: row.shownTitle, title: row.shownTitle, after: row.change?.requestId } });
    },
    setEditText(text) { if (state.edit) set({ edit: { ...state.edit, text } }); },
    cancelEdit() { set({ edit: null }); },
    /** Saves the rename. Something newer than what Dan opened is only replaced when `replace` says he saw it. */
    saveEdit(replace = false) {
      const edit = state.edit, row = edit && rowOf(edit.itemId);
      if (!edit || !row) return false;
      const title = edit.text.trim();
      if (edit.text === edit.title || title === row.shownTitle) { set({ edit: null }); return true; }
      if (!title || editOutdated(state) && !replace) return false;
      if (!submit("rename", { itemId: row.id, title })) return false;
      set({ edit: null });
      return true;
    },
    /** An item removed from this list while it was being renamed can still be kept, as a new item Dan asks for. */
    addEdit() {
      const title = state.edit?.text.trim();
      if (!title || state.edit?.linkId !== state.data?.link?.id || !submit("add", { title })) return false;
      set({ edit: null });
      return true;
    },
    toggle(itemId) {
      const row = rowOf(itemId);
      return !!row && submit(row.shownDone ? "reopen" : "complete", { itemId });
    },
    /** A change that did not happen is tried again as a new request against what is on screen now. */
    retry(requestId) {
      const problem = groceryView(state).problems.find(candidate => candidate.requestId === requestId);
      if (!problem?.retry) return false;
      const change = state.outbox.find(entry => entry.requestId === requestId) ?? state.data?.changes.find(candidate => candidate.requestId === requestId);
      const local = state.outbox.filter(entry => entry.requestId !== requestId);
      const hiddenIds = [...state.hidden, requestId];
      const before = { outbox: state.outbox, hidden: state.hidden };
      set({ outbox: local, hidden: hiddenIds });
      const sent = submit(change.kind, { itemId: change.itemId, ...(change.kind === "add" || change.kind === "rename" ? { title: change.title } : {}) });
      if (!sent) set(before);
      void persist();
      return sent;
    },
    dismiss(requestId) {
      set({ outbox: state.outbox.filter(entry => entry.requestId !== requestId), hidden: [...state.hidden, requestId] });
      void persist();
    },
    /** Edits that exist only on this PC and Jarvis has not accepted. */
    unsent: () => state.outbox.filter(isUnsent).length,
  };
}
