export type Sku={sku:string;minCapacity?:number;maxCapacity?:number;capacityStep?:number;defaultCapacity?:number;
  availableCapacity?:number;quotaRemaining?:number;regions?:string[];versionUpgradeOptions?:string[];supportsContentFilter?:boolean};
export type FoundryModel={model:string;version:string;format:string;isDefaultVersion:boolean;skus:Sku[]};
export type Deployment={name:string;model:string;version:string;sku:string;capacity:number;provisioningState:string;
  versionUpgradeOption?:string;raiPolicyName?:string;capabilities?:string[];activeRoles?:string[];inUse?:boolean;editableFields:string[]};
export type Options={schemaVersion:1;region?:string;models:FoundryModel[];contentFilters?:string[];deployments:Deployment[]};
const text=(v:unknown)=>typeof v==="string"&&!!v.trim();
const strings=(v:unknown)=>Array.isArray(v)&&v.every(text);
const count=(v:number)=>Number.isSafeInteger(v)&&v>=0;
export function validOptions(input:unknown):input is Options {
  const v=input as Options;
  return v?.schemaVersion===1&&(v.region===undefined||text(v.region))&&(v.contentFilters===undefined||strings(v.contentFilters))&&
    Array.isArray(v.models)&&v.models.every(m=>m&&[m.model,m.version,m.format].every(text)&&typeof m.isDefaultVersion==="boolean"&&
      Array.isArray(m.skus)&&m.skus.every(s=>s&&text(s.sku)&&
        [s.minCapacity,s.maxCapacity,s.defaultCapacity,s.availableCapacity,s.quotaRemaining].every(n=>n===undefined||count(n))&&
        (s.capacityStep===undefined||count(s.capacityStep)&&s.capacityStep>0)&&
        (s.supportsContentFilter===undefined||typeof s.supportsContentFilter==="boolean")&&
        [s.regions,s.versionUpgradeOptions].every(a=>a===undefined||strings(a))))&&
    Array.isArray(v.deployments)&&v.deployments.every(d=>d&&[d.name,d.model,d.version,d.sku,d.provisioningState].every(text)&&
      [d.capabilities,d.activeRoles].every(a=>a===undefined||strings(a))&&
      (d.inUse===undefined||typeof d.inUse==="boolean")&&count(d.capacity)&&strings(d.editableFields)&&[d.versionUpgradeOption,d.raiPolicyName].every(a=>a===undefined||text(a)));
}
export function changesFor(d:Deployment,fields:Record<string,string|number>){
  const changes:Record<string,string|number>={};
  for(const key of ["version","capacity","versionUpgradeOption","raiPolicyName"] as const){
    if(d.editableFields.includes(key)&&fields[key]!==undefined&&fields[key]!==""&&fields[key]!==d[key])changes[key]=fields[key];
  }
  return changes;
}
export function capacityInfo(s?:Sku){
  if(!s)return "";
  return [["Minimum",s.minCapacity],["Maximum",s.maxCapacity],["Step",s.capacityStep],["Default",s.defaultCapacity],
    ["Available",s.availableCapacity],["Quota remaining",s.quotaRemaining]].filter(([,n])=>n!==undefined).map(([label,n])=>label+" "+n).join(" · ");
}

/** Only a single complete Azure default can use the name-only request. */
export function creationChoices(models:FoundryModel[]){
  const defaults=models.length===1?models:models.filter(m=>m.isDefaultVersion);
  const preferred=defaults.length===1?defaults[0]:undefined;
  const single=preferred?.skus.length===1?preferred.skus[0]:undefined;
  return {preferred,needsDetails:!!models.length&&(!single?.defaultCapacity||!["Standard","GlobalStandard","DataZoneStandard"].includes(single.sku))};
}

export type DeploymentTarget=Pick<Deployment,"name"|"model"|"version"|"sku"|"capacity"|"inUse"|"activeRoles">;
export function sameDeployment(target:DeploymentTarget,entry:DeploymentTarget){
  return target.name===entry.name&&target.model===entry.model&&target.version===entry.version&&
    target.sku===entry.sku&&target.capacity===entry.capacity;
}
export function removalRequest(target:DeploymentTarget,rows:DeploymentTarget[],usable:DeploymentTarget[]){
  for(const list of [rows,usable]){
    const matches=list.filter(row=>row.name.toLowerCase()===target.name.toLowerCase());
    if(matches.length!==1||!sameDeployment(target,matches[0]))throw Error("Deployment details changed. Refresh and select the deployment again.");
    if(matches[0].inUse||matches[0].activeRoles?.length)throw Error("This deployment is in use.");
  }
  return {name:target.name};
}
export function checkRemovalReceipt(expected:string,received:string){
  if(received!==expected)throw Error("Removal target mismatch. Requested "+expected+" but received "+received+". Decline the request in Activity.");
}
