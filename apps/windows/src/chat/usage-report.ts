export type Period = keyof typeof periods;
export type Group = "source" | "model" | "role" | "agent" | "project";
export type Currency = "dkk" | "usd";
export type Entry = {at:string; agent:string; source:string; metric:string; quantity:number; costDkk:number|null; costUsd?:number|null; role?:string|null; model?:string|null; taskId?:string|null; projectId?:string|null; taskTitle?:string|null; projectName?:string|null; costStatus?:string; estimated:boolean};
export type Tool = {tool:string;count:string};
export type Report = {period:string;from:string|null;to:string;totalEntries:string;entries:Entry[];truncated:boolean;healthCostTotals?:Cost[];monthlyCostTotals?:Cost[];toolCalls?:Tool[];healthToolUsage?:{date:string;tools:Tool[]};codexToolCallsToday?:Tool[]|null;
  /** How the server prices history. Anything but `historicalEstimates: "none"` (missing, malformed or unknown too) does not vouch for the amounts. */
  pricing?:unknown;
  /** GPT-Live 1.2 voice usage, kept apart from `entries` and every total. Absent from older servers and when no Live call started in the period; read only by `parseLiveUsage`. */
  liveUsage?:unknown;
  /** True only when the server's Live read failed: the Live figures are unknown, never zero. Sent without `liveUsage`; read only by `parseLiveUsage`. */
  liveUsageUnavailable?:unknown};
export const periods = { today:"Today", current_month:"This month", last_month:"Last month", "7d":"7 days", "30d":"30 days", "90d":"90 days", all:"All time" } as const;

type Cost={period:string;dkk:number;usd?:number;estimatedEntries:number;unverifiedEntries?:number};
const statuses=new Set(["measured","estimated","unverified"]);
/** An amount counts only when the row has one and the server did not mark it unverified. */
export const isPriced=(e:Pick<Entry,"costDkk"|"costStatus">)=>typeof e.costDkk==="number" && e.costStatus!=="unverified";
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

/** Spend counts only when the server vouches for its history. A report with amounts it does not vouch for is withheld whole: totals, chart, legend, ranking, shares, currency and page context. */
export function costState(report:Report|undefined|null,period:Period) {
  const entries=report?.entries??[];
  const costs=(period==="all"?report?.monthlyCostTotals:report?.healthCostTotals)??[];
  const reported=entries.some(e=>e.costDkk!==null)||costs.some(c=>c.dkk>0||c.estimatedEntries>0);
  const pricing=report?.pricing;
  const history=pricing && typeof pricing==="object" ? (pricing as {historicalEstimates?:unknown}).historicalEstimates : undefined;
  // A status or count the page does not know is a report it cannot vouch for, however the pricing block reads.
  const malformed=entries.some(e=>e.costStatus!==undefined&&!statuses.has(e.costStatus)||e.costDkk!==null&&!(e.costDkk>=0)||e.costUsd!=null&&!(e.costUsd>=0))||
    costs.some(c=>c.unverifiedEntries!==undefined&&!(Number.isSafeInteger(c.unverifiedEntries)&&c.unverifiedEntries>=0)||c.usd!==undefined&&!(c.usd>=0));
  const vouched=history==="none"&&!malformed;
  // Rows with no verified price add nothing to a total, so a total over them is partial, never "all of it".
  const unpriced=entries.filter(e=>!isPriced(e)).length;
  const unverifiedTotals=costs.reduce((n,c)=>n+(c.unverifiedEntries??0),0);
  // A currency is offered only when every amount has it; a missing USD is never read as zero.
  const usdComplete=entries.every(e=>!isPriced(e)||typeof e.costUsd==="number")&&costs.every(c=>typeof c.usd==="number")&&(entries.some(isPriced)||costs.length>0);
  return {reported,usesCost:reported&&vouched,withheld:reported&&!vouched,
    partial:reported&&vouched&&(unpriced>0||unverifiedTotals>0),unpriced,usdComplete,
    caveat:(history==="may_include_full_rate_cached_input"?"cached":"unverified") as "cached"|"unverified"};
}

export const withheldNote={
  cached:"Older cost estimates may count cached input at full price, so no amounts are shown. Counts, tokens and minutes are as reported. See the Azure bill for billed usage.",
  unverified:"These costs cannot be verified here, so no amounts are shown. Counts, tokens and minutes are as reported. See the Azure bill for billed usage.",
};

/** Input and output tokens are the only tokens that are ranked and shared. */
export const rankedTokens=(e:Pick<Entry,"metric"|"quantity">)=>e.metric==="input_tokens"||e.metric==="output_tokens"?e.quantity:0;
export const hasRankedTokens=(e:Pick<Entry,"metric">)=>e.metric==="input_tokens"||e.metric==="output_tokens";

/** A share of a whole: never a rounded 0% or 100% for a part that is not exactly that. */
export function shareText(fraction:number) {
  const percent=Math.min(1,Math.max(0,fraction))*100;
  if(!(percent>0))return "0%";
  if(percent<1)return "<1%";
  if(percent>=100)return "100%";
  if(percent>=99)return ">99%";
  return Math.round(percent)+"%";
}

/** Counts under 10,000 are exact; above, k or M with one decimal. The unit follows the rounded value (999,960 is 1.0 M). Sum first, format last. */
export function compactCount(n:number) {
  if(!Number.isFinite(n))return "–";
  if(Math.abs(n)<1e4)return new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(n);
  const thousands=Math.round(n/1e2)/10;
  return thousands>=1e3?(Math.round(n/1e5)/10).toFixed(1)+" M":thousands.toFixed(1)+" k";
}

/** Groups with reported tokens come first, largest first, then by entries and name. A group without tokens is listed last, with no value and no share. */
export function rankByTokens<T extends {name:string;tokens:number;hasTokens:boolean;entries:number}>(rows:T[]) {
  return [...rows].sort((a,b)=>Number(b.hasTokens)-Number(a.hasTokens)||b.tokens-a.tokens||b.entries-a.entries||a.name.localeCompare(b.name));
}

/** What stands before a spend figure, on the page and in the context Chat and Voice read: a partial or estimated total is never given as plain money. */
export const costLead=(view:{partial:boolean;estimated:boolean})=>view.partial?"Priced rows only, "+(view.estimated?"estimated ":""):view.estimated?"Estimated ":"";

export function summarize(report:Report|undefined|null,period:Period,selected:number|null,currency:Currency="dkk") {
  const entries=report?.entries??[];
  const costs=(period==="all"?report?.monthlyCostTotals:report?.healthCostTotals)??[];
  const {usesCost,withheld,caveat,partial,unpriced,usdComplete}=costState(report,period);
  const aggregate=usesCost && costs.length>0;
  if(!usdComplete)currency="dkk";
  const measure=(e:Entry)=>usesCost?(isPriced(e)?(currency==="usd"?e.costUsd:e.costDkk)??0:0):1;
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
  return {rows,usesCost,withheld,caveat,partial,unpriced,currency,measure,total,aggregate,estimated,bars:[...bars],folded:earliest<start,key};
}
