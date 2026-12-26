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
  contextBridge.exposeInMainWorld("verified",(key,shownNote)=>{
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
      case "calendar":return Array.isArray(results.calendar)&&!!find(".calendar-grid")&&!find(".jv-calendar-page [role=alert]")&&
        (!results.calendar.length||[...document.querySelectorAll(".calendar-day span")].some(e=>results.calendar.includes(e.textContent)));
      case "treeNote":
      case "note":{
        const body=shownNote?.replaceAll("\r\n","\n");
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
  // This hidden read-only harness represents a visible widget without showing OS notifications.
  const widgetListeners=new Set();
  const ipcRenderer={
    on(channel,listener){if(channel==="app:widget-reply")widgetListeners.add(listener);},
    removeListener(channel,listener){if(channel==="app:widget-reply")widgetListeners.delete(listener);},
    send(channel,kind,id,collapsed){
      if(channel==="app:notify"&&kind==="reply"&&collapsed)
        for(const listener of widgetListeners)listener({},id);
    },
    async invoke(channel,op,input){
    if(channel==="owner:load-library-drafts")return {lease:"test",data:{format:1,notes:[],tasks:[]}};
    if(channel==="owner:account")return real.invoke(channel);
    if(channel==="owner:appearance"){
      const r=await real.invoke(channel,op);
      if(r.data)results.appearance=r.data.effective;
      return r;
    }
    if(channel==="widget:full-app")return true;
    if(channel==="owner:workspace"&&op==="homeBrief")return {text:"One\nTwo\nThree\nFour",maxVisibleLines:2,state:"generated",unavailableSources:[]};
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
  // The editor's Markdown is a page property, which the preload's isolated world cannot see, so it is read here.
  const noteEditor={treeNote:'.jv-notes-page .jv-note-editor',note:'.search-panel[data-origin="Health"] .jv-note-editor'};
  const check=key=>wait(()=>window.verified(key,noteEditor[key]&&document.querySelector(noteEditor[key])?.noteMarkdown));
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
    // A folder row selects the folder; the twist before it opens the branch.
    const folder=()=>document.querySelector('.jv-notes-page [aria-label="Folder: '+path+'"]');
    if (!await wait(folder)) throw Error("Missing nested folder");
    if (folder().ariaExpanded!=="true") folder().parentElement.querySelector('button.jv-lib-twist')?.click();
    folder().click();
  }
  const file=()=>document.querySelector('.jv-lib-notes button[data-record-id]');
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
  await w.loadFile(join(__dirname,`../release/Jarvis-win32-${require("./windows-arch.cjs")()}/resources/app.asar/dist/index.html`));
  if(process.env.JARVIS_SETTINGS_AUDIT==="1"){
    const fields=require("node:module").stripTypeScriptTypes(readFileSync(join(__dirname,"../src/ui/settings-fields.ts"),"utf8")).replace(/^export /gm,"");
    const audit=await wc.executeJavaScript("(async()=>{"+fields+`
      const report=await window.jarvisWindow.workspace("settings");
      const known=Object.values(fieldsFor(report)).flat();
      const missing=known.filter(f=>getPath(report.settings,f.path)===undefined).map(f=>f.path);
      const empty=known.filter(f=>f.kind==="choice"&&!optionsFor(f,report,{}).length).map(f=>f.path);
      const extras=[];
      for(const group of Object.keys(report.settings)){
        if(["roles","appearance","location"].includes(group))continue;
        const fields=known.filter(f=>f.path.startsWith(group+"."));
        if(!fields.length){extras.push(group);continue;}
        for(const key of Object.keys(report.settings[group]??{})){
          const path=group+"."+key;
          if(!fields.some(f=>f.path===path||f.path.startsWith(path+".")))extras.push(path);
        }
      }
      const pause=()=>new Promise(r=>setTimeout(r,100));
      const press=async(name,selector="button")=>{
        for(let i=0;i<80;i++){
          const b=[...document.querySelectorAll(selector)].find(b=>b.ariaLabel===name||b.innerText===name);
          if(b){b.click();await pause();return;}
          await pause();
        }
        throw Error("Missing settings navigation");
      };
      await press("Open Chat");await press("Expand to full app");await press("Home");
      const brief=()=>document.querySelector("#daily-brief-text");
      await press("Read full brief");
      const height=brief().offsetHeight;
      await press("Show less");
      const sampleBrief=height>brief().offsetHeight&&getComputedStyle(brief()).webkitLineClamp==="2";
      await press("Settings");
      const mismatch=[];
      for(const [group,fields] of Object.entries(fieldsFor(report))){
        if(group==="Role models"||group==="Models"){
          await press("Models",'[aria-label="Settings categories"] button');await press("Assignments",'[aria-label="Model settings"] button');
          const show=[...document.querySelectorAll("button")].find(b=>b.innerText==="Show"&&b.ariaExpanded==="false");
          if(show){show.click();await pause();}
        }
        else await press(group,'[aria-label="Settings categories"] button');
        const controls=[...document.querySelectorAll(".settings-fields :is(select,input,textarea)")];
        for(const field of fields){
          const el=controls.find(c=>c.closest("label")?.firstChild?.textContent===field.label);
          const value=getPath(report.settings,field.path);
          if(!el||el.matches(":disabled")||!el.getClientRects().length||
             (field.kind==="toggle"?el.checked!==value:el.value!==String(value??""))||
             (field.kind==="number"&&(el.min!==String(field.min??"")||el.max!==String(field.max??"")||!el.validity.valid))||
             (field.kind==="choice"&&!optionsFor(field,report,{}).every(v=>[...el.options].some(o=>o.value===v))))
            mismatch.push(field.path);
        }
      }
      const profile=(await window.jarvisWindow.appearance()).data;
      await press("Appearance",'[aria-label="Settings categories"] button');
      await press("Individual cards","summary");
      const appearanceFields=Object.keys(profile.options.fields).filter(k=>k!=="app-icon"&&(k!=="card-glow-color"||profile.effective["card-glow"]==="custom")).length;
      const controls=[...document.querySelectorAll(".appearance-field :is(input,select,button[data-colour])")];
      const presets=[...document.querySelectorAll(".appearance-presets button")];
      const accents=[["Primary colour","accent"],["Secondary colour","accent-secondary"]];
      const appearance=controls.length===appearanceFields&&controls.every(c=>c.getClientRects().length&&!c.matches(":disabled"))&&
        accents.every(([label,key])=>controls.find(c=>c.dataset.colour===label)?.dataset.value===profile.effective[key]?.toUpperCase())&&
        presets.length===profile.options.orbPresets.length&&presets.every((p,i)=>p.querySelector("img").naturalWidth>0&&
          (p.ariaPressed==="true")===(profile.options.orbPresets[i].id===profile.effective["app-icon"]));
      return {count:known.length,missing,empty,extras,mismatch,sampleBrief,appearance,appearanceFields,rendered:controls.length,orbs:presets.length};
    })()`);
    console.log(audit);finish(audit.missing.length||audit.empty.length||audit.extras.length||audit.mismatch.length||!audit.sampleBrief||!audit.appearance?1:0);return;
  }
  const result=await wc.executeJavaScript("("+inspect.toString()+")("+(process.env.JARVIS_LIVE_ORB==="1")+")");
  console.log(result);finish(Object.values(result).every(v=>v===true)?0:1);
}).catch(()=>{console.error("Unable to complete signed-in read check.");finish(1);});
