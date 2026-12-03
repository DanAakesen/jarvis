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
      if(group.length)placed.set(msg.id,{calls:group,active:false});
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
export function ToolActivity({group}:{group:Group}){
  const [open,setOpen]=useState(group.active);
  useEffect(()=>{setOpen(group.active);},[group.active]);
  const clustered:{name:string;calls:ToolCall[]}[]=[];
  for(const call of group.calls){const prior=clustered.at(-1);if(prior?.name===call.tool)prior.calls.push(call);else clustered.push({name:call.tool,calls:[call]});}
  return <div className="tool-activity"><button type="button" className="tool-summary" aria-expanded={open} onClick={()=>setOpen(!open)}><CaretRight className="tool-chevron"/><Wrench/>Tool activity <small>{group.calls.length}</small></button>
    {open&&<div className="tool-list">{clustered.map(({name,calls})=>{
      const running=group.active&&calls.some(c=>!c.outcome);
      if(calls.length===1)return <div className="tool-line" key={calls[0].id}><StatusIcon outcome={calls[0].outcome} active={running}/><span className={running?"state-shimmer":""}>{toolLabel(name)}</span></div>;
      return <details key={calls[0].id+"-"+String(running)} open={running}><summary className="tool-line"><CaretRight className="tool-chevron"/><span className={running?"state-shimmer":""}>{toolLabel(name)}</span><small>{calls.length} calls</small></summary>
        {calls.map((c,index)=><div className="tool-line" key={c.id}><StatusIcon outcome={c.outcome} active={group.active}/><span className={!c.outcome&&group.active?"state-shimmer":""}>Call {index+1}</span></div>)}</details>;
    })}</div>}
  </div>;
}
