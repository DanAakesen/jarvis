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
 sampleConversation.request=1;
 sampleConversation.messages.unshift(...Array.from({length:12},(_,i)=>({id:String(i),historical:false,role:i%2?"assistant":"user",text:i%2?
 "The release notes are ready. I grouped the changes by feature so you can work through them in the walkthrough. The calendar and navigation updates are first.\\n\\n| Area | Change | Review |\\n| --- | --- | --- |\\n| Calendar | Drag to reschedule | Check the new date |\\n| Notes | Inline editing | Review a pinned note |":
 "Can you summarize the changes for the walkthrough?"})));
 sampleConversation.messages[7].text="Your release notes are ready. Calendar and navigation changes come first.";
 sampleConversation.messages[9].text="You have two tasks due today.";
 sampleConversation.messages[11].text="Here are the checks for the release.";
 for(let i=0;i<6;i++)sampleConversation.messages.push({role:"user",id:"steer-"+i,text:"Please include item "+i});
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

 await click("Open Chat");await delay(550);await click("Close Jarvis");await delay(600);
 assert.equal(await run(()=>document.querySelectorAll(".orb-reply-row").length),3);
 await run(()=>document.querySelector(".orb-reply-row").click());
 await delay(900);
 const target=await run(()=>{
   const row=document.querySelector('[data-message="7"]');
   const r=row?.getBoundingClientRect();
   const feed=document.querySelector(".jv-chatscroll").getBoundingClientRect();
   return {id:document.activeElement.dataset.message, visible:r&&r.bottom>feed.top&&r.top<feed.bottom};
 });
 assert.deepEqual(target,{id:"7",visible:true});
 await click("Close Jarvis");await delay(650);
 if(process.env.JARVIS_ORB_PREVIEW)require("node:fs").writeFileSync(process.env.JARVIS_ORB_PREVIEW,(await wc.capturePage({x:910,y:310,width:350,height:355})).toPNG());
 assert.equal(await run(()=>document.querySelectorAll(".orb-reply-row").length),3);
 await delay(5500);
 assert.equal(await run(()=>document.querySelectorAll(".orb-reply-row").length),0);
 console.log("Oldest of three replies focused in Chat. Collapsed rows timed out.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
