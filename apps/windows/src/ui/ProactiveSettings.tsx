import { backgroundTurnAllowance } from "@jarvis/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { Button, SelectField } from "./Controls";
import { useWorkspaceRead } from "./useWorkspaceRead";

type Switch = {id:string; enabled:boolean};
type Preferences = {
  revision:string; paused:boolean; monthlyBudgetDkk:number; backgroundTurnsPerDay:number;
  sources:Switch[]; categories:Switch[]; suggestionScope:string; newsFeeds:string[];
  guidance:string; brainInstructions:string;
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
  suggestionScope:"all",newsFeeds:[],guidance:"",brainInstructions:"Prioritize timely, actionable updates."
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
  const [scope,setScope]=useState<"all"|"work"|"personal">("all");
  const page=useWorkspaceRead(account,"inboxItems",scope==="all"?{}:{scope},emptyInbox,validInbox);
  const refresh=()=>page.refresh();
  return <section className="insight-card" aria-labelledby="desktop-proactive-inbox-heading">
    <div className="insight-pair"><h3 id="desktop-proactive-inbox-heading">Inbox</h3>
      <SelectField label="Scope" value={scope} onChange={value=>setScope(value as typeof scope)}>
        <option value="all">All</option><option value="work">Work</option><option value="personal">Personal</option>
      </SelectField>
      <Button disabled={page.loading} onClick={refresh}>Refresh</Button>
    </div>
    {page.loading&&!page.data&&<p role="status">Loading Inbox…</p>}
    {page.error&&<p role="alert">Inbox could not be loaded. <Button onClick={refresh}>Retry</Button></p>}
    {page.data?.items.length===0&&!page.error&&<p>No open Inbox items in this scope.</p>}
    {page.data?.items.map(item=><div className="insight-pair" key={item.id}>
      <span>{item.title}<small>{item.scope?item.scope==="work"?"Work":"Personal":"Unscoped"}{item.excerpt?` · ${item.excerpt}`:""}</small></span>
      <strong>{item.closed?"Closed":"Open"}</strong>
    </div>)}
    {page.data?.truncated&&<p>Showing the first page of Inbox items.</p>}
  </section>;
}

type Run={id:string;startedAt:string;status:string;findingCount:number;reason?:string};
const demoRuns=()=>({runs:[] as Run[]});
const validRuns=(v:ReturnType<typeof demoRuns>)=>Array.isArray(v?.runs);
function RecentChecks({account,paused}:{account:string|null;paused:boolean}){
  const page=useWorkspaceRead(account,"proactiveRuns",{},demoRuns,validRuns);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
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
  return <details className="settings-disclosure"><summary>Recent checks</summary>
    {account&&<Button disabled={paused||busy||running} onClick={()=>void check()}>Check now</Button>}
    {(notice||page.error)&&<p role="status">{page.error||notice}</p>}
    {page.data?.runs.map(r=><div className="insight-pair" key={r.id}>
      <span>{new Date(r.startedAt).toLocaleString()}<small>{outreachReason(r.reason)??r.findingCount+" findings"}</small></span>
      <strong>{r.status==="done"?"Completed":label(r.status)}</strong>
    </div>)}
  </details>;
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
  if(!base||remote.loading)return <p role="status">{remote.error??"Loading proactive settings…"} {remote.error&&<Button onClick={refresh}>Retry</Button>}</p>;
  const values={...base,...changes}, live=status.data;
  const digest=live?.background?.lastDigest;
  const outreach=live?.background?.lastOutreach;
  const reflection=live?.background?.lastReflection;
  const digestLabel=digest?.outcome==="digest sent outreach"?"Sent an update"
    :digest?.outcome==="digest chose silence"?"Reviewed changes and stayed quiet"
    :digest?.outcome==="digest outreach held"?`Reviewed changes. ${digest.reason??"Delivery was held."}`:null;
  const outreachLabel=outreach?.outcome==="sent"?"Sent an update"
    :outreach?.outcome==="quiet"?"Chose silence"
    :outreach?.outcome==="held"?`Delivery held. ${outreach.reason??"The update could not be sent."}`:null;
  const change=(patch:Partial<Preferences>)=>setChanges(previous=>({...previous,...patch}));
  const dirty=Object.keys(changes).length>0;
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
  return <>
  <form onSubmit={save}>
    {live&&<section className="insight-card">
      <div className="insight-pair"><strong>{live.paused?"Paused":live.quietNow?"Quiet hours":"Active"}</strong>
        {live.nextSlotAt&&<span>Next check · {new Date(live.nextSlotAt).toLocaleString()}</span>}</div>
      {digest&&digestLabel&&<div className="insight-pair"><span>Last digest</span><span>{digestLabel} · {new Date(digest.at).toLocaleString()}</span></div>}
      {outreach&&outreachLabel&&<div className="insight-pair"><span>Latest proactive outreach</span><span>{outreachLabel} · {new Date(outreach.at).toLocaleString()}</span></div>}
      {reflection&&<div className="insight-pair"><span>{reflection.profileChanged?"About me updated":"Profile reviewed"}</span><span>{new Date(reflection.at).toLocaleString()}</span></div>}
      <div className="insight-pair"><span>Estimated this month</span><span>{live.budget.estimatedSpendDkk.toFixed(2)} / {live.budget.monthlyLimitDkk} DKK</span></div>
    </section>}
    <RecentChecks account={account} paused={base.paused}/>
    {(remote.error||status.error)&&<p role="alert">{remote.error||status.error}</p>}
    <fieldset className="settings-fields" disabled={busy}>
      <label className="settings-toggle">Pause proactive checks<input type="checkbox" checked={values.paused} onChange={e=>change({paused:e.target.checked})}/></label>
      <SelectField label="Suggestions" value={values.suggestionScope} onChange={suggestionScope=>change({suggestionScope})}>
        <option value="all">Personal and work</option><option value="personal">Personal</option><option value="work">Work</option>
      </SelectField>
      <label>Monthly budget (DKK)<input className="ui-field" type="number" min={0} max={100} required value={Number.isFinite(values.monthlyBudgetDkk)?values.monthlyBudgetDkk:""} onChange={e=>change({monthlyBudgetDkk:e.target.valueAsNumber})}/></label>
      <label className="appearance-field slider" htmlFor="background-turn-allowance">
        Background turns per day
        <output htmlFor="background-turn-allowance">{values.backgroundTurnsPerDay}</output>
        <input id="background-turn-allowance" type="range"
          min={backgroundTurnAllowance.minimum} max={backgroundTurnAllowance.maximum} step={1}
          value={values.backgroundTurnsPerDay} onChange={event=>change({backgroundTurnsPerDay:event.target.valueAsNumber})}/>
      </label>
      {(["sources","categories"] as const).map(key=><details key={key} className="settings-disclosure">
        <summary>{label(key)}<small>{values[key].filter(x=>x.enabled).length} enabled</small></summary>
        <div className="settings-fields">{values[key].map(item=><label className="settings-toggle" key={item.id}>{label(item.id)}
          <input type="checkbox" checked={item.enabled} onChange={()=>change({[key]:values[key].map(x=>x.id===item.id?{...x,enabled:!x.enabled}:x)})}/>
        </label>)}</div>
      </details>)}
      <label>News feeds<textarea className="ui-field" rows={3} placeholder="One HTTPS address per line" value={values.newsFeeds.join("\n")} onChange={e=>change({newsFeeds:e.target.value.split("\n")})}/></label>
      <details className="settings-disclosure"><summary>Brain instructions</summary>
        <textarea className="ui-field" aria-label="Brain instructions" rows={12} maxLength={16000} value={values.brainInstructions} onChange={e=>change({brainInstructions:e.target.value})}/>
      </details>
    </fieldset>
    {error&&<p role="alert">{error}</p>}
    <div className="settings-save"><Button disabled={busy} onClick={refresh}>{dirty?"Discard and reload":"Refresh"}</Button>
      {dirty&&<Button disabled={busy||!values.brainInstructions.trim()} variant="primary" type="submit">{busy?"Saving…":"Save changes"}</Button>}
    </div>
  </form>
  <InboxSection account={account}/>
  </>;
}
