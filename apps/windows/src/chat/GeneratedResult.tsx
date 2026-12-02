import { MarkdownText } from "../ui/MarkdownText";
import { useEffect, useState } from "react";
import type { GeneratedView } from "@jarvis/contracts";
import { DesktopGraph } from "./DesktopGraph";
import type { ResultWindow } from "./useWorkspaceDisplay";

type NoteAction=(path:string,directory:string)=>void;
type Asset={id:string;url?:string;error?:string;loaded:boolean};
function HostedAsset({id,source,kind,title}:{id:string;source:string;kind:"html"|"image";title:string}) {
  const [asset,setAsset]=useState<Asset>({id:source,loaded:false});
  useEffect(()=>{
    let current=true,url="";
    const api=window.jarvisWindow;
    setAsset({id:source,loaded:false});
    if(api){
      void api.prepareArtifact(kind,source).then(receipt=>{
        url=receipt.url;
        if(!current){void api.releaseArtifact(url).catch(()=>{});return;}
        setAsset({id:source,url,loaded:false});
      }).catch(e=>{if(current)setAsset({id:source,error:e instanceof Error?e.message:"Artifact unavailable.",loaded:false});});
    }else if(kind==="image")setAsset({id:source,url:"./orb-orange.png",loaded:false});
    else setAsset({id:source,url:"./sample-report.html",loaded:false});
    return ()=>{current=false;if(api&&url)void api.releaseArtifact(url).catch(()=>{});};
  },[source,kind]);
  const ready=asset.id===source&&asset.loaded;
  const fail=()=>setAsset(a=>({...a,error:"This artifact could not be displayed."}));
  const loaded=()=>setAsset(a=>({...a,loaded:true}));
  return <section data-result-id={id} data-render-status={asset.error?"error":ready?"ready":"loading"}>{asset.error?<p role="alert">{asset.error}</p>:<>
    {!ready&&<p role="status">Opening {kind==="html"?"document":"image"}…</p>}{asset.url&&(kind==="html"?<iframe title={title} src={asset.url} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={loaded} onError={fail}/>:<img alt={title} src={asset.url} onLoad={loaded} onError={fail}/>)}</>}</section>;
}
type Chart=Extract<GeneratedView,{renderer:"chart"}>["data"];
function ResultChart({data}:{data:Chart}){
  const values=data.series.flatMap(s=>s.points.map(p=>p.y));
  const keys=[...new Set(data.series.flatMap(s=>s.points.map(p=>p.x)))];
  if(keys.every(k=>typeof k==="number"))keys.sort((a,b)=>Number(a)-Number(b));
  const numeric=keys.length>1&&keys.every(k=>typeof k==="number");
  const extra=data.kind==="bar"?[0]:[],low=Math.min(...values,...extra),high=Math.max(...values,...extra);
  if(!values.length)return <p>No chart data.</p>;
  const height=(v:number)=>148-(v-low)/(high-low||1)*132;
  const x=(key:string|number)=>18+((numeric?(Number(key)-Number(keys[0]))/(Number(keys.at(-1))-Number(keys[0])||1):keys.indexOf(key)/Math.max(1,keys.length-1)))*560;
  const tones=["var(--amber)","var(--secondary,#76cfea)","#a594dc","#69ac84"];
  const width=Math.min(24,480/Math.max(1,keys.length)/data.series.length);
  return <><svg className="result-chart" viewBox="0 0 605 165" role="img" aria-label={data.kind+" chart of "+data.series.map(s=>s.name).join(", ")}>{data.series.map((s,i)=>{
    const points=s.points.map(p=>[x(p.x),height(p.y)] as const),color=tones[i%tones.length];
    if(data.kind==="bar")return <g key={i} fill={color}>{s.points.map((p,j)=><rect key={j} x={x(p.x)+(i-(data.series.length-1)/2)*width-width/2} y={Math.min(height(0),height(p.y))} width={width*.86} height={Math.max(1,Math.abs(height(p.y)-height(0)))}><title>{s.name} · {p.x} · {p.y}</title></rect>)}</g>;
    return <g key={i}>{data.kind==="area"&&points.length>0&&<polygon points={points[0][0]+",148 "+points.map(p=>p.join(",")).join(" ")+" "+points.at(-1)![0]+",148"} fill={color} opacity=".15"/>}<polyline fill="none" stroke={color} strokeWidth={2} points={points.map(p=>p.join(",")).join(" ")}/>{points.map(([cx,cy],j)=><circle cx={cx} cy={cy} r={2.5} key={j} fill={color}><title>{s.name} · {s.points[j].x} · {s.points[j].y}</title></circle>)}</g>;
  })}</svg><p><small>{keys[0]} — {keys.at(-1)} · Range {low}–{high}</small></p><details><summary>Chart data</summary><table><thead><tr><th>Series</th><th>Point</th><th>Value</th></tr></thead><tbody>{data.series.flatMap((s,i)=>s.points.map((p,j)=><tr key={i+"-"+j}><td>{s.name}</td><td>{p.x}</td><td>{p.y}</td></tr>))}</tbody></table></details></>;
}
export function GeneratedResult({result,account,onNote}:{result:ResultWindow;account:string|null;onNote:NoteAction}) {
  const v=result.view;
  function body(){
    switch(v.renderer){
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
  return <article className="ws-document" data-renderer={v.renderer} data-result-id={embedded?undefined:result.id} data-render-status={embedded?undefined:"ready"}>{!embedded&&<h2>{v.title}</h2>}{(v.source.status!=="complete"||v.source.reason)&&<p><small>{v.source.status}{v.source.reason?" · "+v.source.reason:""}</small></p>}{body()}</article>;
}
