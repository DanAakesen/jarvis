import { useCallback, useState } from "react";
import { Barbell, BowlFood, Check, Footprints, Moon, Plus, Scales } from "@phosphor-icons/react";
import { Button } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { BodyTrends } from "./BodyTrends";
import { HealthCapture } from "./HealthCapture";
import { HealthReadings } from "./HealthReadings";
import { budgetReport, listReport, localTime, metrics, monthName, monthReport, number, quantity, sampleBudget, sampleHistory, sampleLifts, sampleMeals, sampleWorkouts, sessions, type Capture, type Lift, type Meal, type MealPage, type Metric, type QueryPage } from "./health-data";
import "./desktop-insights.css";
import "./desktop-health.css";

const icons={training:Barbell,steps:Footprints,sleep:Moon,nutrition:BowlFood};
function NutritionBudget({account}:{account:string|null}) {
  const report=useWorkspaceRead(account,"nutritionBudget",{},sampleBudget,budgetReport);
  const data=report.data;
  return <section className="insight-card health-budget"><header><BowlFood/><h2>Energy budget</h2></header>
    {report.error&&<p role="alert">{report.error}</p>}
    {data?<><small>{new Date(data.localDate+"T12:00:00").toLocaleDateString(undefined,{month:"long",day:"numeric"})}</small>
      <strong className="insight-total">{data.kcal.remainingKcal==null?"—":number(data.kcal.remainingKcal)} <small>kcal remaining</small></strong>
      {([["Resting","restingKcal"],["Active","activeKcal"],["Deficit target","deficitKcal"],["Allowance","allowanceKcal"],["Logged","eatenKcal"]] as const).map(([label,key])=><div className="insight-pair" key={key}><span>{label}</span><strong>{data.kcal[key]==null?"—":number(data.kcal[key])+" kcal"}</strong></div>)}</>:report.loading&&<p role="status">Loading budget…</p>}
  </section>;
}
function Trend({metric,account}:{metric:Metric;account:string|null}) {
  const preview=useCallback(()=>sampleHistory(metric),[metric]);
  const report=useWorkspaceRead(account,"healthHistory",{metric},preview,monthReport);
  const [picked,setPicked]=useState<string|null>(null);
  const [showRows,setShowRows]=useState(false);
  const rows=report.data?.months??[];
  const selected=rows.find(m=>m.month===picked)??rows.at(-1);
  const max=Math.max(1,...rows.map(m=>quantity(metric,m)));
  const Icon=icons[metric],info=metrics[metric];
  return <section className="insight-card health-trend" data-metric={metric}><header><Icon/><h2>{info.label}</h2></header>
    {report.error&&<p role="alert">{report.error} <Button variant="quiet" onClick={report.refresh}>Retry</Button></p>}
    {selected?<><div className="health-period">{monthName(selected.month)}</div>
      <strong className="insight-total">{number(quantity(metric,selected))} <small>{info.unit}{metric==="training"?"":" / "+(metric==="sleep"?"night":"day")}</small></strong>
      <div className="health-chart-scroll"><div className="health-chart" role="group" aria-label="Monthly history">
        {rows.map(m=><button type="button" key={m.month} aria-pressed={selected.month===m.month} aria-label={monthName(m.month)+", "+number(quantity(metric,m))+" "+info.unit} onClick={()=>setPicked(m.month)}>
          <span><i style={{height:Math.max(1,quantity(metric,m)/max*100)+"%"}}/></span><small>{monthName(m.month,true)}</small></button>)}</div></div>
      <div className="insight-pair"><span>{selected.days} recorded {metric==="sleep"?"night":"day"}{selected.days===1?"":"s"}</span><Button variant="quiet" aria-expanded={showRows} onClick={()=>setShowRows(!showRows)}>{showRows?"Hide entries":"View entries"}</Button></div>
      {showRows&&<HealthReadings key={selected.month} account={account} metric={metric} month={selected.month}/>}</>
      :report.loading?<p role="status">Loading history…</p>:!report.error&&<p>No {info.label.toLowerCase()} history yet.</p>}
  </section>;
}
function MealLog({account}:{account:string|null}) {
  const report=useWorkspaceRead(account,"mealLog",{},sampleMeals,listReport);
  const [extra,setExtra]=useState<Meal[]>([]),[next,setNext]=useState<MealPage["next"]>();
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const cursor=next===undefined?report.data?.next:next;
  async function more(){
    if(!cursor||!window.jarvisWindow||busy)return;
    setBusy(true);setError("");
    try {
      const page=await window.jarvisWindow.workspace<MealPage>("mealLog",{beforeAt:cursor.occurredAt,beforeId:cursor.id});
      if(!listReport(page))throw new Error("Could not read meal history.");
      setExtra(old=>[...old,...page.items]);setNext(page.next??null);
    }catch(e){setError(e instanceof Error?e.message:"Could not load earlier meals.");}finally{setBusy(false);}
  }
  const meals=[...(report.data?.items??[]),...extra];
  return <section className="insight-card"><h2>Meals</h2>{(error||report.error)&&<p role="alert">{error||report.error}</p>}
    {meals.map(m=><details className="service-row" key={m.id}><summary><span>{m.name}</span><small>{m.kcal==null?"—":number(m.kcal)+" kcal"}</small></summary><div>{localTime(m.occurredAt)}{([["Protein","protein"],["Carbohydrates","carbs"],["Fat","fat"]] as const).map(([label,k])=>m[k]!=null&&<p key={k}>{label} · {number(m[k])} g</p>)}</div></details>)}
    {report.loading?<p>Loading meals…</p>:!meals.length&&!report.error&&<p>No meals logged.</p>}
    {cursor&&<Button disabled={busy} onClick={()=>void more()}>Earlier meals</Button>}
  </section>;
}
function TrainingLog({account}:{account:string|null}){
  const workouts=useWorkspaceRead(account,"workoutLog",{limit:"50"},sampleWorkouts,listReport);
  const lifts=useWorkspaceRead(account,"healthQuery",{source:"daily.health.lifts"},sampleLifts,listReport);
  const [extra,setExtra]=useState<Lift[]>([]),[next,setNext]=useState<unknown>(undefined);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const cursor=next===undefined?lifts.data?.coverage.next:next;
  async function more() {
    if(!cursor||busy||!window.jarvisWindow)return;
    setBusy(true);setError("");
    try{const p=await window.jarvisWindow.workspace<QueryPage<Lift>>("healthQuery",{source:"daily.health.lifts",cursor});
      if(!listReport(p)||!p.coverage)throw new Error("Could not read lift history.");
      setExtra(old=>[...old,...p.items]);setNext(p.coverage.hasMore?p.coverage.next:null);
    }catch(e){setError(e instanceof Error?e.message:"Could not load more lifts.");}finally{setBusy(false);}
  }
  return <><section className="insight-card"><h2>Workout log</h2>{workouts.error&&<p role="alert">{workouts.error}</p>}
    {workouts.data?.items.map(w=><details className="service-row" key={w.id}><summary>{w.title||sessions[w.sessionType]||w.sessionType}<small>{w.durationMinutes!=null?w.durationMinutes+" min":localTime(w.startedAt)}</small></summary><div>{localTime(w.startedAt)}{w.note&&<p>{w.note}</p>}{w.vault==="pending"&&<p>Vault copy pending.</p>}</div></details>)}
    {workouts.data&&!workouts.data.items.length&&<p>No workouts logged.</p>}</section>
    <section className="insight-card"><h2>Lifts</h2>{(error||lifts.error)&&<p role="alert">{error||lifts.error}</p>}
    {[...(lifts.data?.items??[]),...extra].map(l=><div className="insight-pair" key={l.id}><span>{l.exerciseName}<small>{localTime(l.performedAt)}</small></span><strong>{number(l.weightKg)} kg · {l.sets} × {l.reps}</strong></div>)}
    {lifts.data&&!lifts.data.items.length&&<p>No lifts logged.</p>}{cursor!=null&&<Button disabled={busy} onClick={()=>void more()}>Earlier lifts</Button>}</section></>;
}
export function DesktopHealth({account}:{account:string|null}){
  const [metric,setMetric]=useState<Metric|"body">("training"),[capture,setCapture]=useState<Capture|null>(null);
  const [version,setVersion]=useState(0),[receipt,setReceipt]=useState("");
  const activeSection=metric==="training"?"Training log":metric==="body"?"Body measurements":metrics[metric].label;
  return <div className="insights-page health-page"><div className="health-toolbar"><div role="group" aria-label="Health metrics">
    {(Object.keys(metrics) as Metric[]).map(key=>{const Icon=icons[key];return <Button key={key} variant="quiet" aria-pressed={key===metric} onClick={()=>setMetric(key)}><Icon size={18}/>{metrics[key].label}</Button>;})}<Button variant="quiet" aria-pressed={metric==="body"} onClick={()=>setMetric("body")}><Scales size={18}/>Body</Button></div>
    <div role="group" aria-label="Log health entry">{(["meal","workout","lift"] as const).map(kind=><Button variant="quiet" key={kind} aria-pressed={capture===kind} onClick={()=>{setReceipt("");setCapture(kind);}}><Plus size={14}/>Log {kind}</Button>)}</div></div>
    {capture&&<HealthCapture key={capture} kind={capture} onClose={()=>setCapture(null)} onSaved={msg=>{setCapture(null);setReceipt(msg);setMetric(capture==="meal"?"nutrition":"training");setVersion(n=>n+1);}}/>}
    {receipt&&<div role="status" className="health-receipt"><Check size={17}/>{receipt}</div>}
    <div className="health-grid" aria-label={activeSection} key={version}>{metric==="body"?<BodyTrends account={account}/>:<Trend key={metric} account={account} metric={metric}/>}
    {metric==="nutrition"&&<><NutritionBudget account={account}/><MealLog account={account}/></>}{metric==="training"&&<TrainingLog account={account}/>}</div>
  </div>;
}
