import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/Controls";
import { localDate, number, type Metric, type QueryPage } from "./health-data";

type Row=Record<string,string|number|null>;
const sources={training:"daily.health.workouts",steps:"daily.health.metrics",sleep:"daily.health.sleep",nutrition:"daily.nutrition.days"};
const dayKey={training:"workout_date",steps:"metric_date",sleep:"sleep_date",nutrition:"meal_date"};
const qty=(v:unknown,unit:string)=>typeof v==="number"?number(v)+" "+unit:"—";
function rowValue(metric:Metric,r:Row){
  switch(metric){
    case "training": return typeof r.duration_seconds==="number"?number(r.duration_seconds/60)+" min":"—";
    case "nutrition": return qty(r.energy_kcal,"kcal");
    case "steps": return qty(r.value,"steps");
    case "sleep": return qty(r.total_sleep_hours??r.asleep_hours,"h");
  }
}
function sampleRows(metric:Metric,month:string):QueryPage<Row> {
  const values:Record<Metric,Row>={training:{workout_type:"Cardio",duration_seconds:1800},steps:{value:7140},sleep:{total_sleep_hours:7.3},nutrition:{energy_kcal:2020}};
  return {status:"available",coverage:{hasMore:false},items:[{...values[metric],[dayKey[metric]]:month+"-01"}]};
}
export function HealthReadings({account,metric,month}:{account:string|null;metric:Metric;month:string}){
  const [rows,setRows]=useState<Row[]>([]),[next,setNext]=useState<unknown>(null),[busy,setBusy]=useState(true),[error,setError]=useState("");
  const generation=useRef(0);
  async function load(cursor?:unknown){
    const run=++generation.current;
    setBusy(true);setError("");
    try{
      const api=window.jarvisWindow;
      if(api&&!account)throw new Error("Sign in to load your readings.");
      const startDate=month+"-01",last=new Date(startDate+"T12:00:00");last.setMonth(last.getMonth()+1,0);
      const page=api?await api.workspace<QueryPage<Row>>("healthQuery",{source:sources[metric],startDate,endDate:localDate(last),limit:100,...(metric==="steps"?{metric:"step_count"}:{}),...(cursor?{cursor}:{})}):sampleRows(metric,month);
      if(!Array.isArray(page?.items)||!page.coverage||page.coverage.hasMore&&!page.coverage.next)throw new Error("Could not read all the entries for this month.");
      if(run===generation.current){
        setRows(old=>cursor?[...old,...page.items]:page.items);setNext(page.coverage.hasMore?page.coverage.next:null);
        if(page.status!=="available"&&page.status!=="empty"&&!page.items.length)setError("This data source is "+page.status+".");
      }
    }catch(e){if(run===generation.current)setError(e instanceof Error?e.message:"Could not read this history.");}
    finally{if(run===generation.current)setBusy(false);}
  }
  useEffect(()=>{setRows([]);setNext(null);void load();return ()=>{generation.current++;};},[account,metric,month]);
  return <div className="health-readings">{rows.map((r,i)=><div className="insight-pair" key={String(r.id??r[dayKey[metric]])+"-"+i}><span>{String(r[dayKey[metric]]??"").slice(0,10)}{metric==="training"&&<small>{r.workout_type}</small>}</span><strong>{rowValue(metric,r)}</strong></div>)}
    {error&&<p role="alert">{error} <Button variant="quiet" onClick={()=>void load(next)}>Retry</Button></p>}
    {busy&&<p role="status">Loading entries…</p>}{!busy&&!error&&!rows.length&&<p>No entries for this month.</p>}
    {next!=null&&!error&&<Button disabled={busy} onClick={()=>void load(next)}>More entries</Button>}</div>;
}
