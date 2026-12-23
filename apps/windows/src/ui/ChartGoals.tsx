import {useEffect,useRef,useState,useSyncExternalStore} from "react";
import {number} from "../chat/health-data";
import {useHomeRead} from "../home/useHomeRead";

// Calories and protein come from Settings → Nutrition targets, so only goals without a server target live here.
const spec={
  Sleep:{unit:"h",max:24},
  Carbohydrates:{unit:"g",max:2000},
  Fat:{unit:"g",max:2000}
};
type Goal=keyof typeof spec;
const key=(goal:Goal)=>"jarvis.chart-goal."+goal;
const valid=(goal:Goal,value:number)=>value>0&&value<=spec[goal].max;
/** A goal the owner saved on this PC; null when never set. */
function read(goal:Goal):number|null{
  try{
    const value=Number(localStorage.getItem(key(goal)));
    if(valid(goal,value))return value;
  }catch{}
  return null;
}
function subscribe(fn:()=>void){
  window.addEventListener("chart-goal",fn);
  return ()=>window.removeEventListener("chart-goal",fn);
}
type SleepTarget={targets:{sleepHours:number|null}};
const noServer=():SleepTarget=>({targets:{sleepHours:null}});
const sleepReport=(value:SleepTarget)=>!!value?.targets&&typeof value.targets==="object";

/** The sleep goal Jarvis holds, so every device measures against the same one. */
function useSavedSleepGoal(account:string|null){
  const read=useHomeRead<SleepTarget>(account,"sleepTarget",{},noServer,sleepReport);
  const [written,setWritten]=useState<number>(),refresh=useRef(read.refresh);
  refresh.current=read.refresh;
  useEffect(()=>{
    const saved=(e:Event)=>{setWritten((e as CustomEvent<number>).detail);refresh.current();};
    window.addEventListener("sleep-goal",saved);
    return ()=>window.removeEventListener("sleep-goal",saved);
  },[]);
  useEffect(()=>setWritten(undefined),[read.data]);
  return {value:written??read.data?.targets.sleepHours??null,unsaved:written===undefined&&read.data?.targets.sleepHours===null,failed:!!read.error&&!read.data};
}
/** Jarvis's sleep goal; unset is no target. Only the browser preview has no Jarvis and uses this PC's value. */
export function useSleepGoal(account:string|null){
  const local=useSyncExternalStore(subscribe,()=>read("Sleep")),saved=useSavedSleepGoal(account).value;
  return window.jarvisWindow?saved:local;
}

/** `current` is the value in force, or null when unset; the field follows it until the owner types. `clear` unsets it. */
function GoalInput({goal,current,note,unsaved,write,clear}:{goal:Goal;current:number|null;note?:string;unsaved?:boolean;write:(value:number)=>Promise<void>|void;clear?:()=>void}){
  const [draft,setDraft]=useState<string|null>(null),[error,setError]=useState("");
  const shown=current===null?"":String(current);
  async function save(enter:boolean){
    // Enter also saves an untouched value that Jarvis does not have yet; leaving the field does not.
    if(draft===null&&!(enter&&unsaved))return;
    const typed=(draft??shown).trim(),value=Number(typed.replace(",","."));
    if(!typed&&(clear||current===null)){
      try{clear?.();setDraft(null);setError("");}
      catch(e){setError(e instanceof Error?e.message:"Could not save this goal.");}
      return;
    }
    if(!valid(goal,value)){setError("Use a positive number up to "+number(spec[goal].max)+".");return;}
    try{
      await write(value);
      setDraft(now=>now===draft?null:now);setError("");
    }catch(e){setError(e instanceof Error?e.message:"Could not save this goal.");}
  }
  // The unit is also on the label as data, so Settings can show it outside the field.
  return <label className="chart-goal" data-unit={spec[goal].unit}><span>{goal} <span className="chart-goal__unit">({spec[goal].unit})</span></span>
    <input aria-label={goal+" goal"} inputMode="decimal" placeholder="Unset" value={draft??shown}
      aria-invalid={!!error} onChange={e=>{setDraft(e.target.value);setError("");}} onBlur={()=>void save(false)}
      onKeyDown={e=>{
        if(e.key==="Enter"){e.preventDefault();void save(true);}
        if(e.key==="Escape"){e.stopPropagation();setDraft(null);setError("");}
      }}/>
    {error?<small role="alert">{error}</small>:note&&<small className="is-note">{note}</small>}
  </label>;
}
function keep(goal:Goal,value:number){
  try{localStorage.setItem(key(goal),String(value));}
  catch{throw new Error("Could not save this goal on this PC.");}
  window.dispatchEvent(new Event("chart-goal"));
}
function forget(goal:Goal){
  try{localStorage.removeItem(key(goal));}
  catch{throw new Error("Could not save this goal on this PC.");}
  window.dispatchEvent(new Event("chart-goal"));
}
function GoalField({goal}:{goal:Goal}){
  return <GoalInput goal={goal} current={useSyncExternalStore(subscribe,()=>read(goal))} write={value=>keep(goal,value)} clear={()=>forget(goal)}/>;
}
function SleepField({account}:{account:string|null}){
  const local=useSyncExternalStore(subscribe,()=>read("Sleep")),saved=useSavedSleepGoal(account);
  const api=window.jarvisWindow;
  async function write(value:number){
    if(!api||!account){keep("Sleep",value);return;}
    try{await api.workspace("saveSleepTarget",{sleepHours:value});}
    catch{throw new Error("Not saved to Jarvis. Check the connection and try again.");}
    window.dispatchEvent(new CustomEvent("sleep-goal",{detail:value}));
    keep("Sleep",value);
  }
  // A value only this PC has is offered for saving, never drawn on the charts.
  const offered=saved.unsaved&&local!==null;
  const note=!api||!account?undefined:offered?"Not saved to Jarvis yet. Press Enter to save it.":saved.failed?"Could not read Jarvis's goal"+(local===null?".":"; showing this PC's."):undefined;
  return <GoalInput goal="Sleep" current={saved.value??(saved.unsaved||saved.failed||!api||!account?local:null)} unsaved={offered} note={note} write={write}/>;
}
export function ChartGoals({metric,account}:{metric?:"sleep"|"nutrition";account:string|null}){
  return <section className="chart-goals">
    <p>The sleep goal is saved to Jarvis and shared with your devices; carbohydrate and fat goals save on this PC. Calories and protein follow your Nutrition targets.</p>
    <div>{(Object.keys(spec) as Goal[]).filter(g=>!metric||(metric==="sleep")===(g==="Sleep")).map(g=>g==="Sleep"?<SleepField key={g} account={account}/>:<GoalField key={g} goal={g}/>)}</div>
  </section>;
}

/** A daily chart goal saved on this PC; null when unset. */
export const useChartGoal=(goal:Exclude<Goal,"Sleep">)=>useSyncExternalStore(subscribe,()=>read(goal));
