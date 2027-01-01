import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKey, type PointerEvent as ReactPointer } from "react";
import { ArrowClockwise, MagnifyingGlass, PencilSimpleLine, SidebarSimple, Signature, X, Envelope } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { Menu, MenuRow } from "../design/Menu";
import { notify, withdraw } from "../design/Feedback";
import { still } from "../design/motion";
import { Empty, Loading } from "../design/Widget";
import { useExitGuard } from "../ui/useExitGuard";
import "../design/library.css";
import "./mail.css";
import { MailCompose } from "./MailCompose.tsx";
import { MailList } from "./MailList.tsx";
import { MailReader } from "./MailReader.tsx";
import { createReading } from "./reading.ts";
import { Slot } from "./Slot.tsx";
import { dropAction, MailSidebar } from "./MailSidebar.tsx";
import { askJarvis, chosenMessage, deriveSelection, findDraftId, isUnsent, onMailIntent, setMailSelection, takeMailIntent } from "./assist.ts";
import { adrift, remember, restore, type Spot } from "./focus.ts";
import { draftKeepsContent, draftNotOpened, draftSentOrRemoved, draftUnreadable, gmailDrafts, type Composer } from "./compose.ts";
import { riskyFile, senderName } from "./format.ts";
import { MailError, draftGone, type ActionKind, type Attachment, type Draft, type DraftMode, type FolderId, type Label, type Message, type Place, type Thread } from "./mail-types.ts";
import { leaves, visibleItems, type MailState } from "./mail-store.ts";
import { useReaderHeight } from "./readerHeight.ts";
import { kept, useMailStore, useWriting } from "./useMail.ts";
import { parkedEvent, readParked, writeParked, type Held } from "./parked.ts";

type Chip = "all" | "unread" | "needs_reply";
type Dialog = { title: string; body?: string; confirm: string; cancel?: string; input?: { label: string; value: string; multiline?: boolean; max?: number }; danger?: boolean; resolve: (value: string | null) => void };
type Layout = { side: boolean; sideW: number };
/** Sends whose Undo or failure still has to bring a draft back: the receipt names the send, not the draft, so the pointer is kept here. */
type Outbox = Record<string, { draftId: string; at: number }>;

const layoutKey = "jarvis.windows.mail.layout";
const readLayout = (): Layout => {
  try { const v = JSON.parse(localStorage.getItem(layoutKey) ?? "{}"); return { side: v.side === true, sideW: Math.min(320, Math.max(160, +v.sideW || 208)) }; }
  catch { return { side: false, sideW: 208 }; }
};
const signatureKey = (account: string) => "jarvis.windows.mail.signature." + account;
// Sends whose Undo or outcome the list still has to act on. A draft lives in the service; these are only pointers to it.
const outboxKey = (account: string) => "jarvis.windows.mail.outbox." + account;
const outboxDays = 3;
const readOutbox = (account: string | null): Outbox => {
  const out: Outbox = {};
  if (!account) return out;
  try {
    const raw = JSON.parse(localStorage.getItem(outboxKey(account)) ?? "{}");
    if (!raw || typeof raw !== "object") return out;
    for (const [sendId, v] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
      if (v && typeof v === "object" && typeof v.draftId === "string" && typeof v.at === "number" && Date.now() - v.at < outboxDays * 86_400_000) out[sendId] = { draftId: v.draftId, at: v.at };
    }
  } catch { /* no pointers: an Undone message is still in Drafts */ }
  return out;
};
const writeOutbox = (account: string | null, all: Outbox) => {
  if (!account) return;
  try { if (Object.keys(all).length) localStorage.setItem(outboxKey(account), JSON.stringify(all)); else localStorage.removeItem(outboxKey(account)); } catch { /* the draft is then found in Drafts */ }
};

const phrase: Record<ActionKind, string> = {
  read: "Marked as read", unread: "Marked as unread", star: "Starred", unstar: "Star removed", important: "Marked important", unimportant: "Marked not important", archive: "Archived", inbox: "Moved to Inbox",
  spam: "Reported as spam", unspam: "Moved out of Spam", trash: "Moved to Trash", restore: "Restored", add_label: "Label added", remove_label: "Label removed",
};
const reason = (error: unknown, fallback: string) => error instanceof MailError ? error.message : error instanceof Error && error.message ? error.message : fallback;
const clock = (value: string | null) => value && !Number.isNaN(+new Date(value)) ? new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "";
const modeName: Record<DraftMode, string> = { reply: "Reply", reply_all: "Reply all", forward: "Forward", compose: "Draft" };
/** Names a saved reply by what it answers, from the message the draft belongs to when it is in this conversation. */
const resumeLabel = (held: Held, detail: MailState["detail"]) => {
  const m = held.messageId ? detail?.messages.find(x => x.messageId === held.messageId) : undefined;
  return m ? `Resume ${modeName[held.mode].toLowerCase()} to ${senderName(m.from)}, ${clock(m.at)}` : `Resume ${modeName[held.mode].toLowerCase()} draft`;
};

/** A drag handle between two panes: pointer and arrow keys. */
function Separator({ label, value, min, max, set, commit }: { label: string; value: number; min: number; max: number; set: (value: number) => void; commit: () => void }) {
  const start = useRef<{ x: number; value: number } | null>(null);
  const down = (event: ReactPointer) => { event.currentTarget.setPointerCapture(event.pointerId); start.current = { x: event.clientX, value }; event.currentTarget.setAttribute("data-drag", ""); };
  const move = (event: ReactPointer) => { if (start.current) set(Math.min(max, Math.max(min, start.current.value + event.clientX - start.current.x))); };
  const up = (event: ReactPointer) => { if (!start.current) return; start.current = null; event.currentTarget.removeAttribute("data-drag"); commit(); };
  const key = (event: ReactKey) => {
    const step = event.shiftKey ? 48 : 16;
    if (event.key === "ArrowLeft") { event.preventDefault(); set(Math.max(min, value - step)); commit(); }
    if (event.key === "ArrowRight") { event.preventDefault(); set(Math.min(max, value + step)); commit(); }
  };
  return <div className="jv-mail-sep" role="separator" aria-orientation="vertical" aria-label={label} aria-valuenow={Math.round(value)} aria-valuemin={min} aria-valuemax={max} tabIndex={0}
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key} />;
}

/**
 * Mail: folders, conversation list and reader in three panes, with inline reply and a full writing area. Everything reads and writes
 * through the Mail service; nothing is kept beyond the cache of this window. A send is queued by the service and its Undo bar
 * belongs to the whole app window (`SendBar.tsx`), so it survives leaving this page.
 */
export function MailView({ account }: { account: string | null }) {
  const { runtime, store, state } = useMailStore(account);
  const accountId = state.accountId;
  // One per connected account, so nothing read for an earlier one can be shown under this one.
  const reading = useMemo(() => accountId ? createReading(store.adapter, window.jarvisWindow?.mailPictures) : undefined, [store, accountId]);
  const writing = useWriting(store, accountId);
  const { composer } = writing;
  const [layout, setLayoutState] = useState(readLayout);
  const layoutRef = useRef(layout);
  const setLayout = (next: Partial<Layout>) => { layoutRef.current = { ...layoutRef.current, ...next }; setLayoutState(layoutRef.current); };
  const saveLayout = () => { try { localStorage.setItem(layoutKey, JSON.stringify(layoutRef.current)); } catch { /* the width then lasts for this session */ } };
  const [narrow, setNarrow] = useState(false);
  const [pane, setPane] = useState<"side" | "list">("list");
  const [cursor, setCursor] = useState<string | null>(null);
  const [active, setActive] = useState("");
  // Where Home pointed: the reader opens that message and puts focus on it, once per arrival.
  const [aim, setAim] = useState<{ id: string; n: number } | null>(null);
  const [search, setSearch] = useState("");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [labelMenu, setLabelMenu] = useState<{ anchor: HTMLElement; ids: string[] } | null>(null);
  // The open row folds away (`closing`) before the store lets go of it; a row that gives way to another folds as a `ghost` of what it showed.
  const [closing, setClosing] = useState(false);
  const [ghost, setGhost] = useState<{ id: string; detail: MailState["detail"]; height: number } | null>(null);
  const [replyClosing, setReplyClosing] = useState(false);
  const [parkedTick, setParkedTick] = useState(0);
  useEffect(() => {
    const reread = () => setParkedTick(n => n + 1);
    window.addEventListener(parkedEvent, reread);
    return () => window.removeEventListener(parkedEvent, reread);
  }, []);
  const cols = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const afterShut = useRef<(() => void) | null>(null);
  const height = useReaderHeight(box, state.openId);
  const ready = state.phase === "ready";
  const caps = state.status?.capabilities;
  // The Unread view shows only conversations that are unread; a row that was read stays loaded but leaves the list, except the open one, which stays until it is closed.
  const unreadRows = visibleItems(state);
  const baseRows = !state.unreadOnly || !state.openId || unreadRows.some(t => t.threadId === state.openId) ? unreadRows
    : state.items.filter(t => t.threadId === state.openId || unreadRows.some(u => u.threadId === t.threadId));
  // A conversation just answered keeps its place until the person opens another row or changes the view, so the row does not jump away under the pointer.
  const [pin, setPin] = useState<{ id: string; index: number } | null>(null);
  // A conversation opened from a saved draft that the list does not hold (the Drafts view was showing) is shown at the top while it is open.
  const [extra, setExtra] = useState<Thread | null>(null);
  const shown = (() => {
    const rows = (() => {
      if (!pin) return baseRows;
      const at = baseRows.findIndex(t => t.threadId === pin.id);
      if (at < 0 || at === pin.index) return baseRows;
      const rest = baseRows.filter((_, i) => i !== at);
      rest.splice(Math.min(pin.index, rest.length), 0, baseRows[at]);
      return rest;
    })();
    return extra && !rows.some(t => t.threadId === extra.threadId) ? [extra, ...rows] : rows;
  })();
  const placeKey = JSON.stringify(state.place);
  useEffect(() => { setPin(null); setExtra(null); }, [placeKey, state.query, state.unreadOnly]);
  useEffect(() => { if (extra && state.openId !== extra.threadId) setExtra(null); }, [extra, state.openId]);
  useEffect(() => { if (cursor && !shown.some(t => t.threadId === cursor)) setCursor(null); }, [cursor, shown]);
  useEffect(() => { if (!state.openId) { setClosing(false); setReplyClosing(false); } }, [state.openId]);

  useExitGuard(() => composer?.hasUnsaved() ? "a Mail draft with unsaved changes" : false);

  useEffect(() => {
    const area = cols.current;
    if (!area) return;
    const measure = () => setNarrow(area.clientWidth < 900);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [ready]);

  // Where focus (and the caret) was before a question was asked, so answering it returns there unless the answer took that place away.
  const asked = useRef<Spot | null>(null);
  const ask = useCallback((d: Omit<Dialog, "resolve">) => { asked.current = remember(); return new Promise<string | null>(resolve => setDialog({ ...d, resolve })); }, []);
  const settle = (value: string | null) => {
    dialog?.resolve(value); setDialog(null);
    const spot = asked.current; asked.current = null;
    requestAnimationFrame(() => { if (adrift()) restore(spot); });
  };

  // Focus belongs to the person. When the row they were working in goes away, folds, or is acted on, focus moves to that row, or to the one that takes its place, never to the page.
  const lost = useRef<{ id: string; index: number } | null>(null);
  const outside = useRef<Spot | null>(null);
  const rowButton = (id: string | undefined) => (id && document.getElementById("mail-row-" + id)?.querySelector<HTMLElement>(".jv-mail-main")) || null;
  function carry(ids: string[]) {
    const here = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const slotOf = (id: string) => document.getElementById("mail-row-" + id)?.closest(".jv-mail-item") ?? null;
    const mine = !!here && (ids.some(id => slotOf(id)?.contains(here)) || !!here.closest(".jv-mail-bulk"));
    const index = Math.min(...ids.map(id => shown.findIndex(t => t.threadId === id)).filter(i => i >= 0));
    if ((!mine && !adrift()) || !Number.isFinite(index)) return;
    if (here && !here.closest(".jv-mail-row") && !here.closest(".jv-mail-bulk")) rowButton(shown[index]!.threadId)?.focus({ preventScroll: true });
    lost.current = { id: shown[index]!.threadId, index };
  }
  // Focus is held for a row until the change that may take it away has been answered and the list read after it has drawn.
  const holds = useRef(0);
  const hold = (done: Promise<unknown>) => {
    holds.current++;
    void done.catch(() => { }).then(() => requestAnimationFrame(() => requestAnimationFrame(() => { holds.current = Math.max(0, holds.current - 1); if (!holds.current) lost.current = null; })));
  };
  const settled = () => hold(Promise.resolve());

  /** Saves what is being written; asks first when it could not be saved. Resolves false when the person stays. The draft is left open. */
  async function saveWriting(): Promise<boolean> {
    const w = writing.writing;
    if (!w) return true;
    await w.composer.flush();
    if (w.composer.state.phase === "ready" && (w.composer.state.saveError || w.composer.hasUnsaved())) {
      const { final, removed, saveError } = w.composer.state;
      const choice = await ask(removed
        ? { title: "This draft was removed elsewhere", body: "Leave and your unsaved text is lost. Keep editing to save it as a new draft.", confirm: "Leave anyway", cancel: "Keep editing", danger: true }
        : final
        ? { title: "This draft can’t be saved", body: saveError === draftKeepsContent ? "Saving here would remove its links or pictures. Leave and your edits are lost. Copy your text or make the change in Gmail first." : "Gmail can’t read all of this draft, so your edits can’t be saved. Leave and they are lost. Copy your text or open the draft in Gmail first.", confirm: "Leave anyway", cancel: "Keep editing", danger: true }
        : { title: "This draft could not be saved", body: "Leave and the last changes are lost. Keep editing to try again.", confirm: "Leave anyway", cancel: "Keep editing", danger: true });
      if (choice === null) return false;
      writing.drop();
      return true;
    }
    return true;
  }
  /** A reply that was written in (or that Jarvis drafted) and is closed stays one click away on its conversation. */
  function park() {
    const w = writing.writing, draftId = w?.composer.state.draft?.draftId;
    if (!w || !accountId || !w.inline || !kept(w) || !draftId || !w.threadId) return;
    if (w.composer.state.removed) return unpark(draftId);
    writeParked(accountId, { ...readParked(accountId), [draftId]: { threadId: w.threadId, mode: w.mode, messageId: w.messageId } });
    setParkedTick(n => n + 1);
  }
  const unpark = (draftId: string | undefined) => {
    if (!accountId || !draftId) return;
    const all = readParked(accountId);
    if (all[draftId]) { delete all[draftId]; writeParked(accountId, all); setParkedTick(n => n + 1); }
  };
  /** Flushes the draft being written and leaves it; asks first when it could not be saved. Resolves false when the person stays. */
  async function leaveWriting(): Promise<boolean> {
    if (!writing.writing) return true;
    if (!(await saveWriting())) return false;
    park();
    await writing.leave();
    return true;
  }

  const signature = () => { try { return (accountId && localStorage.getItem(signatureKey(accountId))) || ""; } catch { return ""; } };

  /** Brings the open row into view for the height it will have, from where the list is now, without waiting for the row to finish growing. */
  function reveal(id: string, fitted = false) {
    const area = box.current, row = document.getElementById("mail-row-" + id);
    if (!area || !row) return;
    const shrinking = document.querySelector<HTMLElement>(".jv-mail-slot[data-ghost]");
    const above = shrinking && (shrinking.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) ? shrinking.offsetHeight : 0;
    const top = row.getBoundingClientRect().top - area.getBoundingClientRect().top + area.scrollTop - above;
    const end = top + row.offsetHeight + 6 + height.shown;
    const wanted = Math.max(0, fitted ? top : Math.min(top, Math.max(area.scrollTop, end - area.clientHeight)));
    if (Math.abs(wanted - area.scrollTop) > 1) area.scrollTo({ top: wanted, behavior: still() ? "auto" : "smooth" });
  }

  /** The row folds away; whatever is being written is saved and stays mounted until the fold is done. */
  async function closeRow() {
    if (!(await saveWriting())) return;
    store.forgo();
    if (state.openId) carry([state.openId]);
    afterShut.current = () => { park(); void writing.leave(); };
    setClosing(true);
  }
  function shut() {
    afterShut.current?.(); afterShut.current = null;
    store.closeDetail();
    setClosing(false); setReplyClosing(false);
    settled();
  }

  async function openThread(thread: Thread) {
    setCursor(thread.threadId);
    if (state.openId === thread.threadId && !closing) return void closeRow();
    if (!(await leaveWriting())) return;
    setActive("");
    setReplyClosing(false);
    if (thread.draftId && state.place.kind === "folder" && state.place.id === "drafts") { await openDraft(thread.draftId); return; }
    void openRow(thread.threadId, thread.messageId, true);
  }
  // A row names its conversation's newest message. When that turns out to be a saved draft, the newest mail is the one in view instead.
  const rowTarget = useRef("");
  /** Opens a row. One that is open folds away while this one opens, so the rows move continuously. Resolves when the conversation has been read. `markRead` says Dan opened it. */
  function openRow(threadId: string, messageId?: string, markRead = false, folder?: FolderId): Promise<void> {
    if (state.openId && state.openId !== threadId && state.detail) setGhost({ id: state.openId, detail: state.detail, height: height.shown });
    setClosing(false);
    setActive(messageId ?? "");
    rowTarget.current = messageId ?? "";
    if (pin && pin.id !== threadId) setPin(null);
    const read = store.open(threadId, messageId, { markRead, folder });
    requestAnimationFrame(() => reveal(threadId));
    return read;
  }
  useEffect(() => {
    const aimed = state.detail?.messages.find(m => m.messageId === rowTarget.current);
    if (!aimed) return;
    rowTarget.current = "";
    if (active === aimed.messageId && isUnsent(aimed)) setActive(chosenMessage(state.detail, "")!.messageId);
  }, [state.detail, active]);

  const finding = useRef(false);
  /** A saved draft seen in its conversation (one Jarvis wrote, or one from another device) opens in the ordinary editor. */
  async function editDraft(message: Message) {
    if (finding.current) return;
    finding.current = true;
    try {
      const draftId = await findDraftId(store.adapter, message.messageId);
      if (store.state.openId !== message.threadId) return;
      if (draftId) return void await resume(draftId);
      notify("That draft is no longer in Drafts. It may have been changed or sent.", { error: true });
      void store.open(message.threadId, undefined, { fresh: true, current: true });
    } catch (error) { notify(reason(error, "Drafts could not be read. Try again."), { error: true }); }
    finally { finding.current = false; }
  }

  // One notice per draft: its latest outcome replaces what was said before, and opening it takes it down.
  const draftTag = (draftId: string) => "mail-draft:" + accountId + ":" + draftId;
  /** A draft the provider confirmed is missing: its own pointer goes, it is said once and Drafts is read again. Nothing else is touched. */
  function saidGone(draftId: string) {
    unpark(draftId); notify(draftSentOrRemoved, { error: true, tag: draftTag(draftId) });
    store.invalidate();
    if (store.state.place.kind === "folder" && store.state.place.id === "drafts") void store.load({ fresh: true });
  }
  // Missing when the editor read it, on the first try or a Retry: there is nothing to write in, so it closes.
  const dismissed = useRef<Composer | null>(null);
  function closeGone(made: Composer, draftId: string) {
    if (dismissed.current === made) return;
    dismissed.current = made;
    writing.close(made);
    saidGone(draftId);
  }
  useEffect(() => {
    const w = writing.writing;
    if (!w?.draftId) return;
    if (writing.state.phase === "ready") withdraw(draftTag(w.draftId));
    else if (writing.state.phase === "failed" && writing.state.removed) closeGone(w.composer, w.draftId);
  }, [writing.state]);

  /**
   * Opens a saved draft where it belongs: beside the exact original it answers, read from the draft's own source (`threadId`, `messageId`
   * and mode), the same way from the Drafts folder, Resume, Undo and a failed send. The service is the authority; the pointers kept on this PC
   * only offer the way in. A draft with no source (a new message, one made elsewhere) opens on its own, and so does a reply whose original
   * can no longer be read, saying so: no message is ever guessed, and the draft is never dropped.
   */
  async function openDraft(draftId: string): Promise<boolean> {
    let draft: Draft;
    const tag = draftTag(draftId);
    try { draft = await store.adapter.getDraft(draftId); }
    catch (error) {
      if (draftGone(error)) saidGone(draftId);
      else if (error instanceof MailError && error.code === "content") notify(draftUnreadable.open, { error: true, tag, open: () => openLink(gmailDrafts) });
      else notify(error instanceof MailError && error.code === "not-found" ? draftNotOpened : reason(error, draftNotOpened), { error: true, tag });
      return false;
    }
    const { threadId, messageId } = draft;
    /** The editor reads the draft once more, so it can fail too. */
    const failed = (made: Composer) => {
      if (made.state.removed) return closeGone(made, draftId);
      notify(made.state.error, { error: true, tag });
    };
    const alone = async (why?: string) => {
      store.closeDetail(); setGhost(null); setClosing(false); setReplyClosing(false); setActive("");
      const made = await writing.begin({ mode: "compose", draftId });
      if (made?.state.phase === "failed") { if (!made.state.final) failed(made); return false; }
      if (why) notify(why);
      return true;
    };
    if (draft.mode === "compose") return alone();
    if (!threadId || !messageId) return alone("This reply has no original message on record, so it is open on its own. Nothing was guessed.");
    setReplyClosing(false);
    if (state.place.kind === "folder" && state.place.id === "drafts") await store.setPlace({ kind: "folder", id: "inbox" });
    const have = () => store.state.openId === threadId && !!store.state.detail?.messages.some(m => m.messageId === messageId);
    if (have()) setActive(messageId); else await openRow(threadId, messageId);
    if (!have()) return alone("The original message could not be read, so the draft is open on its own. It is still saved.");
    const row = store.state.detail!.thread;
    if (!store.state.items.some(t => t.threadId === threadId)) setExtra(row);
    const made = await writing.begin({ mode: draft.mode, threadId, messageId, draftId, inline: true });
    if (made?.state.phase === "failed") {
      // A removed draft's editor is closed by `failed`.
      if (!made.state.removed) void writing.leave();
      if (made.state.final) notify(draftUnreadable.open, { error: true, tag, open: () => openLink(gmailDrafts) });
      else failed(made);
      return false;
    }
    return true;
  }

  async function go(place: Place) {
    if (!(await leaveWriting())) return;
    setGhost(null); setSearch(""); setPane("list");
    await store.setPlace(place);
  }

  async function chip(next: Chip) {
    if (!(await leaveWriting())) return;
    if (next === "needs_reply") return void (await store.setPlace({ kind: "folder", id: "needs_reply" }));
    if (state.place.kind === "folder" && state.place.id === "needs_reply") { await store.setPlace({ kind: "folder", id: "inbox" }); if (next === "unread") await store.setUnreadOnly(true); return; }
    await store.setUnreadOnly(next === "unread");
  }
  const chipNow: Chip = state.place.kind === "folder" && state.place.id === "needs_reply" ? "needs_reply" : state.unreadOnly ? "unread" : "all";

  async function act(action: ActionKind, ids?: string[], labelId?: string) {
    const target = ids ?? (state.selected.length ? state.selected : state.openId ? [state.openId] : cursor ? [cursor] : []);
    if (!target.length) return;
    const leaving = state.openId && target.includes(state.openId) && ["archive", "trash", "spam"].includes(action);
    if (leaving && writing.writing?.threadId === state.openId && !(await saveWriting())) return;
    // Only an action that takes the row out of this list moves focus; a star or a label leaves it where the person is.
    if (leaves(action, state.place)) carry(target);
    const out = await store.act(action, target, labelId).finally(settled);
    if (!out || !out.applied || action === "read" || action === "unread") return;
    if (leaving) { park(); void writing.leave(); }
    if (out.undo) notify(out.applied < target.length ? phrase[action] + " " + out.applied + " of " + target.length : phrase[action], { undo: () => { void store.undo(out.undo!); } });
  }

  // Two presses can arrive before React mounts the editor, including across a refresh or a draft save.
  const startingReply = useRef(false);
  // Asking again for the reply that is already open reuses it; the reader is told, so a narrow window turns from the original to that reply.
  const [again, setAgain] = useState(0);
  const askedAgain = () => { setReplyClosing(false); setAgain(n => n + 1); };
  // A reply asked while another is open on this conversation swaps the draft under the same editor, so the reader is told once the new one is there.
  const replacing = () => !!writing.writing?.inline && writing.writing.threadId === state.openId;
  async function reply(mode: DraftMode, message: Message, withJarvis = false) {
    const { threadId, messageId } = message;
    const open = writing.writing;
    if (open?.inline && open.mode === mode && open.threadId === threadId && open.messageId === messageId) {
      askedAgain();
      // The failed composer owns the only create key and the original suggestion intent.
      if (open.composer.state.phase === "failed") { await open.composer.retry(); return; }
      if (!withJarvis || open.composer.state.phase !== "ready") return;
      const revision = open.revision ?? open.source?.revision ?? message.revision;
      if (revision !== message.revision || store.state.accountId !== accountId) {
        notify("The original message changed. Reopen it before asking again.", { error: true });
        return;
      }
      open.source = { threadId, messageId, revision };
      void open.composer.suggest(open.source);
      return;
    }
    if (startingReply.current) return;
    startingReply.current = true;
    try {
      // A new suggestion, or a reply draft, waits for a change still on its way (the read of an opened conversation) so it names the current message.
      await store.refreshed();
      const current = store.state.accountId === accountId && store.state.openId === threadId
        ? store.state.detail?.messages.find(m => m.messageId === messageId) : undefined;
      if (!current) { notify("Reopen the original message before replying.", { error: true }); return; }
      const source = { threadId, messageId, revision: current.revision };
      const swap = replacing();
      if (!(await leaveWriting())) return;
      if (await writing.begin({ mode, ...source, signature: signature(), suggest: withJarvis ? source : undefined }) && swap) askedAgain();
    } finally { startingReply.current = false; }
  }
  /** A retry never changes the source revision under an existing draft. */
  async function suggestAgain() {
    const w = writing.writing;
    if (!w?.source || !w.inline) return;
    const { threadId, messageId, revision } = w.source;
    await store.open(threadId, undefined, { fresh: true });
    if (writing.writing !== w) return;
    const held = store.state.openId === threadId ? store.state.detail?.messages.find(m => m.messageId === messageId) : undefined;
    if (store.state.accountId !== accountId || held?.revision !== revision) {
      notify("The original message changed or is unavailable. Reopen it before asking again.", { error: true });
      return;
    }
    void w.composer.suggest(w.source);
  }
  /** Close on the reply: the column slides out, then the draft is left (kept when it was written in). */
  async function closeReply() {
    if (!(await saveWriting())) return;
    setReplyClosing(true);
  }
  function replyGone() {
    if (!replyClosing) return;
    park();
    void writing.leave();
    setReplyClosing(false);
  }
  async function resume(draftId: string) {
    if (!(await leaveWriting())) return;
    await openDraft(draftId);
  }
  /** Send: the row folds to its own place at once; the service's receipts (Undo, sent, uncertain) are followed below. */
  function sentFrom(entry: { sendId: string }, draftId: string) {
    const w = writing.writing;
    if (!w) return;
    if (accountId) writeOutbox(accountId, { ...readOutbox(accountId), [entry.sendId]: { draftId, at: Date.now() } });
    unpark(draftId);
    if (!w.threadId) { writing.drop(); store.invalidate(); void store.load({ fresh: true }); return; }
    carry([w.threadId]);
    setPin({ id: w.threadId, index: Math.max(0, shown.findIndex(t => t.threadId === w.threadId)) });
    afterShut.current = () => { writing.drop(); store.invalidate(); hold(store.load({ fresh: true })); };
    setClosing(true);
  }
  async function compose() {
    if (!(await leaveWriting())) return;
    store.closeDetail(); setGhost(null); setClosing(false); setActive("");
    await writing.begin({ mode: "compose", signature: signature() });
  }

  const drop = (target: { folder: FolderId } | { label: Label }, ids: string[]) => {
    if ("label" in target) return void act("add_label", ids, target.label.id);
    const action = dropAction[target.folder];
    if (action) void act(action, ids);
  };

  async function download(message: Message, file: Attachment) {
    if (riskyFile(file.name) && (await ask({ title: "Save " + file.name + "?", body: "This kind of file can run programs on your PC. Save it only if you expected it and trust the sender.", confirm: "Save anyway", danger: true })) === null) return;
    try {
      const { bytes } = await store.adapter.download(message.messageId, file.id);
      if (window.jarvisWindow?.mailSave) { if (await window.jarvisWindow.mailSave(file.name, new Uint8Array(bytes))) notify("Saved " + file.name); return; }
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      const link = document.createElement("a");
      link.href = url; link.download = file.name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (error) { notify(reason(error, "The attachment could not be downloaded."), { error: true }); }
  }
  const openLink = (url: string) => { if (window.jarvisWindow?.openWebLink) void window.jarvisWindow.openWebLink(url); else window.open(url, "_blank", "noopener,noreferrer"); };

  async function newLabel() {
    const name = await ask({ title: "New label", confirm: "Create", input: { label: "Name", value: "", max: 100 } });
    if (!name?.trim()) return;
    try { await store.createLabel(name); } catch (error) { notify(reason(error, "The label could not be created."), { error: true }); }
  }
  async function renameLabel(label: Label) {
    const name = await ask({ title: "Rename label", confirm: "Rename", input: { label: "Name", value: label.name, max: 100 } });
    if (!name?.trim() || name.trim() === label.name) return;
    try { await store.renameLabel(label.id, name); } catch (error) { notify(reason(error, "The label could not be renamed."), { error: true }); }
  }
  async function removeLabel(label: Label) {
    if ((await ask({ title: "Delete " + label.name + "?", body: "The label is removed from every conversation. The conversations stay.", confirm: "Delete label", danger: true })) === null) return;
    try { await store.deleteLabel(label.id); } catch (error) { notify(reason(error, "The label could not be deleted."), { error: true }); }
  }
  async function editSignature() {
    if (!accountId) return;
    const value = await ask({ title: "Signature", body: "Added to new messages and replies on this PC.", confirm: "Save", input: { label: "Signature", value: signature(), multiline: true, max: 1000 } });
    if (value === null) return;
    try { if (value.trim()) localStorage.setItem(signatureKey(accountId), value.trim()); else localStorage.removeItem(signatureKey(accountId)); } catch { notify("The signature could not be saved on this PC.", { error: true }); }
  }

  // Search: ran after a short pause, and never while the field is only being cleared by a place change.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (search.trim() === state.query.trim()) return;
    const timer = window.setTimeout(() => { void leaveWriting().then(stay => { if (stay) { setPane("list"); void store.setQuery(search.trim()); } }); }, 350);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Home sets where Mail opens: a conversation, or a new message.
  useEffect(() => {
    if (!ready) return;
    const take = () => {
      const intent = takeMailIntent();
      if (!intent) return;
      if (intent.compose) void compose();
      else if (intent.thread) { const { threadId, messageId, folder } = intent.thread; void leaveWriting().then(stay => { if (!stay) return; setCursor(threadId); setAim(messageId ? { id: messageId, n: Date.now() } : null); void openRow(threadId, messageId, true, folder); }); }
    };
    take();
    return onMailIntent(take);
  }, [ready, store]);

  // What Chat and Voice may read: ids and revisions of the message in view, or of the saved, unchanged draft, only while Mail is ready.
  const wSelection = writing.state.selection, wTarget = writing.state.target;
  useEffect(() => {
    const next = deriveSelection({ ready, assist: !!caps?.assist, accountId, writing: !!composer, composerSelection: wSelection, detail: state.detail, active });
    setMailSelection(next, composer && next && next === wSelection ? wTarget : null);
  }, [ready, caps?.assist, accountId, composer, wSelection, wTarget, state.detail, active]);
  useEffect(() => () => setMailSelection(null), []);
  const askChat = (text: string, selected = composer?.state.selection ?? null) => {
    if (!askJarvis(text, selected)) notify("Mail request not sent. Check the selection and try again when Chat is free of replies, Live calls and Home messages.", { error: true });
  };

  const openLabelMenu = (anchor: HTMLElement, ids: string[]) => { if (state.labels.some(l => l.type === "user")) setLabelMenu({ anchor, ids }); else notify("Create a label first, in the label list on the left."); };

  // Keyboard: letters outside text fields, arrows inside the list. Nothing here sends or deletes for good.
  // Typing is never taken: every field, the editor and the selects keep all their keys. The reply, the writing page, menus and questions own theirs, so a letter on a button there is no shortcut.
  // Inside the open conversation a letter is a shortcut only on the letter itself or on one of its messages: on the bar's buttons, the sender line, the earlier-messages
  // toggle, an attachment or the resize handle it does nothing, and there it acts on the conversation that is open, never on rows selected elsewhere in the list.
  function keys(event: ReactKey) {
    const target = event.target as HTMLElement;
    if (dialog || event.ctrlKey || event.metaKey || event.altKey) return;
    if (target.isContentEditable || target.closest("textarea, select, input:not([type=checkbox])")) { if (event.key === "Escape" && target.closest("input[type=search]")) { setSearch(""); target.blur(); } return; }
    if (target.closest(".jv-mail-over, [role=menu], [role=dialog]") || (target.closest(".jv-mail-replycol") && event.key !== "Escape")) return;
    const inReader = !!target.closest(".jv-mail-inline");
    if (inReader && event.key !== "Escape" && !target.matches(".jv-mail-letter, .jv-mail-msg")) return;
    const here = inReader ? state.openId : cursor;
    const only = inReader && state.openId ? [state.openId] : undefined;
    const items = shown, index = Math.max(0, items.findIndex(t => t.threadId === cursor));
    const inList = !!target.closest(".jv-mail-row");
    // The open conversation may no longer be a row of the list (read, in the Unread view) and is then known from the reader.
    const known = (id: string | null) => items.find(x => x.threadId === id) ?? (id && state.detail?.thread.threadId === id ? state.detail.thread : undefined);
    // The cursor is the row that holds focus, so moving it moves focus; the list scrolls to it.
    const move = (by: number) => { if (!items.length) return; const next = items[Math.min(items.length - 1, Math.max(0, cursor ? index + by : 0))]!; setCursor(next.threadId); rowButton(next.threadId)?.focus({ preventScroll: true }); };
    switch (event.key) {
      case "j": move(1); break;
      case "k": move(-1); break;
      case "ArrowDown": if (!inList) return; move(1); break;
      case "ArrowUp": if (!inList) return; move(-1); break;
      case "o": { const t = items.find(x => x.threadId === here); if (t) void openThread(t); break; }
      case "x": if (here) store.select(state.selected.includes(here) ? state.selected.filter(id => id !== here) : [...state.selected, here]); break;
      case "e": void act("archive", only); break;
      case "#": case "Delete": void act("trash", only); break;
      case "!": void act("spam", only); break;
      case "s": { const t = known(state.openId ?? cursor); if (t) void act(t.starred ? "unstar" : "star", [t.threadId]); break; }
      case "c": void compose(); break;
      case "r": { const m = chosenMessage(state.detail, active); if (m && !isUnsent(m) && caps?.drafts && caps.send) void reply("reply", m); break; }
      case "/": searchBox.current?.focus(); break;
      case "Escape": if (state.selected.length) store.select([]); else if (state.openId && !closing) void closeRow(); else if (narrow && pane === "side") setPane("list"); else return; break;
      default: return;
    }
    event.preventDefault();
  }

  // The header speaks only for the Inbox while it is on screen, as on the iPhone; other folders show theirs beside their names.
  const unreadTotal = state.place.kind === "folder" && state.place.id === "inbox" ? state.labels.find(l => l.id === "INBOX")?.unread : undefined;
  const dragIds = (thread: Thread) => state.selected.includes(thread.threadId) ? state.selected : [thread.threadId];
  const placeName = store.placeName();
  const showSide = narrow ? pane === "side" : layout.side;
  const showList = narrow ? pane === "list" : true;
  const draftThread = writing.writing && !writing.writing.inline ? state.items.find(t => t.draftId && t.draftId === writing.state.draft?.draftId)?.threadId ?? null : null;
  const listState = { ...state, items: shown, ...(draftThread ? { openId: draftThread } : {}) };
  const parked = accountId && parkedTick >= 0 ? readParked(accountId) : {};

  // Focus returns once what held it has gone: the row's neighbour after an action or a fold, and, after the writing page closes, the place it was opened from.
  const onPage = !!composer && !!writing.writing && !writing.writing.inline;
  const wasPage = useRef(false);
  // Our own refocusing must not count as the person moving: the target may still be the row that is about to go, so the claim stays until the change is answered.
  const own = useRef(false);
  const land = (el: HTMLElement | null | undefined) => { own.current = true; try { el?.focus({ preventScroll: true }); } finally { own.current = false; } };
  useLayoutEffect(() => {
    const gone = lost.current;
    if (gone && adrift()) land(rowButton(gone.id) ?? rowButton(shown[Math.min(gone.index, shown.length - 1)]?.threadId) ?? rowButton(shown[0]?.threadId));
    else if (wasPage.current && !onPage && adrift()) {
      if (!restore(outside.current)) land(rowButton(cursor ?? undefined) ?? rowButton(shown[0]?.threadId));
    }
    wasPage.current = onPage;
  });
  const seen = (event: React.FocusEvent) => {
    if (!own.current) lost.current = null;
    const el = event.target as HTMLElement;
    if (!el.closest(".jv-mail-over, [role=dialog]")) outside.current = remember(el);
  };

  // A message whose formatted view landed may make its row taller: keep it in view unless the person has scrolled past it.
  useEffect(() => {
    const area = box.current, row = height.settled ? document.getElementById("mail-row-" + height.settled) : null;
    if (area && row && row.getBoundingClientRect().top >= area.getBoundingClientRect().top) reveal(height.settled!);
  }, [height.settled]);

  // Fit takes the open row to the top of the list and Restore returns the list to where it was, both from where it is now.
  const listAt = useRef<number | null>(null);
  const fitWas = useRef(false);
  useLayoutEffect(() => {
    if (fitWas.current === height.fit) return;
    fitWas.current = height.fit;
    const area = box.current;
    if (!area || !state.openId) return;
    if (height.fit) { listAt.current = area.scrollTop; reveal(state.openId, true); }
    else if (listAt.current !== null) { area.scrollTo({ top: listAt.current, behavior: still() ? "auto" : "smooth" }); listAt.current = null; }
  }, [height.fit]);

  // What the service says happened to a send, whichever page was open: Undo and a failure bring the draft back in its row, a confirmed send refreshes the list,
  // and an unconfirmed one is said, never guessed.
  const handle = useRef<(sendId: string, status: string) => void>(() => {});
  handle.current = (sendId, status) => {
    const item = readOutbox(accountId)[sendId];
    if (!item) return;
    const forget = () => { const all = readOutbox(accountId); delete all[sendId]; writeOutbox(accountId, all); };
    if (status === "cancelled" || status === "failed") {
      forget();
      // Undo can land while the row is still folding after Send: stop that fold, or it would drop the draft that is about to come back.
      afterShut.current = null; setClosing(false);
      void (async () => {
        if (writing.writing && !(await leaveWriting())) return;
        const back = await openDraft(item.draftId);
        if (back && status === "failed") notify("The message was not sent. It is back here as a draft.", { error: true });
      })();
    } else if (status === "sent") {
      forget(); store.invalidate();
      // The list is read again: a conversation that leaves it (a reply no longer needs one) hands focus to its neighbour, never to the page.
      const id = document.activeElement?.closest(".jv-mail-row")?.id.replace(/^mail-row-/, ""), index = shown.findIndex(t => t.threadId === id);
      if (id && index >= 0) lost.current = { id, index };
      hold(store.load({ fresh: true }));
    }
    else if (status === "uncertain") { forget(); notify("Delivery could not be confirmed. Check Sent before sending again.", { error: true }); store.invalidate(); }
  };
  useEffect(() => {
    const sends = runtime.hub.sends;
    if (!ready || !sends) return;
    const look = () => { for (const entry of sends.snapshot()) handle.current(entry.sendId, entry.status); };
    look();
    return sends.subscribe(look);
  }, [ready, runtime.hub.sends]);

  const slotFor = (threadId: string) => {
    const reader = (detail: MailState["detail"], frozen: boolean) => <MailReader state={{ detail, detailState: frozen ? "idle" : state.detailState, detailError: state.detailError, detailRetryAt: frozen ? null : state.detailRetryAt, detailContent: !frozen && state.detailContent, recovery: state.recovery, recoverAt: state.recoverAt }}
      place={state.place} status={state.status} active={active} setActive={setActive} aim={aim} height={height} frozen={frozen} reading={reading}
      act={a => void act(a, [threadId])} label={anchor => openLabelMenu(anchor, [threadId])}
      reply={(mode, message) => void reply(mode, message)} suggest={message => void reply("reply", message, true)}
      ask={text => void store.refreshed().then(() => { if (store.state.openId === threadId) askChat(text, deriveSelection({ ready, assist: !!caps?.assist, accountId, writing: false, composerSelection: null, detail: store.state.detail, active })); })}
      editDraft={caps?.drafts ? message => void editDraft(message) : undefined} download={(m, f) => void download(m, f)} openLink={openLink} retry={() => void store.open(threadId, undefined, { retry: true, markRead: true })} recover={() => void store.recover(threadId)}
      compose={!frozen && composer && writing.writing?.inline && writing.writing.threadId === threadId ? <MailCompose composer={composer} state={writing.state} page={false} touch={writing.touch} close={() => void closeReply()}
        sent={sentFrom} retry={() => void composer.retry()} assist={caps?.assist ? askChat : undefined}
        suggest={writing.writing.source ? () => void suggestAgain() : undefined} openLink={openLink} /> : undefined}
      replyOpen={!replyClosing} onReplyGone={replyGone} replyAsked={again}
      resume={!frozen ? Object.entries(parked).filter(([id, h]) => h.threadId === threadId && id !== writing.writing?.composer.state.draft?.draftId)
        .map(([id, h]) => ({ id, label: resumeLabel(h, detail), open: () => void resume(id) })) : []}
      replyMode={writing.writing?.inline && writing.writing.threadId === threadId ? writing.writing.mode : null}
      replyOrigin={writing.writing?.inline && writing.writing.threadId === threadId ? writing.writing.messageId : undefined} />;
    if (ghost?.id === threadId && state.openId !== threadId) return <Slot height={ghost.height} closing onShut={() => setGhost(g => g?.id === threadId ? null : g)} data-ghost="">{reader(ghost.detail, true)}</Slot>;
    if (state.openId !== threadId || (writing.writing && !writing.writing.inline)) return null;
    return <Slot height={height.shown} closing={closing} dragging={height.dragging} onShut={shut}>{reader(state.detail, closing)}</Slot>;
  };

  const body = () => {
    if (state.phase === "loading") return <Loading shape="rows" rows={7} />;
    const retry = () => { void store.init(); void runtime.hub.refresh().catch(() => {}); };
    if (state.phase === "not_connected") return <Empty icon={<Envelope size={28} aria-hidden="true" />} title="Mail is not connected for this account" action={<Button onClick={retry}><ArrowClockwise size={14} aria-hidden="true" />Check again</Button>}>Jarvis has no mail connection to show here.</Empty>;
    if (state.phase === "reconnect") return <Empty icon={<Envelope size={28} aria-hidden="true" />} title="Google needs you to sign in again" action={<Button onClick={retry}><ArrowClockwise size={14} aria-hidden="true" />Check again</Button>}>Mail stays paused until the connection is renewed. Nothing was lost.</Empty>;
    if (state.phase === "unavailable") return <Empty icon={<Envelope size={28} aria-hidden="true" />} title="Mail is unavailable right now" action={<Button onClick={retry}><ArrowClockwise size={14} aria-hidden="true" />Try again</Button>}>Jarvis could not reach the mail service.</Empty>;
    if (state.phase === "error") return <Empty icon={<Envelope size={28} aria-hidden="true" />} title="Mail could not be loaded" action={<Button onClick={retry}><ArrowClockwise size={14} aria-hidden="true" />Try again</Button>}>{state.error}</Empty>;
    const writingPage = !!composer && !writing.writing!.inline;
    return <div className="jv-mail-cols" ref={cols} data-narrow={narrow ? "" : undefined} style={{ "--mail-side": layout.sideW + "px" } as React.CSSProperties}>
      {showSide && <MailSidebar state={state} place={state.place} go={p => { void go(p); }} drop={drop} newLabel={() => void newLabel()} renameLabel={l => void renameLabel(l)} removeLabel={l => void removeLabel(l)} />}
      {showSide && !narrow && <Separator label="Resize folders" value={layout.sideW} min={160} max={320} set={sideW => setLayout({ sideW })} commit={saveLayout} />}
      <div className="jv-mail-stage">
        {showList && <div className="jv-mail-listwrap" inert={writingPage ? true : undefined}><MailList state={listState} name={placeName} cursor={cursor} chip={chipNow} bulk={state.selected.length > 0} setCursor={setCursor} boxRef={box} slotFor={slotFor}
          onOpen={t => void openThread(t)} onToggle={id => store.select(state.selected.includes(id) ? state.selected.filter(x => x !== id) : [...state.selected, id])}
          onStar={t => void act(t.starred ? "unstar" : "star", [t.threadId])} onChip={c => void chip(c)} onAct={a => void act(a)} onRowAct={(a, t) => void act(a, [t.threadId])} onLabel={anchor => openLabelMenu(anchor, state.selected)}
          onMore={() => void store.more()} onRetry={() => void store.load()} onClear={() => store.select([])} onDrag={dragIds} /></div>}
        {/* A new message or a draft from Drafts is written over the list, which stays where it was underneath. */}
        {writingPage && <section className="jv-panel jv-mail-reader jv-mail-over" aria-label="New message">
          <div className="jv-panel__body jv-panel__body--flush jv-scroll"><MailCompose composer={composer!} state={writing.state} page touch={writing.touch} close={() => void leaveWriting()} sent={() => { writing.drop(); store.invalidate(); void store.load({ fresh: true }); }}
            retry={() => void composer!.retry()} assist={caps?.assist ? askChat : undefined} openLink={openLink} /></div></section>}
      </div>
    </div>;
  };

  return <div className="jv jv-page jv-lib-page jv-mail-page" onKeyDown={keys} onFocusCapture={seen} style={{ position: "relative" }}>
    <header className="jv-pagehead">
      <h1>Mail</h1>
      {ready && typeof unreadTotal === "number" && <span className="jv-mail-unread">{unreadTotal} unread</span>}
      {runtime.sample && <span className="jv-fresh is-partial">Sample data</span>}
      {ready && state.fetchedAt && <span className={"jv-fresh" + (state.stale ? " is-stale" : "")}>{state.stale ? "Saved copy from " : "Updated "}{clock(state.fetchedAt)}</span>}
      <span className="jv-grow" />
      {ready && <>
        <label className="jv-field jv-lib-search"><MagnifyingGlass size={14} aria-hidden="true" />
          <input ref={searchBox} type="search" placeholder="Search mail" aria-label="Search mail" value={search} onChange={event => setSearch(event.currentTarget.value)} />
          {search && <IconButton label="Clear search" onClick={() => setSearch("")}><X size={12} /></IconButton>}</label>
        <IconButton label={narrow ? "Folders" : layout.side ? "Hide folders" : "Show folders"} aria-pressed={narrow ? pane === "side" : layout.side} onClick={() => { if (narrow) setPane(pane === "side" ? "list" : "side"); else { setLayout({ side: !layout.side }); saveLayout(); } }}><SidebarSimple size={16} /></IconButton>
        <IconButton label="Signature" onClick={() => void editSignature()}><Signature size={16} /></IconButton>
        {caps?.drafts && <Button variant="primary" onClick={() => void compose()}><PencilSimpleLine size={14} aria-hidden="true" />Compose</Button>}
      </>}
    </header>
    {ready && state.stale && <p className="jv-mail-notice" role="status">This is the last copy of this list Jarvis kept, because it could not be refreshed. It may be out of date.</p>}
    {ready && state.notice && <p className={"jv-mail-notice" + (state.notice.tone === "bad" ? " is-bad" : "")} role={state.notice.tone === "bad" ? "alert" : "status"}>
      <span className="jv-grow">{state.notice.text}</span><IconButton label="Dismiss" onClick={() => store.dismiss()}><X size={12} /></IconButton></p>}
    {body()}
    {labelMenu && <Menu anchor={labelMenu.anchor} label="Labels" onClose={() => setLabelMenu(null)}>
      {state.labels.filter(l => l.type === "user").map(label => {
        const on = labelMenu.ids.length === 1 && !!state.detail && state.detail.thread.threadId === labelMenu.ids[0] && state.detail.thread.labelIds.includes(label.id);
        return <MenuRow key={label.id} checked={on} onSelect={() => { const ids = labelMenu.ids; setLabelMenu(null); void act(on ? "remove_label" : "add_label", ids, label.id); }}>{label.name}</MenuRow>;
      })}
    </Menu>}
    {dialog && <>
      <div className="jv-lib-scrim" onClick={() => settle(null)} />
      <form className="jv-lib-ask" role="dialog" aria-modal="true" aria-labelledby="mail-dialog-title" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); settle(null); } }}
        onSubmit={event => { event.preventDefault(); settle(dialog.input ? (event.currentTarget.elements.namedItem("value") as HTMLInputElement | HTMLTextAreaElement).value : ""); }}>
        <h3 id="mail-dialog-title">{dialog.title}</h3>
        {dialog.body && <p>{dialog.body}</p>}
        {dialog.input && <label className="jv-form__label">{dialog.input.label}{dialog.input.multiline ?
          <textarea name="value" className="jv-mail-name" style={{ height: 96, padding: "var(--space-2)" }} defaultValue={dialog.input.value} maxLength={dialog.input.max} autoFocus /> :
          <input name="value" className="jv-mail-name" defaultValue={dialog.input.value} maxLength={dialog.input.max} autoFocus />}</label>}
        <div className="jv-lib-ask__foot"><Button onClick={() => settle(null)}>{dialog.cancel ?? "Cancel"}</Button><Button variant="primary" type="submit" autoFocus={!dialog.input}>{dialog.confirm}</Button></div>
      </form>
    </>}
  </div>;
}
