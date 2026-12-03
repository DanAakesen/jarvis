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
    text("identity.description","Jarvis identity",2000,true),choice("personality.tone","Tone","personalityTones"),choice("personality.responseStyle","Response length","personalityResponseStyles"),
    text("personality.customInstructions","General instructions",2000,true),text("personality.modeInstructions.present","When present",2000,true),text("personality.modeInstructions.away","When away",2000,true),
    text("personality.modeInstructions.on_the_move","On the move",2000,true),text("homeBrief.instruction","Daily brief instructions",2000,true),num("homeBrief.maxVisibleLines","Daily brief lines",1,6),toggle("presentation.showWork","Show work in Chat")],
  Voice:[toggle("voice.minimizeWindowsOnVoiceStart","Minimize windows when voice starts")],
  Research:[choice("research.depth","Research depth","researchDepths"),num("research.maxSources","Maximum sources"),num("research.timeoutSeconds","Research timeout (seconds)")],
  Memory:[toggle("memory.automaticCapture","Capture memories automatically"),num("memory.searchTopK","Search results"),num("memory.similarityThreshold","Similarity threshold",0,1,.01),num("memory.graphTextSimilarityThreshold","Graph similarity threshold",0,1,.01)],
  Models:[choice("jarvis.model","Chat model","jarvisModels"),choice("jarvis.reasoning","Reasoning effort","reasoningEfforts"),choice("decisions.provider","Decision provider","decisionProviders"),
    choice("codex.model","Codex model","codexModels"),choice("codex.reasoning","Codex reasoning effort","codexReasoningEfforts"),choice("copilot.model","Copilot model","copilotModels")],
  Limits:[num("global.maxParallelTasks","Parallel tasks",1,100),num("global.maxCheckAttempts","Check attempts",0,10),num("global.screenShareDailyFrameCap","Screen frames per day",1,300),num("global.visionDailyBudgetUsd","Daily vision budget (USD)",0,100,.01),num("global.conversationSummaryDailyLimit","Conversation summaries per day",0,48),
    num("timeouts.toolTimeoutSeconds","Tool timeout (seconds)"),num("timeouts.longToolTimeoutSeconds","Long tool timeout (seconds)"),num("timeouts.backendHttpTimeoutSeconds","HTTP timeout (seconds)")],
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
    if(parts.length<2 || parts.some(p=>!p || ["__proto__","prototype","constructor"].includes(p)))throw new Error("Invalid settings field.");
    let node=result;
    for(const part of parts.slice(0,-1)){node[part]??={};node=node[part] as ObjectTree;}
    node[parts[parts.length-1]]=value;
  }
  return result;
}
export function fieldsFor(report:SettingsReport) {
  const roles=Object.keys(report.settings.roles??{}).filter(key=>/^[\w-]+$/.test(key));
  const catalogues:Record<string,string>={research:"researchSettings",memory:"memorySettings",timeouts:"timeoutSettings"};
  const result:Record<string,Field[]>={};
  for (const [group,fields] of Object.entries(groups)) {
    result[group]=fields.map(field=>{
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
export function optionsFor(field:Field, report:SettingsReport, edited:Record<string,Scalar>){
  let items=getPath(report.options,field.options??"");
  if(field.path==="jarvis.reasoning" || field.path.startsWith("roles.") && field.path.endsWith(".reasoningEffort")){
    const role=field.path==="jarvis.reasoning"?"chat":field.path.split(".")[1];
    const path=field.path==="jarvis.reasoning"?"jarvis.model":"roles."+role+".model";
    const model=String(edited[path]??getPath(report.settings,path)??"");
    const byModel=getPath(report.options,"roles."+role+".reasoningEffortsByModel") as Record<string,unknown>|undefined;
    items=byModel?.[model]??items;
  }
  return Array.isArray(items)?items.filter((x):x is string=>typeof x==="string"):[];
}
