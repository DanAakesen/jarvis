// Renderer callers name a domain action. Paths, HTTP verbs and auth headers belong to main.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const simpleReads = new Map([
  ["jobs","/jobs"],["proactiveRuns","/proactive/runs"],["proactiveSettings","/proactive/settings"],["proactiveStatus","/proactive/status"],
  ["draft","/conversation/draft"],["preferences","/notes/preferences"],
  ["noteTree","/notes/tree"],["folderOrder","/notes/folder-order"],
  ["graph","/knowledge/graph"],["homeBrief","/home/brief"],["activity","/now"],
  ["models","/models"],["owner","/me"],["trainingTargets","/health/training-targets"],["nutritionTargets","/health/nutrition-targets"],["uploadCredential","/api/health/upload-credential"],["routines","/routines"],["status","/status"],["settings","/settings"],["profileHistory","/settings/profile-history"],["factoryProjects","/factory/projects"]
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
export function workspaceRequest(operation, input={}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid workspace input.");
  if(simpleReads.has(operation)) return {method:"GET",path:simpleReads.get(operation)};
  switch(operation) {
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
      return {method:"GET",path:"/factory/workspace-artifacts/html/"+input.id};
    }
    case "dismissActivity": return {method:"POST",path:"/now/activity/"+factoryId(input.id)+"/dismiss"};
    case "resolveConfirmation": {
      if(!/^[A-Za-z0-9_-]{43}$/.test(input.id)||!["approve","reject"].includes(input.decision))throw Error("Invalid decision.");
      return {method:"POST",path:"/now/confirmations/"+input.id,body:{decision:input.decision}};
    }
    case "factoryBoard": return {method:"GET",path:query("/factory/board",{project:factoryId(input.project)},["project"])};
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
    case "findingFeedback":
      if(!uuid.test(input.id)||!["seen","useful","wrong","dismiss","snooze","fewer","undo_fewer"].includes(input.action))throw Error("Invalid feedback.");
      if(input.action==="snooze"){
        if(input.preset==="tomorrow"&&input.snoozeUntil===undefined)return {method:"POST",path:"/proactive/items/"+input.id+"/feedback",body:{action:"snooze",preset:"tomorrow"}};
        if(typeof input.snoozeUntil==="string"&&input.preset===undefined)return {method:"POST",path:"/proactive/items/"+input.id+"/feedback",body:{action:"snooze",snoozeUntil:input.snoozeUntil}};
        throw Error("Invalid snooze.");
      }
      return {method:"POST",path:"/proactive/items/"+input.id+"/feedback",body:{action:input.action}};
    case "runProactive":return {method:"POST",path:"/proactive/runs"};
    case "inboxItems": {
      if(input.scope!==undefined&&!['work','personal'].includes(input.scope))throw new Error("Invalid inbox scope.");
      return {method:"GET",path:query("/inbox/items",{scope:input.scope,limit:200},["scope","limit"])};
    }
    case "renewCodex":return {method:"POST",path:"/settings/credentials/codex-login/renew"};
    case "createDeployment":{
      const {model,version,sku,capacity}=input;
      return {method:"POST",path:"/models/deployments",body:{model,version,sku,capacity}};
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
    case "renameRoutine":
    case "deleteRoutine":{
      if(!/^[a-f0-9]{64}$/.test(input.id))throw Error("Invalid routine.");
      const path="/recipes/"+input.id;
      return operation==="renameRoutine"?{method:"PATCH",path,body:{name:input.text}}:{method:"DELETE",path};
    }
    case "saveProactive": {
      if(!/^[a-f0-9]{64}$/.test(input.expectedRevision)) throw new Error("Refresh proactive settings first.");
      return {method:"PATCH",path:"/proactive/settings",body:input};
    }
    case "saveSettings": {
      const editable = ["identity","aboutMe","personality","homeBrief","presentation","voice","research","timeouts","memory","jarvis","decisions","roles","codex","copilot","global","newProjects"];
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
    case "calendar": return {method:"GET",path:query("/calendar/events",input,["from","to"])};
    case "usage": return {method:"GET",path:query("/usage",input,["period"])};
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
    case "saveEvent":
    case "deleteEvent": {
      const {id,etag,...body}=input;
      if(typeof id!=="string" || !/^[a-zA-Z0-9_-]{1,1024}$/.test(id) || typeof etag!=="string" || !/^"[^"\r\n]{1,180}"$/.test(etag)) throw new Error("Reload the event before changing it.");
      return {method:operation==="saveEvent"?"PATCH":"DELETE",path:"/calendar/events/"+id,headers:{"If-Match":etag},...(operation==="saveEvent"?{body}:{})};
    }
    default: throw new Error("Unsupported workspace operation.");
  }
}
