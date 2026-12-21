// What Jarvis watches for Dan (GET /pi/watches) and why the last check was quiet (quietDiagnostic in GET /pi/brain).
// Read-only, and every reader is lenient like the iPhone's: a field the server did not send is "not reported", never zero.
// A watch the server could not read is "incomplete", never "none", and "could not be checked" is never "not covered".
import {localTime} from "./proactive-owner.ts";

type Json=Record<string,unknown>;
const obj=(value:unknown):value is Json=>typeof value==="object"&&value!==null&&!Array.isArray(value);
const str=(value:unknown):string|null=>typeof value==="string"&&value.trim()?value:null;
const flag=(value:unknown):boolean|null=>typeof value==="boolean"?value:null;
const list=<T,>(value:unknown,read:(item:unknown)=>T|null):T[]=>Array.isArray(value)?value.map(read).filter((item):item is T=>item!==null):[];

export type Tone="ok"|"warn"|"bad"|"neutral"|"accent";
export type Line={text:string;tone:Tone};

// ---- Watches ----
export type Coverage={text:string|null;verifiedAt:string|null;gap:string|null};
export type DerivedWatch={id:string;title:string;why:string|null;checkedAt:string|null;nextCheckAt:string|null;coverage:Coverage|null;lastTold:{at:string;kind:string|null}|null};
export type StandingWatch={name:string;title:string;excerpt:string|null;nextLook:string|null;lastLook:string|null};
export type StoppedWatch={id:string;title:string;closedAt:string|null;reason:string|null;byOwner:boolean};
export type Priority="covered"|"uncovered"|"unknown";
export type Watches={
  paused:boolean;pictureUnavailable:boolean;standingUnavailable:boolean;prioritiesUnavailable:boolean;
  derived:DerivedWatch[];standing:StandingWatch[];stopped:StoppedWatch[];priorities:Priority[];
};

function coverageOf(value:unknown):Coverage|null{
  if(typeof value==="string")return {text:value,verifiedAt:null,gap:null};
  if(!obj(value))return null;
  return {text:str(value.url),verifiedAt:str(value.verified),gap:str(value.gap)};
}
function derivedOf(value:unknown):DerivedWatch|null{
  if(!obj(value))return null;
  const id=str(value.id),title=str(value.title);
  if(!id||!title)return null;
  const told=obj(value.lastTold)&&str(value.lastTold.at)?{at:str(value.lastTold.at)!,kind:str(value.lastTold.kind)}:null;
  return {id,title,why:str(value.why),checkedAt:str(value.checkedAt),nextCheckAt:str(value.nextCheckAt),coverage:coverageOf(value.coverage),lastTold:told};
}
function standingOf(value:unknown):StandingWatch|null{
  if(!obj(value))return null;
  const name=str(value.name),title=str(value.title);
  return name&&title?{name,title,excerpt:str(value.excerpt),nextLook:str(value.nextLook),lastLook:str(value.lastLook)}:null;
}
function stoppedOf(value:unknown):StoppedWatch|null{
  if(!obj(value))return null;
  const id=str(value.id),title=str(value.title);
  return id&&title?{id,title,closedAt:str(value.closedAt),reason:str(value.reason),byOwner:value.byOwner===true}:null;
}
// A priority is uncovered only when the server says so. Anything unclear stays unknown.
function priorityOf(value:unknown):Priority|null{
  if(!obj(value)||!str(value.text))return null;
  return value.coverageStatus==="covered"?"covered":value.coverageStatus==="uncovered"?"uncovered":"unknown";
}
export function parseWatches(value:unknown):Watches|null{
  if(!obj(value))return null;
  return {
    paused:value.paused===true,pictureUnavailable:value.pictureUnavailable===true,standingUnavailable:value.standingUnavailable===true,
    prioritiesUnavailable:value.prioritiesUnavailable===true,
    derived:list(value.derived,derivedOf),standing:list(value.standing,standingOf),stopped:list(value.stopped,stoppedOf),priorities:list(value.priorities,priorityOf)
  };
}
/** The server could not read part of the picture, so "no watches" would be a guess. */
export const incomplete=(watches:Watches)=>watches.pictureUnavailable||watches.standingUnavailable;
export const uncoveredCount=(watches:Watches)=>watches.priorities.filter(p=>p==="uncovered").length;
export const unknownCount=(watches:Watches)=>watches.priorities.filter(p=>p==="unknown").length;

export function watchNotices(watches:Watches):Line[]{
  const notices:Line[]=[];
  if(watches.paused)notices.push({text:"Proactive is paused, so no watch is being checked.",tone:"warn"});
  if(incomplete(watches))notices.push({text:"Some of the watch picture could not be read. What is shown may be incomplete.",tone:"warn"});
  if(watches.prioritiesUnavailable)notices.push({text:"Coverage of your priorities could not be read.",tone:"neutral"});
  else{
    const uncovered=uncoveredCount(watches),unknown=unknownCount(watches);
    if(uncovered>0)notices.push({text:uncovered===1?"1 priority has no watch.":uncovered+" priorities have no watch.",tone:"warn"});
    if(unknown>0)notices.push({text:(unknown===1?"1 priority could":unknown+" priorities could")+" not be checked yet. That is not the same as uncovered.",tone:"neutral"});
  }
  return notices;
}
export function derivedLines(watch:DerivedWatch):Line[]{
  const lines:Line[]=[];
  if(watch.why)lines.push({text:watch.why,tone:"neutral"});
  const cover=watch.coverage,checked=cover?localTime(cover.verifiedAt):"";
  // A recorded gap always wins: a watch with a gap is never shown as confirmed.
  if(!cover)lines.push({text:"Coverage not reported",tone:"neutral"});
  else if(cover.gap)lines.push({text:"Coverage gap: "+cover.gap,tone:"warn"});
  else if(checked)lines.push({text:"Picture checked "+checked,tone:"ok"});
  else lines.push({text:"Coverage not confirmed",tone:"neutral"});
  const told=watch.lastTold?localTime(watch.lastTold.at):"";
  lines.push(told?{text:"Last told you "+told+(watch.lastTold?.kind?" ("+watch.lastTold.kind+")":""),tone:"accent"}:{text:"No message from this watch on record",tone:"neutral"});
  const next=localTime(watch.nextCheckAt);
  if(next)lines.push({text:"Next check "+next,tone:"neutral"});
  return lines;
}
export function standingLines(watch:StandingWatch):Line[]{
  const lines:Line[]=[];
  if(watch.excerpt)lines.push({text:watch.excerpt,tone:"neutral"});
  const last=localTime(watch.lastLook),next=localTime(watch.nextLook);
  if(last)lines.push({text:"Last look "+last,tone:"neutral"});
  if(next)lines.push({text:"Next look "+next,tone:"neutral"});
  return lines;
}
export function stoppedLine(watch:StoppedWatch){
  const closed=localTime(watch.closedAt);
  return (watch.reason??(watch.byOwner?"Stopped by you":"Stopped"))+(closed?" · "+closed:"");
}

// ---- Quiet diagnostic ----
export type QuietDiagnostic={
  status:"delivered"|"quiet"|"delayed"|"blocked"|"failed"|"unknown";reason:string|null;summary:string|null;lastSuccessfulCheckAt:string|null;
  deliveryConfirmed:boolean;urgentBypassAt:string|null;
  sources:{missing:string[];stale:string[];failed:string[];disabled:string[]}|null;
};
const statuses=["delivered","quiet","delayed","blocked","failed"] as const;
const names=(value:unknown)=>Array.isArray(value)?value.filter((item):item is string=>typeof item==="string"&&!!item.trim()):[];
/** The brain's report. `diagnostic` is null on a server that predates the quiet diagnostic: then nothing is shown. */
export function parseBrain(value:unknown):{diagnostic:QuietDiagnostic|null}|null{
  if(!obj(value))return null;
  const raw=value.quietDiagnostic;
  if(!obj(raw))return {diagnostic:null};
  const health=obj(raw.sourceHealth)?raw.sourceHealth:null;
  const bypass=obj(raw.lastUrgentSpacingBypass)?str(raw.lastUrgentSpacingBypass.at):null;
  return {diagnostic:{
    status:statuses.find(s=>s===raw.status)??"unknown",reason:str(raw.reason),summary:str(raw.summary),lastSuccessfulCheckAt:str(raw.lastSuccessfulCheckAt),
    deliveryConfirmed:flag(raw.deliveryConfirmed)===true,urgentBypassAt:bypass,
    sources:health?{missing:names(health.missing),stale:names(health.stale),failed:names(health.failed),disabled:names(health.disabled)}:null
  }};
}
/** "Delivered" only when the server confirmed a message. A status of delivered without that confirmation is not a delivery. */
export const delivered=(d:QuietDiagnostic)=>d.status==="delivered"&&d.deliveryConfirmed;
export function resultText(d:QuietDiagnostic){
  if(delivered(d))return "Delivered";
  switch(d.status){
    case "delivered":return "Not confirmed as delivered";
    case "quiet":return "Quiet on purpose";
    case "delayed":return "Delayed";
    case "blocked":return "Blocked";
    case "failed":return "Failed to deliver";
    default:return "Unknown";
  }
}
export function resultTone(d:QuietDiagnostic):Tone{
  if(delivered(d))return "ok";
  return d.status==="failed"||d.status==="blocked"?"bad":d.status==="delayed"||d.status==="delivered"?"warn":"neutral";
}
export type Fact={label:string;value:string;tone?:Tone;time?:boolean};
export function diagnosticFacts(d:QuietDiagnostic):Fact[]{
  const facts:Fact[]=[{label:"Last result",value:resultText(d),tone:resultTone(d)}];
  const why=d.summary??(d.reason?d.reason.replace(/_/g," "):null);
  if(why)facts.push({label:"Why",value:why});
  const checked=localTime(d.lastSuccessfulCheckAt);
  if(checked)facts.push({label:"Last good check",value:checked,time:true});
  const groups:[string,string[]][]=d.sources?[["Missing sources",d.sources.missing],["Stale sources",d.sources.stale],["Failed sources",d.sources.failed],["Turned off",d.sources.disabled]]:[];
  for(const [label,names] of groups)if(names.length)facts.push({label,value:names.join(", "),tone:"warn"});
  const bypass=localTime(d.urgentBypassAt);
  if(bypass)facts.push({label:"Urgent bypass",value:bypass,time:true});
  return facts;
}
