import test from "node:test";
import assert from "node:assert/strict";
import { weekDays, weekStrip, wordCount } from "../src/library/task-week.mjs";

const task = (due, extra = {}) => ({ due, time: "", priority: "Normal", done: false, ...extra });

test("the days run from today for a week, across a month end", () => {
  assert.deepEqual(weekDays("2026-11-28"), ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
});

test("the strip counts open tasks per day and keeps overdue apart", () => {
  const tiles = weekStrip([
    task("2026-11-27"), task("2026-12-02"),
    task("2026-12-03", { priority: "High" }), task("2026-12-03", { done: true }),
    task("2026-12-04", { time: "16:00" }), task("2026-12-04", { time: "08:15" }), task("2026-12-06", { done: true }), task(""),
  ], "2026-12-03");
  assert.deepEqual(tiles.map(tile => tile.count), [2, 1, 2, 0, 0, 0, 0, 0]);
  assert.equal(tiles[0].foot, "oldest 6 days");
  assert.deepEqual(tiles.slice(1).map(tile => tile.foot), ["1 high · 1 done", "08:15 first", "free", "1 done", "free", "free", "free"]);
  assert.deepEqual(tiles.filter(tile => tile.today).map(tile => tile.date), ["2026-12-03"]);
});

test("words are counted on white space", () => {
  assert.equal(wordCount("  one two\n\nthree "), 3);
  assert.equal(wordCount(" \n"), 0);
});
