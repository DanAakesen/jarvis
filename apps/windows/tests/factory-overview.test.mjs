import assert from "node:assert/strict";
import test from "node:test";
import { activeStep, ago, decisionFor, doneWindow, evidenceAge, facts, freshLabel, keepFailure, nowLine, openItems, openSummary, openTarget, progress, sampleOverview, stepName, stepStateName, toneCounts, validOverview } from "../src/factory/overview.ts";
import { calm } from "../src/factory/delivery.ts";

const item = (overview, number) => overview.items.find(entry => entry.issue.number === number);
const accepts = (change, project) => { const overview = sampleOverview(); change(overview); return validOverview(overview, project); };

test("The sample overview is a report the app accepts, with every tone and an action only where Dan has to act", () => {
  const overview = sampleOverview();
  assert.equal(validOverview(overview, "1"), true);
  assert.deepEqual(toneCounts(overview).map(entry => [entry.tone, entry.count]), [["needs_dan", 1], ["working", 2], ["queued", 2], ["done", 1]]);
  assert.deepEqual(overview.items.filter(entry => entry.action !== null).map(entry => entry.tone), ["needs_dan"]);
});

test("A report that contradicts itself is not drawn", () => {
  assert.equal(validOverview(sampleOverview(), "2"), false, "another project");
  assert.equal(accepts(overview => { overview.counts.done = 3; }), false, "counts that do not add up");
  assert.equal(accepts(overview => { item(overview, 37).action = "Do something."; }), false, "an action on work that is not waiting for Dan");
  assert.equal(accepts(overview => { item(overview, 42).action = null; }), false, "a red item without what Dan has to do");
  assert.equal(accepts(overview => { item(overview, 37).steps.pop(); }), false, "a track of six steps");
  assert.equal(accepts(overview => { item(overview, 37).issue.url = "https://example.com/issues/37"; }), false, "a link that is not GitHub");
  assert.equal(accepts(overview => { overview.items.push({ ...item(overview, 37) }); overview.counts.working = 3; overview.counts.total = 7; }), false, "the same issue twice");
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
  assert.deepEqual(openItems(overview).map(entry => [entry.issue.number, entry.tone]), [[42, "needs_dan"], [37, "working"], [51, "working"], [55, "queued"], [53, "queued"]]);
  const blocked = item(overview, 42);
  assert.equal(blocked.pr.checks, "failing");
  assert.equal(activeStep(blocked).state, "needs_dan");
  assert.equal(nowLine(blocked), "Answer the open question in the issue");
  overview.items.reverse();
  assert.deepEqual(openItems(overview).map(entry => entry.issue.number), [53, 55, 51, 37, 42], "the app never sorts again");
});

test("One decision and one technical failure give one thing that needs Dan, and only it is red", () => {
  const overview = sampleOverview();
  item(overview, 37).pr.checks = "failing";
  assert.equal(validOverview(overview, "1"), true);
  assert.equal(overview.counts.needsDan, 1);
  assert.equal(decisionFor(overview, { id: "32", issueNumber: 42 }).action, "Answer the open question in the issue");
  assert.equal(decisionFor(overview, { id: "99", issueNumber: 42 }).issue.number, 42, "the same issue under another task");
  assert.equal(decisionFor(overview, { id: "31", issueNumber: 37 }), undefined);
  assert.equal(decisionFor(undefined, { id: "32" }), undefined);
  assert.deepEqual([calm("critical", true), calm("critical"), calm("success")], ["critical", "idle", "success"]);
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
  assert.equal(openSummary(overview), "5 open");
  overview.items.splice(3);
  overview.truncated = true;
  assert.equal(openSummary(overview), "3 of 5 open");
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
