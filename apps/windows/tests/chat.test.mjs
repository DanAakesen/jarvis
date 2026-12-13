import test from "node:test";
import assert from "node:assert/strict";
import {
  latestReplyId,
  initialChat,
  sampleConversation,
  previewReply,
  chatTransition as step,
  visibleReplyRows,
  voiceCaption,
  callClock,
} from "../shared/chat.mjs";

test("progress moves a streamed prefix out of the reply without removing answer text or history", () => {
  const saved = { id: "5", role: "assistant", text: "Checking.", historical: true };
  const initial = { ...initialChat, phase: "working", messages: [saved] };
  const stream = (state, text) => step(state, { type: "native-delta", at: "2026-12-03T12:00:00Z", text });
  const progress = { type: "native-progress", text: "Checking." };
  const partial = stream(stream(initial, "  Check"), "ing.");
  const cleared = step(partial, progress);
  assert.deepEqual(cleared.messages, [saved]);
  assert.equal(cleared.phase, "working");
  assert.equal(step(cleared, progress), cleared);
  const mixed = step(stream(partial, "\n\nThe answer mentions Checking."), progress);
  assert.equal(mixed.messages.at(-1).text, "\n\nThe answer mentions Checking.");
  assert.equal(step(mixed, progress), mixed);
});

test("cross-client replies arriving during streaming are delivered once, including a catch-up batch",()=>{
  const row=id=>({id,role:"assistant",text:"Reply "+id,historical:true,at:"2026-12-03T12:00:00Z"});
  let state=step(initialChat,{type:"native-history",messages:[row("10")]});
  state=step(state,{type:"native-message",message:{...row("10"),historical:false}});
  assert.equal(latestReplyId(state.messages),null);
  state=step(state,{type:"native-message",message:{...row("13"),historical:false}});
  state=step(state,{type:"dismiss-reply"});
  state=step(state,{type:"native-patch",patch:{phase:"working"}});
  state=step(state,{type:"native-delta",at:row("13").at,text:"Partial"});
  const batch={type:"native-history",checkpoint:"10",sync:true,messages:["9","10","11","12","13"].map(row)};
  state=step(state,batch);
  assert.deepEqual(state.messages.filter(m=>m.historical===false).map(m=>m.id),["11","12","13"]);
  assert.deepEqual(visibleReplyRows(state).filter(row=>row.kind==="reply"&&row.id!=="streaming").map(row=>row.id),["11","12"]);
  assert.equal(step(state,batch).request,state.request);
});

test("catch-up notifies a reply even when the next question is already persisted",()=>{
  const row=(id,role)=>({id,role,text:"sample",historical:true,at:"2026-12-02T09:00:00Z"});
  const first=step(initialChat,{type:"native-history",messages:[row("1","assistant")]});
  assert.equal(latestReplyId(first.messages),null);
  const batch={type:"native-history",sync:true,messages:[row("2","assistant"),row("3","user")]};
  const next=step(first,batch);
  assert.equal(latestReplyId(next.messages),"2");
  assert.equal(step(next,batch).request,1);
  const dismissed=step(next,{type:"dismiss-reply"});
  const event={type:"native-message",message:{...row("4","assistant"),historical:false}};
  const fresh=step(dismissed,event);
  assert.equal(fresh.request,2);
  assert.equal(step(fresh,event).request,2);
  assert.equal(latestReplyId([...fresh.messages,{role:"assistant",id:"streaming"}]),"4");
});

test("a replayed request retains its files and position before an incoming steer",()=>{
  const root={id:"3",role:"user",text:"Read",at:"2026-12-02T08:00:00Z"};
  const steer={...root,id:"4",text:"Summarize"};
  let state=step(initialChat,{type:"native-reset"});
  state=step(state,{type:"native-history",messages:[{...root,attachments:[{id:"a"}]},steer]});
  state=step(state,{type:"native-delta",text:"Partial",at:root.at});
  state=step(state,{type:"native-message",message:root});
  assert.deepEqual(state.messages.map(m=>m.id),["3","4"]);
  assert.equal(state.messages[0].attachments[0].id,"a");
});

test("collapsed replies keep the newest three in order without dropping history while waiting", () => {
  let state = initialChat;
  for (let turn = 1; turn <= 3; turn++) {
    state = step(state, { type: "send", text: `Question ${turn}` });
    state = step(state, { type: "reply", request: state.request });
  }
  const ids = () => visibleReplyRows(state).map((row) => row.id);
  assert.deepEqual(ids(), ["1-assistant", "2-assistant", "3-assistant"]);
  state = step(state, { type: "send", text: "Next question" });
  assert.deepEqual(ids(), ["1-assistant", "2-assistant", "3-assistant"]);
  state = step(state, { type: "reply", request: state.request });
  assert.deepEqual(ids(), ["2-assistant", "3-assistant", "4-assistant"]);
  assert.equal(
    state.messages.filter((message) => message.role === "assistant").length,
    4,
  );
});

test("the first collapsed status becomes its reply in the same row", () => {
  let state = step(initialChat, { type: "send", text: "Hi" });
  const pending = visibleReplyRows(state);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, "status");
  state = step(state, { type: "reply", request: state.request });
  const complete = visibleReplyRows(state);
  assert.equal(complete[0].id, pending[0].id);
  assert.equal(complete[0].kind, "reply");
});

test("Typed send retains the message, clears the draft and produces a local reply", () => {
  let state = step(initialChat, {
    type: "draft",
    text: " Help me plan today ",
  });
  state = step(state, { type: "send" });
  assert.equal(state.messages[0].text, "Help me plan today");
  assert.equal(state.draft, "");
  assert.equal(state.phase, "thinking");
  state = step(state, { type: "working", request: state.request });
  state = step(state, { type: "reply", request: state.request });
  assert.equal(state.messages[1].role, "assistant");
  assert.equal(state.phase, "idle");
});
test("Empty input and repeated send cannot create duplicate messages", () => {
  assert.equal(step(initialChat, { type: "send", text: "  " }), initialChat);
  const sent = step(initialChat, { type: "send", text: "Hello" });
  assert.equal(step(sent, { type: "send", text: "Hello" }), sent);
});
test("Stopping invalidates late work and reply events, retry creates a fresh turn", () => {
  const sent = step(initialChat, { type: "send", text: "A plan" });
  const stopped = step(sent, { type: "stop" });
  assert.equal(
    step(stopped, { type: "reply", request: sent.request }),
    stopped,
  );
  assert.equal(
    step(stopped, { type: "working", request: sent.request }),
    stopped,
  );
  const retry = step(stopped, { type: "retry" });
  assert.equal(retry.messages.length, 1);
  assert.equal(
    step(retry, { type: "reply", request: retry.request }).messages.length,
    2,
  );
});
test("Dictation preserves the original draft on cancel and appends editable text on acceptance", () => {
  const draft = step(initialChat, { type: "draft", text: "Remember:" });
  let capture = step(draft, { type: "capture", input: "dictation" });
  capture = step(capture, { type: "transcript", text: "leave some space" });
  const cancelled = step(capture, { type: "cancel-capture" });
  assert.equal(cancelled.draft, "Remember:");
  assert.equal(
    step(cancelled, { type: "transcript", text: "late words" }),
    cancelled,
  );
  const accepted = step(capture, { type: "finish-dictation" });
  assert.equal(accepted.draft, "Remember: leave some space");
  assert.equal(accepted.messages.length, 0);
});
test("Voice mute cancels capture and ending voice preserves the conversation and typed draft", () => {
  let state = step(initialChat, {
    type: "draft",
    text: "An unfinished thought",
  });
  state = step(state, { type: "voice", active: true });
  state = step(state, { type: "capture", input: "voice" });
  state = step(state, { type: "mute" });
  assert.equal(state.input, "typing");
  assert.equal(state.muted, true);
  state = step(state, { type: "voice", active: false });
  assert.equal(state.draft, "An unfinished thought");
});
test("Voice reply enters speaking and settles, with stale settle events ignored", () => {
  let state = step(
    { ...initialChat, draft: "Keep my unsent message" },
    { type: "voice", active: true },
  );
  state = step(state, { type: "send", text: "Hello" });
  state = step(state, { type: "reply", request: state.request });
  assert.equal(state.phase, "speaking");
  assert.equal(state.draft, "Keep my unsent message");
  assert.equal(step(state, { type: "settle", request: -1 }), state);
  assert.equal(
    step(state, { type: "settle", request: state.request }).phase,
    "idle",
  );
});
test("Dismissed orb feedback stays hidden for its turn, but a new turn can appear", () => {
  let state = step(initialChat, { type: "send", text: "Hello" });
  state = step(state, { type: "dismiss-reply" });
  state = step(state, { type: "reply", request: state.request });
  assert.equal(state.dismissed, state.request);
  state = step(state, { type: "send", text: "Again" });
  assert.notEqual(state.dismissed, state.request);
  state = step(state, { type: "reply", request: state.request });
  assert.deepEqual(visibleReplyRows(state).map(row=>row.id),["2-assistant"]);
});

test("expiring reply previews preserves Chat history and cannot hide a newer turn", () => {
  let state = step(initialChat, { type: "send", text: "Hello" });
  state = step(state, { type: "reply", request: state.request });
  const request = state.request;
  const messages = state.messages;
  state = step(state, { type: "dismiss-reply", request });
  assert.equal(state.dismissed, request);
  assert.equal(state.messages, messages);
  state = step(state, { type: "send", text: "Another thought" });
  assert.equal(step(state, { type: "dismiss-reply", request }), state);
  assert.notEqual(state.dismissed, state.request);
});

test("example conversation is visible in Chat without generating desktop reply rows", () => {
  assert.equal(sampleConversation.messages.length, 2);
  assert.deepEqual(visibleReplyRows(sampleConversation), []);
  const sent = step(sampleConversation, { type: "send", text: "Today?" });
  assert.deepEqual(
    visibleReplyRows(sent).map((row) => row.kind),
    ["status"],
  );
  const reply = step(sent, {
    type: "reply",
    request: sent.request,
    agenda: ["Review the design"],
  });
  assert.match(visibleReplyRows(reply)[0].text, /Review the design/);
  assert.equal(
    previewReply("What needs my attention today?", []),
    "You have no open tasks due today.",
  );
});

test("widget preview excludes replies already delivered by desktop after a restore",()=>{
  const messages=["10","11"].map(id=>({id,role:"assistant",historical:false,text:id}));
  const state={...initialChat,messages};
  assert.deepEqual(visibleReplyRows(state,new Set()),[]);
  assert.deepEqual(visibleReplyRows(state,new Set(["11"])).map(row=>row.id),["11"]);
});

test("a minimised call shows one caption line and its running time", () => {
  const reply = { id: "r", role: "assistant", text: "Two things today.\n\nBook the van by 16:00." };
  const call = { ...initialChat, voice: true, messages: [reply] };
  assert.deepEqual(voiceCaption(call), { text: "Book the van by 16:00.", speaker: "assistant" });
  assert.deepEqual(voiceCaption({ ...call, input: "voice", transcript: "What about tomorrow", speaker: "user" }), { text: "What about tomorrow", speaker: "user" });
  assert.equal(voiceCaption({ ...call, input: "voice" }).text, "Speak when you’re ready.");
  assert.equal(voiceCaption({ ...initialChat, voice: true, muted: true }).text, "Microphone muted");
  assert.deepEqual([callClock(7_400), callClock(760_000), callClock(3_725_000), callClock(-5)], ["0:07", "12:40", "1:02:05", "0:00"]);
});
