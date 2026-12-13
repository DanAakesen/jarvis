export type Period = keyof typeof periods;
export type Group = "source" | "model" | "role" | "agent" | "project";
export type Currency = "dkk" | "usd";
export type Entry = {at:string; agent:string; source:string; metric:string; quantity:number; costDkk:number|null; costUsd?:number|null; role?:string|null; model?:string|null; taskId?:string|null; projectId?:string|null; taskTitle?:string|null; projectName?:string|null; costStatus?:string; estimated:boolean};
export type Tool = {tool:string;count:string};
export type Report = {period:string;from:string|null;to:string;totalEntries:string;entries:Entry[];truncated:boolean;healthCostTotals?:Cost[];monthlyCostTotals?:Cost[];toolCalls?:Tool[];healthToolUsage?:{date:string;tools:Tool[]};codexToolCallsToday?:Tool[]|null};
export const periods = { current_month:"This month", last_month:"Last month", "7d":"7 days", "30d":"30 days", "90d":"90 days", all:"All time" } as const;

type Cost={period:string;dkk:number;usd?:number;estimatedEntries:number};
export function validCosts(report:Report) {
  const monthly=report.period==="all";
  const costs=monthly?report.monthlyCostTotals:report.healthCostTotals;
  const size=monthly?7:10;
  return costs==null || Array.isArray(costs) && costs.every(c=>{
    if(!c || typeof c.period!=="string" || c.period.length!==size ||
       !Number.isFinite(c.dkk) || c.dkk<0 || !Number.isSafeInteger(c.estimatedEntries) || c.estimatedEntries<0)return false;
    const date=new Date(c.period);
    return Number.isFinite(+date) && date.toISOString().slice(0,size)===c.period &&
      (!report.from || c.period>=report.from.slice(0,size)) && c.period<=report.to.slice(0,size);
  });
}

function startBucket(at:number,period:Period) {
  const d=new Date(at);d.setUTCHours(0,0,0,0);
  if(period==="all")d.setUTCDate(1);
  if(period==="90d")d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);
  return d.getTime();
}

export function summarize(report:Report|undefined|null,period:Period,selected:number|null,currency:Currency="dkk") {
  const entries=report?.entries??[];
  const costs=(period==="all"?report?.monthlyCostTotals:report?.healthCostTotals)??[];
  const usesCost=entries.some(e=>e.costDkk!==null)||costs.some(c=>c.dkk>0||c.estimatedEntries>0);
  const aggregate=usesCost && costs.length>0;
  const measure=(e:Entry)=>usesCost?(currency==="usd"?e.costUsd:e.costDkk)??0:1;
  const points=aggregate
    ?costs.map(c=>({at:Date.parse(c.period),value:currency==="usd"?c.usd??0:c.dkk,estimated:c.estimatedEntries>0}))
    :entries.map(e=>({at:Date.parse(e.at),value:measure(e),estimated:false}));
  const end=report?Date.parse(report.to):NaN;
  const earliest=report?.from?Date.parse(report.from):points.reduce((n,p)=>Math.min(n,p.at),
    entries.reduce((n,e)=>Math.min(n,Date.parse(e.at)),end));
  const final=startBucket(end,period);
  const lower=new Date(final);lower.setUTCMonth(lower.getUTCMonth()-119);
  const start=Math.max(startBucket(earliest,period),lower.getTime());
  const bars=new Map<number,number>();
  for(let cursor=start;cursor<=final && bars.size<366;) {
    bars.set(cursor,0);
    const d=new Date(cursor);
    if(period==="all")d.setUTCMonth(d.getUTCMonth()+1);else d.setUTCDate(d.getUTCDate()+(period==="90d"?7:1));
    cursor=d.getTime();
  }
  const key=(at:number)=>Math.max(start,startBucket(at,period));
  const rows=entries.filter(e=>selected===null||key(Date.parse(e.at))===selected);
  let estimated=rows.some(e=>e.costDkk!==null&&(e.estimated||e.costStatus==="estimated"));
  let total=0;
  for(const point of points) {
    const at=key(point.at);
    if(bars.has(at))bars.set(at,bars.get(at)!+point.value);
    if(selected===null||selected===at){
      total+=point.value;
      estimated ||= point.estimated;
    }
  }
  return {rows,usesCost,measure,total,aggregate,estimated,bars:[...bars],folded:earliest<start,key};
}
