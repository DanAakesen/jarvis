import assert from "node:assert/strict";
import test from "node:test";
import { bodyHeadline, briefing, budgets, compare, fatMass, matchedSets, previousBounds, total } from "../src/health/health-progress.mjs";
import { windowBounds } from "../src/health/guided-health.mjs";
import { addDays, daysBetween } from "../src/home/home-data.mjs";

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

test("unknown is never counted as zero, and fat mass needs weight and body fat of the same day", () => {
  assert.equal(total([null, undefined]), null);
  assert.equal(total([null, 0]), 0);
  assert.deepEqual(fatMass([80, 80, null], [20, null, 20]), [16, null, null]);
  assert.deepEqual(budgets([500, null], 2400, 500), [2400, null]);
  assert.deepEqual(budgets([500], null, 500), [null]);
  const fat = compare([16], []), muscle = compare([null], [null]);
  assert.equal(fat.delta, null);
  assert.equal(bodyHeadline(fat, muscle, "month"), "Fat mass not compared · Muscle mass not measured");
  assert.equal(bodyHeadline(compare([15], [16]), compare([36.5], [36]), "month"), "Fat mass down · Muscle mass up");
  assert.equal(bodyHeadline(fat, muscle, "day"), "Daily weigh-in");
});

test("matched sets compare the same reps, and say nothing about change without them", () => {
  const lift = (day, weightKg, reps, exerciseName = "Bench") => ({ day, weightKg, reps, exerciseName });
  const period = { from: "2026-03-01", to: today }, previous = { from: "2026-02-01", to: "2026-02-18" };
  const [bench, squat] = matchedSets([lift("2026-03-02", 90, 3), lift("2026-03-02", 80, 5), lift("2026-02-03", 77.5, 5), lift("2026-03-04", 100, 5, "Squat")], period, previous);
  assert.deepEqual([bench.current.reps, bench.previous.weightKg, bench.change], [5, 77.5, 2.5]);
  assert.deepEqual([squat.previous, squat.change], [null, null]);
});

test("briefing: seven full days against the seven before, with every gap named and muscle never taken from anything else", () => {
  const year = daysBetween(addDays(today, -364), today), empty = () => year.map(() => null);
  const on = values => year.map(day => values[day] ?? null);
  const input = { today, year, weight: on({ "2026-03-05": 81, "2026-03-12": 80, [today]: 70 }), fat: on({ "2026-03-05": 20, "2026-03-12": 19 }), muscle: empty(),
    eaten: on({ "2026-03-12": 1800 }), protein: empty(), steps: empty(), sleep: empty(), sessions: [{ day: "2026-03-12", kind: "gym", minutes: 45 }, { day: today, kind: "run", minutes: 30 }],
    proteinTarget: 180, stepTarget: 6000, sleepTarget: 7 };
  const result = briefing(input);
  assert.deepEqual(result.week, { from: "2026-03-11", to: "2026-03-17" });
  assert.equal(result.headline, "Fat mass down · 1 session");
  assert.ok(result.gaps.includes("Muscle mass is not measured"));
  assert.ok(result.gaps.includes("Meals logged: 1 of 7 days"));
  assert.ok(result.gaps.includes("Sleep: 0 of 7 days"));
  const [body, , , sleep] = result.sections;
  assert.ok(body.lines[0].startsWith("Weight 80 kg, down 1 kg"));
  assert.deepEqual(sleep.lines, []);
});
