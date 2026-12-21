import {test} from "node:test";
import assert from "node:assert/strict";
import {readQueue} from "../electron/read-queue.mjs";

test("startup bursts use four slots and release at headers",async()=>{
  const queue=readQueue();
  let active=0,peak=0;
  await Promise.all(Array.from({length:20},()=>queue(async()=>{
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    return new Response(new ReadableStream());
  })));
  assert.equal(peak,4);
});
test("429 delays the next read and retries just once",async()=>{
  let clock=0;
  const queue=readQueue({limit:1,now:()=>clock,wait:async delay=>{clock+=delay;}});
  const calls=[];
  await Promise.all([queue(async()=>{
    calls.push(clock);
    return new Response(null,{status:429,headers:{"Retry-After":"2"}});
  }),queue(async()=>{calls.push(clock);return new Response();})]);
  assert.deepEqual(calls,[0,2000,4000]);
});
test("an alone read answers a 429 once and leaves the other reads alone",async()=>{
  let clock=0;
  const queue=readQueue({limit:1,now:()=>clock,wait:async delay=>{clock+=delay;}});
  let alone=0;
  const limited=await queue(async()=>{alone++;return new Response(null,{status:429,headers:{"Retry-After":"29"}});},undefined,{alone:true});
  assert.equal(limited.status,429);
  assert.equal(alone,1);
  assert.equal(limited.headers.get("retry-after"),"29");
  const other=[];
  await queue(async()=>{other.push(clock);return new Response();});
  assert.deepEqual(other,[0]);
});
test("cancelled reads and long cooldowns do not issue another request",async()=>{
  const queue=readQueue({now:()=>0});
  const never=()=>assert.fail("Unexpected read");
  await assert.rejects(queue(never,AbortSignal.abort()));
  await assert.rejects(queue(async()=>new Response(null,{status:429,headers:{"Retry-After":"60"}})),/60 seconds/);
  await assert.rejects(queue(never),/60 seconds/);
});
