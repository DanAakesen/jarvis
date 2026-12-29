import {phoneFix,type PhoneFix} from "./phone-fix";
import {AppearanceView} from "./AppearanceView";
import { usePageState, usePageTopic } from "../design/PageMemory";
import { Loading } from "../design/Loading";
import { useSyncExternalStore, useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowClockwise, ArrowsClockwise, Check, MagnifyingGlass, WarningCircle } from "@phosphor-icons/react";
import { useWorkspaceRead } from "./useWorkspaceRead";
import type { AppearanceController } from "./useAppearance";
import { checkModelChanges, homeRules, providerInfo, fieldsFor, getPath, optionsFor, settingsPatch, type Field, type ObjectTree, type Scalar, type SettingsReport } from "./settings-fields";
import { AccountAccess, HealthUploads, SignOut } from "./AccountAccess";
import { GrocerySettings } from "../library/GroceryList";
import type { Groceries } from "../library/useGroceries";
import { ModelDeployments } from "./ModelDeployments";
import { ModelAssignments } from "./ModelAssignments";
import { PiModelSettings } from "./PiModelSettings";
import type { PiSettingsDraft } from "./pi-settings";
import { VoiceLocalSettings, VoiceServerSettings } from "./VoiceSettings";
import type { VoiceModel, VoiceSettingsDraft } from "./voice-settings";
import { settingsDraft } from "./settingsDraft";
import {ChartGoals} from "./ChartGoals";
import { WindowsSettings } from "./WindowsSettings";
import { SavedKnowledge } from "./SavedKnowledge";
import { HealthTargets } from "./HealthTargets";
import { categories, help, layout, monospace, sections, sliders, units } from "../settings/categories";
import { count, Pane, PaneHead, Range, rangeText, Row, Rules, Section, Toggle } from "../settings/parts";
import "../design/settings.css";

const modelSections=["Models","Model deployments"];
const modelTabs=["Assignments","Foundry"];
// PI has its own model, so the Chat card is the primary one and PI is no longer.
const SPLIT_MODELS_TEXT=categories.Models.text!.replace("PI is primary.","Chat is primary.");
const demo:SettingsReport={
  settings:{identity:{description:""},aboutMe:{text:""},personality:{responseStyle:"concise"},homeBrief:{instruction:"",maxVisibleLines:3},homeBriefing:{instruction:""},presentation:{showWork:true},voice:{minimizeWindowsOnVoiceStart:false,sharedViewInstruction:""},memory:{automaticCapture:true,searchTopK:6,similarityThreshold:0.7,graphTextSimilarityThreshold:0.8},decisions:{provider:"jev"},global:{maxParallelTasks:1,maxCheckAttempts:3,screenShareDailyFrameCap:300,visionDailyBudgetUsd:1,conversationSummaryDailyLimit:24},newProjects:{owner:"",defaultBranch:"main",visibility:"private",templatesRepository:"",defaultAgent:"codex",policy:"deliver_pr",maxParallelTasks:1}},
  options:{personalityResponseStyles:["concise","balanced","detailed"],decisionProviders:["jev","microsoft"],projectVisibilities:["private","public"],projectAgents:["codex","copilot"],projectPolicies:["deliver_pr","complete_without_deployment"]},credentials:[]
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
const worded=/^(personality\.responseStyle|newProjects\.(visibility|defaultAgent|policy)|(jarvis|codex)\.reasoning|roles\.[\w-]+\.reasoningEffort)$/;
const clock=(at:number|string)=>new Date(at).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
// A draft store that is not there (a category drawn on its own) counts as holding nothing.
const noEdits={};
const noDraft={subscribe:()=>()=>{},get:()=>noEdits};
function LocationStatus({settings}:{settings:ObjectTree}){
  const [fix,setFix]=useState<PhoneFix|null>(null);
  const [pending,setPending]=useState(false),[failure,setFailure]=useState("");
  async function locate(){
    if(pending||!window.jarvisWindow)return;
    setPending(true);setFix(null);setFailure("");
    try{setFix(phoneFix(await window.jarvisWindow.workspace("currentLocation",{})));}
    catch(error){setFailure(error instanceof Error?error.message:"Location request failed.");}
    finally{setPending(false);}
  }
  const city=getPath(settings,"location.city"),permission=getPath(settings,"location.permission");
  const at=getPath(settings,"location.observedAt");
  const lat=getPath(settings,"location.latitude"),lon=getPath(settings,"location.longitude");
  const coordinates=typeof lat==="number"&&Math.abs(lat)<=90&&typeof lon==="number"&&Math.abs(lon)<=180
    ?lat.toFixed(2)+", "+lon.toFixed(2):null;
  return <Pane footer={<span className="jv-sub">Nothing to save on this page.</span>}>
    <div data-control="skip">
      <Section title="Precise location">
        <Row plain label="Ask iPhone" help="Open Jarvis on your iPhone. The result clears when you leave this page.">
          <button type="button" className="jv-btn jv-btn--primary" disabled={pending||!window.jarvisWindow} onClick={locate}>
            {pending?"Waiting for iPhone…":fix?"Refresh location":"Get precise location"}
          </button>
        </Row>
        {fix?.streetAddress&&<Row plain label="Address">{fix.streetAddress}</Row>}
        {fix&&<>
          <Row plain label="Coordinates">{fix.latitude}, {fix.longitude}</Row>
          <Row plain label="Accuracy">±{fix.accuracyMeters} m</Row>
          <Row plain label="Observed">{new Date(fix.observedAt).toLocaleString()}</Row>
        </>}
      </Section>
      {failure&&<p role="alert" className="jv-setalert">{failure}</p>}
    </div>
    <Section title="Last saved iPhone reading" note="Manage access on your iPhone. An earlier reading can remain after permissions change." className="insight-card">
      <Row plain label="Permission">{sentence(String(permission??"unknown"))}</Row>
      <Row plain label="Last shared area">{typeof city==="string"&&city||"Unavailable"}</Row>
      <Row plain label="Approximate coordinates" help="Latitude and longitude">{coordinates??"Unavailable"}</Row>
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

export function DesktopSettings({controller,groceries,openGroceries}:{controller:AppearanceController;groceries?:Groceries;openGroceries?:()=>void}) {
  const account=controller.account?.name??null;
  const remote=useWorkspaceRead(account,"settings",{},previewReport,valid);
  const [targetRefresh,setTargetRefresh]=useState(0);
  const [piRefresh,setPiRefresh]=useState(0);
  const [voiceRefresh,setVoiceRefresh]=useState(0);
  const [voiceModel,setVoiceModel]=useState<VoiceModel>();
  const [group,setGroup]=usePageState("group","Instructions"),[query,setQuery]=usePageState("query","");
  const history=useWorkspaceRead(account,"profileHistory",{},emptyProfileHistory,validProfileHistory,group==="Instructions"||!!query.trim());
  const [modelTab,setModelTab]=usePageState("modelTab","Models");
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
  const fallbackPiDraft=useMemo(()=>settingsDraft<PiSettingsDraft>({}),[account]);
  const piDraft=controller.drafts.pi??fallbackPiDraft;
  const fallbackPiBackgroundDraft=useMemo(()=>settingsDraft<PiSettingsDraft>({}),[account]);
  const piBackgroundDraft=controller.drafts.piBackground??fallbackPiBackgroundDraft;
  // What this account's server answered: Chat's selection loaded, and PI has a model of its own.
  const [chatReadFor,setChatReadFor]=useState<string|null>();
  const [routing,setRouting]=useState<{account:string|null;split:boolean}>();
  const split=routing?.account===account?routing.split:undefined;
  const fallbackVoiceDraft=useMemo(()=>settingsDraft<VoiceSettingsDraft>({}),[account]);
  const voiceDraft=controller.drafts.voice??fallbackVoiceDraft;
  const edits=useSyncExternalStore(draft.subscribe,draft.get), setEdits=draft.set;
  const piEdits=useSyncExternalStore(piDraft.subscribe,piDraft.get);
  const piBackgroundEdits=useSyncExternalStore(piBackgroundDraft.subscribe,piBackgroundDraft.get);
  const piChanges=[piEdits,piBackgroundEdits].filter(staged=>Object.keys(staged).length>0).length;
  const piDirty=piChanges>0;
  const training=useSyncExternalStore((controller.drafts.training??noDraft).subscribe,(controller.drafts.training??noDraft).get);
  const nutrition=useSyncExternalStore((controller.drafts.nutrition??noDraft).subscribe,(controller.drafts.nutrition??noDraft).get);
  const look=useSyncExternalStore((controller.drafts.appearance??noDraft).subscribe,(controller.drafts.appearance??noDraft).get);
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);

  const [receipt,setReceipt]=useState<SettingsReport|null>(null);
  useEffect(()=>{
    const refresh=()=>{setReceipt(null);remote.refresh();setPiRefresh(n=>n+1);setVoiceRefresh(n=>n+1);};
    const closed=(e:Event)=>{if(e.target instanceof HTMLElement&&e.target.matches("dialog.attention-sheet"))refresh();};
    document.addEventListener("close",closed,true);
    const off=window.jarvisWindow?.onWorkspaceEvent?.(e=>{
      if(e.type==="settings_changed")refresh();
      // A reconnect may have missed a change to PI's model selections.
      else if(e.type==="ready")setPiRefresh(n=>n+1);
    });
    return ()=>{off?.();document.removeEventListener("close",closed,true);};
  },[account]);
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
  const health=["Training targets","Nutrition targets"], extras=["Windows","Model deployments","Saved memories",...health,"Chart goals","Location","Account","Appearance",...(groceries?["Apple Reminders"]:[])];
  const grocerySearchText="grocery groceries shopping list apple reminders iphone";
  const matches=(f:Field)=>f.label.toLowerCase().includes(search);
  const piSearchText="models assignments pi decisions codex copilot vision image embedding voice transcription model reasoning effort chat legacy handoffs proactive background";
  const matchesPi=!search||piSearchText.includes(search);
  const voiceSearchText="voice model live realtime english cedar marin speed pause eagerness noise reduction interrupt greeting volume captions microphone speaker dictation wake word transcription minimize";
  const shown=(name:string)=>(!!groups[name]||name==="Voice"||extras.includes(name))&&(name.toLowerCase().includes(search)||(name==="Voice"&&voiceSearchText.includes(search))||(name==="Apple Reminders"&&grocerySearchText.includes(search))||!!groups[name]?.some(matches));
  const available=modelSections;
  const modelMatches=available.filter(name=>shown(name)||(name==="Models"&&piSearchText.includes(search))||modelTabs[modelSections.indexOf(name)].toLowerCase().includes(search));
  const menu=layout.map(part=>({...part,items:part.items.filter(name=>name==="Models"?!!modelMatches.length:shown(name))})).filter(part=>part.items.length);
  const nav=menu.flatMap(part=>part.items);
  const selected=modelSections.includes(group)||group==="Role models"?"Models":group==="Research"?"Instructions":group;
  const active=search&&!nav.includes(selected)?nav[0]:selected;
  const preferred=group==="Role models"?"Models":group===selected?modelTab:group;
  const visible=active==="Models"?(modelMatches.includes(preferred)?preferred:modelMatches[0]):active;
  const modelNavigation=active==="Models"&&<div className="jv-setbar">
    <div className="jv-seg" role="group" aria-label="Model settings" data-control="choice">
      {available.map(name=><button type="button" key={name} aria-pressed={name===visible}
        onClick={()=>{setQuery("");setGroup("Models");setModelTab(name);}}>
        {modelTabs[modelSections.indexOf(name)]}</button>)}
    </div>
  </div>;
  const visibleFields=(groups[visible]??[]).filter(f=>getPath(report.settings,f.path)!==undefined && (!search||active==="Models"||visible.toLowerCase().includes(search)||matches(f)));
  const homeFixed=visible==="Instructions"&&visibleFields.some(f=>f.path==="homeBriefing.instruction")?homeRules(report):undefined;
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
  const waiting=(name:string)=>groups[name]?groups[name].filter(f=>Object.hasOwn(edits,f.path)&&!(name==="Models"&&f.path.startsWith("roles."))).length
    :Object.keys(name===health[0]?training:name===health[1]?nutrition:name==="Appearance"?look:noEdits).length;
  function edit(field:Field,value:Scalar) {
    setError("");
    setEdits(current=>{
      const next={...current,[field.path]:value};
      if(field.path.endsWith(".model")){
        const root=field.path.slice(0,-6);
        const dep=allFields.find(f=>f.path===root+(root.startsWith("roles.")?".reasoningEffort":".reasoning"));
        if(dep){
          const choices=optionsFor(dep,report,next);
          if(choices.length&&!choices.includes(String(next[dep.path]??getPath(report.settings,dep.path))))next[dep.path]=choices[0];
        }
      }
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
        const latest=await api.workspace<SettingsReport>("settings",{fresh:true});
        if(!valid(latest))throw Error("Could not check current settings. Your changes are still here.");
        setReceipt(latest);
        if(draft.get()!==edits||clashes(latest,cooked).length)return;
        for(const path of Object.keys(cooked)){
          if(getPath(latest.settings,path)===cooked[path])delete cooked[path];
        }
        checkModelChanges(latest,cooked);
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
      {[...new Set([String(value??""),...options])].map(v=>{
        const info=f.path==="decisions.provider"?providerInfo(report,v):undefined;
        const unavailable=info?.unavailable||!options.includes(v);
        return <option key={v} value={v} disabled={unavailable}>
          {(worded.test(f.path)?sentence(v):optionLabel(v))||"Default"}{info?" · "+info.model:""}{unavailable&&v?" (unavailable)":""}
        </option>;
      })}</select>;
  }
  function fieldControl(f:Field){
    const value=valueOf(f), changed=Object.hasOwn(edits,f.path), range=f.kind==="number"?rangeText(f.min,f.max):undefined;
    const hint=[f.path==="decisions.provider"?providerInfo(report,String(value))?.label:undefined,help[f.path],range].filter(Boolean).join(" ")||undefined;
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
  function fieldLists(){
    if(visible==="Models")return <ModelAssignments account={account} report={report} edits={edits} edit={edit} onRefresh={()=>{setReceipt(null);remote.refresh();}}/>;
    const parts=sections[visible]??[], placed=new Set(parts.flatMap(part=>part.paths));
    const rest=visibleFields.filter(f=>!placed.has(f.path));
    return [...parts.map(part=>({title:part.title,note:part.note,fields:part.paths.flatMap(path=>visibleFields.filter(f=>f.path===path))})),{title:undefined,note:undefined,fields:rest}]
      .filter(part=>part.fields.length).map((part,i)=><Section key={part.title??i} title={part.title} note={part.note}>{part.fields.flatMap(f=>f.path==="homeBriefing.instruction"&&homeFixed?.notice.length
        ?[fieldControl(f),<Row plain key={f.path+".notice"} label="Instruction not sent" help={<span role="status">{homeFixed.notice.join(" ")}</span>}/>]
        :[fieldControl(f)])}</Section>);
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
    if(visible==="Chart goals")return <Pane footer={<span className="jv-sub">Saved when you leave a field or press Enter. Escape puts the old value back.</span>}><ChartGoals key={account} account={account}/></Pane>;
    if(visible==="Windows")return <WindowsSettings/>;
    if(visible==="Model deployments")return <ModelDeployments key={account} account={account}
      report={report}
      onRefresh={()=>{setReceipt(null);remote.refresh();}}/>;
    if(visible==="Saved memories")return <SavedKnowledge key={account+visible} account={account}/>;
    if(visible==="Apple Reminders"&&groceries)return <GrocerySettings groceries={groceries} open={openGroceries}/>;
    if(visible==="Appearance")return <AppearanceView controller={controller} embedded/>;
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
      {account&&<SignOut controller={controller} groceries={groceries}/>}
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
      {visible==="Models"&&matchesPi&&<>
        <PiModelSettings account={account} draft={piDraft} refreshToken={piRefresh} split={split}
          onRead={present=>setChatReadFor(present?account:undefined)}/>
        <PiModelSettings background account={account} draft={piBackgroundDraft} refreshToken={piRefresh} chatRead={chatReadFor===account}
          onRead={present=>setRouting(present===undefined?undefined:{account,split:present})}/>
      </>}
      {visible==="Voice"&&<VoiceServerSettings account={account} draft={voiceDraft} refreshToken={voiceRefresh} onModel={setVoiceModel}/>}
      <fieldset className="jv-setfields settings-fields" disabled={busy}>{fieldLists()}</fieldset>
      {homeFixed?.format.length?<Rules title="Home format rules" note="Fixed text included in the relevant briefing prompt." lines={homeFixed.format}/>:null}
      {homeFixed?.privacy.length?<Rules title="Home privacy rules" note="Fixed text included in the relevant briefing prompt." lines={homeFixed.privacy}/>:null}
      {homeFixed?.checks.length?<Rules title="Home checks" note="Fixed. What the server verifies before an item shows." lines={homeFixed.checks}/>:null}
      {homeFixed?.instruction.length?<Rules title="Home instruction" note="Fixed. What happens to the text you save." lines={homeFixed.instruction}/>:null}
      {visible==="Voice"&&<VoiceLocalSettings live={voiceModel==="live"}/>}
      {visible==="Instructions"&&<ProfileHistory entries={history.data?.entries??[]} error={history.error??null}
        busy={busy||!!dirty} onRetry={history.refresh} onRestore={entry=>void restoreProfile(entry)}/>}
    </Pane>;
  }
  const ownRefresh=["Appearance","Windows","Model deployments","Saved memories","Apple Reminders"].includes(visible);
  return <div className="jv jv-page jv-settings-page">
    <header className="jv-pagehead"><h1>Settings</h1>
      {!window.jarvisWindow?<span className="jv-fresh is-stale">Sample data</span>
        :remote.error?<span className="jv-fresh is-failed">Not refreshed</span>
        :!!readAt&&<span className="jv-fresh">Synced {clock(readAt)}</span>}
      <span className="jv-grow"/>
      {!!visible&&!ownRefresh&&<button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh settings" title="Refresh settings" disabled={busy||(!health.includes(visible)&&(!!dirty||(visible==="Models"&&piDirty)))}
        onClick={()=>{if(health.includes(visible)){setTargetRefresh(n=>n+1);return;}setReceipt(null);remote.refresh();if(visible==="Models")setPiRefresh(n=>n+1);if(visible==="Voice")setVoiceRefresh(n=>n+1);}}><ArrowClockwise/></button>}
    </header>
    <div className="jv-settings">
      <aside className="jv-settings__nav">
        <label className="jv-field"><MagnifyingGlass/><input aria-label="Find a setting" placeholder="Find a setting" type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <nav aria-label="Settings categories">{menu.map(part=><div key={part.group} role="group" aria-label={part.group}>
          <div className="jv-menu-head" aria-hidden="true">{part.group}</div>
          {part.items.map(name=>{
            const Icon=categories[name]?.icon, changes=name==="Models"?waiting(name)+waiting("Role models")+piChanges:waiting(name);
            return <button type="button" className={"jv-menu-row"+(active===name?" is-active":"")} key={name} aria-current={active===name?"page":undefined}
              data-count={changes||undefined} title={changes?changes+" unsaved "+(changes===1?"change":"changes"):undefined}
              onClick={()=>setGroup(name)}>{Icon&&<Icon/>}<span className="jv-grow">{name}</span></button>;
          })}</div>)}
          {!nav.length&&<p className="jv-sub">No matching settings</p>}
        </nav>
      </aside>
      <div key={visible} className="jv-settings__pane settings-content" data-settings-category={visible??""} data-filtered={search?"yes":undefined}>
        {(remote.error||error)&&<p className="jv-setalert" role="alert"><WarningCircle/>{error||remote.error}</p>}
        <PaneHead.Provider value={visible?{title:active,navigation:modelNavigation,stored:categories[visible]?.stored,text:(visible==="Models"&&split!==false?SPLIT_MODELS_TEXT:categories[visible]?.text)??""}:null}>{category()}</PaneHead.Provider>
      </div>
    </div>
  </div>;
}
