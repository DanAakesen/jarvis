// Presentation rules for PI activity: what each background wake did, in the order of importance, from the fields the
// backend records. Nothing here invents a result. A wake with no recorded outcome says so.
export type WakeOutcome={code?:string;line:string;count:number;reason?:string};
export type Wake={
  id:string;at:string;trigger:string;eventCount:number;outcomes:WakeOutcome[];messages:{id:string;text:string}[];
  quietReason?:string|null;deliveryConfirmed?:boolean;lastSuccessfulCheckAt?:string|null;
};
export type Tone="sent"|"fail"|"warn"|"pending"|"change"|"quiet"|"missing";
export type Icon="chat"|"alert"|"pending"|"calendar"|"task"|"profile"|"stopped"|"acted"|"watch"|"memory"|"map"|"doc"|"inbox"|"quiet"|"unknown";
export type Result={code:string|null;tone:Tone;icon:Icon;title:string;line:string;count:number;reason:string};
export type WakeView={
  id:string;at:Date|null;time:string;full:string;title:string;tone:Tone;icon:Icon;source:string;meta:string[];excerpt:string;
  results:Result[];events:string;messages:{id:string;text:string}[];lostMessages:number;note:string;
};
export type DayGroup<T>={key:string;label:string;date:string;rows:T[]};

type Known={tone:Tone;icon:Icon;rank:number;title:string;many?:(count:number)=>string};
// Lower ranks come first. Failures, then partial results, then what is waiting, then what reached the owner, then changes, then silence.
const known:Record<string,Known>={
  failed:{tone:"fail",icon:"alert",rank:0,title:"The check did not finish"},
  write_failed:{tone:"fail",icon:"alert",rank:1,title:"A change failed"},
  exhausted:{tone:"fail",icon:"alert",rank:2,title:"Gave up after retries"},
  unread_notice_failed:{tone:"fail",icon:"alert",rank:3,title:"Could not read an X post, and the notice failed"},
  unfinished:{tone:"warn",icon:"alert",rank:10,title:"Could not finish, and told you in Chat"},
  unverified:{tone:"warn",icon:"alert",rank:11,title:"Could not confirm a change"},
  held:{tone:"warn",icon:"alert",rank:12,title:"Held a message back"},
  unread:{tone:"warn",icon:"alert",rank:13,title:"Could not read the change in time"},
  unread_told:{tone:"warn",icon:"alert",rank:14,title:"Could not read an X post, and told you in Chat"},
  unread_told_before:{tone:"warn",icon:"alert",rank:15,title:"Could not read an X post; the notice was already in Chat"},
  notice_pending:{tone:"pending",icon:"pending",rank:20,title:"A notice is waiting for delivery"},
  report_pending:{tone:"pending",icon:"pending",rank:21,title:"A report is waiting for delivery"},
  running:{tone:"pending",icon:"pending",rank:22,title:"Still running"},
  follow_up:{tone:"pending",icon:"pending",rank:23,title:"Queued a follow-up"},
  asked:{tone:"sent",icon:"chat",rank:30,title:"Asked you in Chat",many:n=>"Asked you "+n+" questions in Chat"},
  sent:{tone:"sent",icon:"chat",rank:31,title:"Sent a Chat message",many:n=>"Sent "+n+" Chat messages"},
  calendar:{tone:"change",icon:"calendar",rank:40,title:"Updated the calendar",many:n=>"Made "+n+" calendar changes"},
  task:{tone:"change",icon:"task",rank:41,title:"Updated Vault Tasks",many:n=>"Made "+n+" Vault Task changes"},
  profile:{tone:"change",icon:"profile",rank:42,title:"Updated About me"},
  stopped:{tone:"change",icon:"stopped",rank:43,title:"Stopped watching a change"},
  acted:{tone:"change",icon:"acted",rank:44,title:"Made a confirmed change",many:n=>"Made "+n+" confirmed changes"},
  derived:{tone:"change",icon:"watch",rank:45,title:"Updated what to watch"},
  memory:{tone:"change",icon:"memory",rank:46,title:"Saved a memory",many:n=>"Saved "+n+" memories"},
  map:{tone:"change",icon:"map",rank:47,title:"Updated the Vault map"},
  reviewed:{tone:"change",icon:"watch",rank:48,title:"Recorded a watch review",many:n=>"Recorded "+n+" watch reviews"},
  note:{tone:"change",icon:"doc",rank:49,title:"Updated a PI document",many:n=>"Updated "+n+" PI documents"},
  inbox:{tone:"change",icon:"inbox",rank:50,title:"Left a finding in the Inbox"},
  quiet:{tone:"quiet",icon:"quiet",rank:60,title:"Stayed quiet"},
  unknown:{tone:"missing",icon:"unknown",rank:70,title:"No reliable outcome was recorded"},
};

const sources:Record<string,string>={
  todos:"Tasks",calendar:"Calendar",mail:"Mail",weather:"Weather",factory:"Factory",news:"News",travel:"Travel",x:"X",health:"Health",
  nutrition:"Nutrition",notes:"Notes",memory:"Memory",location:"Location",event:"Event",scheduled:"Scheduled check",morning:"Morning check",
  evening:"Evening check",manual:"Manual check",reflection:"Reflection",watch:"Watch",digest:"Digest",mixed:"Multiple sources",
  followup:"Follow-up",action:"Action",github:"GitHub",worker:"Worker",alert:"Alert",reminder:"Reminder",cost:"Cost",
};
export function sourceLabel(trigger:unknown){
  if(typeof trigger!=="string"||!trigger.trim())return "Unknown source";
  const key=trigger.trim().toLowerCase();
  if(sources[key])return sources[key];
  const words=key.replace(/[_.:-]+/g," ").trim();
  return words.charAt(0).toUpperCase()+words.slice(1);
}

const quietReasons:Record<string,string>={
  no_new_evidence:"No new evidence",delayed:"Delayed",filtered:"Filtered out",budget:"Held back by the budget",paused:"Paused",
  missing_source:"A source was missing",stale_source:"A source was out of date",failed_source:"A source failed",
  failed_delivery:"Delivery failed",unknown:"The reason is unknown",
};

// Older payloads carry only the sentence. Read it conservatively and never as a success.
function infer(line:string):Known{
  const text=line.trim();
  if(/^(stayed quiet|chose silence)/i.test(text))return {...known.quiet,title:text.replace(/\.$/,"")};
  if(/(did not finish|failed|gave up)/i.test(text))return {tone:"fail",icon:"alert",rank:5,title:text.replace(/\.$/,"")};
  if(/^(could not|couldn.t|held|unable)/i.test(text))return {tone:"warn",icon:"alert",rank:16,title:text.replace(/\.$/,"")};
  if(/(waiting|pending|queued)/i.test(text))return {tone:"pending",icon:"pending",rank:24,title:text.replace(/\.$/,"")};
  if(/^(sent a chat|asked you)/i.test(text))return {tone:"sent",icon:"chat",rank:32,title:text.replace(/\.$/,"")};
  return {tone:"change",icon:"doc",rank:55,title:text.replace(/\.$/,"")};
}

// A recorded reason is already spelled out after the first sentence of the line. Show it once, not twice.
function reasonOf(reason:unknown,line:string){
  if(typeof reason!=="string"||!reason)return "";
  const at=line.indexOf(". ");
  return at>=0?line.slice(at+2).trim():"";
}

function results(outcomes:unknown):Result[]{
  if(!Array.isArray(outcomes))return [];
  const rows:{result:Result;rank:number;order:number}[]=[];
  outcomes.forEach((outcome:unknown,order)=>{
    const value=outcome as Partial<WakeOutcome>|null;
    if(!value||typeof value!=="object")return;
    const code=typeof value.code==="string"?value.code:null;
    const line=typeof value.line==="string"?value.line.trim():"";
    if(!line&&!code)return;
    const count=typeof value.count==="number"&&Number.isSafeInteger(value.count)&&value.count>0?value.count:1;
    const entry=(code&&known[code])||infer(line||"");
    const title=count>1?(entry.many?entry.many(count):entry.title+" ×"+count):entry.title;
    rows.push({rank:entry.rank,order,result:{code,tone:entry.tone,icon:entry.icon,title,line:line||entry.title,count,reason:reasonOf(value.reason,line)}});
  });
  return rows.sort((a,b)=>a.rank-b.rank||a.order-b.order).map(row=>row.result);
}

const lower=(text:string)=>text.charAt(0).toLowerCase()+text.slice(1);
const clock=(date:Date)=>date.toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"});
export function parseTime(value:unknown){
  if(typeof value!=="string")return null;
  const date=new Date(value);
  return Number.isFinite(date.getTime())?date:null;
}

export function describeWake(wake:Wake):WakeView{
  const at=parseTime(wake.at);
  const rows=results(wake.outcomes);
  const messages=(Array.isArray(wake.messages)?wake.messages:[]).filter(m=>typeof m?.text==="string"&&m.text.trim())
    .map(m=>({id:String(m.id),text:m.text.trim()}));
  const delivered=rows.filter(row=>row.code==="sent"||row.code==="asked").reduce((sum,row)=>sum+row.count,0);
  const primary:Result=rows[0]??{code:null,tone:"missing",icon:"unknown",title:"No outcome was recorded",line:"",count:1,reason:""};
  const events=wake.eventCount>0&&Number.isSafeInteger(wake.eventCount)?wake.eventCount+(wake.eventCount===1?" event":" events"):"";
  const others=rows.slice(1).map(row=>lower(row.title));
  // The diagnosis adds something only when no outcome sentence already says why.
  const quiet=wake.quietReason&&wake.quietReason!=="intentional_silence"&&!wake.deliveryConfirmed&&(primary.tone==="quiet"||primary.tone==="missing")
    &&!primary.reason?quietReasons[wake.quietReason]??"":"";
  const meta=[sourceLabel(wake.trigger),events,primary.reason||quiet,others.length?"Also "+others.join(", "):""].filter(Boolean);
  return {
    id:wake.id,at,time:at?clock(at):"–",full:at?at.toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"}):"",
    title:primary.title,tone:primary.tone,icon:primary.icon,source:sourceLabel(wake.trigger),meta,
    excerpt:messages[0]?.text.replace(/\s+/g," ")??"",results:rows,events,messages,
    lostMessages:Math.max(0,delivered-messages.length),note:quiet,
  };
}

export const dayKey=(date:Date)=>date.getFullYear()+"-"+date.getMonth()+"-"+date.getDate();
export function dayLabel(date:Date,now:Date){
  const yesterday=new Date(now.getFullYear(),now.getMonth(),now.getDate()-1);
  const short=date.toLocaleDateString(undefined,{day:"numeric",month:"short"});
  if(dayKey(date)===dayKey(now))return {label:"Today",date:short};
  if(dayKey(date)===dayKey(yesterday))return {label:"Yesterday",date:short};
  return {label:"",date:date.toLocaleDateString(undefined,{weekday:"short",day:"numeric",month:"short",year:"numeric"})};
}

/** Newest first, split by the local day. Rows with no usable time keep their order at the end. */
export function groupByDay<T extends {at:Date|null}>(rows:T[],now=new Date()):DayGroup<T>[]{
  const dated=rows.filter(row=>row.at).sort((a,b)=>b.at!.getTime()-a.at!.getTime());
  const groups:DayGroup<T>[]=[];
  for(const row of dated){
    const key=dayKey(row.at!);
    let group=groups[groups.length-1];
    if(group?.key!==key){group={key,...dayLabel(row.at!,now),rows:[]};groups.push(group);}
    group.rows.push(row);
  }
  const undated=rows.filter(row=>!row.at);
  if(undated.length)groups.push({key:"undated",label:"",date:"Undated",rows:undated});
  return groups;
}

export function validWakes(data:{wakes:Wake[]}){
  return Array.isArray(data?.wakes)&&data.wakes.every(w=>typeof w?.id==="string"&&typeof w.trigger==="string"&&
    Array.isArray(w.outcomes)&&Array.isArray(w.messages));
}
