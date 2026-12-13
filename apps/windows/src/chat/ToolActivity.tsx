import { useEffect, useState } from "react";
import { CaretRight, Check, CircleNotch, Prohibit, WarningCircle, Wrench } from "@phosphor-icons/react";
import "./tool-activity.css";

type Outcome = "ok"|"refused"|"error";
export type ToolCall = {id:string;tool:string;outcome?:Outcome;messageId?:string};
export type ActivityMessage = {reminderItemId?:string;blocks?:unknown[];id:string;role:string;text:string;historical?:boolean;sessionId?:string;channel?:string;interrupted?:boolean;attachments?:{id:string;name:string;size:number}[];toolCalls?:ToolCall[]};
type Group = {calls:ToolCall[];active:boolean};
const outcomes = new Set(["ok","refused","error"]);

export function mergeActivity(previous:ToolCall[],event:Record<string,unknown>):ToolCall[] {
  const {activityId:id,toolName:tool,messageId,outcome,type}=event;
  if(typeof id!=="string"||typeof tool!=="string"||typeof messageId!=="string")return previous;
  if(type!=="tool-call-started" && (type!=="tool-call-finished"||!outcomes.has(String(outcome))))return previous;
  const call:ToolCall={id,tool,messageId,...(type==="tool-call-finished"?{outcome:outcome as Outcome}:{})};
  const found=previous.find(c=>c.id===id);
  if(!found)return [...previous,call];
  if(found.outcome||!call.outcome)return previous;
  return previous.map(c=>c.id===id?call:c);
}
function combine(left:ToolCall[],right:ToolCall[]){
  const byId=new Map<string,ToolCall>();
  for(const call of [...left,...right]){
    if(typeof call?.tool!=="string"||typeof call.id!=="string")continue;
    if(!byId.get(call.id)?.outcome)byId.set(call.id,call);
  }
  return [...byId.values()];
}
export function placeTools(messages:ActivityMessage[],live:ToolCall[],busy:boolean) {
  const pending=new Map<string,{anchor:string;calls:ToolCall[]}>();
  const byRequest=new Map<string,ToolCall[]>();
  for(const tool of live)if(tool.messageId){
    const group=byRequest.get(tool.messageId)??[];
    group.push(tool);byRequest.set(tool.messageId,group);
  }
  const placed=new Map<string,Group>();
  for(const msg of messages){
    if(msg.id==="streaming")continue;
    const key=(msg.channel??"chat")+":"+(msg.sessionId??"");
    const calls=combine(msg.toolCalls??[],byRequest.get(msg.id)??[]);
    const prior=pending.get(key);
    if(msg.role==="user"){
      if(prior||calls.length)pending.set(key,{anchor:msg.id,calls:combine(prior?.calls??[],calls)});
    }else{
      const group=combine(msg.interrupted?[]:prior?.calls??[],calls);
      // A call that has started and not finished is still running, also when a reply has already arrived in the same turn.
      if(group.length)placed.set(msg.id,{calls:group,active:busy&&group.some(c=>!c.outcome&&byRequest.has(c.messageId??""))});
      if(!msg.interrupted)pending.delete(key);
    }
  }
  for(const p of pending.values())placed.set(p.anchor,{calls:p.calls,active:busy&&p.calls.some(c=>byRequest.has(c.messageId??""))});
  return placed;
}
function toolLabel(raw:string){return raw.replace(/[_-]+/g," ").replace(/^./,s=>s.toUpperCase());}
function StatusIcon({outcome,active}:{outcome?:Outcome;active:boolean}){
  const Icon=outcome==="ok"?Check:outcome==="refused"?Prohibit:outcome==="error"?WarningCircle:active?CircleNotch:Wrench;
  const label=outcome==="ok"?"Succeeded":outcome==="refused"?"Refused":outcome==="error"?"Failed":active?"Running":"Outcome unconfirmed";
  return <Icon size={15} role="img" aria-label={label} className={!outcome&&active?"tool-running":""}/>;
}
/** Tool activity in the Jarvis design system: one collapsed line (count, tools, outcome) that opens to the list. */
function DeskActivity({group,open,toggle,clustered}:{group:Group;open:boolean;toggle:()=>void;clustered:{name:string;calls:ToolCall[]}[]}){
  const bad=group.calls.some(c=>c.outcome==="error"||c.outcome==="refused"), done=group.calls.every(c=>c.outcome);
  const state=(calls:ToolCall[])=>calls.some(c=>c.outcome==="error")?"error":calls.some(c=>c.outcome==="refused")?"refused":calls.every(c=>c.outcome==="ok")?"ok":group.active?"running":"unknown";
  const marks={ok:Check,error:WarningCircle,refused:Prohibit,running:null,unknown:null};
  const labels={ok:"Succeeded",error:"Failed",refused:"Refused",running:"Running",unknown:"Outcome unconfirmed"};
  const running=group.active, Sum=running?null:bad?WarningCircle:done?Check:null;
  // No frames: one quiet line that opens to a plain list. While a call runs, the wrench works and the text shimmers.
  return <>
    <button type="button" className={"jv-toolsum"+(running?" is-running":"")} aria-expanded={open} onClick={toggle}><Wrench className="jv-toolsum__tool" aria-hidden="true"/><span className="jv-toolsum__name">{running?"Working":"Tool activity"}</span><span className="jv-count">{group.calls.length}</span>
      <span className="jv-faint">{clustered.map(c=>toolLabel(c.name)+(c.calls.length>1?" × "+c.calls.length:"")).join(" · ")}</span>
      {Sum&&<Sum role="img" aria-label={bad?"Some calls failed":"All calls succeeded"} className={bad?"is-bad":"is-ok"}/>}{!running&&!Sum&&<span className="jv-sr">Outcome unconfirmed</span>}{running&&<span className="jv-sr">Running</span>}<CaretRight className="jv-toolsum__caret" aria-hidden="true"/></button>
    {open&&<div className="jv-tools">{clustered.map(({name,calls},i)=>{
      const s=state(calls), Mark=marks[s];
      return <div className={"is-"+s} key={calls[0].id} style={{animationDelay:Math.min(i,8)*35+"ms"}}><Wrench aria-hidden="true"/><span>{toolLabel(name)}</span>{calls.length>1&&<span className="jv-faint">× {calls.length}</span>}{Mark?<Mark role="img" aria-label={labels[s]}/>:<span className="jv-sr">{labels[s]}</span>}</div>;
    })}</div>}
  </>;
}
export function ToolActivity({group,desk=false}:{group:Group;desk?:boolean}){
  const [open,setOpen]=useState(group.active);
  useEffect(()=>{setOpen(group.active);},[group.active]);
  const clustered:{name:string;calls:ToolCall[]}[]=[];
  for(const call of group.calls){const prior=clustered.at(-1);if(prior?.name===call.tool)prior.calls.push(call);else clustered.push({name:call.tool,calls:[call]});}
  if(desk)return <DeskActivity group={group} open={open} toggle={()=>setOpen(!open)} clustered={clustered}/>;
  return <div className="tool-activity"><button type="button" className="tool-summary" aria-expanded={open} onClick={()=>setOpen(!open)}><CaretRight className="tool-chevron"/><Wrench/>Tool activity <small>{group.calls.length}</small></button>
    {open&&<div className="tool-list">{clustered.map(({name,calls})=>{
      const running=group.active&&calls.some(c=>!c.outcome);
      if(calls.length===1)return <div className="tool-line" key={calls[0].id}><StatusIcon outcome={calls[0].outcome} active={running}/><span className={running?"state-shimmer":""}>{toolLabel(name)}</span></div>;
      return <details key={calls[0].id+"-"+String(running)} open={running}><summary className="tool-line"><CaretRight className="tool-chevron"/><span className={running?"state-shimmer":""}>{toolLabel(name)}</span><small>{calls.length} calls</small></summary>
        {calls.map((c,index)=><div className="tool-line" key={c.id}><StatusIcon outcome={c.outcome} active={group.active}/><span className={!c.outcome&&group.active?"state-shimmer":""}>Call {index+1}</span></div>)}</details>;
    })}</div>}
  </div>;
}
