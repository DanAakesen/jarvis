import { usePageState } from "../design/PageMemory";
import { Loading } from "../design/Loading";
import { useEffect, useRef, useState } from "react";
import { ArrowBendDownRight, MagnifyingGlass, X } from "@phosphor-icons/react";
import type { ConversationSearchHit } from "@jarvis/contracts";
import { Context, sourceIcons, sources, useConversationHits } from "./ConversationSearch";
import type { PreviewChat } from "./usePreviewChat";

/** The header search of Chat: it searches the whole conversation, with source and date filters.
 *  A hit that is loaded in the thread is shown there; an older one opens in place with the lines around it. */
export function ChatSearch({ chat, account, jump }: { chat: PreviewChat; account: string | null; jump: (id: string) => void }) {
  const [query, setQuery] = usePageState("search", ""), [source, setSource] = usePageState("source", ""), [range, setRange] = usePageState("range", "");
  const [open, setOpen] = useState(false), [expanded, setExpanded] = useState(""), [limit, setLimit] = useState(8);
  const { report, error, retry } = useConversationHits(open ? query : "", chat, account, source, range);
  const host = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null);
  useEffect(() => { setExpanded(""); setLimit(8); }, [query, source, range]);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!host.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  const shown = open && !!query.trim();
  function choose(hit: ConversationSearchHit) {
    if (chat.state.messages.some((message: { id: string }) => message.id === hit.messageId)) { setOpen(false); jump(hit.messageId); }
    else setExpanded(expanded === hit.messageId ? "" : hit.messageId);
  }
  return <div ref={host} className="jv-chatsearch"
    onKeyDown={event => { if (event.key === "Escape" && (shown || query)) { event.stopPropagation(); event.preventDefault(); if (shown) setOpen(false); else setQuery(""); field.current?.focus(); } }}>
    <label className="jv-field"><MagnifyingGlass size={16} aria-hidden="true" />
      <input ref={field} type="search" value={query} placeholder="Search the conversation" aria-label="Search the conversation" aria-expanded={shown} aria-controls="chat-search-results"
        onChange={event => { setQuery(event.target.value); setOpen(true); }} onFocus={() => setOpen(true)} />
      {query && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Clear search" onClick={() => { setQuery(""); field.current?.focus(); }}><X size={12} aria-hidden="true" /></button>}
    </label>
    {shown && <div id="chat-search-results" className="jv-chatsearch__layer" role="region" aria-label="Conversation search results" data-control="skip">
      <div className="jv-chatsearch__filters">
        <select className="jv-select" aria-label="Source" value={source} onChange={event => setSource(event.target.value)}>
          <option value="">All sources</option>{Object.entries(sources).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select className="jv-select" aria-label="Date" value={range} onChange={event => setRange(event.target.value)}>
          <option value="">Any time</option><option value="7">Past week</option><option value="30">Past month</option><option value="365">Past year</option>
        </select>
        <span className="jv-grow" />{report && <span className="jv-faint">{report.results.length}{report.hasMore ? "+" : ""} found</span>}
      </div>
      <div className="jv-chatsearch__rows">
        {error ? <p role="alert">{error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={retry}>Retry</button></p>
          : !report ? <Loading rows={3} bare />
          : !report.results.length ? <p>No matching messages.</p>
          : report.results.slice(0, limit).map(hit => {
            const Icon = sourceIcons[hit.source] ?? sourceIcons.chat, loaded = chat.state.messages.some((message: { id: string }) => message.id === hit.messageId);
            const stamp = hit.at ? new Date(hit.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
            return <div key={hit.messageId}>
              <button type="button" className="jv-hit" aria-expanded={loaded ? undefined : expanded === hit.messageId} onClick={() => choose(hit)}>
                {loaded ? <ArrowBendDownRight aria-hidden="true" /> : <Icon aria-hidden="true" />}
                <span className="jv-grow"><strong>{hit.snippet}</strong><small>{[hit.role === "dan" ? "You" : "Jarvis", sources[hit.source], stamp].filter(Boolean).join(" · ")}</small></span>
              </button>
              {expanded === hit.messageId && <Context hit={hit} />}
            </div>;
          })}
        {report && report.results.length > limit ? <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setLimit(n => n + 10)}>More messages</button>
          : report?.hasMore && <p>Refine your search for more matches.</p>}
      </div>
    </div>}
  </div>;
}
