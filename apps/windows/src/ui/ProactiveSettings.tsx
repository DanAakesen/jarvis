import {InboxNotes} from "./ProactiveInbox";
import {Suggestions} from "./BackgroundActivity";
import {OutreachLog,Sources,WakeLog,type Source} from "./ProactiveInsights";
import {budgetMax} from "./proactive-data";
import {HomeBriefingStatus} from "./HomeBriefingStatus";
import "./proactive.css";
import { XWatchlist } from "./XWatchlist";
import { ProactiveWatches, ToneLine } from "./ProactiveWatches";
import { diagnosticFacts, parseBrain } from "./proactive-watches";
import { PrioritySelect, priorityHelp } from "./PrioritySelect";
import { usePageState } from "../design/PageMemory";
import { LayoutTools, PanelGrid, PanelSlot, usePageLayout } from "../design/PanelLayout";
import { Loading } from "../design/Loading";
import { backgroundTurnAllowance, isSourcePriority, type NewsFeedItem } from "@jarvis/contracts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowClockwise, Check, WarningCircle } from "@phosphor-icons/react";
import { count, Pane, Range, rangeText, Row, Section, Toggle } from "../settings/parts";
import { useWorkspaceRead } from "./useWorkspaceRead";
import { createFollower } from "./proactive-follow";
import { InboxFollowUps, RefreshEpoch, Reminders, XAllowanceRow, useEpochRefresh, useOwnerSection, useReconcile, type Epoch } from "./ProactiveOwner";
import { checkLimitText, checkNowState, checkRefusalFallback, checkRefusalText, dailyLimitBounds, fieldLabel, fieldText, isCheckLimit, localTime, nextDigestTime, parseLimits, parseXAllowance, rebase, resetField, scheduleProblem, usageLine, type Conflict, type Schedule } from "./proactive-owner";
import { useControl, useControlPart } from "../control/useWorkspaceControl";
import "../design/settings.css";
import { standing, standingWord } from "../design/standing.mjs";

type Switch = {id:string; enabled:boolean};
type Preferences = {
  revision:string; paused:boolean; monthlyBudgetDkk:number; monthlyBudgetMaxDkk?:number; backgroundTurnsPerDay:number;
  sources:Switch[]; categories:Switch[]; suggestionScope:string; newsFeeds:string[]; newsFeedItems?:NewsFeedItem[];
  brainInstructions:string;
  // Offered by a server that has them. A missing field means "not offered", never zero or off.
  dailyOutreachLimit?:number; dailyXWatchChecksLimit?:number; dailyLimitBounds?:unknown; repositoryEvents?:boolean; schedule?:Schedule;
};
type Status = {
  paused:boolean; sources?:Source[]; nextSlotAt:string|null; lastRun?:{status?:string}|null;
  budget:{estimatedSpendDkk:number;monthlyLimitDkk:number;state?:string;todayDkk?:number;scoringSpendDkk?:number;dailyAllowanceDkk?:number};
  background?: {
    available?:boolean; enabled?:boolean; paused?:boolean;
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
  suggestionScope:"all",newsFeeds:[],newsFeedItems:[],brainInstructions:"Prioritize timely, actionable updates."
};
const preview=()=>sample;
const previewStatus=()=>({paused:sample.paused,nextSlotAt:null,background:{available:true,enabled:true,paused:false},budget:{estimatedSpendDkk:4.8,monthlyLimitDkk:sample.monthlyBudgetDkk}});
const valid=(s:Preferences)=>!!s?.revision&&Array.isArray(s.sources)&&Array.isArray(s.categories)&&Array.isArray(s.newsFeeds);
// A server that ranks feeds sends newsFeedItems next to newsFeeds. Without a valid list, feeds are plain addresses and no priority is shown.
const rankedFeeds=(s?:Preferences)=>Array.isArray(s?.newsFeedItems)&&s.newsFeedItems.every(i=>i&&typeof i==="object"&&Object.keys(i).sort().join()==="priority,url"&&typeof i.url==="string"&&isSourcePriority(i.priority))?s.newsFeedItems:null;
const validStatus=(s:Status)=>Number.isFinite(s?.budget?.estimatedSpendDkk);
const names:Record<string,string>={todos:"Tasks",todo:"Tasks",clash:"Schedule conflicts",prep:"Preparation",x:"X (watchlist)",factory:"Software Factory"};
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

type ProactiveProps={account:string|null;openNote:(path:string)=>void;editing:(path:string)=>boolean;discuss:(messageId?:string)=>void};
function InboxSection(props:ProactiveProps){
  const [mode,setMode]=usePageState("inboxMode","Notes");
  return <section className="pi-inbox">
    <div className="pi-actions"><h4 className="jv-grow">Inbox</h4>
      <div className="jv-seg" role="group" aria-label="Inbox view" data-control="choice">
        {["Notes","PI suggestions","Follow-ups"].map(name=><button key={name} aria-pressed={mode===name} onClick={()=>setMode(name)}>{name}</button>)}
      </div>
    </div>
    {mode==="Notes"?<InboxNotes {...props}/>:mode==="Follow-ups"?<InboxFollowUps account={props.account}/>:<Suggestions account={props.account} discuss={props.discuss}/>}
  </section>;
}

type Run={id:string;startedAt:string;status:string;findingCount:number;reason?:string};
const demoRuns=()=>({runs:[] as Run[]});
const validRuns=(v:ReturnType<typeof demoRuns>)=>Array.isArray(v?.runs);
const when=(at:string)=>localTime(at)||"—";
const goneNotice="Jarvis is not showing a running check. The panels were refreshed.";
/** What the background brain did last and what it has spent, with the recent checks and Check now. */
function StatusBlock({account,live,stale,adjust,bump,discuss}:{discuss:(messageId?:string)=>void;account:string|null;live:Status|undefined;stale:boolean;adjust?:()=>void;bump:(source?:string)=>void}){
  const page=useWorkspaceRead(account,"proactiveRuns",{},demoRuns,validRuns);
  useEpochRefresh(page.refresh);
  // Why the last check was quiet comes from the brain's own diagnostic. A server without one shows nothing here.
  const brain=useOwnerSection(account,"piBrain",parseBrain);
  useEpochRefresh(brain.refresh);
  const facts=brain.data?.diagnostic?diagnosticFacts(brain.data.diagnostic):[];
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [tab,setTab]=usePageState("piLog","PI activity");
  // A check that was accepted, or is running, is followed until it ends while the window is visible. The panels it changes are read again once, then.
  const [following,setFollowing]=useState(false);
  const runningRun=page.data?.runs.find(r=>r.status==="running");
  const running=!!runningRun;
  // A check being followed counts as running even before the list shows it. A status that failed to refresh is shown as it was read, marked out of date.
  const state=checkNowState(live,running||following);
  const outOfDate=stale&&state.allowed;
  const latest=useRef({bump,refresh:page.refresh});
  latest.current={bump,refresh:page.refresh};
  const follower=useRef<ReturnType<typeof createFollower>|undefined>(undefined);
  follower.current??=createFollower({
    ask:()=>latest.current.refresh(),
    visible:()=>document.visibilityState!=="hidden",
    done:verdict=>{setFollowing(false);setNotice(verdict==="finished"?"Check finished.":goneNotice);latest.current.bump("check");}
  });
  const follow=follower.current;
  useEffect(()=>{
    setFollowing(false);
    const wake=()=>follow.show();
    document.addEventListener("visibilitychange",wake);
    window.addEventListener("focus",wake);
    return ()=>{document.removeEventListener("visibilitychange",wake);window.removeEventListener("focus",wake);follow.stop();};
  },[follow,account]);
  // Every finished read of the check list, whoever asked for it, is evidence for the follower.
  const wasLoading=useRef(page.loading);
  useEffect(()=>{
    const was=wasLoading.current;
    wasLoading.current=page.loading;
    if(!was||page.loading)return;
    if(page.error||!page.data)follow.settled({failed:true});
    else follow.settled({runs:page.data.runs});
  },[page.loading,page.data,page.error,follow]);
  // A check that is already running, started here earlier or from another device, is followed the same way.
  useEffect(()=>{
    if(runningRun&&follow.begin({id:runningRun.id,seen:true,absent:0}))setFollowing(true);
  },[runningRun?.id,following,follow]);
  async function check(){
    if(follow.following()||!state.allowed)return;
    setBusy(true);
    try{
      const started=await window.jarvisWindow!.workspace<any>("runProactive");
      if(started?.refused){
        // The server decided otherwise than the last status said. Say why in plain words and read everything once; the request is not sent again.
        // A check that is already running is picked up from that read like one started on the phone.
        setNotice(checkRefusalText(started.refused));
        bump("check");
        return;
      }
      setNotice("Check requested.");
      const run=started?.run,id=typeof run?.id==="string"?run.id:null;
      // A check that already finished is read at once. One that is still running is followed until it ends.
      if(!(typeof run?.status==="string"&&run.status!=="running")&&follow.begin({id,seen:false,absent:0}))setFollowing(true);
      bump("check");
    }catch(e){
      const message=e instanceof Error?e.message:"Could not start the check.";
      setNotice(isCheckLimit(message)?checkLimitText:/returned HTTP \d+/.test(message)?checkRefusalFallback:message);
      page.refresh();
    }finally{setBusy(false);}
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
      {live?<span className={"jv-status"+(state.tone==="ok"&&!outOfDate?" jv-status--positive":"")}><i className={"jv-dot"+(state.tone==="caution"?" is-caution":state.tone==="neutral"||outOfDate?" is-neutral":"")}/>{outOfDate?"Status may be out of date":state.label}</span>
        :<span className="jv-status jv-status--idle">Status unavailable</span>}
      {state.next&&!outOfDate&&live?.nextSlotAt&&<span className="jv-sub">Next check · {when(live.nextSlotAt)}</span>}
      <span className="jv-grow"/>
      {account&&<button type="button" className="jv-btn jv-btn--sm" disabled={!state.allowed||busy||following} aria-describedby={state.reason?"check-now-reason":undefined} onClick={()=>void check()}><ArrowClockwise/>Check now</button>}
    </div>
    {state.reason&&<p className="jv-sub" id="check-now-reason" role="status">{state.reason}</p>}
    {live&&<dl className="jv-proactive__facts">
      {digest&&digestLabel&&<div><dt>Last digest</dt><dd className="num-sm">{when(digest.at)}</dd><dd>{digestLabel}</dd></div>}
      {outreach&&outreachLabel&&<div><dt>Latest proactive outreach</dt><dd className="num-sm">{when(outreach.at)}</dd><dd>{outreachLabel}</dd></div>}
      {reflection&&<div><dt>{reflection.profileChanged?"About me updated":"Profile reviewed"}</dt><dd className="num-sm">{when(reflection.at)}</dd></div>}
      <div className="jv-proactive__budget"><dt>Estimated this month</dt><dd className="num-sm">{live.budget.estimatedSpendDkk.toFixed(2)} <span className="jv-unit">/ {live.budget.monthlyLimitDkk} DKK</span></dd>
        {live.budget.monthlyLimitDkk>0&&<dd><div className={"jv-kpi__bar"+(spent?" is-"+spent:"")} role="img" aria-label={Math.round(live.budget.estimatedSpendDkk/live.budget.monthlyLimitDkk*100)+"% of the monthly limit"+(spent?", "+standingWord(spent,true):"")}><i style={{"--v":Math.min(100,live.budget.estimatedSpendDkk/live.budget.monthlyLimitDkk*100)} as React.CSSProperties}/></div></dd>}
        {adjust&&<dd><button className="jv-btn jv-btn--sm" onClick={adjust}>Adjust budget</button></dd>}
      </div>
    </dl>}
    {facts.length>0&&<dl className="jv-proactive__facts jv-proactive__why" aria-label="Last check result">
      {facts.map(fact=><div key={fact.label}><dt>{fact.label}</dt>
        <dd className={fact.time?"num-sm":undefined}>{fact.tone?<ToneLine line={{text:fact.value,tone:fact.tone}}/>:fact.value}</dd></div>)}
    </dl>}
    {brain.status==="unavailable"&&<p className="jv-sub" role="status">The last check result could not be read just now. <button type="button" className="jv-btn jv-btn--sm" onClick={brain.refresh}>Retry</button></p>}
    <HomeBriefingStatus account={account}/>
    {live&&<div className="pi-meta">{[
      live.budget.todayDkk!=null&&"Today · "+live.budget.todayDkk.toFixed(2)+" DKK",
      live.budget.dailyAllowanceDkk!=null&&"Daily background allowance · "+live.budget.dailyAllowanceDkk.toFixed(2)+" DKK",
      live.budget.scoringSpendDkk!=null&&"Scoring this month · "+live.budget.scoringSpendDkk.toFixed(2)+" DKK"
    ].filter(Boolean).join("  ·  ")}</div>}
    {(notice||page.error)&&<p className="jv-proactive__note" role="status">{page.error||notice}</p>}
    <div className="jv-seg" role="group" aria-label="Check history" data-control="choice">
      {["PI activity","Outreach","Checks","Sources"].map(name=><button key={name} aria-pressed={tab===name} onClick={()=>setTab(name)}>{name}</button>)}
    </div>
    {tab==="PI activity"?<WakeLog account={account}/>:tab==="Outreach"?<OutreachLog account={account} discuss={discuss}/>:tab==="Sources"?<Sources items={live?.sources}/>:<>
      <div className="jv-proactive__runs">
        {page.data?.runs.map(r=><Row plain key={r.id} label={new Date(r.startedAt).toLocaleString()} help={outreachReason(r.reason)??r.findingCount+" findings"}>
          <span className="jv-status">{r.status==="done"?"Completed":label(r.status)}</span>
        </Row>)}
        {!page.data?.runs.length&&(page.loading?<Loading rows={3}/>:<Row plain label="No checks yet."/>)}
      </div>
      <h4>Reminders</h4>
      <Reminders account={account}/>
    </>}
  </section>;
}

const views = ["Overview","Preferences","Watches","X watchlist"] as const;
export function DesktopProactive(props:ProactiveProps){
  const {account}=props;
  const [view,setView]=useState<typeof views[number]>("Overview");
  const [visited,setVisited]=useState(new Set<string>());
  const [epoch,setEpoch]=useState<Epoch>({n:0,source:""});
  const status=useWorkspaceRead<Status>(account,"proactiveStatus",{},previewStatus,validStatus);
  const layout=usePageLayout("Proactive");
  // One counter re-reads every panel in place. Nothing remounts, so an unsaved setting or note stays where it is.
  const bump=(source="")=>{status.refresh();setEpoch(previous=>({n:previous.n+1,source}));};
  const refresh=()=>bump();
  useReconcile(refresh);
  useControlPart(useControl(), "proactive", [], null);
  return <RefreshEpoch.Provider value={epoch}><div className="jv jv-page jv-proactive-page" onKeyDown={layout.editing?layout.onKeyDown:undefined}>
    <header className="jv-pagehead"><h1>Proactive</h1>
      {!layout.editing&&<div className="jv-seg" role="group" aria-label="Proactive view" data-control="choice">
        {views.map(name=><button type="button" key={name} aria-pressed={view===name} onClick={()=>{setVisited(prev=>new Set(prev).add(name));setView(name);}}>{name}</button>)}
      </div>}
      <span className="jv-grow"/>
      {view==="Overview"&&<>
        {!layout.editing&&<button type="button" className="jv-btn jv-btn--sm" onClick={refresh}><ArrowClockwise/>Refresh</button>}
        <LayoutTools layout={layout}/>
      </>}
    </header>
    {view==="Overview"&&<div className="jv-page__body">
      {status.error&&<p className="jv-setalert" role="alert"><WarningCircle/>{status.error}</p>}
      <PanelGrid layout={layout} className="jv-proactive-page__body">
        <PanelSlot title="Checks" w={6}><div><h4>Checks</h4><StatusBlock discuss={props.discuss} bump={bump} adjust={layout.editing?undefined:()=>{
          setVisited(prev=>new Set(prev).add("Preferences"));setView("Preferences");
        }} account={account} live={status.data} stale={!!status.error&&!!status.data}/></div></PanelSlot>
        <PanelSlot title="Inbox" w={6}><InboxSection {...props}/></PanelSlot>
      </PanelGrid>
    </div>}
    {visited.has("Preferences")&&<div className="jv-proactive-editor" hidden={view!=="Preferences"}><PreferencesForm account={account} onSaved={()=>bump("settings")}/></div>}
    {visited.has("Watches")&&<div className="jv-proactive-editor" hidden={view!=="Watches"}><ProactiveWatches account={account}/></div>}
    {visited.has("X watchlist")&&<div className="jv-proactive-editor" hidden={view!=="X watchlist"}><XWatchlist account={account}/></div>}
  </div></RefreshEpoch.Provider>;
}

type Draft={base?:Preferences;changes:Partial<Preferences>;conflicts:Conflict[]};
const noDraft:Draft={changes:{},conflicts:[]};
const sameTimes=(a:Schedule|undefined,b:Schedule|undefined)=>JSON.stringify([a?.briefingTimes,a?.digestTimes])===JSON.stringify([b?.briefingTimes,b?.digestTimes]);
const stalePrefix="Another device updated these settings.";
const staleMessage=stalePrefix+" Your edits are still here. They are compared with the latest values when those load.";
const refusals:Record<number,string>={
  400:"The server did not accept these settings. Check the values and try again.",
  404:"This Jarvis server cannot save one of these settings yet. Your edits are still here.",
  422:"This Jarvis server does not support one of these settings. Your edits are still here.",
  503:"Settings cannot be saved just now. Your edits are still here. Try again in a moment."
};

/** The settings form for one owner. Changing owner starts from a clean draft: an unsaved setting never crosses accounts. */
export function PreferencesForm(props:{account:string|null;onSaved:()=>void}){
  return <PreferencesEditor key={props.account??""} {...props}/>;
}

function PreferencesEditor({account,onSaved}:{account:string|null;onSaved:()=>void}) {
  const remote=useWorkspaceRead(account,"proactiveSettings",{},preview,valid);
  const limits=useOwnerSection(account,"proactiveLimits",parseLimits);
  const [draft,setDraft]=useState<Draft>(noDraft);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const {base,changes,conflicts}=draft;
  // The form follows the server, except where the owner has unsaved work: that is compared field by field and kept.
  useEpochRefresh(remote.refresh,"settings");
  useEpochRefresh(limits.refresh);
  useEffect(()=>{
    const latest=remote.data;
    if(!latest)return;
    setDraft(previous=>{
      if(!previous.base)return {base:latest,changes:{},conflicts:[]};
      if(latest===previous.base||latest.revision===previous.base.revision&&JSON.stringify(latest)===JSON.stringify(previous.base))return previous;
      if(!Object.keys(previous.changes).length)return {base:latest,changes:{},conflicts:[]};
      const merged=rebase(previous.base,latest,{...previous.base,...previous.changes},previous.conflicts.map(c=>c.id));
      return {base:latest,changes:merged.changes as Partial<Preferences>,conflicts:merged.conflicts};
    });
  },[remote.data]);
  const xLatest=useMemo(()=>parseXAllowance(remote.data),[remote.data]);
  const refresh=()=>{
    setDraft(previous=>({base:previous.base,changes:{},conflicts:[]}));
    setError("");
    remote.refresh();
    onSaved();
  };
  const idle=<span className="jv-sub">Proactive settings are saved together with Save changes.</span>;
  if(!base)return <Pane footer={idle}>
    {remote.error?<div className="jv-empty" role="alert"><WarningCircle className="is-critical"/><strong>Could not load the proactive settings</strong>{remote.error}
      <button type="button" className="jv-btn" onClick={refresh}>Retry</button></div>:<Loading shape="form" rows={6} bare/>}</Pane>;
  const values={...base,...changes};
  const maximum=budgetMax(base.monthlyBudgetMaxDkk);
  const change=(patch:Partial<Preferences>)=>setDraft(previous=>({...previous,changes:{...previous.changes,...patch}}));
  const changed=Object.keys(changes), dirty=changed.length>0;
  const has=(key:keyof Preferences)=>Object.hasOwn(changes,key);
  const offersLimits=Number.isInteger(base.dailyOutreachLimit)&&Number.isInteger(base.dailyXWatchChecksLimit);
  const offersRepositoryEvents=typeof base.repositoryEvents==="boolean";
  const schedule=values.schedule,offersSchedule=!!base.schedule;
  const problem=offersSchedule&&schedule?scheduleProblem(schedule):"";
  const limitProblem=(key:"dailyOutreachLimit"|"dailyXWatchChecksLimit")=>{
    const value=values[key];
    if(value===undefined)return "";
    const {minimum:low,maximum:high}=dailyLimitBounds(base,key);
    return Number.isInteger(value)&&value>=low&&value<=high?"":"Enter a whole number from "+low+" to "+high+".";
  };
  const blocked=conflicts.length>0||!!problem||!!limitProblem("dailyOutreachLimit")||!!limitProblem("dailyXWatchChecksLimit");
  const takeLatest=(id:string)=>setDraft(previous=>{
    if(!previous.base)return previous;
    const next=resetField(previous.base,{...previous.base,...previous.changes},id);
    return {base:previous.base,changes:rebase(previous.base,previous.base,next).changes as Partial<Preferences>,conflicts:previous.conflicts.filter(c=>c.id!==id)};
  });
  const keepMine=(id:string)=>setDraft(previous=>({...previous,conflicts:previous.conflicts.filter(c=>c.id!==id)}));
  async function save(event:FormEvent){
    event.preventDefault();
    if(busy||!base||blocked)return;
    setBusy(true);
    setError("");
    try{
      const patch:Record<string,any>={...changes};
      if(patch.monthlyBudgetDkk!==undefined&&(!Number.isInteger(patch.monthlyBudgetDkk)||patch.monthlyBudgetDkk<0||patch.monthlyBudgetDkk>maximum))
        throw Error("Enter a whole amount from 0 to "+maximum+" DKK.");
      if(patch.newsFeedItems){
        const seen=new Set<string>(),items:NewsFeedItem[]=[];
        for(const item of patch.newsFeedItems){
          const raw=item.url.trim();
          if(!raw)continue;
          if(!URL.canParse(raw)||new URL(raw).protocol!=="https:"||new URL(raw).href.length>300)throw Error("Enter up to ten HTTPS feed addresses.");
          const url=new URL(raw).href;
          if(seen.has(url))throw Error("List each feed address once.");
          seen.add(url);items.push({url,priority:item.priority});
        }
        if(items.length>10)throw Error("Enter up to ten HTTPS feed addresses.");
        patch.newsFeedItems=items;
      }
      if(patch.newsFeeds){
        patch.newsFeeds=patch.newsFeeds.map((x:string)=>x.trim()).filter(Boolean);
        if(patch.newsFeeds.length>10||patch.newsFeeds.some((x:string)=>!URL.canParse(x)||new URL(x).protocol!=="https:"))
          throw Error("Enter up to ten HTTPS feed addresses, one per line.");
      }
      // The server takes the two schedule parts together and no time zone.
      if(patch.schedule)patch.schedule={briefingTimes:patch.schedule.briefingTimes,digestTimes:patch.schedule.digestTimes};
      const api=window.jarvisWindow;
      const result=api?await api.workspace<any>("saveProactive",{...patch,expectedRevision:base.revision}):(sample={...base,...patch,...(patch.newsFeedItems?{newsFeeds:patch.newsFeedItems.map((i:NewsFeedItem)=>i.url)}:{})});
      if(result?.refused){
        const status=Number(result.refused.status);
        // The server sends no current value with a 409, so the answer is to read again and compare field by field.
        if(status===409){setError(staleMessage);remote.refresh();return;}
        setError(refusals[status]??"Could not save.");
        return;
      }
      if(!valid(result)||patch.monthlyBudgetDkk!==undefined&&result.monthlyBudgetDkk!==patch.monthlyBudgetDkk||
        patch.newsFeedItems&&JSON.stringify(rankedFeeds(result))!==JSON.stringify(patch.newsFeedItems)||
        (["dailyOutreachLimit","dailyXWatchChecksLimit","repositoryEvents"] as const).some(key=>patch[key]!==undefined&&result[key]!==patch[key])||
        patch.schedule&&!sameTimes(patch.schedule,result.schedule))throw Error("Refresh to confirm your settings.");
      setDraft({base:result,changes:{},conflicts:[]});
      onSaved();
    }catch(e){
      const message=e instanceof Error?e.message:"Could not save.";
      setError(message.includes("409")?staleMessage:message);
      if(message.includes("409"))remote.refresh();
    }finally{setBusy(false);}
  }
  const scopes=[["all","Personal and work"],["personal","Personal"],["work","Work"]];
  const titles={sources:"Sources",categories:"Notifications"};
  const rankedBase=rankedFeeds(base)!==null;
  const feedItems=values.newsFeedItems??[];
  const feeds=(rankedBase?feedItems.map(i=>i.url):values.newsFeeds).filter(x=>x.trim()).length;
  const setFeeds=(items:NewsFeedItem[])=>change({newsFeedItems:items});
  return <Pane onSubmit={save} footer={<>
    {dirty?<span className="jv-status jv-status--caution"><i className="jv-dot"/>{changed.length} unsaved {changed.length===1?"change":"changes"}</span>
      :<span className="jv-status"><i className="jv-dot"/>No unsaved changes</span>}
    <span className="jv-grow"/>
    <button type="button" className="jv-btn" disabled={busy} onClick={refresh}>{dirty?"Discard and reload":"Refresh"}</button>
    <button type="submit" className="jv-btn jv-btn--primary" disabled={busy||!dirty||!values.brainInstructions.trim()||blocked} title={conflicts.length?"Choose Keep mine or Use latest for each changed setting first.":undefined}><Check/>{busy?"Saving…":"Save changes"}</button>
  </>}>
    {remote.error&&<p className="jv-setalert" role="alert"><WarningCircle/>{remote.error}</p>}
    {error&&<p className="jv-setalert" role="alert"><WarningCircle/>{error}</p>}
    {conflicts.map(c=><section className="jv-conflict" role="alert" key={c.id} aria-label={fieldLabel(c.id,label)+" conflict"}>
      <ArrowClockwise aria-hidden="true"/>
      <span className="jv-grow"><b>{fieldLabel(c.id,label)} changed on another device</b>
        <small>Yours · {fieldText(c.id,c.mine)}</small>
        <small>Latest · {fieldText(c.id,c.latest)}</small></span>
      <button type="button" className="jv-btn jv-btn--sm" onClick={()=>takeLatest(c.id)}>Use latest</button>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" onClick={()=>keepMine(c.id)}>Keep mine</button>
    </section>)}
    <fieldset className="jv-setfields" disabled={busy}>
      <Section title="Schedule and limits">
        <Row label="Pause proactive checks" help="Nothing runs in the background while this is on." dirty={has("paused")}>
          <Toggle checked={values.paused} onChange={e=>change({paused:e.target.checked})}/></Row>
        <Row plain label="Suggestions" dirty={has("suggestionScope")}>
          <span className="jv-seg" role="group" aria-label="Suggestions">{scopes.map(([id,name])=>
            <button type="button" key={id} aria-pressed={values.suggestionScope===id} onClick={()=>change({suggestionScope:id})}>{name}</button>)}</span></Row>
        <Row label="Monthly budget" help={"0 to "+maximum+" DKK per month. Checks stop when it is used."} dirty={has("monthlyBudgetDkk")}>
          <span className="jv-field"><input type="number" aria-label="Monthly budget in DKK" min={0} max={maximum} required value={Number.isFinite(values.monthlyBudgetDkk)?values.monthlyBudgetDkk:""} onChange={e=>change({monthlyBudgetDkk:e.target.valueAsNumber})}/></span>
          <span className="jv-unit2">DKK</span></Row>
        <Row label="Background turns per day" help={rangeText(backgroundTurnAllowance.minimum,backgroundTurnAllowance.maximum)} dirty={has("backgroundTurnsPerDay")}>
          <Range id="background-turn-allowance" min={backgroundTurnAllowance.minimum} max={backgroundTurnAllowance.maximum} step={1}
            value={values.backgroundTurnsPerDay} onChange={event=>change({backgroundTurnsPerDay:event.target.valueAsNumber})}/></Row>
        {offersLimits&&<>
          {(["dailyOutreachLimit","dailyXWatchChecksLimit"] as const).map(key=>{
            const bounds=dailyLimitBounds(base,key),bad=limitProblem(key);
            const name=key==="dailyOutreachLimit"?"Messages Jarvis starts":"X checks";
            const usage=key==="dailyOutreachLimit"?limits.data?.outreach:limits.data?.xWatchChecks;
            return <Row key={key} label={name} dirty={has(key)} help={<>
              Per day, Copenhagen time. 0 turns the stream off for the day. {bounds.minimum} to {bounds.maximum}.
              <span className="jv-sub" role="status"> {limits.status==="ok"?usageLine(usage):limits.status==="loading"?"Reading today's count…":"Today's count is not available."}</span>
              {bad&&<span className="jv-sub" role="alert"> {bad}</span>}</>}>
              <span className="jv-field"><input type="number" aria-label={name+" per day"} min={bounds.minimum} max={bounds.maximum} step={1} required
                value={Number.isFinite(values[key])?values[key]:""} onChange={e=>change({[key]:e.target.valueAsNumber})}/></span>
            </Row>;
          })}
        </>}
        {offersRepositoryEvents&&<Row label="GitHub repository events" help="Let activity in your repositories wake Jarvis. Off by default." dirty={has("repositoryEvents")}>
          <Toggle checked={values.repositoryEvents===true} onChange={e=>change({repositoryEvents:e.target.checked})}/></Row>}
        {offersSchedule&&schedule&&<>
          <Row plain label="Briefing times" dirty={has("schedule")} help={<>Copenhagen time. The morning and evening briefings and each digest run at these times. The morning briefing must be earlier than the evening one.
            {problem&&<span className="jv-sub" role="alert"> {problem}</span>}</>}>
            <span className="jv-field"><input type="time" aria-label="Morning briefing time" required value={schedule.briefingTimes.morning} onChange={e=>change({schedule:{...schedule,briefingTimes:{...schedule.briefingTimes,morning:e.target.value}}})}/></span>
            <span className="jv-field"><input type="time" aria-label="Evening briefing time" required value={schedule.briefingTimes.evening} onChange={e=>change({schedule:{...schedule,briefingTimes:{...schedule.briefingTimes,evening:e.target.value}}})}/></span>
          </Row>
          <Row plain stack label="Digest times" dirty={has("schedule")} count={schedule.digestTimes.length+" / 6"}>
            <span className="jv-feedrows">
              {schedule.digestTimes.map((time,i)=><span className="jv-feedrow" key={i} role="group" aria-label={"Digest "+(i+1)}>
                <span className="jv-field"><input type="time" aria-label={"Digest time "+(i+1)} required value={time} onChange={e=>change({schedule:{...schedule,digestTimes:schedule.digestTimes.map((x,j)=>j===i?e.target.value:x)}})}/></span>
                <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label={"Remove digest time "+(i+1)} disabled={schedule.digestTimes.length<=1}
                  onClick={()=>change({schedule:{...schedule,digestTimes:schedule.digestTimes.filter((_,j)=>j!==i)}})}>Remove</button>
              </span>)}
              <button type="button" className="jv-btn jv-btn--sm" disabled={schedule.digestTimes.length>=6}
                onClick={()=>change({schedule:{...schedule,digestTimes:[...schedule.digestTimes,nextDigestTime(schedule.digestTimes)]}})}>Add digest time</button>
            </span></Row>
        </>}
        {xLatest&&<XAllowanceRow latest={xLatest}/>}
        {!offersLimits&&!offersRepositoryEvents&&!offersSchedule&&!xLatest&&<p className="jv-sub">This Jarvis server does not offer daily limits, briefing times, repository events or the X allowance yet.</p>}
      </Section>
      {(["sources","categories"] as const).map(key=><Section key={key} className="jv-togs"
        title={<>{titles[key]} · {values[key].filter(x=>x.enabled).length} of {values[key].length} on{has(key)&&<i className="jv-setdot" aria-label="Changed"/>}</>}>
        {values[key].map(item=><label key={item.id}>
          <Toggle checked={item.enabled} onChange={()=>change({[key]:values[key].map(x=>x.id===item.id?{...x,enabled:!x.enabled}:x)})}/>{label(item.id)}
        </label>)}
      </Section>)}
      <Section title="Feeds and instructions">
        {rankedBase?<Row stack plain label="News feeds" help={"HTTPS addresses, at most 10. "+priorityHelp} dirty={has("newsFeedItems")} count={feeds+" / 10 feeds"}>
          <span className="jv-feedrows">
            {feedItems.map((item,i)=><span className="jv-feedrow" key={i} role="group" aria-label={"News feed "+(i+1)}>
              <span className="jv-field jv-mono"><input aria-label={"News feed "+(i+1)+" address"} placeholder="https://example.com/feed.xml" value={item.url} onChange={e=>setFeeds(feedItems.map((x,j)=>j===i?{...x,url:e.target.value}:x))}/></span>
              <PrioritySelect label={"Priority for news feed "+(i+1)} value={item.priority} onChange={priority=>setFeeds(feedItems.map((x,j)=>j===i?{...x,priority}:x))}/>
              <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label={"Remove news feed "+(i+1)} onClick={()=>setFeeds(feedItems.filter((_,j)=>j!==i))}>Remove</button>
            </span>)}
            {!feedItems.length&&<span className="jv-sub">No news feeds yet.</span>}
            <button type="button" className="jv-btn jv-btn--sm" disabled={feedItems.length>=10} onClick={()=>setFeeds([...feedItems,{url:"",priority:"normal"}])}>Add feed</button>
          </span></Row>
        :<Row stack label="News feeds" help="One HTTPS address per line, at most 10. This Jarvis server does not support feed priorities yet." dirty={has("newsFeeds")} count={feeds+" / 10 feeds"}>
          <textarea className="jv-textbox jv-mono" rows={3} placeholder="One HTTPS address per line" value={values.newsFeeds.join("\n")} onChange={e=>change({newsFeeds:e.target.value.split("\n")})}/></Row>}
        <Row stack label="Brain instructions" help="What the background brain looks for. Cannot be empty." dirty={has("brainInstructions")} count={count(values.brainInstructions.length,16000)}>
          <textarea className="jv-textbox" aria-label="Brain instructions" rows={8} maxLength={16000} value={values.brainInstructions} onChange={e=>change({brainInstructions:e.target.value})}/></Row>
      </Section>
    </fieldset>

  </Pane>;
}
