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
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},45000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 await win.loadFile(join(__dirname,'../release/Jarvis-win32-x64/resources/app.asar/dist/index.html'));
 async function run(fn,arg){return wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');}
 async function click(label){
   for(let i=0;i<80;i++){
     if(await run(name=>{const b=[...document.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')===name||x.textContent.trim()===name);if(!b)return false;b.click();return true;},label))return;
     await delay(50);
   }
   throw Error('Missing button '+label);
 }

 await click("Open Chat");await click("Expand to full app");await delay(750);
 await click("Home");await delay(600);

 assert(await run(()=>!document.querySelector('.nav-back') &&
    !!document.querySelector('.window-titlebar [aria-label="Return to widget"]') &&
    !document.querySelector('.full-heading-actions > span')));
 assert(await run(()=>{const el=s=>document.querySelector(s).getBoundingClientRect(),a=el('.overview-scroll');return a.top<=el('.full-chat-heading').top+1&&a.bottom>el('.chat-composer').bottom}));
 const max=()=>run(()=>document.querySelector('.full-chat-app').classList.contains('is-maximized'));
 async function toggle(count){
   const before=await max();
   const coords=await run(()=>{const r=document.querySelector('.window-titlebar').getBoundingClientRect();return {x:Math.round(r.x+r.width*.65),y:Math.round(r.y+20)}});
   for(let i=1;i<=count;i++)for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...coords,button:'left',clickCount:i});
   await delay(550);
   assert.notEqual(await max(),before);
 }
 await toggle(1); await toggle(2);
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
 await click('Factory');await delay(500);
 assert(await run(()=>document.querySelector('.factory-lane').dataset.stage==='backlog'));
 console.log('Home overlap, single/double caption toggle, graph motion, Backlog passed.');
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});