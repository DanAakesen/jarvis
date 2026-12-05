import { useCallback, useEffect, useRef, useState } from "react";
import { Button, SelectField } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { FactoryDelivery } from "./FactoryDelivery";
import { FactoryReadStatus, useFactoryRefresh } from "./FactoryReadStatus";
import { sampleControl, sampleCreate, sampleDetail, samplePolicy, titleCase } from "./factory-data";
import type { Job, JobDetail, Project } from "./factory-data";

type Models={deployments:{name:string;reasoningEfforts:string[]}[]};
const sampleModels=():Models=>({deployments:[]});
const validModels=(v:Models)=>Array.isArray(v?.deployments)&&v.deployments.every(d=>typeof d.name==="string"&&Array.isArray(d.reasoningEfforts));
const errorText=(e:unknown)=>e instanceof Error?e.message:"The request could not be verified.";

export function FactoryCreate({project,account,onCreated,onPolicySaved}:{project:Project;account:string|null;onCreated:(id:string)=>void;onPolicySaved:()=>void}) {
  const [title,setTitle]=useState(""),[request,setRequest]=useState(""),[agent,setAgent]=useState(project.default_agent);
  const [model,setModel]=useState(""),[reason,setReason]=useState(""),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const last=useRef({key:"",id:""}), pending=useRef(false);
  const models=useWorkspaceRead(account,"models",{},sampleModels,validModels);
  const deployments=models.data?.deployments??[];
  const efforts=[...new Set(deployments.filter(d=>!model||d.name===model).flatMap(d=>d.reasoningEfforts))];
  async function submit(){
    if(pending.current||!title.trim()||!request.trim())return;
    pending.current=true;setBusy(true);setError("");
    try {
      const fields={projectId:project.id,title:title.trim(),request:request.trim(),agent,...(model.trim()?{modelOverride:model.trim()}:{}),...(reason.trim()?{reasoningOverride:reason.trim()}:{})};
      const key=JSON.stringify(fields);
      if(last.current.key!==key)last.current={key,id:crypto.randomUUID()};
      const body={...fields,submissionId:last.current.id};
      const job=window.jarvisWindow?await window.jarvisWindow.workspace<Job>("createFactoryTask",body):sampleCreate(body);
      if(!job?.id||job.projectId!==project.id)throw Error("The new task could not be verified.");
      onCreated(job.id);
    }catch(e){setError(errorText(e));}finally{pending.current=false;setBusy(false);}
  }
  async function savePolicy(policy:string){
    if(pending.current||policy===project.policy)return;
    pending.current=true;setBusy(true);setError("");
    try {
      const receipt=window.jarvisWindow?await window.jarvisWindow.workspace<Project>("factoryPolicy",{id:project.id,policy}):samplePolicy(project.id,policy);
      if(receipt?.id!==project.id||receipt.policy!==policy)throw Error("The project policy could not be verified.");
      onPolicySaved();
    }catch(e){setError(errorText(e));}finally{pending.current=false;setBusy(false);}
  }
  return <form className="factory-form factory-material" onSubmit={e=>{e.preventDefault();void submit();}}><h2>New task</h2><fieldset disabled={busy}>
    <label>Title<input autoFocus className="ui-field" value={title} required maxLength={200} onChange={e=>setTitle(e.target.value)}/></label>
    <label>Request<textarea className="ui-field" rows={4} value={request} required maxLength={50000} onChange={e=>setRequest(e.target.value)}/></label>
    <SelectField label="Agent" value={agent} onChange={setAgent}><option value="codex">Codex</option><option value="copilot">Copilot</option></SelectField>
    <details><summary>Model and project settings</summary><div className="factory-fields">
      {deployments.length?<><SelectField label="Model" value={model} onChange={v=>{setModel(v);setReason("");}}><option value="">Project default</option>{deployments.map(d=><option key={d.name}>{d.name}</option>)}</SelectField>
      <SelectField label="Reasoning" value={reason} onChange={setReason}><option value="">Project default</option>{efforts.map(v=><option key={v}>{v}</option>)}</SelectField></>:<>
      <label>Model override<input className="ui-field" maxLength={100} value={model} onChange={e=>setModel(e.target.value)}/></label>
      <label>Reasoning override<input className="ui-field" maxLength={32} value={reason} onChange={e=>setReason(e.target.value)}/></label></>}
      <SelectField label="Project completion policy" value={project.policy} onChange={v=>void savePolicy(v)}><option value="deliver_pr">Deliver pull request</option><option value="complete_without_deployment">Complete without deployment</option></SelectField>
    </div></details><Button type="submit" disabled={!title.trim()||!request.trim()} variant="primary">Create task</Button></fieldset>{error&&<p role="alert">{error}</p>}</form>;
}

type Conflict={conflict:{error:string;reason?:string;confirmationRequired?:boolean}};
function controls(task:Job) {
  const expired=task.latestSessionEndReason==="idle_expired";
  switch(task.state){
    case "Ready":return ["cancel"];
    case "Running":return ["steer","pause",...(expired?["recover"]:[]),"cancel"];
    case "Paused":return ["resume","cancel"];
    case "NeedsAttention":return [...(expired||task.latestSessionEndReason==="crashed"?["recover"]:!task.latestSessionEndReason&&task.attemptCount>0?["retry"]:[]),"cancel"];
    default:return [];
  }
}
export function FactoryDetail({account,id}:{account:string|null;id:string}) {
  const [offset,setOffset]=useState(0),[message,setMessage]=useState(""),[error,setError]=useState("");
  const [choice,setChoice]=useState<{action:string;message:string;explanation:string}|null>(null),[busy,setBusy]=useState(false);
  const hold=useRef(false);
  const preview=useCallback(()=>{const t=sampleDetail(id);return {...t,events:t.events.slice(offset,offset+100)};},[id,offset]);
  const valid=useCallback((t:JobDetail)=>t?.id===id&&Array.isArray(t.events)&&Array.isArray(t.usage),[id]);
  const read=useWorkspaceRead(account,"factoryTask",{id,eventLimit:"100",eventOffset:String(offset)},preview,valid);
  useFactoryRefresh(read.refresh);
  async function run(action:string,text:string,confirm=false) {
    if(hold.current)return;
    hold.current=true;setBusy(true);setError("");setChoice(null);
    try {
      const data=window.jarvisWindow?await window.jarvisWindow.workspace<Job|Conflict>(action==="retry"?"factoryRetry":"factoryControl",action==="retry"?{id}:{id,action,message:text,confirm}):sampleControl(id,action,text);
      if("conflict" in data){
        if(data.conflict.confirmationRequired){setChoice({action,message:text,explanation:data.conflict.error});return;}
        throw Error(data.conflict.error);
      }
      if(data.id!==id)throw Error("The updated task could not be verified.");
      if(action==="steer")setMessage("");
      setOffset(0);
    }catch(e){setError(errorText(e));}finally{read.refresh();hold.current=false;setBusy(false);}
  }
  const task=read.data, actions=task?controls(task):[];
  useEffect(()=>{window.dispatchEvent(new Event("jarvis-factory-visible"));},[task?.id,task?.issueNumber]);
  return <><FactoryReadStatus read={read}/>{task&&<article className="factory-detail factory-material" data-factory-task={task.id} data-focused-issue={task.issueNumber}>
    <small>{titleCase(task.state)} · {titleCase(task.agent)}{task.issueNumber?" · #"+task.issueNumber:""}</small><h2>{task.title}</h2><FactoryDelivery key={task.id} account={account} id={task.id}/><p className="factory-request">{task.request}</p>
    {task.activity&&<p>{task.activity}</p>}<dl>{[["Branch",task.branch],["Pull request",task.pullRequest?"#"+task.pullRequest.number:undefined],["Attempts",String(task.attemptCount)]].filter(([,v])=>v).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    {actions.includes("steer")&&<label>Steer task<textarea className="ui-field" value={message} maxLength={65536} onChange={e=>setMessage(e.target.value)} rows={2}/></label>}
    <div className="factory-tools">{actions.map(action=><Button key={action} variant="quiet" disabled={busy||!!choice||action==="steer"&&!message.trim()} onClick={()=>void run(action,message.trim())}>{titleCase(action)}</Button>)}</div>
    {choice&&<div role="group" aria-label="Confirm action"><p>{choice.explanation}</p><Button onClick={()=>void run(choice.action,choice.message,true)}>Confirm {choice.action}</Button><Button variant="quiet" onClick={()=>setChoice(null)}>Go back</Button></div>}
    {error&&<p role="alert">{error}</p>}<h3>Activity</h3>{task.events.length?<ol>{task.events.map(e=><li key={e.id}><span>{e.summary||titleCase(e.type)}</span><small>{titleCase(e.source)} · {new Date(e.at).toLocaleString()}</small></li>)}</ol>:<p>No events in this page.</p>}
    {(offset>0||task.events.length===100)&&<div className="factory-tools"><Button disabled={!offset} onClick={()=>setOffset(offset-100)}>Previous events</Button><Button disabled={task.events.length!==100||offset>=10000} onClick={()=>setOffset(offset+100)}>Next events</Button></div>}
    {!!task.usage.length&&<details><summary>Usage</summary>{task.usage.map((u,i)=><p key={u.id??i}>{titleCase(u.source)} · {u.quantity.toLocaleString()} {titleCase(u.metric).toLowerCase()}{u.costDkk!=null?" · "+(u.estimated?"≈ ":"")+u.costDkk.toLocaleString(undefined,{style:"currency",currency:"DKK"}):""}</p>)}</details>}
  </article>}</>;
}
