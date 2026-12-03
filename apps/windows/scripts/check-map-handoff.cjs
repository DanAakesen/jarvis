const {app,BrowserWindow}=require("electron");
const {mkdtempSync}=require("node:fs"),{join}=require("node:path"),{tmpdir}=require("node:os");
app.setPath("userData",mkdtempSync(join(tmpdir(),"jarvis-map-card-")));
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,webPreferences:{offscreen:true,backgroundThrottling:false}});
  win.webContents.session.webRequest.onBeforeRequest({urls:["http://127.0.0.1:5178/src/main.tsx*"]},(r,done)=>done({cancel:r.resourceType==="script"}));
  await win.loadURL("http://127.0.0.1:5178/");
  await win.webContents.executeJavaScript("("+check.toString()+")()");
  console.log("Delivered map event, ranked places, selection, exact link and expiry passed.");app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
async function check(){
  const pause=()=>new Promise(r=>setTimeout(r,25));
  async function wait(fn){for(let i=0;i<200;i++){if(fn())return;await pause();}throw Error("Timeout "+fn);}
  const source=await(await fetch("/src/main.tsx")).text();
  const dep=n=>[...source.matchAll(/from "(\/node_modules\/\.vite\/deps\/[^"]+)"/g)].map(m=>m[1]).find(url=>url.includes("/"+n+".js?"));
  const {default:React}=await import(dep("react"));const {default:dom}=await import(dep("react-dom_client"));
  const {MapResult}=await import("/src/chat/MapResult.tsx");
  let onEvent,card,opened,reads=0;
  const id=crypto.randomUUID(), place=(name,latitude,straightLineMeters)=>({name,address:name+" Street",latitude,longitude:9,straightLineMeters});
  window.jarvisWindow={onWorkspaceEvent:cb=>{onEvent=cb;return ()=>{}},openWebLink:async u=>opened=u,
    workspace:async(op,input)=>{if(op!=="sharedMap"||input.id!==id)throw Error(op);reads++;return card;}};
  const host=document.body.appendChild(document.createElement("section"));host.style.width="360px";
  const root=dom.createRoot(host);root.render(React.createElement(MapResult,{data:{lookupId:id,request:{query:"Cafe",nearby:"name"}}}));
  await wait(()=>reads===1&&onEvent);
  const jpeg=document.createElement("canvas").toDataURL("image/jpeg").split(",")[1];
  card={places:[place("First",55,190),place("Second",56,580)],jpeg,expiresAt:Date.now()+2200};
  onEvent({type:"map",id});
  await wait(()=>host.querySelector("img")?.naturalWidth);
  const places=host.querySelectorAll("ol button");
  if(places.length!==2||!places[0].textContent.includes("First"))throw Error("Lost iPhone order");
  places[1].click();await wait(()=>host.textContent.includes("580 m away"));
  host.querySelector("[type=submit]").click();await wait(()=>opened);
  if(new URL(opened).searchParams.get("coordinate")!=="56,9")throw Error("Wrong Apple Maps place");
  await wait(()=>!host.querySelector("img"));root.unmount();
}
