import { useEffect, useState } from "react";
import type { BackgroundJob } from "@jarvis/contracts";
import { Clock, Plus, ThumbsDown, ThumbsUp, X } from "@phosphor-icons/react";
import { Button, IconButton } from "./Controls";
import { useWorkspaceRead } from "./useWorkspaceRead";

type Finding={
  id:string;title:string;body:string;dueAt:string|null;suggestionScope:string;
  feedback:string|null;fewerLikeThis?:boolean;state:string;createdAt:string;todoAdded:boolean;
  evidence:{source:string;label:string;observedAt:string}[];
};
export type TaskSuggestion=Pick<Finding,"title"|"dueAt"|"suggestionScope">;
const api=window.jarvisWindow;
const findings=()=>({items:[] as Finding[]});
const jobs=()=>({jobs:[] as BackgroundJob[]});
const validFindings=(data:ReturnType<typeof findings>)=>Array.isArray(data?.items);
const validJobs=(data:ReturnType<typeof jobs>)=>Array.isArray(data?.jobs);

export function Suggestions({account,create}:{account:string|null;create:(item:TaskSuggestion)=>void}){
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
        <p>{item.body}</p>
        {item.evidence.map((v,i)=><p key={i}><small>{v.source}</small> · {v.label}</p>)}
        <small>{new Date(item.createdAt).toLocaleString()}</small>
        <footer>
          <IconButton label="Useful" aria-pressed={item.feedback==="useful"} disabled={busy} onClick={()=>void feedback(item.id,"useful")}><ThumbsUp size={16}/></IconButton>
          <IconButton label="Incorrect" aria-pressed={item.feedback==="wrong"} disabled={busy} onClick={()=>void feedback(item.id,"wrong")}><ThumbsDown size={16}/></IconButton>
          <Button variant="quiet" disabled={busy} onClick={()=>void feedback(item.id,item.fewerLikeThis?"undo_fewer":"fewer")}>{item.fewerLikeThis?"Undo fewer":"Fewer like this"}</Button>
        </footer>
        <footer>
          {!item.todoAdded&&<Button variant="quiet" onClick={()=>create(item)}><Plus size={15}/>Task</Button>}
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
