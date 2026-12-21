import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {joinPassage,plainDraft,verifiedPassage} from "../src/chat/draft-handoff.ts";

// The backend writes `${draft}\n\n${passage}` and marks that one revision with the passage's UTF-8 SHA-256.
const digest=text=>createHash("sha256").update(text,"utf8").digest("hex");
const base={text:"Book the dentist",revision:4};
const passage="Æblegrød på 5 møder — «ok» 🙂";
const remote={text:`${base.text}\n\n${passage}`,revision:5};
const marker={id:"stop-1",baseRevision:4,digest:digest(passage)};

test("a marker is trusted only when the base, the next revision, the text and the UTF-8 digest all match",async()=>{
  assert.deepEqual(await verifiedPassage(base,remote,marker),{id:"stop-1",passage});
  assert.deepEqual(await verifiedPassage({text:"",revision:4},{text:passage,revision:5},marker),{id:"stop-1",passage});
  assert.deepEqual(await verifiedPassage({text:"  \n",revision:4},{text:passage,revision:5},marker),{id:"stop-1",passage});
  for(const [name,args] of [
    ["no marker",[base,remote,undefined]],
    ["not an object",[base,remote,"stop-1"]],
    ["empty id",[base,remote,{...marker,id:""}]],
    ["revision as text",[base,remote,{...marker,baseRevision:"4"}]],
    ["short digest",[base,remote,{...marker,digest:marker.digest.slice(1)}]],
    ["upper-case digest",[base,remote,{...marker,digest:marker.digest.toUpperCase()}]],
    ["digest of other words",[base,remote,{...marker,digest:digest("something else")}]],
    ["digest of the whole draft",[base,remote,{...marker,digest:digest(remote.text)}]],
    ["marker for another base revision",[base,remote,{...marker,baseRevision:3}]],
    ["draft not the next revision",[base,{...remote,revision:6},marker]],
    ["a base that moved on",[{...base,revision:5},{...remote,revision:6},marker]],
    ["text that does not start with the base",[{...base,text:"Book the dentist!"},remote,marker]],
    ["no blank line after the base",[base,{...remote,text:`${base.text}\n${passage}`},marker]],
    ["a passage plus a later edit",[base,{...remote,text:`${remote.text} and the bank`},marker]],
    ["nothing after the blank line",[base,{...remote,text:`${base.text}\n\n`},marker]],
    ["no base",[null,remote,marker]],
  ])assert.equal(await verifiedPassage(...args),null,name);
});

test("an unsent edit joins the passage once, and anything uncertain stays a conflict",()=>{
  const proof={id:"stop-1",passage};
  const local="Book the dentist and bring the card";
  assert.equal(joinPassage(local,base,remote,proof,[]),`${local}\n\n${passage}`);
  // An edit that no longer continues the text the passage was added to (a cleared box, another recipient) would put the passage into a different message.
  assert.equal(joinPassage("",{text:"Old",revision:4},remote,proof,[]),null);
  assert.equal(joinPassage("Mail to Bo: book the dentist",base,remote,proof,[]),null);
  assert.equal(joinPassage("Book the dentist and bring the card",base,remote,proof,[],true),null);
  // The same stop never joins twice, and words Dan already has in the box are his own, not this stop.
  assert.equal(joinPassage(local,base,remote,proof,["stop-0","stop-1"]),null);
  assert.equal(joinPassage(`Notes: ${passage}`,base,remote,proof,[]),null);
  // Nothing to join when the box already is the server's draft or the draft Dan last saw.
  assert.equal(joinPassage(remote.text,base,remote,proof,[]),null);
  assert.equal(joinPassage(base.text,base,remote,proof,[]),null);
  assert.equal(joinPassage("x".repeat(20000),base,remote,proof,[]),null);
});

test("a kept or saved draft never carries the marker",()=>{
  assert.deepEqual(plainDraft({...remote,handoff:marker}),remote);
  assert.deepEqual(Object.keys(plainDraft({...remote,handoff:marker})).sort(),["revision","text"]);
});
