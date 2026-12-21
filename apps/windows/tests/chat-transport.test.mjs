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
test("an assist turn carries the selected Mail message on that turn only, and an invalid selection never leaves main",async()=>{
  const calls=[];let finish;
  const transport=createChatTransport(async(method,path,body)=>{
    calls.push({method,path,body});
    if(path==="/conversation/sessions")return Response.json({id:"14"});
    return new Response(chunks(['event: done\ndata: {"text":"Hi"}\n\n']));
  },e=>{if(e.name==="done")finish();});
  const selection={accountId:"a1",threadId:"t1",messageId:"m2",revision:"rev-7"};
  const run=async(...args)=>{const done=new Promise(resolve=>{finish=resolve;});await transport.send(...args);await done;await new Promise(r=>setImmediate(r));};
  await run("Draft a reply",undefined,undefined,undefined,{...selection});
  await run("And now something else");
  const turns=calls.filter(c=>c.path.endsWith("/turns"));
  assert.deepEqual(turns[0].body.mailSelection,selection);
  assert.equal("mailSelection" in turns[1].body,false);
  for(const bad of [{...selection,extra:1},{...selection,revision:""},{...selection,threadId:3},"m2"])
    await assert.rejects(transport.send("Hello",undefined,undefined,undefined,bad),/Invalid mail selection/);
  assert.equal(calls.filter(c=>c.path.endsWith("/turns")).length,2);
});
test("a turn about a Home message names it once beside the origin, never with Mail, and its two refusals are told apart from every other failure",async()=>{
  const calls=[];let finish,answer=()=>new Response(chunks(['event: done\ndata: {"text":"Hi"}\n\n']));
  const origins={captureOrigin:()=>({lease:"L"}),resolveOrigin:async()=>({sessionId:"w1",surface:"desktop"})};
  const transport=createChatTransport(async(method,path,body,headers,allowed)=>{
    calls.push({path,body,allowed});
    if(path==="/conversation/sessions")return Response.json({id:"14"});
    return answer();
  },e=>{if(e.name==="done")finish();},origins);
  const ref={id:"item-1",revision:"r1"};
  const run=async(...args)=>{const done=new Promise(resolve=>{finish=resolve;});await transport.send(...args);await done;await new Promise(r=>setImmediate(r));};
  await run("Tell me more",undefined,undefined,undefined,undefined,{...ref,extra:1}).catch(()=>{});
  await run("Tell me more",undefined,undefined,undefined,undefined,{...ref});
  await run("Something else");
  const turns=calls.filter(c=>c.path.endsWith("/turns"));
  assert.equal(turns.length,2);
  assert.deepEqual(turns[0].body.homeBriefingRef,ref);
  assert.deepEqual(turns[0].body.windowsOrigin,{sessionId:"w1",surface:"desktop"});
  assert.equal("mailSelection" in turns[0].body,false);
  assert.deepEqual(turns[0].allowed,[409,503]);
  assert.equal("homeBriefingRef" in turns[1].body,false,"the reference does not ride the next turn");
  assert.deepEqual(turns[1].allowed,[409],"an ordinary turn reads a 409 itself so it can keep the words");
  const selection={accountId:"a1",threadId:"t1",messageId:"m2",revision:"rev-7"};
  await assert.rejects(transport.send("Hi",undefined,undefined,undefined,selection,ref),/cannot be sent together/);
  for(const bad of [{id:"a"},{id:"a",revision:1},{id:"",revision:"r"},{id:"a",revision:"r",extra:1},"a"])
    await assert.rejects(transport.send("Hi",undefined,undefined,undefined,undefined,bad),/Invalid Home message/);
  const before=calls.length;
  for(const [status,error,words] of [[409,"stale_briefing",/has changed/],[503,"briefing_unavailable",/cannot use that Home message/],[409,"draft_conflict",/HTTP 409/],[503,"other",/HTTP 503/],[409,undefined,/HTTP 409/]]){
    answer=()=>status&&Response.json(error?{error}:{},{status});
    await assert.rejects(transport.send("Tell me more",undefined,undefined,undefined,undefined,ref),words);
  }
  assert.equal(calls.length,before+5);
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
  let stream, accepted=false, posts=0;
  const client=createChatTransport(async(method,path,body,headers)=>{
    if(path.endsWith("/active"))return Response.json({turns:[{sessionId:"7",messageId:"10"}]});
    if(path.endsWith("/events"))return new Response(new ReadableStream({start(c){stream=c}}));
    if(path.endsWith("/cancel")){assert.equal(path,"/conversation/sessions/7/turns/10/cancel");return new Response(null);}
    posts++;
    assert.equal(path,"/conversation/sessions/7/steer");
    assert.equal(headers["x-jarvis-turn-id"],"10");
    assert.deepEqual(body,{text:"Follow up",draftRevision:4});
    if(accepted)return new Response(null,{status:409});
    accepted=true;return Response.json({id:"11"});
  },()=>{});
  assert.equal(await client.resume(),true);
  await assert.rejects(client.steer("Wrong",4,"9","9"),/no longer active/);
  // A reply this app did not start is not steered because it is in the same conversation: Dan must name that exact reply.
  await assert.rejects(client.steer("Follow up",4,"10"),/not started in this app/);
  await assert.rejects(client.steer("Follow up",4,"10","9"),/not started in this app/);
  assert.equal(posts,0);
  assert.equal((await client.steer("Follow up",4,"10","10")).id,"11");
  await assert.rejects(client.steer("Follow up",4,"10","10"),/HTTP 409[\s\S]*may have finished[\s\S]*not sent/);
  await client.stop();stream.close();
});
test("a reply this app started is steered without further choice, and stays its own after a reconnect",async()=>{
  const events=[],steers=[];let first,second;
  const lost=new Promise(r=>{first=r;}),done=new Promise(r=>{second=r;});
  const client=createChatTransport(async(method,path,body,headers)=>{
    if(path==="/conversation/sessions")return Response.json({id:"2"});
    if(path.endsWith("/steer")){steers.push(headers["x-jarvis-turn-id"]);return Response.json({id:"4"});}
    if(method==="POST")return new Response(chunks(['event: user\ndata: {"id":"3"}\n\n']));
    return new Response(new ReadableStream({start(c){setTimeout(()=>{c.enqueue(encoder.encode('event: delta\ndata: {"text":"Still"}\n\n'));},0);}}));
  },event=>{events.push([event.name,event.own]);if(event.name==="disconnected")first();if(event.name==="delta")second();});
  await client.send("Hello");await lost;
  assert.equal(await client.resume(),true);await done;
  assert.deepEqual(events.filter(([name])=>name!=="disconnected").map(([,own])=>own),[true,true]);
  assert.equal((await client.steer("More",undefined,"3")).id,"4");
  assert.deepEqual(steers,["3"]);
});
test("an attached reply from another device is reported as not owned",async()=>{
  const events=[];let seen;
  const done=new Promise(r=>{seen=r;});
  const client=createChatTransport(async(method,path)=>{
    if(path.endsWith("/active"))return Response.json({turns:[{sessionId:"7",messageId:"10"}]});
    return new Response(chunks(['event: delta\ndata: {"text":"Hi"}\n\nevent: done\ndata: {"id":"12","text":"Hi"}\n\n']));
  },event=>{events.push([event.name,event.turnId,event.own]);if(event.name==="done")seen();});
  assert.equal(await client.resume(),true);await done;
  assert.deepEqual(events,[["delta","10",false],["done","10",false]]);
});
test("a generic 409 on a new turn never claims a reply is running, keeps the words and never retries or opens a second stream",async()=>{
  const calls=[];
  const client=createChatTransport(async(method,path,body,headers,allowed)=>{
    calls.push({method,path,allowed});
    if(path==="/conversation/sessions")return Response.json({id:"14"});
    return new Response(JSON.stringify({error:"Jarvis is still answering."}),{status:409});
  },()=>{});
  const refusal=await client.send("Unrelated question",3).catch(e=>e);
  assert.match(refusal.message,/HTTP 409[\s\S]*does not show why[\s\S]*not sent/);
  assert.doesNotMatch(refusal.message,/another (device|reply)|is running|waits/i);
  await assert.rejects(client.steer("Unrelated question",3,"5","5"),/no longer active/);
  assert.deepEqual(calls.map(c=>c.method+" "+c.path),["POST /conversation/sessions","POST /conversation/sessions/14/turns"]);
  assert.deepEqual(calls[1].allowed,[409]);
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
test("a turn carries the UI navigation binding only when the app has one for the page it is on",async()=>{
  const turns=[];let binding={"x-jarvis-ui-session":"s1","x-jarvis-ui-device":"win-1","x-jarvis-ui-binding":"uibind_"+"A".repeat(32)},finish;
  const origins={captureOrigin:()=>({lease:"L"}),resolveOrigin:async()=>({sessionId:"w1",surface:"desktop"}),uiHeaders:async captured=>{assert.equal(captured.lease,"L");return binding;}};
  const transport=createChatTransport(async(method,path,body,headers)=>{
    if(path==="/conversation/sessions")return Response.json({id:"15"});
    turns.push(headers);return new Response(chunks(['event: done\ndata: {"text":"Hi"}\n\n']));
  },e=>{if(e.name==="done")finish();},origins);
  const run=async text=>{const done=new Promise(resolve=>{finish=resolve;});await transport.send(text);await done;await new Promise(r=>setImmediate(r));};
  await run("Show GitHub usage");
  binding=undefined;
  await run("Hello");
  assert.deepEqual(turns[0],{Accept:"text/event-stream",...{"x-jarvis-ui-session":"s1","x-jarvis-ui-device":"win-1","x-jarvis-ui-binding":"uibind_"+"A".repeat(32)}});
  assert.deepEqual(turns[1],{Accept:"text/event-stream"});
});
