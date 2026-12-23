import assert from "node:assert/strict";
import test from "node:test";
import { bodyHeadline, briefingView, previousBounds, progressQuery } from "../src/health/health-progress.mjs";
import { windowBounds } from "../src/health/guided-health.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";

const today = "2026-03-18";

test("periods: Day, the calendar week and month so far, and what each is compared with", () => {
  const bounds = span => { const { from, to } = windowBounds(today, span); return [from, to]; };
  assert.deepEqual(bounds("week"), ["2026-03-16", today]);
  assert.deepEqual(bounds("month"), ["2026-03-01", today]);
  assert.deepEqual(bounds("day"), [today, today]);
  assert.equal(windowBounds(today, "day", "2026-03-02").from, "2026-03-02");
  assert.equal(windowBounds(today, "day", "2020-01-01").from, today);
  // The month so far is compared with the same days of the month before, the week so far with the same weekdays.
  assert.deepEqual(previousBounds(today, "month", "2026-03-01"), { from: "2026-02-01", to: "2026-02-18", name: "Last month" });
  assert.deepEqual(previousBounds("2026-03-31", "month", "2026-03-01"), { from: "2026-02-01", to: "2026-02-28", name: "Last month" });
  assert.deepEqual(previousBounds(today, "week", "2026-03-16"), { from: "2026-03-09", to: "2026-03-11", name: "Last week" });
  assert.equal(previousBounds(today, 365, windowBounds(today, 365).from), null);
});

test("the server is asked for the selected period; 90 days and a year are not covered", () => {
  assert.deepEqual(progressQuery("day", today), { period: "day" });
  assert.deepEqual(progressQuery("day", today, "2026-03-02"), { period: "day", date: "2026-03-02" });
  assert.deepEqual(progressQuery("month", today), { period: "month" });
  assert.deepEqual(progressQuery(7, today), { period: "7d" });
  assert.deepEqual(progressQuery("last_month", today), { period: "month", date: "2026-02-28" });
  assert.equal(progressQuery(365, today), null);
});

const summary = (current, previous) => ({ current: { average: current }, previous: { average: previous }, averageChange: current === null || previous === null ? null : current - previous });

test("body headline: muscle and lean mass are never mixed up, and unknown is never a direction", () => {
  const none = summary(null, null);
  const say = (fatMassKg, leanBodyMassKg, muscleMassKg, period = "month") => bodyHeadline({ fatMassKg, leanBodyMassKg, muscleMassKg }, period);
  assert.equal(say(summary(15, 16), summary(65, 64), none), "Fat mass down · Lean mass up");
  assert.equal(say(summary(15, 16), summary(65, 64), summary(36, 36)), "Fat mass down · Muscle mass steady");
  assert.equal(say(summary(16, null), none, none), "Fat mass not compared");
  assert.equal(say(none, summary(64, null), none), "Fat mass not measured · Lean mass not compared");
  assert.equal(say(none, none, none, "day"), "Daily weigh-in");
});

test("weekly briefing: the server's lines, every partial figure named, and no muscle gap", () => {
  const fact = (key, comparison, current, currentDays = 7) => ({ key, comparison, current, currentDays, text: key + " " + current });
  const view = briefingView({
    current: { from: "2026-03-11", to: "2026-03-17", days: 7 }, previous: { from: "2026-03-04", to: "2026-03-10", days: 7 },
    facts: [fact("fatMass", "down", 15, 3), fact("protein", "up", 150, 5), fact("gymSessions", "up", 2, null), fact("runs", "unchanged", 1, null)],
    missing: ["muscleMass", "leanBodyMass", "sleep"],
  });
  assert.equal(view.headline, "Fat mass down · 3 sessions");
  const [body, nutrition, , sleep] = view.sections;
  assert.deepEqual(body.lines, ["fatMass 15"]);
  assert.deepEqual(body.gaps, ["No lean mass reading"]);
  assert.deepEqual(nutrition.gaps, ["Protein: 5 of 7 days"]);
  assert.deepEqual([sleep.lines, sleep.gaps], [[], ["Sleep: nothing recorded"]]);
  assert.ok(!view.gaps.some(gap => /muscle/i.test(gap)));
});

test("health progress and the sleep goal reach only their own owner routes", () => {
  assert.deepEqual(workspaceRequest("healthProgress", { period: "day", date: "2026-03-02" }), { method: "GET", path: "/health/progress?period=day&date=2026-03-02" });
  assert.throws(() => workspaceRequest("healthProgress", { period: "year" }));
  assert.throws(() => workspaceRequest("healthProgress", { period: "day", date: "yesterday" }));
  assert.deepEqual(workspaceRequest("saveSleepTarget", { sleepHours: 7.5 }), { method: "PATCH", path: "/health/sleep-target", body: { sleepHours: 7.5 } });
  for (const input of [{ sleepHours: 25 }, { sleepHours: "8" }, { sleepHours: 8, extra: 1 }]) assert.throws(() => workspaceRequest("saveSleepTarget", input));
});
