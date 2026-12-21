// Owner controls the iPhone already has: daily limits, briefing and digest times, repository events, the X post allowance,
// reminders and the Inbox follow-up figures. Every reader is lenient: a field the server does not send is "not offered" or
// "not reported", never 0 and never off. Nothing here guesses a write; the server stays authoritative.
import {isProactiveBriefingTimes,isProactiveDigestTimes,proactiveDailyLimitBounds,reminderCancelScopes,xDailyPostCapBounds} from "@jarvis/contracts";

type Json=Record<string,unknown>;
const obj=(value:unknown):value is Json=>typeof value==="object"&&value!==null&&!Array.isArray(value);
const whole=(value:unknown):value is number=>typeof value==="number"&&Number.isInteger(value);
const natural=(value:unknown):value is number=>whole(value)&&value>=0;
const text=(value:unknown,max=400):string|null=>typeof value==="string"&&value.trim()&&value.length<=max?value:null;

// ---- Usage today (GET /proactive/limits) ----
export type Usage={used:number|null;limit:number;remaining:number|null;disabledByLimit:boolean};
export type Limits={resetAt:string|null;outreach:Usage|null;xWatchChecks:Usage|null};
const usageOf=(value:unknown):Usage|null=>obj(value)&&natural(value.limit)
  ?{used:natural(value.used)?value.used:null,limit:value.limit,remaining:natural(value.remaining)?value.remaining:null,disabledByLimit:value.disabledByLimit===true}:null;
export function parseLimits(value:unknown):Limits|null{
  if(!obj(value))return null;
  const usage=obj(value.usage)?value.usage:{};
  return {resetAt:text(value.resetAt,64),outreach:usageOf(usage.outreach),xWatchChecks:usageOf(usage.xWatchChecks)};
}
export function usageLine(usage:Usage|null|undefined){
  if(!usage||usage.used===null)return "Today's count is not available.";
  return "Today: "+usage.used+" used of "+usage.limit+(usage.disabledByLimit?". Paused until tomorrow.":".");
}

// ---- X post allowance (inside GET /proactive/settings) ----
export type XAllowance={cap:number;minimum:number;maximum:number;received:number|null;pausedByCap:boolean};
export function parseXAllowance(settings:unknown):XAllowance|null{
  if(!obj(settings))return null;
  const bounds=obj(settings.xDailyPostCapBounds)&&whole(settings.xDailyPostCapBounds.minimum)&&whole(settings.xDailyPostCapBounds.maximum)?settings.xDailyPostCapBounds:xDailyPostCapBounds;
  const minimum=bounds.minimum as number,maximum=bounds.maximum as number;
  if(!whole(settings.xDailyPostCap)||settings.xDailyPostCap<minimum||settings.xDailyPostCap>maximum)return null;
  const posts=obj(settings.xDailyPosts)?settings.xDailyPosts:null;
  return {cap:settings.xDailyPostCap,minimum,maximum,received:posts&&natural(posts.received)?posts.received:null,pausedByCap:posts?.pausedByCap===true};
}
export function xUsageLine(x:XAllowance){
  return x.received===null?"Today's count is not available.":"Today (UTC): "+x.received+" read of "+x.cap+(x.pausedByCap?". Paused until the day changes.":".");
}
/** The answer to a write is the same fields without the settings around them. */
export const parseXWrite=(value:unknown)=>parseXAllowance(value);

// ---- Times ----
/** A server instant in this device's own zone, with the zone's short name so the hour cannot be read as the server's.
 *  The configured schedule stays in its scheduling zone; only instants such as nextSlotAt come through here. Returns "" for no valid instant. */
export function localTime(value:string|number|null|undefined,zone?:{timeZone?:string;locale?:string}){
  if(value===null||value===undefined||value==="")return "";
  const date=new Date(value);
  if(!Number.isFinite(date.getTime()))return "";
  try{
    return date.toLocaleString(zone?.locale??[],{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit",timeZoneName:"short",...(zone?.timeZone?{timeZone:zone.timeZone}:{})});
  }catch{return "";}
}

// ---- Check now ----
export type CheckInput={
  paused?:boolean;nextSlotAt?:string|null;
  background?:{available?:unknown;enabled?:unknown;paused?:unknown}|null;
  budget?:{state?:unknown;monthlyLimitDkk?:unknown};
  sources?:readonly {state?:unknown}[];
  lastRun?:{status?:unknown}|null;
};
export type CheckKind="ready"|"running"|"paused"|"off"|"background-paused"|"unavailable"|"unknown"|"budget"|"no-sources";
export type CheckNow={kind:CheckKind;allowed:boolean;next:boolean;label:string;tone:"ok"|"caution"|"neutral";reason:string};
/** Whether a check can run now, in the order the server decides it (proactive/routes.ts POST /proactive/runs) and the iPhone shows it
 *  (JarvisProactiveLogic.canCheckNow, PiBrainStatus.allowsProactiveWakes). Green and a next check time appear only when a check is allowed.
 *  The server stays the authority: a state that changed since the read is answered by checkRefusalText and one fresh read. */
export function checkNowState(status:CheckInput|undefined,running=false):CheckNow{
  if(!status)return {kind:"unknown",allowed:false,next:false,label:"Status unavailable",tone:"neutral",reason:""};
  const block=(kind:CheckKind,label:string,reason:string,tone:CheckNow["tone"]="caution"):CheckNow=>({kind,allowed:false,next:false,label,tone,reason});
  const brain=status.background;
  if(status.paused)return block("paused","Paused","Checks are paused. Resume them in Preferences.","neutral");
  if(brain===null||brain===undefined)return block("unavailable","Background unavailable","This Jarvis server does not report its background, so a check cannot be started.");
  if(brain.available===false)return block("unavailable","Background unavailable","The background is not available on this Jarvis server.");
  if(typeof brain.available!=="boolean"||typeof brain.enabled!=="boolean"||typeof brain.paused!=="boolean")
    return block("unknown","Background unknown","Jarvis did not report whether the background is on. Refresh to try again.");
  if(!brain.enabled)return block("off","Background off","Background checks are switched off. Switch them on in the Jarvis iPhone app.");
  if(brain.paused)return block("background-paused","Background paused","The background is paused, so no check can run.","neutral");
  const sources=status.sources;
  if(Array.isArray(sources)&&sources.length>0&&sources.every(s=>s?.state==="disabled"))return block("no-sources","No sources on","Every source is switched off. Switch one on in Preferences.");
  if(status.budget?.state==="exhausted"||status.budget?.monthlyLimitDkk===0)return block("budget","Budget used up","This month's budget is used up. Raise it in Preferences.");
  if(running||status.lastRun?.status==="running")return {kind:"running",allowed:false,next:false,label:"Checking now",tone:"neutral",reason:""};
  return {kind:"ready",allowed:true,next:!!status.nextSlotAt,label:"Checks enabled",tone:"ok",reason:""};
}
/** Plain words for the answer a refused Check now request carries. The request is never sent a second time; the caller reads the status and runs once. */
const checkRefusals:Record<string,string>={
  background_off:"Background checks are switched off. Switch them on in the Jarvis iPhone app.",
  paused:"Checks are paused. Resume them in Preferences.",
  no_sources:"Every source is switched off. Switch one on in Preferences.",
  budget_exhausted:"This month's budget is used up. Raise it in Preferences.",
  already_running:"A check is already running. Following it now.",
  not_available:"The background is not available on this Jarvis server just now.",
  pricing_unavailable:"Jarvis cannot price a check just now, so none was started. Try again later."
};
export const checkLimitText="Check limit reached. Try again later.";
export const checkRefusalFallback="The check was not started. The panels were refreshed.";
export function checkRefusalText(refused:{status?:unknown;message?:unknown}|null|undefined){
  const code=typeof refused?.message==="string"?refused.message:"";
  return Object.hasOwn(checkRefusals,code)?checkRefusals[code]:checkRefusalFallback;
}
/** Both the main process's "Jarvis is limiting requests" answer and a plain 429 mean the manual-check limit. */
export const isCheckLimit=(message:string)=>/\b429\b|limiting requests|rate_limited/i.test(message);

// ---- Briefing and digest times ----
export type Schedule={timeZone?:string;briefingTimes:{morning:string;evening:string};digestTimes:string[]};
export function parseSchedule(value:unknown):Schedule|null{
  if(!obj(value)||!isProactiveBriefingTimes(value.briefingTimes)||!isProactiveDigestTimes(value.digestTimes))return null;
  return {...(typeof value.timeZone==="string"?{timeZone:value.timeZone}:{}),briefingTimes:{morning:value.briefingTimes.morning,evening:value.briefingTimes.evening},digestTimes:[...value.digestTimes]};
}
const hhmm=/^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const minutes=(time:string)=>Number(time.slice(0,2))*60+Number(time.slice(3));
/** Why a schedule cannot be saved, or "" when it can. A time the field left empty counts as not valid. */
export function scheduleProblem(schedule:{briefingTimes:{morning:string;evening:string};digestTimes:string[]}){
  const {morning,evening}=schedule.briefingTimes,times=schedule.digestTimes;
  if(!hhmm.test(morning)||!hhmm.test(evening)||!times.length||!times.every(time=>hhmm.test(time)))return "Enter every time as HH:MM.";
  if(minutes(morning)>=minutes(evening))return "The morning briefing must be earlier than the evening one.";
  if(times.length>6)return "Use at most six digest times.";
  if(times.some((time,i)=>i>0&&minutes(time)<=minutes(times[i-1])))return "Digest times must go from earliest to latest, each later than the one before.";
  return "";
}
/** A new digest slot an hour after the last one, never past 23:59. */
export function nextDigestTime(times:readonly string[]){
  const last=times.length&&hhmm.test(times[times.length-1])?minutes(times[times.length-1]):9*60;
  const at=Math.min(last+60,23*60+59);
  return String(Math.floor(at/60)).padStart(2,"0")+":"+String(at%60).padStart(2,"0");
}

// ---- Reminders (GET /proactive/reminders) ----
export type ReminderScope=typeof reminderCancelScopes[number];
export type Reminder={
  id:string;revision:string;title:string;state:string;recurring:boolean;cadence:string|null;nextAt:string|null;
  canCancel:boolean;needsSeriesConfirmation:boolean;scopes:ReminderScope[];reason:string|null;
};
export type Reminders={available:boolean;reminders:Reminder[]};
const idPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i,revisionPattern=/^[a-f0-9]{64}$/;
export function parseReminder(value:unknown):Reminder|null{
  if(!obj(value)||typeof value.id!=="string"||!idPattern.test(value.id)||typeof value.revision!=="string"||!revisionPattern.test(value.revision))return null;
  const title=text(value.title,300);
  if(!title)return null;
  const schedule=obj(value.schedule)?value.schedule:{},guard=obj(value.cancelGuard)?value.cancelGuard:{};
  const scopes=Array.isArray(guard.supportedScopes)?guard.supportedScopes.filter((scope):scope is ReminderScope=>reminderCancelScopes.includes(scope as ReminderScope)):[];
  return {
    id:value.id,revision:value.revision,title,state:typeof value.state==="string"?value.state:"",
    recurring:schedule.recurring===true||guard.requiresSeriesConfirmation===true,cadence:text(schedule.cadence,80),
    nextAt:text(schedule.nextOccurrenceAt,64)??text(schedule.fireAt,64),
    canCancel:guard.canCancel===true,needsSeriesConfirmation:guard.requiresSeriesConfirmation===true,scopes,reason:text(value.reason,200)
  };
}
export function parseReminders(value:unknown):Reminders|null{
  if(!obj(value))return null;
  const list=Array.isArray(value.reminders)?value.reminders.map(parseReminder).filter((r):r is Reminder=>r!==null):[];
  return {available:value.available===true,reminders:list};
}
/** What the cancel answer can say. A 409 carries the current reminder, which replaces the one on the page. */
export function cancelConfirmed(id:string,result:unknown){
  return obj(result)&&result.cancelled===true&&(!obj(result.reminder)||result.reminder.id===id);
}
export const cancelFailure="Could not cancel it. Nothing changed.";
export const cancelConflict="This reminder changed or can no longer be cancelled. The list is up to date.";

// ---- Inbox follow-ups (GET /inbox/status) ----
export type InboxStatus={
  nudgesEnabled:boolean|null;live:number|null;nudged:number|null;up:number|null;down:number|null;
  currency:string|null;today:number|null;last30:number|null;ceiling:number|null;lastRatedAt:string|null;
};
const amount=(value:unknown)=>typeof value==="number"&&Number.isFinite(value)&&value>=0?value:null;
export function parseInboxStatus(value:unknown):InboxStatus|null{
  if(!obj(value))return null;
  const items=obj(value.items)?value.items:{},spend=obj(value.spend)?value.spend:{},activity=obj(value.activity)?value.activity:{};
  const rated=(Array.isArray(activity.recentRatings)?activity.recentRatings:[]).map(r=>obj(r)?text(r.ratedAt,64):null)
    .filter((at):at is string=>at!==null&&Number.isFinite(Date.parse(at))).sort((a,b)=>Date.parse(b)-Date.parse(a));
  return {
    nudgesEnabled:typeof value.nudgesEnabled==="boolean"?value.nudgesEnabled:null,
    live:natural(items.live)?items.live:null,nudged:natural(items.nudgedLast7Days)?items.nudgedLast7Days:null,
    up:natural(items.thumbsUp)?items.thumbsUp:null,down:natural(items.thumbsDown)?items.thumbsDown:null,
    currency:text(spend.currency,8),today:amount(spend.today),last30:amount(spend.last30Days),ceiling:amount(spend.dailyCeiling),
    lastRatedAt:rated[0]??null
  };
}
const money=new Intl.NumberFormat("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
/** An amount in the currency the server names. A missing amount reads "Not reported", never 0. */
export const moneyText=(value:number|null,currency:string|null)=>value===null?"Not reported":money.format(value)+" "+(currency??"DKK");
export const countText=(value:number|null)=>value===null?"Not reported":String(value);

// ---- Settings: field-level rebase ----
// A settings draft is compared with the latest server settings field by field. A field only the owner changed is kept; a field
// that changed on another device to a different value than the draft's is a conflict the owner resolves; the rest follows the server.
type Prefs=Record<string,any>;
const scalars=["paused","suggestionScope","monthlyBudgetDkk","backgroundTurnsPerDay","dailyOutreachLimit","dailyXWatchChecksLimit","repositoryEvents","brainInstructions","newsFeeds","newsFeedItems"];
export function flatten(prefs:Prefs){
  const map=new Map<string,string>();
  for(const key of scalars)if(prefs[key]!==undefined)map.set(key,JSON.stringify(prefs[key]));
  for(const group of ["sources","categories"])if(Array.isArray(prefs[group]))for(const item of prefs[group])if(item&&typeof item.id==="string")map.set(group+":"+item.id,String(item.enabled===true));
  const schedule=prefs.schedule;
  if(obj(schedule)&&obj(schedule.briefingTimes)){
    map.set("schedule.morning",JSON.stringify(schedule.briefingTimes.morning));map.set("schedule.evening",JSON.stringify(schedule.briefingTimes.evening));
    map.set("schedule.digest",JSON.stringify(schedule.digestTimes));
  }
  return map;
}
export const topKey=(id:string)=>id.startsWith("sources:")?"sources":id.startsWith("categories:")?"categories":id.startsWith("schedule.")?"schedule":id;
/** The fields where the draft differs from the settings it started from. */
export function dirtyFields(base:Prefs,values:Prefs){
  const before=flatten(base),after=flatten(values);
  return [...after.keys()].filter(id=>before.get(id)!==after.get(id));
}
export type Conflict={id:string;mine:string;latest:string};
export type Rebased={changes:Prefs;conflicts:Conflict[]};
export function rebase(baseline:Prefs,latest:Prefs,values:Prefs,earlier:readonly string[]=[]):Rebased{
  const before=flatten(baseline),next=flatten(latest),mine=flatten(values);
  const keep:string[]=[],conflicts:Conflict[]=[];
  for(const id of dirtyFields(baseline,values)){
    if(next.get(id)===mine.get(id))continue;
    if(next.get(id)===before.get(id)&&!earlier.includes(id)){keep.push(id);continue;}
    keep.push(id);conflicts.push({id,mine:mine.get(id)??"",latest:next.get(id)??""});
  }
  const changes:Prefs={};
  for(const id of keep){
    const key=topKey(id);
    if(key==="sources"||key==="categories"){
      const item=id.slice(key.length+1),want=values[key]?.find((x:any)=>x.id===item);
      const list=changes[key]??latest[key];
      if(want&&Array.isArray(list))changes[key]=list.map((x:any)=>x.id===item?{...x,enabled:want.enabled===true}:x);
    }else if(key==="schedule"){
      if(!obj(latest.schedule))continue;
      const current=latest.schedule as Schedule;
      const schedule=changes.schedule??{...current,briefingTimes:{...current.briefingTimes},digestTimes:[...current.digestTimes]};
      if(id==="schedule.morning")schedule.briefingTimes.morning=values.schedule.briefingTimes.morning;
      if(id==="schedule.evening")schedule.briefingTimes.evening=values.schedule.briefingTimes.evening;
      if(id==="schedule.digest")schedule.digestTimes=[...values.schedule.digestTimes];
      changes.schedule=schedule;
    }else changes[key]=values[key];
  }
  return {changes,conflicts};
}
/** The draft with one field put back to the latest server value. */
export function resetField(latest:Prefs,values:Prefs,id:string):Prefs{
  const key=topKey(id),next:Prefs={...values};
  if(key==="sources"||key==="categories"){
    const item=id.slice(key.length+1),was=latest[key]?.find((x:any)=>x.id===item);
    next[key]=(values[key]??[]).map((x:any)=>x.id===item&&was?{...x,enabled:was.enabled===true}:x);
  }else if(key==="schedule"&&obj(latest.schedule)&&obj(values.schedule)){
    const from=latest.schedule as Schedule,mine=values.schedule as Schedule;
    const schedule={...mine,briefingTimes:{...mine.briefingTimes},digestTimes:[...mine.digestTimes]};
    if(id==="schedule.morning")schedule.briefingTimes.morning=from.briefingTimes.morning;
    if(id==="schedule.evening")schedule.briefingTimes.evening=from.briefingTimes.evening;
    if(id==="schedule.digest")schedule.digestTimes=[...from.digestTimes];
    next.schedule=schedule;
  }else next[key]=latest[key];
  return next;
}
const labels:Record<string,string>={
  paused:"Pause proactive checks",suggestionScope:"Suggestions",monthlyBudgetDkk:"Monthly budget",backgroundTurnsPerDay:"Background turns per day",
  dailyOutreachLimit:"Messages Jarvis starts",dailyXWatchChecksLimit:"X checks",repositoryEvents:"GitHub repository events",
  brainInstructions:"Brain instructions",newsFeeds:"News feeds",newsFeedItems:"News feeds","schedule.morning":"Morning briefing","schedule.evening":"Evening briefing","schedule.digest":"Digest times"
};
export function fieldLabel(id:string,name:(id:string)=>string){
  const key=topKey(id);
  return key==="sources"||key==="categories"?(key==="sources"?"Source ":"Notification ")+name(id.slice(key.length+1)):labels[id]??id;
}
/** A field's value for a conflict line, in the words of the row it belongs to. */
export function fieldText(id:string,raw:string){
  if(raw==="")return "not set";
  if(id==="brainInstructions"||id==="newsFeeds"||id==="newsFeedItems")return "changed text";
  let value:unknown=raw;
  try{value=JSON.parse(raw);}catch{/* a plain on or off */}
  if(typeof value==="boolean"||value==="true"||value==="false")return value===true||value==="true"?"on":"off";
  if(Array.isArray(value))return value.join(", ");
  return String(value);
}

export const dailyLimitBounds=(prefs:{dailyLimitBounds?:unknown}|undefined,key:"dailyOutreachLimit"|"dailyXWatchChecksLimit")=>{
  const fallback=proactiveDailyLimitBounds[key],given=obj(prefs?.dailyLimitBounds)&&obj(prefs.dailyLimitBounds[key])?prefs.dailyLimitBounds[key] as Json:null;
  return given&&whole(given.minimum)&&whole(given.maximum)&&given.minimum<=given.maximum?{minimum:given.minimum,maximum:given.maximum}:{minimum:fallback.minimum,maximum:fallback.maximum};
};
