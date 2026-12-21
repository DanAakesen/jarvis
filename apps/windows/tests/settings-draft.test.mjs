import {test} from "node:test";
import assert from "node:assert/strict";
import {fieldsFor,settingsPatch} from "../src/ui/settings-fields.ts";

test("legacy presence settings stay out of Instructions and unrelated edits",()=>{
  const personality={responseStyle:"concise",modeInstructions:{present:"legacy",away:"legacy",on_the_move:"legacy"}};
  const groups=fieldsFor({settings:{personality},options:{}});
  assert(!Object.values(groups).flat().some(f=>f.path.startsWith("personality.modeInstructions.")));
  for(const path of ["identity.description","aboutMe.text","personality.responseStyle","presentation.showWork","homeBrief.instruction","homeBrief.maxVisibleLines"]){
    assert(groups.Instructions.some(f=>f.path===path),path);
  }
  assert.deepEqual(settingsPatch({"personality.responseStyle":"balanced"}),{personality:{responseStyle:"balanced"}});
});

test("legacy Research settings and model stay hidden without hiding other roles",()=>{
  const settings={research:{depth:"deep",maxSources:10,timeoutSeconds:90},roles:{research:{},planning:{}}};
  const groups=fieldsFor({settings,options:{researchDepths:["deep"]}});
  assert.equal(groups.Research,undefined);
  assert.deepEqual(groups["Role models"].map(f=>f.path),["roles.planning.model","roles.planning.reasoningEffort"]);
  assert.equal(fieldsFor({settings:{roles:{research:{}}},options:{}})["Role models"],undefined);
  assert.deepEqual(settingsPatch({"roles.planning.model":"selected"}),{roles:{planning:{model:"selected"}}});
});

test("numeric limits use advertised ranges without mutating defaults",()=>{
  const field=options=>fieldsFor({settings:{},options}).Memory.find(f=>f.path==="memory.searchTopK");
  const changed=field({memorySettings:{searchTopK:{minimum:2,maximum:19}}});
  assert.deepEqual([changed.min,changed.max],[2,19]);
  assert.deepEqual(field({memorySettings:{searchTopK:{minimum:9,maximum:1}}}),field({}));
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
