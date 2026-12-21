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

test("the Tasks list order is the one drawn: scope, search, day, sort, pinned order and the short Completed group", async () => {
  const { taskList } = await import("../src/library/task-list.mjs");
  const today = "2026-12-13", pins = ["p0", "p1"];
  const row = (id, due, extra = {}) => ({ id, title: id, noteId: "n", due, time: "", priority: "Normal", done: false, ...extra });
  const rows = [row("p1", ""), row("t1", today, { time: "09:00" }), row("u1", "2026-12-20", { scope: "Work" }), row("o1", "2026-12-01", { priority: "High" }), row("o2", "2026-11-30"),
    row("t2", today, { priority: "High" }), row("p0", "2026-12-30"),
    ...Array.from({ length: 7 }, (_, i) => row("c" + i, "2026-12-0" + (i + 1), { done: true }))];
  const list = (input = {}) => taskList({ rows, scope: "Personal", scopeOf: task => task.scope ?? "Personal", sourceName: () => "Inbox", query: "", day: "",
    today, sort: "due", pinned: task => !task.done && pins.includes(task.id), pinRank: task => pins.indexOf(task.id), allDone: false, ...input });
  const drawn = input => list(input).groups.flatMap(group => group.shown.map(task => task.id));
  assert.deepEqual(drawn(), ["p0", "p1", "o2", "o1", "t2", "t1", "c0", "c1", "c2", "c3", "c4"]);
  assert.deepEqual(list().groups.map(group => group.name + ":" + group.rows.length), ["Pinned:2", "Overdue:2", "Today:2", "Completed:7"]);
  assert.deepEqual(drawn({ scope: "Work" }), ["u1"]);
  assert.deepEqual(drawn({ allDone: true }).slice(6), ["c0", "c1", "c2", "c3", "c4", "c5", "c6"]);
  assert.deepEqual(drawn({ query: "c" }), ["c0", "c1", "c2", "c3", "c4", "c5", "c6"]);
  assert.deepEqual(drawn({ day: today }), ["t2", "t1"]);
  assert.deepEqual(drawn({ sort: "priority" }).slice(2, 4), ["o1", "o2"]);
});
