// Run with node. Two separate Electron processes share one disposable test profile.
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
if(!process.versions.electron){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-offline-"));
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  try {
    for(const stage of ["write","recover"]){
      const run=require("node:child_process").spawnSync(require("electron"),[__filename,dir,stage],{env,stdio:"inherit",timeout:90000});
      if(run.status!==0)throw Error(stage+" failed");
    }
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
}else{
  const {app,BrowserWindow,ipcMain,safeStorage}=require("electron");
  const [dir,stage]=process.argv.slice(-2);
  app.setPath("userData",dir);
  app.disableHardwareAcceleration();
  app.whenReady().then(async()=>{
    const {libraryRecovery}=await import("../electron/library-recovery.mjs");
    const {offlineStore}=await import("../electron/offline-store.mjs");
    const identity=()=>({name:"Fixture",ownerKey:"fixture",token:"test-only"});
    const recovery=libraryRecovery(dir,safeStorage,identity);
    const cache=offlineStore(dir,safeStorage,identity);
    ipcMain.handle("fixture",(_,op,...args)=>{
      if(op==="load")return recovery.load();
      if(op==="store")return recovery.store(...args);
      if(op==="loadLocal")return cache.load("test-only","calendar-edit");
      if(op==="saveLocal")return cache.save("test-only","calendar-edit",args[0].value);
      throw Error(op);
    });
    const window=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,preload:path.join(__dirname,"offline-fixture-preload.cjs")}});
    window.webContents.on("console-message",details=>{if(details.level==="error")console.error(details.message);});
    window.webContents.session.webRequest.onBeforeRequest({urls:["http://127.0.0.1:5178/src/main.tsx*"]},
      (request,done)=>done({cancel:request.resourceType==="script"}));
    await window.loadURL("http://127.0.0.1:5178");
    await window.webContents.executeJavaScript("("+exercise.toString()+")("+JSON.stringify(stage)+")");
    console.log(stage+" stage passed");
    app.exit(0);
  }).catch(e=>{console.error(e);app.exit(1);});
}

async function exercise(stage){
  const pause=()=>new Promise(r=>setTimeout(r,40));
  async function wait(fn){for(let i=0;i<200;i++){if(fn())return;await pause();}throw Error("Timed out "+fn+" "+(library?.error||""));}
  const mainSource=await (await fetch("/src/main.tsx")).text();
  const deps=Array.from(mainSource.matchAll(/from "(\/node_modules\/\.vite\/deps\/[^"]+)"/g),match=>match[1]);
  const dep=name=>deps.find(url=>url.includes("/"+name+".js?"));
  const {default:React}=await import(dep("react"));
  const {default:{createRoot}}=await import(dep("react-dom_client"));
  const {useLibrary}=await import("/src/library/useLibrary.ts");
  const calendarModule=await (await fetch("/src/chat/DesktopCalendar.tsx")).text();
  const providerPath=calendarModule.match(/from "([^"]*\/EventDraft\.tsx[^"]*)"/)?.[1];
  const {EventDraft,useEventDraft}=await import(providerPath||"/src/chat/EventDraft.tsx");
  const {useEventEditor}=await import("/src/chat/DesktopCalendar.tsx");
  const prefs={noteSort:"updated",taskSort:"due",pinnedNotePaths:[],pinnedTaskIds:[],recentVisits:[]};
  const storedNotes=new Map([["Phone.md",{path:"Phone.md",sha:stage==="write"?"before":"after",content:stage==="write"?"# Phone\nOriginal":"# Phone\nPhone edit"}]]);
  const calls={};let uncertainEventId="";let fixtureOnline=stage==="write";
  const setOnline=v=>{fixtureOnline=v;Object.defineProperty(navigator,"onLine",{configurable:true,value:v});window.dispatchEvent(new Event(v?"online":"offline"));};
  setOnline(fixtureOnline);
  window.jarvisWindow={
    onMediaStop:()=>()=>{},onConnectivity:()=>()=>{},onChatEvent:()=>()=>{},onVoiceEvent:()=>()=>{},
    loadLibraryDrafts:()=>fixture.invoke("load"),storeLibraryDrafts:(...args)=>fixture.invoke("store",...args),
    async workspace(op,input){
      if(op==="loadLocal"||op==="saveLocal")return fixture.invoke(op,input);
      if(op==="preferences"||op==="preferenceOperations")return prefs;
      if(op==="noteTree")return {directories:[]};
      if(op==="folderOrder")return {orders:[]};
      if(op==="notes")return {notes:[...storedNotes.keys()].map(path=>({path,title:path.split(".")[0],directory:""})),hasMore:false};
      if(op==="tasks")return {items:[{id:"existing-task",path:"Phone.md",line:4,text:stage==="write"?"Original task":"Phone task edit",
        version:stage==="write"?"before":"after",priority:"normal",scope:"personal",done:false}]};
      if(op==="note")return storedNotes.get(input.path);
      if(op==="settings")return {settings:{}};
      if(!fixtureOnline)throw Error("Attempted offline write");
      calls[op]=(calls[op]||0)+1;
      if(op==="saveEvent"){if(input.etag!=='"old"'||input.subject!=="Edited calendar entry")throw Error("Wrong saved calendar edit");throw Error("Event changed on phone");}
      if(op==="createEvent"&&input.subject==="Unconfirmed event"){
        if(!uncertainEventId){uncertainEventId=input.id;setOnline(false);throw Error("The server could not confirm the change. Refresh before retrying.");}
        if(input.id!==uncertainEventId)throw Error("Retry changed event identity");
        throw Error("Event already exists");
      }
      if(op==="createEvent"){if(input.subject!=="Offline meeting")throw Error("Event title lost");return {};}
      if(op==="saveTask"){if(input.version!=="before")throw Error("Original version lost");throw Error("Task changed on phone");}
      if(op==="createTask")return {id:"saved-task",version:"1",path:"Phone.md",line:1,...input,dueDate:input.due||null};
      if(op==="createNote"){storedNotes.set(input.path,{path:input.path,sha:"new",content:input.content});return {path:input.path,commit:"new"};}
      if(op==="saveNote")return {conflict:{currentSha:"after",content:storedNotes.get("Phone.md").content,error:"Changed on phone"}};
      throw Error(op);
    }
  };
  let library,event,form;const host=document.createElement("div");document.body.append(host);
  function Form(){library=useLibrary("Fixture");event=useEventDraft();form=useEventEditor("Fixture","2026-12-03");return form.editor;}
  const root=createRoot(host);
  root.render(React.createElement(EventDraft,{owner:"Fixture"},React.createElement(Form)));
  await wait(()=>library?.notes.items.some(n=>n.id==="Phone.md"));
  if(stage==="write"){
    await library.notes.open("Phone.md");await wait(()=>library.notes.draft?.id==="Phone.md");
    setOnline(false);library.notes.change({...library.notes.draft,body:"PC edit"});
    await wait(()=>library.notes.draft?.body==="PC edit");library.saveNote();await wait(()=>library.queued===1&&!library.saving);
    library.newNote();await wait(()=>library.notes.draft?.title==="");
    library.notes.change({...library.notes.draft,title:"Offline note",body:"Draft text"});await wait(()=>library.notes.draft?.title==="Offline note");
    library.saveNote();await wait(()=>library.queued===2&&!library.saving);
    library.newTask();await wait(()=>library.tasks.draft);library.tasks.change({...library.tasks.draft,title:"Offline task"});
    await wait(()=>library.tasks.draft.title==="Offline task");library.saveTask();await wait(()=>library.queued===3&&!library.saving);
    library.tasks.open("existing-task");await wait(()=>library.tasks.draft?.id==="existing-task");
    library.tasks.change({...library.tasks.draft,title:"PC task edit"});await wait(()=>library.tasks.draft.title==="PC task edit");
    library.saveTask();await wait(()=>library.queued===4&&!library.saving);
    form.create();await wait(()=>event.draft);event.setDraft({...event.draft,subject:"Offline meeting"});
    await wait(()=>event.draft.subject==="Offline meeting");host.querySelector("form").requestSubmit();
    await wait(()=>event.pending.length===1&&!event.busy);
    form.open({id:"second",etag:'"old"',subject:"Old title",start:"2026-12-03",end:"2026-12-04",allDay:true});
    await wait(()=>event.draft?.id==="second");event.setDraft({...event.draft,subject:"Edited calendar entry"});
    await wait(()=>event.draft.subject==="Edited calendar entry");host.querySelector("form").requestSubmit();
    await wait(()=>event.pending.length===2&&!event.busy);
    await pause();
    if((await fixture.invoke("loadLocal")).pending.length!==2||Object.keys(calls).length)throw Error("Offline queue failed");
  }else{
    await wait(()=>library.queued===4&&event.pending.length===2);setOnline(true);
    await wait(()=>!library.queued&&!library.saving&&calls.createTask&&calls.createNote&&calls.createEvent);
    await new Promise(r=>setTimeout(r,700));
    if(!["createNote","createTask","createEvent","saveEvent","saveNote","saveTask"].every(k=>calls[k]===1))throw Error("Unexpected replay count "+JSON.stringify(calls));
    const taskEdit=library.tasks.edits.get("existing-task");
    if(taskEdit?.draft.title!=="PC task edit"||taskEdit.anchor.version!=="before"||
       !library.tasks.items.some(item=>item.id==="existing-task"&&item.title==="Phone task edit"&&item.version==="after"))
      throw Error("Lost one side of the task conflict");
    if(event.pending.length!==1||event.pending[0].draft.subject!=="Edited calendar entry"||event.pending[0].review!=="Event changed on phone")throw Error("Lost calendar conflict");
    await library.notes.open("Phone.md");await wait(()=>library.noteConflict?.id==="Phone.md");
    if(library.notes.edits.get("Phone.md")?.draft.body!=="PC edit")throw Error("Lost draft");
    if(library.noteConflict?.content!=="# Phone\nPhone edit"||library.notes.edits.get("Phone.md")?.draft.body!=="PC edit")throw Error("Conflict lost");
    if(![...storedNotes.values()].some(n=>n.content.includes("Draft text")))throw Error("Created note lost");
    form.create();await wait(()=>!!event.draft);event.setDraft({...event.draft,subject:"Unconfirmed event"});
    await wait(()=>event.draft?.subject==="Unconfirmed event");host.querySelector("form").requestSubmit();
    await wait(()=>!fixtureOnline&&event.pending.some(item=>item.draft.id===uncertainEventId&&!item.review));
    setOnline(true);
    await wait(()=>event.pending.some(item=>item.draft.id===uncertainEventId&&item.review==="Event already exists"));
    if(calls.createEvent!==3)throw Error("Unexpected ambiguous-write replay count");
  }
  root.unmount();
}
