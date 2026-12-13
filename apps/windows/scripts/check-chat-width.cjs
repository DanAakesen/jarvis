const {app,BrowserWindow}=require('electron');
const {setTimeout:delay}=require('node:timers/promises');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const assert=require('node:assert/strict');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},45000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 await win.loadURL("http://127.0.0.1:5178/");
 await wc.executeJavaScript(`(async()=>{
 const module=performance.getEntriesByType('resource').find(r=>r.name.includes('/shared/chat.mjs'));
 const {sampleConversation}=await import(module?.name||'/shared/chat.mjs');
 sampleConversation.messages.unshift(...Array.from({length:12},(_,i)=>({id:String(i),historical:false,role:i%2?"assistant":"user",text:i%2?
 "The release notes are ready. I grouped the changes by feature so you can work through them in the walkthrough. The calendar and navigation updates are first.\\n\\n| Area | Change | Review |\\n| --- | --- | --- |\\n| Calendar | Drag to reschedule | Check the new date |\\n| Notes | Inline editing | Review a pinned note |":
 "Can you summarize the changes for the walkthrough?"})));
 sampleConversation.messages[11].blocks=[{version:1,id:'5d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c11',type:'view',
   title:'Release checks',source:{label:'Jarvis',issuedAt:new Date().toISOString()},summary:'Review progress.',
   data:{view:{version:1,renderer:'table',title:'Release checks',source:{id:'now',status:'complete'},
   data:{columns:['Area','Checks'],rows:[['Calendar',2],['Notes',3]]}}}}];
 })()`);
 async function run(fn,arg){return wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');}
 async function click(label){
   for(let i=0;i<80;i++){
     if(await run(name=>{const b=[...document.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')===name||x.textContent.trim()===name);if(!b)return false;b.click();return true;},label))return;
     await delay(50);
   }
   throw Error('Missing button '+label);
 }

 await click("Open Chat");await click("Expand to full app");await delay(750);

 for(let i=0;i<40&&!await run(()=>!!document.querySelector('[aria-label="Copy table"]'));i++)await delay(100);
 assert(await run(()=>{
   const copy=document.querySelector('[aria-label="Copy table"]');
   const panel=document.querySelector('[aria-label="Open Release checks in panel"]');
   return copy&&panel&&copy.getBoundingClientRect().right<=panel.getBoundingClientRect().left;
 }));
 const copied=await run(()=>{
   const original=document.execCommand;
   let text;
   document.execCommand=command=>{
     if(command!=="copy")throw Error("Unexpected command");
     const clipboardData=new DataTransfer();
     const handled=!document.dispatchEvent(new ClipboardEvent("copy",{clipboardData,cancelable:true}));
     text=clipboardData.getData("text/plain");
     return handled;
   };
   const button=document.querySelector('[data-message="11"] [aria-label="Copy reply"]');
   button.scrollIntoView({block:"center"});
   document.querySelector(".jv-chatscroll").scrollTop+=190;
   try{button.click();}finally{document.execCommand=original;}
   return text;
 });
 assert(copied.includes("| Calendar | Drag to reschedule |"));
 await delay(250);
 assert.equal(await run(()=>document.querySelector('[data-message="11"] [aria-label="Copy reply"]').title),"Copied");
 if(process.env.JARVIS_COPY_PREVIEW)require("node:fs").writeFileSync(process.env.JARVIS_COPY_PREVIEW,(await wc.capturePage()).toPNG());
 const measure=()=>run(()=>{
   const rect=s=>document.querySelector(s).getBoundingClientRect();
   const feed=document.querySelector('.jv-chatscroll'),form=rect('.jv-dock'),page=rect('.full-chat-main'),log=rect('.jv-chatscroll');
   return {rows:feed.querySelectorAll('[data-message]').length,scroll:feed.scrollHeight>feed.clientHeight,page:Math.round(page.width),form:Math.round(form.width),gap:Math.round(page.right-log.right),overflow:feed.scrollWidth-feed.clientWidth,thread:Math.round(rect('.jv-thread').width),centre:Math.round(Math.abs((form.left+form.right)/2-(page.left+page.right)/2))};
 });
 for(const width of [900,1600,1920]){
   win.setContentSize(width,920);await delay(600);
   const dims=await measure();console.log(width,dims);
   // The thread is one readable column and the dock floats at the bottom centre of the page.
   assert(dims.scroll&&dims.rows===14&&dims.form<=600&&dims.form>=Math.min(600,dims.page-48)-1&&dims.thread<=720&&dims.centre<=1&&dims.gap<=1&&dims.overflow<=1);
   if(width===1600&&process.env.JARVIS_CHAT_PREVIEW){
     await run(()=>{const feed=document.querySelector('.jv-chatscroll');feed.scrollTop=feed.scrollHeight-feed.clientHeight-18;});
     await delay(180);
     require("node:fs").writeFileSync(process.env.JARVIS_CHAT_PREVIEW,(await wc.capturePage(await run(()=>{const {x,y,width,height}=document.querySelector('.full-chat-app').getBoundingClientRect();return {x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)};}))).resize({width:1280}).toPNG());
   }
 }
 // The thread has no scrollbar; it scrolls behind the dock.
 assert.equal(await run(()=>getComputedStyle(document.querySelector(".jv-chatscroll")).scrollbarWidth),"none");
 await click("Show side panel");await delay(600);
 const dims=await measure();console.log("split",dims);
 assert(dims.form<=600&&dims.centre<=1&&dims.overflow<=1&&dims.gap<=1);
 clearTimeout(deadline);win.destroy();app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
