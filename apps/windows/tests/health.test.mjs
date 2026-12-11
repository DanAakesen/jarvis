import test from "node:test";
import assert from "node:assert/strict";
import { catchUp, liftsByExercise, sessionsOf, weeksOf, zoneMinutes } from "../src/health/health-math.mjs";

test("a slow day raises what the rest of the week needs", () => {
  // Thursday after two slow days: three finished days, today is index 3.
  const week = catchUp([9000, 4000, 5000, 2000, null, null, null], 3, 9000);
  assert.equal(week.weekly, 63000);
  assert.equal(week.soFar, 20000);
  assert.equal(week.ahead, -9000);
  assert.equal(week.needed, 11250);
  assert.equal(catchUp([9000, 9000, 9000, 9000, 9000, 9000, 9000], 7, 9000).needed, null);
});

test("a day without a nutrition log is left out of the deficit week, never counted as zero", () => {
  const week = catchUp([400, null, 200, null, null, null, null], 3, 300, true);
  assert.equal(week.logged, 2);
  assert.equal(week.ahead, 0);
  assert.equal(week.needed, 375);
  assert.equal(catchUp([null, null, null, null, null, null, null], 2, 300, true).ahead, null);
});

test("minutes fall in five equal zones from half the maximum heart rate", () => {
  assert.deepEqual(zoneMinutes([80, 95, 114, 133, 152, 171, 190, null], 190), [1, 1, 1, 1, 2]);
  assert.deepEqual(zoneMinutes([120], 0), [0, 0, 0, 0, 0]);
});

test("a logged session next to a synced one of the same kind counts once, and weeks are judged against both targets", () => {
  const synced = [{ id: "a", workout_type: "Traditional Strength Training", workout_date: "2026-03-02", start_at: "2026-03-02T17:00:00Z", duration_seconds: 3600, distance_value: null },
    { id: "b", workout_type: "Running", workout_date: "2026-03-04", start_at: "2026-03-04T06:00:00Z", duration_seconds: 1800, distance_value: 5000, distance_unit: "m" }];
  const logged = [{ id: "c", sessionType: "legs_core", startedAt: "2026-03-02T17:40:00Z" }, { id: "d", sessionType: "arms_shoulders", startedAt: "2026-03-05T17:00:00Z", durationMinutes: 45 }];
  const sessions = sessionsOf(synced, logged);
  assert.deepEqual(sessions.map(s => s.id), ["a", "b", "d"]);
  assert.equal(sessions[1].km, 5);
  const [week, next] = weeksOf(sessions, ["2026-03-02", "2026-03-09"], 2, 1);
  assert.deepEqual([week.gym, week.run, week.met, week.minutes], [2, 1, true, 135]);
  assert.deepEqual([next.short, next.met], [3, false]);
  assert.equal(weeksOf(sessions, ["2026-03-02"], null, null)[0].met, null);
});

test("lifts group by exercise with the best set by estimated maximum and the gain of each entry", () => {
  const lift = (id, exerciseName, performedAt, weightKg, reps) => ({ id, exerciseName, performedAt, weightKg, reps, sets: 3 });
  const [squat, press] = liftsByExercise([lift("1", "Squat", "2026-01-10T10:00:00Z", 60, 5), lift("2", "squat ", "2026-05-20T10:00:00Z", 66, 5), lift("3", "Press", "2026-05-01T10:00:00Z", 30, 10)], "2026-06-01");
  assert.equal(squat.best.id, "2");
  assert.equal(squat.best.max, 77);
  assert.equal(squat.entries[1].gain, 7);
  assert.equal(squat.change90, 7);
  assert.equal(press.change90, null);
});
