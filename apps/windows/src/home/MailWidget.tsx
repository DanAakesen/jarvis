import { useContext, useState } from "react";
import { Archive, EnvelopeOpen, Envelope, NotePencil, PencilSimpleLine } from "@phosphor-icons/react";
import "../mail/mail-home.css";
import { Empty, Failed, Fresh, Loading, Widget, WidgetContext } from "../design/Widget";
import { notify } from "../design/Feedback";
import { HomeRefresh } from "./useHomeRead";
import { useMailHome } from "../mail/useMailHome";
import { homeCounts, homeFolder, homeNote, homeRows, homeViews, readHomeCount, writeHomeCount, type HomeView } from "../mail/home.ts";
import { senderInitials, senderName, shortDate } from "../mail/format.ts";
import { mailRuntime } from "../mail/runtime.ts";
import { MailBusy } from "../mail/MailBusy.tsx";
import type { FolderId, Thread } from "../mail/mail-types.ts";

const connection = {
  reconnect: ["Reconnect Gmail", "Jarvis lost access to this mailbox. Reconnect it in Settings to see your mail here."],
  unavailable: ["Mail is not available right now", "Jarvis could not reach the mail service. Home tries again on its own."],
  not_connected: ["Mail is not connected", "Connect a Gmail account in Settings and your mail appears here."],
} as const;

/** Home's Mail widget: conversations that may need a reply, or all or unread ones. Reading and writing happen in Mail. */
export function MailWidget({ account, view: chosen, setView, open, compose, openMail, openSettings }: {
  account: string | null;
  view: string; setView: (view: HomeView) => void;
  /** Opens this exact conversation in Mail, naming the list its row was in. */
  open: (thread: Thread, folder: FolderId) => void;
  compose: () => void;
  openMail: () => void;
  openSettings: () => void;
}) {
  const widget = useContext(WidgetContext);
  const tick = useContext(HomeRefresh);
  const view: HomeView = homeViews.find(item => item === chosen) ?? homeViews[0];
  const [choice, setChoice] = useState(() => ({ account, count: readHomeCount(localStorage, account) }));
  let count = choice.count;
  if (choice.account !== account) { count = readHomeCount(localStorage, account); setChoice({ account, count }); }
  const { read, unread, reload, act } = useMailHome(view, tick);
  const off = widget?.off ?? [], show = (part: string) => !off.includes(part);
  const sample = mailRuntime().sample;
  const writable = read.status?.state === "ready" && read.status.capabilities.modify;
  const canCompose = read.status?.state === "ready" && read.status.capabilities.drafts;
  const shownRows = read.phase === "ready" ? homeRows(view, read.page.items, count, read.page.nextCursor) : { rows: [] as Thread[], more: false };
  const items = shownRows.rows;
  async function quick(thread: Thread, action: "archive" | "read") {
    const said = await act(thread, action);
    if (said) notify(said, { error: true });
  }
  const closed = read.phase === "closed" ? connection[read.status.state === "ready" ? "unavailable" : read.status.state] : null;
  return <Widget flush busy={read.phase === "ready" && read.busy}
    fresh={sample ? <Fresh state="partial">Sample data</Fresh> : read.phase === "ready" && (read.error || read.page.stale) ? <Fresh state="stale">{read.error && read.retryAt === null ? "Not updated" : "Saved copy"}</Fresh> : undefined}
    controls={<><div className="jv-seg" role="group" aria-label="Mail to list" data-control="choice">{homeViews.map(item =>
      <button type="button" key={item} aria-pressed={item === view} onClick={() => setView(item)}>{item}</button>)}</div>
      {canCompose && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New message" data-tip="New message" onClick={compose}><NotePencil size={15} aria-hidden="true" /></button>}</>}
    footer={<><span role="status" className="jv-mailw-status">{read.phase === "ready" ? homeNote(view, items.length, shownRows.more, unread) : "Mail"}</span>
      <div className="jv-seg jv-mailw-count" role="group" aria-label="Conversations shown">{homeCounts.map(n =>
        <button type="button" key={n} aria-pressed={n === count} onClick={() => { setChoice({ account, count: n }); writeHomeCount(localStorage, account, n); }}>{n}</button>)}</div>
      <span className="jv-grow" /><button type="button" className="jv-link" onClick={openMail}>Open Mail</button></>}>
    {read.phase === "loading" ? <Loading rows={4} />
      : read.phase === "failed" ? (read.retryAt !== null ? <><Loading rows={4} /><MailBusy until={read.retryAt} what="your mail" empty /></> : <Failed what="mail" error={read.error} retry={() => void reload()} />)
      : closed ? <Empty icon={<Envelope size={24} aria-hidden="true" />} title={closed[0]}
        action={read.status?.state === "unavailable" ? <button type="button" className="jv-btn jv-btn--sm" onClick={() => void reload()}>Try again</button> : <button type="button" className="jv-btn jv-btn--sm" onClick={openSettings}>Open Settings</button>}>{closed[1]}</Empty>
      : <>{read.retryAt !== null && <MailBusy until={read.retryAt} what="this list" />}{items.length ? <div className="jv-scroll" role="list" aria-label={view}>{items.map(thread => <div className={"jv-mailw-row" + (thread.unread ? " is-unread" : "")} role="listitem" key={thread.threadId}>
        <button type="button" className="jv-mailw-open" onClick={() => open(thread, homeFolder[view])} aria-label={(thread.unread ? "Unread. " : "") + senderName(thread.from) + ": " + thread.subject}>
          {show("sender") && <span className="jv-mail-avatar" aria-hidden="true">{senderInitials(thread.from)}</span>}
          <span className="jv-mailw-text">
            <span className="jv-mailw-top"><span className="jv-mail-ind" aria-hidden="true">{thread.unread && <i className="jv-mail-dot" />}</span>
              <b className="jv-trunc">{show("sender") ? senderName(thread.from) : thread.subject}</b>
              {show("time") && <time dateTime={thread.at}>{shortDate(thread.at)}</time>}</span>
            {show("sender") && show("subject") && <span className="jv-mailw-subject jv-trunc">{thread.subject}</span>}
            {show("preview") && thread.snippet && <span className="jv-mailw-preview jv-trunc">{thread.snippet}</span>}
          </span>
        </button>
        {writable && <span className="jv-mailw-quick">
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Archive " + thread.subject} data-tip="Archive" onClick={() => void quick(thread, "archive")}><Archive size={15} aria-hidden="true" /></button>
          {thread.unread && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Mark read: " + thread.subject} data-tip="Mark read" onClick={() => void quick(thread, "read")}><EnvelopeOpen size={15} aria-hidden="true" /></button>}
        </span>}
      </div>)}</div>
      : <Empty icon={<PencilSimpleLine size={24} aria-hidden="true" />} title={view === "Needs reply" ? "Nothing needs a reply right now" : view === "Unread" ? "No unread mail" : view === "Waiting" ? "Nothing looks like it is waiting on others" : "No mail yet"}
        action={canCompose ? <button type="button" className="jv-btn jv-btn--sm" onClick={compose}><NotePencil size={14} aria-hidden="true" />New message</button> : undefined}>
        {view === "Needs reply" || view === "Waiting" ? undefined : "Mail you receive appears here."}</Empty>}</>}
  </Widget>;
}
