const {app,BrowserWindow}=require('electron');
const {setTimeout:delay}=require('node:timers/promises');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},100000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 // Use a fresh renderer build when testing changes without creating an installer.
 const bundle=process.argv.includes("--dist") ? join(__dirname,"../dist") :
   join(__dirname,`../release/Jarvis-win32-${require('./windows-arch.cjs')()}/resources/app.asar/dist`);
 await win.loadFile(join(bundle,"index.html"));
 async function run(fn,arg){
   try{return await wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');}
   catch(error){throw new Error('Renderer check failed in '+fn,{cause:error});}
 }
 async function click(label){
   for(let i=0;i<80;i++){
     if(await run(name=>{const b=[...document.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')===name||x.textContent.trim()===name);if(!b)return false;b.click();return true;},label))return;
     await delay(50);
   }
   throw Error('Missing button '+label);
 }

 await click("Open Chat");await delay(550);await click("Notes");
 await click("Folder: Work");await click("Folder: Work/Projects");await delay(160);
 await run(()=>document.querySelector('.jv-wlib [aria-label="Open note: Release review"]').click());
 await delay(300);
 assert(await run(()=>!!document.querySelector('.jv-wlib .body-field textarea:not([readonly])')));
 await click("Chat");await click("Expand to full app");await delay(750);
 await click("Home");await delay(600);

 assert(await run(()=>!document.querySelector('.nav-back') &&
    !!document.querySelector('.window-titlebar [aria-label="Return to widget"]') &&
    !document.querySelector('.full-heading-actions > span')));
 // Home draws its own header, six widgets and the floating composer. Use only the isolated sample data.
 assert(await run(()=>!window.jarvisWindow));
 for(let i=0;i<100&&!await run(()=>!!document.querySelector('.jv-widgets'));i++)await delay(50);
 assert(await run(()=>!document.querySelector('.full-chat-heading')&&!!document.querySelector('.full-chat-main > .full-heading-actions')));
 assert.equal(await run(()=>document.querySelectorAll('.jv-widgets [data-widget]').length),6);
 assert(await run(()=>{const el=s=>document.querySelector(s).getBoundingClientRect(),page=el('.jv-home-page'),dock=el('.jv-dock');return dock.bottom<=page.bottom&&dock.top>el('.jv-pagehead').bottom&&Math.abs((dock.left+dock.right)/2-(page.left+page.right)/2)<2}));
 const calendarView=name=>run(text=>[...document.querySelectorAll('[data-widget=calendar] .jv-seg button')].find(b=>b.textContent===text).click(),name);
 await calendarView('Week');await delay(150);
 assert(await run(()=>document.querySelectorAll('[data-widget=calendar] .jv-week__day').length===7));
 await calendarView('Month');await delay(150);
 assert(await run(()=>!!document.querySelector('[data-widget=calendar] .jv-month .is-today')));
 await calendarView('Agenda');await delay(150);
 if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'home.png',(await wc.capturePage()).toPNG());
 // Edit mode changes nothing until Save layout; Cancel restores the saved layout.
 await click('Edit Home');await delay(150);
 assert.equal(await run(()=>document.querySelectorAll('[data-widget=tasks] .jv-widget__size').length),4);
 await click('Remove Notes from Home');await delay(150);
 assert.equal(await run(()=>document.querySelectorAll('.jv-widgets [data-widget]').length),5);
 await click('Cancel');await delay(150);
 assert.equal(await run(()=>document.querySelectorAll('.jv-widgets [data-widget]').length),6);
 await click('Edit Home');await delay(150);
 await click('2 columns');await click('Save layout');await delay(150);
 assert(await run(()=>JSON.parse(localStorage.getItem('jarvis.windows.home.v1')).grid===2&&document.querySelector('[data-widget=tasks]').style.getPropertyValue('--w')==='12'));
 await click('Edit Home');await click('Reset');await click('Save layout');await delay(150);
 // Capture only the test copy event, keeping the Windows clipboard untouched.
 const copyList=label=>run(name=>{
   const original=document.execCommand;
   let text;
   document.execCommand=command=>{
     if(command!=="copy")throw Error("Unexpected clipboard command");
     const clipboardData=new DataTransfer();
     const handled=!document.dispatchEvent(new ClipboardEvent("copy",{clipboardData,cancelable:true}));
     text=clipboardData.getData("text/plain");
     return handled;
   };
   try{document.querySelector('[aria-label="Copy '+name+'"]').click();}finally{document.execCommand=original;}
   return text;
 },label);
 const openIssues=await copyList("open Factory issues");
 assert.match(openIssues,/#37 Restore keyboard focus · Labels: bug, desktop/);
 assert.match(openIssues,/#45 Refine the navigation rail/);
 assert.doesNotMatch(openIssues,/#29 /);
 // Typing anywhere on Home starts a message in the composer.
 await run(()=>document.activeElement?.blur());
 wc.sendInputEvent({type:'keyDown',keyCode:'h'});wc.sendInputEvent({type:'char',keyCode:'h'});wc.sendInputEvent({type:'keyUp',keyCode:'h'});await delay(150);
 assert(await run(()=>document.activeElement?.id==='home-message'));
 await run(()=>{const field=document.querySelector('#home-message');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'');field.dispatchEvent(new Event('input',{bubbles:true}));});
 console.log("Home widgets, calendar views, layout editing and type-anywhere passed.");
 // The same layout commands work across dashboards without leaking a draft to another page.
 for(const [page,panel] of [["Proactive","Inbox"],["Factory","Shipped"],["Health","Day"],["Usage","Models"]]){
   await click(page);await click("Edit "+page);
   const name="Remove "+panel+" from "+page;
   await click(name);
   await click("Add panel");
   await run(name=>[...document.querySelectorAll(".jv-menu-row")].find(b=>b.textContent===name).click(),panel);
   await click(name);await click("Cancel");
   assert(await run(title=>[...document.querySelectorAll("[data-layout-panel]")].some(el=>el.dataset.layoutPanel===title),panel),page+" restores the removed panel");
 }
 await click("Factory");await click("Releases");await click("Edit Factory");
 await click("Remove Commits from Factory");await click("Floor");await click("Releases");
 assert(await run(()=>!document.querySelector('[data-layout-panel="Commits"]')));
 await click("Cancel");
 assert(await run(()=>!!document.querySelector('[data-layout-panel="Commits"]')));
 await click("Floor");
 await click("Usage");await click("Edit Usage");
 const trend=()=>run(()=>{const el=document.querySelector('[data-layout-panel="Trend"]');return ["--w","--rows"].map(k=>Number(el.style.getPropertyValue(k)));});
 const [w,h]=await trend();
 for(const key of ["ArrowLeft","ArrowDown"]){
   await run(key=>document.querySelector('[data-layout-panel="Trend"] [data-corner="se"]').dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true})),key);
 }
 assert.deepEqual(await trend(),[w-1,h+1]);
 // A single step with the mouse matches an arrow-key step, including the gap.
 const corner=await run(()=>{
   const el=document.querySelector('[data-layout-panel="Trend"] [data-corner="se"]');
   el.scrollIntoView({block:"center",behavior:"instant"});
   const r=el.getBoundingClientRect(),grid=el.closest(".jv-layout-grid"),gap=parseFloat(getComputedStyle(grid).columnGap);
   return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),dx:Math.round((grid.clientWidth+gap)/24),dy:Math.round((72+gap)/2)};
 });
 const {x,y,dx,dy}=corner;
 wc.sendInputEvent({type:'mouseDown',x,y,button:'left',clickCount:1});
 wc.sendInputEvent({type:'mouseMove',x:x-dx,y:y-dy,button:'left',modifiers:['leftButtonDown']});
 wc.sendInputEvent({type:'mouseUp',x:x-dx,y:y-dy,button:'left',clickCount:1});
 await delay(150);
 assert.deepEqual(await trend(),[w-2,h]);
 await click("Save layout");await click("Home");await click("Usage");await delay(400);
 assert.deepEqual(await trend(),[w-2,h]);
 await click("Edit Usage");await click("Reset");await click("Save layout");
 assert(await run(()=>!document.querySelector(".jv-usage-grid.is-custom")));
 console.log("Dashboard remove, restore, cancel, resize, save, reopen and reset passed.");
 await click('Home');await delay(550);
 const max=()=>run(()=>document.querySelector('.full-chat-app').classList.contains('is-maximized'));
 async function toggle(count){
   const before=await max();
   const coords=await run(()=>{const r=document.querySelector('.window-titlebar').getBoundingClientRect();return {x:Math.round(r.x+r.width*.65),y:Math.round(r.y+20)}});
   for(let i=1;i<=count;i++)for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...coords,button:'left',clickCount:i});
   await delay(550);
   assert.equal(await max(),count===2?!before:before);
 }
 await toggle(1); await toggle(2);
 await click('New note');await delay(500);
 assert(await run(()=>document.querySelector('.search-panel[data-origin="Home"] textarea')&&!!document.querySelector('.jv-home')));
 await click('Cancel');await delay(200);
 assert(await run(()=>!document.querySelector('.search-panel')));
 await click('Search');await delay(900);
 await run(()=>{
   const el=document.querySelector('.jv-graph__bar input');
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'release');
   el.dispatchEvent(new Event('input',{bubbles:true}));
 });
 await delay(1300);
 // The graph stays in place. The matches are listed on the left and the best one is previewed on the right.
 assert(await run(()=>document.querySelector('.jv-graph__canvas')?.getAttribute('aria-label').includes('nodes match')));
 assert.equal(await run(()=>document.querySelector('.jv-graph__results .jv-res.is-selected b')?.textContent),'Release review');
 assert.equal(await run(()=>document.querySelector('.jv-graph__chosen h1')?.textContent),'Release review');
 for(const [row,kind] of [['Release review','Note'],['Review release notes','Task']]){
   await run(name=>[...document.querySelectorAll('.jv-graph__results .jv-res')].find(b=>b.querySelector('b').textContent===name).click(),row);
   await delay(250);
   assert.equal(await run(()=>document.querySelector('.jv-graph__chosen h3').textContent),kind);
   // "Edit here" opens the record beside the page, with the same editors as Notes and Tasks.
   await click('Edit here');await delay(450);
   assert(await run(()=>document.querySelector('.search-panel')?.parentElement?.classList.contains('desktop-columns')));
   const typeTitle=value=>{
     const el=document.querySelector('.search-detail .record-name');
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);
     el.dispatchEvent(new Event('input',{bubbles:true}));
   };
   assert.equal(await run(()=>document.querySelector('.search-detail .record-name').value),row);
   await run(typeTitle,row+' updated');await delay(150);
   await click('Close '+kind.toLowerCase());await delay(250);
   await click('Edit here');await delay(350);
   assert.equal(await run(()=>document.querySelector('.search-detail .record-name').value),row+' updated');
   await run(typeTitle,row);await delay(150);
   if(kind==='Task'){
     await click('Open source note');await delay(250);
     assert(await run(()=>document.querySelector('.search-detail .record-name').value==='Release review'));
     await click('Back to task');await delay(220);
     assert(await run(()=>document.querySelector('.search-detail').innerText.includes('Priority')));
   }
   await click('Close '+kind.toLowerCase());await delay(300);
   assert(await run(()=>document.querySelector('.jv-graph__bar input').value==='release'));
 }
 await click('Chat');await delay(600);
 await run(()=>{
   const feed=document.querySelector('.jv-chatscroll'), thread=feed.querySelector('.jv-thread');
   for(let i=0;i<20;i++){
    const item=document.createElement('p'); item.dataset.message="sample-"+i; item.style.cssText='margin:20px 4px';
    item.innerText=i%2?'The updated plan is ready for review. You have two tasks due today.':'Would you like to open the release notes or look at your calendar first?';
    thread.appendChild(item);
   }
   feed.scrollTop=feed.scrollHeight;
 });
 await delay(300);
 // The thread scrolls behind the floating composer, and its last line stays clear of it at the end.
 const result=await run(()=>{
 const form=document.querySelector('.jv-chat .jv-dock'), feed=document.querySelector('.jv-chatscroll');
 const rect=e=>e.getBoundingClientRect();
 return {below:rect(feed).bottom>rect(form).bottom,clear:rect(feed.querySelector('.jv-thread').lastElementChild).bottom<=rect(form).top,frost:getComputedStyle(form).backdropFilter,
   centre:Math.abs((rect(form).left+rect(form).right)/2-(rect(feed).left+rect(feed).right)/2)};
 });
 console.log(result);assert(result.below&&result.clear&&result.frost.includes('blur')&&result.centre<=1);
 // Let earlier lines rewrap while reading. Compare the first visible message, not the scroll percentage.
 const reading=()=>run(()=>{
   const feed=document.querySelector(".jv-chatscroll"),top=feed.getBoundingClientRect().top;
   const first=[...feed.querySelectorAll("[data-message]")].find(el=>el.getBoundingClientRect().bottom>top);
   return [first.dataset.message,Math.round(first.getBoundingClientRect().top-top)];
 });
 await run(()=>{const el=document.querySelector(".jv-chatscroll");el.scrollTop=(el.scrollHeight-el.clientHeight)/2;});
 await delay(240);
 const [message,offset]=await reading();
 for(const action of ["Show side panel","Close side panel"]){
   await click(action);await delay(500);
   const [id,top]=await reading();
   assert(id===message&&Math.abs(top-offset)<=2,"Keep the reading position on "+action);
 }
 for(const name of ['Notes','Tasks','Calendar','Factory','Health','Usage','Service status','Settings','Appearance']){
   await click(name);await delay(420);
   const result=await run(()=>{
     // Every page draws its own header inside its .jv-page frame; the shell draws none, and the content starts below it.
     const page=document.querySelector('.desktop-page-content .jv-page'),header=page?.querySelector(':scope>.jv-pagehead'),next=header?.nextElementSibling;
     if(!header)return null;
     return {shell:!!document.querySelector('.full-chat-heading'),title:!!header.querySelector('h1')?.textContent.trim(),clear:!next||next.getBoundingClientRect().top>=header.getBoundingClientRect().bottom-1};
   });
   assert(result&&!result.shell&&result.title&&result.clear,name+' '+JSON.stringify(result));
   if(name==="Health"){
     await click("Log lift");await delay(350);
     await click("Front squat");
     assert(await run(()=>{
       const f=document.querySelector(".health-capture");
       const select=f.querySelector("select");
       select.value="sample-workout";select.dispatchEvent(new Event("change",{bubbles:true}));
       return f.elements.weight.value==="50"&&f.elements.reps.value==="8"&&f.elements.sets.value==="3";
     }));
     await delay(220);
     assert(await run(()=>Date.now()-new Date(document.querySelector(".health-capture [name=time]").value)>23*3600000));
     if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'lift.png',(await wc.capturePage()).toPNG());
     await click("Save lift");await delay(360);
     assert(await run(()=>document.querySelector(".health-receipt")?.textContent.includes("Lift logged")));
     console.log("Repeat, workout link and lift receipt passed.");
     await click("Sleep");await delay(420);
     await run(()=>{
       document.querySelector('.chart-goals').closest("details").open=true;
       const field=document.querySelector('[aria-label="Sleep goal"]');
       field.focus();
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'8,5');
       field.dispatchEvent(new Event("input",{bubbles:true}));
     });
     await delay(130);await run(()=>document.querySelector('[aria-label="Sleep goal"]').dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));await delay(450);
     assert.equal(await run(()=>localStorage.getItem("jarvis.chart-goal.Sleep")),"8.5");
     // The goal is drawn as the target line of the sleep charts.
     assert(await run(()=>!!document.querySelector('.jv-health-page [data-goal="8.5"]')));
     if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'sleep.png',(await wc.capturePage()).toPNG());
   }
   if(name==="Settings"){
     wc.debugger.attach();
     await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
     await click("Chart goals");await delay(240);
     assert.equal(await run(()=>document.querySelector('[aria-label="Sleep goal"]').value),"8.5");
     await run(()=>{
       const field=document.querySelector('[aria-label="Sleep goal"]');
       field.focus();
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'8,25');
       field.dispatchEvent(new Event("input",{bubbles:true}));
     });
     await delay(150);
     await run(()=>document.querySelector('[aria-label="Sleep goal"]').blur());
     assert.equal(await run(()=>localStorage.getItem("jarvis.chart-goal.Sleep")),"8.25");
     wc.debugger.detach();
     console.log("Inline chart goal shared by Health and Settings passed.");
   }
   if(name==="Calendar"){
     await click("Next period");await delay(260);
     const date=await run(()=>document.querySelector('.calendar-day[aria-pressed=true]').ariaLabel);
     await click("New task on selected date");await delay(380);
     const day=await run(()=>document.querySelector('.search-detail input[type=date]').value);
     assert.equal(await run(day=>new Date(day+'T12:00:00').toLocaleDateString(undefined,{dateStyle:"full"}),day),date);
     await run(()=>{
       const el=document.querySelector('.search-detail .record-name');
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'Prepare the review');
       el.dispatchEvent(new Event('input',{bubbles:true}));
     });
     await delay(140);await click("Save");await delay(260);
     if(await run(()=>!!document.querySelector('.search-panel')))await click("Close task");
     await delay(200);
     await run(()=>[...document.querySelectorAll('.calendar-agenda button')].find(b=>b.innerText.includes('Prepare the review')).click());
     await delay(400);
     assert(await run(()=>document.querySelector('.search-panel[data-origin="Calendar"] .record-name').value==='Prepare the review'));
     if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'calendar.png',(await wc.capturePage()).toPNG());
     await click("Close task");await delay(200);
     assert.equal(await run(()=>document.querySelector('.calendar-day[aria-pressed=true]').ariaLabel),date);
     console.log("Home capture, Calendar creation, inline task and selected date passed.");
   }
   if(name==="Notes"){
     for(const path of ["Work","Work/Projects","Personal","Personal/Home"]){
       const label="Folder: "+path;
       if(!await run(s=>document.querySelector('[aria-label="'+s+'"]')?.ariaExpanded==="true",label))await click(label);
     }
     assert(await run(()=>!!document.querySelector('[aria-label="Folder: Work/Projects"]')&&!!document.querySelector('[aria-label="Folder: Personal/Home"]')));
     const note=title=>run(t=>document.querySelector('.jv-lib-notes [aria-label="Open note: '+t+'"]').click(),title);
     await click('Folder: Work/Projects');await delay(200);
     await note('Release review');await delay(320);
     await run(()=>document.querySelector('.jv-notes-page [aria-label="Note view"] button').click());await delay(200);
     assert(await run(()=>!!document.querySelector('.jv-notes-page .body-field textarea')));
     if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'tree.png',(await wc.capturePage()).toPNG());
     await click('Collapse Work');await delay(200);
     assert(await run(()=>!document.querySelector('[aria-label="Folder: Work/Projects"]')&&
       document.querySelector('.jv-notes-page .record-name').value==='Release review'));
     await run(()=>{
       const folder=document.querySelector('[aria-label="Folder: Work"]');
       folder.focus();
       folder.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));
     });await delay(240);
     for(const [key,label] of [["ArrowRight","Folder: Work/Projects"],["ArrowLeft","Folder: Work/Projects"],["ArrowLeft","Folder: Work"]]){
       await run(key=>document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true})),key);
       await delay(80);
       assert.equal(await run(()=>document.activeElement.getAttribute("aria-label")),label);
     }
     await click("Folder: Work/Projects");await delay(200);
     assert(await run(()=>!!document.querySelector('.jv-lib-notes [aria-label="Open note: Release review"]')));
     const original=await run(()=>document.querySelector(".jv-notes-page .body-field textarea").value);
     const edit=async value=>run(text=>{
       const field=document.querySelector(".jv-notes-page .body-field textarea");
       Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,text);
       field.dispatchEvent(new Event("input",{bubbles:true}));
     },value);
     await edit(original+" Test edit.");
     await click("Select Vault root");await delay(200);
     for(const title of ["Moving checklist","Release review"]){
       await note(title);
       await delay(200);
       assert.equal(await run(()=>document.querySelector(".jv-notes-page .record-name").value),title);
     }
     assert.equal(await run(()=>document.querySelector(".jv-notes-page .body-field textarea").value),original+" Test edit.");
     await edit(original);
     await click("Open root note: Desk setup");await delay(200);
     const draft="Writing\n".repeat(90)+"[[Release review]]";
     await edit(draft);
     assert(await run(()=>document.querySelector('[aria-label="Focus on note"]').checkVisibility()));
     await click("Focus on note");await delay(300);
     const position=await run(()=>{
       const field=document.querySelector(".jv-note-sheet textarea"), sheet=document.querySelector(".jv-lib-sheet");
       field.focus();field.setSelectionRange(90,95);sheet.scrollTop=180;
       return [sheet.scrollTop,field.scrollHeight-field.clientHeight];
     });
     assert(position[0]>0 && position[1]<=1,"The entire note should scroll as one document");
     await click("Links");await delay(120);
     await run(()=>document.querySelector(".jv-note-links button").click());await delay(220);
     assert.equal(await run(()=>document.querySelector(".jv-notes-page .record-name").value),"Release review");
     await click("Back to Desk setup");await delay(250);
     assert.deepEqual(await run(()=>{
       const field=document.querySelector(".jv-note-sheet textarea");
       return [field.value,field.selectionStart,field.selectionEnd,document.querySelector(".jv-lib-sheet").scrollTop];
     }),[draft,90,95,position[0]]);
     await click("Show folders and notes");
     console.log('Nested folders, root notes, linked drafts and reading position passed.');
   }
 }
 await click('Factory');await delay(500);
 assert(await run(()=>!!document.querySelector('.jv-factory-page .jv-floor__row')));
 await click('Board');await delay(400);
 assert(await run(()=>document.querySelector('.jv-kb__col').dataset.stage==='backlog'));
 const column=await copyList("In progress issues");
 assert.match(column,/#37 Restore keyboard focus/);
 assert.match(column,/#51 Remember the side panel width · Labels: feature/);
 assert.equal(column.split("\n").length,2);
 await run(()=>[...document.querySelectorAll(".jv-factory-page button")].find(b=>b.textContent==="Tasks").click());
 await click("Running");await delay(180);
 assert(await run(()=>document.querySelectorAll('.jv-tasktable tbody tr').length===2&&!!document.querySelector('.jv-tasktable [data-col=Labels]')));
 const tasks=await copyList("all matching Factory tasks");
 assert.equal(tasks.split("\n").length,2);
 assert.match(tasks,/Labels: bug, desktop/);
 assert.doesNotMatch(tasks,/Polish the calendar transition/);
 await click("All states");await click("Board");
 console.log("Factory copies scoped to open issues, one column and filtered tasks with GitHub labels passed.");
 await click('Activity');await delay(420);
 if(process.env.JARVIS_ACTIVITY_PREVIEW){
   const rect=await run(()=>{const {x,y,width,height}=document.querySelector('dialog.attention-sheet').getBoundingClientRect();return {x:Math.floor(x),y:Math.floor(y),width:Math.ceil(width),height:Math.ceil(height)};});
   require('node:fs').writeFileSync(process.env.JARVIS_ACTIVITY_PREVIEW,(await wc.capturePage(rect)).toPNG());
 }
 await click('Open Factory task Polish the calendar transition');await delay(600);
 assert(await run(()=>!!document.querySelector('[data-factory-task="32"]')&&!document.querySelector('dialog[open]')));
 await click('Home');await delay(450);await click('Activity');await delay(360);
 await click('Open Factory task Restore keyboard focus');await delay(730);
 assert(await run(()=>!!document.querySelector('[data-factory-task="31"]')));
 console.log('Activity opened both linked and running tasks.');
 await click('Usage');await delay(450);
 assert(await run(()=>document.querySelector('.jv-usage-page [aria-label=Period] [aria-pressed=true]').textContent==='This month'));
 await click('Last month');await delay(450);
 assert(await run(()=>{
   const d=new Date();
   return document.querySelectorAll('.jv-usage-bars button').length===new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),0)).getUTCDate();
 }));
 if(process.env.JARVIS_USAGE_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_USAGE_PREVIEW,(await wc.capturePage()).toPNG());
 await run(()=>document.querySelector('.jv-usage-page .is-activity button[aria-label^="Open Factory task"]').click());await delay(700);
 assert(await run(()=>!!document.querySelector('[data-factory-task="31"]')));
 console.log('Monthly Usage and linked task passed.');
 console.log('Home overlap, single click preserves the window, double click toggles it, graph motion, Backlog passed.');
 // Page choices survive both kinds of navigation. The shared draft only gets context on request.
 await click("Usage");await click("Model");await delay(400);
 const savedTop=await run(()=>{const body=document.querySelector(".jv-usage-body");body.scrollTop=370;return body.scrollTop;});
 assert(savedTop>0);
 await click("Health");await click("Training");await click("90 days");await delay(260);
 await click("Back");await delay(550);
 assert(await run(top=>{
   const selected=[...document.querySelectorAll(".jv-usage-page [aria-pressed=true]")].map(b=>b.textContent);
   return selected.includes("Last month")&&selected.includes("Model")&&Math.abs(document.querySelector(".jv-usage-body").scrollTop-top)<1;
 },savedTop),"Restore Usage period, grouping and scroll");
 await click("Forward");await delay(450);await click("Open Chat beside page");await delay(450);
 const draft=()=>run(()=>document.querySelector(".jv-chat .jv-dock textarea").value);
 const original=await draft();
 await click("Add to draft");await delay(120);
 const context=await draft();
 assert.match(context,/Health · Training · 90 days/);
 await click("Close Chat beside page");await delay(180);
 assert(await run(()=>!!document.querySelector("[data-destination=health]")&&!document.querySelector(".jv-page-chat")));
 await click("Open Chat beside page");await click("Expand Chat");await delay(380);
 assert.equal(await draft(),context);
 await run(text=>{
   const field=document.querySelector(".jv-chat .jv-dock textarea");
   Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,text);
   field.dispatchEvent(new Event("input",{bubbles:true}));
 },original);
 console.log("Back, Forward, scroll, opt-in context and one Chat draft passed.");
 await click("Show side panel");await click("New browser tab");await delay(400);
 async function enterAddress(value){
   assert(await run(text=>{
     const field=document.querySelector('[aria-label="Website address"]');
     if(!field||field!==document.activeElement)return false;
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,text);
     field.dispatchEvent(new Event("input",{bubbles:true}));return true;
   },value),"New tab focused its own address field");
 }
 await enterAddress("example.invalid/first");
 await click("New browser tab");await delay(260);
 await enterAddress("example.invalid/second");
 await click("New tab");await click("Split panel");await delay(380);
 const arrangement=()=>run(()=>document.querySelector(".context-tiles").dataset.layout);
 assert.equal(await arrangement(),"stack");
 await click("Arrange side by side");await delay(550);
 assert.equal(await arrangement(),"columns");
 assert.deepEqual(await run(()=>[...document.querySelectorAll('[aria-label="Website address"]')].map(e=>e.value)),["example.invalid/first","example.invalid/second"]);
 const tabWidth=()=>run(()=>document.querySelector('.jv-ctx__head [role=tab]').getBoundingClientRect().width);
 const wide=await tabWidth();
 for(let i=0;i<10;i++)await click("New browser tab");
 await delay(240);
 assert((await tabWidth())<wide,"Tabs shrink as the strip fills");
 assert(await run(()=>{
   const tabs=document.querySelector('[aria-label="Panel tabs"]');
   const active=tabs.querySelector('[aria-selected=true]');
   if(tabs.children.length!==12||active.getBoundingClientRect().right>tabs.getBoundingClientRect().right+1)return false;
   active.dispatchEvent(new KeyboardEvent("keydown",{key:"Home",bubbles:true}));
   return document.activeElement===tabs.querySelector("[role=tab]");
 }),"The selected tab stays visible and the first tab is keyboard accessible");
 await click("Close side panel");await delay(420);
 assert(await run(()=>!document.querySelector("#chat-side-panel")));
 await click("Tasks");await delay(420);
 // Calendar or Home may leave a task selected. Start from the queue.
 if(await run(()=>!!document.querySelector('.jv-tasks-page [aria-label="Close task"]')))await click("Close task");
 await delay(250);
 await run(()=>document.querySelector(".jv-agenda .is-now").click());await delay(250);
 assert(await run(()=>!!document.querySelector(".jv-next__first [role=checkbox]")), await run(()=>document.querySelector(".jv-tasks-page").innerText));
 const next=await run(()=>{
   const box=document.querySelector(".jv-next__first [role=checkbox]");
   const count=document.querySelectorAll(".jv-lib-list [data-record-id]").length;
   box.click();return {count,label:box.ariaLabel};
 });
 await click("Dismiss confirmation");
 await delay(150);
 assert(await run(({count,label})=>{
   const remaining=document.querySelectorAll(".jv-lib-list [data-record-id]").length;
   const boxes=document.querySelectorAll(".jv-lib-list [role=checkbox],.jv-next [role=checkbox]");
   return remaining===count-1&&![...boxes].some(b=>b.ariaLabel===label);
 },next));
 await click("Show every day");await delay(250);
 const selected=await run(()=>{
   const row=document.querySelector(".jv-lib-list [data-record-id]");
   row.click();return row.dataset.recordId;
 });
 for(const done of [true,false]){
   await click(done?"Complete task":"Reopen task");await delay(450);
   const completed=await run(id=>{
     const row=[...document.querySelectorAll(".jv-lib-list [data-record-id]")].find(b=>b.dataset.recordId===id);
     const checked=row.closest(".jv-task").querySelector('[role="checkbox"]').ariaChecked;
     if(checked==="true")row.click();
     return checked;
   },selected);
   assert.equal(completed,String(done),"Detail action must update the list immediately");
 }
 await click("Dismiss confirmation");
 const task=await run(()=>{
   const box=document.querySelector('.jv-lib-list button[aria-label^="Complete task"]');
   box.click();return box.ariaLabel;
 });
 await click("Undo");await delay(200);
 assert(await run(label=>[...document.querySelectorAll(".jv-lib-list button")].some(b=>b.ariaLabel===label),task));
 console.log("Browser focus, independent address drafts, adaptive split and task Undo passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});