import { OpenPanelLink } from "./OpenPanelLink";
import { useState, useContext } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { externalWebUrl, wikiLinks } from "../../shared/markdown-links.mjs";
import "./markdown.css";

export default function Markdown({source,onNote}:{source:string;onNote?:(target:string)=>void}) {
  const openInPanel=useContext(OpenPanelLink);
  const [error,setError]=useState("");
  return <div className="jarvis-markdown"><ReactMarkdown skipHtml remarkPlugins={onNote?[remarkGfm,wikiLinks]:[remarkGfm]} urlTransform={url=>{
    if (externalWebUrl(url)) return url;
    if (onNote && url.startsWith("jarvis-note:")) return url;
    if (onNote && url && !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)) return "jarvis-note:"+url;
    return "";
  }} components={{
    a:({href,children})=>{
      if(!href)return <>{children}</>;
      if(href.startsWith("jarvis-note:"))return <button type="button" className="note-link" onClick={()=>onNote?.(href.slice("jarvis-note:".length))}>{children}</button>;
      return <a href={href} target="_blank" rel="noopener noreferrer" onClick={e=>{
        if (openInPanel && window.jarvisWindow){e.preventDefault();openInPanel(href);return;}
        if (!window.jarvisWindow) return;
        e.preventDefault();
        void window.jarvisWindow.openWebLink(href).catch(()=>setError("Could not open this link in your browser."));
      }}>{children}</a>;
    },
    img:({alt})=>alt?<span>{alt}</span>:null,
    table:({children})=><div className="markdown-table" role="region" aria-label="Scrollable table" tabIndex={0}><table>{children}</table></div>,
    th:({children,style})=><th scope="col" style={style}>{children}</th>,
  }}>{source}</ReactMarkdown>{error&&<p role="alert">{error}</p>}</div>;
}
