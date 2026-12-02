// Run with Electron while the local Vite preview is listening on port 5178.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-route-')));
const check = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {usePreviewChat}=await import('/src/chat/usePreviewChat.ts');
 let online=false,chat, sent=0, reads=0;
 const draft={text:"Keep this sample",revision:1};
 window.jarvisWindow=new Proxy({
   workspace:async op=>{
     if(op==="draft")return draft;
     if(op==="history"){
       reads++;
       if(!online)throw Error("Error invoking remote method 'owner:workspace': Error: Jarvis could not reach the server.");
       return {messages:[],nextCursor:null};
     }
     throw Error(op);
   },
   sendChat:async()=>{sent++},resumeChat:async()=>false
 },{get:(o,key)=>o[key]??(String(key).startsWith("on")?()=>()=>{}:async()=>{})});
 const tasks=[];
 function Test(){chat=usePreviewChat(tasks,'fixture');return null;}
 DOM.createRoot(document.body.appendChild(document.createElement('section'))).render(React.createElement(Test));
 async function until(test){
   for(let i=0;i<100;i++){if(test())return;await new Promise(r=>setTimeout(r,50));}
   throw Error('Refresh timed out');
 }
 await until(()=>chat?.retrySync&&chat.state.draft===draft.text);
 if(chat.error.includes('owner:'))throw Error("IPC name exposed");
 online=true;
 window.dispatchEvent(new Event('online'));
 await until(()=>!chat.error);
 online=false;window.dispatchEvent(new Event('focus'));
 await until(()=>chat.retrySync);
 online=true;chat.retrySync();
 await until(()=>!chat.error);
 if(reads<4||sent||chat.state.draft!==draft.text)throw Error('Unsafe retry');
 return 'Automatic and manual reconnect cleared history errors, retained the draft and sent nothing.';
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
