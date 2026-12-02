import {test} from "node:test";
import assert from "node:assert/strict";
import {confirmedTraining as verified} from "../shared/training-receipt.mjs";

test("training writes check the target, values, link, time and removal marker",()=>{
  const body={exerciseName:"Squat",performedAt:"2026-12-02T10:00:00Z",weightKg:45,reps:8,sets:3,workoutId:"w"};
  const entry={...body,id:"lift",performedAt:"2026-12-02T11:00:00+01:00",deletedAt:null};
  assert(verified(entry,{...body,idempotencyKey:"key"}));
  assert(!verified({...entry,workoutId:null},body));
  assert(!verified(entry,{sets:2},"lift"));
  assert(!verified(entry,{sets:3},"other"));
  assert(!verified(entry,null,"lift"));
  assert(verified({...entry,deletedAt:body.performedAt},null,"lift"));
  assert(!verified({id:"w"},{note:null},"w"));
  assert(verified({id:"w",note:null},{note:null},"w"));
});
