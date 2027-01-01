import assert from "node:assert/strict";
import test from "node:test";
import {ballOf,floorStatusError,floorRows,onTheLine,pullAction,canConfirm} from "../src/factory/delivery.ts";
import {releaseState,releaseTitle} from "../src/factory/release-state.ts";

test("A release from the previous service claims only what its runs prove, and no title is a hash",()=>{
  const sha="a".repeat(40), old=(id,status)=>({id,version:sha,sha,status,createdAt:"2026-12-27T00:29:00Z"});
  const releases={project:{id:"1"},releases:[old("1","building"),old("2","building"),old("3","released")],pullRequests:[],
    workflowRuns:[{id:"w",workflow:"Deploy",headSha:sha,status:"completed",conclusion:"success",completedAt:"2026-12-27T00:40:00Z",releaseId:"2"}],
    deployments:[{id:"d",releaseId:"3",environment:"ios-testflight",status:"success",at:"2026-12-27T00:40:00Z"}],
    graph:{truncated:false,commits:[{sha,message:"Keep the composer visible\n\nBody",author:"a",committedAt:"2026-12-27T00:29:00Z"}]}};
  assert.deepEqual(releases.releases.map(r=>releaseState(r,releases)),["unconfirmed","released","unconfirmed"]);
  assert.equal(releaseState({...releases.releases[0],state:"current"},releases),"current");
  assert.equal(releaseTitle(releases.releases[0],releases),"Keep the composer visible");
  assert.equal(releaseTitle(releases.releases[0],{...releases,graph:undefined}),undefined);

  const run=(workflow,conclusion,releaseId="1")=>({id:workflow+conclusion,workflow,headSha:sha,status:"completed",conclusion,completedAt:"2026-12-27T00:40:00Z",releaseId});
  const claimed=(...workflowRuns)=>releaseState(releases.releases[0],{...releases,workflowRuns});
  assert.equal(claimed(run("Upload TestFlight build 387","success")),"unconfirmed","an upload is not a release");
  assert.equal(claimed(run("Upload TestFlight build 387","failure")),"failed");
  assert.equal(claimed(run("Deploy preview","success")),"unconfirmed");
  assert.equal(claimed(run("Deploy","success"),run("Runner deploy","cancelled")),"unconfirmed","a partial deployment");
  assert.equal(releaseState({...releases.releases[2]},{...releases,deployments:[]}),"unconfirmed","a stored release without evidence");
});

const task=(id,state,extra={})=>({id,projectId:"1",title:"Task "+id,request:"",state,agent:"codex",attemptCount:1,createdAt:"2026-01-0"+id+"T08:00:00Z",startedAt:"2026-01-01T09:00:00Z",...extra});
const report=(taskId,flowStep,extra={})=>({taskId,flowStep,headline:"",explanation:null,checkedAt:"2026-01-01T10:00:00Z",pullRequest:null,canMerge:false,canRerun:false,...extra});

test("The floor puts the task furthest along first and says who has the ball",()=>{
  const tasks=[task("1","Ready",{startedAt:null}),task("2","Running"),task("3","Done",{pullRequest:{number:7,state:"open"}}),task("4","Running"),task("5","Done",{pullRequest:{number:8,state:"open"}})];
  const rows=floorRows(tasks,{
    "2":report("2","working"),
    "3":report("3","review",{canMerge:true}),
    "4":report("4","checks",{flowStages:[{id:"checks",label:"Checks",state:"blocked"}]}),
    "5":report("5","merged"),
  });
  assert.deepEqual(rows.map(row=>[row.task.id,row.step,row.ball]),[["5","merged","ok"],["3","review","you"],["4","checks","run"],["2","working","run"],["1","queued","wait"]]);
  const failedChecks=report("6","checks",{flowStages:[{id:"checks",label:"Checks",state:"blocked"}]});
  assert.equal(ballOf(task("6","Done",{pullRequest:{number:9,state:"open"}}),failedChecks),"bad","nobody is on it any more");
});

test("An ended session is not a running agent, and a task awaiting Dan's test is neither",()=>{
  const ended=task("1","Running",{latestSessionEndReason:"idle_expired"});
  assert.equal(ballOf(ended,null),"bad","nothing is left to wait for");
  assert.equal(ballOf({...ended,pullRequest:{number:7,state:"open"}},report("1","checks")),"wait");
  assert.deepEqual(floorRows([ended,task("2","Running")],{},entry=>entry.id==="2").map(row=>[row.task.id,row.ball]),[["1","bad"],["2","test"]]);
});

test("A task without a delivery report is placed by its own record",()=>{
  assert.deepEqual(floorRows([task("1","Done",{pullRequest:{number:7,state:"open"}})],{}).map(row=>[row.step,row.ball]),[["pull_request","wait"]]);
  assert.equal(ballOf(task("2","NeedsAttention"),null),"bad");
  assert.equal(ballOf(task("3","Paused"),null),"you");
  assert.deepEqual([task("4","Done",{pullRequest:{number:7,state:"merged"}}),task("5","Cancelled"),task("6","Done"),task("7","Done",{pullRequest:{number:9,state:"open"}})].map(onTheLine),[false,false,false,true]);
});

test("confirmation needs the same verified task, PR, head, permission and failed run",()=>{
  const pull={number:7,url:"https://github.com/example/app/pull/7",state:"open",headSha:"a".repeat(40),
    checks:"failed",checkRuns:[{name:"Build",state:"failed",runId:17}]};
  const status=report("1","review",{canMerge:true,canRerun:true,pullRequest:pull});
  for(const kind of ["merge","rerun"]){
    const confirm=pullAction(status,"1",kind);
    assert.ok(confirm);
    assert.equal(canConfirm(confirm,status,"1"),true);
    for(const changed of [undefined,{...status,taskId:"2"},{...status,canMerge:false,canRerun:false},
      {...status,pullRequest:null},...[{number:8},{url:"https://github.com/example/other/pull/7"},{headSha:"b".repeat(40)},{state:"closed"}]
        .map(fields=>({...status,pullRequest:{...pull,...fields}}))]){
      assert.equal(canConfirm(confirm,changed,"1"),false);
    }
    assert.equal(canConfirm(confirm,status,"2"),false);
  }
  const rerun=pullAction(status,"1","rerun");
  for(const run of [{state:"passed",runId:17},{state:"failed",runId:18}]){
    assert.equal(canConfirm(rerun,{...status,pullRequest:{...pull,checkRuns:[{name:"Build",...run}]}},"1"),false);
  }
});

test("Floor warnings follow current settled rows, preserving other failures until recovery",()=>{
  const statuses={selected:undefined,other:undefined};
  assert.equal(floorStatusError(statuses),undefined);
  statuses.selected=null;
  assert.match(floorStatusError(statuses),/checks failed/);
  statuses.other=null;
  statuses.selected=report("selected","review");
  assert.match(floorStatusError(statuses),/checks failed/);
  statuses.other=report("other","checks");
  assert.equal(floorStatusError(statuses),undefined);
});
