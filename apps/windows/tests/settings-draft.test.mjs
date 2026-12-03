import {test} from "node:test";
import assert from "node:assert/strict";
import {fieldsFor} from "../src/ui/settings-fields.ts";

test("numeric limits use advertised ranges without mutating defaults",()=>{
  const field=options=>fieldsFor({settings:{},options}).Research.find(f=>f.path==="research.maxSources");
  const changed=field({researchSettings:{maxSources:{minimum:2,maximum:19}}});
  assert.deepEqual([changed.min,changed.max],[2,19]);
  assert.deepEqual(field({researchSettings:{maxSources:{minimum:9,maximum:1}}}),field({}));
  assert.equal(field({}).max,undefined);
});

import {settingsDraft} from "../src/ui/settingsDraft.ts";

test("settings edits survive editor unmount and a late save cannot clear newer edits",()=>{
  const store=settingsDraft({});
  let notifications=0;
  const leave=store.subscribe(()=>notifications++);
  store.set({theme:"light"});
  const submitted=store.get();
  leave();
  store.set(current=>({...current,glass:71}));
  store.saved(submitted);
  assert.equal(notifications,1);
  assert.deepEqual(store.get(),{theme:"light",glass:71});
  store.saved(store.get());
  assert.deepEqual(store.get(),{});
});

test("a previous owner's draft and late save cannot affect a fresh store",()=>{
  const first=settingsDraft({}), second=settingsDraft({});
  first.set({instructions:"old"});
  assert.deepEqual(second.get(),{});
  second.set({instructions:"new"});
  first.saved(first.get());
  assert.equal(second.get().instructions,"new");
});
