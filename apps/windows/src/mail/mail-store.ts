import { createMailCache, detailKey, FRESH_MS, MANUAL_GAP_MS, type MailCache } from "./mail-cache.ts";
import { createConfirmed, hasUnread, showing, withUnread } from "./mail-unread.ts";
import { needsRecovery, outcomeOf, RECOVER_COOLDOWN_MS, settleBodies, settleRecovery, type Recovery } from "./recover.ts";
import { MailError, folderNames, isContentError, partial, type ActionKind, type ActionResult, type Detail, type FolderId, type Label, type MailAdapter, type Page, type Place, type Reread, type Status, type Thread } from "./mail-types.ts";

/**
 * The Mail list, the open conversation and the actions on them. Folder membership always comes from the service; an action
 * moves a row at once and is put back if the service refuses, is unsure, or reports a conflict. Every answer is checked
 * against the account and the view it was asked for, so nothing from a previous account or folder lands on the screen.
 *
 * Unread is the conversation's own `unread` flag. `items` holds every loaded row; the Unread view shows `visibleItems(state)`,
 * so a row that was read stays loaded (and comes back at once if it is marked unread again) but is only shown while unread.
 * Reading never writes: opening a conversation, scrolling, summarizing and drafting send no action, so the read state stays
 * as Gmail holds it. Only Mark as read and Mark as unread (toolbar, reader or bulk) change it, and each names the conversation
 * and its revision, so the service changes the whole conversation.
 *
 * A list read that Gmail refuses for now keeps the rows on screen, says so quietly, and is read again once by itself when the
 * pause ends (while the window is visible); a second failure leaves the list as it is with a Retry. An opened conversation is
 * treated the same way, one conversation at a time: reads of it are joined, kept a few seconds in memory, held back during a
 * pause, and read once by itself only if it is still the open one.
 *
 * A conversation the service reads but cannot show whole (a damaged part) is a typed `content` failure: it has no wait, no countdown and no
 * automatic read. Mail remembers it per revision in memory, so opening, scrolling back and reopening ask Gmail nothing more; a changed revision or
 * Retry reads again. It never holds the account, so other conversations open as usual, and a real rate limit still waits as Gmail asked.
 */
export type Phase = "loading" | "ready" | "reconnect" | "unavailable" | "not_connected" | "error";
export type MailState = {
  phase: Phase; error: string; status: Status | null; accountId: string | null; labels: Label[];
  place: Place; query: string; unreadOnly: boolean;
  items: Thread[]; nextCursor: string | null; syncCursor: string | null; stale: boolean; fetchedAt: string | null;
  /** The list may be missing results (the mirror is still syncing, or a search term was left out), so an empty list must not say nothing exists. */
  partial: boolean;
  list: "idle" | "loading" | "more" | "error"; listError: string;
  /** While Gmail asks for a pause: when Mail reads the list again by itself (the clock of the store). Null when nothing is scheduled. */
  retryAt: number | null;
  selected: string[]; openId: string | null; detail: Detail | null; detailState: "idle" | "loading" | "error"; detailError: string;
  /** The open conversation was read and a part of it cannot be shown whole. It is not read again by itself: only Retry asks again, and a changed revision does. */
  detailContent: boolean;
  /** While Gmail asks for a pause on the open conversation: when it is read again by itself. Null when nothing is scheduled. */
  detailRetryAt: number | null;
  /** The last explicit "read this message again" for the open conversation, and where it stands. `failed` carries the reason in `error`; nothing here is ever retried by itself. */
  recovery: Recovery | null;
  /** When the service will read the open conversation's truncated messages again (one read a minute per conversation, or as long as it asked after a deferred read); until then asking changes nothing, so the control waits. Null when it may be asked. */
  recoverAt: number | null;
  notice: { text: string; tone: "info" | "bad" } | null;
};
/** The rows the list shows: all of them, or in the Unread view the ones whose flag says unread. */
export const visibleItems = (state: Pick<MailState, "items" | "unreadOnly">) => showing(state.items, state.unreadOnly);
export type ActionOutcome = { applied: number; unchanged: number; refused: number; undo: { action: ActionKind; items: { threadId: string; expectedRevision: string }[]; labelId?: string } | null; text: string };

const inverse: Partial<Record<ActionKind, ActionKind>> = { read: "unread", unread: "read", star: "unstar", unstar: "star", important: "unimportant", unimportant: "important", archive: "inbox", inbox: "archive", spam: "unspam", unspam: "spam", trash: "restore", restore: "trash", add_label: "remove_label", remove_label: "add_label" };
/** Actions that take the row out of the folder it is shown in. */
export function leaves(action: ActionKind, place: Place) {
  if (action === "archive") return place.kind === "folder" && (place.id === "inbox" || place.id === "needs_reply");
  if (action === "inbox") return place.kind === "folder" && place.id === "archive";
  if (action === "spam" || action === "trash") return true;
  if (action === "unspam" || action === "restore") return place.kind === "folder" && (place.id === "spam" || place.id === "trash");
  if (action === "unstar") return place.kind === "folder" && place.id === "starred";
  if (action === "remove_label") return place.kind === "label";
  return false;
}
const flag = (action: ActionKind, t: Thread): Thread => {
  switch (action) {
    case "read": return { ...t, unread: false, labelIds: t.labelIds.filter(l => l !== "UNREAD") };
    case "unread": return { ...t, unread: true, labelIds: hasUnread(t.labelIds) ? t.labelIds : [...t.labelIds, "UNREAD"] };
    case "star": return { ...t, starred: true };
    case "unstar": return { ...t, starred: false };
    case "important": return { ...t, important: true };
    case "unimportant": return { ...t, important: false };
    default: return t;
  }
};
const words = (n: number, w: string) => n + " " + w + (n === 1 ? "" : "s");

export type MailStore = ReturnType<typeof createMailStore>;
/** What a failed list read says. Never the raw words of a refusal: those come from Google or the service and mean little to the person reading. */
const listWords = (e: unknown, fallback: string) => {
  if (e instanceof MailError) {
    if (e.code === "scope") return "Google has not given Jarvis permission to read this list. Other folders may still work.";
    if (e.code === "reconnect") return "Google needs you to sign in again before Mail can load.";
    if (e.code === "throttled") return "Gmail is limiting requests.";
    if (e.code === "content") return "A message in this list could not be read in full, so Jarvis cannot show the list. Retry asks again.";
    return e.message || fallback;
  }
  return e instanceof Error && e.message ? e.message : fallback;
};
const wait = (ms: number) => ms <= 1500 ? "Try again in a moment." : "Try again in " + Math.ceil(ms / 1000) + " seconds.";
/** A failure that says nothing about whether the list is still right: the last copy of the same list may stay on screen. A refusal or a sign-in problem may not. */
const passing = (e: unknown) => !(e instanceof MailError) || ["network", "unavailable", "server", "throttled"].includes(e.code);
/** What `detailError` says for a conversation with a part that cannot be shown whole. Never the text of the rest, which would look complete. */
const contentWords = (e: MailError) => e.reason === "too_large" ? "This conversation is too large for Jarvis to show." : "A part of this conversation could not be read, so Jarvis does not show it, rather than show it incomplete. Other conversations are not affected.";
/** A second list read this soon after the last is part of a burst of clicks: only the last one is made. */
const BURST_MS = 400, SETTLE_MS = 150;
/** The automatic read waits this long past the end of the pause, so it never lands on the last instant of a rate limit. */
const AUTO_MARGIN_MS = 400;
export function createMailStore(options: { adapterFor: (accountId: string | null) => MailAdapter; status?: () => Promise<Status>; cache?: MailCache; pageSize?: number; now?: () => number; settleMs?: number; onAccountChange?: (accountId: string | null) => void; schedule?: (fn: () => void, ms: number) => () => void; visible?: () => boolean }) {
  const size = options.pageSize ?? 30;
  let state: MailState = {
    phase: "loading", error: "", status: null, accountId: null, labels: [], place: { kind: "folder", id: "inbox" }, query: "", unreadOnly: false,
    items: [], nextCursor: null, syncCursor: null, stale: false, fetchedAt: null, partial: false, list: "idle", listError: "", retryAt: null,
    selected: [], openId: null, detail: null, detailState: "idle", detailError: "", detailContent: false, detailRetryAt: null, recovery: null, recoverAt: null, notice: null,
  };
  const listeners = new Set<() => void>();
  let view = 0, detailSeq = 0, adapter: MailAdapter = options.adapterFor(null);
  const clock = () => options.now?.() ?? Date.now();
  const visible = options.visible ?? (() => typeof document === "undefined" || document.visibilityState === "visible");
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); });
  // One automatic read per pause a person's own action ran into: `spent` once it was made, reset by any read the person starts.
  let cancelAuto: (() => void) | null = null, spent = false, gone = false;
  // The same for a conversation that could not be read: one automatic read per pause, only while that conversation is still the open one.
  let cancelDetailAuto: (() => void) | null = null, detailSpent = false, detailAsk: { threadId: string; messageId?: string } | null = null, lastDetailStart = 0;
  // Dan's explicit "read this message again", kept per conversation: one request at a time for each, the wait the service keeps after it, and the last answer. The open conversation's own entry is what `state` shows.
  const recovering = new Map<string, Promise<void>>(), recoveries = new Map<string, Recovery>(), pauses = new Map<string, { until: number; cancel: () => void }>();
  // The one saved-copy read that follows a `deferred` answer, per conversation: it may be armed again only by that answer or by Dan opening the conversation again.
  const lates = new Map<string, () => void>(), lateDone = new Set<string>();
  const recoveryOf = (threadId: string | null) => ({ recovery: (threadId && recoveries.get(threadId)) || null, recoverAt: (threadId && pauses.get(threadId)?.until) || null });
  const dropLates = (except?: string) => { for (const [id, cancel] of lates) if (id !== except) { cancel(); lates.delete(id); } };
  const forgetRecoveries = () => { for (const p of pauses.values()) p.cancel(); pauses.clear(); recoveries.clear(); recovering.clear(); lateDone.clear(); dropLates(); };
  // Shared with every Mail page of this window when the app passes it; a store without one keeps its own.
  const cache = options.cache ?? createMailCache(clock);
  const settleMs = options.settleMs ?? SETTLE_MS;
  let lastStart = 0;
  // Confirmed changes (a list read older than one cannot undo it) and conversations whose held revision an applied answer left out of date.
  const confirmed = createConfirmed();
  const outdated = new Set<string>();
  // The read of the open conversation that follows a change to it, so a message revision asked for in between can wait for it.
  let refreshing: Promise<void> | null = null;
  const shownIds = () => new Set(visibleItems(state).map(t => t.threadId));
  const tidy = () => { const shown = shownIds(); const selected = state.selected.filter(id => shown.has(id)); if (selected.length !== state.selected.length) set({ selected }); };
  /** What a page that began at `since` holds, brought up to date with what was confirmed after it began. */
  const landed = (items: Thread[], since: number) => {
    for (const t of items) if (confirmed.settled(t.threadId, since)) outdated.delete(t.threadId);
    return confirmed.apply(items, since);
  };
  let running: { key: string; run: number; promise: Promise<void> } | null = null, syncing: Promise<void> | null = null, filling = false;
  /** A page that held no unread rows must not end the Unread view while the service has more: keep reading until a row shows or the pages end. */
  async function fill() {
    if (filling) return;
    filling = true;
    try {
      for (let i = 0; i < 5; i++) {
        if (!state.unreadOnly || !state.nextCursor || state.list !== "idle" || state.phase !== "ready" || visibleItems(state).length) return;
        const run = view, cursor = state.nextCursor;
        await api.more();
        if (run !== view || state.nextCursor === cursor) return;
      }
    } finally { filling = false; }
  }
  /**
   * Reads the open conversation once after a change to it. A read moves the revisions of the messages too and the applied answer
   * carries none, so without this Reply with Jarvis and the selection Chat sees would name a revision the service no longer holds.
   * It is a read for the canonical conversation, never a replay of the change, and a real conflict still reaches the person.
   */
  function refreshOpen(threadId: string): void {
    if (gone || state.openId !== threadId || state.detailContent) return;
    const read: Promise<void> = api.open(threadId, undefined, { fresh: true }).finally(() => { if (refreshing === read) refreshing = null; });
    refreshing = read;
  }
  const viewKey = () => state.place.kind + ":" + state.place.id + "|" + (query() ?? "");
  const set = (patch: Partial<MailState>) => { state = { ...state, ...patch }; for (const l of [...listeners]) l(); };
  const fail = (e: unknown, fallback: string) => e instanceof MailError ? e.message : e instanceof Error && e.message ? e.message : fallback;
  const query = () => {
    const q = (state.query.trim() + (state.unreadOnly ? " is:unread" : "")).trim();
    return q || undefined;
  };

  async function fetchPage(cursor?: string): Promise<Page> {
    const p = state.place;
    return adapter.threads({ folder: p.kind === "folder" ? p.id : "label", ...(p.kind === "label" ? { labelId: p.id } : {}), ...(query() ? { q: query() } : {}), ...(cursor ? { cursor } : {}), limit: size });
  }

  /** What a failed or held-back list read leaves on screen: the same list kept and marked saved (or its last copy), or, for a refusal, nothing. */
  function failed(error: unknown, key: string, account: string, holdMs: number) {
    // A pause that will be read again by itself shows as a quiet status with a countdown (`retryAt`); otherwise it names the wait and offers Retry.
    const auto = passing(error) && holdMs > 0 && !spent && !!account && !gone;
    const listError = listWords(error, "The list could not be loaded.") + (holdMs > 0 && !auto ? " " + wait(holdMs) : "");
    const retryAt = auto ? clock() + holdMs : null;
    if (passing(error) || isContentError(error)) {
      const copy = account ? cache.copy(account, key) : null;
      if (state.items.length) set({ list: "error", listError, retryAt, stale: true });
      else if (copy) set({ list: "error", listError, retryAt, items: copy.items, nextCursor: copy.nextCursor, syncCursor: copy.syncCursor ?? state.syncCursor, fetchedAt: copy.fetchedAt, partial: copy.partial, stale: true });
      else set({ list: "error", listError, retryAt, fetchedAt: null, partial: false, stale: false });
    } else {
      if (account) cache.drop(account, key);
      set({ list: "error", listError, retryAt: null, items: [], nextCursor: null, selected: [], fetchedAt: null, partial: false, stale: false, ...(error instanceof MailError && error.code === "reconnect" ? { phase: "reconnect" as const } : {}) });
    }
    armAuto();
  }
  /** Arms the one automatic read for the pause in `retryAt`. It waits for the window to be visible and for every pause on the account to end. */
  function armAuto() {
    cancelAuto?.(); cancelAuto = null;
    if (state.retryAt === null || gone) return;
    cancelAuto = schedule(() => {
      cancelAuto = null;
      if (state.retryAt === null || gone || !visible()) return;
      const account = state.accountId, held = account ? cache.hold(account, viewKey()) : null;
      if (held) { set({ retryAt: clock() + held.ms }); armAuto(); return; }
      spent = true;
      void api.load({ auto: true });
    }, Math.max(0, state.retryAt - clock()) + AUTO_MARGIN_MS);
  }

  /** What a conversation that could not be read shows: its own words, a quiet countdown while the one automatic read is coming, or Retry with the wait named. A content failure has no wait and no automatic read. */
  function detailFailed(error: unknown, threadId: string, messageId: string | undefined, holdMs: number) {
    if (isContentError(error)) {
      // What was shown before belongs to an older revision of a conversation that cannot be read whole now, so it goes too.
      detailAsk = null;
      set({ detailState: "error", detailError: contentWords(error), detailContent: true, detailRetryAt: null, detail: state.detail?.thread.threadId === threadId ? null : state.detail });
      return;
    }
    const auto = passing(error) && holdMs > 0 && !detailSpent && !!state.accountId && !gone;
    const words = error instanceof MailError && error.code === "not-found" ? "That conversation is gone."
      : error instanceof MailError && error.code === "throttled" ? "Gmail is limiting requests."
      : fail(error, "The conversation could not be opened.");
    set({ detailState: "error", detailError: words + (holdMs > 0 && !auto ? " " + wait(holdMs) : ""), detailRetryAt: auto ? clock() + holdMs : null });
    detailAsk = { threadId, messageId };
    armDetailAuto();
  }
  /** Arms the one automatic read of the open conversation. It waits for the window to be visible and for every pause on the account to end, and never reads another conversation. */
  function armDetailAuto() {
    cancelDetailAuto?.(); cancelDetailAuto = null;
    const ask = detailAsk;
    if (state.detailRetryAt === null || gone || !ask) return;
    cancelDetailAuto = schedule(() => {
      cancelDetailAuto = null;
      if (state.detailRetryAt === null || gone || !visible() || state.openId !== ask.threadId) return;
      const account = state.accountId, held = account ? cache.hold(account, detailKey(ask.threadId)) : null;
      if (held) { set({ detailRetryAt: clock() + held.ms }); armDetailAuto(); return; }
      detailSpent = true;
      void api.open(ask.threadId, ask.messageId, { auto: true });
    }, Math.max(0, state.detailRetryAt - clock()) + AUTO_MARGIN_MS);
  }

  /** What the conversation as the service holds it now does to the screen: the person's own unread changes made since the read began stay, and the row takes the newer revision. */
  function landDetail(read: Detail, threadId: string, since: number) {
    let detail = read;
    const [kept] = confirmed.apply([detail.thread], since);
    if (kept !== detail.thread) detail = withUnread(detail, kept!.unread);
    // The conversation as the service holds it now is newer than the row it was opened from.
    const fresh = detail.thread;
    set({ detail, detailState: "idle", detailError: "", detailContent: false, detailRetryAt: null, items: state.items.map(t => t.threadId === threadId ? { ...t, revision: fresh.revision, unread: fresh.unread, labelIds: fresh.labelIds } : t) });
    if (confirmed.settled(threadId, since)) outdated.delete(threadId);
  }

  const putRecovery = (threadId: string, recovery: Recovery) => { recoveries.set(threadId, recovery); if (state.openId === threadId) set({ recovery }); };
  /**
   * A `deferred` answer means the service may still be reading Gmail for that conversation. At the time it named, and only if the same account still has
   * that conversation open, the saved copy is read once (a GET of the mirror: no POST, no Gmail, no direct read, nothing marked read) and a body that has
   * been finished meanwhile appears although the revision did not move. It is never repeated: a copy that is still cut short keeps its readable text, the
   * gap and Dan's own Read again. A reply to a conversation he has left is dropped, and so is one that is overtaken by his explicit Read again.
   */
  function armLate(threadId: string, ms: number) {
    const account = state.accountId;
    if (!account || gone || !adapter.settle) return;
    lates.get(threadId)?.();
    const cancel = schedule(() => {
      lates.delete(threadId);
      const shown = state.detail;
      if (gone || account !== state.accountId || state.openId !== threadId || state.detailState !== "idle" || shown?.thread.threadId !== threadId || !needsRecovery(shown) || recovering.has(threadId)) return;
      const since = confirmed.epoch;
      lateDone.add(threadId);
      const open = () => account === state.accountId && state.openId === threadId && state.detail?.thread.threadId === threadId;
      void (async () => {
        try {
          const read = await cache.detail(account, threadId, undefined, async () => {
            const d = await adapter.settle!(threadId);
            return { ...d, messages: settleBodies((open() ? state.detail! : shown).messages, d.messages) };
          }, true);
          if (gone || !open() || recovering.has(threadId)) return;
          const outcome = outcomeOf(state.detail!, read);
          landDetail(read, threadId, since);
          if (outcome !== "still") putRecovery(threadId, { threadId, phase: outcome, error: "" });
        } catch { /* nothing changes and nothing is asked again; the gap and Read again stay */ }
      })();
    }, Math.max(0, ms));
    lates.set(threadId, cancel);
  }
  const api = {
    get state() { return state; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    get adapter() { return adapter; },

    /** Reads the status and, when the account is ready, its labels and the first page. Call again to reconnect. */
    async init() {
      const run = ++view;
      set({ phase: "loading", error: "" });
      try {
        const status = await (options.status ?? (() => options.adapterFor(null).status()))();
        if (run !== view) return;
        const changed = status.accountId !== state.accountId;
        if (changed) {
          detailSeq++; if (state.accountId) cache.forget(state.accountId);
          confirmed.clear(); outdated.clear();
          forgetRecoveries();
          set({ accountId: status.accountId, items: [], detail: null, openId: null, detailState: "idle", detailContent: false, detailRetryAt: null, recovery: null, recoverAt: null, selected: [], labels: [], nextCursor: null, syncCursor: null, query: "", unreadOnly: false, place: { kind: "folder", id: "inbox" }, notice: null, retryAt: null, listError: "" });
          cancelAuto?.(); cancelAuto = null; cancelDetailAuto?.(); cancelDetailAuto = null;
          options.onAccountChange?.(status.accountId);
        }
        adapter = options.adapterFor(status.accountId);
        if (status.state !== "ready" || !status.accountId) { set({ status, phase: status.state === "ready" ? "unavailable" : status.state }); return; }
        set({ status, phase: "ready" });
        await Promise.all([api.loadLabels({ reuse: true }), api.load({ reuse: true })]);
      } catch (error) {
        if (run !== view) return;
        set(error instanceof MailError && error.code === "reconnect" ? { phase: "reconnect" } : { phase: "error", error: fail(error, "Mail could not be reached.") });
      }
    },
    async loadLabels(opts: { reuse?: boolean } = {}) {
      const account = state.accountId;
      if (!account) return;
      try { const labels = await cache.labels(account, () => adapter.labels(), !!opts.reuse); if (account === state.accountId) set({ labels }); } catch { /* the folders still work */ }
    },
    /** Something happened that the kept copies cannot know about (a message was written or sent): the next read asks again. */
    invalidate() { if (state.accountId) cache.forget(state.accountId); },
    /**
     * Reads the first page of the current view. A newer call or a view change drops an older answer; a second call for the view
     * already being read shares that read (`fresh` asks again, for after a change). `reuse` is for opening a view: the copy
     * kept of it is shown at once, and when it is young enough nothing is asked. A manual call (Retry) is answered from a read
     * of the last few seconds, and every call waits out the cooldown a failure set. A read that fails in passing keeps the last
     * copy of this same view, marked as saved; a refusal or a sign-in problem shows as it is, with no rows.
     */
    load(opts: { fresh?: boolean; reuse?: boolean; auto?: boolean } = {}): Promise<void> {
      const key = viewKey(), account = state.accountId, mine = account ?? "";
      if (!opts.fresh && running && running.key === key && running.run === view) return running.promise;
      if (!opts.auto) spent = false;
      cancelAuto?.(); cancelAuto = null;
      const run = ++view;
      const copy = account && !opts.fresh ? cache.copy(account, key) : null;
      if (copy) {
        const age = clock() - copy.at;
        if (opts.reuse || age < MANUAL_GAP_MS) {
          if (!state.items.length || opts.reuse) set({ items: copy.items, nextCursor: copy.nextCursor, syncCursor: state.syncCursor ?? copy.syncCursor, fetchedAt: copy.fetchedAt, partial: copy.partial, stale: false, selected: [] });
          if (age < (opts.reuse ? FRESH_MS : MANUAL_GAP_MS)) { set({ list: "idle", listError: "", retryAt: null }); return Promise.resolve(); }
        }
      }
      const held = account ? cache.hold(account, key) : null;
      if (held) { failed(held.error, key, account!, held.ms); return Promise.resolve(); }
      set({ list: "loading", listError: "", retryAt: null });
      const promise = (async () => {
        try {
          // Real time, not the injected clock: a burst of clicks is something a person does within a fraction of a second.
          if (opts.reuse && settleMs > 0 && Date.now() - lastStart < BURST_MS) {
            await new Promise(r => setTimeout(r, settleMs));
            if (run !== view || account !== state.accountId) return;
          }
          lastStart = Date.now();
          const since = confirmed.epoch;
          const page = await cache.read(mine, key, () => fetchPage(), opts.fresh);
          if (run !== view || account !== state.accountId) return;
          const open = state.openId, rows = landed(page.items, since);
          set({ items: rows, nextCursor: page.nextCursor, syncCursor: page.syncCursor, stale: page.stale, partial: partial(page), fetchedAt: page.fetchedAt, list: "idle", retryAt: null, selected: state.selected.filter(id => showing(rows, state.unreadOnly).some(t => t.threadId === id)), openId: open && page.items.some(t => t.threadId === open) ? open : state.detail ? open : null });
          void fill();
        } catch (error) {
          if (run !== view || account !== state.accountId) return;
          failed(error, key, mine, cache.hold(mine, key)?.ms ?? 0);
        } finally { if (running?.run === run) running = null; }
      })();
      running = { key, run, promise };
      return promise;
    },
    async more() {
      if (!state.nextCursor || state.list !== "idle") return;
      const run = view, account = state.accountId, cursor = state.nextCursor, key = viewKey();
      const held = account ? cache.hold(account, key) : null;
      if (held) { set({ list: "error", listError: listWords(held.error, "More could not be loaded.") + " " + wait(held.ms) }); return; }
      set({ list: "more" });
      try {
        const since = confirmed.epoch;
        const page = await fetchPage(cursor);
        if (run !== view || account !== state.accountId) return;
        const seen = new Set(state.items.map(t => t.threadId));
        set({ items: [...state.items, ...landed(page.items.filter(t => !seen.has(t.threadId)), since)], nextCursor: page.nextCursor, syncCursor: page.syncCursor ?? state.syncCursor, list: "idle" });
      } catch (error) {
        if (account) cache.noteFailure(account, key, error);
        if (run === view) set({ list: "error", listError: fail(error, "More could not be loaded.") });
      }
    },
    setPlace(place: Place) {
      if (state.place.kind === place.kind && state.place.id === place.id && !state.query && !state.unreadOnly && state.list !== "error") return;
      detailSeq++;
      set({ place, query: "", unreadOnly: false, items: [], nextCursor: null, selected: [], openId: null, detail: null, detailState: "idle", detailContent: false, detailRetryAt: null, fetchedAt: null, partial: false, stale: false });
      return api.load({ reuse: true });
    },
    setQuery(query: string) { detailSeq++; set({ query, items: [], nextCursor: null, selected: [], openId: null, detail: null, detailState: "idle", detailContent: false, detailRetryAt: null, fetchedAt: null, partial: false, stale: false }); return api.load({ reuse: true }); },
    setUnreadOnly(unreadOnly: boolean) { set({ unreadOnly, items: [], nextCursor: null, selected: [], fetchedAt: null, partial: false, stale: false }); return api.load({ reuse: true }); },
    dismiss() { set({ notice: null }); },

    select(ids: string[]) { const shown = shownIds(); set({ selected: ids.filter(id => shown.has(id)) }); },

    /**
     * Opens a conversation. Only the latest request lands, and only for the account it was asked under. Opening reads and
     * never writes: it sends no action, so the read state stays exactly as Gmail holds it until the person uses Mark as read or
     * Mark as unread. What the service says about the conversation is merged into its row.
     *
     * Gentle on Gmail's quota: a conversation opened a few seconds ago at the revision the list holds is shown from memory, the same
     * conversation already being read is joined, a quick run of clicks reads only where it ends, and while Gmail has asked for a pause
     * nothing is asked at all. A pause that ends with this conversation still open is read once by itself (`auto`); after that,
     * only a click on Retry asks again.
     */
    async open(threadId: string, messageId?: string, opts: { fresh?: boolean; auto?: boolean; retry?: boolean } = {}) {
      const seq = ++detailSeq, account = state.accountId, since = confirmed.epoch, mine = account ?? "";
      if (!opts.auto) detailSpent = false;
      cancelDetailAuto?.(); cancelDetailAuto = null;
      const row = state.items.find(t => t.threadId === threadId);
      const land = (read: Detail) => landDetail(read, threadId, since);
      set({ openId: threadId, detailState: "loading", detailError: "", detailContent: false, detailRetryAt: null, detail: state.detail?.thread.threadId === threadId ? state.detail : null, ...recoveryOf(threadId) });
      // Leaving a conversation cancels its pending saved-copy read; coming back to one that was left deferred arms one again at what remains of its wait.
      dropLates(threadId);
      if (state.recovery?.phase === "deferred" && !recovering.has(threadId) && !lates.has(threadId) && !lateDone.has(threadId)) armLate(threadId, (pauses.get(threadId)?.until ?? clock()) - clock());
      const copy = account && !opts.fresh && !outdated.has(threadId) ? cache.detailCopy(account, threadId, messageId, row?.revision) : null;
      if (copy) { land(copy); return; }
      // A conversation already found damaged at this revision is not asked for again; only Retry (`retry`) does. `fresh` is for a change and does not lift it.
      if (account && opts.retry) cache.clearContentFailure(account, threadId);
      const known = account && !opts.retry ? cache.contentFailure(account, threadId, row?.revision) : null;
      if (known) { detailFailed(known, threadId, messageId, 0); return; }
      const held = account ? cache.hold(account, detailKey(threadId)) : null;
      if (held) { detailFailed(held.error, threadId, messageId, held.ms); return; }
      try {
        // Real time, not the injected clock: a run of clicks is something a person does within a fraction of a second.
        if (!opts.auto && settleMs > 0 && Date.now() - lastDetailStart < BURST_MS) {
          await new Promise(r => setTimeout(r, settleMs));
          if (seq !== detailSeq || account !== state.accountId) return;
        }
        lastDetailStart = Date.now();
        const load = () => adapter.detail(threadId, messageId);
        const detail = await (account ? cache.detail(mine, threadId, messageId, load, opts.fresh) : load());
        if (seq !== detailSeq || account !== state.accountId) return;
        land(detail);
      } catch (error) {
        if (account && account === state.accountId && isContentError(error)) cache.noteContentFailure(account, threadId, row?.revision, error);
        if (seq !== detailSeq || account !== state.accountId) return;
        detailFailed(error, threadId, messageId, account ? cache.hold(account, detailKey(threadId))?.ms ?? 0 : 0);
      }
    },
    /**
     * Dan's explicit "read this message again", the only thing that asks the service to re-read a truncated body. Opening, polling and
     * Retry never do. It reads one conversation of any age and does nothing unless that conversation is the open one and has a body cut
     * short. Each conversation has at most one request in flight and waits out its own wait (the service's minute, or as long as a deferred
     * answer asked) before it may be asked again; a press on another conversation is its own request. Switching away while one is pending
     * changes nothing: the answer is kept for that conversation and the reply draft, selection, account and unread state stay as they are.
     * What the service says decides what is shown (`bodies.result`, never the status): the saved conversation is read back and never loses
     * readable text; `refreshed`/`complete` mend, `still_incomplete` keeps the notice, `deferred` names the wait. A conversation the mirror did
     * not hold is read once directly; one Gmail dropped leaves the list. Whatever the answer, nothing is repeated by itself.
     */
    recover(threadId: string): Promise<void> {
      const account = state.accountId, shown = state.detail;
      const running = recovering.get(threadId);
      if (running) return running;
      if (!account || !adapter.recover || gone || state.openId !== threadId || state.detailState !== "idle" || shown?.thread.threadId !== threadId || !needsRecovery(shown)) return Promise.resolve();
      if (pauses.has(threadId)) return Promise.resolve();
      const put = (recovery: Recovery) => putRecovery(threadId, recovery);
      const held = cache.hold(account, detailKey(threadId));
      if (held) { put({ threadId, phase: "failed", error: listWords(held.error, "Mail could not read this message again.") + " " + wait(held.ms) }); return Promise.resolve(); }
      const since = confirmed.epoch;
      const cool = (ms: number) => {
        pauses.get(threadId)?.cancel();
        const entry = { until: clock() + ms, cancel: () => {} };
        entry.cancel = schedule(() => { if (pauses.get(threadId) !== entry) return; pauses.delete(threadId); if (state.openId === threadId) set({ recoverAt: null }); }, ms);
        pauses.set(threadId, entry);
        if (state.openId === threadId) set({ recoverAt: entry.until });
      };
      put({ threadId, phase: "running", error: "" });
      lates.get(threadId)?.(); lates.delete(threadId);
      const load = async () => {
        const read = await adapter.recover!(threadId);
        // What is on screen when the answer comes, not what was on screen when it was asked for.
        const now = state.detail?.thread.threadId === threadId ? state.detail : shown;
        return { ...read, detail: { ...read.detail, messages: settleBodies(now.messages, read.detail.messages) } };
      };
      let mine: Promise<void> | undefined;
      mine = (async () => {
        let pause: number | null = RECOVER_COOLDOWN_MS;
        let answer: { result: Reread["result"]; retryAfterMs?: number } = { result: "direct" };
        try {
          const read = await cache.detail(account, threadId, undefined, async () => { const r = await load(); answer = r; return r.detail; }, true);
          if (account !== state.accountId) return;
          const current = state.openId === threadId && state.detail?.thread.threadId === threadId ? state.detail : null;
          const settled = settleRecovery(answer.result, outcomeOf(current ?? shown, read), answer.retryAfterMs);
          pause = settled.pause;
          if (current) landDetail(read, threadId, since);
          put({ threadId, phase: settled.phase, error: "", ...(settled.retryMs ? { retryMs: settled.retryMs } : {}) });
          if (settled.phase === "deferred" && current) { lateDone.delete(threadId); armLate(threadId, settled.retryMs!); }
        } catch (error) {
          if (account !== state.accountId) return;
          if (error instanceof MailError && error.code === "not-found") {
            // Gmail no longer has it: the row and the open conversation go, as they do when the change feed says so. Nothing is asked again.
            pause = null; recoveries.delete(threadId); cache.drop(account, detailKey(threadId));
            const open = state.openId === threadId;
            set({ items: state.items.filter(t => t.threadId !== threadId), selected: state.selected.filter(id => id !== threadId), ...(open ? { openId: null, detail: null, detailState: "idle" as const, detailRetryAt: null, ...recoveryOf(null) } : {}), notice: { tone: "info", text: "That conversation was moved or removed." } });
            return;
          }
          // A call that never left this machine asked the service nothing, so it does not use up the minute.
          if (error instanceof MailError && error.code === "network" && !error.outcomeUnknown) pause = null;
          else if (error instanceof MailError && error.retryAfterMs) pause = Math.max(pause!, error.retryAfterMs);
          const changed = error instanceof MailError && error.code === "conflict" && error.reason === "account_changed";
          put({ threadId, phase: "failed", error: changed ? "The Mail account changed. Open Mail again to continue." : listWords(error, "Mail could not read this message again.") });
        } finally {
          if (recovering.get(threadId) === mine) recovering.delete(threadId);
          if (!gone && pause !== null && account === state.accountId) cool(pause);
        }
      })();
      recovering.set(threadId, mine);
      return mine;
    },
    closeDetail() { detailSeq++; cancelDetailAuto?.(); cancelDetailAuto = null; dropLates(); set({ openId: null, detail: null, detailState: "idle", detailContent: false, detailRetryAt: null, ...recoveryOf(null) }); },

    /**
     * One action on one or more conversations. Each result is its own: applied and unchanged stay, a conflict is refreshed,
     * a refusal or an unsure result is put back and reloaded, never assumed. The action names the conversation and its
     * revision (never a message), so the service changes the whole conversation. A refused or lost change is never replayed.
     */
    async act(action: ActionKind, threadIds: string[], labelId?: string, opts: { quiet?: boolean } = {}): Promise<ActionOutcome | null> {
      const account = state.accountId;
      const known = threadIds.map(id => state.items.find(t => t.threadId === id) ?? (state.detail?.thread.threadId === id ? state.detail.thread : null)).filter((t): t is Thread => !!t);
      if (!known.length) return null;
      // An applied answer carries no revision, so what is held for such a conversation is out of date until it is read again.
      const revisions = new Map(known.map(t => [t.threadId, t.revision]));
      const old = known.filter(t => outdated.has(t.threadId));
      if (old.length) {
        try {
          for (const t of old) {
            let revision: string;
            const damaged = account ? cache.contentFailure(account, t.threadId, t.revision) : null;
            try {
              if (damaged) throw damaged;
              revision = (await adapter.detail(t.threadId)).thread.revision;
            } catch (error) {
              if (!isContentError(error)) throw error;
              // A conversation with a damaged part cannot be read for its revision. The list row names the same revision without reading any message.
              await api.load({ fresh: true });
              const now = state.items.find(x => x.threadId === t.threadId)?.revision;
              if (!now) throw error;
              revision = now;
              if (account && account === state.accountId) cache.noteContentFailure(account, t.threadId, revision, error);
            }
            if (account !== state.accountId) return null;
            revisions.set(t.threadId, revision); outdated.delete(t.threadId);
            set({ items: state.items.map(x => x.threadId === t.threadId ? { ...x, revision } : x) });
          }
        } catch (error) {
          if (account !== state.accountId) return null;
          set({ notice: { tone: "bad", text: fail(error, "Jarvis could not check that conversation, so nothing was changed.") } });
          return { applied: 0, unchanged: 0, refused: known.length, undo: null, text: "" };
        }
      }
      if (account) cache.forget(account);
      const before = state.items, beforeDetail = state.detail, place = state.place;
      const ids = new Set(known.map(t => t.threadId));
      // In the Unread view a row stays until the service confirms it was read.
      const holdRow = action === "read" && state.unreadOnly;
      const nextItems = leaves(action, place) ? before.filter(t => !ids.has(t.threadId)) : holdRow ? before : before.map(t => ids.has(t.threadId) ? flag(action, t) : t);
      const mark = (d: Detail | null) => d && ids.has(d.thread.threadId) ? (action === "read" || action === "unread" ? withUnread(d, action === "unread") : { ...d, thread: flag(action, d.thread) }) : d;
      set({ items: nextItems, detail: mark(state.detail), selected: state.selected.filter(id => !ids.has(id) || !leaves(action, place)), ...(leaves(action, place) && state.openId && ids.has(state.openId) ? { openId: null, detail: null } : {}) });
      let results: ActionResult[];
      try { results = await adapter.act(known.map(t => ({ threadId: t.threadId, expectedRevision: revisions.get(t.threadId)! })), action, labelId); }
      catch (error) {
        if (account !== state.accountId) return null;
        if (account) cache.forget(account);
        set({ items: before, detail: beforeDetail, notice: { tone: "bad", text: error instanceof MailError && error.outcomeUnknown ? "Jarvis could not confirm that change. The list was reloaded." : fail(error, "That change could not be made.") } });
        for (const t of known) outdated.add(t.threadId);
        void api.load({ fresh: true });
        return { applied: 0, unchanged: 0, refused: known.length, undo: null, text: "" };
      }
      if (account !== state.accountId) return null;
      // A read that began while the change was in flight may hold the old state: drop it.
      if (account) cache.forget(account);
      const by = new Map(results.map(r => [r.threadId, r]));
      let applied = 0, unchanged = 0, refused = 0;
      const undoItems: { threadId: string; expectedRevision: string }[] = [], done: string[] = [];
      let items = state.items, current = state.detail;
      for (const t of known) {
        const r = by.get(t.threadId);
        if (r && (r.status === "applied" || r.status === "unchanged")) {
          done.push(t.threadId);
          if (r.status === "applied") { applied++; if (r.revision) undoItems.push({ threadId: t.threadId, expectedRevision: r.revision }); else outdated.add(t.threadId); } else unchanged++;
          // The service has answered, so the row and the open conversation take the change now, whatever a page in between showed.
          items = leaves(action, place) ? items.filter(x => x.threadId !== t.threadId) : items.map(x => x.threadId === t.threadId ? { ...flag(action, x), ...(r.revision ? { revision: r.revision } : {}) } : x);
          if (current?.thread.threadId === t.threadId) { current = mark(current)!; if (r.revision) current = { ...current, thread: { ...current.thread, revision: r.revision } }; }
        } else {
          refused++;
          // Put the row back as it was; the reload below shows what the service really holds.
          if (!items.some(x => x.threadId === t.threadId)) { const idx = before.findIndex(x => x.threadId === t.threadId); items = [...items]; items.splice(Math.min(Math.max(idx, 0), items.length), 0, t); }
          else items = items.map(x => x.threadId === t.threadId ? t : x);
          if (current?.thread.threadId === t.threadId) current = beforeDetail;
          outdated.add(t.threadId);
        }
      }
      if (done.length) confirmed.note(done, action === "read" ? false : action === "unread" ? true : undefined);
      const text = [applied ? words(applied, "conversation") + " updated" : "", unchanged ? words(unchanged, "conversation") + " already up to date" : "", refused ? words(refused, "conversation") + " could not be changed and " + (refused === 1 ? "was" : "were") + " put back" : ""].filter(Boolean).join(". ") + ".";
      set({ items, detail: current, ...(refused && !opts.quiet ? { notice: { tone: "bad" as const, text } } : {}) });
      tidy();
      // The open conversation, if the change left it in place, now holds messages whose revisions moved: read it once.
      const open = state.openId;
      if (open && by.get(open)?.status === "applied" && !leaves(action, place)) refreshOpen(open);
      if (refused) void api.load({ fresh: true }); else void fill();
      const back = inverse[action];
      return { applied, unchanged, refused, text, undo: back && applied && undoItems.length ? { action: back, items: undoItems, ...(labelId ? { labelId } : {}) } : null };
    },
    /** Reverses an action with the revisions its results returned. */
    async undo(undo: NonNullable<ActionOutcome["undo"]>) {
      const account = state.accountId;
      if (account) cache.forget(account);
      try {
        const results = await adapter.act(undo.items, undo.action, undo.labelId);
        if (account !== state.accountId) return;
        const bad = results.filter(r => r.status !== "applied" && r.status !== "unchanged").length;
        const done = results.filter(r => r.status === "applied" || r.status === "unchanged").map(r => r.threadId);
        for (const r of results) if (r.status === "applied" && !r.revision) outdated.add(r.threadId);
        if (done.length) confirmed.note(done, undo.action === "read" ? false : undo.action === "unread" ? true : undefined);
        if (bad) set({ notice: { tone: "bad", text: words(bad, "conversation") + " could not be restored." } });
        const open = state.openId;
        if (open && results.some(r => r.threadId === open && r.status === "applied")) refreshOpen(open);
      } catch (error) { set({ notice: { tone: "bad", text: fail(error, "That could not be undone.") } }); }
      if (account) cache.forget(account);
      await api.load({ fresh: true });
    },
    /** Resolves once the read that follows a change to the open conversation has landed (at once when none is under way), so a message revision taken after it is the current one. */
    refreshed(): Promise<void> { return refreshing ?? Promise.resolve(); },

    async createLabel(name: string) { const l = await adapter.createLabel(name.trim()); set({ labels: [...state.labels, l] }); return l; },
    async renameLabel(id: string, name: string) {
      const old = state.labels.find(l => l.id === id); if (!old) return;
      const l = await adapter.renameLabel(id, old.revision, name.trim());
      set({ labels: state.labels.map(x => x.id === id ? l : x) });
    },
    /** Removes the label from every conversation; the conversations stay. */
    async deleteLabel(id: string) {
      const old = state.labels.find(l => l.id === id); if (!old) return;
      await adapter.deleteLabel(id, old.revision);
      set({ labels: state.labels.filter(l => l.id !== id) });
      if (state.place.kind === "label" && state.place.id === id) await api.setPlace({ kind: "folder", id: "inbox" });
    },

    /**
     * Brings the list up to date from the ids that changed since the last sync; never fetches a message body. One run at a time,
     * and a run whose view changed, or whose list started another read, in the meantime lands nothing.
     */
    sync(): Promise<void> {
      if (syncing) return syncing;
      syncing = (async () => {
        const cursor = state.syncCursor, account = state.accountId, run = view;
        if (!cursor || !account || state.phase !== "ready" || state.list !== "idle" || cache.hold(account, viewKey())) return;
        const same = () => account === state.accountId && run === view && state.list === "idle";
        try {
          const changes = await adapter.changes(cursor);
          if (!same()) return;
          if (changes.resetRequired) { cache.forget(account); await api.load({ fresh: true }); return; }
          const touched = new Set([...changes.changedThreadIds, ...changes.removedThreadIds]);
          if (!touched.size) { set({ syncCursor: changes.syncCursor }); return; }
          // A new arrival is not in the list yet, so any change reloads the head of the current view; the loaded tail is kept only if untouched.
          // What changed may be in any view, so every other kept copy goes; the head read below keeps this one.
          cache.forget(account);
          const since = confirmed.epoch;
          const head = await cache.read(account, viewKey(), () => fetchPage(), true);
          if (!same()) return;
          const rows = landed(head.items, since);
          const rest = state.items.slice(head.items.length);
          const tail = rest.some(t => touched.has(t.threadId)) ? [] : rest.filter(t => !head.items.some(h => h.threadId === t.threadId));
          set({ items: [...rows, ...tail], nextCursor: tail.length ? state.nextCursor : head.nextCursor, syncCursor: changes.syncCursor, stale: head.stale, partial: partial(head), fetchedAt: head.fetchedAt });
          tidy();
          if (state.openId && changes.removedThreadIds.includes(state.openId)) set({ openId: null, detail: null, notice: { tone: "info", text: "That conversation was moved or removed." } });
          else if (state.openId && changes.changedThreadIds.includes(state.openId) && !cache.hold(account, detailKey(state.openId))) void api.open(state.openId, state.detail?.thread.messageId, { fresh: true, auto: true });
          void api.loadLabels();
          void fill();
        } catch { /* the next sync tries again */ }
      })().finally(() => { syncing = null; });
      return syncing;
    },
    placeName(): string { const p = state.place; return p.kind === "folder" ? folderNames[p.id as FolderId] : state.labels.find(l => l.id === p.id)?.name ?? "Label"; },
    /** The window came back or was shown again: a read that waited for it is scheduled now. */
    resume() { if (state.retryAt !== null) armAuto(); if (state.detailRetryAt !== null) armDetailAuto(); },
    dispose() { gone = true; cancelAuto?.(); cancelAuto = null; cancelDetailAuto?.(); cancelDetailAuto = null; forgetRecoveries(); view++; detailSeq++; listeners.clear(); },
  };
  return api;
}
