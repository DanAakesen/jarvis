import assert from "node:assert/strict";
import test from "node:test";
import { briefingView, previousBounds, progressQuery } from "../src/health/health-progress.mjs";
import { columnGroups, historyStart, windowBounds } from "../src/health/guided-health.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";

const today = "2026-03-18";

test("calendar columns clip both edges and use the same indices as the loaded history", () => {
  for (const [day, length] of [["2024-12-31", 366], ["2025-01-01", 1], ["2026-01-07", 7], ["2024-02-29", 60]]) {
    const view = windowBounds(day, "year");
    assert.equal(view.year[0], historyStart(day));
    assert.equal(view.from, day.slice(0, 4) + "-01-01");
    assert.equal(view.days.length, length);
    const groups = columnGroups(view, true);
    assert.deepEqual(groups.flat().map(i => view.year[i]), view.days);
    if (day === "2026-01-07") assert.deepEqual(groups.map(g => g.length), [4, 3]);
  }
  for (const sunday of ["2024-03-31", "2024-10-27"]) {
    assert.equal(windowBounds(sunday, "week").days.length, 7);
    assert.deepEqual(windowBounds(sunday, "day").days, [sunday]);
  }
});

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
  // A whole month is compared with as many days as it has, as the server compares it.
  assert.deepEqual(previousBounds("2026-12-05", "last_month", "2026-11-01"), { from: "2026-10-01", to: "2026-10-30", name: "The month before" });
  assert.deepEqual(previousBounds(today, "last_month", "2026-02-01"), { from: "2026-01-01", to: "2026-01-28", name: "The month before" });
  assert.equal(previousBounds("2026-04-02", "last_month", "2026-03-01").to, "2026-02-28");
  assert.equal(previousBounds(today, "year", windowBounds(today, "year").from), null);
});

test("the server is asked for the selected period; Year is not covered", () => {
  assert.deepEqual(progressQuery("day", today), { period: "day" });
  assert.deepEqual(progressQuery("day", today, "2026-03-02"), { period: "day", date: "2026-03-02" });
  assert.deepEqual(progressQuery("month", today), { period: "month" });
  assert.deepEqual(progressQuery("week", today), { period: "week" });
  assert.deepEqual(progressQuery("last_month", today), { period: "month", date: "2026-02-28" });
  assert.equal(progressQuery("year", today), null);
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
  assert.deepEqual(workspaceRequest("saveSleepTarget", { sleepHours: 0 }).body, { sleepHours: 0 });
  for (const input of [{ sleepHours: null }, { sleepHours: 25 }, { sleepHours: "8" }, { sleepHours: 8, extra: 1 }]) assert.throws(() => workspaceRequest("saveSleepTarget", input));
});
