const {app,BrowserWindow}=require('electron');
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
 const events=JSON.parse(require('node:fs').readFileSync(process.env.JARVIS_SPEECH_EVENTS,'utf8'));
 assert(events.at(-1)?.type==="final");
 async function check(events){
   const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
   const {default:React}=await import(dep('react'));
   const {default:dom}=await import(dep('react-dom_client'));
   const {usePreviewChat}=await import('/src/chat/usePreviewChat.ts');
   const {ChatComposer}=await import('/src/chat/ChatComposer.tsx');
   const pause=()=>new Promise(r=>setTimeout(r,60));
   let callback,id,sends=0,server;
   window.jarvisWindow=new Proxy({
     onDictationEvent:fn=>{callback=fn;return ()=>{}},
     startDictation:async key=>{id=key},
     stopDictation:async(key,accept)=>{if(accept)callback({...events.at(-1),id:key})},
     workspace:async(op,input)=>{
       if(op==="history")return {messages:[],nextCursor:null};
       if(op==="writeDraft")return server={text:input.text,revision:server.revision+1};
       if(op==="draft")return server;
       throw Error(op);
     },
     sendChat:async()=>{sends++},resumeChat:async()=>false
   },{get:(o,key)=>o[key]??(String(key).startsWith("on")?()=>()=>{}:async()=>{})});
   const tasks=[];
   // The dock of the widget and of the full window, then the ask field of the mini bar.
   for(const [full,bar] of [[false,false],[true,false],[false,true]]){
     const host=document.createElement("div");document.body.append(host);
     const root=dom.createRoot(host);
     const original="Plan: replace. Thanks";
     server={text:original,revision:1};
     function Test(){
       const chat=usePreviewChat(tasks,"sample");
       return React.createElement(ChatComposer,{chat,full,bar,reduced:true,composer:React.useRef(null),onVoice:()=>{}});
     }
     root.render(React.createElement(Test));
     const input=()=>host.querySelector("textarea");
     const press=async label=>{host.querySelector('[aria-label="'+label+'"]').click();await pause();};
     for(let i=0;i<60&&input()?.value!==original;i++)await pause();
     if(input().value!==original)throw Error("Draft not ready");
     input().setSelectionRange(6,13);
     await press("Start dictation");
     callback({id,type:"partial",text:"cancelled"});await pause();
     await press("Cancel dictation");
     callback({id,type:"final",text:"late"});await pause();
     if(input().value!==original||input().selectionStart!==6||input().selectionEnd!==13)throw Error("Cancel lost selection");
     await press("Start dictation");
     for(const event of events.slice(0,-1))callback({...event,id});
     await pause();
     if(!input().readOnly||input().value===original)throw Error("Partial missing");
     await press("Use dictation text");
     const dictated=events.at(-1).text;
     if(input().readOnly||input().value!=="Plan: "+dictated+". Thanks"||input().selectionStart!==6+dictated.length)
       throw Error("Insertion failed");
     Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input(),"Corrected draft");
     input().dispatchEvent(new Event("input",{bubbles:true}));await pause();
     if(input().value!=="Corrected draft"||sends)throw Error("Correction failed");
     root.unmount();host.remove();
   }
 }
 await wc.executeJavaScript("("+check.toString()+")("+JSON.stringify(events)+")");
 console.log("Widget and desktop dictation, selection, cancellation, late events and correction passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
