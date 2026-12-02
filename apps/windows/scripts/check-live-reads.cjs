// Explicitly opt in with JARVIS_LIVE_READS=1. Uses the normal Windows owner service.
// No persisted test turns, preference retries, visit writes or screenshots.
const {app,BrowserWindow}=require("electron");
const {join}=require("node:path");
const {mkdtempSync,readFileSync,writeFileSync,unlinkSync,rmdirSync}=require("node:fs");
const {tmpdir}=require("node:os");
if(process.env.JARVIS_LIVE_READS!=="1")throw Error("Set JARVIS_LIVE_READS=1 to check signed-in reports.");
const userData=join(app.getPath("appData"),"@jarvis","windows");
app.setPath("userData",userData);
app.disableHardwareAcceleration();

// Reuse the renderer API shape but only forward the named read operations.
// Even GET preferences is excluded because it normally flushes the local outbox.
function readBridge(){
  const {contextBridge,ipcRenderer:real}=require("electron");
  const results={};
  let held=true,hidden=[];
  contextBridge.exposeInMainWorld("resumeHistory",()=>{
    held=false;
    const shown=[...document.querySelectorAll("[data-message]")].map(e=>e.dataset.message);
    return hidden.length===2&&hidden.every(id=>!shown.includes(id));
  });
  contextBridge.exposeInMainWorld("verified",key=>{
    const root=document.documentElement,find=s=>document.querySelector(s);
    const p=results.appearance;
    switch(key){
      case "appearance":return !!p && root.dataset.orb===p["app-icon"] &&
        root.dataset.theme===(p.theme==="system"?(matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"):p.theme) &&
        root.style.getPropertyValue("--amber")===p.accent && root.style.getPropertyValue("--secondary")===p["accent-secondary"];
      case "chat":return !!results.message&&[...document.querySelectorAll("[data-message]")].some(e=>e.dataset.message===results.message);
      case "orbTarget":return !!results.reply&&document.activeElement.dataset.message===results.reply;
      case "caughtUp":{
        const shown=[...document.querySelectorAll("[data-message]")].map(e=>e.dataset.message);
        return hidden.length===2&&hidden.every(id=>shown.filter(s=>s===id).length===1);
      }
      case "draft":return typeof results.draft==="string"&&find('.chat-composer textarea')?.value===results.draft;
      case "calendar":return Array.isArray(results.calendar)&&!!find(".calendar-grid")&&!find(".desktop-calendar [role=alert]")&&
        (!results.calendar.length||[...document.querySelectorAll(".calendar-day span")].some(e=>results.calendar.includes(e.textContent)));
      case "treeNote":
      case "note":{
        const body=find(key==="treeNote"?'.desktop-record .body-field textarea':'.search-panel[data-origin="Health"] textarea')?.value;
        return !!body&&!!results.note?.sha&&results.note.content.replaceAll("\r\n","\n").endsWith(body);
      }
      case "trainingTargets":
      case "nutritionTargets":{
        const response=results[key];
        return !!response&&Object.keys(response.targets).length>0&&Object.entries(response.targets).every(([k,v])=>{
          const field=find('input[name="'+CSS.escape(k)+'"]');
          return field&&field.value===String(v??"")&&field.min===String(response.bounds[k].min)&&field.max===String(response.bounds[k].max);
        });
      }
      case "trainingForm":{
        const form=find(".health-capture");
        if(!form||!results.workouts||!results.lifts)return false;
        const options=[...form.querySelectorAll("select option")].map(e=>e.value);
        const labels=[...form.querySelectorAll(".lift-recent button")].map(e=>e.textContent);
        return !!form.querySelector("[name=time]")&&results.workouts.every(w=>options.includes(w.id))&&
          results.lifts.every(l=>labels.includes(l.exerciseName));
      }
      case "location":{
        const card=find('[data-settings-category="Location"] .insight-card');
        return !!results.location&&!!card&&card.innerText.includes(results.location.city||"Unavailable");
      }
      case "empty":return results.empty;
      default:return false;
    }
  });
  const ipcRenderer={on(){},removeListener(){},send(){},async invoke(channel,op,input){
    if(channel==="owner:load-library-drafts")return {lease:"test",data:{format:1,notes:[],tasks:[]}};
    if(channel==="owner:account")return real.invoke(channel);
    if(channel==="owner:appearance"){
      const r=await real.invoke(channel,op);
      if(r.data)results.appearance=r.data.effective;
      return r;
    }
    if(channel==="widget:full-app")return true;
    if(channel!=="owner:workspace"||!["notes","note","history","draft","calendar","settings","workoutLog","healthQuery","trainingTargets","nutritionTargets"].includes(op))throw Error("Read-only check");
    if(op==="healthQuery"&&!(input.source==="daily.health.lifts"&&input.lastPerExercise===true&&input.limit===5))throw Error("Unexpected query");
    if(op==="notes")input={...input,directory:"Personal/Health/Gym log"};
    if(op==="note"&&!input.path.startsWith("Personal/Health/Gym log/"))throw Error("Unexpected path");
    const delayHistory=held&&op==="history"&&!input.before;
    const probe=delayHistory&&input.limit===1;
    const r=await real.invoke(channel,op,probe?{...input,limit:3}:input);
    if(delayHistory&&held&&r.messages.length>=3){
      const delayed=r.messages.splice(-2);
      hidden=delayed.map(m=>String(m.id));
      results.reply=delayed.filter(m=>m.role==="jarvis").at(-1)?.id;
    }else if(probe)r.messages=r.messages.slice(-1);
    if(op==="note"&&r.path===input.path)results.note=r;
    if(op==="notes"&&!input.offset)results.empty=!r.notes.length;
    if(op==="history"&&!input.before&&r.messages.length)results.message=String(r.messages.at(-1).id);
    if(op==="trainingTargets"||op==="nutritionTargets")results[op]=r;
    if(op==="workoutLog")results.workouts=r.items;
    if(op==="healthQuery")results.lifts=r.items;
    if(op==="draft")results.draft=r.text;
    if(op==="settings")results.location=r.settings.location;
    if(op==="calendar")results.calendar=r.events.map(e=>e.subject);
    return r;
  }};
  return {contextBridge,ipcRenderer};
}

async function inspect(collapsed){
  const pause=()=>new Promise(r=>setTimeout(r,100));
  const wait=async test=>{for(let i=0;i<240;i++){if(test())return true;await pause();}return false;};
  async function press(label){
    const b=()=>[...document.querySelectorAll("button")].find(e=>e.ariaLabel===label||e.innerText===label);
    if(!await wait(b))throw Error("Missing control");
    b().click();await pause();
  }
  if(!await window.jarvisWindow.account())return {account:"signed out"};
  const check=key=>wait(()=>window.verified(key));
  await press("Open Chat");
  const [appearance,widgetChat,draft]=await Promise.all(["appearance","chat","draft"].map(check));
  if(collapsed){
    await press("Close Jarvis");
    const released=window.resumeHistory();
    const bubble=await wait(()=>document.querySelector(".orb-reply-row"));
    if(bubble)[...document.querySelectorAll(".orb-reply-row")].at(-1).click();
    return {released,bubble,focused:bubble&&await check("orbTarget"),catchUp:bubble&&await check("caughtUp")};
  }
  const catchUp=window.resumeHistory()&&await check("caughtUp");
  await press("Expand to full app");await press("Chat");
  const desktopChat=await check("chat");
  await press("Notes");
  for (const path of ["Personal","Personal/Health","Personal/Health/Gym log"]) {
    const folder=()=>document.querySelector('.vault-tree [aria-label="Folder: '+path+'"]');
    if (!await wait(folder)) throw Error("Missing nested folder");
    if (folder().ariaExpanded!=="true") folder().click();
  }
  const file=()=>document.querySelector('.vault-tree [aria-label="Folder: Personal/Health/Gym log"] + .vault-branch > button[data-record-id]');
  if (!await wait(file)) throw Error("Missing nested note");
  file().click();
  const treeNote=await check("treeNote");
  await press("Calendar");
  const calendar=await check("calendar");
  await press("Health");
  const row=()=>[...document.querySelectorAll("h2")].find(e=>e.innerText==="Gym notes")?.parentElement.querySelector("button");
  let healthNote=false;
  if(await wait(()=>row()||window.verified("empty"))&&row()){
    row().click();
    healthNote=await check("note");
    await press("Close details");
    healthNote=healthNote&&!!row()&&!document.querySelector(".search-panel");
  }
  await press("Log lift");
  const trainingForm=await check("trainingForm");
  await press("Close entry");
  await press("Settings");await press("Location");
  const location=await check("location");
  await press("Training targets");const trainingTargets=await check("trainingTargets");
  await press("Nutrition targets");const nutritionTargets=await check("nutritionTargets");
  return {appearance,widgetChat,draft,catchUp,desktopChat,treeNote,calendar,healthNote,trainingForm,location,trainingTargets,nutritionTargets};
}

const temp=mkdtempSync(join(tmpdir(),"jarvis-read-check-"));
const preload=join(temp,"read.cjs");
function finish(code){
  try{unlinkSync(preload);rmdirSync(temp);}catch{}
  app.exit(code);
}
setTimeout(()=>{console.error("Read check timed out");finish(1);},180000).unref();
app.whenReady().then(async()=>{
  const {registerOwnerService}=await import("../electron/owner-service.mjs");
  const bridge=readFileSync(join(__dirname,"../electron/preload.cjs"),"utf8");
  const first='const { contextBridge, ipcRenderer } = require("electron");';
  if(!bridge.startsWith(first)||bridge.slice(first.length).includes("require("))throw Error("Review preload changes");
  writeFileSync(preload,"const {contextBridge,ipcRenderer}=("+readBridge.toString()+")();\n"+bridge.slice(first.length));
  const w=new BrowserWindow({show:false,width:1360,height:940,webPreferences:{partition:"live-check",sandbox:true,offscreen:true,backgroundThrottling:false,preload}});
  const wc=w.webContents;
  wc.setWindowOpenHandler(()=>({action:"deny"}));
  wc.on("will-navigate",e=>e.preventDefault());
  registerOwnerService({userData,owns:e=>e.sender===wc&&e.senderFrame===wc.mainFrame,send(){},resetPanel(){},artifacts:{clear(){}}});
  await w.loadFile(join(__dirname,"../release/Jarvis-win32-x64/resources/app.asar/dist/index.html"));
  const result=await wc.executeJavaScript("("+inspect.toString()+")("+(process.env.JARVIS_LIVE_ORB==="1")+")");
  console.log(result);finish(Object.values(result).every(v=>v===true)?0:1);
}).catch(()=>{console.error("Unable to complete signed-in read check.");finish(1);});
