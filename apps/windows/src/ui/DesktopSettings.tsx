import { useSyncExternalStore, useEffect, useState, type FormEvent } from "react";
import { ArrowClockwise, ArrowUpRight, MagnifyingGlass } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "./Controls";
import { useWorkspaceRead } from "./useWorkspaceRead";
import type { AppearanceController } from "./useAppearance";
import { fieldsFor, getPath, optionsFor, settingsPatch, type Field, type ObjectTree, type Scalar, type SettingsReport } from "./settings-fields";
import { AccountAccess, DeviceAccess } from "./AccountAccess";
import { ModelDeployments } from "./ModelDeployments";
import { WindowsSettings } from "./WindowsSettings";
import { SavedKnowledge } from "./SavedKnowledge";
import { ProactiveSettings } from "./ProactiveSettings";
import { HealthTargets } from "./HealthTargets";
import "./desktop-settings.css";

const demo:SettingsReport={
  settings:{identity:{description:"Jarvis is a personal assistant for everyday work."},personality:{tone:"direct",responseStyle:"concise",customInstructions:"",modeInstructions:{present:"",away:"",on_the_move:""}},homeBrief:{instruction:"",maxVisibleLines:3},presentation:{showWork:true},voice:{minimizeWindowsOnVoiceStart:false},research:{depth:"standard",maxSources:6,timeoutSeconds:90},memory:{automaticCapture:true,searchTopK:6,similarityThreshold:0.7,graphTextSimilarityThreshold:0.8},decisions:{provider:"jev"},global:{maxParallelTasks:1,maxCheckAttempts:3,screenShareDailyFrameCap:300,visionDailyBudgetUsd:1,conversationSummaryDailyLimit:24},newProjects:{owner:"",defaultBranch:"main",visibility:"private",templatesRepository:"",defaultAgent:"codex",policy:"deliver_pr",maxParallelTasks:1}},
  options:{personalityTones:["british_butler","warm","direct","playful"],personalityResponseStyles:["concise","balanced","detailed"],researchDepths:["quick","standard","deep"],decisionProviders:["jev","microsoft"],projectVisibilities:["private","public"],projectAgents:["codex","copilot"],projectPolicies:["deliver_pr","complete_without_deployment"]},credentials:[]
};
let preview=structuredClone(demo);
const previewReport=()=>preview;
export const previewVoiceMinimises=()=>getPath(preview.settings,"voice.minimizeWindowsOnVoiceStart")===true;
const valid=(s:SettingsReport)=>!!s?.settings && !!s.options && Array.isArray(s.credentials);
const optionLabel=(value:string)=>value.replaceAll("_"," ");
function merged(tree:ObjectTree,changes:ObjectTree):ObjectTree {
  const result={...tree};
  for(const [key,value] of Object.entries(changes))result[key]=value && typeof value==="object" && !Array.isArray(value)?merged((result[key]??{}) as ObjectTree,value):value;
  return result;
}
export function DesktopSettings({controller,openAppearance}:{controller:AppearanceController;openAppearance:()=>void}) {
  const account=controller.account?.name??null;
  const remote=useWorkspaceRead(account,"settings",{},previewReport,valid);
  const [group,setGroup]=useState("Instructions"),[query,setQuery]=useState("");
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
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);

  const [receipt,setReceipt]=useState<SettingsReport|null>(null);
  const source=receipt??remote.data;
  useEffect(()=>{window.dispatchEvent(new Event("jarvis-settings-visible"));},[group,query,!!source]);
  if(window.jarvisWindow&&!account)return <AccountAccess controller={controller}/>;
  if(!source)return <div role="status">{remote.error??"Loading settings…"}{remote.error&&<Button onClick={remote.refresh}>Retry</Button>}</div>;
  const report=source, groups=fieldsFor(report), search=query.trim().toLocaleLowerCase();
  const health=["Training targets","Nutrition targets"], extras=["Windows","Model deployments","Saved memories","Routines","Proactive",...health,"Account","Appearance"];
  const matches=(f:Field)=>f.label.toLowerCase().includes(search);
  const nav=[...Object.keys(groups),...extras].filter(name=>name.toLowerCase().includes(search)||groups[name]?.some(matches));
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
  const dirty=Object.keys(edits).length;
  function edit(field:Field,value:Scalar) {
    setError("");
    setEdits(current=>{
      const next={...current,[field.path]:value};
      const root=field.path==="jarvis.model"?"jarvis":field.path.startsWith("roles.") && field.path.endsWith(".model")?field.path.slice(0,-6):null;
      if(root){const dep=(Object.values(groups).flat()).find(f=>f.path===root+(root==="jarvis"?".reasoning":".reasoningEffort"));if(dep){const choices=optionsFor(dep,report,next);if(choices.length && !choices.includes(String(next[dep.path]??getPath(report.settings,dep.path))))next[dep.path]=choices[0];}}
      for(const path of Object.keys(next))if(next[path]===getPath(report.settings,path))delete next[path];
      return next;
    });
  }
  async function save(e:FormEvent) {
    e.preventDefault();if(!dirty||busy)return;
    const cooked={...edits};
    for(const f of Object.values(groups).flat())if(f.kind==="number"&&Object.hasOwn(cooked,f.path)){
      const n=Number(cooked[f.path]);if(cooked[f.path]===""||!Number.isFinite(n)||(f.step??1)===1&&!Number.isInteger(n)||f.min!==undefined&&n<f.min||f.max!==undefined&&n>f.max){setError("Check "+f.label.toLowerCase()+".");return;}cooked[f.path]=n;
    }
    setBusy(true);setError("");
    try{
      const patch=settingsPatch(cooked),api=window.jarvisWindow;
      const saved=api?await api.workspace<SettingsReport>("saveSettings",patch):(preview={...report,settings:merged(report.settings,patch)});
      if(!valid(saved))throw new Error("Refresh to confirm your saved settings.");
      setReceipt(saved);draft.saved(edits);
    }catch(e){setError(e instanceof Error?e.message:"Could not save your settings.");}finally{setBusy(false);}
  }
  function fieldControl(f:Field){
    const value=edits[f.path]??getPath(report.settings,f.path) as Scalar;
    if(f.kind==="choice"){
      const options=optionsFor(f,report,edits);
      return <SelectField key={f.path} label={f.label} value={String(value??"")} onChange={v=>edit(f,v)}>{[...new Set([String(value??""),...options])].map(v=><option key={v} value={v}>{optionLabel(v)||"Default"}</option>)}</SelectField>;
    }
    if(f.kind==="toggle")return <label className="settings-toggle" key={f.path}><span>{f.label}</span><input type="checkbox" checked={!!value} onChange={e=>edit(f,e.target.checked)}/></label>;
    return <label key={f.path}><span>{f.label}</span>{f.kind==="long"?<textarea className="ui-field" rows={3} maxLength={f.limit} value={String(value??"")} onChange={e=>edit(f,e.target.value)}/>:<input className="ui-field" type={f.kind==="number"?"number":"text"} required={f.kind==="number"} step={f.step} min={f.min} max={f.max} maxLength={f.limit} value={String(value??"")} onChange={e=>edit(f,e.target.value)}/>}</label>;
  }
  return <div className="settings-layout"><aside><label className="overview-search"><MagnifyingGlass size={16}/><input aria-label="Find a setting" placeholder="Find a setting" type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    <nav aria-label="Settings categories">{nav.map(name=><Button variant="quiet" key={name} aria-current={visible===name?"page":undefined} onClick={()=>name==="Appearance"?openAppearance():setGroup(name)}>{name}</Button>)}</nav></aside>
    <div key={visible} className="settings-content" data-settings-category={visible??""} data-filtered={search?"yes":undefined}><div className="settings-title"><h2>{visible??"No matching settings"}</h2>{!["Windows","Model deployments","Proactive","Saved memories","Routines"].includes(visible)&&<IconButton label="Refresh settings" disabled={busy||!!dirty} onClick={()=>{setReceipt(null);remote.refresh();}}><ArrowClockwise size={18}/></IconButton>}</div>
      {(remote.error||error)&&<p role="alert">{error||remote.error}</p>}
      {visible==="Windows"?<WindowsSettings/>:visible==="Model deployments"?<ModelDeployments account={account}/>:visible==="Saved memories"||visible==="Routines"?<SavedKnowledge key={account+visible} account={account} isRoutine={visible==="Routines"}/>:visible==="Proactive"?<ProactiveSettings key={account} account={account}/>:visible==="Appearance"?<Button onClick={openAppearance}>Open Appearance<ArrowUpRight size={14}/></Button>:health.includes(visible)?<HealthTargets key={visible} account={account} training={visible===health[0]}/>:visible==="Account"?<section className="insight-card"><h3>{account??"Preview account"}</h3>{report.credentials.map(c=><div className="insight-pair" key={c.name}><span>{c.name}<small>{c.expiresAt?"Expires "+new Date(c.expiresAt).toLocaleString():""}</small></span><strong>{c.status}</strong>{account&&c.name==="codex-login"&&<Button disabled={busy} onClick={()=>void renew()}>Renew</Button>}</div>)}{account&&<DeviceAccess controller={controller}/>}</section>
      :<form onSubmit={save}><fieldset className="settings-fields" disabled={busy}>{visibleFields.map(fieldControl)}</fieldset>
        {!!dirty&&<div className="settings-save"><span>{dirty} unsaved {dirty===1?"change":"changes"}</span><Button disabled={busy} onClick={()=>setEdits({})}>Discard</Button><Button disabled={busy} type="submit" variant="primary">{busy?"Saving…":"Save changes"}</Button></div>}
      </form>}
    </div></div>;
}
