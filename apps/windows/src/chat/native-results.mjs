// Only accept a one-to-one binding on a server reply. The original block is independently validated.
import { isNativeResultScheduleData } from "@jarvis/contracts";
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const exact=(v,keys)=>Object.keys(v).length===keys.split(" ").length&&keys.split(" ").every(key=>Object.hasOwn(v,key));
const date=v=>typeof v==="string"&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().startsWith(v);
const id=(v,max)=>typeof v==="string"&&v.length>0&&v.length<=max&&v===v.trim()&&!/[\x00-\x1f\x7f-\x9f]/.test(v);
export const azurePeriods=["7d","30d","90d","current_month","last_month"];
export function nativeBinding(entries,blocks,block){
  if(!Array.isArray(entries)||entries.length>8||!uuid.test(block.id)||!["chart","view","voice-window"].includes(block.type)
    ||blocks.filter(b=>b?.id===block.id).length!==1||block.data?.imageArtifactId||block.data?.view?.renderer==="html-app")return;
  const matches=entries.filter(e=>e?.blockId===block.id);
  if(matches.length!==1)return;
  const [v]=matches;
  if(v.version!==1)return;
  const shape=keys=>exact(v,"version blockId kind "+keys);
  switch(v.kind){
    case "task":
      if(shape("taskId taskVersion done")&&[v.taskId,v.taskVersion].every(x=>typeof x==="string"&&digest.test(x))&&typeof v.done==="boolean")return v;
      break;
    case "training":
      if(shape("startDate endDate")&&date(v.startDate)&&date(v.endDate)&&v.startDate<=v.endDate
        &&Date.parse(v.endDate)-Date.parse(v.startDate)<=366*86_400_000)return v;
      break;
    case "calendar":
      if(shape("events")&&Array.isArray(v.events)&&v.events.length&&v.events.length<=50
        &&v.events.every(e=>e&&exact(e,"eventId calendarId readOnly")&&id(e.eventId,1024)&&id(e.calendarId,512)&&typeof e.readOnly==="boolean")
        &&new Set(v.events.map(e=>JSON.stringify([e.calendarId,e.eventId]))).size===v.events.length)return v;
      break;
    case "calendar-schedule":
      // Only the Voice window's archived entry carries the live panel's id; an inline view's schedule never does.
      if((block.type==="voice-window")===Object.hasOwn(v,"viewId")
        &&shape((Object.hasOwn(v,"viewId")?"viewId ":"")+"timeZone range complete events")&&isNativeResultScheduleData(v))return v;
      break;
    case "cost":
      if(shape("source period")&&(v.source==="usage"||v.source==="azure")&&(azurePeriods.includes(v.period)||v.source==="usage"&&["today","all"].includes(v.period)))return v;
  }
}
/** A calendar list that holds only words, one line per verified event (iPhone's ChatCalendarReceipt). */
export function eventList(binding,block){
  const view=block.data?.view;
  if(binding?.kind!=="calendar"||view?.renderer!=="list"||view.actions?.length||view.data.items.length!==binding.events.length
    ||view.data.items.some(item=>item.action||item.details?.length))return;
  return {items:view.data.items,complete:block.source?.status!=="partial"&&view.source?.status==="complete"};
}
/** The first day or time of a saved calendar line, as words; nothing when the line is not in the server's shape. */
function savedStart(description){
  const start=description?.split(" · ")[0].split(" – ")[0].replace(/ \(all day\)$/,"")??"";
  if(date(start))return new Date(start).toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric",timeZone:"UTC"});
  if(/^\d\d \p{L}+ \d{4}(?: at|,) \d\d:\d\d$/u.test(start))return start.replace(/^0/,"");
}
/** Button names per calendar list: a title that repeats in the reply also says when its event starts. */
export function eventNames(lists){
  const titles=lists.flatMap(list=>list?.items.map(item=>item.title)??[]);
  return lists.map(list=>list?.items.map(item=>{
    const start=titles.indexOf(item.title)!==titles.lastIndexOf(item.title)&&savedStart(item.description);
    return start?{...item,title:item.title+" · "+start}:item;
  }));
}
const calendarWrites=new Set(["calendar_create_event","calendar_create_events","calendar_update_event","calendar_move_event","calendar_add_travel_buffer","calendar_confirm_change"]);
const settled=new Set(["ok","refused","error"]);
/**
 * The words of a finished answer that saw a calendar write succeed and left none in doubt, as on iPhone. Never a cut-off reply or a read.
 * `calls` carry their `displayOutcome`, so a running, partial or unconfirmed write is not `settled`.
 */
export function writeAnswer(message,calls){
  const words=typeof message.text==="string"?message.text.trim():"";
  const writes=calls?.filter(call=>calendarWrites.has(call.tool))??[];
  if(words&&message.id!=="streaming"&&!message.interrupted&&writes.some(call=>call.outcome==="ok")&&writes.every(call=>settled.has(call.outcome)))return words;
}
export function matchesTask(link,items){
  if(!Array.isArray(items))return false;
  const matches=items.filter(t=>t?.id===link.taskId);
  return matches.length===1&&matches[0].version===link.taskVersion&&matches[0].done===link.done;
}
