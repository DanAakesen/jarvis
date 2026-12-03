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
 const title="Route to the station";
 sampleConversation.messages.push({id:"route",role:"assistant",text:"Here are your walking directions.",blocks:[{
   version:1,type:"view",title,id:crypto.randomUUID(),summary:title,source:{label:"Jarvis",issuedAt:new Date().toISOString()},
   data:{view:{version:1,title,renderer:"map",source:{id:"now",status:"complete"},data:{lookupId:crypto.randomUUID(),
     request:{query:"Vejle Station",mode:"walking",arriveBy:"2026-12-10T09:00:00Z",bufferMinutes:10}}}}
 }]});
 })()`);
 async function run(fn,arg){return wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');}
 async function click(label){
   for(let i=0;i<80;i++){
     if(await run(name=>{const b=[...document.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')===name||x.textContent.trim()===name);if(!b)return false;b.click();return true;},label))return;
     await delay(50);
   }
   throw Error('Missing button '+label);
 }

 await click("Open Chat");await delay(1200);
 assert(await run(()=>{
   const f=document.querySelector(".map-result");
   return f&&f.scrollWidth<=f.clientWidth+1&&f.querySelector('[aria-pressed="true"]').textContent==="Walk"&&f.querySelector('[type=submit]').disabled;
 }));
 await run(()=>{
   const input=document.querySelector('[aria-label="Map origin"]');
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"Vejle Bibliotek");
   input.dispatchEvent(new Event("input",{bubbles:true}));
 });
 await delay(180);
 await click("Expand to full app");await delay(800);
 assert.equal(await run(()=>document.querySelector('[aria-label="Map origin"]').value),"Vejle Bibliotek");
 assert(await run(()=>!document.querySelector('.map-result [type=submit]').disabled));
 if(process.env.JARVIS_MAP_PREVIEW)require("node:fs").writeFileSync(process.env.JARVIS_MAP_PREVIEW,(await wc.capturePage()).toPNG());
 await click("Open Apple Maps");await delay(450);
 assert(await run(()=>!!document.querySelector('[aria-label="Website address"]')));
 console.log("Widget retained walking mode. Desktop accepted an origin and opened a panel tab in preview.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
