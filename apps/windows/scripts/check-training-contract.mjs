import assert from "node:assert/strict";
import {parseLiftCreate,presentLiftWrite} from "../../backend/src/health/lifts/lifts.ts";
import {parseWorkoutCreate,presentWorkoutEntry} from "../../backend/src/health/gym/workouts.ts";
import {workspaceRequest} from "../electron/workspace-request.mjs";
import {confirmedTraining} from "../shared/training-receipt.mjs";

const workoutId=crypto.randomUUID(), time=new Date().toISOString();
for(const [op,id,input,parse,present] of [
  ["logWorkout",workoutId,{startedAt:time,sessionType:"legs_core",durationMinutes:45},parseWorkoutCreate,presentWorkoutEntry],
  ["logLift",crypto.randomUUID(),{performedAt:time,workoutId,exerciseName:"Squat",weightKg:42.5,sets:3,reps:8},parseLiftCreate,presentLiftWrite]
]){
  const {body}=workspaceRequest(op,{...input,idempotencyKey:crypto.randomUUID()});
  const parsed=parse(body);
  assert(parsed.ok);
  const row={...parsed.value,id,revision:1,deletedAt:null,vaultSyncedRevision:null};
  const receipt=present(row);
  assert(confirmedTraining(receipt,body,id));
  assert.equal(receipt.vault,"pending");
  assert(confirmedTraining(present({...row,deletedAt:time}),null,id));
}
console.log("Windows requests and receipts matched both backend training contracts.");
