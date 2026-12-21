import test from "node:test";
import assert from "node:assert/strict";
import {removalRequest,checkRemovalReceipt,creationChoices,validOptions,capacityInfo,changesFor} from "../src/ui/deployment-options.ts";
import {workspaceRequest} from "../electron/workspace-request.mjs";

const sku={sku:"Standard",availableCapacity:0,capacityStep:5};
const deployment={name:"sample",model:"demo",version:"1",sku:"Standard",capacity:5,provisioningState:"Succeeded",editableFields:["capacity","raiPolicyName"]};
const catalog={schemaVersion:1,region:"test",models:[{model:"demo",version:"1",isDefaultVersion:true,format:"OpenAI",skus:[sku]}],deployments:[deployment]};
test("options require the supported schema and distinguish missing quota from zero",()=>{
  assert(validOptions(catalog));
  assert(!validOptions({...catalog,schemaVersion:2}));
  assert(!validOptions({...catalog,deployments:[{...deployment,editableFields:null}]}));
  assert(!validOptions({...catalog,models:[{...catalog.models[0],skus:[{...sku,capacityStep:0}]}]}));
  assert.equal(capacityInfo(sku),"Step 5 · Available 0");
});
test("discovery is encoded, name-only and detailed requests use distinct bodies",()=>{
  assert.deepEqual(workspaceRequest("deploymentOptions",{model:"a+b",version:"1"}),{method:"GET",path:"/models/deployment-options?model=a%2Bb&version=1"});
  for(const body of [{model:"new-model"},{model:"demo",version:"1",sku:"Standard",capacity:5,raiPolicyName:"policy",versionUpgradeOption:"selected"}]){
    assert.deepEqual(workspaceRequest("createDeployment",body),{method:"POST",path:"/models/deployments",body});
  }
  for(const body of [{model:" "},{model:"demo",version:"1"},{model:"demo",name:"bad"}])assert.throws(()=>workspaceRequest("createDeployment",body));
});
test("updates contain only changed advertised fields and cannot retarget the resource",()=>{
  const changes=changesFor(deployment,{version:"2",capacity:10,raiPolicyName:"filter",sku:"Other"});
  assert.deepEqual(changes,{capacity:10,raiPolicyName:"filter"});
  assert.deepEqual(changesFor(deployment,{capacity:5}),{});
  assert.deepEqual(workspaceRequest("updateDeployment",{name:"sample",...changes}),{method:"PATCH",path:"/models/deployments/sample",body:changes});
  for(const body of [{name:"sample"},{name:"../other",capacity:5},{name:"sample",sku:"other"}])assert.throws(()=>workspaceRequest("updateDeployment",body));
});
test("missing resource region keeps the catalogue usable without inventing limits",()=>{
  const {region,...rest}=catalog;
  assert(validOptions(rest));
  for(const value of ["",null,42])assert(!validOptions({...rest,region:value}));
  assert.equal(capacityInfo({sku:"Standard"}),"");
});
test("manual deployment and settings refreshes bypass cached model choices",()=>{
  for(const op of ["settings","models"]){
    assert.deepEqual(workspaceRequest(op,{fresh:true}),{method:"GET",path:"/"+op,headers:{"Cache-Control":"no-cache"}});
    assert.deepEqual(workspaceRequest(op),{method:"GET",path:"/"+op});
  }
});

test("discovery requires explicit choices for ambiguous types, versions or missing capacity",()=>{
  const base={...catalog.models[0],isDefaultVersion:true,skus:[{sku:"GlobalStandard",defaultCapacity:10}]};
  const multi={...base,skus:[...base.skus,{sku:"DataZoneStandard",defaultCapacity:10},{sku:"GlobalProvisionedManaged"}]};
  assert.deepEqual(creationChoices([multi]),{preferred:multi,needsDetails:true});
  assert.equal(creationChoices([base]).needsDetails,false);
  assert.equal(creationChoices([{...base,skus:[sku]}]).needsDetails,true);
  assert.equal(creationChoices([{...base,skus:[{sku:"GlobalProvisionedManaged",defaultCapacity:5}]}]).needsDetails,true);
  assert.equal(creationChoices([base,multi]).preferred,undefined);
  assert.equal(creationChoices([base,{...multi,isDefaultVersion:false}]).preferred,base);
});

test("removal remains bound to the reviewed deployment across reorder, refresh and receipt",()=>{
  const sol={...deployment,name:"gpt-6.2-sol",model:"gpt-6.2-sol"};
  const astra={...deployment,name:"gpt-6.2-astra",model:"gpt-6.2-astra"};
  const body=removalRequest({...sol},[astra,sol],[sol,astra]);
  assert.deepEqual(workspaceRequest("deleteDeployment",body),{method:"DELETE",path:"/models/deployments/gpt-6.2-sol"});
  for(const changed of [[astra],[sol,sol],[{...sol,version:"2"}],[{...astra,name:sol.name}]])
    assert.throws(()=>removalRequest(sol,[sol],changed));
  assert.throws(()=>checkRemovalReceipt(sol.name,astra.name));
  checkRemovalReceipt(sol.name,sol.name);
});

test("an assignment arriving during confirmation blocks removal",()=>{
  for(const usage of [{inUse:true},{activeRoles:["transcription"]}]){
    const row={...deployment,capabilities:["transcription"],...usage};
    assert(validOptions({...catalog,deployments:[row]}));
    assert.throws(()=>removalRequest(deployment,[row],[deployment]),/in use/);
  }
  for(const bad of [{inUse:"true"},{activeRoles:[null]},{capabilities:"voice"}])
    assert(!validOptions({...catalog,deployments:[{...deployment,...bad}]}));
});
