import {ChartGoals,GoalBudget,GoalBar} from "../ui/ChartGoals";
import type {ReactNode} from "react";
import type { Note } from "../library/useLibrary";
import { useCallback, useState } from "react";
import { CaretLeft, CaretRight, Barbell, BowlFood, Check, Footprints, Moon, Plus, Scales } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { BodyTrends } from "./BodyTrends";
import { HealthCapture } from "./HealthCapture";
import { HealthReadings } from "./HealthReadings";
import { budgetReport, listReport, localDate, localTime, metrics, monthName, monthReport, number, quantity, sampleBudget, sampleHistory, sampleLifts, sampleMeals, sampleWorkouts, sessions, type Capture, type Workout, type Lift, type Meal, type MealPage, type Metric, type QueryPage } from "./health-data";
import "./desktop-insights.css";
import "./desktop-health.css";

const icons={training:Barbell,steps:Footprints,sleep:Moon,nutrition:BowlFood};
function NutritionBudget({account,children}:{account:string|null;children:ReactNode}) {
  const report=useWorkspaceRead(account,"nutritionBudget",{},sampleBudget,budgetReport);
  const data=report.data;
  return <GoalBudget.Provider value={data??null}>{children}<section className="insight-card health-budget"><header><BowlFood/><h2>Energy budget</h2></header>
    {report.error&&<p role="alert">{report.error}</p>}
    {data?<><small>{new Date(data.localDate+"T12:00:00").toLocaleDateString(undefined,{month:"long",day:"numeric"})}</small>
      <strong className="insight-total">{data.kcal.remainingKcal==null?"—":number(data.kcal.remainingKcal)} <small>kcal remaining</small></strong>
      {([["Resting","restingKcal"],["Active","activeKcal"],["Deficit target","deficitKcal"],["Allowance","allowanceKcal"],["Logged","eatenKcal"]] as const).map(([label,key])=><div className="insight-pair" key={key}><span>{label}</span><strong>{data.kcal[key]==null?"—":number(data.kcal[key])+" kcal"}</strong></div>)}
      {data.protein&&<><div className="insight-pair"><span>Protein remaining</span><strong>{data.protein.remainingGrams===null?"—":(data.protein.state==="partial"?"Up to ":"")+number(data.protein.remainingGrams)+" g"}</strong></div>
        {data.protein.unknownProteinMeals>0&&<small>Some logged meals have no protein measurement.</small>}</>}</>:report.loading&&<p role="status">Loading budget…</p>}
  </section></GoalBudget.Provider>;
}
import type { Period } from "./health-data";
import type { HealthRoute } from "./HomeActivity";
type Range = {period:Period; date:string};
function PeriodReadings({metric,range,account,onChange}:{
  metric:Metric;range:Range;account:string|null;onChange:(next:Range)=>void;
}){
  const {period,date}=range;
  const start=new Date(date+"T12:00:00");
  if(period==="Week")start.setDate(start.getDate()-(start.getDay()+6)%7);
  if(period==="Month")start.setDate(1);
  const end=new Date(start);
  if(period==="Week")end.setDate(end.getDate()+6);
  if(period==="Month")end.setMonth(end.getMonth()+1,0);
  const today=localDate(new Date());
  const first=localDate(start),last=localDate(end);
  const fmt=new Intl.DateTimeFormat(undefined,{dateStyle:"medium"});
  function move(direction:number){
    const next=new Date(start);
    if(period==="Month")next.setMonth(next.getMonth()+direction);
    else next.setDate(next.getDate()+direction*(period==="Week"?7:1));
    onChange({period,date:localDate(next)});
  }
  return <section className="insight-card health-trend" data-metric={metric}>
    <header className="reading-controls">
      <IconButton label="Previous period" onClick={()=>move(-1)}><CaretLeft/></IconButton>
      <h2>{period==="Month"?monthName(first.slice(0,7)):fmt.formatRange(start,end)}</h2>
      <IconButton label="Next period" disabled={last>=today} onClick={()=>move(1)}><CaretRight/></IconButton>
      <Button variant="quiet" onClick={()=>onChange({period,date:today})}>Today</Button>
    </header>
    <HealthReadings key={first+last} metric={metric} month={first.slice(0,7)} account={account} from={first} through={last>today?today:last}/>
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
      {(metric==="sleep"||metric==="nutrition")&&<GoalBar goal={metric==="sleep"?"Sleep":"Energy"} value={quantity(metric,selected)}/>}
      {metric==="training"&&selected.activeKcal!=null&&<small>{number(selected.activeKcal)} workout kcal{selected.measuredWorkouts!=null?" · "+selected.measuredWorkouts+" measured sessions":""}</small>}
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
function TrainingEntry({item,onSaved}:{item:Workout|Lift;onSaved:(message:string)=>void}) {
  const [open,setOpen]=useState(false);
  const label="sessionType" in item?(item.title||sessions[item.sessionType]||item.sessionType):item.exerciseName;
  const date="sessionType" in item?item.startedAt:item.performedAt;
  const summary="sessionType" in item?(item.durationMinutes==null?"":item.durationMinutes+" min")
    :number(item.weightKg)+" kg · "+item.sets+" × "+item.reps;
  return <details className="service-row" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary><span>{label}<small>{localTime(date)}</small></span><strong>{summary}</strong></summary>
    {open&&<div>
      {item.vault==="pending"&&<p>Vault copy pending.</p>}
      <HealthCapture kind={"sessionType" in item?"workout":"lift"} existing={item}
        onClose={()=>setOpen(false)} onSaved={onSaved}/>
    </div>}
  </details>;
}

function TrainingLog({account,onSaved}:{account:string|null;onSaved:(message:string)=>void}){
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
    {workouts.data?.items.map(w=><TrainingEntry key={w.id} item={w} onSaved={onSaved}/>)}
    {workouts.data&&!workouts.data.items.length&&<p>No workouts logged.</p>}</section>
    <section className="insight-card"><h2>Lifts</h2>{(error||lifts.error)&&<p role="alert">{error||lifts.error}</p>}
    {[...(lifts.data?.items??[]),...extra].map(l=><TrainingEntry key={l.id} item={l} onSaved={onSaved}/>)}
    {lifts.data&&!lifts.data.items.length&&<p>No lifts logged.</p>}{cursor!=null&&<Button disabled={busy} onClick={()=>void more()}>Earlier lifts</Button>}</section></>;
}
import { mobileLog } from "../library/gym-note";
function GymNotes({notes,open}:{notes:Note[];open:(path:string,directory:string)=>void}) {
  const [limit,setLimit]=useState(16);
  const logs=notes.filter(n=>mobileLog.test(n.id)).sort((a,b)=>b.id.localeCompare(a.id));
  if(!logs.length)return null;
  return <section className="insight-card">
    <h2>Gym notes</h2>
    {logs.slice(0,limit).map(n=>{
      const [,date,hour,minute,kind]=n.id.match(mobileLog)!;
      return <Button key={n.id} variant="row" onClick={()=>open(n.id,n.folder)}>
        <span className="library-row-text"><strong>{sessions[kind]??n.title}</strong>
          <small>{localTime(date+"T"+hour+":"+minute)}</small></span><CaretRight size={15}/>
      </Button>;
    })}
    {logs.length>limit&&<Button variant="quiet" onClick={()=>setLimit(limit+16)}>Earlier gym notes</Button>}
  </section>;
}
export function DesktopHealth({account,notes,open,initial}:{initial?:HealthRoute;account:string|null;notes:Note[];open:(path:string,directory:string)=>void}){
  const [metric,setMetric]=useState<Metric|"body">(initial?.metric??"training"),[capture,setCapture]=useState<Capture|null>(null);
  const [version,setVersion]=useState(0),[receipt,setReceipt]=useState("");
  const [periods,setPeriods]=useState<Partial<Record<Metric,Range>>>(()=>initial?{[initial.metric]:{period:initial.period,date:localDate(new Date())}}:{});
  const range:Range=(metric!=="body"&&periods[metric])||{period:"All",date:localDate(new Date())};
  const select=(next:Range)=>setPeriods(old=>({...old,[metric]:next}));
  const trend=metric==="body"?<BodyTrends account={account}/>:range.period!=="All"?<PeriodReadings metric={metric} range={range} onChange={select} account={account}/>:<Trend key={metric} account={account} metric={metric}/>;
  const activeSection=metric==="training"?"Training log":metric==="body"?"Body measurements":metrics[metric].label;
  return <div className="insights-page health-page"><div className="health-toolbar"><div role="group" aria-label="Health metrics">
    {(Object.keys(metrics) as Metric[]).map(key=>{const Icon=icons[key];return <Button key={key} variant="quiet" aria-pressed={key===metric} onClick={()=>setMetric(key)}><Icon size={18}/>{metrics[key].label}</Button>;})}<Button variant="quiet" aria-pressed={metric==="body"} onClick={()=>setMetric("body")}><Scales size={18}/>Body</Button></div>
    <div role="group" aria-label="Log health entry">{(["meal","workout","lift"] as const).map(kind=><Button variant="quiet" key={kind} aria-pressed={capture===kind} onClick={()=>{setReceipt("");setCapture(kind);}}><Plus size={14}/>Log {kind}</Button>)}</div></div>
    {capture&&<HealthCapture account={account} key={capture} kind={capture} onClose={()=>setCapture(null)} onSaved={msg=>{setCapture(null);setReceipt(msg);setMetric(capture==="meal"?"nutrition":"training");setVersion(n=>n+1);}}/>}
    {receipt&&<div role="status" className="health-receipt"><Check size={17}/>{receipt}</div>}
    {metric!=="body"&&<div className="reading-periods" role="group" aria-label={metrics[metric].label+" period"}>
      {(["Day","Week","Month","All"] as const).map(period=><Button key={period} variant="quiet" aria-pressed={range.period===period} onClick={()=>select({...range,period})}>{period}</Button>)}
    </div>}
    {(metric==="sleep"||metric==="nutrition")&&<details className="service-row" key={metric}><summary>Chart goals</summary><ChartGoals metric={metric}/></details>}
    <div className="health-grid" aria-label={activeSection} key={version}>{metric==="nutrition"?<NutritionBudget account={account}>{trend}</NutritionBudget>:trend}
    {metric==="nutrition"&&<MealLog account={account}/>}{metric==="training"&&<GymNotes notes={notes} open={open}/>}{metric==="training"&&<TrainingLog account={account} onSaved={message=>{setReceipt(message);setVersion(n=>n+1);}}/>}</div>
  </div>;
}
