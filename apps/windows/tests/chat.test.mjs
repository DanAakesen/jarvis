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
  desktopCallBar,
  replyNotice,
  replyUncertainNotice,
} from "../shared/chat.mjs";
import { replyUnavailableNotice } from "../shared/voice-text-wire.mjs";

test("a weaker history refresh preserves a marked receipt only on the same attempt", () => {
  const request = { id: "5", role: "user", text: "Send", at: "2026-12-01T10:00:00Z" };
  const failed = { id: "10", tool: "mail_send", outcome: "error" };
  const refresh = (state, toolCalls) => step(state, { type: "native-history", messages: [{ ...request, toolCalls }] });
  const marked = { ...failed, outcomeUnknown: true };
  const next = { ...failed, id: "11" };
  const first = refresh(initialChat, [marked]);
  assert.deepEqual(refresh(first, [next, failed]).messages[0].toolCalls, [next, marked]);
});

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

test("a typed Voice message saved without a reply is remembered once, survives history before and after it, and goes with the account",()=>{
  const row={id:"41",role:"user",text:"Move my 3 pm",historical:true,at:"2026-12-02T09:00:00Z"};
  let state=step(initialChat,{type:"native-unavailable",messageId:"41",reason:"timeout"});
  assert.deepEqual(state.unavailable,{"41":"timeout"},"the notice does not wait for the row");
  assert.equal(state.messages.length,0,"it never makes a Chat row");
  assert.equal(step(state,{type:"native-unavailable",messageId:"41",reason:"ambiguous"}),state,"a duplicate changes nothing, not even the reason");
  state=step(state,{type:"native-history",messages:[row]});
  state=step(state,{type:"native-history",messages:[{...row,text:"Move my 3 pm to 4 pm"}]});
  state=step(state,{type:"native-patch",patch:{voice:false,voicePhase:"idle",voiceText:null}});
  assert.deepEqual(state.unavailable,{"41":"timeout"},"history refresh and the end of the call keep it");
  assert.equal(Object.hasOwn(step(initialChat,{type:"native-unavailable",messageId:"constructor",reason:"timeout"}).unavailable,"constructor"),true);
  assert.deepEqual(step(initialChat,{type:"native-unavailable",messageId:"toString",reason:"timeout"}).unavailable,{toString:"timeout"});
  assert.deepEqual(step(state,{type:"native-reset",owner:"other"}).unavailable,{},"another account starts clean");
  assert.deepEqual(step(state,{type:"native-unavailable-clear"}).unavailable,{},"a new Voice call starts clean");
  assert.equal(step(initialChat,{type:"native-unavailable-clear"}),initialChat,"clearing nothing changes nothing");
  assert.deepEqual(initialChat.unavailable,{},"the initial state is never mutated");
});

test("an ambiguous typed Live answer is shown only as uncertainty, survives a new call, and only its verified answer row in its own conversation supersedes it",()=>{
  const dan=(id,at)=>({id,role:"user",text:"Move my 3 pm",historical:true,at,sessionId:"7"});
  const jarvis=(id,extra={})=>({id,role:"assistant",text:"Moved.",historical:true,at:"2026-12-02T09:01:00Z",sessionId:"7",...extra});
  const answer=(messageId,answerMessageId,sessionId="7")=>({type:"native-answer",messageId,answerMessageId,sessionId});
  let state=step(step(initialChat,{type:"native-unavailable",messageId:"41",reason:"ambiguous",live:true}),{type:"native-unavailable",messageId:"42",reason:"timeout",live:true});
  state=step(state,{type:"native-history",messages:[dan("41","2026-12-02T09:00:00Z"),dan("42","2026-12-02T09:00:30Z")]});
  assert.equal(replyNotice(state,"41"),replyUncertainNotice);
  assert.doesNotMatch(replyNotice(state,"41"),/No reply|again|retry|resend/i,"uncertainty, never a definite no reply or a suggestion to repeat it");
  assert.equal(replyNotice(state,"42"),replyUnavailableNotice,"a timeout keeps its own words");
  assert.equal(replyNotice(state,"toString"),null);
  const afterCall=step(state,{type:"native-unavailable-clear"});
  assert.deepEqual(afterCall.unavailable,{"41":"ambiguous"},"a new call clears the timeout only");
  assert.deepEqual(afterCall.unavailableLive,{"41":true},"and its origin goes with it");
  // A row that merely follows, or that links to the press by `replyToTurnId`, is not a Voice answer.
  const linked=step(state,{type:"native-history",messages:[jarvis("43",{replyToTurnId:"41"}),jarvis("44",{replyToTurnId:"4"})]});
  assert.equal(replyNotice(linked,"41"),replyUncertainNotice,"replyToTurnId alone establishes no Voice answer");
  // A located answer id is only what to look for until that exact row is in the original conversation.
  const located=step(linked,answer("41","44"));
  assert.deepEqual(located.answers,{"41":{answerMessageId:"44",sessionId:"7"}});
  assert.equal(replyNotice(located,"41"),null,"the verified answer row of the same conversation clears it");
  assert.equal(replyNotice(located,"42"),replyUnavailableNotice,"and only that press's notice");
  assert.equal(replyNotice(step(state,answer("41","44")),"41"),replyUncertainNotice,"an answer id alone, with no row yet, leaves it unresolved");
  const afterwards=step(step(state,answer("41","44")),{type:"native-history",messages:[jarvis("44")]});
  assert.equal(replyNotice(afterwards,"41"),null,"the row that shows up later clears it");
  assert.equal(replyNotice(step(linked,answer("41","44","8")),"41"),replyUncertainNotice,"a row of another conversation than the located one is not it");
  assert.equal(replyNotice(step(step(state,answer("41","45")),{type:"native-history",messages:[{...dan("45","2026-12-02T09:02:00Z")}]}),"41"),replyUncertainNotice,"only a Jarvis row can be the answer");
  assert.equal(replyNotice(step(linked,answer("41","43")),"41"),null,"the located id decides, not the link");
  assert.equal(step(linked,answer("99","44")),linked,"an answer for a press that is not in doubt changes nothing");
  assert.equal(step(located,answer("41","43")),located,"the first located answer stands");
  assert.equal(step(linked,{type:"native-answer",messageId:"41",answerMessageId:44,sessionId:"7"}),linked,"malformed ids change nothing");
  assert.equal(replyNotice(step(located,{type:"native-unavailable-clear"}),"41"),null,"a new call does not bring the notice back");
  assert.deepEqual(step(located,{type:"native-reset",owner:"other"}).answers,{},"another account starts clean");
  assert.deepEqual(initialChat.answers,{},"the initial state is never mutated");
});

test("a Realtime ambiguous notice says no reply, clears at the next call like a timeout, and no answer or link ever supersedes it for either origin",()=>{
  const dan=(id)=>({id,role:"user",text:"Move my 3 pm",historical:true,at:"2026-12-02T09:00:00Z",sessionId:"7"});
  const jarvis=(id,extra={})=>({id,role:"assistant",text:"Moved.",historical:true,at:"2026-12-02T09:01:00Z",sessionId:"7",...extra});
  const answer=(messageId,answerMessageId)=>({type:"native-answer",messageId,answerMessageId,sessionId:"7"});
  let state=step(step(initialChat,{type:"native-unavailable",messageId:"51",reason:"ambiguous"}),{type:"native-unavailable",messageId:"52",reason:"timeout"});
  state=step(state,{type:"native-history",messages:[dan("51"),dan("52"),jarvis("53",{replyToTurnId:"51"})]});
  assert.equal(replyNotice(state,"51"),replyUnavailableNotice,"the relay ended that turn for good: no uncertainty wording");
  assert.equal(replyNotice(state,"52"),replyUnavailableNotice);
  assert.equal(step(state,answer("51","53")),state,"a Live lookup never applies to a Realtime press");
  assert.equal(replyNotice(step(state,answer("51","53")),"51"),replyUnavailableNotice,"neither the answer nor a link to the press clears it");
  assert.deepEqual(step(state,{type:"native-unavailable-clear"}).unavailable,{},"the next call clears both reasons, as before Live existed");
  // One press of each origin side by side never mix: the Live answer lookup is scoped to its own press.
  const both=step(state,{type:"native-unavailable",messageId:"61",reason:"ambiguous",live:true});
  assert.equal(replyNotice(both,"61"),replyUncertainNotice);
  const resolved=step(step(both,answer("61","53")),{type:"native-history",messages:[jarvis("53")]});
  assert.equal(replyNotice(resolved,"61"),null,"the Live press is resolved by its own located row");
  assert.equal(replyNotice(resolved,"51"),replyUnavailableNotice,"the Realtime press beside it is not");
  const cleared=step(both,{type:"native-unavailable-clear"});
  assert.deepEqual(cleared.unavailable,{"61":"ambiguous"},"only the Live uncertainty is kept across a call");
  assert.deepEqual(cleared.unavailableLive,{"61":true});
  assert.deepEqual(step(both,{type:"native-reset",owner:"other"}).unavailableLive,{},"another account starts clean");
  assert.deepEqual(initialChat.unavailableLive,{},"the initial state is never mutated");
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

test("a running call keeps its bar on every desktop page that has no voice screen", () => {
  for (const page of ["home", "notes", "tasks", "calendar", "settings", "appearance", "search", "health", "factory"])
    assert.equal(desktopCallBar({ voice: true, page, beside: false }), true, page);
  // Chat and Chat beside a page draw the voice screen itself; no second bar.
  assert.equal(desktopCallBar({ voice: true, page: "chat", beside: false }), false);
  assert.equal(desktopCallBar({ voice: true, page: "notes", beside: true }), false);
  assert.equal(desktopCallBar({ voice: false, page: "notes", beside: false }), false);
});
