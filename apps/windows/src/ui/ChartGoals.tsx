import {createContext,useContext,useState,useSyncExternalStore} from "react";
import {localDate,number,type Budget} from "../chat/health-data";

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
function GoalField({goal}:{goal:Goal}){
  const [text,setText]=useState(()=>String(read(goal))),[error,setError]=useState("");
  function save(){
    const value=Number(text.trim().replace(",","."));
    if(!valid(goal,value)){setError("Use a positive number up to "+number(spec[goal].max)+".");return;}
    try{
      localStorage.setItem(key(goal),String(value));
      window.dispatchEvent(new Event("chart-goal"));setError("");
    }catch{setError("Could not save this goal on this PC.");}
  }
  // The unit is also on the label as data, so Settings can show it outside the field.
  return <label className="chart-goal" data-unit={spec[goal].unit}><span>{label(goal)} <span className="chart-goal__unit">({spec[goal].unit})</span></span>
    <input aria-label={label(goal)+" goal"} inputMode="decimal" value={text}
      aria-invalid={!!error} onChange={e=>{setText(e.target.value);setError("");}} onBlur={save}
      onKeyDown={e=>{
        if(e.key==="Enter"){e.preventDefault();save();}
        if(e.key==="Escape"){e.stopPropagation();setText(String(read(goal)));setError("");}
      }}/>
    {error&&<small role="alert">{error}</small>}
  </label>;
}
export function ChartGoals({metric}:{metric?:"sleep"|"nutrition"}){
  return <section className="chart-goals">
    <p>Daily chart goals save on this PC. Jarvis uses the shared calorie allowance for today and the shared protein target when available.</p>
    <div>{(Object.keys(spec) as Goal[]).filter(g=>!metric||(metric==="sleep")===(g==="Sleep")).map(g=><GoalField key={g} goal={g}/>)}</div>
  </section>;
}

/** A daily chart goal saved on this PC. */
export const useChartGoal=(goal:Goal)=>useSyncExternalStore(subscribe,()=>read(goal));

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
