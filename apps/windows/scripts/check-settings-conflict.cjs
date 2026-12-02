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
   root.unmount();
 })()`);
 console.log("Preflight, keep, use shared, remount and mismatched receipt passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
