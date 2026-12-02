import test from "node:test";
import assert from "node:assert/strict";
import {
  latestReplyId,
  initialChat,
  sampleConversation,
  previewReply,
  chatTransition as step,
  visibleReplyRows,
} from "../shared/chat.mjs";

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
