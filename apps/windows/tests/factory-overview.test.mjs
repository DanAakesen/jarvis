import assert from "node:assert/strict";
import test from "node:test";
import { activeStep, ago, boardTest, classifyOverview, clockTime, decisionCount, doneWindow, evidenceAge, facts, forDan, freshLabel, keepFailure, nowLine, openItems, openSummary, openTarget, progress, sampleOverview, stepName, stepStateName, toneCounts, validOverview, waitingCount, waitingFor } from "../src/factory/overview.ts";
import { calm } from "../src/factory/delivery.ts";

const item = (overview, number) => overview.items.find(entry => entry.issue.number === number);
const accepts = (change, project) => { const overview = sampleOverview(); change(overview); return validOverview(overview, project); };
// Read just now, so newer than a sample report's evidence.
const board = (...cards) => ({ project: { id: "1", repo: "example/jarvis" }, fetchedAt: new Date().toISOString(), stale: false, columns: [{ id: "needs_dan", cards }] });
const card = (number, labels = [], rest = {}) => ({ issue: { number, title: "Issue " + number, labels, state: "open", updatedAt: "2026-01-01T10:00:00Z", blockedBy: [] }, ...rest });
const counted = overview => Object.fromEntries(toneCounts(overview).map(entry => [entry.tone, entry.count]));

test("The sample overview is a report the app accepts, with every tone and an action only where Dan has to act", () => {
  const overview = sampleOverview();
  assert.equal(validOverview(overview, "1"), true);
  assert.deepEqual(toneCounts(overview).map(entry => [entry.tone, entry.count]), [["needs_dan", 1], ["test", 0], ["working", 2], ["queued", 2], ["done", 1]]);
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
  assert.equal(waitingFor(overview, { id: "32", issueNumber: 42 }).action, "Answer the open question in the issue");
  assert.equal(waitingFor(overview, { id: "99", issueNumber: 42 }).issue.number, 42, "the same issue under another task");
  assert.equal(waitingFor(overview, { id: "31", issueNumber: 37 }), undefined);
  assert.equal(waitingFor(undefined, { id: "32" }), undefined);
  assert.deepEqual([calm("critical", true), calm("critical"), calm("success")], ["decision", "idle", "success"]);
});

test("Three issues labelled awaiting-test are three tests, not decisions, failures or work, despite needs-decision", () => {
  const overview = sampleOverview();
  const tests = [2716, 2729, 2730];
  overview.items = tests.map(number => ({ ...item(sampleOverview(), 42), taskId: String(number), issue: { number, url: "https://github.com/example/jarvis/issues/" + number, title: "Issue " + number } }));
  overview.counts = { needsDan: 3, working: 0, queued: 0, done: 0, total: 3 };
  const report = classifyOverview(overview, board(...tests.map(number => card(number, ["needs-decision", "Awaiting-Test"]))));
  assert.deepEqual(counted(report), { needs_dan: 0, test: 3, working: 0, queued: 0, done: 0 });
  assert.equal(report.items.filter(entry => forDan(entry.tone)).length, 3);
  assert.deepEqual(report.items.map(entry => [entry.tone, entry.headline, entry.action, entry.running]), tests.map(() => ["test", "Ready for your test", "Try it and say whether it works", false]));
  assert.equal(report.items.some(entry => entry.steps.some(step => step.state === "needs_dan")), false, "no red mark inside a test");
  assert.deepEqual(openTarget(waitingFor(report, { id: "2729", issueNumber: 2729 })), { taskId: "2729" });
  const tried = classifyOverview(overview, board(...tests.map(number => { const entry = card(number); entry.issue.state = "closed"; return entry; })));
  assert.deepEqual([openItems(tried).length, tried.counts.needsDan], [0, 0], "an older report never turns a tried, closed test red");
});

test("A mixed report keeps decisions red and first, and unread labels are never called a decision", () => {
  const cards = [card(42, ["needs-decision"]), card(37, ["awaiting-test"], { task: { id: "31", agent: "codex", state: "Running" } }), card(53, ["needs-decision", "awaiting-test"])];
  const report = classifyOverview(sampleOverview(), board(...cards));
  assert.deepEqual(openItems(report).map(entry => [entry.issue.number, entry.tone]), [[42, "needs_dan"], [37, "test"], [53, "test"], [51, "working"], [55, "queued"]]);
  assert.deepEqual(counted(report), { needs_dan: 1, test: 2, working: 1, queued: 1, done: 1 });
  assert.equal(item(report, 37).running, false, "a test is never shown as a running agent");
  const unread = classifyOverview(sampleOverview());
  assert.deepEqual(counted(unread), { needs_dan: 0, test: 0, needs_you: 1, working: 2, queued: 2, done: 1 });
  assert.equal(item(unread, 42).headline, "Waiting for you");
});

// A server that tells tests apart: a test keeps the needs_dan tone, carries awaitingTest and is counted.
const serverReport = (decisions, tests, rest = {}) => {
  const entry = (number, change) => ({ ...item(sampleOverview(), 42), taskId: String(number), issue: { number, url: "https://github.com/example/jarvis/issues/" + number, title: "Issue " + number }, ...change });
  const tested = { headline: "Ready for your test", action: "Try it and say whether it works", worker: null, steps: [], awaitingTest: true };
  return { ...sampleOverview(), items: [...decisions.map(number => entry(number)), ...tests.map(number => entry(number, tested))],
    counts: { needsDan: decisions.length + tests.length, awaitingTest: tests.length, working: 0, queued: 0, done: 0, total: decisions.length + tests.length }, ...rest };
};

test("A server that counts its tests gives three tests and zero decisions, also without the issue labels", () => {
  const overview = serverReport([], [2716, 2729, 2730]);
  assert.equal(validOverview(overview, "1"), true);
  const report = classifyOverview(overview);
  assert.deepEqual(counted(report), { needs_dan: 0, test: 3, working: 0, queued: 0, done: 0 });
  assert.equal(waitingCount(report.counts), 3);
  assert.equal(report.items[0].pr.checks, "failing", "a failed check stays visible on a delivered preview");
});

test("A server's decisions stay decisions without labels, its cut list keeps the full counts, and newer labels still win", () => {
  const mixed = classifyOverview(serverReport([42], [2716, 2729]));
  assert.deepEqual(mixed.items.map(entry => [entry.issue.number, entry.tone]), [[42, "needs_dan"], [2716, "test"], [2729, "test"]]);
  assert.deepEqual(counted(mixed), { needs_dan: 1, test: 2, working: 0, queued: 0, done: 0 });
  const cut = serverReport([], [2716], { truncated: true, counts: { needsDan: 5, awaitingTest: 4, working: 0, queued: 0, done: 0, total: 5 } });
  assert.equal(validOverview(cut, "1"), true);
  assert.deepEqual([classifyOverview(cut).counts.needsDan, classifyOverview(cut).counts.tests], [1, 4]);
  const closed = card(2716);
  closed.issue.state = "closed";
  const newer = classifyOverview(serverReport([42], [2716]), board(card(42, ["awaiting-test", "needs-decision"]), closed));
  assert.deepEqual(newer.items.map(entry => [entry.issue.number, entry.tone]), [[42, "test"], [2716, "done"]]);
  assert.deepEqual(counted(newer), { needs_dan: 0, test: 1, working: 0, queued: 0, done: 1 });
});

test("Twenty-seven tests and no decision leave nothing to decide", () => {
  const report = classifyOverview(serverReport([], Array.from({ length: 27 }, (_, index) => 3000 + index)));
  assert.deepEqual([decisionCount(report.counts), report.counts.tests, waitingCount(report.counts)], [0, 27, 27]);
  assert.deepEqual(toneCounts(report).slice(0, 2).map(entry => [entry.name, entry.count]), [["To decide", 0], ["Awaiting test", 27]]);
  assert.equal(decisionCount(classifyOverview(serverReport([42], [2716])).counts), 1);
  // With unread labels the wait is neither, and is not called a decision.
  assert.deepEqual(toneCounts(classifyOverview(sampleOverview())).slice(0, 3).map(entry => [entry.name, entry.count]), [["To decide", 0], ["Awaiting test", 0], ["Not sorted", 1]]);
});

test("The Board offers only a ready test, and says nothing the report does not", () => {
  const overview = serverReport([42], [2716]);
  const held = (number, tone, headline) => ({ ...item(sampleOverview(), 53), tone, headline, issue: { number, url: "https://github.com/example/jarvis/issues/" + number, title: "Issue " + number } });
  overview.items.push(held(2720, "working", "Merged — deploying to production"), held(2721, "queued", "The deployment of the merged work failed"), held(2722, "queued", "Deferred"), held(2723, "queued", "Blocked by #2720"));
  Object.assign(overview.counts, { working: 1, queued: 3, total: 6 });
  const report = classifyOverview(overview);
  const before = new Date(Date.parse(report.items[0].evidenceAt) - 1000).toISOString();
  const place = (number, updatedAt = before, from = report) => { const test = boardTest(from, { number, updatedAt }); return [test.state, test.column]; };
  assert.deepEqual(place(2716), ["ready", "needs_dan"]);
  assert.deepEqual(place(42), ["decision", "needs_dan"]);
  assert.deepEqual(place(2720), ["held", "in_progress"]);
  for (const number of [2721, 2722, 2723]) assert.deepEqual(place(number), ["held", "backlog"]);
  assert.deepEqual(place(9999), ["unknown", "needs_dan"], "not in the report");
  assert.equal(boardTest(undefined, { number: 2716, updatedAt: before }).state, "unknown", "no report");
  assert.equal(place(2716, new Date(Date.parse(report.items[0].evidenceAt) + 1000).toISOString())[0], "unknown", "changed after the report");
});

test("A test label never turns an unavailable item blue, while a delivered preview counts as one test", () => {
  const overview = serverReport([], [2716]);
  overview.items.push({ ...item(sampleOverview(), 53), issue: { number: 2729, url: "https://github.com/example/jarvis/issues/2729", title: "Issue 2729" }, headline: "Deferred" });
  Object.assign(overview.counts, { queued: 1, total: 2 });
  assert.equal(validOverview(overview, "1"), true);
  const report = classifyOverview(overview, board(card(2716, ["awaiting-test"]), card(2729, ["awaiting-test", "needs-decision"])));
  assert.deepEqual(report.items.map(entry => [entry.issue.number, entry.tone, entry.action]), [[2716, "test", "Try it and say whether it works"], [2729, "queued", null]]);
  assert.equal(item(report, 2729).headline, "Deferred", "the server's reason is kept");
  assert.deepEqual(counted(report), { needs_dan: 0, test: 1, working: 0, queued: 1, done: 0 });
  assert.equal(waitingCount(report.counts), 1);
  // An older server cannot say so, but a deployment it reports as failed still keeps the label from offering a test.
  const older = classifyOverview(sampleOverview(), board(card(55, ["awaiting-test"])));
  assert.equal(item(older, 55).tone, "queued");
});

test("An older or stale board never replaces the current decision with a test or done", () => {
  const overview = serverReport([42], []);
  const closed = card(42);
  closed.issue.state = "closed";
  const before = new Date(Date.parse(item(overview, 42).evidenceAt) - 60000).toISOString();
  for (const entry of [card(42, ["awaiting-test"]), closed]) {
    for (const outdated of [{ ...board(entry), fetchedAt: before }, { ...board(entry), stale: true }]) {
      const report = classifyOverview(overview, outdated);
      assert.deepEqual(counted(report), { needs_dan: 1, test: 0, working: 0, queued: 0, done: 0 });
    }
  }
  // Without current labels an older server's wait is neither claimed as a test nor as a decision.
  const older = classifyOverview(sampleOverview(), { ...board(card(42, ["awaiting-test"])), stale: true });
  assert.deepEqual([item(older, 42).tone, older.counts.tests ?? 0], ["needs_you", 0]);
});

test("A claim whose agent session has ended is only claimed", () => {
  const overview = sampleOverview();
  item(overview, 37).headline = "Working on it";
  const headline = task => item(classifyOverview(overview, board(card(37, [], { task }))), 37).headline;
  const running = { id: "31", agent: "codex", state: "Running" };
  assert.equal(headline(running), "Working on it");
  assert.equal(headline({ ...running, latestSessionEndReason: "idle_expired" }), "Claimed by CopilotLocal");
  assert.equal(headline(null), "Claimed by CopilotLocal");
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

test("A time kept from an earlier day says which day", () => {
  const now = new Date(2026, 0, 10, 12), today = new Date(2026, 0, 10, 9, 5), yesterday = new Date(2026, 0, 9, 9, 5);
  const time = { hour: "2-digit", minute: "2-digit" };
  assert.equal(clockTime(today.toISOString(), now), today.toLocaleTimeString(undefined, time));
  assert.equal(clockTime(yesterday.getTime(), now), yesterday.toLocaleString(undefined, { month: "short", day: "numeric", ...time }));
});
