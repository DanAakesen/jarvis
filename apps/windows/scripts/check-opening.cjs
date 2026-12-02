// Run after building. Inject sample history only in a disposable copy of the renderer.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),path=require("node:path");
const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"jarvis-perf-"));
app.setPath("userData",dir);
app.disableHardwareAcceleration();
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
 const win=new BrowserWindow({width:1280,height:840,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true}});
 win.webContents.setFrameRate(60);
 await win.loadFile(path.join(dist,"index.html"));
 const check=async()=>{
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  await delay(900);
  const runs=[];
  for(const [label,selector] of [["Open Chat","#panel-chat"],["Open Chat","#panel-chat"],["Expand to full app",".full-chat-app"]]){
   if(label==="Open Chat"&&runs.length){
     document.querySelector('[aria-label="Close Jarvis"]').click();
     await delay(680);
   }
   const button=document.querySelector('[aria-label="'+label+'"]');
   if(!button)throw Error(label);
   const frames=[];let first=0,move=0,content=0;
   const widget=document.querySelector(".widget");
   const start=performance.now();let last=start;
   button.click();
   while(performance.now()-start<1200){
    await new Promise(requestAnimationFrame);
    const now=performance.now();frames.push(Math.round(now-last));last=now;
    if(!move&&label==="Open Chat"&&parseFloat(widget.style.width)>66)move=Math.round(now-start);
    if(!content&&document.querySelector(selector+" .chat-turn"))content=Math.round(now-start);
    if(!first&&document.querySelector(selector))first=Math.round(now-start);
   }
   const field=document.querySelector(".chat-composer textarea");
   const edit=async text=>{
     Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,text);
     field.dispatchEvent(new Event("input",{bubbles:true}));
     await delay(80);return field.offsetHeight;
   };
   const tall=await edit("Sample line\n".repeat(7));
   const small=await edit("");
   if(tall!==100||small!==40)throw Error("Composer height "+[tall,small]);
   runs.push({label,first,move,content,max:Math.max(...frames),over50:frames.filter(t=>t>50).length,rows:document.querySelectorAll('.chat-turn').length});
  }
  if(runs.at(-1).rows<100){
    const el=document.querySelector(".chat-messages");
    for(let i=0;i<12&&document.querySelectorAll(".chat-turn").length<100;i++){
      el.scrollTop=0;await delay(160);
    }
    if(document.querySelectorAll(".chat-turn").length!==100)throw Error("Scroll lost older messages");
  }
  return runs;
 };
 const result=await win.webContents.executeJavaScript("("+check.toString()+")()");
 console.log(JSON.stringify(result));
 if(!process.env.BENCH_DIST&&result.some(run=>run.rows!==8||!run.first||!run.content||(run.label==="Open Chat"&&!run.move)))throw Error("Unexpected initial chat window");
 win.destroy();fs.rmSync(dist,{recursive:true,force:true});app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
