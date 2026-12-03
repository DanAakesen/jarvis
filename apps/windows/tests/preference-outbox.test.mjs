import test from "node:test";
import assert from "node:assert/strict";
import {preferenceOutbox} from "../electron/preference-outbox.mjs";
test("restart repeats identical unacknowledged batches before any new changes",async()=>{
  let state=null, offline=true;const calls=[];
  const opts={read:async()=>structuredClone(state),store:async s=>{state=structuredClone(s);},send:async batch=>{
    calls.push(structuredClone(batch));if(offline)throw new Error("offline");return {appliedSequence:batch.sequence,recentVisits:[]};
  }};
  await assert.rejects(preferenceOutbox(opts).add([{op:"pinNote",path:"Personal/A.md"}]));
  offline=false;
  await preferenceOutbox(opts).add([{op:"unpinNote",path:"Personal/A.md"}]);
  assert.deepEqual(calls[0],calls[1]);assert.equal(calls[2].sequence,2);assert.equal(calls[0].clientId,calls[2].clientId);assert.deepEqual(state.pending,[]);
});
test("sequence gap is retained for recovery",async()=>{
  let state;
  const box=preferenceOutbox({read:async()=>state,store:async v=>{state=v;},send:async()=>({conflict:{expectedSequence:1}})});
  await assert.rejects(box.add([{op:"taskSort",value:"priority"}]),/sequence 1/);assert.equal(state.pending.length,1);
});

test("an incomplete acknowledgement leaves the original sequence available for replay", async()=>{
  let state;
  const box=preferenceOutbox({read:async()=>state,store:async value=>{state=value;},send:async()=>({recentVisits:[]})});
  await assert.rejects(box.add([{op:"noteSort",value:"title"}]),/acknowledge/);
  assert.equal(state.pending[0].sequence,1);
});
