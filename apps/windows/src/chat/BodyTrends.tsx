import { useEffect, useState } from "react";
import { Button, SelectField } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { localDate, number, type QueryPage } from "./health-data";

type Range={metric_name:string;first_date:string;last_date:string};
type Reading={metric_date:string;value:number|null;unit:string};
const samples=()=>({ranges:[{metric_name:"body_mass",first_date:localDate(new Date(new Date().getFullYear(),0,1)),last_date:localDate(new Date())}]});
const datePattern=/^\d{4}-\d{2}-\d{2}$/;
const valid=(data:{ranges:Range[]})=>Array.isArray(data?.ranges)&&data.ranges.every(r=>typeof r.metric_name==="string"&&datePattern.test(r.first_date)&&datePattern.test(r.last_date)&&r.last_date>=r.first_date);
const label=(s:string)=>({body_mass:"Body mass",weight_body_mass:"Body mass",body_weight:"Body weight",weight:"Weight",body_fat_percentage:"Body fat",lean_body_mass:"Lean body mass"}[s]??s.replaceAll("_"," "));
function dateTitle(v:string){return new Date(v.slice(0,10)+"T12:00:00").toLocaleDateString(undefined,{month:"short",day:"numeric",year:"numeric"});}
function sampleReadings(range:Range):Reading[]{
  return [72.1,72.3,72,71.8,72.2,71.9].map((value,index)=>{
    const date=new Date(range.first_date+"T12:00:00");date.setMonth(index);return {metric_date:localDate(date),value,unit:"kg"};
  }).filter(r=>r.metric_date<=range.last_date);
}
function Readings({range}:{range:Range}){
  const [values,setValues]=useState<Reading[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [version,setVersion]=useState(0),[unit,setUnit]=useState(""),[picked,setPicked]=useState<number|null>(null);
  useEffect(()=>{
    let active=true;setBusy(true);setError("");setPicked(null);
    async function read(){
      const api=window.jarvisWindow;
      if(!api)return sampleReadings(range);
      const readings:Reading[]=[],seen=new Set<string>();
      let cursor:unknown;
      do{
        const page=await api.workspace<QueryPage<Reading>>("healthQuery",{source:"daily.health.metrics",metric:range.metric_name,startDate:range.first_date,endDate:range.last_date,limit:500,...(cursor?{cursor}:{})});
        if(!active)return [];
        if(!Array.isArray(page?.items)||!page.coverage)throw new Error("Could not read the measurement history.");
        readings.push(...page.items);
        cursor=page.coverage.next;
        if(!page.coverage.hasMore)break;
        const key=JSON.stringify(cursor);if(!cursor||seen.has(key))throw new Error("Could not finish paging the measurement history.");
        seen.add(key);
      }while(active);
      return readings;
    }
    void read().then(rows=>{if(active)setValues(rows.filter(r=>typeof r.value==="number"&&Number.isFinite(r.value)&&typeof r.metric_date==="string"&&typeof r.unit==="string").sort((a,b)=>a.metric_date.localeCompare(b.metric_date)));})
      .catch(e=>{if(active)setError(e.message);}).finally(()=>{if(active)setBusy(false);});
    return ()=>{active=false;};
  },[range,version]);
  const units=[...new Set(values.map(r=>r.unit))],currentUnit=units.includes(unit)?unit:units[0];
  const rows=values.filter(r=>r.unit===currentUnit),i=picked!==null&&picked<rows.length?picked:rows.length-1,selected=rows[i];
  const first=Date.parse(rows[0]?.metric_date??""),last=Date.parse(rows.at(-1)?.metric_date??"");
  const min=Math.min(...rows.map(r=>r.value!)),max=Math.max(...rows.map(r=>r.value!));
  const points=rows.map(r=>({x:last===first?300:4+592*(Date.parse(r.metric_date)-first)/(last-first),y:max===min?50:92-84*(r.value!-min)/(max-min)}));
  if(busy)return <p role="status">Loading measurements…</p>;
  if(error)return <p role="alert">{error} <Button variant="quiet" onClick={()=>setVersion(n=>n+1)}>Retry</Button></p>;
  if(!selected)return <p>No measurements in this range.</p>;
  return <>{units.length>1&&<SelectField label="Unit" value={currentUnit} onChange={v=>{setUnit(v);setPicked(null);}}>{units.map(v=><option key={v}>{v}</option>)}</SelectField>}
    <div className="health-period">{dateTitle(selected.metric_date)}</div><strong className="insight-total">{number(selected.value!)} <small>{currentUnit}</small></strong>
    <svg className="trend-plot" viewBox="0 0 600 100" preserveAspectRatio="none" role="img" aria-label={label(range.metric_name)+" from "+dateTitle(rows[0].metric_date)+" to "+dateTitle(rows.at(-1)!.metric_date)}>
      <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" points={points.map(p=>p.x+","+p.y).join(" ")}/>
      <circle cx={points[i].x} cy={points[i].y} r={3} fill="var(--amber)"/>
    </svg>
    <details><summary>{rows.length} {rows.length===1?"measurement":"measurements"}</summary><div className="health-readings">{rows.map((r,j)=><Button variant="row" key={r.metric_date+"-"+j} aria-pressed={i===j} onClick={()=>setPicked(j)}>{dateTitle(r.metric_date)} · {number(r.value!)} {r.unit}</Button>)}</div></details>
  </>;
}
export function BodyTrends({account}:{account:string|null}){
  const catalog=useWorkspaceRead(account,"healthHistory",{metric:"body"},samples,valid);
  const [index,setIndex]=useState("0");
  const ranges=catalog.data?.ranges??[],range=ranges[Number(index)]??ranges[0];
  return <section className="insight-card body-trend"><header><h2>Body measurements</h2>{!!ranges.length&&<SelectField label="Metric and year" value={String(ranges.indexOf(range))} onChange={setIndex}>{ranges.map((r,i)=><option key={r.metric_name+r.first_date} value={i}>{label(r.metric_name)} · {r.first_date.slice(0,4)}</option>)}</SelectField>}</header>
    {catalog.error&&<p role="alert">{catalog.error} <Button onClick={catalog.refresh}>Retry</Button></p>}
    {range?<Readings key={range.metric_name+range.first_date} range={range}/>:catalog.loading?<p role="status">Loading measurements…</p>:!catalog.error&&<p>No measurements recorded.</p>}
  </section>;
}
