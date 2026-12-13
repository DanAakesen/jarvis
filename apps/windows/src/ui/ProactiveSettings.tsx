import { usePageState } from "../design/PageMemory";
import { LayoutTools, PanelGrid, PanelSlot, usePageLayout } from "../design/PanelLayout";
import { Loading } from "../design/Loading";
import { backgroundTurnAllowance } from "@jarvis/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { ArrowClockwise, Check, GearSix, WarningCircle } from "@phosphor-icons/react";
import { count, Pane, Range, rangeText, Row, Section, Toggle } from "../settings/parts";
import { useWorkspaceRead } from "./useWorkspaceRead";
import "../design/settings.css";
import { standing, standingWord } from "../design/standing.mjs";

type Switch = {id:string; enabled:boolean};
type Preferences = {
  revision:string; paused:boolean; monthlyBudgetDkk:number; backgroundTurnsPerDay:number;
  sources:Switch[]; categories:Switch[]; suggestionScope:string; newsFeeds:string[];
  brainInstructions:string;
};
type Status = {
  paused:boolean; quietNow:boolean; nextSlotAt:string|null;
  budget:{estimatedSpendDkk:number;monthlyLimitDkk:number};
  background?: {
    lastDigest?: {at:string;outcome:string;reason?:string}|null;
    lastOutreach?: {at:string;outcome:'sent'|'quiet'|'held';reason?:string}|null;
    lastReflection?: {at:string;profileChanged:boolean}|null;
  }|null;
};
const switches=(names:string)=>names.split(" ").map(id=>({id,enabled:true}));
let sample:Preferences={
  revision:"preview",paused:false,monthlyBudgetDkk:30,backgroundTurnsPerDay:backgroundTurnAllowance.defaultValue,
  sources:switches("todos calendar mail weather factory news travel x health nutrition notes memory location"),
  categories:switches("deadline clash travel todo prep news weather status suggestion"),
  suggestionScope:"all",newsFeeds:[],brainInstructions:"Prioritize timely, actionable updates."
};
const preview=()=>sample;
const previewStatus=()=>({paused:sample.paused,quietNow:false,nextSlotAt:null,budget:{estimatedSpendDkk:4.8,monthlyLimitDkk:sample.monthlyBudgetDkk}});
const valid=(s:Preferences)=>!!s?.revision&&Array.isArray(s.sources)&&Array.isArray(s.categories)&&Array.isArray(s.newsFeeds);
const validStatus=(s:Status)=>Number.isFinite(s?.budget?.estimatedSpendDkk);
const names:Record<string,string>={todos:"Tasks",todo:"Tasks",clash:"Schedule conflicts",prep:"Preparation",x:"X",factory:"Software Factory"};
const label=(id:string)=>names[id]??id[0].toUpperCase()+id.slice(1);
const outreachReason=(reason:string|null|undefined)=>{
  if(!reason?.startsWith("background_outreach:"))return reason;
  const [,outcome,hold,...extra]=reason.split(":");
  if(extra.length)return undefined;
  if(outcome==="sent"&&!hold)return "Sent an update";
  if(outcome==="quiet"&&!hold)return "Chose silence";
  const reasons:Record<string,string>={missing_evidence:"The source evidence could not be verified.",source_policy:"The source, category or scope is turned off.",repeat:"This update was already sent.",message_limit:"The daily notification limit was reached.",invalid_message:"The message or delivery details were incomplete.",delivery_error:"Jarvis could not add the update to Chat."};
  return outcome==="held"&&hold&&Object.hasOwn(reasons,hold)?`Delivery held. ${reasons[hold]}`:undefined;
};

type InboxItem={id:string;title:string;excerpt:string;scope?:"work"|"personal";closed:boolean};
const emptyInbox=()=>({items:[] as InboxItem[],truncated:false});
const validInbox=(value:ReturnType<typeof emptyInbox>)=>Array.isArray(value?.items)&&typeof value?.truncated==="boolean"&&value.items.every(item=>
  typeof item?.id==="string"&&typeof item.title==="string"&&typeof item.excerpt==="string"&&
  (item.scope===undefined||item.scope==="work"||item.scope==="personal")&&typeof item.closed==="boolean");
function InboxSection({account}:{account:string|null}){
  const [scope,setScope]=usePageState<"all"|"work"|"personal">("inbox", "all");
  const page=useWorkspaceRead(account,"inboxItems",scope==="all"?{}:{scope},emptyInbox,validInbox);
  const refresh=()=>page.refresh();
  return <section className="jv-setsec" aria-labelledby="desktop-proactive-inbox-heading">
    <div className="jv-row"><h4 id="desktop-proactive-inbox-heading" className="jv-grow">Inbox</h4>
      <select className="jv-select" aria-label="Scope" value={scope} onChange={e=>setScope(e.target.value as typeof scope)}>
        <option value="all">All</option><option value="work">Work</option><option value="personal">Personal</option>
      </select>
      <button type="button" className="jv-btn jv-btn--sm" disabled={page.loading} onClick={refresh}>Refresh</button>
    </div>
    <div className="jv-setlist">
      {page.loading&&!page.data&&<Loading rows={3}/>}
      {page.error&&<Row plain label={<span role="alert">Inbox could not be loaded.</span>}><button type="button" className="jv-btn jv-btn--sm" onClick={refresh}>Retry</button></Row>}
      {page.data?.items.length===0&&!page.error&&<Row plain label="No open Inbox items in this scope."/>}
      {page.data?.items.map(item=><Row plain key={item.id} label={item.title}
        help={(item.scope?item.scope==="work"?"Work":"Personal":"Unscoped")+(item.excerpt?` · ${item.excerpt}`:"")}>
        <span className="jv-status">{item.closed?"Closed":"Open"}</span>
      </Row>)}
      {page.data?.truncated&&<Row plain label="Showing the first page of Inbox items."/>}
    </div>
  </section>;
}

type Run={id:string;startedAt:string;status:string;findingCount:number;reason?:string};
const demoRuns=()=>({runs:[] as Run[]});
const validRuns=(v:ReturnType<typeof demoRuns>)=>Array.isArray(v?.runs);
const when=(at:string)=>new Date(at).toLocaleString([],{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"});
/** What the background brain did last and what it has spent, with the recent checks and Check now. */
function StatusBlock({account,paused,live,page:whole=false}:{account:string|null;paused:boolean;live:Status|undefined;page?:boolean}){
  const page=useWorkspaceRead(account,"proactiveRuns",{},demoRuns,validRuns);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [open,setOpen]=usePageState("recentChecks",whole);
  const running=page.data?.runs.some(r=>r.status==="running");
  useEffect(()=>{
    if(!running)return;
    const timer=setInterval(page.refresh,10000);
    return ()=>clearInterval(timer);
  },[running]);
  async function check(){
    setBusy(true);
    try{
      await window.jarvisWindow!.workspace("runProactive");
      setNotice("Check requested.");
    }catch(e){
      const message=e instanceof Error?e.message:"Could not start the check.";
      setNotice(message.includes("429")?"Check limit reached. Try again later.":message);
    }finally{page.refresh();setBusy(false);}
  }
  const digest=live?.background?.lastDigest;
  const outreach=live?.background?.lastOutreach;
  const reflection=live?.background?.lastReflection;
  const digestLabel=digest?.outcome==="digest sent outreach"?"Sent an update"
    :digest?.outcome==="digest chose silence"?"Reviewed changes and stayed quiet"
    :digest?.outcome==="digest outreach held"?`Reviewed changes. ${digest.reason??"Delivery was held."}`:null;
  const outreachLabel=outreach?.outcome==="sent"?"Sent an update"
    :outreach?.outcome==="quiet"?"Chose silence"
    :outreach?.outcome==="held"?`Delivery held. ${outreach.reason??"The update could not be sent."}`:null;
  const spent=live&&live.budget.monthlyLimitDkk>0?standing(live.budget.estimatedSpendDkk,live.budget.monthlyLimitDkk,{lower:true}):null;
  return <section className="jv-setlist jv-proactive" aria-label="Proactive status">
    <div className="jv-proactive__top">
      {live?<span className={"jv-status"+(live.paused||live.quietNow?"":" jv-status--positive")}><i className="jv-dot"/>{live.paused?"Paused":live.quietNow?"Quiet hours":"Active"}</span>
        :<span className="jv-status jv-status--idle">Status unavailable</span>}
      {live?.nextSlotAt&&<span className="jv-sub">Next check · {when(live.nextSlotAt)}</span>}
      <span className="jv-grow"/>
      {!whole&&<button type="button" className="jv-btn jv-btn--sm" aria-expanded={open} onClick={()=>setOpen(!open)}>Recent checks</button>}
      {account&&<button type="button" className="jv-btn jv-btn--sm" disabled={paused||busy||running} onClick={()=>void check()}><ArrowClockwise/>Check now</button>}
    </div>
    {live&&<dl className="jv-proactive__facts">
      {digest&&digestLabel&&<div><dt>Last digest</dt><dd className="num-sm">{when(digest.at)}</dd><dd>{digestLabel}</dd></div>}
      {outreach&&outreachLabel&&<div><dt>Latest proactive outreach</dt><dd className="num-sm">{when(outreach.at)}</dd><dd>{outreachLabel}</dd></div>}
      {reflection&&<div><dt>{reflection.profileChanged?"About me updated":"Profile reviewed"}</dt><dd className="num-sm">{when(reflection.at)}</dd></div>}
      <div className="jv-proactive__budget"><dt>Estimated this month</dt><dd className="num-sm">{live.budget.estimatedSpendDkk.toFixed(2)} <span className="jv-unit">/ {live.budget.monthlyLimitDkk} DKK</span></dd>
        {live.budget.monthlyLimitDkk>0&&<dd><div className={"jv-kpi__bar"+(spent?" is-"+spent:"")} role="img" aria-label={Math.round(live.budget.estimatedSpendDkk/live.budget.monthlyLimitDkk*100)+"% of the monthly limit"+(spent?", "+standingWord(spent,true):"")}><i style={{"--v":Math.min(100,live.budget.estimatedSpendDkk/live.budget.monthlyLimitDkk*100)} as React.CSSProperties}/></div></dd>}</div>
    </dl>}
    {(notice||page.error)&&<p className="jv-proactive__note" role="status">{page.error||notice}</p>}
    {open&&<div className="jv-proactive__runs">
      {page.data?.runs.map(r=><Row plain key={r.id} label={new Date(r.startedAt).toLocaleString()} help={outreachReason(r.reason)??r.findingCount+" findings"}>
        <span className="jv-status">{r.status==="done"?"Completed":label(r.status)}</span>
      </Row>)}
      {!page.data?.runs.length&&(page.loading?<Loading rows={3}/>:<Row plain label="No checks yet."/>)}
    </div>}
  </section>;
}

/** The Proactive page: what the background brain did last, its recent checks, Check now and the Inbox. Its preferences stay in Settings. */
export function DesktopProactive({account,openSettings}:{account:string|null;openSettings:()=>void}){
  const status=useWorkspaceRead<Status>(account,"proactiveStatus",{},previewStatus,validStatus);
  const layout = usePageLayout("Proactive");
  return <div className="jv jv-page jv-proactive-page" onKeyDown={layout.onKeyDown}>
    <header className="jv-pagehead"><h1>Proactive</h1><span className="jv-grow"/>
      {!layout.editing && <>
        <button type="button" className="jv-btn jv-btn--sm" onClick={()=>status.refresh()}><ArrowClockwise/>Refresh</button>
        <button type="button" className="jv-btn jv-btn--sm" onClick={openSettings}><GearSix/>Settings</button>
      </>}
      <LayoutTools layout={layout}/>
    </header>
    <div className="jv-page__body">
      {status.error&&<p className="jv-setalert" role="alert"><WarningCircle/>{status.error}</p>}
      <PanelGrid layout={layout} className="jv-proactive-page__body">
        <PanelSlot title="Checks" w={6}><div><h4>Checks</h4><StatusBlock page account={account} paused={!!status.data?.paused} live={status.data}/></div></PanelSlot>
        <PanelSlot title="Inbox" w={6}><InboxSection account={account}/></PanelSlot>
      </PanelGrid>
    </div>
  </div>;
}

export function ProactiveSettings({account}:{account:string|null}) {
  const remote=useWorkspaceRead(account,"proactiveSettings",{},preview,valid);
  const status=useWorkspaceRead<Status>(account,"proactiveStatus",{},previewStatus,validStatus);
  const [receipt,setReceipt]=useState<Preferences>();
  const [changes,setChanges]=useState<Partial<Preferences>>({});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const base=receipt??remote.data;
  const refresh=()=>{
    setReceipt(undefined);
    setChanges({});
    setError("");
    remote.refresh();
    status.refresh();
  };
  const idle=<span className="jv-sub">Proactive settings are saved together with Save changes.</span>;
  if(!base||remote.loading)return <Pane footer={idle}>
    {remote.error?<div className="jv-empty" role="alert"><WarningCircle className="is-critical"/><strong>Could not load the proactive settings</strong>{remote.error}
      <button type="button" className="jv-btn" onClick={refresh}>Retry</button></div>:<Loading shape="form" rows={6} bare/>}</Pane>;
  const values={...base,...changes}, live=status.data;
  const change=(patch:Partial<Preferences>)=>setChanges(previous=>({...previous,...patch}));
  const changed=Object.keys(changes), dirty=changed.length>0;
  const has=(key:keyof Preferences)=>Object.hasOwn(changes,key);
  async function save(event:FormEvent){
    event.preventDefault();
    if(busy||!base)return;
    setBusy(true);
    setError("");
    try{
      const patch={...changes};
      if(patch.newsFeeds){
        patch.newsFeeds=patch.newsFeeds.map(x=>x.trim()).filter(Boolean);
        if(patch.newsFeeds.length>10||patch.newsFeeds.some(x=>!URL.canParse(x)||new URL(x).protocol!=="https:"))
          throw Error("Enter up to ten HTTPS feed addresses, one per line.");
      }
      const api=window.jarvisWindow;
      const result=api?await api.workspace<Preferences>("saveProactive",{...patch,expectedRevision:base.revision}):(sample={...base,...patch});
      if(!valid(result))throw Error("Refresh to confirm your settings.");
      setReceipt(result);
      setChanges({});
      status.refresh();
    }catch(e){
      const message=e instanceof Error?e.message:"Could not save.";
      setError(message.includes("409")?"Another device updated these settings. Your edits are still here. Copy any text you need before discarding and reloading.":message);
    }finally{setBusy(false);}
  }
  const scopes=[["all","Personal and work"],["personal","Personal"],["work","Work"]];
  const titles={sources:"Sources",categories:"What it may tell you about"};
  const feeds=values.newsFeeds.filter(x=>x.trim()).length;
  return <Pane onSubmit={save} footer={<>
    {dirty?<span className="jv-status jv-status--caution"><i className="jv-dot"/>{changed.length} unsaved {changed.length===1?"change":"changes"}</span>
      :<span className="jv-status"><i className="jv-dot"/>No unsaved changes</span>}
    <span className="jv-grow"/>
    <button type="button" className="jv-btn" disabled={busy} onClick={refresh}>{dirty?"Discard and reload":"Refresh"}</button>
    <button type="submit" className="jv-btn jv-btn--primary" disabled={busy||!dirty||!values.brainInstructions.trim()}><Check/>{busy?"Saving…":"Save changes"}</button>
  </>}>
    {(remote.error||status.error)&&<p className="jv-setalert" role="alert"><WarningCircle/>{remote.error||status.error}</p>}
    {error&&<p className="jv-setalert" role="alert"><WarningCircle/>{error}</p>}
    <StatusBlock account={account} paused={base.paused} live={live}/>
    <fieldset className="jv-setfields" disabled={busy}>
      <Section>
        <Row label="Pause proactive checks" help="Nothing runs in the background while this is on." dirty={has("paused")}>
          <Toggle checked={values.paused} onChange={e=>change({paused:e.target.checked})}/></Row>
        <Row plain label="Suggestions" dirty={has("suggestionScope")}>
          <span className="jv-seg" role="group" aria-label="Suggestions">{scopes.map(([id,name])=>
            <button type="button" key={id} aria-pressed={values.suggestionScope===id} onClick={()=>change({suggestionScope:id})}>{name}</button>)}</span></Row>
        <Row label="Monthly budget" help="0 to 100 DKK. Checks stop when it is used." dirty={has("monthlyBudgetDkk")}>
          <span className="jv-field"><input type="number" min={0} max={100} required value={Number.isFinite(values.monthlyBudgetDkk)?values.monthlyBudgetDkk:""} onChange={e=>change({monthlyBudgetDkk:e.target.valueAsNumber})}/></span>
          <span className="jv-unit2">DKK</span></Row>
        <Row label="Background turns per day" help={rangeText(backgroundTurnAllowance.minimum,backgroundTurnAllowance.maximum)} dirty={has("backgroundTurnsPerDay")}>
          <Range id="background-turn-allowance" min={backgroundTurnAllowance.minimum} max={backgroundTurnAllowance.maximum} step={1}
            value={values.backgroundTurnsPerDay} onChange={event=>change({backgroundTurnsPerDay:event.target.valueAsNumber})}/></Row>
      </Section>
      {(["sources","categories"] as const).map(key=><Section key={key} className="jv-togs"
        title={<>{titles[key]} · {values[key].filter(x=>x.enabled).length} of {values[key].length} on{has(key)&&<i className="jv-setdot" aria-label="Changed"/>}</>}>
        {values[key].map(item=><label key={item.id}>
          <Toggle checked={item.enabled} onChange={()=>change({[key]:values[key].map(x=>x.id===item.id?{...x,enabled:!x.enabled}:x)})}/>{label(item.id)}
        </label>)}
      </Section>)}
      <Section>
        <Row stack label="News feeds" help="One HTTPS address per line, at most 10." dirty={has("newsFeeds")} count={feeds+" / 10 feeds"}>
          <textarea className="jv-textbox jv-mono" rows={3} placeholder="One HTTPS address per line" value={values.newsFeeds.join("\n")} onChange={e=>change({newsFeeds:e.target.value.split("\n")})}/></Row>
        <Row stack label="Brain instructions" help="What the background brain looks for. Cannot be empty." dirty={has("brainInstructions")} count={count(values.brainInstructions.length,16000)}>
          <textarea className="jv-textbox" aria-label="Brain instructions" rows={8} maxLength={16000} value={values.brainInstructions} onChange={e=>change({brainInstructions:e.target.value})}/></Row>
      </Section>
    </fieldset>
    <InboxSection account={account}/>
  </Pane>;
}
