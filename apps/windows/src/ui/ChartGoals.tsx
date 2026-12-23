import {createContext,useContext,useEffect,useRef,useState,useSyncExternalStore} from "react";
import {localDate,number,type Budget} from "../chat/health-data";
import {useHomeRead} from "../home/useHomeRead";

const spec={
  Sleep:{unit:"h",initial:8,max:24},
  Energy:{unit:"kcal",initial:2200,max:20000},
  Carbohydrates:{unit:"g",initial:250,max:2000},
  Fat:{unit:"g",initial:70,max:2000}
};
type Goal=keyof typeof spec;
const label=(goal:Goal|"Protein")=>goal==="Energy"?"Calories":goal;
const key=(goal:Goal)=>"jarvis.chart-goal."+goal;
const valid=(goal:Goal,value:number)=>value>0&&value<=spec[goal].max;
function read(goal:Goal){
  try{
    const value=Number(localStorage.getItem(key(goal)));
    if(valid(goal,value))return value;
  }catch{}
  return spec[goal].initial;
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

/** `current` is the value in force; the field follows it until the owner types. */
function GoalInput({goal,current,note,unsaved,write}:{goal:Goal;current:number;note?:string;unsaved?:boolean;write:(value:number)=>Promise<void>|void}){
  const [draft,setDraft]=useState<string|null>(null),[error,setError]=useState("");
  async function save(enter:boolean){
    // Enter also saves an untouched value that Jarvis does not have yet; leaving the field does not.
    if(draft===null&&!(enter&&unsaved))return;
    const typed=draft??String(current),value=Number(typed.trim().replace(",","."));
    if(!valid(goal,value)){setError("Use a positive number up to "+number(spec[goal].max)+".");return;}
    try{
      await write(value);
      setDraft(now=>now===draft?null:now);setError("");
    }catch(e){setError(e instanceof Error?e.message:"Could not save this goal.");}
  }
  // The unit is also on the label as data, so Settings can show it outside the field.
  return <label className="chart-goal" data-unit={spec[goal].unit}><span>{label(goal)} <span className="chart-goal__unit">({spec[goal].unit})</span></span>
    <input aria-label={label(goal)+" goal"} inputMode="decimal" value={draft??String(current)}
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
function GoalField({goal}:{goal:Goal}){
  return <GoalInput goal={goal} current={useSyncExternalStore(subscribe,()=>read(goal))} write={value=>keep(goal,value)}/>;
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
  const note=!api||!account?undefined:saved.unsaved?"Not saved to Jarvis yet. Press Enter to save it.":saved.failed?"Could not read Jarvis's goal; showing this PC's.":undefined;
  return <GoalInput goal="Sleep" current={saved.value??local} unsaved={saved.unsaved} note={note} write={write}/>;
}
export function ChartGoals({metric,account}:{metric?:"sleep"|"nutrition";account:string|null}){
  return <section className="chart-goals">
    <p>The sleep goal is saved to Jarvis and shared with your devices; the other chart goals save on this PC. Jarvis uses the shared calorie allowance for today and the shared protein target when available.</p>
    <div>{(Object.keys(spec) as Goal[]).filter(g=>!metric||(metric==="sleep")===(g==="Sleep")).map(g=>g==="Sleep"?<SleepField key={g} account={account}/>:<GoalField key={g} goal={g}/>)}</div>
  </section>;
}

/** A daily chart goal saved on this PC. */
export const useChartGoal=(goal:Exclude<Goal,"Sleep">)=>useSyncExternalStore(subscribe,()=>read(goal));

export const GoalBudget=createContext<Budget|null>(null);
export function GoalBar({goal,value,day}:{goal:Goal|"Protein";value:unknown;day?:string}){
  const budget=useContext(GoalBudget);
  const local=useSyncExternalStore(subscribe,()=>goal==="Protein"?130:read(goal));
  const target=goal==="Protein"?(budget?budget.protein?.targetGrams??local:null):
    goal==="Energy"&&day===(budget?.localDate??localDate(new Date()))?budget?.kcal.allowanceKcal:local;
  if(typeof value!=="number"||!Number.isFinite(value)||!target||target<0)return null;
  const unit=goal==="Protein"?"g":spec[goal].unit;
  const percent=Math.max(0,Math.min(100,100*value/target));
  return <div className="chart-goal-bar">
    <span>{label(goal)} goal · {number(value)} / {number(target)} {unit}</span>
    <div aria-hidden><i style={{width:percent+"%"}}/></div>
  </div>;
}
