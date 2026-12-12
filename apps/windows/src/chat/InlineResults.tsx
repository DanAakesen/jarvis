import { useMemo, useState } from "react";
import { isChatBlock, type ChatBlock, type GeneratedView } from "@jarvis/contracts";
import { ArrowsOutSimple, ArrowDown, ArrowUp, Cloud, CloudFog, CloudLightning, CloudRain, CloudSnow, CloudSun, Drop, Sun, Wind } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { GeneratedResult, HostedAsset } from "./GeneratedResult";
import { ResultChart } from "./ResultChart";
import "./inline-results.css";

type Actions={
  open:(id:string,view:GeneratedView)=>void;
  onNote:(path:string,directory:string)=>void;
  account:string|null;
};
const weatherIcons={clear:Sun,"partly-cloudy":CloudSun,cloudy:Cloud,fog:CloudFog,drizzle:CloudRain,rain:CloudRain,snow:CloudSnow,thunder:CloudLightning,wind:Wind};
function Forecast({block}:{block:Extract<ChatBlock,{type:"forecast"}>}){
  const d=block.data, Icon=weatherIcons[d.symbol];
  const date=new Date(d.date+"T12:00:00").toLocaleDateString(undefined,{weekday:"long",month:"short",day:"numeric"});
  return <div className="forecast">
    <div><strong>{d.place}</strong><small>{date}</small></div><Icon size={42} weight="duotone"/>
    <p>{d.conditions}</p>
    <footer>
      {d.highC!=null&&<span aria-label={"High "+d.highC+" degrees Celsius"}><ArrowUp/>{d.highC}°C</span>}
      {d.lowC!=null&&<span aria-label={"Low "+d.lowC+" degrees Celsius"}><ArrowDown/>{d.lowC}°C</span>}
      {d.rainChancePercent!=null&&<span aria-label={"Rain chance "+d.rainChancePercent+" percent"}><Drop/>{d.rainChancePercent}%</span>}
    </footer>
  </div>;
}
function Result({block,actions}:{block:ChatBlock;actions:Actions}){
  const [image,setImage]=useState(false);
  const [error,setError]=useState("");
  function open(view:GeneratedView){
    try{actions.open("history_"+block.id,view);}
    catch(e){setError(e instanceof Error?e.message:"Could not open this result.");}
  }
  function body(){
    if(block.type==="forecast")return <Forecast block={block}/>;
    if(block.type==="chart")return <><h3>{block.title}</h3>{block.data.panels.map((panel,i)=><section key={i}>
      <h4>{panel.title} · {panel.unit}</h4><ResultChart data={panel} unit={panel.unit} xLabel={block.data.xLabel}/>
    </section>)}</>;
    if("imageArtifactId" in block.data)return image
      ?<HostedAsset id={block.id} source={block.data.imageArtifactId} kind="saved-image" title={block.title}/>
      :<Button onClick={()=>setImage(true)}>Show {block.title}</Button>;
    const view=block.data.view;
    if(["html-app","knowledge-graph","code"].includes(view.renderer))return <Button onClick={()=>open(view)}>{block.title}<ArrowsOutSimple size={17}/></Button>;
    return <>
      <GeneratedResult expand={<IconButton className="inline-popout" label={"Open "+block.title+" in panel"} onClick={()=>open(view)}><ArrowsOutSimple size={17}/></IconButton>}
        result={{id:"inline_"+block.id,view,pinned:false,minimised:false}} account={actions.account} onNote={actions.onNote}/>
    </>;
  }
  return <article className="inline-result" aria-label={block.title}>
    {body()}{error&&<p role="alert">{error}</p>}
    <details className="inline-source"><summary>{block.source.label} · {new Date(block.source.issuedAt).toLocaleDateString()}</summary>
      <p>{block.summary}</p>{block.source.reason&&<p>{block.source.reason}</p>}
    </details>
  </article>;
}

export default function InlineResults({blocks,...actions}:{blocks:unknown[]}&Actions){
  const validated=useMemo(()=>blocks.map(block=>{
    if(isChatBlock(block))return block;
    const summary=(block as {summary?:unknown})?.summary;
    return typeof summary==="string"?summary:"This result needs a newer version of Jarvis.";
  }),[blocks]);
  return <div className="inline-results">{validated.map((block,i)=>typeof block==="string"
    ?<p key={i}>{block}</p>:<Result key={block.id} block={block} actions={actions}/>)}</div>;
}
