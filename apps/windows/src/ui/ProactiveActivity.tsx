import {useMemo,useState,type ReactNode} from "react";
import {ArrowClockwise,Brain,CalendarBlank,CaretRight,ChatCircleText,CheckSquare,Eye,FileText,Hourglass,Lightning,MapTrifold,Moon,Question,Tray,UserCircle,WarningCircle,EyeSlash} from "@phosphor-icons/react";
import {IconButton} from "../design/Buttons";
import {Loading,refreshDim,refreshLine} from "../design/Loading";
import {useWorkspaceRead} from "./useWorkspaceRead";
import {useEpochRefresh} from "./ProactiveOwner";
import {describeWake,groupByDay,validWakes,type Icon,type Wake,type WakeView} from "./proactive-activity";
import {LinkedText} from "./LinkedText";
import "./proactive-activity.css";

const icons:Record<Icon,ReactNode>={
  chat:<ChatCircleText/>,alert:<WarningCircle/>,pending:<Hourglass/>,calendar:<CalendarBlank/>,task:<CheckSquare/>,profile:<UserCircle/>,
  stopped:<EyeSlash/>,acted:<Lightning/>,watch:<Eye/>,memory:<Brain/>,map:<MapTrifold/>,doc:<FileText/>,inbox:<Tray/>,quiet:<Moon/>,unknown:<Question/>,
};
const empty=()=>({wakes:[] as Wake[]});

function Extra({view,id}:{view:WakeView;id:string}){
  return <div className="pa-extra" id={id}>
    <p className="pa-when">{[view.full,view.source,view.events].filter(Boolean).join(" · ")}</p>
    {view.results.length>0?<ul className="pa-results">{view.results.map((result,i)=><li key={i} data-tone={result.tone}>
      <span className="pa-result-icon" aria-hidden="true">{icons[result.icon]}</span>
      <span><strong>{result.title}</strong>{result.reason&&<span className="pa-reason"> {result.reason}</span>}</span>
    </li>)}</ul>:<p>No outcome was recorded for this check.</p>}
    {view.note&&<p className="pa-note">{view.note}</p>}
    {view.messages.length>0&&<div className="pa-messages">
      <h4>{view.messages.length===1?"Chat message":"Chat messages"}</h4>
      {view.messages.map(message=><p key={message.id}><LinkedText text={message.text}/></p>)}
    </div>}
    {view.lostMessages>0&&<p className="pa-note">{view.lostMessages===1?"One sent message is":view.lostMessages+" sent messages are"} no longer available to show.</p>}
  </div>;
}

function Row({view,open,toggle}:{view:WakeView;open:boolean;toggle:()=>void}){
  const id="pa-w-"+view.id.replace(/[^a-z0-9_-]/gi,"");
  return <article className="pa-row" data-tone={view.tone} data-open={open||undefined}>
    <button type="button" className="pa-line" aria-expanded={open} aria-controls={open?id:undefined} onClick={toggle}>
      <time className="pa-time num-sm" dateTime={view.at?.toISOString()}>{view.time}</time>
      <span className="pa-icon" aria-hidden="true">{icons[view.icon]}</span>
      <span className="pa-sum">
        <strong>{view.title}</strong>
        <span className="pa-meta">{view.meta.join(" · ")}</span>
        {!open&&view.excerpt&&<span className="pa-excerpt">{view.excerpt}</span>}
      </span>
      <CaretRight className="pa-chev" aria-hidden="true"/>
    </button>
    {open&&<Extra view={view} id={id}/>}
  </article>;
}

export function WakeLog({account}:{account:string|null}){
  const read=useWorkspaceRead(account,"proactiveWakes",{},empty,validWakes);
  useEpochRefresh(read.refresh);
  const [open,setOpen]=useState<ReadonlySet<string>>(new Set());
  const views=useMemo(()=>(read.data?.wakes??[]).map(describeWake),[read.data]);
  const groups=useMemo(()=>groupByDay(views),[views]);
  const flip=(id:string)=>setOpen(previous=>{const next=new Set(previous);if(!next.delete(id))next.add(id);return next;});
  if(!read.data&&read.error)return <p className="pa-state" role="alert">PI activity could not be loaded. <button type="button" className="jv-btn jv-btn--sm" onClick={read.refresh}>Retry</button></p>;
  if(!read.data)return <Loading rows={4}/>;
  return <section className="pa pa-activity" aria-label="PI activity">
    <div className={"pa-bar"+(read.loading?refreshLine:"")}>
      <span className="pa-sub">{views.length>=50?"The latest 50 checks":views.length===1?"1 check":views.length+" checks"}</span>
      <IconButton label="Refresh PI activity" onClick={read.refresh}><ArrowClockwise/></IconButton>
    </div>
    {read.error&&<p className="pa-state" role="alert">PI activity could not be refreshed. What is shown was loaded earlier. <button type="button" className="jv-btn jv-btn--sm" onClick={read.refresh}>Retry</button></p>}
    {!views.length?<p className="pa-state">No background activity yet.</p>:
    <div className={read.loading?refreshDim.trim():undefined}>
      {groups.map(group=><div className="pa-day" key={group.key} role="group" aria-label={(group.label?group.label+" ":"")+group.date}>
        <h3 className="pa-dayhead">{group.label&&<b>{group.label}</b>}<span>{group.date}</span></h3>
        {group.rows.map(view=><Row key={view.id} view={view} open={open.has(view.id)} toggle={()=>flip(view.id)}/>)}
      </div>)}
    </div>}
  </section>;
}
