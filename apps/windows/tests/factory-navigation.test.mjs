import {test} from "node:test";
import assert from "node:assert/strict";
import {factoryLanding,resolveFactory} from "../src/chat/factory-navigation.ts";
const projects=[{id:"1"},{id:"2"}];
const job=async()=>({id:"31",projectId:"2",issueNumber:37});
const board=async()=>({project:projects[0],columns:[{cards:[{issue:{number:37}}]}]});

test("Factory task selects its own project and rejects conflicting identifiers",async()=>{
  assert.equal(await resolveFactory({taskId:"31",issueNumber:37},projects,job,board),"2");
  await assert.rejects(resolveFactory({taskId:"31",issueNumber:38},projects,job,board));
  await assert.rejects(resolveFactory({taskId:"32"},projects,job,board));
});
test("standalone issue requires one matching and current project board",async()=>{
  const target={issueNumber:37};
  assert.equal(await resolveFactory(target,[projects[0]],job,board),"1");
  await assert.rejects(resolveFactory(target,projects,job,board));
  await assert.rejects(resolveFactory(target,[projects[1]],job,board));
  await assert.rejects(resolveFactory(target,[projects[0]],job,async()=>({...await board(),stale:true})));
});
test("a click on an issue without a task lands where the issue is shown",()=>{
  assert.deepEqual(factoryLanding({issueNumber:55}),{view:"Board",detail:"",query:"#55"});
  assert.deepEqual(factoryLanding({taskId:"31",issueNumber:37}),{view:"Tasks",detail:"31",query:""});
  assert.deepEqual(factoryLanding({}),{view:"Tasks",detail:"",query:""});
});
