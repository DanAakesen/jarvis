import { Loading } from "../design/Loading";
import { useCallback,useLayoutEffect,useRef,useState,useSyncExternalStore } from "react";
import { ArrowsClockwise, Check, WarningCircle } from "@phosphor-icons/react";
import { Pane, rangeText, Row, Section } from "../settings/parts";
import { useWorkspaceRead } from "./useWorkspaceRead";
type Target={targets:Record<string,number|null>;bounds:Record<string,{label:string;min:number;max:number;unit:string}>};
const keys={training:["gymSessionsPerWeek","runSessionsPerWeek","dailySteps"],nutrition:["restingKcal","deficitKcal","proteinGrams"]};
const preview:Record<string,Target>={
  training:{targets:{gymSessionsPerWeek:3,runSessionsPerWeek:null,dailySteps:8000},bounds:{gymSessionsPerWeek:{label:"Gym sessions per week",min:0,max:14,unit:"sessions"},runSessionsPerWeek:{label:"Runs per week",min:0,max:14,unit:"runs"},dailySteps:{label:"Daily steps",min:0,max:100000,unit:"steps"}}},
  nutrition:{targets:{restingKcal:null,deficitKcal:null,proteinGrams:null},bounds:{restingKcal:{label:"Resting energy",min:0,max:10000,unit:"kcal"},deficitKcal:{label:"Energy deficit",min:0,max:5000,unit:"kcal"},proteinGrams:{label:"Daily protein",min:0,max:500,unit:"g"}}}
};
type Draft=ReturnType<typeof import("./useAppearance").useAppearance>["drafts"]["training"];
const value=(text:string)=>text===""?null:Number(text);

export function HealthTargets({account,training,draft}:{account:string|null;training:boolean;draft:Draft}){
  const kind=training?"training":"nutrition",list=keys[kind];
  const sample=useCallback(()=>preview[kind],[kind]);
  const validate=useCallback((r:Target)=>!!r?.targets&&!!r.bounds&&list.every(k=>
    (r.targets[k]===null||Number.isSafeInteger(r.targets[k]))&&
    Number.isFinite(r.bounds[k]?.min)&&Number.isFinite(r.bounds[k]?.max)),[list]);
  const read=useWorkspaceRead(account,kind+"Targets",{},sample,validate);
  const edits=useSyncExternalStore(draft.subscribe,draft.get);
  const [saved,setSaved]=useState<Target|null>(null),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const mounted=useRef(false);
  useLayoutEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  const report=saved??read.data;
  if(!report)return <Pane footer={<span className="jv-sub">Targets are saved together with Save targets.</span>}>
    {read.error?<div className="jv-empty" role="alert"><WarningCircle className="is-critical"/><strong>Could not load the targets</strong>{read.error}
      <button type="button" className="jv-btn" onClick={read.refresh}>Retry</button></div>:<Loading shape="form" rows={6} bare/>}</Pane>;
  const changed=Object.keys(edits);
  const conflicts=(snapshot:Target)=>changed.filter(k=>edits[k].base!==snapshot.targets[k]&&value(edits[k].text)!==snapshot.targets[k]);
  const unresolved=conflicts(report);
  function edit(k:string,text:string,base:number|null){
    setError("");
    draft.set(previous=>{
      const next={...previous,[k]:{text,base}};
      if(text===String(report!.targets[k]??""))delete next[k];
      return next;
    });
  }
  async function save(){
    if(busy||!changed.length||unresolved.length)return;
    setBusy(true);setError("");
    try{
      const api=window.jarvisWindow;
      const shared=api?await api.workspace<Target>(kind+"Targets",{}):sample();
      if(!mounted.current||draft.get()!==edits)return;
      if(!validate(shared))throw Error("Could not check the shared targets. Your edits are still here.");
      setSaved(shared);
      if(conflicts(shared).length)return;
      const updates=Object.fromEntries(changed.filter(k=>value(edits[k].text)!==shared.targets[k])
        .map(k=>[k,value(edits[k].text)]));
      if(!Object.keys(updates).length){draft.saved(edits);return;}
      const result=api?await api.workspace<Target>(training?"saveTrainingTargets":"saveNutritionTargets",updates)
        :(preview[kind]={...shared,targets:{...shared.targets,...updates}});
      if(!validate(result))throw Error("Could not verify the save. Your edits are still here.");
      window.dispatchEvent(new Event("jarvis-health-changed"));
      setSaved(result);
      const remaining=changed.filter(k=>result.targets[k]!==value(edits[k].text));
      if(draft.get()===edits)draft.set(Object.fromEntries(remaining.map(k=>[k,edits[k]])));
      if(remaining.length)setError("Some targets were not confirmed. Those edits are still here.");
    }catch(e){setError(e instanceof Error?e.message:"Could not save targets.");}
    finally{setBusy(false);}
  }
  const footer=<>
    {changed.length?<span className="jv-status jv-status--caution"><i className="jv-dot"/>{changed.length} unsaved {changed.length===1?"change":"changes"}</span>
      :<span className="jv-status"><i className="jv-dot"/>No unsaved changes</span>}
    {!!changed.length&&<span className="jv-sub jv-trunc">{changed.map(k=>report.bounds[k]?.label??k).join(" · ")}{unresolved.length?" · resolve the conflict first":""}</span>}
    <span className="jv-grow"/>
    <button type="button" className="jv-btn" onClick={()=>{draft.set({});setError("");}} disabled={busy||!changed.length}>Discard</button>
    <button type="submit" className="jv-btn jv-btn--primary" disabled={busy||!changed.length||!!unresolved.length}><Check/>{busy?"Saving…":"Save targets"}</button>
  </>;
  // The save bar is always in view; the class marks it only while there is something to save.
  return <Pane onSubmit={e=>{e.preventDefault();void save();}} footer={<div className={"jv-settings__bar"+(changed.length?" settings-save":"")}>{footer}</div>}>
    {error&&<p className="jv-setalert" role="alert"><WarningCircle/>{error}</p>}
    {unresolved.map(k=><section key={k} className="jv-conflict settings-conflict" aria-label={report.bounds[k].label+" conflict"}>
      <ArrowsClockwise/>
      <span className="jv-grow"><b>{report.bounds[k].label} changed elsewhere</b>
        <small>Shared · {report.targets[k]??"Unset"}</small><small>Yours · {edits[k].text||"Unset"}</small></span>
      <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>edit(k,String(report.targets[k]??""),report.targets[k])}>Use shared</button>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={busy} onClick={()=>edit(k,edits[k].text,report.targets[k])}>Keep mine</button>
    </section>)}
    <fieldset className="jv-setfields settings-fields" disabled={busy}><Section>{list.map(k=><Row key={k} label={report.bounds[k].label}
      help={rangeText(report.bounds[k].min,report.bounds[k].max)} dirty={!!edits[k]}>
      <span className="jv-field"><input type="number" name={k} step={1} min={report.bounds[k].min}
        max={report.bounds[k].max} placeholder="Unset" value={edits[k]?.text??report.targets[k]??""}
        onChange={e=>edit(k,e.target.value,edits[k]?edits[k].base:report.targets[k])}/></span>
      <span className="jv-unit2">{report.bounds[k].unit}</span>
    </Row>)}</Section></fieldset>
  </Pane>;
}
