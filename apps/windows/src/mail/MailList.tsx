import { useEffect, type ReactNode } from "react";
import { Archive, EnvelopeOpen, EnvelopeSimple, Paperclip, Plus, Prohibit, Star, Tag, Trash, ArrowClockwise } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { useReflow } from "../design/useReflow";
import { Empty, Failed, Loading } from "../design/Widget";
import { MailBusy } from "./MailBusy.tsx";
import { isKnown, isUnknown, plain, senderName, shortDate } from "./format.ts";
import { dragType } from "./MailSidebar.tsx";
import type { MailState } from "./mail-store.ts";
import type { ActionKind, Thread } from "./mail-types.ts";

const none = (state: MailState, name: string) =>
  state.query ? "No conversation matches that search." : state.unreadOnly ? "Nothing unread in " + name + "." : name === "Needs reply" ? "Nothing looks like it needs a reply." : name === "Waiting for others" ? "Nothing looks like it is waiting on someone." : name + " is empty.";

/**
 * The conversation list: dense rows with the sender, subject, a one-line preview and the time, a + that opens the message under its row,
 * and quick read/unread and Trash. `slotFor` gives what sits under a row (the open message, or one that is closing). Rows are drag sources for folders and labels.
 */
export function MailList({ state, name, cursor, bulk, boxRef, slotFor, onOpen, onToggle, onStar, onChip, chip, onAct, onRowAct, onLabel, onMore, onRetry, onClear, onDrag, setCursor }: {
  state: MailState; name: string; cursor: string | null; chip: "all" | "unread" | "needs_reply";
  bulk: boolean; boxRef: React.RefObject<HTMLDivElement | null>; slotFor: (threadId: string) => ReactNode;
  onOpen: (thread: Thread) => void; onToggle: (id: string) => void; onStar: (thread: Thread) => void;
  onChip: (chip: "all" | "unread" | "needs_reply") => void; onAct: (action: ActionKind) => void; onRowAct: (action: ActionKind, thread: Thread) => void; onLabel: (anchor: HTMLElement) => void;
  onMore: () => void; onRetry: () => void; onClear: () => void; onDrag: (thread: Thread) => string[]; setCursor: (id: string) => void;
}) {
  const box = boxRef;
  const picked = new Set(state.selected);
  const loading = state.list === "loading" && !state.items.length;
  const inTrash = state.place.kind === "folder" && state.place.id === "trash";
  // The row that Tab reaches: the cursor, else the first.
  const stop = state.items.some(t => t.threadId === cursor) ? cursor : state.items[0]?.threadId;
  // Rows below a conversation that leaves, and rows that move for any other reason, travel to their new place instead of jumping.
  const rows = useReflow<HTMLDivElement>(state.items.map(t => t.threadId).join(), ".jv-mail-item");
  // Reaching the end of the loaded rows reads the next page. The button below does the same for keyboard use.
  useEffect(() => {
    const area = box.current;
    if (!area) return;
    const near = () => { if (area.scrollHeight - area.scrollTop - area.clientHeight < 160) onMore(); };
    area.addEventListener("scroll", near, { passive: true });
    return () => area.removeEventListener("scroll", near);
  }, [onMore]);
  useEffect(() => { if (cursor) document.getElementById("mail-row-" + cursor)?.scrollIntoView?.({ block: "nearest" }); }, [cursor]);

  return <section className="jv-panel jv-mail-listpane" aria-label="Conversations">
    <div className="jv-mail-listhead">
      {bulk ? <div className="jv-mail-bulk" role="toolbar" aria-label={state.selected.length + " selected"}>
        <strong>{state.selected.length} selected</strong>
        <IconButton label="Archive" onClick={() => onAct("archive")}><Archive size={16} /></IconButton>
        <IconButton label="Mark as read" onClick={() => onAct("read")}><EnvelopeOpen size={16} /></IconButton>
        <IconButton label="Mark as unread" onClick={() => onAct("unread")}><EnvelopeSimple size={16} /></IconButton>
        <IconButton label="Star" onClick={() => onAct("star")}><Star size={16} /></IconButton>
        <IconButton label="Label" onClick={event => onLabel(event.currentTarget)}><Tag size={16} /></IconButton>
        <IconButton label="Report spam" onClick={() => onAct("spam")}><Prohibit size={16} /></IconButton>
        <IconButton label="Move to Trash" onClick={() => onAct("trash")}><Trash size={16} /></IconButton>
        <Button variant="quiet" onClick={onClear}>Clear</Button>
      </div> : <div className="jv-mail-chips" role="group" aria-label="Filter">
        {([["all", "All"], ["unread", "Unread"], ["needs_reply", "Needs reply"]] as const).map(([id, label]) =>
          <button key={id} type="button" className="jv-chip" aria-pressed={chip === id} onClick={() => onChip(id)}>{label}</button>)}
      </div>}
      {name === "Waiting for others" && !bulk && <p className="jv-mail-heur">Messages you sent that look like they are still waiting for an answer. A guess.</p>}
    </div>
    <div className="jv-panel__body jv-panel__body--flush jv-scroll jv-mail-scroll" ref={box}>
      {loading && <Loading shape="rows" rows={6} bare />}
      {state.retryAt !== null && <MailBusy until={state.retryAt} what={state.items.length ? "this list" : "the list"} empty={!state.items.length} />}
      {state.list === "error" && !state.items.length && state.retryAt === null && <Failed what="conversations" error={state.listError} retry={onRetry} />}
      {!loading && state.list !== "error" && !state.items.length && <Empty icon={<EnvelopeOpen size={24} aria-hidden="true" />} title={state.nextCursor ? "No unread conversation in what is loaded yet." : none(state, name)}
        action={state.nextCursor ? <Button onClick={onMore} disabled={state.list !== "idle"}>Load more</Button> : undefined} />}
      {!!state.items.length && <div className="jv-mail-rows" data-mail-rows>
        {/* A list of disclosures, not a listbox: a row's reader and reply editor are real controls, so they cannot sit inside an option. One row at a time is a tab stop; j, k and the arrows move it. */}
        <div ref={rows} role="list" aria-label={name}>
        {state.items.map(thread => {
          const open = state.openId === thread.threadId;
          const title = plain(thread.subject) || "(no subject)";
          const tab = stop === thread.threadId ? 0 : -1;
          return <div key={thread.threadId} className="jv-mail-item" role="listitem">
            <div id={"mail-row-" + thread.threadId}
              className={"jv-mail-row" + (open ? " is-open" : "") + (thread.unread ? " is-unread" : "") + (cursor === thread.threadId ? " is-cursor" : "")}
              draggable onDragStart={event => { const ids = onDrag(thread); event.dataTransfer.setData(dragType, JSON.stringify(ids)); event.dataTransfer.effectAllowed = "move"; event.currentTarget.setAttribute("data-dragging", ""); }}
              onDragEnd={event => event.currentTarget.removeAttribute("data-dragging")} onMouseDown={() => setCursor(thread.threadId)} onFocus={() => setCursor(thread.threadId)}>
              <label className="jv-mail-pick" title="Select"><input type="checkbox" checked={picked.has(thread.threadId)} onChange={() => onToggle(thread.threadId)} aria-label={"Select " + title} tabIndex={tab} /></label>
              <button type="button" className="jv-mail-plus" aria-expanded={open} aria-label={(open ? "Close " : "Open ") + title} onClick={() => onOpen(thread)} tabIndex={-1}><Plus size={14} /></button>
              <button type="button" className="jv-mail-main" aria-expanded={open} onClick={() => onOpen(thread)} tabIndex={tab}>
                <span className="jv-mail-ind" aria-hidden="true">{thread.unread && <i className="jv-mail-dot" />}</span>
                <span className="jv-mail-from">{thread.unread && <span className="jv-sr">Unread. </span>}{thread.draftId && !isKnown(thread.from) && !isUnknown(thread.from) ? "Draft" : senderName(thread.from)}{thread.count > 1 && <span className="jv-mail-count"> {thread.count}</span>}</span>
                <span className="jv-mail-subject">{thread.draftId && <span className="jv-mail-draft">Draft · </span>}{title}{thread.hasAttachments && <Paperclip size={12} aria-label="Has attachments" role="img" />}</span>
                <span className="jv-mail-snippet">{plain(thread.snippet)}</span>
                <span className="jv-mail-when">{shortDate(thread.at)}</span>
              </button>
              <span className="jv-mail-flags">
                <IconButton label={thread.starred ? "Remove star" : "Star"} aria-pressed={thread.starred} className={"jv-mail-star" + (thread.starred ? " is-on" : "")} tabIndex={tab} onClick={() => onStar(thread)}><Star size={15} weight={thread.starred ? "fill" : "regular"} /></IconButton>
                <IconButton label={thread.unread ? "Mark as read" : "Mark as unread"} tabIndex={tab} onClick={() => onRowAct(thread.unread ? "read" : "unread", thread)}>{thread.unread ? <EnvelopeOpen size={15} /> : <EnvelopeSimple size={15} />}</IconButton>
                {!inTrash && <IconButton label="Move to Trash" tabIndex={tab} onClick={() => onRowAct("trash", thread)}><Trash size={15} /></IconButton>}
              </span>
            </div>
            {slotFor(thread.threadId)}
          </div>;
        })}
        </div>
        {state.nextCursor && <Button className="jv-lib-more" onClick={onMore} disabled={state.list !== "idle"}>Load more</Button>}
        {state.list === "error" && state.retryAt === null && <p className="jv-lib-note" role="alert">{state.listError} <Button variant="quiet" onClick={onRetry}><ArrowClockwise size={14} />Retry</Button></p>}
      </div>}
    </div>
  </section>;
}
