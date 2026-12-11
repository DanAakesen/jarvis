import test from "node:test";
import assert from "node:assert/strict";
import {workspaceRequest} from "../electron/workspace-request.mjs";

test("calendar edits bind the event identifier and provider ETag and send just the edit",()=>{
  const body={subject:"Planning",allDay:true,start:"2026-12-01",end:"2026-12-02"};
  assert.deepEqual(workspaceRequest("saveEvent",{id:"abc123",etag:'"v1"',...body}),{method:"PATCH",path:"/calendar/events/abc123",headers:{"If-Match":'"v1"'},body});
  assert.throws(()=>workspaceRequest("deleteEvent",{id:"../me",etag:'"v1"'}));
  assert.throws(()=>workspaceRequest("saveEvent",{id:"abc123",etag:""}));
});
test("notes paths and search strings use URL query encoding",()=>{
  const path="Work/Ærø & plan.md";
  const request=workspaceRequest("note",{path,token:"should-not-appear"});
  const parsed=new URL(request.path,"https://example.test");
  assert.equal(parsed.pathname,"/notes/note");
  assert.deepEqual([...parsed.searchParams],[["path",path]]);
  assert.throws(()=>workspaceRequest("https://example.test"));
});
test("Inbox reads accept only the two explicit scopes",()=>{
  assert.deepEqual(workspaceRequest("inboxItems",{}),{method:"GET",path:"/inbox/items?limit=200"});
  assert.deepEqual(workspaceRequest("inboxItems",{scope:"work"}),{method:"GET",path:"/inbox/items?scope=work&limit=200"});
  assert.throws(()=>workspaceRequest("inboxItems",{scope:"../settings"}));
});
test("Saves preserve original versions and use the owning Vault routes",()=>{
  const task={path:"Personal/tasks.md",line:2,text:"Review",version:"abc",newText:"Review draft"};
  assert.deepEqual(workspaceRequest("saveTask",task),{method:"PUT",path:"/vault/tasks",body:task});
});
test("Factory delivery reads and pull request views bind to a validated task",()=>{
  assert.deepEqual(workspaceRequest("factoryTaskStatus",{id:"42"}),{method:"GET",path:"/factory/tasks/42/status"});
  assert.deepEqual(workspaceRequest("factoryPullRequest",{id:"42",view:"diff"}),{method:"GET",path:"/factory/tasks/42/pull-request?view=diff"});
  assert.deepEqual(workspaceRequest("factoryPullRequest",{id:"42",view:"log",runId:17}),{method:"GET",path:"/factory/tasks/42/pull-request?view=log&runId=17"});
  assert.throws(()=>workspaceRequest("factoryTaskStatus",{id:"../42"}));
  assert.throws(()=>workspaceRequest("factoryPullRequest",{id:"42",view:"other"}));
  assert.throws(()=>workspaceRequest("factoryPullRequest",{id:"42",view:"log"}));
});
test("Factory merge and rerun actions require the current head and confirmation",()=>{
  const headSha="a".repeat(40);
  assert.deepEqual(workspaceRequest("factoryPullRequestAction",{id:"42",kind:"merge",headSha,confirmed:true}),{
    method:"POST",path:"/factory/tasks/42/pull-request-actions",body:{kind:"merge",headSha,confirmed:true},
  });
  assert.deepEqual(workspaceRequest("factoryPullRequestAction",{id:"42",kind:"rerun",headSha,confirmed:true,runId:17}),{
    method:"POST",path:"/factory/tasks/42/pull-request-actions",body:{kind:"rerun",headSha,confirmed:true,runId:17},
  });
  assert.throws(()=>workspaceRequest("factoryPullRequestAction",{id:"42",kind:"merge",headSha,confirmed:false}));
  assert.throws(()=>workspaceRequest("factoryPullRequestAction",{id:"42",kind:"rerun",headSha,confirmed:true}));
  assert.throws(()=>workspaceRequest("factoryPullRequestAction",{id:"42",kind:"merge",headSha:"../",confirmed:true}));
});
