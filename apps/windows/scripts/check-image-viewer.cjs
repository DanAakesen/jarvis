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
   const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
   const {default:React}=await import(dep('react'));
   const {default:dom}=await import(dep('react-dom_client'));
   const {HostedAsset}=await import('/src/chat/GeneratedResult.tsx');
   let attempts=0;
   window.jarvisWindow={
     prepareArtifact:async()=>{if(!attempts++)throw Error("private error");return {url:"./sample-image.svg"}},
     releaseArtifact:async()=>{window.released=true;}
   };
   const host=document.createElement('div');
   host.className="chat-view";host.style="position:fixed;inset:80px;width:400px;height:340px";
   document.body.append(host);
   window.testRoot=dom.createRoot(host);
   window.testRoot.render(React.createElement(HostedAsset,{id:"sample",source:"sample",kind:"attachment",title:"Sample image"}));
 })()`);
 const run=js=>wc.executeJavaScript(js);
 await delay(450);
 assert(!await run("document.body.innerText.includes('private error')"));
 await run("document.querySelector('[data-result-id=sample] button').click()");
 await delay(420);
 await run("document.querySelector('.image-preview').click()");
 await delay(320);
 assert(await run("document.querySelector('dialog.image-viewer').open"));
 await run("document.querySelector('[aria-label=\"Zoom in\"]').click()");
 await delay(180);
 assert(await run("document.querySelector('.image-viewer img').offsetWidth>400"));
 await run("document.querySelector('[aria-label=\"Fit image\"]').click()");
 await delay(160);
 assert(await run("document.querySelector('.image-viewer img').offsetWidth<=400"));
 await run("document.querySelector('[aria-label=\"Close image\"]').click();window.testRoot.unmount()");
 await delay(100);
 assert(await run("window.released"));
 console.log('Image retry, zoom, fit and release passed.');
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
