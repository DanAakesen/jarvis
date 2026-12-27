import { useContext, useState, type ReactNode } from "react";
import { ArrowUpRight, CaretDown, Columns, Globe } from "@phosphor-icons/react";
import { MarkdownText, type ReplyLink } from "../ui/MarkdownText";
import { OpenPanelLink } from "../ui/OpenPanelLink";
import type { ShowTable } from "../ui/ComparisonTable";
import { CopyAction } from "../ui/CopyAction";
import { LiveIcon, liveKind } from "../design/LiveIcon";

export function ReplyHeading({ status, time, copy }: {
  status?: string; time?: string; copy?: string;
}) {
  const kind = liveKind(status ?? "");
  return <div className="jv-reply-head">
    <b>Jarvis</b>
    {status && <span className="jv-thinking" role="status"><LiveIcon kind={kind} size={14}/><span className="jv-wait">{status}</span></span>}
    {(time || copy) && <span className="jv-reply-meta">{time && <time>{time}</time>}
      {copy && <CopyAction label="reply" value={() => copy}/>}</span>}
  </div>;
}

const host = (url: string) => new URL(url).hostname.replace(/^www\./, "");
/** The address is only repeated when the label does not already show it. */
const shownIn = (label: string, url: string) => label.toLowerCase().replace(/^www\./, "").includes(host(url).toLowerCase());

/** A reply with its sources and the actions its own content offers. None of them sends a message. */
export function ReplyContent({ source, openTable, lead, moments, browser, children }: {
  source: string; openTable: ShowTable; children: ReactNode;
  /** Emphasise a short, clean opening paragraph of this reply. */
  lead?: boolean;
  /** Full Chat only: tint the clock times that the reply itself mentions. */
  moments?: boolean;
  /** Full Chat only: the real tabs the owner already has open, reachable from this answer. */
  browser?: { tabs: number; read: (url?: string) => boolean; compare: () => boolean };
}) {
  const [links, setLinks] = useState<ReplyLink[]>([]);
  const [error, setError] = useState("");
  const open = useContext(OpenPanelLink);
  const check = links.find(link => /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:actions\/runs\/|pull\/\d+\/checks)/i.test(link.url));
  function visit(url: string) {
    if (open) setError(open(url) ? "" : "Close a browser tab to open this link.");
    else void window.jarvisWindow?.openWebLink(url).catch(() => setError("Could not open the link."));
  }
  return <>
    <MarkdownText source={source} onLinks={setLinks} openTable={openTable} lead={lead} moments={moments} />
    {children}
    {links.length > 0 && <details className="jv-reply-links">
      <summary><Globe size={14}/>{links.length} {links.length === 1 ? "source" : "sources"}<CaretDown size={12}/></summary>
      {links.map(({url,label}) => <button type="button" key={url} title={url} onClick={() => visit(url)}>
        <span className="jv-trunc">{label}</span>{!shownIn(label, url) && <small className="jv-trunc">{host(url)}</small>}<ArrowUpRight size={13}/>
      </button>)}
    </details>}
    {browser && (links.length > 0 || browser.tabs > 0) && <div className="jv-reply-browser" role="group" aria-label="Browser actions for this answer">
      <button type="button" className="jv-reply-browser__act" title={browser.tabs ? "Open your tabs beside this conversation" : "Open the first source beside this conversation"}
        onClick={() => setError(browser.read(browser.tabs ? undefined : links[0]?.url) ? "" : "Close a browser tab to open this page.")}>
        <Globe size={14} aria-hidden="true"/>Read together</button>
      {browser.tabs > 1 && <button type="button" className="jv-reply-browser__act" title="Compare two of your open tabs side by side"
        onClick={() => setError(browser.compare() ? "" : "Open a second tab to compare.")}>
        <Columns size={14} aria-hidden="true"/>Compare tabs</button>}
    </div>}
    {check && <div className="jv-reply-actions">
      <button type="button" className="jv-btn jv-btn--sm" onClick={() => visit(check.url)}>View check<ArrowUpRight size={13}/></button>
    </div>}
    {error && <span className="jv-chat__alert" role="alert">{error}</span>}
  </>;
}
