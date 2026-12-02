import type { FactoryLocation } from "./factory-navigation";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { ArrowClockwise, ArrowUpRight, CaretLeft, CaretRight, GitBranch, GitPullRequest, MagnifyingGlass, Plus } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { columns, sampleBoard, sampleJobs, sampleProjects, sampleReleases, states, titleCase } from "./factory-data";
import type { Board, Job, Project, Releases } from "./factory-data";
import { FactoryCreate, FactoryDetail } from "./FactoryTask";
import "./desktop-factory.css";

type View = "Board" | "Tasks" | "Releases";
type ProjectProps = {account:string|null; project:Project; onOpen:(id:string)=>void};
const validProjects=(p:Project[])=>Array.isArray(p)&&p.every(row=>row.id&&row.name&&row.repo);
const validTasks=(p:{tasks:Job[]})=>Array.isArray(p?.tasks)&&p.tasks.every(row=>row.id&&row.title);
const validReleases=(p:Releases)=>!!p?.project&&[p.releases,p.workflowRuns,p.pullRequests,p.deployments].every(Array.isArray);
const formatDate=(s:string)=>new Date(s).toLocaleDateString(undefined,{month:"short",day:"numeric"});

import { FactoryReadStatus, useFactoryRefresh } from "./FactoryReadStatus";

function GitHubLink({repo,kind,id}:{repo:string;kind:"issues"|"pull"|"commit";id:number|string}) {
  const [failed,setFailed]=useState(false);
  const api=window.jarvisWindow;
  if(!api||!/^[-\w.]+\/[-\w.]+$/.test(repo)||!/^[a-f0-9]+$/i.test(String(id)))return null;
  const label=kind==="issues"?"Issue":kind==="pull"?"PR":"Commit";
  return <><Button variant="quiet" aria-label={"Open "+label+" "+id+" on GitHub"} onClick={()=>{
    setFailed(false);
    void api.openWebLink("https://github.com/"+repo+"/"+kind+"/"+id).catch(()=>setFailed(true));
  }}>{label}<ArrowUpRight size={14}/></Button>
  {failed&&<small role="alert">Could not open GitHub.</small>}</>;
}

function BoardView({account,project,onOpen,issueNumber}:ProjectProps & {issueNumber?:number}) {
  const [query,setQuery]=useState("");
  const valid=useCallback((board:Board)=>board?.project?.id===project.id&&Array.isArray(board.columns)&&board.columns.every(c=>Array.isArray(c.cards)&&c.cards.every(card=>card.issue?.title&&Array.isArray(card.issue.blockedBy))),[project.id]);
  const read=useWorkspaceRead(account,"factoryBoard",{project:project.id},sampleBoard,valid);
  useFactoryRefresh(read.refresh);
  useLayoutEffect(()=>{if(issueNumber)setQuery("#"+issueNumber);},[issueNumber]);
  useEffect(()=>{window.dispatchEvent(new Event("jarvis-factory-visible"));},[query,read.data]);
  const search=query.trim().toLowerCase();
  return <><div className="factory-tools"><label className="ui-search"><MagnifyingGlass size={17}/><input aria-label="Find an issue" type="search" placeholder="Find an issue or #" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    <IconButton label="Refresh board" onClick={read.refresh}><ArrowClockwise size={18}/></IconButton></div>
    <FactoryReadStatus read={read}/>{read.data?.stale&&<p role="status">Showing the last available board.</p>}
    {read.data&&<div className="factory-board">{Object.entries(columns).map(([id,name])=>{
      const all=read.data!.columns.find(c=>c.id===id)?.cards??[];
      const cards=all.filter(c=>/^#\d+$/.test(search)?search==="#"+c.issue.number:!search||c.issue.title.toLowerCase().includes(search)||String(c.issue.number)===search.replace(/^#/,""));
      return <section className="factory-lane factory-material" key={id} data-stage={id}><h3><i/>{name}<small>{cards.length}</small></h3>
        {cards.map(({issue,pr,task})=><article key={issue.number} className="factory-ticket" data-focused-issue={search==="#"+issue.number&&!read.data?.stale?issue.number:undefined}><div className="factory-external"><small>#{issue.number}</small>
            <GitHubLink repo={project.repo} kind="issues" id={issue.number}/>
            {pr&&<GitHubLink repo={project.repo} kind="pull" id={pr.number}/>}</div>
          {task?<button className="factory-link" onClick={()=>onOpen(task.id)}>{issue.title}<CaretRight size={14}/></button>:<strong>{issue.title}</strong>}
          <div className="factory-meta">{task&&<span>{titleCase(task.agent)}</span>}{pr&&<span><GitPullRequest size={14}/> {pr.draft?"Draft ":""}PR {pr.number} · {pr.checks}</span>}{issue.labels.map(l=><span key={l}>{l}</span>)}</div>
          {issue.blockedBy.length>0&&<small>Blocked by {issue.blockedBy.map(n=>"#"+n).join(", ")}</small>}</article>)}
        {!cards.length&&<p>{search?"No matches":"No issues"}</p>}</section>;
    })}</div>}</>;
}

function TaskList({account,project,onOpen}:ProjectProps) {
  const [offset,setOffset]=useState(0),[state,setState]=useState(""),[agent,setAgent]=useState("");
  const preview=useCallback(()=>({...sampleJobs(),offset,tasks:sampleJobs().tasks.filter(t=>(!agent||agent===t.agent)&&(!state||state===t.state)).slice(offset,offset+50)}),[state,agent,offset]);
  const read=useWorkspaceRead(account,"factoryTasks",{projectId:project.id,offset:String(offset),limit:"50",state,agent},preview,validTasks);
  useFactoryRefresh(read.refresh);
  return <><div className="factory-tools"><SelectField label="State" value={state} onChange={s=>{setState(s);setOffset(0);}}><option value="">All states</option>{states.map(s=><option key={s}>{s}</option>)}</SelectField>
    <SelectField label="Agent" value={agent} onChange={s=>{setAgent(s);setOffset(0);}}><option value="">All agents</option><option>codex</option><option>copilot</option></SelectField></div>
    <FactoryReadStatus read={read}/>{read.data&&<div className="factory-list factory-material">{read.data.tasks.map(t=><button key={t.id} className="factory-job" onClick={()=>onOpen(t.id)}><span><strong>{t.title}</strong><small>{titleCase(t.agent)} · {formatDate(t.createdAt)}</small></span><span>{titleCase(t.state)}</span><CaretRight size={14}/></button>)}{!read.data.tasks.length&&<p>No tasks match these filters.</p>}</div>}
    {(offset>0||read.data?.tasks.length===50)&&<div className="factory-tools"><Button disabled={!offset} onClick={()=>setOffset(offset-50)}>Previous</Button><Button disabled={read.data?.tasks.length!==50||offset>=10000} onClick={()=>setOffset(offset+50)}>Next</Button></div>}</>;
}

function ReleaseView({account,project,onOpen}:ProjectProps) {
  const read=useWorkspaceRead(account,"factoryReleases",{projectId:project.id},sampleReleases,validReleases);
  useFactoryRefresh(read.refresh);
  const v=read.data;
  return <><FactoryReadStatus read={read}/>{v&&<div className="factory-releases">
    <section className="factory-material"><h3>Releases</h3>{!v.releases.length&&<p>No releases yet.</p>}{v.releases.map(r=><details key={r.id}><summary><strong>{r.version}</strong> · {titleCase(r.status)}</summary><p>{r.sha.slice(0,8)} · {formatDate(r.createdAt)}</p>
      {v.deployments.filter(d=>d.releaseId===r.id).map(d=><p key={d.id}>{d.environment} · {d.status}</p>)}
      {v.workflowRuns.filter(w=>w.releaseId===r.id).map(w=><p key={w.id}>{w.workflow} · {w.conclusion||w.status}</p>)}</details>)}</section>
    <section className="factory-material"><h3>Pull requests</h3>{!v.pullRequests.length&&<p>No pull requests.</p>}{v.pullRequests.map(pr=><div key={pr.id}><strong>#{pr.number} · {pr.branch}</strong><p>{pr.state} · {pr.checks} <GitHubLink repo={project.repo} kind="pull" id={pr.number}/> {pr.taskId&&<Button variant="quiet" onClick={()=>onOpen(pr.taskId!)}>View task</Button>}</p></div>)}</section>
    <section className="factory-material"><h3>Workflow runs</h3>{v.workflowRuns.map(w=><details key={w.id}>
      <summary>{w.workflow} · {w.conclusion||w.status}</summary>
      <p><code>{w.headSha}</code></p>
      {w.startedAt&&<p>Started {new Date(w.startedAt).toLocaleString()}</p>}
      {w.completedAt&&<p>Finished {new Date(w.completedAt).toLocaleString()}</p>}
      {w.pullRequestNumber&&<GitHubLink repo={project.repo} kind="pull" id={w.pullRequestNumber}/>}
      {w.taskId&&<Button variant="quiet" onClick={()=>onOpen(w.taskId!)}>View task</Button>}
    </details>)}{!v.workflowRuns.length&&<p>No runs yet.</p>}</section>
    <section className="factory-material"><h3>Commits</h3>{v.graph?.commits.map(c=><details key={c.sha}>
      <summary><code>{c.sha.slice(0,7)}</code> {c.message.split("\n")[0]}</summary>
      <p>{c.author} · {new Date(c.committedAt).toLocaleString()}</p>
      <p><code>{c.sha}</code> <GitHubLink repo={project.repo} kind="commit" id={c.sha}/></p>
      {c.message.includes("\n")&&<p className="factory-request">{c.message.slice(c.message.indexOf("\n")).trim()}</p>}
      {!!c.parents?.length&&<p>Parents · {c.parents.map(p=>p.slice(0,7)).join(" · ")}</p>}
      {v.releases.filter(r=>r.sha===c.sha).map(r=><p key={r.id}>Release {r.version} · {titleCase(r.status)}</p>)}
      {v.pullRequests.filter(p=>p.headSha===c.sha).map(pr=><p key={pr.id}>
        #{pr.number} · {pr.state} · {pr.checks}
        {pr.taskId&&<Button variant="quiet" onClick={()=>onOpen(pr.taskId!)}>View task</Button>}
      </p>)}
      {v.workflowRuns.filter(w=>w.headSha===c.sha).map(w=><p key={w.id}>{w.workflow} · {w.conclusion||w.status}</p>)}
    </details>)}{!v.graph?.commits.length&&<p>No commit history available.</p>}{v.graph?.truncated&&<small>Showing the latest commits.</small>}</section>
  </div>}</>;
}

export function DesktopFactory({account,incoming,consume}:{account:string|null;incoming?:FactoryLocation;consume?:(value:undefined)=>void}) {
  const projects=useWorkspaceRead(account,"factoryProjects",{},sampleProjects,validProjects);
  const [selected,setSelected]=useState(""),[view,setView]=useState<View>("Board"),[detail,setDetail]=useState(""),[creating,setCreating]=useState(false);
  const project=projects.data?.find(p=>p.id===selected)??projects.data?.[0];
  const [target,setTarget]=useState<FactoryLocation>();
  useLayoutEffect(()=>{
    const open=(event:Event)=>{
      const next=(event as CustomEvent<FactoryLocation>).detail;
      if(creating || !projects.data?.some(p=>p.id===next.projectId))return;
      setTarget(next);setSelected(next.projectId);
      setView(next.taskId?"Tasks":"Board");setDetail(next.taskId??"");
    };
    window.addEventListener("jarvis-factory-target",open);
    return ()=>window.removeEventListener("jarvis-factory-target",open);
  },[projects.data,creating]);
  useLayoutEffect(()=>{
    if(!incoming||creating||!projects.data?.some(p=>p.id===incoming.projectId))return;
    setTarget(incoming);setSelected(incoming.projectId);
    setView("Tasks");setDetail(incoming.taskId??"");consume?.(undefined);
  },[incoming,projects.data,creating,consume]);
  useEffect(()=>{window.dispatchEvent(new Event("jarvis-factory-visible"));},[detail,view,creating,selected]);
  return <div className="factory-page" data-factory-project={project?.id} data-command={target?.commandId} data-creating={creating?"yes":undefined}><FactoryReadStatus read={projects}/>{projects.data&&!project&&<p>No projects available.</p>}{project&&<>
    <div className="factory-mast"><div><GitBranch aria-hidden size={18}/><span>{project.repo}</span></div>
      {projects.data!.length>1&&<SelectField label="Project" value={project.id} onChange={id=>{setTarget(undefined);setSelected(id);setDetail("");setCreating(false);}}>{projects.data!.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</SelectField>}
      {!creating&&!detail&&<Button variant="quiet" onClick={()=>setCreating(true)}><Plus/>New task</Button>}</div>
    {creating||detail?<><Button className="factory-back" variant="quiet" onClick={()=>{setCreating(false);setDetail("");}}><CaretLeft size={15}/>Back to {view.toLowerCase()}</Button>
      {creating?<FactoryCreate project={project} account={account} onPolicySaved={projects.refresh} onCreated={id=>{setCreating(false);setDetail(id);}}/>:<FactoryDetail key={detail} id={detail} account={account}/>}</>:<>
    <nav aria-label="Factory views" className="factory-tabs">{(["Board","Tasks","Releases"] as const).map(v=><Button variant="quiet" key={v} aria-pressed={v===view} onClick={()=>{setTarget(undefined);setView(v);}}>{v}</Button>)}</nav>
    <div className="factory-view" key={project.id+view}>{view==="Board"?<BoardView key={target?.commandId} issueNumber={target?.issueNumber} project={project} account={account} onOpen={setDetail}/>:view==="Tasks"?<TaskList project={project} account={account} onOpen={setDetail}/>:<ReleaseView project={project} account={account} onOpen={setDetail}/>}</div></>}
  </>}</div>;
}
