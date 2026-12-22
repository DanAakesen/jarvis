import test from "node:test";
import assert from "node:assert/strict";
import {fieldsFor,optionsFor,providerInfo,checkModelChanges,settingsPatch,taskChoices,taskOverrides,foundryRoles,assignmentsFor,choiceState,codexSourceReason} from "../src/ui/settings-fields.ts";
import {workspaceRequest} from "../electron/workspace-request.mjs";

const sol="gpt-6.2-sol",astra="gpt-6.3-astra",azure=astra+"-2026-12-11",voice="gpt-realtime-2.1";
const catalogue=reasoningEffortsByModel=>({models:Object.keys(reasoningEffortsByModel),reasoningEffortsByModel});
const report={
 settings:{roles:{codex:{model:sol,reasoningEffort:"high"},voice:{model:voice,reasoningEffort:"none"},chat:{model:azure}},decisions:{provider:"jev"}},
 options:{roles:{codex:catalogue({[sol]:["none","high"],[astra]:["low","medium","high","xhigh"]}),voice:catalogue({[voice]:["none"]}),chat:catalogue({[azure]:["medium"]}),copilot:catalogue({other:["low"]})},
   taskOnlyModels:{codex:catalogue({"extra.one":["low"],[astra]:["invalid"]})},decisionProviders:["jev","microsoft"],
   decisionProviderModels:{jev:{model:"jev-latest"},microsoft:{model:"Microsoft-Decision-1.1",deployment:"decision-1.1",version:"1",available:false}}}
};
test("Defaults and Roles use identical Codex IDs, literal dotted names and supported effort",()=>{
  const fields=fieldsFor(report);
  for(const tab of ["Models","Role models"]){
    const choices=fields[tab].filter(f=>f.path.startsWith("roles.codex."));
    assert.deepEqual(optionsFor(choices[0],report,{}),[sol,astra]);
    assert.deepEqual(optionsFor(choices[1],report,{"roles.codex.model":astra}),["low","medium","high","xhigh"]);
  }
  assert.throws(()=>checkModelChanges(report,{"roles.codex.model":azure}));
  assert.throws(()=>checkModelChanges(report,{"roles.codex.model":astra,"roles.codex.reasoningEffort":"none"}));
  checkModelChanges(report,{"roles.codex.model":astra});
  assert.deepEqual(foundryRoles(report,sol),{active:[],compatible:[]});
  assert.deepEqual(foundryRoles(report,azure).active,["chat"]);
});
test("Assignments: one row per job, Codex options never mix in task-only or Foundry names, missing catalogue is not retired",()=>{
  const rows=assignmentsFor(report);
  // The pinned Voice role is not an assignment: the Voice model is chosen in Settings → Voice.
  assert.deepEqual(rows.map(r=>r.key),["decisions","codex","chat"]);
  assert.equal(new Set(rows.map(r=>r.model.path)).size,rows.length);
  const codex=rows.find(r=>r.key==="codex");
  assert.deepEqual(optionsFor(codex.model,report,{}),[sol,astra]);
  assert.equal(rows.find(r=>r.key==="chat").section,"advanced");

  const empty=structuredClone(report);delete empty.options.roles.codex;
  const bare=assignmentsFor(empty).find(r=>r.key==="codex");
  assert.deepEqual(optionsFor(bare.model,empty,{}),[]);
  assert.equal(choiceState([],sol).kind,"missing");
  assert.equal(choiceState([astra],sol).kind,"retired");
  assert.equal(choiceState([sol,astra],sol).kind,"ready");
  for(const reason of ["not_configured","not_published","invalid","oversized","unavailable"])
    assert.equal(codexSourceReason({settings:{},options:{codexSource:{status:"unavailable",reason}}}),reason);
  for(const odd of [undefined,{status:"ok",reason:"invalid"},{status:"unavailable",reason:"whatever"},{status:"unavailable",reason:"invalid",extra:1},"invalid",[]])
    assert.equal(codexSourceReason({settings:{},options:{codexSource:odd}}),undefined);

  const legacy={settings:{jarvis:{model:"m",reasoning:"low"},codex:{model:sol,reasoning:"high"},copilot:{model:"c"},decisions:{provider:"jev"}},options:{}};
  assert.deepEqual(assignmentsFor(legacy).map(r=>r.model.path),["decisions.provider","codex.model","copilot.model","jarvis.model"]);
});
test("task-only models are agent-scoped, project defaults omit overrides",()=>{
  assert.deepEqual(taskChoices(report,"codex",astra).models,[sol,astra,"extra.one"]);
  assert.deepEqual(taskOverrides(report,"codex","",""),{});
  assert.deepEqual(taskOverrides(report,"codex",astra,"high"),{modelOverride:astra,reasoningOverride:"high"});
  assert.throws(()=>taskOverrides(report,"codex",astra,"invalid"));
  assert.throws(()=>taskOverrides(report,"copilot",astra,"high"));
  assert.deepEqual(taskChoices(report,"codex","extra.one").efforts,["low"]);
  const older=structuredClone(report);delete older.options.taskOnlyModels;
  assert.deepEqual(taskChoices(older,"codex","").models,[sol,astra]);
});
test("Voice uses only advertised deployment names and keeps none for reasoning",()=>{
  const fields=fieldsFor(report)["Role models"].filter(f=>f.path.startsWith("roles.voice."));
  assert.deepEqual(optionsFor(fields[0],report,{}),[voice]);
  const edit={"roles.voice.model":voice,"roles.voice.reasoningEffort":"none"};
  checkModelChanges(report,edit);
  assert.deepEqual(workspaceRequest("saveSettings",settingsPatch(edit)).body.settings,{roles:{voice:{model:voice,reasoningEffort:"none"}}});
  assert.throws(()=>checkModelChanges(report,{"roles.voice.model":astra}));
});
test("Decision is a provider, metadata is optional and unavailable is explicit",()=>{
  assert.equal(providerInfo(report,"microsoft").unavailable,true);
  assert.throws(()=>checkModelChanges(report,{"decisions.provider":"microsoft"}));
  const live=structuredClone(report);live.options.decisionProviderModels.microsoft.available=true;
  assert.deepEqual(foundryRoles(live,"decision-1.1").compatible,["decisions"]);
  const edit={"decisions.provider":"microsoft"};checkModelChanges(live,edit);
  assert.deepEqual(settingsPatch(edit),{decisions:{provider:"microsoft"}});
  delete live.options.decisionProviderModels;
  assert.equal(providerInfo(live,"microsoft"),undefined);
  checkModelChanges(live,edit);
});

test("runtime transcription is read-only, Voice stays selectable, compatible is distinct from active",()=>{
  const live=structuredClone(report);
  live.settings.roles.transcription={model:"captions",reasoningEffort:"none"};
  live.options.roles.transcription={models:["captions"],readOnly:true};
  live.options.runtimeRoles={voice:{configuredDeployment:voice,activeDeployment:voice,deployed:true,compatibleDeployments:[voice],readOnly:true},
    transcription:{configuredDeployment:"captions",activeDeployment:"captions",deployed:true,compatibleDeployments:["captions","other"],readOnly:true}};
  const fields=fieldsFor(live)["Role models"];
  assert(fields.some(f=>f.path==="roles.voice.model"));
  assert(!fields.some(f=>f.path.startsWith("roles.transcription.")));
  assert.deepEqual(foundryRoles(live,"captions").active,["transcription"]);
  assert.deepEqual(foundryRoles(live,"other").compatible,["transcription"]);
  live.options.runtimeRoles.transcription.deployed=false;
  assert.deepEqual(foundryRoles(live,"captions").active,[]);
  assert.throws(()=>settingsPatch({"roles.transcription.model":"other"}));
  assert.throws(()=>workspaceRequest("saveSettings",{roles:{transcription:{model:"other"}}}));
});

