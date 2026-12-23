import { useRef, useState, type FormEvent } from "react";
import { Check, X } from "@phosphor-icons/react";
import {confirmedTraining} from "../../shared/training-receipt.mjs";
import {useWorkspaceRead} from "../ui/useWorkspaceRead";
import { DateInput, TimeInput } from "../design/DateInput";
import { sampleWorkouts,sampleExercises,listReport, localDate, sampleCapture, sampleChange, type Lift, type Workout, type Exercise, muscleGroups, workoutName, type Capture } from "./health-data";

type Entry = Record<string,string|number|string[]>;
type Receipt = {idempotencyKey?:string;energyKcal?:number;proteinGrams?:number|null;entry?:{id:string;vault?:string}};
const operations = {meal:"logMeal",workout:"logWorkout",lift:"logLift"} as const;
function nowLocal(d=new Date()) {
  return localDate(d)+"T"+[d.getHours(),d.getMinutes()].map(n=>String(n).padStart(2,"0")).join(":");
}
function numberInput(name:string,label:string,min:number,max:number,step:number,required=true,initial?:number){
  return <label className="jv-label">{label}<input className="jv-field" type="number" defaultValue={initial} name={name} required={required} min={min} max={max} step={step}/></label>;
}
function LiftShortcuts({account,linked,link}:{account:string|null;linked:string;link:(id:string,at?:string)=>void}){
  const workouts=useWorkspaceRead(account,"workoutLog",{limit:"50"},sampleWorkouts,listReport);
  // The exercises written in before, most recently used first, each with its last kg, reps and sets.
  const known=useWorkspaceRead<{items:Exercise[]}>(account,"exercises",{limit:"200"},sampleExercises,listReport);
  const [every,setEvery]=useState(false);
  const all=(known.data?.items??[]).filter(e=>typeof e?.exerciseName==="string"&&e.exerciseName).sort((a,b)=>String(b.performedAt??"").localeCompare(String(a.performedAt??"")));
  // The eight used most recently stand ready; the rest come on request, so a long history does not push the form down.
  const recent=every?all:all.slice(0,8);
  const rows=workouts.data?.items??[];
  return <>
    {!!recent.length&&<div className="lift-recent"><small>Your exercises</small>
      {recent.map(l=><button type="button" className="jv-chip" key={l.exerciseKey} title={l.weightKg+" kg · "+l.sets+" sets of "+l.reps}
        onClick={e=>{
          const f=e.currentTarget.form!;
          for(const [key,v] of Object.entries({exercise:l.exerciseName,weight:l.weightKg,reps:l.reps,sets:l.sets}))
            (f.elements.namedItem(key) as HTMLInputElement).value=String(v);
          (f.elements.namedItem("weight") as HTMLInputElement).select();
        }}>{l.exerciseName}</button>)}
      {all.length>8&&<button type="button" className="jv-link" aria-expanded={every} onClick={()=>setEvery(!every)}>{every?"Show fewer":"Show all "+all.length}</button>}
    </div>}
    <datalist id="health-exercises">{all.map(e=><option key={e.exerciseKey} value={e.exerciseName}/>)}</datalist>
    {workouts.error&&<small role="status">Recent workouts unavailable. You can still log a separate lift.</small>}
    {!!rows.length&&<label className="jv-label">Workout<select className="jv-field" value={linked} onChange={e=>link(e.target.value,rows.find(w=>w.id===e.target.value)?.startedAt)}>
      <option value="">Separate lift</option>
      {rows.map(w=><option key={w.id} value={w.id}>{workoutName(w)} · {new Date(w.startedAt).toLocaleString(undefined,{dateStyle:"short",timeStyle:"short"})}</option>)}
    </select></label>}
  </>;
}
export function HealthCapture({kind,existing,account=null,onClose,onSaved}:{kind:Capture;account?:string|null;existing?:Workout|Lift;onClose:()=>void;onSaved:(message:string)=>void}) {
  const workout=existing&&"sessionType" in existing?existing:undefined;
  const lift=existing&&"exerciseName" in existing?existing:undefined;
  const [confirm,setConfirm]=useState(false);
  const form=useRef<HTMLFormElement>(null);
  const last=useRef<{fields:string;body:Entry}|null>(null);
  const inFlight=useRef(false);
  const [groups,setGroups]=useState<string[]>(workout?.muscleGroups??[]),[when,setWhen]=useState(()=>nowLocal());
  // In the server's order, whatever order they were tapped in.
  const picked=muscleGroups.filter(g=>groups.includes(g));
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
      const before=workout?.muscleGroups??[];
      if(workout&&before.length&&!picked.length){setError("Tap at least one muscle group.");return;}
      const values=workout?{
        // An older workout without muscle groups keeps none until one is tapped.
        ...(picked.join()!==muscleGroups.filter(g=>before.includes(g)).join()?{muscleGroups:picked}:{}),
        durationMinutes:get("duration")?num("duration"):null,note:get("note")||null,
      }:{
        exerciseName:get("exercise"),weightKg:num("weight"),reps:num("reps"),sets:num("sets"),
      };
      const changed=Object.entries(values).filter(([k,v])=>k==="muscleGroups"||(Reflect.get(existing,k)??null)!==v);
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
        if(!picked.length){setError("Tap at least one muscle group.");return;}
        input.startedAt=time.toISOString();input.muscleGroups=picked;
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
  return <form ref={form} onSubmit={submit} className="health-capture jv-panel">
    <header className="jv-panel__head"><h3>{existing?"Update":"Log"} {kind==="meal"?"a meal":kind==="workout"?"a workout":"a lift"}</h3><span className="jv-grow"/>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" disabled={busy} aria-label="Close entry" title="Close entry" onClick={onClose}><X size={16} aria-hidden="true"/></button></header>
    <fieldset disabled={busy}>
      {!existing&&kind==="lift"&&<LiftShortcuts account={account} linked={linked} link={(id,at)=>{
        link(id);
        if(at)setWhen(nowLocal(new Date(at)));
      }}/>}
      {/* The app's own calendar and a time field, as in the Calendar's event dialog. */}
      {!existing&&<div className="jv-label" role="group" aria-label="Date and time">Date and time<span className="jv-hl-when">
        <span className="jv-field"><DateInput required aria-label="Date" value={when.slice(0,10)} onChange={day=>{if(day)setWhen(day+when.slice(10));}}/></span>
        <span className="jv-field"><TimeInput required aria-label="Time" value={when.slice(11,16)} onChange={time=>{if(time)setWhen(when.slice(0,11)+time);}}/></span></span>
        <input type="hidden" name="time" value={when}/></div>}
      {kind==="meal"&&<>{numberInput("energy","Calories (kcal)",0.01,10000,0.01)}{numberInput("protein","Protein (g, optional)",0,1000,0.01,false)}</>}
      {kind==="workout"&&<><fieldset className="jv-hl-groups"><legend className="jv-label">Muscle groups trained</legend>
        <div>{muscleGroups.map(g=><button type="button" key={g} className="jv-chip" aria-pressed={groups.includes(g)} onClick={()=>{setError("");setGroups(now=>now.includes(g)?now.filter(x=>x!==g):[...now,g]);}}>{g}</button>)}</div></fieldset>
        {numberInput("duration","Duration (minutes, optional)",1,1440,1,false,workout?.durationMinutes??undefined)}
        <label className="jv-label">Note (optional)<input className="jv-field" name="note" defaultValue={workout?.note??""} maxLength={500}/></label></>}
      {kind==="lift"&&<><label className="jv-label">Exercise<input className="jv-field" name="exercise" list="health-exercises" autoComplete="off" defaultValue={lift?.exerciseName} maxLength={80} required/></label>
        {numberInput("weight","Weight (kg)",0,1000,0.01,true,lift?.weightKg)}{numberInput("sets","Sets",1,100,1,true,lift?.sets)}{numberInput("reps","Reps per set",1,1000,1,true,lift?.reps)}</>}
    </fieldset>
    {error&&<p className="health-capture__error" role="alert">{error}</p>}
    <footer className="jv-panel__foot">
      {existing&&(confirm?<span role="alert" className="jv-row">Remove this {kind} from your log?
        <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>setConfirm(false)}>Keep</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={busy} onClick={()=>void change(null)}>Confirm removal</button></span>
        :<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={busy} onClick={()=>setConfirm(true)}>Remove {kind}</button>)}
      <span className="jv-grow"/>
      <button type="submit" className="jv-btn jv-btn--primary" disabled={busy||confirm}><Check size={16} aria-hidden="true"/>{busy?"Saving…":"Save "+kind}</button>
    </footer>
  </form>;
}
