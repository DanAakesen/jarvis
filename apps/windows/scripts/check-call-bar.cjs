// A running call keeps Chat's composer under every desktop page that has no voice screen of its own: the same draft, + menu,
// controls and End, one of it at a time, covering nothing.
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
 // Composers a person can see: not inside an inert or hidden part of the page.
 const docks=()=>run(()=>[...document.querySelectorAll('.jv-dock')].filter(d=>!d.closest('[inert],[aria-hidden=true]')&&d.getClientRects().length).length);
 const calls=()=>run(()=>document.querySelectorAll('.desktop-call').length);
 const draft=()=>run(()=>[...document.querySelectorAll('.jv-dock textarea')].find(f=>f.getClientRects().length)?.value);
 const type=value=>run(v=>{const f=[...document.querySelectorAll('.jv-dock textarea')].find(f=>f.getClientRects().length);
   Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(f,v);f.dispatchEvent(new Event('input',{bubbles:true}));},value);
 // What the composer's + offers, read from the open menu; Escape closes it again.
 const plusMenu=async name=>{
   await until(()=>{const b=[...document.querySelectorAll('.jv-dock__plus')].find(b=>b.getClientRects().length);return !!b&&!b.disabled;},'+ enabled');
   await run(()=>[...document.querySelectorAll('.jv-dock__plus')].find(b=>b.getClientRects().length).click());
   await until(()=>!!document.querySelector('.jv-dock__menu'),'+ menu');
   await delay(250);if(name)await picture(name);
   const items=await run(()=>[...document.querySelectorAll('.jv-dock__menu [role=menuitem]')].map(b=>b.textContent.trim()+(b.disabled?' (disabled)':'')));
   await run(()=>document.querySelector('.jv-dock__menu').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));
   await until(()=>!document.querySelector('.jv-dock__menu'),'+ menu closed');
   return items;
 };
 // Focus stays where Dan left it: the rail button, not the composer that follows him.
 const go=async page=>{await run(name=>document.querySelector('.jv-rail [aria-label="'+name+'"]')?.focus(),page);await click(page,'.jv-rail');await delay(500);};
 const until=async(test,what)=>{for(let i=0;i<400;i++){if(await run(test))return;await delay(50);}throw Error('Timed out: '+what);};

 await click("Open Chat");await click("Expand to full app");await delay(900);
 await go("Home");
 await until(()=>!!document.querySelector('.jv-dock [data-slot=voice]'),'Home composer');
 await run(()=>document.querySelector('.jv-dock [data-slot=voice]').click());await until(()=>!!document.querySelector('.jv-ic-voice'),'Interactive inline voice');
 assert(await run(()=>!!document.querySelector('.jv-ic-voice')&&!document.querySelector('.voice-dock')&&!document.querySelector('.voice-live-caption')&&!!document.querySelector('.jv-dock textarea')),"Interactive Voice stays inline above composer with no side rail or duplicate caption");
 assert.equal(await calls(),0,"Chat draws its own composer");
 const offered=await plusMenu();
 assert(offered.length>=3,"Chat's + menu offers "+offered.join(", "));
 // The browser preview's sample-turn button follows its scripted turn, so it is not part of the comparison.
 const controls=()=>run(()=>[...document.querySelectorAll('.jv-dock .jv-ic-voice-controls button')].filter(b=>b.getClientRects().length).map(b=>b.getAttribute('aria-label')).filter(l=>!/sample voice turn|Listening/.test(l)));
 const chatControls=await controls();
 assert(chatControls.includes("Mute microphone")&&chatControls.includes("End voice and return to typing"),"Chat's call controls: "+chatControls.join(", "));
 await type("Typed during the call");
 await delay(1100);await picture('chat-interactive');
 await click("Manual");
 await until(()=>!!document.querySelector('.voice-view'),'Manual voice dock');
 assert(await run(()=>!!document.querySelector('.voice-view')),"switching to Manual mid-call keeps voice active in VoiceDock");
 assert.equal(await calls(),0,"Chat shows the voice screen and its own composer");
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
 assert.equal(await draft(),"Typed during the call","Manual Chat keeps the draft");

 const manual=await run(()=>!!document.querySelector('.voice-view'));
 for(const page of ["Home","Notes","Tasks","Calendar","Search","Health","Settings"]){
   await go(page);
   await until(()=>!!document.querySelector('.desktop-call .jv-dock'),page+' call composer');
   assert.equal(await docks(),1,page+" shows one composer");
   assert(await run(()=>!!document.querySelector('.desktop-call .jv-ic-voice')&&!document.querySelector('.jv-vbar')),page+" shows the composer and its voice band, not a bar");
   assert(await run(()=>!document.activeElement?.closest('.desktop-call')),page+" composer takes the keyboard from Dan");
   assert.deepEqual(await controls(),chatControls,page+" has Chat's call controls");
   assert.equal(await draft(),"Typed during the call",page+" keeps the draft");
   // The composer and its band have their own room under the page: nothing of the page lies under them.
   assert(await run(()=>{const call=document.querySelector('.desktop-call').getBoundingClientRect(),page=document.querySelector('.desktop-columns').getBoundingClientRect(),
     parts=[...document.querySelectorAll('.desktop-call .jv-dock, .desktop-call .jv-ic-voice')].map(e=>e.getBoundingClientRect());
     return call.top>=page.bottom-1&&parts.length===2&&parts.every(b=>b.top>=call.top-1&&b.left>=0&&b.right<=innerWidth&&b.bottom<=innerHeight+1);}),page+" composer covers the page or leaves the window");
   await picture(page.toLowerCase());
   assert.deepEqual(await plusMenu(page==="Notes"?"notes-menu":""),offered,page+" + menu offers Chat's actions");
 }
 // One composer for the window: the same element on every page, so its focus and state survive navigation.
 await run(()=>{window.callDock=document.querySelector('.desktop-call .jv-dock');});
 await click("Mute microphone",'.desktop-call');await delay(100);
 await go("Notes");await go("Calendar");
 assert(await run(()=>document.querySelector('.desktop-call .jv-dock')===window.callDock),"the composer is drawn again on navigation");
 assert(await run(()=>!!document.querySelector('.desktop-call [aria-label="Unmute microphone"][aria-pressed=true]')),"mute is kept");
 await click("Unmute microphone",'.desktop-call');

 // Settings to Chat and back: one draft, one call.
 await go("Settings");
 await type("Typed during the call, edited in Settings");await delay(100);
 await go("Chat");
 assert.equal(await calls(),0,"Chat draws its own composer");
 assert.equal(await docks(),1);
 assert.equal(await run(()=>!!document.querySelector('.voice-view')),manual,"Chat returns to the same call");
 assert.equal(await draft(),"Typed during the call, edited in Settings","Chat has the draft typed in Settings");
 await go("Settings");
 assert.equal(await draft(),"Typed during the call, edited in Settings");

 // Chat beside the page draws its own composer; closing it brings the shell's back.
 await go("Notes");
 await click("Open Chat beside page");await delay(500);
 assert.equal(await calls(),0,"Chat beside page draws the only composer");
 assert.equal(await docks(),1);
 assert(await run(()=>!!document.querySelector('.jv-page-chat .voice-view')));
 await picture('notes-beside');
 await click("Hide Chat beside page");await delay(400);
 assert.equal(await calls(),1);assert.equal(await docks(),1);

 // A narrow window.
 win.setContentSize(760,640);await delay(500);
 assert.equal(await docks(),1);
 assert(await run(()=>[...document.querySelectorAll('.desktop-call .jv-dock, .desktop-call .jv-ic-voice, .desktop-call button')].every(e=>{
   const b=e.getBoundingClientRect();return !b.width||(b.left>=0&&b.right<=innerWidth&&b.top>=0&&b.bottom<=innerHeight+1);})),"composer fits a narrow window");
 await picture('notes-narrow');
 await plusMenu('notes-narrow-menu');
 win.setContentSize(1280,840);await delay(300);

 // Enter sends from the page Dan is on, to the same conversation, without leaving it.
 await go("Tasks");
 await type("Sent from Tasks");
 await run(()=>document.querySelector('.desktop-call textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})));
 await delay(300);
 assert(await run(()=>document.querySelector('.desktop-page-content')?.dataset.destination==="tasks"),"sending stays on the page");
 await go("Chat");
 assert(await run(()=>[...document.querySelectorAll('.jv-chat')].some(e=>e.textContent.includes("Sent from Tasks"))),"the message is in the conversation");

 // End from another page gives the keyboard back, keeps the draft and returns Home's composer.
 await go("Settings");
 await type("Kept after End");
 await run(()=>document.querySelector('.desktop-call .jv-ic-voice__end').focus());
 await run(()=>document.querySelector('.desktop-call .jv-ic-voice__end').click());await delay(300);
 assert.equal(await calls(),0,"End removes the composer");
 assert.equal(await docks(),0);
 assert(await run(()=>!!document.activeElement&&document.activeElement!==document.body),"focus is kept after End");
 await go("Home");
 assert.equal(await docks(),1,"Home's composer comes back after the call");
 assert.equal(await draft(),"Kept after End","the draft survives End");
 console.log("Chat's composer on every page: draft, + menu, controls, mute, send, narrow window and End passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
