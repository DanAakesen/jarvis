// Run with Electron while the local Vite preview is listening on port 5178.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-route-')));
const check = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {Activity,useActivity}=await import('/src/ui/Activity.tsx');
 let feed, notified, selected, chat=0;
 const id=crypto.randomUUID();
 const row={id,title:"Review the drawings",body:"Your task is due now.",state:"new",kind:"finding",
   category:"todo",ownerRequested:true,runId:null,evidence:[{source:"todos",task:{path:"Personal.md",version:"current"}}],dueAt:new Date().toISOString()};
 window.jarvisWindow=new Proxy({
   notify:(kind,key)=>{if(kind==="reminder")notified=key;},
   workspace:async(op,input)=>{
     if(op==="activity")return {items:[],confirmations:[],running:[]};
     if(op==="findings")return {items:[{...row,createdAt:new Date().toISOString()}]};
     if(input?.id!==id)throw Error("Wrong finding");
     if(op==="finding")return {...row,state:"seen"};
     if(op==="discussFinding"){selected=input.id;return null;}
     throw Error("Unexpected operation "+op);
   }
 },{get:(o,k)=>o[k]??(String(k).startsWith("on")?()=>()=>{}:async()=>{})});
 let picked;
 const library={tasks:{items:[{id:"wrong",title:row.title,noteId:"Personal.md",version:"old"},{id:"right",title:row.title,noteId:"Personal.md",version:"current"}]}};
 function Test(){
   feed=useActivity("fixture",()=>false,()=>false,()=>{},()=>chat++,true);
   return React.createElement(Activity,{feed,library,openTask:key=>{picked=key;}});
 }
 const root=document.body.appendChild(document.createElement("main"));
 root.className="full-chat-main";
 root.style.cssText="position:fixed;inset:0";
 DOM.createRoot(root).render(React.createElement(Test));
 async function until(test){
   for(let i=0;i<120;i++){if(test())return;await new Promise(r=>setTimeout(r,50));}
   throw Error("Timed out waiting for Activity");
 }
 await until(()=>notified===id);
 feed.setTarget("reminder:"+id);
 await until(()=>root.querySelector("dialog[open] article")?.textContent.includes(row.title));
 if(selected||chat)throw Error("Opening reminder changed Chat");
 window.completeReminderTest=async()=>{
   root.querySelector("article footer button").click();
   await until(()=>picked==="right"&&feed.target===null&&!root.querySelector("dialog[open]"));
   feed.setTarget("reminder:"+id);
   await until(()=>root.querySelector("dialog[open] article footer button"));
   [...root.querySelectorAll("article footer button")].find(b=>b.textContent==="Discuss in Chat").click();
   await until(()=>selected===id&&chat===1&&!root.querySelector("dialog[open]"));
   return "Reminder dispatched, opened by occurrence, and selected only by Discuss in Chat.";
 };
 await new Promise(r=>setTimeout(r,450));
 const {x,y,width,height}=root.querySelector("dialog").getBoundingClientRect();
 return {x:Math.floor(x),y:Math.floor(y),width:Math.ceil(width),height:Math.ceil(height)};
};
app.whenReady().then(async () => {
    const window = new BrowserWindow({
        show: false,
        webPreferences: { offscreen:true, sandbox: true, backgroundThrottling: false }
    });
    await window.loadURL('http://127.0.0.1:5178/');
    const rect=await window.webContents.executeJavaScript('(' + check.toString() + ')()');
    if(process.env.JARVIS_REMINDER_PREVIEW)fs.writeFileSync(process.env.JARVIS_REMINDER_PREVIEW,(await window.webContents.capturePage(rect)).toPNG());
    console.log(await window.webContents.executeJavaScript("completeReminderTest()"));
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
