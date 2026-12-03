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

for(const replayable of [true,false]){
  test("reconnect targets the original turn after steering, replayable="+replayable,async()=>{
    const calls=[];
    let detached,finished;
    const lost=new Promise(resolve=>{detached=resolve;});
    const done=new Promise(resolve=>{finished=resolve;});
    const transport=createChatTransport(async(method,path)=>{
      calls.push([method,path]);
      if(path==="/conversation/sessions")return Response.json({id:"2"});
      if(method==="POST")return new Response(chunks([
        'event: user\ndata: {"id":"3"}\n\nevent: user\ndata: {"id":"4"}\n\n'
      ]));
      if(!replayable)return new Response(null,{status:404});
      return new Response(chunks(['event: done\ndata: {"id":"5","text":"Recovered"}\n\n']));
    },event=>{
      if(event.name==="disconnected")detached();
      if(event.name==="done")finished(event.data.text);
    });
    await transport.send("Hello");await lost;
    assert.equal(await transport.resume(),replayable);
    if(replayable)assert.equal(await done,"Recovered");
    assert.deepEqual(calls,[["POST","/conversation/sessions"],["POST","/conversation/sessions/2/turns"],["GET","/conversation/sessions/2/turns/3/events"]]);
  });
}
test("steer and cancel target the attached root, rejecting stale submissions", async()=>{
  let stream, accepted=false;
  const client=createChatTransport(async(method,path,body,headers)=>{
    if(path.endsWith("/active"))return Response.json({turns:[{sessionId:"7",messageId:"10"}]});
    if(path.endsWith("/events"))return new Response(new ReadableStream({start(c){stream=c}}));
    if(path.endsWith("/cancel")){assert.equal(path,"/conversation/sessions/7/turns/10/cancel");return new Response(null);}
    assert.equal(path,"/conversation/sessions/7/steer");
    assert.equal(headers["x-jarvis-turn-id"],"10");
    assert.deepEqual(body,{text:"Follow up",draftRevision:4});
    if(accepted)return new Response(null,{status:409});
    accepted=true;return Response.json({id:"11"});
  },()=>{});
  assert.equal(await client.resume(),true);
  await assert.rejects(client.steer("Wrong",4,"9"),/no longer active/);
  assert.equal((await client.steer("Follow up",4,"10")).id,"11");
  await assert.rejects(client.steer("Follow up",4,"10"),/finished/);
  await client.stop();stream.close();
});
test("startup never guesses between two active sessions",async()=>{
  const client=createChatTransport(async(method,path)=>{
    assert.equal(method,"GET");assert.equal(path,"/conversation/turns/active");
    return Response.json({turns:[{sessionId:"1",messageId:"2"},{sessionId:"3",messageId:"4"}]});
  },()=>{});
  assert.equal(await client.resume(),false);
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
