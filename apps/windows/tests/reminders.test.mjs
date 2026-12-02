import test from "node:test";
import assert from "node:assert/strict";
import {trackReminders} from "../shared/reminders.mjs";
import {workspaceRequest} from "../electron/workspace-request.mjs";

test("deliver each new occurrence once; ignore old, seen, test and PI items",()=>{
  const start=Date.now(), read=trackReminders(start),at=new Date(start).toISOString();
  const row={id:"a",kind:"finding",category:"todo",ownerRequested:true,state:"new",dueAt:at,createdAt:at,runId:null};
  assert.deepEqual(read([row,row,{...row,id:"b",ownerRequested:false,urgency:"time_critical"},
    ...[{runId:"pi"},{kind:"test"},{state:"seen"},{state:"snoozed"},{createdAt:new Date(start-1).toISOString()}].map(x=>({...row,id:"c",...x}))],start),["a","b"]);
  assert.deepEqual(read([row],start+100),[]);
  assert.deepEqual(read([{...row,id:"d"}],start+3600001),[]);
});
test("detail and conversation selection use the original finding UUID",()=>{
  const id="cde525f0-aa67-4350-acc5-c37adfd9caf3";
  assert.deepEqual(workspaceRequest("finding",{id}),{method:"GET",path:"/proactive/items/"+id});
  assert.deepEqual(workspaceRequest("discussFinding",{id}),{method:"POST",path:"/proactive/items/"+id+"/conversation"});
  assert.throws(()=>workspaceRequest("discussFinding",{id:"../chat"}));
});
