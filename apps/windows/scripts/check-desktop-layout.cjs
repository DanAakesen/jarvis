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
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},75000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 await win.loadFile(join(__dirname,`../release/Jarvis-win32-${require('./windows-arch.cjs')()}/resources/app.asar/dist/index.html`));
 async function run(fn,arg){return wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');}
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
 assert(await run(()=>JSON.parse(localStorage.getItem('jarvis.windows.home.v1')).grid===2&&document.querySelector('[data-widget=tasks]').style.getPropertyValue('--w')==='6'));
 await click('Edit Home');await click('Reset');await click('Save layout');await delay(150);
 // Typing anywhere on Home starts a message in the composer.
 await run(()=>document.activeElement?.blur());
 wc.sendInputEvent({type:'keyDown',keyCode:'h'});wc.sendInputEvent({type:'char',keyCode:'h'});wc.sendInputEvent({type:'keyUp',keyCode:'h'});await delay(150);
 assert(await run(()=>document.activeElement?.id==='home-message'));
 await run(()=>{const field=document.querySelector('#home-message');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'');field.dispatchEvent(new Event('input',{bubbles:true}));});
 console.log("Home widgets, calendar views, layout editing and type-anywhere passed.");
 const max=()=>run(()=>document.querySelector('.full-chat-app').classList.contains('is-maximized'));
 async function toggle(count){
   const before=await max();
   const coords=await run(()=>{const r=document.querySelector('.window-titlebar').getBoundingClientRect();return {x:Math.round(r.x+r.width*.65),y:Math.round(r.y+20)}});
   for(let i=1;i<=count;i++)for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...coords,button:'left',clickCount:i});
   await delay(550);
   assert.notEqual(await max(),before);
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
   await click('Back to Search');await delay(250);
   await click('Edit here');await delay(350);
   assert.equal(await run(()=>document.querySelector('.search-detail .record-name').value),row+' updated');
   await run(typeTitle,row);await delay(150);
   if(kind==='Task'){
     await click('Open source note');await delay(250);
     assert(await run(()=>document.querySelector('.search-detail .record-name').value==='Release review'));
     await click('Back to task');await delay(220);
     assert(await run(()=>document.querySelector('.search-detail').innerText.includes('Priority')));
   }
   await click('Close details');await delay(300);
   assert(await run(()=>document.querySelector('.jv-graph__bar input').value==='release'));
 }
 await click('Chat');await delay(600);
 await run(()=>{
   const feed=document.querySelector('.jv-chatscroll'), thread=feed.querySelector('.jv-thread');
   for(let i=0;i<20;i++){
    const item=document.createElement('p'); item.style.cssText='margin:20px 4px';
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
       const el=document.querySelector('.search-detail .record-title input');
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'Prepare the review');
       el.dispatchEvent(new Event('input',{bubbles:true}));
     });
     await delay(140);await click("Save");await delay(260);
     if(await run(()=>!!document.querySelector('.search-panel')))await click("Close details");
     await delay(200);
     await run(()=>[...document.querySelectorAll('.calendar-agenda button')].find(b=>b.innerText.includes('Prepare the review')).click());
     await delay(400);
     assert(await run(()=>document.querySelector('.search-panel[data-origin="Calendar"] .record-name').value==='Prepare the review'));
     if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'calendar.png',(await wc.capturePage()).toPNG());
     await click("Close details");await delay(200);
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
     await click('Markdown');await delay(200);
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
     console.log('Nested folders, independent branches and persistent inline editor passed.');
   }
 }
 await click('Factory');await delay(500);
 assert(await run(()=>!!document.querySelector('.jv-factory-page .jv-floor__row')));
 await click('Board');await delay(400);
 assert(await run(()=>document.querySelector('.jv-kb__col').dataset.stage==='backlog'));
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
 console.log('Home overlap, single/double caption toggle, graph motion, Backlog passed.');
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});