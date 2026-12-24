// Standalone, offline renderer test. No owner account, live API or installed profile.
import { build } from "vite";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import electron from "electron";
const dir=await mkdtemp(join(tmpdir(),"jarvis-results-"));
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import InlineResults from "./src/chat/InlineResults";
import {ResultNavigation} from "./src/chat/NativeResult";
const root=createRoot(document.getElementById("root"));
const id=crypto.randomUUID();
const block={version:1,id,type:"chart",title:"Activity",summary:"Sessions",source:{label:"Training",issuedAt:new Date().toISOString()},data:{xLabel:"Day",panels:[{title:"Gym",kind:"bar",unit:"sessions",series:[{name:"Training",points:[{x:"Mon",y:2},{x:"Tue",y:1}]}]}]}};
const taskId="a".repeat(64),taskVersion="b".repeat(64);
window.calls=[];
window.jarvisWindow={workspace:async op=>{
  calls.push(op);
  if(op==="resultTasks")return {items:[{id:taskId,version:window.stale?"old":taskVersion,done:false}]};
  if(op==="healthQuery")return {items:["walking","traditional_strength_training","running"].map((workout_type,id)=>({id,workout_type,workout_date:"2026-03-01",start_at:"2026-03-01T10:00:00Z"})),coverage:{hasMore:false}};
  if(op==="resultWorkouts")return {items:[{id:"w1",startedAt:"2026-03-01T10:00:00Z",muscleGroups:["Chest"]}],hasMore:false};
  throw Error("Unexpected request");
}};
window.show=kind=>{
  const data=kind==="training"?{startDate:"2026-03-01",endDate:"2026-03-02"}:{taskId,taskVersion,done:false};
  root.render(React.createElement(ResultNavigation.Provider,{value:{task:()=>calls.push("acted")}},React.createElement(InlineResults,{account:"fixture",blocks:[block],nativeResults:[{version:1,kind,blockId:id,...data}]})));
};
show("training");`;
await build({configFile:false,publicDir:false,base:"./",logLevel:"error",plugins:[{name:"fixture",resolveId(id){if(id==="fixture")return join(process.cwd(),"fixture.jsx");},load(id){if(id.endsWith("fixture.jsx"))return source;}}],build:{outDir:dir,emptyOutDir:false,rollupOptions:{input:"fixture",output:{entryFileNames:"entry.js"}}}});
await writeFile(join(dir,"index.html"),'<div id="root"></div><script type="module" src="./entry.js"></script>');
await writeFile(join(dir,"run.cjs"),`
const {app,BrowserWindow}=require("electron");
app.setPath("userData",__dirname);
app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
 const w=new BrowserWindow({show:false,webPreferences:{offscreen:true,backgroundThrottling:false}});
 w.webContents.on("console-message",e=>{if(e.level==="error")console.error(e.message)});
 await w.loadFile(__dirname+"/index.html");
 await w.webContents.executeJavaScript("("+${JSON.stringify(check.toString())}+")()");
 app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
`);
async function check(){
 const wait=()=>new Promise(r=>setTimeout(r,150));
 const click=label=>{
   const b=[...document.querySelectorAll("button")].find(el=>el.textContent.startsWith(label));
   if(!b)throw Error("Missing "+label+" in "+document.body.innerText);
   b.click();
 };
 await wait();
 if(window.calls.length)throw Error("Passive request");
 click("area");await wait();
 if(!document.querySelector("polygon"))throw Error("Chart style");
 click("Workouts");await wait();
 if(!document.querySelector("select option[value]")||!document.body.innerText.includes("Chest")||!document.body.innerText.includes("2 workouts"))throw Error("Missing training data");
 window.show("task");await wait();
 click("Check current task");await wait();
 window.stale=true;click("Complete task");await wait();
 if(window.calls.includes("acted")||!document.querySelector("[role=alert]"))throw Error("Stale action");
 window.stale=false;click("Check current task");await wait();click("Edit task");await wait();
 if(window.calls.filter(x=>x==="acted").length!==1)throw Error("Fresh action");
}
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
const result=spawnSync(electron,["--disable-gpu",join(dir,"run.cjs")],{env,stdio:"inherit",windowsHide:true,timeout:150000});
if(result.status!==0)throw result.error??Error("Result check failed");
console.log("Chart, explicit workout read, stale refusal and verified task action passed.");
