import {CopyAction} from "../ui/CopyAction";
import {tabular} from "../ui/tabular.mjs";
import {ImageViewer} from "./ImageViewer";
import { MarkdownText } from "../ui/MarkdownText";
import { ResultChart } from "./ResultChart";
import {MapResult} from "./MapResult";
import { Button } from "../design/Buttons";
import { useEffect, useState } from "react";

import { DesktopGraph } from "./DesktopGraph";
import type { ResultWindow } from "./useWorkspaceDisplay";

type NoteAction=(path:string,directory:string)=>void;
type Asset={id:string;url?:string;error?:string;loaded:boolean};
export function HostedAsset({id,source,kind,title}:{id:string;source:string;kind:"html"|"image"|"saved-image"|"attachment";title:string}) {
  const [attempt,retry]=useState(0);
  const [asset,setAsset]=useState<Asset>({id:source,loaded:false});
  // A generated document is drawn in the app's theme, and again when the theme changes.
  const [theme,setTheme]=useState(()=>document.documentElement.dataset.theme??"dark");
  useEffect(()=>{
    if(kind!=="html")return;
    const watch=new MutationObserver(()=>setTheme(document.documentElement.dataset.theme??"dark"));
    watch.observe(document.documentElement,{attributes:true,attributeFilter:["data-theme"]});
    return ()=>watch.disconnect();
  },[kind]);
  useEffect(()=>{
    let current=true,url="";
    const api=window.jarvisWindow;
    setAsset({id:source,loaded:false});
    if(api){
      const look=getComputedStyle(document.querySelector(".jv")??document.documentElement), tone=(name:string)=>look.getPropertyValue(name).trim();
      void api.prepareArtifact(kind,source,kind==="html"?{dark:theme!=="light",ink:tone("--ink"),accent:tone("--accent"),surface:tone("--surface")}:undefined).then(receipt=>{
        url=receipt.url;
        if(!current){void api.releaseArtifact(url).catch(()=>{});return;}
        setAsset({id:source,url,loaded:false});
      }).catch(()=>{if(current)setAsset({id:source,error:"Could not open this "+(kind==="html"?"document":"image")+".",loaded:false});});
    }else if(kind==="image")setAsset({id:source,url:"./orb-orange.png",loaded:false});
    else setAsset({id:source,url:"./sample-report.html",loaded:false});
    return ()=>{current=false;if(api&&url)void api.releaseArtifact(url).catch(()=>{});};
  },[source,kind,attempt,theme]);
  const ready=asset.id===source&&asset.loaded;
  const fail=()=>setAsset(a=>({...a,error:"This artifact could not be displayed."}));
  const loaded=()=>setAsset(a=>({...a,loaded:true}));
  return <section data-result-id={id} data-render-status={asset.error?"error":ready?"ready":"loading"}>{asset.error?<><p role="alert">{asset.error}</p><Button variant="quiet" onClick={()=>retry(n=>n+1)}>Try again</Button></>:<>
    {!ready&&<p role="status">Opening {kind==="html"?"document":"image"}…</p>}{asset.url&&(kind==="html"?<iframe title={title} src={asset.url} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={loaded} onError={fail}/>:<ImageViewer key={asset.url} title={title} url={asset.url} loaded={loaded} fail={fail}/>)}</>}</section>;
}

export function GeneratedResult({result,account,onNote,expand}:{expand?:React.ReactNode;result:ResultWindow;account:string|null;onNote:NoteAction}) {
  const v=result.view;
  function body(){
    switch(v.renderer){
      case "map":return <MapResult key={JSON.stringify([account,v.data])} data={v.data}/>;
      case "text":return v.data.format==="markdown"?<MarkdownText source={v.data.content}/>:<p style={{whiteSpace:"pre-wrap"}}>{v.data.content}</p>;
      case "code":return <><small>{v.data.repo} · {v.data.path}</small><pre><code>{v.data.content}</code></pre></>;
      case "table":return <table><thead><tr>{v.data.columns.map((c,i)=><th key={i}>{c}</th>)}</tr></thead><tbody>{v.data.rows.map((r,i)=><tr key={i}>{r.map((c,j)=><td key={j}>{String(c??"—")}</td>)}</tr>)}</tbody></table>;
      case "detail":return <dl>{v.data.fields.map((f,i)=><div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>;
      case "list":return <ul>{v.data.items.map((row,i)=><li key={i}><strong>{row.title}</strong>{row.description&&<p>{row.description}</p>}{row.details?.map((d,j)=><p key={j}>{d.label} · {d.value}</p>)}</li>)}</ul>;
      case "timeline":return <ol>{v.data.events.map((e,i)=><li key={i}><small>{e.label||e.at}</small><strong> {e.title}</strong>{e.description&&<p>{e.description}</p>}</li>)}</ol>;
      case "status":return <p><strong>{v.data.label}</strong> · {v.data.value||v.data.state}</p>;
      case "task-card":return <><strong>{v.data.title}</strong><p>{v.data.state}</p>{v.data.summary&&<p>{v.data.summary}</p>}</>;
      case "chart":return <ResultChart data={v.data}/>;
      case "knowledge-graph":return <DesktopGraph account={account} onNote={onNote} initial={v.data.query} highlight={v.data.highlight}/>;
      case "image":return v.data.images.map((image,i)=><HostedAsset key={image.url} id={i===0?result.id:result.id+"-image-"+i} source={image.url} kind="image" title={image.alt}/>);
      case "html-app":return <HostedAsset id={result.id} kind="html" source={v.data.artifactId} title={v.title}/>;
    }
  }
  const embedded=v.renderer==="html-app"||v.renderer==="image";
  return <article className="ws-document" data-renderer={v.renderer} data-result-id={embedded?undefined:result.id} data-render-status={embedded?undefined:"ready"}>{!embedded&&<div className="result-heading"><h2>{v.title}</h2>
    {(v.renderer==="code"||v.renderer==="text")&&<CopyAction label={v.renderer} value={()=>v.data.content}/>}
    {v.renderer==="table"&&<CopyAction label="table" value={()=>tabular([v.data.columns,...v.data.rows])}/>}
    {expand}</div>}{embedded&&expand}{(v.source.status!=="complete"||v.source.reason)&&<p><small>{v.source.status}{v.source.reason?" · "+v.source.reason:""}</small></p>}{body()}</article>;
}
