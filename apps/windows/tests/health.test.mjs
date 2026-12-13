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
import { activityName as activityNameNow, workoutTypes as workoutTypesNow } from "../src/health/health-math.mjs";
import { confirmedTraining } from "../shared/training-receipt.mjs";
import { workspaceRequest as requestNow } from "../electron/workspace-request.mjs";
test("logged workouts count per muscle group and once per kind of activity", () => {
  const types = workoutTypesNow({ from: "2026-12-01",
    logged: [{ startedAt: "2026-12-08T17:35:00", sessionType: "chest_triceps_core", muscleGroups: ["Chest", "Triceps"] }, { startedAt: "2026-12-10T18:00:00", sessionType: "legs_core", muscleGroups: ["Quads", "Cardio"] },
      { startedAt: "2026-12-09T18:00:00", sessionType: "other", muscleGroups: [], title: "Climbing" }, { startedAt: "2026-11-20T18:00:00", sessionType: "cardio", muscleGroups: ["Cardio"] },
      { startedAt: "2026-12-07T18:00:00", sessionType: "cardio", muscleGroups: ["Cardio"], deletedAt: "2026-12-07T19:00:00Z" }],
    synced: [{ workout_date: "2026-12-08", workout_type: "Traditional Strength Training" }, { workout_date: "2026-12-06", workout_type: "traditional_strength_training" },
      { workout_date: "2026-12-05", workout_type: "Outdoor Walk" }, { workout_date: "2026-12-04", workout_type: "walking" }] });
  // A workout counts once for each of its groups; one from before groups existed is named as such. Earlier and removed workouts are left out.
  assert.deepEqual(types.filter(row => row.group === "split").map(row => [row.name, row.count]), [["Cardio", 1], ["Chest", 1], ["No muscle group", 1], ["Quads", 1], ["Triceps", 1]]);
  // The chest day has a watch workout, so it adds no second strength session; the quads and cardio day has none, so it adds one of each.
  assert.deepEqual(types.filter(row => row.group === "activity").map(row => [row.name, row.count]), [["Strength training", 3], ["Walking", 2], ["Cardio", 1], ["Climbing", 1]]);
  // The server returns muscle groups in its own order; the save is still confirmed.
  assert(confirmedTraining({ id: "w", muscleGroups: ["Chest", "Triceps"], deletedAt: null }, { muscleGroups: ["Triceps", "Chest"] }, "w"));
  assert(!confirmedTraining({ id: "w", muscleGroups: ["Chest"], deletedAt: null }, { muscleGroups: ["Triceps", "Chest"] }, "w"));
  assert.equal(requestNow("logLift", { idempotencyKey: "0f0e0d0c-0b0a-4908-8706-050403020100", exerciseName: "Squat" }).path, "/health/max-lifts");
  assert.equal(requestNow("exercises", { limit: "200" }).path, "/health/exercises?limit=200");
    assert.equal(activityNameNow("Indoor Run"), "Running");});
