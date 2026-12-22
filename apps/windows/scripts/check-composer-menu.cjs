const {app,BrowserWindow}=require('electron');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},45000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 await win.loadURL("http://127.0.0.1:5178/");
 const delay=ms=>new Promise(r=>setTimeout(r,ms));
 await delay(900);
 async function click(name){await wc.executeJavaScript('document.querySelector(\'button[aria-label="'+name+'"]\').click()');await delay(450);}
 await click("Open Chat");
 for(const surface of ["widget","desktop"]){
   if(surface==="desktop")await click("Expand to full app");
   await wc.executeJavaScript("window.jarvisWindow={onMediaStop:()=>()=>{}};true");
   await click("Add to conversation");
   const rect=await wc.executeJavaScript(`(()=>{
     const menu=document.querySelector('.jv-dock__menu'),rect=menu.getBoundingClientRect();
     const icons=[...menu.querySelectorAll('button svg')].map(i=>i.getBoundingClientRect().left);
     if(icons.length!==6||Math.max(...icons)-Math.min(...icons)>1)throw Error("Misaligned icons: "+menu.innerText.replace(/\\n/g,", "));
     for(const b of menu.querySelectorAll('button')){
       const r=b.getBoundingClientRect();
       if(!b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)))throw Error("Clipped item");
     }
     return {x:Math.floor(rect.left)-8,y:Math.floor(rect.top)-8,width:Math.ceil(rect.width)+16,height:Math.ceil(rect.height)+62};
   })()`);
   if(process.env.JARVIS_MENU_PREVIEW)require("node:fs").writeFileSync(process.env.JARVIS_MENU_PREVIEW+"-"+surface+".png",(await wc.capturePage(rect)).toPNG());
   await wc.executeJavaScript("delete window.jarvisWindow");
   await click("Add to conversation");
 }
 console.log("Aligned, visible attachment menu passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
