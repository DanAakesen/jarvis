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
/** One verified event with its one list item is a receipt: shown with its exact action instead of a list to expand. */
export function receiptItem(binding,block){
  const view=block.data?.view;
  return binding?.kind==="calendar"&&binding.events.length===1&&view?.renderer==="list"&&view.data.items.length===1
    ?view.data.items[0]:undefined;
}
export function matchesTask(link,items){
  if(!Array.isArray(items))return false;
  const matches=items.filter(t=>t?.id===link.taskId);
  return matches.length===1&&matches[0].version===link.taskVersion&&matches[0].done===link.done;
}
