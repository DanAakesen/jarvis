import assert from "node:assert/strict";
import test from "node:test";
import { COLUMNS, columnWidths, leavingResults, observeLiveRows, observeStep, orbStage, persistedSteps, readShares, belongsToQuestion, resizedShares, senseStatus, settleSteps, sourceFor,
  sourceUse, stepDuration, stepNote, turnOf, turnSteps, widthRange, writeShares } from "../src/chat/synapse-model.ts";
import { toolStepEvent } from "../shared/tool-step.mjs";
import { groupExchanges } from "../src/chat/chat-exchanges.ts";
import { displayOutcome, mergeActivity, placeActivity, savedCalls } from "../src/chat/tool-activity.ts";

const started = (activityId, toolName, extra = {}) => ({ type: "tool-call-started", activityId, toolName, ...extra });
const finished = (activityId, toolName, outcome, extra = {}) => ({ type: "tool-call-finished", activityId, toolName, outcome, ...extra });

test("only a real tool lights its source", () => {
  assert.equal(sourceFor("calendar_list_events"), "calendar");
  assert.equal(sourceFor("vault_task_create"), "tasks");
  assert.equal(sourceFor("vault_search"), "notes");
  assert.equal(sourceFor("search_web"), "web");
  assert.equal(sourceFor("pc_open"), null);
});

test("the same call on two channels stays one step, and a result is never undone", () => {
  let steps = observeStep([], started("a", "mail_search", { messageId: "1" }), "stream", 1000);
  assert.equal(observeStep(steps, started("a", "mail_search"), "feed", 1100), steps);
  steps = observeStep(steps, finished("a", "mail_search", "ok"), "feed", 2200);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].state, "ok");
  assert.equal(stepDuration(steps[0]), "1.2 s");
  assert.equal(observeStep(steps, finished("a", "mail_search", "error"), "stream", 3000), steps);
  assert.equal(observeStep(steps, started("a", "mail_search"), "stream", 3000), steps);
});

test("a replayed start and finish claims no duration, and a missing outcome claims no success", () => {
  let steps = observeStep([], started("a", "gym_read"), "feed", 500);
  steps = observeStep(steps, finished("a", "gym_read", undefined), "feed", 501);
  assert.equal(steps[0].state, "unknown");
  assert.equal(stepDuration(steps[0]), null);
  const opened = observeStep([], finished("b", "pc_open", "ok", { status: "opened_unverified" }), "feed", 1);
  assert.equal(opened[0].state, "unverified");
});

test("an unconfirmed or partial receipt never reads as done, on the feed or from History", () => {
  const tool = "calendar_create_event";
  for (const [outcome, extra, note] of [
    ["ok", { outcomeUnknown: true }, "Outcome unconfirmed"],
    ["error", { status: "partial" }, "Partially completed"],
    ["error", { status: "partial", outcomeUnknown: true }, "Partially completed · Some unconfirmed"],
    ["ok", { status: "not_completed" }, "Failed"],
  ]) {
    const event = toolStepEvent(finished("a", tool, outcome, { source: "voice", ...extra }));
    assert.equal(stepNote(observeStep([], { ...event, type: event.step }, "feed", 1)[0]), note);
    const saved = { id: "s", tool, outcome, ...extra };
    assert.equal(stepNote(persistedSteps([saved])[0]), note);
    // The transcript hands saved calls on with the receipt already applied.
    assert.equal(stepNote(persistedSteps([{ ...saved, outcome: displayOutcome(saved) }])[0]), note);
  }
});

test("a reopened partial booking stays partial in its steps and its source header", () => {
  const spoken = { channel: "voice", sessionId: "s", historical: true };
  // One reply answers the question and the words added while it worked, so it is listed under the first.
  const rows = [
    { ...spoken, id: "1", role: "user" },
    { ...spoken, id: "2", role: "user", sourceTurnId: "1" },
    { ...spoken, id: "3", role: "assistant", replyToTurnId: "1", toolCalls: [
      { id: "b", tool: "calendar_create_event", outcome: "error", status: "partial" },
      { id: "r", tool: "calendar_list_events", outcome: "ok" },
    ] },
  ];
  const newest = groupExchanges(rows).at(-1).messages;
  assert.deepEqual(newest.map(row => row.id), ["2"]);
  const steps = turnSteps([], savedCalls(placeActivity(rows, [], false), newest), turnOf(rows));
  assert.deepEqual(steps.map(stepNote), ["Partially completed", ""]);
  assert.equal(stepNote(sourceUse(steps).get("calendar")), "Partially completed");
});

test("Windows Live work and the account feed describe one spoken call", () => {
  const row = { key: "lookup:1", tool: "calendar_list_events", phase: "running" };
  let steps = observeLiveRows([], [row], 100);
  steps = observeStep(steps, started("a", "calendar_list_events", { source: "voice" }), "feed", 200);
  assert.deepEqual(steps.map(step => [step.id, step.liveKey, step.state]), [["a", "lookup:1", "running"]]);
  steps = observeLiveRows(steps, [], 900);
  assert.equal(steps[0].state, "ended");
  steps = observeStep(steps, finished("a", "calendar_list_events", "ok"), "feed", 1000);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].state, "ok");
});

test("a finished reply or call leaves no step running, and a later result still wins", () => {
  let steps = observeStep([], started("a", "mail_search"), "stream", 1);
  steps = observeStep(steps, started("b", "pc_open", { source: "voice" }), "feed", 1);
  steps = observeStep(steps, started("c", "repo_list"), "feed", 1);
  assert.equal(settleSteps(steps, { busy: true, inCall: true }, 2), steps);
  const settled = settleSteps(steps, { busy: false, inCall: false }, 2);
  assert.deepEqual(settled.map(step => step.state), ["unknown", "unknown", "running"]);
  assert.equal(observeStep(settled, finished("a", "mail_search", "ok"), "stream", 3)[0].state, "ok");
});

test("actions show the newest exchange, from what was seen or else what its replies saved", () => {
  const turn = turnOf([
    { id: "1", role: "user", at: "2026-01-01T10:00:00Z" }, { id: "2", role: "assistant" },
    { id: "3", role: "user", at: "2026-01-01T11:00:00Z" }, { id: "4", role: "assistant" },
  ]);
  const steps = [
    { id: "old", tool: "mail_search", via: "stream", state: "ok", messageId: "1" },
    { id: "new", tool: "vault_search", via: "stream", state: "ok", messageId: "3" },
  ];
  assert.deepEqual(turnSteps(steps, [], turn).map(step => step.id), ["new"]);
  const saved = turnSteps([], [{ id: "s", tool: "search_web" }], turn);
  assert.deepEqual(saved.map(step => [step.id, step.state]), [["s", "unknown"]]);
  assert.deepEqual([...sourceUse([...steps, { id: "r", tool: "mail_read", via: "stream", state: "running" }]).entries()], [
    ["mail", { running: true, state: "running", tools: ["mail_search", "mail_read"], items: [] }], ["notes", { running: false, state: "ok", tools: ["vault_search"], items: [] }],
  ]);
});

test("column widths keep the conversation readable and remember Dan's choice as a share", () => {
  assert.deepEqual(columnWidths(800), { left: 0, right: 0, narrow: true });
  const wide = columnWidths(1440);
  assert.ok(wide.left >= 190 && wide.right >= 266);
  const tight = columnWidths(900, { left: .4, right: .4 });
  assert.ok(900 - tight.left - tight.right >= COLUMNS.mid);
  const { max } = widthRange("left", 1440, wide);
  const shares = resizedShares({}, "left", 5000, 1440, wide);
  assert.equal(Math.round(shares.left * 1440), max);
  const kept = new Map();
  const storage = { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  writeShares(shares, storage);
  assert.deepEqual(readShares(storage), shares);
  assert.deepEqual(readShares({ getItem: () => "not json" }), {});
});

test("the orb is only large where the whole conversation fits under it, and docks above anything taller", () => {
  const place = { cy: 324, orb: 350, stage: "hero", scrollable: false };
  assert.equal(orbStage({ ...place }), "hero", "an empty chat");
  assert.equal(orbStage({ ...place, contentTop: 640 }), "hero", "one short turn low on the page");
  assert.equal(orbStage({ ...place, contentTop: 200 }), "docked", "a result that would reach the large orb");
  assert.equal(orbStage({ ...place, contentTop: 640, scrollable: true }), "docked", "anything that scrolls");
  assert.equal(orbStage({ ...place, stage: "docked", contentTop: 560 }), "docked", "undocking waits for spare room");
  assert.equal(orbStage({ ...place, stage: "docked", contentTop: 600 }), "hero");
});

test("a new question moves earlier results to chips, but keeps pinned ones and the one just spoken", () => {
  const results = [{ id: "a", minimised: false, pinned: false }, { id: "b", minimised: false, pinned: true },
    { id: "c", minimised: true, pinned: false }, { id: "d", minimised: false, pinned: false }];
  const drawn = new Map([["a", 1000], ["d", 9000]]);
  assert.deepEqual(leavingResults(results, drawn, { spoken: false, now: 10_000 }), ["a", "d"]);
  assert.deepEqual(leavingResults(results, drawn, { spoken: true, now: 10_000 }), ["a"]);
});

test("camera and screen say when they are actually sent", () => {
  assert.equal(senseStatus(false, { inCall: true, liveCall: true, shared: true }), "Off");
  assert.equal(senseStatus(true, { inCall: true, liveCall: true, shared: false }), "Not shared");
  assert.equal(senseStatus(true, { inCall: true, liveCall: false, shared: false }), "Per request");
  assert.equal(senseStatus(true, { inCall: false, liveCall: false, shared: false }), "Per message");
});

test("typed and spoken mail to Calendar show the same authorised results once, even offline from the PC", () => {
  for (const channel of ["chat", "voice"]) {
    const row = { id: "72", channel, sessionId: "8", role: "user", historical: true };
    const mail = { source: channel, messageId: row.id, itemNames: ["Viewing on Thursday"], incomplete: true,
      target: { label: "request" }, arguments: { query: "private" }, result: "private" };
    const event = { source: channel, messageId: row.id, itemNames: ["Viewing"] };
    const mailId = "11111111-1111-4111-8111-111111111111", eventId = "22222222-2222-4222-8222-222222222222";
    const seen = [started(mailId, "mail_search", mail), finished(mailId, "mail_search", "ok", mail),
      started(eventId, "calendar_create_event", event), finished(eventId, "calendar_create_event", "ok", event)];
    const feed = seen.map(data => toolStepEvent(data)).map(({ step, ...rest }) => ({ ...rest, type: step }));
    assert.ok(feed.every(step => belongsToQuestion(step, [row])));
    assert.ok(!JSON.stringify(feed).includes("private") && !JSON.stringify(feed).includes("request"));
    assert.equal(feed[0].itemNames, undefined);
    let steps = [];
    for (const [i, step] of feed.entries()) {
      steps = observeStep(steps, step, "feed", 1000 + i * 500);
      if (channel === "chat") steps = observeStep(steps, seen[i], "stream", 1000 + i * 500);
      if (i === 2) {
        const used = sourceUse(turnSteps(steps, [], turnOf([row])));
        assert.deepEqual(used.get("mail").items, mail.itemNames);
        assert.equal(stepNote(used.get("mail")), "Incomplete results");
        assert.ok(used.get("calendar").running);
        assert.deepEqual(used.get("calendar").items, []);
      }
    }
    const rows = [
      { ...row, toolCalls: [
        { id: "31", activityId: mailId, tool: "mail_search", itemNames: mail.itemNames, incomplete: true, outcome: "ok", startedAt: 1000, endedAt: 1500 },
        { id: "32", activityId: eventId, tool: "calendar_create_event", itemNames: event.itemNames, outcome: "ok" },
      ] },
      { ...row, id: "73", role: "assistant", replyToTurnId: "72" },
      { ...row, id: "74", role: "user" },
    ];
    for (const live of [steps, []]) {
      const tools = live.length ? seen.reduce(mergeActivity, []) : [];
      const saved = savedCalls(placeActivity(rows, tools, false), [row]);
      const reopened = turnSteps(live, saved, turnOf(rows, "72"));
      assert.deepEqual(reopened.map(step => step.id), [mailId, eventId]);
      assert.equal(stepDuration(reopened[0]), "0.5 s");
      assert.deepEqual([...sourceUse(reopened).values()].map(use => use.items), [mail.itemNames, event.itemNames]);
      assert.deepEqual(turnSteps(live, [], turnOf(rows)), []);
    }
  }
});

test("the PC can observe iPhone activity without a local call, and a missing finish stays unknown", () => {
  const spoken = { id: "72", channel: "voice", sessionId: "8", role: "user" };
  const pending = observeStep([], started("a", "mail_search", { source: "voice", messageId: "72" }), "feed", 1);
  assert.equal(settleSteps(pending, { busy: false, inCall: false }, 2), pending);
  const reply = { ...spoken, id: "73", role: "assistant", replyToTurnId: "72" };
  const inspect = row => turnSteps(pending, [], turnOf([spoken, row]))[0].state;
  assert.equal(inspect({ ...reply, sessionId: "9" }), "running");
  assert.equal(inspect({ ...reply, interrupted: true }), "running");
  assert.equal(inspect(reply), "unknown");
});

test("wrong message, source, tool or stale running step cannot supply names to a follow-up", () => {
  const request = { id: "2", role: "user", sessionId: "9", channel: "chat" };
  const owner = { source: "chat", messageId: "2" };
  const first = started("a", "mail_search", owner);
  const steps = observeStep([], first, "stream", 1000);
  assert.equal(belongsToQuestion(first, [{ ...request, channel: "voice" }]), false);
  assert.equal(belongsToQuestion(first, [{ ...request, role: "assistant" }]), false);
  for (const bad of [{ messageId: "1" }, { source: "voice" }, { toolName: "calendar_create_event" }]) {
    const result = finished("a", "mail_search", "ok", { ...owner, itemNames: ["Other"], ...bad });
    assert.equal(observeStep(steps, result, "feed", 1500), steps);
  }
  assert.deepEqual(turnSteps(steps, [], turnOf([request, { ...request, id: "3" }])), []);
  assert.equal(toolStepEvent({ type: "work-started", activityId: "a", target: { label: "term" } }), null);
  const result = finished("a", "mail_search", "ok", { ...owner, itemNames: ["Good", "x".repeat(101), "bad\nline", "fourth"] });
  assert.deepEqual(toolStepEvent(result).itemNames, ["Good"]);
  assert.equal(toolStepEvent(result).incomplete, true);
  assert.equal(toolStepEvent({ ...result, messageId: undefined }).itemNames, undefined);
  assert.equal(toolStepEvent({ ...result, outcome: "refused" }).itemNames, undefined);
});

test("a tool step carries no content across to the page", () => {
  const event = { type: "tool-call-finished", activityId: "a", source: "voice", toolName: "mail_send", messageId: "7", outcome: "ok",
    arguments: { to: "someone" }, result: "secret", receipt: { id: 1 } };
  assert.deepEqual(toolStepEvent(event), { step: "tool-call-finished", activityId: "a", source: "voice", toolName: "mail_send", messageId: "7", outcome: "ok" });
  assert.deepEqual(toolStepEvent({ type: "failed", activityId: "a", source: "chat" }), { step: "failed", activityId: "a", source: "chat" });
  assert.equal(toolStepEvent({ type: "delta", activityId: "a", source: "chat" }), null);
  assert.equal(toolStepEvent({ type: "tool-call-started", activityId: "a", source: "chat", toolName: "Bad Name" }), null);
});
