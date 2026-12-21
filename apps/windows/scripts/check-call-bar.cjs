// A running call keeps one bar under every desktop page that has no voice screen of its own, and the bar covers nothing.
// Against the Vite preview: start `npm run dev`, then `npx electron scripts/check-call-bar.cjs`. JARVIS_CALL_PREVIEW=<folder>/
// also saves a picture of each page.
const {app,BrowserWindow}=require('electron');
const {setTimeout:delay}=require('node:timers/promises');
const {mkdtempSync,writeFileSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const assert=require('node:assert/strict');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},150000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.on("console-message",e=>{if(e.level==="error")console.error(e.message);});
 wc.setFrameRate(30);
 if(process.argv.includes("--dist"))await win.loadFile(join(__dirname,"../dist/index.html"));else await win.loadURL("http://127.0.0.1:5178/");
 async function run(fn,arg){return wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');}
 async function click(label,scope="body"){
   for(let i=0;i<80;i++){
     if(await run(([name,scope])=>{const b=[...document.querySelectorAll(scope+' button')].find(x=>x.getAttribute('aria-label')===name||x.textContent.trim()===name);if(!b)return false;b.click();return true;},[label,scope]))return;
     await delay(50);
   }
   throw Error('Missing button '+label);
 }
 const picture=async name=>{if(process.env.JARVIS_CALL_PREVIEW)writeFileSync(process.env.JARVIS_CALL_PREVIEW+name+'.png',(await wc.capturePage()).toPNG());};
 // Bars a person can see: not inside an inert or hidden part of the page.
 const bars=()=>run(()=>[...document.querySelectorAll('.jv-vbar')].filter(b=>!b.closest('[inert],[aria-hidden=true]')&&b.getClientRects().length).length);
 const go=async page=>{await click(page,'.jv-rail');await delay(500);};
 const until=async(test,what)=>{for(let i=0;i<200;i++){if(await run(test))return;await delay(50);}throw Error('Timed out: '+what);};

 await click("Open Chat");await click("Expand to full app");await delay(900);
 await go("Home");
 await until(()=>!!document.querySelector('.jv-dock [data-slot=voice]'),'Home composer');
 await run(()=>document.querySelector('.jv-dock [data-slot=voice]').click());await until(()=>!!document.querySelector('.jv-ic-voice'),'Interactive inline voice');
 assert(await run(()=>!!document.querySelector('.jv-ic-voice')&&!document.querySelector('.voice-dock')&&!document.querySelector('.voice-live-caption')&&!!document.querySelector('.jv-dock textarea')),"Interactive Voice stays inline above composer with no side rail or duplicate caption");
 assert.equal(await bars(),0,"Chat shows inline voice, not a call bar");
 await click("Manual");
 await until(()=>!!document.querySelector('.voice-view'),'Manual voice dock');
 assert(await run(()=>!!document.querySelector('.voice-view')),"switching to Manual mid-call keeps voice active in VoiceDock");
 assert.equal(await bars(),0,"Chat shows the voice screen, not a bar");
 await until(()=>!!document.querySelector('[data-dock=expanded] .jv-chat:not([inert])'),"active thread");
 await delay(1100);await picture('chat-voice');
 await run(()=>document.querySelector('.voice-resize').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})));
 await delay(120);
 const width=await run(()=>document.querySelector('.voice-dock').offsetWidth);
 assert.equal(width,312);
 await click("Compact Voice");await delay(100);
 assert(await run(()=>!!document.querySelector('[data-dock=compact]')));
 await delay(500);await picture("compact");
 await click("Mute microphone",".voice-dock");
 await click("Show side panel");await delay(450);
 await click("Open sample report");await until(()=>!!document.querySelector('.context-tile iframe'),"result beside Voice");
 await until(()=>document.querySelector('.context-tile section[data-render-status]')?.dataset.renderStatus==='ready','report ready');
 await click("Hide Voice panel");await delay(200);
 assert(await run(()=>!!document.querySelector('.voice-pill [aria-label="Unmute microphone"]')&&!!document.querySelector('.context-tile iframe')));
 await picture('hidden-call');
 await click("Restore Voice panel");
 await click("Hide side panel");await delay(500);
 assert.equal(await run(()=>document.querySelector('.voice-dock').offsetWidth),width);
 await click("Unmute microphone",".voice-dock");

 for(const page of ["Home","Notes","Tasks","Calendar","Search","Health","Settings"]){
   await go(page);
   await until(()=>!!document.querySelector('.desktop-call'),page+' call bar');
   assert.equal(await bars(),1,page+" shows one call bar");
   assert(await run(()=>!document.querySelector('.jv-dock')),page+" hides the composer during the call");
   // The bar has its own room under the page: nothing of the page lies under it.
   assert(await run(()=>{const bar=document.querySelector('.desktop-call').getBoundingClientRect(),page=document.querySelector('.desktop-columns').getBoundingClientRect();
     return bar.top>=page.bottom-1&&bar.bottom<=innerHeight+1;}),page+" bar covers the page");
   await picture(page.toLowerCase());
 }
 // One bar for the window: the same element on every page, so its focus and state survive navigation.
 await run(()=>{window.callBar=document.querySelector('.desktop-call');});
 await click("Mute microphone",'.desktop-call');await delay(100);
 await go("Notes");await go("Calendar");
 assert(await run(()=>document.querySelector('.desktop-call')===window.callBar),"the bar is drawn again on navigation");
 assert(await run(()=>document.querySelector('.desktop-call [aria-pressed=true]')?.getAttribute('aria-label')==="Unmute microphone"),"mute is kept");
 await click("Unmute microphone",'.desktop-call');

 // Chat beside the page draws the voice screen itself; closing it brings the bar back.
 await go("Notes");
 await click("Open Chat beside page");await delay(500);
 assert.equal(await bars(),0,"Chat beside page shows the voice screen, not a bar");
 assert(await run(()=>!!document.querySelector('.jv-page-chat .voice-view')));
 await picture('notes-beside');
 await click("Hide Chat beside page");await delay(400);
 assert.equal(await bars(),1);

 // A narrow window.
 win.setContentSize(760,640);await delay(500);
 assert.equal(await bars(),1);
 assert(await run(()=>{const bar=document.querySelector('.jv-vbar').getBoundingClientRect();return bar.left>=0&&bar.right<=innerWidth;}),"bar fits a narrow window");
 await picture('notes-narrow');
 win.setContentSize(1280,840);await delay(300);

 // Open voice returns to the voice screen of the same call.
 await click("Open voice",'.desktop-call');await delay(600);
 assert(await run(()=>!!document.querySelector('.full-chat-main[data-chat=true] .voice-view')),"Open voice shows the voice screen");
 assert.equal(await bars(),0);

 // Ending from the bar gives the keyboard back, and the composer returns on Home.
 await go("Settings");
 await run(()=>document.querySelector('.desktop-call .is-end').focus());
 await run(()=>document.querySelector('.desktop-call .is-end').click());await delay(300);
 assert.equal(await bars(),0,"End removes the bar");
 assert(await run(()=>!!document.activeElement&&document.activeElement!==document.body),"focus is kept after End");
 await go("Home");
 assert(await run(()=>!!document.querySelector('.jv-dock')),"the composer comes back after the call");
 console.log("Call bar on every page, beside Chat, narrow window, Open voice and End passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
