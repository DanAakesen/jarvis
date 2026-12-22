export type Scalar = string | number | boolean;
export type ObjectTree = { [key:string]: ObjectTree | Scalar | null | Scalar[] };
export type SettingsReport = {settings:ObjectTree; options:ObjectTree; credentials:{name:string;status:string;expiresAt?:string;lastRenewedAt?:string}[]};
export type Field = {path:string;label:string;kind:"choice"|"toggle"|"text"|"long"|"number";options?:string;min?:number;max?:number;step?:number;limit?:number};
const choice=(path:string,label:string,options:string):Field=>({path,label,options,kind:"choice"});
const toggle=(path:string,label:string):Field=>({path,label,kind:"toggle"});
const num=(path:string,label:string,min?:number,max?:number,step=1):Field=>({path,label,min,max,step,kind:"number"});
const text=(path:string,label:string,limit:number,long=false):Field=>({path,label,limit,kind:long?"long":"text"});
export const groups:Record<string,Field[]>={
  Instructions:[
    text("identity.description","Jarvis Soul",3000,true),text("aboutMe.text","About me",3000,true),choice("personality.responseStyle","Response length","personalityResponseStyles"),
    text("homeBrief.instruction","Daily brief instructions",2000,true),num("homeBrief.maxVisibleLines","Daily brief lines",1,6),text("homeBriefing.instruction","Home briefing instruction",2000,true),toggle("presentation.showWork","Show work in Chat"),
    text("voice.sharedViewInstruction","Camera and screen instructions",2000,true)],
  Voice:[toggle("voice.minimizeWindowsOnVoiceStart","Minimize windows when voice starts")],
  Memory:[toggle("memory.automaticCapture","Capture memories automatically"),toggle("memory.captureHealthAndFinance","Capture health and finance"),num("memory.searchTopK","Search results"),num("memory.similarityThreshold","Similarity threshold",0,1,.01),num("memory.graphTextSimilarityThreshold","Graph similarity threshold",0,1,.01)],
  Models:[choice("jarvis.model","Legacy Chat model","jarvisModels"),choice("jarvis.reasoning","Legacy Chat reasoning effort","reasoningEfforts"),choice("decisions.provider","Decision provider","decisionProviders"),
    choice("codex.model","Codex model","codexModels"),choice("codex.reasoning","Codex reasoning effort","codexReasoningEfforts"),choice("copilot.model","Copilot model","copilotModels")],
  Limits:[num("global.maxParallelTasks","Parallel tasks",1,100),num("global.maxCheckAttempts","Check attempts",0,10),num("global.screenShareDailyFrameCap","Screen frames per day",1,300),num("global.visionDailyBudgetUsd","Daily vision budget",0,100,.01),num("global.conversationSummaryDailyLimit","Conversation summaries per day",0,48),
    num("timeouts.toolTimeoutSeconds","Tool timeout"),num("timeouts.longToolTimeoutSeconds","Long tool timeout"),num("timeouts.backendHttpTimeoutSeconds","HTTP timeout")],
  "Project defaults":[text("newProjects.owner","Repository owner",39),text("newProjects.templatesRepository","Templates repository",140),text("newProjects.defaultBranch","Default branch",255),choice("newProjects.visibility","Visibility","projectVisibilities"),choice("newProjects.defaultAgent","Agent","projectAgents"),choice("newProjects.policy","Delivery policy","projectPolicies"),num("newProjects.maxParallelTasks","Parallel tasks per project",1,100)]
};
export function getPath(tree:ObjectTree,path:string):unknown {
  let value:unknown=tree;
  for(const key of path.split(".")) {
    if(!value || typeof value!=="object" || !Object.hasOwn(value,key))return undefined;
    value=(value as ObjectTree)[key];
  }
  return value;
}
export function settingsPatch(changes:Record<string,Scalar>):ObjectTree {
  const result:ObjectTree={};
  for(const [path,value] of Object.entries(changes)){
    const parts=path.split(".");
    if(parts[0]==="roles"&&parts[1]==="transcription")throw new Error("Transcription is read-only.");
    if(parts.length<2 || parts.some(p=>!p || ["__proto__","prototype","constructor"].includes(p)))throw new Error("Invalid settings field.");
    let node=result;
    for(const part of parts.slice(0,-1)){node[part]??={};node=node[part] as ObjectTree;}
    node[parts[parts.length-1]]=value;
  }
  return result;
}
export function fieldsFor(report:SettingsReport) {
  const roles=Object.keys(report.settings.roles??{}).filter(key=>key!=="research"&&key!=="transcription"&&getPath(report.options,"roles."+key+".readOnly")!==true&&/^[\w-]+$/.test(key));
  const catalogues:Record<string,string>={memory:"memorySettings",timeouts:"timeoutSettings"};
  const result:Record<string,Field[]>={};
  for (const [group,fields] of Object.entries(groups)) {
    result[group]=fields.map(field=>{
      // Both tabs edit the same draft when the server exposes the canonical role.
      if(group==="Models"&&field.path.startsWith("codex.")&&getPath(report.settings,"roles.codex.model")!==undefined){
        return field.path==="codex.model"?choice("roles.codex.model",field.label,"roles.codex.models"):
          choice("roles.codex.reasoningEffort",field.label,"");
      }
      const [area,key]=field.path.split(".");
      if (field.kind!=="number" || !catalogues[area]) return field;
      const range=getPath(report.options,catalogues[area]+"."+key) as {minimum?:number;maximum?:number}|undefined;
      const min=range?.minimum, max=range?.maximum;
      if (typeof min!=="number" || typeof max!=="number" || !Number.isFinite(min) || !Number.isFinite(max) || min>max) return field;
      return {...field,min,max};
    });
  }
  if(roles.length)result["Role models"]=roles.flatMap(role=>[
    choice("roles."+role+".model",role+" model","roles."+role+".models"),
    choice("roles."+role+".reasoningEffort",role+" reasoning","")
  ]);
  return result;
}
function strings(value:unknown){
  return Array.isArray(value)?[...new Set(value.filter((x):x is string=>typeof x==="string"&&!!x.trim()))]:[];
}

/** The fixed Home rules the server sends beside the owner's own, and the notice when the saved instruction is withheld. Shown read-only; every line is kept as sent. */
export type HomeRules={format:string[];privacy:string[];checks:string[];instruction:string[];notice:string[]};
export function homeRules(report:SettingsReport):HomeRules|undefined{
  const rules=getPath(report.options,"homeBriefingFixed");
  if(!rules||typeof rules!=="object"||Array.isArray(rules))return;
  const lines=(value:unknown)=>Array.isArray(value)?value.filter((x):x is string=>typeof x==="string"&&!!x.trim()):[];
  const {format,privacy,checks,instruction,notice}=rules as ObjectTree;
  return {format:lines(format),privacy:lines(privacy),checks:lines(checks),instruction:lines(instruction),notice:lines(notice)};
}

export function roleModels(report:SettingsReport,role:string){
  return strings(getPath(report.options,"roles."+role+".models"));
}

export function roleEfforts(report:SettingsReport,role:string,model:string){
  // Model IDs can contain dots. Treat the ID as one literal key.
  const table=getPath(report.options,"roles."+role+".reasoningEffortsByModel");
  return table&&typeof table==="object"&&Object.hasOwn(table,model)?strings((table as ObjectTree)[model]):[];
}

export function optionsFor(field:Field, report:SettingsReport, edited:Record<string,Scalar>){
  const items=getPath(report.options,field.options??"");
  const parts=field.path.split(".");
  const role=parts[0]==="roles"?parts[1]:parts[0]==="jarvis"?"chat":parts[0];
  const modelPath=parts[0]==="roles"?"roles."+role+".model":parts[0]+".model";
  if(field.path===modelPath&&getPath(report.options,"roles."+role+".models")!==undefined)return roleModels(report,role);
  if(field.path==="jarvis.reasoning"||field.path==="codex.reasoning"||field.path.startsWith("roles.")&&field.path.endsWith(".reasoningEffort")){
    const model=String(edited[modelPath]??getPath(report.settings,modelPath)??"");
    if(getPath(report.options,"roles."+role+".reasoningEffortsByModel")!==undefined){
      const efforts=roleEfforts(report,role,model);
      if(field.path==="codex.reasoning"&&efforts.includes("none")&&strings(items).includes("default"))
        return ["default",...efforts.filter(v=>v!=="none"&&v!=="default")];
      return efforts;
    }
  }
  return strings(items);
}

export function providerInfo(report:SettingsReport,provider:string){
  const metadata=getPath(report.options,"decisionProviderModels."+provider);
  if(!metadata||typeof metadata!=="object"||Array.isArray(metadata))return;
  const {model,deployment,version,available}=metadata as Record<string,unknown>;
  if(typeof model!=="string"||!model.trim())return;
  const label=[model,typeof deployment==="string"&&deployment!==model?deployment:"",
    typeof version==="string"&&version?"version "+version:"",
    available===false?"Unavailable":available===true?"Available":""].filter(Boolean).join(" · ");
  return {model,label,unavailable:available===false,deployment:typeof deployment==="string"?deployment:undefined,available:available===true};
}

export function checkModelChanges(report:SettingsReport,changes:Record<string,Scalar>){
  const provider=changes["decisions.provider"];
  if(typeof provider==="string"&&(!strings(report.options.decisionProviders).includes(provider)||providerInfo(report,provider)?.unavailable))
    throw Error("That decision provider is unavailable. Review the current choices.");
  for(const role of ["codex","voice"]){
    const base="roles."+role;
    const modelPath=base+".model", effortPath=base+".reasoningEffort";
    if(!Object.hasOwn(changes,modelPath)&&!Object.hasOwn(changes,effortPath))continue;
    const model=String(changes[modelPath]??getPath(report.settings,modelPath));
    const effort=String(changes[effortPath]??getPath(report.settings,effortPath));
    if(!roleModels(report,role).includes(model)||!roleEfforts(report,role,model).includes(effort))
      throw Error("The "+role+" choices changed. Review the model and reasoning level.");
  }
}

/** Factory uses agent IDs, including any extra per-task choices advertised by the server. */
export function taskChoices(report:SettingsReport|undefined,agent:string,selection:string){
  if(!report||!["codex","copilot"].includes(agent))return {models:[],efforts:[]};
  const roles=roleModels(report,agent);
  const extra="taskOnlyModels."+agent;
  const models=[...new Set([...roles,...strings(getPath(report.options,extra+".models"))])].filter(m=>m!=="default");
  const model=selection||String(getPath(report.settings,"roles."+agent+".model")??"");
  const table=getPath(report.options,extra+".reasoningEffortsByModel");
  const efforts=!models.includes(model)?[]:roles.includes(model)?roleEfforts(report,agent,model):
    table&&typeof table==="object"&&Object.hasOwn(table,model)?strings((table as ObjectTree)[model]):[];
  return {models,efforts:efforts.filter(e=>e!=="default")};
}
export function taskOverrides(report:SettingsReport|undefined,agent:string,model:string,reason:string){
  const {models,efforts}=taskChoices(report,agent,model);
  if(model&&!models.includes(model)||reason&&!efforts.includes(reason))
    throw Error("Model choices changed. Review the selected agent and reasoning level.");
  return {...(model?{modelOverride:model}:{}),...(reason?{reasoningOverride:reason}:{})};
}

export type Assignment={key:string;label:string;section:"decisions"|"coding"|"specialist"|"advanced";model:Field;effort?:Field};
const specialistOrder=["vision","image","embedding"];
/** One authoritative row per assignment. A role the server exposes under roles.* is edited there; older servers use the legacy paths. */
export function assignmentsFor(report:SettingsReport):Assignment[]{
  const has=(path:string)=>getPath(report.settings,path)!==undefined;
  const legacy=(path:string)=>groups.Models.find(field=>field.path===path)!;
  const role=(key:string,label:string,section:Assignment["section"],fallback?:[string,string?]):Assignment[]=>{
    if(has("roles."+key+".model"))return [{key,label,section,model:choice("roles."+key+".model",label+" model","roles."+key+".models"),
      effort:has("roles."+key+".reasoningEffort")?choice("roles."+key+".reasoningEffort",label+" reasoning",""):undefined}];
    if(fallback&&has(fallback[0]))return [{key,label,section,model:legacy(fallback[0]),effort:fallback[1]&&has(fallback[1])?legacy(fallback[1]):undefined}];
    return [];
  };
  // The Voice model is chosen in Settings → Voice; the server's Voice role is pinned and decides nothing.
  const named=["chat","codex","copilot","research","transcription","voice"];
  const others=Object.keys(report.settings.roles??{}).filter(key=>!named.includes(key)&&getPath(report.options,"roles."+key+".readOnly")!==true&&/^[\w-]+$/.test(key))
    .sort((a,b)=>{const rank=(key:string)=>specialistOrder.includes(key)?specialistOrder.indexOf(key):specialistOrder.length;return rank(a)-rank(b)||a.localeCompare(b);});
  return [
    ...(has("decisions.provider")?[{key:"decisions",label:"Decisions",section:"decisions" as const,model:legacy("decisions.provider")}]:[]),
    ...role("codex","Codex","coding",["codex.model","codex.reasoning"]),
    ...role("copilot","Copilot","coding",["copilot.model"]),
    ...others.flatMap(key=>role(key,key.charAt(0).toUpperCase()+key.slice(1),"specialist")),
    ...role("chat","Legacy Chat","advanced",["jarvis.model","jarvis.reasoning"]),
  ];
}

export const CODEX_SOURCE_REASONS=["not_configured","not_published","invalid","oversized","unavailable"] as const;
export type CodexSourceReason=typeof CODEX_SOURCE_REASONS[number];
/** `options.codexSource` is returned only when the Codex list is unavailable. Anything outside the contract counts as not reported. */
export function codexSourceReason(report:SettingsReport):CodexSourceReason|undefined{
  const source=report.options.codexSource;
  if(!source||typeof source!=="object"||Array.isArray(source))return;
  const {status,reason,...rest}=source as Record<string,unknown>;
  if(status!=="unavailable"||typeof reason!=="string"||!(CODEX_SOURCE_REASONS as readonly string[]).includes(reason)||Object.keys(rest).length)return;
  return reason as CodexSourceReason;
}

export type ChoiceState={kind:"ready"|"retired"|"missing";current:string;options:string[]};
/** A server that lists no choices (missing catalogue) is not the same as a saved choice the server no longer lists (retired). */
export function choiceState(options:string[],current:string):ChoiceState{
  if(!options.length)return {kind:"missing",current,options};
  return {kind:!current||options.includes(current)?"ready":"retired",current,options};
}

export function runtimeRoles(report:SettingsReport){
  return ["voice","transcription"].flatMap(role=>{
    const base="runtimeRoles."+role+".";
    const field=(key:string)=>getPath(report.options,base+key);
    const active=field("activeDeployment"),configured=field("configuredDeployment"),deployed=field("deployed");
    if(field("readOnly")!==true||typeof deployed!=="boolean")return [];
    return [{role,active:deployed&&typeof active==="string"?active:null,
      configured:typeof configured==="string"?configured:null,
      compatible:strings(field("compatibleDeployments"))}];
  });
}

export function foundryRoles(report:SettingsReport,name:string){
  const active:string[]=[],compatible:string[]=[];
  const runtime=runtimeRoles(report);
  for(const item of runtime){
    if(item.active===name)active.push(item.role);
    else if(item.compatible.includes(name))compatible.push(item.role);
  }
  for(const role of Object.keys(report.settings.roles??{})){
    if(runtime.some(item=>item.role===role))continue;
    if(["research","codex","copilot"].includes(role)||!roleModels(report,role).includes(name))continue;
    (getPath(report.settings,"roles."+role+".model")===name?active:compatible).push(role);
  }
  for(const provider of strings(report.options.decisionProviders)){
    const info=providerInfo(report,provider);
    if(info?.available&&info.deployment===name)
      (getPath(report.settings,"decisions.provider")===provider?active:compatible).push("decisions");
  }
  return {active,compatible};
}
