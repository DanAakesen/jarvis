import { useContext, useState, type ReactNode } from "react";
import { ArrowUpRight, CaretDown, ChatTeardrop, Globe, PencilSimple, Scales } from "@phosphor-icons/react";
import { MarkdownText, type ReplyLink } from "../ui/MarkdownText";
import { OpenPanelLink } from "../ui/OpenPanelLink";
import type { ShowTable } from "../ui/ComparisonTable";
import { CopyAction } from "../ui/CopyAction";
import { LiveIcon, liveKind } from "../design/LiveIcon";
import { ToolActivity, type Group } from "./ToolActivity";

export function ReplyHeading({ group, status, time, copy }: {
  group?: Group; status?: string; time?: string; copy?: string;
}) {
  const running = group?.active && group.calls.some(c => !c.outcome);
  const kind = liveKind(status ?? "");
  return <div className="jv-reply-head">
    <b>Jarvis</b>
    {status && !running && <span className="jv-thinking" role="status"><LiveIcon kind={kind} size={14}/><span className="jv-wait">{status}</span></span>}
    {group && <ToolActivity desk group={group}/>}
    {(time || copy) && <span className="jv-reply-meta">{time && <time>{time}</time>}
      {copy && <CopyAction label="reply" value={() => copy}/>}</span>}
  </div>;
}

function suggestion(text: string, links: ReplyLink[], failed: boolean) {
  if (failed || /\b(failed (?:check|test|build)s?|(?:checks?|build|tests?) failed|failing (?:check|test)s?)\b/i.test(text))
    return { Icon: PencilSimple, label: "Draft a fix", prompt: "Draft a fix for this problem and explain how to verify it. Leave it for me to review." };
  if (links.length > 1)
    return { Icon: Scales, label: "Compare sources", prompt: "Compare these sources. Where do they agree, where do they differ, and what would you recommend?" };
  if (/^\s*\|?.+\|.+\n\s*\|?\s*:?-{2,}/m.test(text))
    return { Icon: Scales, label: "Compare options", prompt: "Compare these options against my priorities and recommend one. Explain the main trade-off." };
  return { Icon: ChatTeardrop, label: "Follow up", prompt: "Tell me more about this and suggest the next step." };
}

/** Follow-ups are editable composer drafts. Neither opening a source nor picking a prompt sends a message. */
export function ReplyContent({ source, latest, failed, openTable, append, children }: {
  source: string; latest: boolean; failed: boolean; openTable: ShowTable;
  append: (prompt: string) => string; children: ReactNode;
}) {
  const [links, setLinks] = useState<ReplyLink[]>([]);
  const [error, setError] = useState("");
  const open = useContext(OpenPanelLink);
  const check = links.find(link => /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:actions\/runs\/|pull\/\d+\/checks)/i.test(link.url));
  const { Icon, label, prompt } = suggestion(source, links, failed);
  const quote = source.replace(/\s+/g, " ").trim().slice(0, 180);
  function visit(url: string) {
    if (open) setError(open(url) ? "" : "Close a browser tab to open this link.");
    else void window.jarvisWindow?.openWebLink(url).catch(() => setError("Could not open the link."));
  }
  return <>
    <MarkdownText source={source} onLinks={setLinks} openTable={openTable} />
    {children}
    {links.length > 0 && <details className="jv-reply-links">
      <summary><Globe size={14}/>{links.length} {links.length === 1 ? "source" : "sources"}<CaretDown size={12}/></summary>
      {links.map(({url,label}) => <button type="button" key={url} title={url} onClick={() => visit(url)}>
        <span className="jv-trunc">{label}</span><small className="jv-trunc">{new URL(url).hostname.replace(/^www\./,"")}</small><ArrowUpRight size={13}/>
      </button>)}
    </details>}
    {source && <div className={"jv-reply-actions" + (latest || failed || links.length ? "" : " is-quiet")}>
      <button type="button" className="jv-btn jv-btn--sm" title="Add an editable follow-up to the draft"
        onClick={() => setError(append(latest ? prompt : prompt + "\n\nRegarding your reply “" + quote + (source.length > quote.length ? "…" : "") + "”"))}>
        <Icon size={14}/>{label}</button>
      {check && <button type="button" className="jv-btn jv-btn--sm" onClick={() => visit(check.url)}>View check<ArrowUpRight size={13}/></button>}
    </div>}
    {error && <span className="jv-chat__alert" role="alert">{error}</span>}
  </>;
}
