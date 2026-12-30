import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {performance} from "node:perf_hooks";
import {mailboxStore} from "../electron/mailbox-blobs.mjs";
import {createFixture} from "../src/mail/fixture.ts";
import {createAdapter} from "../src/mail/adapter.ts";
import {createComposer} from "../src/mail/compose.ts";
import {createDurable} from "../src/mail/durable.ts";
import {bridgeBlobs} from "../src/mail/mailbox.ts";
import {createMailStore,visibleItems} from "../src/mail/mail-store.ts";
import {createMailCache} from "../src/mail/mail-cache.ts";
import {recoverable,needsRecovery,recoverNote,settleRecovery} from "../src/mail/recover.ts";

// Synthetic only: the fixture is the Mail service (with the Mail mirror, `/mail/sync/*`, on or off), safeStorage is a reversible fake, and every clock is injected.
const crypto={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from("sealed:"+s),decryptString:b=>{const t=b.toString();if(!t.startsWith("sealed:"))throw Error("not sealed");return t.slice(7);}};
const wait=()=>new Promise(r=>setImmediate(r));
// Every operation that reads mail content. The probe (`mailSyncState`) and the change feed are not content reads.
const READS=["mailThreads","mailDetail","mailSyncThreads","mailSyncDetail","mailSyncHome","mailAttachment","mailSyncAttachment"];

async function rig({sync=true,page=50}={}){
  const dir=await mkdtemp(join(tmpdir(),"mailbox-sync-"));
  const clock={t:Date.parse("2026-03-01T10:00:00Z")};
  const now=()=>clock.t;
  const state={session:{ownerKey:"owner-1",token:"t1"}};
  const accounts=new Map();
  const service=id=>{
    if(!accounts.has(id)){const fx=createFixture({account:id,now});fx.controls.sync=sync;accounts.set(id,fx);}
    return accounts.get(id);
  };
  const fx=service("acct-a");
  const calls=op=>fx.controls.calls.filter(c=>op?c.operation===op:true).length;
  const reads=()=>fx.controls.calls.filter(c=>READS.includes(c.operation)).length;
  // A new process: its own store handle and durable layer over the same files.
  const open=(options={})=>{
    const store=mailboxStore(dir,crypto,()=>state.session);
    const blobs=bridgeBlobs(async(op,i={})=>{
      switch(op){
        case"begin":return store.begin();
        case"read":return store.read(i.lease,i.account,i.name);
        case"write":return store.write(i.lease,i.account,i.name,i.data);
        case"remove":return store.remove(i.lease,i.account,i.name);
        case"list":return store.list(i.lease,i.account,i.prefix);
        case"purge":return store.purge(i.lease,i.account);
      }
    });
    const queue=[];
    const transport=id=>async(op,input)=>{
      if(options.gate&&(op==="mailThreads"||op==="mailSyncThreads"))await options.gate;
      await options.hold?.(op);
      const reply=options.answer?.(op,input)??await service(id??options.active??"acct-a").transport(op,input);
      await options.late?.(op);
      return reply;
    };
    return createDurable({blobs,base:id=>createAdapter(transport(id),()=>id),defer:run=>{queue.push(run);},now,pointers:options.pointers,tuning:{page,...options.tuning}});
  };
  const files=async()=>(await readdir(join(dir,"mailbox"),{recursive:true}).catch(()=>[])).filter(f=>f.endsWith(".bin"));
  return {dir,clock,state,fx,service,calls,reads,open,files,done:()=>rm(dir,{recursive:true,force:true})};
}

/** Runs the background steps until nothing is left to fetch (or the cap, which would mean a loop). */
async function settleSync(r,durable,id="acct-a",cap=200){
  await durable.adapterFor(null).status();
  for(let i=0;i<cap;i++){
    r.clock.t+=10_000;
    const out=await durable.step(id);
    if(!out.more)return i+1;
  }
  throw Error("the sync did not finish");
}
const bulk=(r,n,prefix="b")=>{for(let i=0;i<n;i++){r.clock.t+=60_000;r.fx.deliver(prefix+String(i).padStart(4,"0"),{subject:"Synthetic mail "+i,text:"body "+i});}};
const pct=(list,p)=>list[Math.min(list.length-1,Math.floor(list.length*p))];

test("durable: without the mirror a cold list reads the service once, a warm one and every open read only the local copy, in well under 100ms",async t=>{
  const r=await rig({sync:false});
  try{
    const durable=r.open();
    const mail=durable.adapterFor("acct-a");
    const cold=await mail.threads({folder:"inbox",limit:30});
    assert.ok(cold.items.length>=20);
    await mail.detail(cold.items[0].threadId);
    const before=r.calls();
    const times=[];
    for(let i=0;i<100;i++){
      const start=performance.now();
      const page=await mail.threads({folder:"inbox",limit:30});
      const open=await mail.detail(page.items[i%page.items.length].threadId);
      times.push(performance.now()-start);
      assert.ok(open.messages.length>0);
    }
    assert.equal(r.calls("mailThreads"),1);
    assert.ok(r.calls()-before<=25,"each conversation is read at most once");
    times.sort((a,b)=>a-b);
    t.diagnostic(`warm list+open: median ${pct(times,.5).toFixed(2)}ms, p95 ${pct(times,.95).toFixed(2)}ms, max ${times[99].toFixed(2)}ms`);
    assert.ok(pct(times,.95)<100);
  }finally{await r.done();}
});

test("durable: a backend without the mirror is asked once, never crawled, and the direct reads keep working",async()=>{
  const r=await rig({sync:false});
  try{
    const durable=r.open();
    await settleSync(r,durable);
    await settleSync(r,durable);
    assert.equal(r.calls("mailSyncState"),1,"the verdict is kept");
    assert.equal(r.calls("mailSyncThreads")+r.calls("mailSyncDetail")+r.calls("mailSyncChanges"),0);
    assert.ok(r.calls("mailThreads")<=2);
    assert.ok(r.calls("mailDetail")<=25,"only the newest conversations are read ahead");
    const box=await durable.peek("acct-a");
    assert.equal(box.meta.source,"gmail");
    const page=await durable.adapterFor("acct-a").threads({folder:"inbox",limit:30});
    assert.equal(page.complete,undefined,"nothing is claimed about the whole mailbox");
  }finally{await r.done();}
});

test("durable: 1000 synced rows are browsed, opened and searched 100 times with no further mail read, and a restart or offline changes nothing",async t=>{
  const r=await rig();
  try{
    bulk(r,1000);
    const durable=r.open();
    const steps=await settleSync(r,durable);
    assert.ok(r.calls("mailSyncThreads")>=Math.ceil(1025/50)&&r.calls("mailSyncThreads")<=steps+1);
    assert.equal(r.calls("mailDetail")+r.calls("mailThreads"),0,"the direct Gmail reads are never used for the crawl");
    const box=await durable.peek("acct-a");
    assert.equal(box.meta.source,"mirror");
    assert.equal(box.meta.backfill.done,true);
    assert.equal(box.meta.backfill.complete,true);
    assert.equal(box.size(),r.fx.state.threads.size);
    await durable.release();

    const again=r.open();
    await again.adapterFor(null).status();
    const mail=again.adapterFor("acct-a");
    const inInbox=[...r.fx.state.threads.values()].filter(x=>x.labelIds.has("INBOX")&&!x.labelIds.has("TRASH")&&!x.labelIds.has("SPAM")).length;
    const browse=async()=>{
      const times=[];
      let page=await mail.threads({folder:"inbox",limit:50});
      assert.equal(page.items.length,50);
      const head=page.items;
      for(let i=0;i<100;i++){
        const start=performance.now();
        const open=await mail.detail(head[i%50].threadId);
        times.push(performance.now()-start);
        assert.ok(open.messages.length>0);
      }
      let seen=page.items.length;
      while(page.nextCursor&&seen<2000){page=await mail.threads({folder:"inbox",limit:50,cursor:page.nextCursor});seen+=page.items.length;}
      assert.equal(seen,inInbox);
      return times.sort((a,b)=>a-b);
    };
    r.fx.controls.calls.length=0;
    const online=await browse();
    assert.equal(r.reads(),0,"100 opens and a full list walk read no mail from the service");

    r.fx.controls.offline=true;
    const offline=await browse();
    const found=await mail.threads({folder:"inbox",q:"Synthetic mail 777",limit:10});
    assert.ok(found.items.some(x=>x.subject==="Synthetic mail 777"));
    assert.ok(found.stale,"offline results say they may be old");
    assert.equal(found.complete,false,"a search of the local copy never claims to cover the whole mailbox");
    t.diagnostic(`1025 rows after restart: 100 opens median ${pct(online,.5).toFixed(2)}ms p95 ${pct(online,.95).toFixed(2)}ms online, median ${pct(offline,.5).toFixed(2)}ms p95 ${pct(offline,.95).toFixed(2)}ms offline`);
    assert.ok(pct(online,.95)<100&&pct(offline,.95)<100);
  }finally{await r.done();}
});

test("durable: the full sync stops and resumes from its saved position after a restart instead of starting again",async()=>{
  const r=await rig({page:10});
  try{
    bulk(r,60);
    const first=r.open();
    await first.adapterFor(null).status();
    await first.step("acct-a");await first.step("acct-a");
    const kept=(await first.peek("acct-a")).meta.backfill;
    assert.equal(kept.done,false);
    assert.ok(kept.rows>=10);
    await first.release();
    // Mail arrives and another conversation is deleted between two pages of the sync: the change feed from the first list's position delivers both.
    const log=r.fx.state.log;
    r.clock.t+=60_000;r.fx.deliver("arrived",{subject:"Arrived between pages",text:"hello"});
    const gone=[...r.fx.state.threads.keys()].find(id=>id.startsWith("b00"));
    r.fx.state.threads.delete(gone);log.push({n:log[log.length-1].n+1,id:gone,gone:true});
    r.fx.controls.calls.length=0;
    const second=r.open();
    await settleSync(r,second);
    const box=await second.peek("acct-a");
    assert.equal(box.meta.backfill.done,true);
    assert.equal(box.size(),r.fx.state.threads.size);
    assert.ok(box.row("arrived")&&!box.row(gone));
    const feed=r.fx.controls.calls.filter(c=>c.operation==="mailSyncChanges");
    assert.ok(feed.length>0&&feed.every(c=>c.path.startsWith("/mail/sync/changes?cursor=")&&!c.path.includes("after=")));
    assert.equal(r.calls("mailThreads")+r.calls("mailChanges"),0,"the direct feed is not used beside the mirror");
    // 85 conversations at 10 a page is at most 9 pages plus one per further folder; a start over would need more.
    assert.ok(r.calls("mailSyncThreads")<=8+6,"pages asked after the restart: "+r.calls("mailSyncThreads"));
  }finally{await r.done();}
});

test("durable: an update, a deletion and more than a page of changes reach the local copy through the change feed, with one more page asked and no list read",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    const before=(await mail.threads({folder:"inbox",limit:30})).syncCursor;
    r.clock.t+=60_000;r.fx.deliver("t03",{subject:"ignored",text:"fresh words"});
    r.clock.t+=60_000;r.fx.deliver("n1",{subject:"A new conversation",text:"hello"});
    const log=r.fx.state.log;
    r.fx.state.threads.delete("t05");log.push({n:log[log.length-1].n+1,id:"t05",gone:true});
    r.clock.t+=10_000;
    r.fx.controls.calls.length=0;
    await durable.step("acct-a");
    assert.equal(r.calls("mailSyncThreads")+r.calls("mailThreads"),0,"no list was read for a change");
    const list=await mail.threads({folder:"inbox",limit:30});
    assert.deepEqual(list.items.slice(0,2).map(x=>x.threadId),["n1","t03"]);
    assert.ok(!list.items.some(x=>x.threadId==="t05"));
    const opened=await mail.detail("t03");
    assert.equal(opened.messages[opened.messages.length-1].text,"fresh words");
    r.fx.controls.calls.length=0;
    const seen=await mail.changes(before);
    assert.deepEqual([...seen.changedThreadIds].sort(),["n1","t03"]);
    assert.deepEqual(seen.removedThreadIds,["t05"]);
    assert.equal(seen.resetRequired,false);

    // More changes than one page of the feed: every page is consumed, and the position is the last one.
    bulk(r,620,"m");
    r.clock.t+=10_000;
    r.fx.controls.calls.length=0;
    await durable.step("acct-a");
    assert.equal(r.calls("mailSyncChanges"),2,"500 and then 120");
    assert.equal((await durable.peek("acct-a")).meta.syncCursor,(await r.fx.transport("mailSyncState",{account:"acct-a"})).body.syncCursor);
    assert.equal((await durable.peek("acct-a")).size(),r.fx.state.threads.size);
  }finally{await r.done();}
});

test("durable: a mirror that starts over is listed again, and the position comes from the list, never from the old copy",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    const epoch=(await durable.peek("acct-a")).meta.epoch;
    r.fx.resetMirror();
    r.clock.t+=60_000;r.fx.deliver("n2",{subject:"After the reset",text:"x"});
    r.clock.t+=10_000;
    await settleSync(r,durable);
    const box=await durable.peek("acct-a");
    assert.equal(box.meta.epoch,epoch+1);
    assert.equal(box.meta.backfill.done,true);
    assert.equal(box.size(),r.fx.state.threads.size);
    assert.equal(box.meta.syncCursor,(await r.fx.transport("mailSyncState",{account:"acct-a"})).body.syncCursor);
    assert.equal((await mail.threads({folder:"inbox",limit:30})).items[0].threadId,"n2");
  }finally{await r.done();}
});

test("durable: a copy follows the source it came from: when the mirror goes away the copy starts over from Gmail's own reads",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await settleSync(r,durable);
    const box=await durable.peek("acct-a");
    assert.equal(box.meta.source,"mirror");
    const epoch=box.meta.epoch;
    r.fx.controls.sync=false;
    r.clock.t+=700_000;
    await durable.step("acct-a");
    assert.equal(box.meta.source,"gmail");
    assert.equal(box.meta.epoch,epoch+1);
    const page=await durable.adapterFor("acct-a").threads({folder:"inbox",limit:30});
    assert.ok(page.items.length>0);
    assert.equal(page.complete,undefined);
  }finally{await r.done();}
});

test("durable: the history says whether it is whole: a mirror still reading older mail is never taken for complete",async()=>{
  const r=await rig();
  try{
    r.fx.controls.historyComplete=false;
    r.fx.controls.unsupported=["label:"];
    const durable=r.open();
    await settleSync(r,durable);
    const box=await durable.peek("acct-a");
    assert.equal(box.meta.backfill.done,true);
    assert.equal(box.meta.backfill.complete,false,"it is read again later, not declared whole");
    const mail=durable.adapterFor("acct-a");
    const found=await mail.threads({folder:"inbox",q:"Parking label:x",limit:10});
    assert.equal(found.complete,false);
    assert.deepEqual(found.unsupported,["label:"]);
    r.fx.controls.historyComplete=true;
    r.fx.controls.unsupported=[];
    // Free text reads a bounded set of words: an empty result is "none found here", never "none exist", and a restart or offline keeps saying so.
    const none=await mail.threads({folder:"inbox",q:"zzzznothing",limit:10});
    assert.equal(none.items.length,0);
    assert.equal(none.complete,false);
    r.clock.t+=130_000;
    await settleSync(r,durable);
    assert.equal(box.meta.backfill.complete,true,"the next pass finds the history whole");
    assert.equal((await mail.threads({folder:"inbox",q:"is:unread",limit:10})).complete,true,"a term the copy answers exactly is exhaustive once the history is whole");
    assert.equal((await mail.threads({folder:"inbox",q:"zzzznothing",limit:10})).complete,false,"free text still is not");
  }finally{await r.done();}
});

test("durable: four opens, damaged ones too, and a reopen after a restart or offline read nothing more and never upgrade a damaged body",async t=>{
  const r=await rig();
  try{
    const partial={status:"partial",parts:[{part:"html",reason:"incomplete"}]};
    const gone={status:"unavailable",parts:[{part:"text",reason:"invalid"},{part:"html",reason:"missing"}]};
    const other={status:"alternative",parts:[{part:"html",reason:"invalid"}]};
    r.fx.damage("t01","t01m1",{contentGap:partial,text:"Verified start of the text"});
    r.fx.damage("t02","t02m1",{contentGap:gone});
    r.fx.damage("t03","t03m1",{contentGap:other});
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    const read=async()=>({
      partial:(await mail.detail("t01")).messages[0],
      gone:(await mail.detail("t02")).messages[0],
      other:(await mail.detail("t03")).messages[0],
      plain:(await mail.detail("t04")).messages[0],
    });
    const check=m=>{
      assert.equal(m.partial.bodyState,"unavailable");
      assert.equal(m.partial.text,"Verified start of the text");
      assert.deepEqual(m.partial.contentGap,partial);
      assert.equal(m.gone.bodyState,"unavailable");
      assert.equal(m.gone.text,"");
      assert.deepEqual(m.gone.contentGap,gone);
      assert.equal(m.other.bodyState,"ready");
      assert.deepEqual(m.other.contentGap,other);
      assert.equal(m.plain.bodyState,"ready");
      assert.equal(m.plain.contentGap,undefined);
    };
    check(await read());
    r.fx.controls.calls.length=0;
    check(await read());
    assert.equal(r.reads(),0,"reopening reads nothing: no retry for a body that stays damaged");
    await durable.release();

    const again=r.open();
    r.fx.controls.offline=true;
    const mail2=again.adapterFor("acct-a");
    const second=await Promise.all(["t01","t02","t03","t04"].map(async id=>(await mail2.detail(id)).messages[0]));
    check({partial:second[0],gone:second[1],other:second[2],plain:second[3]});
    assert.equal(r.reads(),0);
    r.fx.controls.offline=false;

    // Only a new revision of the message can change what is shown: the text then comes whole.
    r.fx.damage("t01","t01m1",{contentGap:undefined,text:"The whole text, now readable"});
    r.clock.t+=10_000;
    await again.step("acct-a");
    const healed=(await mail2.detail("t01")).messages[0];
    assert.equal(healed.bodyState,"ready");
    assert.equal(healed.text,"The whole text, now readable");
    assert.equal(healed.contentGap,undefined);
    t.diagnostic("damaged bodies keep their state across restart and offline; healing needs a new revision");
  }finally{await r.done();}
});

test("durable: a body the mirror has not read yet is asked again on each open until it is ready, then kept",async()=>{
  const r=await rig();
  try{
    r.fx.controls.pendingBodies.add("t05m1");
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    const first=(await mail.detail("t05")).messages[0];
    assert.equal(first.bodyState,"pending");
    assert.equal(first.text,"");
    const asked=r.calls("mailSyncDetail");
    const second=(await mail.detail("t05")).messages[0];
    assert.equal(second.bodyState,"pending");
    assert.equal(r.calls("mailSyncDetail"),asked+1,"pending is transient: it is tried again");
    r.fx.controls.pendingBodies.delete("t05m1");
    const third=(await mail.detail("t05")).messages[0];
    assert.equal(third.bodyState,"ready");
    assert.ok(third.text.length>0);
    const done=r.calls("mailSyncDetail");
    assert.equal((await mail.detail("t05")).messages[0].bodyState,"ready");
    assert.equal(r.calls("mailSyncDetail"),done);
  }finally{await r.done();}
});

test("durable: a sender nobody could verify stays unknown after a restart, and its name is only text",async()=>{
  const r=await rig();
  try{
    r.fx.deliver("u1",{subject:"Odd sender",text:"hello"});
    const id=r.fx.thread("u1").messages[0].messageId;
    r.fx.damage("u1",id,{from:{unknown:true,name:"Quiet <someone@example.test>"}});
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    const row=(await mail.threads({folder:"inbox",limit:30})).items.find(x=>x.threadId==="u1");
    assert.equal(row.from.unknown,true);
    assert.equal("email" in row.from,false);
    const msg=(await mail.detail("u1")).messages[0];
    assert.equal(msg.from.unknown,true);
    assert.equal("email" in msg.from,false);
    await durable.release();

    r.fx.controls.offline=true;
    const again=r.open();
    const mail2=again.adapterFor("acct-a");
    const kept=(await mail2.threads({folder:"inbox",limit:30})).items.find(x=>x.threadId==="u1");
    assert.deepEqual(kept.from,{unknown:true,name:"Quiet <someone@example.test>"});
    assert.deepEqual((await mail2.detail("u1")).messages[0].from,kept.from);
    const found=await mail2.threads({folder:"inbox",q:"Quiet",limit:10});
    assert.ok(found.items.some(x=>x.threadId==="u1"));

    // A service that states an unverifiable sender as an empty address is read the same way, and the name stays text.
    await again.release();
    r.fx.controls.offline=false;
    r.fx.deliver("u2",{subject:"Empty address",text:"hello"});
    r.fx.damage("u2",r.fx.thread("u2").messages[0].messageId,{from:{email:"",name:"Nobody"}});
    const third=r.open();
    await third.adapterFor(null).status();
    await settleSync(r,third);
    const mail3=third.adapterFor("acct-a");
    const row2=(await mail3.threads({folder:"inbox",limit:30})).items.find(x=>x.threadId==="u2");
    assert.deepEqual(row2.from,{unknown:true,name:"Nobody"});
    assert.deepEqual((await mail3.detail("u2")).messages[0].from,{unknown:true,name:"Nobody"});
  }finally{await r.done();}
});

test("durable: an answer that does not match the contract is refused and never stored, and the next good answer is",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    const box0=await durable.peek("acct-a");
    r.fx.controls.malformed.add("mailSyncDetail");
    await assert.rejects(mail.detail("t07"));
    const box=await durable.peek("acct-a")??box0;
    assert.ok(!box||!box.row("t07")?.d,"nothing was kept for it");
    const good=await mail.detail("t07");
    assert.ok(good.messages.length>0);
    r.fx.controls.calls.length=0;
    await mail.detail("t07");
    assert.equal(r.reads(),0);
  }finally{await r.done();}
});

test("durable: a change is written through, its Undo restores it, and neither needs the lists read again",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    const target=(await mail.threads({folder:"inbox",limit:30})).items.find(x=>!x.draftId&&!x.labelIds.includes("DRAFT"));
    r.fx.controls.calls.length=0;
    const trashed=await mail.act([{threadId:target.threadId,expectedRevision:target.revision}],"trash");
    assert.equal(trashed[0].status,"applied");
    const box=await durable.peek("acct-a");
    const caught=async()=>{for(let i=0;i<400&&box.row(target.threadId)?.t.revision!=="t"+r.fx.thread(target.threadId).revision;i++)await new Promise(done=>setTimeout(done,5));assert.equal(box.row(target.threadId)?.t.revision,"t"+r.fx.thread(target.threadId).revision,"the new revision was read back");};
    await caught();
    assert.ok(r.fx.thread(target.threadId).labelIds.has("TRASH"));
    assert.ok(!(await mail.threads({folder:"inbox",limit:30})).items.some(x=>x.threadId===target.threadId));
    const gone=(await mail.threads({folder:"trash",limit:30})).items.find(x=>x.threadId===target.threadId);
    assert.ok(gone,"the Trash list shows it at once");
    const undone=await mail.act([{threadId:target.threadId,expectedRevision:gone.revision}],"restore");
    assert.equal(undone[0].status,"applied");
    await caught();
    assert.equal((await mail.threads({folder:"inbox",limit:30})).items.some(x=>x.threadId===target.threadId),true);
    assert.equal(r.calls("mailThreads")+r.calls("mailSyncThreads"),0);
  }finally{await r.done();}
});

test("durable: a read message keeps the damaged body it had when the write-through reread comes back",async()=>{
  const r=await rig();
  try{
    const partial={status:"partial",parts:[{part:"html",reason:"too_large"}]};
    r.fx.damage("t01","t01m1",{contentGap:partial,text:"Verified text only"});
    const durable=r.open();
    await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    const target=(await mail.threads({folder:"inbox",limit:30})).items.find(x=>x.threadId==="t01");
    await mail.act([{threadId:"t01",expectedRevision:target.revision}],"read");
    for(let i=0;i<50;i++)await new Promise(done=>setTimeout(done,5));
    const m=(await mail.detail("t01")).messages[0];
    assert.equal(m.bodyState,"unavailable");
    assert.deepEqual(m.contentGap,partial);
    assert.equal(m.text,"Verified text only");
  }finally{await r.done();}
});

test("durable: after a change the current conversation is read from Gmail, not the mirror, and shares the write-through read",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    const target=(await mail.threads({folder:"inbox",limit:30})).items.find(x=>x.threadId==="t01");
    r.fx.controls.calls.length=0;
    await mail.act([{threadId:"t01",expectedRevision:target.revision}],"read");
    const now=await mail.current("t01");
    assert.equal(now.thread.revision,"t"+r.fx.thread("t01").revision);
    assert.equal(now.thread.unread,false);
    assert.deepEqual([r.calls("mailDetail"),r.calls("mailSyncDetail")],[1,0]);
  }finally{await r.done();}
});

test("durable: a downloaded attachment is reused only when its size is the declared one",async()=>{
  const r=await rig();
  try{
    const good={id:"att-x",name:"a.txt",mimeType:"text/plain",size:"synthetic attachment a.txt".length};
    const odd={id:"att-y",name:"b.txt",mimeType:"text/plain",size:7};
    const message=r.fx.thread("t01").messages[0];
    message.attachments.push(good,odd);
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    await mail.detail("t01");
    r.fx.controls.calls.length=0;
    const first=await mail.download(message.messageId,"att-x");
    const second=await mail.download(message.messageId,"att-x");
    assert.equal(new TextDecoder().decode(second.bytes),new TextDecoder().decode(first.bytes));
    assert.equal(r.calls("mailSyncAttachment")+r.calls("mailAttachment"),1);
    await mail.download(message.messageId,"att-y");await mail.download(message.messageId,"att-y");
    assert.equal(r.calls("mailSyncAttachment")+r.calls("mailAttachment"),3);
  }finally{await r.done();}
});

test("durable: a replayed create needs the current draft before Review, even when the stale receipt is cached",async()=>{
  const r=await rig({sync:false});
  try{
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    const {threadId,messageId,revision}=(await mail.detail("t01")).messages[0];
    const editor=createComposer({adapter:mail,accountId:"acct-a"});
    r.fx.controls.loseReply.add("mailDraftCreate");
    await editor.create({mode:"reply",threadId,messageId,revision,suggest:true});
    assert.equal(editor.state.phase,"failed");
    const [id]=r.fx.state.drafts.keys();
    const original=await mail.getDraft(id);
    r.fx.touchDraft(id,{text:"Edited elsewhere"});
    r.fx.controls.fail.set("mailDraftGet",{status:503});
    assert.equal((await mail.getDraft(id)).revision,original.revision,"ordinary offline reading still works");
    await editor.retry();
    assert.equal(editor.state.phase,"failed","a cached create receipt cannot enable Review");
    assert.equal(editor.state.selection,null);
    assert.equal(await editor.startReview(),false);
    assert.equal(editor.state.reviewing,null);
    assert.equal(r.calls("mailReplySuggestion"),0);
    r.fx.controls.fail.delete("mailDraftGet");
    await editor.retry();
    await wait();
    assert.equal(editor.state.draft.draftId,id);
    assert.notEqual(editor.state.draft.revision,original.revision);
    assert.equal(await editor.startReview(),true);
    assert.equal(editor.state.reviewing.text,"Edited elsewhere");
    assert.equal(editor.state.reviewing.revision,editor.state.draft.revision);
    assert.equal(r.calls("mailDraftCreate"),2,"after receipt recovery only the GET is retried");
    assert.equal(r.fx.state.drafts.size,1);
    assert.equal(r.calls("mailSend"),0);
  }finally{await r.done();}
});

test("durable: a draft Mail cannot read whole is refused once, never retried, and the saved original stays untouched",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    const draft=await mail.createDraft({mode:"compose",to:[{email:"a@example.test"}],subject:"Original",text:"My original words"},"11111111-1111-4111-8111-111111111111");
    const final={status:422,body:{error:"incomplete_content",message:"Mail cannot read all of this draft.",retryable:false}};
    for(const [op,run] of [["mailDraftGet",()=>mail.getDraft(draft.draftId)],["mailDraftPatch",()=>mail.patchDraft(draft.draftId,draft.revision,{subject:"Edited"},"22222222-2222-4222-8222-222222222222")],["mailSend",()=>mail.send(draft.draftId,draft.revision,"33333333-3333-4333-8333-333333333333")]]){
      r.fx.controls.fail.set(op,final);
      r.fx.controls.calls.length=0;
      await assert.rejects(run(),e=>e.code==="invalid"||e.code==="content");
      assert.equal(r.calls(op),1,op+" is final: no automatic retry");
      r.fx.controls.fail.delete(op);
    }
    // Neither the refused read, save nor send replaced or dropped the saved original: it still opens offline, unchanged.
    r.fx.controls.offline=true;
    const kept=await mail.getDraft(draft.draftId);
    assert.equal(kept.text,"My original words");
    assert.equal(kept.subject,"Original");
    assert.equal(kept.revision,draft.revision);
  }finally{await r.done();}
});

test("durable: a thread the mirror does not hold yet is read from Gmail once and kept, and a cursor the mirror cannot resume starts the copy or the folder over",async()=>{
  const r=await rig();
  try{
    // Not mirrored yet (404 not_synced) is not gone: the direct route answers once, and the reopen reads nothing.
    const durable=r.open();
    await durable.adapterFor(null).status();
    const mail=durable.adapterFor("acct-a");
    r.fx.controls.fail.set("mailSyncDetail",{status:404,body:{error:"not_synced",message:"not synced"},once:true});
    r.fx.controls.calls.length=0;
    const opened=await mail.detail("t03");
    assert.equal(r.calls("mailSyncDetail"),1);assert.equal(r.calls("mailDetail"),1);
    r.fx.controls.calls.length=0;
    assert.deepEqual((await mail.detail("t03")).messages.map(m=>m.messageId),opened.messages.map(m=>m.messageId));
    assert.equal(r.reads(),0);
    await settleSync(r,durable);

    // A change position the mirror no longer knows (409 stale_cursor): the copy starts over and takes the position from the list.
    const box=await durable.peek("acct-a");const epoch=box.meta.epoch;
    r.clock.t+=60_000;r.fx.deliver("n3",{subject:"After a lost cursor",text:"x"});
    r.fx.controls.fail.set("mailSyncChanges",{status:409,body:{error:"stale_cursor",message:"stale cursor"},once:true});
    r.clock.t+=10_000;
    await settleSync(r,durable);
    assert.equal(box.meta.epoch,epoch+1);
    assert.equal(box.size(),r.fx.state.threads.size);
    assert.equal(box.meta.syncCursor,(await r.fx.transport("mailSyncState",{account:"acct-a"})).body.syncCursor);
    assert.equal((await mail.threads({folder:"inbox",limit:30})).items[0].threadId,"n3");
  }finally{await r.done();}

  // A saved page position the mirror no longer knows: that folder is read again from its newest page and the sync still finishes whole.
  const s=await rig({page:20});
  try{
    bulk(s,90,"q");
    const durable=s.open();
    await durable.adapterFor(null).status();
    let box;
    for(let i=0;i<30;i++){s.clock.t+=10_000;await durable.step("acct-a");box=await durable.peek("acct-a");if(box.meta.backfill.cursor)break;}
    assert.ok(box.meta.backfill.cursor,"the crawl is part way");
    box.meta.backfill.cursor="expired";
    await settleSync(s,durable);
    assert.equal(box.meta.backfill.done,true);
    assert.equal(box.size(),s.fx.state.threads.size);
  }finally{await s.done();}
});

test("durable: accounts with the same thread ids stay apart, and a disconnect, an owner switch and a late result leave no mail behind",async()=>{
  const r=await rig();
  try{
    const durable=r.open();
    await settleSync(r,durable);
    r.service("acct-b").deliver("t01",{subject:"Another account",text:"other text"});
    await durable.adapterFor("acct-a").detail("t01");
    await durable.adapterFor("acct-b").detail("t01");
    await durable.release();

    // Offline after a restart, both accounts answer for themselves.
    const again=r.open();
    r.fx.controls.offline=true;r.service("acct-b").controls.offline=true;
    const mine=await again.adapterFor("acct-a").detail("t01");
    const theirs=await again.adapterFor("acct-b").detail("t01");
    assert.notEqual(mine.thread.subject,theirs.thread.subject);
    assert.equal(theirs.thread.subject,"Another account");
    r.fx.controls.offline=false;r.service("acct-b").controls.offline=false;

    // Disconnecting Mail removes the copy of that account.
    await again.adapterFor(null).status();
    r.fx.controls.state="not_connected";
    assert.equal((await again.adapterFor(null).status()).state,"not_connected");
    const afterDisconnect=await r.files();
    r.fx.controls.state="ready";
    r.fx.controls.offline=true;
    await assert.rejects(again.adapterFor("acct-a").threads({folder:"inbox",limit:30}));
    assert.ok(afterDisconnect.length>0&&afterDisconnect.length<40,"only the other account's copy is left: "+afterDisconnect.length);
    await again.release();

    // A list still on its way when the owner changes is dropped; the old owner's files are removed for the new owner.
    r.fx.controls.offline=false;
    let letGo;const gate=new Promise(res=>{letGo=res;});
    const late=r.open({gate});
    await late.adapterFor(null).status();
    const reading=late.adapterFor("acct-a").threads({folder:"inbox",limit:30}).catch(error=>error);
    for(let i=0;i<3;i++)await wait();
    r.state.session={ownerKey:"owner-2",token:"t2"};
    const next=r.open();
    r.fx.controls.offline=true;
    await next.adapterFor(null).status().catch(()=>null);
    letGo();
    await reading;
    await late.release();
    await assert.rejects(next.adapterFor("acct-a").threads({folder:"inbox",limit:30}));
    assert.deepEqual(await r.files(),[]);
  }finally{await r.done();}
});

test("recover: only Dan's explicit refresh re-reads one cut-short conversation of any age, once, keeping his place and the text he can read; permanent damage gets no control",async()=>{
  const r=await rig();
  try{
    const partial={status:"partial",parts:[{part:"html",reason:"incomplete"}]};
    const final={status:"unavailable",parts:[{part:"text",reason:"invalid"}]};
    r.fx.damage("t01","t01m1",{contentGap:partial,text:"Verified start of the text"});
    r.fx.damage("t02","t02m1",{contentGap:partial,text:"Second start"});
    r.fx.damage("t03","t03m1",{contentGap:final});
    r.fx.damage("t05","t05m1",{contentGap:partial,text:"Fifth start"});
    r.fx.damage("t06","t06m1",{contentGap:partial,text:"Sixth start"});
    r.fx.damage("t09","t09m1",{contentGap:partial,text:"Ninth start"});
    r.fx.damage("t10","t10m1",{contentGap:partial,text:"Tenth start"});
    r.fx.damage("t11","t11m1",{contentGap:partial,text:"Eleventh start"});
    r.fx.damage("t12","t12m1",{contentGap:partial,text:"Twelfth start"});
    r.fx.damage("t13","t13m1",{contentGap:partial,text:"Thirteenth start"});
    r.fx.damage("t20","t20m1",{contentGap:partial,text:"Twentieth start"});
    r.fx.controls.mends.set("t12m1","The twelfth, whole");
    r.fx.controls.mends.set("t01m1","The whole text, read again");
    r.fx.controls.mends.set("t06m1","The sixth, whole");
    const timer=[];
    const schedule=(fn,ms)=>{const e={fn,ms};timer.push(e);return()=>{const i=timer.indexOf(e);if(i>=0)timer.splice(i,1);};};
    const fire=async()=>{for(const e of timer.splice(0))e.fn();for(let i=0;i<12;i++)await wait();};
    let hold=null;
    const durable=r.open({hold:op=>hold?.(op)});
    const store=createMailStore({adapterFor:id=>durable.adapterFor(id),settleMs:0,now:()=>r.clock.t,schedule,visible:()=>true});
    const flush=async()=>{for(let i=0;i<12;i++)await wait();};
    const quiet=()=>new Promise(res=>setTimeout(res,80));
    await store.init();await flush();
    await settleSync(r,durable);
    const refreshes=()=>r.fx.controls.refreshes.length;

    // Opening, reopening and polling never ask the service to re-read.
    await store.open("t01");await flush();
    const unread=store.state.detail.thread.labelIds.includes("UNREAD");
    await store.select(["t01"]);
    assert.equal(recoverable(store.state.detail.messages[0]),true);
    assert.equal(needsRecovery(store.state.detail),true);
    await store.open("t01");await flush();
    await durable.step("acct-a");await store.sync();await flush();
    assert.equal(refreshes(),0,"no automatic refresh on open or poll");

    // Two quick presses are one request for that conversation; the whole text arrives although the revision did not move.
    const revision=store.state.detail.thread.revision;
    await Promise.all([store.recover("t01"),store.recover("t01")]);
    assert.deepEqual(r.fx.controls.refreshes,[{scope:"bodies",threadId:"t01",ran:true,result:"refreshed"}]);
    const mended=store.state.detail.messages[0];
    assert.equal(mended.text,"The whole text, read again");
    assert.equal(mended.bodyState,"ready");
    assert.equal(store.state.detail.thread.revision,revision);
    assert.equal(store.state.recovery.phase,"recovered");
    assert.equal(store.state.openId,"t01");
    assert.deepEqual(store.state.selected,["t01"]);
    assert.equal(store.state.detail.thread.labelIds.includes("UNREAD"),unread,"unread is untouched");
    assert.equal(r.calls("mailActions"),0);
    await store.recover("t01");
    assert.equal(refreshes(),1,"nothing left to recover, nothing asked");

    // A read that is still cut short keeps the readable text, says so, and waits out the minute before it asks again; another conversation is its own request.
    await store.open("t02");await flush();
    await store.recover("t02");
    assert.equal(refreshes(),2,"the minute is per conversation");
    assert.equal(r.fx.controls.refreshes[1].result,"still_incomplete");
    assert.equal(store.state.recovery.phase,"still");
    assert.equal(store.state.detail.messages[0].text,"Second start");
    assert.equal(recoverNote(store.state.detail,store.state.recovery,store.state.recoverAt!==null).enabled,false);
    await store.recover("t02");
    assert.equal(refreshes(),2,"inside the cooldown nothing is asked");
    r.clock.t+=61_000;await fire();
    assert.equal(store.state.recoverAt,null);
    await store.recover("t02");
    assert.equal(refreshes(),3);
    assert.equal(r.fx.controls.refreshes[2].ran,true);

    // A deferred answer (nothing was read now) is not a failure and not a success: it keeps the notice and waits as long as the service asked, then Dan may ask once more.
    r.fx.controls.deferNext.add("t05");
    await store.open("t05");await flush();
    await store.recover("t05");
    assert.equal(refreshes(),4);
    assert.equal(r.fx.controls.refreshes[3].result,"deferred");
    assert.equal(store.state.recovery.phase,"deferred");
    assert.equal(store.state.recovery.retryMs,20_000);
    assert.equal(store.state.recoverAt,r.clock.t+20_000);
    assert.equal(store.state.detail.messages[0].text,"Fifth start");
    const waiting=recoverNote(store.state.detail,store.state.recovery,true);
    assert.equal(waiting.enabled,false);
    assert.match(waiting.text,/20 seconds/);
    await store.recover("t05");
    assert.equal(refreshes(),4,"no repeat while the service's wait runs");
    r.clock.t+=21_000;await fire();
    await store.recover("t05");
    assert.equal(refreshes(),5);
    assert.equal(r.fx.controls.refreshes[4].ran,true);
    assert.equal(store.state.recovery.phase,"still");

    // Damage a new read cannot mend offers no control and asks nothing.
    await store.open("t03");await flush();
    assert.equal(needsRecovery(store.state.detail),false);
    assert.equal(recoverNote(store.state.detail,null,false),null);
    await store.recover("t03");
    assert.equal(refreshes(),5);

    // Switching away while the read is pending changes nothing about where Dan is; the answer is kept for that conversation.
    await store.open("t06");await flush();
    const sixthLabels=[...store.state.detail.thread.labelIds];
    await store.select(["t06","t01"]);
    let release;const gate=new Promise(res=>{release=res;});
    hold=op=>op==="mailSyncRefresh"?gate:undefined;
    const pending=store.recover("t06");
    await flush();
    assert.equal(store.state.recovery.phase,"running");
    await store.open("t07");await flush();
    assert.equal(store.state.recovery,null,"the pending read belongs to the conversation, not to the reader");
    hold=null;release();
    await pending;await flush();
    assert.equal(store.state.openId,"t07");
    assert.equal(store.state.detail.thread.threadId,"t07");
    assert.equal(store.state.recovery,null);
    assert.deepEqual(store.state.selected,["t06","t01"]);
    assert.equal(r.fx.controls.refreshes[5].result,"refreshed");
    assert.equal(refreshes(),6);
    await store.open("t06");await flush();
    assert.equal(store.state.detail.messages[0].text,"The sixth, whole");
    assert.deepEqual(store.state.detail.thread.labelIds,sixthLabels,"read state is untouched");
    assert.equal(store.state.recovery.phase,"recovered");
    assert.equal(refreshes(),6,"reopening asks nothing");

    // An old conversation the mirror does not hold yet is read once directly, not retried.
    r.fx.controls.unmirrored.add("t20");
    await store.open("t20");await flush();
    assert.equal(needsRecovery(store.state.detail),true);
    const direct=r.calls("mailDetail"),asked=r.calls("mailSyncRefresh");
    await store.recover("t20");
    assert.equal(r.calls("mailSyncRefresh"),asked+1);
    assert.equal(r.calls("mailDetail"),direct+1,"one direct read");
    assert.equal(store.state.detail.messages[0].text,"Twentieth start");
    await store.recover("t20");
    assert.equal(r.calls("mailSyncRefresh"),asked+1);
    assert.equal(r.calls("mailDetail"),direct+1);

    // Work the service carried on after a deferred answer is picked up by one saved-copy read at the wait, only while that conversation is still open: no new POST, no Gmail, no marking read.
    r.fx.controls.deferNext.add("t12");
    r.fx.controls.finishAt.set("t12",r.clock.t+20_000);
    await store.open("t12");await flush();
    const twelfthLabels=[...store.state.detail.thread.labelIds],twelfthRevision=store.state.detail.thread.revision;
    await store.select(["t12"]);
    await store.recover("t12");
    assert.equal(store.state.recovery.phase,"deferred");
    const postsAfterDefer=r.calls("mailSyncRefresh"),savedReads=r.calls("mailSyncDetail"),gmailReads=r.calls("mailDetail");
    await flush();
    assert.equal(r.calls("mailSyncDetail"),savedReads,"nothing is read before the wait ends");
    r.clock.t+=21_000;await fire();
    await quiet();
    assert.equal(r.calls("mailSyncDetail"),savedReads+1,"one saved-copy read");
    assert.equal(r.calls("mailSyncRefresh"),postsAfterDefer,"no automatic POST");
    assert.equal(r.calls("mailDetail"),gmailReads,"no Gmail read");
    assert.equal(store.state.detail.messages[0].text,"The twelfth, whole");
    assert.equal(store.state.detail.messages[0].bodyState,"ready");
    assert.equal(store.state.detail.thread.revision,twelfthRevision,"complete although the revision did not move");
    assert.equal(store.state.recovery.phase,"recovered");
    assert.equal(needsRecovery(store.state.detail),false);
    assert.deepEqual(store.state.detail.thread.labelIds,twelfthLabels);
    assert.deepEqual(store.state.selected,["t12"]);
    await fire();
    await quiet();
    assert.equal(r.calls("mailSyncDetail"),savedReads+1,"never repeated");

    // Switching away cancels it; coming back asks once, and a copy that is still cut short keeps its text, its notice and the control.
    r.fx.controls.deferNext.add("t13");
    await store.open("t13");await flush();
    await store.recover("t13");
    assert.equal(store.state.recovery.phase,"deferred");
    await store.open("t07");await flush();
    const awayReads=r.calls("mailSyncDetail");
    await fire();
    await quiet();
    assert.equal(r.calls("mailSyncDetail"),awayReads,"no read for a conversation that is no longer open");
    await store.open("t13");await flush();
    const backReads=r.calls("mailSyncDetail");
    await fire();
    await quiet();
    assert.equal(r.calls("mailSyncDetail"),backReads+1);
    assert.equal(store.state.detail.messages[0].text,"Thirteenth start");
    assert.equal(needsRecovery(store.state.detail),true);
    assert.equal(store.state.recovery.phase,"deferred");
    await fire();
    await quiet();
    assert.equal(r.calls("mailSyncDetail"),backReads+1,"no loop");
    assert.equal(r.calls("mailDetail"),gmailReads);
    assert.equal(r.calls("mailActions"),0);

    // Gmail's own pause is kept, with its reason, and nothing is repeated until it ends.
    await fire();
    await store.open("t09");await flush();
    r.fx.controls.fail.set("mailSyncRefresh",{status:429,body:{error:"throttled",message:"Slow down.",retryAfterSeconds:120},once:true});
    const before=r.calls("mailSyncRefresh");
    await store.recover("t09");
    assert.equal(store.state.recovery.phase,"failed");
    assert.equal(store.state.detail.messages[0].text,"Ninth start");
    assert.equal(store.state.recoverAt,r.clock.t+120_000);
    assert.equal(r.calls("mailSyncRefresh"),before+1);
    await store.recover("t09");
    assert.equal(r.calls("mailSyncRefresh"),before+1);

    // A conversation Gmail dropped leaves the list and the reader, is not asked again, and does not disturb the rest (Gmail's pause above held the whole account until it ended).
    r.clock.t+=121_000;await fire();
    await store.open("t10");await flush();
    await store.select(["t10","t01"]);
    r.fx.controls.fail.set("mailSyncRefresh",{status:404,body:{error:"missing",message:"Gone."},once:true});
    await store.recover("t10");
    assert.equal(store.state.openId,null);
    assert.equal(store.state.items.some(t=>t.threadId==="t10"),false);
    assert.deepEqual(store.state.selected,["t01"]);
    assert.equal(store.state.notice.text,"That conversation was moved or removed.");
    assert.equal(store.state.recoverAt,null);
    await store.recover("t10");
    assert.equal(r.calls("mailSyncRefresh"),before+2);

    // A changed account is named, and is not retried.
    await store.open("t11");await flush();
    r.fx.controls.fail.set("mailSyncRefresh",{status:409,body:{error:"account_changed",message:"Changed."},once:true});
    await store.recover("t11");
    assert.equal(store.state.recovery.phase,"failed");
    assert.match(store.state.recovery.error,/account changed/);
    assert.equal(store.state.detail.messages[0].text,"Eleventh start");
    assert.equal(r.calls("mailActions"),0);

    // The wait follows the service's word and the saved conversation, never a stale success.
    assert.deepEqual(settleRecovery("refreshed","still"),{phase:"still",pause:60_000});
    assert.deepEqual(settleRecovery("complete","recovered"),{phase:"recovered",pause:null});
    assert.deepEqual(settleRecovery("deferred","still",5),{phase:"deferred",pause:1000,retryMs:1000});
    await durable.release();
    const again=r.open();r.fx.controls.offline=true;
    const kept=await again.adapterFor("acct-a").detail("t01");
    assert.equal(kept.messages[0].text,"The whole text, read again","the saved copy holds the recovered body after a restart, offline");
    assert.equal(kept.messages[0].bodyState,"ready");
    await again.release();
  }finally{await r.done();}
});

// #2941: a list row speaks for its folder and the open conversation for all of it; neither may overwrite the other in the saved copy.
for(const sync of [true,false])test(`folders: a read Inbox message with an unread archived sibling keeps both apart, after a restart and offline too (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    const t=r.fx.thread("t08");
    t.messages[0].labelIds=["INBOX"];t.messages[1].labelIds=["UNREAD"];t.unread=true;
    const row=async(mail,folder,q)=>(await mail.threads({folder,limit:50,...(q?{q}:{})})).items.find(x=>x.threadId==="t08");
    const check=async(mail,when)=>{
      assert.equal((await row(mail,"inbox"))?.unread,false,"Inbox "+when);
      // The service files Archive per message, so a conversation with an Inbox message is listed there too.
      assert.equal((await row(mail,"archive"))?.unread,true,"Archive "+when);
      assert.equal((await mail.detail("t08")).thread.unread,true,"the conversation "+when);
      assert.equal((await row(mail,"inbox"))?.unread,false,"Inbox after the open conversation "+when);
      assert.ok(!(await row(mail,"inbox")).labelIds.includes("UNREAD"),when);
      assert.equal(await row(mail,"inbox","is:unread"),undefined,"not in Inbox Unread "+when);
    };
    let durable=r.open();
    if(sync)await settleSync(r,durable);
    await check(durable.adapterFor("acct-a"),"at first");
    await durable.release();
    durable=r.open();
    await check(durable.adapterFor("acct-a"),"after a restart");
    await durable.release();
    r.fx.controls.offline=true;
    await check(r.open().adapterFor("acct-a"),"offline");
  }finally{await r.done();}
});

for(const sync of [true,false])test(`folders: a mixed conversation the service listed stays in the saved Archive view through a label, Mark read and a restart (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    const t=r.fx.thread("t08");
    t.messages[0].labelIds=["INBOX"];t.messages[1].labelIds=["UNREAD"];t.unread=true;
    let durable=r.open();
    if(sync)await settleSync(r,durable);
    const archived=async mail=>(await mail.threads({folder:"archive",limit:50})).items.find(x=>x.threadId==="t08");
    const act=async(action,labelId)=>{
      const mail=durable.adapterFor("acct-a"),[done]=await mail.act([{threadId:"t08",expectedRevision:"t"+r.fx.thread("t08").revision}],action,labelId);
      assert.equal(done.status,"applied",action);
      const at=(await archived(mail))?.unread;
      for(let i=0;i<20;i++)await new Promise(done=>setTimeout(done,5));
      return [at,(await archived(mail))?.unread];
    };
    assert.equal((await archived(durable.adapterFor("acct-a")))?.unread,true);
    assert.deepEqual(await act("add_label","L-home"),[true,true],"a label changes no folder");
    assert.deepEqual(await act("read"),[false,false],"marking read moves nothing");
    await durable.release();
    durable=r.open();
    assert.equal((await archived(durable.adapterFor("acct-a")))?.unread,false,"after a restart");
    await durable.release();
  }finally{await r.done();}
});

for(const sync of [true,false])test(`opening: after a restart a read Inbox row with an unread binned sibling writes nothing, a new Inbox message is marked once, and the Inbox keeps the row (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    const t=r.fx.thread("t08");
    t.messages[0].labelIds=["INBOX"];t.messages[1].labelIds=["TRASH","UNREAD"];t.labelIds.add("TRASH");t.unread=true;
    const start=async()=>{
      const durable=r.open(),store=createMailStore({adapterFor:id=>durable.adapterFor(id),settleMs:0,now:()=>r.clock.t});
      return {durable,store};
    };
    const flush=async()=>{for(let i=0;i<40;i++)await new Promise(done=>setTimeout(done,2));};
    const first=await start();
    if(sync)await settleSync(r,first.durable);
    await first.store.init();await flush();
    await first.durable.release();
    const {durable,store}=await start();
    await store.init();await flush();
    const row=()=>store.state.items.find(x=>x.threadId==="t08");
    assert.equal(row().unread,false,"the kept Inbox row");
    await store.open("t08",undefined,{markRead:true});await flush();
    assert.equal(r.calls("mailActions"),0);
    assert.ok(t.messages[1].labelIds.includes("UNREAD"));
    await store.act("add_label",["t08"],"L-home");
    assert.ok((await durable.adapterFor("acct-a").threads({folder:"inbox",limit:50})).items.some(x=>x.threadId==="t08"),"the binned sibling does not hide it");
    r.clock.t+=60_000;r.fx.deliver("t08",{subject:"Re: Contract draft",text:"A new reply"});
    await store.sync();await flush();
    assert.equal(row().unread,true);
    store.closeDetail();
    await store.open("t08",undefined,{markRead:true});await flush();
    assert.equal(r.calls("mailActions"),2,"the label and one read");
    assert.ok(t.messages.every(m=>!m.labelIds.includes("UNREAD")),"opening an unread row marks the whole conversation");
    await durable.release();
  }finally{await r.done();}
});

for(const sync of [true,false])test(`opening: a read Inbox row with an unread archived sibling writes nothing during a refresh, at a new revision and through Sent and back (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    const t=r.fx.thread("t08");
    t.messages[0].labelIds=["INBOX"];t.messages[1].labelIds=["UNREAD"];t.unread=true;
    t.messages.push({...t.messages[0],messageId:"t08s",revision:"rs",labelIds:["SENT"]});
    let gate=null,held=0;
    const durable=r.open({hold:op=>gate&&/Threads|Changes/.test(op)?(held++,gate):undefined});
    if(sync)await settleSync(r,durable);
    const store=createMailStore({adapterFor:id=>durable.adapterFor(id),settleMs:0,now:()=>r.clock.t});
    const flush=async()=>{for(let i=0;i<40;i++)await new Promise(done=>setTimeout(done,2));};
    const row=()=>store.state.items.find(x=>x.threadId==="t08");
    const total=()=>store.state.labels.find(l=>l.id==="INBOX").unread;
    const open=async()=>{await store.open("t08",undefined,{markRead:true});await flush();assert.equal(store.state.detailState,"idle");};
    const go=async id=>{store.closeDetail();await store.setPlace({kind:"folder",id});await flush();};
    const untouched=when=>{assert.equal(r.calls("mailActions"),0,when);assert.ok(t.messages[1].labelIds.includes("UNREAD"),when);};
    await store.init();await flush();
    const before=total();
    assert.equal(row().unread,false);

    let release;gate=new Promise(done=>{release=done;});
    r.clock.t+=60_000;
    const refresh=store.sync();
    await flush();
    assert.ok(held>0,"a refresh is in flight");
    await open();
    untouched("during a refresh");
    gate=null;release();await refresh;await flush();
    untouched("after the refresh");

    const revision=row().revision;
    r.clock.t+=60_000;r.fx.deliver("t08",{subject:"Re: Contract draft",text:"Archived elsewhere"});
    t.messages.at(-1).labelIds=["UNREAD"];
    store.closeDetail();await store.sync();await flush();
    assert.notEqual(row().revision,revision);
    await open();
    assert.equal(store.state.detail.thread.revision,row().revision);
    untouched("at a new revision");

    await go("sent");
    await open();
    untouched("from Sent");
    await go("inbox");
    assert.equal(row().unread,false);
    await open();
    untouched("back in the Inbox");
    assert.equal(total(),before,"the service's Inbox number stands");

    store.closeDetail();
    r.clock.t+=60_000;r.fx.deliver("t08",{subject:"Re: Contract draft",text:"A new reply"});
    await store.sync();await flush();
    assert.equal(row().unread,true);
    await open();
    assert.equal(r.calls("mailActions"),1,"a new unread Inbox message is marked");
    store.closeDetail();await open();
    assert.equal(r.calls("mailActions"),1,"once");
    await durable.release();
  }finally{await r.done();}
});

// #2966: the provider's Drafts list names a reply draft under its conversation's id, and its own draft ids carry a colon.
const replyDraft="s:1234567890123456789",ownDraft="s:-1234567890123456789";
const providerDrafts=r=>{
  const t=r.fx.thread("t08");t.messages[0].labelIds=["INBOX","UNREAD"];t.unread=true;
  r.fx.providerDraft(replyDraft,"t08",{subject:"Re: Contract draft",text:"A reply in progress"});
  r.fx.providerDraft(ownDraft,"t-own",{subject:"Own note",text:"A new message"});
};
const draftIds=async mail=>(await mail.threads({folder:"drafts",limit:50})).items.map(x=>x.draftId).sort();
const mailbox=async(r,sync)=>{
  const durable=r.open();
  if(sync)await settleSync(r,durable);
  const store=createMailStore({adapterFor:id=>durable.adapterFor(id),settleMs:0,cache:createMailCache(()=>r.clock.t),now:()=>r.clock.t});
  const flush=async()=>{for(let i=0;i<40;i++)await new Promise(done=>setTimeout(done,2));};
  const go=async id=>{await store.setPlace({kind:"folder",id});await flush();};
  return {durable,store,flush,go};
};
for(const sync of [true,false])test(`drafts: the provider's Drafts list leaves the conversation as it was, and its drafts open by their own ids, after a restart too (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    providerDrafts(r);
    let durable=r.open();
    if(sync)await settleSync(r,durable);
    const inbox=async mail=>{const x=(await mail.threads({folder:"inbox",limit:50})).items.find(x=>x.threadId==="t08");return x&&[x.count,x.unread,x.draftId,x.subject];};
    let mail=durable.adapterFor("acct-a");
    const conversation=await inbox(mail);
    assert.deepEqual(conversation.slice(0,3),[3,true,undefined]);
    assert.deepEqual(await draftIds(mail),[ownDraft,replyDraft]);
    assert.deepEqual(await inbox(mail),conversation);
    assert.equal((await mail.getDraft(ownDraft)).subject,"Own note");
    await durable.release();
    durable=r.open();mail=durable.adapterFor("acct-a");
    assert.deepEqual(await inbox(mail),conversation,"after a restart");
    assert.deepEqual(await draftIds(mail),[ownDraft,replyDraft]);
  }finally{await r.done();}
});

for(const sync of [true,false])test(`drafts: discards made in the provider app leave the Drafts page and the conversation, down to a confirmed empty list (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    providerDrafts(r);
    const {durable,store,flush,go}=await mailbox(r,sync);
    const listed=()=>store.state.items.map(x=>x.draftId).sort();
    const discard=async id=>{r.fx.providerDiscard(id);r.clock.t+=60_000;await store.sync();await flush();};
    const conversation=()=>{const x=store.state.items.find(x=>x.threadId==="t08");return [x.count,x.unread,x.labelIds.includes("DRAFT"),x.draftId];};
    await store.init();await flush();
    await go("drafts");
    assert.deepEqual(listed(),[ownDraft,replyDraft]);
    await discard(ownDraft);
    assert.deepEqual(listed(),[replyDraft]);
    await go("inbox");
    assert.deepEqual(conversation(),[3,true,true,undefined],"the conversation still holds its draft");
    await go("drafts");
    await discard(replyDraft);
    assert.deepEqual([listed(),store.state.list,store.state.listError,store.state.stale],[[],"idle","",false]);
    await go("inbox");
    assert.deepEqual(conversation(),[2,true,false,undefined],"no draft left, and still unread");
    assert.ok(!(await durable.adapterFor("acct-a").detail("t08")).messages.some(m=>m.labelIds.includes("DRAFT")));
    await durable.release();
    const again=r.open();
    assert.deepEqual(await draftIds(again.adapterFor("acct-a")),[],"after a restart");
    await again.release();
  }finally{await r.done();}
});

for(const sync of [true,false])test(`drafts: a discard the change feed never reported is gone once the saved list is a few minutes old, and offline the saved list is marked saved (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    providerDrafts(r);
    const durable=r.open();
    if(sync)await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    assert.deepEqual(await draftIds(mail),[ownDraft,replyDraft]);
    r.fx.providerDiscard(ownDraft);r.fx.state.log.pop();
    r.clock.t+=4*60_000;
    assert.deepEqual(await draftIds(mail),[replyDraft]);
    r.fx.controls.offline=true;r.clock.t+=4*60_000;
    const saved=await mail.threads({folder:"drafts",limit:50});
    assert.deepEqual([saved.items.map(x=>x.draftId),saved.stale],[[replyDraft],true]);
    await durable.release();
  }finally{await r.done();}
});

// The Resume pointers the page keeps, as the saved copy sees them.
const pointers=()=>{const held=new Map();return {held:()=>[...held].map(([draftId,threadId])=>({draftId,threadId})),drop:(_,id)=>{held.delete(id);},park:(id,threadId)=>held.set(id,threadId),ids:()=>[...held.keys()].sort()};};
const keptReply="s:2234567890123456789",laggingDraft="s:3234567890123456789";
for(const sync of [true,false])for(const how of ["change feed","Drafts list"])test(`drafts: a reply discarded elsewhere and found by the ${how} is gone offline with its Resume pointer, and nothing else is retired (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    providerDrafts(r);
    r.fx.providerDraft(keptReply,"t08",{subject:"Re: Contract draft",text:"Another reply"});
    // Gmail has this one, though no list shows it yet.
    r.fx.providerDraft(laggingDraft,"t-lag",{subject:"Just written",text:"Not listed yet"});r.fx.state.threads.delete("t-lag");
    const park=pointers();park.park(replyDraft,"t08");park.park(keptReply,"t08");park.park(laggingDraft,"t-lag");
    const durable=r.open({pointers:park});
    if(sync)await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    await mail.threads({folder:"drafts",limit:50});
    await mail.detail("t08");
    for(const id of [replyDraft,keptReply,ownDraft])await mail.getDraft(id);
    const seen=r.calls("mailChanges")+r.calls("mailSyncChanges");
    r.fx.providerDiscard(replyDraft);r.fx.providerDiscard(ownDraft);
    if(how==="change feed"){r.clock.t+=60_000;await durable.step("acct-a");assert.ok(r.calls("mailChanges")+r.calls("mailSyncChanges")>seen);}
    else{r.fx.state.log.splice(-2);r.clock.t+=4*60_000;assert.deepEqual(await draftIds(mail),[keptReply]);}
    assert.deepEqual(park.ids(),[keptReply,laggingDraft]);
    r.fx.controls.offline=true;
    await assert.rejects(mail.getDraft(replyDraft));
    if(how==="Drafts list")await assert.rejects(mail.getDraft(ownDraft));
    assert.equal((await mail.getDraft(keptReply)).draftId,keptReply,"what is still in Gmail opens offline");
    await durable.release();
    const again=r.open({pointers:park});
    await assert.rejects(again.adapterFor("acct-a").getDraft(replyDraft),undefined,"after a restart too");
    await again.release();
  }finally{await r.done();}
});

test("drafts: a search over Drafts keeps every page, though its rows are conversations",async()=>{
  const r=await rig({sync:true});
  try{
    for(let i=0;i<32;i++){r.clock.t+=60_000;const t=r.fx.deliver("s"+String(i).padStart(2,"0"),{subject:"Quarterly synthetic",text:"body"});t.labelIds.add("DRAFT");}
    const durable=r.open();
    await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    const q={folder:"drafts",q:"Quarterly",limit:30};
    const first=await mail.threads(q),rest=await mail.threads({...q,cursor:first.nextCursor});
    assert.deepEqual([first.items.length,rest.items.length,rest.nextCursor],[30,2,null]);
    assert.equal(new Set([...first.items,...rest.items].map(x=>x.threadId)).size,32);
    await durable.release();
  }finally{await r.done();}
});

test("drafts: two replies on one conversation with only the discarded one saved here still lose it offline",async()=>{
  for(const sync of [true,false]){
    const r=await rig({sync});
    try{
      providerDrafts(r);
      r.fx.providerDraft(keptReply,"t08",{subject:"Re: Contract draft",text:"Another reply"});
      const park=pointers();park.park(replyDraft,"t08");
      const durable=r.open({pointers:park});
      if(sync)await settleSync(r,durable);
      const mail=durable.adapterFor("acct-a");
      await mail.threads({folder:"inbox",limit:50});
      await mail.detail("t08");
      await mail.getDraft(replyDraft);
      r.fx.providerDiscard(replyDraft);
      r.clock.t+=60_000;await durable.step("acct-a");
      assert.deepEqual(park.ids(),[],sync?"mirror":"direct");
      await durable.release();
      r.fx.controls.offline=true;
      const again=r.open({pointers:park});
      await assert.rejects(again.adapterFor("acct-a").getDraft(replyDraft),undefined,sync?"mirror":"direct");
      await again.release();
    }finally{await r.done();}
  }
});

test("drafts: a read that answers after the draft was confirmed gone restores nothing",async()=>{
  for(const sync of [true,false]){
    const r=await rig({sync});
    try{
      providerDrafts(r);
      const park=pointers();park.park(replyDraft,"t08");
      let release,held=false,armed=false;
      const slow=new Promise(done=>{release=done;});
      const durable=r.open({pointers:park,late:async op=>{if(armed&&op==="mailDraftGet"&&!held){held=true;await slow;}}});
      if(sync)await settleSync(r,durable);
      const mail=durable.adapterFor("acct-a");
      await mail.threads({folder:"inbox",limit:50});
      await mail.detail("t08");
      armed=true;
      const reading=mail.getDraft(replyDraft);
      reading.catch(()=>{});
      for(let i=0;i<50&&!held;i++)await wait();
      assert.ok(held);
      r.fx.providerDiscard(replyDraft);
      r.clock.t+=60_000;await durable.step("acct-a");
      release();
      await assert.rejects(reading,e=>e.code==="not-found",sync?"mirror":"direct");
      await durable.release();
      r.fx.controls.offline=true;
      const again=r.open({pointers:park});
      await assert.rejects(again.adapterFor("acct-a").getDraft(replyDraft),undefined,"after a restart");
      await again.release();
    }finally{await r.done();}
  }
});

for(const sync of [true,false])test(`drafts: a confirmation that fails once is asked again after the change position moved on and a restart (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    providerDrafts(r);
    const park=pointers();park.park(replyDraft,"t08");
    let fail=false;
    const answer=op=>{if(fail&&op==="mailDraftGet"){fail=false;return {status:503,body:{error:"unavailable"}};}};
    let durable=r.open({pointers:park,answer});
    if(sync)await settleSync(r,durable);
    await durable.adapterFor("acct-a").threads({folder:"inbox",limit:50});
    await durable.adapterFor("acct-a").getDraft(replyDraft);
    r.fx.providerDiscard(replyDraft);
    fail=true;
    r.clock.t+=60_000;await durable.step("acct-a");
    assert.equal(fail,false,"the confirmation was asked and failed");
    assert.deepEqual(park.ids(),[replyDraft],"an outage retires nothing");
    r.fx.controls.offline=true;
    r.clock.t+=60_000;await durable.step("acct-a");
    assert.equal((await durable.adapterFor("acct-a").getDraft(replyDraft)).draftId,replyDraft,"not yet confirmed, so it still opens");
    await durable.release();
    r.fx.controls.offline=false;
    durable=r.open({pointers:park,answer});
    r.clock.t+=60_000;await durable.step("acct-a");
    assert.deepEqual(park.ids(),[],"confirmed by the next sync, though nothing changed since");
    const asked=r.calls("mailDraftGet");
    for(let i=0;i<3;i++){r.clock.t+=60_000;await durable.step("acct-a");}
    assert.equal(r.calls("mailDraftGet"),asked,"and not asked again");
    await durable.release();
    r.fx.controls.offline=true;
    const again=r.open({pointers:park});
    await assert.rejects(again.adapterFor("acct-a").getDraft(replyDraft));
    await again.release();
  }finally{await r.done();}
});

for(const sync of [true,false])test(`drafts: a slow background retry or editor read never overwrites a newer save, on disk or for the editor (${sync?"mirror":"direct"})`,async()=>{
  for(const reader of ["background retry","editor read"]){
    const r=await rig({sync});
    try{
      providerDrafts(r);
      r.fx.providerDraft(keptReply,"t08",{subject:"Re: Contract draft",text:"Other reply"});
      let fail=false,armed=false,held=false,release;
      const gate=new Promise(done=>{release=done;});
      const durable=r.open({
        answer:op=>{if(fail&&op==="mailDraftGet"){fail=false;return {status:503,body:{error:"unavailable"}};}},
        late:async op=>{if(armed&&op==="mailDraftGet"){armed=false;held=true;await gate;}}});
      if(sync)await settleSync(r,durable);
      const mail=durable.adapterFor("acct-a");
      await mail.threads({folder:"inbox",limit:50});
      await mail.getDraft(replyDraft);await mail.getDraft(keptReply);
      let reading;
      if(reader==="background retry"){
        // Saved again elsewhere, and the first check of it fails: the next sync asks again, slowly.
        r.fx.providerDiscard(replyDraft);r.fx.providerDraft(replyDraft,"t08",{subject:"Re: Contract draft",text:"Saved elsewhere"});
        fail=true;r.clock.t+=60_000;await durable.step("acct-a");
        assert.equal(fail,false,"the check failed once");
        armed=true;r.clock.t+=60_000;reading=durable.step("acct-a");
      }else{armed=true;reading=mail.getDraft(replyDraft);}
      for(let i=0;i<50&&!held;i++)await wait();
      assert.ok(held,reader);
      const d=r.fx.state.drafts.get(replyDraft);
      await mail.patchDraft(replyDraft,"d"+d.revision,{text:"Newer words"},"00000000-0000-4000-8000-0000000000aa");
      release();
      const got=await reading;
      if(reader==="editor read")assert.equal(got.text,"Newer words","the editor gets the saved text");
      await durable.release();
      r.fx.controls.offline=true;
      const again=r.open().adapterFor("acct-a");
      assert.equal((await again.getDraft(replyDraft)).text,"Newer words",reader+" offline after a restart");
      assert.equal((await again.getDraft(keptReply)).text,"Other reply","the other reply is untouched");
    }finally{await r.done();}
  }
});

for(const sync of [true,false])test(`drafts: an older read never overwrites what a later successful read brought, in either arrival order, and offline shows the newer text (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    providerDrafts(r);
    r.fx.providerDraft(keptReply,"t08",{subject:"Re: Contract draft",text:"Other reply"});
    let holding=0,fail=false,down=false;
    const gates=[];
    const durable=r.open({
      answer:op=>{if(op!=="mailDraftGet")return;if(fail){fail=false;return {status:503,body:{error:"unavailable"}};}if(down){down=false;return {status:404,body:{error:"missing"}};}},
      late:async op=>{if(holding&&op==="mailDraftGet"){holding--;await new Promise(done=>gates.push(done));}}});
    if(sync)await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    await mail.threads({folder:"inbox",limit:50});
    await mail.getDraft(replyDraft);await mail.getDraft(keptReply);
    // Saved again in another app: what Gmail holds from now on.
    const resave=text=>{r.fx.providerDiscard(replyDraft);r.fx.providerDraft(replyDraft,"t08",{subject:"Re: Contract draft",text});};
    const held=async start=>{const n=gates.length;holding=1;const promise=start();for(let i=0;i<50&&gates.length===n;i++)await wait();assert.equal(gates.length,n+1,"held");return {promise,release:gates[n]};};
    // What a restart would find with Gmail out of reach: a second copy over the same files.
    const offlineText=async()=>{await (await durable.peek("acct-a")).flush();r.fx.controls.offline=true;const other=r.open();const got=await other.adapterFor("acct-a").getDraft(replyDraft);await other.release();r.fx.controls.offline=false;return got.text;};
    const step=()=>{r.clock.t+=60_000;return durable.step("acct-a");};

    // A slow background retry, then the editor opens a newer outside edit.
    resave("Saved elsewhere");fail=true;await step();
    const retry=await held(step);
    resave("Newer words");
    assert.equal((await mail.getDraft(replyDraft)).text,"Newer words");
    retry.release();await retry.promise;
    assert.equal(await offlineText(),"Newer words","after the slow retry");

    // Two editor reads, the older answering last: its caller gets the newer text too.
    resave("Third");const older=await held(()=>mail.getDraft(replyDraft));
    resave("Fourth");
    assert.equal((await mail.getDraft(replyDraft)).text,"Fourth");
    older.release();
    assert.equal((await older.promise).text,"Fourth");
    assert.equal(await offlineText(),"Fourth","the older editor read answered last");

    // Both held, answering in request order: the later request still wins.
    resave("Fifth");const first=await held(()=>mail.getDraft(replyDraft));
    resave("Sixth");const second=await held(()=>mail.getDraft(replyDraft));
    first.release();await first.promise;second.release();
    assert.equal((await second.promise).text,"Sixth");
    assert.equal(await offlineText(),"Sixth","the slower later request wins");

    // A later read that fails replaces nothing: the earlier success is still kept.
    resave("Seventh");const slow=await held(()=>mail.getDraft(replyDraft));
    fail=true;
    assert.equal((await mail.getDraft(replyDraft)).text,"Sixth","an outage answers from the copy");
    slow.release();
    assert.equal((await slow.promise).text,"Seventh");
    assert.equal(await offlineText(),"Seventh","a failure is not a newer answer");

    // A late "missing" from an older request does not undo a newer success.
    down=true;const stale=await held(()=>mail.getDraft(replyDraft));
    assert.equal((await mail.getDraft(replyDraft)).text,"Seventh");
    stale.release();
    assert.equal((await stale.promise).text,"Seventh");
    assert.equal(await offlineText(),"Seventh");
    assert.equal((await mail.getDraft(keptReply)).text,"Other reply","the other reply is untouched");
    await durable.release();
  }finally{await r.done();}
});

test("drafts: a 404 that does not say the draft is missing retires nothing",async()=>{
  const r=await rig({sync:false});
  try{
    providerDrafts(r);
    const park=pointers();park.park(replyDraft,"t08");
    let lost=false;
    const durable=r.open({pointers:park,answer:op=>lost&&op==="mailDraftGet"?{status:404,body:{error:"not_found"}}:undefined});
    const mail=durable.adapterFor("acct-a");
    await mail.getDraft(replyDraft);
    lost=true;
    await assert.rejects(mail.getDraft(replyDraft),e=>e.code==="not-found");
    await mail.detail("t08");
    assert.deepEqual(park.ids(),[replyDraft]);
    lost=false;r.fx.controls.offline=true;
    assert.equal((await mail.getDraft(replyDraft)).draftId,replyDraft,"the saved copy still opens");
    await durable.release();
  }finally{await r.done();}
});

// 32 provider drafts, the mirrored Drafts list on screen with its first page, and one of the rest saved again behind it.
async function pagedDrafts(r,options){
  for(let i=0;i<32;i++){r.clock.t+=60_000;r.fx.providerDraft("s:"+(100+i),"d"+String(i).padStart(2,"0"),{subject:"Draft "+i,text:"text"});}
  const durable=r.open(options);
  await settleSync(r,durable);
  const store=createMailStore({adapterFor:id=>durable.adapterFor(id),settleMs:0,cache:createMailCache(()=>r.clock.t),now:()=>r.clock.t});
  const flush=async()=>{for(let i=0;i<40;i++)await new Promise(done=>setTimeout(done,2));};
  await store.init();await flush();
  await store.setPlace({kind:"folder",id:"drafts"});await flush();
  assert.equal(store.state.items.length,30);
  const resave=()=>{r.clock.t+=60_000;r.fx.providerDiscard("s:100");r.fx.providerDraft("s:100","d00",{subject:"Saved again",text:"newer"});};
  return {durable,store,flush,resave};
}

test("drafts: Load More after a draft was saved again reads the list once from page one and keeps every draft once",async()=>{
  const r=await rig({sync:true});
  try{
    const {durable,store,flush,resave}=await pagedDrafts(r);
    resave();
    const before=r.calls("mailSyncThreads");
    await store.more();await flush();
    const ids=store.state.items.map(x=>x.draftId);
    assert.deepEqual([ids.length,new Set(ids).size,ids[0],store.state.items[0].subject],[32,32,"s:100","Saved again"]);
    assert.deepEqual([store.state.list,store.state.listError,store.state.nextCursor],["idle","",null]);
    assert.equal(r.calls("mailSyncThreads")-before,3,"the refused page, page one and page two");
    await durable.release();
  }finally{await r.done();}
});

test("drafts: a list that keeps changing is read again only once, and the rows on screen stay",async()=>{
  const r=await rig({sync:true});
  try{
    let refuse=false;
    const {durable,store,flush,resave}=await pagedDrafts(r,{answer:(op,input)=>refuse&&op==="mailSyncThreads"&&input.cursor?{status:409,body:{error:"stale_cursor"}}:undefined});
    const shown=store.state.items.map(x=>x.draftId);
    resave();refuse=true;
    const before=r.calls("mailSyncThreads");
    await store.more();await flush();
    assert.deepEqual(store.state.items.map(x=>x.draftId),shown);
    assert.equal(store.state.list,"error");
    assert.match(store.state.listError,/changed while it was loading/);
    assert.equal(r.calls("mailSyncThreads")-before,1,"only page one: the answers that refuse never reach the fixture");
    await durable.release();
  }finally{await r.done();}
});

test("drafts: a list left while it is read again is not overwritten by it",async()=>{
  const r=await rig({sync:true});
  try{
    let release,asked=-1;
    const slow=new Promise(done=>{release=done;});
    // The refused page goes through; the reread of page one waits.
    const {durable,store,flush,resave}=await pagedDrafts(r,{hold:async op=>{if(asked>=0&&op==="mailSyncThreads"&&++asked===2)await slow;}});
    resave();asked=0;
    const more=store.more();
    for(let i=0;i<50&&asked<2;i++)await wait();
    assert.equal(asked,2);
    await store.setPlace({kind:"folder",id:"inbox"});await flush();
    release();await more;await flush();
    assert.ok(store.state.items.every(x=>!x.draftId),"the Inbox is on screen");
    assert.equal(store.state.list,"idle");
    await durable.release();
  }finally{await r.done();}
});

test("drafts: two drafts answering one conversation on different pages are both kept and listed",async()=>{
  const r=await rig({sync:false});
  try{
    const row=(draftId,threadId)=>({threadId,messageId:"m-"+draftId.slice(2),revision:"r1",subject:draftId,from:{email:"owner@example.test"},at:"2026-02-01T10:00:00.000Z",labelIds:["DRAFT"],unread:false,starred:false,important:false,snippet:"",hasAttachments:false,count:1,draftId});
    const pages=[[...Array.from({length:29},(_,i)=>row("r-"+String(i).padStart(2,"0"),"f"+String(i).padStart(2,"0"))),row(replyDraft,"t08")],[row(keptReply,"t08")]];
    const durable=r.open({answer:(op,input)=>op==="mailThreads"&&input.folder==="drafts"?{status:200,body:{items:pages[input.cursor?1:0],nextCursor:input.cursor?null:"c1",syncCursor:null,stale:false,fetchedAt:"2026-03-01T10:00:00Z"}}:undefined});
    const store=createMailStore({adapterFor:id=>durable.adapterFor(id),settleMs:0,cache:createMailCache(()=>r.clock.t),now:()=>r.clock.t});
    const flush=async()=>{for(let i=0;i<40;i++)await new Promise(done=>setTimeout(done,2));};
    await store.init();await flush();
    await store.setPlace({kind:"folder",id:"drafts"});await flush();
    assert.equal(store.state.items.length,30);
    await store.more();await flush();
    assert.deepEqual(store.state.items.slice(29).map(x=>x.draftId),[replyDraft,keptReply]);
    await durable.release();
  }finally{await r.done();}
});

// The release before this kept one row per conversation with no status per folder, so its unread was whatever list came last.
for(const sync of [true,false])test(`update: a row the previous release saved from the Sent list is rebuilt, so the Inbox stays unread after update, refresh and restart (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    for(const t of r.fx.state.threads.values()){for(const m of t.messages)m.labelIds=m.labelIds.filter(l=>l!=="UNREAD");t.unread=false;}
    const t=r.fx.thread("t08");t.messages[0].labelIds=["INBOX","UNREAD"];t.messages[1].labelIds=["SENT"];t.labelIds.add("SENT");t.unread=true;
    let durable=r.open();
    if(sync)await settleSync(r,durable);
    await durable.adapterFor("acct-a").threads({folder:"inbox",limit:50});
    await durable.adapterFor("acct-a").labels();
    await durable.release();

    const store=mailboxStore(r.dir,crypto,()=>r.state.session),{lease}=await store.begin();
    let saved=0;
    for(const {name} of await store.list(lease,"acct-a","")){
      if(name!=="meta"&&!name.startsWith("t."))continue;
      const data=JSON.parse(new TextDecoder().decode(await store.read(lease,"acct-a",name)));
      if(name==="meta")data.v=1;
      else for(const [id,row] of Object.entries(data)){
        delete row.f;delete row.m;
        if(id==="t08"){row.t={...row.t,unread:false,labelIds:row.t.labelIds.filter(l=>l!=="UNREAD")};saved++;}
      }
      await store.write(lease,"acct-a",name,new TextEncoder().encode(JSON.stringify(data)));
    }
    assert.equal(saved,1);

    const check=async(mail,when)=>{
      const row=async(folder,q)=>(await mail.threads({folder,limit:50,...(q?{q}:{})})).items.find(x=>x.threadId==="t08");
      assert.equal((await row("inbox"))?.unread,true,"Inbox "+when);
      assert.equal((await row("sent"))?.unread,false,"Sent "+when);
      assert.equal((await row("inbox"))?.unread,true,"Inbox after Sent "+when);
      assert.equal((await row("inbox","is:unread"))?.unread,true,"under Unread "+when);
      assert.equal((await mail.labels()).find(l=>l.id==="INBOX").unread,1,when);
    };
    durable=r.open();
    await check(durable.adapterFor("acct-a"),"after the update");
    if(sync)await settleSync(r,durable);
    await check(durable.adapterFor("acct-a"),"after the background copy");
    await durable.release();
    durable=r.open();
    await check(durable.adapterFor("acct-a"),"after a restart");
    await durable.release();
  }finally{await r.done();}
});

test("counts: the saved numbers are read again after every change made or heard of; an earlier slow read is never kept and callers share one read",async()=>{
  const r=await rig();
  try{
    let gate=null,broken=false;
    const durable=r.open({hold:op=>{if(broken&&op==="mailLabels")throw new TypeError("offline");},late:op=>op==="mailLabels"?gate:undefined});
    await settleSync(r,durable);
    const mail=durable.adapterFor("acct-a");
    const inbox=list=>list.find(l=>l.id==="INBOX").unread;
    const asked=()=>r.calls("mailLabels");
    const [first,second]=await Promise.all([mail.labels(),mail.labels()]);
    assert.equal(asked(),1,"one shared read");
    assert.equal(r.calls("mailSyncLabels"),0,"Gmail's own counts, not the saved mirror's");
    assert.equal(inbox(second),inbox(first));
    await mail.labels();
    assert.equal(asked(),1,"a fresh copy is used");
    let count=inbox(first);
    const act=async(action,id,change)=>{
      const thread=r.fx.thread(id),before=asked();
      const [done]=await mail.act([{threadId:id,expectedRevision:"t"+thread.revision}],action);
      assert.equal(done.status,"applied",action);
      const now=await mail.labels();
      assert.equal(asked(),before+1,action+" reads again");
      assert.equal(inbox(now),count+=change,action);
    };
    await act("read","t01",-1);
    await act("archive","t03",-1);
    await act("trash","t05",-1);
    await act("restore","t05",1);
    await act("inbox","t03",1);
    await act("spam","t09",0);

    // Heard of through the change feed.
    const {syncCursor}=await mail.threads({folder:"inbox",limit:10});
    r.clock.t+=60_000;r.fx.deliver("n0001",{subject:"Synthetic arrival",text:"body"});
    await mail.changes(syncCursor);
    assert.equal(inbox(await mail.labels()),count+=1,"sync");

    // A read that was answered before a later change is not kept.
    let release;gate=new Promise(res=>{release=res;});
    await mail.act([{threadId:"n0001",expectedRevision:"t"+r.fx.thread("n0001").revision}],"read");
    const pending=asked();
    const slow=mail.labels();
    while(asked()===pending)await wait();
    await mail.act([{threadId:"n0001",expectedRevision:"t"+r.fx.thread("n0001").revision}],"unread");
    gate=null;release();
    await slow;
    const before=asked();
    assert.equal(inbox(await mail.labels()),count,"the later change is counted");
    assert.equal(asked(),before+1);

    // After a change, a failed read says unknown rather than an old number.
    broken=true;
    await mail.act([{threadId:"n0001",expectedRevision:"t"+r.fx.thread("n0001").revision}],"read");
    const unknown=await mail.labels();
    assert.equal(inbox(unknown),null);
    assert.ok(unknown.some(l=>l.id==="INBOX"),"the names stay");
    await durable.release();
  }finally{await r.done();}
});

test("counts: after a restart the saved number is shown first and replaced when Gmail answers",async()=>{
  const r=await rig();
  try{
    let durable=r.open();
    await settleSync(r,durable);
    const kept=(await durable.adapterFor("acct-a").labels()).find(l=>l.id==="INBOX").unread;
    await durable.release();
    r.clock.t+=60_000;r.fx.deliver("n0001",{subject:"Synthetic arrival",text:"body"});
    durable=r.open();
    const store=createMailStore({adapterFor:id=>durable.adapterFor(id),settleMs:0,now:()=>r.clock.t});
    const seen=[];store.subscribe(()=>{const n=store.state.labels.find(l=>l.id==="INBOX")?.unread;if(n!==undefined&&n!==seen.at(-1))seen.push(n);});
    await store.init();
    for(let i=0;i<50&&seen.at(-1)!==kept+1;i++)await new Promise(done=>setTimeout(done,5));
    assert.deepEqual(seen,[kept,kept+1]);
    await durable.release();
  }finally{await r.done();}
});

// The number is Gmail's unread Inbox messages: never conversations, never the rows that happen to be loaded.
for(const sync of [true,false])test(`counts: 13 unread messages in five conversations on two pages stay Gmail's number through open, Archive, Trash, Undo, late and failed reads (${sync?"mirror":"direct"})`,async()=>{
  const r=await rig({sync});
  try{
    r.fx.controls.revisionOnApplied=true;
    for(const t of r.fx.state.threads.values()){for(const m of t.messages)m.labelIds=m.labelIds.filter(l=>l!=="UNREAD");t.unread=false;}
    for(const [id,n] of [["u1",5],["u2",4],["u3",3],["u4",2],["u5",2]])for(let i=0;i<n;i++){r.clock.t+=60_000;r.fx.deliver(id,{subject:"Synthetic "+id,text:"body "+i});}
    // Mixed labels: an archived sibling, a starred read one, a binned sibling and unread spam are not Inbox unread messages.
    r.fx.thread("u1").messages[0].labelIds=["UNREAD"];
    const u2=r.fx.thread("u2");u2.starred=true;u2.labelIds.add("STARRED");u2.messages[0].labelIds=["INBOX","STARRED"];
    r.fx.thread("u5").messages[0].labelIds=["TRASH","UNREAD"];
    const spam=r.fx.thread("t23");spam.messages[0].labelIds.push("UNREAD");spam.unread=true;
    const truth=()=>[...r.fx.state.threads.values()].flatMap(t=>t.messages).filter(m=>["UNREAD","INBOX"].every(l=>m.labelIds.includes(l))&&!m.labelIds.includes("TRASH")&&!m.labelIds.includes("SPAM")).length;
    assert.equal(truth(),13);

    let gate=null,broken=false;
    const durable=r.open({hold:op=>{if(broken&&op==="mailLabels")throw new TypeError("offline");},late:op=>op==="mailLabels"?gate:undefined});
    if(sync)await settleSync(r,durable);
    const store=createMailStore({adapterFor:id=>durable.adapterFor(id),pageSize:3,settleMs:0,cache:createMailCache(()=>r.clock.t),now:()=>r.clock.t});
    const flush=async()=>{for(let i=0;i<60;i++)await new Promise(done=>setTimeout(done,2));};
    const count=()=>store.state.labels.find(l=>l.id==="INBOX")?.unread;
    await store.init();await flush();
    assert.equal(count(),13);
    await store.setUnreadOnly(true);await flush();
    assert.equal(visibleItems(store.state).length,3,"one page");
    assert.equal(count(),13,"not the loaded rows");
    await store.more();await flush();
    assert.deepEqual(visibleItems(store.state).map(t=>t.threadId),["u5","u4","u3","u2","u1"]);
    assert.equal(count(),13,"not the conversations");
    const starred=(await durable.adapterFor("acct-a").threads({folder:"starred",limit:30})).items.find(t=>t.threadId==="u2");
    assert.equal(starred.unread,false,"only its read message is starred");
    await store.setUnreadOnly(false);await store.more();await flush();

    const step=async(what,expected)=>{await flush();assert.equal(truth(),expected,what+" (service)");assert.equal(count(),expected,what);};
    await store.open("u1",undefined,{markRead:true});await step("open",9);
    await store.act("archive",["u2"]);await step("Archive",6);
    const trashed=await store.act("trash",["u3"]);await step("Trash",3);
    await store.undo(trashed.undo);await step("Undo",6);

    // An answer asked before a later change never lands after it.
    let release;gate=new Promise(res=>{release=res;});
    await store.act("read",["u4"]);await flush();
    await store.act("read",["u5"]);
    const seen=[];const stop=store.subscribe(()=>seen.push(count()));
    gate=null;release();
    await step("after a late answer",3);
    assert.ok(!seen.includes(4),"the number from before the last change never shows: "+seen);
    stop();

    r.clock.t+=60_000;r.fx.deliver("n1",{subject:"Synthetic arrival",text:"body"});
    await store.sync();await step("a new arrival",4);

    broken=true;
    await store.act("read",["n1"]);await flush();
    assert.equal(count(),null,"unknown, never an old or a guessed number");
    broken=false;r.clock.t+=60_000;
    await store.sync();await step("read again on the next sync",3);
    await store.more();await store.act("read",["u3"]);await step("zero",0);
    await durable.release();
  }finally{await r.done();}
});
