import { eventList, eventNames, nativeBinding } from "./native-results.mjs";
import { sameTitle } from "./conversation-rows.mjs";
import { NativeResult, ResultNavigation } from "./NativeResult";
import { CalendarResult, CalendarSchedule } from "./CalendarResult";
import { useContext, useMemo, useState, type ComponentProps } from "react";
import { isChatBlock, type ChatBlock, type GeneratedView, type GeneratedViewListItem } from "@jarvis/contracts";
import { ArrowsOutSimple, ArrowDown, ArrowUp, Cloud, CloudFog, CloudLightning, CloudRain, CloudSnow, CloudSun, Drop, Sun, Wind } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { GeneratedResult, HostedAsset } from "./GeneratedResult";
import { InlineHtml } from "./InlineHtml";
import { hidesBlock } from "../../shared/html-delivery.mjs";
import { ResultChart } from "./ResultChart";
import "./inline-results.css";

type Actions={
  open:(id:string,view:GeneratedView,trusted?:boolean,version?:number)=>void;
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
  function open(view:GeneratedView,version?:number){
    try{actions.open("history_"+block.id,view,false,version);}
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
    if(view.renderer==="html-app")return <InlineHtml block={block as Extract<ChatBlock,{type:"view"|"voice-window"}>} artifactId={view.data.artifactId} owner={actions.account} onExpand={()=>open(view,"artifactVersion" in block?block.artifactVersion:undefined)}/>;
    if(["knowledge-graph","code"].includes(view.renderer))return <Button onClick={()=>open(view)}>{block.title}<ArrowsOutSimple size={17}/></Button>;
    return <>
      <GeneratedResult expand={<IconButton className="inline-popout" label={"Open "+block.title+" in panel"} onClick={()=>open(view)}><ArrowsOutSimple size={17}/></IconButton>}
        result={{id:"inline_"+block.id,view,pinned:false,minimised:false}} account={actions.account} onNote={actions.onNote}/>
    </>;
  }
  return <article className="inline-result" aria-label={block.title}>
    {body()}{error&&<p role="alert">{error}</p>}
    <Source block={block}/>
  </article>;
}
/** `reasonShown` says the schedule above already draws the reason, so the disclosure does not repeat it. */
function Source({block,reasonShown}:{block:ChatBlock;reasonShown?:boolean}){
  return <details className="inline-source"><summary>{block.source.label} · {new Date(block.source.issuedAt).toLocaleDateString()}</summary>
    <p>{block.summary}</p>{block.source.reason&&!reasonShown&&<p>{block.source.reason}</p>}
  </details>;
}

/**
 * A confirmed calendar write, as on iPhone. Under the answer that says it, only the exact actions remain; anywhere else the
 * saved list is the only account, so its lines stay as ordinary text above the same actions.
 */
function EventReceipt({block,items,binding,said,names}:{block:ChatBlock;items:GeneratedViewListItem[];binding:ComponentProps<typeof NativeResult>["binding"];said:boolean;names:ComponentProps<typeof NativeResult>["names"]}){
  return <div className="event-receipt" role="group" aria-label={block.title}>
    {!said&&<><p>{block.title}</p>{items.map((item,i)=><p key={i}>{item.title}{item.description&&<><br/>{item.description}</>}</p>)}</>}
    <NativeResult binding={binding} names={names}/>
    {!said&&<Source block={block}/>}
  </div>;
}

export type ShownResults=ReadonlyMap<string,{artifactId?:string;version?:number}>;
export type DeliveredResults=ReadonlyMap<string,{artifactId:string;version:number}>;
export default function InlineResults({blocks,nativeResults,answer,visible,delivered,...actions}:{blocks:unknown[];nativeResults?:unknown[];/** The words above these blocks, only when they are a finished answer that saw a calendar write succeed (`writeAnswer`). */answer?:string;/** The live result panels on screen right now, by window id. An archived schedule that links to one of them is suppressed. */visible?:ShownResults;/** The live documents loaded and visible right now, by delivery id. An archived Voice document is suppressed only when its block id, artifact and revision all match one exactly. */delivered?:DeliveredResults}&Actions){
  const nav=useContext(ResultNavigation);
  const validated=useMemo(()=>blocks.map(block=>{
    if(isChatBlock(block))return block;
    const summary=(block as {summary?:unknown})?.summary;
    return typeof summary==="string"?summary:"This result needs a newer version of Jarvis.";
  }),[blocks]);
  const bindings=validated.map(block=>typeof block==="string"?undefined:nativeBinding(nativeResults,blocks,block));
  // Without the Open actions (the compact widget) the saved list is the only access, so it is drawn as it is.
  const lists=validated.map((block,i)=>typeof block==="string"||!nav||!window.jarvisWindow?undefined:eventList(bindings[i],block));
  const named=lists.reduce((count,list)=>count+(list?.items.length??0),0)>1;
  const names=eventNames(lists);
  return <div className="inline-results">{validated.map((block,i)=>{
    if(typeof block==="string")return <p key={i}>{block}</p>;
    const binding=bindings[i],list=lists[i];
    // A server-built schedule carries its own events, so it replaces the reply's list outright: no reads and no generic buttons.
    // Its archived copy links to the live panel by viewId; while exactly that panel is on screen the copy is a one-line note.
    if(binding?.kind==="calendar-schedule"&&binding.viewId!==undefined&&visible?.has(binding.viewId))
      return <section key={block.id} data-schedule-suppressed={binding.viewId}>
        <p className="cal-note" role="status">{block.title} is open in the panel.</p><Source block={block}/>
      </section>;
    // An archived Voice document is suppressed only while a live view with this very delivery id, artifact and revision is loaded and visible. Nothing else matches: not a title, an artifact ID alone, or an older server's block.
    if(delivered?.size&&hidesBlock(block,delivered))
      return <section key={block.id} data-html-suppressed={block.id}>
        <p className="cal-note" role="status">{block.title} is open in the panel.</p><Source block={block}/>
      </section>;
    // Any other older calendar answer only names its events, so it waits behind one disclosure instead of reading them all by itself.
    return <section key={block.id}>{binding?.kind==="calendar-schedule"
      ?<CalendarSchedule title={block.title} memory={"block:"+block.id} reason={block.source.reason}
        data={{...(binding.viewId!==undefined?{viewId:binding.viewId}:{}),timeZone:binding.timeZone,range:binding.range,complete:binding.complete,events:binding.events}}
        fallback={<Result block={block} actions={actions}/>} footer={<Source block={block} reasonShown={!binding.complete}/>}/>
      :list?.complete?<EventReceipt block={block} items={list.items} binding={binding} names={named?names[i]:undefined}
        said={answer!==undefined&&!sameTitle(answer,block.title)}/>
      :list?<><Result block={block} actions={actions}/><NativeResult binding={binding}/></>
      :binding?.kind==="calendar"
      ?<CalendarResult title={block.title} events={binding.events} fallback={<><Result block={block} actions={actions}/><NativeResult binding={binding}/></>} footer={<Source block={block}/>}/>
      :<><Result block={block} actions={actions}/><NativeResult binding={binding}/></>}</section>;
  })}</div>;
}
