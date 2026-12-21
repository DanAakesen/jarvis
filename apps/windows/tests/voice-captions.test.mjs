import test from "node:test";
import assert from "node:assert/strict";
import {inputCaptions} from "../src/chat/voice-captions.ts";

const frame=(kind,text,itemId="one",eventId)=>({type:"jarvis.voice.input_transcript."+kind,itemId,eventId,
  [kind==="delta"?"delta":"transcript"]:text});
test("provisional words replace only the display, committed words append once and final wins",()=>{
  const {receive}=inputCaptions();
  assert.equal(receive(frame("intermediate","Go two")),"Go two");
  assert.equal(receive(frame("intermediate","Go to")),"Go to");
  const first=frame("delta","Go ","one","e1");
  assert.equal(receive(first),"Go ");
  assert.equal(receive(first),undefined);
  assert.equal(receive(frame("intermediate","Go home")),"Go home");
  assert.equal(receive(frame("delta","home")),"Go home");
  assert.equal(receive(frame("completed","Go home.")),"Go home.");
  for(const kind of ["delta","completed","intermediate"])assert.equal(receive(frame(kind,"late")),undefined);
});
test("late input cannot replace another turn or interrupt playback, barge-in retains committed prefix",()=>{
  const {receive,retire}=inputCaptions();
  receive(frame("delta","old"));
  receive(frame("intermediate","new","two"));
  assert.equal(receive(frame("completed","old")),undefined);
  retire();
  assert.equal(receive(frame("delta","late","two")),undefined);
  assert.equal(receive(frame("intermediate","Stop","three"),true),undefined);
  assert.equal(receive(frame("delta","Stop ","three"),true),undefined);
  assert.equal(receive(frame("delta","now","three"),false),"Stop now");
  assert.equal(receive(frame("completed","Stop now","three"),true),undefined);
  assert.equal(receive(frame("intermediate","late","three")),undefined);
});
