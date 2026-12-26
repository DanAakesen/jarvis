import test from "node:test";
import assert from "node:assert/strict";
import { calorieBudget, catchUp, dayBudgets, dayEnergy, dayTotals, liftsByExercise, parseSleepGoal, periodBurn, saveSleepGoal, sessionsOf, sleepGoalConflict, sleepPercent, sleepShare, weeksOf, zoneMinutes } from "../src/health/health-math.mjs";
import {GoalEdits} from "../src/ui/goal-edits.ts";

test("Enter and blur submit one goal, the next edit waits and a refused save can be retried", async () => {
  const edits = new GoalEdits(), gate = Promise.withResolvers(), sent = [], shown = [];
  const save = (n, trigger = "enter") => edits.save(trigger, async () => { sent.push(n); await gate.promise; }, () => shown.push(n), assert.fail);
  const enter = save(9);
  assert.equal(save(9, "blur"), enter);
  await Promise.resolve();
  edits.changed();
  const next = save(8);
  assert.equal(save(8, "blur"), next);
  assert.deepEqual(sent, [9]);
  gate.resolve();
  await next;
  assert.deepEqual(sent, [9, 8]);
  assert.deepEqual(shown, [8]);
  edits.changed();
  await edits.save("enter", () => { throw Error("offline"); }, assert.fail, e => shown.push(e.message));
  await save(7);
  assert.deepEqual(shown, [8, "offline", 7]);
});

test("a failed goal waits for Enter or a real edit, including when blur attempted the first save", async () => {
  for (const trigger of ["enter", "blur"]) {
    const edits = new GoalEdits(), feedback = [], sent = [];
    const submit = (how, value = 9) => edits.save(how, async () => {
      sent.push(value);
      if (sent.length < 3) throw Error("Press Enter to retry.");
    }, () => feedback.push("saved"), e => feedback.push(e.message));
    await submit(trigger);
    await submit("blur");
    await submit("blur");
    assert.deepEqual(sent, [9]);
    assert.deepEqual(feedback, ["Press Enter to retry."]);
    const retry = submit("enter");
    assert.equal(submit("enter"), retry);
    assert.equal(submit("blur"), retry);
    await retry;
    await submit("blur");
    assert.deepEqual(sent, [9, 9]);
    edits.changed();
    await submit("blur", 8);
    assert.deepEqual(sent, [9, 9, 8]);
    assert.deepEqual(feedback, ["Press Enter to retry.", "Press Enter to retry.", "saved"]);
  }
});

test("a failed local clear keeps the stored goal through blur and retries once on Enter", async () => {
  const edits = new GoalEdits(), feedback = [];
  let stored = 140, attempts = 0;
  const clear = trigger => edits.save(trigger, () => {
    if (++attempts === 1) throw Error("Storage unavailable");
    stored = null;
  }, () => feedback.push("cleared"), error => feedback.push(error.message));
  await clear("enter");
  await clear("blur");
  await clear("blur");
  assert.equal(stored, 140);
  assert.equal(attempts, 1);
  assert.deepEqual(feedback, ["Storage unavailable"]);
  await Promise.all([clear("enter"), clear("blur")]);
  assert.equal(stored, null);
  assert.equal(attempts, 2);
  assert.deepEqual(feedback, ["Storage unavailable", "cleared"]);
});

test("the calorie budget follows the Nutrition targets and is unknown when one is unset", () => {
  assert.equal(calorieBudget(2100, 400, 500), 2000);
  assert.equal(calorieBudget(2100, 400, 0), 2500);
  assert.equal(calorieBudget(null, 400, 500), null);
  assert.equal(calorieBudget(2100, null, 500), null);
  assert.equal(calorieBudget(2100, 400, null), null);
});

test("a sleep goal of zero is a goal, blank text is none and nothing is divided by zero", () => {
  assert.equal(parseSleepGoal("0"), 0);
  assert.equal(parseSleepGoal(" 8,25 "), 8.25);
  assert.equal(parseSleepGoal("24"), 24);
  for (const text of ["", "  ", null, undefined, "-1", "25", "eight"]) assert.equal(parseSleepGoal(text), null, String(text));
  assert.equal(sleepShare(6, 8), .75);
  assert.equal(sleepShare(0, 0), 1);
  assert.equal(sleepPercent(6, 0), 100);
  assert.equal(sleepPercent(9, 8), 100);
  assert.equal(sleepPercent(6, null), null);
  assert.equal(sleepPercent(null, 8), null);
});

test("a shared 6.75 h goal is replaced by a 7,5 h one typed either way, and an unset goal by the first save", () => {
  for (const text of ["7,5", "7.5"]) assert.equal(parseSleepGoal(text), 7.5);
  assert.equal(parseSleepGoal("6,75"), 6.75);
  assert.equal(sleepGoalConflict(6.75, 6.75, parseSleepGoal("7,5")), false);
  assert.equal(sleepGoalConflict(null, null, parseSleepGoal("7,5")), false, "absent goal");
});

test("the progress budget wins over a locally worked out one, including an unknown one", () => {
  const year = ["d1", "d2", "d3", "d4"];
  const served = [{ date: "d2", budgetKcal: 1900 }, { date: "d3", budgetKcal: null }];
  assert.deepEqual(dayBudgets(year, [400, 400, 400, null], served, 2100, 500), [2000, 1900, null, null]);
});

test("saving never silently replaces a shared sleep goal set elsewhere", () => {
  assert.equal(sleepGoalConflict(null, null, 7.5), false, "first save");
  assert.equal(sleepGoalConflict(8, 8, 7.5), false, "replacing the goal that was shown");
  assert.equal(sleepGoalConflict(8, 7, 7.5), true, "changed while typing");
  assert.equal(sleepGoalConflict(null, 7, 8), true, "set while this PC believed none existed");
  assert.equal(sleepGoalConflict(8, 7, 7), false, "already the typed value");
  assert.equal(sleepGoalConflict(8, 0, 8), true, "a shared zero is a goal too");
});

test("an unconfirmed sleep goal save is read back fresh and never sent twice", async () => {
  async function save(value, patch, stored) {
    const calls = [];
    const workspace = async (operation, input) => {
      calls.push(operation);
      if (operation === "saveSleepTarget") { if (patch) throw new Error(patch); return { targets: { sleepHours: input.sleepHours } }; }
      assert.deepEqual(input, { fresh: true });
      if (stored instanceof Error) throw stored;
      return { targets: { sleepHours: stored } };
    };
    return { ...await saveSleepGoal({ workspace }, value), calls };
  }
  const readBack = ["saveSleepTarget", "sleepTarget"], unconfirmed = "Jarvis returned HTTP 503.";
  assert.deepEqual(await save(0, null), { hours: 0, calls: ["saveSleepTarget"] });
  assert.deepEqual(await save(6.75, unconfirmed, 6.75), { hours: 6.75, calls: readBack }, "it did arrive");
  assert.deepEqual(await save(7.5, unconfirmed, 6.75), { hours: 6.75, message: "Not saved. Jarvis still has 6.75 h. Press Enter to retry.", calls: readBack });
  assert.match((await save(7.5, unconfirmed, null)).message, /Jarvis has no sleep goal/);
  const unread = await save(7.5, "The server could not confirm the change. Refresh before retrying.", new Error("offline"));
  assert.equal("hours" in unread, false);
  assert.match(unread.message, /could not confirm the save/);
  assert.match((await save(7.5, "Jarvis is limiting requests.", null)).message, /Not saved to Jarvis\. Jarvis is limiting requests\./);
  assert.deepEqual(await save(7.5, "Jarvis returned HTTP 404."), { message: "Not saved. Jarvis's sleep goal is unavailable.", calls: ["saveSleepTarget"] });
});

test("a slow day raises what the rest of the week needs", () => {
  // Thursday after two slow days: three finished days, today is index 3.
  const week = catchUp([9000, 4000, 5000, 2000, null, null, null], 3, 9000);
  assert.equal(week.weekly, 63000);
  assert.equal(week.soFar, 20000);
  assert.equal(week.ahead, -9000);
  assert.equal(week.needed, 11250);
  assert.equal(catchUp([9000, 9000, 9000, 9000, 9000, 9000, 9000], 7, 9000).needed, null);
});

test("burned calories need both measured parts, and the server's day wins over raw rows", () => {
  const year = ["d1", "d2", "d3", "d4"];
  const energy = dayEnergy(year, [1700, 0, 1600, 1500], [300, 0, null, 200], [{ date: "d4", restingKcal: null, activeKcal: 250 }]);
  assert.deepEqual(energy.burned, [2000, 0, null, null], "a measured zero counts; a missing part, or one the server does not count, stays unknown");
  assert.deepEqual(energy.resting, [1700, 0, 1600, null]);
  assert.deepEqual(energy.active, [300, 0, null, 250], "the known part is kept");
  assert.deepEqual(dayTotals([
    { unit: "kcal", value: 1, ingestion_id: "ios-batch" },
    { unit: "kcal", value: 2, ingestion_id: "ios-batch", fields: { mergedDailyTotal: true } },
    { unit: "kcal", value: 3, ingestion_id: "export-1" },
    { unit: "kJ", value: 4, fields: { mergedDailyTotal: true } },
  ]).map(row => row.value), [2, 3], "a partial iPhone batch or another unit is no day total");
});

test("a period's burned total is compared with food on the same days only", () => {
  const dates = ["d1", "d2", "d3"];
  const measured = periodBurn(dates, [2000, null, 2200], [null, 1800, 1900], null);
  assert.deepEqual(measured, { total: 4200, days: 2, compared: { burned: 2200, eaten: 1900, days: 1 } });
  const served = periodBurn(dates, [2000, null, 2200], [0, 1800, null], { days: 1, dates: ["d1"], totalKcal: 2000 });
  assert.deepEqual(served, { total: 2000, days: 1, compared: { burned: 2000, eaten: 0, days: 1 } });
  assert.deepEqual(periodBurn(dates, [null, null, null], [1, 2, 3], null), { total: null, days: 0, compared: null });
  assert.equal(periodBurn(dates, [0, null, null], [null, null, null], null).total, 0);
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

test("workouts and logged runs are sessions, muscle logs are not, and weeks are judged against both targets", () => {
  const synced = [{ id: "a", workout_type: "Traditional Strength Training", workout_date: "2026-03-02", start_at: "2026-03-02T17:00:00Z", duration_seconds: 3600, distance_value: null },
    { id: "b", workout_type: "Running", workout_date: "2026-03-04", start_at: "2026-03-04T06:00:00Z", duration_seconds: 1800, distance_value: 5000, distance_unit: "m" }];
  const logged = [{ id: "c", sessionType: "legs_core", startedAt: "2026-03-02T17:40:00Z" }, { id: "d", sessionType: "arms_shoulders", startedAt: "2026-03-05T17:00:00Z", durationMinutes: 45 },
    { id: "e", sessionType: "run", startedAt: "2026-03-06T17:00:00Z", durationMinutes: 45 }];
  const sessions = sessionsOf(synced, logged);
  assert.deepEqual(sessions.map(s => s.id), ["a", "b", "e"]);
  assert.equal(sessions[1].km, 5);
  const [week, next] = weeksOf(sessions, ["2026-03-02", "2026-03-09"], 1, 1);
  assert.deepEqual([week.gym, week.run, week.met, week.minutes], [1, 2, true, 135]);
  assert.deepEqual([next.short, next.met], [2, false]);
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
      { startedAt: "2026-12-07T18:00:00", sessionType: "cardio", muscleGroups: ["Cardio"], deletedAt: "2026-12-07T19:00:00Z" }, { startedAt: "2026-12-08T20:00:00", sessionType: "other", muscleGroups: ["Chest"] }],
    synced: [{ workout_date: "2026-12-08", start_at: "2026-12-08T17:30:00", workout_type: "Traditional Strength Training" }, { workout_date: "2026-12-06", workout_type: "traditional_strength_training" },
      { workout_date: "2026-12-05", workout_type: "Outdoor Walk" }, { workout_date: "2026-12-04", workout_type: "walking" }] });
  // A muscle counts once a day however many logs name it. Earlier and removed logs are left out.
  assert.deepEqual(types.filter(row => row.group === "split").map(row => [row.name, row.count]), [["Cardio", 1], ["Chest", 1], ["Quads", 1], ["Triceps", 1]]);
  // Only the two synced workouts are sessions; muscle logs, walks and climbing are not.
  assert.deepEqual(types.filter(row => row.group === "activity").map(row => [row.name, row.count]), [["Strength training", 2]]);
  // The server returns muscle groups in its own order; the save is still confirmed.
  assert(confirmedTraining({ id: "w", muscleGroups: ["Chest", "Triceps"], deletedAt: null }, { muscleGroups: ["Triceps", "Chest"] }, "w"));
  assert(!confirmedTraining({ id: "w", muscleGroups: ["Chest"], deletedAt: null }, { muscleGroups: ["Triceps", "Chest"] }, "w"));
  assert.equal(requestNow("logLift", { idempotencyKey: "0f0e0d0c-0b0a-4908-8706-050403020100", exerciseName: "Squat" }).path, "/health/max-lifts");
  assert.equal(requestNow("exercises", { limit: "200" }).path, "/health/exercises?limit=200");
    assert.equal(activityNameNow("Indoor Run"), "Running");});

import { countSessions, sessionsPerDay, sessionKind, loggedKind, muscleDays, trainingDay } from "../src/home/home-data.mjs";
import { filterWorkoutLog } from "../src/health/guided-health.mjs";

test("Home, Health and result charts count only gym and runs, retaining raw activities", () => {
  for (const id of [50, "traditional_strength_training", "Traditional Strenght Training"]) assert.equal(sessionKind(id), "gym");
  for (const id of [20, "functional_strength_training", "HKWorkoutActivityTypeFunctionalStrengthTraining"]) assert.equal(sessionKind(id), null);
  for (const id of [37, "runs", "rawValue: 37", "track run", "Treadmill Running", "trail_run", "indoor run"]) assert.equal(sessionKind(id), "run");
  for (const id of [11, 59, 63, "core_training", "cross_training", "HIIT", "cardio", "walking", "cycling", "swimming", "treadmill walk", "treadmill", "running drills"]) assert.equal(sessionKind(id), null);
  const day = "2026-03-02", next = "2026-03-03";
  const synced = ["traditional_strength_training", "treadmill_run", "walking"].map((workout_type,id) => ({
    id, workout_type, workout_date: id === 2 ? next : day, start_at: (id === 2 ? next : day)+"T10:00:00", duration_seconds: 1800, active_energy_value: 175, active_energy_unit:"kcal"
  }));
  const logged = ["Chest","Cardio"].map(group => ({ id:group, startedAt:day+"T10:15:00", sessionType:"other", muscleGroups:[group] }));
  assert.equal(sessionsOf(synced.slice(2), []).length, 0);
  assert.deepEqual(countSessions(synced,logged,day,next), {gym:1,run:1});
  assert.deepEqual(sessionsPerDay(synced,logged,[day,next],next,"gym"), [1,0]);
  assert.deepEqual(filterWorkoutLog(logged).map(w=>w.id), ["Chest","Cardio"]);
  const sessions = sessionsOf(synced,logged);
  assert.equal(sessions.length,2);
  assert.equal(sessions.at(-1).day,day);
  assert.equal(new Set(sessions.map(s=>s.day)).size,1);
  assert.equal(weeksOf(sessions,[day],1,1)[0].minutes,60);
  assert.equal(sessionsOf(synced,logged,true).at(-1).activeKcal,175);
});

test("ambiguous HealthKit types, explicit manual titles and gym splits", () => {
  for (const type of [null, "", "other", 3000, "unknown", "treadmill"])
    assert.equal(sessionKind(type, "HKWorkoutActivityType.init(rawValue: 37)"), "run");
  for (const type of ["Treadmill walk", 52, "cycling", "cardio", "core_training", "swimming"])
    assert.equal(sessionKind(type, "running"), null);
  for (const type of ["chest","legs_core"]) assert.equal(sessionKind(type), null);
  for (const title of ["Morning run", "TreadmillRunning", "Løb i skoven", "Lang løbetur"])
    assert.equal(loggedKind({sessionType:"cardio",muscleGroups:["Cardio"],title}),"run");
  for (const title of ["Walking to the gym", "Treadmill", "Gåtur til gym", "HIIT", "Cardio", "walk/run"])
    assert.equal(loggedKind({sessionType:"other",title}),null);
  assert.equal(loggedKind({sessionType:"other",title:"Styrketræning"}),"gym");
  assert.equal(loggedKind({sessionType:"other",muscleGroups:["Core"]}),"gym");
  assert.equal(loggedKind({sessionType:"cardio",title:"Gym"}),null);
  assert.equal(loggedKind({sessionType:"legs_core"}),"gym");
});

test("generic strength wording is never proof of a gym session", () => {
  const generic=["gym","Strength","strength_training","weight training","weight lifting","gym workout","Gym Session","HKWorkoutActivityTypeStrengthTraining"];
  for (const type of generic) {
    assert.equal(sessionKind(type),null,type);
    assert.equal(sessionKind(type,"running"),null,type);
    assert.equal(sessionKind("other",type),null,type);
    assert.equal(sessionKind(type,50),"gym",type);
    assert.equal(loggedKind({sessionType:type}),"gym",type);
  }
  for (const type of [50,"50","Traditional Strength Training","traditionalStrengthTraining","HKWorkoutActivityTypeTraditionalStrengthTraining","healthkit_50","HKWorkoutActivityType.init(rawValue: 50)"])
    assert.equal(sessionKind(type),"gym",String(type));
  const day="2026-03-02";
  const logs=[{id:"m",sessionType:"gym",muscleGroups:["Back"],startedAt:day+"T06:00:00Z"}];
  const row=(id,workout_type,extra={})=>({id,workout_type,workout_date:day,start_at:day+"T12:00:00Z",duration_seconds:1800,...extra});
  const early=[row("g","Strength Training")];
  assert.deepEqual(countSessions(early,logs,day,day),{gym:0,run:0});
  assert.deepEqual(sessionsOf(early,logs,true).map(s=>[s.name,s.kind,s.unconfirmed]),[["Strength Training","other",true]]);
  const late=[...early,row("t","Traditional Strength Training")];
  assert.deepEqual(countSessions(late,logs,day,day),{gym:1,run:0});
  assert.deepEqual(workoutTypesNow({logged:logs,synced:late,from:day}).map(r=>[r.name,r.count]),[["Back",1],["Strength training",1]]);
  assert.equal(sessionsOf([row("i","Gym",{activity_identifier:"healthkit_20"})],[],true)[0].unconfirmed,undefined);
});

test("each watch workout pairs with the nearest unused manual log strictly under two hours", () => {
  const day="2026-03-02";
  const watch=(id,time)=>({id,workout_date:day,workout_type:"treadmill",activity_identifier:37,start_at:day+"T"+time});
  const log=(id,time)=>({id,sessionType:"cardio",title:"Løbetur",startedAt:day+"T"+time});
  const logs=[log("far","11:00:00"),log("near","10:01:00")];
  const one=sessionsOf([watch("a","10:00:00")],logs);
  assert.deepEqual(one.map(s=>s.id),["a","far"]);
  assert.equal(one[0].logId,"near");
  assert.deepEqual(sessionsOf([watch("a","10:00:00"),watch("b","10:02:00")],logs).map(s=>s.logId),["near","far"]);
  assert.equal(sessionsOf([watch("a","10:00:00")],[log("b","12:00:00")]).length,2);
  assert.equal(sessionsOf([watch("a","10:00:00")],[log("b","11:59:59")]).length,1);
});

test("only Traditional Strength Training is a gym session, and a muscle log belongs to its day without ever being one", () => {
  const day="2026-03-02";
  const gym=(id,time,extra={})=>({id,workout_date:day,workout_type:"traditional_strength_training",start_at:day+"T"+time+"Z",duration_seconds:2400,...extra});
  const log=(id,time,muscleGroups,extra={})=>({id,sessionType:"other",muscleGroups,startedAt:day+"T"+time+"Z",durationMinutes:60,...extra});
  const logs=[log("a","06:00:00",["Chest","Triceps"]),log("b","20:00:00",["Chest"])];
  // No workout yet: the muscles show and nothing counts as a session, time or calories.
  assert.deepEqual(sessionsOf([],logs,true),[]);
  assert.deepEqual(muscleDays(logs).get(day).groups,["Chest","Triceps"]);
  // Workouts synced later and hours away count once each; the muscles stay counted once that day.
  for (const [synced,count] of [[[gym("w","12:00:00")],1],[[gym("w","12:00:00"),gym("x","17:00:00"),gym("w","12:00:00")],2]]) {
    const sessions=sessionsOf(synced,logs);
    assert.deepEqual([sessions.length,sessions.map(s=>s.logId)],[count,Array(count).fill(undefined)]);
    assert.equal(weeksOf(sessions,[day],null,null)[0].minutes,40*count);
    assert.deepEqual(workoutTypesNow({logged:logs,synced,from:day}).map(r=>[r.name,r.count]),[["Chest",1],["Triceps",1],["Strength training",count]]);
  }
  for (const workout_type of ["functional_strength_training","walking"])
    assert.deepEqual(countSessions([gym("f","12:00:00",{workout_type})],logs,day,day),{gym:0,run:0});
  // A link saved earlier changes nothing, and the app can no longer make one.
  assert.deepEqual(sessionsOf([gym("w","12:00:00")],[log("a","06:00:00",["Chest"],{appleWorkoutId:"w"})]).map(s=>[s.id,s.logId]),[["w",undefined]]);
  for (const operation of ["workoutLinkCandidates","linkWorkout","unlinkWorkout"])
    assert.throws(()=>requestNow(operation,{id:"0f0e0d0c-0b0a-4908-8706-050403020100",appleWorkoutId:"a"}));
});

test("a Cardio tag alone never makes a muscle day, while the run and the day's strength still count", () => {
  const day="2026-03-02", alone="2026-03-03";
  const log=(id,date,extra)=>({id,sessionType:"cardio",muscleGroups:["Cardio"],startedAt:date+"T18:00:00Z",...extra});
  const logs=[log("run",day,{title:"Evening run"}),{id:"chest",sessionType:"other",muscleGroups:["Chest"],startedAt:day+"T08:00:00Z"},
    log("cardio",alone),log("run-alone",alone,{title:"Løbetur",startedAt:alone+"T06:00:00Z"})];
  const synced=[{id:"s",workout_date:day,workout_type:"traditional_strength_training",start_at:day+"T09:00:00Z",duration_seconds:2400}];
  assert.deepEqual([...muscleDays(logs)].map(([date,{groups}])=>[date,groups]),[[day,["Chest"]]]);
  assert.deepEqual(countSessions(synced,logs,day,alone),{gym:1,run:2});
  assert.deepEqual(workoutTypesNow({logged:logs,synced,from:day}).map(r=>[r.name,r.count]),[["Chest",1],["Running",2],["Strength training",1]]);
  assert.deepEqual(sessionsOf(synced,logs,true).filter(s=>s.kind==="other").map(s=>s.id),["cardio"]);
  // It stays in the Muscle log, where it can be changed or removed.
  assert.deepEqual(filterWorkoutLog(logs).map(w=>w.id),["run","chest","cardio","run-alone"]);
});

test("a muscle log's day is its Copenhagen date across midnight, weeks and summer time, and follows an edit", () => {
  assert.equal(trainingDay("2026-03-01T22:30:00Z"),"2026-03-01");
  assert.equal(trainingDay("2026-03-01T23:30:00Z"),"2026-03-02");
  assert.equal(trainingDay("2026-07-01T22:30:00Z"),"2026-07-02");
  assert.equal(trainingDay("2026-03-02T00:30:00+01:00"),"2026-03-02");
  assert.equal(trainingDay("nonsense"),"");
  const entry={id:"a",sessionType:"other",muscleGroups:["Back"],startedAt:"2026-03-01T23:30:00Z"};
  assert.deepEqual(workoutTypesNow({logged:[entry],synced:[],from:"2026-02-23",to:"2026-03-01"}),[]);
  assert.deepEqual(workoutTypesNow({logged:[entry],synced:[],from:"2026-03-02"}).map(r=>r.name),["Back"]);
  assert.deepEqual([...muscleDays([{...entry,startedAt:"2026-03-04T10:00:00Z"}]).keys()],["2026-03-04"]);
  assert.equal(muscleDays([{...entry,deletedAt:"2026-03-05T00:00:00Z"}]).size,0);
});
