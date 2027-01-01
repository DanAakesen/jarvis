import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { notify } from "../design/Feedback";
import { createComposer, emptyCompose, type Composer } from "./compose.ts";
import { createMailStore } from "./mail-store.ts";
import { RECENT_STATUS_MS } from "./hub.ts";
import { holdUnsaved, isUnsaved, mailRuntime, releaseUnsaved, takeUnsaved } from "./runtime.ts";
import type { DraftMode } from "./mail-types.ts";

const noSubscribe = () => () => {};
const timer = (fn: () => void, ms: number) => { const id = window.setTimeout(fn, ms); return () => window.clearTimeout(id); };

/** The Mail list and open conversation of one account. Every window of the app shares the runtime's hub, not this store. */
export function useMailStore(account: string | null) {
  const runtime = mailRuntime();
  const store = useMemo(() => createMailStore({ adapterFor: runtime.adapterFor, status: () => runtime.hub.recent(RECENT_STATUS_MS), cache: runtime.cache }), [account, runtime]);
  const state = useSyncExternalStore(store.subscribe, () => store.state);
  const hub = useSyncExternalStore(runtime.hub.subscribe, () => runtime.hub.status);
  useEffect(() => {
    void store.init();
    return () => store.dispose();
  }, [store, runtime]);
  // A change since the last sync is read on focus and every ninety seconds while the window is visible. No other polling.
  // A list read Gmail asked to wait for is read again by the store once the window is visible and the pause is over.
  useEffect(() => {
    const run = () => { if (document.visibilityState === "visible") { void store.sync(); store.resume(); } };
    const id = window.setInterval(run, 90_000);
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", run);
    return () => { window.clearInterval(id); window.removeEventListener("focus", run); document.removeEventListener("visibilitychange", run); };
  }, [store]);
  return { runtime, store, state, status: hub };
}

export type Writing = { accountId: string; draftId?: string; composer: Composer; mode: DraftMode; threadId?: string; messageId?: string; revision?: string; touched: boolean; inline: boolean; source?: { threadId: string; messageId: string; revision: string } };

/** Whether this writing holds anything worth keeping: the person typed, or Jarvis's suggestion or a rewrite is in the body. An untouched, empty reply is the only thing that is dropped. */
export const kept = (w: Writing) => w.touched || w.composer.resumed || w.composer.state.suggested > 0 || !!w.composer.state.alternative;

/** One message being written at a time: a new message, or a reply, reply-all or forward under a conversation. */
export function useWriting(store: ReturnType<typeof createMailStore>, accountId: string | null) {
  const runtime = mailRuntime();
  const [writing, setWriting] = useState<Writing | null>(null);
  const composer = writing?.composer ?? null;
  const empty = useMemo(() => emptyCompose(), []);
  const state = useSyncExternalStore(composer ? composer.subscribe : noSubscribe, () => composer ? composer.state : empty);
  const live = useRef<Writing | null>(null);
  live.current = writing;
  // Leaving the page saves what was typed first. Until that is done, and if it fails, the text waits in this window and comes back with Mail.
  useEffect(() => () => {
    const w = live.current;
    if (!w) return;
    const c = w.composer;
    const waiting = c.hasUnsaved() ? { ...w, inline: false } : null;
    if (waiting) holdUnsaved(waiting);
    void c.flush().then(() => {
      if (!waiting) return c.dispose();
      if (!c.hasUnsaved()) { if (releaseUnsaved(waiting)) c.dispose(); }
      else if (isUnsaved(waiting)) notify("A Mail draft could not be saved. Your text is kept; open Mail to continue.", { error: true });
    });
  }, []);
  useEffect(() => {
    const held = accountId && !live.current ? takeUnsaved(accountId) : null;
    if (held) setWriting(held);
  }, [accountId]);

  /** `suggest` names the one message a reply is for (ids and its own revision, frozen by the caller): the editor opens at once and the suggestion fills in when it arrives. */
  async function begin(next: { mode: DraftMode; threadId?: string; messageId?: string; revision?: string; draftId?: string; inline?: boolean; to?: { email: string; name?: string }[]; signature?: string; suggest?: { threadId: string; messageId: string; revision: string } }) {
    if (!accountId) return null;
    const sends = runtime.hub.sends ?? (await runtime.hub.refresh().then(() => runtime.hub.sends).catch(() => null));
    if (!sends || store.state.accountId !== accountId) return null;
    writing?.composer.dispose();
    const made = createComposer({ adapter: store.adapter, accountId, sends, schedule: timer, autosaveMs: 1500,
      currentSource: source => store.state.accountId === accountId && store.state.openId === source.threadId &&
        !!store.state.detail?.messages.some(m => m.threadId === source.threadId && m.messageId === source.messageId && m.revision === source.revision),
    });
    const revision = next.suggest?.revision ?? next.revision;
    setWriting({ accountId, draftId: next.draftId, composer: made, mode: next.mode, threadId: next.threadId, messageId: next.messageId, revision, source: next.suggest, touched: !!next.draftId, inline: next.inline ?? (!next.draftId && next.mode !== "compose") });
    if (next.draftId) await made.open(next.draftId);
    else await made.create({ ...next, revision, suggest: !!next.suggest });
    return made;
  }

  /** Leaves the writing area. A draft nobody has changed is removed so Drafts holds only real messages; anything else stays saved. */
  async function leave() {
    const current = live.current;
    if (!current) return;
    const { composer: c } = current;
    await c.flush();
    if (!kept(current) && c.state.draft && !c.state.saveError) await c.discard(); else c.close();
    c.dispose();
    setWriting(null);
    store.invalidate();
    void store.loadLabels();
  }

  /** The view calls this when the person types, so an untouched draft is removed on leave and a touched one is kept. */
  const touch = () => { if (live.current && !live.current.touched) live.current.touched = true; };
  /** Closes one editor that has nothing left in it, leaving whatever was opened after it. */
  const close = (made: Composer) => { made.dispose(); setWriting(w => w?.composer === made ? null : w); };
  return { writing, composer, state, begin, leave, touch, close, drop: () => { live.current?.composer.dispose(); setWriting(null); } };
}
