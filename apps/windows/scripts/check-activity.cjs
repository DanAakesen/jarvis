// Run with Electron while the local Vite preview is listening on port 5178.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-route-')));
const check = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {Activity,useActivity}=await import('/src/ui/Activity.tsx');
 let feed;
 function Test(){
   feed=useActivity(null,()=>false,()=>false,()=>{});
   return React.createElement(Activity,{feed});
 }
 const root=document.body.appendChild(document.createElement("main"));
 root.className="full-chat-main";
 root.style.cssText="position:fixed;inset:0";
 DOM.createRoot(root).render(React.createElement(Test));
 async function until(test){
   for(let i=0;i<120;i++){if(test())return;await new Promise(r=>setTimeout(r,50));}
   throw Error("Timed out waiting for Activity");
 }
 await until(()=>feed?.data);
 feed.setTarget('activity:1');
 await until(()=>root.querySelector('dialog[open] [data-selected=true]')?.textContent.includes('release'));
 feed.setTarget('activity:2');
 await until(()=>root.querySelector('[data-selected=true]')?.textContent.includes('calendar'));
 feed.setTarget('activity:90');
 await until(()=>!root.querySelector('[data-selected=true]')&&root.querySelector('[role=status]')?.textContent.includes('expired'));
 return 'Selected older and newer activity by ID. Missing activity showed expiry without selecting a replacement.';
};
app.whenReady().then(async () => {
    const window = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, backgroundThrottling: false }
    });
    await window.loadURL('http://127.0.0.1:5178/');
    console.log(await window.webContents.executeJavaScript('(' + check.toString() + ')()'));
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
