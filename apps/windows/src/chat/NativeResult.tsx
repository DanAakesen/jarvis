import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { parseFreshDetail } from "../calendar/recurring-edit.mjs";
import { sessionsOf } from "../home/home-data.mjs";
import { workoutLogCoversPeriod } from "../health/guided-health.mjs";
import { workoutName, type Workout, type Row } from "./health-data";
import type { CalendarEntry } from "./calendar-data";
import { periods, type Period } from "./usage-report";
import { matchesTask } from "./native-results.mjs";
import { ResultChart } from "./ResultChart";

type TaskLink={kind:"task";taskId:string;taskVersion:string;done:boolean};
type EventLink={eventId:string;calendarId:string;readOnly:boolean};
type Binding=TaskLink|{kind:"calendar";events:EventLink[]}|{kind:"training";startDate:string;endDate:string}|{kind:"cost";source:"usage"|"azure";period:Period};
type Navigation={
  task:(link:TaskLink,change:boolean)=>void;
  event:(entry:CalendarEntry)=>void;
  calendar:()=>void;
  usage:(period:Period)=>void;
  training:()=>void;
};
export const ResultNavigation=createContext<Navigation|null>(null);
type Bill={status:string;currency:string;total:number;stale:boolean;from:string;to:string;groups:{name:string;cost:number}[]};
/** A fresh read of one event by identity, validated as the same event on the same calendar, ready for the editor. */
export async function freshEvent(api:NonNullable<Window["jarvisWindow"]>,e:EventLink){
  const data=await api.workspace<{event:CalendarEntry}>("calendarEvent",{id:e.eventId,calendarId:e.calendarId});
  if(data.event?.calendarId!==undefined&&data.event.calendarId!==e.calendarId)throw Error();
  return parseFreshDetail(data,{id:e.eventId,calendarId:e.calendarId,readOnly:e.readOnly}).baseline;
}
export function NativeResult({binding}:{binding?:Binding}){
  const nav=useContext(ResultNavigation);
  if(!binding||!nav||!window.jarvisWindow)return null;
  return <Controls key={JSON.stringify(binding)} link={binding} nav={nav}/>;
}
function Controls({link,nav}:{link:Binding;nav:Navigation}){
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const [verified,verify]=useState(false),[used,setUsed]=useState(false);
  const [bill,setBill]=useState<Bill>(),[group,setGroup]=useState("service");
  const [rows,setRows]=useState<{id:string;day:string;name:string;muscleGroups:string[]}[]>(),[muscle,filter]=useState("");
  const current=useRef<Navigation|null>(nav),pending=useRef(false);
  useLayoutEffect(()=>{current.current=nav;return ()=>{current.current=null;};},[nav]);
  const api=window.jarvisWindow!;
  async function load(action:()=>Promise<void>){
    if(pending.current)return;
    pending.current=true;setBusy(true);setError("");
    try{await action();}catch{verify(false);setError("Couldn’t verify this result. Open the source to check its current state.");}
    finally{pending.current=false;setBusy(false);}
  }
  async function task(t:TaskLink,action:"check"|"open"|"change"){
    const fresh=await api.workspace<{items:unknown[]}>("resultTasks",{});
    if(!matchesTask(t,fresh.items))throw Error();
    if(action==="check")verify(true);
    else {current.current?.task(t,action==="change");if(action==="change")setUsed(true);}
  }
  async function event(e:EventLink){
    current.current?.event(await freshEvent(api,e));
  }
  async function azure(period:Period,groupBy:string){
    setBill(undefined);setGroup(groupBy);
    const data=await api.workspace<{period:string;groupBy:string;bill:Bill}>("azureBill",{period,groupBy});
    const b=data.bill;
    if(data.period!==period||data.groupBy!==groupBy||b?.status!=="ok"||!b.currency||!Number.isFinite(b.total)||!Array.isArray(b.groups)||!b.groups.every(g=>typeof g.name==="string"&&Number.isFinite(g.cost)))throw Error();
    setBill(b);
  }
  const visible=(rows??[]).filter(row=>!muscle||row.muscleGroups.includes(muscle));
  const days=new Map<string,number>();
  for(const w of visible){
    const date=w.day;
    days.set(date,(days.get(date)??0)+1);
  }
  const groups=[...new Set(rows?.flatMap(w=>w.muscleGroups??[]))];
  return <div className="result-controls" aria-busy={busy}>
    <fieldset disabled={busy}>
    {link.kind==="task"&&!used&&(!verified?<button onClick={()=>load(()=>task(link,"check"))}>Check current task</button>:<>
      <button onClick={()=>load(()=>task(link,"open"))}>Edit task</button>
      <button onClick={()=>load(()=>task(link,"change"))}>{link.done?"Reopen task":"Complete task"}</button></>)}
    {link.kind==="calendar"&&link.events.map((e,i)=><button key={i} onClick={()=>load(()=>event(e))}>{e.readOnly?"View":"Open"} event{link.events.length>1?" "+(i+1):""}</button>)}
    {link.kind==="cost"&&(link.source==="usage"?<button onClick={()=>nav.usage(link.period)}>Usage estimates · {periods[link.period]}</button>:
      !bill?<button onClick={()=>load(()=>azure(link.period,group))}>Azure billing · {periods[link.period]}</button>:<>
        <b>Azure billing · {bill.from} – {bill.to} · {bill.total.toLocaleString()} {bill.currency}{bill.stale?" · Cached":""}</b>
        {["service","resource","meter"].map(g=><button key={g} aria-pressed={g===group} onClick={()=>load(()=>azure(link.period,g))}>By {g}</button>)}
      </>)}
    {link.kind==="training"&&(!rows?<button onClick={()=>load(async()=>{
      const log=await api.workspace<{items:Workout[];hasMore:boolean}>("resultWorkouts",{});
      if(!workoutLogCoversPeriod(log,link.startDate,link.endDate))throw Error();
      const watch=await api.workspace<{items:Row[];coverage:{hasMore:boolean}}>("healthQuery",{
        source:"daily.health.workouts",startDate:link.startDate,endDate:link.endDate,limit:500
      });
      if(!Array.isArray(watch?.items)||watch.coverage?.hasMore!==false)throw Error();
      const byId=new Map(log.items.map(w=>[w.id,w]));
      setRows(sessionsOf(watch.items,log.items).filter(s=>s.day>=link.startDate&&s.day<=link.endDate).map(s=>{
        const entry=s.logId?byId.get(s.logId):undefined;
        return {id:s.id,day:s.day,name:s.kind==="run"?"Run":entry?workoutName(entry):"Gym",muscleGroups:entry?.muscleGroups??[]};
      }));
    })}>Workouts · {link.startDate} – {link.endDate}</button>:<>
      <select aria-label="Muscle group" value={muscle} onChange={e=>filter(e.target.value)}><option value="">All muscle groups</option>{groups.map(g=><option key={g}>{g}</option>)}</select>
      <span>{visible.length} workouts · Manual + Apple Health · {link.startDate} – {link.endDate}</span><button onClick={nav.training}>Open Training · 30 days</button>
    </>)}
    </fieldset>
    {bill&&<ResultChart data={{kind:"bar",series:[{name:"Azure · "+group,points:bill.groups.map(g=>({x:g.name,y:g.cost}))}]}} unit={bill.currency}/>}
    {days.size>0&&<ResultChart data={{kind:"bar",series:[{name:"Sessions on recorded days",points:[...days].sort(([a],[b])=>a.localeCompare(b)).map(([x,y])=>({x,y}))}]}}/>}
    {rows&&<ol>{visible.map(w=><li key={w.id}>{new Date(w.day+"T12:00:00").toLocaleDateString()} · {w.name}</li>)}</ol>}
    {busy&&<span role="status">Checking…</span>}{error&&<span role="alert">{error}</span>}
  </div>;
}
