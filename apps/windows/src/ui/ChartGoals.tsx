import {GoalEdits} from "./goal-edits";
import {PageReadContext} from "./useWorkspaceRead";
import {useContext,useEffect,useRef,useState,useSyncExternalStore} from "react";
import {number} from "../chat/health-data";
import {parseSleepGoal,readSleepGoal,saveSleepGoal,sleepGoalConflict} from "../health/health-math.mjs";
import {useHomeRead} from "../home/useHomeRead";

// Calories and protein come from Settings → Nutrition targets, so only goals without a server target live here.
const spec={
  Sleep:{unit:"h",max:24},
  Carbohydrates:{unit:"g",max:2000},
  Fat:{unit:"g",max:2000}
};
type Goal=keyof typeof spec;
const key=(goal:Goal)=>"jarvis.chart-goal."+goal;
/** Only sleep may be zero; the others are cleared by emptying the field. */
function parse(goal:Goal,text:string|null){
  if(goal==="Sleep")return parseSleepGoal(text);
  const value=Number((text??"").trim().replace(",","."));
  return value>0&&value<=spec[goal].max?value:null;
}
/** A goal the owner saved on this PC; null when never set. */
function read(goal:Goal):number|null{
  try{return parse(goal,localStorage.getItem(key(goal)));}catch{return null;}
}
function subscribe(fn:()=>void){
  window.addEventListener("chart-goal",fn);
  return ()=>window.removeEventListener("chart-goal",fn);
}
type SleepTarget={targets:{sleepHours:number|null}};
const noServer=():SleepTarget=>({targets:{sleepHours:null}});
const sleepReport=(value:SleepTarget)=>{
  const hours=value?.targets?.sleepHours;
  return hours===null||typeof hours==="number"&&hours>=0&&hours<=24;
};

/** The sleep goal Jarvis holds, so every device measures against the same one. */
function useSavedSleepGoal(account:string|null){
  const read=useHomeRead<SleepTarget>(account,"sleepTarget",{},noServer,sleepReport);
  const reads=useContext(PageReadContext);
  const slot=reads.key(account,"sleepTarget","{}");
  const current=useSyncExternalStore(reads.subscribeSleep,()=>reads.peek(slot,sleepReport))??read.data;
  const refresh=useRef(read.refresh);
  refresh.current=read.refresh;
  useEffect(()=>{
    // Another device may have changed the goal, so it is read again on focus and on a page's Refresh.
    const again=()=>refresh.current();
    window.addEventListener("sleep-goal-read",again);
    window.addEventListener("focus",again);
    return ()=>{window.removeEventListener("sleep-goal-read",again);window.removeEventListener("focus",again);};
  },[]);
  return {value:current?.targets.sleepHours??null,unsaved:current?.targets.sleepHours===null,failed:!!read.error&&!current};
}
export const refreshSleepGoal=()=>window.dispatchEvent(new Event("sleep-goal-read"));
/** The one sleep goal every chart and the Settings field use: Jarvis's, with no stand-in when it is unset or cannot be
 *  read. A goal saved on this PC applies only in the browser preview, which has no Jarvis. */
function useSleepSources(account:string|null){
  const local=useSyncExternalStore(subscribe,()=>read("Sleep")),saved=useSavedSleepGoal(account);
  const shared=!!window.jarvisWindow&&!!account;
  return {local,saved,value:shared?saved.value:local,unavailable:shared&&saved.failed};
}
export const useSleepGoal=(account:string|null)=>useSleepSources(account).value;
export const useSleepTarget=(account:string|null)=>useSleepSources(account);

/** `current` is the value in force, or null when unset; the field follows it until the owner types. `clear` unsets it. */
function GoalInput({goal,current,note,unsaved,write,clear,begin,invalid,empty="Unset"}:{goal:Goal;current:number|null;note?:string;unsaved?:boolean;write:(value:number,enter:boolean)=>Promise<void>|void;clear?:()=>void;begin?:()=>void;invalid?:string;empty?:string}){
  const [draft,setDraft]=useState<string|null>(null),[error,setError]=useState("");
  const shown=current===null?"":String(current);
  const [edits]=useState(()=>new GoalEdits());
  function save(enter:boolean){
    // Enter also saves an untouched value that Jarvis does not have yet; leaving the field does not.
    if(draft===null&&!(enter&&unsaved))return;
    const typed=(draft??shown).trim(),value=parse(goal,typed);
    if(!typed&&(clear||current===null)){
      try{clear?.();setDraft(null);setError("");}
      catch(e){setError(e instanceof Error?e.message:"Could not save this goal.");}
      return;
    }
    if(value===null){setError(invalid??"Use a positive number up to "+number(spec[goal].max)+".");return;}
    void edits.save(enter?"enter":"blur",()=>write(value,enter),()=>{setDraft(null);setError("");},e=>{
      setDraft(typed);setError(e instanceof Error?e.message:"Could not save this goal.");
    });
  }
  // The unit is also on the label as data, so Settings can show it outside the field.
  return <label className="chart-goal" data-unit={spec[goal].unit}><span>{goal} <span className="chart-goal__unit">({spec[goal].unit})</span></span>
    <input aria-label={goal+" goal"} inputMode="decimal" placeholder={empty} value={draft??shown}
      aria-invalid={!!error} onChange={e=>{edits.changed();if(draft===null)begin?.();setDraft(e.target.value);setError("");}} onBlur={()=>void save(false)}
      onKeyDown={e=>{
        if(e.key==="Enter"){e.preventDefault();void save(true);}
        if(e.key==="Escape"){e.stopPropagation();edits.changed();setDraft(null);setError("");}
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
  const {local,saved,value:current,unavailable}=useSleepSources(account);
  const api=window.jarvisWindow,reads=useContext(PageReadContext);
  const seen=useRef<number|null>(null),warned=useRef<number|null>(null);
  const begin=()=>{seen.current=saved.value;warned.current=null;};
  async function write(value:number,enter:boolean){
    if(!api||!account){keep("Sleep",value);return;}
    if(!reads.goalSaved)return; // A queued edit belongs only to its original account.
    // An untouched value is only offered while Jarvis holds no goal.
    if(enter&&saved.unsaved&&warned.current===null)seen.current=null;
    let shared:number|null;
    try{shared=await readSleepGoal(api);}
    catch{throw new Error("Not saved. Jarvis's sleep goal is unavailable right now; try again.");}
    if(!reads.goalSaved)return; // The signed-in account changed during the preflight read.
    // A goal set elsewhere in the meantime is replaced only after the owner has read about it and pressed Enter.
    if(sleepGoalConflict(seen.current,shared,value)&&!(enter&&warned.current===shared)){
      warned.current=shared;
      reads.goalSaved(shared);
      throw new Error("Jarvis now has "+shared+" h, set elsewhere. Press Enter to replace it.");
    }
    // Already stored, such as an unconfirmed save that did arrive: nothing to send.
    const {hours,message}=shared===value?{hours:value,message:undefined}:await saveSleepGoal(api,value,()=>!!reads.goalSaved);
    if(hours!==undefined)reads.goalSaved?.(hours);
    if(message)throw new Error(message);
    // The owner service keeps the shared goal encrypted. Never offer it as a different account’s local draft.
    seen.current=hours!;
  }
  const offered=!!api&&!!account&&saved.unsaved&&local!==null;
  const note=!api||!account?undefined:offered?"Not saved to Jarvis yet. Press Enter to save it.":saved.failed?"Could not read Jarvis's goal.":undefined;
  // Jarvis keeps a shared goal once set, so only a goal saved on this PC alone can be emptied, and not while Jarvis cannot be read.
  return <GoalInput goal="Sleep" current={offered?local:current} empty={unavailable?"Unavailable":"Unset"} unsaved={offered} note={note} write={write} begin={begin}
    clear={saved.value===null&&!unavailable?()=>forget("Sleep"):undefined} invalid="Use a number from 0 to 24. A shared goal cannot be cleared."/>;
}
export function ChartGoals({metric,account}:{metric?:"sleep"|"nutrition";account:string|null}){
  return <section className="chart-goals">
    <p>The sleep goal is saved to Jarvis and shared with your devices; carbohydrate and fat goals save on this PC. Calories and protein follow your Nutrition targets.</p>
    <div>{(Object.keys(spec) as Goal[]).filter(g=>!metric||(metric==="sleep")===(g==="Sleep")).map(g=>g==="Sleep"?<SleepField key={account??g} account={account}/>:<GoalField key={g} goal={g}/>)}</div>
  </section>;
}

/** A daily chart goal saved on this PC; null when unset. */
export const useChartGoal=(goal:Exclude<Goal,"Sleep">)=>useSyncExternalStore(subscribe,()=>read(goal));
