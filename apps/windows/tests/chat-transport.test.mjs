import test from "node:test";
import assert from "node:assert/strict";
import {createChatTransport,readEvents} from "../electron/chat-transport.mjs";
import {decodeStoredPress,matchVoicePress,sameSubmissionId,submissionKinds} from "../shared/submission-history.mjs";
import {chatExpectation,decodeLookup,lookupPath,lookupSubmission,voiceExpectation} from "../shared/submission-lookup.mjs";
import {voiceKeeper} from "../shared/voice-presses.mjs";
const encoder=new TextEncoder();
function chunks(parts){return new ReadableStream({start(controller){for(const p of parts)controller.enqueue(encoder.encode(p));controller.close();}});}
test("split UTF-8 SSE framing supports CRLF, LF, comments, multiple records and null payload",async()=>{
  const text=': ping\r\n\r\nevent: commentary\r\ndata: {"text":"dansk ø"}\r\n\r\nevent: food_invitation\ndata: null\n\n';
  const bytes=encoder.encode(text);
  const body=new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close();}});
  const out=[];for await(const event of readEvents(body))out.push(event);
  assert.deepEqual(out,[{name:"commentary",data:{text:"dansk ø"}},{name:"food_invitation",data:null}]);
});
test("chunking does not change what fits the size limit, also when the separator arrives in parts",async()=>{
  const payload='event: done\r\ndata: {"text":"👍å漢"}',size=encoder.encode(payload).length;
  const read=async(parts,limit)=>{
    const out=[];
    const body=new ReadableStream({start(c){for(const part of parts)c.enqueue(part);c.close();}});
    for await(const event of readEvents(body,limit))out.push(event.data.text);
    return out;
  };
  for(const separator of ["\n\n","\r\n\n","\n\r\n","\r\n\r\n"]){
    const bytes=encoder.encode(payload+separator);
    const splits=[...bytes.keys()].map(at=>[bytes.subarray(0,at),bytes.subarray(at)]);
    for(const parts of [...splits,[...bytes].map(byte=>Uint8Array.of(byte))]){
      assert.deepEqual(await read(parts,payload.length),["👍å漢"]);
      await assert.rejects(read(parts,payload.length-1),/exceeded the supported size/);
    }
    for(let end=size;end<bytes.length;end++)assert.deepEqual(await read([bytes.subarray(0,end)],payload.length),[]);
  }
});
test("a large saved reply is delivered once; an oversized or unfinished one is reported and never sent again",async()=>{
  const done=size=>"event: done\ndata: "+JSON.stringify({id:"82",text:"x".repeat(size)})+"\n\n";
  const run=async reply=>{
    const calls=[];let settle;
    const ended=new Promise(resolve=>{settle=resolve;});
    const bytes=encoder.encode('event: user\ndata: {"id":"81"}\n\n'+reply);
    const transport=createChatTransport(async(method,path)=>{
      calls.push(method+" "+path);
      if(path==="/conversation/sessions")return Response.json({id:"14"});
      return new Response(new ReadableStream({start(c){for(let at=0;at<bytes.length;at+=16384)c.enqueue(bytes.subarray(at,at+16384));c.close();}}));
    },event=>{if(event.name==="done"||event.name==="disconnected")settle(event);});
    await transport.send("Show everything");
    const last=await ended;
    assert.deepEqual(calls,["POST /conversation/sessions","POST /conversation/sessions/14/turns"]);
    return last;
  };
  // The largest saved reply: 4 Mi characters of blocks and native results plus 1 Mi of words.
  const delivered=await run(done(5*1024*1024));
  assert.equal(delivered.name,"done");assert.equal(delivered.data.text.length,5*1024*1024);
  assert.equal((await run(done(6*1024*1024))).name,"disconnected");
  assert.equal((await run(done(3_000_000).slice(0,-1))).name,"disconnected");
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
  await assert.rejects(client.steer("Follow up",4,"10","10"),/HTTP 409[\s\S]*does not show whether it was added[\s\S]*still here/);
  await client.stop();stream.close();
});
const refused=(status,body)=>new Response(typeof body==="string"?body:JSON.stringify(body),{status});
test("a 409 that says the draft was already sent is returned as its own answer on Send and on Steer, never as success or a retry",async()=>{
  const posts=[];let reply;
  const client=createChatTransport(async(method,path,body,headers,allowed)=>{
    if(path==="/conversation/sessions")return Response.json({id:"7"});
    if(path.endsWith("/active"))return Response.json({turns:[{sessionId:"7",messageId:"10"}]});
    if(path.endsWith("/events"))return new Response(new ReadableStream({start(){}}));
    posts.push(method+" "+path);return reply();
  },()=>{});
  // The accepted copy lives in another conversation, and the revision is exactly the one that was sent.
  reply=()=>refused(409,{error:"x",code:"draft_already_sent",draftRevision:3,sentRevision:3,messageId:"41",sessionId:"9",turnId:"41"});
  assert.deepEqual(await client.send("Shared",3),{draftAlreadySent:{draftRevision:3,sentRevision:3,exact:true,messageId:"41",sessionId:"9",turnId:"41",inThisConversation:false}});
  // A newer revision was sent: this text was not stored, and no message is named.
  reply=()=>refused(409,{error:"x",code:"draft_already_sent",draftRevision:3,sentRevision:5,sessionId:"7"});
  assert.deepEqual(await client.send("Shared",3),{draftAlreadySent:{draftRevision:3,sentRevision:5,exact:false,sessionId:"7",inThisConversation:true}});
  // No identity at all is still an answer about this revision.
  reply=()=>refused(409,{error:"x",code:"draft_already_sent",draftRevision:3,sentRevision:3});
  assert.deepEqual(await client.send("Shared",3),{draftAlreadySent:{draftRevision:3,sentRevision:3,exact:true}});
  assert.equal(posts.length,3,"one POST per Send, nothing sent again");
  assert.equal(await client.resume(),true);
  // A steered message has no turn: the answer carries a message and a conversation, and that is all it is expected to.
  reply=()=>refused(409,{error:"x",code:"draft_already_sent",draftRevision:4,sentRevision:4,messageId:"43",sessionId:"7"});
  assert.deepEqual(await client.steer("Shared",4,"10","10"),{draftAlreadySent:{draftRevision:4,sentRevision:4,exact:true,messageId:"43",sessionId:"7",inThisConversation:true}});
  assert.equal(posts.length,4);
  assert.deepEqual(posts.slice(3),["POST /conversation/sessions/7/steer"]);
});
test("a 409 body that does not validate is an uncertain outcome: generic wording, the words stay and nothing is sent again",async()=>{
  const bad=[
    {code:"draft_already_sent",draftRevision:2,sentRevision:3,messageId:"41"},
    {code:"draft_already_sent",draftRevision:3,sentRevision:3,messageId:"41",turnId:"42"},
    {code:"draft_already_sent",draftRevision:3,sentRevision:3,turnId:"41"},
    {code:"draft_already_sent",draftRevision:4,sentRevision:4,messageId:"41"},
    {code:"draft_already_sent",draftRevision:3,sentRevision:2},
    {code:"draft_already_sent",draftRevision:3,sentRevision:3.5},
    {code:"draft_already_sent",draftRevision:3,sentRevision:3,messageId:"x1"},
    {code:"draft_already_sent",draftRevision:3,sentRevision:3,sessionId:"-1"},
    {code:"draft_already_sent",sentRevision:3},
    {code:"chat_turn_active",sessionId:"7",draftRevision:9},
    {code:"turn_mismatch",sessionId:"7"},
    {code:"something_else"},{error:"Jarvis is still answering."},[],null,"not json",
  ];
  for(const body of bad){
    const posts=[];
    const client=createChatTransport(async(method,path)=>{
      if(path==="/conversation/sessions")return Response.json({id:"7"});
      posts.push(path);return refused(409,body);
    },()=>{});
    const error=await client.send("Shared",3).then(()=>null,e=>e);
    assert.match(error?.message??"",/HTTP 409[\s\S]*does not show why[\s\S]*not sent/,JSON.stringify(body));
    assert.equal(posts.length,1,JSON.stringify(body));
  }
  // A draft that was never saved has no revision, so nothing can be "already sent".
  const client=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):refused(409,{code:"draft_already_sent",draftRevision:1,sentRevision:1}),()=>{});
  await assert.rejects(client.send("Unsaved"),/HTTP 409/);
});
test("a busy conversation and each refused steer are told apart from a draft that was already sent and from a generic 409",async()=>{
  const send=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):refused(409,{error:"x",code:"chat_turn_active",sessionId:"7",turnId:"10",own:false,draftRevision:3}),()=>{});
  const busy=await send.send("Shared",3).catch(e=>e);
  assert.match(busy.message,/Another reply is still running[\s\S]*not sent[\s\S]*Send it again to add it/);
  assert.doesNotMatch(busy.message,/HTTP 409|already/);
  // A reply being stopped is not "still running": a follow-up would be refused too, so the wording says wait, and names no file or draft change.
  const stopping=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):refused(409,{error:"x",code:"chat_turn_active",sessionId:"7",turnId:"10",stopping:true,draftRevision:3}),()=>{});
  const stopped=await stopping.send("Shared",3).catch(e=>e);
  assert.match(stopped.message,/being stopped[\s\S]*not sent[\s\S]*Send it again/);
  assert.doesNotMatch(stopped.message,/HTTP 409|add it to that reply/);
  const falsy=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):refused(409,{error:"x",code:"chat_turn_active",sessionId:"7",stopping:false,draftRevision:3}),()=>{});
  assert.match((await falsy.send("Shared",3).catch(e=>e)).message,/still running[\s\S]*Send it again to add it/);
  const forged=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):refused(409,{error:"x",code:"chat_turn_active",sessionId:"7",stopping:"yes",draftRevision:3}),()=>{});
  await assert.rejects(forged.send("Shared",3),/HTTP 409[\s\S]*does not show why/);
  const wording={no_active_turn:/already finished/,turn_stopping:/being stopped/,turn_finishing:/just finishing/,turn_mismatch:/different reply is running/};
  for(const [code,words] of Object.entries(wording)){
    let steers=0;
    const client=createChatTransport(async(method,path)=>{
      if(path.endsWith("/active"))return Response.json({turns:[{sessionId:"7",messageId:"10"}]});
      if(path.endsWith("/events"))return new Response(new ReadableStream({start(){}}));
      steers++;return refused(409,{error:"x",code,sessionId:"7",turnId:"12",draftRevision:4});
    },()=>{});
    await client.resume();
    const error=await client.steer("Shared",4,"10","10").catch(e=>e);
    assert.match(error.message,words);assert.match(error.message,/not sent/);assert.doesNotMatch(error.message,/HTTP 409/);
    assert.equal(steers,1);
  }
  // A Send-only code on the steer route, or the reverse, proves nothing.
  const cross=createChatTransport(async(method,path)=>{
    if(path.endsWith("/active"))return Response.json({turns:[{sessionId:"7",messageId:"10"}]});
    if(path.endsWith("/events"))return new Response(new ReadableStream({start(){}}));
    return refused(409,{code:"chat_turn_active",sessionId:"7"});
  },()=>{});
  await cross.resume();
  await assert.rejects(cross.steer("Shared",4,"10","10"),/HTTP 409[\s\S]*does not show whether/);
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
const press="3F2504E0-4F89-41D3-9A0C-0305E82C3301",pressTwo="7c9e6679-7425-40de-944b-e07fc1f90ae7",lower=press.toLowerCase();
const tick=()=>new Promise(r=>setImmediate(r));
const received=(over={})=>({error:"x",code:"submission_received",submissionId:lower,kind:"turn",sessionId:"7",messageId:"41",sourceTurnId:"41",...over});
// A turn whose stream stays open after the first user message, so a reply is active; `control` lets a test end it.
const liveTurn=(echo={},control={})=>new Response(new ReadableStream({start(c){control.stream=c;c.enqueue(encoder.encode("event: user\ndata: "+JSON.stringify({id:"41",text:"First",...echo})+"\n\n"));}}));
test("a press id rides only as a canonical UUID in the form it was minted, on Send and on Steer, beside the draft revision",async()=>{
  const posts=[];
  const client=createChatTransport(async(method,path,body)=>{
    posts.push({path,body});
    if(path==="/conversation/sessions")return Response.json({id:"7"});
    return path.endsWith("/steer")?Response.json({id:"43",sourceTurnId:"41"}):liveTurn();
  },()=>{});
  for(const bad of ["urn:uuid:"+press,"{"+press+"}",press.replace(/-/g,""),press+"0","x","",42,{}])
    await assert.rejects(client.send("Hi",3,undefined,undefined,undefined,undefined,bad),/Invalid submission id/);
  assert.equal(posts.length,0,"a malformed id never leaves main, not even to open a session");
  await client.send("Hi",3,undefined,undefined,undefined,undefined,press);
  assert.equal(posts[1].body.submissionId,press,"the id is sent as minted, never rewritten");
  assert.equal(posts[1].body.draftRevision,3,"the shared draft revision stays the cross-device identity");
  await tick();
  await assert.rejects(client.steer("More",3,"41","41","nope"),/Invalid submission id/);
  await client.steer("More",3,"41","41",pressTwo);
  assert.equal(posts[2].path,"/conversation/sessions/7/steer");assert.equal(posts[2].body.submissionId,pressTwo);assert.equal(posts[2].body.draftRevision,3);
  assert.equal(posts.length,3);
  // No id, or a null one, adds no field at all.
  for(const none of [undefined,null]){
    const sent=[];
    const bare=createChatTransport(async(method,path,body)=>{sent.push(body);return path==="/conversation/sessions"?Response.json({id:"7"}):liveTurn();},()=>{});
    await bare.send("Hi",3,undefined,undefined,undefined,undefined,none);
    assert.equal("submissionId" in sent[1],false);
  }
});
test("a 409 receipt is believed only when it names this press, this app's session and a route it posted; anything else proves nothing and keeps everything",async()=>{
  const run=async(body,id=press)=>{
    const posts=[];
    const client=createChatTransport(async(method,path)=>{
      if(path==="/conversation/sessions")return Response.json({id:"7"});
      posts.push(path);return refused(409,body);
    },()=>{});
    const answer=await client.send("Hi",3,undefined,undefined,undefined,undefined,id).then(a=>a,e=>e);
    assert.equal(posts.length,1,"one POST per Send, nothing sent again");
    return answer;
  };
  const proof={submissionId:lower,kind:"turn",sessionId:"7",messageId:"41",sourceTurnId:"41",inThisConversation:true};
  assert.deepEqual(await run(received()),{submissionReceived:proof});
  assert.deepEqual(await run(received({turnId:"41"})),{submissionReceived:{...proof,turnId:"41"}});
  assert.deepEqual(await run(received({submissionId:press})),{submissionReceived:proof},"ids compare case-insensitively");
  assert.deepEqual(await run(received(),lower),{submissionReceived:proof});
  // The receipt comes before every other refusal, so a busy or stopping conversation still names the stored press.
  assert.deepEqual(await run(received({stopping:true,code:"submission_received"})),{submissionReceived:proof});
  const unproven={submissionUnproven:true};
  const bad=[
    received({submissionId:pressTwo}),received({submissionId:"urn:uuid:"+press}),received({submissionId:undefined}),received({submissionId:5}),
    received({sessionId:"8"}),received({sessionId:undefined}),received({sessionId:"x"}),
    received({kind:"steer"}),received({kind:"x"}),received({kind:undefined}),
    received({sourceTurnId:"42"}),received({sourceTurnId:undefined}),received({messageId:"x1"}),received({messageId:undefined}),received({messageId:"0",sourceTurnId:"0"}),
    received({turnId:"42"}),received({turnId:"x"}),
  ];
  for(const body of bad)assert.deepEqual(await run(body),unproven,JSON.stringify(body));
  // A body that is not a receipt at all stays a generic 409.
  assert.match((await run({code:"submission_unknown",submissionId:lower})).message,/HTTP 409[\s\S]*does not show why/);
  // A conflict is typed only for this press; it stored nothing.
  assert.deepEqual(await run({error:"x",code:"submission_conflict",submissionId:press}),{submissionConflict:{submissionId:lower}});
  assert.deepEqual(await run({error:"x",code:"submission_conflict",submissionId:pressTwo}),unproven);
  assert.deepEqual(await run({error:"x",code:"submission_conflict"}),unproven);
  // Without an id of its own a request has no receipt to compare with.
  assert.deepEqual(await run(received(),null),unproven);
});
test("a 409 draft_already_sent with reason superseded_composite is believed only in its exact shape on Send and on Steer; an older refusal's sentMessageId is never this text's receipt",async()=>{
  const posts=[];let reply;
  const open=()=>createChatTransport(async(method,path)=>{
    if(path==="/conversation/sessions")return Response.json({id:"7"});
    if(path.endsWith("/active"))return Response.json({turns:[{sessionId:"7",messageId:"10"}]});
    if(path.endsWith("/events"))return new Response(new ReadableStream({start(){}}));
    posts.push(method+" "+path);return reply();
  },()=>{});
  const composite=(over={})=>({error:"x",code:"draft_already_sent",reason:"superseded_composite",draftRevision:4,sentRevision:3,currentRevision:5,sentMessageId:"41",sentSessionId:"7",...over});
  const client=open();
  // A at r=3 committed first; the composite A+P at r+1=4 was refused. Nothing was stored for it: the answer names the earlier message and the draft that remains, never an accepted message.
  reply=()=>refused(409,composite());
  assert.deepEqual(await client.send("A and P",4),{draftSuperseded:{draftRevision:4,sentRevision:3,currentRevision:5,gap:1,sentMessageId:"41",sentSessionId:"7"}});
  reply=()=>refused(409,composite({sentSessionId:undefined}));
  assert.deepEqual(await client.send("A and P",4),{draftSuperseded:{draftRevision:4,sentRevision:3,currentRevision:5,gap:1,sentMessageId:"41"}});
  assert.equal(posts.length,2,"one POST per Send, never a second one");
  // Two passages added before the earlier part was accepted (A@1, A+P@2, A+P+Q@3, A+P+Q+R@4, @2 accepted, Q+R left at @5): the stale @3 and @4 are refused with the same sent marker (@2).
  // Both span two revisions from what was sent to what remains (the gap is measured from sentRevision to currentRevision, so @3 is no nearer than @4), unlike the single cut (sent 3, text 4, current 5: gap 1).
  const chain=(draftRevision)=>composite({draftRevision,sentRevision:2,currentRevision:5,sentMessageId:"42"});
  reply=()=>refused(409,chain(3));
  assert.deepEqual(await client.send("A P Q",3),{draftSuperseded:{draftRevision:3,sentRevision:2,currentRevision:5,gap:2,sentMessageId:"42",sentSessionId:"7"}});
  reply=()=>refused(409,chain(4));
  assert.deepEqual(await client.send("A P Q R",4),{draftSuperseded:{draftRevision:4,sentRevision:2,currentRevision:5,gap:2,sentMessageId:"42",sentSessionId:"7"}});
  assert.equal(posts.length,4,"still one POST per Send");
  // Anything that is not exactly that shape proves nothing, so the outcome stays uncertain and the words stay.
  const bad=[
    composite({reason:"other"}),composite({reason:""}),composite({reason:7}),
    composite({draftRevision:5}),composite({draftRevision:undefined}),composite({sentRevision:4}),composite({sentRevision:-1}),composite({sentRevision:3.5}),composite({sentRevision:undefined}),
    composite({currentRevision:3}),composite({currentRevision:4}),composite({currentRevision:undefined}),composite({currentRevision:5.5}),
    composite({sentMessageId:undefined}),composite({sentMessageId:"x1"}),composite({sentSessionId:"-1"}),
    composite({messageId:"41"}),composite({sessionId:"7"}),composite({turnId:"41"}),
  ];
  for(const body of bad){
    const before=posts.length;reply=()=>refused(409,body);
    assert.match((await client.send("A and P",4).then(()=>null,e=>e))?.message??"",/HTTP 409[\s\S]*does not show why[\s\S]*not sent/,JSON.stringify(body));
    assert.equal(posts.length,before+1,JSON.stringify(body));
  }
  // Without the revision this text was sent at, the refusal cannot be tied to it.
  reply=()=>refused(409,composite());
  assert.match((await client.send("A and P").then(()=>null,e=>e))?.message??"",/does not show why/);
  // The older refusal (the draft moved on to A+P at r+1 and that was sent first): `sentMessageId` may hold A+P or unrelated work, so it is neither a receipt nor an accepted message of this text.
  reply=()=>refused(409,{error:"x",code:"draft_already_sent",draftRevision:3,sentRevision:4,sentMessageId:"41",sentSessionId:"7"});
  assert.deepEqual(await client.send("A",3),{draftAlreadySent:{draftRevision:3,sentRevision:4,exact:false}});
  reply=()=>refused(409,{error:"x",code:"draft_already_sent",draftRevision:3,sentRevision:3,sentMessageId:"41"});
  assert.deepEqual(await client.send("A",3),{draftAlreadySent:{draftRevision:3,sentRevision:3,exact:true}},"an exact refusal names its message with messageId only");
  // The same on Steer.
  assert.equal(await client.resume(),true);
  reply=()=>refused(409,composite());
  assert.deepEqual(await client.steer("A and P",4,"10","10"),{draftSuperseded:{draftRevision:4,sentRevision:3,currentRevision:5,gap:1,sentMessageId:"41",sentSessionId:"7"}});
  reply=()=>refused(409,chain(3));
  assert.deepEqual(await client.steer("A P Q",3,"10","10"),{draftSuperseded:{draftRevision:3,sentRevision:2,currentRevision:5,gap:2,sentMessageId:"42",sentSessionId:"7"}});
  reply=()=>refused(409,chain(4));
  assert.deepEqual(await client.steer("A P Q R",4,"10","10"),{draftSuperseded:{draftRevision:4,sentRevision:2,currentRevision:5,gap:2,sentMessageId:"42",sentSessionId:"7"}});
  reply=()=>refused(409,composite({sentRevision:4}));
  assert.match((await client.steer("A and P",4,"10","10").then(()=>null,e=>e))?.message??"",/does not show whether it was added/);
  assert.equal(posts.filter(p=>p.endsWith("/steer")).length,4);
});
test("a press is posted again only into the conversation it was first posted to: after the app followed a reply into another conversation a retry throws before any request leaves, on Send and on Steer",async()=>{
  const calls=[];let lose=true;
  const client=createChatTransport(async(method,path)=>{
    calls.push(method+" "+path);
    if(path==="/conversation/sessions")return Response.json({id:"7"});
    if(path==="/conversation/turns/active")return Response.json({turns:[{sessionId:"9",messageId:"90"}]});
    if(path.endsWith("/events"))return new Response(new ReadableStream({start(){}}));
    if(lose)throw new Error("The connection dropped.");
    return Response.json({id:"91",sourceTurnId:"90"});
  },()=>{});
  await assert.rejects(client.send("Words",undefined,undefined,undefined,undefined,undefined,press),/connection dropped/);
  assert.equal(await client.resume(),true,"the app follows another device's reply into conversation 9");
  const sent=calls.length;
  await assert.rejects(client.send("Words",undefined,undefined,undefined,undefined,undefined,press),/sent in another conversation[\s\S]*nothing was sent again/);
  await assert.rejects(client.steer("Words",undefined,"90","90",press),/sent in another conversation/);
  assert.equal(calls.length,sent,"no request, session or upload left for the original press");
  // A different press is its own message in the conversation it is sent to, so it is not blocked, and the conversation guard names nothing about the first press.
  lose=false;
  assert.deepEqual(await client.steer("More",undefined,"90","90",pressTwo),{id:"91",sourceTurnId:"90"});
  assert.deepEqual(calls.slice(sent),["POST /conversation/sessions/9/steer"]);
});
test("a Steer whose 202 was lost and that is retried as a Send finds its first answer once, only for the reply it steered, and sends nothing by itself",async()=>{
  const posts=[],control={};
  const client=createChatTransport(async(method,path,body)=>{
    posts.push(path.replace("/conversation/sessions/7",""));
    if(path==="/conversation/sessions")return Response.json({id:"7"});
    if(path.endsWith("/steer"))throw new Error("The server could not confirm the change. Refresh before retrying.");
    if(posts.filter(p=>p==="/turns").length===1)return liveTurn({},control);
    return refused(409,received({submissionId:pressTwo,kind:"steer",messageId:"43",sourceTurnId:answer.source}));
  },()=>{});
  const answer={source:"41"};
  await client.send("First",undefined,undefined,undefined,undefined,undefined,press);await tick();
  await assert.rejects(client.steer("More",undefined,"41","41",pressTwo),/could not confirm the change/);
  control.stream.enqueue(encoder.encode('event: done\ndata: {"id":"44","text":"ok"}\n\n'));control.stream.close();await tick();
  const retry=await client.send("More",undefined,undefined,undefined,undefined,undefined,pressTwo.toUpperCase());
  assert.deepEqual(retry,{submissionReceived:{submissionId:pressTwo,kind:"steer",sessionId:"7",messageId:"43",sourceTurnId:"41",inThisConversation:true}});
  assert.deepEqual(posts.filter(p=>p!=="/conversation/sessions").sort(),["/steer","/turns","/turns"],"one steer, the first turn and one explicit retry");
  // The same receipt for a reply this press never steered, or for a press that was only ever a turn, is not believed.
  answer.source="99";
  const unproven={submissionUnproven:true};
  assert.deepEqual(await client.send("More",undefined,undefined,undefined,undefined,undefined,pressTwo),unproven);
  const onlyTurn=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):refused(409,received({submissionId:pressTwo,kind:"steer"})),()=>{});
  assert.deepEqual(await onlyTurn.send("More",undefined,undefined,undefined,undefined,undefined,pressTwo),unproven);
  // Nothing posted before a restart or sign-out can be compared with after it, so the steer that was lost is no longer known.
  answer.source="41";client.reset();
  assert.deepEqual(await client.send("More",undefined,undefined,undefined,undefined,undefined,pressTwo),unproven);
});
test("the Steer 202 and the user message of a turn echo the press when the server kept it, and an echo for another press is not an answer to this one",async()=>{
  const steered=(echo,opened=liveTurn())=>createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):path.endsWith("/steer")?Response.json({id:"43",text:"More",role:"user",at:"2026-01-01T00:00:00Z",...echo}):opened,()=>{});
  const accept=async echo=>{const client=steered(echo);await client.send("First");await tick();return client.steer("More",undefined,"41","41",pressTwo);};
  assert.equal((await accept({sourceTurnId:"41",submissionId:pressTwo.toUpperCase()})).id,"43");
  assert.equal((await accept({})).id,"43","an older backend sends no echo, and the acceptance stands on its own");
  assert.equal((await accept({sourceTurnId:"41"})).id,"43");
  for(const echo of [{submissionId:press},{submissionId:"urn:uuid:"+pressTwo},{submissionId:7},{submissionId:pressTwo,sourceTurnId:"42"},{sourceTurnId:"x"}])
    await assert.rejects(accept(echo),/server could not confirm the change[\s\S]*did not match this follow-up/,JSON.stringify(echo));
  const echoes=async(id,sent)=>{
    const events=[];
    const client=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):liveTurn(id===undefined?{}:{submissionId:id}),e=>events.push(e));
    await client.send("First",undefined,undefined,undefined,undefined,undefined,sent);await tick();
    return events.find(e=>e.name==="user");
  };
  assert.equal((await echoes(press.toUpperCase(),lower)).echo,"matched");
  assert.equal((await echoes(undefined,press)).echo,"absent");
  assert.equal((await echoes(pressTwo,press)).echo,"mismatch");
  assert.equal((await echoes("urn:uuid:"+press,press)).echo,"mismatch");
  assert.equal("echo" in await echoes(pressTwo),false,"a request without an id of its own has nothing to compare");
  // A reply followed from another device never carries an echo at this contract.
  const followed=[];
  const resumed=createChatTransport(async(method,path)=>path.endsWith("/active")?Response.json({turns:[{sessionId:"7",messageId:"10"}]}):new Response(chunks(['event: user\ndata: {"id":"10","text":"Other","submissionId":"'+press+'"}\n\n'])),e=>followed.push(e));
  await resumed.resume();await tick();
  assert.equal("echo" in followed.find(e=>e.name==="user"),false);
  // A Steer answered with a 409 for this press names the stored follow-up; one for another kind of message proves nothing.
  const refusedSteer=async body=>{
    const client=createChatTransport(async(method,path)=>path==="/conversation/sessions"?Response.json({id:"7"}):path.endsWith("/steer")?refused(409,body):liveTurn(),()=>{});
    await client.send("First");await tick();
    return client.steer("More",undefined,"41","41",pressTwo);
  };
  assert.deepEqual(await refusedSteer(received({submissionId:pressTwo,kind:"steer",messageId:"43",sourceTurnId:"41",stopping:true})),{submissionReceived:{submissionId:pressTwo,kind:"steer",sessionId:"7",messageId:"43",sourceTurnId:"41",inThisConversation:true}});
  assert.deepEqual(await refusedSteer(received({submissionId:pressTwo,kind:"steer",messageId:"43",sourceTurnId:"42"})),{submissionUnproven:true});
  assert.deepEqual(await refusedSteer(received({submissionId:pressTwo,kind:"turn",messageId:"43",sourceTurnId:"43"})),{submissionUnproven:true});
  assert.deepEqual(await refusedSteer({error:"x",code:"submission_conflict",submissionId:pressTwo}),{submissionConflict:{submissionId:pressTwo}});
  await assert.rejects(refusedSteer({error:"x",code:"turn_stopping",sessionId:"7"}),/being stopped/,"a refusal burns no id and stays an ordinary refusal");
});
test("a press whose answer was lost is found by its own id on the owner's reads: storage only, never a retarget, never a replay",async()=>{
  const dan=(over={})=>({id:"41",role:"dan",text:"Hi",sessionId:"7",submissionId:lower,submissionKind:"turn",sourceTurnId:"41",...over});
  const reads=(active,history)=>path=>path==="/conversation/turns/active"?Response.json({turns:active}):Response.json(typeof history==="function"?history(path):{messages:history,nextCursor:null});
  const lost="The server could not confirm the change. Refresh before retrying.";
  // The owner-scoped lookup is answered apart from the History reads (`lookups` records its paths; `run.calls` still lists only the reads and POSTs), and by default says the press is unknown.
  const unknownPress=()=>refused(404,{error:"submission_unknown"});
  const openSend=async(read,id=press,lookup=unknownPress)=>{
    const calls=[],lookups=[];
    const client=createChatTransport(async(method,path)=>{
      if(path.startsWith("/conversation/submissions/")){lookups.push(method+" "+path);return lookup(path);}
      calls.push(method+" "+path);
      if(path==="/conversation/sessions")return Response.json({id:"7"});
      if(method==="POST")throw new Error(lost);
      return read(path);
    },()=>{});
    await assert.rejects(client.send("Hi",3,undefined,undefined,undefined,undefined,id),/could not confirm the change/);
    calls.length=0;
    return {client,calls,lookups};
  };
  const openSteer=async(read,lookup=unknownPress)=>{
    const calls=[],lookups=[],control={};
    const client=createChatTransport(async(method,path)=>{
      if(path.startsWith("/conversation/submissions/")){lookups.push(method+" "+path);return lookup(path);}
      calls.push(method+" "+path);
      if(path==="/conversation/sessions")return Response.json({id:"7"});
      if(method==="POST"&&path.endsWith("/turns"))return liveTurn({},control);
      if(method==="POST")throw new Error(lost);
      return read(path);
    },()=>{});
    await client.send("First",undefined,undefined,undefined,undefined,undefined,press);await tick();
    await assert.rejects(client.steer("More",undefined,"41","41",pressTwo),/could not confirm the change/);
    control.stream.enqueue(encoder.encode('event: done\ndata: {"id":"44","text":"ok"}\n\n'));control.stream.close();await tick();
    calls.length=0;
    return {client,calls,lookups};
  };
  const proof={submissionId:lower,kind:"turn",sessionId:"7",messageId:"41",sourceTurnId:"41",inThisConversation:true};
  const GET=["GET /conversation/turns/active","GET /conversation/history?limit=50"];
  // A turn still running names the press that opened it, in either letter case, and the history is not read.
  let run=await openSend(reads([{sessionId:"7",messageId:"41",submissionId:press}],[]));
  assert.deepEqual(await run.client.find(press.toUpperCase()),{submissionReceived:proof});
  assert.deepEqual(run.calls,[GET[0]]);
  // After its reply finished, and after another device started a later reply with its own press, the stored message still names it.
  run=await openSend(reads([{sessionId:"7",messageId:"90",submissionId:pressTwo}],[dan({id:"90",submissionId:pressTwo,sourceTurnId:"90"}),dan({submissionId:press.toUpperCase()})]));
  assert.deepEqual(await run.client.find(lower),{submissionReceived:proof});
  assert.deepEqual(run.calls,GET,"two reads and not one POST: nothing is replayed");
  // It pages back for a bounded stretch only.
  const pages=[];
  run=await openSend(reads([],path=>{pages.push(path);return path.includes("before=30")?{messages:[dan()],nextCursor:null}:{messages:[],nextCursor:"30"};}));
  assert.deepEqual(await run.client.find(press),{submissionReceived:proof});
  assert.deepEqual(pages,["/conversation/history?limit=50","/conversation/history?limit=50&before=30"]);
  pages.length=0;
  run=await openSend(reads([],path=>{pages.push(path);return {messages:[],nextCursor:String(30-pages.length)};}));
  assert.equal(await run.client.find(press),null);
  assert.equal(pages.length,3,"older than the newest messages is not found and everything is kept");
  // A Steer is found only as a stored follow-up of the reply it steered, and a later root never takes its place.
  run=await openSteer(reads([{sessionId:"7",messageId:"90",submissionId:pressTwo}],[dan({id:"43",text:"More",submissionId:pressTwo.toUpperCase(),submissionKind:"steer",sourceTurnId:"41"})]));
  assert.deepEqual(await run.client.find(pressTwo),{submissionReceived:{submissionId:pressTwo,kind:"steer",sessionId:"7",messageId:"43",sourceTurnId:"41",inThisConversation:true}});
  assert.deepEqual(run.calls,GET,"a Steer's id on an active turn is not a proof; only the stored follow-up is");
  await assert.rejects(run.client.stop(),/Waiting for the server to acknowledge/,"a later root is never taken for the reply this press steered");
  assert.equal(run.calls.some(call=>call.startsWith("POST")),false,"no steer, no cancel and no send");
  run=await openSteer(reads([],[dan({id:"43",submissionId:pressTwo,submissionKind:"steer",sourceTurnId:"99"})]));
  assert.equal(await run.client.find(pressTwo),null,"a steer of a reply this app did not steer is not this press");
  // Nothing is proven by a message without this press's id, by another id, by another voice, or by a message that does not fit.
  const nothing=[
    [[],[dan({submissionId:undefined,submissionKind:undefined,sourceTurnId:undefined})]],
    [[],[dan({submissionId:pressTwo})]],
    [[],[dan({role:"jarvis"})]],
    [[],[dan({submissionKind:"steer",sourceTurnId:"99"})]],
    [[],[dan({submissionKind:"x"})]],
    [[],[dan({submissionKind:"voice"})]],
    [[],[dan({submissionKind:undefined})]],
    [[],[dan({sessionId:"8"})]],
    [[],[dan({sessionId:undefined})]],
    [[],[dan({sourceTurnId:"42"})]],
    [[],[dan({sourceTurnId:undefined})]],
    [[],[dan({id:"x1",sourceTurnId:"x1"})]],
    [[{sessionId:"8",messageId:"41",submissionId:press}],[]],
    [[{sessionId:"7",messageId:"x",submissionId:press}],[]],
    [[{sessionId:"7",messageId:"41",submissionId:"urn:uuid:"+press}],[]],
    [[{sessionId:"7",messageId:"41"}],[]],
    [[],[]],
  ];
  for(const [active,history] of nothing){
    run=await openSend(reads(active,history));
    assert.equal(await run.client.find(press),null,JSON.stringify([active,history]));
    assert.equal(run.calls.some(call=>call.startsWith("POST")),false);
  }
  // A kind this app never posted for that id is not proven either way round.
  run=await openSend(reads([],[dan({submissionKind:"steer",sourceTurnId:"41"})]));
  assert.equal(await run.client.find(press),null);
  // The owner-scoped lookup of that one press (contract ba8fd761e) is asked first, with what this app posted: its conversation, its kind and, for a Steer, the reply it steered. A 200 that
  // names exactly that press is proof that reaches past the bounded scan, so neither the active turns nor a History page are read, and nothing is ever posted.
  const stored=(over={})=>({submissionId:press.toUpperCase(),kind:"turn",channel:"chat",sessionId:"7",messageId:"41",sourceTurnId:"41",...over});
  const found=body=>()=>Response.json(body);
  const never=reads([],path=>{throw new Error("History was read: "+path);});
  run=await openSend(never,press,found(stored()));
  assert.deepEqual(await run.client.find(press),{submissionReceived:proof});
  assert.deepEqual(run.lookups,["GET /conversation/submissions/"+lower+"?sessionId=7&channel=chat&kind=turn"]);
  assert.deepEqual(run.calls,[],"no read beyond the lookup and no POST");
  // A stored answer located beside it is said to be saved there, never that it succeeded; that is all `answered` carries.
  run=await openSend(never,press,found(stored({answerMessageId:"42"})));
  assert.deepEqual(await run.client.find(press),{submissionReceived:{...proof,answered:true}});
  run=await openSteer(never,found(stored({submissionId:pressTwo,kind:"steer",messageId:"43",sourceTurnId:"41"})));
  assert.deepEqual(await run.client.find(pressTwo),{submissionReceived:{submissionId:pressTwo,kind:"steer",sessionId:"7",messageId:"43",sourceTurnId:"41",inThisConversation:true}});
  assert.deepEqual(run.lookups,["GET /conversation/submissions/"+pressTwo+"?sessionId=7&channel=chat&kind=steer&sourceTurnId=41"],"a Steer asks for the reply it steered, never a Send's form");
  assert.deepEqual(run.calls,[]);
  // Nothing that is not that exact answer changes what the scan finds or refuses: a 404 (an older backend too), a 409, a 503, another conversation, another reply, a Voice identity, a Send read as a Steer,
  // an extra field and an unreadable body all prove nothing and the bounded scan still runs. Where the scan finds the press, it is found; where not, nothing is refused, redirected or cleared.
  const unproven=[
    ()=>refused(404,{error:"submission_unknown"}),()=>refused(409,{error:"x",code:"submission_mismatch"}),()=>refused(503,{error:"x"}),
    found(stored({sessionId:"8"})),found(stored({kind:"voice",channel:"voice"})),found(stored({channel:"voice"})),
    found(stored({kind:"steer",messageId:"43",sourceTurnId:"41"})),found(stored({words:"x"})),()=>new Response("not json",{status:200}),
    ()=>{throw new Error("Jarvis could not reach the server.");},
  ];
  for(const lookup of unproven){
    run=await openSend(reads([],[dan()]),press,lookup);
    assert.deepEqual(await run.client.find(press),{submissionReceived:proof},"the scan still finds it");
    assert.deepEqual(run.calls,GET,"the lookup is followed by the two scan reads and no POST");
    run=await openSend(reads([],[]),press,lookup);
    assert.equal(await run.client.find(press),null,"absence proves nothing");
    assert.equal(run.calls.some(call=>call.startsWith("POST")),false);
  }
  run=await openSteer(reads([],[]),found(stored({submissionId:pressTwo,kind:"steer",messageId:"43",sourceTurnId:"99"})));
  assert.equal(await run.client.find(pressTwo),null,"another reply's follow-up is not this press");
  // A lookup that answers after the account changed (or the app restarted) is never applied, and nothing else is read or posted.
  let open;const late=new Promise(resolve=>{open=resolve;});
  run=await openSend(never,press,()=>late.then(()=>Response.json(stored())));
  const asking=run.client.find(press);
  await tick();run.client.reset();open();
  assert.equal(await asking,null);
  assert.deepEqual(run.calls,[]);
  // An id this app did not post, a malformed one, and a signed-out or switched account ask nothing.
  run=await openSend(reads([],[dan({submissionId:pressTwo})]));
  for(const other of [pressTwo,"x","",42,null,undefined,"urn:uuid:"+press])assert.equal(await run.client.find(other),null);
  assert.deepEqual(run.calls,[]);
  assert.deepEqual(run.lookups,[],"no lookup for a press this app did not post");
  run.client.reset();
  assert.equal(await run.client.find(press),null);
  assert.deepEqual(run.calls,[],"nothing posted before a restart or sign-out can be compared with after it");
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const switched=await openSend(path=>path==="/conversation/turns/active"?Response.json({turns:[]}):gate.then(()=>Response.json({messages:[dan()],nextCursor:null})));
  const reading=switched.client.find(press);
  await tick();switched.client.reset();release();
  assert.equal(await reading,null,"an answer that arrives after the account changed is never used");
  // A read that fails is an error for the caller to ignore, never a proof.
  const down=await openSend(()=>{throw new Error("Jarvis could not reach the server.");});
  await assert.rejects(down.client.find(press),/could not reach/);
});
test("one decoder reads a stored press for Chat and typed Voice alike; it matches a typed Voice press only by its own id, owner, conversation, kind and root, never by words or times",()=>{
  const row=(over={})=>Object.freeze({id:"60",role:"dan",text:"Same words",at:"2026-01-02T03:04:05.000Z",sessionId:"7",submissionId:lower,submissionKind:"voice",sourceTurnId:"60",...over});
  const held={id:press,sessionId:"7"};
  const matched={submissionId:lower,sessionId:"7",messageId:"60",sourceTurnId:"60"};
  // A press is decoded the same way whatever stored it; an id in capitals is lowercased and a missing or unfamiliar part settles nothing.
  assert.deepEqual(decodeStoredPress(row({submissionId:press,submissionKind:"turn"})),{state:"press",id:lower,kind:"turn",sessionId:"7",messageId:"60",sourceTurnId:"60"});
  assert.equal(decodeStoredPress(row()).kind,"voice");
  assert.equal(decodeStoredPress(row({submissionKind:"steer",sourceTurnId:"41"})).sourceTurnId,"41");
  assert.deepEqual(decodeStoredPress(row({submissionId:undefined,submissionKind:undefined,sourceTurnId:undefined})),{state:"absent"},"an older server or a message sent without an id");
  assert.deepEqual(decodeStoredPress(row({submissionKind:"dictation"})),{state:"unknown"},"a kind from a newer server is never read as a known one");
  for(const bad of [null,undefined,"x",[],row({submissionId:"urn:uuid:"+press}),row({submissionKind:undefined}),row({submissionKind:7}),row({sessionId:undefined}),row({id:"x"}),row({sourceTurnId:"0"}),row({sourceTurnId:undefined})])assert.deepEqual(decodeStoredPress(bad),{state:"invalid"},JSON.stringify(bad));
  assert.equal(submissionKinds.join(),"turn,steer,voice");
  // The channel a row names must be the one its kind is stored under (absent is an older server); a Voice press is `undispatched` only on the exact owner-written value, and never a Chat press.
  assert.equal(decodeStoredPress(row({channel:"voice"})).state,"press");
  assert.equal(decodeStoredPress(row({submissionKind:"turn",channel:"chat"})).state,"press");
  for(const contradicted of [row({channel:"chat"}),row({channel:"phone"}),row({submissionKind:"turn",channel:"voice"}),row({submissionKind:"steer",sourceTurnId:"41",channel:"voice"}),row({channel:7})])assert.deepEqual(decodeStoredPress(contradicted),{state:"invalid"},JSON.stringify(contradicted));
  assert.equal(decodeStoredPress(row({submissionDispatch:"undispatched"})).dispatch,"undispatched");
  for(const unknown of [undefined,"dispatched","dispatching","UNDISPATCHED",true,null])assert.equal("dispatch" in decodeStoredPress(row({submissionDispatch:unknown})),false,String(unknown));
  assert.equal("dispatch" in decodeStoredPress(row({submissionKind:"turn",submissionDispatch:"undispatched"})),false,"only a typed Voice press carries it");
  assert.equal(matchVoicePress(row({submissionDispatch:"undispatched"}),held).dispatch,"undispatched");
  assert.equal("dispatch" in matchVoicePress(row(),held),false,"storage alone says nothing about dispatch");
  assert.equal(sameSubmissionId(press.toUpperCase(),lower),true);
  assert.equal(sameSubmissionId(lower,pressTwo)||sameSubmissionId("x","x")||sameSubmissionId(undefined,undefined),false);
  // A lost receipt: the History lists the press once, in any letter case, and the match names where it is stored. Nothing else is returned or changed.
  assert.deepEqual(matchVoicePress(row({submissionId:press.toUpperCase()}),{id:lower,sessionId:"7"}),matched);
  assert.deepEqual(matchVoicePress(row(),held),matched);
  // A standalone typed press is its own source; one that joined a reply names that exact root, and an unknown root is not guessed.
  assert.deepEqual(matchVoicePress(row({id:"61",sourceTurnId:"41"}),{...held,root:"41"}),{...matched,messageId:"61",sourceTurnId:"41"});
  assert.equal(matchVoicePress(row({id:"61",sourceTurnId:"41"}),held),null,"a joined press whose root is not known is never settled");
  assert.equal(matchVoicePress(row(),{...held,root:"41"}),null,"another root");
  // Never another owner's message, never another conversation, never another kind, never another press, never a row without a press.
  const nothing=[
    row({role:"jarvis"}),row({role:undefined}),row({sessionId:"8"}),row({sessionId:undefined}),
    row({submissionKind:"turn"}),row({submissionKind:"steer"}),row({submissionKind:"dictation"}),row({submissionKind:undefined}),
    row({submissionId:pressTwo}),row({submissionId:undefined,submissionKind:undefined,sourceTurnId:undefined}),row({submissionId:"urn:uuid:"+press}),
    row({sourceTurnId:"61"}),row({sourceTurnId:undefined}),row({id:undefined}),
  ];
  for(const other of nothing)assert.equal(matchVoicePress(other,held),null,JSON.stringify(other));
  // Identical words from another device, with or without a press of its own, at the same minute, prove nothing.
  assert.equal(matchVoicePress(row({id:"62",submissionId:pressTwo,sourceTurnId:"62"}),held),null);
  assert.equal(matchVoicePress(row({id:"62",submissionId:undefined,submissionKind:undefined,sourceTurnId:undefined}),held),null);
  // A press this app never made carries no id and no conversation, so it can never be matched.
  for(const unmade of [undefined,{},{id:"x",sessionId:"7"},{id:press},{id:press,sessionId:"x"},{id:press.toUpperCase().slice(1),sessionId:"7"}])assert.equal(matchVoicePress(row(),unmade),null);
  assert.equal(matchVoicePress(null,held),null);
  // The rows a read returned are never changed by looking at them.
  const rows=[row({id:"59",submissionId:pressTwo,sourceTurnId:"59"}),row()];
  assert.equal(rows.filter(candidate=>matchVoicePress(candidate,held)).length,1);
});
test("typed Voice presses are kept one by one: identical words are two presses, each is settled alone by its own id under its owner and conversation, and neither time nor words settle anything",()=>{
  let n=0;
  const ids=[press,pressTwo,"0b5a74e4-0d8e-4a52-9a3c-5f0f2b9c1e11","6a2f41e0-8b0e-4f6f-bb7d-24a6c5b4d9aa"];
  const keeper=voiceKeeper(()=>ids[n++]??"ffffffff-0000-4000-8000-00000000000"+n);
  const A={owner:"dan",text:"Same words",edits:1,session:"7"};
  const row=(id,over={})=>({id:"60",role:"dan",text:"Same words",at:"2026-01-02T03:04:05.000Z",sessionId:"7",submissionId:id,submissionKind:"voice",sourceTurnId:"60",...over});
  // Each Send is a press with its own id; an untouched retry keeps it, everything else (identical words typed again, a new session, another owner, a lost connection) is new.
  const a=keeper.claim(A);
  assert.deepEqual(a,{id:press,retry:false});
  keeper.keep({id:press,text:A.text,owner:"dan",sessionId:"7",edits:1,box:4,chat:0});
  assert.deepEqual(keeper.claim(A),{id:press,retry:true},"an untouched retry keeps the id");
  assert.equal(keeper.claim({...A,edits:2}).id,pressTwo,"identical words typed again are another press");
  keeper.keep({id:pressTwo,text:A.text,owner:"dan",sessionId:"7",edits:2,box:6,chat:0});
  assert.deepEqual(keeper.claim({...A,edits:2}),{id:pressTwo,retry:true});
  assert.deepEqual(keeper.claim({...A,edits:1}),{id:press,retry:true},"each press keeps its own id while it is unresolved");
  const fresh=(over)=>keeper.claim({...A,...over});
  assert.equal(fresh({text:"Other words"}).retry,false);
  assert.equal(fresh({session:"8"}).retry,false,"another conversation");
  assert.equal(fresh({owner:"someone"}).retry,false,"another owner");
  assert.equal(fresh({session:undefined}).retry,false,"a call that has not confirmed its conversation");
  // The call ended: both are findable and provable but neither id is ever sent again.
  keeper.lose();
  assert.equal(keeper.count,2);
  assert.equal(keeper.claim(A).retry,false);
  assert.ok(keeper.find(press.toUpperCase(),"dan")&&keeper.find(lower,"dan"));
  assert.equal(keeper.find(press,"someone"),undefined,"never another owner's press");
  // Proof is storage only and per press: the first press's row settles the first press, not the identical second one, and again it settles once.
  assert.deepEqual(keeper.proven([row(lower)],"dan").map(p=>p.id),[press]);
  assert.deepEqual(keeper.proven([row(pressTwo.toUpperCase(),{id:"61",sourceTurnId:"61"}),row(lower)],"dan").map(p=>p.id),[press,pressTwo]);
  for(const [what,rows,owner] of [
    ["another device with identical words and no press",[row(undefined,{submissionKind:undefined,sourceTurnId:undefined})],"dan"],
    ["identical words from another device under its own id",[row("0b5a74e4-0d8e-4a52-9a3c-5f0f2b9c1e11")],"dan"],
    ["another owner",[row(lower)],"someone"],
    ["another conversation",[row(lower,{sessionId:"8"})],"dan"],
    ["a Chat press with this id",[row(lower,{submissionKind:"turn"})],"dan"],
    ["a kind from a newer server",[row(lower,{submissionKind:"dictation"})],"dan"],
    ["a joined press whose root is not known",[row(lower,{sourceTurnId:"41"})],"dan"],
    ["a failed read",[],"dan"],
  ])assert.deepEqual(keeper.proven(rows,owner),[],what);
  // A late receipt for the first press settles the first press only: the second stays, so does its notice and its words; the box is the second press's.
  const first=keeper.find(lower,"dan");
  keeper.drop(lower.toUpperCase());
  assert.deepEqual(keeper.all.map(p=>p.id),[pressTwo]);
  assert.equal(keeper.owns(first,{edits:1,box:4,chat:0}),true,"the box is still as the first press left it");
  assert.equal(keeper.owns(first,{edits:2,box:6,chat:0}),false,"words typed again stay");
  assert.equal(keeper.owns(first,{edits:1,box:5,chat:0}),false,"another device's newer draft stays");
  assert.equal(keeper.owns(first,{edits:1,box:4,chat:1}),false,"a Chat message sent since leaves the box alone");
  // Presses stay until their own outcome or the owner changes: no count forgets the oldest, and the order is the order they were sent in.
  keeper.keep({id:ids[2],text:"x",owner:"dan",sessionId:"7",edits:3,box:8,chat:0});
  keeper.keep({id:ids[3],text:"y",owner:"dan",sessionId:"7",edits:4,box:9,chat:0});
  const more=["1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed","2b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed","3b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"];
  for(const [i,id] of more.entries())keeper.keep({id,text:"z"+i,owner:"dan",sessionId:"7",edits:5+i,box:10+i,chat:0});
  assert.deepEqual(keeper.all.map(p=>p.id),[pressTwo,ids[2],ids[3],...more],"six outstanding, none evicted");
  keeper.keep({id:pressTwo.toUpperCase(),text:"x",owner:"dan",sessionId:"7",edits:2,box:6,chat:0});
  assert.equal(keeper.count,6,"a press kept again is replaced where it was, not doubled and not moved");
  assert.equal(keeper.all[0].id,pressTwo.toUpperCase());
  keeper.clear();
  assert.equal(keeper.count,0);
});
test("a typed Voice press keeps its identity, owner, words and conversation when the call ends or another call begins: it is never sent into the new call, only looked up, and only an explicit row says it was never handed to the model",()=>{
  let n=0;
  const ids=[press,pressTwo,"0b5a74e4-0d8e-4a52-9a3c-5f0f2b9c1e11"];
  const keeper=voiceKeeper(()=>ids[n++]);
  const row=(id,over={})=>({id:"60",role:"dan",text:"Words",at:"2026-01-02T03:04:05.000Z",sessionId:"7",submissionId:id,submissionKind:"voice",sourceTurnId:"60",...over});
  const A={owner:"dan",text:"Words",edits:1,session:"7"};
  assert.equal(keeper.claim(A).id,press);
  keeper.keep({id:press,text:A.text,owner:"dan",sessionId:"7",edits:1,box:1,chat:0});
  // The call ends and a replacement call (another conversation, or the same words in this one) begins: the press is lost for sending, and nothing claims its id again.
  keeper.lose();
  const replacement=keeper.claim({...A,session:"8"});
  assert.deepEqual(replacement,{id:pressTwo,retry:false},"another conversation gets a new press");
  keeper.keep({id:pressTwo,text:A.text,owner:"dan",sessionId:"8",edits:1,box:1,chat:0});
  assert.deepEqual(keeper.claim({...A,session:"7"}),{id:ids[2],retry:false},"the same words in the old conversation are a new press, never the lost one");
  assert.deepEqual(keeper.claim({...A,session:"8"}),{id:pressTwo,retry:true},"only the live call's own untouched press is retried");
  const first=keeper.find(press,"dan");
  assert.deepEqual({id:first.id,owner:first.owner,text:first.text,sessionId:first.sessionId,lost:first.lost},{id:press,owner:"dan",text:"Words",sessionId:"7",lost:true},"identity and context survive the call change");
  // Looking up reads the owner's History in the press's own conversation, never the replacement's.
  assert.deepEqual(keeper.proven([row(lower,{sessionId:"8"})],"dan").map(p=>p.id),[],"the replacement call's conversation proves nothing for the old press");
  assert.deepEqual(keeper.proven([row(lower)],"dan").map(p=>[p.id,p.sessionId,p.dispatch]),[[press,"7",undefined]],"storage alone: stored, outcome unknown");
  // Only an explicit, owner-written undispatched mark on a typed Voice row for this exact press says it was never handed off; absent or any other value means unknown.
  for(const dispatch of [undefined,"dispatched","unknown","UNDISPATCHED",true,1,null])assert.equal(keeper.proven([row(lower,{submissionDispatch:dispatch})],"dan")[0].dispatch,undefined,String(dispatch));
  assert.equal(keeper.proven([row(lower,{submissionDispatch:"undispatched"})],"dan")[0].dispatch,"undispatched");
  assert.equal(keeper.proven([row(lower,{submissionDispatch:"undispatched"}),row(lower,{id:"61",sourceTurnId:"61",submissionDispatch:undefined})],"dan")[0].dispatch,undefined,"one row that does not say it keeps it unknown");
  assert.deepEqual(keeper.proven([row(pressTwo,{sessionId:"8",submissionDispatch:"undispatched",channel:"chat"})],"dan"),[],"a channel that is not the typed Voice channel is not this press");
});
test("the owner-scoped lookup of one press asks only with what is known and believes only a 200 that names that press; every other answer is unknown, so nothing is resent, redirected or cleared because of it",async()=>{
  const body=(over={})=>({submissionId:lower,kind:"voice",channel:"voice",sessionId:"7",messageId:"60",sourceTurnId:"60",...over});
  const voice=voiceExpectation({sessionId:"7"});
  const stored=(over={})=>({state:"stored",submissionId:lower,kind:"voice",channel:"voice",sessionId:"7",messageId:"60",sourceTurnId:"60",root:true,outcome:"stored_unknown",...over});
  // The question carries the original Voice conversation (never a Chat), the channel, the kind and a root only when known; Chat carries its own kind and, for a Steer, the reply it steered.
  assert.deepEqual(voice,{channel:"voice",kind:"voice",sessionId:"7"});
  assert.equal(lookupPath(press,voice),"/conversation/submissions/"+lower+"?sessionId=7&channel=voice&kind=voice");
  assert.equal(lookupPath(press,voiceExpectation({sessionId:"7",root:"41"})),"/conversation/submissions/"+lower+"?sessionId=7&channel=voice&kind=voice&sourceTurnId=41");
  assert.deepEqual(chatExpectation({kind:"turn",sessionId:"7"}),{channel:"chat",kind:"turn",sessionId:"7"});
  assert.deepEqual(chatExpectation({kind:"steer",sessionId:"7",target:"41"}),{channel:"chat",kind:"steer",sessionId:"7",sourceTurnId:"41"});
  assert.deepEqual(chatExpectation({kind:"turn",target:"41"}),{channel:"chat",kind:"turn"},"a conversation that is not known is left out, a Send is its own source");
  for(const unmade of [undefined,{},{sessionId:"x"},{sessionId:"7",root:"0"}])assert.equal(voiceExpectation(unmade),null,"a Voice press without a confirmed conversation is never asked about");
  assert.equal(chatExpectation({kind:"voice"}),null);
  for(const bad of [["x",voice],[press,{channel:"chat",kind:"voice"}],[press,{kind:"dictation"}],[press,{sessionId:"x"}],[press,{extra:"1"}],[press,null]])assert.equal(lookupPath(...bad),null,JSON.stringify(bad));
  // A 200 that fits the contract and names this press, conversation, channel, kind and source: stored. Storage only: an answer is located, never claimed done, and only the explicit mark says undispatched.
  assert.deepEqual(decodeLookup({status:200,body:body()},press.toUpperCase(),voice),stored(),"any letter case, lowercased");
  assert.deepEqual(decodeLookup({status:200,body:body({answerMessageId:"61"})},press,voice),stored({outcome:"answer_located",answerMessageId:"61"}));
  assert.deepEqual(decodeLookup({status:200,body:body({dispatch:"undispatched"})},press,voice),stored({outcome:"undispatched",dispatch:"undispatched"}));
  assert.equal(decodeLookup({status:200,body:body({dispatch:"undispatched"})},press,chatExpectation({kind:"turn"})).state,"unknown","a Chat question is not answered by a Voice press");
  // A correction joins a different root and has no answer of its own; a root Voice press names itself; one whose root is not known is never taken as a correction.
  const root=voiceExpectation({sessionId:"7",root:"41"});
  assert.deepEqual(decodeLookup({status:200,body:body({messageId:"61",sourceTurnId:"41"})},press,root),stored({messageId:"61",sourceTurnId:"41",root:false}));
  assert.equal(decodeLookup({status:200,body:body({messageId:"61",sourceTurnId:"41",answerMessageId:"62"})},press,root).why,"unreadable");
  assert.equal(decodeLookup({status:200,body:body({messageId:"61",sourceTurnId:"41"})},press,voice).why,"unreadable");
  assert.equal(decodeLookup({status:200,body:body()},press,root).why,"unreadable","another root");
  // A Chat Send is its own source and a Steer joins the reply it steered; a dispatch mark is meaningful on Voice only.
  const send=chatExpectation({kind:"turn",sessionId:"7"}),steer=chatExpectation({kind:"steer",sessionId:"7",target:"41"});
  const turn={kind:"turn",channel:"chat"},steered={kind:"steer",channel:"chat",messageId:"62",sourceTurnId:"41"};
  assert.equal(decodeLookup({status:200,body:body(turn)},press,send).state,"stored");
  assert.equal("dispatch" in decodeLookup({status:200,body:body({...turn,dispatch:"undispatched"})},press,send),false);
  assert.equal(decodeLookup({status:200,body:body(steered)},press,steer).state,"stored");
  assert.equal(decodeLookup({status:200,body:body({...turn,messageId:"62",sourceTurnId:"41"})},press,send).why,"unreadable","a Send names itself");
  assert.equal(decodeLookup({status:200,body:body({...steered,messageId:"41"})},press,steer).why,"unreadable","a Steer joins another message");
  assert.equal(decodeLookup({status:200,body:body(steered)},press,send).why,"unreadable","a Steer is never read as a Send");
  // Everything else proves nothing about whether the press reached the server, an older backend (404) included.
  for(const [status,why] of [[404,"not_found"],[409,"conflict"],[503,"unavailable"],[500,"unavailable"],[429,"unavailable"],[401,"unavailable"],[204,"unavailable"],[undefined,"unavailable"]])assert.deepEqual(decodeLookup({status,body:body()},press,voice),{state:"unknown",why},String(status));
  for(const [what,wrong] of [
    ["no body",undefined],["an array",[]],["text","stored"],["an extra field",body({words:"x"})],["a missing field",body({sourceTurnId:undefined})],["another press",body({submissionId:pressTwo})],
    ["a bad press id",body({submissionId:"urn:uuid:"+press})],["another conversation",body({sessionId:"8"})],["another channel",body({channel:"chat"})],["another kind",body({kind:"turn"})],
    ["a kind from a newer server",body({kind:"dictation"})],["a bad id",body({messageId:"x"})],["an answer that is the press itself",body({answerMessageId:"60"})],["a bad answer id",body({answerMessageId:"0"})],
    ["a dispatch value that is not the mark",body({dispatch:"dispatched"})],["undispatched with an answer",body({dispatch:"undispatched",answerMessageId:"61"})],
  ])assert.deepEqual(decodeLookup({status:200,body:wrong},press,voice),{state:"unknown",why:"unreadable"},what);
  assert.equal(decodeLookup({status:200,body:body()},press,{extra:"x"}).why,"invalid_request");
  // The authenticated read: one GET with the question, answered for the account that asked. A thrown read, an unreadable body and an answer after the account changed are never applied.
  const asked=[];
  const read=(status,payload)=>async path=>{asked.push(path);return new Response(typeof payload==="string"?payload:JSON.stringify(payload),{status});};
  assert.deepEqual(await lookupSubmission({read:read(200,body({answerMessageId:"61"})),epoch:()=>"dan"},press,voice),stored({outcome:"answer_located",answerMessageId:"61"}));
  assert.deepEqual(asked,[lookupPath(press,voice)]);
  assert.deepEqual(await lookupSubmission({read:read(404,{error:"x",code:"submission_unknown",submissionId:lower}),epoch:()=>"dan"},press,voice),{state:"unknown",why:"not_found"});
  assert.equal((await lookupSubmission({read:read(200,"not json"),epoch:()=>"dan"},press,voice)).why,"unreadable");
  assert.equal((await lookupSubmission({read:read(200,"x".repeat(9000)),epoch:()=>"dan"},press,voice)).why,"unreadable");
  assert.equal((await lookupSubmission({read:async()=>{throw new Error("Jarvis could not reach the server.");},epoch:()=>"dan"},press,voice)).why,"transport");
  let account="dan";
  assert.equal((await lookupSubmission({read:async()=>{account="someone";return new Response(JSON.stringify(body()),{status:200});},epoch:()=>account},press,voice)).why,"stale","a late answer to another account");
  asked.length=0;
  for(const [epoch,expect,id] of [[()=>null,voice,press],[()=>undefined,voice,press],[()=>"dan",{sessionId:"x"},press],[()=>"dan",voice,"x"]])assert.equal((await lookupSubmission({read:read(200,body()),epoch},id,expect)).state,"unknown");
  assert.deepEqual(asked,[],"nothing is asked without an account or a valid question");
});
test("four unresolved typed Voice presses are all kept and the oldest is proven alone after leaving Voice, in its original conversation, by its own id and never replayed",()=>{
  const ids=[press,pressTwo,"0b5a74e4-0d8e-4a52-9a3c-5f0f2b9c1e11","6a2f41e0-8b0e-4f6f-bb7d-24a6c5b4d9aa"];
  const keeper=voiceKeeper(()=>"unused");
  ids.forEach((id,i)=>keeper.keep({id,text:"Same words",owner:"dan",sessionId:"7",edits:i+1,box:i+2,chat:0}));
  keeper.keep({id:"1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",text:"No conversation",owner:"dan",edits:9,box:9,chat:0});
  keeper.keep({id:"2b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",text:"Another account",owner:"someone",sessionId:"7",edits:1,box:1,chat:0});
  // Leaving Voice: the call is gone, so no id is sent again (a retry of identical words is a new press). Each press with a known conversation is asked about in that Voice conversation, oldest first.
  keeper.lose();
  for(const [i,id] of ids.entries())assert.equal(keeper.claim({owner:"dan",text:"Same words",edits:i+1,session:"7"}).retry,false,"never replayed across calls: "+id);
  const asking=keeper.askable("dan");
  assert.deepEqual(asking.map(item=>item.id),ids,"four asked, oldest first; no conversation and another account are not");
  assert.deepEqual(asking.map(item=>item.expect),ids.map(()=>({channel:"voice",kind:"voice",sessionId:"7"})));
  const body=(id,over={})=>({submissionId:id,kind:"voice",channel:"voice",sessionId:"7",messageId:"60",sourceTurnId:"60",...over});
  const answered=(id,over)=>decodeLookup({status:200,body:body(id,over)},id,voiceExpectation({sessionId:"7"}));
  // Only the oldest is stored: it alone is settled; the other three, a 404 included, stay exactly as they are.
  assert.equal(keeper.proved(answered(ids[0],{}),ids[0],"dan").id,ids[0]);
  for(const id of ids.slice(1))assert.equal(keeper.proved({state:"unknown",why:"not_found"},id,"dan"),null,"a 404 settles nothing");
  assert.equal(keeper.proved(answered(ids[0],{}),ids[1],"dan"),null,"another press's answer settles nothing");
  assert.equal(keeper.proved(answered(ids[0].toUpperCase(),{dispatch:"undispatched"}),ids[0].toUpperCase(),"dan").dispatch,"undispatched","an explicit mark, in either letter case");
  assert.equal("dispatch" in keeper.proved(answered(ids[0],{answerMessageId:"61"}),ids[0],"dan"),false,"a located answer is stored, outcome unknown: never undispatched");
  // The answer must be for the same account and the press's own conversation, kind and source, whatever the transport believed.
  assert.equal(keeper.proved(answered(ids[0],{}),ids[0],"someone"),null);
  const chat={...answered(ids[0],{}),sessionId:"9"};
  assert.equal(keeper.proved(chat,ids[0],"dan"),null,"the Chat that took over after the call is never the press's conversation");
  for(const other of [{kind:"turn"},{channel:"chat"},{root:false,sourceTurnId:"41"}])assert.equal(keeper.proved({...answered(ids[0],{}),...other},ids[0],"dan"),null,JSON.stringify(other));
  assert.equal(keeper.proved(undefined,ids[0],"dan"),null);
  assert.equal(keeper.proved(answered(ids[0],{}),"x","dan"),null);
  // Settling the oldest leaves the other three outstanding, untouched and still askable.
  keeper.drop(ids[0]);
  assert.deepEqual(keeper.askable("dan").map(item=>item.id),ids.slice(1));
  assert.deepEqual(keeper.all.filter(p=>p.owner==="dan"&&p.sessionId==="7").map(p=>p.lost),[true,true,true]);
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
