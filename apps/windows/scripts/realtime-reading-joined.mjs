// The Electron side of the joined check (see `passage-joined.vitest.mts`). The real Windows feed and panel, with real offscreen
// Chromium pages and their real scroll motion, talk over real loopback HTTP to the real backend channel, receipt route,
// hand-off and draft routes. A fixture helper stands in for the helper program and a wheel; nothing is shown, focused,
// typed into, heard or sent to a live service.
import assert from "node:assert/strict";

export async function joinedBackend(d){
  const {base,panel,workspaceFeed,make,openShared,pages,js,wc,top,call,owner,until,wait,uuid,lineHeight}=d;
  const get=async path=>(await fetch(base+"/ctl/"+path)).json();
  // Seconds since the process started, for the first steps only: they show whether a slow run was slow before the first control call.
  let marks=0;
  const mark=what=>{if(marks++<8)console.error("[joined] +"+process.uptime().toFixed(0)+"s "+what);};
  const ctl=async(path,body)=>{
    const stall=setTimeout(()=>console.error("[joined] control still waiting: "+path+" "+JSON.stringify(body??{}).slice(0,120)),20000);
    try{
      mark("control "+path+" sent");
      const response=await fetch(base+"/ctl/"+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body??{})});
      assert.equal(response.status,200,"control "+path+" answered "+response.status+" "+(await response.clone().text()).slice(0,300));
      return await response.json();
    }finally{clearTimeout(stall);}
  };
  const info=await get("fixture");
  const ownerId=info.owner;

  // The real feed, with one real HTTP line to the real server. A receipt can be held on its way; a held one either honours the
  // cancel that arrives meanwhile or, to stand for a late answer from an app that ignores it, goes out anyway.
  const posted=[],ready=[];
  let gate=null;
  const request=async(method,path,body,headers,allow=[],raw=false,signal)=>{
    signal?.throwIfAborted();
    let ignore=false;
    if(gate?.match(path,body)){
      const held=gate;held.hit=true;ignore=held.ignoreAbort;
      await held.promise;
      if(!ignore)signal?.throwIfAborted();
    }
    const response=await fetch(base+path,{method,signal:ignore?undefined:signal,
      headers:{authorization:ownerId,...(body===undefined?{}:{"content-type":"application/json"}),...headers},
      body:body===undefined?undefined:JSON.stringify(body)});
    if(path!=="/now/events")posted.push({path,body,status:response.status});
    if(raw)return response;
    if(response.status>=400&&!allow.includes(response.status))throw Error("HTTP "+response.status);
    return response;
  };
  const feed=workspaceFeed(request,e=>{if(e.type==="ready")ready.push(e);},panel.runDecision,panel.sharedContext,undefined,panel.resolvePassage);
  feed.start(uuid());
  await until(()=>ready.length,"the workspace is ready");
  mark("the workspace is ready");

  const grant=id=>panel.sharedContext(id).windowsTab.grant;
  const reads=id=>pages.get(id).evaluations.filter(s=>s.includes('(...["verify",')).length;
  const passage=info.passage;
  const opened=[];
  const shared=async path=>{const id=await make(path);opened.push(id);await openShared(id);return id;};
  // The panel allows 16 tabs, so finished pages are closed between the groups.
  const sweep=async()=>{for(const id of opened.splice(0).filter(t=>t!==calendar)){await call(owner,id,"close");}};
  const prepare=id=>js(id,`(()=>{const p=document.getElementById("line-120")||document.getElementById("P120");p.id=${JSON.stringify(info.anchorId)};p.textContent=${JSON.stringify(passage)};scrollTo(0,${119*lineHeight+30});})()`);
  // One page reading toward P120, whose stop the owner can later name.
  const reading=async id=>{
    const g=grant(id);
    await ctl("inspect",{tabId:id,grant:g,url:pages.get(id).url});
    const start=await ctl("act",{tabId:id,grant:g,mode:"continuous"});
    assert.equal(start.result?.scrollState,"running","the page is reading: "+JSON.stringify(start));
    return {id,grant:g,startId:start.id};
  };
  const stopAt=async(r,min=120*lineHeight+4)=>{
    await until(async()=>(await top(r.id))>=min,"the page reaches P120",9000);
    const stop=await ctl("act",{tabId:r.id,grant:r.grant,mode:"stop"});
    assert.equal(stop.result?.scrollState,"stopped","the stop landed: "+JSON.stringify(stop));
    r.stopId=stop.id;
    return r;
  };
  const stoppedOn=async path=>{const id=await shared(path);await prepare(id);return stopAt(await reading(id));};
  const latest=async r=>(await ctl("latest",{tabId:r.id,grant:r.grant})).stop;

  const passageFrames=async()=>(await get("frames")).filter(f=>f.kind==="passage");
  const hitsOf=async id=>(await get("hits")).filter(h=>h.path==="/now/windows/browser/"+id+"/receipt");
  const draftNow=()=>get("draft");
  const resetDraft=text=>ctl("draft/reset",{text:text??baseDraft});
  const baseDraft=`To: ${info.organizer}\n\nCould you confirm the agenda before Friday?`;
  const phoneTypes=text=>ctl("edit",{text});
  const windowsTypes=async text=>{
    const read=await (await fetch(base+"/conversation/draft",{headers:{authorization:ownerId}})).json();
    const response=await fetch(base+"/conversation/draft",{method:"PUT",headers:{authorization:ownerId,"content-type":"application/json"},body:JSON.stringify({expectedRevision:read.revision,text:read.text+text})});
    assert.equal(response.status,200,"the composer's edit was saved");
  };
  const ask=async(r,arm)=>{
    if(arm)await ctl("arm",arm);
    const {ticket}=await ctl("handoff/start",{stopId:r.stopId});
    return {finish:()=>ctl("handoff/await",{ticket})};
  };
  const handOff=async(r,arm)=>(await ask(r,arm)).finish();
  const holdRead=id=>{let release;pages.get(id).holdVerify=new Promise(r=>{release=r;});pages.get(id).verifyRan=false;return ()=>{pages.get(id).holdVerify=null;release();};};
  const unavailable={status:"unavailable",offerReshare:true};

  // Another page keeps reading throughout; none of this may touch it.
  const calendar=await shared("/calendar"),unrelated=await reading(calendar);
  const stillReading=async what=>{await sweep();const a=await top(calendar);await wait(400);assert((await top(calendar))-a>5,"the unrelated page still reads: "+what);};
  await stillReading("at the start");

  // 1. The owner stopped on P120. Before the hand-off a stop reads and copies nothing. Both devices edit the one draft, and
  //    the passage is added at the end: exact text, once, with the recipient and both edits kept.
  await resetDraft();
  const a=await stoppedOn("/doc");
  const known=await latest(a);
  assert.equal(known.stopId,a.stopId,"the server names the stop by the stop command's id");
  assert.equal(known.reference.motionId,a.startId,"and its motion by the start command's id");
  assert.equal(known.reference.anchor.id,info.anchorId);
  assert.equal(known.reference.digest,info.digest);
  assert.equal(known.grant,a.grant);
  assert.equal(reads(a.id),0,"a stop reads nothing");
  await phoneTypes(" Thanks!");
  await windowsTypes(" I can join at ten.");
  const typed=`${baseDraft} Thanks! I can join at ten.`;
  assert.equal((await draftNow()).text,typed);
  assert.deepEqual(await handOff(a),{status:"delivered",from:"windows"});
  const delivered=await draftNow();
  assert.equal(delivered.text,`${typed}\n\n${passage}`,"the exact passage follows both edits, and the recipient line is as it was");
  assert(delivered.text.startsWith(`To: ${info.organizer}\n`));
  assert.equal(delivered.appends,1);
  const asked=(await passageFrames()).at(-1);
  assert.equal(asked.tabId,a.id);
  assert.equal(asked.reference.stopId,a.stopId,"the request's stopId is the stop frame's id");
  assert.equal(asked.reference.motionId,a.startId,"and its motionId is the start frame's id");
  const answer=await hitsOf(asked.id);
  assert.equal(answer.length,1,"one receipt");
  assert.equal(answer[0].status,204);
  assert.deepEqual(Object.keys(answer[0].body).sort(),["result","sessionId","success","tabId"]);
  assert.equal(answer[0].body.success,true);
  assert.deepEqual(answer[0].body.result,{status:"resolved",text:passage},"the text and its digest arrive in the one receipt");
  assert.equal(reads(a.id),1,"one read of the page");
  // A page read for Chat (inspect) carries the page by design; the commands that act and the end of a scroll must not carry the text.
  const kinds=new Map((await get("frames")).map(f=>[f.id,f.kind]));
  const leaked=posted.filter(p=>{
    const id=/\/now\/windows\/browser\/([^/]+)\/receipt$/.exec(p.path)?.[1];
    return p.path!=="/now/windows/browser/"+asked.id+"/receipt"&&kinds.get(id)!=="inspect"&&JSON.stringify(p.body).includes(passage);
  });
  assert.equal(leaked.length,0,"the text left Windows only in that receipt: "+JSON.stringify(leaked.map(p=>p.path)));
  assert.deepEqual(await handOff(a),{status:"delivered",from:"windows"});
  assert.deepEqual(await draftNow(),delivered,"asking again adds nothing twice");
  await stillReading("after a delivery");

  // 2. The text changed, or the page was loaded again: unavailable, with no reason and no text, and the draft is as it was.
  await resetDraft();await phoneTypes(" Thanks!");
  const changed=await stoppedOn("/doc");
  await js(changed.id,"document.getElementById('P120').textContent='Agenda item 120: approve the Q3 budget.'");
  const typedBefore=await draftNow();
  assert.deepEqual(await handOff(changed),unavailable);
  const changedFrame=(await passageFrames()).at(-1);
  assert.deepEqual((await hitsOf(changedFrame.id)).map(h=>h.body.result),[{status:"unavailable"}],"no reason and no text");
  assert.deepEqual(await draftNow(),typedBefore,"a changed passage leaves the draft alone");
  assert(!JSON.stringify(await get("hits")).includes("Q3 budget"),"the changed text never reached the server");
  const reloaded=await stoppedOn("/doc");
  const loaded=new Promise(r=>wc(reloaded.id).once("did-finish-load",r));
  wc(reloaded.id).reload();await loaded;
  await prepare(reloaded.id);
  assert.deepEqual(await handOff(reloaded),unavailable,"the same text on a new load is not the passage that was stopped on");
  assert.deepEqual((await hitsOf((await passageFrames()).at(-1).id)).map(h=>h.body.result),[{status:"unavailable"}]);
  assert.deepEqual(await draftNow(),typedBefore);
  await stillReading("after changes and a reload");

  // 3. Revocation, before, during and after the read.
  // 3a. The server ended the share first: no request leaves it, nothing is read.
  const early=await stoppedOn("/doc");
  await ctl("revoke",{grant:early.grant});
  const framesBefore=(await passageFrames()).length;
  assert.deepEqual(await handOff(early),unavailable);
  assert.equal((await passageFrames()).length,framesBefore,"no request was sent for a revoked share");
  assert.equal(reads(early.id),0);
  // 3b. The owner ended the share on Windows first: the request goes out, the app says unavailable and reads nothing.
  const ended=await stoppedOn("/doc");
  await call(owner,ended.id,"share",false);
  assert.deepEqual(await handOff(ended),unavailable);
  assert.deepEqual((await hitsOf((await passageFrames()).at(-1).id)).map(h=>h.body.result),[{status:"unavailable"}]);
  assert.equal(reads(ended.id),0,"an ended share is not read");
  assert.deepEqual(await draftNow(),typedBefore);
  // 3c. During the read, while both devices edit: nothing is delivered or overwritten, and stopping another page never waits.
  await resetDraft();
  const during=await stoppedOn("/doc"),other=await shared("/calendar"),otherReading=await reading(other);
  const releaseDuring=holdRead(during.id);
  const duringAsk=await ask(during);
  await until(()=>pages.get(during.id).verifyRan,"the page answered the read");
  await phoneTypes(" Phone edit.");
  await windowsTypes(" Windows edit.");
  const startedStop=Date.now();
  assert.equal((await ctl("act",{tabId:other,grant:otherReading.grant,mode:"stop"})).result?.scrollState,"stopped");
  assert(Date.now()-startedStop<1500,"an immediate stop does not wait for the read");
  await ctl("revoke",{grant:during.grant});
  releaseDuring();
  assert.deepEqual(await duringAsk.finish(),unavailable);
  const duringFrame=(await passageFrames()).at(-1);
  await wait(400);
  assert.equal((await hitsOf(duringFrame.id)).length,0,"the app sends no answer to a request that was cancelled");
  assert((await get("frames")).some(f=>f.kind==="cancel"&&f.id===duringFrame.id),"the server cancelled it");
  const duringDraft=await draftNow();
  assert.equal(duringDraft.text,`${baseDraft} Phone edit. Windows edit.`,"both edits are kept and nothing was added");
  assert.equal(duringDraft.appends,0);
  assert(!JSON.stringify(posted).includes("Phone edit"),"the app never sent the draft");
  // 3c'. During the read, the owner ends the share on Windows: the app answers unavailable and the text is dropped.
  await resetDraft();
  const duringWin=await stoppedOn("/doc");
  const releaseWin=holdRead(duringWin.id);
  const winAsk=await ask(duringWin);
  await until(()=>pages.get(duringWin.id).verifyRan,"the page answered the read");
  await call(owner,duringWin.id,"share",false);
  releaseWin();
  assert.deepEqual(await winAsk.finish(),unavailable);
  assert.deepEqual((await hitsOf((await passageFrames()).at(-1).id)).map(h=>h.body.result),[{status:"unavailable"}]);
  assert.equal((await draftNow()).text,baseDraft);
  await stillReading("after revocations during a read");
  // 3d. After the read, immediately before the transfer: the server's authority ends first, then the draft is not written.
  const before=await stoppedOn("/doc");
  assert.deepEqual(await handOff(before,{beforeDeliver:[{type:"revoke",grant:before.grant}]}),unavailable);
  assert.deepEqual(await draftNow(),{...(await draftNow()),text:baseDraft,appends:0},"revoked before the transfer: nothing written");
  // ... or while the draft is being written: a conflicting edit forces a retry, and the next check finds the share ended.
  await resetDraft();
  const retry=await stoppedOn("/doc");
  assert.deepEqual(await handOff(retry,{onPermit:[[{type:"edit",text:" Typed meanwhile."}],[{type:"revoke",grant:retry.grant}]]}),unavailable);
  const retried=await draftNow();
  assert.equal(retried.text,`${baseDraft} Typed meanwhile.`,"the edit made meanwhile is kept and the passage is not added");
  assert.equal(retried.appends,0);
  // 3e. After the transfer: what was handed over stays, and the share cannot be asked again.
  await resetDraft();
  const after=await stoppedOn("/doc");
  assert.deepEqual(await handOff(after,{afterWrite:[{type:"revoke",grant:after.grant}]}),{status:"delivered",from:"windows"});
  const afterDraft=await draftNow();
  assert.equal(afterDraft.text,`${baseDraft}\n\n${passage}`);
  const afterFrames=(await passageFrames()).length;
  assert.deepEqual(await handOff(after),unavailable,"a later ask is refused");
  assert.equal((await passageFrames()).length,afterFrames,"and sends nothing");
  assert.deepEqual(await draftNow(),afterDraft);
  // 3f. The share began again under a new grant: the old stop is not read.
  await resetDraft();
  const rotated=await stoppedOn("/doc");
  await call(owner,rotated.id,"share",false);
  const regrant=await call(owner,rotated.id,"share",true);
  assert.notEqual(grant(rotated.id),rotated.grant);
  assert.deepEqual(await handOff(rotated),unavailable);
  assert.equal(reads(rotated.id),0,"the old stop is not read under a new share");
  assert.equal((await draftNow()).text,baseDraft);
  void regrant;
  await stillReading("after rotation and transfers");

  // 4. An ended share stays ended after the server's own record of revoked grants has turned over, and sharing again
  //    cannot bring the old stop back; a new stop under the new share is its own.
  await resetDraft();
  const old=await stoppedOn("/doc");
  const session=(await get("session")).session;
  await ctl("revoke",{grant:old.grant});
  await ctl("churn",{count:300});
  await call(owner,old.id,"share",false);await call(owner,old.id,"share",true);
  const second=grant(old.id);
  assert.notEqual(second,old.grant);
  assert.equal((await latest({id:old.id,grant:second})),null,"the new share has no stop of its own yet");
  assert.equal((await ctl("isRevoked",{grant:old.grant})).revoked,true,"the old share is still ended");
  const sentBefore=(await passageFrames()).length;
  assert.deepEqual(await handOff(old),unavailable);
  assert.equal((await passageFrames()).length,sentBefore,"the old stop sends nothing");
  const replay=await fetch(base+"/now/windows/browser/"+old.stopId+"/receipt",{method:"POST",headers:{authorization:ownerId,"content-type":"application/json"},body:JSON.stringify({sessionId:session,tabId:old.id,success:true,result:{acted:true,action:"scroll",scrollState:"stopped",stoppedPassage:{motionId:known.reference.motionId,tabId:old.id,load:known.reference.load,anchor:known.reference.anchor,digest:known.reference.digest}}})});
  assert.equal(replay.status,409,"a replayed stop receipt revives nothing");
  assert.equal((await latest({id:old.id,grant:second})),null);
  await prepare(old.id);
  const renewed=await stopAt(await reading(old.id));
  assert.notEqual(renewed.grant,old.grant);
  assert.deepEqual(await handOff(renewed),{status:"delivered",from:"windows"});
  assert.equal((await draftNow()).text,`${baseDraft}\n\n${passage}`);
  assert.deepEqual(await handOff(old),unavailable,"the old stop is still ended");
  assert.equal((await ctl("isRevoked",{grant:old.grant})).revoked,true);

  // 5. The simulated clock. The answer is on its way when the request's time runs out on the server: the server gives up
  //    and says the app should stop. An app that honours that sends nothing. A late answer that still arrives is refused.
  const waitUntil=async(held,what)=>until(()=>held.hit,what);
  for(const ignoreAbort of [false,true]){
    await resetDraft();
    const slow=await stoppedOn("/doc");
    let release;gate={match:(path,body)=>/\/receipt$/.test(path)&&body?.result?.status==="resolved",ignoreAbort,hit:false,promise:new Promise(r=>{release=r;})};
    const held=gate;
    const slowAsk=await ask(slow);
    await waitUntil(held,"the answer is on its way");
    await ctl("advance",{ms:10001});
    assert.deepEqual(await slowAsk.finish(),unavailable,"the server gave up at the time limit");
    const slowFrame=(await passageFrames()).at(-1);
    gate=null;release();
    await wait(400);
    const late=await hitsOf(slowFrame.id);
    if(ignoreAbort){
      assert.deepEqual(late.map(h=>h.status),[409],"a late answer is refused");
    }else{
      assert.equal(late.length,0,"an app that honoured the cancel sends nothing");
    }
    assert.equal((await draftNow()).text,baseDraft,"a late answer never reaches the draft");
    assert.equal((await draftNow()).appends,0);
    await stillReading(ignoreAbort?"after a late answer":"after a cancelled answer");
  }

  // The unrelated page was never stopped by any of it; now it ends like any other.
  const last=await ctl("act",{tabId:calendar,grant:unrelated.grant,mode:"stop"});
  assert.equal(last.result?.scrollState,"stopped");
  const frozenAt=await top(calendar);await wait(300);
  assert.equal(await top(calendar),frozenAt);
  console.error("[joined] +"+process.uptime().toFixed(0)+"s the whole check body finished");
}
