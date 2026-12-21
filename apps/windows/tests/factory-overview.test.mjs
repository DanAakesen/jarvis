import assert from "node:assert/strict";
import test from "node:test";
import { activeStep, ago, doneWindow, facts, nowLine, openItems, progress, sampleOverview, toneCounts, validOverview } from "../src/factory/overview.ts";

const item = (overview, number) => overview.items.find(entry => entry.issue.number === number);
const accepts = (change, project) => { const overview = sampleOverview(); change(overview); return validOverview(overview, project); };

test("The sample overview is a report the app accepts, with every tone and an action only where Dan has to act", () => {
  const overview = sampleOverview();
  assert.equal(validOverview(overview, "1"), true);
  assert.deepEqual(toneCounts(overview).map(entry => [entry.tone, entry.count]), [["needs_dan", 1], ["working", 2], ["queued", 1], ["done", 1]]);
  assert.deepEqual(overview.items.filter(entry => entry.action !== null).map(entry => entry.tone), ["needs_dan"]);
});

test("A report that contradicts itself is not drawn", () => {
  assert.equal(validOverview(sampleOverview(), "2"), false, "another project");
  assert.equal(accepts(overview => { overview.counts.done = 3; }), false, "counts that do not add up");
  assert.equal(accepts(overview => { item(overview, 37).action = "Do something."; }), false, "an action on work that is not waiting for Dan");
  assert.equal(accepts(overview => { item(overview, 42).action = null; }), false, "a red item without what Dan has to do");
  assert.equal(accepts(overview => { item(overview, 37).steps.pop(); }), false, "a track of six steps");
  assert.equal(accepts(overview => { item(overview, 37).issue.url = "https://example.com/issues/37"; }), false, "a link that is not GitHub");
  assert.equal(accepts(overview => { overview.items.push({ ...item(overview, 37) }); overview.counts.working = 3; overview.counts.total = 6; }), false, "the same issue twice");
  assert.equal(accepts(overview => { overview.items.pop(); }), false, "fewer rows than the total without the truncated flag");
  assert.equal(accepts(overview => { overview.items.pop(); overview.truncated = true; }), true, "fewer rows than the total when the server says it cut the list");
  assert.equal(accepts(overview => { overview.extra = 1; }), false, "a field the contract does not have");
  assert.equal(validOverview(null), false);
});

test("A merged change that is still deploying stays working after the worker has exited, and says what it waits for", () => {
  const deploying = item(sampleOverview(), 51);
  assert.equal(deploying.tone, "working");
  assert.equal(deploying.action, null);
  assert.equal(deploying.rollout.status, "pending");
  assert.equal(activeStep(deploying).id, "released");
  assert.equal(progress(deploying), "Step 7 of 7: Released");
  assert.equal(nowLine(deploying), "Step 7 of 7: Released");
});

test("A failing check that the agent is retrying is working, and one that needs Dan is the only red", () => {
  const overview = sampleOverview();
  const retrying = item(overview, 37), blocked = item(overview, 42);
  assert.equal(retrying.pr.checks, "pending");
  assert.equal(retrying.tone, "working");
  assert.equal(blocked.pr.checks, "failing");
  assert.equal(blocked.tone, "needs_dan");
  assert.equal(activeStep(blocked).state, "needs_dan");
  assert.equal(nowLine(blocked), "Decide whether to retry or take the task back.");
  assert.deepEqual(openItems(overview).map(entry => entry.issue.number), [42, 37, 51, 53]);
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

test("Ages and the done window are written in short words", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  assert.deepEqual(["2026-01-10T11:59:40Z", "2026-01-10T11:48:00Z", "2026-01-10T09:00:00Z", "2026-01-07T12:00:00Z", "nonsense"].map(iso => ago(iso, now)), ["now", "12 min", "3 h", "3 d", "–"]);
  assert.deepEqual([24, 72, 36].map(doneWindow), ["1 day", "3 days", "36 hours"]);
});
