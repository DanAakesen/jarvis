import test from "node:test";
import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { workspaceFeed } from "../electron/workspace-feed.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";
import { createArtifactStore } from "../electron/artifact-store.mjs";

test("Factory accepts real SQL project IDs and rejects invalid or overflowing identifiers",()=>{
  assert.equal(workspaceRequest("factoryBoard",{project:"42"}).path,"/factory/board?project=42");
  for(const id of ["0","11/notes","9223372036854775808","1d"]){
    assert.throws(()=>workspaceRequest("factoryTask",{id}));
  }
});
test("removed Windows pages expose no catalog or inbox actions",()=>{
  for (const op of ["savedWorkspaces","openWorkspace","renameWorkspace","deleteWorkspace","pinWorkspace","proactiveItems","proactiveFeedback"]) {
    assert.throws(()=>workspaceRequest(op,{}));
  }
});
test("rendered artifacts have an isolated origin, bounded lifetimes and a script sandbox",async()=>{
  const store=createArtifactStore(),doc=store.html("<p>Test artifact</p>");
  assert.ok(store.has(doc));
  const result=store.serve(new Request(doc));
  assert.equal(result.status,200);assert.equal(await result.text(),"<p>Test artifact</p>");
  assert.match(result.headers.get("content-security-policy"),/sandbox allow-scripts;/);
  assert.match(result.headers.get("content-security-policy"),/connect-src 'none'/);
  assert.doesNotMatch(result.headers.get("content-security-policy"),/allow-same-origin/);
  store.release(doc);assert.equal(store.serve(new Request(doc)).status,404);
});
test("only a delivered, unexpired command may receive a receipt on its originating connection",async()=>{
  const events=new EventEmitter(),calls=[],lease=crypto.randomUUID(),sessionId=crypto.randomUUID(),id=crypto.randomUUID();
  let stream;
  const body=new ReadableStream({start(c){stream=c;}});
  const api=workspaceFeed(async(method,path,payload,_headers,_accepted,_stream,signal)=>{
    calls.push({path,payload});
    if(path==="/now/events"){signal.addEventListener("abort",()=>stream.close(),{once:true});return new Response(body);}
    return new Response(null,{status:204});
  },event=>events.emit(event.type,event));
  const write=(name,data)=>stream.enqueue(new TextEncoder().encode("event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n"));
  try{
    const ready=once(events,"ready");api.start(lease);write("workspace-ready",{sessionId});await ready;
    const cmd={operation:"navigate",page:"home",commandId:id};
    const delivered=once(events,"command");write("workspace-command",{command:cmd,expiresAt:Date.now()+10000});
    assert.deepEqual((await delivered)[0].command,cmd);
    assert.equal(calls.length,1);
    await api.ack(lease,"unknown",true);
    assert.equal(calls.length,1);
    await api.publish(lease,{device:{kind:"desktop",label:"Jarvis Windows"},windows:[],contextPanelOpen:false});
    assert.equal(calls.at(-1).payload.sessionId,sessionId);
    await api.ack(lease,id,true);await api.ack(lease,id,true);
    assert.equal(calls.filter(c=>c.path.endsWith("/ack")).length,1);
    assert.deepEqual(calls.at(-1).payload,{applied:true,sessionId});
    api.stop();await assert.rejects(api.ack(lease,id,true));
  }finally{api.stop();}
});
