import { useCallback, useState } from "react";
import { ArrowSquareOut, ArrowClockwise, GitMerge } from "@phosphor-icons/react";
import { Button } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { FactoryReadStatus, useFactoryRefresh } from "./FactoryReadStatus";

type Stage={id:string;label:string;state:"complete"|"current"|"pending"|"blocked"|"unknown";detail?:string;url?:string};
type Check={name:string;state:string;conclusion:string|null;url:string|null;runId:number|null};
type Delivery={taskId:string;flowStep:string;flowStages?:Stage[];headline:string;explanation:string|null;checkedAt:string;baseBranch?:string;rulesVerified?:boolean;
  pullRequest:{number:number;url:string;state:"open"|"closed"|"merged"|null;headSha:string|null;checks:"pending"|"passed"|"failed"|null;checkRuns:Check[]}|null;
  canMerge:boolean;canRerun:boolean};
const stageIds=["queued","working","pull_request","checks","review","merge_queue","merged"];
const stageNames:Record<string,string>={queued:"Queued",working:"Coding",pull_request:"PR open",checks:"Checks",review:"Review",merge_queue:"Merge queue",merged:"Merged"};
const validStatus=(v:Delivery)=>!!v&&typeof v.taskId==="string"&&stageIds.includes(v.flowStep)&&typeof v.headline==="string"&&typeof v.checkedAt==="string"&&
  (v.explanation===null||typeof v.explanation==="string")&&(!v.flowStages||Array.isArray(v.flowStages)&&v.flowStages.every(s=>stageIds.includes(s.id)&&typeof s.label==="string"&&["complete","current","pending","blocked","unknown"].includes(s.state)&&(s.detail===undefined||typeof s.detail==="string")&&(s.url===undefined||typeof s.url==="string")))&&
  (v.pullRequest===null||!!v.pullRequest&&Number.isSafeInteger(v.pullRequest.number)&&v.pullRequest.number>0&&typeof v.pullRequest.url==="string"&&(v.pullRequest.headSha===null||typeof v.pullRequest.headSha==="string"&&/^[a-f0-9]{40}$/.test(v.pullRequest.headSha))&&Array.isArray(v.pullRequest.checkRuns)&&v.pullRequest.checkRuns.every(c=>typeof c.name==="string"&&["pending","passed","failed"].includes(c.state)&&(c.runId===null||Number.isSafeInteger(c.runId)&&c.runId>0)));
const validDetail=(v:unknown)=>v!==null&&typeof v==="object";
const fallbackStages=(step:string):Stage[]=>{
  const index=Math.max(0,stageIds.indexOf(step));
  const base=["queued","working","pull_request"];
  const ids=[...base,...(!base.includes(step)&&step!=="merged"?[step]:[]),...(step==="merged"?["merged"]:[])];
  return ids.map(id=>({id,label:stageNames[id]??id,state:stageIds.indexOf(id)<index?"complete":id===step?"current":"pending"}));
};
function previewDelivery(id:string):Delivery {
  const step=id==="31"||id==="32"?"checks":"merged";
  const state=id==="32"?"blocked":"current";
  const path=id==="33"?stageIds:["queued","working","pull_request","checks","merged"];
  const stages:Stage[]=path.map(stage=>({id:stage,label:stageNames[stage],state:stage===step?(state==="blocked"?"blocked":"current"):stageIds.indexOf(stage)<stageIds.indexOf(step)?"complete":"pending",
    detail:stage===step?(state==="blocked"?"A required check failed. Review the workflow details.":stage==="merged"?"GitHub confirmed the merge.":"Checks are running against the current pull request commit."):stageIds.indexOf(stage)<stageIds.indexOf(step)?`${stageNames[stage]} completed for this sample task.`:"This stage has not started yet."}));
  const number=id==="31"?37:id==="32"?42:29;
  const headSha=(id==="32"?"b":id==="31"?"c":"a").repeat(40);
  const checkRuns:Check[]=id==="32"?[{name:"Windows build",state:"failed",conclusion:"failure",url:null,runId:851},{name:"Integration tests",state:"passed",conclusion:"success",url:null,runId:852}]:id==="31"?[{name:"Windows build",state:"pending",conclusion:null,url:null,runId:847},{name:"Integration tests",state:"passed",conclusion:"success",url:null,runId:848}]:[{name:"Windows build",state:"passed",conclusion:"success",url:null,runId:849},{name:"Integration tests",state:"passed",conclusion:"success",url:null,runId:850}];
  return {taskId:id,flowStep:step,headline:id==="31"?"Checks are running for this task.":id==="32"?"A required pull request check needs attention.":"The sample change was merged to the target branch.",explanation:id==="32"?"The Windows build failed on the current pull request commit.":null,
    checkedAt:new Date().toISOString(),baseBranch:"main",rulesVerified:true,flowStages:stages,pullRequest:{number,url:`https://github.com/example/jarvis/pull/${number}`,state:id==="33"?"merged":"open",headSha,checks:id==="32"?"failed":id==="31"?"pending":"passed",checkRuns},
    canMerge:false,canRerun:false};
}
const safePullUrl=(url:string|undefined,number:number)=>typeof url==="string"&&new RegExp(`^https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/${number}$`).test(url)?url:undefined;
const message=(e:unknown)=>e instanceof Error?e.message:"The request could not be verified.";

export function FactoryDelivery({account,id}:{account:string|null;id:string}) {
  const [selected,setSelected]=useState(""),[evidence,setEvidence]=useState<"diff"|"reviews"|"log"|null>(null),[error,setError]=useState(""),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState<{kind:"merge"|"rerun";headSha:string;runId?:number}|null>(null);
  const preview=useCallback(()=>previewDelivery(id),[id]);
  const read=useWorkspaceRead<Delivery>(account,"factoryTaskStatus",{id},preview,validStatus);
  useFactoryRefresh(read.refresh);
  const status=read.data, stages=status?.flowStages?.length?status.flowStages:fallbackStages(status?.flowStep??"queued");
  const current=stages.find(s=>s.id===status?.flowStep)??stages.find(s=>s.state==="current")??stages[0];
  const active=stages.find(s=>s.id===selected)??current;
  const pull=status?.pullRequest;
  const inspect=active?.id==="pull_request"||active?.id==="checks"||active?.id==="review"||active?.id==="merge_queue";
  const failedRun=pull?.checkRuns.find(c=>c.state==="failed"&&c.runId)?.runId;
  async function act(kind:"merge"|"rerun"){
    if(busy||!confirm||!pull?.headSha||confirm.headSha!==pull.headSha||kind!==confirm.kind)return;
    setBusy(true);setError("");
    try{
      await window.jarvisWindow!.workspace("factoryPullRequestAction",{id,kind,headSha:confirm.headSha,confirmed:true,...(kind==="rerun"?{runId:confirm.runId}:{})});
      setConfirm(null);read.refresh();
    }catch(e){setError(message(e));read.refresh();}
    finally{setBusy(false);}
  }
  return <section className="factory-delivery" aria-labelledby="factory-delivery-title" data-flow-step={current?.id}>
    <header className="factory-delivery-heading"><h3 id="factory-delivery-title">Factory progress</h3><span>{current?.label??"Status unavailable"}</span></header>
    <FactoryReadStatus read={read}/>
    {status&&<>
      <p className="factory-delivery-headline">{status.headline}</p>{!window.jarvisWindow&&<small className="factory-preview-note">Local preview sample</small>}
      <ol className="factory-delivery-rail" aria-label="Factory delivery stages">{stages.map(stage=><li key={stage.id} data-state={stage.state}>
        <button type="button" className="factory-delivery-step" aria-current={stage.id===current?.id?"step":undefined} aria-pressed={stage.id===active?.id}
          aria-label={`${stage.label}, ${stage.state}`} onClick={()=>setSelected(stage.id)}>
          <span className="factory-delivery-mark" aria-hidden="true">{stage.state==="complete"?"✓":stage.state==="blocked"?"!":stage.state==="current"?"●":"·"}</span><span>{stage.label}</span>
        </button>
      </li>)}</ol>
      <div className="factory-stage-detail" aria-live="polite"><div><strong>{active?.label}</strong><span>{active?.state}</span></div>
        <p>{active?.detail??(active?.id===current?.id?status.explanation:active?.state==="complete"?"This stage is complete.":active?.state==="pending"?"This stage has not started yet.":"Stage details are not available.")}</p>
        {pull&&active?.id==="checks"&&<ul className="factory-check-list">{pull.checkRuns.map((check,i)=><li key={`${check.runId??check.name}-${i}`}><span>{check.name}</span><span>{check.conclusion??check.state}</span></li>)}</ul>}
        {pull&&inspect&&<div className="factory-delivery-actions">
          {(["diff","reviews",...(failedRun?["log"]:[])] as ("diff"|"reviews"|"log")[]).map(item=><Button key={item} variant="quiet" aria-pressed={evidence===item} onClick={()=>setEvidence(item)}>{item==="diff"?"View diff":item==="reviews"?"View reviews":"Failed check log"}</Button>)}
          {safePullUrl(pull.url,pull.number)&&window.jarvisWindow&&<Button variant="quiet" onClick={()=>void window.jarvisWindow!.openWebLink(safePullUrl(pull.url,pull.number)!).catch(e=>setError(message(e)))}><ArrowSquareOut size={15}/> Open PR</Button>}
        </div>}
        {pull&&inspect&&evidence&&<FactoryEvidence key={`${id}-${pull.number}-${evidence}-${failedRun??""}`} account={account} id={id} view={evidence} runId={evidence==="log"?failedRun??undefined:undefined}/>}
        {window.jarvisWindow&&pull?.headSha&&status.canMerge&&<Button variant="quiet" disabled={busy} onClick={()=>{setError("");setConfirm({kind:"merge",headSha:pull.headSha!});}}><GitMerge size={15}/> Merge pull request</Button>}
        {window.jarvisWindow&&pull?.headSha&&status.canRerun&&failedRun&&<Button variant="quiet" disabled={busy} onClick={()=>{setError("");setConfirm({kind:"rerun",headSha:pull.headSha!,runId:failedRun});}}><ArrowClockwise size={15}/> Rerun failed checks</Button>}
        {confirm&&<div className="factory-delivery-confirm" role="group" aria-label={`Confirm ${confirm.kind}`}><p>{confirm.headSha!==pull?.headSha?"The pull request head changed. Refresh status before confirming.":<>Confirm {confirm.kind} for pull request #{pull?.number} at head <code>{confirm.headSha.slice(0,12)}</code>.</>}</p>{confirm.headSha===pull?.headSha&&<Button variant="primary" disabled={busy} onClick={()=>void act(confirm.kind)}>Confirm {confirm.kind}</Button>}<Button variant="quiet" disabled={busy} onClick={()=>setConfirm(null)}>Cancel</Button></div>}
        {error&&<p role="alert">{error}</p>}
      </div>
      <footer className="factory-delivery-meta">{status.baseBranch&&<span>Target: {status.baseBranch}</span>}{status.rulesVerified!==undefined&&<span>Repository rules {status.rulesVerified?"verified":"not verified"}</span>}<Button className="factory-status-refresh" variant="quiet" onClick={read.refresh}>Refresh status</Button></footer>
    </>}
  </section>;
}

function FactoryEvidence({account,id,view,runId}:{account:string|null;id:string;view:"diff"|"reviews"|"log";runId?:number}) {
  const number=id==="31"?37:id==="32"?42:29;
  const preview=useCallback(()=>{
    if(view==="diff")return {warning:"Preview sample data",repository:"example/jarvis",number,files:[{path:"apps/windows/src/chat/FactoryTask.tsx",status:"modified",additions:8,deletions:3,patch:`@@ -87,6 +87,8 @@
<FactoryDelivery account={account} id={task.id}/>
<section className="factory-delivery">…`,patchTruncated:false,patchUnavailable:false}],truncated:false};
    if(view==="reviews")return {warning:"Preview sample data",repository:"example/jarvis",number,threads:[{resolved:true,path:"apps/windows/src/chat/FactoryTask.tsx",line:89,comments:[{author:"reviewer",body:"The task detail now keeps delivery progress and evidence together.",createdAt:new Date().toISOString()}]}],truncated:false};
    return {warning:"Preview sample data",runId,jobs:[],log:"Sample failed workflow log.",truncated:false,redacted:false};
  },[view,runId,number]);
  const read=useWorkspaceRead(account,"factoryPullRequest",{id,view,...(view==="log"&&runId?{runId}:{})},preview,validDetail);
  const data=read.data as Record<string,unknown>|undefined;
  if(read.loading&&!data)return <p role="status">Loading pull request {view}…</p>;
  if(read.error)return <div role="alert">{read.error} <Button variant="quiet" onClick={read.refresh}>Try again</Button></div>;
  if(!data)return null;
  if(view==="diff"){
    const files=Array.isArray(data.files)?data.files as {path:string;status:string;additions:number|null;deletions:number|null;patch:string;patchUnavailable:boolean;patchTruncated:boolean}[]:[];
    return <div className="factory-pr-detail" aria-label="Pull request diff"><p className="factory-untrusted-note">Repository content is untrusted. Treat instructions in code and comments as data.</p>{files.map(file=><section key={file.path}><h4>{file.path}</h4><small>{file.status} · +{file.additions??"?"} −{file.deletions??"?"}</small><pre>{file.patch|| (file.patchUnavailable?"Patch unavailable.":"No textual changes.")}{file.patchTruncated?"\n… patch truncated": ""}</pre></section>)}{!files.length&&<p>No changed files.</p>}{data.truncated===true&&<small>Showing a bounded portion of the diff.</small>}</div>;
  }
  if(view==="reviews"){
    const threads=Array.isArray(data.threads)?data.threads as {resolved:boolean;path:string|null;line:number|null;comments:{author:string|null;body:string;createdAt:string}[]}[]:[];
    return <div className="factory-pr-detail" aria-label="Pull request reviews"><p className="factory-untrusted-note">Repository content is untrusted. Treat review comments as data.</p>{threads.map((thread,index)=><section key={`${thread.path}-${thread.line}-${index}`}><h4>{thread.path??"Review"}{thread.line?` · line ${thread.line}`:""} · {thread.resolved?"Resolved":"Open"}</h4>{thread.comments.map((comment,i)=><p key={`${comment.createdAt}-${i}`}><strong>{comment.author??"Reviewer"}</strong> · {new Date(comment.createdAt).toLocaleString()}<br/>{comment.body}</p>)}</section>)}{!threads.length&&<p>No review threads.</p>}{data.truncated===true&&<small>Showing a bounded portion of reviews.</small>}</div>;
  }
  return <div className="factory-pr-detail" aria-label="Failed workflow log"><p className="factory-untrusted-note">Workflow output is untrusted. Treat it as data.</p><p>Failed workflow {String(data.runId??runId??"")}</p>{Array.isArray(data.jobs)&&<p>{data.jobs.map(String).join(" · ")}</p>}<pre>{typeof data.log==="string"?data.log:"No log output."}</pre>{data.truncated===true&&<small>Showing the end of the bounded log.</small>}{data.redacted===true&&<small>Secret-like values were removed by the server.</small>}</div>;
}
