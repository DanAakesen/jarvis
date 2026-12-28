import test from "node:test";
import assert from "node:assert/strict";
import { change, defaultLayout, move, normalize, reclaimRows, resize, shift, shownItems, span, step, titleOf, widgets } from "../src/home/home-layout.mjs";
import { addDays, bookedMinutes, countSessions, daysBetween, length, mean, onDay, perDay, periodStart, placeInDay, progress, sessionKind, usageBySource, watchRanges, weekStart } from "../src/home/home-data.mjs";
import { nearestTheme } from "../src/design/theme.mjs";
import { windowBounds } from "../src/health/guided-health.mjs";
import { previousBounds } from "../src/health/health-progress.mjs";
import { notesViewKey, pinnedNotes, readNotesView, writeNotesView } from "../src/home/home-notes.mjs";

test("the Home Notes list remembers its view per owner and lists every pin in the Notes page's order", () => {
  const values = new Map();
  const store = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  assert.equal(readNotesView(store, "dan"), "recent");
  assert.equal(writeNotesView(store, "dan", "pinned"), true);
  assert.equal(readNotesView(store, "dan"), "pinned");
  assert.equal(readNotesView(store, "other"), "recent");
  assert.equal(writeNotesView(store, "other", "recent"), true);
  assert.equal(readNotesView(store, "dan"), "pinned");
  assert.equal(writeNotesView(store, null, "pinned"), false);
  values.set(notesViewKey, "not json");
  assert.equal(readNotesView(store, "dan"), "recent");
  values.set(notesViewKey, JSON.stringify({ dan: "everything" }));
  assert.equal(readNotesView(store, "dan"), "recent");
  assert.equal(readNotesView({ getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } }, "dan"), "recent");
  assert.equal(writeNotesView({ getItem: () => null, setItem() { throw new Error("blocked"); } }, "dan", "pinned"), false);

  // A pin is listed however old its note is, a pin whose note is gone is skipped, and the pins stay as they were.
  const library = ["new", "mid", "old", "oldest"].map(id => ({ id }));
  const pins = ["oldest", "gone", "new"];
  assert.deepEqual(pinnedNotes(library, pins).map(note => note.id), ["oldest", "new"]);
  assert.deepEqual(pins, ["oldest", "gone", "new"]);
  assert.deepEqual(pinnedNotes(library, []), []);
});

test("a stored Home layout is repaired instead of trusted", () => {
  const layout = normalize({ grid: 5, items: [
    { id: "usage", w: 99, h: 0, title: "  Spend  ", chart: "pie", view: "x", parts: { total: "line", "Not a key": "bars", other: "pie" }, colours: { total: 3, other: 9, "Not a key": 2 }, off: ["gym"] },
    { id: "usage" }, { id: "weather" },
    { id: "calendar", w: 6, h: 2, hidden: true, view: "month" },
  ] });
  assert.equal(layout.grid, "free");
  assert.deepEqual(layout.items.map(item => item.id), ["briefing", "usage", "calendar", "activity", "tasks", "notes", "factory", "mail"]);
  assert.deepEqual(layout.items[1], { id: "usage", w: 24, h: 2, x: 1, y: 5, hidden: false, title: "Spend", chart: "stacked", parts: { total: "line" }, colours: { total: 3 }, off: [], view: "" });
  assert.deepEqual(layout.items[2], { id: "calendar", w: 12, h: 4, x: 0, y: 0, hidden: true, title: "", chart: "", parts: {}, colours: {}, off: [], view: "month" });
  assert.deepEqual(normalize("nonsense"), defaultLayout());
  const old = normalize({grid:"free", items:[{id:"tasks",x:4,y:3,w:5,h:2,title:"Today"}]});
  const task = old.items.find(item => item.id === "tasks");
  assert.deepEqual([task.x,task.y,task.w,task.h,task.title], [7,9,10,4,"Today"]);
  const fine = change(old, "tasks", {x: 8, y: 6, w: 9, h: 5});
  assert.deepEqual(normalize(JSON.parse(JSON.stringify(fine))), fine);
});

test("widgets move, resize and rename within the grid's limits", () => {
  const start = defaultLayout();
  assert.equal(titleOf(change(start, "tasks", { title: "Today" }).items[3]), "Today");
  assert.equal(titleOf(start.items[3]), "Tasks");
  assert.equal(change(start, "notes", { w: 1, h: 40 }).items[4].w, 6);
  assert.equal(change(start, "notes", { w: 1, h: 40 }).items[4].h, 24);
  assert.deepEqual(move(start, "usage", "activity").items.map(item => item.id), ["briefing", "usage", "activity", "calendar", "tasks", "notes", "factory", "mail"]);
  assert.equal(move(start, "usage", "usage"), start);
  const hidden = change(start, "calendar", { hidden: true });
  assert.deepEqual(step(hidden, "tasks", -1).items.map(item => item.id).slice(0, 3), ["briefing", "tasks", "activity"]);
  assert.equal(step(start, "briefing", -1), start);
  assert.equal(span({ ...start, grid: 3 }, start.items[1]), 8);
  assert.equal(span(start, start.items[2]), 10);
});

test("in the Free grid a widget goes where it is put, the others make room, and a resize keeps the opposite corner", () => {
  const at = (layout, id) => { const { x, y, w, h } = layout.items.find(item => item.id === id); return [x, y, w, h]; };
  // A layout saved before places existed keeps the picture the flowing grid drew.
  const start = defaultLayout();
  assert.deepEqual(["activity", "calendar", "tasks", "notes", "factory", "usage"].map(id => at(start, id)),
    [[1, 5, 24, 8], [1, 13, 10, 8], [11, 13, 8, 8], [19, 13, 6, 8], [1, 21, 14, 10], [15, 21, 10, 10]]);
  // One new cell is half the old step in either direction, including when another widget has to move.
  assert.deepEqual(at(shift(start, "calendar", 1, 1), "calendar"), [2, 14, 10, 8]);
  assert.deepEqual(at(change(start, "usage", { w: 7, x: 16, y: 28 }), "usage"), [16, 28, 7, 10]);
  const top = change(start, "tasks", { x: 1, y: 5 });
  assert.deepEqual([at(top, "tasks"), at(top, "activity"), at(top, "calendar")], [[1, 5, 8, 8], [1, 13, 24, 8], [1, 21, 10, 8]]);
  assert.deepEqual(shownItems(top).map(item => item.id).slice(0, 3), ["briefing", "tasks", "activity"]);
  assert.deepEqual(at(resize(start, "tasks", "sw", { w: 7, h: 8 }), "tasks"), [12, 13, 7, 8]);
  assert.deepEqual(at(resize(start, "tasks", "nw", { w: 99, h: 8 }), "tasks").slice(0, 3), [1, 13, 18]);
  assert.deepEqual(at(resize(start, "notes", "se", { w: 19, h: 4 }), "notes"), [19, 13, 6, 4]);
  assert.deepEqual(at(resize(start, "calendar", "ne", { w: 9, h: 7 }), "calendar"), [1, 14, 9, 7]);
  const down = shift(start, "calendar", 0, 1);
  assert.deepEqual([at(down, "calendar")[1], at(down, "factory")[1]], [14, 22]);
  assert.deepEqual(at(normalize({ ...top, grid: 3 }), "tasks"), [1, 5, 8, 8]);
});

test("days and periods are local calendar days", () => {
  assert.equal(addDays("2026-02-27", 3), "2026-03-02");
  assert.equal(weekStart("2026-03-01"), "2026-02-23");
  assert.equal(weekStart("2026-02-23"), "2026-02-23");
  assert.deepEqual(daysBetween("2026-02-27", "2026-03-01"), ["2026-02-27", "2026-02-28", "2026-03-01"]);
});

test("Home's Week and Month are the calendar dates Health shows", () => {
  assert.equal(periodStart("Day", "2026-03-10"), "2026-03-10");
  // Tuesday, Monday, Sunday, the first of a month, the 31st and a week that starts in the year before.
  for (const [today, week, month] of [["2026-03-10", "2026-03-09", "2026-03-01"], ["2026-03-09", "2026-03-09", "2026-03-01"], ["2026-03-08", "2026-03-02", "2026-03-01"],
    ["2026-03-01", "2026-02-23", "2026-03-01"], ["2026-03-31", "2026-03-30", "2026-03-01"], ["2027-01-02", "2026-12-28", "2027-01-01"]]) {
    for (const [period, span, from] of [["Week", "week", week], ["Month", "month", month]]) {
      assert.equal(periodStart(period, today), from, period + " of " + today);
      const bounds = windowBounds(today, span);
      assert.deepEqual([bounds.from, bounds.to], [from, today]);
      // Both pages compare with the same dates: last week's weekdays or last month's dates, never the previous N days.
      assert.ok(previousBounds(today, span, from).to < from);
    }
  }
  assert.deepEqual(previousBounds("2026-03-31", "month", "2026-03-01"), { from: "2026-02-01", to: "2026-02-28", name: "Last month" });
  assert.deepEqual(previousBounds("2027-01-02", "week", "2026-12-28"), { from: "2026-12-21", to: "2026-12-26", name: "Last week" });
});

test("training sessions count Traditional Strength Training and runs, never a muscle log", () => {
  assert.equal(sessionKind("Outdoor Running"), "run");
  assert.equal(sessionKind("Traditional Strength Training"), "gym");
  assert.equal(sessionKind("Functional Strength Training"), null);
  assert.equal(sessionKind("Yoga"), null);
  const synced = [
    { id: "a", workout_type: "Running", workout_date: "2026-03-09", start_at: "2026-03-09T07:00:00" },
    { id: "a", workout_type: "Running", workout_date: "2026-03-09", start_at: "2026-03-09T07:00:00" },
    { id: "b", workout_type: "Strength", workout_date: "2026-03-01", start_at: "2026-03-01T07:00:00" },
    { id: "c", workout_type: "traditional_strength_training", workout_date: "2026-03-10", start_at: "2026-03-10T07:00:00" },
  ];
  const logged = [
    { sessionType: "run", startedAt: "2026-03-09T08:30:00" },
    { sessionType: "legs_core", startedAt: "2026-03-10T17:00:00" },
    { sessionType: "chest", startedAt: "2026-03-10T18:00:00", deletedAt: "2026-03-10T19:00:00" },
  ];
  assert.deepEqual(countSessions(synced, logged, "2026-03-09", "2026-03-10"), { gym: 1, run: 1 });
});

test("a logged run and a watch run less than two hours apart count once, on the log's day across a week", () => {
  const run = { id: "w", workout_type: "running", workout_date: "2026-03-09", start_at: "2026-03-09T00:30:00" };
  const sunday = [{ id: "l", sessionType: "run", startedAt: "2026-03-08T23:00:00" }];
  const read = (from, to) => watchRanges(from, to).flatMap(range => [run].filter(row => row.workout_date >= range.startDate && row.workout_date <= range.endDate));
  assert.deepEqual(countSessions(read("2026-03-02", "2026-03-08"), sunday, "2026-03-02", "2026-03-08"), { gym: 0, run: 1 });
  assert.deepEqual(countSessions(read("2026-03-09", "2026-03-10"), sunday, "2026-03-09", "2026-03-10"), { gym: 0, run: 0 });
  // The longest result period stays within the query's 366-day limit.
  assert.deepEqual(watchRanges("2025-03-09", "2026-03-10"), [{ startDate: "2025-03-08", endDate: "2026-03-09" }, { startDate: "2026-03-10", endDate: "2026-03-11" }]);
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

test("the Activity tiles always fit their widget, and the user picks which ones are shown", async () => {
  const { tileGrid } = await import("../src/home/home-data.mjs");
  // Room for all eight in one row, then two rows, then a widget too small for readable tiles: still no more rows than fit.
  assert.equal(tileGrid(1600, 120, 8).columns, 8);
  assert.equal(tileGrid(800, 240, 8).columns, 4);
  for (const [width, height, count] of [[300, 150, 8], [420, 60, 7], [1600, 40, 8], [200, 500, 5]]) {
    const grid = tileGrid(width, height, count), rows = Math.ceil(count / grid.columns);
    assert.ok(Math.abs(grid.tileHeight * rows - height) < 1e-6 && Math.abs(grid.tileWidth * grid.columns - width) < 1e-6, width + "x" + height);
  }
  const layout = normalize({ grid: "free", items: [{ id: "activity", off: ["steps", "nonsense", "gym"] }, { id: "tasks", off: ["x"] }] });
  assert.deepEqual(layout.items.find(item => item.id === "activity").off, ["gym", "steps"]);
  assert.deepEqual(layout.items.find(item => item.id === "tasks").off, []);
  const all = Object.keys(widgets.activity.pieces);
  assert.equal(normalize({ items: [{ id: "activity", off: all }] }).items.find(item => item.id === "activity").off.length, all.length - 1);
});

test("a note opened from Home floats over the page, and Tab stays inside it", async () => {
  const { recordPlacement, trapIndex } = await import("../src/chat/record-overlay.mjs");
  const task = { kind: "Task", task: { id: "t1" } };
  // Only a note opened from Home floats; the task pane and the panes of Calendar and Health stay as they are.
  assert.equal(recordPlacement("home", { kind: "Note", note: { id: "General/a.md" } }), "float");
  assert.equal(recordPlacement("home", { kind: "Note", note: { id: "General/a.md" }, parent: task }), "pane");
  assert.equal(recordPlacement("home", task), "pane");
  assert.equal(recordPlacement("calendar", { kind: "Note", note: { id: "a.md" } }), "pane");
  assert.equal(recordPlacement("health", { kind: "Note", note: { id: "a.md" } }), "pane");
  assert.equal(recordPlacement("notes", { kind: "Note", note: { id: "a.md" } }), null);
  assert.equal(recordPlacement("home", undefined), null);
  // Tab wraps from the last control to the first and Shift+Tab the other way; in between the browser moves focus.
  assert.equal(trapIndex(5, 4, false), 0);
  assert.equal(trapIndex(5, 0, true), 4);
  assert.equal(trapIndex(5, 2, false), null);
  assert.equal(trapIndex(5, 2, true), null);
  assert.equal(trapIndex(5, -1, false), 0);
  assert.equal(trapIndex(5, -1, true), 4);
  assert.equal(trapIndex(0, -1, false), -1);
});

test("Home Tasks inline entry resolves scope, prevents double submit, and supports immediate typing during pending save", async () => {
  const { createHomeTaskEntryController, homeTaskPlaceholder, resolveHomeTaskScope } = await import("../src/home/home-task-entry.mjs");
  assert.equal(resolveHomeTaskScope("Work", "Personal"), "Work");
  assert.equal(resolveHomeTaskScope("Personal", "Work"), "Personal");
  assert.equal(resolveHomeTaskScope("All", "Work"), "Work");
  assert.equal(resolveHomeTaskScope("All", "All"), "Personal");
  assert.equal(homeTaskPlaceholder("All"), "Add a task");
  assert.equal(homeTaskPlaceholder("Work"), "Add a work task");
  assert.equal(homeTaskPlaceholder("Personal"), "Add a personal task");

  const calls = [];
  const resolvers = [];
  let latest = null;
  const controller = createHomeTaskEntryController({
    createTask: request => new Promise(resolve => {
      calls.push(request);
      resolvers.push(resolve);
    }),
    onChange: state => { latest = state; },
  });

  controller.openFrom("header");
  controller.setValue("  Buy milk  ");
  assert.equal(controller.submit({ widgetScope: "All", libraryScope: "Work" }), true);
  // Synchronous second submit is ignored; input is immediately ready for the next task.
  assert.equal(controller.submit({ widgetScope: "All", libraryScope: "Work" }), false);
  assert.equal(latest.value, "");
  assert.equal(latest.pendingCount, 1);
  assert.deepEqual(calls, [{ title: "Buy milk", scope: "Work", dueAt: null }]);

  // User types and submits a second task while the first is still saving.
  controller.setValue("Call dentist");
  assert.equal(controller.submit({ widgetScope: "Personal", libraryScope: "Work" }), true);
  assert.equal(latest.value, "");
  assert.equal(latest.pendingCount, 2);
  // FIFO: second write waits until first finishes.
  assert.equal(calls.length, 1);

  resolvers.shift()({ ok: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, [
    { title: "Buy milk", scope: "Work", dueAt: null },
    { title: "Call dentist", scope: "Personal", dueAt: null },
  ]);
  assert.equal(latest.pendingCount, 1);

  resolvers.shift()({ ok: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(latest.pendingCount, 0);
  assert.equal(latest.open, true);
  assert.equal(latest.error, "");
});

test("Home Tasks inline entry preserves failed text, supports retry/dismiss, and never writes on close", async () => {
  const { createHomeTaskEntryController } = await import("../src/home/home-task-entry.mjs");
  const resolvers = [];
  const calls = [];
  let latest = null;
  const controller = createHomeTaskEntryController({
    createTask: request => new Promise(resolve => {
      calls.push(request);
      resolvers.push(resolve);
    }),
    onChange: state => { latest = state; },
  });

  // Closing an uncommitted draft does not write and returns the trigger.
  controller.openFrom("empty");
  controller.setValue("Uncommitted draft");
  assert.equal(controller.close(), "empty");
  assert.equal(calls.length, 0);
  assert.equal(latest.open, false);
  assert.equal(latest.value, "");

  // Failed save restores text into empty input and reopens if closed mid-flight.
  controller.openFrom("header");
  controller.setValue("File expenses");
  controller.submit({ widgetScope: "Work", libraryScope: "Personal" });
  controller.close();
  resolvers.shift()({ ok: false, error: "Network unavailable" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(latest.open, true);
  assert.equal(latest.value, "File expenses");
  assert.equal(latest.error, "Network unavailable");
  // Idle-empty close preserves text/error (e.g. when entering Edit Home).
  controller.closeIfIdleEmpty();
  assert.equal(latest.open, true);

  // Failed save while user is typing a second task keeps the new draft and records the failed item for retry.
  controller.submit({ widgetScope: "Work", libraryScope: "Personal" });
  controller.setValue("Draft next task");
  resolvers.shift()({ ok: false, error: "Server busy" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(latest.value, "Draft next task");
  assert.equal(latest.failed.length, 1);
  assert.equal(latest.failed[0].title, "File expenses");
  assert.equal(latest.failed[0].error, "Server busy");

  controller.retryFailed(latest.failed[0].id);
  assert.equal(latest.failed.length, 0);
  assert.equal(latest.pendingCount, 1);
  assert.equal(calls.at(-1).title, "File expenses");
  resolvers.shift()({ ok: false, error: "Still offline" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(latest.failed.length, 1);
  controller.dismissFailed(latest.failed[0].id);
  assert.equal(latest.failed.length, 0);
  assert.equal(latest.value, "Draft next task");
});

test("the Home widget is first and full width, and joins a saved layout or preset without moving what was there", () => {
  const fresh = defaultLayout();
  assert.deepEqual(fresh.items.map(item => item.id).slice(0, 2), ["briefing", "activity"]);
  const lead = fresh.items[0];
  assert.deepEqual([lead.x, lead.y, lead.w, titleOf(lead)], [1, 1, 24, "Home"]);
  assert.ok(fresh.items.slice(1).every(item => item.y >= lead.y + lead.h || item.hidden));

  const without = layout => ({ ...layout, items: layout.items.filter(item => item.id !== "briefing") });
  const saved = { ...change(without(fresh), "calendar", { x: 13, y: 9, w: 12, h: 8 }), items: without(fresh).items.map(item => item.id === "tasks" ? { ...item, hidden: true } : item) };
  const migrated = normalize(saved);
  assert.equal(migrated.items[0].id, "briefing");
  assert.deepEqual([migrated.items[0].x, migrated.items[0].y, migrated.items[0].w], [1, 1, 24]);
  const before = normalize(saved).items.find(item => item.id === "calendar"), original = without(normalize(without(fresh))).items.find(item => item.id === "calendar");
  assert.ok(before.y >= original.y, "every placed widget makes room below the Home widget");
  assert.equal(migrated.items.find(item => item.id === "tasks").hidden, true);
  assert.deepEqual(migrated.items.map(item => item.id).sort(), Object.keys(widgets).sort());
  assert.deepEqual(normalize(migrated), migrated);

  // Once it is on the layout it stays where the owner put it, hidden or moved.
  const hidden = normalize({ ...migrated, items: migrated.items.map(item => item.id === "briefing" ? { ...item, hidden: true } : item) });
  assert.equal(hidden.items[0].hidden, true);
  assert.equal(shownItems(hidden).some(item => item.id === "briefing"), false);
  const moved = change(migrated, "briefing", { x: 1, y: 40, w: 12 });
  assert.deepEqual([moved.items[0].x, moved.items[0].y, moved.items[0].w], [1, 40, 12]);
  const grid = normalize({ ...without(fresh), grid: 3 });
  assert.equal(grid.items[0].id, "briefing");
  assert.equal(span(grid, grid.items[0]), 24);
  assert.equal(span(grid, grid.items[1]), 8);
});

test("with no Home message, the Free grid shows the widgets below it higher without touching the saved layout", () => {
  const fresh = defaultLayout();
  const lead = fresh.items[0];
  const before = JSON.stringify(fresh);
  const rows = reclaimRows(fresh, "briefing");
  for (const item of shownItems(fresh).filter(other => other.id !== "briefing")) assert.equal(rows[item.id], item.y - lead.h, `${item.id} moves up by the message's height`);
  assert.equal(JSON.stringify(fresh), before);

  // A widget beside the message does not move, and nothing slides into another widget.
  const half = normalize({ ...fresh, items: fresh.items.map(item => item.id === "briefing" ? { ...item, w: 12 } : item.id === "calendar" ? { ...item, x: 13, y: 1, w: 12, h: 8 } : item) });
  const side = reclaimRows(half, "briefing");
  assert.equal(side.calendar, 1);
  const all = half.items.filter(item => !item.hidden && item.id !== "briefing").map(item => ({ ...item, y: side[item.id] }));
  for (const a of all) for (const b of all) if (a !== b) assert.ok(!(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h), `${a.id} and ${b.id} stay apart`);

  assert.deepEqual(reclaimRows({ ...fresh, grid: 3 }, "briefing"), {});
  assert.deepEqual(reclaimRows({ ...fresh, items: fresh.items.map(item => item.id === "briefing" ? { ...item, hidden: true } : item) }, "briefing"), {});
});

test("a widget shorter than its saved size gives back only the blank rows and never slides anything into it", () => {
  const fresh = defaultLayout();
  const activity = fresh.items.find(item => item.id === "activity");
  const tall = normalize({ ...fresh, items: fresh.items.map(item => item.id === "activity" ? { ...item, h: 20 }
    : item.y > activity.y ? { ...item, y: item.y + 20 - activity.h } : item) });
  const before = JSON.stringify(tall);
  const rows = reclaimRows(tall, "activity", 8);
  const all = shownItems(tall).map(item => ({ ...item, y: rows[item.id], h: item.id === "activity" ? 8 : item.h }));
  assert.equal(rows.activity, tall.items.find(item => item.id === "activity").y);
  assert.ok(all.some(item => item.y < tall.items.find(other => other.id === item.id).y), "what sits below moves up");
  for (const a of all) for (const b of all) if (a !== b) assert.ok(!(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h), `${a.id} and ${b.id} stay apart`);
  assert.equal(JSON.stringify(tall), before, "the saved layout is not touched");
  assert.deepEqual(reclaimRows(tall, "activity", 20), {});
});

test("the Activity Day view links a workout only when there is one, draws no bar without a target and borrows no other widget's styles", async () => {
  const { createServer } = await import("vite"), { createElement } = await import("react"), { renderToStaticMarkup } = await import("react-dom/server");
  const { fileURLToPath } = await import("node:url"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  // The icon package takes about a minute to load and no icon is under test.
  const icons = ["ArrowUpRight", "Barbell", "Footprints", "Moon", "ChartBar", "ChartLine", "ChartScatter", "Columns", "GridNine", "Stack", "Triangle"];
  const vite = await createServer({ configFile: false, envDir: false, logLevel: "silent", root: fileURLToPath(new URL("..", import.meta.url)), cacheDir: join(tmpdir(), "jarvis-activity-day-test"),
    server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] }, ssr: { noExternal: ["@phosphor-icons/react"] },
    plugins: [{ name: "icon-stub", enforce: "pre", resolveId: id => id === "@phosphor-icons/react" ? "\0icons" : null,
      load: id => id === "\0icons" ? "const Icon=()=>null;export{" + icons.map(name => "Icon as " + name).join(",") + "};" : null }] });
  try {
    const { ActivityDay } = await vite.ssrLoadModule("/src/home/ActivityDay.tsx");
    const none = { value: null, target: null, note: "Not synced" };
    const day = (workouts, sleep, muscles = []) => renderToStaticMarkup(createElement(ActivityDay, { show: () => true, kcal: undefined, restingBurned: null, activeBurned: null, budgetNote: null, protein: undefined,
      steps: none, sleep, workouts, muscles, log: new Map(), openHealth() {}, openTargets() {} }));
    const goal = (html, id) => html.split('data-home-goal="' + id + '"')[1].split("</button>")[0];

    const empty = day([], { value: 7, target: null, note: "" });
    assert.match(empty, /No workout today/);
    assert.doesNotMatch(empty, /View workout/);
    assert.match(goal(empty, "sleep"), /jv-kpi__bar is-none/, "7 hours with no target draws no bar");
    assert.doesNotMatch(day(null, none), /View workout/);

    const logged = day([], none, ["Chest", "Triceps"]);
    assert.match(logged, /No workout today/);
    assert.match(logged, /Chest, Triceps/);
    assert.doesNotMatch(logged, /View workout/, "muscles logged without a workout are not a session");

    const { muscleDays } = await import("../src/home/home-data.mjs");
    const cardio = [{ id: "c", sessionType: "cardio", muscleGroups: ["Cardio"], startedAt: "2026-03-02T12:00:00Z" }];
    assert.doesNotMatch(day([], none, muscleDays(cardio).get("2026-03-02")?.groups ?? []), /Muscles/, "a Cardio tag alone trains no muscle");

    const trained = day([{ id: "a", source: "healthkit", activeKcal: 300, type: "Running", name: "Run" }], { value: 7, target: 8, note: "" });
    assert.match(trained, /View workout/);
    assert.doesNotMatch(goal(trained, "sleep"), /is-none/);

    // jv-day is the Calendar widget's hour grid and jv-goal a chart's dashed goal line.
    const classes = (empty + trained).match(/class="[^"]*"/g).flatMap(value => value.slice(7, -1).split(/\s+/));
    assert.deepEqual(classes.filter(name => /^jv-(day|goal)(__|$)/.test(name)), []);
  } finally { await vite.close(); }
});

test("Home Tasks lists due work, then pins in their order, then other open tasks with a place for one without a date", async () => {
  const { homeTasks, previewRows } = await import("../src/home/home-tasks.mjs");
  const today = "2026-12-28";
  const task = (id, due = "", extra = {}) => ({ id, due, time: "", done: false, ...extra });
  const list = (tasks, pins = []) => {
    const view = homeTasks({ tasks, today, pinRank: row => row.done ? -1 : pins.indexOf(row.id) });
    const ids = rows => rows.map(row => row.id);
    return { overdue: ids(view.overdue), today: ids(view.today), pinned: ids(view.pinned), upcoming: ids(view.upcoming), undated: ids(view.undated), done: ids(view.done), more: view.more, open: view.open };
  };
  const tasks = [task("later", "2027-01-04"), task("someday"), task("pinned-late", "2026-12-20"), task("now", today, { time: "10:00" }),
    task("pinned-someday"), task("soon", "2026-12-29"), task("pinned-next", "2027-01-01"), task("done", today, { done: true })];

  // A pinned task that is due stays in its due group; every open task appears once.
  assert.deepEqual(list(tasks, ["pinned-someday", "pinned-late", "pinned-next"]), {
    overdue: ["pinned-late"], today: ["now"], pinned: ["pinned-someday", "pinned-next"], upcoming: ["soon", "later"], undated: ["someday"], done: ["done"], more: 0, open: 7 });
  // Only future and undated work still fills the list, and neither is given a date.
  const ahead = [...Array.from({ length: 12 }, (_, i) => task("u" + i, "2027-01-" + String(i + 1).padStart(2, "0"))), task("n1"), task("n2")];
  const compact = list(ahead);
  assert.deepEqual([compact.upcoming.length, compact.undated, compact.more], [previewRows - 1, ["n1"], 6]);
  assert.ok(ahead.every(row => row.id.startsWith("u") || row.due === ""));
  // One spare row goes to the next date; none leaves only due and pinned work, with the rest counted.
  const due = n => Array.from({ length: n }, (_, i) => task("late" + i, "2026-12-01"));
  assert.deepEqual([list([...due(previewRows - 1), ...ahead]).upcoming, list([...due(previewRows - 1), ...ahead]).undated], [["u0"], []]);
  const full = list([...due(previewRows + 1), ...ahead, task("kept")], ["kept"]);
  assert.deepEqual([full.overdue.length, full.pinned, full.upcoming, full.undated, full.more], [previewRows + 1, ["kept"], [], [], 14]);
  // No upcoming work: undated tasks take every spare row.
  assert.equal(list(Array.from({ length: 10 }, (_, i) => task("d" + i))).undated.length, previewRows);

  // Rescheduling keeps the pin on the one row in its new group; unpinning keeps the task; completing removes it.
  const moved = tasks.map(row => row.id === "pinned-someday" ? { ...row, due: today } : row);
  const after = list(moved, ["pinned-someday", "pinned-next"]);
  assert.deepEqual([after.today, after.pinned], [["pinned-someday", "now"], ["pinned-next"]]);
  assert.deepEqual(list(tasks).undated, ["someday", "pinned-someday"]);
  const completed = list(tasks.map(row => row.id === "pinned-someday" ? { ...row, done: true } : row), ["pinned-someday"]);
  assert.ok(![...completed.pinned, ...completed.undated, ...completed.done].includes("pinned-someday"));
  // A task just added without a date is listed although older work fills the list; the vault returns it last.
  const busy = [...due(previewRows), ...ahead, task("older"), task("new"), task("newest")];
  const added = ["newest", "new"];
  const view = homeTasks({ tasks: busy, today, pinRank: () => -1, addedRank: row => added.indexOf(row.id) });
  assert.deepEqual([view.undated.map(row => row.id), view.upcoming.length, view.more], [["newest", "new"], 0, ahead.length + 1]);
});
