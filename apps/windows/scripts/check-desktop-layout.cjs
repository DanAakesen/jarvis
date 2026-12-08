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
 await run(()=>document.querySelector('.vault-tree [aria-label="Open note: Release review"]').click());
 await delay(300);
 assert(await run(()=>!!document.querySelector('.vault-tree .body-field textarea:not([readonly])')));
 await click("Chat");await click("Expand to full app");await delay(750);
 await click("Home");await delay(600);

 assert(await run(()=>!document.querySelector('.nav-back') &&
    !!document.querySelector('.window-titlebar [aria-label="Return to widget"]') &&
    !document.querySelector('.full-heading-actions > span')));
 // Home draws its own header, six widgets and the floating composer. Use only the isolated sample data.
 assert(await run(()=>!window.jarvisWindow));
 for(let i=0;i<100&&!await run(()=>!!document.querySelector('.jv-widgets'));i++)await delay(50);
 assert(await run(()=>!document.querySelector('.full-chat-heading')&&!!document.querySelector('.jv-pagehead .full-heading-actions')));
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
 await click('Search');await delay(700);
 await run(()=>{
   window.motions=[];
   const original=Element.prototype.animate;
   Element.prototype.animate=function(...args){if(this.dataset.nodePath)window.motions.push(this.dataset.nodePath);return original.apply(this,args)};
   const el=document.querySelector('.overview-search input');
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'release');
   el.dispatchEvent(new Event('input',{bubbles:true}));
 });
 await delay(1050);

 assert(await run(()=>window.motions.includes('release')&&!!document.querySelector('.graph-stage canvas')));
 assert(await run(()=>document.querySelector('.search-panel')?.parentElement?.classList.contains('desktop-columns')));
 for(const [selector,match] of [
   ['.overview-columns section:last-child button','Release review'],
   ['.overview-task .ui-row','Priority'],
   ['.conversation-search .ui-row','release']
 ]){
   await run(s=>document.querySelector('.search-panel '+s).click(),selector);
   await delay(280);
   assert(await run(s=>document.querySelector('.search-detail')?.innerText.includes(s)||document.querySelector('.search-detail .record-name')?.value===s,match),selector);
   if(match!=='release'){
     assert(await run(()=>getComputedStyle(document.querySelector('.search-panel')).backgroundColor==='rgba(0, 0, 0, 0)'));
     if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+(match==='Priority'?'task':'note')+'.png',(await wc.capturePage()).toPNG());
     const title=await run(()=>document.querySelector('.search-detail .record-name').value);
     const typeTitle=value=>{
       const el=document.querySelector('.search-detail .record-name');
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);
       el.dispatchEvent(new Event('input',{bubbles:true}));
     };
     await run(typeTitle,title+' updated');await delay(150);
     await click('Back to results');await delay(200);
     await run(s=>document.querySelector('.search-panel '+s).click(),selector);await delay(240);
     assert.equal(await run(()=>document.querySelector('.search-detail .record-name').value),title+' updated');
     await run(typeTitle,title);await delay(150);
   }
   if(match==='Priority'){
     await click('Open source note');await delay(250);
     assert(await run(()=>document.querySelector('.search-detail .record-name').value==='Release review'));
     await click('Back to task');await delay(220);
     assert(await run(()=>document.querySelector('.search-detail').innerText.includes('Priority')));
   }
   await click('Back to results');await delay(300);
   assert(await run(()=>document.querySelector('.overview-search input').value==='release'));
 }
 await run(()=>{
   const canvas=document.querySelector('.graph-stage canvas');
   canvas.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));
 });
 await delay(180);
 await run(()=>document.querySelector('.graph-stage canvas').dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));
 await delay(300);
 assert(await run(()=>!!document.querySelector('.search-detail .record-name')));
 await click('Back to results');
 await click('Hide search results');await delay(200);
 await click('Show results');await delay(300);
 await click('Chat');await delay(600);
 await run(()=>{
   const feed=document.querySelector('.chat-messages');
   feed.replaceChildren();
   for(let i=0;i<20;i++){
    const item=document.createElement('p'); item.style.cssText='font-size:16px;line-height:1.8;margin:20px 4px';
    item.innerText=i%2?'The updated plan is ready for review. You have two tasks due today.':'Would you like to open the release notes or look at your calendar first?';
    feed.appendChild(item);
   }
   feed.scrollTop=feed.scrollHeight;
 });
 await delay(300);
 const result=await run(()=>{
 const form=document.querySelector('.chat-composer'), feed=document.querySelector('.chat-messages');
 const rect=e=>e.getBoundingClientRect();
 const result={below:rect(feed).bottom>rect(form).bottom,clear:rect(feed.lastElementChild).bottom<=rect(form).top,lens:getComputedStyle(form).backdropFilter,fill:getComputedStyle(form).backgroundColor};
 feed.scrollTop-=196;return result;
 });
 console.log(result);assert(result.below&&result.clear&&result.lens.includes('url'));

 const pos=await run(()=>{
 const form=document.querySelector('.chat-composer'),feed=document.querySelector('.chat-messages');
 feed.style.background="repeating-linear-gradient(45deg,#fff 0px 8px,#000 8px 16px)";
 feed.style.maskImage="none";
 const r=form.getBoundingClientRect();return {x:Math.round(r.x+80),y:Math.round(r.y+2),width:250,height:40};
 });
 await delay(400);const before=(await wc.capturePage(pos)).toBitmap();
 await run(()=>document.querySelector('.chat-composer').style.setProperty('--composer-lens','blur(0)'));
 await delay(350);const after=(await wc.capturePage(pos)).toBitmap();
 let diff=0;for(let i=0;i<before.length;i+=4)if(Math.abs(before[i]-after[i])>6)diff++;
 console.log("Lens changed stripe pixels",diff);assert(diff>80);
for(const name of ['Notes','Tasks','Calendar','Factory','Health','Usage','Service status','Settings','Appearance']){
   await click(name);await delay(420);
   const result=await run(()=>{
     const header=document.querySelector('.full-chat-heading').getBoundingClientRect();
     const scroller=document.querySelector('.desktop-page-content :is(.desktop-library>.library-view>.library-scroll,.desktop-calendar,.factory-page,.insights-page,.settings-content,.appearance-page)');
     if(!scroller)return null;
     const top=scroller.getBoundingClientRect().top;
     return {overlap:top<header.bottom,clear:top+parseFloat(getComputedStyle(scroller).paddingTop)>=header.bottom-1};
   });
   assert(result?.overlap&&result.clear,name+' '+JSON.stringify(result));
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
     await click("Sleep");await delay(320);await click("All");await delay(420);
     await run(()=>{
       document.querySelector('.chart-goals').closest("details").open=true;
       const field=document.querySelector('[aria-label="Sleep goal"]');
       field.focus();
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'8,5');
       field.dispatchEvent(new Event("input",{bubbles:true}));
     });
     await delay(130);await run(()=>document.querySelector('[aria-label="Sleep goal"]').dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));await delay(450);
     assert.equal(await run(()=>localStorage.getItem("jarvis.chart-goal.Sleep")),"8.5");
     assert(await run(()=>!!document.querySelector(".chart-goal-bar")));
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
     await run(()=>document.querySelector('.vault-tree [aria-label="Open note: Release review"]').click());
     await delay(320);
     assert(await run(()=>!!document.querySelector('.desktop-record .body-field textarea')&&
       !!document.querySelector('.vault-tree [aria-label="Open note: Moving checklist"]')));
     if(process.env.JARVIS_SEARCH_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_SEARCH_PREVIEW+'tree.png',(await wc.capturePage()).toPNG());
     await click('Folder: Work');await delay(200);
     assert(await run(()=>!document.querySelector('.vault-tree [aria-label="Folder: Work/Projects"]')&&
       document.querySelector('.desktop-record .record-name').value==='Release review'));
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
     assert(await run(()=>!!document.querySelector('.vault-tree [aria-label="Open note: Release review"]')));
     const original=await run(()=>document.querySelector(".desktop-record .body-field textarea").value);
     const edit=async value=>run(text=>{
       const field=document.querySelector(".desktop-record .body-field textarea");
       Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,text);
       field.dispatchEvent(new Event("input",{bubbles:true}));
     },value);
     await edit(original+" Test edit.");
     for(const title of ["Moving checklist","Release review"]){
       await run(t=>document.querySelector('.vault-tree [aria-label="Open note: '+t+'"]').click(),title);
       await delay(200);
       assert.equal(await run(()=>document.querySelector(".desktop-record .record-name").value),title);
     }
     assert.equal(await run(()=>document.querySelector(".desktop-record .body-field textarea").value),original+" Test edit.");
     await edit(original);
     console.log('Nested folders, independent branches and persistent inline editor passed.');
   }
 }
 await click('Factory');await delay(500);
 assert(await run(()=>document.querySelector('.factory-lane').dataset.stage==='backlog'));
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
 assert(await run(()=>document.querySelector('.insight-controls [aria-pressed=true]').textContent==='This month'));
 await click('Last month');await delay(450);
 assert(await run(()=>{
   const d=new Date();
   return document.querySelectorAll('.usage-bars button').length===new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),0)).getUTCDate();
 }));
 if(process.env.JARVIS_USAGE_PREVIEW)require('node:fs').writeFileSync(process.env.JARVIS_USAGE_PREVIEW,(await wc.capturePage()).toPNG());
 await run(()=>document.querySelector('.insights-page details summary').click());await delay(180);
 await run(()=>document.querySelector('.insights-page details button').click());await delay(700);
 assert(await run(()=>!!document.querySelector('[data-factory-task="31"]')));
 console.log('Monthly Usage and linked task passed.');
 console.log('Home overlap, single/double caption toggle, graph motion, Backlog passed.');
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});