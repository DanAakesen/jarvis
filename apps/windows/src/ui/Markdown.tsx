import { OpenPanelLink } from "./OpenPanelLink";
import { ComparisonTable } from "./ComparisonTable";
import type { MarkdownProps } from "./MarkdownText";
import { useState, useContext, useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { externalWebUrl, wikiLinks } from "../../shared/markdown-links.mjs";
import "./markdown.css";

export default function Markdown({source,onNote,openTable,onLinks}:MarkdownProps) {
  const openInPanel=useContext(OpenPanelLink);
  const [error,setError]=useState("");
  const root=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!onLinks||!root.current)return;
    const links=new Map<string,string>();
    for(const a of root.current.querySelectorAll<HTMLAnchorElement>("a[href]")){
      const url=externalWebUrl(a.href);
      if(url&&!links.has(url))links.set(url,a.textContent?.trim()||new URL(url).hostname);
    }
    onLinks(Array.from(links,([url,label])=>({url,label})));
  },[source,onLinks]);
  return <div ref={root} className="jarvis-markdown"><ReactMarkdown skipHtml remarkPlugins={onNote?[remarkGfm,wikiLinks]:[remarkGfm]} urlTransform={url=>{
    if (externalWebUrl(url)) return url;
    if (onNote && url.startsWith("jarvis-note:")) return url;
    if (onNote && url && !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)) return "jarvis-note:"+url;
    return "";
  }} components={{
    a:({href,children})=>{
      if(!href)return <>{children}</>;
      if(href.startsWith("jarvis-note:"))return <button type="button" className="note-link" onClick={()=>onNote?.(href.slice("jarvis-note:".length))}>{children}</button>;
      return <a href={href} target="_blank" rel="noopener noreferrer" onClick={e=>{
        if (openInPanel && window.jarvisWindow){e.preventDefault();setError(openInPanel(href)?"":"Close a browser tab to open this link.");return;}
        if (!window.jarvisWindow) return;
        e.preventDefault();
        void window.jarvisWindow.openWebLink(href).catch(()=>setError("Could not open this link in your browser."));
      }}>{children}</a>;
    },
    img:({alt})=>alt?<span>{alt}</span>:null,
    table:({children})=>openTable?<ComparisonTable open={openTable}>{children}</ComparisonTable>:<div className="markdown-table" role="region" aria-label="Scrollable table" tabIndex={0}><table>{children}</table></div>,
    th:({children,style})=><th scope="col" style={style}>{children}</th>,
  }}>{source}</ReactMarkdown>{error&&<p role="alert">{error}</p>}</div>;
}
