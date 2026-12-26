import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addDays, daysBetween } from "../src/home/home-data.mjs";
import { workoutTypes } from "../src/health/health-math.mjs";
import {
  DEFAULT_MUSCLE_GROUPS,
  GUIDE_ERRORS,
  calendarLastMonth,
  filterWorkoutLog,
  hasSleepTrendData,
  matchMuscleGroup,
  resolveHealthGuide,
  rowsCoverPeriod,
  stepsValueForPeriod,
  windowBounds,
  workoutLogCoversPeriod,
} from "../src/health/guided-health.mjs";

const isoNoon = day => `${day}T12:00:00`;

function makeHarness(overrides = {}) {
  const today = overrides.today ?? "2026-04-15";
  const state = {
    tab: overrides.tab ?? "overview",
    span: overrides.span ?? "month",
    muscle: overrides.muscle ?? "",
    sessionFilter: overrides.sessionFilter ?? "all",
  };
  const calls = [];
  const hiddenByTab = overrides.hiddenByTab ?? {};
  const panelsByTab = overrides.panelsByTab ?? {
    training: { "Workout log": { id: "panel:workout-log" }, Sessions: { id: "panel:sessions" } },
    sleep: { Trend: { id: "panel:sleep-trend" } },
    steps: { "Every day": { id: "panel:steps-every-day" } },
  };
  const reads = {
    workouts: overrides.workouts ?? { loading: false, data: { items: [], partial: false, from: addDays(today, -364), to: today } },
    workoutLog: overrides.workoutLog ?? { loading: false, data: { items: [], hasMore: false } },
    sleep: overrides.sleep ?? { loading: false, data: { items: [], partial: false, from: addDays(today, -364), to: today } },
    steps: overrides.steps ?? { loading: false, data: { items: [], partial: false, from: addDays(today, -364), to: today } },
  };
  const ctx = () => ({
    today,
    tab: state.tab,
    span: state.span,
    day: overrides.day,
    muscle: state.muscle,
    sessionFilter: state.sessionFilter,
    busy: Boolean(overrides.busy),
    hiddenPanels: hiddenByTab[state.tab] ?? [],
    muscleChoices: overrides.muscleChoices ?? DEFAULT_MUSCLE_GROUPS,
    setTab: next => { calls.push(["tab", next]); state.tab = next; },
    setSpan: next => { calls.push(["span", next]); state.span = next; },
    setMuscle: next => { calls.push(["muscle", next]); state.muscle = next; },
    setSessionFilter: next => { calls.push(["sessionFilter", next]); state.sessionFilter = next; },
    readWorkouts: () => reads.workouts,
    readWorkoutLog: () => reads.workoutLog,
    readSleep: () => reads.sleep,
    readSteps: () => reads.steps,
    findPanel: title => (panelsByTab[state.tab] ?? {})[title] ?? null,
  });
  return { state, calls, reads, run: (topic, req) => resolveHealthGuide(topic, req, ctx()) };
}

describe("calendar last_month and window bounds", () => {
  it("computes exact previous calendar month without substituting rolling 30 days", () => {
    assert.deepEqual(calendarLastMonth("2026-04-15"), {
      from: "2026-03-01", to: "2026-03-31", month: "2026-03", days: 31,
    });
    assert.deepEqual(calendarLastMonth("2026-03-10"), {
      from: "2026-02-01", to: "2026-02-28", month: "2026-02", days: 28,
    });
    assert.deepEqual(calendarLastMonth("2024-03-05"), {
      from: "2024-02-01", to: "2024-02-29", month: "2024-02", days: 29,
    });
    assert.deepEqual(calendarLastMonth("2026-01-01"), {
      from: "2025-12-01", to: "2025-12-31", month: "2025-12", days: 31,
    });
    assert.deepEqual(calendarLastMonth("2026-05-01"), {
      from: "2026-04-01", to: "2026-04-30", month: "2026-04", days: 30,
    });
  });

  it("slices bounded last_month strictly between first and end, distinct from this month", () => {
    const lastMonth = windowBounds("2026-04-15", "last_month");
    const month = windowBounds("2026-04-15", "month");

    assert.equal(lastMonth.from, "2026-03-01");
    assert.equal(lastMonth.to, "2026-03-31");
    assert.equal(lastMonth.days.length, 31);
    assert.equal(lastMonth.bounded, true);
    assert.equal(lastMonth.coveredByYear, true);
    assert.deepEqual(lastMonth.year.slice(lastMonth.first, lastMonth.end), lastMonth.days);
    assert.ok(!lastMonth.days.includes("2026-04-01"));

    assert.equal(month.from, "2026-04-01");
    assert.equal(month.to, "2026-04-15");
    assert.equal(month.days.length, 15);
  });
});

describe("workoutTypes and workout log filtering", () => {
  it("bounds workoutTypes by both from and to when to is supplied", () => {
    const logged = [
      { id: "feb", startedAt: isoNoon("2026-02-28"), sessionType: "gym", muscleGroups: ["Chest"] },
      { id: "mar1", startedAt: isoNoon("2026-03-04"), sessionType: "gym", muscleGroups: ["Chest", "Triceps"] },
      { id: "mar2", startedAt: isoNoon("2026-03-21"), sessionType: "gym", muscleGroups: ["Chest"] },
      { id: "apr1", startedAt: isoNoon("2026-04-02"), sessionType: "gym", muscleGroups: ["Chest"] },
    ];
    const synced = [
      { workout_date: "2026-03-10", workout_type: "running" },
      { workout_date: "2026-04-05", workout_type: "running" },
    ];

    const marchOnly = workoutTypes({ logged, synced, from: "2026-03-01", to: "2026-03-31" });
    assert.equal(marchOnly.find(r => r.group === "split" && r.name === "Chest")?.count, 2);
    assert.equal(marchOnly.find(r => r.group === "activity" && r.name === "Running")?.count, 1);

    const openEnded = workoutTypes({ logged, synced, from: "2026-03-01" });
    assert.equal(openEnded.find(r => r.group === "split" && r.name === "Chest")?.count, 3);
    assert.equal(openEnded.find(r => r.group === "activity" && r.name === "Running")?.count, 2);
  });

  it("filters WorkoutLog by calendar bounds and exact muscle group without inferring legacy sessionType", () => {
    const items = [
      { id: "before", startedAt: isoNoon("2026-02-28"), sessionType: "chest_triceps_core", muscleGroups: ["Chest"] },
      { id: "hit1", startedAt: isoNoon("2026-03-01"), sessionType: "gym", muscleGroups: ["Chest", "Triceps"] },
      { id: "hit2", startedAt: isoNoon("2026-03-31"), sessionType: "gym", muscleGroups: ["Chest"] },
      { id: "legacy", startedAt: isoNoon("2026-03-15"), sessionType: "chest_triceps_core", muscleGroups: [] },
      { id: "deleted", startedAt: isoNoon("2026-03-18"), sessionType: "gym", muscleGroups: ["Chest"], deletedAt: "2026-03-19T00:00:00Z" },
      { id: "after", startedAt: isoNoon("2026-04-01"), sessionType: "gym", muscleGroups: ["Chest"] },
    ];

    const chestMarch = filterWorkoutLog(items, { from: "2026-03-01", to: "2026-03-31", muscle: "Chest" });
    assert.deepEqual(chestMarch.map(w => w.id), ["hit1", "hit2"]);

    const untaggedMarch = filterWorkoutLog(items, { from: "2026-03-01", to: "2026-03-31", muscle: "No muscle group" });
    assert.deepEqual(untaggedMarch.map(w => w.id), ["legacy"]);
  });

  it("matches only real muscle choices with no language parsing", () => {
    assert.deepEqual(matchMuscleGroup(undefined), { ok: true, muscle: "" });
    assert.deepEqual(matchMuscleGroup(null), { ok: true, muscle: "" });
    assert.deepEqual(matchMuscleGroup("chest"), { ok: true, muscle: "Chest" });
    assert.deepEqual(matchMuscleGroup("  SHOULDERS  "), { ok: true, muscle: "Shoulders" });
    assert.deepEqual(matchMuscleGroup("pecs"), { ok: false });
    assert.deepEqual(matchMuscleGroup("upper body"), { ok: false });
    assert.deepEqual(matchMuscleGroup("chest last month"), { ok: false });
    assert.deepEqual(matchMuscleGroup("   "), { ok: false });
  });
});

describe("strict period coverage checks", () => {
  it("requires non-partial rows whose queried range covers from..to", () => {
    assert.equal(rowsCoverPeriod({ items: [], partial: false, from: "2025-04-16", to: "2026-04-15" }, "2026-03-01", "2026-03-31"), true);
    assert.equal(rowsCoverPeriod({ items: [], partial: true, from: "2025-04-16", to: "2026-04-15" }, "2026-03-01", "2026-03-31"), false);
    assert.equal(rowsCoverPeriod({ items: [], partial: false, from: "2026-03-05", to: "2026-04-15" }, "2026-03-01", "2026-03-31"), false);
    assert.equal(rowsCoverPeriod({ items: [], partial: false }, "2026-03-01", "2026-03-31"), false);
  });

  it("verifies workout log coverage from hasMore and oldest loaded non-deleted entry", () => {
    assert.equal(workoutLogCoversPeriod({ items: [], hasMore: false }, "2026-03-01", "2026-03-31"), true);
    assert.equal(workoutLogCoversPeriod({ items: [] }, "2026-03-01", "2026-03-31"), false);
    // Strict 1-day buffer before `from` handles UTC-to-local midnight boundary shifts.
    assert.equal(
      workoutLogCoversPeriod({ items: [{ startedAt: isoNoon("2026-02-27") }], hasMore: true }, "2026-03-01", "2026-03-31"),
      true,
    );
    assert.equal(
      workoutLogCoversPeriod({ items: [{ startedAt: isoNoon("2026-02-28") }], hasMore: true }, "2026-03-01", "2026-03-31"),
      false,
    );
    assert.equal(
      workoutLogCoversPeriod({ items: [{ startedAt: isoNoon("2026-03-10") }], hasMore: true }, "2026-03-01", "2026-03-31"),
      false,
    );
    assert.equal(
      workoutLogCoversPeriod(
        { items: [{ startedAt: isoNoon("2026-02-10"), deletedAt: "2026-02-11T00:00:00Z" }], hasMore: true },
        "2026-03-01",
        "2026-03-31",
      ),
      false,
    );
  });
});

describe("resolveHealthGuide: training", () => {
  it("drives Chest last_month idempotently through transition, loading, and highlight", () => {
    const h = makeHarness({
      workoutLog: { loading: true },
    });

    // Tick 1: switches tab, span, and canonical muscle; returns null while React settles.
    assert.equal(h.run("training", { topic: "training", period: "last_month", muscle: "chest" }), null);
    assert.deepEqual(h.state, { tab: "training", span: "last_month", muscle: "Chest", sessionFilter: "all" });

    // Tick 2: still loading workout log -> pending (null), no duplicate state writes.
    const writesAfterTick1 = h.calls.length;
    assert.equal(h.run("training", { topic: "training", period: "last_month", muscle: "chest" }), null);
    assert.equal(h.calls.length, writesAfterTick1);

    // Tick 3: workout log finishes with complete coverage -> returns Workout log element.
    h.reads.workoutLog = {
      loading: false,
      data: {
        hasMore: false,
        items: [{ id: "w1", startedAt: isoNoon("2026-03-12"), muscleGroups: ["Chest"] }],
      },
    };
    const el = h.run("training", { topic: "training", period: "last_month", muscle: "chest" });
    assert.deepEqual(el, { id: "panel:workout-log" });

    // Tick 4: second verification poll is completely idempotent (no writes, same element).
    assert.deepEqual(h.run("training", { topic: "training", period: "last_month", muscle: "chest" }), el);
    assert.equal(h.calls.length, writesAfterTick1);
  });

  it("allows 0 matching Chest workouts when coverage is complete, but throws when coverage is truncated", () => {
    const complete = makeHarness({
      tab: "training", span: "last_month", muscle: "Chest",
      workoutLog: { loading: false, data: { items: [], hasMore: false } },
    });
    assert.deepEqual(
      complete.run("training", { topic: "training", period: "last_month", muscle: "chest" }),
      { id: "panel:workout-log" },
    );

    const truncated = makeHarness({
      tab: "training", span: "last_month", muscle: "Chest",
      workoutLog: {
        loading: false,
        data: { items: [{ id: "w1", startedAt: isoNoon("2026-03-20"), muscleGroups: ["Chest"] }], hasMore: true },
      },
    });
    assert.throws(
      () => truncated.run("training", { topic: "training", period: "last_month", muscle: "chest" }),
      { message: GUIDE_ERRORS.INCOMPLETE_COVERAGE },
    );
  });

  it("clears muscle and sessionFilter and highlights Sessions when no muscle is requested", () => {
    const h = makeHarness({
      tab: "training", span: "month", muscle: "Chest", sessionFilter: "run",
    });

    assert.equal(h.run("training", { topic: "training", period: "last_month" }), null);
    assert.deepEqual(h.state, { tab: "training", span: "last_month", muscle: "", sessionFilter: "all" });
    assert.deepEqual(h.run("training", { topic: "training", period: "last_month" }), { id: "panel:sessions" });
  });

  it("rejects invalid period or muscle without mutating any native UI state", () => {
    const h = makeHarness({ tab: "overview", span: "month", muscle: "Back", sessionFilter: "gym" });

    assert.throws(() => h.run("training", { topic: "training", period: "today" }), { message: GUIDE_ERRORS.INVALID_PERIOD });
    assert.throws(() => h.run("training", { topic: "training", period: "tomorrow" }), { message: GUIDE_ERRORS.INVALID_PERIOD });
    assert.throws(() => h.run("training", { topic: "training", period: "last_month", muscle: "pecs" }), { message: GUIDE_ERRORS.INVALID_MUSCLE });
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.state, { tab: "overview", span: "month", muscle: "Back", sessionFilter: "gym" });
  });
});

describe("resolveHealthGuide: sleep", () => {
  const marchNights = daysBetween("2026-03-01", "2026-03-10").map(day => ({ sleep_date: day, total_sleep_hours: 7.4 }));

  it("shows the Trend panel only when coverage is complete and actual 7-night trend points exist", () => {
    const h = makeHarness({
      sleep: { loading: false, data: { items: marchNights, partial: false, from: "2025-04-16", to: "2026-04-15" } },
    });

    assert.equal(h.run("sleep", { topic: "sleep", period: "last_month" }), null);
    assert.deepEqual(h.state, { tab: "sleep", span: "last_month", muscle: "", sessionFilter: "all" });
    assert.deepEqual(h.run("sleep", { topic: "sleep", period: "last_month" }), { id: "panel:sleep-trend" });
  });

  it("rejects partial coverage, empty sleep, or sparse nights that produce no rolling trend line", () => {
    const sparse = [
      { sleep_date: "2026-03-05", total_sleep_hours: 7.1 },
      { sleep_date: "2026-03-19", total_sleep_hours: 7.5 },
    ];
    assert.deepEqual(hasSleepTrendData(sparse, "2026-04-15", "last_month"), { nights: 2, trendPoints: 0 });

    const hSparse = makeHarness({
      tab: "sleep", span: "last_month",
      sleep: { loading: false, data: { items: sparse, partial: false, from: "2025-04-16", to: "2026-04-15" } },
    });
    assert.throws(() => hSparse.run("sleep", { topic: "sleep", period: "last_month" }), { message: GUIDE_ERRORS.NO_SLEEP_TREND });

    const hEmpty = makeHarness({ tab: "sleep", span: "last_month" });
    assert.throws(() => hEmpty.run("sleep", { topic: "sleep", period: "last_month" }), { message: GUIDE_ERRORS.NO_SLEEP_DATA });

    const hPartial = makeHarness({
      tab: "sleep", span: "last_month",
      sleep: { loading: false, data: { items: marchNights, partial: true, from: "2025-04-16", to: "2026-04-15" } },
    });
    assert.throws(() => hPartial.run("sleep", { topic: "sleep", period: "last_month" }), { message: GUIDE_ERRORS.INCOMPLETE_COVERAGE });
  });

  it("rejects unsupported periods or muscle filter on sleep without mutating state", () => {
    const h = makeHarness();
    assert.throws(() => h.run("sleep", { topic: "sleep", period: "today" }), { message: GUIDE_ERRORS.INVALID_PERIOD });
    assert.throws(() => h.run("sleep", { topic: "sleep", period: "month", muscle: "chest" }), { message: GUIDE_ERRORS.INVALID_FILTER });
    assert.equal(h.calls.length, 0);
  });
});

describe("resolveHealthGuide: steps fallback", () => {
  it("replaces a historical day for today and uses calendar spans after returning", () => {
    const h = makeHarness({ tab: "steps", span: "day", day: "2026-04-14" });
    assert.equal(h.run("steps", { period: "today" }), null);
    assert.deepEqual(h.calls, [["span", "day"]]);
    for (const period of ["week", "month"]) {
      assert.equal(h.run("steps", { period }), null);
      assert.equal(h.state.span, period);
    }
  });

  it("requires actual synced steps for today on the default/today period (never substitutes yesterday)", () => {
    const yesterdayOnly = [{ metric_date: "2026-04-14", value: 9200 }];
    assert.deepEqual(stepsValueForPeriod(yesterdayOnly, "2026-04-15", "today", "day"), { hasData: false, todaySteps: null });

    const hMissingToday = makeHarness({
      steps: { loading: false, data: { items: yesterdayOnly, partial: false, from: "2025-04-16", to: "2026-04-15" } },
    });
    assert.equal(hMissingToday.run("steps", { topic: "steps", period: "today" }), null);
    assert.deepEqual(hMissingToday.state, { tab: "steps", span: "day", muscle: "", sessionFilter: "all" });
    assert.throws(() => hMissingToday.run("steps", { topic: "steps", period: "today" }), { message: GUIDE_ERRORS.NO_STEPS_TODAY });

    hMissingToday.reads.steps = {
      loading: false,
      data: {
        items: [...yesterdayOnly, { metric_date: "2026-04-15", value: 5400 }],
        partial: false, from: "2025-04-16", to: "2026-04-15",
      },
    };
    assert.deepEqual(hMissingToday.run("steps", { topic: "steps" }), { id: "panel:steps-every-day" });
  });

  it("supports week, month, and true calendar last_month on steps and rejects tomorrow", () => {
    const h = makeHarness({
      steps: {
        loading: false,
        data: { items: [{ metric_date: "2026-03-14", value: 8100 }], partial: false, from: "2025-04-16", to: "2026-04-15" },
      },
    });
    assert.equal(h.run("steps", { topic: "steps", period: "last_month" }), null);
    assert.deepEqual(h.state, { tab: "steps", span: "last_month", muscle: "", sessionFilter: "all" });
    assert.deepEqual(h.run("steps", { topic: "steps", period: "last_month" }), { id: "panel:steps-every-day" });

    const hInvalid = makeHarness();
    assert.throws(() => hInvalid.run("steps", { topic: "steps", period: "tomorrow" }), { message: GUIDE_ERRORS.INVALID_PERIOD });
    assert.equal(hInvalid.calls.length, 0);
  });
});

describe("resolveHealthGuide: busy, hidden panel, and load error guards", () => {
  it("refuses to drive Health while editing layout or an entry form is open", () => {
    const h = makeHarness({ busy: true });
    assert.throws(() => h.run("sleep", { topic: "sleep", period: "month" }), { message: GUIDE_ERRORS.BUSY });
    assert.equal(h.calls.length, 0);
  });

  it("checks hidden panels on the target tab after switching tabs", () => {
    const h = makeHarness({
      tab: "overview",
      hiddenByTab: { training: ["Workout log"] },
      workoutLog: { loading: false, data: { items: [], hasMore: false } },
    });
    assert.equal(h.run("training", { topic: "training", period: "last_month", muscle: "chest" }), null);
    assert.equal(h.state.tab, "training");
    assert.throws(
      () => h.run("training", { topic: "training", period: "last_month", muscle: "chest" }),
      { message: GUIDE_ERRORS.PANEL_HIDDEN },
    );
  });

  it("throws LOAD_FAILED when the required health read fails", () => {
    const h = makeHarness({
      tab: "steps", span: "day",
      steps: { loading: false, error: "Network error" },
    });
    assert.throws(() => h.run("steps", { topic: "steps", period: "today" }), { message: GUIDE_ERRORS.LOAD_FAILED });
  });
});

import { stepsDestination } from "../src/control/steps-destination.mjs";
it("chooses one available steps view from the saved Home and Health layouts", () => {
  const tile={id:"activity",off:[],hidden:false}, hidden=[];
  const storage={getItem:key=>JSON.stringify(key.endsWith("home.v1")?{items:[tile]}:{steps:{hidden}})};
  assert.equal(stepsDestination(storage),"home");
  tile.hidden=true;
  assert.equal(stepsDestination(storage),"health");
  tile.hidden=false; tile.off.push("steps");
  assert.equal(stepsDestination(storage),"health");
  hidden.push("Every day");
  assert.equal(stepsDestination(storage),null);
  tile.off=[];
  assert.equal(stepsDestination(storage),"home");
});
