import { useEffect, useState } from "react";
import { CaretRight, Check, CircleNotch, Prohibit, WarningCircle, Wrench } from "@phosphor-icons/react";
import {
  mergeActivity,
  openedUnverified,
  placeTools,
  type ActivityMessage,
  type Group,
  type Outcome,
  type ToolCall,
} from "./tool-activity";
import "./tool-activity.css";

export { mergeActivity, openedUnverified, placeTools };
export type { ActivityMessage, Group, ToolCall };

function toolLabel(raw:string){return raw==="browser_do"?"Browser":raw==="browser_do_shared"?"Shared browser":raw.replace(/[_-]+/g," ").replace(/^./,s=>s.toUpperCase());}
function StatusIcon({outcome,active}:{outcome?:Outcome;active:boolean}){
  const Icon=outcome==="ok"?Check:outcome==="refused"?Prohibit:outcome==="error"?WarningCircle:!outcome&&active?CircleNotch:Wrench;
  const label=outcome==="partialUnknown"?"Partially completed · Some unconfirmed":outcome==="partial"?"Partially completed":outcome==="ok"?"Succeeded":outcome==="refused"?"Refused":outcome==="error"?"Failed":!outcome&&active?"Running":"Outcome unconfirmed";
  return <Icon size={15} role="img" aria-label={label} className={!outcome&&active?"tool-running":""}/>;
}

function DeskActivity({group}: {group: Group}) {
  const [open, setOpen] = useState(false);
  const {calls, active} = group;
  const running = active && calls.find(c => !c.outcome);
  const failed = calls.some(c => !openedUnverified(c) && (c.outcome === "error" || c.outcome === "refused"));
  const uncertain = calls.some(openedUnverified);
  const unconfirmed = calls.some(c => c.outcome === "unconfirmed");
  const partialUnknown = calls.some(c => c.outcome === "partialUnknown");
  const partial = calls.some(c => c.outcome === "partial");
  const count = calls.length + (calls.length === 1 ? " step" : " steps");
  return <>
    <button type="button" className={"jv-toolsum" + (running ? " is-running" : "")} aria-expanded={open} onClick={() => setOpen(!open)}>
      {running && <><Wrench className="jv-toolsum__tool" aria-hidden="true"/><span className="jv-toolsum__name jv-trunc">{toolLabel(running.tool)}</span></>}
      <span>{count}</span>
      {partialUnknown ? <span className="is-unverified">Partially completed · Some unconfirmed</span> :
        partial ? <span className="is-unverified">Partially completed</span> :
        unconfirmed ? <span className="is-unverified">Outcome unconfirmed</span> :
        failed ? <WarningCircle className="is-bad" role="img" aria-label="Some steps failed"/> :
        uncertain ? <span className="is-unverified">Opened · unverified</span> : null}
      <CaretRight className="jv-toolsum__caret" aria-hidden="true"/>
    </button>
    {open && <div className="jv-tools">{calls.map((call, index) => {
      const state = call.outcome === "partialUnknown" || call.outcome === "partial" || call.outcome === "unconfirmed" || openedUnverified(call) ? "unverified" : call.outcome ?? (active ? "running" : "unknown");
      return <div key={call.id} className={"is-" + state} style={{animationDelay:Math.min(index,8)*35+"ms"}}>
        <Wrench aria-hidden="true"/><span className="jv-trunc">{toolLabel(call.tool)}</span>
        {state === "unverified" ? <span>{call.outcome === "partialUnknown" ? "Partially completed · Some unconfirmed" : call.outcome === "partial" ? "Partially completed" : call.outcome === "unconfirmed" ? "Outcome unconfirmed" : "Opened, verification unavailable"}</span> :
          <StatusIcon outcome={call.outcome} active={active}/>}
      </div>;
    })}</div>}
  </>;
}

export function ToolActivity({group,desk=false}:{group:Group;desk?:boolean}){
  return desk ? <DeskActivity group={group}/> : <CompactActivity group={group}/>;
}
function CompactActivity({group}:{group:Group}){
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
