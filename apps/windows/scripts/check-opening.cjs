// Run after building. Inject sample history only in a disposable copy of the renderer.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),path=require("node:path");
const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"jarvis-perf-"));
app.setPath("userData",dir);
if(!process.env.BENCH_GPU)app.disableHardwareAcceleration();
// Automation can leave the fixture behind the editor. Measure an active window.
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.whenReady().then(async()=>{
 const dist=path.join(dir,"dist");
 const src=process.env.BENCH_DIST||"dist";
 fs.mkdirSync(path.join(dist,"assets"),{recursive:true});
 for(const name of [...fs.readdirSync(src).filter(s=>/\.(html|ico|png)$/.test(s)),...fs.readdirSync(path.join(src,"assets")).filter(s=>!s.endsWith(".map")).map(s=>"assets/"+s)]){
   fs.writeFileSync(path.join(dist,name),fs.readFileSync(path.join(src,name)));
 }
 const asset=path.join(dist,"assets",fs.readdirSync(path.join(dist,"assets")).find(f=>f.startsWith("index-")&&f.endsWith(".js")));
 const s=fs.readFileSync(asset,"utf8");
 const needle='messages:[{id:`sample-question`';
 if(!s.includes(needle))throw Error("Missing sample");
 const rows=Array.from({length:98},(_,i)=>({id:String(i),role:i%2?"assistant":"user",historical:true,text:i%2?("**Release checklist**\n\n- Read the notes\n- Verify the changes\n\n").repeat(5):"What needs attention?"}));
 fs.writeFileSync(asset,s.replace(needle,"messages:[..."+JSON.stringify(rows)+",{id:`sample-question`"));
 const visible=process.env.BENCH_VISIBLE==="1";
 const win=new BrowserWindow({width:1280,height:840,show:false,focusable:!visible,frame:false,skipTaskbar:true,webPreferences:{offscreen:!visible,backgroundThrottling:false,sandbox:true}});
 if(visible)win.showInactive();
 if(!visible)win.webContents.setFrameRate(60);
 await win.loadFile(path.join(dist,"index.html"));
 const check=async()=>{
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  await delay(900);
  // The opening screen's orb draws on the main thread while the transcript mounts; this check measures the chat window without it.
  localStorage.setItem("jarvis.windows.opening-screen.v1","false");
  const runs=[];
  for(const [label,selector] of [["Open Chat","#panel-chat"],["Open Chat","#panel-chat"],["Expand to full app",".full-chat-app"]]){
   if(label==="Open Chat"&&runs.length){
     document.querySelector('[aria-label="Close Jarvis"]').click();
     await delay(680);
   }
   const button=document.querySelector('[aria-label="'+label+'"]');
   if(!button)throw Error(label);
   const frames=[];let first=0,move=0,content=0;
   const orbPainted=document.querySelector(".orb-canvas")?.dataset.painted==="true";
   const widget=document.querySelector(".widget");
   const start=performance.now();let last=start;
   performance.mark(label+" begin");button.click();performance.mark(label+" click returned");
   while(performance.now()-start<1200){
    await new Promise(requestAnimationFrame);
    const now=performance.now();frames.push(Math.round(now-last));last=now;
    if(!move&&label==="Open Chat"&&parseFloat(widget.style.width)>66)move=Math.round(now-start);
    if(!content&&document.querySelector(selector+" [data-message]")?.checkVisibility())content=Math.round(now-start);
    if(!first&&document.querySelector(selector)?.checkVisibility())first=Math.round(now-start);
   }
   let field;
   for(let i=0;i<100;i++){
     field=Array.from(document.querySelectorAll(selector+" .jv-dock textarea")).find(node=>node.checkVisibility());
     if(field)break;
     await delay(50);
   }
   if(!field)throw Error("Composer failed to appear after "+label);
   const edit=async text=>{
     Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,text);
     field.dispatchEvent(new Event("input",{bubbles:true}));
     await delay(80);return field.offsetHeight;
   };
   const tall=await edit("Sample line\n".repeat(7));
   const small=await edit("");
   // The widget and the full app share the floating dock, which is one line high and grows to 132px.
   const [most,least]=[132,36];
   if(tall!==most||small!==least)throw Error("Composer height "+[tall,small]);
   // The full app in Interactive mounts the whole loaded thread once its opening has yielded, so count after that.
   const expected=label==="Expand to full app"?100:8;
   for(let i=0;i<100&&document.querySelectorAll(selector+' [data-message]').length!==expected;i++)await delay(50);
   runs.push({label,first,move,content,orbPainted,max:Math.max(...frames),over50:frames.filter(t=>t>50).length,rows:document.querySelectorAll(selector+' [data-message]').length});
  }
  {
    // Manual takes over from Interactive; every older message must stay reachable by scrolling up.
    const manual=[...document.querySelectorAll(".full-chat-app .jv-mode-switch button")].find(b=>b.textContent.trim()==="Manual");
    manual?.click();await delay(300);
    const el=document.querySelector(".full-chat-app .jv-chatscroll");
    for(let i=0;i<12&&el.querySelectorAll("[data-message]").length<100;i++){
      el.scrollTop=0;await delay(160);
    }
    if(el.querySelectorAll("[data-message]").length!==100)throw Error("Scroll lost older messages");
  }
  return runs;
 };
 const collected=[];
 let finishTrace;
 const traceReady=new Promise(resolve=>finishTrace=resolve);
 if(process.env.BENCH_TRACE){
   const debuggerApi=win.webContents.debugger;debuggerApi.attach("1.3");
   await debuggerApi.sendCommand("Profiler.enable");await debuggerApi.sendCommand("Profiler.start");
   debuggerApi.on("message",(_,name,data)=>{
     if(name==="Tracing.dataCollected")collected.push(...data.value);
     if(name==="Tracing.tracingComplete")finishTrace();
   });
   await debuggerApi.sendCommand("Tracing.start",{categories:"devtools.timeline,blink.user_timing,v8",transferMode:"ReportEvents"});
 }
 win.webContents.on("console-message",details=>{if(details.level==="error")console.error(details.message);});
 const result=await win.webContents.executeJavaScript("("+check.toString()+")()");
 if(process.env.BENCH_TRACE){
   const cpu=await win.webContents.debugger.sendCommand("Profiler.stop");fs.writeFileSync(process.env.BENCH_TRACE+".cpu",JSON.stringify(cpu.profile));
   await win.webContents.debugger.sendCommand("Tracing.end");await traceReady;
   fs.writeFileSync(process.env.BENCH_TRACE,JSON.stringify({traceEvents:collected}));
 }
 console.log(JSON.stringify(result));
 // The widget lists the last eight messages; the full app in Interactive mounts the whole loaded thread (100 messages).
 if(!process.env.BENCH_DIST&&result.some(run=>run.rows!==(run.label==="Expand to full app"?100:8)||!run.first||!run.content||(run.label==="Open Chat"&&!run.move)))throw Error("Unexpected initial chat window");
 win.destroy();fs.rmSync(dist,{recursive:true,force:true});app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
