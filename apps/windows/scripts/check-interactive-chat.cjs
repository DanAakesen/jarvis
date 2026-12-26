const {app,BrowserWindow}=require('electron');
const {setTimeout:delay}=require('node:timers/promises');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const assert=require('node:assert/strict');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-ic-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Interactive Chat check timed out');app.exit(1)},100000);
// Synthetic renderer check of Chat: inline voice, remembered column widths, selection to quote, Compare and native-view hiding.
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 const target=join(__dirname,"../dist/index.html");
 await win.loadFile(target);
 async function run(fn,arg){
   try{return await wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');}
   catch(error){throw new Error('Renderer check failed in '+fn,{cause:error});}
 }
 async function click(label,scope="body"){
   for(let i=0;i<80;i++){
     if(await run(([name,scope])=>{const b=[...document.querySelectorAll(scope+' button')].find(x=>x.getAttribute('aria-label')===name||x.textContent.trim()===name);if(!b)return false;b.click();return true;},[label,scope]))return;
     await delay(50);
   }
   throw Error('Missing button '+label);
 }
 const until=async(test,what)=>{for(let i=0;i<120;i++){if(await run(test))return;await delay(50);}throw Error('Timed out: '+what);};
 async function openChat(){
   await click("Open Chat");await click("Expand to full app");await delay(700);
   await click("Chat",".jv-rail");await delay(500);
   await until(()=>!!document.querySelector('.jv-chat .jv-dock textarea'),'Chat composer');
 }
 const mode=()=>run(()=>document.querySelector('.jv-chat')?.dataset.chatMode);

 await openChat();
 assert.equal(await mode(),'synapse',"Chat is one layout");

 // The microphone stays off until Dan presses Voice.
 assert(await run(()=>!document.querySelector('.jv-ic-voice')&&![...document.querySelectorAll('button')].some(b=>b.getAttribute('aria-label')==='Mute microphone')),"No voice or live microphone before an explicit press");
 await run(()=>document.querySelector('.jv-dock [data-slot=voice]').click());
 await until(()=>!!document.querySelector('.jv-ic-voice'),'inline voice');
 assert(await run(()=>{
   const v=document.querySelector('.jv-ic-voice').getBoundingClientRect(),d=document.querySelector('.jv-dock').getBoundingClientRect();
   return !document.querySelector('.voice-dock')&&!!document.querySelector('.jv-dock textarea')&&document.querySelector('.jv-dock > .jv-ic-voice')&&v.bottom<=d.top+1&&d.top-v.bottom<160;
 }),"Voice sits inline directly above the composer, with no Voice dock");

 // Opening the browser mid-call keeps the one session and never touches the microphone again.
 await run(()=>{window.__mic=0;const md=navigator.mediaDevices;if(md){const g=md.getUserMedia?.bind(md);md.getUserMedia=(...a)=>{window.__mic++;return g?g(...a):Promise.reject(new Error('none'));};}});
 await click("Show browser");
 await until(()=>!!document.querySelector('.jv-ic-browser')&&!!document.querySelector('.jv-ic-voice'),'browser with the call');
 await click("Back to Chat");
 await until(()=>!document.querySelector('.jv-ic-browser')&&!!document.querySelector('.jv-ic-voice'),'thread with the call');
 assert(await run(()=>document.querySelector('.chat-view').dataset.voice==='true'&&window.__mic===0),"The call survives the browser and opens no microphone");
 await click("End voice and return to typing");
 await until(()=>!document.querySelector('.jv-ic-voice'),'inline voice ends');
 assert(await run(()=>![...document.querySelectorAll('button')].some(b=>b.getAttribute('aria-label')==='Mute microphone')),"Ending voice releases the microphone controls");

 // A column width Dan chose survives a reload.
 const leftWidth=()=>run(()=>document.querySelector('.jv-syn-divider[data-side=left]')?.getAttribute('aria-valuenow'));
 const initial=await leftWidth();
 await run(()=>document.querySelector('.jv-syn-divider[data-side=left]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',shiftKey:true,bubbles:true})));
 await delay(240);
 const chosen=await leftWidth();
 assert(chosen!==initial,"The keyboard resizes the sources column");
 await wc.reloadIgnoringCache();await delay(900);
 await openChat();
 assert.equal(await leftWidth(),chosen,"The column width persists after reload");

 // Selecting message text offers one quote action that fills the composer.
 assert(await run(()=>{
   const message=[...document.querySelectorAll('.jv-chatscroll [data-message]')].find(m=>(m.textContent||'').trim().length>20);
   if(!message)return false;
   message.scrollIntoView({block:'center'});
   const walker=document.createTreeWalker(message,NodeFilter.SHOW_TEXT);
   let node;while((node=walker.nextNode())&&(node.textContent||'').trim().length<12);
   if(!node)return false;
   const range=document.createRange();range.setStart(node,0);range.setEnd(node,Math.min(12,node.length));
   const sel=getSelection();sel.removeAllRanges();sel.addRange(range);
   window.__quoted=sel.toString();
   return true;
 }),"A message with selectable text exists");
 await until(()=>!!document.querySelector('.jv-quote-pill'),'quote pill');
 await run(()=>document.querySelector('.jv-quote-pill').click());
 await delay(200);
 const draft=await run(()=>document.querySelector('.jv-dock textarea').value);
 assert(draft.startsWith('> ')&&draft.includes((await run(()=>window.__quoted)).trim()),"Quote lands in the composer as a block quote");
 assert(await run(()=>!document.querySelector('.jv-quote-pill')),"Quote pill closes after use");
 await run(()=>{const t=document.querySelector('.jv-dock textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'');t.dispatchEvent(new Event('input',{bubbles:true}));});

 // Compare shows two tabs side by side; an overlay over the page area detaches the native views.
 await click("Show browser");await delay(400);
 await until(()=>!!document.querySelector('.jv-ic-browser'),'Read together browser');
 await click("Open a browser tab");
 await until(()=>!!document.querySelector('[aria-label="Website address"]'),'first tab');
 const address=async text=>{
   assert(await run(value=>{
     const field=document.querySelector('[aria-label="Website address"]');if(!field)return false;field.focus();
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,value);
     field.dispatchEvent(new Event('input',{bubbles:true}));return true;
   },text),"Address field is available");
 };
 await address("example.invalid/first");
 await click("New browser tab");await delay(300);
 await address("example.invalid/second");
 await click("Compare");await delay(500);
 assert(await run(()=>{
   const pages=document.querySelector('.jv-ic-browser__pages');
   return pages.dataset.layout==='columns'&&pages.querySelectorAll('.jv-ic-browser__tile').length===2&&[...document.querySelectorAll('[aria-label="Website address"]')].length===2;
 }),"Compare shows two panes side by side");
 assert.deepEqual((await run(()=>[...document.querySelectorAll('[aria-label="Website address"]')].map(e=>e.value))).sort(),["example.invalid/first","example.invalid/second"],"Each pane keeps its own address");

 assert(await run(()=>!document.querySelector('.jv-ic-browser').dataset.obscured),"Native views are shown while nothing overlaps");
 await run(()=>{
   const box=document.querySelector('.jv-ic-browser__pages').getBoundingClientRect(),o=document.createElement('div');
   o.id='check-overlay';o.setAttribute('role','dialog');
   o.style.cssText='position:fixed;left:'+(box.left+20)+'px;top:'+(box.top+20)+'px;width:200px;height:120px';
   document.querySelector('.full-chat-app').appendChild(o);
 });
 await until(()=>document.querySelector('.jv-ic-browser').dataset.obscured==='true','native views hide under an overlay');
 await run(()=>document.getElementById('check-overlay').remove());
 await until(()=>!document.querySelector('.jv-ic-browser').dataset.obscured,'native views return');
 await click("One tab");await delay(300);
 assert(await run(()=>document.querySelector('.jv-ic-browser__pages').dataset.layout==='single'),"One tab returns to a single pane");
 await click("Back to Chat");await delay(300);
 assert.equal(await mode(),'synapse');
 console.log("PASS: Chat inline voice, explicit microphone, remembered column width, selection to quote, two-tab Compare and native-view hiding.");
 clearTimeout(deadline);app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
