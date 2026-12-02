import { useCallback, useState } from "react";
import { Barbell, Footprints, Moon, BowlFood } from "@phosphor-icons/react";
import { Button } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { dayKey, sources, type Period, type Row, metrics, type Metric, type QueryPage, localDate, number, listReport } from "./health-data";

export type HealthRoute={metric:Metric;period:Period};
const icons={training:Barbell,steps:Footprints,sleep:Moon,nutrition:BowlFood};
function value(row:Row,metric:Metric){
  switch(metric){
    case "training": return 1;
    case "sleep": return row.total_sleep_hours??row.asleep_hours;
    case "nutrition": return row.energy_kcal;
    case "steps": return row.value??row.avg_value;
  }
}
function daysInPeriod(period:Period,today:string) {
  const start=new Date(today+"T12:00:00");
  if(period==="Week")start.setDate(start.getDate()-(start.getDay()+6)%7);
  if(period==="Month")start.setDate(1);
  const days=[];
  while(localDate(start)<=today){
    days.push(localDate(start));start.setDate(start.getDate()+1);
  }
  return days;
}
function sample(days:string[],metric:Metric):QueryPage<Row>{
  return {coverage:{hasMore:false},status:"available",items:days.map((day,i)=>({
    [dayKey[metric]]:day,value:5700+i*572,total_sleep_hours:6.8+(i%4)*0.45,energy_kcal:1950+(i%4)*110,
  }))};
}
type Props={account:string|null;today:string;open:(route:HealthRoute)=>void};
function Summary({metric,period,today,account,open}:Props&HealthRoute){
  const preview=useCallback(()=>sample(daysInPeriod(period,today),metric),[metric,period,today]);
  const days=daysInPeriod(period,today);
  const request:Record<string,string>={source:sources[metric],startDate:days[0],endDate:today};
  if(metric==="steps")request.metric="step_count";
  const read=useWorkspaceRead(account,"healthQuery",request,preview,listReport);
  const byDay=new Map<string,number>();
  for(const row of read.data?.items??[]){
    const day=String(row[dayKey[metric]]).slice(0,10);
    const v=value(row,metric);
    if(typeof v!=="number"||!Number.isFinite(v)||!days.includes(day))continue;
    byDay.set(day,metric==="training"?(byDay.get(day)??0)+1:v);
  }
  const samples=Array.from(byDay.values());
  const sum=samples.reduce((sum,v)=>sum+v,0);
  const max=Math.max(1,...samples);
  const average=metric!=="training"&&period!=="Day";
  const label=metric==="training"?"Synced workouts":metrics[metric].label;
  const Icon=icons[metric];
  const detail=samples.length?number(average?sum/samples.length:sum):"—";
  const unit=metric==="steps"?"":metrics[metric].unit;
  const caption=read.error?"Unavailable":read.loading?"Loading…":!samples.length?"No readings"
    :read.data?.coverage.hasMore?"Partial history":average?"Daily average":"";
  return <Button variant="quiet" className="home-metric" onClick={()=>open({metric,period})}>
    <span><Icon size={18}/>{label}</span>
    <strong>{detail} <small>{samples.length?unit:""}</small></strong>
    {period!=="Day"&&<span className="metric-bars" aria-hidden="true">{days.map(day=>
      <i key={day} data-empty={!byDay.has(day)} style={{height:Math.max(9,100*(byDay.get(day)??0)/max)+"%"}}/>)}</span>}
    {caption&&<small>{caption}</small>}
  </Button>;
}
export function HomeActivity(props:Props){
  const [period,setPeriod]=useState<Period>("Week");
  return <section className="today-card home-metrics">
    <header><h2>Activity</h2>{(["Day","Week","Month"] as const).map(p=>
      <Button key={p} variant="quiet" aria-pressed={p===period} onClick={()=>setPeriod(p)}>{p}</Button>)}</header>
    <div>{(Object.keys(metrics) as Metric[]).map(metric=>
      <Summary key={metric} metric={metric} period={period} {...props}/>)}</div>
  </section>;
}
