import test from "node:test";
import assert from "node:assert/strict";
import {createChatTransport,readEvents} from "../electron/chat-transport.mjs";
const encoder=new TextEncoder();
function chunks(parts){return new ReadableStream({start(controller){for(const p of parts)controller.enqueue(encoder.encode(p));controller.close();}});}
test("split UTF-8 SSE framing supports CRLF, LF, comments, multiple records and null payload",async()=>{
  const text=': ping\r\n\r\nevent: commentary\r\ndata: {"text":"dansk ø"}\r\n\r\nevent: food_invitation\ndata: null\n\n';
  const bytes=encoder.encode(text);
  const body=new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close();}});
  const out=[];for await(const event of readEvents(body))out.push(event);
  assert.deepEqual(out,[{name:"commentary",data:{text:"dansk ø"}},{name:"food_invitation",data:null}]);
});
test("send reuses a single session for consecutive turns and preserves draftRevision",async()=>{
  const calls=[],events=[];let finish;
  const transport=createChatTransport(async(method,path,body)=>{
    calls.push({method,path,body});
    if(path==="/conversation/sessions")return Response.json({id:"14"});
    return new Response(chunks(['event: user\ndata: {"id":"81"}\n\nevent: done\ndata: {"text":"Hi"}\n\n']));
  },e=>{events.push(e.name); if(e.name==="done")finish();});
  for(const text of ["First","Second"]){
    const done=new Promise(resolve=>{finish=resolve;});
    await transport.send(text,2);await done;await new Promise(r=>setImmediate(r));
  }
  assert.equal(calls.filter(c=>c.path==="/conversation/sessions").length,1);
  assert.equal(calls[2].body.draftRevision,2);assert.deepEqual(events,["user","done","user","done"]);
});
test("an incomplete stream surfaces an unknown outcome without resubmitting",async()=>{
  const calls=[];let resolve;
  const done=new Promise(r=>{resolve=r;});
  const transport=createChatTransport(async(method,path)=>{
    calls.push(path);
    return path==="/conversation/sessions"?Response.json({id:"2"}):new Response(chunks(['event: user\ndata: {"id":"3"}\n\n']));
  },event=>{if(event.name==="disconnected")resolve();});
  await transport.send("Hello");await done;
  assert.equal(calls.length,2);
});

test("a sampled frame is bound to this turn; a stale receipt cannot submit it",async()=>{
  const visual={source:"camera",frame:"/9j/abcd"};
  let stale=true,turn,payload;
  const client=createChatTransport(async(_method,path,body)=>{
    if(path==="/conversation/sessions")return Response.json({id:"15"});
    if(path==="/screen/frames"){
      assert.equal(body.mode,"handle");
      assert.equal(body.sessionId,"15");
      turn=body.turnId;
      return Response.json({turnId:stale?"old":turn,frameId:"frame-1",capturedAt:"2026-11-01T00:00:00Z"});
    }
    payload=body;
    return new Response(chunks(['event: done\ndata: {}\n\n']));
  },()=>{});
  await assert.rejects(client.send("Describe this",1,[],visual),/confirm this frame/);
  assert.equal(payload,undefined);
  stale=false;
  await client.send("Describe this",1,[],visual);
  assert.equal(payload.visualContext.turnId,turn);
  assert.equal(payload.visualContext.source,"camera");
  assert.equal(payload.visualContext.frameId,"frame-1");
  assert.equal(payload.draftRevision,1);
  assert.ok(!JSON.stringify(payload).includes(visual.frame));
});
