import { usePageState, usePageTopic } from "../design/PageMemory";
import { Loading } from "../design/Loading";
import { useSyncExternalStore, useEffect, useState, type FormEvent } from "react";
import { ArrowClockwise, ArrowUpRight, ArrowsClockwise, Check, MagnifyingGlass, WarningCircle } from "@phosphor-icons/react";
import { useWorkspaceRead } from "./useWorkspaceRead";
import type { AppearanceController } from "./useAppearance";
import { fieldsFor, getPath, optionsFor, settingsPatch, type Field, type ObjectTree, type Scalar, type SettingsReport } from "./settings-fields";
import { AccountAccess, HealthUploads, SignOut } from "./AccountAccess";
import { ModelDeployments } from "./ModelDeployments";
import {ChartGoals} from "./ChartGoals";
import { WindowsSettings } from "./WindowsSettings";
import { SavedKnowledge } from "./SavedKnowledge";
import { ProactiveSettings } from "./ProactiveSettings";
import { HealthTargets } from "./HealthTargets";
import { categories, help, layout, monospace, sections, sliders, units } from "../settings/categories";
import { count, Pane, PaneHead, Range, rangeText, Row, Section, Toggle } from "../settings/parts";
import "../design/settings.css";

const demo:SettingsReport={
  settings:{identity:{description:""},aboutMe:{text:""},personality:{responseStyle:"concise",modeInstructions:{present:"",away:"",on_the_move:""}},homeBrief:{instruction:"",maxVisibleLines:3},presentation:{showWork:true},voice:{minimizeWindowsOnVoiceStart:false},research:{depth:"standard",maxSources:6,timeoutSeconds:90},memory:{automaticCapture:true,searchTopK:6,similarityThreshold:0.7,graphTextSimilarityThreshold:0.8},decisions:{provider:"jev"},global:{maxParallelTasks:1,maxCheckAttempts:3,screenShareDailyFrameCap:300,visionDailyBudgetUsd:1,conversationSummaryDailyLimit:24},newProjects:{owner:"",defaultBranch:"main",visibility:"private",templatesRepository:"",defaultAgent:"codex",policy:"deliver_pr",maxParallelTasks:1}},
  options:{personalityResponseStyles:["concise","balanced","detailed"],researchDepths:["quick","standard","deep"],decisionProviders:["jev","microsoft"],projectVisibilities:["private","public"],projectAgents:["codex","copilot"],projectPolicies:["deliver_pr","complete_without_deployment"]},credentials:[]
};
let preview=structuredClone(demo);
const previewReport=()=>preview;
export const previewVoiceMinimises=()=>getPath(preview.settings,"voice.minimizeWindowsOnVoiceStart")===true;
const valid=(s:SettingsReport)=>!!s?.settings && !!s.options && Array.isArray(s.credentials);
type ProfileHistoryEntry={field:"soul"|"about_me";revision:number;content:string;changedBy:string;sourceMessageIds:string[];changedAt:string};
const validProfileHistory=(value:{entries?:unknown}):value is {entries:ProfileHistoryEntry[]}=>Array.isArray(value?.entries)&&value.entries.every(item=>!!item&&typeof item==="object"&&((item as ProfileHistoryEntry).field==="soul"||(item as ProfileHistoryEntry).field==="about_me")&&Number.isInteger((item as ProfileHistoryEntry).revision)&&typeof (item as ProfileHistoryEntry).content==="string"&&typeof (item as ProfileHistoryEntry).changedBy==="string"&&Array.isArray((item as ProfileHistoryEntry).sourceMessageIds)&&(item as ProfileHistoryEntry).sourceMessageIds.every(id=>typeof id==="string")&&typeof (item as ProfileHistoryEntry).changedAt==="string");
const emptyProfileHistory=()=>({entries:[] as ProfileHistoryEntry[]});
const optionLabel=(value:string)=>value.replaceAll("_"," ");
const sentence=(value:string)=>{const text=optionLabel(value).replaceAll("-"," ");return text.charAt(0).toUpperCase()+text.slice(1);};
// Choices that are plain words get a capital; model and provider names are shown as they are.
const worded=/^(personality\.responseStyle|research\.depth|newProjects\.(visibility|defaultAgent|policy)|(jarvis|codex)\.reasoning|roles\.[\w-]+\.reasoningEffort)$/;
const clock=(at:number|string)=>new Date(at).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
// A draft store that is not there (a category drawn on its own) counts as holding nothing.
const noEdits={};
const noDraft={subscribe:()=>()=>{},get:()=>noEdits};
function LocationStatus({settings}:{settings:ObjectTree}){
  const city=getPath(settings,"location.city"),permission=getPath(settings,"location.permission");
  const at=getPath(settings,"location.observedAt");
  return <Pane footer={<span className="jv-sub">Nothing to save on this page.</span>}>
    <Section title="iPhone location" note="Manage location access on your iPhone. Windows does not update this reading." className="insight-card">
      <Row plain label="Permission">{sentence(String(permission??"unknown"))}</Row>
      <Row plain label="Last shared city">{typeof city==="string"&&city||"Unavailable"}</Row>
      {typeof at==="string"&&Number.isFinite(Date.parse(at))&&<Row plain label="Observed">{new Date(at).toLocaleString()}</Row>}
    </Section>
  </Pane>;
}
function merged(tree:ObjectTree,changes:ObjectTree):ObjectTree {
  const result={...tree};
  for(const [key,value] of Object.entries(changes))result[key]=value && typeof value==="object" && !Array.isArray(value)?merged((result[key]??{}) as ObjectTree,value):value;
  return result;
}
function ProfileHistory({entries,error,busy,onRetry,onRestore}:{
  entries:ProfileHistoryEntry[];
  error:string|null;
  busy:boolean;
  onRetry:()=>void;
  onRestore:(entry:ProfileHistoryEntry)=>void;
}){
  const newest={soul:0,about_me:0};
  for(const entry of entries)newest[entry.field]=Math.max(newest[entry.field],entry.revision);
  const recent=[...entries].sort((a,b)=>Date.parse(b.changedAt)-Date.parse(a.changedAt)).slice(0,20);
  return <Section title={<span id="profile-history-title">History and undo</span>} className="profile-history"
    note="The latest 20 changes to Jarvis Soul and About me. Restore is off while you have unsaved changes.">
    {error?<Row plain label="History could not be loaded" help={<span role="status">{error}</span>}><button type="button" className="jv-btn jv-btn--sm" onClick={onRetry}>Retry</button></Row>
      :recent.length?recent.map(entry=><Row plain key={entry.field+entry.revision}
        label={new Date(entry.changedAt).toLocaleString()+" · "+(entry.field==="soul"?"Jarvis Soul":"About me")}
        help={"Revision "+entry.revision+" · changed by "+entry.changedBy.replace("_"," ")+(entry.sourceMessageIds.length?" · source messages "+entry.sourceMessageIds.join(", "):"")}>
        {entry.revision===newest[entry.field]?<span className="jv-status"><i className="jv-dot"/>Current</span>
          :<button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>onRestore(entry)}>Restore</button>}
      </Row>):<Row plain label="No changes yet" help="Changes to Soul and About me will appear here."/>}
  </Section>;
}

export function DesktopSettings({controller,openAppearance}:{controller:AppearanceController;openAppearance:()=>void}) {
  const account=controller.account?.name??null;
  const remote=useWorkspaceRead(account,"settings",{},previewReport,valid);
  const history=useWorkspaceRead(account,"profileHistory",{},emptyProfileHistory,validProfileHistory);
  const [targetRefresh,setTargetRefresh]=useState(0);
  const [group,setGroup]=usePageState("group","Instructions"),[query,setQuery]=usePageState("query","");
  usePageTopic(group);
  useEffect(()=>{
    const open=(event:Event)=>{
      setQuery("");
      setGroup((event as CustomEvent<string>).detail);
    };
    window.addEventListener("jarvis-settings-category",open);
    return ()=>window.removeEventListener("jarvis-settings-category",open);
  },[]);
  const draft=controller.drafts.settings;
  const edits=useSyncExternalStore(draft.subscribe,draft.get), setEdits=draft.set;
  const training=useSyncExternalStore((controller.drafts.training??noDraft).subscribe,(controller.drafts.training??noDraft).get);
  const nutrition=useSyncExternalStore((controller.drafts.nutrition??noDraft).subscribe,(controller.drafts.nutrition??noDraft).get);
  const look=useSyncExternalStore((controller.drafts.appearance??noDraft).subscribe,(controller.drafts.appearance??noDraft).get);
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);

  const [receipt,setReceipt]=useState<SettingsReport|null>(null);
  const source=receipt??remote.data;
  const [readAt,setReadAt]=useState(0);
  useEffect(()=>{if(source)setReadAt(Date.now());},[source]);
  useEffect(()=>{window.dispatchEvent(new Event("jarvis-settings-visible"));},[group,query,!!source]);
  if(window.jarvisWindow&&!account)return <AccountAccess controller={controller} title="Settings"/>;
  if(!source)return <div className="jv jv-page jv-settings-page"><header className="jv-pagehead"><h1>Settings</h1></header>
    {remote.error?<div className="jv-empty" role="alert"><WarningCircle className="is-critical"/><strong>Could not load settings</strong>{remote.error}
      <button type="button" className="jv-btn" onClick={remote.refresh}>Retry</button></div>:<div className="jv-setwait"><Loading shape="form" rows={7}/></div>}</div>;
  const report=source, groups=fieldsFor(report), search=query.trim().toLocaleLowerCase();
  const allFields=Object.values(groups).flat();
  const health=["Training targets","Nutrition targets"], extras=["Windows","Model deployments","Saved memories","Routines","Proactive",...health,"Chart goals","Location","Account","Appearance"];
  const matches=(f:Field)=>f.label.toLowerCase().includes(search);
  const shown=(name:string)=>(!!groups[name]||extras.includes(name))&&(name.toLowerCase().includes(search)||!!groups[name]?.some(matches));
  const menu=layout.map(part=>({...part,items:part.items.filter(shown)})).filter(part=>part.items.length);
  const nav=menu.flatMap(part=>part.items);
  const visible=search?nav.includes(group)?group:nav[0]:group;
  const visibleFields=(groups[visible]??[]).filter(f=>getPath(report.settings,f.path)!==undefined && (!search||visible.toLowerCase().includes(search)||matches(f)));
  async function renew(){
    setBusy(true);setError("");
    try{
      await window.jarvisWindow?.workspace("renewCodex");
      setReceipt(null);remote.refresh();
    }catch(e){setError(e instanceof Error?e.message:"Renewal failed.");}
    finally{setBusy(false);}
  }
  const baseline=controller.settingsBaseline;
  function clashes(source:SettingsReport,values:Record<string,Scalar>){
    return Object.keys(values).filter(path=>{
      const remote=getPath(source.settings,path);
      return remote===undefined||remote!==baseline[path]&&String(remote)!==String(values[path]);
    });
  }
  const conflicts=clashes(report,edits);
  const dirty=Object.keys(edits).length;
  const labelOf=(path:string)=>allFields.find(field=>field.path===path)?.label??path;
  const waiting=(name:string)=>groups[name]?groups[name].filter(f=>Object.hasOwn(edits,f.path)).length
    :Object.keys(name===health[0]?training:name===health[1]?nutrition:name==="Appearance"?look:noEdits).length;
  function edit(field:Field,value:Scalar) {
    setError("");
    setEdits(current=>{
      const next={...current,[field.path]:value};
      const root=field.path==="jarvis.model"?"jarvis":field.path.startsWith("roles.") && field.path.endsWith(".model")?field.path.slice(0,-6):null;
      if(root){const dep=allFields.find(f=>f.path===root+(root==="jarvis"?".reasoning":".reasoningEffort"));if(dep){const choices=optionsFor(dep,report,next);if(choices.length && !choices.includes(String(next[dep.path]??getPath(report.settings,dep.path))))next[dep.path]=choices[0];}}
      for(const path of Object.keys(next)){
        const shared=getPath(report.settings,path);
        if(!Object.hasOwn(current,path))baseline[path]=shared;
        if(next[path]===shared)delete next[path];
      }
      return next;
    });
  }
  async function save(e:FormEvent) {
    e.preventDefault();if(!dirty||busy)return;
    const cooked={...edits};
    for(const f of allFields)if(f.kind==="number"&&Object.hasOwn(cooked,f.path)){
      const n=Number(cooked[f.path]);if(cooked[f.path]===""||!Number.isFinite(n)||(f.step??1)===1&&!Number.isInteger(n)||f.min!==undefined&&n<f.min||f.max!==undefined&&n>f.max){setError("Check "+f.label.toLowerCase()+".");return;}cooked[f.path]=n;
    }
    setBusy(true);setError("");
    try{
      const api=window.jarvisWindow;
      if(api){
        const latest=await api.workspace<SettingsReport>("settings",{});
        if(!valid(latest))throw Error("Could not check current settings. Your changes are still here.");
        setReceipt(latest);
        if(draft.get()!==edits||clashes(latest,cooked).length)return;
        for(const path of Object.keys(cooked)){
          if(getPath(latest.settings,path)===cooked[path])delete cooked[path];
        }
        if(!Object.keys(cooked).length){draft.saved(edits);return;}
      }
      const patch=settingsPatch(cooked);
      const saved=api?await api.workspace<SettingsReport>("saveSettings",patch):(preview={...report,settings:merged(report.settings,patch)});
      if(!valid(saved))throw new Error("Refresh to confirm your saved settings.");
      setReceipt(saved);
      if(Object.entries(cooked).some(([path,value])=>getPath(saved.settings,path)!==value))
        throw Error("Some settings did not match the save receipt. Review the shared values.");
      draft.saved(edits);
    }catch(e){setError(e instanceof Error?e.message:"Could not save your settings.");}finally{setBusy(false);}
  }
  async function restoreProfile(entry:ProfileHistoryEntry){
    if(!window.jarvisWindow||busy||dirty)return;
    setBusy(true);setError("");
    try{
      const patch=entry.field==="soul"?{identity:{description:entry.content}}:{aboutMe:{text:entry.content}};
      const saved=await window.jarvisWindow.workspace<SettingsReport>("saveSettings",patch);
      if(!valid(saved))throw Error("Refresh to confirm the restored profile.");
      setReceipt(saved);remote.refresh();history.refresh();
    }catch(e){setError(e instanceof Error?e.message:"Could not restore that profile revision.");}
    finally{setBusy(false);}
  }
  const valueOf=(f:Field)=>edits[f.path]??getPath(report.settings,f.path) as Scalar;
  function picker(f:Field){
    const value=valueOf(f), options=optionsFor(f,report,edits);
    return <select className="jv-select" value={String(value??"")} onChange={e=>edit(f,e.target.value)}>
      {[...new Set([String(value??""),...options])].map(v=><option key={v} value={v}>{(worded.test(f.path)?sentence(v):optionLabel(v))||"Default"}</option>)}</select>;
  }
  function fieldControl(f:Field){
    const value=valueOf(f), changed=Object.hasOwn(edits,f.path), range=f.kind==="number"?rangeText(f.min,f.max):undefined;
    const hint=[help[f.path],range].filter(Boolean).join(" ")||undefined;
    if(f.kind==="choice")return <Row key={f.path} label={f.label} help={hint} dirty={changed}>{picker(f)}</Row>;
    if(f.kind==="toggle")return <Row key={f.path} label={f.label} help={hint} dirty={changed}><Toggle checked={!!value} onChange={e=>edit(f,e.target.checked)}/></Row>;
    if(f.kind==="long")return <Row key={f.path} stack label={f.label} help={hint} dirty={changed} count={f.limit?count(String(value??"").length,f.limit):undefined}>
      <textarea className="jv-textbox" rows={3} maxLength={f.limit} value={String(value??"")} onChange={e=>edit(f,e.target.value)}/></Row>;
    if(f.kind==="number"&&sliders.has(f.path)&&f.min!==undefined&&f.max!==undefined)return <Row key={f.path} label={f.label} help={hint} dirty={changed}>
      <Range min={f.min} max={f.max} step={f.step} value={Number(value??f.min)} onChange={e=>edit(f,e.target.value)}/></Row>;
    return <Row key={f.path} label={f.label} help={hint} dirty={changed}>
      <span className={"jv-field"+(f.kind==="text"?" is-text":"")+(monospace.has(f.path)?" jv-mono":"")}>
        <input type={f.kind==="number"?"number":"text"} required={f.kind==="number"} step={f.step} min={f.min} max={f.max} maxLength={f.limit} value={String(value??"")} onChange={e=>edit(f,e.target.value)}/></span>
      {units[f.path]&&<span className="jv-unit2">{units[f.path]}</span>}</Row>;
  }
  // Role models: one row per role, the model and its reasoning side by side.
  function roleRows(){
    const roles=[...new Set(visibleFields.map(f=>f.path.split(".")[1]))];
    return <Section>{roles.map(role=>{
      const [model,reasoning]=["model","reasoningEffort"].map(key=>visibleFields.find(f=>f.path==="roles."+role+"."+key));
      const none=reasoning&&!optionsFor(reasoning,report,edits).length&&!valueOf(reasoning);
      return <Row plain key={role} label={sentence(role)} dirty={[model,reasoning].some(f=>f&&Object.hasOwn(edits,f.path))}>
        {[model,none?undefined:reasoning].map(f=>f&&<label className="jv-setpick" key={f.path}><span className="jv-sr">{f.label}</span>{picker(f)}</label>)}
        {none&&<span className="jv-unit2">No reasoning setting</span>}
      </Row>;
    })}</Section>;
  }
  function fieldLists(){
    if(visible==="Role models")return roleRows();
    const parts=sections[visible]??[], placed=new Set(parts.flatMap(part=>part.paths));
    const rest=visibleFields.filter(f=>!placed.has(f.path));
    return [...parts.map(part=>({title:part.title,fields:part.paths.flatMap(path=>visibleFields.filter(f=>f.path===path))})),{title:undefined,fields:rest}]
      .filter(part=>part.fields.length).map((part,i)=><Section key={part.title??i} title={part.title}>{part.fields.map(fieldControl)}</Section>);
  }
  const saveBar=<>
    {dirty?<span className="jv-status jv-status--caution"><i className="jv-dot"/>{dirty} unsaved {dirty===1?"change":"changes"}</span>
      :<span className="jv-status"><i className="jv-dot"/>No unsaved changes</span>}
    {!!dirty&&<span className="jv-sub jv-trunc">{Object.keys(edits).map(labelOf).join(" · ")}{conflicts.length?" · resolve the conflict first":""}</span>}
    <span className="jv-grow"/>
    <button type="button" className="jv-btn" disabled={busy||!dirty} onClick={()=>setEdits({})}>Discard</button>
    <button type="submit" className="jv-btn jv-btn--primary" disabled={busy||!dirty||!!conflicts.length}><Check/>{busy?"Saving…":"Save changes"}</button>
  </>;
  const nothing=<span className="jv-sub">Nothing to save on this page.</span>;
  function category(){
    if(!visible)return <div className="jv-empty" role="status"><MagnifyingGlass/><strong>No matching settings</strong>Try another word.</div>;
    if(visible==="Location")return <LocationStatus settings={report.settings}/>;
    if(visible==="Chart goals")return <Pane footer={<span className="jv-sub">Saved on this PC when you leave a field or press Enter. Escape puts the old value back.</span>}><ChartGoals/></Pane>;
    if(visible==="Windows")return <WindowsSettings/>;
    if(visible==="Model deployments")return <ModelDeployments account={account}/>;
    if(visible==="Saved memories"||visible==="Routines")return <SavedKnowledge key={account+visible} account={account} isRoutine={visible==="Routines"}/>;
    if(visible==="Proactive")return <ProactiveSettings key={account} account={account}/>;
    if(visible==="Appearance")return <Pane footer={<span className="jv-sub">Appearance saves on its own page.</span>}>
      <Section><Row plain label="Appearance" help="Theme, colours, card glow, gradient, glass, frost and the background."><button type="button" className="jv-btn" onClick={openAppearance}>Open Appearance<ArrowUpRight/></button></Row></Section></Pane>;
    if(health.includes(visible))return <HealthTargets key={account+visible+targetRefresh} draft={controller.drafts[visible===health[0]?"training":"nutrition"]} account={account} training={visible===health[0]}/>;
    if(visible==="Account")return <Pane footer={nothing}>
      <Section><Row plain label={account??"Preview account"} help={account?"Signed in on this PC.":"Sample data. Sign in from the Windows app."}/></Section>
      <Section title="Connections">
        {report.credentials.map(c=><Row plain key={c.name} label={sentence(c.name)} help={c.expiresAt?"Expires "+new Date(c.expiresAt).toLocaleString():undefined}>
          <span className="jv-status">{sentence(c.status)}</span>
          {account&&c.name==="codex-login"&&<button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>void renew()}>Renew</button>}</Row>)}
        {account&&<HealthUploads account={account}/>}
        {!account&&!report.credentials.length&&<Row plain label="No connections" help="Connections appear here when you are signed in."/>}
      </Section>
      {account&&<SignOut controller={controller}/>}
    </Pane>;
    // The save bar is always in view; the class marks it only while there is something to save.
    return <Pane onSubmit={save} footer={<div className={"jv-settings__bar"+(dirty?" settings-save":"")}>{saveBar}</div>}>
      {conflicts.map(path=>{
        const value=getPath(report.settings,path), label=labelOf(path);
        function resolve(shared:boolean){
          baseline[path]=value;
          setEdits(current=>{const next={...current};if(shared)delete next[path];return next;});
          setError("");
        }
        return <section key={path} className="jv-conflict settings-conflict" aria-label={label+" conflict"}>
          <ArrowsClockwise/>
          <span className="jv-grow"><b>{label} changed elsewhere</b>
            <small>Shared · {value===undefined?"Unavailable":String(value)}</small>
            <small>Yours · {String(edits[path])}</small></span>
          <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>resolve(true)}>Use shared</button>
          {value!==undefined&&<button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={busy} onClick={()=>resolve(false)}>Keep mine</button>}
        </section>;
      })}
      <fieldset className="jv-setfields settings-fields" disabled={busy}>{fieldLists()}</fieldset>
      {visible==="Instructions"&&<ProfileHistory entries={history.data?.entries??[]} error={history.error??null}
        busy={busy||!!dirty} onRetry={history.refresh} onRestore={entry=>void restoreProfile(entry)}/>}
    </Pane>;
  }
  const ownRefresh=["Windows","Model deployments","Proactive","Saved memories","Routines"].includes(visible);
  return <div className="jv jv-page jv-settings-page">
    <header className="jv-pagehead"><h1>Settings</h1>
      {!window.jarvisWindow?<span className="jv-fresh is-stale">Sample data</span>
        :remote.error?<span className="jv-fresh is-failed">Not refreshed</span>
        :!!readAt&&<span className="jv-fresh">Synced {clock(readAt)}</span>}
      <span className="jv-grow"/>
      {!!visible&&!ownRefresh&&<button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh settings" title="Refresh settings" disabled={busy||(!health.includes(visible)&&!!dirty)}
        onClick={()=>{if(health.includes(visible)){setTargetRefresh(n=>n+1);return;}setReceipt(null);remote.refresh();}}><ArrowClockwise/></button>}
    </header>
    <div className="jv-settings">
      <aside className="jv-settings__nav">
        <label className="jv-field"><MagnifyingGlass/><input aria-label="Find a setting" placeholder="Find a setting" type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <nav aria-label="Settings categories">{menu.map(part=><div key={part.group} role="group" aria-label={part.group}>
          <div className="jv-menu-head" aria-hidden="true">{part.group}</div>
          {part.items.map(name=>{
            const Icon=categories[name]?.icon, changes=waiting(name);
            return <button type="button" className={"jv-menu-row"+(visible===name?" is-active":"")} key={name} aria-current={visible===name?"page":undefined}
              data-count={changes||undefined} title={changes?changes+" unsaved "+(changes===1?"change":"changes"):undefined}
              onClick={()=>name==="Appearance"?openAppearance():setGroup(name)}>{Icon&&<Icon/>}<span className="jv-grow">{name}</span></button>;
          })}</div>)}
          {!nav.length&&<p className="jv-sub">No matching settings</p>}
        </nav>
      </aside>
      <div key={visible} className="jv-settings__pane settings-content" data-settings-category={visible??""} data-filtered={search?"yes":undefined}>
        {(remote.error||error)&&<p className="jv-setalert" role="alert"><WarningCircle/>{error||remote.error}</p>}
        <PaneHead.Provider value={visible?{title:visible,stored:categories[visible]?.stored,text:categories[visible]?.text??""}:null}>{category()}</PaneHead.Provider>
      </div>
    </div>
  </div>;
}
