const {app,safeStorage}=require("electron");
const {join}=require("node:path");
const {mkdtempSync,readFileSync}=require("node:fs");
const {tmpdir}=require("node:os");
const assert=require("node:assert/strict");
const readback=process.env.JARVIS_RECOVERY_READBACK;
const dir=readback||mkdtempSync(join(tmpdir(),"jarvis-recovery-"));
app.setPath("userData",dir);
app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
  const {libraryRecovery}=await import("../electron/library-recovery.mjs");
  let token="sample session";
  const create=()=>libraryRecovery(dir,safeStorage,async()=>({token}));
  const store=create(),initial=await store.load();
  const original={id:"Work/Test.md",folder:"Work",body:"Before",title:"Test",sha:"original"};
  const data={format:1,notes:[{anchor:original,draft:{...original,body:"Unsaved sample note"}}],
    tasks:[{anchor:null,draft:{id:"new",title:"Sample task",noteId:"",due:"",time:"",priority:"Normal"}}]};
  if(readback){
    assert.deepEqual(initial.data,data);
    console.log("Second Electron process recovered both records.");
    app.exit(0);return;
  }
  await store.store(initial.lease,data);
  // A new Chromium profile writes its OS-protected key asynchronously.
  const ready=()=>require("node:fs").existsSync(join(dir,"Local State"));
  for(let i=0;i<150&&!ready();i++)await new Promise(r=>setTimeout(r,200));
  assert(ready(),"New test profile did not persist its key");
  const child=require("node:child_process").spawn(process.execPath,[__filename],{
    env:{...process.env,JARVIS_RECOVERY_READBACK:dir},stdio:"inherit",windowsHide:true,timeout:30000
  });
  assert.equal((await require("node:events").once(child,"exit"))[0],0);
  assert(!readFileSync(join(dir,"library-drafts.dat")).includes(Buffer.from("Unsaved sample note")));
  const reopened=create(),next=await reopened.load();
  assert.deepEqual(next.data,data);
  await assert.rejects(reopened.store(initial.lease,data));
  await assert.rejects(reopened.store(next.lease,{...data,notes:[{anchor:{...original,sha:null},draft:original}]}));
  token="different session";
  await assert.rejects(reopened.store(next.lease,data));
  assert.deepEqual((await reopened.load()).data,initial.data);
  // Another session's load sets the saved drafts aside, so switching back does not bring them back.
  token="sample session";
  const resume=await reopened.load();
  assert.deepEqual(resume.data,initial.data);
  await Promise.all([reopened.store(resume.lease,data),reopened.store(resume.lease,initial.data)]);
  assert.deepEqual((await reopened.load()).data,initial.data);
  await reopened.clear();
  console.log("Encrypted round trip, version, lease, session and discard passed.");
  app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
