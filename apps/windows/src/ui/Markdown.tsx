import { OpenPanelLink } from "./OpenPanelLink";
import { useSlow } from "../design/Loading";
import { ComparisonTable } from "./ComparisonTable";
import type { MarkdownProps } from "./MarkdownText";
import { useCallback, useState, useContext, useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { externalWebUrl, vaultImageTarget, wikiLinks } from "../../shared/markdown-links.mjs";
import { markLeadParagraph, markMoments } from "./lead-paragraph";
import "./markdown.css";

function NoteImage({path,target,alt}:{path:string;target:string;alt:string}){
  const [url,setUrl]=useState("");
  const [failed,setFailed]=useState(false);
  const slow=useSlow(!url&&!failed);
  const marker=useRef<HTMLSpanElement>(null);
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!api||!marker.current){setFailed(true);return;}
    let active=true,asset="";
    const observer=new IntersectionObserver(entries=>{
      if(!active||!entries.some(e=>e.isIntersecting))return;
      observer.disconnect();
      void api.workspace<{url:string}>("noteImage",{path,target}).then(({url})=>{
        asset=url;
        if(!active){void api.releaseArtifact(url).catch(()=>{});return;}
        setUrl(url);
      }).catch(()=>{if(active)setFailed(true);});
    },{rootMargin:"400px"});
    observer.observe(marker.current);
    return ()=>{active=false;observer.disconnect();if(asset)void api.releaseArtifact(asset).catch(()=>{});};
  },[path,target]);
  return <span ref={marker} className="note-photo">
    {failed?<span className="jv-faint">Image unavailable · {target}</span>:
      url?<img src={url} alt={alt||target} decoding="async" onError={()=>setFailed(true)}/>:<span aria-busy="true" className="jv-faint">{slow?"Still loading…":" "}</span>}
  </span>;
}

export default function Markdown({source,notePath,onNote,openTable,onLinks,lead,moments}:MarkdownProps) {
  const renderImage=useCallback(({src,alt}:{src?:string|Blob;alt?:string})=>{
    if(notePath&&typeof src==="string"&&src.startsWith("jarvis-note:")){
      let target;
      try{target=vaultImageTarget(decodeURIComponent(src.slice("jarvis-note:".length)));}catch{target=null;}
      if(target)return <NoteImage key={target} path={notePath} target={target} alt={alt??""}/>;
    }
    return alt?<span>{alt}</span>:null;
  },[notePath]);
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
  return <div ref={root} className="jarvis-markdown"><ReactMarkdown skipHtml remarkPlugins={onNote?[remarkGfm,wikiLinks]:[remarkGfm]} rehypePlugins={lead||moments?[...(lead?[markLeadParagraph]:[]),...(moments?[markMoments]:[])] as never:undefined} urlTransform={url=>{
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
    img:renderImage,
    table:({children})=>openTable?<ComparisonTable open={openTable}>{children}</ComparisonTable>:<div className="markdown-table" role="region" aria-label="Scrollable table" tabIndex={0}><table>{children}</table></div>,
    th:({children,style})=><th scope="col" style={style}>{children}</th>,
  }}>{source}</ReactMarkdown>{error&&<p role="alert">{error}</p>}</div>;
}
