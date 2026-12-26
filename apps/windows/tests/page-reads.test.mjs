import test from "node:test";
import assert from "node:assert/strict";
import {PageReads} from "../src/ui/page-reads.ts";
const valid=Number.isFinite;
test("a report can paint on return, but still fetches fresh data and never crosses accounts or periods",async()=>{
  let now=0;
  const reads=new PageReads("owner",()=>now);
  const key=reads.key("owner","usage","month");
  await reads.read(key,async()=>1,valid);
  const refresh=reads.read(key,async()=>2,valid);
  assert.equal(reads.peek(key,valid),1);
  assert.equal(reads.peek(reads.key("owner","usage","week"),valid),undefined);
  assert.equal(reads.peek(reads.key("other","usage","month"),valid),undefined);
  assert.equal(reads.peek(key,Array.isArray),undefined);
  assert.equal(await refresh,2);
  assert.equal(reads.peek(key,valid),2);
  now=60001;
  assert.equal(reads.peek(key,valid),undefined);
  assert.equal(reads.key("owner","azureBill","{}")!=="",true);
  const bill=reads.key("owner","azureBill","month");
  await reads.read(bill,async()=>7,valid);
  now=60001+4*60000;
  assert.equal(reads.peek(bill,valid),undefined);
  assert.equal(reads.peek(bill,valid,5*60000),7);
  now=60001+6*60000;
  assert.equal(reads.peek(bill,valid,5*60000),undefined);
  for(const name of ["settings","deploymentOptions","models","activity","calendarEvent","locationCurrent","note","saveEvent"])
    assert.equal(reads.key("owner",name,"{}"),"");
});
test("concurrent mounts share a read and a forced refresh supersedes a delayed response",async()=>{
  const reads=new PageReads("owner");
  const key=reads.key("owner","calendar","week");
  const deferred=Promise.withResolvers();
  const first=reads.read(key,()=>deferred.promise,valid);
  assert.equal(reads.read(key,()=>assert.fail("duplicate"),valid),first);
  await reads.read(key,async()=>3,valid,true);
  deferred.resolve(1);
  await first;
  assert.equal(reads.peek(key,valid),3);
  await assert.rejects(reads.read(key,async()=>{throw Error("offline")},valid));
  assert.equal(reads.peek(key,valid),undefined);
  await reads.read(key,async()=>null,valid);
  assert.equal(reads.peek(key,valid),undefined);
});
test("the session holds at most 48 report keys",async()=>{
  const reads=new PageReads("owner");
  for(let i=0;i<49;i++)await reads.read(reads.key("owner","calendar",String(i)),async()=>i,valid);
  assert.equal(reads.peek("calendar:0",valid),undefined);
  assert.equal(reads.peek("calendar:48",valid),48);
});
test("Factory and the sleep goal stay readable on return and after a failed read, per account",async()=>{
  let now=0;
  const reads=new PageReads("owner",()=>now);
  for(const operation of ["factoryProjects","factoryBoard","factoryTask","factoryTaskStatus","factoryCleanup","sleepTarget"]){
    const key=reads.key("owner",operation,"{}");
    await reads.read(key,async()=>1,valid);
    now+=3600000;
    await assert.rejects(reads.read(key,async()=>{throw Error("offline")},valid));
    assert.equal(reads.peek(key,valid),1,operation);
    await reads.read(key,async()=>null,valid);
    assert.equal(reads.peek(key,valid),1,operation);
    await reads.read(key,async()=>2,valid);
    assert.equal(reads.peek(key,valid),2,operation);
    assert.equal(reads.peek(reads.key("other",operation,"{}"),valid),undefined);
  }
});
test("hooks refreshing together share one forced read and a later refresh asks again",async()=>{
  const reads=new PageReads("owner");
  const key=reads.key("owner","factoryBoard","{}");
  const slow=Promise.withResolvers();
  const first=reads.read(key,()=>slow.promise,valid,true);
  assert.equal(reads.read(key,()=>assert.fail("duplicate"),valid,true),first);
  await Promise.resolve();
  assert.equal(reads.read(key,()=>assert.fail("duplicate"),valid),first);
  assert.equal(await reads.read(key,async()=>2,valid,true),2);
  slow.resolve(1);
  await first;
  assert.equal(reads.peek(key,valid),2);
});
test("a held view snapshot belongs to its account only",()=>{
  const reads=new PageReads("owner");
  const kept=reads.hold("owner","floor:a",()=>({}));
  assert.equal(reads.hold("owner","floor:a",()=>assert.fail("made twice")),kept);
  for(const account of ["other",null])assert.notEqual(reads.hold(account,"floor:a",()=>({})),kept);
});
test("per-task Factory reads do not push other pages' copies out",async()=>{
  const reads=new PageReads("owner");
  const calendar=reads.key("owner","calendar","week");
  await reads.read(calendar,async()=>1,valid);
  for(let i=0;i<60;i++)await reads.read(reads.key("owner","factoryTaskStatus",String(i)),async()=>i,valid);
  assert.equal(reads.peek(calendar,valid),1);
  assert.equal(reads.peek("factoryTaskStatus:0",valid),undefined);
  assert.equal(reads.peek("factoryTaskStatus:59",valid),59);
});
test("after a call ends, Usage is read again and a response from before the end never serves, while the Azure bill stays cached",async()=>{
  let ended=0;
  const reads=new PageReads("owner",()=>0,()=>ended);
  const usage=reads.key("owner","usage","month"),bill=reads.key("owner","azureBill","month");
  await reads.read(usage,async()=>1,valid);
  await reads.read(bill,async()=>7,valid);
  assert.equal(reads.peek(usage,valid),1);
  ended++;
  assert.equal(reads.peek(usage,valid),undefined);
  assert.equal(reads.peek(bill,valid),7);

  const late=Promise.withResolvers();
  const before=reads.read(usage,()=>late.promise,valid);
  ended++;
  const after=reads.read(usage,async()=>3,valid);
  assert.notEqual(after,before);
  assert.equal(await after,3);
  late.resolve(2);
  assert.equal(await before,2);
  assert.equal(reads.peek(usage,valid),3);
  const hold=Promise.withResolvers();
  const next=reads.read(usage,()=>hold.promise,valid,true);
  assert.equal(reads.read(usage,()=>assert.fail("duplicate"),valid),next);
  hold.resolve(4);
  assert.equal(await next,4);
});

test("Factory reuses only complete recent results for this account and project, and retries a failed panel",async()=>{
  let now=0;
  const reads=new PageReads("owner",()=>now);
  const a=reads.key("owner","factoryBoard",'{"project":"a"}'), b=reads.key("owner","factoryBoard",'{"project":"b"}');
  const ok=value=>!!value?.project;
  await reads.read(a,async()=>({project:"a"}),ok);
  assert.equal(reads.recent(a,ok).project,"a");
  assert.equal(reads.recent(b,ok),undefined);
  assert.equal(reads.recent(reads.key("other","factoryBoard",'{"project":"a"}'),ok),undefined);
  await reads.read(b,async()=>({project:"b",stale:true}),ok);
  assert.equal(reads.recent(b,ok),undefined);
  await assert.rejects(reads.read(a,async()=>{throw Error("offline")},ok));
  assert.equal(reads.recent(a,ok),undefined);
  assert.equal(reads.peek(a,ok).project,"a");
  await reads.read(a,async()=>({project:"a"}),ok);
  now=30001;
  assert.equal(reads.recent(a,ok),undefined);
  const status=reads.key("owner","factoryTaskStatus","task");
  await reads.read(status,async()=>1,valid);
  assert.equal(reads.recent(status,valid),undefined,"actions require a status check on this visit");
});

test("a workspace change detaches pending Factory reads and expires hidden reports",async()=>{
  const reads=new PageReads("owner");
  const board=reads.key("owner","factoryBoard","a"), releases=reads.key("owner","factoryReleases","b");
  await reads.read(releases,async()=>2,valid);
  const delayed=Promise.withResolvers();
  const old=reads.read(board,()=>delayed.promise,valid);
  reads.invalidateFactory();
  assert.equal(reads.recent(releases,valid),undefined);
  assert.equal(reads.peek(releases,valid),2);
  await reads.read(board,async()=>3,valid);
  delayed.resolve(1);
  await old;
  assert.equal(reads.recent(board,valid),3);
});

test("Floor and selected task share a status started this visit, never a delayed check from before it",async()=>{
  const reads=new PageReads("owner");
  const key=reads.key("owner","factoryTaskStatus","task");
  const slow=Promise.withResolvers();
  const prior=reads.read(key,()=>slow.promise,valid);
  const visit=reads.sequence;
  assert.equal(reads.statusSince(key,valid,visit),undefined);
  const current=reads.read(key,async()=>2,valid,false,visit);
  assert.equal(reads.read(key,()=>assert.fail("duplicate"),valid,false,visit),current);
  await current;
  slow.resolve(1);
  await prior;
  assert.equal(reads.statusSince(key,valid,visit),2);
  assert.equal(reads.statusSince(key,valid,reads.sequence),undefined);
});

test("a Floor subscriber gets the selected status without a second read, ignoring another project and late responses",async()=>{
  const reads=new PageReads("owner");
  const key=reads.key("owner","factoryTaskStatus",'{"id":"31"}');
  const other=reads.key("owner","factoryTaskStatus",'{"id":"32"}');
  const shown=[];
  const unsubscribe=reads.subscribeStatus(slot=>{
    if(slot===key)shown.push(reads.statusSince(slot,valid,0));
  });
  const slow=Promise.withResolvers();
  await reads.read(key,async()=>1,valid);
  const old=reads.read(key,()=>slow.promise,valid);
  await reads.read(other,async()=>4,valid);
  await reads.read(key,async()=>3,valid,true);
  slow.resolve(2);await old;
  assert.deepEqual(shown.filter(Boolean),[1,3]);
  reads.invalidateFactory();
  assert.equal(reads.statusSince(key,valid,0),undefined);
  unsubscribe();
  await reads.read(key,async()=>5,valid);
  assert.deepEqual(shown.filter(Boolean),[1,3]);
});

test("a confirmed sleep goal survives a pre-save read, the echo and a failed recheck in either order",async()=>{
  for(const early of [true,false]){
    const reads=new PageReads("owner"), key=reads.key("owner","sleepTarget","{}");
    const goal=sleepHours=>({targets:{sleepHours}});
    const ok=value=>typeof value?.targets?.sleepHours==="number";
    await reads.read(key,async()=>goal(7),ok);
    const stale=Promise.withResolvers(),focus=reads.read(key,()=>stale.promise,ok,true);
    const before=reads.sleepRevision;
    reads.invalidateSleep(9);
    reads.invalidateSleep();
    assert.notEqual(before,reads.sleepRevision);
    const check=()=>assert.deepEqual(reads.peek(key,ok),goal(9));
    const settle=async()=>{stale.resolve(goal(7));await focus;check();};
    check();
    if(early)await settle();
    await assert.rejects(reads.read(key,async()=>{throw Error("offline")},ok,true));
    if(!early)await settle();
    check();
    assert.equal(reads.recent(key,ok),undefined);
    assert.equal(reads.peek(reads.key("other","sleepTarget","{}"),ok),undefined);
    await reads.read(key,async()=>goal(8),ok,true);
    assert.deepEqual(reads.peek(key,ok),goal(8));
  }
});

test("only the current settled delivery can fail its Floor row, regardless of completion order",async()=>{
  for(const early of [true,false]){
    const reads=new PageReads("owner"),key=reads.key("owner","factoryTaskStatus","task");
    const old=Promise.withResolvers(),fresh=Promise.withResolvers();
    const first=reads.read(key,()=>old.promise,valid);
    const second=reads.read(key,()=>fresh.promise,valid,true);
    const status=()=>reads.settledStatus(key,valid,0);
    if(early){old.resolve(1);await first;assert.equal(status(),undefined);}
    fresh.resolve(2);await second;
    if(!early){old.resolve(1);await first;}
    assert.equal(status(),2);
    await assert.rejects(reads.read(key,async()=>{throw Error("unavailable")},valid,true));
    assert.equal(status(),null);
    assert.equal(reads.statusSince(key,valid,0),undefined);
    reads.invalidateFactory();
    assert.equal(status(),undefined);
    await reads.read(key,async()=>3,valid,true);
    assert.equal(status(),3);
  }
});

test("ending a session retires pending Floor lists before dependent status checks and invalidates clean-up actions",async()=>{
  const reads=new PageReads("first");
  const cleanup=reads.key("first","factoryCleanup",'{"project":"a"}');
  const data=await reads.read(cleanup,async()=>({items:[]}),Boolean);
  assert.ok(reads.isCurrent(cleanup,data));
  const revision=reads.factoryRevision, pending=Promise.withResolvers();
  const lists=reads.read(reads.key("first","factoryTasks","a"),()=>pending.promise,Array.isArray);
  reads.endSession();
  pending.resolve(["31","32"]);
  const ids=await lists;
  assert.deepEqual(revision===reads.factoryRevision?ids:[],[]);
  assert.equal(reads.isCurrent(cleanup,data),false);
  assert.equal(reads.recent(reads.key("first","factoryTasks","a"),Array.isArray),undefined);
});
