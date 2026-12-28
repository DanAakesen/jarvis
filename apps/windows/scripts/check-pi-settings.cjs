const {app,BrowserWindow}=require('electron');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-pi-settings-check-')));
app.disableHardwareAcceleration();
const deadline=setTimeout(()=>{console.error('PI settings check timed out');app.exit(1)},45000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:900,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);
 await win.loadURL("http://127.0.0.1:5178/");
 await wc.executeJavaScript(`(async()=>{
   const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
   const {default:React}=await import(dep('react'));
   const {default:dom}=await import(dep('react-dom_client'));
   const {DesktopSettings}=await import("/src/ui/DesktopSettings.tsx");
   const {settingsDraft}=await import("/src/ui/settingsDraft.ts");

   const makePiState=(model,reasoningEffort,version)=>({
     model,
     reasoningEffort,
     version,
     models:["gpt-6.3-astra","claude-sonnet-5.6","gemini-4.0-fast"],
     reasoningEffortsByModel:{
       "gpt-6.3-astra":["medium","high","xhigh"],
       "claude-sonnet-5.6":["low","medium"],
       "gemini-4.0-fast":["low","high"],
     },
   });

   let piState=makePiState("gpt-6.3-astra","high","rev-1");
   let piReadMode="ok";
   let piSaveMode="ok";
   const piReads=[];
   const piWrites=[];
   let legacyChatModel="legacy-chat-a";
   const generalWrites=[];
   let backgroundState={available:false};
   const backgroundWrites=[];
   const makeBackground=(model,reasoningEffort,version)=>({
     available:true,model,reasoningEffort,version,
     models:["claude-sonnet-5.6","gemini-4.0-fast"],
     reasoningEffortsByModel:{"claude-sonnet-5.6":["low","medium"],"gemini-4.0-fast":["low","high"]},
     health:{status:model?"unknown":"degraded",...(model?{}:{reason:"no_model"}),consecutiveFailures:0,lastSuccessAt:null,lastFailureAt:null},
   });

   const settingsReport=()=>({
     settings:{jarvis:{model:legacyChatModel,reasoning:"medium"}},
     credentials:[],
     options:{
       jarvisModels:["legacy-chat-a","legacy-chat-b"],
       reasoningEfforts:["low","medium","high"],
     },
   });

   window.jarvisWindow={workspace:async(op,input={})=>{
     if(op==="settings")return settingsReport();
     if(op==="saveSettings"){
       generalWrites.push(input);
       if(input?.jarvis?.model)legacyChatModel=input.jarvis.model;
       return settingsReport();
     }
     if(op==="piSettings"){
       piReads.push(input);
       if(piReadMode==="404")throw Error("Jarvis returned HTTP 404.");
       if(piReadMode==="malformed")return {model:"gpt-6.3-astra",version:"rev-1"};
       return structuredClone(piState);
     }
     if(op==="savePiSettings"){
       piWrites.push(input);
       if(piSaveMode==="ok"){
         piState=makePiState(input.model,input.reasoningEffort,"rev-"+(piWrites.length+1));
         return structuredClone(piState);
       }
       if(piSaveMode==="conflict"){
         piState=makePiState("gemini-4.0-fast","low","rev-conflict");
         return {conflict:{error:"Version mismatch"}};
       }
       if(piSaveMode==="500"){
         throw Error("Jarvis returned HTTP 500.");
       }
       if(piSaveMode==="uncertain-applied"){
         piState=makePiState(input.model,input.reasoningEffort,"rev-applied");
         return {ok:true};
       }
       throw Error("Unexpected save mode "+piSaveMode);
     }
     if(op==="piBackgroundSettings")return structuredClone(backgroundState);
     if(op==="savePiBackgroundSettings"){
       backgroundWrites.push(input);
       if(!backgroundState.available)return {conflict:{error:"PI has no model of its own while the current route serves."}};
       backgroundState=makeBackground(input.model,input.reasoningEffort,"rev-b"+(backgroundWrites.length+1)+".e1");
       return structuredClone(backgroundState);
     }
     throw Error("Unexpected workspace op: "+op);
   }};

   const controller={
     account:{name:"sample"},
     settingsBaseline:{},
     drafts:{settings:settingsDraft({}),pi:settingsDraft({}),piBackground:settingsDraft({})},
   };
   const host=document.createElement("div");
   host.style.cssText="position:fixed;inset:0;display:flex;background:#191b1e;z-index:10000";
   document.body.append(host);
   const root=dom.createRoot(host);
   const mount=key=>root.render(React.createElement(DesktopSettings,{controller,key,openAppearance(){}}));
   const wait=async f=>{for(let i=0;i<160;i++){if(f())return;await new Promise(r=>setTimeout(r,25));}throw Error("Timeout waiting for condition");};
   const find=s=>host.querySelector(s);
   const button=(name,allowDisabled=false)=>[...host.querySelectorAll("button")].find(b=>b.innerText.trim()===name&&(allowDisabled||!b.disabled));
   const press=async name=>{let el;await wait(()=>(el=button(name)));el.click();};
   const remount=async key=>{mount(key);await new Promise(r=>setTimeout(r,80));};
   const selectByName=(name,value)=>{
     const el=find(\`select[name="\${name}"]\`);
     if(!el)throw Error("Missing select "+name);
     Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set.call(el,value);
     el.dispatchEvent(new Event("change",{bubbles:true}));
   };

   // 1. Open Settings > Models and verify PI selector + Legacy Chat distinction.
   mount(1);
   await press("Models");
   await wait(()=>find('[data-pi-settings="ready"]'));
   const piRegion=find('[data-pi-settings="ready"]');
   const piText=piRegion.textContent||"";
   if(!piText.includes("Chat, Voice handoffs and proactive checks"))throw Error("Missing PI responsibility description");
   if(!piText.includes("gpt-6.3-astra")||!piText.includes("High"))throw Error("Missing verified PI current model/effort");
   const bodyText=host.textContent||"";
   if(!bodyText.includes("Legacy Chat")||!bodyText.includes("Does not change PI"))throw Error("Legacy Chat not clearly distinguished from PI");

   const modelSelect=find('select[name="pi.model"]');
   const effortSelect=find('select[name="pi.reasoningEffort"]');
   const modelOptions=[...modelSelect.options].filter(o=>!o.disabled).map(o=>o.value);
   const initialEfforts=[...effortSelect.options].filter(o=>!o.disabled).map(o=>o.value);
   if(modelOptions.join()!=="gpt-6.3-astra,claude-sonnet-5.6,gemini-4.0-fast")throw Error("Unexpected PI model options: "+modelOptions.join());
   if(initialEfforts.join()!=="medium,high,xhigh")throw Error("Unexpected initial PI effort options: "+initialEfforts.join());

   // 2. Switch model to claude-sonnet-5.6 (incompatible with high): no auto-save, no auto-default, Save disabled until explicit effort chosen.
   modelSelect.focus();
   if(document.activeElement!==modelSelect)throw Error("PI model select not focusable");
   selectByName("pi.model","claude-sonnet-5.6");
   await wait(()=>effortSelect.value==="");
   const switchedEfforts=[...effortSelect.options].filter(o=>!o.disabled).map(o=>o.value);
   if(switchedEfforts.join()!=="low,medium")throw Error("Efforts not restricted by selected model: "+switchedEfforts.join());
   if(piWrites.length!==0)throw Error("Auto-saved without user confirmation");
   const saveBtnDisabled=button("Save PI settings",true);
   if(!saveBtnDisabled||!saveBtnDisabled.disabled)throw Error("Save should stay disabled until effort is explicitly chosen");

   // 3. Explicitly choose effort, verify keyboard focus & save both together with expectedVersion.
   effortSelect.focus();
   if(document.activeElement!==effortSelect)throw Error("PI effort select not focusable");
   selectByName("pi.reasoningEffort","medium");
   await wait(()=>button("Save PI settings"));
   button("Save PI settings").focus();
   if(document.activeElement!==button("Save PI settings"))throw Error("Save PI settings button not focusable");
   await press("Save PI settings");
   await wait(()=>piWrites.length===1&&(piRegion.textContent||"").includes("claude-sonnet-5.6")&&(piRegion.textContent||"").includes("Medium"));
   if(JSON.stringify(piWrites[0])!==JSON.stringify({model:"claude-sonnet-5.6",reasoningEffort:"medium",expectedVersion:"rev-1"}))
     throw Error("Unexpected paired save payload: "+JSON.stringify(piWrites[0]));

   // 4. 409 conflict -> refresh from server, clear stale draft, show conflict notice, zero retries.
   piSaveMode="conflict";
   selectByName("pi.model","gpt-6.3-astra");
   await wait(()=>find('select[name="pi.reasoningEffort"]').value==="medium");
   selectByName("pi.reasoningEffort","xhigh");
   const readsBeforeConflict=piReads.length;
   await press("Save PI settings");
   await wait(()=>piRegion.querySelector(".jv-conflict"));
   if(piWrites.length!==2)throw Error("Conflict triggered blind retry");
   if(piReads.length!==readsBeforeConflict+1||!piReads.at(-1).fresh)throw Error("Conflict did not trigger fresh readback");
   if(!(piRegion.textContent||"").includes("gemini-4.0-fast")||!(piRegion.textContent||"").includes("Low"))
     throw Error("Conflict refresh did not update verified PI values");
   if(Object.keys(controller.drafts.pi.get()).length!==0)throw Error("Conflict left stale draft");

   // 5a. Failed save (HTTP 500) -> readback verifies unchanged server state, shows error, preserves staged draft, no blind retries.
   piSaveMode="500";
   selectByName("pi.model","gpt-6.3-astra");
   await wait(()=>find('select[name="pi.reasoningEffort"]').value==="");
   selectByName("pi.reasoningEffort","medium");
   const readsBeforeFail=piReads.length;
   await press("Save PI settings");
   await wait(()=>piRegion.querySelector('[role="alert"]'));
   if(piWrites.length!==3)throw Error("Failed save triggered blind retry");
   if(piReads.length!==readsBeforeFail+1||!piReads.at(-1).fresh)throw Error("Failed save did not trigger fresh readback");
   if(!(piRegion.querySelector('[role="alert"]').textContent||"").includes("still set to gemini-4.0-fast"))
     throw Error("Readback alert did not report verified unchanged state");
   if(find('select[name="pi.model"]').value!=="gpt-6.3-astra"||find('select[name="pi.reasoningEffort"]').value!=="medium")
     throw Error("Failed save with unchanged server lost user's staged selection");

   // 5b. Uncertain/malformed 200 receipt where server actually applied -> readback confirms real server state.
   piSaveMode="uncertain-applied";
   const readsBeforeUncertain=piReads.length;
   await press("Save PI settings");
   await wait(()=>piRegion.querySelector('[role="status"]')?.textContent?.includes("Readback verified PI"));
   if(piWrites.length!==4)throw Error("Uncertain save triggered blind retry");
   if(piReads.length!==readsBeforeUncertain+1||!piReads.at(-1).fresh)throw Error("Uncertain save did not trigger fresh readback");
   if(!(piRegion.textContent||"").includes("gpt-6.3-astra")||!(piRegion.textContent||"").includes("Medium"))
     throw Error("Readback did not adopt verified applied state");

   // 6. Missing/older backend (404) -> honest unavailable state in PI, NO false success, Legacy Chat still works and saves.
   piReadMode="404";
   controller.drafts.pi.set({});
   controller.drafts.settings.set({});
   await remount(2);
   await press("Models");
   await wait(()=>find('[data-pi-settings="unavailable"]'));
   const missingAlert=find('[data-pi-settings="unavailable"] [role="alert"]')?.textContent||"";
   if(!missingAlert.includes("not available on this server yet"))throw Error("Unexpected 404 PI alert: "+missingAlert);
   const missingRegion=find('[data-pi-settings="unavailable"]');
   if(missingRegion.querySelectorAll('[role="alert"]').length!==1||missingRegion.querySelector(".jv-setalert")||(missingRegion.textContent.match(/not available/g)||[]).length!==1)throw Error("PI failure is repeated: "+missingRegion.textContent);
   if(![...missingRegion.querySelectorAll("button")].some(b=>b.textContent.trim()==="Retry"))throw Error("PI failure has no Retry");
   if(find('select[name="pi.model"]'))throw Error("PI select rendered despite missing backend");
   await press("Show");
   await wait(()=>find('[data-field="jarvis.model"] select'));
   const legacySelect=find('[data-field="jarvis.model"] select');
   if(!legacySelect)throw Error("Legacy Chat model control missing when PI backend is absent");
   Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set.call(legacySelect,"legacy-chat-b");
   legacySelect.dispatchEvent(new Event("change",{bubbles:true}));
   await press("Save changes");
   await wait(()=>generalWrites.length===1&&legacyChatModel==="legacy-chat-b");

   // 7. Older/malformed 200 payload -> honest unavailable error, no crash, unrelated settings still present.
   piReadMode="malformed";
   await remount(3);
   await press("Models");
   await wait(()=>find('[data-pi-settings="unavailable"] [role="alert"]')?.textContent?.includes("incomplete PI settings response"));

   // 8. Direct route: PI has a model of its own, nothing chosen yet, and Chat and PI are told apart.
   piReadMode="ok";
   piSaveMode="ok";
   backgroundState=makeBackground(null,null,"rev-b1.e1");
   await remount(4);
   await press("Models");
   await wait(()=>find('[data-pi-background="ready"]')&&find('[data-pi-settings="ready"]')?.textContent?.includes("Handles Chat and Voice handoffs."));
   if(!host.textContent.includes("Chat is primary.")||host.textContent.includes("PI is primary."))throw Error("Page note still calls PI primary");
   const chat=find('[data-pi-settings="ready"]'),own=find('[data-pi-background="ready"]');
   if(chat.textContent.includes("proactive checks")||!button("Save Chat settings",true))throw Error("Chat card still claims PI's work");
   if(!own.textContent.includes("No model chosen yet")||!own.textContent.includes("Needs attention"))throw Error("Unchosen PI model not reported: "+own.textContent);
   if(!button("Save PI settings",true).disabled)throw Error("Save enabled with nothing chosen");
   const chatWrites=piWrites.length;
   selectByName("pi-background.model","claude-sonnet-5.6");
   await wait(()=>find('select[name="pi-background.reasoningEffort"]'));
   selectByName("pi-background.reasoningEffort","low");
   await press("Save PI settings");
   await wait(()=>backgroundWrites.length===1&&own.textContent.includes("PI settings saved."));
   if(JSON.stringify(backgroundWrites[0])!==JSON.stringify({model:"claude-sonnet-5.6",reasoningEffort:"low",expectedVersion:"rev-b1.e1"}))
     throw Error("Unexpected PI model payload: "+JSON.stringify(backgroundWrites[0]));
   if(piWrites.length!==chatWrites)throw Error("Saving PI's model also wrote Chat's");

   // 9. The route rolls back while a change is staged: nothing is saved and the one card says PI again.
   selectByName("pi-background.model","gemini-4.0-fast");
   await wait(()=>button("Save PI settings"));
   backgroundState={available:false};
   await press("Save PI settings");
   await wait(()=>!find('[data-pi-background]')&&host.textContent.includes("your change is not in use"));
   await wait(()=>find('[data-pi-settings="ready"]').textContent.includes("proactive checks"));
   if(!host.textContent.includes("PI is primary."))throw Error("Page note not restored after rollback");
   if(Object.keys(controller.drafts.piBackground.get()).length!==0)throw Error("Rollback left a stale PI draft");

   // An unreadable background assignment cannot prove that Chat runs proactive checks.
   backgroundState={};
   await remount(5);
   await press("Models");
   await wait(()=>find('[data-pi-background="unavailable"]')&&find('[data-pi-settings="ready"]'));
   if(find('[data-pi-settings="ready"]').textContent.includes("proactive checks")||host.textContent.includes("PI is primary."))throw Error("Read failure presented as shared");

   window.closeFixture=()=>root.unmount();
 })()`);
 await wc.executeJavaScript("window.closeFixture()");
 console.log("PI selector, model-restricted efforts, paired save, 409 refresh, failed/uncertain readback, missing backend isolation, Legacy Chat distinction, PI's own model and route rollback passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
