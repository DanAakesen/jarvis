// Run with Electron while the local Vite preview is listening on port 5178.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-route-')));
const check = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 let ctrl,remote={accent:"#AB1234",theme:"dark"},writes=0,offline=false;
 window.jarvisWindow=new Proxy({
   account:async()=>({name:"fixture"}),
   appearance:async()=>{if(offline)throw Error("offline");return {data:{appearance:remote,effective:remote,options:{fields:{},orbPresets:[]}}}},
   saveAppearance:async patch=>{writes++;remote={...remote,...patch};offline=true;}
 },{get:(o,k)=>o[k]??(String(k).startsWith("on")?()=>()=>{}:async()=>{})});
 const {useAppearance}=await import('/src/ui/useAppearance.ts?fixture');
 function Test(){ctrl=useAppearance();return null;}
 DOM.createRoot(document.body.appendChild(document.createElement('div'))).render(React.createElement(Test));
 async function until(test){
   for(let i=0;i<120;i++){if(test())return;await new Promise(r=>setTimeout(r,50));}
   throw Error("Timed out waiting for Activity");
 }
 await until(()=>ctrl?.profile&&ctrl.account);
 const changes={accent:"#15CBA5"};
 ctrl.baseline.accent=remote.accent;
 remote={accent:"#AB5678",theme:"light"};
 async function failed(){try{await ctrl.save(changes);return false;}catch{return true;}}
 if(!await failed()||writes)throw Error("Missed conflict");
 ctrl.baseline.accent=remote.accent;
 if(!await failed()||writes!==1)throw Error("Unverified save reported success");
 offline=false;
 await ctrl.save(changes);
 if(writes!==1||remote.theme!=="light")throw Error("Redundant write or lost unrelated edit");
 return "Conflict, unrelated edit, failed verification and safe retry passed.";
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
