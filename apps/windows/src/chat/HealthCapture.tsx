import { useRef, useState, type FormEvent } from "react";
import { Check, X } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../ui/Controls";
import {confirmedTraining} from "../../shared/training-receipt.mjs";
import {useWorkspaceRead} from "../ui/useWorkspaceRead";
import { sampleWorkouts,sampleLifts,listReport, localDate, sampleCapture, sampleChange, type Lift, type Workout, sessions, type Capture } from "./health-data";

type Entry = Record<string,string|number>;
type Receipt = {idempotencyKey?:string;energyKcal?:number;proteinGrams?:number|null;entry?:{id:string;vault?:string}};
const operations = {meal:"logMeal",workout:"logWorkout",lift:"logLift"} as const;
function nowLocal(d=new Date()) {
  return localDate(d)+"T"+[d.getHours(),d.getMinutes()].map(n=>String(n).padStart(2,"0")).join(":");
}
function numberInput(name:string,label:string,min:number,max:number,step:number,required=true,initial?:number){
  return <label>{label}<input className="ui-field" type="number" defaultValue={initial} name={name} required={required} min={min} max={max} step={step}/></label>;
}
function LiftShortcuts({account,linked,link}:{account:string|null;linked:string;link:(id:string,at?:string)=>void}){
  const workouts=useWorkspaceRead(account,"workoutLog",{limit:"50"},sampleWorkouts,listReport);
  const lifts=useWorkspaceRead(account,"healthQuery",{source:"daily.health.lifts",lastPerExercise:true,limit:5},sampleLifts,listReport);
  const names=new Set<string>();
  const recent=(lifts.data?.items??[]).filter(l=>{
    if(!l.exerciseName)return false;
    const key=l.exerciseName.trim().toLowerCase();
    if(names.has(key))return false;
    names.add(key);return true;
  }).slice(0,5);
  const rows=workouts.data?.items??[];
  return <>
    {!!recent.length&&<div className="lift-recent"><small>Repeat a recent lift</small>
      {recent.map(l=><Button variant="quiet" key={l.id} title={l.weightKg+" kg · "+l.sets+" sets of "+l.reps}
        onClick={e=>{
          const f=e.currentTarget.form!;
          for(const [key,v] of Object.entries({exercise:l.exerciseName,weight:l.weightKg,reps:l.reps,sets:l.sets}))
            (f.elements.namedItem(key) as HTMLInputElement).value=String(v);
          (f.elements.namedItem("weight") as HTMLInputElement).select();
        }}>{l.exerciseName}</Button>)}
    </div>}
    {workouts.error&&<small role="status">Recent workouts unavailable. You can still log a separate lift.</small>}
    {!!rows.length&&<SelectField label="Workout" value={linked} onChange={id=>link(id,rows.find(w=>w.id===id)?.startedAt)}>
      <option value="">Separate lift</option>
      {rows.map(w=><option key={w.id} value={w.id}>{w.title||sessions[w.sessionType]||w.sessionType} · {new Date(w.startedAt).toLocaleString(undefined,{dateStyle:"short",timeStyle:"short"})}</option>)}
    </SelectField>}
  </>;
}
export function HealthCapture({kind,existing,account=null,onClose,onSaved}:{kind:Capture;account?:string|null;existing?:Workout|Lift;onClose:()=>void;onSaved:(message:string)=>void}) {
  const workout=existing&&"sessionType" in existing?existing:undefined;
  const lift=existing&&"exerciseName" in existing?existing:undefined;
  const [confirm,setConfirm]=useState(false);
  const form=useRef<HTMLFormElement>(null);
  const last=useRef<{fields:string;body:Entry}|null>(null);
  const inFlight=useRef(false);
  const [session,setSession]=useState(workout?.sessionType??"cardio"),[when]=useState(()=>nowLocal());
  const [linked,link]=useState("");
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);
  async function change(patch:Record<string,unknown>|null) {
    if(!existing||inFlight.current)return;
    if(patch&&!Object.keys(patch).length){onClose();return;}
    inFlight.current=true;
    setBusy(true);setError("");
    const name=workout?"Workout":"Lift";
    const operation=workout?(patch?"editWorkout":"removeWorkout"):(patch?"editLift":"removeLift");
    try{
      const receipt:Receipt=window.jarvisWindow
        ?await window.jarvisWindow.workspace(operation,{id:existing.id,...patch})
        :sampleChange(existing,patch);
      if(!receipt.entry||!confirmedTraining(receipt.entry,patch,existing.id))throw new Error("Could not confirm the update. Refresh to check the entry.");
      onSaved(name+(patch?" updated.":" removed.")+(receipt.entry.vault==="pending"?" Vault copy pending.":""));
    }catch(e){setError(e instanceof Error?e.message:"Could not change entry.");}
    finally{inFlight.current=false;setBusy(false);setConfirm(false);}
  }
  async function submit(event:FormEvent){
    event.preventDefault();
    if(inFlight.current||!form.current)return;
    const values=new FormData(form.current);
    const get=(name:string)=>String(values.get(name)??"").trim();
    const num=(name:string)=>Number(get(name));
    if(existing){
      const values=workout?{
        sessionType:session,title:session==="other"?(get("title")||null):null,
        durationMinutes:get("duration")?num("duration"):null,note:get("note")||null,
      }:{
        exerciseName:get("exercise"),weightKg:num("weight"),reps:num("reps"),sets:num("sets"),
      };
      const changed=Object.entries(values).filter(([k,v])=>(Reflect.get(existing,k)??null)!==v);
      await change(Object.fromEntries(changed));
      return;
    }
    const input:Entry={};
    if(kind==="lift"){
      const time=new Date(get("time"));
      if(!Number.isFinite(time.getTime())){setError("Choose a date and time.");return;}
      input.performedAt=time.toISOString();
      if(linked)input.workoutId=linked;
      input.exerciseName=get("exercise");input.weightKg=num("weight");input.reps=num("reps");input.sets=num("sets");
    } else {
      const time=new Date(get("time"));
      if(!Number.isFinite(time.getTime())){setError("Choose a date and time.");return;}
      if(kind==="workout"){
        input.startedAt=time.toISOString();input.sessionType=session;
        if(session==="other"&&get("title"))input.title=get("title");
        if(get("duration"))input.durationMinutes=num("duration");
        if(get("note"))input.note=get("note");
      }else{
        input.occurredAt=time.toISOString();input.energyKcal=num("energy");
        if(get("protein"))input.proteinGrams=num("protein");
      }
    }
    const fields=JSON.stringify(input);
    if(last.current?.fields!==fields)last.current={fields,body:{...input,idempotencyKey:crypto.randomUUID()}};
    const body=last.current.body;
    inFlight.current=true;setBusy(true);setError("");
    try {
      const receipt:Receipt=window.jarvisWindow?await window.jarvisWindow.workspace(operations[kind],body):sampleCapture(kind,body) as Receipt;
      const verified=kind==="meal"?receipt.idempotencyKey===body.idempotencyKey&&receipt.energyKcal===body.energyKcal&&(receipt.proteinGrams??null)===(body.proteinGrams??null):confirmedTraining(receipt.entry,body,undefined);
      if(!verified)throw new Error("Could not confirm the save. You can retry this entry.");
      const message={meal:"Meal logged.",workout:"Workout logged.",lift:"Lift logged."}[kind];
      onSaved(receipt.entry?.vault==="pending"?message+" Vault copy pending.":message);
    } catch(e){setError(e instanceof Error?e.message:"Could not save this entry.");}
    finally{inFlight.current=false;setBusy(false);}
  }
  return <form ref={form} onSubmit={submit} className="health-capture insight-card">
    <header><h2>{existing?"Update":"Log"} {kind==="meal"?"a meal":kind==="workout"?"a workout":"a lift"}</h2><IconButton disabled={busy} label="Close entry" onClick={onClose}><X size={16}/></IconButton></header>
    <fieldset disabled={busy}>
      {!existing&&kind==="lift"&&<LiftShortcuts account={account} linked={linked} link={(id,at)=>{
        link(id);
        if(at&&form.current)(form.current.elements.namedItem("time") as HTMLInputElement).value=nowLocal(new Date(at));
      }}/>}
      {!existing&&<label>Date and time<input className="ui-field" name="time" type="datetime-local" defaultValue={when} required/></label>}
      {kind==="meal"&&<>{numberInput("energy","Energy (kcal)",0.01,10000,0.01)}{numberInput("protein","Protein (g, optional)",0,1000,0.01,false)}</>}
      {kind==="workout"&&<><SelectField label="Session" value={session} onChange={setSession}>{Object.entries(sessions).map(([v,label])=><option key={v} value={v}>{label}</option>)}</SelectField>
        {session==="other"&&<label>Title (optional)<input className="ui-field" name="title" defaultValue={workout?.title??""} maxLength={80}/></label>}
        {numberInput("duration","Duration (minutes, optional)",1,1440,1,false,workout?.durationMinutes??undefined)}
        <label>Note (optional)<input className="ui-field" name="note" defaultValue={workout?.note??""} maxLength={500}/></label></>}
      {kind==="lift"&&<><label>Exercise<input className="ui-field" name="exercise" defaultValue={lift?.exerciseName} maxLength={80} required/></label>
        {numberInput("weight","Weight (kg)",0,1000,0.01,true,lift?.weightKg)}{numberInput("sets","Sets",1,100,1,true,lift?.sets)}{numberInput("reps","Reps per set",1,1000,1,true,lift?.reps)}</>}
    </fieldset>
    {error&&<p role="alert">{error}</p>}
    {existing&&(confirm?<div role="alert">Remove this {kind} from your log?
      <Button disabled={busy} onClick={()=>setConfirm(false)}>Keep</Button>
      <Button disabled={busy} onClick={()=>void change(null)}>Confirm removal</Button></div>
      :<Button variant="quiet" disabled={busy} onClick={()=>setConfirm(true)}>Remove {kind}</Button>)}
    <Button type="submit" variant="primary" disabled={busy||confirm}><Check size={16}/>{busy?"Saving…":"Save "+kind}</Button>
  </form>;
}
