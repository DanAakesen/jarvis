// Ticking a task in a note that has unsaved edits, on the real Notes page and the real widget note, against a fake vault that
// completes tasks the way the backend does (a monthly task adds its next date, a reopen removes only the done date). New notes,
// queued creates and conflict copies are covered too: a repeating task must stay open until the vault knows its line. Real keys
// and clicks then drive a tab-indented list: Shift+Tab, typing, ticking, saving and reopening.
// Needs the dev server: `npm run dev`, then `electron scripts/check-note-tick.cjs`. Nothing leaves this machine.
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-note-tick-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Note tick check timed out');app.exit(1)},120000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1100,height:900,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 wc.on('console-message',(_event,_level,message)=>{if(message.startsWith('note-tick:'))console.log(message)});
 await win.loadURL("http://127.0.0.1:5178/scripts/check-hooks.html");
 await wc.executeJavaScript(String.raw`(async()=>{
   const {React,createRoot}=window.testRenderer;
   const h=React.createElement;
   const {useLibrary}=await import("/src/library/useLibrary.ts");
   const {NoteDetail}=await import("/src/library/NotesDesktop.tsx");
   const {WidgetNotes}=await import("/src/library/WidgetLibrary.tsx");
   const say=message=>console.log("note-tick: "+message);
   const check=(value,message)=>{if(!value)throw Error(message);say("ok - "+message);};
   const wait=async(predicate,message,ms=4000)=>{
     for(let i=0;i<ms/20;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20));}
     throw Error("Timeout: "+(message||predicate));
   };
   const sha=async text=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,"0")).join("");
   // The vault lists tasks only from Personal and Work notes, so the tracked note lives there and the untracked one does not.
   const TRACKED="Personal/Trips/Japan.md", UNTRACKED="Trips/Japan.md";
   let PATH=TRACKED;
   const rent="- [ ] Pay rent 🔁 every month 📅 2026-03-01", flights="- [ ] Book flights 📅 2026-02-01";
   const original=["---","tags: [travel]","---","# Trips","","Plan the trip, see [[Hotel|Møller]].","",
     "| Place | City | Country | Idea |","| --- | --- | --- | --- |",
     "| Elbphilharmonie | Hamburg | Germany | Concert night |","| Louvre | Paris | France | Stay at [[Hotel\\|Møller]] |",
     "",rent,flights,""].join("\n");
   const today="2026-03-15";
   const box=(line,to)=>line.replace(/^(\s*[-*]\s+\[)[ xX](\])/,"$1"+to+"$2");

   // The vault: one note and the tasks read from its lines. A note outside its task folders (tracked false) lists no tasks.
   function makeVault(tracked=true,file=original){
     const v={file,rev:1,completes:[],saves:[],creates:[],taskReads:0,tracked};
     const title=text=>text.replace(/ (🔁|📅|✅|<!--).*$/u,"");
     const record=async(line,text)=>{
       const m=/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(text);
       if(!m)return null;
       const due=/📅 (\d{4}-\d\d-\d\d)/.exec(m[2]);
       return {id:PATH+"#"+line,path:PATH,line,text:title(m[2]),priority:"normal",version:await sha(text),done:m[1]!==" ",dueDate:due?due[1]:undefined};
     };
     v.tasks=async()=>{const rows=[];const lines=v.file.split("\n");for(let i=0;i<lines.length;i++){const row=await record(i+1,lines[i]);if(row)rows.push(row);}return rows;};
     v.complete=async input=>{
       v.completes.push(input);
       const lines=v.file.split("\n");
       const current=lines[input.line-1];
       const known=current===undefined?null:await record(input.line,current);
       if(!known||known.version!==input.version||known.text!==input.text||input.path!==PATH)throw Error("HTTP 409");
       if(known.done===input.done)return {...known};
       let next;
       if(!current.includes("🔁"))lines[input.line-1]=box(current,input.done?"x":" ");
       else if(input.done){
         const open=current.replace(/📅 (\d{4})-(\d\d)-(\d\d)/,(_,y,m,d)=>"📅 "+(m==="12"?+y+1:y)+"-"+String(m==="12"?1:+m+1).padStart(2,"0")+"-"+d);
         lines.splice(input.line-1,1,open,box(current,"x")+" ✅ "+today);next=open;
       }else lines[input.line-1]=box(current," ").replace(/ ✅ \d{4}-\d\d-\d\d/,"");
       v.file=lines.join("\n");v.rev++;
       const at=input.done&&next?input.line+1:input.line;
       const receipt=await record(at,v.file.split("\n")[at-1]);
       return next?{...receipt,nextTask:await record(input.line,next)}:receipt;
     };
     return v;
   }
   const prefs={pinnedNotePaths:[],pinnedTaskIds:[],recentVisits:[],noteSort:"updated",taskSort:"due"};
   function install(v){
     let recovery={format:1,notes:[],tasks:[]};
     window.jarvisWindow={
       loadLibraryDrafts:async()=>({lease:"fixture",data:structuredClone(recovery)}),
       storeLibraryDrafts:async(_,data)=>{recovery=structuredClone(data);},
       onChatEvent:()=>()=>{},onVoiceEvent:()=>()=>{},
       async workspace(op,input){
         switch(op){
           case "notes":return {notes:[{directory:PATH.split("/").slice(0,-1).join("/"),title:"Japan",path:PATH}],hasMore:false};
           case "note":check(input.path===PATH,"the note path is the note's own");return {path:PATH,content:v.file,sha:"v"+v.rev};
           case "saveNote":
             if(input.sha!=="v"+v.rev)return {conflict:{currentSha:"v"+v.rev,content:v.file,error:"This note changed on another device."}};
             if(input.destination)PATH=input.destination;
             v.file=input.content;v.rev++;v.saves.push(input.content);return {path:PATH,commit:"c"+v.rev};
           case "createNote":PATH=input.path;v.file=input.content;v.rev++;v.creates.push(input);return {path:PATH,commit:"c"+v.rev};
           case "noteTree":return {directories:[PATH.split("/").slice(0,-1).join("/")]};
           case "tasks":v.taskReads++;return {items:v.tracked?await v.tasks():[]};
           case "completeTask":return v.complete(input);
           case "folderOrder":return {orders:[]};
           case "preferences":return prefs;
           case "preferenceOperations":return prefs;
           default:throw Error("unexpected "+op);
         }
       }
     };
   }

   // The real components, mounted with the real hook.
   const mount=async(kind,tracked=true,file=original,taskCount=2,path=tracked?TRACKED:UNTRACKED)=>{
     PATH=path;
     const v=makeVault(tracked,file);install(v);
     const host=document.createElement("div");
     host.style.cssText="width:1000px;height:800px;position:relative";
     document.body.append(host);
     let l;
     function Page(){
       l=useLibrary("sample");
       if(kind==="page")return l.notes.draft?h(NoteDetail,{library:l,note:l.notes.draft,existing:!!l.notes.anchor}):null;
       return h(WidgetNotes,{library:l});
     }
     const root=createRoot(host);
     root.render(h(Page));
     await wait(()=>l&&!l.loading&&l.notes.items.length===1&&v.taskReads>0&&l.tasks.items.length===(tracked?taskCount:0),"library loaded");
     await l.notes.open(PATH);
     await wait(()=>l.notes.draft&&host.querySelector(".jv-note-editor"),"note drawn");
     return {v,host,get l(){return l;},unmount:()=>{root.unmount();host.remove();}};
   };
   const pm=ctx=>ctx.host.querySelector(".jv-note-editor");
   const text=ctx=>pm(ctx).textContent;
   const cellOf=(ctx,word)=>[...pm(ctx).querySelectorAll("td,th")].find(c=>c.textContent.trim()===word);
   const taskBox=(ctx,title,done)=>[...pm(ctx).querySelectorAll("li.jv-note-task")].find(li=>li.textContent.includes(title)&&(li.dataset.checked==="true")===done)?.querySelector(".jv-note-task__box");
   // Real typing: the cursor goes to the end of a cell and the browser inserts the text, as a key press would.
   function type(ctx,word,extra){
     const cell=cellOf(ctx,word);check(cell,"the "+word+" cell is drawn");
     pm(ctx).focus();
     const node=[...cell.querySelectorAll("*"),cell].flatMap(el=>[...el.childNodes]).find(n=>n.nodeType===3&&n.textContent.includes(word));
     getSelection().setBaseAndExtent(node,node.textContent.length,node,node.textContent.length);
     document.dispatchEvent(new Event("selectionchange"));
     document.execCommand("insertText",false,extra);
   }
   const key=(ctx,name,mods={})=>{pm(ctx).dispatchEvent(new KeyboardEvent("keydown",{key:name,bubbles:true,cancelable:true,...mods}));};
   const tick=(ctx,title,done)=>{const b=taskBox(ctx,title,done);check(b,"the "+title+" box is drawn");pm(ctx).focus();b.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,cancelable:true,button:0}));};
   const settled=async(ctx,message)=>{await wait(()=>!ctx.l.saving&&!ctx.l.loading,message||"the write ended",6000);await new Promise(r=>setTimeout(r,60));};
   const draft=ctx=>ctx.l.notes.draft.body;
   const lines=s=>s.split("\n");

   for(const kind of ["page","widget"]){
     say("--- "+kind+" ---");
     const ctx=await mount(kind);
     // 1. The writer edits the table: Hamburg is renamed and a row is added below the Louvre row.
     type(ctx,"Hamburg","-Altona");
     await wait(()=>draft(ctx).includes("Hamburg-Altona"),"the edit reaches the draft");
     check(ctx.l.notes.edits.has(PATH),"the note has unsaved edits");
     const before=draft(ctx);
     check(!taskBox(ctx,"Pay rent",true)&&taskBox(ctx,"Pay rent",false),"the monthly task is open");
     if(kind==="page"){
       check(ctx.host.textContent.includes("Tasks in this note")||ctx.host.querySelector('[aria-label="Tasks in this note"]'),"the task list is available while the note has edits");
       check(/2 open tasks/.test(ctx.host.textContent),"the open-task count is available while the note has edits");
     }
     // 2. Tick the monthly task in the text, with the edits unsaved.
     tick(ctx,"Pay rent",false);
     await wait(()=>ctx.v.completes.length===1,"the vault was asked once");
     await settled(ctx);
     check(!ctx.l.error,"no problem is reported ("+ctx.l.error+")");
     check(ctx.v.completes.length===1,"the vault completed the task exactly once");
     check(ctx.v.completes[0].line===13&&ctx.v.completes[0].text==="Pay rent","the vault was asked for the task's own line");
     check(ctx.v.saves.length===0,"no note write happened for the tick");
     const vaultLines=lines(ctx.v.file);
     check(vaultLines.includes("- [ ] Pay rent 🔁 every month 📅 2026-04-01"),"the vault added the next monthly date");
     check(vaultLines.includes("- [x] Pay rent 🔁 every month 📅 2026-03-01 ✅ "+today),"the vault stamped the done date");
     check(ctx.v.file.includes("| Elbphilharmonie | Hamburg |"),"the vault copy has no table edit yet");
     const after=draft(ctx);
     check(ctx.l.notes.edits.has(PATH),"the unsaved table edit is still pending");
     check(after.includes("Hamburg-Altona"),"the edit is still in the note");
     check(after.includes("- [ ] Pay rent 🔁 every month 📅 2026-04-01")&&after.includes("- [x] Pay rent 🔁 every month 📅 2026-03-01 ✅ "+today),"the note shows the vault's next date and done date");
     check(ctx.l.notes.anchor.sha==="v"+ctx.v.rev,"Save will be made against the version the vault now has");
     check(text(ctx).includes("Hamburg-Altona")&&taskBox(ctx,"Pay rent",true)&&taskBox(ctx,"Pay rent",false),"the editor shows the edit and both occurrences without reopening");
     check(pm(ctx).contains(document.activeElement)||document.activeElement===pm(ctx),"the cursor is back in the note after the write");
     if(kind==="page"){
       check(/2 open tasks/.test(ctx.host.textContent),"the open-task count is still available after the tick");
     }
     // 3. Typing continues in the same place and undo only takes back typing, never the vault's tick.
     await new Promise(r=>setTimeout(r,800));
     type(ctx,"Hamburg-Altona","!");
     await wait(()=>draft(ctx).includes("Hamburg-Altona!"),"typing continues after the tick");
     key(ctx,"z",{ctrlKey:true});
     await wait(()=>!draft(ctx).includes("Hamburg-Altona!"),"undo takes back the typing");
     check(draft(ctx).includes("✅ "+today)&&draft(ctx).includes("Hamburg-Altona"),"undo leaves the vault's tick and the earlier edit");
     key(ctx,"z",{ctrlKey:true});
     await wait(()=>draft(ctx).includes("| Hamburg |"),"a second undo takes back the earlier typing");
     check(draft(ctx).includes("- [ ] Pay rent 🔁 every month 📅 2026-04-01")&&draft(ctx).includes("✅ "+today),"undo never takes back the vault's tick");
     key(ctx,"y",{ctrlKey:true});
     await wait(()=>draft(ctx).includes("Hamburg-Altona"),"redo brings the typing back");
     check(draft(ctx).includes("✅ "+today)&&ctx.l.notes.edits.has(PATH),"redo keeps the vault's tick and the pending edit");
     // 4. Save writes the vault's file plus the table edit only, in a table iPhone reads.
     ctx.l.saveNote();
     await wait(()=>ctx.v.saves.length===1,"the note is saved");
     await settled(ctx);
     const saved=ctx.v.saves[0];
     check(ctx.v.completes.length===1,"saving did not complete the task a second time");
     check(lines(saved).filter(x=>x.startsWith("|")).length===4,"the table keeps its four rows");
     check(saved.includes("| Elbphilharmonie | Hamburg-Altona | Germany | Concert night |"),"the edited cell is saved");
     check(saved.includes("| Louvre | Paris | France | Stay at [[Hotel\\|Møller]] |"),"the escaped pipe is kept");
     check(saved.includes("Plan the trip, see [[Hotel|Møller]].")&&saved.startsWith("---\ntags: [travel]\n---\n"),"wikilink and front matter are kept");
     check(saved.includes(flights)&&saved.includes("- [ ] Pay rent 🔁 every month 📅 2026-04-01")&&saved.includes("✅ "+today),"the tasks are as the vault wrote them");
     const expected=lines(vaultLines.join("\n").replace("| Hamburg |","| Hamburg-Altona |")).join("\n");
     check(saved===expected,"the saved file is the vault's file with only the table edit added");
     await wait(()=>!ctx.l.notes.edits.has(PATH),"the note is no longer pending");
     // 5. Reopen: nothing is converted and the saved table is the same one.
     ctx.l.notes.close();await ctx.l.notes.open(PATH);
     await wait(()=>ctx.l.notes.draft&&pm(ctx)&&text(ctx).includes("Hamburg-Altona"),"the note reopens");
     check(!ctx.l.notes.edits.has(PATH),"opening changed nothing");
     check(taskBox(ctx,"Pay rent",true)&&taskBox(ctx,"Pay rent",false),"the reopened note shows both occurrences");
     // 6. Reopen the done occurrence: the vault removes only its done date.
     type(ctx,"Paris","!");
     await wait(()=>draft(ctx).includes("Paris!"),"a second edit is typed");
     tick(ctx,"Pay rent",true);
     await wait(()=>ctx.v.completes.length===2,"the reopen reached the vault");
     await settled(ctx);
     check(!ctx.l.error,"no problem is reported on reopen ("+ctx.l.error+")");
     const reopened=lines(ctx.v.file);
     check(!reopened.some(x=>x.includes("✅")),"the done date is gone");
     check(reopened.includes("- [ ] Pay rent 🔁 every month 📅 2026-04-01")&&reopened.includes("- [ ] Pay rent 🔁 every month 📅 2026-03-01"),"the next occurrence stays and the reopened one is open");
     check(draft(ctx).includes("Paris!")&&!draft(ctx).includes("✅"),"the second edit is kept and no stale done date is left");
     ctx.l.notes.discard();
     ctx.unmount();
   }

   // A table row added above a task moves the task's line in the draft only: the vault must still be asked for its own line.
   say("--- task movement ---");
   {
     const ctx=await mount("page");
     const cell=cellOf(ctx,"Paris");
     pm(ctx).focus();
     const node=[...cell.querySelectorAll("*"),cell].flatMap(el=>[...el.childNodes]).find(n=>n.nodeType===3&&n.textContent.includes("Paris"));
     getSelection().setBaseAndExtent(node,1,node,1);
     document.dispatchEvent(new Event("selectionchange"));
     key(ctx,"ArrowDown",{altKey:true,shiftKey:true});
     await wait(()=>draft(ctx).split("\n").filter(x=>x.startsWith("|")).length===5,"a row is added to the table");
     check(draft(ctx).split("\n").indexOf(flights)===ctx.l.notes.anchor.body.split("\n").indexOf(flights)+1,"the task moved down one line in the draft");
     tick(ctx,"Book flights",false);
     await wait(()=>ctx.v.completes.length===1,"the vault was asked");
     await settled(ctx);
     check(ctx.v.completes[0].line===14&&ctx.v.completes[0].text==="Book flights","the vault was asked for the task's own line, not the moved one");
     check(ctx.v.file.includes("- [x] Book flights 📅 2026-02-01")&&!ctx.v.file.includes("✅ 2026-03-15\n- [x] Book"),"a plain task is only ticked");
     check(draft(ctx).split("\n").filter(x=>x.startsWith("|")).length===5&&draft(ctx).includes("- [x] Book flights"),"the added row and the tick are both in the note");
     check(!ctx.l.error,"no problem is reported ("+ctx.l.error+")");
     ctx.l.saveNote();
     await wait(()=>ctx.v.saves.length===1,"saved");await settled(ctx);
     check(ctx.v.saves[0].includes("- [x] Book flights")&&lines(ctx.v.saves[0]).filter(x=>x.startsWith("|")).length===5,"the saved file has the new row and the tick");
     ctx.unmount();
   }

   // A line the writer edited, a note the vault cannot match, and the list checkbox.
   say("--- refusals and the list ---");
   {
     const ctx=await mount("page");
     const li=taskBox(ctx,"Pay rent",false).closest("li");
     const target=[...li.querySelectorAll("*")].flatMap(el=>[...el.childNodes]).find(n=>n.nodeType===3&&n.textContent.includes("Pay rent"));
     pm(ctx).focus();
     getSelection().setBaseAndExtent(target,"Pay rent".length,target,"Pay rent".length);
     document.dispatchEvent(new Event("selectionchange"));
     document.execCommand("insertText",false," soon");
     await wait(()=>draft(ctx).includes("Pay rent soon 🔁"),"the task line is edited");
     tick(ctx,"soon",false);
     await new Promise(r=>setTimeout(r,200));
     check(ctx.v.completes.length===0,"a repeating line the writer edited is never sent to the vault");
     check(/Save the note|line/.test(ctx.l.error),"the writer is told what to do ("+ctx.l.error+")");
     check(!/Personal and Work/.test(ctx.l.error),"a listed task is never called untracked");
     check(ctx.l.notes.edits.has(PATH)&&draft(ctx).includes("soon"),"the edit is still there");
     ctx.l.notes.discard();
     ctx.unmount();
   }
   {
     const ctx=await mount("page");
     type(ctx,"Hamburg","-Altona");
     await wait(()=>draft(ctx).includes("Hamburg-Altona"),"edit");
     const rows=ctx.host.querySelectorAll('[aria-label="Tasks in this note"] [role="checkbox"]');
     check(rows.length===2,"the list shows both tasks while the note has edits");
     [...rows].find(b=>/Pay rent/.test(b.getAttribute("aria-label"))).click();
     await wait(()=>ctx.v.completes.length===1,"the list checkbox reached the vault");
     await settled(ctx);
     check(!ctx.l.error,"no problem is reported ("+ctx.l.error+")");
     check(draft(ctx).includes("Hamburg-Altona")&&draft(ctx).includes("✅ "+today)&&ctx.l.notes.edits.has(PATH),"the list tick carries into the note and keeps the edit");
     check(ctx.v.completes.length===1&&ctx.v.saves.length===0,"one write only");
     ctx.unmount();
   }
   // The + controls under the pointer add a row and a column; the table saves, reopens and reads back the same, with the task data untouched.
   for(const kind of ["page","widget"]){
     say("--- "+kind+": hover inserts ---");
     const ctx=await mount(kind);
     const table=()=>pm(ctx).querySelector("table");
     const hover=(x,y)=>ctx.host.querySelector(".jv-note-editor-host").dispatchEvent(new PointerEvent("pointermove",{bubbles:true,clientX:x,clientY:y,pointerType:"mouse"}));
     const hotLabel=()=>ctx.host.querySelector(".jv-grid-add.is-hot .jv-grid-add__btn")?.getAttribute("aria-label")||"";
     const tableLines=s=>lines(s).filter(x=>x.startsWith("|"));
     const cellCount=line=>line.replace(/\\\|/g,"").split("|").length-2;
     check(table().rows.length===3&&table().rows[0].cells.length===4,"the table has a header, two rows and four columns");
     // A row goes under the Elbphilharmonie row.
     const box=table().getBoundingClientRect();
     hover(box.left+10,table().rows[1].getBoundingClientRect().bottom);
     await wait(()=>/Insert row after row 1/.test(hotLabel()),"the + for a new row appears under the pointer ("+hotLabel()+")");
     ctx.host.querySelector(".jv-grid-add.is-hot .jv-grid-add__btn").click();
     await wait(()=>table().rows.length===4,"the row is added");
     check(table().rows[1].cells[0].textContent.includes("Elbphilharmonie")&&table().rows[2].cells[0].textContent.trim()===""&&table().rows[3].cells[0].textContent.includes("Louvre"),"the new row sits between the two rows");
     await new Promise(r=>setTimeout(r,800));
     // A column goes before City.
     const head=table().rows[0].cells[1].getBoundingClientRect();
     hover(head.left,head.top+head.height/2);
     await wait(()=>/Insert column before .City./.test(hotLabel()),"the + for a new column appears under the pointer ("+hotLabel()+")");
     ctx.host.querySelector(".jv-grid-add.is-hot .jv-grid-add__btn").click();
     await wait(()=>table().rows[0].cells.length===5,"the column is added");
     await wait(()=>tableLines(draft(ctx)).length===5&&tableLines(draft(ctx)).every(x=>cellCount(x)===5),"the draft has five rows of five columns");
     check(ctx.l.notes.edits.has(PATH),"the inserts are unsaved edits");
     // Undo takes back the column only, redo brings it back.
     key(ctx,"z",{ctrlKey:true});
     await wait(()=>table().rows[0].cells.length===4&&table().rows.length===4,"undo takes back the column and keeps the row");
     key(ctx,"y",{ctrlKey:true});
     await wait(()=>table().rows[0].cells.length===5&&table().rows.length===4,"redo brings the column back");
     // Save writes the table in the pipe form iPhone reads, then reopening reads the same table.
     ctx.l.saveNote();
     await wait(()=>ctx.v.saves.length===1,"the note is saved");await settled(ctx);
     const saved=ctx.v.saves[0], rows=tableLines(saved);
     check(rows.length===5&&rows.every(x=>cellCount(x)===5),"the saved table is rectangular: a header, a delimiter and three rows of five cells");
     check(/^\|(\s*:?-+:?\s*\|){5}$/.test(rows[1]),"the delimiter row has five columns");
     check(saved.includes("| Elbphilharmonie |")&&saved.includes("Hamburg")&&saved.includes("| Louvre |")&&saved.includes("Hotel\\|Møller"),"the cells, the wikilink and its escaped pipe are kept");
     check(saved.includes(rent)&&saved.includes(flights)&&saved.startsWith("---\ntags: [travel]\n---\n"),"the tasks and the front matter are untouched");
     check(ctx.v.completes.length===0,"inserting never reaches the task writer");
     await wait(()=>!ctx.l.notes.edits.has(PATH),"the note is no longer pending");
     ctx.l.notes.close();await ctx.l.notes.open(PATH);
     await wait(()=>ctx.l.notes.draft&&pm(ctx)&&table(),"the note reopens");
     check(table().rows.length===4&&table().rows[0].cells.length===5&&!ctx.l.notes.edits.has(PATH),"the reopened table has the same rows and columns and opening changed nothing");
     check(saved.endsWith(draft(ctx))&&draft(ctx).includes("| Place |  | City |"),"the reopened body is the saved note's body, byte for byte");
     ctx.unmount();
   }

   // A repeating task in a note outside Personal and Work is never listed by the vault: saving cannot fix that, so the message says so and nothing flips.
   for(const kind of ["page","widget"]){
     say("--- "+kind+": a note outside the task folders ---");
     const ctx=await mount(kind,false);
     check(ctx.l.tasks.items.length===0&&ctx.v.taskReads>0,"the vault lists no tasks for this note");
     type(ctx,"Hamburg","-Altona");
     await wait(()=>draft(ctx).includes("Hamburg-Altona"),"the edit reaches the draft");
     const before=draft(ctx);
     tick(ctx,"Pay rent",false);
     await wait(()=>/Personal and Work/.test(ctx.l.error||""),"the writer is told where Jarvis tracks tasks");
     await new Promise(r=>setTimeout(r,200));
     check(ctx.v.completes.length===0&&ctx.v.saves.length===0,"nothing was sent to the vault and nothing was saved");
     check(draft(ctx)===before&&taskBox(ctx,"Pay rent",false)&&!taskBox(ctx,"Pay rent",true),"the repeating task is still open and the note is unchanged");
     check(!/Save the note/.test(ctx.l.error),"the message does not ask for a save that cannot help ("+ctx.l.error+")");
     // A plain task has no next date to keep, so it is an ordinary text edit.
     tick(ctx,"Book flights",false);
     await wait(()=>draft(ctx).includes("- [x] Book flights"),"a plain task is ticked in the text");
     check(ctx.v.completes.length===0&&draft(ctx).includes("Hamburg-Altona")&&draft(ctx).includes("- [ ] Pay rent 🔁"),"only the plain task changed and the edit is kept");
     ctx.l.saveNote();
     await wait(()=>ctx.v.saves.length===1,"saved");await settled(ctx);
     check(ctx.v.saves[0].includes("- [x] Book flights")&&ctx.v.saves[0].includes("- [ ] Pay rent 🔁 every month 📅 2026-03-01")&&ctx.v.saves[0].includes("Hamburg-Altona"),"the saved note has the table edit and the plain tick, and the repeating task is untouched");
     ctx.unmount();
   }

   // A note the vault has never saved has no task line to point at: a repeating task stays open, through Create and after it.
   const submit=ctx=>ctx.host.querySelector('button[type="submit"]').click();
   const open=(ctx,title)=>taskBox(ctx,title,false)&&!taskBox(ctx,title,true);
   const refused=async(ctx,pattern,message)=>{
     const before=draft(ctx);
     tick(ctx,"Pay rent",false);
     await wait(()=>pattern.test(ctx.l.error||""),message);
     await new Promise(r=>setTimeout(r,100));
     check(draft(ctx)===before&&open(ctx,"Pay rent"),"the repeating task stays open: "+message);
     check(ctx.v.completes.length===0&&ctx.v.saves.length===0,"nothing was sent to the vault");
   };
   const createdOpen=async(ctx,path)=>{
     await wait(()=>ctx.v.creates.length===1,"the note is created");await settled(ctx);
     await wait(()=>ctx.l.notes.anchor?.id===path&&!ctx.l.notes.edits.has(path)&&ctx.l.tasks.items.length===2&&taskBox(ctx,"Pay rent",false),"the created note reopens with its tasks");
     check(ctx.v.creates[0].path===path,"the note is created in its folder");
     check(lines(ctx.v.creates[0].content).includes(rent)&&ctx.v.creates[0].content.includes("- [x] Book flights"),"Create wrote the repeating task open and kept the plain tick");
     check(open(ctx,"Pay rent")&&ctx.v.completes.length===0,"the repeating task is still open after Create");
     tick(ctx,"Pay rent",false);
     await wait(()=>ctx.v.completes.length===1,"after Create the tick goes to the vault");await settled(ctx);
     check(ctx.v.file.includes("- [ ] Pay rent 🔁 every month 📅 2026-04-01"),"and the next date is kept");
   };
   for(const kind of ["page","widget"]){
     for(const offline of [false,true]){
       say("--- "+kind+": a new note"+(offline?", queued offline":"")+" ---");
       const ctx=await mount(kind);
       ctx.l.newNote();
       await wait(()=>ctx.l.notes.draft&&!ctx.l.notes.anchor&&pm(ctx),"a new note opens");
       ctx.l.notes.change({...ctx.l.notes.draft,title:"Home rent",body:rent+"\n"+flights});
       await wait(()=>taskBox(ctx,"Pay rent",false),"the new note shows the task");
       await refused(ctx,/Personal and Work/,"a new note at the root is told where Jarvis tracks tasks");
       ctx.l.notes.change({...ctx.l.notes.draft,folder:"Personal"});
       await wait(()=>ctx.l.notes.draft.folder==="Personal","the folder is chosen");
       await refused(ctx,/Save the note first/,"a new note in a task folder asks for a save first");
       tick(ctx,"Book flights",false);
       await wait(()=>draft(ctx).includes("- [x] Book flights"),"a plain task is ticked in the text");
       if(offline){
         Object.defineProperty(navigator,"onLine",{configurable:true,get:()=>false});
         window.dispatchEvent(new Event("offline"));
         try{
           const id=ctx.l.notes.draft.id;
           await new Promise(r=>setTimeout(r,60));
           submit(ctx);
           await wait(()=>ctx.l.notes.edits.get(id)?.queued&&!ctx.l.saving,"the new note is queued");
           await refused(ctx,/Save the note first/,"a queued new note asks for a save first");
           check(ctx.l.notes.edits.get(id)?.queued&&ctx.v.creates.length===0,"the note is still queued and not yet sent");
         }finally{
           delete navigator.onLine;
           window.dispatchEvent(new Event("online"));
         }
       }else submit(ctx);
       await createdOpen(ctx,"Personal/home-rent.md");
       ctx.unmount();
     }

     say("--- "+kind+": a conflict copy ---");
     const ctx=await mount(kind);
     type(ctx,"Hamburg","-Altona");
     await wait(()=>draft(ctx).includes("Hamburg-Altona"),"the edit reaches the draft");
     ctx.v.file=ctx.v.file.replace("Concert night","Matinee");ctx.v.rev++;
     ctx.l.saveNote();
     const keep=()=>[...ctx.host.querySelectorAll("button")].find(b=>b.textContent==="Keep my edits as a new note");
     await wait(()=>keep()&&!ctx.l.saving,"Save meets the conflict");
     keep().click();
     await wait(()=>!ctx.l.notes.anchor&&ctx.l.notes.draft?.title==="Trips (copy)"&&taskBox(ctx,"Pay rent",false),"the edits are now a new note");
     await refused(ctx,/Save the note first/,"a conflict copy asks for a save first");
     check(draft(ctx).includes("Hamburg-Altona"),"the table edit is kept");
     tick(ctx,"Book flights",false);
     await wait(()=>draft(ctx).includes("- [x] Book flights"),"a plain task is ticked in the text");
     submit(ctx);
     await createdOpen(ctx,"Personal/Trips/trips-copy.md");
     check(ctx.v.creates[0].content.includes("Hamburg-Altona"),"the copy has the table edit");
     ctx.unmount();
   }
   // A task changes the saved revision, but the unsaved gym time still determines both the front matter and the move.
   {
     const path="Personal/Health/Gym log/2026-03-15-1000-legs.md";
     const file=["---","type: gym-log","session: legs","date: 2026-03-15","time: 10:00","---","# Gym log: Legs","",
       "- Session: Legs","- Date: 2026-03-15 10:00","",flights,""].join("\n");
     const ctx=await mount("page",true,file,1,path);
     ctx.host.querySelector('button[aria-label="15 hours"]').click();
     await wait(()=>draft(ctx).includes("15:00"),"the session time is edited");
     tick(ctx,"Book flights",false);
     await wait(()=>ctx.v.completes.length===1&&draft(ctx).includes("[x] Book flights"),"the tick reaches the draft");
     await settled(ctx);
     check(ctx.l.notes.draft.parts.head.includes("time: 15:00")&&ctx.l.notes.anchor.parts.head.includes("time: 10:00"),"the tick keeps the edited time separate from the saved time");
     ctx.l.saveNote();
     await wait(()=>ctx.v.saves.length===1,"the session is saved");
     await settled(ctx);
     check(ctx.v.file===file.replaceAll("10:00","15:00").replace("[ ]","[x]")&&PATH===path.replace("1000","1500"),"metadata, body, task and destination agree");
     await wait(()=>ctx.l.notes.anchor?.id===PATH&&taskBox(ctx,"Book flights",true),"the renamed gym log reopens");
     check(ctx.host.querySelector('input[aria-label="Performed, time"]').value==="15:00"&&!ctx.l.notes.edits.has(PATH),"the reopened log has the new time and no unsaved changes");
     ctx.unmount();
   }
   // Older gym logs can have the date only in front matter. Use the actual Save button on each surface.
   for(const kind of ["page","widget"]){
     const path="Personal/Health/Gym log/2026-03-15-1000-legs.md";
     const file=["---","type: gym-log","session: legs","date: 2026-03-15","time: 10:00","---","# Gym log: Legs","",
       "- Session: Legs","",flights,""].join("\n");
     const ctx=await mount(kind,true,file,1,path);
     const save=()=>ctx.host.querySelector('button[type="submit"]');
     const hour=async value=>{
       ctx.host.querySelector('button[aria-label="'+value+' hours"]').click();
       await wait(()=>ctx.l.notes.draft.parts.head.includes("time: "+value+":00"),"the hour changes in front matter");
     };
     await hour("15");
     check(!save().disabled&&draft(ctx)===ctx.l.notes.anchor.body,kind+" enables Save for a metadata-only edit");
     await hour("10");
     check(save().disabled&&!ctx.l.notes.edits.has(path)&&!ctx.host.textContent.includes("Unsaved changes"),kind+" clears the pending draft on revert");
     await hour("15");
     tick(ctx,"Book flights",false);
     await wait(()=>ctx.v.completes.length===1&&draft(ctx).includes("[x] Book flights"),"the task was completed");
     await settled(ctx);
     check(!save().disabled&&ctx.l.notes.edits.has(path)&&draft(ctx)===ctx.l.notes.anchor.body,kind+" keeps Save enabled after the tick");
     submit(ctx);
     await wait(()=>ctx.v.saves.length===1&&ctx.l.notes.anchor?.id===path.replace("1000","1500"),"the renamed log reopens");
     await settled(ctx);
     check(ctx.v.file===file.replace("10:00","15:00").replace("[ ]","[x]")&&save().disabled&&!ctx.l.notes.edits.size,kind+" saves the property and task once and reopens cleanly");
     await hour("16");
     const competing=ctx.v.file.replace("15:00","17:00");
     ctx.v.file=competing;ctx.v.rev++;
     submit(ctx);
     await wait(()=>ctx.l.noteConflict?.content===competing&&!ctx.l.saving,"the competing edit reaches the conflict view");
     check(ctx.v.saves.length===1&&ctx.v.file===competing&&ctx.l.notes.draft.parts.head.includes("time: 16:00")&&ctx.l.notes.edits.has(PATH),kind+" preserves both conflicting times");
     ctx.unmount();
   }
   // Copy and paste go through the editor's own HTML and must write the same Markdown; a table from elsewhere stays one table.
   {
     say("--- copy and paste ---");
     const {NoteEditor}=await import("/src/library/NoteEditor.tsx");
     const editor=async value=>{
       const host=document.createElement("div");document.body.append(host);
       let api;const root=createRoot(host);
       root.render(h(NoteEditor,{value,onChange(){},onOpenNote(){},onProblem(){},onReady:a=>{if(a)api=a;}}));
       await wait(()=>api,"the editor is open");
       return {host,md:()=>api.view.dom.noteMarkdown,unmount:()=>{root.unmount();host.remove();}};
     };
     const clip=(ctx,type,parts={})=>{
       const data=new DataTransfer();
       for(const [kind,value] of Object.entries(parts))data.setData(kind,value);
       pm(ctx).dispatchEvent(new ClipboardEvent(type,{clipboardData:data,bubbles:true,cancelable:true}));
       return data;
     };
     const all=ctx=>{pm(ctx).focus();key(ctx,"a",{ctrlKey:true});};
     const source=["## Trip","",rent,"- [x] Book hotel","","One line","wrapped here","","<details><summary>More</summary>","Hidden","</details>","",
       "\x60\x60\x60js","let a = 1;","\x60\x60\x60","","3. third","4. fourth","","See https://example.com/a and [[Hotel]].","",
       "Photo ![[trip.jpg|300]] and ![view](view.png) and ![dock](trip(1).jpg \"Harbour\")","","- [X] Done","","| Place | City |","| --- | --- |","| Louvre<br>wing | Paris |"].join("\n");
     let ctx=await editor(source);all(ctx);
     const copied=clip(ctx,"copy");ctx.unmount();
     ctx=await editor("");all(ctx);
     clip(ctx,"paste",{"text/html":copied.getData("text/html"),"text/plain":copied.getData("text/plain")});
     check(ctx.md()===source,"a whole note copied and pasted writes the same Markdown: "+JSON.stringify(ctx.md()));
     ctx.unmount();
     ctx=await editor("");all(ctx);
     clip(ctx,"paste",{"text/html":'<span data-raw="irrelevant">visible words</span> <span class="jv-inline-raw" data-kind="html" data-raw="hidden"><b>more</b></span>'});
     const pasted=ctx.md();
     ctx.unmount();
     ctx=await editor(pasted);
     check(pasted==="visible words **more**"&&text(ctx)==="visible words more","external HTML keeps visible text and formatting on reopen: "+JSON.stringify(pasted));
     ctx.unmount();
     const images=["![visible](city.jpg) HIDDEN (extra)","![visible](city.jpg)![HIDDEN](extra)","![visible](city(a).jpg) HIDDEN (extra)","![visible](unclosed(a.jpg)","![visible][HIDDEN](extra)"];
     const forged=images.map(raw=>'<span class="jv-inline-raw" data-kind="image" data-raw="'+raw+'" title="'+raw+'">visible</span>').join(" ");
     ctx=await editor("");all(ctx);
     clip(ctx,"paste",{"text/html":"<p>"+forged+"</p>"});
     const visible=ctx.md();ctx.unmount();
     ctx=await editor(visible);
     check(visible===images.map(()=>"visible").join(" ")&&text(ctx)===visible,"matching attributes cannot hide extra Markdown inside a pasted image: "+JSON.stringify(visible));
     ctx.unmount();
     ctx=await editor("");all(ctx);
     clip(ctx,"paste",{"text/html":'<ul><li data-task="x">Plain</li><li data-task="x"><input type="checkbox">Open</li><li data-task=" "><input type="checkbox" checked>Done</li><li><input type="checkbox" checked hidden>Hidden box</li></ul>'});
     const tasks=ctx.md();ctx.unmount();
     ctx=await editor(tasks);
     check(tasks==="- Plain\n- [ ] Open\n- [x] Done\n- Hidden box"&&pm(ctx).querySelectorAll(".jv-note-task__box").length===2,"only visible checkboxes supply pasted task state: "+JSON.stringify(tasks));
     ctx.unmount();
     ctx=await editor("");all(ctx);
     clip(ctx,"paste",{"text/html":'<p data-pm-slice=\'1 1 ["bullet_list",null,"list_item",{"task":"x"}]\'>Visible</p>'});
     check(ctx.md()==="Visible"&&!pm(ctx).querySelector("li"),"clipboard context cannot turn plain text into a completed task");
     ctx.unmount();
     const end=(ctx,word)=>{
       const node=cellOf(ctx,word).firstChild;
       pm(ctx).focus();getSelection().setBaseAndExtent(node,node.textContent.length,node,node.textContent.length);
       document.dispatchEvent(new Event("selectionchange"));
     };
     ctx=await editor("| Place | City |\n| --- | --- |\n| Louvre | Paris |\n| Prado | Madrid |\n");
     pm(ctx).focus();end(ctx,"Paris");
     clip(ctx,"paste",{"text/plain":"first\nsecond"});
     check(ctx.md()==="| Place | City |\n| --- | --- |\n| Louvre | Parisfirst<br>second |\n| Prado | Madrid |\n","two pasted lines stay in their cell: "+JSON.stringify(ctx.md()));
     ctx.unmount();
     ctx=await editor("");all(ctx);
     clip(ctx,"paste",{"text/plain":"x","text/html":"<table data-pm-slice=\"0 0 []\"><tr><td colspan=\"2\"><p>Plan</p></td></tr><tr><td rowspan=\"2\"><p>Day 1</p></td><td><p>Arrive</p><p>Check in</p></td></tr><tr><td>Dinner</td></tr></table>"});
     check(ctx.md().trim()==="| Plan |  |\n| --- | --- |\n| Day 1 | Arrive<br>Check in |\n|  | Dinner |","a web table with paragraphs and merged cells is one table: "+JSON.stringify(ctx.md()));
     ctx.unmount();
     for(const html of [
       '<table data-pm-slice="1 1 -2 []"><tbody><tr><td>First</td></tr></tbody></table><p>Second</p>',
       'First<table data-pm-slice="1 1 -2 []"><tbody><tr><td>Second</td></tr></tbody></table>',
       '<table data-pm-slice="1 1 -2 []"><tbody><tr><td>First</td></tr></tbody><tbody><tr><td>Second</td></tr></tbody></table>',
       '<table data-pm-slice="0 0 -3 []"><tbody><tr><td>First</td></tr><tr><td>Second</td></tr></tbody></table>',
       '<p>First</p><p data-pm-slice="0 0 -999 []">Second</p>'
     ]){
       ctx=await editor("");all(ctx);
       clip(ctx,"paste",{"text/html":html});
       check(ctx.md().includes("First")&&ctx.md().includes("Second"),"wrapper metadata never drops a sibling: "+JSON.stringify(ctx.md()));
       ctx.unmount();
     }
     for(const kind of ["page","widget"]){
       const c=await mount(kind,true,"# Paste\n\n- [ ] Confirm tickets\n",1);
       const replace=html=>{all(c);clip(c,"paste",{"text/html":html});};
       const saveReopen=async()=>{
         const count=c.v.saves.length,body=draft(c);
         submit(c);
         await wait(()=>c.v.saves.length===count+1,"the pasted note saves");await settled(c);
         c.l.notes.close();await c.l.notes.open(PATH);
         await wait(()=>c.l.notes.anchor&&pm(c)&&draft(c)===body,"the pasted note reopens");
         check(c.v.file==="# Paste\n"+body&&pm(c).noteMarkdown===body&&!c.l.notes.edits.has(PATH),kind+" reopens the saved clipboard content unchanged");
       };
       replace('<ul><li><input type="checkbox" checked style="opacity:calc(0)">Confirm tickets</li></ul>');
       await saveReopen();
       check(draft(c).trim()==="- Confirm tickets"&&!pm(c).querySelector(".jv-note-task__box")&&
         !(await c.v.tasks()).length&&!c.l.tasks.items.length,kind+" keeps Confirm tickets without importing an invisible completion: "+JSON.stringify(draft(c)));
       const effects=["filter:opacity(0)","transform:scale(0)","scale:0","opacity:var(--unknown)","clip-path:inset(100%)","opacity:calc(50% * 0)",
         "display:var(--missing,none)","position:absolute;left:-10000px","font-size:0;width:1em","mask:linear-gradient(transparent,transparent)"];
       replace('<ul>'+effects.map((style,i)=>'<li><input type="checkbox" checked style="'+style+'">Input '+i+'</li>'+
         '<li style="'+style+'"><input type="checkbox" checked>Ancestor '+i+'</li>').join("")+'</ul>');
       await saveReopen();
       check(draft(c).trim()===effects.flatMap((_,i)=>["- Input "+i,"- Ancestor "+i]).join("\n")&&
         !(await c.v.tasks()).length&&!c.l.tasks.items.length,kind+" keeps text when effects may conceal an input or its ancestor: "+JSON.stringify(draft(c)));

       const reopenedTasks=async(done,open)=>{
         const saved=await c.v.tasks(),shown=c.l.tasks.items;
         return taskBox(c,done,true)&&taskBox(c,open,false)&&
           saved.length===2&&saved[0].text===done&&saved[0].done&&saved[1].text===open&&!saved[1].done&&
           shown.length===2&&shown.some(t=>t.title===done&&t.done)&&shown.some(t=>t.title===open&&!t.done);
       };
       for(const [style,done,open] of [
         ["list-style-type:none","Confirm tickets","Renew"],
         ["margin:0","Book seats","Check in"],
         ["font-size:16px","Buy tickets","Print pass"],
         ["line-height:1.5","Plan route","Pack bags"],
         ["list-style:none;padding:0;margin:0 6px;font:16px/1.5 sans-serif;color:navy","Call hotel","Book taxi"]
       ]){
         replace('<ul style="'+style+'"><li><input type="checkbox" checked>'+done+'</li><li><input type="checkbox">'+open+'</li></ul>');
         await saveReopen();
         check(draft(c).trim()==="- [x] "+done+"\n- [ ] "+open&&await reopenedTasks(done,open),
           kind+" keeps both formatted tasks with "+style+": "+JSON.stringify(draft(c)));
       }
       replace('<ul style="padding-left:12px;line-height:1.5;list-style-type:none">'+
         '<li style="display:list-item;margin:0"><input type="checkbox" checked style="width:13px;height:calc(10px + 3px);margin-right:4px">Paid</li>'+
         '<li style="font-size:16px"><input type="checkbox" style="inline-size:1em;block-size:1em;vertical-align:middle">Pack</li>'+
         '<li><input type="checkbox" checked style="width:0;height:13px">No width</li>'+
         '<li><input type="checkbox" checked style="height:calc(13px - 13px)">No height</li>'+
         '<li><input type="checkbox" checked style="max-inline-size:0">Capped</li>'+
         '<li style="height:0;overflow:hidden"><input type="checkbox" checked>Clipped</li></ul>');
       await saveReopen();
       check(draft(c).trim()==="- [x] Paid\n- [ ] Pack\n- No width\n- No height\n- Capped\n- Clipped"&&await reopenedTasks("Paid","Pack"),
         kind+" distinguishes positive sizing from zero or clipped boxes: "+JSON.stringify(draft(c)));

       for(const [html,expected] of [
         ['<tr data-pm-slice="0 0 -1 []"><td>One</td><td>Two</td></tr><p>After</p>',"| One | Two |\n| --- | --- |\n\nAfter"],
         ['<td>Left</td><td>Right</td>Tail',"| Left | Right |\n| --- | --- |\n\nTail"],
         ['Before<th data-pm-slice="0 0 -3 []">City</th> <th>Day</th>After',"Before\n\n| City | Day |\n| --- | --- |\n\nAfter"],
         ['<p>First</p><tr><td>A</td></tr>\n<tr><td>B</td></tr><p>Middle</p><tr><td>C</td></tr><p>Last</p>',
           "First\n\n| A |\n| --- |\n| B |\n\nMiddle\n\n| C |\n| --- |\n\nLast"],
         ['<td>Here</td>Between<td>There</td><p>End</p>',"| Here |\n| --- |\n\nBetween\n\n| There |\n| --- |\n\nEnd"],
         ['<table data-pm-slice="1 1 -2 []"><tr><td>Trip</td></tr></table>Next<td>City</td><td>Day</td><tr><td>Oslo</td><td>Tue</td></tr><p>Finish</p>',
           "| Trip |\n| --- |\n\nNext\n\n| City | Day |\n| --- | --- |\n| Oslo | Tue |\n\nFinish"]
       ]){
         replace(html);
         await saveReopen();
         check(draft(c).trim()===expected&&pm(c).querySelectorAll("table").length===lines(expected).filter(line=>line.startsWith("| ---")).length,
           kind+" keeps bare table fragments and surrounding content in order: "+JSON.stringify(draft(c)));
       }
       replace('<td>One</td></tr><tr><td>Two</td>Tail');
       await saveReopen();
       check(draft(c).trim()==="| One |\n| --- |\n| Two |\n\nTail"&&pm(c).querySelectorAll("tr").length===2,
         kind+" keeps trailing text after a partial row: "+JSON.stringify(draft(c)));
       replace('<td>A</td><td>B</td></tr><tr data-pm-slice="0 0 -1 []"><td>C</td><td>D</td><p>End</p><p>Next</p>');
       await saveReopen();
       check(draft(c).trim()==="| A | B |\n| --- | --- |\n| C | D |\n\nEnd\n\nNext"&&pm(c).querySelectorAll("tr").length===2,
         kind+" keeps paragraphs after a partial row with metadata: "+JSON.stringify(draft(c)));
       replace('<p data-pm-slice="0 0 -1 []">First paragraph</p><p>Second paragraph</p>');
       await saveReopen();
       check(draft(c).trim()==="First paragraph\n\nSecond paragraph",kind+" keeps both paragraphs despite a forged wrapper count: "+JSON.stringify(draft(c)));

       const checked='<input type="checkbox" checked>';
       replace('<ul><li><input type="checkbox" checked style="opacity:0">Transparent</li>'+
         '<li><p style="content-visibility:hidden">'+checked+'Hidden paragraph</p></li>'+
         '<li style="opacity:0%">'+checked+'Hidden item</li>'+
         '<li style="visibility:hidden">'+checked+'Invisible item</li>'+
         '<li><input type="checkbox" checked style="content-visibility:hidden">Hidden input</li>'+
         '<li><p style="opacity:50%">'+checked+'Visible</p></li><li><input type="checkbox">Open</li></ul>'+
         '<div style="content-visibility:hidden"><ul><li>'+checked+'Hidden wrapper</li></ul></div>'+
         '<table><tr><th>City</th><th>Country</th></tr><tr><td>Oslo</td><td>Norway</td></tr><tr><td>Berlin</td><td>Germany</td></tr></table>');
       await saveReopen();
       check(pm(c).querySelectorAll(".jv-note-task__box").length===2&&taskBox(c,"Visible",true)&&taskBox(c,"Open",false)&&
         (await c.v.tasks()).map(t=>t.text+":"+t.done).join(",")==="Visible:true,Open:false",kind+" accepts only visible checkbox states: "+JSON.stringify(draft(c)));
       check(["Transparent","Hidden paragraph","Hidden item","Invisible item","Hidden input","Hidden wrapper"].every(label=>lines(draft(c)).includes("- "+label)),kind+" keeps the list text without hidden checkbox states");
       all(c);
       const originalBody=draft(c),copy=clip(c,"copy").getData("text/html");
       replace(copy);
       check(draft(c)===originalBody&&taskBox(c,"Visible",true)&&taskBox(c,"Open",false),kind+" copies the table and both task states unchanged");
       // Shift-click selects a real range of cells. ProseMirror wraps the copied row in table and tbody.
       end(c,"Oslo");
       const cell=cellOf(c,"Norway"),rect=cell.getBoundingClientRect();
       cell.dispatchEvent(new MouseEvent("mousedown",{button:0,shiftKey:true,clientX:rect.left+6,clientY:rect.top+6,bubbles:true,cancelable:true}));
       cell.dispatchEvent(new MouseEvent("mouseup",{button:0,bubbles:true}));
       const copiedRow=clip(c,"copy").getData("text/html");
       check(copiedRow.includes(" -2 []")&&copiedRow.includes("Oslo")&&copiedRow.includes("Norway"),kind+" copies both selected cells");
       end(c,"Berlin");
       clip(c,"paste",{"text/html":copiedRow});
       await saveReopen();
       check([...pm(c).querySelectorAll("td")].map(td=>td.textContent).join(",")==="Oslo,Norway,Oslo,Norway"&&taskBox(c,"Visible",true)&&taskBox(c,"Open",false),kind+" pastes the selected cells and keeps both checkboxes");
       c.unmount();
     }
   }
   // What the real keys and clicks below drive: a list as Obsidian writes it, indented with tabs.
   const nested=["---","tags: [travel]","---","# Trips","","- [ ] Book trip","\t- [ ] Book flights 📅 2026-02-01","\t\t- Window seat","- [ ] Call bank","",
     "Home","","- House","\t- [ ] Water plants","","1. First","2. Second",""].join("\n");
   const ownText=(ctx,word)=>[...pm(ctx).querySelectorAll("li p")].find(p=>p.textContent.includes(word));
   window.noteKeys={
     file:nested,
     async open(kind){this.ctx=await mount(kind,true,nested,4);},
     place(word){
       const node=[...ownText(this.ctx,word).childNodes].find(n=>n.nodeType===3&&n.textContent.includes(word));
       pm(this.ctx).focus();
       const at=node.textContent.indexOf(word);
       getSelection().setBaseAndExtent(node,at,node,at);
       document.dispatchEvent(new Event("selectionchange"));
     },
     box(word){
       const box=ownText(this.ctx,word).closest("li").querySelector(".jv-note-task__box");
       box.scrollIntoView({block:"center"});
       const r=box.getBoundingClientRect();
       return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};
     },
     state(){
       const {v,l}=this.ctx, el=document.activeElement;
       return {draft:draft(this.ctx),body:l.notes.anchor.body,pending:l.notes.edits.has(PATH),error:l.error||"",saving:!!(l.saving||l.loading),
         file:v.file,completes:v.completes,saves:v.saves,inEditor:pm(this.ctx).contains(el),focus:el.tagName+" "+(el.getAttribute("aria-label")||el.textContent||"").slice(0,30)};
     },
     save(){this.ctx.l.saveNote();},
     async reopen(){const c=this.ctx;c.l.notes.close();await c.l.notes.open(PATH);await wait(()=>c.l.notes.draft&&pm(c)&&ownText(c,"Water plants"),"the note reopens");},
     close(){this.ctx.unmount();}
   };
   return "done";
 })()`);

 const call=(name,...args)=>wc.executeJavaScript(`window.noteKeys.${name}(...${JSON.stringify(args)})`);
 const pause=ms=>new Promise(r=>setTimeout(r,ms));
 const state=async()=>{for(let i=0;i<200;i++){const s=await call('state');if(!s.saving)return s;await pause(20);}throw Error('The write did not end');};
 const press=async(keyCode,modifiers=[])=>{for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode,modifiers});await pause(100);};
 const click=async point=>{for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...point,button:'left',clickCount:1});await pause(150);};
 wc.focus();
 for(const kind of ["page","widget"]){
   console.log("note-tick: --- "+kind+": real keys on a tab-indented list ---");
   const check=(value,message)=>{assert(value,message);console.log("note-tick: ok - "+message);};
   await call('open',kind);
   const file=await wc.executeJavaScript('window.noteKeys.file');
   const body=(await state()).body;
   for(const word of ["Call bank","House","Second"]){
     await call('place',word);await press('Tab',['shift']);
     const s=await state();
     check(!s.inEditor&&s.draft===body,"Shift+Tab on the top-level item "+word+" moves the focus ("+s.focus+") and changes nothing");
   }
   await call('place',"Water plants");await press('Tab',['shift']);
   let s=await state();
   check(s.inEditor&&s.draft===body.replace("\t- [ ] Water plants","- [ ] Water plants"),"Shift+Tab outdents a nested task and stays in the note");
   await press('Tab');
   check((await state()).draft===body,"Tab nests it again, tab indent and all");
   await call('place',"Window seat");await wc.insertText("Aisle or ");await pause(100);
   check((await state()).draft===body.replace("Window seat","Aisle or Window seat"),"typing in a grandchild changes its line only");
   let vault=file;
   for(const [i,[word,line]] of [["Book trip","- [ ] Book trip"],["Book flights","\t- [ ] Book flights"],["Water plants","\t- [ ] Water plants"]].entries()){
     await click(await call('box',word));
     for(let n=0;n<100&&(await call('state')).completes.length<i+1;n++)await pause(20);
     await pause(100);s=await state();
     vault=vault.replace(line,line.replace("[ ]","[x]"));
     check(s.completes.length===i+1&&s.completes[i].text===word&&!s.error,"a click ticks "+word+" through the vault ("+s.error+")");
     check(s.file===vault&&s.saves.length===0,"only the box of "+word+" changes in the vault");
     check(s.draft===s.body.replace("Window seat","Aisle or Window seat"),"the unsaved edit stays after ticking "+word);
   }
   await call('place',"Book trip");await wc.insertText("Big ");await pause(100);
   await call('save');
   for(let n=0;n<100&&(await call('state')).saves.length<1;n++)await pause(20);
   await pause(200);s=await state();
   const expected=vault.replace("Window seat","Aisle or Window seat").replace("Book trip","Big Book trip");
   check(s.saves.length===1&&s.saves[0]===expected,"Save writes the two edited lines and leaves every other line as it was");
   await call('reopen');s=await state();
   check(!s.pending&&s.draft===s.body&&expected.endsWith(s.draft)&&s.file===expected,"the reopened note is the saved one and opening changes nothing");
   await call('close');
 }
 console.log('Note tick check passed.');
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
