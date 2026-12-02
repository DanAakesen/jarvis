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
test("Saves preserve original versions and use the owning Vault routes",()=>{
  const task={path:"Personal/tasks.md",line:2,text:"Review",version:"abc",newText:"Review draft"};
  assert.deepEqual(workspaceRequest("saveTask",task),{method:"PUT",path:"/vault/tasks",body:task});
});
