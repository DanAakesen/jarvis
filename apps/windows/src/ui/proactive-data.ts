export type InboxItem={
  id:string;path:string;title:string;excerpt:string;scope?:"work"|"personal";closed:boolean;
  date?:string;createdAt?:string;lastNudgedAt?:string;lastFeedback?:"up"|"down";lastFeedbackAt?:string;
};
export type InboxDetail=InboxItem&{content:string;sha:string};
export const inboxKey=(item:InboxItem)=>JSON.stringify([item.id,item.path]);
export function ambiguousIds(items:InboxItem[]){
  const seen=new Set<string>(),duplicates=new Set<string>();
  for(const {id} of items){
    if(seen.has(id))duplicates.add(id);
    seen.add(id);
  }
  return duplicates;
}
export function confirmsClose(row:InboxItem,moved?:InboxItem){
  if(row.closed||moved?.id!==row.id||moved.closed!==true||typeof moved.path!=="string")return false;
  const stem="Inbox/Closed/"+row.path.slice("Inbox/".length,-3);
  if(!moved.path.startsWith(stem))return false;
  return /^(?: (?:[2-9]|[1-9]\d+))?\.md$/.test(moved.path.slice(stem.length));
}
export function validItem(item:InboxItem){
  return typeof item?.id==="string"&&/^[a-f0-9]{8,32}$/.test(item.id)&&typeof item.title==="string"&&typeof item.excerpt==="string"&&
    typeof item.closed==="boolean"&&typeof item.path==="string"&&/^Inbox\/(Closed\/)?[^/\\]+\.md$/u.test(item.path)&&
    item.closed===item.path.startsWith("Inbox/Closed/")&&(!item.scope||["work","personal"].includes(item.scope));
}
export function validDetail(data:{item:InboxDetail}){
  const item=data?.item;
  return validItem(item)&&typeof item.content==="string"&&typeof item.sha==="string"&&/^[a-f0-9]{40}$/.test(item.sha);
}
// Vault tasks use Copenhagen wall time, as in the iPhone suggestion flow.
export function suggestionDeadline(dueAt:string|null){
  if(!dueAt)return {due:"",time:""};
  if(/^\d{4}-\d{2}-\d{2}$/.test(dueAt))return {due:dueAt,time:""};
  const instant=new Date(dueAt);
  if(!Number.isFinite(instant.getTime()))return {due:"",time:""};
  const parts=new Intl.DateTimeFormat("en-GB",{
    timeZone:"Europe/Copenhagen",year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",hourCycle:"h23",
  }).formatToParts(instant);
  const {year,month,day,hour,minute}=Object.fromEntries(parts.map(({type,value})=>[type,value]));
  return {due:year+"-"+month+"-"+day,time:hour+":"+minute};
}
export function stamp(value?:string|null){
  if(!value||typeof value!=="string")return "";
  const day=/^\d{4}-\d{2}-\d{2}$/.test(value);
  const date=new Date(day?value+"T12:00:00":value);
  return Number.isFinite(date.getTime())?date.toLocaleString(undefined,{dateStyle:"medium",timeStyle:day?undefined:"short"}):"";
}
export function budgetMax(value?:number){
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>=0?value:100;
}
export function inboxRows(items:InboxItem[],closed:boolean,search:string){
  const term=search.trim().toLocaleLowerCase();
  return items.filter(v=>v.closed===closed&&[v.title,v.excerpt,v.path].some(s=>s.toLocaleLowerCase().includes(term)))
    .sort((a,b)=>(Date.parse(b.createdAt||b.date||"")||0)-(Date.parse(a.createdAt||a.date||"")||0));
}
