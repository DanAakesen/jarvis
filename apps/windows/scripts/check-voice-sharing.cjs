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
 wc.on("console-message",e=>{if(e.level==="error")console.error(e.message);});
 wc.setFrameRate(30);
 await win.loadURL("http://127.0.0.1:5178/");
 await wc.executeJavaScript(`(async()=>{
   const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
   const {default:React}=await import(dep('react'));
   const {default:dom}=await import(dep('react-dom_client'));

   const {usePreviewChat}=await import("/src/chat/usePreviewChat.ts");
   const {ChatView}=await import("/src/chat/ChatView.tsx");
   const host=document.createElement("div");
   host.style.cssText="position:fixed;inset:0;z-index:1000;background:#191b1e;display:grid";
   document.body.append(host);
   const root=dom.createRoot(host);
   function View(){
     const [sharing,set]=React.useState(true);
     const chat={...usePreviewChat([],null),live:true,status:"Listening",orbState:"listening",busy:false,tools:[],dispatch(){},
       levels:()=>({input:0,playback:0}),state:{draft:"",phase:"idle",voice:true,speaker:"user",input:"voice",transcript:"Open the forecast for tomorrow.",messages:[]},
       sharedTab:sharing?{id:"one",title:"Local forecast"}:null,stopSharing:()=>set(false)};
     return React.createElement(ChatView,{chat,full:true,reduced:false,backgroundMotion:true,replyTarget:null});
   }
   root.render(React.createElement(View));
 })()`);
 await new Promise(r=>setTimeout(r,1500));
 if(process.env.JARVIS_VOICE_PREVIEW)require("node:fs").writeFileSync(process.env.JARVIS_VOICE_PREVIEW,(await wc.capturePage()).toPNG());
 await wc.executeJavaScript(`
   const b=document.querySelector(".voice-sharing button");
   if(!b||b.getBoundingClientRect().bottom>innerHeight)throw Error("Missing stop sharing button");
   b.click();`);
 await new Promise(r=>setTimeout(r,200));
 if(!await wc.executeJavaScript('!!document.querySelector(".jv-chat.is-voicing")&&!document.querySelector(".voice-sharing")'))throw Error("Sharing did not stop");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
