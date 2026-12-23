import {CopyAction} from "../ui/CopyAction";
import {tabular} from "../ui/tabular.mjs";
import {ImageViewer} from "./ImageViewer";
import { MarkdownText } from "../ui/MarkdownText";
import { ResultChart } from "./ResultChart";
import {MapResult} from "./MapResult";
import {CalendarSchedule} from "./CalendarResult";
import {scheduleOf} from "./calendar-result.mjs";
import { Button } from "../design/Buttons";
import { useEffect, useRef, useState } from "react";

import { DesktopGraph } from "./DesktopGraph";
import { frameStates, stateKey, validSnapshot } from "./frame-state.mjs";
import { ArtifactViewport } from "./ArtifactViewport";
import type { LiveShown, ResultWindow } from "./useWorkspaceDisplay";

type NoteAction=(path:string,directory:string)=>void;
type Asset={key:string;url?:string;error?:string;loaded:boolean;version?:number;verified?:boolean;stale?:boolean};
type Kept={source:string;url:string;version?:number;verified?:boolean};
const sampleReport="01000000-0000-4000-8000-000000000001";
/** Draws one stored image or one model-written document. `version` asks for that archived revision (none means the latest) and `revision`
 *  reloads the same artifact when Jarvis updated it live. A document whose load fails shows `fallback`, so the answer never goes blank.
 *  When a refresh of the same document fails, the last copy that loaded stays visible, labelled as out of date with a Retry. A pinned
 *  revision is never replaced by another one. `owner` is the signed-in account: a change drops every copy and any request still in flight.
 *  `onShown` hears that a document is drawn right now, with the revision the server itself confirmed (never one only asked for), and hears `null`
 *  the moment it is not: loading again, out of date, failed or gone. */
export function HostedAsset({id,source,kind,title,version,revision=0,fallback,owner="",onShown}:{id:string;source:string;kind:"html"|"image"|"saved-image"|"attachment";title:string;version?:number;revision?:number;fallback?:string;owner?:string|null;onShown?:(info:LiveShown|null)=>void}) {
  const [attempt,retry]=useState(0);
  const key=[owner,source,version??"latest",revision].join("|");
  const [asset,setAsset]=useState<Asset>({key,loaded:false});
  const kept=useRef<Kept&{owner:string|null}|null>(null);
  const drop=()=>{const old=kept.current;kept.current=null;if(old)void window.jarvisWindow?.releaseArtifact(old.url).catch(()=>{});};
  // A generated document is drawn in the app's theme. A later theme change is posted into the open document, so its own state survives.
  const [theme,setTheme]=useState(()=>document.documentElement.dataset.theme??"dark");
  const themeRef=useRef(theme);
  themeRef.current=theme;
  const frame=useRef<HTMLIFrameElement>(null);
  const keyNow=stateKey(id,source,asset.version??version??"latest");
  const stateKeyRef=useRef(keyNow);
  stateKeyRef.current=keyNow;
  const themeInput=()=>{
    const look=getComputedStyle(document.querySelector(".jv")??document.documentElement), tone=(name:string)=>look.getPropertyValue(name).trim();
    return {dark:themeRef.current!=="light",ink:tone("--ink"),accent:tone("--accent"),surface:tone("--surface")};
  };
  useEffect(()=>{
    if(kind!=="html")return;
    const watch=new MutationObserver(()=>setTheme(document.documentElement.dataset.theme??"dark"));
    watch.observe(document.documentElement,{attributes:true,attributeFilter:["data-theme"]});
    return ()=>watch.disconnect();
  },[kind]);
  useEffect(()=>{
    if(kind==="html")frame.current?.contentWindow?.postMessage({type:"jarvis-theme",theme:themeInput()},"*");
  },[theme,kind]);
  // The document reports what was typed into its controls; only its own window is believed, and only the exact shape.
  useEffect(()=>{
    if(kind!=="html")return;
    frameStates.keep(owner);
    const listen=(event:MessageEvent)=>{
      const win=frame.current?.contentWindow;
      if(!win||event.source!==win)return;
      const snapshot=validSnapshot(event.data);
      if(snapshot)frameStates.remember(owner,stateKeyRef.current,snapshot);
    };
    window.addEventListener("message",listen);
    return ()=>window.removeEventListener("message",listen);
  },[kind,owner]);
  useEffect(()=>()=>drop(),[]);
  useEffect(()=>{
    let current=true,url="";
    const api=window.jarvisWindow;
    const noun=kind==="html"?"document":"image";
    // Another account or another document never inherits a copy. Otherwise the last copy stays on screen while a refresh loads.
    if(kept.current&&(kept.current.owner!==owner||kept.current.source!==source))drop();
    const copy=kept.current&&(version===undefined||kept.current.version===version)?kept.current:null;
    setAsset(copy?{key,url:copy.url,loaded:true,version:copy.version,verified:copy.verified}:{key,loaded:false});
    if(api){
      void api.prepareArtifact(kind,source,kind==="html"?themeInput():undefined,kind==="html"?version:undefined).then(receipt=>{
        url=receipt.url;
        if(!current){void api.releaseArtifact(url).catch(()=>{});return;}
        setAsset({key,url,loaded:false,version:receipt.version,verified:receipt.verified===true});
      }).catch(()=>{
        if(!current)return;
        const copy=kept.current;
        // The last copy of this same document stays, never a different pinned revision.
        if(kind==="html"&&copy&&copy.owner===owner&&copy.source===source&&(version===undefined||copy.version===version))setAsset({key,url:copy.url,loaded:true,version:copy.version,verified:copy.verified,stale:true});
        else setAsset({key,error:"Could not open this "+noun+".",loaded:false});
      });
    }else if(kind==="image")setAsset({key,url:"./sample-image.svg",loaded:false});
    else if(source===sampleReport)setAsset({key,url:"./sample-report.html",loaded:false});
    else setAsset({key,error:"Open Jarvis Windows to see this "+noun+".",loaded:false});
    return ()=>{current=false;if(api&&url&&url!==kept.current?.url)void api.releaseArtifact(url).catch(()=>{});};
  },[source,kind,attempt,version,revision,key,owner]);
  const ready=asset.key===key&&asset.loaded;
  // Reported only while this very draw is loaded, not out of date or failed, and the server itself confirmed which revision it is.
  const confirmed=kind==="html"&&ready&&!asset.stale&&!asset.error&&asset.verified===true?asset.version:undefined;
  const onShownRef=useRef(onShown);
  onShownRef.current=onShown;
  useEffect(()=>{onShownRef.current?.(confirmed===undefined?null:{artifactId:source,owner:owner??null,revision,version:confirmed});},[confirmed,source,owner,revision]);
  useEffect(()=>()=>onShownRef.current?.(null),[]);
  const fail=()=>setAsset(a=>({...a,error:"This artifact could not be displayed."}));
  const loaded=()=>{
    if(kind==="html"&&asset.url&&asset.key===key&&!asset.stale){
      const old=kept.current;
      if(old&&old.url!==asset.url)void window.jarvisWindow?.releaseArtifact(old.url).catch(()=>{});
      kept.current={source,url:asset.url,version:asset.version??version,verified:asset.verified,owner};
    }
    if(kind==="html"){
      // The document is loaded: bring it up to the current theme (it may have changed while loading) and give back what was typed before it was redrawn.
      const win=frame.current?.contentWindow, saved=frameStates.recall(owner,keyNow);
      win?.postMessage({type:"jarvis-theme",theme:themeInput()},"*");
      if(win&&saved)win.postMessage({type:"jarvis-restore",...saved},"*");
    }
    setAsset(a=>({...a,loaded:true}));
  };
  const shownVersion=asset.version??version;
  return <section data-result-id={id} data-render-status={asset.error?"error":asset.stale?"stale":ready?"ready":"loading"} data-artifact-version={kind==="html"?shownVersion??"latest":undefined} data-artifact-revision={kind==="html"?revision:undefined}>{asset.error?<><p role="alert">{asset.error}</p>{fallback&&<p>{fallback}</p>}<Button variant="quiet" onClick={()=>retry(n=>n+1)}>Try again</Button></>:<>
    {!ready&&<p role="status">Opening {kind==="html"?"document":"image"}…</p>}{asset.stale&&<p role="status">This copy is out of date. The update could not be loaded. <Button variant="quiet" onClick={()=>retry(n=>n+1)}>Retry</Button></p>}{asset.url&&(asset.key===key)&&(kind==="html"?(window.jarvisWindow?.artifactViews?<ArtifactViewport key={asset.url} title={title} url={asset.url} owner={owner} stateKey={keyNow} cacheKey={id+"|"+source} themeName={theme} theme={themeInput} onLoad={loaded} onFail={fail}/>:<iframe ref={frame} key={asset.url} title={title} src={asset.url} sandbox="allow-scripts" allow="" referrerPolicy="no-referrer" onLoad={loaded} onError={fail}/>):<ImageViewer key={asset.url} title={title} url={asset.url} loaded={loaded} fail={fail}/>)}</>}</section>;
}

export function GeneratedResult({result,account,onNote,expand,onShown}:{expand?:React.ReactNode;result:ResultWindow;account:string|null;onNote:NoteAction;/** Hears when this window's document is drawn with a server-confirmed revision, and when it no longer is. */onShown?:(id:string,info:LiveShown|null)=>void}) {
  const v=result.view;
  function body(){
    switch(v.renderer){
      case "map":return <MapResult key={JSON.stringify([account,v.data])} data={v.data}/>;
      // The live panel's own id is the schedule's viewId. Without that match nothing on it is actionable, whatever opened it.
      case "calendar-schedule":return <CalendarSchedule key={JSON.stringify([account,v.data])} data={v.data} actionable={result.trusted===true&&(v.data as {viewId?:unknown}).viewId===result.id} since={result.shown} reason={v.source.reason} bare/>;
      case "text":return v.data.format==="markdown"?<MarkdownText source={v.data.content}/>:<p style={{whiteSpace:"pre-wrap"}}>{v.data.content}</p>;
      case "code":return <><small>{v.data.repo} · {v.data.path}</small><pre><code>{v.data.content}</code></pre></>;
      case "table":return <table><thead><tr>{v.data.columns.map((c,i)=><th key={i}>{c}</th>)}</tr></thead><tbody>{v.data.rows.map((r,i)=><tr key={i}>{r.map((c,j)=><td key={j}>{String(c??"—")}</td>)}</tr>)}</tbody></table>;
      case "detail":return <dl>{v.data.fields.map((f,i)=><div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>;
      case "list":return <ul>{v.data.items.map((row,i)=><li key={i}><strong>{row.title}</strong>{row.description&&<p>{row.description}</p>}{row.details?.map((d,j)=><p key={j}>{d.label} · {d.value}</p>)}</li>)}</ul>;
      case "timeline":return <ol className={v.data.events.length<=4?"result-agenda is-short":"result-agenda"}>{v.data.events.map((e,i)=><li key={i}><small>{e.label||e.at}</small><div><strong>{e.title}</strong>{e.description&&<p>{e.description}</p>}</div></li>)}</ol>;
      case "status":return <p><strong>{v.data.label}</strong> · {v.data.value||v.data.state}</p>;
      case "task-card":return <div className="result-task"><strong>{v.data.title}</strong><span>{v.data.state}</span>{v.data.summary&&<p>{v.data.summary}</p>}</div>;
      case "chart":return <ResultChart data={v.data}/>;
      case "knowledge-graph":return <DesktopGraph account={account} onNote={onNote} initial={v.data.query} highlight={v.data.highlight}/>;
      case "image":return v.data.images.map((image,i)=><HostedAsset key={image.url} id={i===0?result.id:result.id+"-image-"+i} source={image.url} kind="image" title={image.alt}/>);
      case "html-app":return <HostedAsset id={result.id} kind="html" source={v.data.artifactId} title={v.title} version={result.version??result.delivery?.artifactVersion} revision={result.revision} owner={account} onShown={onShown&&(info=>onShown(result.id,info))}/>;
    }
  }
  const embedded=v.renderer==="html-app"||v.renderer==="image";
  // A partial schedule draws its own status and reason in the layout, so the header line would only say it twice.
  const scheduleSaysSource=v.renderer==="calendar-schedule"&&scheduleOf(v.data)?.complete===false;
  return <article className="ws-document" data-renderer={v.renderer} data-result-id={embedded?undefined:result.id} data-render-status={embedded?undefined:"ready"}>{!embedded&&<div className="result-heading"><h2>{v.title}</h2>
    {(v.renderer==="code"||v.renderer==="text")&&<CopyAction label={v.renderer} value={()=>v.data.content}/>}
    {v.renderer==="table"&&<CopyAction label="table" value={()=>tabular([v.data.columns,...v.data.rows])}/>}
    {expand}</div>}{embedded&&expand}{!scheduleSaysSource&&(v.source.status!=="complete"||v.source.reason)&&<p><small>{v.source.status}{v.source.reason?" · "+v.source.reason:""}</small></p>}{body()}</article>;
}
