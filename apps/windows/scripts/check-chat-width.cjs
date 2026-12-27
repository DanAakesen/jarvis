const {app,BrowserWindow}=require('electron');
const {setTimeout:delay}=require('node:timers/promises');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const assert=require('node:assert/strict');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},120000);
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
 sampleConversation.messages[11].text+="\\n\\n[Report](https://one.example/report) and [Changelog](https://two.example/changes)";
 sampleConversation.messages[11].toolCalls=[{id:"lookup",tool:"search_web",outcome:"ok"},{id:"open",tool:"browser_do",outcome:"ok",status:"opened_unverified"}];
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
   const feed=document.querySelector(".jv-chatscroll");
   feed.scrollTop+=button.getBoundingClientRect().top-feed.getBoundingClientRect().top-50;
   try{button.click();}finally{document.execCommand=original;}
   return text;
 });
 assert(copied.includes("| Calendar | Drag to reschedule |"));
 await delay(250);
 assert.equal(await run(()=>document.querySelector('[data-message="11"] [aria-label="Copy reply"]').title),"Copied");
 if(process.env.JARVIS_COPY_PREVIEW)require("node:fs").writeFileSync(process.env.JARVIS_COPY_PREVIEW,(await wc.capturePage()).toPNG());
 const measure=()=>run(()=>{
   const rect=s=>document.querySelector(s)?.getBoundingClientRect();
   const feed=document.querySelector('.jv-chatscroll'),form=rect('.jv-dock'),page=rect('.full-chat-main'),log=rect('.jv-chatscroll'),sources=rect('.jv-syn-mods'),actions=rect('.jv-syn-acts');
   return {rows:feed.querySelectorAll('[data-message]').length,scroll:feed.scrollHeight>feed.clientHeight,page:Math.round(page.width),column:Math.round(log.width),form:Math.round(form.width),columns:!!sources&&!!actions,clear:(!sources||sources.right<=log.left+1)&&(!actions||actions.left>=log.right-1),overflow:feed.scrollWidth-feed.clientWidth,thread:Math.round(rect('.jv-thread').width),centre:Math.round(Math.abs((form.left+form.right)/2-(log.left+log.right)/2))};
 });
 // The conversation and the composer share the middle column, clear of the sources and actions on either side.
 const readable=dims=>dims.clear&&dims.form<=760&&dims.form>=Math.min(760,dims.column-32)-1&&dims.thread<=760&&dims.centre<=1&&dims.overflow<=1;
 // Offscreen on a busy PC this window can go seconds without a frame, and layout observers, scroll events and
 // transitions all wait for one. So wait for real frames and the settled state, never for a fixed time.
 const frames=()=>run(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
 const until=async ready=>{for(let i=0;i<100;i++){await frames();if(await ready())return;await delay(100);}};
 // The opening reveal scales the whole window. Measure the settled controls at each width.
 for(let i=0;i<100&&await run(()=>!!document.querySelector(".jv-opening"));i++)await delay(60);
 assert(await run(()=>!document.querySelector(".jv-opening")),"Opening screen did not finish");
 for(const width of [900,1600,1920]){
   win.setContentSize(width,920);
   await until(async()=>{const d=await measure();return d.columns===(width>900)&&readable(d);});
   const dims=await measure();console.log(width,dims);
   assert(dims.scroll&&dims.rows===14&&dims.columns===(width>900)&&readable(dims));
   if(width===1600&&process.env.JARVIS_CHAT_PREVIEW){
     await run(()=>{const feed=document.querySelector('.jv-chatscroll');feed.scrollTop=feed.scrollHeight-feed.clientHeight-18;});
     await delay(180);
     require("node:fs").writeFileSync(process.env.JARVIS_CHAT_PREVIEW,(await wc.capturePage(await run(()=>{const {x,y,width,height}=document.querySelector('.full-chat-app').getBoundingClientRect();return {x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)};}))).resize({width:1280}).toPNG());
   }
 }
 // As drawn, a thin scrollbar shows only while reading back. Its room is kept, so the thread is the same width either way.
 const bar=()=>run(()=>{const feed=document.querySelector(".jv-chatscroll");return {shown:getComputedStyle(feed).scrollbarColor!=="rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)",width:feed.clientWidth};});
 const readingBar=await bar();assert(readingBar.shown);
 await run(()=>{const feed=document.querySelector(".jv-chatscroll");feed.scrollTop=feed.scrollHeight;});
 await until(async()=>!(await bar()).shown);
 const followingBar=await bar();assert(!followingBar.shown);
 assert.equal(followingBar.width,readingBar.width);
 assert(await run(()=>!document.querySelector(".jv-thread .orb-canvas")));
 const reply='[data-message="11"] ';
 assert(await run(s=>{
   const act=document.querySelector(s+".jv-ic-insights"), toggle=act&&act.querySelector(".jv-ic-insights__toggle");
   if(!toggle||!toggle.textContent.includes("2 updates")||act.querySelector(".jv-ic-insights__warn"))return false;
   if(toggle.ariaExpanded!=="true")toggle.click();return true;
 },reply));
 await delay(120);
 assert(await run(s=>document.querySelector(s+".jv-ic-beat.is-unverified").textContent.includes("unverified"),reply));
 for(const expected of ["Calendar","Notes","Calendar"]){
   await run(s=>document.querySelector(s+'[aria-label="Sort by Area"]').click(),reply);
   await delay(100);
   assert.equal(await run(s=>document.querySelector(s+".jv-comparison tbody td").textContent,reply),expected);
 }
 await click("Compare sources");await delay(200);
 assert(await run(()=>[...document.querySelectorAll(".jv-chat textarea")].some(t=>t.value.includes("Compare these sources"))));
 await run(s=>document.querySelector(s+'[aria-label="Open comparison in panel"]').click(),reply);
 const opened=()=>run(()=>!!document.querySelector(".jv-syn-acts .jv-syn-win")?.textContent.includes("Drag to reschedule"));
 await until(async()=>await opened()&&readable(await measure()));
 assert(await opened(),"the comparison opens in the actions column");
 assert(readable(await measure()));
 await run(()=>[...document.querySelectorAll(".jv-syn-win__head button")].find(b=>b.ariaLabel?.startsWith("Close ")).click());
 for(let i=0;i<60&&await run(()=>!!document.querySelector(".jv-syn-win"));i++)await delay(50);
 assert(await run(()=>!document.querySelector(".jv-syn-win")&&!!document.querySelector(".jv-syn-acts")));
 await until(async()=>readable(await measure()));
 const dims=await measure();console.log("closed",dims);
 assert(readable(dims));
 clearTimeout(deadline);win.destroy();app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
