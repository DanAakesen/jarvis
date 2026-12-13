import { useEffect, useState } from "react";
import type { BackgroundJob } from "@jarvis/contracts";
import { Clock, Plus, ThumbsDown, ThumbsUp, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { useWorkspaceRead } from "./useWorkspaceRead";

import {reminder} from "../../shared/reminders.mjs";
type Finding={
  id:string;title:string;body:string;dueAt:string|null;suggestionScope:string;
  feedback:string|null;fewerLikeThis?:boolean;state:string;createdAt:string;todoAdded:boolean;
  evidence:{source:string;label:string;task?:{path:string;version:string};observedAt:string}[];
};
export type TaskSuggestion=Pick<Finding,"title"|"dueAt"|"suggestionScope">;
const api=window.jarvisWindow;
const findings=()=>({items:[] as Finding[]});
const jobs=()=>({jobs:[] as BackgroundJob[]});
const validFindings=(data:ReturnType<typeof findings>)=>Array.isArray(data?.items);
const validJobs=(data:ReturnType<typeof jobs>)=>Array.isArray(data?.jobs);

function Discuss({id,open}:{id:string;open:()=>void}){
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function select(){
    setBusy(true);setError("");
    try{
      await window.jarvisWindow?.workspace("discussFinding",{id});
      open();
    }catch{setError("Could not select this item for Chat. Try again.");}
    finally{setBusy(false);}
  }
  return <>{error&&<p role="alert">{error}</p>}<Button variant="quiet" disabled={busy} onClick={()=>void select()}>Discuss in Chat</Button></>;
}
const noReminder=():Finding=>{throw Error("Reminder unavailable.");};
const validReminder=(item:Finding)=>reminder(item)&&typeof item.title==="string";
export function Reminder({account,id,discuss,library,openTask}:{account:string|null;id:string;discuss:()=>void;library?:import("../library/useLibrary").Library;openTask?:(id:string)=>void}){
  const report=useWorkspaceRead(account,"finding",{id},noReminder,validReminder);
  const item=report.data;
  if(report.error)return <p role="alert">Could not open this reminder. <Button variant="quiet" onClick={report.refresh}>Retry</Button></p>;
  if(!item)return <p role="status">Opening reminder…</p>;
  if(item.id.toLowerCase()!==id.toLowerCase()||!["seen","new"].includes(item.state))return <p role="status">This reminder is no longer active.</p>;
  const ref=item.evidence?.find(f=>f.source==="todos"&&f.task)?.task;
  const matches=ref&&library?.tasks.items.filter(t=>t.noteId===ref.path&&t.version===ref.version);
  return <article data-selected="true"><small>{new Date(item.dueAt!).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})}</small>
    <p><strong>{item.title}</strong></p><p>{item.body}</p><footer>{ref&&library&&(matches?.length===1?
      <Button variant="quiet" onClick={()=>openTask?.(matches[0].id)}>Open task</Button>:
      <Button variant="quiet" onClick={library.refresh}>Refresh to find original task</Button>)}
      <Discuss id={item.id} open={discuss}/></footer></article>;
}
export function Suggestions({account,create,discuss}:{account:string|null;create:(item:TaskSuggestion)=>void;discuss:()=>void}){
  const [previous,setPrevious]=useState(false);
  const report=useWorkspaceRead(account,"findings",{state:previous?"earlier":"open"},findings,validFindings);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function feedback(id:string,action:string){
    if(busy)return;
    setBusy(true);setError("");
    try{
      const until=new Date();until.setDate(until.getDate()+1);until.setHours(9,0,0,0);
      await api?.workspace("findingFeedback",{id,action,...(action==="snooze"?{snoozeUntil:until.toISOString()}:{})});
      report.refresh();
    }catch(e){setError(e instanceof Error?e.message:"Could not update this suggestion.");}
    finally{setBusy(false);}
  }
  return <section>
    <Button variant="quiet" onClick={()=>setPrevious(!previous)}>{previous?"Current suggestions":"Earlier suggestions"}</Button>
    {(report.error||error)&&<p role="alert">{error||report.error}</p>}
    {!report.error&&!report.data?.items.length&&<p role="status">{report.loading?"Checking suggestions…":"No suggestions here."}</p>}
    {report.data?.items.map(item=><article key={item.id}>
      <details onToggle={e=>{if(e.currentTarget.open&&item.state==="new")void feedback(item.id,"seen");}}>
        <summary>{item.title}</summary>
        {reminder(item)&&<small>Task reminder · {new Date(item.dueAt!).toLocaleString()}</small>}
        <p>{item.body}</p>
        {item.evidence.map((v,i)=><p key={i}><small>{v.source}</small> · {v.label}</p>)}
        <small>{new Date(item.createdAt).toLocaleString()}</small>
        <div><Discuss id={item.id} open={discuss}/></div>
        <footer>
          <IconButton label="Useful" aria-pressed={item.feedback==="useful"} disabled={busy} onClick={()=>void feedback(item.id,"useful")}><ThumbsUp size={16}/></IconButton>
          <IconButton label="Incorrect" aria-pressed={item.feedback==="wrong"} disabled={busy} onClick={()=>void feedback(item.id,"wrong")}><ThumbsDown size={16}/></IconButton>
          <Button variant="quiet" disabled={busy} onClick={()=>void feedback(item.id,item.fewerLikeThis?"undo_fewer":"fewer")}>{item.fewerLikeThis?"Undo fewer":"Fewer like this"}</Button>
        </footer>
        <footer>
          {!reminder(item)&&!item.todoAdded&&<Button variant="quiet" onClick={()=>create(item)}><Plus size={15}/>Task</Button>}
          {!previous&&<>
            <Button variant="quiet" disabled={busy} onClick={()=>void feedback(item.id,"snooze")}><Clock size={15}/>Tomorrow</Button>
            <IconButton label="Dismiss suggestion" disabled={busy} onClick={()=>void feedback(item.id,"dismiss")}><X size={16}/></IconButton>
          </>}
        </footer>
      </details>
    </article>)}
  </section>;
}

export function Jobs({account,open}:{account:string|null;open:(id:string)=>boolean}){
  const report=useWorkspaceRead(account,"jobs",{},jobs,validJobs);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>api?.onWorkspaceEvent(e=>{if(e.type==="job"||e.type==="ready")report.refresh();}),[account]);
  async function update(job:BackgroundJob){
    if(busy)return;
    setBusy(true);setError("");
    try{await api?.workspace(job.status==="running"?"cancelJob":"dismissJob",{id:job.jobId});}
    catch(e){setError(e instanceof Error?e.message:"Could not update this job.");}
    finally{report.refresh();setBusy(false);}
  }
  return <section>
    {(report.error||error)&&<p role="alert">{error||report.error}</p>}
    {!report.error&&!report.data?.jobs.length&&<p role="status">{report.loading?"Checking jobs…":"No background jobs."}</p>}
    {report.data?.jobs.map(job=><article key={job.jobId}>
      <small>{job.status==="done"?"Completed":job.status} · {new Date(job.updatedAt).toLocaleString()}</small>
      <p>{job.title}</p>{job.detail&&<small>{job.detail}</small>}
      {job.status==="running"&&<progress max={job.steps||1} value={job.steps?job.step:undefined}/>}
      <footer>{job.viewId&&<Button variant="quiet" onClick={()=>{if(!open(job.viewId!))setError("This result is no longer open. Check the original reply in Chat.");}}>Show result</Button>}
        <Button variant="quiet" disabled={busy} onClick={()=>void update(job)}>{job.status==="running"?"Cancel job":"Dismiss"}</Button>
      </footer>
    </article>)}
  </section>;
}
