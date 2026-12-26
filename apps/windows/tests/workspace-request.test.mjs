import test from "node:test";
import assert from "node:assert/strict";
import {voiceSettingsRefusal,workspaceRequest} from "../electron/workspace-request.mjs";
import {decodeHtmlArtifact,prepareHtmlArtifact} from "../electron/html-artifact.mjs";

const artifactId="11111111-1111-4111-8111-111111111111";
const stored=(extra={})=>({id:artifactId,kind:"html",title:"Split the dinner",html:"<!doctype html><title>x</title><p>hi</p>",sources:[],createdAt:"2026-12-20T07:00:00.000Z",pinned:false,...extra});
test("the artifact GET has four shapes and only the opt-in ones ask for the revision",()=>{
  const path=input=>workspaceRequest("htmlArtifact",{id:artifactId,...input}).path;
  const base="/factory/workspace-artifacts/html/"+artifactId;
  assert.equal(path({}),base);
  assert.equal(path({version:2}),base+"?version=2");
  assert.equal(path({includeVersion:true}),base+"?includeVersion=1");
  assert.equal(path({version:2,includeVersion:true}),base+"?version=2&includeVersion=1");
  for(const bad of [0,-1,1.5,2147483648,"2"])assert.throws(()=>workspaceRequest("htmlArtifact",{id:artifactId,version:bad}),/version/);
  assert.throws(()=>workspaceRequest("htmlArtifact",{id:artifactId,includeVersion:1}));
});
test("a returned revision is validated apart from the shared body, and a pinned request never shows another revision",()=>{
  const ask={id:artifactId};
  assert.equal(decodeHtmlArtifact(stored(),ask).version,undefined);
  assert.equal(decodeHtmlArtifact(stored({version:3}),ask).version,3);
  assert.equal(decodeHtmlArtifact(stored({version:1}),{...ask,version:1}).version,1);
  assert.equal(decodeHtmlArtifact(stored(),{...ask,version:1}).version,1);
  assert.throws(()=>decodeHtmlArtifact(stored({version:3}),{...ask,version:1}),/instead of 1/);
  for(const bad of [0,1.5,"2",null,2147483648])assert.throws(()=>decodeHtmlArtifact(stored({version:bad}),ask),/version/);
  assert.throws(()=>decodeHtmlArtifact(stored({extra:1}),ask),/invalid document/);
  assert.throws(()=>decodeHtmlArtifact(stored({id:"22222222-2222-4222-8222-222222222222"}),ask),/invalid document/);
});
const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
const html={html:(source,theme)=>"jarvis-artifact://"+(theme??"")+"/"+source.length};
/** A fake owner transport that answers in order, records every request and rejects what the real one rejects (anything not allowed and not ok). */
function rig(...answers){
  const calls=[];let account={name:"Dan"};
  const ownerRequest=async(method,path,_b,_h,allowed=[])=>{
    calls.push({method,path,allowed});
    const answer=answers.shift();
    if(answer instanceof Error)throw answer;
    if(!answer.ok&&!allowed.includes(answer.status))throw Error("Jarvis returned HTTP "+answer.status+".");
    return answer;
  };
  const start=account;
  return {calls,ownerRequest,artifacts:html,start,current:async()=>account,switchAccount(){account={name:"Eve"};},input:{id:artifactId,theme:"dark"}};
}
const base="/factory/workspace-artifacts/html/"+artifactId;
test("a genuine 400 is retried once without includeVersion, keeping the pinned revision, and nothing else is",async()=>{
  for(const [version,suffix] of [[2,"?version=2"],[undefined,""]]){
    const r=rig(json(400,{error:"Bad Request"}),json(200,stored()));
    const out=await prepareHtmlArtifact({...r.input,version,...r,ownerRequest:r.ownerRequest});
    assert.deepEqual(r.calls.map(c=>c.path),[base+(version?"?version=2&includeVersion=1":"?includeVersion=1"),base+suffix]);
    assert.deepEqual(r.calls.map(c=>c.allowed),[[400],[]]);
    assert.equal(out.version,version,"an older server cannot confirm: a pinned request keeps its number, latest reports none");
    assert.equal(out.verified,false,"the fallback's number is only what was asked for, never proof of what was returned");
    assert.equal(out.title,"Split the dinner");
  }
  const modern=rig(json(200,stored({version:4})));
  const confirmed=await prepareHtmlArtifact({...modern.input,...modern});
  assert.equal(confirmed.version,4);
  assert.equal(confirmed.verified,true,"a revision the server itself returned is verified");
  assert.equal(modern.calls.length,1);
});
test("only HTTP 400 falls back: other statuses, transport errors, malformed bodies, mismatches and a second 400 stop at once",async()=>{
  const run=async(version,...answers)=>{const r=rig(...answers);await prepareHtmlArtifact({...r.input,version,...r}).then(()=>assert.fail("should not succeed"),e=>{r.error=e;});return r;};
  for(const status of [401,403,404,409,429,500,503]){
    const r=await run(2,json(status,{error:"no"}));
    assert.equal(r.calls.length,1,"HTTP "+status+" is not retried");
    assert.match(r.error.message,new RegExp("HTTP "+status));
  }
  const transport=await run(2,Error("Jarvis could not reach the server."));
  assert.equal(transport.calls.length,1);
  assert.match(transport.error.message,/could not reach/);
  assert.equal((await run(2,json(200,stored({version:3})))).calls.length,1);
  assert.match((await run(2,json(200,stored({version:3})))).error.message,/instead of 2/);
  assert.equal((await run(2,json(200,{nope:true}))).calls.length,1);
  assert.equal((await run(undefined,json(200,[]))).calls.length,1);
  const twice=await run(2,json(400,{}),json(400,{}));
  assert.equal(twice.calls.length,2);
  assert.match(twice.error.message,/HTTP 400/);
  const mismatch=await run(2,json(400,{}),json(200,stored({version:3})));
  assert.equal(mismatch.calls.length,2);
  assert.match(mismatch.error.message,/instead of 2/);
  const invalid=await run(2,json(400,{}),json(200,stored({extra:1})));
  assert.match(invalid.error.message,/invalid document/);
});
test("the account may not change between the two requests, and an unconfirmed legacy answer never becomes the latest revision",async()=>{
  const r=rig(json(400,{}),json(200,stored()));
  const first=r.ownerRequest;
  r.ownerRequest=async(...args)=>{const out=await first(...args);r.switchAccount();return out;};
  await assert.rejects(prepareHtmlArtifact({...r.input,version:1,...r}),/account changed/);
  assert.equal(r.calls.length,1,"no second request is sent for the new account");
  const late=rig(json(200,stored({version:2})));
  const slow=late.ownerRequest;
  late.ownerRequest=async(...args)=>{const out=await slow(...args);late.switchAccount();return out;};
  await assert.rejects(prepareHtmlArtifact({...late.input,version:2,...late}),/account changed/);
  const legacy=rig(json(400,{}),json(200,stored()));
  const out=await prepareHtmlArtifact({...legacy.input,version:1,...legacy});
  assert.equal(out.version,1);
  assert.equal(out.verified,false,"an unconfirmed legacy answer can never prove a live match");
  assert.ok(!legacy.calls.some(c=>c.path===base),"the latest is never requested in place of revision 1");
});
test("through the real owner transport: a 400 falls back once; a lost connection, 5xx and a session end do not",async()=>{
  const {registerHooks}=await import("node:module");
  const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const ipc=globalThis.__htmlTestIpc={handlers:new Map(),online:true};
  registerHooks({resolve(specifier,context,next){
    if(specifier!=="electron")return next(specifier,context);
    const source="const ipc=globalThis.__htmlTestIpc;export const ipcMain={handle:(n,f)=>ipc.handlers.set(n,f),on(){},removeHandler(){}};export const net={isOnline:()=>ipc.online};"
      +"export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={};export const dialog={};";
    return {url:"data:text/javascript,"+encodeURIComponent(source),shortCircuit:true};
  }});
  const dir=mkdtempSync(join(tmpdir(),"jarvis-html-owner-"));
  const realFetch=globalThis.fetch;
  try{
    writeFileSync(join(dir,"owner-session.dat"),JSON.stringify({token:"tok-1",name:"Dan"}));
    const {registerOwnerService}=await import("../electron/owner-service.mjs");
    const made=[];
    registerOwnerService({owns:()=>true,userData:dir,send(){},artifacts:{html:(source,theme)=>{made.push(theme);return "jarvis-artifact://x";},clear(){}}});
    const seen=[];let reply;
    globalThis.fetch=async(url,init)=>{const u=new URL(url);seen.push(u.pathname+u.search+"|"+init.headers.Authorization);return reply(seen.length);};
    const prepare=(version)=>ipc.handlers.get("owner:prepare-artifact")({},"html",artifactId,"dark",version);
    const visibility=(operation,owner,value)=>ipc.handlers.get("owner:workspace")({},operation,{owner,key:"calendar-visibility",value});
    assert.equal(await visibility("loadLocal","Dan"),null);
    await visibility("saveLocal","Dan",["icloud:0123456789abcdef"]);
    await assert.rejects(visibility("saveLocal","Eve",[]),/account mismatch/);
    await assert.rejects(visibility("loadLocal","Eve"),/account mismatch/);
    assert.deepEqual(await visibility("loadLocal","Dan"),["icloud:0123456789abcdef"]);
    assert.deepEqual(seen,[]);
    reply=n=>n===1?json(400,{error:"Bad Request",message:"Unknown query option"}):json(200,stored());
    assert.deepEqual(await prepare(2),{url:"jarvis-artifact://x",title:"Split the dinner",version:2,verified:false});
    assert.deepEqual(seen,[base+"?version=2&includeVersion=1|Bearer tok-1",base+"?version=2|Bearer tok-1"]);
    seen.length=0;
    reply=()=>json(200,stored({version:5}));
    assert.equal((await prepare(undefined)).version,5);
    assert.deepEqual(seen,[base+"?includeVersion=1|Bearer tok-1"]);
    // Transport errors: the internal read retry asks for the same revision with the same shape, never the legacy one.
    for(const online of [true,false]){
      seen.length=0;ipc.online=online;
      reply=()=>{throw new TypeError("fetch failed");};
      await assert.rejects(prepare(2),/could not reach|Offline/);
      assert.ok(seen.every(s=>s.startsWith(base+"?version=2&includeVersion=1|")),"only the includeVersion shape is sent: "+seen.join(","));
    }
    ipc.online=true;seen.length=0;
    reply=()=>json(503,{error:"down"});
    await assert.rejects(prepare(2),/HTTP 503/);
    assert.equal(seen.length,1);
    seen.length=0;
    // A repeating event that was only partly changed is the one 5xx whose sentence reaches the owner.
    const save=()=>ipc.handlers.get("owner:workspace")({},"saveEvent",{id:"abc123",etag:'"v1"',subject:"Swim",scope:"following"});
    const partly="The series was only partly changed. Refresh and save again, or check Apple Calendar.";
    reply=()=>json(503,{error:partly,code:"series_partly_changed"});
    await assert.rejects(save(),{message:partly});
    reply=()=>json(503,{error:"iCloud Calendar is unavailable. Refresh before retrying."});
    await assert.rejects(save(),{message:"Jarvis returned HTTP 503."});
    const split={id:"icloud_0123456789abcdef_20260406T170000_swim",calendarId:"icloud:0123456789abcdef",
      etag:'"original"',subject:"Swimming",allDay:false,start:"2026-04-06T15:00:00Z",end:"2026-04-06T16:00:00Z",scope:"following"};
    const invoke=(op,input)=>ipc.handlers.get("owner:workspace")({},op,input);
    const token="ef".repeat(16);
    const sent=[];
    globalThis.fetch=async(url,init)=>{sent.push({path:new URL(url).pathname,...init});return reply();};
    await assert.rejects(invoke("saveEvent",split),/HTTP 503/);
    reply=()=>json(503,{error:partly,code:"series_partly_changed"});
    await assert.rejects(invoke("saveEvent",split),{message:partly});
    reply=()=>json(503,{error:partly,code:"series_partly_changed",keepOriginalToken:token});
    const result=await invoke("saveEvent",split);
    assert.ok(result.calendarRecovery && !JSON.stringify(result).includes(token));
    const patch=sent.at(-1);
    assert.equal(patch.method,"PATCH");
    split.subject="Changed";
    reply=()=>json(200,{resolution:"original_kept"});
    const keep=()=>invoke("keepOriginalEvent",{offer:result.calendarRecovery});
    assert.deepEqual(await keep(),{resolution:"original_kept"});
    const post=sent.at(-1);
    assert.equal(post.path,patch.path+"/keep-original");
    assert.equal(post.method,"POST");
    assert.equal(post.body,patch.body);
    assert.equal(post.headers["If-Match"],'"original"');
    assert.equal(post.headers["X-Jarvis-Recovery"],token);
    assert.equal(post.headers["X-Jarvis-iCloud-Series"],"1");
    await assert.rejects(keep(),/Could not confirm/);
    assert.equal(sent.length,4);
    globalThis.fetch=async(url,init)=>{const u=new URL(url);seen.push(u.pathname+u.search+"|"+init.headers.Authorization);return reply(seen.length);};
    seen.length=0;
    reply=()=>json(401,{error:"unauthorized"});
    await assert.rejects(prepare(2),/session has expired/);
    assert.equal(seen.length,1);
    assert.equal(made.length,2,"the document is stored only for the two answers that were accepted");
  }finally{
    globalThis.fetch=realFetch;
    rmSync(dir,{recursive:true,force:true});
  }
});

test("settings writes exclude retired fields while preserving other models and instructions",()=>{
  for(const patch of [{research:{depth:"deep"}},{roles:{research:{model:"deprecated"}}},{personality:{modeInstructions:{away:"legacy"}}}]){
    assert.throws(()=>workspaceRequest("saveSettings",patch),/Unsupported settings change/);
  }
  const patch={personality:{responseStyle:"concise"},roles:{planning:{model:"selected"}}};
  assert.deepEqual(workspaceRequest("saveSettings",patch).body,{settings:patch});
});

test("calendar edits bind the event identifier and provider ETag and send just the edit",()=>{
  const body={subject:"Planning",allDay:true,start:"2026-12-01",end:"2026-12-02"};
  assert.deepEqual(workspaceRequest("saveEvent",{id:"abc123",etag:'"v1"',...body}),{method:"PATCH",path:"/calendar/events/abc123",headers:{"If-Match":'"v1"'},body});
  assert.throws(()=>workspaceRequest("deleteEvent",{id:"../me",etag:'"v1"'}));
  assert.throws(()=>workspaceRequest("saveEvent",{id:"abc123",etag:""}));
});
test("notes paths and search strings use URL query encoding",()=>{
  const path="Work/Ærø & plan.md";
  const request=workspaceRequest("note",{path,token:"should-not-appear"});
  const parsed=new URL(request.path,"https://example.test");
  assert.equal(parsed.pathname,"/notes/note");
  assert.deepEqual([...parsed.searchParams],[["path",path]]);
  assert.throws(()=>workspaceRequest("https://example.test"));
});
test("Inbox reads accept only the two explicit scopes",()=>{
  assert.deepEqual(workspaceRequest("inboxItems",{}),{method:"GET",path:"/inbox/items?limit=200"});
  assert.deepEqual(workspaceRequest("inboxItems",{scope:"work"}),{method:"GET",path:"/inbox/items?scope=work&limit=200"});
  assert.throws(()=>workspaceRequest("inboxItems",{scope:"../settings"}));
});
test("Saves preserve original versions and use the owning Vault routes",()=>{
  const task={path:"Personal/tasks.md",line:2,text:"Review",version:"abc",newText:"Review draft"};
  assert.deepEqual(workspaceRequest("saveTask",task),{method:"PUT",path:"/vault/tasks",body:task});
});
test("Factory delivery reads and pull request views bind to a validated task",()=>{
  assert.deepEqual(workspaceRequest("factoryTaskStatus",{id:"42"}),{method:"GET",path:"/factory/tasks/42/status"});
  assert.deepEqual(workspaceRequest("factoryPullRequest",{id:"42",view:"diff"}),{method:"GET",path:"/factory/tasks/42/pull-request?view=diff"});
  assert.deepEqual(workspaceRequest("factoryPullRequest",{id:"42",view:"log",runId:17}),{method:"GET",path:"/factory/tasks/42/pull-request?view=log&runId=17"});
  assert.throws(()=>workspaceRequest("factoryTaskStatus",{id:"../42"}));
  assert.throws(()=>workspaceRequest("factoryPullRequest",{id:"42",view:"other"}));
  assert.throws(()=>workspaceRequest("factoryPullRequest",{id:"42",view:"log"}));
});
test("Factory merge and rerun actions require the current head and confirmation",()=>{
  const headSha="a".repeat(40);
  assert.deepEqual(workspaceRequest("factoryPullRequestAction",{id:"42",kind:"merge",headSha,confirmed:true}),{
    method:"POST",path:"/factory/tasks/42/pull-request-actions",body:{kind:"merge",headSha,confirmed:true},
  });
  assert.deepEqual(workspaceRequest("factoryPullRequestAction",{id:"42",kind:"rerun",headSha,confirmed:true,runId:17}),{
    method:"POST",path:"/factory/tasks/42/pull-request-actions",body:{kind:"rerun",headSha,confirmed:true,runId:17},
  });
  assert.throws(()=>workspaceRequest("factoryPullRequestAction",{id:"42",kind:"merge",headSha,confirmed:false}));
  assert.throws(()=>workspaceRequest("factoryPullRequestAction",{id:"42",kind:"rerun",headSha,confirmed:true}));
  assert.throws(()=>workspaceRequest("factoryPullRequestAction",{id:"42",kind:"merge",headSha:"../",confirmed:true}));
});

test("series details and edits stay on the selected calendar with the correct version",()=>{
  const calendarId="work+events#calendar@example.com", occurrence="evt_20261222", master="evt";
  for(const id of [occurrence,master]){
    const get=workspaceRequest("calendarEvent",{id,calendarId,scope:"following",token:"private"});
    assert.deepEqual(get,{method:"GET",path:"/calendar/events/"+id+"?calendarId=work%2Bevents%23calendar%40example.com"});
  }
  const body={calendarId,subject:"Planning",allDay:true,start:"2026-12-22",end:"2026-12-23",scope:"following"};
  assert.deepEqual(workspaceRequest("saveEvent",{id:occurrence,etag:'"occ-v1"',...body}),
    {method:"PATCH",path:"/calendar/events/"+occurrence,headers:{"If-Match":'"occ-v1"'},body});
  const all={calendarId,subject:"Planning",allDay:true,start:"2026-12-01",end:"2026-12-02"};
  assert.deepEqual(workspaceRequest("saveEvent",{id:master,etag:'"series-v2"',...all}),
    {method:"PATCH",path:"/calendar/events/"+master,headers:{"If-Match":'"series-v2"'},body:all});
  assert.equal(workspaceRequest("deleteEvent",{id:occurrence,calendarId,etag:'"v1"',scope:"following"}).path,
    "/calendar/events/"+occurrence+"?calendarId=work%2Bevents%23calendar%40example.com");
  assert.throws(()=>workspaceRequest("calendarEvent",{id:"../events"}));
  assert.throws(()=>workspaceRequest("calendarEvent",{id:master,calendarId:""}));
  assert.throws(()=>workspaceRequest("saveEvent",{id:occurrence,etag:'"v1"',scope:"series"}));
});
test("vault images use the owner attachment route bound to the note and image",()=>{
  const path="Notes/A & B.md";
  assert.deepEqual(workspaceRequest("noteImage",{path,target:"Photo 1.jpg"}),{method:"GET",path:"/notes/attachment?path=Notes%2FA+%26+B.md&target=Photo+1.jpg"});
  for(const target of ["../secret.jpg","//example.com/test.png","https://example.com/image.jpg","file.svg","file.pdf","file.md"])
    assert.throws(()=>workspaceRequest("noteImage",{path,target}));
});

test("X watches use a narrow, conflict-checked patch and separate usage read",()=>{
  const watch={id:"abc",handle:"@Example",interest:" New releases ",enabled:true,delivery:"push"};
  const input={watches:[watch],expectedXWatches:[]};
  assert.deepEqual(workspaceRequest("saveXWatches",input),{method:"PATCH",path:"/settings",body:{
    settings:{xWatchlist:{watches:[{...watch,handle:"example",interest:"New releases"}]}},expectedXWatches:[]}});
  assert.deepEqual(workspaceRequest("xUsage",{}),{method:"GET",path:"/settings/x-usage"});
  for(const patch of [{watches:[]},{...input,roles:{}},{...input,watches:[watch,watch]},{...input,watches:[{...watch,interest:""}]}])
    assert.throws(()=>workspaceRequest("saveXWatches",patch));
});

test("ranked X watches and ranked news feeds use only their opt-in routes",()=>{
  const watch={id:"tibo-resets",handle:"thsottiaux",interest:"Codex usage resets and other updates",delivery:"push",enabled:true,priority:"critical"};
  assert.deepEqual(workspaceRequest("settingsRanked",{fresh:true}),{method:"GET",path:"/settings?watchPriorities=1",headers:{"Cache-Control":"no-cache"}});
  assert.deepEqual(workspaceRequest("settings",{fresh:true}),{method:"GET",path:"/settings",headers:{"Cache-Control":"no-cache"}});
  assert.throws(()=>workspaceRequest("settingsRanked",{watchPriorities:1}));
  const input={watches:[{...watch,priority:"high"}],expectedXWatches:[watch]};
  assert.deepEqual(workspaceRequest("saveXWatchPriorities",input),{method:"PATCH",path:"/settings?watchPriorities=1",body:{
    settings:{xWatchlist:{watches:input.watches}},expectedXWatches:[watch]}});
  // Legacy rows never reach the ranked route and ranked rows never reach the legacy one.
  const {priority,...legacy}=watch;
  for(const patch of [{watches:[legacy],expectedXWatches:[legacy]},{...input,expectedXWatches:[legacy]},{watches:input.watches},{...input,roles:{}},{...input,watches:[{...watch,priority:"urgent"}]}])
    assert.throws(()=>workspaceRequest("saveXWatchPriorities",patch));
  assert.throws(()=>workspaceRequest("saveXWatches",input));

  const revision="a".repeat(64), feeds=[{url:"https://example.com/rss",priority:"high"},{url:"https://example.com/news#top",priority:"normal"}];
  assert.deepEqual(workspaceRequest("saveProactive",{newsFeedItems:feeds,expectedRevision:revision}),
    {method:"PATCH",path:"/proactive/settings",body:{newsFeedItems:feeds,expectedRevision:revision}});
  assert.deepEqual(workspaceRequest("saveProactive",{newsFeeds:["https://example.com/rss"],expectedRevision:revision}).body.newsFeeds,["https://example.com/rss"]);
  for(const bad of [
    {newsFeedItems:feeds,newsFeeds:["https://example.com/rss"]},{newsFeedItems:["https://example.com/rss"]},
    {newsFeedItems:[{url:"https://example.com/rss"}]},{newsFeedItems:[{...feeds[0],extra:1}]},{newsFeedItems:[{...feeds[0],priority:"urgent"}]},
    {newsFeedItems:[{url:"http://example.com/rss",priority:"normal"}]},{newsFeedItems:Array.from({length:11},(_,i)=>({url:"https://example.com/"+i,priority:"normal"}))},
  ]) assert.throws(()=>workspaceRequest("saveProactive",{...bad,expectedRevision:revision}),/Invalid news feed list/);
});

test("PI settings use dedicated owner GET and PATCH routes with strict paired payload",()=>{
  assert.deepEqual(workspaceRequest("piSettings",{}),{method:"GET",path:"/settings/pi"});
  assert.deepEqual(workspaceRequest("piSettings",{fresh:true}),{
    method:"GET",path:"/settings/pi",headers:{"Cache-Control":"no-cache"},
  });
  const body={model:"gpt-6.3-astra",reasoningEffort:"high",expectedVersion:"v4"};
  assert.deepEqual(workspaceRequest("savePiSettings",body),{method:"PATCH",path:"/settings/pi",body});
  for(const invalid of [
    {},
    {model:"gpt-6.3-astra",reasoningEffort:"high"},
    {model:"gpt-6.3-astra",expectedVersion:"v4"},
    {reasoningEffort:"high",expectedVersion:"v4"},
    {...body,extra:true},
    {...body,model:" gpt-6.3-astra"},
    {...body,reasoningEffort:""},
    {...body,expectedVersion:"v4\n"},
  ]) {
    assert.throws(()=>workspaceRequest("savePiSettings",invalid),/Invalid PI model settings/);
    assert.throws(()=>workspaceRequest("savePiBackgroundSettings",invalid),/Invalid PI model settings/);
  }
  assert.deepEqual(workspaceRequest("piBackgroundSettings",{}),{method:"GET",path:"/settings/pi/background"});
  assert.deepEqual(workspaceRequest("piBackgroundSettings",{fresh:true}),{
    method:"GET",path:"/settings/pi/background",headers:{"Cache-Control":"no-cache"},
  });
  assert.deepEqual(workspaceRequest("savePiBackgroundSettings",body),{method:"PATCH",path:"/settings/pi/background",body});
});

test("Voice settings v2 adds the version query and englishStyle only for version 2; v1 stays exact",()=>{
  const rev="a".repeat(64);
  assert.deepEqual(workspaceRequest("voiceSettings",{version:2,fresh:true}),{
    method:"GET",path:"/settings/voice?scope=windows&version=2",headers:{"Cache-Control":"no-cache"},
  });
  assert.deepEqual(workspaceRequest("voiceSettings",{version:1}),{method:"GET",path:"/settings/voice?scope=windows"});
  assert.deepEqual(workspaceRequest("voiceSettings",{version:3}),{method:"GET",path:"/settings/voice?scope=windows&version=3"});
  assert.throws(()=>workspaceRequest("voiceSettings",{version:5}),/Invalid voice settings request/);
  const body={expectedRevision:rev,voice:"cedar",englishStyle:"british_masculine"};
  assert.deepEqual(workspaceRequest("saveVoiceSettings",{...body,version:2}),{
    method:"PATCH",path:"/settings/voice?scope=windows&version=2",body,
  });
  assert.throws(()=>workspaceRequest("saveVoiceSettings",body),/Invalid voice settings/);
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{...body,version:1}),/Invalid voice settings/);
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{...body,version:2,englishStyle:"cockney"}),/Invalid voice settings/);
  assert.deepEqual(workspaceRequest("saveVoiceSettings",{expectedRevision:rev,englishStyle:null,version:2}),{
    method:"PATCH",path:"/settings/voice?scope=windows&version=2",body:{expectedRevision:rev,englishStyle:null},
  });
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,englishStyle:null}),/Invalid voice settings/);
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voice:null,version:2}),/Invalid voice settings/);
  assert.deepEqual(workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voice:"cedar",version:1}),{
    method:"PATCH",path:"/settings/voice?scope=windows",body:{expectedRevision:rev,voice:"cedar"},
  });
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voiceModel:"live",version:2}),/Invalid voice settings/);
});

test("Voice settings v3 adds the Voice model, 'realtime' or 'live' (null resets it), and never a free string",()=>{
  const rev="a".repeat(64);
  for(const voiceModel of ["live","realtime",null]){
    assert.deepEqual(workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voiceModel,englishStyle:"natural",version:3}),{
      method:"PATCH",path:"/settings/voice?scope=windows&version=3",body:{expectedRevision:rev,voiceModel,englishStyle:"natural"},
    });
  }
  for(const voiceModel of ["",undefined,"Live","gpt-live-1.2",1]){
    assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voiceModel,version:3}),/Invalid voice settings/);
  }
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voiceModel:"live"}),/Invalid voice settings/);
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voiceModel:null,version:2}),/Invalid voice settings/);
  // Version 3 reads are scoped to Windows and asked fresh on every Voice press.
  assert.deepEqual(workspaceRequest("voiceSettings",{version:3,fresh:true}),{
    method:"GET",path:"/settings/voice?scope=windows&version=3",headers:{"Cache-Control":"no-cache"},
  });
});

test("Voice settings v4 adds a partial Live object with only its four keys, and only on version 4",()=>{
  const rev="a".repeat(64);
  assert.deepEqual(workspaceRequest("voiceSettings",{version:4}),{method:"GET",path:"/settings/voice?scope=windows&version=4"});
  const live={voice:"marin",startupGreetingEnabled:false,reasoningEffort:null,verbosity:"low"};
  assert.deepEqual(workspaceRequest("saveVoiceSettings",{expectedRevision:rev,live,voiceModel:"live",englishStyle:"natural",version:4}),{
    method:"PATCH",path:"/settings/voice?scope=windows&version=4",body:{expectedRevision:rev,live,voiceModel:"live",englishStyle:"natural"},
  });
  for(const invalid of [null,[],{},{speed:1},{voice:5},{startupGreetingEnabled:"yes"},{reasoningEffort:""},{verbosity:2}]){
    assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,live:invalid,version:4}),/Invalid voice settings/);
  }
  assert.throws(()=>workspaceRequest("saveVoiceSettings",{expectedRevision:rev,live,version:3}),/Invalid voice settings/);
});

test("Only an unavailable Voice model or Live setting 422 from a Voice save is a refusal the page can act on, and it carries the profile the server holds",()=>{
  const current={scope:"windows",revision:"b".repeat(64),voiceModel:"live"};
  assert.deepEqual(voiceSettingsRefusal("saveVoiceSettings",422,{error:"voice_setting_unavailable",setting:"live.verbosity",message:"no",current}),{
    refused:{status:422,message:"voice_setting_unavailable",setting:"live.verbosity",current},
  });
  assert.deepEqual(voiceSettingsRefusal("saveVoiceSettings",422,{error:"voice_setting_unavailable",setting:"live.other"}),{
    refused:{status:422,message:"voice_setting_unavailable"},
  });
  assert.deepEqual(voiceSettingsRefusal("saveVoiceSettings",422,{error:"voice_model_unavailable",model:"live",message:"Live is down",current}),{
    refused:{status:422,message:"voice_model_unavailable",model:"live",current},
  });
  assert.deepEqual(voiceSettingsRefusal("saveVoiceSettings",422,{error:"voice_model_unavailable",model:"other",current:[1]}),{
    refused:{status:422,message:"voice_model_unavailable"},
  });
  for(const [operation,status,said] of [
    ["saveVoiceSettings",422,{error:"invalid_request"}],
    ["saveVoiceSettings",422,undefined],
    ["saveVoiceSettings",409,{error:"voice_model_unavailable"}],
    ["voiceSettings",422,{error:"voice_model_unavailable"}],
    ["saveSettings",422,{error:"voice_model_unavailable"}],
  ])assert.equal(voiceSettingsRefusal(operation,status,said),null);
});

test("Voice settings use dedicated /settings/voice?scope=windows GET and PATCH routes exclusively with 64-hex expectedRevision and partial fields",()=>{
  const rev="a".repeat(64);
  assert.deepEqual(workspaceRequest("voiceSettings",{}),{method:"GET",path:"/settings/voice?scope=windows"});
  assert.deepEqual(workspaceRequest("voiceSettings",{fresh:false}),{method:"GET",path:"/settings/voice?scope=windows"});
  assert.deepEqual(workspaceRequest("voiceSettings",{fresh:true}),{
    method:"GET",path:"/settings/voice?scope=windows",headers:{"Cache-Control":"no-cache"},
  });
  for(const badRead of [{scope:"shared"},{scope:"iphone"},{scope:""},{scope:"windows"},{fresh:"yes"},{extra:1}]){
    assert.throws(()=>workspaceRequest("voiceSettings",badRead),/Invalid voice settings request/);
  }
  const body={expectedRevision:rev,voice:"cedar",speed:1.1,turnDetectionEagerness:"low",noiseReduction:"far_field",interruptResponse:false,startupGreetingEnabled:false};
  assert.deepEqual(workspaceRequest("saveVoiceSettings",body),{method:"PATCH",path:"/settings/voice?scope=windows",body});
  assert.deepEqual(workspaceRequest("saveVoiceSettings",{expectedRevision:rev,voice:"cedar"}),{
    method:"PATCH",path:"/settings/voice?scope=windows",body:{expectedRevision:rev,voice:"cedar"},
  });
  for(const invalid of [
    {},
    {expectedRevision:rev},
    {expectedRevision:"A".repeat(64),voice:"cedar"},
    {expectedRevision:"short",voice:"cedar"},
    {voice:"cedar"},
    {expectedRevision:rev,scope:"shared",voice:"cedar"},
    {expectedRevision:rev,scope:"windows",voice:"cedar"},
    {expectedRevision:rev,extra:true},
    {expectedRevision:rev,voice:" cedar"},
    {expectedRevision:rev,voice:""},
    {expectedRevision:rev,turnDetectionEagerness:"instant"},
    {expectedRevision:rev,noiseReduction:"aggressive"},
    {expectedRevision:rev,startupGreetingEnabled:"yes"},
    {expectedRevision:rev,interruptResponse:1},
    {expectedRevision:rev,speed:0},
    {expectedRevision:rev,speed:-1},
    {expectedRevision:rev,speed:Number.NaN},
    {expectedRevision:rev,speed:"1.0"},
  ]) {
    assert.throws(()=>workspaceRequest("saveVoiceSettings",invalid),/Invalid voice settings/);
  }
});

test("PI conversation selection keeps the requested message and Outreach row together",()=>{
  const select=messageId=>workspaceRequest("discussOutreach",{id:artifactId,messageId});
  assert.equal(select("32").path,"/proactive/messages/32/conversation");
  assert.deepEqual(select("31"),{method:"POST",path:"/proactive/messages/31/conversation",body:{outreachId:artifactId}});
  for(const id of ["31/other","0",31,"9223372036854775808"])assert.throws(()=>select(id));
  assert.throws(()=>workspaceRequest("discussOutreach",{id:"bad",messageId:"31"}));
});
