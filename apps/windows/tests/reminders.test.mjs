import test from "node:test";
import assert from "node:assert/strict";
import {reminder} from "../shared/reminders.mjs";
import {workspaceRequest} from "../electron/workspace-request.mjs";

test("reminder detail accepts scheduled task occurrences and ignores unrelated findings",()=>{
  const row={kind:"finding",category:"todo",ownerRequested:true,dueAt:new Date().toISOString(),runId:null};
  assert.equal(reminder(row),true);
  assert.equal(reminder({...row,ownerRequested:false,urgency:"time_critical"}),true);
  for(const change of [{runId:"pi"},{kind:"test"},{dueAt:null},{ownerRequested:false}])
    assert.equal(reminder({...row,...change}),false);
});
test("detail and conversation selection use the original finding UUID",()=>{
  const id="cde525f0-aa67-4350-acc5-c37adfd9caf3";
  assert.deepEqual(workspaceRequest("finding",{id}),{method:"GET",path:"/proactive/items/"+id});
  assert.deepEqual(workspaceRequest("discussFinding",{id}),{method:"POST",path:"/proactive/items/"+id+"/conversation"});
  assert.throws(()=>workspaceRequest("discussFinding",{id:"../chat"}));
});
