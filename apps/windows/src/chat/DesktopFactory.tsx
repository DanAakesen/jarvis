import { useCallback, useState } from "react";
import { ArrowClockwise, CaretLeft, CaretRight, GitBranch, GitPullRequest, MagnifyingGlass, Plus } from "@phosphor-icons/react";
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

function BoardView({account,project,onOpen}:ProjectProps) {
  const [query,setQuery]=useState("");
  const valid=useCallback((board:Board)=>board?.project?.id===project.id&&Array.isArray(board.columns)&&board.columns.every(c=>Array.isArray(c.cards)&&c.cards.every(card=>card.issue?.title&&Array.isArray(card.issue.blockedBy))),[project.id]);
  const read=useWorkspaceRead(account,"factoryBoard",{project:project.id},sampleBoard,valid);
  useFactoryRefresh(read.refresh);
  const search=query.trim().toLowerCase();
  return <><div className="factory-tools"><label className="ui-search"><MagnifyingGlass size={17}/><input aria-label="Find an issue" type="search" placeholder="Find an issue or #" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    <IconButton label="Refresh board" onClick={read.refresh}><ArrowClockwise size={18}/></IconButton></div>
    <FactoryReadStatus read={read}/>{read.data?.stale&&<p role="status">Showing the last available board.</p>}
    {read.data&&<div className="factory-board">{Object.entries(columns).map(([id,name])=>{
      const all=read.data!.columns.find(c=>c.id===id)?.cards??[];
      const cards=all.filter(c=>!search||c.issue.title.toLowerCase().includes(search)||String(c.issue.number)===search.replace(/^#/,""));
      return <section className="factory-lane factory-material" key={id} data-stage={id}><h3><i/>{name}<small>{cards.length}</small></h3>
        {cards.map(({issue,pr,task})=><article key={issue.number} className="factory-ticket"><small>#{issue.number}</small>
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
    <section className="factory-material"><h3>Pull requests</h3>{!v.pullRequests.length&&<p>No pull requests.</p>}{v.pullRequests.map(pr=><div key={pr.id}><strong>#{pr.number} · {pr.branch}</strong><p>{pr.state} · {pr.checks} {pr.taskId&&<Button variant="quiet" onClick={()=>onOpen(pr.taskId!)}>View task</Button>}</p></div>)}</section>
    <section className="factory-material"><h3>Workflow runs</h3>{v.workflowRuns.map(w=><p key={w.id}>{w.workflow} · {w.conclusion||w.status}</p>)}{!v.workflowRuns.length&&<p>No runs yet.</p>}</section>
    <section className="factory-material"><h3>Commits</h3>{v.graph?.commits.map(c=><p key={c.sha}><code>{c.sha.slice(0,7)}</code> {c.message}</p>)}{!v.graph?.commits.length&&<p>No commit history available.</p>}{v.graph?.truncated&&<small>Showing the latest commits.</small>}</section>
  </div>}</>;
}

export function DesktopFactory({account}:{account:string|null}) {
  const projects=useWorkspaceRead(account,"factoryProjects",{},sampleProjects,validProjects);
  const [selected,setSelected]=useState(""),[view,setView]=useState<View>("Board"),[detail,setDetail]=useState(""),[creating,setCreating]=useState(false);
  const project=projects.data?.find(p=>p.id===selected)??projects.data?.[0];
  return <div className="factory-page"><FactoryReadStatus read={projects}/>{projects.data&&!project&&<p>No projects available.</p>}{project&&<>
    <div className="factory-mast"><div><GitBranch aria-hidden size={18}/><span>{project.repo}</span></div>
      {projects.data!.length>1&&<SelectField label="Project" value={project.id} onChange={id=>{setSelected(id);setDetail("");setCreating(false);}}>{projects.data!.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</SelectField>}
      {!creating&&!detail&&<Button variant="quiet" onClick={()=>setCreating(true)}><Plus/>New task</Button>}</div>
    {creating||detail?<><Button className="factory-back" variant="quiet" onClick={()=>{setCreating(false);setDetail("");}}><CaretLeft size={15}/>Back to {view.toLowerCase()}</Button>
      {creating?<FactoryCreate project={project} account={account} onPolicySaved={projects.refresh} onCreated={id=>{setCreating(false);setDetail(id);}}/>:<FactoryDetail key={detail} id={detail} account={account}/>}</>:<>
    <nav aria-label="Factory views" className="factory-tabs">{(["Board","Tasks","Releases"] as const).map(v=><Button variant="quiet" key={v} aria-pressed={v===view} onClick={()=>setView(v)}>{v}</Button>)}</nav>
    <div className="factory-view" key={project.id+view}>{view==="Board"?<BoardView project={project} account={account} onOpen={setDetail}/>:view==="Tasks"?<TaskList project={project} account={account} onOpen={setDetail}/>:<ReleaseView project={project} account={account} onOpen={setDetail}/>}</div></>}
  </>}</div>;
}
