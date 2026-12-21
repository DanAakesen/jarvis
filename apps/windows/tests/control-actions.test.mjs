import test from "node:test";
import assert from "node:assert/strict";
import {createWorkspaceControl} from "../src/control/workspace-control.mjs";
const clock={valid:()=>true,wait:async()=>assert.fail("no state transition expected")};
const item=(key,action,run=()=>{})=>({key,label:key,action,run,check:()=>true});

test("draft text is exact, never published, and stale or malformed edits do not run",async()=>{
  const app=createWorkspaceControl(),received=[];
  app.setSurface("notes");
  const offer=key=>app.publish("noteCommands",["append","replace","save"].map(action=>item(key,action,input=>received.push(input))),{});
  offer("draft");
  const {revision,targets:[{ref}]}=app.context();
  const cmd={revision,ref,action:"replace",match:"four",text:"\tthree\n"};
  for(const args of [{match:""},{text:"  "},{text:"x".repeat(4001)},{text:"a\u0000b"},{action:"save"}])
    assert.ok(await app.execute({...cmd,...args},clock));
  assert.equal(await app.execute(cmd,clock),"");
  assert.equal(received[0].text,cmd.text);
  assert(!JSON.stringify(app.context()).includes("three"));
  offer("next");
  assert.match(await app.execute(cmd,clock),/changed/);
  assert.equal(received.length,1);
});

test("layout moves require different visible siblings, no other page controls",async()=>{
  const app=createWorkspaceControl(),moves=[];
  app.publish("layoutCommands",["Calendar","Activity"].flatMap(key=>["grow","shrink","move-before","move-after"].map(action=>item(key,action,c=>moves.push(c.relativeKey)))),{});
  app.publish("home",[item("chart","select")],{});
  const {revision,targets:[a,b,c]}=app.context();
  assert.equal(a.actions.length,4);
  const move=relativeRef=>app.execute({revision,ref:a.ref,action:"move-after",relativeRef},clock);
  for(const ref of [undefined,a.ref,c.ref,"absent"])assert.ok(await move(ref));
  assert.equal(await move(b.ref),"");
  assert.deepEqual(moves,["Activity"]);
});

test("stateful toggles keep both actions at the page boundary and rotate on state changes",()=>{
  const app=createWorkspaceControl();
  const offer=checked=>app.publish("screen",Array.from({length:44},(_,i)=>["enable","disable"].map(action=>({...item("toggle"+i,action),checked}))).flat(),{});
  offer(false);
  const {revision,targets}=app.context();
  for(const t of targets.slice(0,-1)){assert.deepEqual(t.actions,["enable","disable"]);assert.equal(t.checked,false);}
  offer(true);
  assert.notEqual(app.context().revision,revision);
});
