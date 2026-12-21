// Run with Electron while the local Vite preview is listening on port 5178.
const { app, BrowserWindow } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-reply-toast-')));
// The real Feedback component with the same decision function the app uses; App's own state is stood in by `current`.
const setup = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {Feedback,useNotifications,notify}=await import('/src/design/Feedback.tsx');
 const {replyToastAction}=await import('/src/chat/reply-toast.mjs');
 const t=window.__t={calls:[],notify,
   current:{account:"dan",owner:"dan",messages:[{id:"r1",role:"assistant",text:"Hi"},{id:"r2",role:"assistant",text:"Again"}]}};
 t.reply=id=>notify("New reply in Chat",{source:"reply",open:()=>{
   const action=replyToastAction({toastAccount:"dan",account:t.current.account,owner:t.current.owner,messages:t.current.messages,id});
   if(action)t.calls.push({route:"chat",target:action.target});
 }});
 const library={tasks:{items:[],edits:new Set()},saving:false,toggleTask(){}};
 const feed={pending:[],decide(){},deciding:""};
 function Test(){
   t.alerts=useNotifications("dan");
   return React.createElement(Feedback,{feed,library,alerts:t.alerts});
 }
 const root=document.body.appendChild(document.createElement("main"));
 root.className="full-chat-main";
 root.style.cssText="position:fixed;inset:0";
 DOM.createRoot(root).render(React.createElement(Test));
 t.toasts=()=>[...root.querySelectorAll(".jv-feedback")];
 await new Promise(r=>setTimeout(r,150));
};
app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:900,height:700,show:false,webPreferences:{offscreen:true,sandbox:true,backgroundThrottling:false}});
 const wc=win.webContents;
 await win.loadURL(process.env.JARVIS_PREVIEW_URL||'http://127.0.0.1:5178/');
 const run=(fn,arg)=>wc.executeJavaScript('('+fn.toString()+')('+JSON.stringify(arg)+')');
 await wc.executeJavaScript('('+setup.toString()+')()');
 const until=async(fn,message,arg)=>{for(let i=0;i<100;i++){if(await run(fn,arg))return;await delay(50);}throw Error("Timed out: "+message);};
 const box=selector=>run(s=>{const r=document.querySelector(s)?.getBoundingClientRect();return r&&{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};},selector);
 const mouse=async selector=>{
   const p=await box(selector);assert(p,"Missing "+selector);
   wc.sendInputEvent({type:"mouseMove",...p});
   wc.sendInputEvent({type:"mouseDown",...p,button:"left",clickCount:1});
   wc.sendInputEvent({type:"mouseUp",...p,button:"left",clickCount:1});
   await delay(100);
 };
 const key=async(keyCode,char)=>{
   wc.sendInputEvent({type:"keyDown",keyCode});
   if(char)wc.sendInputEvent({type:"char",keyCode:char});
   wc.sendInputEvent({type:"keyUp",keyCode});
   await delay(100);
 };
 const tab=()=>key("Tab");
 const calls=()=>run(()=>window.__t.calls);
 const reset=()=>run(()=>{window.__t.calls.length=0;});
 const showReply=async id=>{await run(i=>window.__t.reply(i),id);await until(()=>!!document.querySelector(".jv-feedback-open"),"reply toast");};
 const none=()=>until(()=>!window.__t.toasts().length,"toast to close");
 wc.focus();

 // Mouse: the message is a labelled button that opens Chat at its reply and closes only that toast.
 await showReply("r1");
 assert.deepEqual(await run(()=>{const b=document.querySelector(".jv-feedback-open");return {text:b.textContent,title:b.title,cursor:getComputedStyle(b).cursor,type:b.tagName};}),
   {text:"New reply in Chat",title:"Open in Chat",cursor:"pointer",type:"BUTTON"});
 if(process.env.JARVIS_TOAST_PREVIEW){
   const p=await box(".jv-feedback-open");wc.sendInputEvent({type:"mouseMove",...p});await delay(200);
   fs.writeFileSync(process.env.JARVIS_TOAST_PREVIEW,(await wc.capturePage({x:540,y:50,width:360,height:90})).toPNG());
 }
 await mouse(".jv-feedback-open");
 await none();
 assert.deepEqual(await calls(),[{route:"chat",target:"r1"}]);

 // Dismiss stays independent for mouse and keyboard.
 await reset();
 await showReply("r1");
 await mouse('[aria-label="Dismiss confirmation"]');
 await none();
 await showReply("r1");
 await tab();
 assert.equal(await run(()=>document.activeElement.className),"jv-feedback-open","Tab did not reach the message first");
 await tab();
 assert.equal(await run(()=>document.activeElement.getAttribute("aria-label")),"Dismiss confirmation");
 await key("Enter","\r");
 await none();
 assert.deepEqual(await calls(),[],"Dismiss navigated");

 // Keyboard: Enter and Space on the focused message open the reply. Focus holds the toast past its timer.
 for(const [code,char] of [["Enter","\r"],["Space"," "]]){
   await showReply("r2");
   await tab();
   assert.equal(await run(()=>document.activeElement.className),"jv-feedback-open");
   await key(code,char);
   await none();
 }
 assert.deepEqual(await calls(),[{route:"chat",target:"r2"},{route:"chat",target:"r2"}]);

 // Stale target: the reply is gone, so Chat opens with no target.
 await reset();
 await showReply("r1");
 await run(()=>{window.__t.current.messages=[window.__t.current.messages[1]];});
 await mouse(".jv-feedback-open");
 await none();
 assert.deepEqual(await calls(),[{route:"chat",target:null}]);

 // Another account is signed in now: the click does nothing.
 await reset();
 await showReply("r2");
 await run(()=>{window.__t.current.account="other";});
 await mouse(".jv-feedback-open");
 await none();
 assert.deepEqual(await calls(),[]);
 await run(()=>{window.__t.current.account="dan";});

 // Other toasts keep their own behaviour and are not buttons.
 await run(()=>{const {notify,calls}=window.__t;notify("Saved.");notify("Could not save.",{error:true});notify("Task done.",{undo:()=>calls.push("undo")});});
 await until(()=>window.__t.toasts().length===3,"three toasts");
 assert.deepEqual(await run(()=>({buttons:document.querySelectorAll(".jv-feedback-open").length,
   status:window.__t.toasts().filter(t=>t.querySelector("[role=status]")).length,alerts:document.querySelectorAll(".jv-feedback [role=alert]").length})),{buttons:0,status:2,alerts:1});
 assert.equal(await run(()=>"open" in (window.__t.alerts.history[0]||{})),false,"History kept the callback");
 await run(()=>[...document.querySelectorAll(".jv-feedback .jv-btn")].find(b=>b.textContent==="Undo").click());
 await until(()=>window.__t.toasts().length===2&&window.__t.calls[0]==="undo","undo");
 await run(()=>{for(const b of document.querySelectorAll('[aria-label="Dismiss confirmation"]'))b.click();});
 await none();

 // Already in Chat: a toast raised earlier still resolves to the same reply, and nothing is sent.
 await reset();
 await run(()=>{window.__t.current.messages=[{id:"r2",role:"assistant",text:"Again"}];});
 await showReply("r2");
 await mouse(".jv-feedback-open");
 await none();
 assert.deepEqual(await calls(),[{route:"chat",target:"r2"}]);
 console.log("Reply toast opened Chat at its reply by mouse and keyboard; dismiss stayed independent; stale, other-account and other toasts behaved.");
 app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
setTimeout(()=>{console.error("Reply toast check timed out.");app.exit(1);},90000).unref();
