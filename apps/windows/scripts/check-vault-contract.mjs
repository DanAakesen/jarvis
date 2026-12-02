import {createServer} from "vite";
import {resolve,join} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
import {workspaceRequest} from "../electron/workspace-request.mjs";

const root=resolve(process.argv[2]??"../backend");
const server=await createServer({configFile:false,envDir:false,root,cacheDir:join(tmpdir(),"jarvis-contract-check"),
  server:{middlewareMode:true,watch:null,hmr:false},optimizeDeps:{noDiscovery:true,include:[]}});
let app;
try{
  const load=p=>server.ssrLoadModule("/src/"+p+".ts");
  const {buildApp}=await load("app");
  const {loadConfig}=await load("config");
  const {createVaultModule}=await load("vault/index");
  const {createMemoryVault,createVaultIndexFake}=await load("pi/conformance/groups/notes-vault.testkit");
  const config={...loadConfig({}),logLevel:"silent"};
  const vault=createMemoryVault();
  vault.seed("Tasks.md","# Personal\n");
  app=buildApp(config,undefined,{
    modules:[createVaultModule({client:vault,indexStore:createVaultIndexFake(),memoryStore:{getSourceMessage:async()=>null}})],
    auth:async()=>({objectId:config.auth.ownerObjectId,tenantId:config.auth.tenantId,displayName:"Fixture"})
  });
  async function request(op,input,expected){
    const r=workspaceRequest(op,input);
    const result=await app.inject({method:r.method??"GET",url:r.path,payload:r.body,headers:{authorization:"Bearer header.owner.signature"}});
    assert(expected?result.statusCode===expected:result.statusCode>=200&&result.statusCode<300,op+" "+result.statusCode+" "+result.payload.slice(0,250));
    return result.payload?result.json():null;
  }
  const path="Sample.md";
  await request("createNote",{path,content:"# Sample\nFirst\n"});
  const a=await request("note",{path});
  await request("saveNote",{path,sha:a.sha,content:"# Updated\nSecond\n"});
  await request("saveNote",{path,sha:a.sha,content:"Stale"},409);
  const b=await request("note",{path});
  assert.match(b.content,/Second/);
  const created=await request("createTask",{text:"Review release",scope:"personal",priority:"normal"});
  function identity(t){return {path:t.path,line:t.line,text:t.text,version:t.version};}
  const edit={...identity(created),newText:"Review notes",scope:"work",priority:"high",due:"2026-12-09",time:"09:30",notes:"Bring checklist"};
  const saved=await request("saveTask",edit);
  assert.equal(saved.id,created.id);
  assert.notEqual(saved.version,created.version);
  for(const [field,v] of Object.entries({priority:edit.priority,scope:edit.scope,dueDate:edit.due,dueTime:edit.time,notes:edit.notes,text:edit.newText,done:false}))assert.equal(saved[field],v);
  await request("saveTask",edit,409);
  const done=await request("completeTask",{...identity(saved),done:true});
  assert(done.done);
  const reopened=await request("completeTask",{...identity(done),done:false});
  assert(!reopened.done);
  await request("deleteTask",identity(reopened));
  await request("deleteNote",{path,sha:b.sha});
  console.log("Windows note and task requests passed against real routes with an in-memory Vault.");
}finally{await app?.close();await server.close();}
