import {test} from "node:test";
import assert from "node:assert/strict";
import {phoneFix} from "../src/ui/phone-fix.ts";
import {workspaceRequest} from "../electron/workspace-request.mjs";
test("precise location is a separate, parameterless request with no client-supplied location",()=>{
  assert.deepEqual(workspaceRequest("currentLocation"),{method:"POST",path:"/settings/location/current",body:{}});
  assert.throws(()=>workspaceRequest("currentLocation",{latitude:1}));
});
test("location requires a timestamp, accuracy and valid coordinates, with no inferred address",()=>{
  const fix={latitude:0,longitude:0,accuracyMeters:12,observedAt:"2026-01-01T10:00:00Z"};
  assert.equal(phoneFix(fix).streetAddress,undefined);
  assert.equal(phoneFix({...fix,streetAddress:" Example "}).streetAddress,"Example");
  for(const bad of [{accuracyMeters:-1},{accuracyMeters:null},{latitude:91},{longitude:181},{observedAt:"invalid"}])
    assert.throws(()=>phoneFix({...fix,...bad}));
});
