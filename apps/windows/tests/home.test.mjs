import test from "node:test";
import assert from "node:assert/strict";
import { change, defaultLayout, move, normalize, snap, span, step, titleOf } from "../src/home/home-layout.mjs";
import { addDays, bookedMinutes, countSessions, daysBetween, length, mean, onDay, perDay, periodStart, placeInDay, progress, sessionKind, usageBySource, weekStart } from "../src/home/home-data.mjs";
import { nearestTheme } from "../src/design/theme.mjs";

test("a stored Home layout is repaired instead of trusted", () => {
  const layout = normalize({ grid: 5, items: [
    { id: "usage", w: 99, h: 0, title: "  Spend  ", chart: "pie", view: "x" },
    { id: "usage" }, { id: "weather" },
    { id: "calendar", w: 6, h: 2, hidden: true, view: "month" },
  ] });
  assert.equal(layout.grid, "free");
  assert.deepEqual(layout.items.map(item => item.id), ["usage", "calendar", "activity", "tasks", "notes", "factory"]);
  assert.deepEqual(layout.items[0], { id: "usage", w: 12, h: 1, hidden: false, title: "Spend", chart: "stacked", view: "" });
  assert.deepEqual(layout.items[1], { id: "calendar", w: 6, h: 2, hidden: true, title: "", chart: "", view: "month" });
  assert.deepEqual(normalize("nonsense"), defaultLayout());
});

test("widgets move, resize and rename within the grid's limits", () => {
  const start = defaultLayout();
  assert.equal(titleOf(change(start, "tasks", { title: "Today" }).items[2]), "Today");
  assert.equal(titleOf(start.items[2]), "Tasks");
  assert.equal(change(start, "notes", { w: 1, h: 40 }).items[3].w, 3);
  assert.equal(change(start, "notes", { w: 1, h: 40 }).items[3].h, 12);
  assert.deepEqual(move(start, "usage", "activity").items.map(item => item.id), ["usage", "activity", "calendar", "tasks", "notes", "factory"]);
  assert.equal(move(start, "usage", "usage"), start);
  const hidden = change(start, "calendar", { hidden: true });
  assert.deepEqual(step(hidden, "tasks", -1).items.map(item => item.id).slice(0, 3), ["tasks", "activity", "calendar"]);
  assert.equal(step(start, "activity", -1), start);
  assert.equal(span({ ...start, grid: 3 }, start.items[0]), 4);
  assert.equal(span(start, start.items[1]), 5);
  assert.deepEqual(snap({ x: 430, y: 300, column: 80, row: 96, gap: 12 }), { w: 5, h: 3 });
  assert.deepEqual(snap({ x: 5, y: 5, column: 80, row: 96, gap: 12 }), { w: 3, h: 1 });
});

test("days and periods are local calendar days", () => {
  assert.equal(addDays("2026-02-27", 3), "2026-03-02");
  assert.equal(weekStart("2026-03-01"), "2026-02-23");
  assert.equal(weekStart("2026-02-23"), "2026-02-23");
  assert.deepEqual(daysBetween("2026-02-27", "2026-03-01"), ["2026-02-27", "2026-02-28", "2026-03-01"]);
  assert.equal(periodStart("Day", "2026-03-10"), "2026-03-10");
  assert.equal(periodStart("Week", "2026-03-10"), "2026-03-04");
  assert.equal(periodStart("Month", "2026-03-10"), "2026-02-09");
});

test("training sessions follow the server's run and gym rule", () => {
  assert.equal(sessionKind("Outdoor Running"), "run");
  assert.equal(sessionKind("Traditional Strength Training"), "gym");
  assert.equal(sessionKind("Yoga"), null);
  const synced = [
    { id: "a", workout_type: "Running", workout_date: "2026-03-09", start_at: "2026-03-09T07:00:00" },
    { id: "a", workout_type: "Running", workout_date: "2026-03-09", start_at: "2026-03-09T07:00:00" },
    { id: "b", workout_type: "Strength", workout_date: "2026-03-01", start_at: "2026-03-01T07:00:00" },
  ];
  const logged = [
    { sessionType: "run", startedAt: "2026-03-09T08:30:00" },
    { sessionType: "legs_core", startedAt: "2026-03-10T17:00:00" },
    { sessionType: "chest", startedAt: "2026-03-10T18:00:00", deletedAt: "2026-03-10T19:00:00" },
  ];
  assert.deepEqual(countSessions(synced, logged, "2026-03-09", "2026-03-10"), { gym: 1, run: 1 });
});

test("a day without a reading stays empty", () => {
  const rows = [{ metric_date: "2026-03-09", value: 5000 }, { metric_date: "2026-03-11", value: "n/a" }];
  const values = perDay(rows, "metric_date", row => row.value, ["2026-03-09", "2026-03-10", "2026-03-11"]);
  assert.deepEqual(values, [5000, null, null]);
  assert.equal(mean(values), 5000);
  assert.equal(mean([null]), null);
  assert.equal(progress(50, 200), 25);
  assert.equal(progress(500, 200), 100);
  assert.equal(progress(50, null), null);
  assert.equal(length(75), "1 h 15");
  assert.equal(length(45), "45 min");
});

test("calendar entries are placed inside the visible hours", () => {
  const meeting = { start: "2026-03-09T07:30:00", end: "2026-03-09T09:00:00" };
  const holiday = { start: "2026-03-09", end: "2026-03-11", allDay: true };
  assert.deepEqual(placeInDay(meeting, "2026-03-09", 8, 20), { from: 0, length: 1 });
  assert.equal(placeInDay(meeting, "2026-03-10", 8, 20), null);
  assert.equal(placeInDay(holiday, "2026-03-09", 8, 20), null);
  assert.equal(onDay(holiday, "2026-03-10"), true);
  assert.equal(onDay(holiday, "2026-03-11"), false);
  assert.equal(bookedMinutes(meeting, "2026-03-09"), 90);
  assert.equal(bookedMinutes(holiday, "2026-03-09"), 0);
});

test("an accent colour maps to the nearest design theme", () => {
  assert.equal(nearestTheme("#FFB45C"), "orange");
  assert.equal(nearestTheme("#e5484d"), "red");
  assert.equal(nearestTheme("#12a594"), "teal");
  assert.equal(nearestTheme("#3e63dd"), "blue");
  assert.equal(nearestTheme("#8e4ec6"), "blue");
  assert.equal(nearestTheme("#888888"), "orange");
  assert.equal(nearestTheme(""), "orange");
});

test("usage is summed per source and day, and unpriced entries add no cost", () => {
  const days = ["2026-03-09", "2026-03-10"];
  const report = usageBySource([
    { at: "2026-03-09T10:00:00Z", source: "voice", costDkk: 2, metric: "input_tokens", quantity: 100 },
    { at: "2026-03-10T10:00:00Z", source: "voice", costDkk: 1, metric: "seconds", quantity: 30, estimated: true },
    { at: "2026-03-10T11:00:00Z", source: "codex", costDkk: null, metric: "output_tokens", quantity: 50 },
    { at: "2026-03-01T11:00:00Z", source: "codex", costDkk: 9, metric: "output_tokens", quantity: 50 },
  ], days);
  assert.deepEqual(report.sources, [
    { name: "voice", values: [2, 1], total: 3, tokens: 100 },
    { name: "codex", values: [0, 0], total: 0, tokens: 50 },
  ]);
  assert.equal(report.estimated, 1);
});
