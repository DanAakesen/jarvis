/**
 * The durable Mail adapter: the same `MailAdapter` the screens already use, with the owner's local copy (`mailbox.ts`) in front of the service.
 * Gmail stays the authority and the Jarvis service the only way to it. The local copy answers lists, conversations, search, labels, drafts and
 * downloaded attachments first, follows every change the screens make and every change the service reports, and is the saved copy when the
 * service cannot be reached. Sending, Undo and everything that must reach the service pass straight through.
 *
 * Where the service has the Mail mirror (`/mail/sync/*`, probed once with `state`), reads come from it: a list snapshot's `syncCursor` starts the mirror's
 * own change feed, pages with `hasMore` are applied one by one, `resetRequired` relists, and the older mail is read folder by folder in the background.
 * Without it, reads go to the direct routes and only the newest conversations are kept whole: no direct endpoint is crawled. Switching from one to the other
 * starts the copy over, since a cursor belongs to the feed that gave it.
 *
 * `step(account)` is one unit of background work for `sync.ts`: the change feed, then the older mail (mirror) or a warm copy of the newest (no mirror).
 */
import { decodeEntities } from "./format.ts";
import { MailError, draftGone, isContentError, rowKey } from "./mail-types.ts";
import type { ActionItem, ActionKind, BodiesResult, Changes, Detail, Draft, FolderId, Label, MailAdapter, Message, Page, Status, Thread, ThreadsQuery } from "./mail-types.ts";
import { byRecent, createVault, derivable, folderKey, isDetail, isThread, localSearch, openBox, readStatus, scoped, shows, splitUnread, viewKey, writeStatus } from "./mailbox.ts";
import type { Blobs, Box, DraftRef, Meta, View } from "./mailbox.ts";
import { isUnexpected } from "./sync-wire.ts";
import { settleBodies } from "./recover.ts";

export type Tuning = {
  /** How long a search or a suggestion list is served from the saved copy before the service is asked again. */
  listTtl: number;
  labelTtl: number;
  /** The least time between two reads of the change feed for one account. */
  pollGap: number;
  /** Conversations per page of the older-mail sync. */
  page: number;
  /** How many of the newest conversations are kept whole on a service without the mirror. */
  warm: number;
  /** More changes than this at once are not fetched one by one on the direct service: the copy starts again. The mirror pages its own feed. */
  maxChanged: number;
  concurrency: number;
  /** Pages of the older-mail sync between two writes of the rows. */
  flushEvery: number;
  /** How long a "no mirror" answer holds before the service is asked again, and how soon a list the mirror called stale is read again. */
  probeTtl: number;
  staleAfter: number;
  /** How long to wait before the older mail is read again when the mirror's history was not whole yet. */
  repass: number;
};
const DEFAULTS: Tuning = { listTtl: 180_000, labelTtl: 30_000, pollGap: 5_000, page: 50, warm: 25, maxChanged: 100, concurrency: 4, flushEvery: 10, probeTtl: 600_000, staleAfter: 15_000, repass: 120_000 };

/** What a step tells the background engine: whether to come back soon, and how long to wait at the least. */
export type StepResult = { more: boolean; wait: number };

/** Every conversation is in exactly one of these (starred and labels cut across them), so reading them all reads the whole mailbox. */
const FOLDERS: FolderId[] = ["inbox", "archive", "sent", "drafts", "spam", "trash"];

type Entry = { from: string; to: string; changed: string[]; removed: string[] };
type Acct = {
  id: string; inner: MailAdapter; adapter: MailAdapter | null;
  box: Promise<Box | null> | null; failedAt: number;
  polling: Promise<void> | null; lastPoll: number; log: Entry[];
  extending: Map<string, Promise<void>>;
  /** Folders a local change may have outdated (a draft, a send): read from the service once before the copy answers them again. */
  hot: Set<string>;
  sizes: Map<string, number>;
  labelsSeen: boolean; offline: boolean; pages: number;
  /** Grows with every change that moves counts; a count read is shared and kept only while it stands still. `coming` is the read behind a saved answer. */
  labelsGen: number; labelsFlight: { gen: number; promise: Promise<Label[]> } | null; coming: Promise<Label[]> | null;
  /** Whether the service has the mirror: asked with `state`; "off" holds for `probeTtl`, and an unanswered question is asked again after a short wait. */
  verdict: "on" | "off" | null; verdictAt: number; probing: Promise<void> | null; switching: Promise<void> | null;
  /** The copy started over and its position is not known again yet. */
  lost: boolean;
  passAt: number; pendAt: number;
};

const soft = (error: unknown) => error instanceof MailError && (error.code === "network" || error.code === "unavailable" || error.code === "throttled" || error.code === "server");
const key = (q: Pick<ThreadsQuery, "folder" | "labelId" | "q">): Pick<ThreadsQuery, "folder" | "labelId" | "q"> => ({ folder: q.folder, ...(q.labelId ? { labelId: q.labelId } : {}), ...(q.q ? { q: q.q } : {}) });
const searching = (q: Pick<ThreadsQuery, "q">) => !!splitUnread(q.q).rest;
const prepared = (d: Detail): Detail => (typeof d.thread?.snippet === "string" ? { ...d, thread: { ...d.thread, snippet: decodeEntities(d.thread.snippet) } } : d);
const LOG = 200;

export type DraftPointers = { held(accountId: string): { draftId: string; threadId: string }[]; drop(accountId: string, draftId: string): void };

/** `pointers` are the page's Resume shortcuts, retired with the draft they name. */
export function createDurable(options: { blobs: Blobs; base: (accountId: string | null) => MailAdapter; defer?: (run: () => void) => void; now?: () => number; tuning?: Partial<Tuning>; pointers?: DraftPointers }) {
  const { blobs, base } = options;
  const tune: Tuning = { ...DEFAULTS, ...options.tuning };
  const now = options.now ?? (() => Date.now());
  const vault = createVault(blobs);
  const accts = new Map<string, Acct>();
  let stored: Status | null | undefined;
  let tail: Promise<unknown> = Promise.resolve();

  const make = (id: string): Acct => ({ id, inner: base(id), adapter: null, box: null, failedAt: 0, polling: null, lastPoll: 0, log: [], extending: new Map(), hot: new Set(), sizes: new Map(), labelsSeen: false, offline: false, pages: 0, labelsGen: 0, labelsFlight: null, coming: null, verdict: null, verdictAt: 0, probing: null, switching: null, lost: false, passAt: 0, pendAt: 0 });
  const acct = (id: string): Acct => {
    let a = accts.get(id);
    if (!a) { a = make(id); accts.set(id, a); }
    return a;
  };

  /** The account's box, or null when the local copy cannot be used right now (the screens then talk to the service as before). */
  async function boxOf(a: Acct): Promise<Box | null> {
    if (!a.box) a.box = openBox(vault, blobs, a.id, { defer: options.defer, now }).catch(() => { a.failedAt = now(); return null; });
    const box = await a.box;
    if (box) return box.alive() ? box : null;
    if (a.failedAt && now() - a.failedAt > 30_000) { a.box = null; a.failedAt = 0; }
    return null;
  }
  const attempt = async <T>(work: () => Promise<T>): Promise<T | null> => { try { return await work(); } catch { return null; } };
  const live = (box: Box, epoch: number) => box.alive() && box.meta.epoch === epoch;
  const unavailable = () => new MailError("unavailable", "The saved copy changed while this was loading. Try again.");

  /** Keeps `a.offline` honest: it only says whether the last call to the service could not get through. */
  async function ask<T>(a: Acct, work: () => Promise<T>): Promise<T> {
    try { const value = await work(); a.offline = false; return value; }
    catch (error) { if (soft(error)) a.offline = true; throw error; }
  }
  function learn(a: Acct, d: Detail) {
    for (const m of d.messages) for (const f of m.attachments) a.sizes.set(m.messageId + "\n" + f.id, f.size);
    while (a.sizes.size > 5000) a.sizes.delete(a.sizes.keys().next().value!);
  }

  // ---- Which feed: the mirror when the service has it, the direct routes when it does not

  /** Whether the service has the mirror. Only a plain "not there" (404, or an answer outside the contract) counts as no; being offline is not an answer. */
  async function probe(a: Acct): Promise<"on" | "off" | "unknown"> {
    const mirror = a.inner.mirror;
    if (!mirror) return "off";
    // Both answers are asked again after a while, so a backend that gains or loses the mirror is followed.
    if (a.verdict && now() - a.verdictAt < tune.probeTtl) return a.verdict;
    if (a.verdict === null && a.verdictAt && now() - a.verdictAt < 10_000) return "unknown";
    a.probing ??= (async () => {
      try { await ask(a, () => mirror.state()); a.verdict = "on"; a.verdictAt = now(); }
      catch (error) {
        if ((error instanceof MailError && error.code === "not-found") || isUnexpected(error)) { a.verdict = "off"; a.verdictAt = now(); }
        else if (soft(error)) { a.verdict = null; a.verdictAt = now(); }
        else throw error;
      }
    })().finally(() => { a.probing = null; });
    await a.probing;
    return a.verdict ?? "unknown";
  }
  /** The feed this account's copy follows now. A copy that follows another feed starts over first: a cursor belongs to the feed that gave it. */
  async function align(a: Acct, box: Box): Promise<Box["meta"]["source"]> {
    const verdict = await probe(a);
    const want = verdict === "unknown" ? box.meta.source : verdict === "on" ? "mirror" : "gmail";
    if (want === box.meta.source) return want;
    a.switching ??= (async () => {
      if (box.meta.source !== want) {
        await box.reset(want);
        box.save();
        a.log = []; a.hot.clear(); a.sizes.clear(); a.lost = false; a.passAt = 0;
      }
    })().finally(() => { a.switching = null; });
    await a.switching;
    return box.meta.source;
  }
  const mirrorOf = (a: Acct, box: Box) => (box.meta.source === "mirror" ? a.inner.mirror ?? null : null);
  /** The mirror does not hold the thread yet (still filling), as opposed to the thread being gone (`missing`). */
  const notSynced = (error: unknown) => error instanceof MailError && error.code === "not-found" && error.reason === "not_synced";
  /** The mirror's cursor (a page or a change position) is no longer one it can resume from. */
  const staleCursor = (error: unknown) => error instanceof MailError && error.code === "conflict" && error.reason === "stale_cursor";
  /** A thread the mirror has not mirrored yet is read from Gmail through the direct route instead, as the service documents; one it says is gone is gone. */
  const mirrorDetail = (a: Acct, mirror: NonNullable<MailAdapter["mirror"]>, id: string) => mirror.detail(id).catch(error => { if (notSynced(error)) return a.inner.detail(id).then(prepared); throw error; });
  const rThreads = (a: Acct, box: Box, q: ThreadsQuery) => mirrorOf(a, box)?.threads(q) ?? a.inner.threads(q);
  const rDetail = (a: Acct, box: Box, id: string) => { const mirror = mirrorOf(a, box); return mirror ? mirrorDetail(a, mirror, id) : a.inner.detail(id); };
  const rDownload = (a: Acct, box: Box, messageId: string, attachmentId: string) => mirrorOf(a, box)?.download(messageId, attachmentId) ?? a.inner.download(messageId, attachmentId);
  /** The mirror states its snippets already decoded; the direct service's still carry Gmail's HTML entities. */
  const ready = (box: Box, d: Detail): Detail => (box.meta.source === "mirror" ? d : prepared(d));

  // ---- Lists

  /** A change to one conversation reaches every kept list: a rule list moves it in or out, a search or suggestion list asks the service again. */
  function follow(box: Box, id: string) {
    const row = box.row(id);
    box.eachView(v => {
      const at = v.ids.indexOf(id);
      // The Drafts list is asked again; only a conversation with no draft left is taken out here.
      if (v.query.folder === "drafts") {
        const drafted = !!row && row.t.labelIds.includes("DRAFT");
        if (!drafted && at < 0) return;
        if (!drafted) dropOwn(v, t => t.threadId === id);
        v.dirty = true;
        return;
      }
      if (!row) { if (at >= 0) v.ids.splice(at, 1); return; }
      if (!derivable(v.query)) { if (at >= 0) v.dirty = true; return; }
      if (at >= 0) v.ids.splice(at, 1);
      if (!shows(row, v.query)) return;
      let i = 0;
      while (i < v.ids.length) { const other = box.row(v.ids[i])?.t; if (other && byRecent(row.t, other) < 0) break; i++; }
      if (i < v.ids.length || v.next === null) v.ids.splice(i, 0, id);
    });
    box.viewsChanged();
  }
  const markViews = (box: Box, id: string) => { box.eachView(v => { if (v.ids.includes(id)) v.dirty = true; }); box.viewsChanged(); };
  const dropOwn = (v: View, gone: (t: Thread) => boolean) => { if (!v.own) return; v.own = v.own.filter(t => !gone(t)); v.ids = v.own.map(t => t.threadId); };
  /** A draft was written, sent or removed: the Drafts list is asked again, and a draft known to be gone leaves it at once. */
  function draftsOutdated(box: Box, gone?: string) {
    box.eachView(v => { if (v.query.folder !== "drafts") return; if (gone) dropOwn(v, t => t.draftId === gone); v.dirty = true; });
    box.viewsChanged();
  }

  // ---- Drafts this PC still holds: saved copies and Resume pointers

  async function retire(a: Acct, box: Box, id: string) {
    await attempt(() => box.retireDraft(id));
    draftsOutdated(box, id);
    options.pointers?.drop(a.id, id);
  }
  /**
   * A draft discarded elsewhere must not reopen offline. Those `suspects` picks are asked about by their own id, and only Gmail's "missing"
   * retires them, so an outage, a lagging mirror or a draft made while a list was read takes nothing away.
   */
  async function recheck(a: Acct, box: Box, suspects: (held: [string, DraftRef][]) => string[]) {
    const held = new Map<string, DraftRef>(options.pointers?.held(a.id).map(p => [p.draftId, { threadId: p.threadId }]));
    for (const [id, ref] of await attempt(() => box.heldDrafts()) ?? []) held.set(id, { threadId: ref.threadId ?? held.get(id)?.threadId, messageId: ref.messageId });
    const ids = suspects([...held]);
    // Noted before asking and saved with the change position, so a failure here is asked again after that position has moved on.
    for (const id of ids) box.doubt(id);
    for (const id of ids) {
      const since = box.mark();
      try { const draft = await a.inner.getDraft(id); await attempt(() => box.putDraft(draft, since)); box.settle(id, since); }
      catch (error) {
        // A save that landed meanwhile is newer than this answer, so the question stays for the next sync.
        if (draftGone(error)) { if (!box.savedSince(id, since)) await retire(a, box, id); }
        // Unreadable is still there. An outage or any other answer leaves the question open for the next sync.
        else if (isContentError(error)) box.settle(id, since);
        else if (error instanceof MailError && (error.code === "network" || error.code === "throttled")) return;
      }
    }
  }
  /** Confirmations a failure left open, asked once after each sync that reached the service. */
  const recheckDoubts = async (a: Acct, box: Box) => { if (box.doubts().length) await recheck(a, box, () => [...box.doubts()]); };
  /**
   * Conversations as the service just described them (no drafts for one that is gone): a held draft whose own message is not in its conversation
   * was saved again or discarded, so it is asked about. One whose message is still there needs no request.
   */
  const recheckThreads = (a: Acct, box: Box, drafts: Map<string, Set<string>>) => recheck(a, box, held => held
    .filter(([, d]) => !!d.threadId && drafts.has(d.threadId) && !(d.messageId && drafts.get(d.threadId)!.has(d.messageId))).map(([id]) => id));
  const draftMessages = (d: Detail) => new Set(d.messages.filter(m => m.labelIds.includes("DRAFT")).map(m => m.messageId));
  const recheckThread = (a: Acct, box: Box, detail: Detail) => recheckThreads(a, box, new Map([[detail.thread.threadId, draftMessages(detail)]]));
  /** Every page of the Drafts list: a draft it lacks may be gone. */
  const recheckListed = (a: Acct, box: Box, listed: Thread[]) => {
    const ids = new Set(listed.map(t => t.draftId));
    return recheck(a, box, held => held.map(([id]) => id).filter(id => !ids.has(id)));
  };

  /** A rule list built from every conversation kept: complete once the full sync is done. */
  function build(box: Box, q: ThreadsQuery): View {
    const ids = box.rows().filter(r => shows(r, q)).map(r => r.t).sort(byRecent).map(t => t.threadId);
    const view: View = { query: key(q), ids, next: null, at: now(), ...(box.meta.source === "mirror" ? { complete: box.meta.backfill.complete } : {}) };
    box.setView(viewKey(q), view);
    return box.view(viewKey(q))!;
  }

  async function extend(a: Acct, box: Box, q: ThreadsQuery, v: View, want: number, limit: number) {
    const k = viewKey(q);
    while (v.next && v.ids.length < want) {
      let step = a.extending.get(k);
      if (!step) {
        step = (async () => {
          const since = box.mark(), epoch = box.meta.epoch, cursor = v.next!;
          // A page position the list outgrew (a draft saved again, a rebuilt mirror): the next read of this list starts from page one.
          const p = await ask(a, () => rThreads(a, box, { ...v.query, cursor, limit })).catch(error => { if (staleCursor(error)) { v.dirty = true; box.viewsChanged(); } throw error; });
          if (!live(box, epoch)) throw unavailable();
          if (v.own) {
            const held = new Set(v.own.map(rowKey));
            if (p.items.every(isThread)) v.own.push(...p.items.filter(t => !held.has(rowKey(t)) && !(t.draftId && box.retired(t.draftId, since))));
            v.ids = v.own.map(t => t.threadId);
          } else {
            if (p.items.every(isThread)) for (const t of p.items) box.put(t, since, searching(v.query) ? undefined : folderKey(v.query));
            const seen = new Set(v.ids);
            for (const t of p.items) if (box.row(t.threadId) && !seen.has(t.threadId)) v.ids.push(t.threadId);
          }
          v.next = p.nextCursor === cursor ? null : p.nextCursor;
          if (p.complete === false) v.complete = false;
          if (p.stale) v.behind = true;
          box.viewsChanged();
          if (v.own && !v.next && !v.query.q) await recheckListed(a, box, v.own);
        })().finally(() => { a.extending.delete(k); });
        a.extending.set(k, step);
      }
      await step;
    }
  }

  async function serve(a: Acct, box: Box, q: ThreadsQuery, v: View, offset: number, limit: number, stale: boolean): Promise<Page> {
    if (!stale && v.next && offset + limit > v.ids.length) {
      try { await extend(a, box, q, v, offset + limit, Math.max(limit, 30)); }
      // Page one still stands when the list moved on behind it; only a later page has to start over.
      catch (error) { if (offset >= v.ids.length || (!soft(error) && !(offset === 0 && staleCursor(error)))) throw error; }
    }
    const ids = v.ids.slice(offset, offset + limit);
    const items = v.own ? v.own.slice(offset, offset + limit) : ids.map(id => { const row = box.row(id); return row && scoped(row, v.query); }).filter((t): t is Thread => !!t);
    const end = offset + ids.length;
    // Only a list the mirror (or a local search) vouched for says how complete it is; the direct service says nothing and neither do we.
    const says = box.meta.source === "mirror" || v.complete !== undefined;
    return {
      items, nextCursor: end < v.ids.length || v.next ? "L:" + end : null, syncCursor: box.meta.syncCursor,
      stale: stale || a.offline || !!v.behind, fetchedAt: new Date(v.at).toISOString(),
      ...(says ? { complete: v.complete === true, unsupported: v.unsupported ?? [] } : {}),
    };
  }

  /** The first page from the service, kept: its conversations become rows, and the order is the list. */
  async function head(a: Acct, box: Box, q: ThreadsQuery, limit: number): Promise<View | Page> {
    const since = box.mark(), epoch = box.meta.epoch;
    const p = await ask(a, () => rThreads(a, box, { ...key(q), limit: Math.max(limit, 30) }));
    if (!p.items.every(isThread)) return p;
    if (!live(box, epoch)) throw unavailable();
    // The provider's drafts name their conversation's id, so they are the list's own rows and leave the conversation's as it is.
    const own = q.folder === "drafts" ? p.items.filter(t => !(t.draftId && box.retired(t.draftId, since))) : null;
    if (!own) for (const t of p.items) box.put(t, since, searching(q) ? undefined : folderKey(q));
    const ids = own ? own.map(t => t.threadId) : p.items.map(t => t.threadId).filter(id => box.row(id));
    // The position comes from a list snapshot only, so it never runs ahead of the rows kept.
    if (!box.meta.syncCursor && p.syncCursor && !searching(q)) { box.meta.syncCursor = p.syncCursor; a.lost = false; box.save(); }
    const view: View = { query: key(q), ids, next: p.nextCursor, at: now(), ...(own ? { own } : {}) };
    if (box.meta.source === "mirror") { view.complete = p.complete === true; view.unsupported = p.unsupported ?? []; if (p.stale) view.behind = true; }
    if (own && !p.nextCursor && !q.q) { await recheckListed(a, box, own); if (!live(box, epoch)) throw unavailable(); }
    box.setView(viewKey(q), view);
    a.hot.delete(q.folder);
    return box.view(viewKey(q))!;
  }

  async function lookup(a: Acct, q: ThreadsQuery): Promise<Page> {
    const box = await boxOf(a);
    const local = q.cursor?.startsWith("L:");
    if (!box) {
      if (local) throw new MailError("unavailable", "The saved copy is not available. Reload the list.");
      return a.inner.threads(q);
    }
    if (q.cursor && !local) { await align(a, box); return rThreads(a, box, q); }
    const parsed = local ? Number(q.cursor!.slice(2)) : 0;
    const offset = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
    const limit = Math.min(Math.max(q.limit ?? 30, 1), 100);
    const k = viewKey(q);
    const existing = box.view(k);
    if (offset > 0 && existing) return serve(a, box, q, existing, offset, limit, false);

    // A saved list answers at once; which feed the service has is found out alongside, and a list the mirror called behind is only trusted for a short while.
    const usable = (v?: View) => !!v && !v.dirty && (derivable(q) || now() - v.at < tune.listTtl) && !(v.behind && now() - v.at > tune.staleAfter);
    let v: View | undefined = existing;
    if ((!usable(v) || (v?.next && box.meta.backfill.done)) && derivable(q) && box.meta.backfill.done && !a.hot.has(q.folder)) v = build(box, q);
    if (usable(v)) { void align(a, box).catch(() => {}); return serve(a, box, q, v!, offset, limit, false); }

    try {
      await align(a, box);
      const got = await head(a, box, q, limit);
      if ("items" in got) return got;
      return serve(a, box, q, got, offset, limit, false);
    } catch (error) {
      if (!soft(error)) throw error;
      const copy = v ?? (derivable(q) ? build(box, q) : searching(q) ? search(box, q) : null);
      if (!copy || !copy.ids.length) throw error;
      return serve(a, box, q, copy, offset, limit, true);
    }
  }
  /** The service cannot be asked: the words are looked for in what is kept (subject, sender, snippet). It never claims to be exhaustive. */
  function search(box: Box, q: ThreadsQuery): View {
    const { unread, rest } = splitUnread(q.q);
    const drafts = q.folder === "drafts" ? box.view(viewKey({ folder: "drafts" }))?.own ?? [] : null;
    const within = drafts ?? box.rows().filter(r => (q.folder === "trash" || q.folder === "spam" || /\bin:anywhere\b/.test(rest) || shows(r, { ...q, q: undefined })) && (!unread || scoped(r, q).unread)).map(r => scoped(r, q));
    const found = localSearch(within, rest.replace(/\bin:anywhere\b/g, "").trim());
    const ids = found.threads.sort(byRecent).map(t => t.threadId);
    return { query: key(q), ids, ...(drafts ? { own: found.threads } : {}), next: null, at: now(), complete: false, unsupported: found.unsupported };
  }

  // ---- Changes

  /** Applies one batch of changes: each changed conversation is read again (by `fetch`) and kept, each removed one dropped. Any failure throws before the position moves. */
  async function apply(a: Acct, box: Box, epoch: number, changedIds: string[], removedIds: string[], fetch: (id: string) => Promise<Detail>): Promise<{ changed: string[]; removed: string[] } | null> {
    const since = box.mark();
    const changed = [...new Set(changedIds)], removed = new Set(removedIds);
    const got: { id: string; detail?: Detail; error?: unknown }[] = [];
    for (let i = 0; i < changed.length; i += tune.concurrency) {
      got.push(...await Promise.all(changed.slice(i, i + tune.concurrency).map(id => ask(a, () => fetch(id)).then(detail => ({ id, detail }), error => ({ id, error })))));
    }
    const failed = got.find(g => g.error && !(g.error instanceof MailError && g.error.code === "not-found"));
    if (failed) throw failed.error;
    if (!live(box, epoch)) return null;
    for (const g of got) {
      if (g.error) { removed.add(g.id); continue; }
      const detail = ready(box, g.detail!);
      if (!isDetail(detail)) { box.dirtyRow(g.id); continue; }
      learn(a, detail);
      if (!await attempt(() => box.putDetail(detail, since, true))) box.dirtyRow(g.id);
      if (live(box, epoch)) follow(box, g.id);
    }
    if (!live(box, epoch)) return null;
    for (const id of removed) { box.remove(id); follow(box, id); }
    if (changed.length || removed.size) invalidateLabels(a, box);
    await recheckThreads(a, box, new Map([...got.flatMap(g => g.detail ? [[g.id, draftMessages(g.detail)] as const] : []), ...[...removed].map(id => [id, new Set<string>()] as const)]));
    if (!live(box, epoch)) return null;
    return { changed, removed: [...removed] };
  }
  const logged = (a: Acct, from: string, to: string, done: { changed: string[]; removed: string[] }) => {
    if (from === to) return;
    a.log.push({ from, to, ...done });
    if (a.log.length > LOG) a.log.splice(0, a.log.length - LOG);
  };

  /** The mirror said its position is gone: the copy starts over and the inbox is listed again, whose snapshot gives the new position. */
  async function restart(a: Acct, box: Box): Promise<void> {
    await box.reset();
    a.log = []; a.hot.clear(); a.sizes.clear(); a.lost = true; a.passAt = 0;
    await head(a, box, { folder: "inbox" }, 30);
  }

  async function pollMirror(a: Acct, box: Box, mirror: NonNullable<MailAdapter["mirror"]>, epoch: number): Promise<void> {
    // Each page is applied and its position kept before the next is asked for, so a failure resumes where it stopped.
    for (let pages = 0; pages < 20; pages++) {
      const from = box.meta.syncCursor;
      if (!from) return;
      const c = await ask(a, () => mirror.changes(from, 500)).catch(error => { if (staleCursor(error)) return null; throw error; });
      if (!live(box, epoch)) return;
      if (!pages) { await recheckDoubts(a, box); if (!live(box, epoch)) return; }
      if (!c || c.resetRequired) { await restart(a, box); return; }
      const done = await apply(a, box, epoch, c.changedThreadIds, c.removedThreadIds, id => mirrorDetail(a, mirror, id));
      if (!done) return;
      box.meta.syncCursor = c.syncCursor; box.save();
      logged(a, from, c.syncCursor, done);
      if (!c.hasMore) return;
    }
  }

  /** The service's change feed, applied. Any failure leaves the position where it was, so the same changes come again. */
  async function pollOnce(a: Acct, box: Box): Promise<void> {
    const epoch = box.meta.epoch, from = box.meta.syncCursor;
    if (!from) return;
    const mirror = mirrorOf(a, box);
    if (mirror) return pollMirror(a, box, mirror, epoch);
    const c = await ask(a, () => a.inner.changes(from));
    if (!live(box, epoch)) return;
    await recheckDoubts(a, box);
    if (!live(box, epoch)) return;
    if (c.syncCursor === from && !c.resetRequired) return;
    if (c.resetRequired || c.changedThreadIds.length > tune.maxChanged) {
      await box.reset();
      box.meta.syncCursor = c.syncCursor; box.save();
      a.log = []; a.hot.clear(); a.sizes.clear();
      return;
    }
    const done = await apply(a, box, epoch, c.changedThreadIds, c.removedThreadIds, id => a.inner.detail(id));
    if (!done) return;
    box.meta.syncCursor = c.syncCursor; box.save();
    logged(a, from, c.syncCursor, done);
  }
  function poll(a: Acct, box: Box, force = false): Promise<void> {
    if (a.polling) return a.polling;
    if (!force && now() - a.lastPoll < tune.pollGap) return Promise.resolve();
    a.polling = pollOnce(a, box).finally(() => { a.lastPoll = now(); a.polling = null; });
    return a.polling;
  }
  /** What the screens ask: the same shape as the service's feed, answered from what was applied here. */
  async function changes(a: Acct, box: Box, cursor: string): Promise<Changes> {
    await align(a, box);
    await poll(a, box);
    const current = box.meta.syncCursor;
    // The copy started over and has no position yet: the screens must list again, which gives it one.
    if (!current) return { changedThreadIds: [], removedThreadIds: [], syncCursor: cursor, resetRequired: a.lost };
    if (cursor === current) return { changedThreadIds: [], removedThreadIds: [], syncCursor: current, resetRequired: false };
    const changed = new Set<string>(), removed = new Set<string>();
    let at = cursor, found = false;
    for (const e of a.log) {
      if (e.from !== at) continue;
      e.changed.forEach(id => changed.add(id)); e.removed.forEach(id => removed.add(id));
      at = e.to;
      if (at === current) { found = true; break; }
    }
    if (!found) return { changedThreadIds: [], removedThreadIds: [], syncCursor: current, resetRequired: true };
    return { changedThreadIds: [...changed].filter(id => !removed.has(id)), removedThreadIds: [...removed], syncCursor: current, resetRequired: false };
  }

  // ---- The adapter

  function adapterOf(a: Acct): MailAdapter {
    if (a.adapter) return a.adapter;
    const inner = a.inner;
    const mine = async () => boxOf(a);
    const adapter: MailAdapter = {
      ...inner,
      // The raw mirror stays behind this adapter: the screens read through the saved copy.
      mirror: undefined,
      status: () => statusOf(inner),

      async labels() {
        const box = await mine();
        if (!box) return inner.labels();
        const kept = box.meta.labels;
        if (kept && now() - kept.at < tune.labelTtl) return kept.items;
        // Counts from before a change are wrong, so a copy of them shows the names only.
        const saved = kept && (kept.outdated ? kept.items.map(l => ({ ...l, unread: null })) : kept.items);
        const first = !a.labelsSeen;
        a.labelsSeen = true;
        if (saved && first) { a.coming = countLabels(a, box); a.coming.catch(() => {}); return saved; }
        try { return await countLabels(a, box); }
        catch (error) { if (saved && soft(error)) return saved; throw error; }
      },
      pendingLabels() { const coming = a.coming; a.coming = null; return coming; },
      async createLabel(name) { const l = await inner.createLabel(name); await stale(a); return l; },
      async renameLabel(id, revision, name) { const l = await inner.renameLabel(id, revision, name); await stale(a); return l; },
      async deleteLabel(id, revision) { await inner.deleteLabel(id, revision); await stale(a); },

      threads: q => lookup(a, q),
      home(filter, limit) {
        const q: ThreadsQuery = filter === "all" ? { folder: "inbox" } : filter === "unread" ? { folder: "inbox", q: "is:unread" } : { folder: filter };
        return lookup(a, { ...q, limit }).then(p => ({ ...p, nextCursor: null }));
      },

      async detail(threadId, messageId) {
        const box = messageId === undefined ? await mine() : null;
        if (!box) return inner.detail(threadId, messageId);
        const kept = await attempt(() => box.detail(threadId));
        if (kept?.fresh) { learn(a, kept.detail); return kept.detail; }
        let detail: Detail, since = 0, epoch = 0;
        try {
          await align(a, box);
          since = box.mark(); epoch = box.meta.epoch;
          detail = await ask(a, () => rDetail(a, box, threadId));
        }
        catch (error) { if (kept && soft(error)) { learn(a, kept.detail); return { ...kept.detail, saved: true }; } throw error; }
        learn(a, detail);
        const copy = ready(box, detail);
        if (live(box, epoch) && isDetail(copy)) { await attempt(() => box.putDetail(copy, since, true)); if (live(box, epoch)) { follow(box, threadId); await recheckThread(a, box, copy); } }
        return detail;
      },

      async current(threadId) {
        const box = await mine();
        if (!box) return inner.detail(threadId);
        await align(a, box);
        return reread(a, box, threadId);
      },

      changes: async cursor => {
        const box = await mine();
        return box ? changes(a, box, cursor) : inner.changes(cursor);
      },

      // Dan's explicit request only, for one conversation of any age. The thread's revision does not change when a body is mended, so the kept copy would be served as fresh: it is read past.
      async recover(threadId) {
        const box = await mine();
        if (box) await align(a, box);
        const mirror = box ? mirrorOf(a, box) : null;
        if (!box || !mirror) { if (inner.recover) return inner.recover(threadId); throw new MailError("not-found", "Mail cannot read this message again here."); }
        const kept = await attempt(() => box.detail(threadId));
        const since = box.mark(), epoch = box.meta.epoch;
        let asked: { result: BodiesResult; retryAfterMs?: number } | null = null;
        try { asked = await ask(a, () => mirror.refreshThread(threadId)); }
        catch (error) {
          // The mirror does not hold it yet: one direct read below. Gmail no longer has it: it leaves the mailbox here too.
          if (!notSynced(error)) {
            if (error instanceof MailError && error.code === "not-found" && error.reason === "missing" && live(box, epoch)) { box.remove(threadId); follow(box, threadId); }
            throw error;
          }
        }
        // Whatever the answer, the saved conversation is read back: a deferred read may have finished, and reading the mirror costs Gmail nothing.
        const detail = await ask(a, () => asked ? mirror.detail(threadId) : inner.detail(threadId).then(prepared));
        learn(a, detail);
        const copy = kept ? { ...detail, messages: settleBodies(kept.detail.messages, detail.messages) } : detail;
        if (live(box, epoch) && isDetail(copy)) { await attempt(() => box.putDetail(copy, since, true)); if (live(box, epoch)) follow(box, threadId); }
        return { detail, ...(asked ?? { result: "direct" as const }) };
      },

      // The saved copy only, for a conversation whose read the service had not finished: no POST, no Gmail, no direct read, and the copy kept here never gets worse.
      async settle(threadId) {
        const box = await mine();
        if (box) await align(a, box);
        const mirror = box ? mirrorOf(a, box) : null;
        if (!box || !mirror) throw new MailError("not-found", "Mail has no saved copy to read here.");
        const kept = await attempt(() => box.detail(threadId));
        const since = box.mark(), epoch = box.meta.epoch;
        const detail = await ask(a, () => mirror.detail(threadId));
        learn(a, detail);
        const copy = kept ? { ...detail, messages: settleBodies(kept.detail.messages, detail.messages) } : detail;
        if (live(box, epoch) && isDetail(copy)) { await attempt(() => box.putDetail(copy, since, true)); if (live(box, epoch)) follow(box, threadId); }
        return detail;
      },

      async act(items: ActionItem[], action: ActionKind, labelId?: string) {
        const box = await mine();
        if (!box) return inner.act(items, action, labelId);
        let results;
        try { results = await inner.act(items, action, labelId); }
        catch (error) {
          for (const it of items) { box.dirtyRow(it.threadId); markViews(box, it.threadId); }
          invalidateLabels(a, box);
          throw error;
        }
        invalidateLabels(a, box);
        const refresh: string[] = [], later: string[] = [];
        for (const r of results) {
          if ((r.status === "applied" || r.status === "unchanged") && !r.messageId) {
            if (box.acted(r.threadId, action, labelId, r.revision)) follow(box, r.threadId); else markViews(box, r.threadId);
            // Today's service says nothing of the new revision; the next action on this conversation needs it.
            if (!r.revision) later.push(r.threadId);
          } else {
            box.dirtyRow(r.threadId); markViews(box, r.threadId);
            if (r.status !== "applied" && r.status !== "unchanged") refresh.push(r.threadId); else later.push(r.threadId);
          }
        }
        // A refused or uncertain change means this copy is behind: read the conversation once, so the next list is right.
        for (const id of new Set(refresh)) await attempt(() => reread(a, box, id));
        for (const id of new Set(later)) void attempt(() => reread(a, box, id));
        return results;
      },

      async getDraft(id, options) {
        const box = await mine();
        if (!box) return inner.getDraft(id);
        const since = box.mark();
        const removed = () => new MailError("not-found", "That draft was sent or removed.", { status: 404, reason: "missing" });
        // A save that landed while this was in flight is newer than its answer, so the saved one is what the editor gets.
        const newer = async () => box.savedSince(id, since) ? await attempt(() => box.draft(id)) : null;
        try {
          const d = await ask(a, () => inner.getDraft(id));
          // An answer that was already on its way when the draft was confirmed gone says nothing now.
          if (box.retired(id, since)) throw removed();
          const saved = await newer();
          if (saved) return saved;
          await attempt(() => box.putDraft(d, since));
          box.settle(id, since);
          return d;
        }
        catch (error) {
          if (draftGone(error)) { const saved = await newer(); if (saved) return saved; await retire(a, box, id); }
          else if (isContentError(error)) box.settle(id, since);
          else if (soft(error) && box.retired(id)) throw removed();
          const kept = !options?.fresh && soft(error) ? await attempt(() => box.draft(id)) : null; if (kept) return kept; throw error;
        }
      },
      async createDraft(input, k, options) {
        const since = (await mine())?.mark();
        const d = await inner.createDraft(input, k);
        // A replay proves which draft was created. Only the subsequent GET can update the cached contents.
        if (!options?.replay) await keep(a, d, since);
        return d;
      },
      async patchDraft(id, revision, patch, k) { const since = (await mine())?.mark(); const d = await inner.patchDraft(id, revision, patch, k); await keep(a, d, since); return d; },
      async deleteDraft(id, revision, k) {
        try { await inner.deleteDraft(id, revision, k); }
        catch (error) { const box = await mine(); if (box && draftGone(error)) await retire(a, box, id); throw error; }
        await gone(a, id);
      },
      async send(draftId, revision, k) { const r = await inner.send(draftId, revision, k); await gone(a, draftId, true); return r; },

      async download(messageId, attachmentId) {
        const box = await mine();
        if (!box) return inner.download(messageId, attachmentId);
        const declared = a.sizes.get(messageId + "\n" + attachmentId);
        const kept = await attempt(() => box.download(messageId, attachmentId, declared));
        if (kept) return kept;
        const file = await align(a, box).then(() => rDownload(a, box, messageId, attachmentId));
        // Only a file whose size is the one the message declared is kept; without that declaration it is handed over and not stored.
        if (declared !== undefined && file.bytes.byteLength > 0) await attempt(() => box.putDownload(messageId, attachmentId, file, declared));
        return file;
      },
    };
    a.adapter = adapter;
    return adapter;
  }
  /** Counts change with any change made here or heard of. A read that began before one is never kept, and callers share one read. */
  function invalidateLabels(a: Acct, box: Box | null) {
    a.labelsGen++;
    if (box?.meta.labels) { box.meta.labels.at = 0; box.meta.labels.outdated = true; box.save(); }
  }
  /** Gmail's own counts (the saved mirror's lag behind), kept unless a change overtook the read. */
  function countLabels(a: Acct, box: Box): Promise<Label[]> {
    if (a.labelsFlight?.gen === a.labelsGen) return a.labelsFlight.promise;
    const gen = a.labelsGen;
    const promise: Promise<Label[]> = (async () => {
      await align(a, box);
      const epoch = box.meta.epoch;
      const items = await ask(a, () => a.inner.labels());
      if (live(box, epoch) && gen === a.labelsGen) box.setLabels(items);
      return items;
    })().finally(() => { if (a.labelsFlight?.promise === promise) a.labelsFlight = null; });
    a.labelsFlight = { gen, promise };
    return promise;
  }
  // A read under way is shared while nothing here has changed since it began, so the read after a write and the next change's check ask Gmail once.
  const rereading = new Map<string, { since: number; promise: Promise<Detail> }>();
  function reread(a: Acct, box: Box, id: string): Promise<Detail> {
    const key = a.id + "\n" + id, since = box.mark(), under = rereading.get(key);
    if (under && under.since === since) return under.promise;
    const promise = (async () => {
      const epoch = box.meta.epoch;
      let detail: Detail;
      // A write used an exact Gmail revision, so the answer is read from Gmail's own side (the mirror may not have followed yet).
      try { detail = prepared(await ask(a, () => a.inner.detail(id))); }
      catch (error) { if (error instanceof MailError && error.code === "not-found" && live(box, epoch)) { box.remove(id); follow(box, id); await recheckThreads(a, box, new Map([[id, new Set<string>()]])); } throw error; }
      if (live(box, epoch) && isDetail(detail)) {
        if (box.meta.source === "mirror") detail = await carry(box, detail);
        learn(a, detail); await box.putDetail(detail, since, true); if (live(box, epoch)) { follow(box, id); await recheckThread(a, box, detail); }
      }
      return detail;
    })().finally(() => { if (rereading.get(key)?.promise === promise) rereading.delete(key); });
    rereading.set(key, { since, promise });
    return promise;
  }
  /** A body the mirror stated (a damaged or unread one) is kept as stated: a later read never upgrades it to a complete one. */
  async function carry(box: Box, detail: Detail): Promise<Detail> {
    const kept = await attempt(() => box.detail(detail.thread.threadId));
    if (!kept) return detail;
    const before = new Map<string, Message>(kept.detail.messages.map(m => [m.messageId, m]));
    return { ...detail, messages: detail.messages.map((m): Message => {
      const k = before.get(m.messageId);
      if (!k || (!k.bodyState && !k.contentGap)) return m;
      const { contentGap, bodyState, ...rest } = m;
      void contentGap; void bodyState;
      return { ...rest, text: k.text, ...(k.html !== undefined ? { html: k.html } : {}), ...(k.contentGap ? { contentGap: k.contentGap } : {}), ...(k.bodyState ? { bodyState: k.bodyState } : {}) };
    }) };
  }
  async function stale(a: Acct) { invalidateLabels(a, await boxOf(a)); }
  async function keep(a: Acct, d: Draft, since?: number) {
    const box = await boxOf(a);
    if (!box) return;
    if (since === undefined || !box.retired(d.draftId, since)) {
      box.wroteDraft(d.draftId);
      await attempt(() => box.putDraft(d, box.mark()));
      box.settle(d.draftId, since);
    }
    draftsOutdated(box);
  }
  async function gone(a: Acct, id: string, sent = false) {
    const box = await boxOf(a);
    if (!box) return;
    // A queued send can still be undone, so its copy goes but the draft is not called gone.
    await attempt(() => sent ? box.dropDraft(id) : box.retireDraft(id));
    draftsOutdated(box, id); if (sent) a.hot.add("sent");
  }

  // ---- Status: the account the copy belongs to

  async function forget(id: string) {
    const a = accts.get(id);
    accts.delete(id);
    const box = await boxOf(a ?? make(id));
    if (box) await box.wipe();
    else await attempt(async () => vault.use(await vault.ensure(), lease => blobs.purge(lease, id)));
  }
  /** A disconnect or another account removes the copy of the one before; a reconnect or an outage keeps it. */
  function note(s: Status): Promise<void> {
    const next = tail.then(async () => {
      try {
        stored ??= await readStatus(vault, blobs);
        const before = stored?.accountId ?? null;
        if (before && (s.state === "not_connected" || (s.accountId && s.accountId !== before))) { await forget(before); stored = null; await writeStatus(vault, blobs, null); }
        if (s.state !== "ready" || !s.accountId) return;
        const keep: Status = { ...s, syncCursor: null };
        const same = stored && JSON.stringify(stored) === JSON.stringify(keep);
        if (!same) { await writeStatus(vault, blobs, keep); stored = keep; }
        await boxOf(acct(s.accountId));
      } catch { /* The copy is an extra: the answer of the service stands. */ }
    });
    tail = next;
    return next;
  }
  async function statusOf(inner: MailAdapter): Promise<Status> {
    try {
      const s = await inner.status();
      await note(s);
      return s;
    } catch (error) {
      if (!soft(error)) throw error;
      const kept = await attempt(async () => (stored ??= await readStatus(vault, blobs)));
      if (kept && kept.state === "ready") return kept;
      throw error;
    }
  }

  // ---- Background work

  /** One step of the background sync for the account; see `sync.ts` for the pacing. */
  async function step(accountId: string): Promise<StepResult> {
    const a = acct(accountId);
    const box = await boxOf(a);
    const idle = { more: false, wait: 90_000 };
    if (!box) return idle;
    try {
      const source = await align(a, box);
      const epoch = box.meta.epoch;
      // After a start over, or when no position is known yet, the inbox is listed again: its snapshot is the position.
      if (!box.meta.syncCursor && (box.size() === 0 || a.lost || source === "mirror")) await head(a, box, { folder: "inbox" }, 30);
      await poll(a, box);
      if (!live(box, epoch)) return { more: true, wait: 500 };
      const mirror = mirrorOf(a, box);
      if (mirror) return await mirrored(a, box, mirror, epoch);
      if (!box.meta.warmed) return await warm(a, box, epoch);
      return idle;
    } catch (error) {
      if (error instanceof MailError) {
        if (error.code === "auth" || error.code === "reconnect" || error.code === "scope") return { more: false, wait: 300_000 };
        return { more: false, wait: Math.max(error.retryAfterMs ?? 0, error.code === "network" ? 30_000 : 60_000) };
      }
      return { more: false, wait: 60_000 };
    }
  }
  type Mir = NonNullable<MailAdapter["mirror"]>;
  async function mirrored(a: Acct, box: Box, mirror: Mir, epoch: number): Promise<StepResult> {
    if (now() >= a.pendAt && box.pending().length) {
      a.pendAt = now() + 30_000;
      await unread(a, box, mirror, epoch);
    }
    const b = box.meta.backfill;
    if (b.done) {
      // History the mirror did not hold whole is read again after a while, so "complete" can come true without anyone asking.
      if (!b.complete && now() >= a.passAt) {
        box.meta.backfill = { folder: 0, cursor: null, rows: 0, done: false, complete: false, partial: false }; box.save();
        return { more: true, wait: 500 };
      }
      return { more: false, wait: 90_000 };
    }
    return crawl(a, box, mirror, epoch);
  }
  /** Bodies the mirror had not read yet: asked again, a few at a time. What it calls unavailable or partial is final for that revision and is not asked again. */
  async function unread(a: Acct, box: Box, mirror: Mir, epoch: number) {
    const since = box.mark();
    for (const id of box.pending().slice(0, 3)) {
      const detail = await ask(a, () => mirror.detail(id)).catch(error => { if (error instanceof MailError && error.code === "not-found") return notSynced(error) ? undefined : null; throw error; });
      if (!live(box, epoch)) return;
      if (detail && isDetail(detail)) { learn(a, detail); await attempt(() => box.putDetail(detail, since, true)); follow(box, id); }
      else if (detail === null) { box.remove(id); follow(box, id); }
    }
  }
  /** One folder page of the older mail, newest first, resumable: the position is kept after each page, so an interruption loses at most that page. */
  async function crawl(a: Acct, box: Box, mirror: Mir, epoch: number): Promise<StepResult> {
    box.batch(true);
    const b = box.meta.backfill;
    const since = box.mark();
    const p = await ask(a, () => mirror.threads({ folder: FOLDERS[b.folder], ...(b.cursor ? { cursor: b.cursor } : {}), limit: tune.page })).catch(error => { if (b.cursor && staleCursor(error)) return null; throw error; });
    if (!live(box, epoch)) return { more: true, wait: 500 };
    // A page position the service cannot resume from: this folder is read again from its newest page.
    if (!p) { box.meta.backfill = { ...b, cursor: null, rows: 0 }; box.save(); return { more: true, wait: 1_500 }; }
    if (!p.items.every(isThread)) return { more: false, wait: 60_000 };
    // A draft row is not its conversation: from this list only conversations nothing else has listed are read.
    const drafts = FOLDERS[b.folder] === "drafts";
    if (!drafts) for (const t of p.items) box.put(t, since, folderKey({ folder: FOLDERS[b.folder] }));
    const need = p.items.map(t => t.threadId).filter(id => { const r = box.row(id); return drafts ? !r : !!r && (!r.d || r.d !== r.t.revision || !!r.x); });
    for (let i = 0; i < need.length; i += tune.concurrency) {
      await Promise.all(need.slice(i, i + tune.concurrency).map(async id => {
        try {
          const detail = await ask(a, () => mirror.detail(id));
          if (live(box, epoch) && isDetail(detail)) { learn(a, detail); await attempt(() => box.putDetail(detail, since)); }
        } catch (error) { if (!(error instanceof MailError && error.code === "not-found")) throw error; }
      }));
    }
    if (!live(box, epoch)) return { more: true, wait: 500 };
    const partial = b.partial || p.complete !== true;
    const end = p.nextCursor === null || p.nextCursor === b.cursor;
    let next: Meta["backfill"] = { folder: b.folder, cursor: end ? null : p.nextCursor, rows: b.rows + p.items.length, done: false, complete: false, partial };
    if (end && b.folder + 1 < FOLDERS.length) next = { ...next, folder: b.folder + 1 };
    else if (end) {
      const s = await ask(a, () => mirror.state());
      if (!live(box, epoch)) return { more: true, wait: 500 };
      next = { ...next, done: true, complete: !partial && s.historyComplete };
      a.passAt = next.complete ? 0 : now() + tune.repass;
    }
    box.meta.backfill = next; box.save();
    if (next.done || ++a.pages % tune.flushEvery === 0) await attempt(() => box.flush());
    if (next.done) { box.batch(false); a.pages = 0; return { more: false, wait: 90_000 }; }
    return { more: true, wait: 1_500 };
  }
  async function warm(a: Acct, box: Box, epoch: number): Promise<StepResult> {
    const newest = box.threads().sort(byRecent).slice(0, tune.warm).map(t => t.threadId);
    const need: string[] = [];
    for (const id of newest) { const r = box.row(id); if (r && (!r.d || r.d !== r.t.revision || r.x)) need.push(id); }
    if (!need.length) { if (newest.length) { box.meta.warmed = true; box.save(); } return { more: false, wait: 90_000 }; }
    const since = box.mark();
    for (const id of need.slice(0, 3)) {
      const detail = prepared(await ask(a, () => a.inner.detail(id)));
      if (!live(box, epoch)) break;
      if (isDetail(detail)) { learn(a, detail); await attempt(() => box.putDetail(detail, since)); }
    }
    return { more: need.length > 3, wait: 1_500 };
  }
  /** Writes what a long run still holds; the engine calls it when it stops. */
  async function settle(accountId: string) {
    const a = accts.get(accountId);
    const box = a?.box ? await a.box : null;
    if (box?.alive()) { box.batch(false); await attempt(() => box.flush()); }
  }

  return {
    /** The adapter for one account, or for the status question before the account is known (`null`). */
    adapterFor(id: string | null): MailAdapter {
      if (id === null) { const bare = base(null); return { ...bare, status: () => statusOf(bare) }; }
      const a = acct(id);
      return adapterOf(a);
    },
    step,
    settle,
    /** The screens left or the account changed: what is held is written, and every box is closed. They open again on demand. */
    async release() {
      const list = [...accts.values()];
      accts.clear();
      await Promise.all(list.map(async a => { const box = a.box ? await a.box : null; if (box?.alive()) { box.batch(false); await attempt(() => box.flush()); box.close(); } }));
    },
    /** Tests and sign-out: nothing opened so far can write again. */
    dispose() { accts.clear(); vault.release(); stored = undefined; },
    /** For tests and measurements. */
    peek: (id: string) => accts.get(id)?.box ?? null,
  };
}
export type Durable = ReturnType<typeof createDurable>;
