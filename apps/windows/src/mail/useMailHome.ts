import { useCallback, useEffect, useRef, useState } from "react";
import { mailRuntime } from "./runtime.ts";
import { RECENT_STATUS_MS } from "./hub.ts";
import { FRESH_MS } from "./mail-cache.ts";
import { homeFilter, type HomeView } from "./home.ts";
import { createConfirmed } from "./mail-unread.ts";
import type { ActionKind, Label, Page, Status, Thread } from "./mail-types.ts";
import { MailError } from "./mail-types.ts";

type Read =
  | { phase: "loading"; status: Status | null; page: null; error: ""; retryAt: null }
  | { phase: "closed"; status: Status; page: null; error: ""; retryAt: null }
  | { phase: "ready"; status: Status; page: Page; error: "" | string; busy: boolean; retryAt: number | null }
  | { phase: "failed"; status: Status | null; page: null; error: string; retryAt: number | null };

const words = (e: unknown) => e instanceof MailError ? e.message : e instanceof Error ? e.message : "Mail could not be read.";
/** Home reads this many conversations of a view whatever number it shows (3, 5 or 8), so changing the number asks nothing more. */
export const HOME_READ = 8;
/** The automatic read waits this long past the end of Gmail's pause. */
const AUTO_MARGIN_MS = 400;
/** A failure that says nothing about whether the list on screen is still right. */
const passing = (e: unknown) => !(e instanceof MailError) || ["network", "unavailable", "server", "throttled"].includes(e.code);

/**
 * What the Home widget lists: the suggestions list of the connected account, read through the same shared cache as Mail, so a
 * young copy is shown with no request, a read already under way is joined, and a pause Gmail asked for holds every read of the
 * account. It asks again when Home does (`tick`: each minute while visible and on focus) and when the view changes, never when
 * only the number shown changes. A read that fails keeps the last list on screen and says so; when Gmail asked for a pause,
 * the list says it will read again and does so once by itself while the window is visible. It never reads a message.
 */
export function useMailHome(view: HomeView, tick: number) {
  const runtime = mailRuntime();
  const [read, setRead] = useState<Read>({ phase: "loading", status: null, page: null, error: "", retryAt: null });
  const [total, setTotal] = useState<{ account: string; unread: number | null } | null>(null);
  const serial = useRef(0), live = useRef(read), confirmedRef = useRef(createConfirmed()), owner = useRef<string | null>(null);
  const spent = useRef(false), waiting = useRef<{ until: number; run: () => void } | null>(null), cancel = useRef<(() => void) | null>(null);
  const confirmed = confirmedRef.current;
  live.current = read;

  const stopAuto = useCallback(() => { cancel.current?.(); cancel.current = null; waiting.current = null; }, []);
  /** Runs `run` once the pause is over and the window is visible; a hidden window keeps it waiting for the next visibility change. */
  const arm = useCallback((until: number, run: () => void) => {
    cancel.current?.();
    waiting.current = { until, run };
    const id = window.setTimeout(() => {
      cancel.current = null;
      if (document.visibilityState !== "visible") return;
      waiting.current = null;
      run();
    }, Math.max(0, until - Date.now()) + AUTO_MARGIN_MS);
    cancel.current = () => window.clearTimeout(id);
  }, []);
  useEffect(() => {
    const back = () => { const w = waiting.current; if (w && document.visibilityState === "visible") arm(w.until, w.run); };
    document.addEventListener("visibilitychange", back);
    return () => { document.removeEventListener("visibilitychange", back); stopAuto(); };
  }, [arm, stopAuto]);

  /** Gmail's unread Inbox messages for the Unread view: one shared read per refresh, never per row, and never one asked before a later refresh. */
  const countInbox = useCallback(async (account: string, mine: number, reuse: boolean) => {
    const adapter = runtime.adapterFor(account);
    const land = (labels: Label[] | null) => { if (mine === serial.current) setTotal({ account, unread: labels?.find(l => l.id === "INBOX")?.unread ?? null }); };
    try { land(await runtime.cache.labels(account, () => adapter.labels(), reuse)); }
    catch { land(null); return; }
    // A saved count shown first is replaced when Gmail answers.
    void adapter.pendingLabels?.()?.then(land, () => {});
  }, [runtime]);

  const load = useCallback(async (opts: { fresh?: boolean; auto?: boolean } = {}): Promise<void> => {
    const mine = ++serial.current;
    if (!opts.auto) spent.current = false;
    stopAuto();
    const keep = live.current;
    if (keep.phase === "ready") setRead({ ...keep, busy: true, retryAt: null });
    let account = "", key = "";
    const shown = (page: Page, error: string, retryAt: number | null, status: Status) => setRead({ phase: "ready", status, page, error, busy: false, retryAt });
    try {
      const status = await runtime.hub.recent(RECENT_STATUS_MS);
      if (mine !== serial.current) return;
      if (status.state !== "ready" || !status.capabilities.read || !status.accountId) { setRead({ phase: "closed", status, page: null, error: "", retryAt: null }); return; }
      account = status.accountId; key = "home:" + homeFilter[view];
      if (account !== owner.current) {
        if (owner.current !== null) setRead({ phase: "loading", status, page: null, error: "", retryAt: null });
        owner.current = account; confirmed.clear();
      }
      const cache = runtime.cache, copy = opts.fresh ? null : cache.copy(account, key);
      if (view === "Unread" && !cache.hold(account, key)) void countInbox(account, mine, !opts.fresh);
      // A copy read a moment ago is the answer; nothing is asked. Any change drops the copies of the account, so a copy is never older than one.
      if (copy && Date.now() - copy.at < FRESH_MS) { shown({ items: copy.items, nextCursor: copy.nextCursor, syncCursor: copy.syncCursor, fetchedAt: copy.fetchedAt ?? "", stale: false }, "", null, status); return; }
      const held = cache.hold(account, key);
      if (held) throw held.error;
      const since = confirmed.epoch;
      const fetched = await cache.read(account, key, () => runtime.adapterFor(account).home(homeFilter[view], HOME_READ), opts.fresh);
      if (mine !== serial.current) return;
      // What the service confirmed while this was being read is newer than the read.
      shown({ ...fetched, items: confirmed.apply(fetched.items, since) }, "", null, status);
    } catch (e) {
      if (mine !== serial.current) return;
      const latest = live.current, cache = runtime.cache;
      const hold = account ? cache.hold(account, key)?.ms ?? 0 : 0;
      const auto = passing(e) && hold > 0 && !spent.current;
      const retryAt = auto ? Date.now() + hold : null;
      const sentence = words(e);
      const copy = account ? cache.copy(account, key) : null;
      if (latest.phase === "ready" && owner.current === account) setRead({ ...latest, error: sentence, busy: false, retryAt });
      else if (copy && (passing(e) || (e instanceof MailError && e.code === "content")) && latest.status?.state === "ready") shown({ items: copy.items, nextCursor: copy.nextCursor, syncCursor: copy.syncCursor, fetchedAt: copy.fetchedAt ?? "", stale: true }, sentence, retryAt, latest.status);
      else setRead({ phase: "failed", status: latest.status, page: null, error: sentence, retryAt });
      if (retryAt !== null) {
        const again = () => {
          const still = cache.hold(account, key);
          if (still) { const until = Date.now() + still.ms; setRead(r => "retryAt" in r && r.retryAt !== null ? { ...r, retryAt: until } : r); arm(until, again); return; }
          spent.current = true;
          void load({ auto: true });
        };
        arm(retryAt, again);
      }
    }
  }, [runtime, view, arm, stopAuto, countInbox]);
  // Only the view or a new tick asks again. The number shown is cut from what was read, so it is not a reason to read.
  useEffect(() => { void load(); return () => { serial.current++; stopAuto(); }; }, [load, tick]);

  /**
   * A quick action on one row. It names the conversation and its revision, never a message, so the service changes the whole
   * conversation. Anything but "applied" or "unchanged" is read again, never assumed; a confirmed read leaves the Unread view
   * at once and is then read back. Returns a sentence for the owner.
   */
  async function act(thread: Thread, action: ActionKind): Promise<string> {
    const status = live.current.status;
    if (status?.state !== "ready") return "Mail is not connected.";
    // What the service holds has changed or may have: the copies of the account are no longer right, so the next read asks.
    const changed = () => { if (status.accountId) runtime.cache.forget(status.accountId); };
    try {
      const [result] = await runtime.adapterFor(status.accountId).act([{ threadId: thread.threadId, expectedRevision: thread.revision }], action);
      changed();
      if (result?.status === "applied" || result?.status === "unchanged") {
        confirmed.note([thread.threadId], action === "read" ? false : undefined);
        serial.current++;
        setRead(r => r.phase === "ready" ? { ...r, page: { ...r.page, items: r.page.items.flatMap(t => t.threadId !== thread.threadId ? [t] : action === "archive" ? [] : action === "read" ? [{ ...t, unread: false, labelIds: t.labelIds.filter(l => l !== "UNREAD") }] : [t]) } } : r);
        await load({ fresh: true });
        return "";
      }
      void load({ fresh: true });
      return !result || result.status === "uncertain" ? "Jarvis could not confirm that change. The list was read again." : result.status === "conflict" ? "That conversation changed. The list is up to date again." : "Mail could not change that conversation.";
    } catch (e) {
      changed();
      void load({ fresh: true });
      return words(e);
    }
  }
  return { read, unread: total && total.account === read.status?.accountId ? total.unread : null, reload: () => load(), act };
}
