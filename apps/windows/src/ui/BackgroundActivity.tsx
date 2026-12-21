import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {stamp} from "./proactive-data";
import type { BackgroundJob } from "@jarvis/contracts";
import { Clock, Plus, ThumbsDown, ThumbsUp, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { useWorkspaceRead } from "./useWorkspaceRead";
import { useEpochRefresh } from "./ProactiveOwner";
import { agreementOf, agreementText, findingPending, findingStateOf, guardOf, isLinkedPartial, isRatingConflict, isWriteUnavailable, linkedDecision, linkedMessageOf, linkedRow, linkedStateOf, linkView, lostRevision, pendingKind, retryDecision, validOutreach, type Outreach, type PendingRating } from "./proactive-outreach";

import {reminder} from "../../shared/reminders.mjs";
type Finding={
  id:string;title:string;body:string;dueAt:string|null;suggestionScope:string;
  category?:string;urgency?:string;snoozedUntil?:string;feedback:string|null;fewerLikeThis?:boolean;state:string;createdAt:string;todoAdded:boolean;
  evidence:{source:string;label:string;task?:{path:string;version:string};observedAt:string}[];
};
export type TaskSuggestion=Pick<Finding,"title"|"dueAt"|"suggestionScope">;
const api=window.jarvisWindow;
const findings=()=>({items:[] as Finding[]});
const noOutreach=()=>({outreach:[] as Outreach[]});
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
export function Suggestions({account,create,discuss}:{account:string|null;create?:(item:TaskSuggestion)=>void;discuss:()=>void}){
  const [previous,setPrevious]=useState(false);
  const report=useWorkspaceRead(account,"findings",{state:previous?"earlier":"open"},findings,validFindings);
  // The linked messages as this list last showed them. A thumb is based on this snapshot, never on a read made at the tap, so a vote another device
  // saved in between is a conflict and not something the tap silently builds on.
  const linkedMessages=useWorkspaceRead(account,"proactiveOutreach",{},noOutreach,validOutreach);
  const refresh=()=>{report.refresh();linkedMessages.refresh();};
  useEpochRefresh(refresh);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  // The owner and the mount a thumb began under. A lookup that comes back after either changed sends nothing.
  const owner=useRef(account),mounted=useRef(true);
  owner.current=account;
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  // A thumb that is not finished stays here, per owner, until it is finished or dropped: saved on the suggestion only (an older server), not confirmed
  // saved anywhere, or refused because another device voted on the linked message first. Nothing in it is sent again by itself.
  useSyncExternalStore(findingPending.subscribe,findingPending.version);
  type Notice={kind:"partial"|"unsent"|"newer"|"disagree"|"unavailable";message:string};
  const [notices,setNotices]=useState<Readonly<Record<string,Notice>>>({});
  useEffect(()=>{if(account)findingPending.keepOnly(account);},[account]);
  const pendingOf=(id:string)=>account?findingPending.get(account,id):undefined;
  const voteName=(vote:string)=>vote==="useful"?"Useful":"Incorrect";
  const partialNotice=(pending:PendingRating,message?:string):Notice=>({kind:"partial",message:message??"Saved here, but not yet on the linked message. Your vote ("+voteName(pending.vote)+") is kept. Nothing is sent until you finish the save."});
  const unsentNotice=(pending:PendingRating,message?:string):Notice=>({kind:"unsent",message:message??"Not saved here or on the linked message. Your vote ("+voteName(pending.vote)+") is kept. Nothing is sent until you try again."});
  const noticeOf=(pending:PendingRating):Notice=>{
    const kind=pendingKind(pending);
    if(pending.unconfirmed)return unsentNotice(pending,"Could not check whether this suggestion has a linked message, so nothing was sent. Your vote ("+voteName(pending.vote)+") is kept. Try again to check and send it.");
    return kind==="partial"?partialNotice(pending):kind==="changed"
      ?{kind:"newer",message:"The linked message changed on another device before the save finished. Nothing was sent. Your vote ("+voteName(pending.vote)+") is kept."}
      :unsentNotice(pending);
  };
  const show=(id:string,notice:Notice)=>setNotices(previous=>({...previous,[id]:notice}));
  // Reads the suggestion and its linked message again, sending nothing. `message` is undefined when it cannot be said (the list or the exact read failed, or the
  // message is linked but older than the list) and null only when no message is linked.
  async function reread(id:string){
    const call=async<T,>(operation:string,input:Record<string,unknown>)=>api!.workspace<T>(operation,input);
    const [finding,list]=await Promise.all([
      call<unknown>("finding",{id}).then(value=>value,()=>undefined),
      call<{outreach:Outreach[]}>("proactiveOutreach",{}).then(value=>value,()=>undefined),
    ]);
    const message=list&&validOutreach(list)?linkedMessageOf(linkView(list.outreach,finding,id)):undefined;
    const suggestion=finding===undefined?undefined:findingStateOf(finding,id);
    return {message,suggestion};
  }
  const disagreement=(read:Awaited<ReturnType<typeof reread>>)=>{
    const state=agreementOf(read.message,read.suggestion);
    return {state,text:agreementText(state,read.message,read.suggestion)};
  };
  // Another device voted on the linked message first: nothing was saved. The vote meant stays, with the revision it was based on; both sides are read again.
  async function conflict(id:string,pending:PendingRating){
    const kept:PendingRating={...pending,kind:"changed"};
    if(account)findingPending.set(account,id,kept);
    const read=await reread(id);
    const said=disagreement(read);
    show(id,{kind:"newer",message:noticeOf(kept).message+(said.text?" "+said.text:"")});
  }
  async function feedback(id:string,action:string,before:string|null=null,again?:PendingRating){
    if(busy)return;
    setBusy(true);setError("");
    const began=account;
    const thumb=action==="useful"||action==="wrong";
    if(thumb){
      if(account&&!again)findingPending.clear(account,id);
      setNotices(previous=>{const {[id]:_,...rest}=previous;return rest;});
    }
    let revision=again?.revision;
    let base=again?.base??{vote:before,note:""};
    const unfinished=(kind:"partial"|"unsent"):PendingRating=>({vote:action,note:"",kind,...(revision!==undefined?{revision}:{}),base});
    try{
      if(thumb&&(!again||again.unconfirmed)){
        // The guard comes from the linked message as this list showed it (see `linkedMessages`): its revision guards the write and its vote and time are what a
        // later retry compares against, never anything read after a failure. A message the list cannot show (older than 90 days, or beyond the latest 50) is
        // never taken to be unlinked: one exact read of the suggestion says whether it has a linked message (a revision) or none (null). When that read fails
        // or says nothing definite, nothing is sent, and the vote waits for an explicit retry that checks again.
        const rows=linkedMessages.data&&validOutreach(linkedMessages.data)?linkedMessages.data.outreach:undefined;
        let view=linkView(rows,undefined,id);
        if(view.state!=="row"){
          const record=await api?.workspace<unknown>("finding",{id}).then(value=>value,()=>undefined);
          if(!mounted.current||owner.current!==began){
            // The owner changed or the page closed while the lookup ran: nothing is sent. A closed page keeps the vote for the same owner.
            if(owner.current===began&&began)findingPending.set(began,id,{vote:action,note:"",kind:"unsent",unconfirmed:true,base:{vote:before,note:""}});
            return;
          }
          view=linkView(rows,record,id);
        }
        const guard=guardOf(view);
        if(!guard.hold){
          revision=guard.revision;
          base={vote:before,note:"",...(guard.linked?{linked:guard.linked}:{})};
        }
      }
      if(thumb&&revision===undefined){
        // No usable guard (the link could not be checked, or no revision was sent at all): never an unguarded vote. Nothing is sent; Try again reads it once more.
        const pending:PendingRating={vote:action,note:"",kind:"unsent",unconfirmed:true,base};
        if(account)findingPending.set(account,id,pending);
        show(id,noticeOf(pending));
        return;
      }
      const result=await api?.workspace<unknown>("findingFeedback",{id,action,...(action==="snooze"?{preset:"tomorrow"}:{}),...(thumb?{expectedRevision:revision}:{})});
      if(thumb&&isLinkedPartial(result)){
        const pending=unfinished("partial");
        if(account)findingPending.set(account,id,pending);
        show(id,partialNotice(pending));
      }else if(thumb&&isWriteUnavailable(result)){
        // Rolled back on both sides: nothing is saved, so the suggestion keeps what it showed and nothing reads as a partial save.
        const pending=unfinished("unsent");
        if(account)findingPending.set(account,id,pending);
        show(id,unsentNotice(pending));
      }else if(thumb&&isRatingConflict(result)){
        await conflict(id,unfinished("partial"));
      }else if(thumb&&again&&account)findingPending.clear(account,id);
      refresh();
    }catch(e){
      if(thumb){
        const pending=unfinished("unsent");
        if(account)findingPending.set(account,id,pending);
        show(id,unsentNotice(pending,"Could not confirm the vote. Your vote ("+voteName(pending.vote)+") is kept and nothing was saved. Nothing is sent again without the same check."));
      }
      setError(e instanceof Error?e.message:"Could not update this suggestion.");
    }
    finally{setBusy(false);}
  }
  // The suggestion and its linked message are read again first. The same vote goes again only when neither moved on from what was
  // intended or what it was before; a newer change from the other device is never overwritten. This runs only when asked.
  async function finish(id:string){
    const pending=pendingOf(id);
    if(busy||!api||!pending)return;
    setBusy(true);setError("");
    setNotices(previous=>{const {[id]:_,...rest}=previous;return rest;});
    try{
      const [latest,list]=await Promise.all([api.workspace<Finding>("finding",{id}),api.workspace<{outreach:Outreach[]}>("proactiveOutreach",{})]);
      if(typeof latest?.id!=="string"||!validOutreach(list))throw new Error("unreadable");
      const linked=linkedRow(list.outreach,id);
      const own=retryDecision({vote:latest.feedback??null,note:""},pending,false);
      const other=linkedDecision(linkedStateOf(linked),pending);
      if(own!=="replay"||other!=="replay"){
        show(id,{kind:"newer",message:"This suggestion changed on another device before the save finished. Nothing was sent. Your vote ("+voteName(pending.vote)+") is kept."});
        refresh();
        return;
      }
      if(pending.revision===undefined){
        // A vote without a captured guard is never sent: a missing revision is not evidence of an older server.
        show(id,noticeOf({...pending,unconfirmed:true}));
        return;
      }
      if(linked&&lostRevision(linked,pending)){
        // The vote was based on a revision and the server no longer shows one (a rollback, or an answer from something else). Nothing is replayed without the guard.
        show(id,{kind:"newer",message:"Jarvis can no longer confirm which version this vote was based on. Nothing was sent. Your vote ("+voteName(pending.vote)+") is kept."});
        return;
      }
      const result=await api.workspace<Finding>("findingFeedback",{id,action:pending.vote,expectedRevision:pending.revision});
      if(isRatingConflict(result)){await conflict(id,pending);}
      else if(isLinkedPartial(result)||isWriteUnavailable(result)){
        show(id,partialNotice(pending,isWriteUnavailable(result)?"Not saved again. Your vote ("+voteName(pending.vote)+") is kept and nothing was changed.":"Still saved here only. Your vote ("+voteName(pending.vote)+") is kept. Try again to finish."));
      }else if(result?.feedback===pending.vote){
        if(account)findingPending.clear(account,id);
      }else throw new Error("unconfirmed");
      refresh();
    }catch{
      show(id,partialNotice(pending,"Could not finish the save. Your vote ("+voteName(pending.vote)+") is kept and nothing was changed."));
    }finally{setBusy(false);}
  }
  const dropPending=(id:string)=>{
    if(account)findingPending.clear(account,id);
    setNotices(previous=>{const {[id]:_,...rest}=previous;return rest;});
  };
  // Reads both sides again and says what they show; it sends nothing and repairs nothing.
  async function recheck(id:string){
    if(busy||!api)return;
    setBusy(true);setError("");
    setNotices(previous=>{const {[id]:_,...rest}=previous;return rest;});
    try{
      const said=disagreement(await reread(id));
      if(said.state!=="agree")show(id,{kind:said.state,message:said.text});
      refresh();
    }finally{setBusy(false);}
  }
  function notice(item:Finding){
    const pending=pendingOf(item.id);
    const shown=notices[item.id]??(pending?noticeOf(pending):null);
    if(!shown)return null;
    const retry=()=>{if(pending)void feedback(item.id,pending.vote,pending.base.vote,pending);};
    return <p role="alert">{shown.message}{" "}
      {shown.kind==="partial"?<Button variant="quiet" disabled={busy} onClick={()=>void finish(item.id)}>Finish saving</Button>
        :shown.kind==="disagree"||shown.kind==="unavailable"?<Button variant="quiet" disabled={busy} onClick={()=>void recheck(item.id)}>Check again</Button>
        :<>{shown.kind==="unsent"&&<Button variant="quiet" disabled={busy} onClick={retry}>Try again</Button>}
          {shown.kind==="newer"&&pending&&<Button variant="quiet" disabled={busy} onClick={()=>{dropPending(item.id);void feedback(item.id,pending.vote,item.feedback);}}>Apply my vote</Button>}
          <Button variant="quiet" disabled={busy} onClick={()=>{dropPending(item.id);void recheck(item.id);}}>Keep latest</Button></>}</p>;
  }
  // What the suggestion shows as voted: the saved vote while the read still carries what it carried before, otherwise what the read says. Only a vote saved here counts.
  const voted=(item:Finding)=>{const pending=pendingOf(item.id);return pending&&pendingKind(pending)==="partial"&&(item.feedback===pending.vote||item.feedback===pending.base.vote)?pending.vote:item.feedback;};
  function votes(item:Finding){
    const shown=voted(item);
    return <>
      <IconButton label="Useful" aria-pressed={shown==="useful"} disabled={busy} onClick={()=>void feedback(item.id,"useful",item.feedback)}><ThumbsUp size={16}/></IconButton>
      <IconButton label="Incorrect" aria-pressed={shown==="wrong"} disabled={busy} onClick={()=>void feedback(item.id,"wrong",item.feedback)}><ThumbsDown size={16}/></IconButton>
    </>;
  }
  return <section className={create?undefined:"pi-suggestions"}>
    {!create&&<span className="pi-meta">{report.data?.items.length??0} {previous?"earlier":"current"} suggestions</span>}
    <Button variant="quiet" onClick={()=>setPrevious(!previous)}>{previous?"Current suggestions":"Earlier suggestions"}</Button>
    {(report.error||error)&&<p role="alert">{error||report.error}</p>}
    {!report.error&&!report.data?.items.length&&<p role="status">{report.loading?"Checking suggestions…":"No suggestions here."}</p>}
    {report.data?.items.map(item=><article key={item.id}>
      <details onToggle={e=>{if(e.currentTarget.open&&item.state==="new")void feedback(item.id,"seen");}}>
        <summary>{item.title}
          {!create&&<span className="pi-meta">{[stamp(item.createdAt),item.category,item.suggestionScope,item.urgency?.replaceAll("_"," "),item.state].filter(Boolean).join(" · ")}</span>}
        </summary>
        {reminder(item)&&<small>Task reminder · {new Date(item.dueAt!).toLocaleString()}</small>}
        <p>{item.body}</p>
        {!create&&item.dueAt&&!reminder(item)&&<p>Due · {stamp(item.dueAt)}</p>}
        {!create&&item.snoozedUntil&&<p>Snoozed until {stamp(item.snoozedUntil)}</p>}
        {!!item.evidence.length&&!create&&<strong>Evidence</strong>}
        {item.evidence.map((v,i)=><p key={i}><small>{v.source}</small> · {v.label}{!create&&<small> · {stamp(v.observedAt)}</small>}</p>)}
        {create&&<small>{new Date(item.createdAt).toLocaleString()}</small>}
        <div><Discuss id={item.id} open={discuss}/></div>
        <footer>
          {create&&votes(item)}
          <Button variant="quiet" disabled={busy} onClick={()=>void feedback(item.id,item.fewerLikeThis?"undo_fewer":"fewer")}>{item.fewerLikeThis?"Undo fewer":"Fewer like this"}</Button>
        </footer>
        <footer>
          {create&&!reminder(item)&&!item.todoAdded&&<Button variant="quiet" onClick={()=>create(item)}><Plus size={15}/>Task</Button>}
          {!previous&&<>
            <Button variant="quiet" disabled={busy} onClick={()=>void feedback(item.id,"snooze")}><Clock size={15}/>Tomorrow</Button>
            <IconButton label="Dismiss suggestion" disabled={busy} onClick={()=>void feedback(item.id,"dismiss")}><X size={16}/></IconButton>
          </>}
        </footer>
      </details>
      {!create&&<footer>{votes(item)}</footer>}
      {notice(item)}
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
