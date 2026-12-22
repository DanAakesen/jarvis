import assert from "node:assert/strict";
import test from "node:test";
import { activeStep, ago, decisionCount, decisionFor, decisionWords, doneWindow, evidenceAge, facts, freshLabel, keepFailure, look, needsTone, nowLine, openItems, openSummary, openTarget, progress, sampleOverview, stepName, stepStateName, testCount, testFor, testWords, toneCounts, toneLabel, validOverview } from "../src/factory/overview.ts";
import { calm } from "../src/factory/delivery.ts";

const item = (overview, number) => overview.items.find(entry => entry.issue.number === number);
const accepts = (change, project) => { const overview = sampleOverview(); change(overview); return validOverview(overview, project); };

test("The sample overview is a report the app accepts, with every tone and an action only where Dan has to act", () => {
  const overview = sampleOverview();
  assert.equal(validOverview(overview, "1"), true);
  assert.deepEqual(toneCounts(overview).map(entry => [entry.tone, entry.count]), [["needs_dan", 2], ["working", 2], ["queued", 2], ["done", 1]]);
  assert.deepEqual(overview.items.filter(entry => entry.action !== null).map(entry => [entry.tone, toneLabel(entry)]), [["needs_dan", "Needs you"], ["needs_dan", "Awaiting test"]]);
});

test("A report that contradicts itself is not drawn", () => {
  assert.equal(validOverview(sampleOverview(), "2"), false, "another project");
  assert.equal(accepts(overview => { overview.counts.done = 3; }), false, "counts that do not add up");
  assert.equal(accepts(overview => { item(overview, 37).action = "Do something."; }), false, "an action on work that is not waiting for Dan");
  assert.equal(accepts(overview => { item(overview, 42).action = null; }), false, "a red item without what Dan has to do");
  assert.equal(accepts(overview => { item(overview, 37).steps.pop(); }), false, "a track of six steps");
  assert.equal(accepts(overview => { item(overview, 37).issue.url = "https://example.com/issues/37"; }), false, "a link that is not GitHub");
  assert.equal(accepts(overview => { overview.items.push({ ...item(overview, 37) }); overview.counts.working = 3; overview.counts.total = 8; }), false, "the same issue twice");
  assert.equal(accepts(overview => { overview.items.pop(); }), false, "fewer rows than the total without the truncated flag");
  assert.equal(accepts(overview => { overview.items.pop(); overview.truncated = true; }), true, "fewer rows than the total when the server says it cut the list");
  assert.equal(accepts(overview => { overview.extra = 1; }), false, "a field the contract does not have");
  assert.equal(validOverview(null), false);
});

test("A merged change that is still deploying stays working after the worker has exited, and is not called released", () => {
  const deploying = item(sampleOverview(), 51);
  assert.equal(deploying.tone, "working");
  assert.equal(deploying.action, null);
  assert.equal(deploying.rollout.status, "pending");
  assert.equal(activeStep(deploying).id, "released");
  assert.equal(progress(deploying), "Step 7 of 7: Release");
  assert.equal(nowLine(deploying), "Step 7 of 7: Release");
});

test("A failed deployment waits in grey: not delivered and nothing for Dan to do", () => {
  const failed = item(sampleOverview(), 55);
  assert.equal(failed.tone, "queued");
  assert.equal(failed.action, null);
  assert.equal(progress(failed), "Step 7 of 7: Release · waiting");
  assert.equal(stepStateName(activeStep(failed), failed.tone), "Waiting");
  assert.equal(failed.steps.map(stepName).includes("Released"), false);
});

test("Mixed states keep the backend's order, and only a decision is red", () => {
  const overview = sampleOverview();
  assert.deepEqual(openItems(overview).map(entry => [entry.issue.number, look(entry)]), [[42, "needs_dan"], [57, "test"], [37, "working"], [51, "working"], [55, "queued"], [53, "queued"]]);
  const blocked = item(overview, 42);
  assert.equal(blocked.pr.checks, "failing");
  assert.equal(activeStep(blocked).state, "needs_dan");
  assert.equal(nowLine(blocked), "Answer the open question in the issue");
  overview.items.reverse();
  assert.deepEqual(openItems(overview).map(entry => entry.issue.number), [53, 55, 51, 37, 57, 42], "the app never sorts again");
});

test("One decision and one technical failure give one thing that needs a decision, and only it is red", () => {
  const overview = sampleOverview();
  item(overview, 37).pr.checks = "failing";
  assert.equal(validOverview(overview, "1"), true);
  assert.equal(decisionCount(overview), 1);
  assert.equal(decisionFor(overview, { id: "32", issueNumber: 42 }).action, "Answer the open question in the issue");
  assert.equal(decisionFor(overview, { id: "99", issueNumber: 42 }).issue.number, 42, "the same issue under another task");
  assert.equal(decisionFor(overview, { id: "31", issueNumber: 37 }), undefined);
  assert.equal(decisionFor(undefined, { id: "32" }), undefined);
  assert.deepEqual([calm("critical", true), calm("critical"), calm("success")], ["critical", "idle", "success"]);
});

/** The sample's two "needs Dan" rows rewritten as this many tests and decisions, with nothing else in the report. */
function needs(tests, decisions) {
  const overview = sampleOverview(), decision = item(overview, 42), waiting = item(overview, 57);
  const copies = (source, count, from) => Array.from({ length: count }, (_, index) => ({ ...source, taskId: null, issue: { ...source.issue, number: from + index, url: "https://github.com/example/jarvis/issues/" + (from + index) } }));
  overview.items = [...copies(decision, decisions, 100), ...copies(waiting, tests, 200)];
  overview.counts = { needsDan: tests + decisions, awaitingTest: tests, working: 0, queued: 0, done: 0, total: tests + decisions };
  return overview;
}

test("Three tests and no decision are one blue Needs you total", () => {
  const overview = needs(3, 0);
  assert.equal(validOverview(overview, "1"), true);
  assert.deepEqual([overview.counts.needsDan, testCount(overview), decisionCount(overview), needsTone(overview)], [3, 3, 0, "info"]);
  assert.deepEqual(overview.items.map(toneLabel), ["Awaiting test", "Awaiting test", "Awaiting test"]);
  assert.equal(testWords(testCount(overview)), "3 awaiting test");
});

test("Two tests and one decision keep one total, split into blue and red", () => {
  const overview = needs(2, 1);
  assert.equal(validOverview(overview, "1"), true);
  assert.deepEqual([overview.counts.needsDan, testCount(overview), decisionCount(overview), needsTone(overview)], [3, 2, 1, "critical"]);
  assert.deepEqual(overview.items.map(look), ["needs_dan", "test", "test"]);
  assert.deepEqual([testWords(2), decisionWords(1), decisionWords(2)], ["2 awaiting test", "1 decision", "2 decisions"]);
});

test("An empty report has nothing that needs Dan, and a report without the split counts its items as decisions", () => {
  const empty = needs(0, 0);
  assert.equal(validOverview(empty, "1"), true);
  assert.deepEqual([testCount(empty), decisionCount(empty), needsTone(empty), openSummary(empty)], [0, 0, "idle", "0 open"]);
  const older = needs(0, 2);
  delete older.counts.awaitingTest;
  assert.equal(validOverview(older, "1"), true);
  assert.deepEqual([testCount(older), decisionCount(older), needsTone(older)], [0, 2, "critical"]);
});

test("A stale report keeps the split, and says it is last available", () => {
  const overview = needs(3, 0);
  overview.stale = true;
  assert.equal(validOverview(overview, "1"), true);
  assert.match(freshLabel(overview, false, false), /^Last available/);
  assert.deepEqual([needsTone(overview), decisionCount(overview)], ["info", 0]);
  const refreshed = needs(2, 1);
  assert.deepEqual([needsTone(refreshed), testCount(refreshed), decisionCount(refreshed)], ["critical", 2, 1], "the next read replaces the split");
});

test("A test opens its own issue or task and is never offered as a decision", () => {
  const overview = sampleOverview(), waiting = item(overview, 57);
  assert.deepEqual(openTarget(waiting), { issueNumber: 57 });
  assert.equal(testFor(overview, { id: "9", issueNumber: 57 }).issue.number, 57);
  assert.equal(decisionFor(overview, { id: "9", issueNumber: 57 }), undefined);
  assert.equal(testFor(overview, { id: "32", issueNumber: 42 }), undefined);
});

test("A lost report stays last available through a retry, until a new one lands", () => {
  const overview = sampleOverview();
  const label = failure => freshLabel(overview, !!failure, false).split(" · ")[0];
  const lost = keepFailure(null, { key: "project 1", loading: false, error: "offline" });
  const retrying = keepFailure(lost, { key: "project 1", loading: true });
  assert.deepEqual([label(lost), label(retrying)], ["Last available", "Last available"]);
  assert.equal(label(keepFailure(retrying, { key: "project 1", loading: false, error: "offline" })), "Last available");
  assert.match(label(keepFailure(retrying, { key: "project 1", loading: false })), /^GitHub /);
  assert.equal(keepFailure(lost, { key: "project 2", loading: true }), null, "another read does not inherit the failure");
});

test("The open count matches the rows that are shown, also when the server cut the list", () => {
  const overview = sampleOverview();
  assert.equal(openSummary(overview), "6 open");
  overview.items.splice(3);
  overview.truncated = true;
  assert.equal(openSummary(overview), "3 of 6 open");
});

test("Missing and stale evidence are said, not filled in", () => {
  const overview = sampleOverview(), now = Date.parse(overview.generatedAt) + 60000;
  assert.equal(evidenceAge(item(overview, 37), now), "2 min ago");
  assert.equal(evidenceAge(item(overview, 51), now), "41 min ago · stale");
  assert.equal(evidenceAge({ evidenceAt: overview.generatedAt, stale: false }, now - 60000), "just now");
  assert.equal(evidenceAge({ evidenceAt: "nonsense", stale: true }, now), "age unknown · stale");
  const unknown = item(overview, 55);
  unknown.steps[6] = { id: "released", state: "unknown", detail: null };
  unknown.rollout = null;
  assert.equal(validOverview(overview, "1"), true);
  assert.equal(progress(unknown), "Step 7 of 7: Release · unknown");
});

test("Stale evidence is kept visible and a verified release is done", () => {
  const overview = sampleOverview();
  assert.equal(item(overview, 51).stale, true);
  assert.equal(item(overview, 37).stale, false);
  const done = item(overview, 29);
  assert.equal(done.tone, "done");
  assert.equal(done.rollout.status, "verified");
  assert.equal(progress(done), "Step 7 of 7: Released");
  assert.equal(accepts(overview => { overview.stale = true; }), true, "a report the server could not refresh is still a report, shown as last available");
});

test("An item without steps is still readable", () => {
  const overview = sampleOverview();
  item(overview, 53).steps = [];
  assert.equal(validOverview(overview), true);
  assert.equal(progress(item(overview, 53)), null);
  assert.equal(nowLine(item(overview, 53)), "Queued");
  assert.deepEqual(facts(item(overview, 53)), ["Copilot"]);
  assert.deepEqual(facts(item(overview, 42)), ["High priority", "windows", "Copilot"]);
});

test("A row opens its Factory task, or its issue when there is none", () => {
  const overview = sampleOverview();
  assert.deepEqual(openTarget(item(overview, 42)), { taskId: "32" });
  assert.deepEqual(openTarget(item(overview, 55)), { issueNumber: 55 });
});

test("Ages and the done window are written in short words", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  assert.deepEqual(["2026-01-10T11:59:40Z", "2026-01-10T11:48:00Z", "2026-01-10T09:00:00Z", "2026-01-07T12:00:00Z", "nonsense"].map(iso => ago(iso, now)), ["now", "12 min", "3 h", "3 d", "–"]);
  assert.deepEqual([24, 72, 36].map(doneWindow), ["1 day", "3 days", "36 hours"]);
});
