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
 await wc.executeJavaScript(`(async()=>{
   const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
   const {default:React}=await import(dep('react'));
   const {default:dom}=await import(dep('react-dom_client'));
   const source=await (await fetch("/src/chat/DesktopCalendar.tsx")).text();
   const provider=source.match(/from "([^"]*EventDraft[.]tsx[^"]*)"/)?.[1];
   const {EventDraft}=await import(provider);
   const {useEventEditor}=await import("/src/chat/DesktopCalendar.tsx");
   const pause=()=>new Promise(r=>setTimeout(r,100));
   const host=document.createElement("div");
   document.body.append(host);
   const root=dom.createRoot(host);
   let event,resolve,calls=0;
   window.jarvisWindow={workspace:async(op,input)=>{
     if(op!=="saveEvent"||input.etag!=='"first"'||input.subject!=="Changed title")throw Error("Wrong payload");
     if(!calls++)throw Error("Event changed on another device");
     return new Promise(r=>resolve=r);
   }};
   function Form({owner}) {
     event=useEventEditor(owner,"2026-12-02");
     return event.editor;
   }
   async function show(owner){
     event=null;
     root.render(React.createElement(EventDraft,{owner},React.createElement(Form,{owner})));
     for(let i=0;i<50&&!event;i++)await pause();
     if(!event)throw Error("Calendar editor did not mount");
   }
   await show("first");
   event.open({id:'sample',etag:'"first"',subject:"Original",allDay:true,start:"2026-12-02",end:"2026-12-03"});
   await pause();
   const title=host.querySelector("input");
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(title,"Changed title");
   title.dispatchEvent(new Event("input",{bubbles:true}));
   await pause();
   host.querySelector("form").requestSubmit();await pause();
   if(!host.textContent.includes("another device")||event.draft.subject!=="Changed title")throw Error("Lost conflict");
   host.querySelector("form").requestSubmit();await pause();
   if(!event.busy||!resolve)throw Error("Retry did not start");
   await show("second");
   if(event.draft)throw Error("Draft crossed accounts");
   event.create();await pause();const id=event.draft.id;
   resolve(null);await pause();
   if(event.draft.id!==id||calls!==2)throw Error("Late save erased current draft");
   root.unmount();
 })()`);
 console.log("Calendar conflict, retry and late receipt isolation passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
