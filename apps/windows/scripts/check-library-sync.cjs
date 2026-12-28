const {app,BrowserWindow}=require('electron');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},45000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 await win.loadURL("http://127.0.0.1:5178/scripts/check-hooks.html");
 await wc.executeJavaScript(`(async()=>{
   const {React,createRoot}=window.testRenderer;
   const {useLibrary}=await import("/src/library/useLibrary.ts");
   const check=(value,message)=>{if(!value)throw Error(message);};
   const wait=async predicate=>{
     for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20));}
     throw Error("Timeout: "+predicate);
   };
   const prefs={pinnedNotePaths:[],pinnedTaskIds:[],recentVisits:[],noteSort:"updated",taskSort:"due"};
   let l,releasePage,releaseNote,mode="wrong",version="a",body="# Test\\nBefore",visits=[];
   const task={id:"T",path:"A.md",line:4,text:"Plan",priority:"normal",version:"1",done:false};
   let stale,scan,cached,broken=false,reads=0,refuse=false,account="sample";
   const creates=[],phone=[],held={};
   // Holds the next request of this kind until the returned function is called.
   const hold=name=>{let release;held[name]=new Promise(resolve=>release=resolve);return release;};
   let recovery={format:1,notes:[],tasks:[]};
   window.jarvisWindow={
     loadLibraryDrafts:async()=>({lease:"fixture",data:structuredClone(recovery)}),
     storeLibraryDrafts:async(_,data)=>{recovery=structuredClone(data);},
     onChatEvent:()=>()=>{},onVoiceEvent:()=>()=>{},
     async workspace(op,input){
       switch(op){
         case "notes":
           if(input.offset&&!releasePage)await new Promise(resolve=>releasePage=resolve);
           return {notes:[{directory:"",title:"Test",path:input.offset?"B.md":"A.md"}],hasMore:!input.offset};
         case "note":
           if(input.path==="B.md")await new Promise(resolve=>releaseNote=resolve);
           return {path:input.path,content:body,sha:version};
         case "saveNote":
           check(input.sha===version,"stale write");
           if(mode==="wrong")return {path:"B.md",commit:"bad"};
           version="b";body=input.content;
           return {path:input.path,commit:"verified"};
         case "noteTree":return {directories:[]};
         case "tasks":{
           reads++;
           if(broken)throw Error("Jarvis returned HTTP 503.");
           // Unreachable: Windows answers from its offline copy unless a fresh answer is asked for.
           if(cached){if(input.fresh)throw Error("Jarvis could not reach the server.");return {items:structuredClone(cached)};}
           if(scan)return {items:structuredClone(await scan)};
           // The list is the one the server had when asked, however late the answer arrives.
           const items=structuredClone([stale??task,...phone]),gate=held.tasks;held.tasks=null;
           await gate;return {items};
         }
         case "saveTask":{
           check(input.version===task.version,"stale task version");
           if(mode==="wrong")return {...task,id:"other"};
           Object.assign(task,{text:input.newText,scope:input.scope,version:String(Number(task.version)+1)});
           return {...task};
         }
         case "completeTask":
           if(mode!=="complete"||input.version!==task.version||input.path!==task.path||input.line!==task.line)throw Error("HTTP 409");
           stale={...task};
           Object.assign(task,{done:input.done,version:String(Number(task.version)+1)});
           return {...task};
         case "createTask":{
           creates.push(input);
           if(refuse)throw Error("Jarvis returned HTTP 503.");
           return {id:"added-"+creates.length,path:"A.md",line:10+creates.length,version:"added-"+creates.length,done:false,
             text:input.text,scope:input.scope,priority:input.priority,dueDate:input.due??null};
         }
         case "folderOrder":return {orders:[]};
         case "preferenceOperations":visits.push(input.operations[0].path);return prefs;
         case "preferences":{
           if(held.earlier){const then=structuredClone(prefs),gate=held.earlier;held.earlier=null;await gate;return then;}
           const gate=held.preferences;held.preferences=null;await gate;return structuredClone(prefs);
         }
         default:throw Error(op);
       }
     }
   };
   function Test(){l=useLibrary(account);return null;}
   const root=createRoot(document.createElement("div"));
   root.render(React.createElement(Test));
   await wait(()=>releasePage&&l.notes.items.length===1);
   check(l.loading,"first page arrived too late");
   releasePage();await wait(()=>!l.loading&&l.notes.items.length===2);
   const slow=l.notes.open("B.md");
   await l.notes.open("A.md");await wait(()=>l.notes.draft?.id==="A.md");
   l.notes.change({...l.notes.draft,body:"After"});
   releaseNote();await slow;await wait(()=>l.notes.draft.body==="After");
   check(!visits.includes("B.md"),"stale visit");
   l.saveNote();await wait(()=>l.error.includes("verified"));
   check(l.notes.edits.has("A.md"),"wrong receipt cleared draft");
   l.notes.setQuery("Test");
   mode="ok";l.saveNote();await wait(()=>l.notes.anchor?.sha==="b"&&!l.saving);
   check(!l.notes.edits.size&&l.notes.draft.body==="After","save mismatch");
   check(l.notes.query==="Test","note save cleared search");
   const late=l.notes.open("B.md");l.notes.close();releaseNote();await late;
   await wait(()=>!l.notes.draft);
   const rev=l.revision;l.toggleTask("T");
   await wait(()=>l.revision>rev&&!l.loading);
   check(l.error.includes("another device"),"refresh erased conflict");
   await l.notes.open("A.md");await wait(()=>l.notes.anchor?.sha==="b");
   l.notes.change({...l.notes.draft,body:"Local note"});
   l.tasks.open("T");await wait(()=>l.tasks.draft?.id==="T");
   l.tasks.change({...l.tasks.draft,title:"Local task"});
   await wait(()=>recovery.notes.length&&recovery.tasks.length);
   root.unmount();l=null;
   const next=createRoot(document.createElement("div"));
   next.render(React.createElement(Test));
   await wait(()=>l?.notes.edits.size&&l?.tasks.edits.size);
   await l.notes.open("A.md");l.tasks.open("T");
   await wait(()=>l.notes.draft?.body==="Local note"&&l.tasks.draft?.title==="Local task");
   check(l.notes.anchor.sha==="b"&&l.tasks.anchor.version==="1","lost original versions");
   l.notes.discard();l.tasks.discard();
   await wait(()=>!recovery.notes.length&&!recovery.tasks.length);
   l.tasks.open("T");await wait(()=>l.tasks.draft?.id==="T");
   l.tasks.setQuery("Plan");
   l.tasks.change({...l.tasks.draft,title:"Plan again"});
   await wait(()=>l.tasks.draft.title==="Plan again");
   mode="wrong";l.saveTask();await wait(()=>l.error.includes("verified")&&!l.saving);
   check(l.tasks.edits.has("T"),"incorrect task receipt discarded edit");
   mode="ok";l.saveTask();await wait(()=>l.tasks.anchor?.version==="2"&&!l.saving);
   check(l.tasks.draft.title==="Plan again"&&l.tasks.query==="Plan"&&!l.tasks.edits.size,"task save left editor");
   Object.defineProperty(navigator,"onLine",{configurable:true,value:false});
   window.dispatchEvent(new Event("offline"));
   l.tasks.change({...l.tasks.draft,title:"Offline task"});
   await wait(()=>l.tasks.draft.title==="Offline task");
   l.saveTask();await wait(()=>recovery.tasks[0]?.queued&&!l.saving);
   check(task.version==="2","Sent offline update");
   next.unmount();
   const resumed=createRoot(document.createElement("div"));
   resumed.render(React.createElement(Test));
   await new Promise(r=>setTimeout(r,200));
   await wait(()=>l.queued===1);
   delete navigator.onLine;window.dispatchEvent(new Event("online"));
   await wait(()=>task.version==="3"&&!l.saving&&!l.queued);
   check(task.text==="Offline task","Lost queued edit");
   // Simulate the cached list lagging behind a successful write, then an independent change.
   mode="complete";
   for(const done of [true,false,true]){
     l.tasks.open("T");await wait(()=>l.tasks.draft?.id==="T");
     const before=reads;
     l.toggleTask("T");await wait(()=>reads>before&&!l.saving&&!l.loading);
     check(!l.tasks.draft&&l.tasks.rows[0].done===done&&l.tasks.rows[0].version===task.version,"stale refresh reversed a task action");
   }
   // Reopening elsewhere restores the exact line and version from before completion.
   Object.assign(task,stale);
   stale=undefined;
   const beforeReopen=reads;
   l.refresh();await wait(()=>reads>beforeReopen&&!l.loading);
   check(!l.tasks.rows[0].done&&l.tasks.rows[0].version===task.version,"external reopen with the original version was masked");
   Object.assign(task,{done:true,version:"7"});
   l.refresh();await wait(()=>l.tasks.rows[0].version==="7");
   check(l.tasks.rows[0].done,"newer task update was masked");
   // A task is sent without a date unless one was chosen, through every way of adding one, and a retry stays the same.
   const written=()=>creates.map(input=>input.text+":"+(input.due??"none"));
   const add=async(title,date)=>{const count=creates.length;l.suggestTask(title,date,"Personal");await wait(()=>l.tasks.draft?.title===title);l.tasks.create();await wait(()=>creates.length>count&&!l.saving);};
   await add("No day",null);await add("Unscheduled suggestion","");await add("Chosen day","2027-01-04");
   refuse=true;await add("Kept for retry",null);
   await wait(()=>l.error);
   check(l.tasks.draft?.title==="Kept for retry"&&!l.tasks.draft.due,"failed add lost its draft");
   refuse=false;l.saveTask();await wait(()=>!l.tasks.edits.size&&!l.saving);
   l.homeTaskEntry.openFrom("header");l.homeTaskEntry.setValue("From Home");
   l.homeTaskEntry.submit({widgetScope:"Work",libraryScope:"All"});await wait(()=>creates.length===6);
   check(written().join()==="No day:none,Unscheduled suggestion:none,Chosen day:2027-01-04,Kept for retry:none,Kept for retry:none,From Home:none","create dates: "+written());
   check(creates.every(input=>!("time" in input))&&creates[5].scope==="work","create payload: "+JSON.stringify(creates));
   await wait(()=>l.addedTasks[0]==="A.md#added-6");
   resumed.unmount();

   // A task made and pinned on the iPhone while this PC is loading, with either answer arriving first.
   const phoneTask=(id,text,version)=>({id,path:"A.md",line:8+phone.length+1,text,priority:"normal",version,done:false});
   const row=title=>l.tasks.rows.find(item=>item.title===title);
   const pause=()=>new Promise(r=>setTimeout(r,250));
   const sync=async()=>{window.dispatchEvent(new Event("focus"));await pause();};
   let phoneRoot,asked;
   for(const first of ["preferences","tasks"]){
     phoneRoot?.unmount();
     Object.assign(task,{done:false,version:"20"});stale=undefined;phone.length=0;prefs.pinnedTaskIds=[];
     const releaseTasks=hold("tasks"),releasePrefs=hold("preferences");asked=reads;
     phoneRoot=createRoot(document.createElement("div"));
     phoneRoot.render(React.createElement(Test));
     await wait(()=>reads>asked);
     phone.push(phoneTask("P","From iPhone","p1"));
     prefs.pinnedTaskIds=["A.md#p1"];
     if(first==="tasks"){releaseTasks();await wait(()=>l.tasks.rows.length===1);releasePrefs();}
     else{releasePrefs();await wait(()=>l.prefs.pinnedTaskIds.length===1);releaseTasks();}
     await wait(()=>row("From iPhone"));
     check(l.taskPinned(row("From iPhone"))&&reads===asked+2,first+" first: reads "+(reads-asked));
   }
   // The server shares one vault scan: one already running when the iPhone saved answers every read sent while it runs.
   let finishScan;
   const runScan=()=>{const older=structuredClone([task,...phone]);scan=new Promise(resolve=>finishScan=()=>{scan=undefined;resolve(older);});};
   runScan();
   phone.push(phoneTask("Q","Second from iPhone","q1"));prefs.pinnedTaskIds=["A.md#q1","A.md#p1"];
   // The pin arrives, then focus and preference syncs overlap the read that is still held.
   asked=reads;await sync();await sync();await sync();
   finishScan();await pause();await sync();
   await wait(()=>row("Second from iPhone"));
   check(l.taskPinned(row("Second from iPhone"))&&reads===asked+2,"overlapping syncs: "+(reads-asked));
   // A completion elsewhere while a read is held is checked after that read, not beside it.
   phone.push(phoneTask("U","Third from iPhone","u1"));runScan();
   prefs.pinnedTaskIds=["A.md#u1","A.md#q1","A.md#p1"];
   asked=reads;await sync();
   Object.assign(phone[1],{done:true,version:"q2"});prefs.pinnedTaskIds=["A.md#u1","A.md#p1"];await sync();
   finishScan();await wait(()=>row("Second from iPhone")?.done);
   await sync();await sync();
   check(row("Third from iPhone")&&reads===asked+2,"completion beside a held read: "+(reads-asked));
   // The follow-up fails (HTTP 503) after an older scan answered first: a later preference sync recovers it.
   runScan();
   phone.push(phoneTask("V","Made before an outage","v1"));prefs.pinnedTaskIds=["A.md#v1",...prefs.pinnedTaskIds];
   asked=reads;await sync();broken=true;finishScan();await pause();
   check(reads===asked+2&&!row("Made before an outage"),"failed follow-up: "+(reads-asked));
   broken=false;await sync();await wait(()=>row("Made before an outage"));
   await sync();
   check(l.taskPinned(row("Made before an outage"))&&reads===asked+3,"recovery: "+(reads-asked));
   // A completion elsewhere whose read fails is not forgotten.
   Object.assign(phone[3],{done:true,version:"v2"});prefs.pinnedTaskIds=prefs.pinnedTaskIds.filter(id=>id!=="A.md#v1");
   broken=true;asked=reads;await sync();
   check(reads===asked+1&&!row("Made before an outage").done,"failed completion read: "+(reads-asked));
   broken=false;await sync();await wait(()=>row("Made before an outage").done);
   await sync();check(reads===asked+2,"completion recovery: "+(reads-asked));
   // An unreachable server is answered from the offline copy, which must not pass for the re-read.
   cached=structuredClone([task,...phone]);
   phone.push(phoneTask("W","Made during an outage","w1"));prefs.pinnedTaskIds=["A.md#w1",...prefs.pinnedTaskIds];
   asked=reads;for(let i=0;i<3;i++)await sync();
   const during=reads-asked;
   cached=undefined;await sync();await wait(()=>row("Made during an outage"));
   await sync();
   check(l.taskPinned(row("Made during an outage"))&&during===3&&reads===asked+4,"unreachable server: "+during+" then "+(reads-asked));
   // A failed re-read is not repeated at once: the next preference sync tries once more, then stops.
   broken=true;prefs.pinnedTaskIds=["A.md#never",...prefs.pinnedTaskIds];
   asked=reads;await sync();await pause();
   check(reads===asked+1&&l.tasksError,"failed re-read: "+(reads-asked));
   broken=false;for(let i=0;i<3;i++)await sync();
   check(reads===asked+3&&!l.tasksError,"two answered reads after a failure: "+(reads-asked));
   // A pin without a listed task (deleted, completed or beyond the list) is read for twice, never again.
   prefs.pinnedTaskIds=["A.md#gone",...prefs.pinnedTaskIds];
   asked=reads;for(let i=0;i<4;i++)await sync();
   check(reads===asked+2,"orphan pin kept reading: "+(reads-asked));
   // Completed on the iPhone: its pin goes and one read shows it done.
   Object.assign(phone[0],{done:true,version:"p2"});prefs.pinnedTaskIds=["A.md#gone","A.md#u1"];
   asked=reads;await sync();await sync();
   check(row("From iPhone").done&&reads===asked+1,"completion elsewhere: "+(reads-asked));
   // A list asked for before a completion here must not reopen the task when it answers late.
   const releaseLate=hold("tasks");
   phone.push(phoneTask("R","Fourth from iPhone","r1"));prefs.pinnedTaskIds=["A.md#r1","A.md#u1"];
   asked=reads;await sync();check(reads===asked+1,"late read not started");
   const releaseFull=hold("tasks");
   l.toggleTask("T");await wait(()=>!l.saving&&row(task.text)?.done);
   releaseLate();await pause();
   check(row(task.text).done,"a late list reopened a completed task");
   releaseFull();await wait(()=>!l.loading);stale=undefined;
   check(row(task.text).done&&row("Fourth from iPhone"),"the list after completion");
   // An older preference answer must not undo a newer selection.
   const releaseEarlier=hold("earlier");
   await sync();
   prefs.pinnedTaskIds=["A.md#u1"];await sync();
   releaseEarlier();await pause();
   check(l.prefs.pinnedTaskIds.join()==="A.md#u1","older pins returned: "+l.prefs.pinnedTaskIds);
   // Another account never receives a list the one before asked for.
   const releaseOld=hold("tasks");
   phone.push(phoneTask("S","Old account only","s1"));prefs.pinnedTaskIds=["A.md#s1","A.md#u1"];
   await sync();
   const releaseNew=hold("tasks");phone.length=0;prefs.pinnedTaskIds=[];account="other";asked=reads;
   phoneRoot.render(React.createElement(Test));await wait(()=>reads>asked);
   releaseOld();await pause();
   check(!row("Old account only"),"another account received the list");
   releaseNew();await wait(()=>!l.loading);
   phoneRoot.unmount();
 })()`);
 console.log('Progressive index, out-of-order opens, close, receipt validation and conflict retention passed.');
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
