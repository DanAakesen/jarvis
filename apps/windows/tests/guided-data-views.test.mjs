import test from "node:test";
import assert from "node:assert/strict";
import { taskList } from "../src/library/task-list.mjs";
import { previousMonthStart, resolveCalendarGuide, resolveTasksGuide, resolveUsageGuide } from "../src/control/guided-data-views.mjs";

const makeTask = (id, due, extra = {}) => ({ id, title: id, noteId: "n1", due, time: "", priority: "Normal", done: false, ...extra });

test("Tasks guided view shows overdue work via native scope/day filter, clears stale search, and never repeats side effects", () => {
  const today = "2026-04-15";
  const rows = [
    makeTask("w-old", "2026-04-10", { scope: "Work" }),
    makeTask("w-today", today, { scope: "Work" }),
    makeTask("p-old", "2026-04-09", { scope: "Personal" }),
  ];
  const groupEls = { Overdue: { tag: "Overdue" }, Pinned: { tag: "Pinned" } };
  const listEl = { tag: "TasksList" };
  let scope = "All", day = "", query = "unrelated";
  const calls = [];
  const actions = {
    setScope: next => { calls.push(["scope", next]); scope = next; },
    setDay: next => { calls.push(["day", next]); day = next; },
    clearQuery: () => { calls.push(["clearQuery"]); query = ""; },
  };
  const tick = () => {
    const view = taskList({
      rows, scope, scopeOf: task => task.scope, sourceName: () => "Inbox", query, day, today,
      sort: "due", pinned: () => false, pinRank: () => -1, allDone: false,
    });
    return resolveTasksGuide({ topic: "tasks", scope: "work", filter: "overdue" }, {
      signedOut: false, loading: false, error: false, scope, day, query, today,
      groups: view.groups, filteredCount: view.filtered.length, listElement: listEl,
      groupElement: name => groupEls[name] ?? null,
    }, actions);
  };

  assert.equal(tick(), null);
  assert.deepEqual(calls, [["scope", "Work"], ["day", "overdue"], ["clearQuery"]]);
  assert.equal(tick(), groupEls.Overdue);
  assert.equal(tick(), groupEls.Overdue);
  assert.equal(calls.length, 3);
});

test("Tasks guided view handles pinned-only overdue tasks and rejects empty overdue scopes without fake success", () => {
  const today = "2026-04-15";
  const pinnedEl = { tag: "Pinned" };
  const actions = { setScope: () => {}, setDay: () => {}, clearQuery: () => {} };

  const pinnedOnly = taskList({
    rows: [makeTask("w-pin-old", "2026-04-01", { scope: "Work" })],
    scope: "Work", scopeOf: task => task.scope, sourceName: () => "Inbox", query: "", day: "overdue", today,
    sort: "due", pinned: () => true, pinRank: () => 0, allDone: false,
  });
  assert.equal(resolveTasksGuide({ topic: "tasks", scope: "work", filter: "overdue" }, {
    signedOut: false, loading: false, error: false, scope: "Work", day: "overdue", query: "", today,
    groups: pinnedOnly.groups, filteredCount: pinnedOnly.filtered.length, listElement: { tag: "List" },
    groupElement: name => name === "Pinned" ? pinnedEl : null,
  }, actions), pinnedEl);

  const personalOnly = taskList({
    rows: [makeTask("p-old", "2026-04-01", { scope: "Personal" })],
    scope: "Work", scopeOf: task => task.scope, sourceName: () => "Inbox", query: "", day: "overdue", today,
    sort: "due", pinned: () => false, pinRank: () => -1, allDone: false,
  });
  assert.throws(() => resolveTasksGuide({ topic: "tasks", scope: "work", filter: "overdue" }, {
    signedOut: false, loading: false, error: false, scope: "Work", day: "overdue", query: "", today,
    groups: personalOnly.groups, filteredCount: personalOnly.filtered.length, listElement: { tag: "List" },
    groupElement: () => null,
  }, actions), /^Error: No overdue tasks match that view\.$/);
});

test("Tasks guided view validates periods, filters, loading and failure states", () => {
  const calls = [];
  const actions = {
    setScope: v => calls.push(["scope", v]),
    setDay: v => calls.push(["day", v]),
    clearQuery: () => calls.push(["clearQuery"]),
  };
  const base = {
    signedOut: false, loading: false, error: false, scope: "All", day: "", query: "", today: "2026-04-15",
    groups: [], filteredCount: 0, listElement: { tag: "List" }, groupElement: () => null,
  };

  assert.equal(resolveTasksGuide({ topic: "tasks", scope: "work", filter: "overdue" }, { ...base, loading: true }, actions), null);
  assert.equal(calls.length, 0);
  assert.throws(() => resolveTasksGuide({ topic: "tasks", period: "week" }, base, actions), /That period is unavailable in Tasks\./);
  assert.throws(() => resolveTasksGuide({ topic: "tasks", filter: "free" }, base, actions), /That filter is unavailable in Tasks\./);
  assert.throws(() => resolveTasksGuide({ topic: "tasks", filter: "overdue", period: "today" }, base, actions), /cannot be combined/);
  assert.throws(() => resolveTasksGuide({ topic: "tasks" }, { ...base, signedOut: true }, actions), /Sign in to load your tasks\./);
  assert.throws(() => resolveTasksGuide({ topic: "tasks" }, { ...base, error: true }, actions), /Tasks could not be loaded\./);

  const upcomingEl = { tag: "Upcoming" };
  assert.equal(resolveTasksGuide({ topic: "tasks", period: "tomorrow" }, base, actions), null);
  assert.deepEqual(calls, [["day", "2026-04-16"]]);
  const tomorrowList = taskList({
    rows: [makeTask("t-tmrw", "2026-04-16", { scope: "Personal" })],
    scope: "All", scopeOf: task => task.scope, sourceName: () => "Inbox", query: "", day: "2026-04-16", today: "2026-04-15",
    sort: "due", pinned: () => false, pinRank: () => -1, allDone: false,
  });
  assert.equal(resolveTasksGuide({ topic: "tasks", period: "tomorrow" }, {
    ...base, day: "2026-04-16", groups: tomorrowList.groups, filteredCount: tomorrowList.filtered.length,
    groupElement: name => name === "Upcoming" ? upcomingEl : null,
  }, actions), upcomingEl);
});

test("Calendar guided view navigates to tomorrow day view for agenda and verified free periods without repeated side effects", () => {
  const mainEl = { tag: "DayTimeline" };
  const agendaEl = { tag: "SelectedDayAgenda" };
  const availabilityEl = { tag: "VerifiedFreePanel" };
  let period = "Week", selected = "2026-04-15", filter = "dentist", picked = "evt-1", loading = false;
  let availability = null;
  const calls = [];
  const actions = {
    setPeriod: next => { calls.push(["period", next]); period = next; loading = true; },
    setSelected: next => { calls.push(["selected", next]); selected = next; loading = true; },
    clearFilter: () => { calls.push(["clearFilter"]); filter = ""; },
    clearPicked: () => { calls.push(["clearPicked"]); picked = ""; },
    setAvailability: next => { calls.push(["availability", next.day, next.slots.length]); availability = next; },
    clearAvailability: () => { calls.push(["clearAvailability"]); availability = null; },
  };
  const tick = (request, overrides = {}) => resolveCalendarGuide(request, {
    locked: false, hasDraft: false, period, selected, filter, picked,
    today: "2026-04-15", now: "2026-04-15T10:00:00.000Z",
    loading, error: false, truncated: false,
    availabilityKey: availability?.key ?? null,
    mainElement: mainEl, agendaElement: agendaEl,
    availabilityElement: availability ? availabilityEl : null,
    ...overrides,
  }, actions);

  // Tomorrow agenda: transitions once, waits while loading, then highlights the real day agenda panel.
  assert.equal(tick({ topic: "calendar", period: "tomorrow" }), null);
  assert.deepEqual(calls, [["period", "Day"], ["selected", "2026-04-16"], ["clearFilter"], ["clearPicked"]]);
  assert.equal(tick({ topic: "calendar", period: "tomorrow" }), null);
  assert.equal(calls.length, 4);
  loading = false;
  assert.equal(tick({ topic: "calendar", period: "tomorrow" }), agendaEl);
  assert.equal(tick({ topic: "calendar", period: "tomorrow" }), agendaEl);
  assert.equal(calls.length, 4);

  // Tomorrow free periods with verified server availability: sets availability once, returns actual availability target (never mainEl).
  const tomorrowAvailability = {
    timeZone: "Europe/Copenhagen",
    start: "2026-04-15T22:00:00.000Z",
    end: "2026-04-16T22:00:00.000Z",
    minimumMinutes: 30,
    slots: [
      { start: "2026-04-16T08:00:00.000Z", end: "2026-04-16T09:30:00.000Z" },
    ],
  };
  assert.equal(tick({ topic: "calendar", period: "tomorrow", filter: "free", availability: tomorrowAvailability }), null);
  assert.deepEqual(calls.slice(4), [["availability", "2026-04-16", 1]]);
  // Never falls back to mainElement/agendaElement if availabilityElement is not mounted yet.
  assert.equal(tick({ topic: "calendar", period: "tomorrow", filter: "free", availability: tomorrowAvailability }, { availabilityElement: null }), null);
  assert.equal(tick({ topic: "calendar", period: "tomorrow", filter: "free", availability: tomorrowAvailability }), availabilityEl);
  assert.equal(tick({ topic: "calendar", period: "tomorrow", filter: "free", availability: tomorrowAvailability }), availabilityEl);
  assert.equal(calls.length, 5);

  // Verified empty slots [] is valid and still targets the rendered availability element (explicit empty state).
  const emptyAvailability = { ...tomorrowAvailability, slots: [] };
  assert.equal(tick({ topic: "calendar", period: "tomorrow", filter: "free", availability: emptyAvailability }), null);
  assert.deepEqual(calls.slice(5), [["availability", "2026-04-16", 0]]);
  assert.equal(tick({ topic: "calendar", period: "tomorrow", filter: "free", availability: emptyAvailability }), availabilityEl);
  assert.equal(calls.length, 6);

  // Switching to an ordinary calendar guided request clears stale availability.
  assert.equal(tick({ topic: "calendar", period: "tomorrow" }), null);
  assert.deepEqual(calls.slice(6), [["clearAvailability"]]);
  assert.equal(tick({ topic: "calendar", period: "tomorrow" }), agendaEl);
});

test("Calendar guided view rejects work scope, missing/invalid availability, unsupported commands, and avoids wrong dates", () => {
  assert.equal(previousMonthStart("2026-03-31"), "2026-02-01");
  assert.equal(previousMonthStart("2026-01-31"), "2025-12-01");

  const calls = [];
  const actions = {
    setPeriod: v => calls.push(["period", v]),
    setSelected: v => calls.push(["selected", v]),
    clearFilter: () => calls.push(["clearFilter"]),
    clearPicked: () => calls.push(["clearPicked"]),
    setAvailability: v => calls.push(["availability", v.day]),
    clearAvailability: () => calls.push(["clearAvailability"]),
  };
  const validTodayAvailability = {
    timeZone: "Europe/Copenhagen",
    start: "2026-04-14T22:00:00.000Z",
    end: "2026-04-15T22:00:00.000Z",
    minimumMinutes: 30,
    slots: [],
  };
  const base = {
    locked: false, hasDraft: false, period: "Day", selected: "2026-04-16", filter: "", picked: "",
    today: "2026-04-15", now: "2026-04-15T10:00:00.000Z", loading: false, error: false, truncated: false,
    availabilityKey: null, mainElement: { tag: "Main" }, agendaElement: { tag: "Agenda" }, availabilityElement: { tag: "Free" },
  };

  assert.throws(() => resolveCalendarGuide(null, base, actions), /^Error: That data view is unavailable\.$/);
  assert.throws(() => resolveCalendarGuide({ topic: "tasks", period: "today" }, base, actions), /^Error: That data view is unavailable\.$/);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", scope: "work" }, base, actions), /Work calendar is not available/);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", period: "week", filter: "free", availability: validTodayAvailability }, base, actions), /Free periods are only available for today or tomorrow\./);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", filter: "free", availability: validTodayAvailability }, base, actions), /Free periods are only available for today or tomorrow\./);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", period: "today", filter: "free" }, base, actions), /Verified calendar availability is required\./);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", period: "today", availability: validTodayAvailability }, base, actions), /Unexpected availability data\./);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", filter: "overdue" }, base, actions), /That filter is unavailable in Calendar\./);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", period: "tomorrow" }, { ...base, hasDraft: true }, actions), /Finish the current edit/);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", period: "tomorrow" }, { ...base, locked: true }, actions), /Sign in to load your calendar\./);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", period: "tomorrow" }, { ...base, error: true }, actions), /Calendar could not be loaded\./);
  assert.throws(() => resolveCalendarGuide({ topic: "calendar", period: "tomorrow" }, { ...base, truncated: true }, actions), /Calendar results were incomplete\./);
  assert.throws(() => resolveCalendarGuide(
    { topic: "calendar", period: "today", filter: "free", availability: validTodayAvailability },
    { ...base, selected: "2026-04-15", error: true },
    actions,
  ), /Calendar could not be loaded\./);
  assert.throws(() => resolveCalendarGuide(
    { topic: "calendar", period: "today", filter: "free", availability: validTodayAvailability },
    { ...base, selected: "2026-04-15", truncated: true },
    actions,
  ), /Calendar results were incomplete\./);
  assert.equal(calls.length, 0);

  // A failed free-periods command clears any stale availability already on screen (unless a draft is open).
  assert.throws(() => resolveCalendarGuide(
    { topic: "calendar", period: "today", filter: "free" },
    { ...base, availabilityKey: "stale-key" },
    actions,
  ), /Verified calendar availability is required\./);
  assert.deepEqual(calls, [["clearAvailability"]]);
  calls.length = 0;

  // last_month moves to the exact first day of the previous month in Month view.
  assert.equal(resolveCalendarGuide({ topic: "calendar", period: "last_month" }, { ...base, today: "2026-01-31" }, actions), null);
  assert.deepEqual(calls, [["period", "Month"], ["selected", "2025-12-01"]]);
});

test("Usage guided view navigates to cost breakdown, waits for matching period report, and never repeats side effects", () => {
  const breakdownEl = { tag: "Breakdown" };
  let period = "current_month", selected = 1713139200000, loading = false, reportPeriod = "current_month";
  const calls = [];
  const actions = {
    setPeriod: next => { calls.push(["period", next]); period = next; loading = true; },
    clearSelected: () => { calls.push(["clearSelected"]); selected = null; },
  };
  const tick = request => resolveUsageGuide(request, {
    signedOut: false, editingLayout: false, breakdownHidden: false, period, selected, loading, error: false,
    hasReport: true, reportPeriod, usesCost: true, breakdownCount: 3, breakdownElement: breakdownEl,
  }, actions);

  assert.equal(tick({ topic: "usage", period: "last_month" }), null);
  assert.deepEqual(calls, [["period", "last_month"], ["clearSelected"]]);
  // Still loading: pending, no extra setter calls.
  assert.equal(tick({ topic: "usage", period: "last_month" }), null);
  // Finished loading flag cleared before report period matched: still pending (never show stale month).
  loading = false;
  assert.equal(tick({ topic: "usage", period: "last_month" }), null);
  reportPeriod = "last_month";
  assert.equal(tick({ topic: "usage", period: "last_month" }), breakdownEl);
  assert.equal(tick({ topic: "usage", period: "last_month" }), breakdownEl);
  assert.equal(calls.length, 2);
});

test("Usage guided view rejects unsupported periods, hidden or unpriced breakdowns, and edit mode without mutating layout", () => {
  const calls = [];
  const actions = {
    setPeriod: v => calls.push(["period", v]),
    clearSelected: () => calls.push(["clearSelected"]),
  };
  const base = {
    signedOut: false, editingLayout: false, breakdownHidden: false, period: "current_month", selected: null,
    loading: false, error: false, hasReport: true, reportPeriod: "current_month", usesCost: true,
    breakdownCount: 2, breakdownElement: { tag: "Breakdown" },
  };

  assert.throws(() => resolveUsageGuide({ topic: "usage", period: "today" }, base, actions), /That period is unavailable in Usage\./);
  assert.throws(() => resolveUsageGuide({ topic: "usage", period: "tomorrow" }, base, actions), /That period is unavailable in Usage\./);
  assert.throws(() => resolveUsageGuide({ topic: "usage", scope: "work" }, base, actions), /That scope is unavailable in Usage\./);
  assert.throws(() => resolveUsageGuide({ topic: "usage", filter: "overdue" }, base, actions), /That filter is unavailable in Usage\./);
  assert.throws(() => resolveUsageGuide({ topic: "usage" }, { ...base, signedOut: true }, actions), /Sign in to load usage\./);
  assert.throws(() => resolveUsageGuide({ topic: "usage" }, { ...base, editingLayout: true }, actions), /Finish editing the Usage layout/);
  assert.throws(() => resolveUsageGuide({ topic: "usage" }, { ...base, breakdownHidden: true }, actions), /Breakdown panel is hidden\./);
  assert.throws(() => resolveUsageGuide({ topic: "usage" }, { ...base, usesCost: false }, actions), /No recorded cost is available/);
  assert.throws(() => resolveUsageGuide({ topic: "usage" }, { ...base, breakdownCount: 0 }, actions), /No cost breakdown entries/);
  assert.throws(() => resolveUsageGuide({ topic: "usage" }, { ...base, error: true, hasReport: false }, actions), /Usage could not be loaded\./);
  assert.equal(calls.length, 0);
});
