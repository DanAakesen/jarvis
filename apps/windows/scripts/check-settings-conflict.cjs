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
   const {DesktopSettings}=await import("/src/ui/DesktopSettings.tsx");
   const {settingsDraft}=await import("/src/ui/settingsDraft.ts");
   const controller={account:{name:"sample"},settingsBaseline:{},drafts:{settings:settingsDraft({})}};
   let shared="Before",writes=0,wrong=false;
   const report=()=>({settings:{identity:{description:shared}},credentials:[],options:{}});
   window.jarvisWindow={workspace:async(op,input)=>{
     if(op==="settings")return report();
     if(op!=="saveSettings"||Object.keys(input).join()!=="identity")throw Error("Unexpected write");
     writes++;
     if(!wrong)shared=input.identity.description;
     return report();
   }};
   const host=document.createElement("div");document.body.append(host);
   const root=dom.createRoot(host);
   function mount(key){root.render(React.createElement(DesktopSettings,{controller,key,openAppearance(){}}));}
   const wait=async f=>{for(let i=0;i<120;i++){if(f())return;await new Promise(r=>setTimeout(r,25));}throw Error("Timeout: "+f);};
   const find=s=>host.querySelector(s);
   const button=name=>[...host.querySelectorAll("button")].find(b=>b.innerText===name&&!b.disabled);
   const press=async name=>{await wait(()=>button(name));button(name).click();};
   async function type(text){
     const el=find("textarea");
     Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(el,text);
     el.dispatchEvent(new Event("input",{bubbles:true}));
     await wait(()=>controller.drafts.settings.get()["identity.description"]===text);
   }
   mount(1);await wait(()=>find("textarea"));
   await type("Windows");shared="iPhone";await press("Save changes");
   await wait(()=>button("Keep mine"));
   if(writes||find("textarea").value!=="Windows")throw Error("Overwrote conflict");
   await press("Keep mine");await press("Save changes");
   await wait(()=>shared==="Windows"&&!find(".settings-save"));
   await type("Second");shared="Shared edit";
   mount(2);await wait(()=>button("Use shared"));await press("Use shared");
   await wait(()=>find("textarea").value==="Shared edit");
   if(writes!==1)throw Error("Unwanted write");
   await type("Third");wrong=true;await press("Save changes");
   await wait(()=>find('[role=alert]'));
   if(find("textarea").value!=="Third"||!find(".settings-save"))throw Error("Receipt lost draft");
   const {HealthTargets}=await import("/src/ui/HealthTargets.tsx");
   const draft=settingsDraft({});
   const targets={dailySteps:8000,gymSessionsPerWeek:3,runSessionsPerWeek:null};
   const bounds=Object.fromEntries(Object.keys(targets).map(k=>[k,{label:k,unit:"count",min:0,max:100000}]));
   const patches=[];
   window.jarvisWindow.workspace=async(op,input)=>{
     if(op==="saveTrainingTargets"){
       patches.push(input);
       if(patches.length===1)targets.dailySteps=input.dailySteps;
       else Object.assign(targets,input);
     }else if(op!=="trainingTargets")throw Error(op);
     return {bounds,targets:{...targets}};
   };
   const health=key=>root.render(React.createElement(HealthTargets,{key,account:"sample",training:true,draft}));
   async function field(name,text){
     const el=find("[name="+name+"]");
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,text);
     el.dispatchEvent(new Event("input",{bubbles:true}));
     await wait(()=>draft.get()[name]?.text===text);
   }
   health(3);await wait(()=>find("[name=dailySteps]"));
   await field("dailySteps","9000");
   await field("gymSessionsPerWeek","");
   targets.dailySteps=7000;
   await press("Save targets");await wait(()=>button("Keep mine"));
   if(patches.length)throw Error("Training conflict overwritten");
   health(4);await new Promise(r=>setTimeout(r,100));
   await press("Keep mine");await press("Save targets");await wait(()=>find('[role=alert]'));
   if(Object.keys(draft.get()).join()!=="gymSessionsPerWeek"||patches[0].gymSessionsPerWeek!==null)throw Error("Partial target receipt lost clear");
   await press("Save targets");await wait(()=>!find(".settings-save"));
   if(targets.gymSessionsPerWeek!==null||Object.keys(patches[1]).join()!=="gymSessionsPerWeek")throw Error("Retry sent wrong fields");
   await field("runSessionsPerWeek","0");targets.runSessionsPerWeek=2;
   await press("Save targets");await press("Use shared");await wait(()=>!find(".settings-save"));
   if(patches.length!==2||find("[name=runSessionsPerWeek]").value!=="2")throw Error("Shared target changed");
   const service=window.jarvisWindow.workspace;
   window.jarvisWindow.workspace=(op,input)=>op==="settings"?Promise.resolve(report()):service(op,input);
   controller.drafts.training=draft;
   controller.drafts.settings.set({});
   Object.assign(bounds.dailySteps,{label:"Daily steps",unit:"steps"});
   Object.assign(bounds.runSessionsPerWeek,{label:"Runs per week",unit:"runs"});
   Object.assign(bounds.gymSessionsPerWeek,{label:"Gym sessions per week",unit:"sessions"});
   host.style.cssText="position:fixed;inset:0;display:flex;padding:40px;background:#191b1e;z-index:10000";
   mount(5);await press("Training targets");await wait(()=>find("[name=dailySteps]"));
   await field("dailySteps","8000");targets.dailySteps=7500;
   await press("Save targets");await wait(()=>button("Keep mine"));
   targets.dailySteps=7200;
   find('[aria-label="Refresh settings"]').click();
   await wait(()=>find(".settings-conflict")?.textContent.includes("7200"));
   if(patches.length!==2||find("[name=dailySteps]").value!=="8000")throw Error("Refresh lost edit");
   window.closeFixture=()=>root.unmount();
 })()`);
 if(process.env.JARVIS_TARGET_PREVIEW){
   await new Promise(r=>setTimeout(r,400));
   require("node:fs").writeFileSync(process.env.JARVIS_TARGET_PREVIEW,(await wc.capturePage()).toPNG());
 }
 await wc.executeJavaScript("window.closeFixture()");
 console.log("Preflight, keep, use shared, remount and mismatched receipt passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
