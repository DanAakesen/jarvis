import { useEffect, useRef, useState } from "react";
import {GoalBar} from "../ui/ChartGoals";
import { ResultChart } from "./ResultChart";
import { Button } from "../ui/Controls";
import { type Row, sources, dayKey, localDate, number, type Metric, type QueryPage } from "./health-data";

const qty=(v:unknown,unit:string)=>typeof v==="number"?number(v)+" "+unit:"—";
function rowValue(metric:Metric,r:Row){
  switch(metric){
    case "training": return typeof r.duration_seconds==="number"?number(r.duration_seconds/60)+" min":"—";
    case "nutrition": return qty(r.energy_kcal,"kcal");
    case "steps": return qty(r.value ?? r.avg_value,"steps");
    case "sleep": return qty(r.total_sleep_hours??r.asleep_hours,"h");
  }
}
function sampleRows(metric:Metric,date:string):QueryPage<Row> {
  const values:Record<Metric,Row>={training:{id:"example",avg_heart_rate:123,max_heart_rate:136,active_energy_value:241,active_energy_unit:"kcal",workout_type:"Cardio",duration_seconds:1800},steps:{value:7140},sleep:{total_sleep_hours:7.3},nutrition:{energy_kcal:2020}};
  return {status:"available",coverage:{hasMore:false},items:[{...values[metric],[dayKey[metric]]:date}]};
}
function HeartRate({id}:{id:string}) {
  const [points,setPoints]=useState<{x:string;y:number|null}[]>();
  const [error,setError]=useState("");
  const [partial,setPartial]=useState(false);
  useEffect(()=>{
    let live=true;
    async function load(){
      const api=window.jarvisWindow;
      if(!api) {
        setPoints(Array.from({length:30},(_,i)=>({x:String(i+1),y:Math.round(117+16*Math.sin(i/5)+i*0.4)})));
        return;
      }
      const minutes=new Map<number,number>();
      let cursor:unknown;
      for(let page=0;page<15;page++){
        const report=await api.workspace<QueryPage<Row>>("healthQuery",{
          source:"daily.health.heart-rate", workoutId:id, metric:"heart_rate", limit:100, cursor,
        });
        if(!live)return;
        for(const r of report.items){
          const minute=Math.floor(Date.parse(String(r.sample_minute))/60000);
          if(Number.isFinite(minute)&&typeof r.avg_value==="number")minutes.set(minute,r.avg_value);
        }
        cursor=report.coverage.hasMore?report.coverage.next:undefined;
        if(!cursor)break;
      }
      if(!minutes.size){setPoints([]);return;}
      const start=Math.min(...minutes.keys()), span=Math.max(...minutes.keys())-start+1;
      setPartial(!!cursor||span>1500);
      setPoints(Array.from({length:Math.min(span,1500)},(_,i)=>({x:String(i+1),y:minutes.get(start+i)??null})));
    }
    void load().catch(e=>{if(live)setError(e instanceof Error?e.message:"Could not load heart rate.");});
    return ()=>{live=false;};
  },[id]);
  if(error)return <p role="alert">{error}</p>;
  if(!points)return <p role="status">Loading heart rate…</p>;
  if(!points.length)return <p>No heart rate recorded.</p>;
  return <><ResultChart unit="bpm" xLabel="Minute from first sample" data={{kind:"line",series:[{name:"Heart rate",points}]}}/>
    {partial&&<small>Showing part of this session.</small>}</>;
}

function Reading({metric,row:r}:{metric:Metric;row:Row}) {
  const [expanded,setExpanded]=useState(false);
  const day=String(r[dayKey[metric]]??"").slice(0,10);
  const title=metric==="training"?String(r.workout_type??"Workout").replaceAll("_"," "):day;
  const summary=<><span>{title}{metric==="training"&&<small>{day}</small>}</span><strong>{rowValue(metric,r)}</strong></>;
  if(metric==="steps")return <div className="insight-pair">{summary}</div>;
  const fields: [string,unknown,string][] = metric==="sleep"
    ? [["Deep",r.deep_hours,"h"],["REM",r.rem_hours,"h"],["Light",r.light_hours??r.core_hours,"h"],["Awake",r.awake_hours,"h"]]
    : metric==="nutrition"
      ? [["Protein",r.protein_grams,"g"],["Carbohydrates",r.carbohydrates_grams,"g"],["Fat",r.fat_grams,"g"]]
      : [["Active energy",r.active_energy_value,String(r.active_energy_unit??"")],["Average heart rate",r.avg_heart_rate,"bpm"],["Peak heart rate",r.max_heart_rate,"bpm"]];
  return <details className="service-row" onToggle={e=>setExpanded(e.currentTarget.open)}>
    <summary>{summary}</summary>
    {expanded&&<div>{fields.map(([label,value,unit])=><div className="insight-pair" key={label}><span>{label}</span><strong>{qty(value,unit)}</strong></div>)}
      {metric==="sleep"&&<GoalBar goal="Sleep" value={r.total_sleep_hours??r.asleep_hours}/>}
      {metric==="nutrition"&&<>
        <GoalBar goal="Energy" day={day} value={r.energy_kcal}/>
        <GoalBar goal="Protein" value={r.protein_grams}/>
        <GoalBar goal="Carbohydrates" value={r.carbohydrates_grams}/>
        <GoalBar goal="Fat" value={r.fat_grams}/>
      </>}
      {metric==="training"&&r.id&&<HeartRate id={String(r.id)}/>}</div>}
  </details>;
}

export function HealthReadings({account,metric,month,from,through}:{account:string|null;metric:Metric;month:string;from?:string;through?:string}){
  const [rows,setRows]=useState<Row[]>([]),[next,setNext]=useState<unknown>(null),[busy,setBusy]=useState(true),[error,setError]=useState("");
  const generation=useRef(0);
  async function load(cursor?:unknown){
    const run=++generation.current;
    setBusy(true);setError("");
    try{
      const api=window.jarvisWindow;
      if(api&&!account)throw new Error("Sign in to load your readings.");
      const startDate=from ?? month+"-01",last=new Date(startDate+"T12:00:00");last.setMonth(last.getMonth()+1,0);
      const page=api?await api.workspace<QueryPage<Row>>("healthQuery",{source:sources[metric],startDate,endDate:through??localDate(last),limit:100,...(metric==="steps"?{metric:"step_count"}:{}),...(cursor?{cursor}:{})}):sampleRows(metric,startDate);
      if(!Array.isArray(page?.items)||!page.coverage||page.coverage.hasMore&&!page.coverage.next)throw new Error("Could not read all the entries for this period.");
      if(run===generation.current){
        setRows(old=>cursor?[...old,...page.items]:page.items);setNext(page.coverage.hasMore?page.coverage.next:null);
        if(page.status!=="available"&&page.status!=="empty"&&!page.items.length)setError("This data source is "+page.status+".");
      }
    }catch(e){if(run===generation.current)setError(e instanceof Error?e.message:"Could not read this history.");}
    finally{if(run===generation.current)setBusy(false);}
  }
  useEffect(()=>{setRows([]);setNext(null);void load();return ()=>{generation.current++;};},[account,metric,month,from,through]);
  return <div className="health-readings">{rows.map((r,i)=><Reading metric={metric} row={r} key={String(r.id??r[dayKey[metric]])+"-"+i}/>)}
    {error&&<p role="alert">{error} <Button variant="quiet" onClick={()=>void load(next)}>Retry</Button></p>}
    {busy&&<p role="status">Loading entries…</p>}{!busy&&!error&&!rows.length&&<p>No entries for this period.</p>}
    {next!=null&&!error&&<Button disabled={busy} onClick={()=>void load(next)}>More entries</Button>}</div>;
}
