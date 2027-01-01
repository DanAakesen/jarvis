import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKey, type PointerEvent as ReactPointer, type ReactNode, type RefObject } from "react";
import { Archive, ArrowBendDoubleUpLeft, ArrowBendUpLeft, ArrowBendUpRight, ArrowsInLineVertical, ArrowsOutLineVertical, ArrowUUpLeft, ArrowClockwise, CaretDown, DownloadSimple, EnvelopeOpen, EnvelopeSimple, Paperclip, Prohibit, Sparkle, Star, Tag, Trash, Tray, WarningCircle } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { still } from "../design/motion";
import { Failed, Loading } from "../design/Widget";
import { chosenMessage, isUnsent } from "./assist.ts";
import { bodyOf, readsBody } from "./body.ts";
import { adrift, remember, restore, reveal, type Spot } from "./focus.ts";
import { fullAddresses, hasName, isKnown, longDate, nameOf, plain, sameRecipients, sameSender, saysSender, senderFull, senderName, size, UNKNOWN_SENDER, unknownName } from "./format.ts";
import { OverflowBar } from "./OverflowBar.tsx";
import { safeLink, sanitizeHtml } from "./sanitize.ts";
import { frameDocument } from "./frame-document.ts";
import { MailFrame } from "./MailFrame.tsx";
import type { Reading } from "./reading.ts";
import { MailBusy } from "./MailBusy.tsx";
import { lowest, recallScroll, rememberScroll, type ReaderHeight } from "./readerHeight.ts";
import type { ActionKind, Address, Attachment, DraftMode, Message, Place, Sender, Status } from "./mail-types.ts";
import type { MailState } from "./mail-store.ts";
import { recoverNote } from "./recover.ts";

const parties = (message: Pick<Message, "from" | "to" | "cc">) => [
  "From " + senderFull(message.from), message.to.length ? "To " + fullAddresses(message.to) : "", message.cc.length ? "Cc " + fullAddresses(message.cc) : "",
].filter(Boolean).join(" · ");

/** What an unknown sender's header said, as plain text beside "Unknown sender". It is not an address and is never offered as one. */
function UnknownName({ from }: { from: Sender }) {
  const name = unknownName(from);
  return name ? <span className="jv-mail-addr is-plain" title="Name in the message header. There is no verified address.">{name}</span> : null;
}

/**
 * An address that is never cut short at its end. When the line is too narrow the part before the @ gives way first (with an ellipsis, down to a few
 * characters) and the domain keeps its room; a domain longer than the line wraps rather than disappears. The whole address is the pointer's tooltip.
 */
export function Addr({ email }: { email: string }) {
  const at = email.lastIndexOf("@");
  if (at < 1) return <span className="jv-mail-addr is-plain" title={email}>{email}</span>;
  // The two halves are separate boxes, which a screen reader would read with a gap between them; it is given the address in one piece instead.
  return <span className="jv-mail-addr" title={email}><span className="jv-sr">{email}</span><span className="jv-mail-local" style={{ "--keep": Math.min(4, at) } as CSSProperties} aria-hidden="true">{email.slice(0, at)}</span><span className="jv-mail-domain" aria-hidden="true">{email.slice(at)}</span></span>;
}

/** How long a message with its own layout is waited for before its text stands in for it. */
const FORMAT_WAIT_MS = 10_000;

/**
 * A message's formatted view, read only once the open message is on screen in a visible window, and only for received or sent mail.
 * `page` is `undefined` until then, `null` when there is none (the plain view stands), otherwise the document the frame draws.
 * `started` says it was asked for.
 */
function useFormatted(reading: Reading | undefined, message: Message, host: RefObject<HTMLDivElement | null>, ask: boolean) {
  const key = message.threadId + "\n" + message.messageId;
  const prepared = (html: string | null) => { try { return html === null ? null : frameDocument(html); } catch { return null; } };
  const [page, setPage] = useState<{ key: string; reading: Reading; html: string | null } | null>(() => {
    const held = reading?.peek(message.threadId, message.messageId);
    return reading && held !== undefined ? { key, reading, html: prepared(held) } : null;
  });
  const [asking, setAsking] = useState("");
  const current = page && page.key === key && page.reading === reading ? page.html : undefined;
  useEffect(() => {
    const element = host.current;
    if (!reading || !element || !ask || current !== undefined) return;
    let cancelled = false, inView = false, asked = false;
    const load = () => {
      if (asked || !inView || document.visibilityState !== "visible") return;
      asked = true;
      setAsking(key);
      const done = (html: string | null) => { if (!cancelled) setPage({ key, reading, html: prepared(html) }); };
      reading.page(message.threadId, message.messageId).then(done, () => done(null));
    };
    const observer = new IntersectionObserver(entries => { inView = entries.some(entry => entry.isIntersecting); load(); });
    observer.observe(element);
    document.addEventListener("visibilitychange", load);
    return () => { cancelled = true; observer.disconnect(); document.removeEventListener("visibilitychange", load); };
  }, [reading, key, ask, current !== undefined]);
  return { key, page: current, started: asking === key || current !== undefined };
}

export function Body({ message, open, reading, pick = () => {}, frozen = false, settled }: { message: Message; open: (url: string) => void; reading?: Reading; pick?: () => void; frozen?: boolean; settled?: () => void }) {
  const body = bodyOf(message);
  const clean = useMemo(() => body.show && message.html ? sanitizeHtml(message.html) : null, [body.show, message.html]);
  const host = useRef<HTMLDivElement>(null);
  const source = body.show && !isUnsent(message) ? reading : undefined;
  const { key, page: formatted, started } = useFormatted(source, message, host, !frozen);
  const [laidOut, setLaidOut] = useState<{ key: string; html: string } | null>(null);
  const [late, setLate] = useState("");
  const framed = typeof formatted === "string" && laidOut?.key === key && laidOut.html === formatted;
  // A message with its own layout waits for it, so its text never shows first; one that is only text shows at once.
  const waiting = !!source && !!message.html && !framed && formatted !== null && late !== key;
  useEffect(() => {
    if (!waiting || !started) return;
    // Once the text has stood in, a page that arrives later does not replace it; the next opening shows it.
    const timer = window.setTimeout(() => setLate(key), FORMAT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, started, key]);
  const waited = useRef(waiting);
  useEffect(() => {
    if (waited.current && !waiting) settled?.();
    waited.current = waiting;
  }, [waiting]);
  return <>
    {body.note && <p className="jv-mail-note" role="status" data-body={body.kind}>{body.note}</p>}
    {!body.show ? null : <div className="jv-mail-view" ref={host} data-waiting={waiting ? "" : undefined}>
      {waiting ? <Loading shape="text" rows={5} bare /> : !framed && (clean ? <div className="jv-mail-body" dangerouslySetInnerHTML={{ __html: clean.html }}
        onClick={event => {
          const link = (event.target as HTMLElement).closest("a");
          if (!link) return;
          event.preventDefault();
          const safe = safeLink(link.getAttribute("href"));
          if (safe) open(safe);
        }} /> : <div className="jv-mail-body is-text">{message.text}</div>)}
      {source && typeof formatted === "string" && late !== key && <MailFrame key={key} html={formatted} reading={source} open={open} pick={pick} shown={() => setLaidOut({ key, html: formatted })} hidden={!framed} />}
    </div>}
    {/* The count only: a later opening may load them, so nothing here says what the sender can know. */}
    {!framed && !waiting && (!source || formatted === null || late === key) && <>
      {!!clean?.blocked && <p className="jv-mail-note">{clean.blocked === 1 ? "1 remote item" : clean.blocked + " remote items"} not loaded.</p>}
      {clean?.truncated && <p className="jv-mail-note">This message is long and was shortened.</p>}
    </>}
  </>;
}

export function Card({ message, expanded, active, peer, says, toggle, pick, edit, download, openLink, reading, frozen, settled }: {
  message: Message; expanded: boolean; active: boolean;
  /** The message the bar above names, when this is not it: what it already says is not said again here. */
  peer?: Message;
  /** Whether this message's own head names its sender. A run of messages from one sender names it once; the bar names it for the rest. */
  says: boolean;
  toggle: () => void; pick: () => void;
  /** Opens this unsent draft in the editor. Absent while an editor is already open here, or drafts cannot be changed. */
  edit?: () => void;
  download: (message: Message, file: Attachment) => void; openLink: (url: string) => void;
  /** Reads formatted views for the connected account. A closing row starts no new read. */
  reading?: Reading; frozen?: boolean;
  /** A formatted view (or the text standing in for it) has just taken its place. */
  settled?: () => void;
}) {
  // The message the bar above names has no second header: its sender, recipients and time are already there. Any other message
  // is one quiet line when closed and, when open, says only what differs from the message the bar names: who sent it, and to whom.
  const own = expanded && active;
  const body = bodyOf(message);
  const unsent = isUnsent(message);
  const sender = senderName(message.from);
  const known = isKnown(message.from);
  const showAddr = known && expanded && (!peer || !sameSender(message.from, peer.from));
  // An unknown sender always names itself: the bar's sender can never stand for it.
  const showName = !known || says && (hasName(message.from as Address) || !showAddr);
  const from = message.from;
  const showTo = expanded && message.to.length + message.cc.length > 0 && (!peer || !sameRecipients(message, peer));
  return <article className={"jv-mail-msg" + (active ? " is-active" : "") + (expanded ? " is-open" : "")} onClick={pick} aria-label={"Message from " + sender} aria-current={active ? "true" : undefined} data-message={message.messageId} tabIndex={-1}>
    {!own && <button type="button" className="jv-mail-msghead" aria-expanded={expanded} onClick={toggle}>
      {showName ? <strong>{sender}</strong> : <span className="jv-sr">{sender}, </span>}
      {isKnown(from) ? showAddr && <Addr email={from.email} /> : <UnknownName from={from} />}
      {expanded ? <span className="jv-grow" /> : <span className="jv-mail-gist">{(unsent ? "Draft, not sent. " : "") + (body.show ? plain(message.text).slice(0, 160) : body.note)}</span>}
      <time className="jv-mail-when" dateTime={message.at}>{longDate(message.at)}</time>
    </button>}
    {!own && showTo && <p className="jv-mail-recips" title={parties(message)}>{[message.to.length ? "To " + fullAddresses(message.to) : "", message.cc.length ? "Cc " + fullAddresses(message.cc) : ""].filter(Boolean).join(" · ")}</p>}
    {expanded && <>
      {unsent && <p className="jv-mail-note" data-draft="">Draft, not sent.{edit && <>{" "}
        <button type="button" className="jv-link" onClick={event => { event.stopPropagation(); edit(); }}>Edit draft</button></>}</p>}
      <Body message={message} open={openLink} reading={reading} pick={pick} frozen={frozen} settled={settled} />
      {!!message.attachments.length && <div className="jv-mail-files" aria-label="Attachments">
        {message.attachments.map(file => <button type="button" key={file.id} className="jv-mail-file" onClick={event => { event.stopPropagation(); download(message, file); }} title={"Save " + file.name}>
          <Paperclip size={13} aria-hidden="true" /><span>{plain(file.name)}</span><small>{size(file.size)}</small><DownloadSimple size={13} aria-hidden="true" /></button>)}
      </div>}
    </>}
  </article>;
}

/**
 * The bottom edge of the open message: the one place its size changes. It is a quiet bar that names itself on hover and focus, follows a drag exactly,
 * and has a keyboard: Up and Down in steps, Home to go back to the letter's own height, End to fit the window (until the next change). A small Fit button
 * on its left does the same for the pointer. There is no permanent readout; the height is the handle's value (read aloud) and shows while it is dragged.
 */
function Grip({ height }: { height: ReaderHeight }) {
  const down = (event: ReactPointer) => { event.currentTarget.setPointerCapture(event.pointerId); height.begin(event.clientY); };
  const move = (event: ReactPointer) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) height.move(event.clientY); };
  const up = (event: ReactPointer) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) { event.currentTarget.releasePointerCapture(event.pointerId); height.end(); } };
  const key = (event: ReactKey) => {
    if (event.key === "ArrowDown") { event.preventDefault(); height.step(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); height.step(-1); }
    else if (event.key === "Home") { event.preventDefault(); height.reset(); }
    else if (event.key === "End") { event.preventDefault(); height.toggleFit(); }
  };
  const value = height.shown + " pixels" + (height.fit ? ", fitted to the window" : "");
  // The Fit button is a sibling of the handle: a focusable separator is one widget and cannot hold a button. It is the pointer's way to what End does.
  return <div className="jv-mail-gripbar">
    <div className={"jv-mail-grip" + (height.dragging ? " is-drag" : "")} role="separator" aria-orientation="horizontal" aria-label="Reading height" tabIndex={0}
      title="Drag to resize. Double-click to reset" aria-valuenow={height.shown} aria-valuemin={lowest(height.room)} aria-valuemax={height.room} aria-valuetext={value}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key} onDoubleClick={height.reset}>
      <i aria-hidden="true" /><span className="jv-mail-gripnote" aria-hidden="true">{height.dragging ? height.shown + " px" : "Drag to resize · double-click to reset"}</span>
    </div>
    <button type="button" className="jv-mail-fit" aria-label="Fit to window" aria-pressed={height.fit} title={height.fit ? "Back to the previous height" : "Fit to window"} onClick={height.toggleFit}>
      {height.fit ? <ArrowsInLineVertical size={12} aria-hidden="true" /> : <ArrowsOutLineVertical size={12} aria-hidden="true" />}
    </button>
  </div>;
}

/**
 * The open conversation, in place under its row: a sticky bar with the sender, the letter (which scrolls), the actions, and the bottom edge that
 * resizes it. A reply opens as a second column beside the letter (one Original/Reply switch when narrow).
 * `compose` is the reply's editor, passed in so the same one stays mounted while the column slides in and out.
 */
export function MailReader({ state, place, status, active, setActive, aim, height, act, label, reply, suggest, ask, editDraft, download, openLink, retry, recover, compose, replyOpen, onReplyGone, resume, replyMode, replyOrigin, replyAsked, frozen, reading }: {
  state: Pick<MailState, "detail" | "detailState" | "detailError" | "detailRetryAt" | "detailContent" | "recovery" | "recoverAt">; place: Place; status: Status | null; active: string; setActive: (id: string) => void;
  reading?: Reading;
  /** The message Home pointed at: opened and focused once when it arrives. */
  aim?: { id: string; n: number } | null;
  height: ReaderHeight; act: (action: ActionKind) => void; label: (anchor: HTMLElement) => void;
  reply: (mode: DraftMode, message: Message) => void; suggest: (message: Message) => void; ask: (text: string) => void;
  editDraft?: (message: Message) => void;
  download: (message: Message, file: Attachment) => void; openLink: (url: string) => void; retry: () => void;
  /** Dan's explicit request to read a truncated message again. Nothing else calls it. */
  recover: () => void;
  compose?: ReactNode; replyOpen?: boolean; onReplyGone?: () => void;
  /** Saved replies of this conversation that are closed, each beside the message it answers. */
  resume?: { id: string; label: string; open: () => void }[];
  /** The mode of the reply that is open, marked on its button and in More; Reply, Reply all and Forward stay reachable and switching keeps the work. */
  replyMode?: DraftMode | null;
  /** The message the open reply answers. When it is not the one the bar names, the reply column says whom it is for. */
  replyOrigin?: string;
  /** Counts each time the person asked for the reply that is already open (Reply, Reply all, Forward or Reply with Jarvis again) or swapped it for another, so a narrow window shows it. */
  replyAsked?: number;
  /** A closing row keeps showing what it showed, and reacts to nothing. */
  frozen?: boolean;
}) {
  const detail = state.detail;
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const root = useRef<HTMLDivElement>(null);
  const letter = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [view, setView] = useState<"original" | "reply">("original");
  const [entered, setEntered] = useState(false);
  const [showPeople, setShowPeople] = useState(false);
  const peopleId = useId();
  const thread = detail?.thread;
  const where = place.kind === "folder" ? place.id : "";
  const current = chosenMessage(detail, active) ?? undefined;
  const missing = !!detail && !!active && !current;
  const note = detail && !frozen ? recoverNote(detail, state.recovery, state.recoverAt !== null) : null;
  const assist = !!status?.capabilities.assist;
  const canReply = !!status?.capabilities.drafts && !!status.capabilities.send && !!current && !isUnsent(current);
  const mounted = !!compose;
  const showing = !!replyOpen;
  const resumable = resume ?? [];

  useEffect(() => {
    const area = root.current;
    if (!area) return;
    const measure = () => setNarrow(area.clientWidth < 920);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [thread?.threadId]);

  // The reply column is mounted closed, then opened two frames later: what mounting the editor costs is paid before the slide begins, not inside it.
  const opening = useRef<number[]>([]);
  const wasMounted = useRef(false);
  useLayoutEffect(() => {
    opening.current.forEach(cancelAnimationFrame); opening.current = [];
    const fresh = mounted && !wasMounted.current;
    wasMounted.current = mounted;
    if (mounted) column.current?.getBoundingClientRect();
    const open = mounted && showing;
    // Only the first opening waits; closing, and turning back from a close that is under way, act in the same frame.
    if (!open || !fresh || still()) { setEntered(open); setView(open ? "reply" : "original"); return; }
    opening.current = [requestAnimationFrame(() => { opening.current = [requestAnimationFrame(() => { opening.current = []; setEntered(true); setView("reply"); })]; })];
  }, [mounted, showing]);
  useEffect(() => () => opening.current.forEach(cancelAnimationFrame), []);
  useEffect(() => { if (mounted && !showing && (still() || (narrow && view === "original"))) queueMicrotask(() => onReplyGone?.()); }, [mounted, showing]);

  // Focus follows the reply. Opening one puts the caret in its editor, but only when focus was on the control that asked for it (or nowhere): a person who went
  // on to something else is left there. Closing one, which hides the editor, hands focus back to the button that opened it, else More, else the letter.
  useLayoutEffect(() => {
    if (!entered || frozen) return;
    const now = document.activeElement;
    if (!adrift() && !root.current?.closest(".jv-mail-item")?.contains(now)) return;
    const editor = column.current?.querySelector<HTMLElement>(".jv-mail-editor");
    editor?.focus({ preventScroll: true });
    reveal(editor);
  }, [entered]);
  useLayoutEffect(() => {
    if (!mounted || showing || view !== "original" || frozen) return;
    if (!adrift() && !column.current?.contains(document.activeElement)) return;
    const bar = root.current?.querySelector(".jv-mail-acts");
    (bar?.querySelector<HTMLElement>(".jv-mail-fold:not(.is-folded) button[aria-pressed=true]") ?? bar?.querySelector<HTMLElement>("[data-more]:not(.is-folded) button") ?? letter.current)?.focus({ preventScroll: true });
  }, [mounted, showing, view]);

  // A narrow window shows the original or the reply, never both, and the editor stays mounted behind the other. Whatever brings the reply forward (its chip, or
  // Reply, Reply all, Forward and Reply with Jarvis pressed for a reply that is already open) puts the caret back where it was: the field or editor last held,
  // else the review's heading, else the editor. The draft itself is never touched.
  const spot = useRef<Spot | null>(null);
  // Another reply under the same editor is another draft: where the last one's caret was does not carry over.
  useLayoutEffect(() => { spot.current = null; }, [replyMode, replyOrigin]);
  const [bring, setBring] = useState(0);
  const showReply = () => { setView("reply"); setBring(n => n + 1); };
  const show = (name: "original" | "reply") => { if (name === "reply") showReply(); else setView("original"); };
  const remembered = (target: EventTarget) => {
    if (target instanceof HTMLElement && target.closest(".jv-mail-edit") && !target.matches("[type=file]") && (target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) spot.current = remember(target);
  };
  useLayoutEffect(() => {
    if (!bring || !mounted || frozen) return;
    if (restore(spot.current)) return;
    const col = column.current;
    const target = col?.querySelector<HTMLElement>(".jv-mail-step .jv-sub") ?? col?.querySelector<HTMLElement>(".jv-mail-editor");
    target?.focus({ preventScroll: true });
    reveal(target);
  }, [bring]);
  const asked = useRef(replyAsked ?? 0);
  useLayoutEffect(() => {
    if ((replyAsked ?? 0) === asked.current) return;
    asked.current = replyAsked ?? 0;
    if (narrow && view === "original" && mounted && showing && !frozen) showReply();
  }, [replyAsked]);

  // Where each message was last read comes back with it.
  const id = thread?.threadId;
  const restored = useRef<{ top: number; at: number }>({ top: 0, at: 0 });
  useLayoutEffect(() => {
    if (!id || !letter.current) return;
    const top = recallScroll(id);
    letter.current.scrollTop = top;
    restored.current = { top, at: letter.current.scrollTop };
  }, [id, !!detail]);
  useEffect(() => { setShowPeople(false); }, [current?.messageId]);

  // The letter's own height, taken when the conversation is first shown and before the row starts to open, so a short letter opens short. A reply that is
  // already open makes the letter narrower than it will be, so it is not measured then and the default stands. A reply, a review, an attachment or a restored
  // draft later never measures again. A conversation whose formatted view was still on its way is measured once more, and its place restored, when it lands.
  const chrome = () => root.current!.offsetHeight - letter.current!.clientHeight;
  const letterHeight = () => {
    const text = letter.current!, last = text.lastElementChild as HTMLElement | null;
    return (last ? last.getBoundingClientRect().bottom - text.getBoundingClientRect().top + text.scrollTop : 0) + (parseFloat(getComputedStyle(text).paddingBottom) || 0);
  };
  const pending = useRef<{ id: string; chrome: number } | null>(null);
  useLayoutEffect(() => {
    if (!id || !detail || frozen || !root.current || !letter.current) return;
    const around = chrome();
    pending.current = letter.current.querySelector("[data-waiting]") ? { id, chrome: around } : null;
    height.measure(id, mounted ? null : Math.ceil(around + letterHeight()));
  }, [id, !!detail]);
  const settled = () => {
    const text = letter.current, waited = pending.current;
    if (!id || frozen || !root.current || !text || waited?.id !== id || text.querySelector("[data-waiting]")) return;
    pending.current = null;
    if (text.scrollTop === restored.current.at) text.scrollTop = restored.current.top;
    // The row may still be opening, so the frame around the letter is taken from whichever measure saw all of it.
    if (!mounted) height.measure(id, Math.ceil(Math.max(waited.chrome, chrome()) + letterHeight()), true);
  };

  // Home's message is opened, brought into the letter and given focus, once. A message that is gone is not replaced by the latest.
  const [landing, setLanding] = useState<string | null>(null);
  const arrived = useRef(0);
  useLayoutEffect(() => {
    if (!aim || !detail || arrived.current === aim.n || !detail.messages.some(m => m.messageId === aim.id)) return;
    arrived.current = aim.n;
    setCollapsed(c => ({ ...c, [aim.id]: false }));
    setLanding(aim.id);
  }, [aim?.n, !!detail]);
  useLayoutEffect(() => {
    if (!landing) return;
    const card = Array.from(letter.current?.querySelectorAll<HTMLElement>("[data-message]") ?? []).find(el => el.dataset.message === landing);
    setLanding(null);
    if (!card || !letter.current) return;
    letter.current.scrollTop += card.getBoundingClientRect().top - letter.current.getBoundingClientRect().top - 4;
    card.focus({ preventScroll: true });
  }, [landing]);

  // A conversation with a damaged part is not shown in part and is never read again by itself; the row above keeps its own actions, and Reply waits for a whole message.
  if (state.detailState === "error" && !detail && state.detailContent) return <div className="jv-mail-inline" ref={root}>
    <div className="jv-empty" role="status"><WarningCircle size={24} className="is-critical" aria-hidden="true" /><strong>This conversation cannot be shown in full</strong><span>{state.detailError}</span>
      <button type="button" className="jv-btn jv-btn--sm" onClick={retry}><ArrowClockwise size={14} aria-hidden="true" />Retry</button></div></div>;
  if (state.detailState === "error" && !detail) return <div className="jv-mail-inline" ref={root}>
    {state.detailRetryAt !== null ? <MailBusy until={state.detailRetryAt} what="this conversation" empty /> : <Failed what="the conversation" error={state.detailError} retry={retry} />}</div>;
  if (!detail || !thread) return <div className="jv-mail-inline" ref={root}><Loading shape="text" rows={5} /></div>;

  const recipient = current?.to.length ? "to " + nameOf(current.to[0]!) + (current.to.length > 1 ? " +" + (current.to.length - 1) : "") : "";
  // Saved drafts after the newest mail are part of what is in view, not earlier messages.
  const newest = detail.messages.indexOf(chosenMessage(detail, "")!);
  const earlier = detail.messages.slice(0, newest);
  const allEarlier = earlier.length > 0 && earlier.every(m => collapsed[m.messageId] === false);
  const says = saysSender(detail.messages);
  const answered = replyOrigin && current && replyOrigin !== current.messageId ? detail.messages.find(m => m.messageId === replyOrigin) : undefined;
  const inReply = (mode: DraftMode) => mounted && replyMode === mode;
  // Jarvis's reply and Forward are the ones the service refuses for a body that is not whole, so they wait for a whole one. Summarize works on the verified text that is shown and says it is partial; Reply and Reply all name the exact message and need no body.
  const whole = !current || readsBody(current);
  const readable = !current || bodyOf(current).show;
  const partly = !!current && !whole;
  const needsWhole = "Part of this message could not be read, so this waits for a complete one.";
  const summarizeAsk = partly ? "Summarize this message. Only part of it could be read, so say the summary is incomplete." : "Summarize this message.";
  const needsText = "No verified text of this message could be read.";

  return <div className="jv-mail-inline" ref={root} data-narrow={narrow ? "" : undefined} inert={frozen ? true : undefined}>
    <div className="jv-mail-meta" role="group" aria-label="Reading controls">
      <div className="jv-mail-fromline">
        {current && <button type="button" className="jv-mail-who" aria-expanded={showPeople} aria-controls={peopleId} title={parties(current)} onClick={() => setShowPeople(open => !open)}>
          {isKnown(current.from) ? <>{hasName(current.from) && <strong>{nameOf(current.from)}</strong>}<Addr email={current.from.email} /></> : <><strong>{UNKNOWN_SENDER}</strong><UnknownName from={current.from} /></>}
          {recipient && <span className="jv-mail-to">{recipient}</span>}<CaretDown size={10} weight="bold" aria-hidden="true" className="jv-mail-caret" />
        </button>}
        {current && <time className="jv-mail-when" dateTime={current.at}>{longDate(current.at)}</time>}
      </div>
      {earlier.length > 0 && <button type="button" className="jv-mail-earlier" aria-pressed={allEarlier}
        onClick={() => setCollapsed(c => { const next = { ...c }; earlier.forEach(m => { next[m.messageId] = !allEarlier; }); return next; })}>
        {earlier.length} earlier {earlier.length === 1 ? "message" : "messages"}</button>}
      <span className="jv-grow" />
      {state.detailState === "loading" && <span className="jv-fresh">Updating</span>}
      {narrow && mounted && <div className="jv-mail-views" role="group" aria-label="Original or reply">
        {(["original", "reply"] as const).map(name => <button key={name} type="button" className="jv-chip" aria-pressed={view === name} onClick={() => show(name)}>{name === "original" ? "Original" : "Reply"}</button>)}
      </div>}
      {showPeople && current && <dl className="jv-mail-people" id={peopleId}>
        <div><dt>From</dt><dd>{senderFull(current.from)}</dd></div>
        {current.to.length > 0 && <div><dt>To</dt><dd>{fullAddresses(current.to)}</dd></div>}
        {current.cc.length > 0 && <div><dt>Cc</dt><dd>{fullAddresses(current.cc)}</dd></div>}
      </dl>}
    </div>
    <div className="jv-mail-split" data-view={view}
      onTransitionEnd={event => {
        const el = event.target as HTMLElement;
        if (!showing && mounted && (el.classList.contains("jv-mail-replycol") || el.classList.contains("jv-mail-track")) && (event.propertyName === "flex-basis" || event.propertyName === "transform")) onReplyGone?.();
      }}>
      <div className={"jv-mail-track" + (mounted ? " has-reply" : "")}>
        <div className="jv-mail-orig">
          <div className="jv-mail-letter jv-scroll" ref={letter} tabIndex={0} aria-label={"Message: " + (plain(thread.subject) || "no subject")} data-control="skip"
            onScroll={event => rememberScroll(thread.threadId, event.currentTarget.scrollTop)}>
            {missing && <p className="jv-mail-note" role="status" data-missing="">That message is no longer in this conversation, so nothing is selected for Jarvis or a reply.{" "}
              <button type="button" className="jv-link" onClick={() => setActive("")}>Use the latest message</button></p>}
            {note && <p className="jv-mail-note" role="status" data-recover={note.phase}>{note.text}{note.ask && <>{" "}
              <button type="button" className="jv-link" disabled={!note.enabled} onClick={recover}>Read again</button></>}</p>}
            {detail.messages.map((message, index) => {
              const expanded = collapsed[message.messageId] ?? (index >= newest || (index === 0 && detail.messages.length === 1));
              const here = message.messageId === current?.messageId;
              return <Card key={message.messageId} message={message} expanded={expanded} active={here} peer={here ? undefined : current} says={says[index]!}
                toggle={() => setCollapsed(c => ({ ...c, [message.messageId]: !expanded }))} pick={() => setActive(message.messageId)} download={download} openLink={openLink} reading={reading} frozen={frozen} settled={settled}
                edit={editDraft && !mounted && isUnsent(message) ? () => editDraft(message) : undefined} />;
            })}
          </div>
          <OverflowBar className="jv-mail-acts" label="Conversation actions" items={[
            ...(current && canReply ? [
              ...(assist ? [{ key: "jarvis", rank: 0, node: <Button variant={mounted ? undefined : "primary"} disabled={!whole} title={whole ? undefined : needsWhole} onClick={() => suggest(current)}><Sparkle size={14} aria-hidden="true" />Reply with Jarvis</Button> }] : []),
              { key: "reply", rank: assist || mounted ? 1 : 0, node: <Button variant={assist || mounted ? undefined : "primary"} aria-pressed={mounted ? replyMode === "reply" : undefined} onClick={() => reply("reply", current)}><ArrowBendUpLeft size={14} aria-hidden="true" />Reply</Button>,
                menu: { label: "Reply", icon: <ArrowBendUpLeft size={14} />, onSelect: () => reply("reply", current), checked: mounted ? inReply("reply") : undefined, note: inReply("reply") ? "open" : undefined } },
              ...(current.to.length + current.cc.length > 1 ? [{ key: "reply_all", rank: 5, node: <Button aria-pressed={mounted ? replyMode === "reply_all" : undefined} onClick={() => reply("reply_all", current)}><ArrowBendDoubleUpLeft size={14} aria-hidden="true" />Reply all</Button>,
                menu: { label: "Reply all", icon: <ArrowBendDoubleUpLeft size={14} />, onSelect: () => reply("reply_all", current), checked: mounted ? inReply("reply_all") : undefined, note: inReply("reply_all") ? "open" : undefined } }] : []),
              { key: "forward", rank: 4, node: <Button aria-pressed={mounted ? replyMode === "forward" : undefined} disabled={!whole} title={whole ? undefined : needsWhole} onClick={() => reply("forward", current)}><ArrowBendUpRight size={14} aria-hidden="true" />Forward</Button>,
                menu: { label: "Forward", icon: <ArrowBendUpRight size={14} />, onSelect: () => reply("forward", current), disabled: !whole, checked: mounted ? inReply("forward") : undefined, note: inReply("forward") ? "open" : undefined } },
            ] : []),
            ...resumable.map(held => ({ key: "resume-" + held.id, rank: 2, node: <Button className="jv-mail-resume" onClick={held.open} title={held.label}>{held.label}</Button>,
              menu: { label: held.label, icon: <ArrowUUpLeft size={14} />, onSelect: () => held.open(), saved: true } })),
            ...(assist ? [{ key: "summarize", rank: 6, node: <Button variant="quiet" disabled={!readable} title={readable ? undefined : needsText} onClick={() => ask(summarizeAsk)}><Sparkle size={14} aria-hidden="true" />Summarize</Button>,
              menu: { label: "Summarize", icon: <Sparkle size={14} />, onSelect: () => ask(summarizeAsk), disabled: !readable } }] : []),
            { key: "space", rank: 0, spacer: true },
            { key: "star", rank: 7, node: <IconButton label={thread.starred ? "Remove star" : "Star"} aria-pressed={thread.starred} onClick={() => act(thread.starred ? "unstar" : "star")}><Star size={16} weight={thread.starred ? "fill" : "regular"} /></IconButton>,
              menu: { label: thread.starred ? "Remove star" : "Star", icon: <Star size={14} weight={thread.starred ? "fill" : "regular"} />, onSelect: () => act(thread.starred ? "unstar" : "star") } },
            { key: "label", rank: 8, node: <IconButton label="Label" onClick={event => label(event.currentTarget)}><Tag size={16} /></IconButton>,
              menu: { label: "Label", icon: <Tag size={14} />, onSelect: anchor => label(anchor) } },
            ...(where !== "spam" ? [{ key: "spam", rank: 9, node: <IconButton label="Report spam" onClick={() => act("spam")}><Prohibit size={16} /></IconButton>,
              menu: { label: "Report spam", icon: <Prohibit size={14} />, onSelect: () => act("spam") } }] : []),
            { key: "read", rank: 10, node: <IconButton label={thread.unread ? "Mark as read" : "Mark as unread"} onClick={() => act(thread.unread ? "read" : "unread")}>{thread.unread ? <EnvelopeOpen size={16} /> : <EnvelopeSimple size={16} />}</IconButton>,
              menu: { label: thread.unread ? "Mark as read" : "Mark as unread", icon: thread.unread ? <EnvelopeOpen size={14} /> : <EnvelopeSimple size={14} />, onSelect: () => act(thread.unread ? "read" : "unread") } },
            { key: "move", rank: 3, node: where === "trash" ? <IconButton label="Restore" onClick={() => act("restore")}><ArrowUUpLeft size={16} /></IconButton> :
              where === "spam" ? <IconButton label="Not spam" onClick={() => act("unspam")}><Tray size={16} /></IconButton> :
              where === "archive" ? <IconButton label="Move to Inbox" onClick={() => act("inbox")}><Tray size={16} /></IconButton> :
              <IconButton label="Archive" onClick={() => act("archive")}><Archive size={16} /></IconButton>,
              menu: where === "trash" ? { label: "Restore", icon: <ArrowUUpLeft size={14} />, onSelect: () => act("restore") } :
                where === "spam" ? { label: "Not spam", icon: <Tray size={14} />, onSelect: () => act("unspam") } :
                where === "archive" ? { label: "Move to Inbox", icon: <Tray size={14} />, onSelect: () => act("inbox") } :
                { label: "Archive", icon: <Archive size={14} />, onSelect: () => act("archive") } },
            ...(where !== "trash" ? [{ key: "trash", rank: 3, node: <IconButton label="Move to Trash" onClick={() => act("trash")}><Trash size={16} /></IconButton>,
              menu: { label: "Move to Trash", icon: <Trash size={14} />, onSelect: () => act("trash") } }] : []),
          ]} />
        </div>
        {mounted && <div className={"jv-mail-replycol" + (entered ? " is-in" : "")} ref={column} inert={!showing ? true : undefined} onBlurCapture={event => remembered(event.target)}><div className="jv-mail-replyin" role="region" aria-label="Reply">
          {answered && <p className="jv-mail-replyto" title={parties(answered)}>{replyMode === "forward" ? "Forwarding " : "Replying to "}<b>{senderName(answered.from)}</b>{" · " + longDate(answered.at)}</p>}
          {compose}</div></div>}
      </div>
    </div>
    <Grip height={height} />
  </div>;
}
