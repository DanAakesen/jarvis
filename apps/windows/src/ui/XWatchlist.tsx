import { useState, type FormEvent } from "react";
import { normalizePrioritizedXWatches, normalizeXWatches, type PrioritizedXWatch, type SourcePriority, type XWatch } from "@jarvis/contracts";
import { Plus, Check } from "@phosphor-icons/react";
import { Loading } from "../design/Loading";
import { Pane, Toggle } from "../settings/parts";
import { useWorkspaceRead } from "./useWorkspaceRead";
import { PrioritySelect, priorityHelp } from "./PrioritySelect";

type Row=XWatch&{priority?:SourcePriority};
type Settings = {watchPriorities?:unknown;settings:{xWatchlist:{watches:Row[]}}};
type Usage = {month:string; watches:{id:string;postReads:number;estimatedUsd:number}[]};
let sample:PrioritizedXWatch[]=[];
const preview=():Settings=>({watchPriorities:1,settings:{xWatchlist:{watches:sample}}});
// Only the opt-in read proves that this server ranks watches: the marker 1 plus ranked rows (an empty list is fine).
// A missing or odd marker, or an empty list on its own, says nothing, and the rows are read as the legacy list.
const rankedRows=(data?:Settings)=>data?.watchPriorities===1?normalizePrioritizedXWatches(data.settings?.xWatchlist?.watches):null;
const valid=(data:Settings)=>!!(rankedRows(data)??normalizeXWatches(data?.settings?.xWatchlist?.watches));
const emptyUsage=():Usage=>({month:"Preview",watches:[]});
const validUsage=(data:Usage)=>typeof data?.month==="string"&&Array.isArray(data.watches)&&
  data.watches.every(w=>typeof w?.id==="string"&&Number.isFinite(w.postReads)&&Number.isFinite(w.estimatedUsd));

export function XWatchlist({account}:{account:string|null}){
  const remote=useWorkspaceRead(account,"settingsRanked",{fresh:true},preview,valid);
  const usage=useWorkspaceRead(account,"xUsage",{},emptyUsage,validUsage);
  const [saved,setSaved]=useState<Row[]>();
  const [draft,setDraft]=useState<Row[]>();
  const [removing,setRemoving]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  // Every refresh asks again, so a server that stops ranking drops priorities here instead of keeping the old answer.
  const ranked=!!rankedRows(remote.data);
  const normalize=ranked?normalizePrioritizedXWatches:normalizeXWatches;
  const base:Row[]|undefined=saved??(remote.data&&(rankedRows(remote.data)??normalizeXWatches(remote.data.settings.xWatchlist.watches))||undefined);
  function reload(){
    setDraft(undefined);setSaved(undefined);setError("");setRemoving("");
    remote.refresh();usage.refresh();
  }
  if(!base||remote.loading)return <Pane footer={<button className="jv-btn" onClick={reload}>Refresh</button>}>
    {remote.error?<p role="alert" className="jv-setalert">{remote.error}</p>:<Loading shape="form" rows={4} bare/>}
  </Pane>;
  const rows=draft??base;
  const watches=normalize(rows.map(w=>({...w,handle:w.handle?.trim()||null})));
  const dirty=JSON.stringify(watches)!==JSON.stringify(normalize(base));
  function update(id:string, patch:Partial<Row>){
    setDraft(rows.map(w=>w.id===id?{...w,...patch}:w));
    setRemoving("");setError("");
  }
  async function save(event:FormEvent){
    event.preventDefault();
    if(!base||!watches||busy||!dirty||removing)return;
    setBusy(true);setError("");
    try{
      const api=window.jarvisWindow;
      if(!api)sample=watches as PrioritizedXWatch[];
      const result=api?await api.workspace<Settings>(ranked?"saveXWatchPriorities":"saveXWatches",{watches,expectedXWatches:base}):preview();
      // A save never carries the marker, so the answer to this save is read by the mode this list was loaded in.
      const confirmed=normalize(result?.settings?.xWatchlist?.watches);
      if(!confirmed||JSON.stringify(confirmed)!==JSON.stringify(watches))throw Error("Could not confirm the saved watchlist. Refresh before retrying.");
      setSaved(confirmed);setDraft(undefined);usage.refresh();
    }catch(e){
      const message=e instanceof Error?e.message:"Could not save the watchlist.";
      setError(message.includes("409")?"The watchlist changed on another device. Copy your edits before reloading.":message);
    }finally{setBusy(false);}
  }
  return <Pane onSubmit={save} footer={<>
    <span role="status" className="jv-sub">{dirty?"Unsaved changes":saved?"Watchlist saved":"No unsaved changes"}</span>
    <span className="jv-grow"/>
    <button type="button" className="jv-btn" disabled={busy} onClick={reload}>{dirty?"Discard and reload":"Refresh"}</button>
    <button className="jv-btn jv-btn--primary" type="submit" disabled={busy||!dirty||!watches||!!removing}><Check/>{busy?"Saving…":"Save watchlist"}</button>
  </>}>
    <div className="jv-watch-head">
      <div className="jv-grow"><h2>X watchlist</h2><span className="jv-sub">{rows.filter(w=>w.enabled).length} enabled · {rows.length} of 50 watches</span></div>
      <button type="button" className="jv-btn" disabled={busy||rows.length>=50} onClick={()=>{
        setRemoving("");setDraft([{id:crypto.randomUUID(),handle:null,interest:"",delivery:"inbox",enabled:true,...(ranked?{priority:"normal" as const}:{})},...rows]);
      }}><Plus/>Add watch</button>
    </div>
    <p className="jv-sub">Describe what to watch for on X. Leave the account blank to follow a topic across accounts. Manage the X source in Preferences.</p>
    <p className="jv-sub" role="note">{ranked?priorityHelp:"This Jarvis server does not support watch priorities yet, so they cannot be shown or changed here. Your other edits still save."}</p>
    {(error||remote.error)&&<p className="jv-setalert" role="alert">{error||remote.error}</p>}
    {usage.error&&<p className="jv-sub" role="status">Monthly X usage is unavailable.</p>}
    {!rows.length?<div className="jv-empty"><strong>No watches yet</strong>Add an account or topic to get started.</div>:
      <fieldset disabled={busy} className="jv-setfields"><div className="jv-setlist">
        {rows.map((w,i)=>{
          const stats=usage.data?.watches.find(entry=>entry.id===w.id);
          const number=String(i+1);
          return <div className="jv-watch-row" key={w.id} role="group" aria-label={"Watch "+number}>
            <div className="jv-watch-tools">
              <Toggle aria-label="Watch enabled" checked={w.enabled} onChange={e=>update(w.id,{enabled:e.target.checked})}/>
              <label className="jv-field"><input aria-label="X account" placeholder="@account (optional)" value={w.handle??""} onChange={e=>update(w.id,{handle:e.target.value})}/></label>
              <select className="jv-select" aria-label="Delivery" value={w.delivery} onChange={e=>update(w.id,{delivery:e.target.value==="push"?"push":"inbox"})}>
                <option value="inbox">Inbox</option><option value="push">Push notification</option>
              </select>
              {ranked&&<PrioritySelect label="Priority" value={w.priority??"normal"} onChange={priority=>update(w.id,{priority})}/>}
            </div>
            <textarea className="jv-textbox" aria-label="What to watch for" placeholder="What should Jarvis watch for?" rows={2} value={w.interest} onChange={e=>update(w.id,{interest:e.target.value})}/>
            {!normalize([{...w,handle:w.handle?.trim()||null}])&&<span className="jv-sub">Enter an interest and, optionally, a valid X handle of up to 15 characters.</span>}
            <div className="jv-watch-tools">
              {stats&&<span className="jv-sub">{usage.data?.month} · {stats.postReads} post reads · estimated USD {stats.estimatedUsd.toFixed(3)}</span>}
              <span className="jv-grow"/>
              {removing===w.id?<><span>Remove this watch?</span>
                <button className="jv-btn jv-btn--sm" type="button" onClick={()=>setRemoving("")}>Cancel</button>
                <button className="jv-btn jv-btn--sm jv-btn--danger" type="button" onClick={()=>{setDraft(rows.filter(r=>r.id!==w.id));setRemoving("");}}>Remove watch</button></>:
                <button className="jv-btn jv-btn--sm jv-btn--ghost" type="button" onClick={()=>setRemoving(w.id)}>Remove</button>}
            </div>
          </div>;
        })}
      </div></fieldset>}
  </Pane>;
}
