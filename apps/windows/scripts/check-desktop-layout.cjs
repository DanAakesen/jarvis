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
 assert(await run(()=>!!document.querySelector('.jv-wlib .body-field .jv-note-editor[contenteditable=true]')&&!!document.querySelector('.jv-wlib [role=toolbar][aria-label=Formatting]')&&!document.querySelector('.jv-wlib [aria-label="Read the note"]')&&!document.querySelector('.jv-wlib textarea')));
 // The widget note is the same document as the page (no textarea, no Read switch) and fits the narrow widget.
 assert(await run(()=>{const editor=document.querySelector('.jv-wlib .jv-note-editor'),box=editor.getBoundingClientRect(),host=document.querySelector('.jv-wlib');return box.width>150&&box.right<=host.getBoundingClientRect().right+1;}),"The widget note document fits the widget");
 await click("Chat");await click("Expand to full app");await delay(750);
 await click("Home");await delay(600);

 assert(await run(()=>!document.querySelector('.nav-back') &&
    !!document.querySelector('.window-titlebar [aria-label="Return to widget"]') &&
    !document.querySelector('.full-heading-actions > span')));
 // Home draws its own header, seven widgets and the floating composer. The Home briefing is absent while it has no message (the sample data has none). Use only the isolated sample data.
 assert(await run(()=>!window.jarvisWindow));
 for(let i=0;i<100&&!await run(()=>!!document.querySelector('.jv-widgets'));i++)await delay(50);
 assert(await run(()=>!document.querySelector('.full-chat-heading')&&!!document.querySelector('.full-chat-main > .full-heading-actions')));
 assert.equal(await run(()=>document.querySelectorAll('.jv-widgets [data-widget]').length),7);
 assert(await run(()=>!document.querySelector('.jv-widgets [data-widget=briefing]')),"A Home briefing with nothing to say leaves no panel");
 assert(await run(()=>{const el=s=>document.querySelector(s).getBoundingClientRect(),page=el('.jv-home-page'),dock=el('.jv-dock');return dock.bottom<=page.bottom&&dock.top>el('.jv-pagehead').bottom&&Math.abs((dock.left+dock.right)/2-(page.left+page.right)/2)<2}));
 const calendarView=name=>run(text=>[...document.querySelectorAll('[data-widget=calendar] .jv-seg button')].find(b=>b.textContent===text).click(),name);
 await calendarView('Week');await delay(150);
 assert(await run(()=>document.querySelectorAll('[data-widget=calendar] .jv-week__day').length===7));
 await calendarView('Month');await delay(150);
 assert(await run(()=>!!document.querySelector('[data-widget=calendar] .jv-month .is-today')));
 await calendarView('Agenda');await delay(150);
 const calendarTitle=await run(()=>{
   const head=document.querySelector('[data-widget=calendar] .jv-panel__head');
   head.querySelector('.jv-widget__more').focus({preventScroll:true});
   const r=head.querySelector('h3').getBoundingClientRect();
   return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};
 });
 wc.sendInputEvent({type:'mouseMove',...calendarTitle});await delay(250);
 assert(await run(()=>document.querySelector('[data-widget=calendar]').matches(':hover:focus-within')));
 assert.equal(await run(()=>document.querySelectorAll('.jv-widget__edit').length),0,"No rename tab stops on hover or focus");
 if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'home.png',(await wc.capturePage()).toPNG());
 // Edit mode changes nothing until Save layout; Cancel restores the saved layout.
 await click('Edit Home');await delay(150);
 assert(await run(()=>[...document.querySelectorAll('.jv-widgets [data-widget]')].every(widget=>{
   // The Home briefing has no heading, so it has nothing to rename.
   if(widget.dataset.widget==='briefing')return true;
   const pencil=widget.querySelector('.jv-widget__edit');
   return pencil?.getBoundingClientRect().width>0 && getComputedStyle(pencil).opacity==="1";
 })));
 await click('Rename Calendar');await delay(100);
 assert(await run(()=>document.activeElement?.matches('[data-widget=calendar] .jv-widget__name')));
 wc.sendInputEvent({type:'keyDown',keyCode:'Escape'});wc.sendInputEvent({type:'keyUp',keyCode:'Escape'});await delay(150);
 assert.equal(await run(()=>document.querySelectorAll('[data-widget=tasks] .jv-widget__size').length),4);
 await click('Remove Notes from Home');await delay(150);
 assert.equal(await run(()=>document.querySelectorAll('.jv-widgets [data-widget]').length),7);
 await click('Cancel');await delay(150);
 assert.equal(await run(()=>document.querySelectorAll('.jv-widget__edit').length),0);
 assert.equal(await run(()=>document.querySelectorAll('.jv-widgets [data-widget]').length),7);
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
 assert.match(openIssues,/#55 Keep the window size after restart/);
 assert.doesNotMatch(openIssues,/#29 /);
 // Typing anywhere on Home starts a message in the composer.
 await run(()=>document.activeElement?.blur());
 wc.sendInputEvent({type:'keyDown',keyCode:'h'});wc.sendInputEvent({type:'char',keyCode:'h'});wc.sendInputEvent({type:'keyUp',keyCode:'h'});await delay(150);
 assert(await run(()=>document.activeElement?.id==='home-message'));
 await run(()=>{const field=document.querySelector('#home-message');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'');field.dispatchEvent(new Event('input',{bubbles:true}));});
 console.log("Home widgets, calendar views, layout editing and type-anywhere passed.");
 // The same layout commands work across dashboards without leaking a draft to another page.
 for(const [page,panel,shown=panel] of [["Proactive","Inbox"],["Factory","Shipped","Merged"],["Health","Day"],["Usage","Categories"]]){
   await click(page);if(page==="Health")await click("Overview");await click("Edit "+page);
   const name="Remove "+shown+" from "+page;
   await click(name);
   await click("Add panel");
   await run(name=>[...document.querySelectorAll(".jv-menu-row")].find(b=>b.textContent===name).click(),shown);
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
 const trend=()=>run(()=>{const el=document.querySelector('[data-layout-panel="Daily cost"]');return ["--w","--rows"].map(k=>Number(el.style.getPropertyValue(k)));});
 const [w,h]=await trend();
 for(const key of ["ArrowLeft","ArrowDown"]){
   await run(key=>document.querySelector('[data-layout-panel="Daily cost"] [data-corner="se"]').dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true})),key);
 }
 assert.deepEqual(await trend(),[w-1,h+1]);
 // A single step with the mouse matches an arrow-key step, including the gap.
 const corner=await run(()=>{
   const el=document.querySelector('[data-layout-panel="Daily cost"] [data-corner="se"]');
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
 await click("Edit Usage");await click("Reset tab");await click("Save layout");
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
 // A Home note opens in a compact dialog over Home with the editor of Notes; Home keeps its layout, Escape closes it and focus returns to the row.
 const homeBox=()=>run(()=>{const r=document.querySelector('.jv-home').getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(Math.round);});
 const homeBefore=await homeBox();
 await run(()=>{const row=document.querySelector('.jv-home .jv-note');row.focus();row.click();});await delay(650);
 assert(await run(()=>{
   const panel=document.querySelector('.jv-note-float[data-origin="Home"] [role=dialog]'),stage=document.querySelector('.desktop-columns').getBoundingClientRect();
   if(!panel||document.querySelector('.search-panel'))return false;
   const box=panel.getBoundingClientRect();
   return box.width<=720&&box.height<stage.height&&!!panel.querySelector('.jv-note-sheet .jv-note-editor')&&!!panel.querySelector('[aria-label="Open in Notes"]')&&!!panel.querySelector('.jv-panel__foot');
 }));
 assert.deepEqual(await homeBox(),homeBefore);
 // The note is already editable: no Edit or Read switch, and the formatting toolbar is there from the start.
 assert(await run(()=>!!document.querySelector('.jv-note-float .jv-lib-tools')&&!!document.querySelector('.jv-note-float .jv-note-editor[contenteditable=true]')&&!document.querySelector('.jv-note-float [aria-label="Note view"]')));
 wc.sendInputEvent({type:'keyDown',keyCode:'Escape'});wc.sendInputEvent({type:'keyUp',keyCode:'Escape'});await delay(250);
 assert(await run(()=>!document.querySelector('.jv-note-float')&&!!document.activeElement?.matches('.jv-home .jv-note')));
 await click('New note');await delay(500);
 assert(await run(()=>document.querySelector('.jv-note-float[data-origin="Home"] .jv-note-editor')&&!!document.querySelector('.jv-home')));
 // Tab leaves the note for the formatting toolbar and reaches Save, and Shift+Tab walks back into the note.
 await run(()=>{
   const title=document.querySelector('.jv-note-float [aria-label="Note title"]');
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(title,'Tab check');
   title.dispatchEvent(new Event('input',{bubbles:true}));
 });
 await delay(100);
 await run(()=>document.querySelector('.jv-note-float .jv-note-editor').focus());
 const tab=async modifiers=>{for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'Tab',modifiers});await delay(60);};
 const focusIn=selector=>run(text=>!!document.activeElement?.matches(text),selector);
 await tab([]);
 assert(await focusIn('.jv-note-float [role=toolbar][aria-label=Formatting] button'),"Tab moves from the note to the toolbar");
 const save='.jv-note-float .jv-panel__foot button[type=submit]';
 for(let i=0;i<40&&!await focusIn(save);i++)await tab([]);
 assert(await focusIn(save),"Tab reaches Save");
 for(let i=0;i<40&&!await focusIn('.jv-note-float .jv-note-editor');i++)await tab(['shift']);
 assert(await focusIn('.jv-note-float .jv-note-editor'),"Shift+Tab returns to the note");
 await click('Cancel');await delay(200);
 assert(await run(()=>!document.querySelector('.jv-note-float')&&!document.querySelector('.search-panel')));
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
 // The frost sits on a layer behind the composer, so the composer's + menu can frost too.
 return {below:rect(feed).bottom>rect(form).bottom,clear:rect(feed.querySelector('.jv-thread').lastElementChild).bottom<=rect(form).top,frost:getComputedStyle(form,'::before').backdropFilter,
   centre:Math.abs((rect(form).left+rect(form).right)/2-(rect(feed).left+rect(feed).right)/2)};
 });
 console.log(result);assert(result.below&&result.clear&&result.frost.includes('blur')&&result.centre<=1);
 // Chat is one layout: sources and actions beside the conversation. Check the browser takes the width, then reading position on a column resize.
 assert(await run(()=>document.querySelector('.jv-chat')?.dataset.chatMode==='synapse' && !!document.querySelector('.jv-syn-mods') && !!document.querySelector('.jv-syn-acts')),"Chat is one layout with sources and actions");
 await click("Show browser");
 // The browser surface is a lazy chunk; wait for it to load before asserting its layout.
 for(let i=0;i<100&&!await run(()=>!!document.querySelector('.jv-ic-workspace #chat-side-panel'));i++)await delay(50);
 assert(await run(()=>!!document.querySelector('.jv-ic-workspace #chat-side-panel') && !!document.querySelector('.jv-ic-compact') && !document.querySelector('.jv-syn-mods')),"Show browser opens Read together above compact summary");
 await click("Back to Chat");await delay(300);
 assert(await run(()=>!document.querySelector('.jv-ic-workspace') && !!document.querySelector('.jv-chatscroll') && !!document.querySelector('.jv-syn-mods')),"Back to Chat restores full thread");
 await run(()=>{
   const thread=document.querySelector('.jv-thread');
   for(let i=0;i<30;i++){
     const item=document.createElement('p'); item.dataset.message="resize-"+i; item.style.cssText='margin:20px 4px';
     item.innerText=i%2?'The updated plan is ready for review. You have two tasks due today.':'Would you like to open the release notes or look at your calendar first?';
     thread.appendChild(item);
   }
 });
 await delay(240);
 // Let earlier lines rewrap while reading. Compare the first visible message, not the scroll percentage.
 const reading=()=>run(()=>{
   const feed=document.querySelector(".jv-chatscroll"),top=feed.getBoundingClientRect().top;
   const first=[...feed.querySelectorAll("[data-message]")].find(el=>el.getBoundingClientRect().bottom>top);
   return [first.dataset.message,Math.round(first.getBoundingClientRect().top-top)];
 });
 await run(()=>{const el=document.querySelector(".jv-chatscroll");el.scrollTop=(el.scrollHeight-el.clientHeight)/2;});
 await delay(240);
 const [message,offset]=await reading();
 for(const key of ["End","Enter"]){
   await run(k=>document.querySelector('.jv-syn-divider[data-side=left]').dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true})),key);
   await delay(500);
   const [id,top]=await reading();
   assert(id===message&&Math.abs(top-offset)<=2,"Keep the reading position on divider "+key);
 }
 for(const name of ['Notes','Tasks','Calendar','Proactive','Factory','Health','Usage','Service status','Settings','Appearance']){
   await click(name);await delay(420);
   assert(await run(()=>!document.querySelector('.jv-widget__edit')),name+" should have no widget rename pencils outside layout editing");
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
     await click("Instructions");await delay(250);
     assert(await run(()=>{
       const settings=document.querySelector(".jv-settings");
       const pane=settings.querySelector('[data-settings-category="Instructions"]');
       return pane?.innerText.includes("Daily brief")&&pane.innerText.includes("Response length")&&
         !/Presence|When present|When away|On the move/.test(pane.innerText)&&
         !settings.querySelector(".jv-settings__nav").innerText.includes("Research");
     }),"Instructions and navigation exclude retired settings");
     await click("Models");await delay(200);
     assert(await run(()=>document.querySelector('[aria-label="Model settings"]')?.innerText.includes("Foundry")&&
       !/Role models|Model deployments/.test(document.querySelector(".jv-settings__nav").innerText)),"Models has a single category");
     await run(()=>[...document.querySelectorAll(".jv-settings__nav button")].find(b=>b.textContent.trim()==="Appearance").click());
     await delay(400);
     assert(await run(()=>document.querySelector('.jv-settings__nav [aria-current="page"]')?.textContent.trim()==="Appearance"&&
       document.querySelector('[data-settings-category="Appearance"] .appearance-page')?.innerText.includes("Theme")),"Appearance stays inside Settings");
     await click("Instructions");await delay(200);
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
     assert(await run(()=>!!document.querySelector('.jv-notes-page .jv-note-editor[contenteditable=true]')&&!document.querySelector('.jv-notes-page [aria-label="Note view"]')));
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
     // The editor is a document, not a textarea: type into it with the browser's own editing commands, as the keyboard would.
     const markdown=()=>run(()=>document.querySelector(".jv-notes-page .jv-note-editor").noteMarkdown);
     const caretAtEnd=async()=>{
       await run(()=>{
         const editor=document.querySelector(".jv-notes-page .jv-note-editor");
         editor.focus();
         const range=document.createRange();range.selectNodeContents(editor);range.collapse(false);
         const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
       });
       await delay(80);
     };
     const typeAtEnd=async lines=>{
       await caretAtEnd();
       for(const [index,line] of lines.entries()){
         await run(([paragraph,text])=>{if(paragraph)document.execCommand("insertParagraph");if(text)document.execCommand("insertText",false,text);},[index>0,line]);
       }
       await delay(80);
     };
     const eraseAtEnd=async count=>{
       await caretAtEnd();
       for(let i=0;i<count;i++)await run(()=>document.execCommand("delete"));
       await delay(80);
     };
     const original=await markdown();
     await typeAtEnd([" Test edit."]);
     assert.equal(await markdown(),original+" Test edit.");
     await click("Select Vault root");await delay(200);
     for(const title of ["Moving checklist","Release review"]){
       await note(title);
       await delay(200);
       assert.equal(await run(()=>document.querySelector(".jv-notes-page .record-name").value),title);
     }
     assert.equal(await markdown(),original+" Test edit.");
     await eraseAtEnd(" Test edit.".length);
     assert.equal(await markdown(),original);
     await click("Open root note: Desk setup");await delay(200);
     await typeAtEnd(["",...Array(90).fill("Writing"),"[[Release review]]"]);
     const draft=await markdown();
     assert(draft.includes("[[Release review]]"),"A typed link stays a link");
     assert(await run(()=>document.querySelector('[aria-label="Focus on note"]').checkVisibility()));
     await click("Focus on note");await delay(300);
     const position=await run(()=>{
       const editor=document.querySelector(".jv-note-sheet .jv-note-editor"), sheet=document.querySelector(".jv-lib-sheet");
       editor.focus();
       const text=editor.querySelectorAll("p")[40].firstChild;
       getSelection().setBaseAndExtent(text,1,text,5);sheet.scrollTop=180;
       return [sheet.scrollTop,editor.scrollHeight-editor.clientHeight];
     });
     await delay(100);
     assert(position[0]>0 && position[1]<=1,"The entire note should scroll as one document");
     await click("Links");await delay(120);
     await run(()=>document.querySelector(".jv-note-links button").click());await delay(220);
     assert.equal(await run(()=>document.querySelector(".jv-notes-page .record-name").value),"Release review");
     await click("Back to Desk setup");await delay(250);
     assert.deepEqual(await run(()=>{
       const editor=document.querySelector(".jv-note-sheet .jv-note-editor"), selection=getSelection();
       const paragraph=selection.anchorNode?.parentElement?.closest("p");
       return [editor.noteMarkdown,[...editor.querySelectorAll("p")].indexOf(paragraph),selection.anchorOffset,selection.focusOffset,document.querySelector(".jv-lib-sheet").scrollTop];
     }),[draft,40,1,5,position[0]]);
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
 assert(await run(()=>{
   const overview=document.querySelector('.jv-usage-page .is-overview');
   const names=[...document.querySelectorAll('.jv-usage-page .is-side td.is-main')];
   return !!overview&&/Whole subscription/.test(overview.textContent)&&/Monthly budget/.test(overview.textContent)&&names.length>0&&names.every(e=>e.scrollWidth<=e.clientWidth+1);
 }),"Azure overview shows both scopes and no breakdown name is cut");
 await click('Jarvis estimates');await delay(450);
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
 await click("Health");await click("Training");await click("Year");await delay(260);
 await click("Back");await delay(550);
 assert(await run(top=>{
   const selected=[...document.querySelectorAll(".jv-usage-page [aria-pressed=true]")].map(b=>b.textContent);
   return selected.includes("Last month")&&selected.includes("Model")&&Math.abs(document.querySelector(".jv-usage-body").scrollTop-top)<1;
 },savedTop),"Restore Usage period, grouping and scroll");
 await click("Forward");await delay(450);await click("Open Chat beside page");await delay(450);
 // Start well inside the Chat edge rather than hunting for a single pixel.
 const sideBounds=()=>run(()=>{
   const pane=document.querySelector(".jv-page-chat"), box=pane.getBoundingClientRect();
   const x=Math.round(box.left)+9, y=Math.round(box.top+box.height/2);
   return {x,y,width:pane.offsetWidth,background:getComputedStyle(pane).backgroundColor,
     grab:!!document.elementFromPoint(x,y)?.closest('[role="separator"]')};
 });
 const sideStart=await sideBounds();
 assert.equal(sideStart.background,"rgba(0, 0, 0, 0)","Side Chat shares the desktop backdrop");
 assert(sideStart.grab,"Side Chat can be grabbed inside its left edge");
 const dragChat=async(dx)=>{
   const {x,y}=await sideBounds();
   wc.sendInputEvent({type:"mouseMove",x,y});
   wc.sendInputEvent({type:"mouseDown",x,y,button:"left",clickCount:1});
   wc.sendInputEvent({type:"mouseMove",x:x+dx,y,button:"left",modifiers:["leftButtonDown"]});
   wc.sendInputEvent({type:"mouseUp",x:x+dx,y,button:"left",clickCount:1});
   await delay(240);
 };
 await dragChat(-95);
 assert(Math.abs((await sideBounds()).width-sideStart.width-95)<3,"Drag keeps the original grab offset");
 const chosenWidth=(await sideBounds()).width;
 await click("Close Chat beside page");await delay(200);
 await click("Open Chat beside page");await delay(450);
 assert(Math.abs((await sideBounds()).width-chosenWidth)<1,"Reopening Chat remembers its width");
 assert(await run(()=>{
   const saved=Number(localStorage.getItem("jarvis.windows.side-chat.width.v1"));
   return Math.abs(saved-parseFloat(document.querySelector(".jv-page-chat").style.width))<.001;
 }),"Chat width is saved on this PC");
 await dragChat(95);
 assert(Math.abs((await sideBounds()).width-sideStart.width)<3,"Side Chat shrinks again");
 const draft=()=>run(()=>document.querySelector(".jv-chat .jv-dock textarea").value);
 const original=await draft();
 await click("Add to draft");await delay(120);
 const context=await draft();
 assert.match(context,/Health · Training · Year/);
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
 await click("Show browser");
 for(let i=0;i<100&&!await run(()=>!!document.querySelector('#chat-side-panel'));i++)await delay(50);
 await click("New browser tab");await delay(400);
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
 await click("New tab");await click("Compare");await delay(550);
 const arrangement=()=>run(()=>document.querySelector(".context-tiles").dataset.layout);
 assert.equal(await arrangement(),"columns");
 assert.deepEqual(await run(()=>[...document.querySelectorAll('[aria-label="Website address"]')].map(e=>e.value)),["example.invalid/first","example.invalid/second"]);
 for(let i=0;i<10;i++)await click("New browser tab");
 await delay(240);
 assert(await run(()=>{
   const tabs=document.querySelector('[aria-label="Browser tabs"]');
   const active=tabs.querySelector('[aria-selected=true]');
   if(tabs.querySelectorAll('[role=tab]').length!==12||active.getBoundingClientRect().right>tabs.getBoundingClientRect().right+1)return false;
   active.dispatchEvent(new KeyboardEvent("keydown",{key:"Home",bubbles:true}));
   return document.activeElement===tabs.querySelector("[role=tab]");
 }),"The selected tab stays visible and the first tab is keyboard accessible");
 await click("Back to Chat");await delay(420);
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
 // Exercise rapid capture last so the two sample tasks cannot change earlier list-order checks.
 await run(()=>document.querySelector('.jv-rail [aria-label="Home"]').click());
 await delay(700);
 assert(await run(()=>!window.jarvisWindow && !!document.querySelector('[data-widget=tasks]')));
 await run(()=>{
   const widget=document.querySelector('[data-widget=tasks]');
   [...widget.querySelectorAll('[aria-label="Task scope"] button')].find(b=>b.textContent==="Work").click();
 });
 await delay(180);
 await run(()=>document.querySelector('[data-widget=tasks]').scrollIntoView({block:"center",behavior:"instant"}));
 await delay(180);
 assert(await run(()=>{
   const add=document.querySelector('[data-widget=tasks] [aria-label="New task"]');
   const r=add.getBoundingClientRect();
   if(!add.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))return false;
   add.click();return true;
 }),"The plus button must be visible and clickable");
 await delay(240);
 const readyForTask=()=>run(()=>document.activeElement?.matches('[data-widget=tasks] input') &&
   !document.activeElement.value && !document.querySelector('.search-panel'));
 assert(await readyForTask(),"Home + should focus an empty line inside Tasks");
 for(const title of ["Plan workshop","Book meeting room"]){
   await wc.insertText(title);
   wc.sendInputEvent({type:'keyDown',keyCode:'Enter'});
   wc.sendInputEvent({type:'keyUp',keyCode:'Enter'});
   await delay(350);
   assert(await readyForTask(),"Keep the next task in the widget, away from Chat");
 }
 assert.deepEqual(await run(()=>["Plan workshop","Book meeting room"].map(title=>
   [...document.querySelectorAll('[data-widget=tasks] .jv-task__title')].filter(row=>row.textContent===title).length)),[1,1]);
 wc.sendInputEvent({type:'keyDown',keyCode:'Escape'});
 wc.sendInputEvent({type:'keyUp',keyCode:'Escape'});
 await delay(250);
 assert(await run(()=>document.activeElement?.matches('[data-widget=tasks] [aria-label="New task"]') &&
   !document.querySelector('[data-widget=tasks] input, .search-panel')));
 console.log("Home task capture, repeated Enter and Escape passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
