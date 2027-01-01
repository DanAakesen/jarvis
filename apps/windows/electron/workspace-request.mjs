import { isProactiveBriefingTimes, isProactiveDigestTimes, isReminderCancelRequest, isSourcePriority, normalizePrioritizedXWatches, normalizeXWatches, proactiveDailyLimitBounds, xDailyPostCapBounds } from "@jarvis/contracts";
import {vaultImageTarget} from "../shared/markdown-links.mjs";
import { pathId, tokenOf, validCeilingSave, validFeedback } from "../shared/home-briefing-wire.mjs";
import { groceryChangeBody } from "../shared/groceries.mjs";
// Renderer callers name a domain action. Paths, HTTP verbs and auth headers belong to main.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const simpleReads = new Map([
  ["proactiveOutreach","/proactive/outreach?limit=50"],["proactiveWakes","/proactive/wakes?limit=50"],["jobs","/jobs"],["proactiveRuns","/proactive/runs"],["proactiveSettings","/proactive/settings"],["proactiveStatus","/proactive/status"],
  ["proactiveLimits","/proactive/limits"],["proactiveReminders","/proactive/reminders?state=all&limit=20"],["inboxStatus","/inbox/status"],["piWatches","/pi/watches"],["piBrain","/pi/brain"],
  ["draft","/conversation/draft"],["preferences","/notes/preferences"],
  ["noteTree","/notes/tree"],["folderOrder","/notes/folder-order"],
  ["graph","/knowledge/graph"],["homeBrief","/home/brief"],["homeBriefing","/home/briefing"],["homeBriefingStatus","/home/briefing/status"],["activity","/now"],
  ["models","/models"],["owner","/me"],["trainingTargets","/health/training-targets"],["nutritionTargets","/health/nutrition-targets"],["uploadCredential","/api/health/upload-credential"],["xUsage","/settings/x-usage"],["status","/status"],["settings","/settings"],["piSettings","/settings/pi"],["piBackgroundSettings","/settings/pi/background"],["profileHistory","/settings/profile-history"],["factoryProjects","/factory/projects"]
]);
function factoryId(id) {
  if (typeof id!=="string"||! /^[1-9][0-9]{0,18}$/.test(id)||BigInt(id)>9223372036854775807n) throw new Error("Invalid Factory ID.");
  return id;
}
function query(path, input, keys) {
  const params = new URLSearchParams();
  for (const key of keys) {
    const value = input[key];
    if (value == null || value === "") continue;
    if ((typeof value !== "string" && typeof value !== "number") || String(value).length > 1500) throw new Error("Invalid " + key + ".");
    params.set(key,String(value));
  }
  return params.size ? path + "?" + params : path;
}
// Version 2 adds englishStyle to the same flat profile, version 3 adds the Voice model on top and version 4 the Live 1.2 preferences. Version 1 is the exact scope-only route.
const voiceSettingsPath=version=>"/settings/voice?scope=windows"+(version===2||version===3||version===4?"&version="+version:"");
// A thumb on a message and on its linked suggestion is one vote. An older server saves the message first and answers 503
// linked_feedback_unavailable when only the mirror fails: the first write is kept, so the page treats it as a partial save that needs an
// explicit retry. The current server writes both in one step: 503 feedback_write_unavailable means nothing was saved, and 409
// outreach_rating_changed (with the linked message as it is now) means another device voted first. Nothing here is ever sent again.
export const linkedFeedbackOperations=new Set(["rateOutreach","findingFeedback"]);
const revisionPattern=/^[0-9a-f]{64}$/;
export const validRevision=value=>typeof value==="string"&&revisionPattern.test(value);
// The linked message the server names in a 409, for this message (rateOutreach) or this suggestion (findingFeedback). Anything else is not a conflict answer.
function conflictRow(operation, said, id) {
  const row=said?.current;
  if(!row||typeof row!=="object"||Array.isArray(row)||typeof id!=="string")return null;
  const own=operation==="rateOutreach"?row.id:row.itemId;
  const valid=typeof row.id==="string"&&typeof row.title==="string"&&Array.isArray(row.delivery)&&validRevision(row.revision)&&
    (row.rating===null||row.rating==="up"||row.rating==="down")&&
    (row.ratingNote==null||(typeof row.ratingNote==="string"&&Array.from(row.ratingNote).length<=400));
  return valid&&typeof own==="string"&&own.toLowerCase()===id.toLowerCase()?row:null;
}
export function linkedFeedbackRefusal(operation, status, said, id) {
  if(!linkedFeedbackOperations.has(operation))return null;
  if(status===503&&said?.error==="linked_feedback_unavailable")return {refused:{status:503,message:"linked_feedback_unavailable"}};
  if(status===503&&said?.error==="feedback_write_unavailable")return {refused:{status:503,message:"feedback_write_unavailable"}};
  if(status!==409||said?.error!=="outreach_rating_changed")return null;
  // A suggestion whose link disappeared (or was never read) can be refused without a current row: the vote was not saved and there is nothing to show.
  // A current row that is present but unreadable is still no answer.
  if(operation==="findingFeedback"&&(said.current===undefined||said.current===null))return {refused:{status:409,message:"outreach_rating_changed"}};
  const current=conflictRow(operation,said,id);
  return current?{refused:{status:409,message:"outreach_rating_changed",current}}:null;
}
// Check now is refused with 409 (background_off, paused, no_sources, budget_exhausted, already_running) or 503 (not_available, pricing_unavailable).
// Only the code reaches the page, so it can say why in plain words and read the status once; the request is never sent again.
// A refusal that names no known code still comes back as a refusal, never as a raw status. already_running carries the run to follow.
const checkNowCodes=new Set(["background_off","paused","no_sources","budget_exhausted","already_running","not_available","pricing_unavailable"]);
export function checkNowRefusal(operation, status, said) {
  if(operation!=="runProactive"||(status!==409&&status!==503))return null;
  const code=typeof said?.error==="string"&&checkNowCodes.has(said.error)?said.error:"";
  const run=code==="already_running"&&said?.run&&typeof said.run==="object"&&typeof said.run.id==="string"&&said.run.id.length<=100?{run:{id:said.run.id}}:{};
  return {refused:{status,message:code,...run}};
}
// A Voice model the server cannot offer right now (HTTP 422 voice_model_unavailable) or a Live preference it cannot apply (voice_setting_unavailable) saved nothing.
// The refusal names the model or setting and carries the profile as the server has it, so the page shows what is stored without another read. Any other 422 is not an answer the page can act on.
export function voiceSettingsRefusal(operation, status, said) {
  if(operation!=="saveVoiceSettings"||status!==422||(said?.error!=="voice_model_unavailable"&&said?.error!=="voice_setting_unavailable"))return null;
  const named=said.error==="voice_model_unavailable"
    ?(said.model==="live"||said.model==="realtime"?{model:said.model}:{})
    :(["live.reasoningEffort","live.verbosity","live.startupGreetingEnabled"].includes(said.setting)?{setting:said.setting}:{});
  const current=said.current&&typeof said.current==="object"&&!Array.isArray(said.current)?{current:said.current}:{};
  return {refused:{status:422,message:said.error,...named,...current}};
}
export function workspaceRequest(operation, input={}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid workspace input.");
  if(operation==="voiceSettings"){
    const keys=Object.keys(input);
    if(keys.some(k=>k!=="fresh"&&k!=="version"&&k!=="press")||(Object.hasOwn(input,"fresh")&&typeof input.fresh!=="boolean")||
      (Object.hasOwn(input,"press")&&typeof input.press!=="boolean")||
      (Object.hasOwn(input,"version")&&![1,2,3,4].includes(input.version))){
      throw new Error("Invalid voice settings request.");
    }
    const path=voiceSettingsPath(input.version);
    return input.fresh===true?{method:"GET",path,headers:{"Cache-Control":"no-cache"}}:{method:"GET",path};
  }
  // The opt-in read is the only proof that this backend ranks X watches, so it is never served from a cache.
  if(operation==="settingsRanked"){
    if(Object.keys(input).some(k=>k!=="fresh"))throw new Error("Invalid ranked settings request.");
    return {method:"GET",path:"/settings?watchPriorities=1",headers:{"Cache-Control":"no-cache"}};
  }
  if(input.fresh===true&&(operation==="settings"||operation==="models"||operation==="piSettings"||operation==="piBackgroundSettings"))
    return {method:"GET",path:simpleReads.get(operation),headers:{"Cache-Control":"no-cache"}};
  if(simpleReads.has(operation)) return {method:"GET",path:simpleReads.get(operation)};
  switch(operation) {
    case "noteImage":
      if(typeof input.path!=="string"||input.path.length>180||!/\.md$/i.test(input.path)||
        input.path.split("/").some(p=>!p||p.startsWith("."))||/[:\\\x00-\x1f]/.test(input.path)||
        !vaultImageTarget(input.target))throw Error("Invalid note image.");
      return {method:"GET",path:query("/notes/attachment",input,["path","target"])};
    case "currentLocation":
      if(Object.keys(input).length)throw Error("Location lookup takes no parameters.");
      return {method:"POST",path:"/settings/location/current",body:{}};
    case "nearestMap": {
      const {query:place,origin}=input;
      if(typeof place!=="string"||!place.trim()||place.length>200||origin!=null&&(typeof origin!=="string"||origin.length>300))throw Error("Enter a place and a starting address.");
      return {method:"POST",path:"/now/workspace/maps/nearest",body:{query:place.trim(),...(origin?.trim()?{origin:origin.trim()}:{})}};
    }
    case "sharedMap":
      if(!uuid.test(input.id))throw Error("Invalid map lookup.");
      return {method:"GET",path:"/now/workspace/maps/"+input.id};
    case "htmlArtifact": {
      if(!uuid.test(input.id))throw Error("Invalid artifact ID.");
      const {version}=input;
      if(version!=null&&(!Number.isInteger(version)||version<1||version>2147483647))throw Error("Invalid artifact version.");
      // The four shapes the server answers: no query and ?version=N keep the legacy body, and includeVersion=1 adds the revision actually returned.
      if(input.includeVersion!=null&&input.includeVersion!==true)throw Error("Invalid artifact request.");
      const query=[version==null?"":"version="+version,input.includeVersion?"includeVersion=1":""].filter(Boolean).join("&");
      return {method:"GET",path:"/factory/workspace-artifacts/html/"+input.id+(query?"?"+query:"")};
    }
    case "homeBriefingFeedback": {
      if (!input || Object.keys(input).some(key => !["id", "expectedRevision", "action"].includes(key)) || !tokenOf(input.id) || !validFeedback({ expectedRevision: input.expectedRevision, action: input.action })) throw new Error("Invalid briefing feedback.");
      return { method: "POST", path: "/home/briefing/" + pathId(input.id) + "/feedback", body: { expectedRevision: input.expectedRevision, action: input.action } };
    }
    case "homeBriefingRefresh":
      if (Object.keys(input).length) throw new Error("Refreshing the briefing takes no parameters.");
      return { method: "POST", path: "/home/briefing/refresh", body: {} };
    case "homeBriefingSettings":
      if (!validCeilingSave(input)) throw new Error("Invalid Home budget.");
      return { method: "PATCH", path: "/home/briefing/settings", body: { expectedRevision: input.expectedRevision, monthlyCeilingDkk: input.monthlyCeilingDkk } };
    case "groceries":
      if (Object.keys(input).length) throw new Error("Reading groceries takes no parameters.");
      return { method: "GET", path: "/groceries" };
    case "groceryRefresh":
      if (Object.keys(input).join() !== "linkId" || typeof input.linkId !== "string" || !uuid.test(input.linkId)) throw new Error("Invalid grocery list.");
      return { method: "POST", path: "/groceries/refresh", body: { linkId: input.linkId } };
    case "groceryChange": {
      const body = groceryChangeBody(input);
      if (!body) throw new Error("Invalid grocery change.");
      return { method: "POST", path: "/groceries/changes", body };
    }
    case "dismissActivity": return {method:"POST",path:"/now/activity/"+factoryId(input.id)+"/dismiss"};
    case "resolveConfirmation": {
      if(!/^[A-Za-z0-9_-]{43}$/.test(input.id)||!["approve","reject"].includes(input.decision))throw Error("Invalid decision.");
      return {method:"POST",path:"/now/confirmations/"+input.id,body:{decision:input.decision}};
    }
    case "factoryBoard": return {method:"GET",path:query("/factory/board",{project:factoryId(input.project)},["project"])};
    // include=tests asks a newer server to mark and count Dan's tests. An older one drops it and answers as before.
    case "factoryOverview": return {method:"GET",path:query("/factory/overview",{project:factoryId(input.project),include:"tests"},["project","include"])};
    case "factoryTasks": return {method:"GET",path:query("/factory/tasks",{...input,projectId:factoryId(input.projectId)},["projectId","agent","state","offset","limit"])};
    case "factoryTask": return {method:"GET",path:query("/factory/tasks/"+factoryId(input.id),input,["eventLimit","eventOffset"])};
    case "factoryTaskStatus": return {method:"GET",path:"/factory/tasks/"+factoryId(input.id)+"/status"};
    case "factoryPullRequest": {
      const view=input.view;
      if(!["diff","reviews","log"].includes(view))throw new Error("Unknown pull request view.");
      const params={view,...(input.runId!==undefined?{runId:input.runId}:{})};
      if(view==="log"&&(!Number.isSafeInteger(input.runId)||input.runId<1))throw new Error("Invalid workflow run.");
      return {method:"GET",path:query("/factory/tasks/"+factoryId(input.id)+"/pull-request",params,["view","runId"])};
    }
    case "factoryPullRequestAction": {
      const {id,kind,headSha,confirmed,runId}=input;
      if(!["merge","rerun"].includes(kind)||typeof headSha!=="string"||!/^[a-f0-9]{40}$/.test(headSha)||confirmed!==true||kind==="rerun"&&(!Number.isSafeInteger(runId)||runId<1))throw new Error("Confirm the action against the current pull request head.");
      return {method:"POST",path:"/factory/tasks/"+factoryId(id)+"/pull-request-actions",body:{kind,headSha,confirmed,...(kind==="rerun"?{runId}:{})}};
    }
    case "factoryReleases": return {method:"GET",path:"/factory/projects/"+factoryId(input.projectId)+"/releases"};
    case "createFactoryTask": {
      factoryId(input.projectId);
      if(!uuid.test(input.submissionId)||typeof input.title!=="string"||!input.title.trim()||input.title.length>200||typeof input.request!=="string"||!input.request.trim()||input.request.length>50000||!["codex","copilot"].includes(input.agent))throw new Error("Invalid Factory task.");
      return {method:"POST",path:"/factory/tasks",body:input};
    }
    case "factoryPolicy": {
      if(!["deliver_pr","complete_without_deployment"].includes(input.policy))throw new Error("Invalid project policy.");
      return {method:"PATCH",path:"/factory/projects/"+factoryId(input.id),body:{policy:input.policy}};
    }
    case "factoryControl": {
      const {id,action,message,confirm}=input;
      if(!["steer","pause","resume","cancel","recover","start_again"].includes(action))throw new Error("Unknown Factory action.");
      if(action==="steer"&&(typeof message!=="string"||!message.trim()||message.length>65536))throw new Error("Enter a steering message.");
      return {method:"POST",path:"/factory/tasks/"+factoryId(id)+"/controls",body:{action,...(action==="steer"?{message}:{}),...(confirm===true?{confirm:true}:{})}};
    }
    case "factoryCleanup": return {method:"GET",path:query("/factory/cleanup",{project:input.project==null?undefined:factoryId(input.project)},["project"])};
    case "factoryGithubAction": {
      // The server finds the issue, pull request and branch from the task itself; the page only names the action the owner confirmed.
      if(!["close_issue_done","close_issue_not_planned","reopen_issue","close_pull_request","reopen_pull_request","delete_branch"].includes(input.kind)||input.confirmed!==true)throw new Error("Confirm the GitHub action first.");
      return {method:"POST",path:"/factory/tasks/"+factoryId(input.id)+"/github-actions",body:{kind:input.kind,confirmed:true}};
    }
    case "factoryRetry": return {method:"POST",path:"/factory/tasks/"+factoryId(input.id)+"/retry"};
    case "healthCapabilities": return {method:"GET",path:"/health/capabilities",headers:{Accept:"application/json;version=6"}};
    case "nutritionBudget": return {method:"GET",path:"/health/nutrition-budget"};
    case "healthProgress": {
      if (!["day","week","month","7d","30d"].includes(input.period) || input.date!==undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error("Unknown progress period.");
      return {method:"GET",path:query("/health/progress",input,["period","date"])};
    }
    case "healthWeekly": return {method:"GET",path:"/health/progress/weekly"};
    case "sleepTarget": return {method:"GET",path:"/health/sleep-target"};
    case "saveSleepTarget": {
      const hours=input.sleepHours;
      if(Object.keys(input).length!==1 || typeof hours!=="number" || !(hours>=0 && hours<=24))throw new Error("Invalid sleep goal.");
      return {method:"PATCH",path:"/health/sleep-target",body:{sleepHours:hours}};
    }
    case "healthHistory": {
      if (!["training","steps","sleep","nutrition","body"].includes(input.metric)) throw new Error("Unknown health history.");
      return {method:"GET",path:"/health/dashboard-history/"+input.metric};
    }
    case "workoutLog": return {method:"GET",path:query("/health/workouts",input,["days","limit","muscleGroup"])};
    case "exercises": return {method:"GET",path:query("/health/exercises",input,["limit"])};
    case "mealLog": return {method:"GET",path:query("/health/meals",input,["startDate","endDate","beforeAt","beforeId"])};
    case "healthQuery": {
      const sources=["daily.health.metrics","daily.health.sleep","daily.health.workouts","daily.health.workout","daily.health.heart-rate","daily.health.metric-catalog","daily.nutrition.days","daily.nutrition.meals","daily.sync","daily.health.lifts"];
      if (!sources.includes(input.source) || JSON.stringify(input).length>6000) throw new Error("Unsupported health query.");
      return {method:"POST",path:"/health/query",body:input};
    }
    case "logMeal":
    case "logWorkout":
    case "logLift": {
      if (!uuid.test(input.idempotencyKey)||JSON.stringify(input).length>2048) throw new Error("Invalid health entry.");
      const resource={logMeal:"meals",logWorkout:"workouts",logLift:"max-lifts"}[operation];
      return {method:"POST",path:"/health/"+resource,body:input};
    }
    case "editLift":
    case "removeLift":
    case "editWorkout":
    case "removeWorkout": {
      const {id,...body}=input;
      if (!uuid.test(id)) throw new Error("Invalid training entry.");
      const lift=operation.endsWith("Lift");
      const path="/health/"+(lift?"max-lifts/":"workouts/")+id;
      if(operation.startsWith("remove"))return {method:"DELETE",path};
      const keys=lift?["exerciseName","weightKg","sets","reps"]:["muscleGroups","sessionType","title","durationMinutes","note"];
      if(!Object.keys(body).length||Object.keys(body).some(k=>!keys.includes(k)))throw new Error("Invalid training update.");
      return {method:"PATCH",path,body};
    }
    case "cancelJob":
    case "dismissJob":
      if(!uuid.test(input.id))throw Error("Invalid job.");
      return {method:"POST",path:"/jobs/"+input.id+(operation==="cancelJob"?"/cancel":"/dismiss")};
    case "findings":return {method:"GET",path:query("/proactive/items",{state:input.state,limit:100},["state","limit"])};
    case "finding":
    case "discussFinding":
      if(typeof input.id!=="string"||!uuid.test(input.id))throw Error("Invalid suggestion ID.");
      return operation==="finding"?{method:"GET",path:"/proactive/items/"+input.id}:
        {method:"POST",path:"/proactive/items/"+input.id+"/conversation"};
    case "discussOutreach": {
      const {id,messageId}=input;
      if(typeof id!=="string"||!uuid.test(id)||typeof messageId!=="string"||
          !/^[1-9][0-9]{0,18}$/.test(messageId)||BigInt(messageId)>9223372036854775807n)throw Error("Invalid message.");
      return {method:"POST",path:"/proactive/messages/"+messageId+"/conversation",body:{outreachId:id}};
    }
    case "rateOutreach": {
      const {id,rating,note,expectedRevision}=input;
      // A note is sent as text ("" clears it) or left out; JSON null is never sent. A vote always carries the revision it was read at: there is no unguarded
      // request, because a missing revision is never evidence of an older server.
      if(typeof id!=="string"||!uuid.test(id)||!["up","down"].includes(rating)||
         !validRevision(expectedRevision)||
         (note!==undefined&&(typeof note!=="string"||Array.from(note).length>400||/[\p{Cc}\p{Cf}]/u.test(note))))throw Error("Invalid outreach rating.");
      const body=note===undefined?{rating}:{rating,note};
      return {method:"POST",path:"/proactive/outreach/"+id+"/feedback",body:{...body,expectedRevision}};
    }
    case "findingFeedback":
      if(!uuid.test(input.id)||!["seen","useful","wrong","dismiss","snooze","fewer","undo_fewer"].includes(input.action))throw Error("Invalid feedback.");
      // Only a thumb is a vote on the linked message, so only a thumb carries the revision of that vote, and a thumb always carries one.
      // A literal JSON null says "this suggestion had no linked message when it was read"; it is the only place null is a revision.
      if(input.action==="useful"||input.action==="wrong"){
        if(input.expectedRevision!==null&&!validRevision(input.expectedRevision))throw Error("Invalid feedback.");
        return {method:"POST",path:"/proactive/items/"+input.id+"/feedback",body:{action:input.action,expectedRevision:input.expectedRevision}};
      }
      if(input.expectedRevision!==undefined)throw Error("Invalid feedback.");
      if(input.action==="snooze"){
        if(input.preset==="tomorrow"&&input.snoozeUntil===undefined)return {method:"POST",path:"/proactive/items/"+input.id+"/feedback",body:{action:"snooze",preset:"tomorrow"}};
        if(typeof input.snoozeUntil==="string"&&input.preset===undefined)return {method:"POST",path:"/proactive/items/"+input.id+"/feedback",body:{action:"snooze",snoozeUntil:input.snoozeUntil}};
        throw Error("Invalid snooze.");
      }
      return {method:"POST",path:"/proactive/items/"+input.id+"/feedback",body:{action:input.action}};
    case "runProactive":return {method:"POST",path:"/proactive/runs"};
    case "inboxItems": {
      if(input.scope!==undefined&&!['work','personal'].includes(input.scope))throw new Error("Invalid inbox scope.");
      if(input.includeClosed!==undefined&&typeof input.includeClosed!=="boolean")throw Error("Invalid Inbox filter.");
      return {method:"GET",path:query("/inbox/items",{scope:input.scope,includeClosed:input.includeClosed?"true":undefined,limit:200},["scope","includeClosed","limit"])};
    }
    case "inboxItem":
    case "closeInboxItem":
    case "rateInboxItem": {
      if(typeof input.id!=="string"||!/^[a-f0-9]{8,32}$/.test(input.id))throw Error("Invalid Inbox ID.");
      const path="/inbox/items/"+input.id;
      if(operation==="inboxItem")return {method:"GET",path};
      const {expectedSha,rating}=input;
      if(typeof expectedSha!=="string"||!/^[a-f0-9]{40}$/.test(expectedSha))throw Error("Reload the Inbox item.");
      if(operation==="closeInboxItem")return {method:"POST",path:path+"/close",body:{expectedSha}};
      if(!["up","down"].includes(rating))throw Error("Invalid Inbox rating.");
      return {method:"POST",path:path+"/feedback",body:{expectedSha,rating}};
    }
    case "renewCodex":return {method:"POST",path:"/settings/credentials/codex-login/renew"};
    case "deploymentOptions":
      return {method:"GET",path:query("/models/deployment-options",input,["model","version"])};
    case "createDeployment":
    case "updateDeployment":{
      const create=operation==="createDeployment";
      const {name,...body}=input;
      const keys=Object.keys(body);
      const fields=["version","capacity","versionUpgradeOption","raiPolicyName"];
      const validName=typeof name==="string"&&/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(name);
      if(create)fields.push("model","sku");
      if(!keys.length||(create?name!==undefined||!keys.includes("model")||
        (keys.length>1&&!["version","sku","capacity"].every(k=>keys.includes(k))):!validName)||
        keys.some(k=>!fields.includes(k)||(k==="capacity"?
          !Number.isSafeInteger(body[k])||body[k]<1||body[k]>100000:
          typeof body[k]!=="string"||!body[k].trim()||body[k].length>128))){
        throw Error("Invalid deployment details.");
      }
      return create?{method:"POST",path:"/models/deployments",body}:
        {method:"PATCH",path:"/models/deployments/"+name,body};
    }
    case "deleteDeployment":
      if(typeof input.name!=="string"||!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(input.name))throw Error("Invalid deployment name.");
      return {method:"DELETE",path:"/models/deployments/"+input.name};
    case "memories":return {method:"GET",path:query("/memory",{...input,folder:"General",limit:50},["folder","query","limit","offset"])};
    case "memoryDetail":
    case "saveMemory":
    case "forgetMemory": {
      const path="/memory/"+factoryId(input.id);
      if(operation==="saveMemory")return {method:"PATCH",path,body:{text:input.text}};
      return {method:operation==="memoryDetail"?"GET":"DELETE",path};
    }
    case "saveXWatches": {
      const watches=normalizeXWatches(input.watches), expectedXWatches=normalizeXWatches(input.expectedXWatches);
      if(!watches||!expectedXWatches||Object.keys(input).length!==2)throw Error("Invalid X watchlist.");
      return {method:"PATCH",path:"/settings",body:{settings:{xWatchlist:{watches}},expectedXWatches}};
    }
    case "saveXWatchPriorities": {
      const watches=normalizePrioritizedXWatches(input.watches), expectedXWatches=normalizePrioritizedXWatches(input.expectedXWatches);
      if(!watches||!expectedXWatches||Object.keys(input).length!==2)throw Error("Invalid ranked X watchlist.");
      return {method:"PATCH",path:"/settings?watchPriorities=1",body:{settings:{xWatchlist:{watches}},expectedXWatches}};
    }
    case "saveProactive": {
      if(!/^[a-f0-9]{64}$/.test(input.expectedRevision)) throw new Error("Refresh proactive settings first.");
      if(Object.hasOwn(input,"newsFeedItems")){
        const items=input.newsFeedItems;
        if(Object.hasOwn(input,"newsFeeds")||!Array.isArray(items)||items.length>10||!items.every(item=>
          item&&typeof item==="object"&&Object.keys(item).sort().join()==="priority,url"&&isSourcePriority(item.priority)&&
          typeof item.url==="string"&&item.url.length<=300&&URL.canParse(item.url)&&new URL(item.url).protocol==="https:"))
          throw new Error("Invalid news feed list.");
      }
      for(const key of ["dailyOutreachLimit","dailyXWatchChecksLimit"]){
        const bounds=proactiveDailyLimitBounds[key];
        if(Object.hasOwn(input,key)&&(!Number.isInteger(input[key])||input[key]<bounds.minimum||input[key]>bounds.maximum))throw new Error("Invalid daily limit.");
      }
      if(Object.hasOwn(input,"repositoryEvents")&&typeof input.repositoryEvents!=="boolean")throw new Error("Invalid repository events setting.");
      if(Object.hasOwn(input,"schedule")){
        const schedule=input.schedule;
        if(!schedule||typeof schedule!=="object"||Array.isArray(schedule)||Object.keys(schedule).sort().join()!=="briefingTimes,digestTimes"||
          !isProactiveBriefingTimes(schedule.briefingTimes)||!isProactiveDigestTimes(schedule.digestTimes))throw new Error("Invalid proactive schedule.");
      }
      return {method:"PATCH",path:"/proactive/settings",body:input};
    }
    case "cancelReminder": {
      const {id,...request}=input;
      if(typeof id!=="string"||!uuid.test(id)||!isReminderCancelRequest(request))throw new Error("Invalid reminder cancellation.");
      return {method:"POST",path:"/proactive/reminders/"+id+"/cancel",body:request};
    }
    case "saveXAllowance": {
      const whole=value=>Number.isInteger(value)&&value>=xDailyPostCapBounds.minimum&&value<=xDailyPostCapBounds.maximum;
      if(Object.keys(input).sort().join()!=="expectedXDailyPostCap,xDailyPostCap"||!whole(input.xDailyPostCap)||!whole(input.expectedXDailyPostCap))throw new Error("Invalid X post allowance.");
      return {method:"PATCH",path:"/proactive/settings",body:{xDailyPostCap:input.xDailyPostCap,expectedXDailyPostCap:input.expectedXDailyPostCap}};
    }
    case "savePiSettings":
    case "savePiBackgroundSettings": {
      const keys = Object.keys(input);
      const { model, reasoningEffort, expectedVersion } = input;
      const validText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value && !/[\x00-\x1f]/.test(value);
      if (keys.length !== 3 || keys.some(k => !["model", "reasoningEffort", "expectedVersion"].includes(k)) ||
          !validText(model, 200) || !validText(reasoningEffort, 64) || !validText(expectedVersion, 256)) {
        throw new Error("Invalid PI model settings.");
      }
      const path = operation === "savePiSettings" ? "/settings/pi" : "/settings/pi/background";
      return { method: "PATCH", path, body: { model, reasoningEffort, expectedVersion } };
    }
    case "saveVoiceSettings": {
      const keys = Object.keys(input);
      const { expectedRevision, version, ...changes } = input;
      if (Object.hasOwn(input, "version") && ![1, 2, 3, 4].includes(version)) throw new Error("Invalid voice settings.");
      const changeKeys = Object.keys(changes);
      const allowedKeys = ["voice", "turnDetectionEagerness", "startupGreetingEnabled", "noiseReduction", "interruptResponse", "speed", ...(version >= 2 ? ["englishStyle"] : []), ...(version >= 3 ? ["voiceModel"] : []), ...(version === 4 ? ["live"] : [])];
      const validVoice = value => typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value && !/[\x00-\x1f]/.test(value);
      const validLive = value => {
        if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) return false;
        return Object.entries(value).every(([key, item]) => {
          if (key === "voice") return item === null || validVoice(item);
          if (key === "startupGreetingEnabled") return item === null || typeof item === "boolean";
          if (key === "reasoningEffort" || key === "verbosity") return item === null || (validVoice(item) && item.length <= 64);
          return false;
        });
      };
      if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision) ||
          !changeKeys.length || keys.some(k => k !== "expectedRevision" && k !== "version" && !allowedKeys.includes(k))) {
        throw new Error("Invalid voice settings.");
      }
      const body = { expectedRevision };
      for (const key of changeKeys) {
        const value = changes[key];
        if (key === "voice") {
          if (!validVoice(value)) throw new Error("Invalid voice settings.");
          body.voice = value;
        } else if (key === "turnDetectionEagerness") {
          if (!["auto", "low", "medium", "high"].includes(value)) throw new Error("Invalid voice settings.");
          body.turnDetectionEagerness = value;
        } else if (key === "startupGreetingEnabled") {
          if (typeof value !== "boolean") throw new Error("Invalid voice settings.");
          body.startupGreetingEnabled = value;
        } else if (key === "noiseReduction") {
          if (!["near_field", "far_field", "off"].includes(value)) throw new Error("Invalid voice settings.");
          body.noiseReduction = value;
        } else if (key === "interruptResponse") {
          if (typeof value !== "boolean") throw new Error("Invalid voice settings.");
          body.interruptResponse = value;
        } else if (key === "speed") {
          if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("Invalid voice settings.");
          body.speed = value;
        } else if (key === "englishStyle") {
          if (value !== null && !["natural", "british_masculine"].includes(value)) throw new Error("Invalid voice settings.");
          body.englishStyle = value;
        } else if (key === "voiceModel") {
          if (value !== null && !["realtime", "live"].includes(value)) throw new Error("Invalid voice settings.");
          body.voiceModel = value;
        } else if (key === "live") {
          if (!validLive(value)) throw new Error("Invalid voice settings.");
          body.live = { ...value };
        }
      }
      return { method: "PATCH", path: voiceSettingsPath(version), body };
    }
    case "saveSettings": {
      const editable = ["identity","aboutMe","personality","homeBrief","presentation","voice","timeouts","memory","jarvis","decisions","roles","codex","copilot","global","newProjects"];
      if (Object.hasOwn(input.personality ?? {}, "modeInstructions") || Object.hasOwn(input.roles ?? {}, "research") || Object.hasOwn(input.roles ?? {}, "transcription")) {
        throw new Error("Unsupported settings change.");
      }
      const keys = Object.keys(input);
      if (!keys.length || keys.some(k => !editable.includes(k)) || JSON.stringify(input).length>48000) throw new Error("Unsupported settings change.");
      return {method:"PATCH",path:"/settings",body:{settings:input}};
    }
    case "saveTrainingTargets":
    case "saveNutritionTargets": {
      const training=operation==="saveTrainingTargets";
      const keys=training?["gymSessionsPerWeek","runSessionsPerWeek","dailySteps"]:["restingKcal","deficitKcal","proteinGrams"];
      if(!Object.keys(input).length || Object.entries(input).some(([k,v])=>!keys.includes(k) || v!==null && !Number.isSafeInteger(v)))throw new Error("Invalid target change.");
      return {method:"PATCH",path:training?"/health/training-targets":"/health/nutrition-targets",body:input};
    }
    case "writeDraft": return {method:"PUT",path:"/conversation/draft",body:input};
    case "writePreferences": return {method:"PATCH",path:"/notes/preferences",body:input};
    case "notes": return {method:"GET",path:query("/notes",input,["directory","query","offset","limit","sort"])};
    case "note": return {method:"GET",path:query("/notes/note",input,["path"])};
    case "tasks": return {method:"GET",path:query("/vault/tasks",input,["q","state"])};
    case "conversationSearch": return {method:"GET",path:query("/conversation/search",input,["q","source","from","limit"])};
    case "history": return {method:"GET",path:query("/conversation/history",input,["before","limit","sourceMessageId"])};
    case "calendarSources": return {method:"GET",path:"/calendar/calendars"};
    case "calendar": return {method:"GET",path:query("/calendar/events",input,["from","to","calendarIds"]),headers:{"X-Jarvis-iCloud-Series":"1"}};
    case "resultTasks": return {method:"GET",path:"/vault/tasks?state=all"};
    case "resultWorkouts": return {method:"GET",path:"/health/workouts?limit=500"};
    case "azureBill": {
      if(!["current_month","last_month","7d","30d","90d"].includes(input.period)||!["service","resource","meter"].includes(input.groupBy))throw Error("Invalid billing filters.");
      return {method:"GET",path:query("/usage/azure",input,["period","groupBy"])};
    }
    case "usage": return {method:"GET",path:query("/usage",input,["period"])};
    // The owner's own GitHub billing read. It takes no parameters, so nothing from the page reaches the path.
    case "githubUsage": return {method:"GET",path:"/usage/github"};
    case "createFolder":return {method:"POST",path:"/notes/folders",body:{path:input.path}};
    case "renameFolder":return {method:"PATCH",path:"/notes/folders",body:{path:input.path,destination:input.destination,noteCount:input.noteCount}};
    case "deleteFolder":return {method:"DELETE",path:"/notes/folders",body:{path:input.path,noteCount:input.noteCount,fileCount:input.fileCount}};
    case "orderFolders":return {method:"PUT",path:"/notes/folder-order",body:{parent:input.parent,folders:input.folders}};
    case "deleteNote":return {method:"DELETE",path:"/notes/note",body:{path:input.path,sha:input.sha}};
    case "deleteTask":return {method:"DELETE",path:"/vault/tasks",body:{path:input.path,line:input.line,text:input.text,version:input.version}};
    case "createNote": return {method:"POST",path:"/notes",body:input};
    case "saveNote": return {method:"PUT",path:"/notes/note",body:input};
    case "createTask": return {method:"POST",path:"/vault/tasks",body:input};
    case "saveTask": return {method:"PUT",path:"/vault/tasks",body:input};
    case "completeTask": return {method:"PATCH",path:"/vault/tasks",body:input};
    case "createEvent": return {method:"POST",path:"/calendar/events",body:input};
    case "calendarEvent":
    case "saveEvent":
    case "deleteEvent": {
      const {id,etag,...body}=input;
      if(typeof id!=="string" || !/^[a-zA-Z0-9_-]{1,1024}$/.test(id)) throw new Error("Reload the event before changing it.");
      const {calendarId}=body;
      if(calendarId!==undefined && (typeof calendarId!=="string" || !/^(?:(?!\.+$)[A-Za-z0-9._@#+-]{1,256}|icloud:[A-Za-z0-9_-]{16})$/.test(calendarId))) throw new Error("Invalid calendar.");
      const path="/calendar/events/"+encodeURIComponent(id);
      // Fetch the master on the occurrence's own calendar. This read must never use the offline list cache.
      const series=calendarId?.startsWith("icloud:")?{"X-Jarvis-iCloud-Series":"1"}:undefined;
      if(operation==="calendarEvent")return {method:"GET",path:query(path,body,["calendarId"]),...(series?{headers:series}:{})};
      if(typeof etag!=="string" || !/^"[^"\r\n]{1,180}"$/.test(etag)) throw new Error("Reload the event before changing it.");
      const headers={"If-Match":etag};
      if(operation==="deleteEvent")return {method:"DELETE",path:query(path,body,["calendarId"]),headers};
      if(body.scope!==undefined && body.scope!=="following") throw new Error("Invalid calendar edit scope.");
      return {method:"PATCH",path,headers:{...headers,...series},body};
    }
    default: throw new Error("Unsupported workspace operation.");
  }
}
