import { useCallback, useState } from "react";
import {resolveTask} from "./resolve-task";
import type {FactoryLocation} from "./factory-navigation";
import { ArrowClockwise, ArrowUpRight } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import "./desktop-insights.css";

import {periods, summarize, validCosts, type Period, type Group, type Entry, type Report, type Tool} from "./usage-report";

const dayMs = 86_400_000;
const money = new Intl.NumberFormat(undefined,{style:"currency",currency:"DKK",maximumFractionDigits:2});
const number = new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
function valid(r:Report) {
  return !!r && r.period in periods && typeof r.to==="string" && (r.from===null || typeof r.from==="string" && Date.parse(r.from)<=Date.parse(r.to)) && validCosts(r) && Number.isFinite(Date.parse(r.to)) && Array.isArray(r.entries) && r.entries.length<=1000 &&
    r.entries.every(e=>e && typeof e.source==="string" && typeof e.agent==="string" && typeof e.metric==="string" &&
      Number.isFinite(Date.parse(e.at)) && Number.isFinite(e.quantity) && (e.costDkk===null || Number.isFinite(e.costDkk))) &&
    [r.toolCalls,r.healthToolUsage?.tools,r.codexToolCallsToday].every(group=>group==null || Array.isArray(group) && group.every(t=>typeof t?.tool==="string" && /^\d+$/.test(t.count)));
}
function demo(period:Period):Report {
  const today=new Date(), year=today.getUTCFullYear(),month=today.getUTCMonth();
  const now=period==="last_month"?Date.UTC(year,month,1)-1:+today;
  const from=period==="last_month"?Date.UTC(year,month-1,1):period==="current_month"?Date.UTC(year,month,1)
    :now-(period==="all"?120:parseInt(period))*dayMs;
  const days=Math.max(1,Math.ceil((now-from)/dayMs));
  const entries:Entry[]=Array.from({length:Math.min(96,days*2)},(_,i)=>({
    at:new Date(now-i*(now-from)/Math.min(96,days*2)).toISOString(),
    agent:i%4?"jarvis":"codex",source:i%4===0?"sandbox":i%3===0?"voice":"jarvis_model",
    projectName:i%4===0?"Release review":null,taskId:i%4===0?"31":null,taskTitle:i%4===0?"Restore keyboard focus":null,
    metric:i%4===0?"minutes":"input_tokens",quantity:i%4===0?2:1150+i*26,
    costDkk:(i%13+1)*0.07,estimated:i%3===0
  }));
  return {period,from:new Date(from).toISOString(),to:new Date(now).toISOString(),entries,totalEntries:String(entries.length),truncated:false,toolCalls:[{tool:"read_note",count:"18"},{tool:"calendar_list_events",count:"6"}]};
}
const human=(s:string)=>s.replaceAll("_"," ");
function toolList(title:string,tools:Tool[]|undefined|null) {
  if(!tools)return null;
  return <section className="insight-card"><h2>{title}</h2>{tools.length?tools.map(t=><div className="insight-pair" key={t.tool}><span>{human(t.tool)}</span><strong>{BigInt(t.count).toLocaleString()}</strong></div>):<p>No calls recorded.</p>}</section>;
}
export function DesktopUsage({account,openTask}:{account:string|null;openTask:(location:FactoryLocation)=>void}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  async function inspect(entry:Entry,button:HTMLButtonElement) {
    const taskId=entry.taskId;
    if(!taskId || busy)return;
    setBusy(true);setError("");
    try{
      const projectId=await resolveTask(taskId);
      if(!button.getClientRects().length)return;
      if(entry.projectId && projectId!==entry.projectId)throw Error("This task belongs to a different project.");
      openTask({projectId,taskId,commandId:crypto.randomUUID()});
    }catch(e){if(button.isConnected)setError(e instanceof Error?e.message:"Could not open this task.");}
    finally{setBusy(false);}
  }
  const [period,setPeriod]=useState<Period>("current_month"),[group,setGroup]=useState<Group>("source"),[selected,setSelected]=useState<number|null>(null);
  const sample=useCallback(()=>demo(period),[period]);
  const check=useCallback((r:Report)=>valid(r)&&r.period===period,[period]);
  const read=useWorkspaceRead(account,"usage",{period},sample,check);
  const report=read.data;
  const {rows,usesCost,measure,total,aggregate,estimated,bars,folded}=summarize(report,period,selected);
  const format=(n:number)=>usesCost?money.format(n):number.format(n);
  const max=Math.max(0.01,...bars.map(([,v])=>v));
  const groups=new Map<string,number>();
  for(const e of rows){const key=group==="project"?e.projectName??"Unassigned":human(e[group]);groups.set(key,(groups.get(key)??0)+measure(e));}
  const dateLabel=(at:number)=>(at===bars[0]?.[0] && folded?"Through ":"")+new Date(at).toLocaleDateString(undefined,{timeZone:"UTC",day:period==="all"?undefined:"numeric",month:"short",year:period==="all"?"numeric":undefined});
  return <div className="insights-page">
    <div className="insight-controls">{(Object.keys(periods) as Period[]).map(p=><Button variant="pill" aria-pressed={p===period} key={p} onClick={()=>{setPeriod(p);setSelected(null);}}>{periods[p]}</Button>)}<IconButton label="Refresh usage" onClick={read.refresh}><ArrowClockwise size={18}/></IconButton></div>
    {read.error&&<p role="alert">{read.error}</p>}{read.loading&&<p role="status">Loading usage…</p>}
    {report&&<><section className="insight-card usage-hero"><h2>{usesCost?"Recorded cost":"Activity entries"}</h2><strong className="insight-total">{format(total)}</strong>
      <p>{selected===null?periods[period]:dateLabel(selected)} · UTC · {selected===null&&aggregate?report.totalEntries:rows.length} {selected!==null&&report.truncated?"visible entries":"entries"}{usesCost&&estimated?" · Includes estimates":""}</p>
      <div className="usage-bars" aria-label="Usage over time">{bars.map(([at,v])=><button type="button" aria-pressed={selected===at} title={dateLabel(at)+" · "+format(v)} aria-label={dateLabel(at)+" · "+format(v)} key={at} onClick={()=>setSelected(selected===at?null:at)}><i style={{height:Math.max(2,100*v/max)+"%"}}/></button>)}</div>
      {bars.length>0&&<div className="chart-range"><span>{dateLabel(bars[0][0])}</span><span>{dateLabel(bars[bars.length-1][0])}</span></div>}
      {selected!==null&&<Button variant="quiet" onClick={()=>setSelected(null)}>Show whole period</Button>}
      {report.truncated&&<p>Showing {report.entries.length} of {report.totalEntries} entries. {aggregate?"The chart includes all recorded costs. Groups and details cover only the returned entries.":"Totals cover only the returned entries."}</p>}
    </section>
    <div className="insight-grid"><section className="insight-card"><SelectField label="Group by" value={group} onChange={v=>setGroup(v as Group)}>{(["source","agent","project"] as const).map(v=><option key={v} value={v}>{v[0].toUpperCase()+v.slice(1)}</option>)}</SelectField>
      {Array.from(groups).sort((a,b)=>b[1]-a[1]).map(([label,v])=><div className="insight-pair" key={label}><span>{label}</span><strong>{format(v)}</strong></div>)}{!groups.size&&<p>No detail entries available in this interval.</p>}</section>
      {toolList("Tool calls this period",report.toolCalls)}{toolList("Health tools · "+(report.healthToolUsage?.date??""),report.healthToolUsage?.tools)}{toolList("Codex tools today",report.codexToolCallsToday)}
    </div><details className="insight-card"><summary>Activity details</summary>{error&&<p role="alert">{error}</p>}{rows.map((e,i)=><div className="insight-pair" key={period+":"+selected+":"+i+":"+e.taskId}><span>{e.taskId?<Button variant="quiet" disabled={busy} onClick={event=>void inspect(e,event.currentTarget)}>{e.taskTitle??"Open Factory task"} <ArrowUpRight size={15}/></Button>:e.taskTitle??human(e.source)}<small>{new Date(e.at).toLocaleString()} · {e.agent}</small></span><span>{number.format(e.quantity)} {human(e.metric)}<small>{e.costDkk===null?"Cost unavailable":money.format(e.costDkk)}</small></span></div>)}</details></>}
  </div>;
}
