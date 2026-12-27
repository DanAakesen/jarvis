// Offline: interactive answers (html-app) drawn in Chat the way the app ships them. Each visible document has its own WebContentsView; a
// document that scrolls away is released and drawn again, with what was typed, when it comes back. The real window, preload, artifact store,
// scheme handler, view manager, frame guards, image broker and renderer run around synthetic documents, a fake Voice and local counters.
// Nothing here uses the network beyond 127.0.0.1 and this PC's own LAN address, the model, a microphone, the real desktop's input or an account.
// Input is delivered through Chromium's own input pipeline (sendInputEvent, insertText), not by physical keys: that gap is stated in the report.
// The window is created hidden, unfocusable and off the taskbar, every show/focus path is a recorded violation, and no screen is captured:
// see chat-harness.cjs. Build first, then: npx electron scripts/check-html-integrated.cjs [scale=1.5] [section=name] [lean]
// `lean` is for timing: no trace, no sampler or loop timer, no read into a document that the main process has not seen finish loading, no read by the ledger,
// and no line written to a stream until the run is over. Every run, lean or not, ends with one "timing" line on stdout: each load's phases (see summary below).
const {run}=require("./chat-harness.cjs");
const {createLedger,tagOf}=require("./artifact-ledger.cjs");
const {app,webContents}=require("electron");
const http=require("node:http"),https=require("node:https"),dgram=require("node:dgram"),os=require("node:os");
const fs=require("node:fs"),path=require("node:path"),{execFileSync,spawnSync}=require("node:child_process");

const scale=Number((process.argv.find(a=>a.startsWith("scale="))??"scale=0").slice(6));
if(scale)app.commandLine.appendSwitch("force-device-scale-factor",String(scale));
const only=process.argv.find(a=>a.startsWith("section="))?.slice(8);
const lean=process.argv.includes("lean");
if(lean)delete process.env.CHAT_TRACE;
const minute=60000,now=Date.now();
const at=ms=>new Date(now-ms).toISOString();
const uuid=n=>"7a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b"+String(n).padStart(4,"0");
const lan=Object.values(os.networkInterfaces()).flat().find(i=>i&&i.family==="IPv4"&&!i.internal)?.address;

// What reaches these left the sandbox. UDP binds to the LAN address because Chromium never sends STUN to loopback.
function counters(){
  const stats={hits:[],udp:0};
  return new Promise(resolve=>{
    const server=http.createServer((req,res)=>{stats.hits.push(req.method+" "+req.url);res.end("x");});
    const socket=dgram.createSocket("udp4");socket.on("message",()=>{stats.udp++;});
    server.listen(0,"127.0.0.1",()=>socket.bind(0,lan??"127.0.0.1",()=>resolve({stats,port:server.address().port,udp:socket.address().port,close(){server.close();socket.close();}})));
  });
}

const COUNT=10;
const ids=Array.from({length:COUNT},(_,i)=>uuid(i+1));
// A document with form controls, a password, a counter that only the script knows and coloured bands for pixel checks.
const page=(n,extra="")=>`<!doctype html><html><head><meta charset="utf-8"><title>d${n}</title><style>
body{margin:0;padding:10px;font:14px/1.4 system-ui;background:#fff;color:#111}
.band{height:40px;display:flex}.band i{flex:1}button{font:inherit;padding:4px 10px}
</style></head><body><h2 style="margin:0 0 6px">Document ${n}</h2>
<p><label>Note <input id="note" name="note" type="text" autocomplete="off"></label> <label><input id="ok" name="ok" type="checkbox"> Confirmed</label></p>
<p><select id="pick" name="pick"><option>Morning</option><option>Noon</option><option>Evening</option></select> <input id="pw" name="pw" type="password" autocomplete="off" aria-label="Secret"></p>
<p><button id="n">Count</button> <span id="c">0</span></p><div class="band"><i style="background:#f00"></i><i style="background:#0f0"></i><i style="background:#00f"></i></div>${extra}
<script>window.__boot=Math.random();let c=0;document.getElementById("n").onclick=()=>{document.getElementById("c").textContent=++c};</script></body></html>`;
const docs=new Map(ids.map((id,i)=>[id,page(i+1)]));
const artifactRequest=async(method,path)=>{
  const m=/^\/factory\/workspace-artifacts\/html\/([^?]+)(?:\?(.*))?$/.exec(path);
  if(method!=="GET"||!m)throw Error("Unexpected request "+method+" "+path);
  const html=docs.get(m[1]);
  if(!html)throw Error("Not found");
  return {json:async()=>({id:m[1],kind:"html",title:"Document",html,sources:[],createdAt:new Date(now).toISOString(),pinned:false,...(new URLSearchParams(m[2]??"").get("includeVersion")==="1"?{version:1}:{})})};
};
const view=(artifactId,title)=>({version:1,renderer:"html-app",title,source:{id:"now",status:"complete"},data:{artifactId}});
const block=(n,artifactId,title)=>({version:1,id:uuid(100+n),type:"view",title,source:{label:"Jarvis",issuedAt:new Date(now).toISOString()},summary:"Fallback for "+title,data:{view:view(artifactId,title)},artifactVersion:1,windowId:"html-"+n});
const row=(n,role,text,ms,extra={})=>({id:String(n),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:at(ms),toolCalls:[],attachments:[],...extra});
const seed=ids.flatMap((id,i)=>[row(i*2+1,"dan","Question "+(i+1),(60-i*4)*minute),row(i*2+2,"jarvis","Answer "+(i+1),(59-i*4)*minute,{blocks:[block(i+1,id,"Document "+(i+1))]})]);

const metrics=()=>{
  const all=app.getAppMetrics(),tabs=all.filter(x=>x.type==="Tab");
  return {processes:all.length,tabs:tabs.length,mb:Math.round(all.reduce((a,x)=>a+x.memory.workingSetSize,0)/1024),contents:webContents.getAllWebContents().length};
};

// A real TLS server on this PC stands in for the public internet, with a throwaway certificate. The broker's resolver, address test, pinned connection,
// name check, redirect, type and size rules are the shipped code; only `route` swaps the public address for this server's.
const PNG=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==","base64");
async function pictures(){
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-integrated-"));
  const works=p=>{for(let i=0;i<3;i++)if(spawnSync(p,["version"],{timeout:20000}).status===0)return true;return false};
  const openssl=[process.env.OPENSSL,"openssl","C:\\Program Files\\Git\\usr\\bin\\openssl.exe"].filter(Boolean).find(works);
  if(!openssl)return null;
  execFileSync(openssl,["req","-x509","-newkey","rsa:2048","-nodes","-keyout",path.join(folder,"k.pem"),"-out",path.join(folder,"c.pem"),"-days","1","-subj","/CN=images.test",
    "-addext","subjectAltName=DNS:images.test,DNS:cdn.test"],{stdio:"ignore"});
  const cert=fs.readFileSync(path.join(folder,"c.pem")),seen=[];
  const server=https.createServer({key:fs.readFileSync(path.join(folder,"k.pem")),cert},(req,res)=>{
    seen.push({url:req.url,headers:req.headers});
    const send=(status,type,body,extra={})=>{res.writeHead(status,{"Content-Type":type,...extra});res.end(body);};
    const p=req.url.split("?")[0];
    if(p==="/ok.png")return send(200,"image/png",PNG,{"Set-Cookie":"s=1; Path=/"});
    if(p==="/redirect")return send(302,"text/plain","",{Location:"/ok.png?r=1"});
    if(p==="/redirect-private")return send(302,"text/plain","",{Location:"https://private.test/ok.png"});
    if(p==="/redirect-http")return send(302,"text/plain","",{Location:"http://images.test/ok.png"});
    if(p==="/html")return send(200,"text/html","<script>alert(1)</script>");
    if(p==="/svg")return send(200,"image/svg+xml","<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>");
    if(p==="/fake")return send(200,"image/png","<html>not a picture</html>");
    send(404,"text/plain","no");
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const port=server.address().port,names={"images.test":["93.184.216.34"],"cdn.test":["93.184.216.35"],"private.test":["10.0.0.5"]};
  const resolved=[];
  const resolve=async host=>{resolved.push(host);if(!names[host])throw Object.assign(new Error("ENOTFOUND"),{code:"ENOTFOUND"});return names[host].map(address=>({address,family:4}));};
  const route=()=>({address:"127.0.0.1",family:4,port,ca:cert});
  return {seen,resolved,broker:createImageBroker({resolve,route}),close(){server.closeAllConnections();server.close();fs.rmSync(folder,{recursive:true,force:true});}};
}
let createImageBroker;

(async()=>{
  ({createImageBroker}=await import("../electron/artifact-images.mjs"));
  const outside=await counters();
  const tls=!only||only.split(",").some(s=>s==="images"||s==="cycles")?await pictures():null;
  // Faults a section switches on: a capture that is late or never answers, a "loaded" report that is late, lost once or always lost.
  const fault={delay:0,hang:false,dropLoaded:0,lateLoaded:0,target:null,later:null};
  const viewOptions={capture:contents=>fault.hang?new Promise(()=>{}):fault.delay?new Promise(r=>setTimeout(r,fault.delay)).then(()=>contents.capturePage()):contents.capturePage()};
  // One clock for the whole run: every report, open, close and answer below is stamped with it (CHAT_TRACE=1), so a report that crossed a deadline can be told
  // from one that was lost, and a second open from a view that was already there.
  const clock=Date.now();
  const note=(...a)=>{if(process.env.CHAT_TRACE)console.error("..","T+"+(Date.now()-clock),...a);};
  // What Chromium did, apart from what the page was told (see artifact-ledger.cjs): a report is not a load, so loads, WebContents, open requests and
  // reports are counted separately.
  const ledger=createLedger({note,clock,readBoot:!lean}),{marks,forget,tally,elapsed}=ledger;
  // The diagnostic lines of the reopen, recovery and restore cases: written as they happen, or in a lean run kept and written once the run is over.
  const written=[];
  const diag=(...a)=>{if(lean)written.push(a.join(" "));else console.error(...a);};
  // The line that two ways of running the same section are compared by (stdout, also when the scenario threw): every load of a document with its phases in ms after
  // the open request that asked for it, [document, request at T+ms, navigation start, commit, dom-ready, finish, report made, held report released].
  const summary=()=>{
    try{
      for(const line of written)console.error(line);
      const loads=ledger.spans();
      console.log("timing "+JSON.stringify({mode:lean?"lean":"instrumented",section:only??"all",ran:Math.round(elapsed()),loads:loads.length,noDom:loads.filter(s=>s.dom==null).length,
        worstDom:loads.reduce((most,s)=>Math.max(most,s.dom??0),0),each:loads.map(s=>[s.doc,s.at,s.start,s.commit,s.dom,s.finish,s.report,s.delivered])}));
    }catch(error){console.error("timing summary failed",String(error?.message??error));}
  };
  let manager=null;
  app.on("web-contents-created",(_event,contents)=>{try{ledger.adopt(contents);}catch{/* The ledger is optional. */}});
  // What a fault does to a "loaded" report: "sent" untouched, "dropped" for ever, or "held" for `fault.later` to deliver.
  const outcome=value=>{
    if(value.state!=="loaded")return "sent";
    // The fault is for the document under test only: a neighbour that loads at the same moment keeps its report.
    if(fault.target&&value.id!==fault.target)return "sent";
    if(fault.dropLoaded>0){fault.dropLoaded--;return "dropped";}
    if(fault.lateLoaded>0){fault.lateLoaded--;return "held";}
    return "sent";
  };
  const viewSend=(channel,value)=>{
    if(channel!=="artifact-view:state")return undefined;
    const result=outcome(value);
    const report=value.state==="loaded"?ledger.reported(value,manager?.contents(value.id)??null,result):null;
    note("report",value.state,tagOf(value.id,value.token),result,report?"wc "+report.wc:"");
    if(result==="held")fault.later(channel,value,report);
    return result==="sent"?undefined:false;
  };
  const scenario=async h=>{
    const {expect,sleep,wc,views}=h;
    const js=code=>wc.executeJavaScript(code);
    const want=name=>!only||only.split(",").includes(name);
    // The store keeps a document's text the first time it is opened, so the picture documents are set before any section opens one.
    const grid=n=>`<div id="grid"></div><script>const g=document.getElementById("grid");for(let i=0;i<${n};i++){const e=new Image();e.src="https://images.test/ok.png?i="+i+"&t="+Math.random();e.width=8;e.height=8;g.append(e)}</script>`;
    const pictureCase=`
<img id="i-ok" src="https://images.test/ok.png" alt="ok"><img id="i-redir" src="https://images.test/redirect" alt="redirect">
<img id="i-data" src="data:image/png;base64,${PNG.toString("base64")}" alt="data">
<img id="i-priv" src="https://images.test/redirect-private" alt="private"><img id="i-http" src="https://images.test/redirect-http" alt="http">
<img id="i-html" src="https://images.test/html" alt="html"><img id="i-svg" src="https://images.test/svg" alt="svg"><img id="i-fake" src="https://images.test/fake" alt="fake">
<img id="i-missing" src="https://images.test/missing.png" alt="missing"><img id="i-lan" src="http://127.0.0.1:${outside.port}/lan.png" alt="lan"><img id="i-lans" src="https://${lan??"127.0.0.1"}:${outside.port}/lan.png" alt="lans">
<script>setTimeout(()=>{const run=new Image();run.id="i-run";run.src="https://images.test/ok.png?run=1";document.body.append(run);
const bytes=Uint8Array.from(atob("${PNG.toString("base64")}"),c=>c.charCodeAt(0));const blob=new Image();blob.id="i-blob";blob.src=URL.createObjectURL(new Blob([bytes],{type:"image/png"}));document.body.append(blob)},300)</script>`;
    if(tls){
      docs.set(ids[0],page(1,grid(20)));docs.set(ids[4],page(5,pictureCase));docs.set(ids[5],page(6,grid(80)));
    }
    // Radios for the restore cases, in document 9 only: form one (a, b, and o, which sits outside the form and belongs to it by its form attribute), an
    // independent form with the same name (x, y), the same name with no form (l1, l2) and two radios with no name (u1, u2).
    if(want("restore"))docs.set(ids[8],page(9,`<form id="f1"><label><input id="a" type="radio" name="choice"> A</label> <label><input id="b" type="radio" name="choice"> B</label></form>
<form id="f2"><label><input id="x" type="radio" name="choice"> X</label> <label><input id="y" type="radio" name="choice"> Y</label></form>
<p><label><input id="l1" type="radio" name="choice"> L1</label> <label><input id="l2" type="radio" name="choice"> L2</label> <input id="u1" type="radio" aria-label="U1"> <input id="u2" type="radio" aria-label="U2"> <input id="o" type="radio" name="choice" form="f1" aria-label="O"></p>`));
    const holders=()=>js(`[...document.querySelectorAll("[data-artifact-view]")].map(e=>{const b=e.getBoundingClientRect();return {id:e.dataset.artifactView,label:e.getAttribute("aria-label"),t:b.top,b:b.bottom}})`);
    const holder=async n=>(await holders()).find(x=>x.label==="Document "+n);
    const loadAll=async()=>{
      for(let i=0;i<30&&(await count())<COUNT;i++){
        await js(`(()=>{const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()==="Earlier messages");if(b)b.click()})()`);
        await sleep(700);
      }
    };
    // A document's placeholder is mounted when its answer first nears the screen, so the answers are found by their pop-out button.
    const count=()=>js(`document.querySelectorAll(".inline-html").length`);
    // Moves only the transcript, as a wheel does: scrollIntoView would also scroll the page and every container around it, which a reader cannot do.
    const scrollTo=async n=>{const moved=await js(`(()=>{const e=document.querySelector('.inline-popout[aria-label="Open Document ${n} in panel"]')?.closest(".inline-html");if(!e)return false;let s=e.parentElement;while(s&&!(s.scrollHeight>s.clientHeight+1&&/auto|scroll/.test(getComputedStyle(s).overflowY)))s=s.parentElement;if(!s)return false;s.style.scrollBehavior="auto";const r=e.getBoundingClientRect(),t=s.getBoundingClientRect();s.scrollTop=Math.max(0,Math.min(s.scrollHeight-s.clientHeight,s.scrollTop+r.top-t.top-(s.clientHeight-r.height)/2));return true})()`);note("scrollTo",n,moved);return moved;};
    // A few pixels of scroll of the transcript only, as a wheel notch would: enough to change where a placeholder is, so the page places its view again.
    const nudge=async n=>{const moved=await js(`(()=>{const e=document.querySelector('.inline-popout[aria-label="Open Document ${n} in panel"]')?.closest(".inline-html");if(!e)return false;let s=e.parentElement;while(s&&!(s.scrollHeight>s.clientHeight+1&&/auto|scroll/.test(getComputedStyle(s).overflowY)))s=s.parentElement;if(!s)return false;s.style.scrollBehavior="auto";s.scrollTop+=s.scrollTop+6<=s.scrollHeight-s.clientHeight?6:-6;return true})()`);note("nudge",n,moved);return moved;};
    // Where the transcript, the page and the containers between them are, and whether the jump-to-latest button is up (the transcript is not following the newest message).
    const geometry=n=>js(`(()=>{const e=document.querySelector('.inline-popout[aria-label="Open Document ${n} in panel"]')?.closest(".inline-html");if(!e)return null;let s=e.parentElement;while(s&&!(s.scrollHeight>s.clientHeight+1&&/auto|scroll/.test(getComputedStyle(s).overflowY)))s=s.parentElement;const up=[];for(let a=s?.parentElement;a;a=a.parentElement)if(a.scrollTop)up.push((a.className||a.tagName)+":"+a.scrollTop);const r=e.getBoundingClientRect(),t=s?.getBoundingClientRect();return {top:s&&Math.round(s.scrollTop),max:s&&s.scrollHeight-s.clientHeight,h:s&&s.clientHeight,doc:t&&[Math.round(r.top-t.top),Math.round(r.bottom-t.top)],up,page:document.scrollingElement.scrollTop,jump:!!document.querySelector(".jv-chat__jump")}})()`);
    const scrollEnd=top=>js(`(()=>{let n=document.querySelector(".inline-html");while(n&&!(n.scrollHeight>n.clientHeight+50&&/auto|scroll/.test(getComputedStyle(n).overflowY)))n=n.parentElement;if(n)n.scrollTop=${top?0:"n.scrollHeight"};return !!n})()`);
    const showing=async(n,label,wait=60000)=>{
      let seen=null;
      const began=elapsed();
      const start=await geometry(n);
      await expect(label??"document "+n+" is showing and loaded",async()=>{
        const x=await holder(n);if(!x)return "no placeholder";
        const c=views.contents(x.id);if(!c||!views.visible(x.id))return "not visible";
        // Lean: nothing is sent into the document until the main process has seen it finish loading (a page record without a finish, not a missing record).
        if(lean&&marks.pages.some(p=>p.wc===c.id&&!p.finished))return "loading";
        const state=await c.executeJavaScript("document.readyState+':'+!!window.__boot").catch(()=>"error");
        seen={id:x.id};return state;
      },state=>state==="complete:true",wait);
      if(!seen){
        const x=await holder(n);
        say("not showing",n,JSON.stringify({x,start,end:await geometry(n),why:x&&explain(x.id,Math.max(0,began-10000)),all:(await holders()).map(e=>e.label.slice(9)+"@"+Math.round(e.t)+"/"+Math.round(e.b)),visible:x&&views.visible(x.id),loaded:x&&views.loaded(x.id),size:views.size(),win:await js(`({h:innerHeight,w:innerWidth,top:(()=>{const e=document.elementFromPoint(innerWidth/2,${x?(x.t+x.b)/2:0});return e&&(e.className||e.tagName)})(),text:document.querySelector(".inline-html")?.innerText.slice(0,160),att:(()=>{const e=document.querySelector('[data-artifact-view="${x?.id}"]');return e&&{cls:e.className,st:e.getAttribute("data-state"),ds:{...e.dataset}}})()})`)}));
      }
      return seen?views.contents(seen.id):null;
    };
    const read=c=>c.executeJavaScript(`({note:note.value,ok:ok.checked,pick:pick.value,pw:pw.value,c:document.getElementById("c").textContent,boot:window.__boot,title:document.title})`);
    // Waits for the native view to follow a scroll: a strip left at an edge still counts as visible, so a press could land before the view has moved.
    const placed=async n=>{for(let i=0;i<60;i++){const x=await holder(n),b=x&&views.bounds(x.id)?.frame;if(b&&b.height>=Math.round((x.b-x.t)*wc.getZoomFactor())-2)return;await sleep(50);}};
    const point=(c,sel)=>c.executeJavaScript(`(()=>{const b=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
    // A real mouse press through the browser's input pipeline into the document, at the control's own position.
    const click=async(c,sel)=>{
      const o=await point(c,sel),z=c.getZoomFactor(),x=Math.round(o.x*z),y=Math.round(o.y*z);
      c.sendInputEvent({type:"mouseMove",x,y});c.sendInputEvent({type:"mouseDown",x,y,button:"left",clickCount:1});c.sendInputEvent({type:"mouseUp",x,y,button:"left",clickCount:1});
      await sleep(120);
    };
    const type=async(c,sel,text)=>{c.focus();await c.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.focus();if(e.setSelectionRange)e.setSelectionRange(1e4,1e4)})()`);await c.insertText(text);await sleep(80);};
    const trace=process.env.CHAT_TRACE;
    const say=note;
    manager=views;
    // The manager's own calls with the page's token, counted in the ledger whether or not the trace is on: when a document was asked for, closed (and
    // whether to keep what was typed) and what the page learned when it asked.
    for(const name of ["open","close"]){
      const original=views[name];
      views[name]=input=>{
        const token=input?.token??input?.through,label=name+" "+tagOf(input?.id,token)+(input?.keep?" keep":"");
        if(name==="open")ledger.opened(input);else ledger.closed(input);
        note(label,"asked");
        return Promise.resolve(original(input)).then(r=>{note(label,"done");return r;},e=>{note(label,"refused",String(e?.message));throw e;});
      };
    }
    // What the page's own probe was told and when (the page asks the manager "is it there, has it loaded" once a load has outlasted its wait): a case that
    // needs a report to arrive after a probe, not before, reads it here.
    const probes=[];
    {
      const status=views.status;
      views.status=input=>{
        const r=status(input);
        probes.push({id:input?.id,at:elapsed(),exists:!!r?.exists,loaded:!!r?.loaded,busy:!!r?.busy,pending:!!r?.pending});
        if(probes.length>2000)probes.shift();
        if(trace)note("status",tagOf(input?.id),JSON.stringify(r));
        return r;
      };
    }
    // What the machine and the main process's loop were doing over the run, so a slow load is read against it (artifact-ledger.cjs `why`): Electron's own CPU
    // percentage per kind of process every 2 s, and each time the main loop ran more than 250 ms late. The timers never keep the process alive. A lean run has
    // neither (the two lists stay empty), so its slow loads are read from the ledger's stamps alone.
    const samples=[],lag=[];
    let tickedAt=Date.now();
    const timers=lean?[]:[setInterval(()=>{const t=Date.now(),drift=t-tickedAt-250;tickedAt=t;if(drift>250){lag.push({at:elapsed(),drift});if(lag.length>500)lag.shift();}},250),
      setInterval(()=>{
        const list=app.getAppMetrics(),sum=type=>Math.round(list.filter(p=>!type||p.type===type).reduce((n,p)=>n+p.cpu.percentCPUUsage,0));
        const top=[...list].sort((a,b)=>b.cpu.percentCPUUsage-a.cpu.percentCPUUsage).slice(0,3).map(p=>p.type+":"+p.pid+":"+Math.round(p.cpu.percentCPUUsage));
        samples.push({at:elapsed(),cpu:sum(),browser:sum("Browser"),gpu:sum("GPU"),tabs:sum("Tab"),top});
        if(samples.length>1000)samples.shift();
        note("processes",JSON.stringify(samples.at(-1)));
      },2000)];
    for(const timer of timers)timer.unref();
    const explain=(id,since)=>ledger.why(id,since,{samples,lag});

    await h.openChat();
    await loadAll();
    await sleep(1500);
    await expect("every visual is in the history",count,n=>n===COUNT,5000);

    const clean=label=>{const s=h.hidden();h.passed.push(label);if(s.problems.length||s.visible||s.focused||s.visibleWindows||s.windows!==1||s.focusable)h.failures.push(label+": "+JSON.stringify(s));};

    if(want("smoke")){
      // Bounded and first: the window is hidden and unfocused before and after a document is opened, and the document itself is up.
      clean("before anything is opened the window is hidden, unfocused and alone");
      await expect("smoke: document 1 is reached by scrolling",()=>scrollTo(1),v=>v===true,8000);
      const c=await showing(1,"smoke: document 1 loaded in its own view");
      clean("with a document open the window is still hidden, unfocused and alone");
      if(c)await expect("smoke: the document answers and is its own page",()=>read(c),v=>v.title!==undefined&&v.boot>0,3000);
    }

    const ask=(c,code)=>c.executeJavaScript(code).catch(()=>null);
    const pressTab=async(target,shift)=>{
      const modifiers=shift?["shift"]:[];
      target.sendInputEvent({type:"keyDown",keyCode:"Tab",modifiers});
      target.sendInputEvent({type:"keyUp",keyCode:"Tab",modifiers});
      await sleep(350);
    };
    const inDoc=c=>ask(c,`document.activeElement&&document.activeElement.id||document.activeElement?.tagName||null`);
    // Where the host's own keyboard focus is, relative to the document's placeholder: inside it, before it or after it.
    const hostFocus=n=>js(`(()=>{const h=document.querySelector('.inline-popout[aria-label="Open Document ${n} in panel"]')?.closest(".inline-html")?.querySelector("[data-artifact-view]");const a=document.activeElement;if(!h||!a)return "none";if(a===h)return "placeholder";if(h.contains(a))return "inside";if(a===document.body)return "body";const p=h.compareDocumentPosition(a);return p&Node.DOCUMENT_POSITION_FOLLOWING?"after":"before"})()`);
    const focusHost=sel=>js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.focus();return document.activeElement===e})()`);

    if(want("keys")){
      // Ordinary Tab and Shift+Tab through a document and out of it, both ways, with the keyboard events delivered by Chromium's input pipeline.
      await scrollTo(1);
      const c=await showing(1,"keys: document 1 loaded");
      if(c){
        const order=["note","ok","pick","pw","n"];
        const before=`.inline-popout[aria-label="Open Document 1 in panel"]`;
        await expect("keys: the host can take focus before the document",()=>focusHost(before),v=>v===true,3000);
        // The keyboard is with the page when the page's own contents was last handed it, and with the document when the view manager last put it there.
        let entered=0;
        const original=views.focus;
        views.focus=async input=>{const r=await original(input);say("views.focus",JSON.stringify(input.direction),r);if(r===true)entered=h.seq();return r;};
        const keyboard=()=>{const last=h.focusCalls().filter(x=>x.id===wc.id).at(-1)?.n??0;return entered>last?"document":"page";};
        // A hidden window has no page focus of its own, so the pages are told to behave as focused (a protocol setting inside the renderer, not the operating system's focus).
        for(const target of [wc,c]){try{if(!target.debugger.isAttached())target.debugger.attach("1.3");await target.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});}catch(error){say("focus emulation",String(error));}}
        await pressTab(wc,false);
        await expect("keys: Tab from the page puts the keyboard in the document, at its first stop",async()=>[keyboard(),await inDoc(c)],v=>v[0]==="document"&&v[1]==="note",6000);
        for(const next of order.slice(1)){
          await pressTab(c,false);
          await expect("keys: Tab moves to #"+next+" inside the document",()=>inDoc(c),v=>v===next,2500);
        }
        await pressTab(c,false);
        await expect("keys: Tab at the last stop leaves the document for the page, after it",async()=>[keyboard(),await hostFocus(1)],v=>v[0]==="page"&&v[1]==="after",3000);
        await pressTab(wc,true);
        await expect("keys: Shift+Tab from the page puts the keyboard in the document, at its last stop",async()=>[keyboard(),await inDoc(c)],v=>v[0]==="document"&&v[1]==="n",6000);
        for(const prev of order.slice(0,-1).reverse()){
          await pressTab(c,true);
          await expect("keys: Shift+Tab moves to #"+prev+" inside the document",()=>inDoc(c),v=>v===prev,2500);
        }
        await pressTab(c,true);
        await expect("keys: Shift+Tab at the first stop leaves the document for the page, before it",async()=>[keyboard(),await hostFocus(1)],v=>v[0]==="page"&&(v[1]==="before"||v[1]==="placeholder"),3000);
        // F6 hands the keyboard back to the page from anywhere in the document.
        await views.focus({id:(await holder(1)).id,direction:"forward"});
        await expect("keys: the page can put the keyboard in the document again",async()=>keyboard(),v=>v==="document",3000);
        c.sendInputEvent({type:"keyDown",keyCode:"F6"});c.sendInputEvent({type:"keyUp",keyCode:"F6"});
        await expect("keys: F6 leaves the document for the page",async()=>[keyboard(),await hostFocus(1)],v=>v[0]==="page"&&v[1]!=="inside",3000);
        // A document that holds the keyboard is not released when it scrolls away: entered the ordinary way, by Tab from the page.
        const hid=(await holder(1)).id;
        await focusHost(before);
        await pressTab(wc,false);
        await expect("keys: the keyboard is in the document again",async()=>keyboard(),v=>v==="document",6000);
        await scrollTo(COUNT);await sleep(4500);
        await expect("keys: a document that holds the keyboard stays while it scrolls away",async()=>!!views.contents(hid),v=>v===true,500);
        await scrollTo(1);
      }
    }

    if(want("scroll")){
      // Scrolling away and back across ten visuals, three times: what was typed returns, the document's own script state does not, and the number of
      // views follows what is on screen, not what is in the history.
      const typed=new Map();let most=0;const marks=[];
      const track=()=>{most=Math.max(most,views.size());};
      const ascending=Array.from({length:COUNT},(_,i)=>i+1);
      // Alternating ends, so each jump is a long way from the last and the document left behind has time to be released.
      const jumps=ascending.map((_,i)=>i%2===0?COUNT-i/2:(i+1)/2);
      for(let cycle=1;cycle<=4;cycle++){
        for(const n of cycle===1?ascending:jumps){
          if(cycle>1)await sleep(2300);
          await scrollTo(n);
          const c=await showing(n,"cycle "+cycle+": document "+n+" showing");
          track();
          if(!c)continue;
          const before=typed.get(n);
          if(!before){
            await placed(n);await type(c,"#note","note-"+n);await click(c,"#ok");await c.executeJavaScript(`pick.value="Evening";pick.dispatchEvent(new Event("change",{bubbles:true}))`);
            await type(c,"#pw","secret-"+n);await click(c,"#n");await click(c,"#n");
            await sleep(400);
            typed.set(n,{note:"note-"+n,boot:(await read(c)).boot});
            await expect("document "+n+" accepts typed values, a checkbox, a choice and a counter",()=>read(c),v=>v.note==="note-"+n&&v.ok===true&&v.pick==="Evening"&&v.pw==="secret-"+n&&v.c==="2",3000);
          }else{
            const v=await expect("cycle "+cycle+": document "+n+" has its typed note, checkbox and choice back",()=>read(c).catch(()=>null),v=>v&&v.note===before.note&&v.ok===true&&v.pick==="Evening",6000);
            if(!v)continue;
            if(v.boot===before.boot){h.failures.push("cycle "+cycle+": document "+n+" was never released");}else{
              h.passed.push("cycle "+cycle+": document "+n+" was released and loaded again");
              if(v.pw!==""||v.c!=="0")h.failures.push("document "+n+": the password or the script's counter came back "+JSON.stringify([v.pw,v.c]));else h.passed.push("cycle "+cycle+": document "+n+": password and script counter are not kept");
            }
            before.boot=v.boot;
          }
        }
        await scrollEnd(true);await sleep(3500);
        const m=metrics();marks.push({cycle,views:views.size(),...m});
        say("cycle",cycle,JSON.stringify(marks.at(-1)));
      }
      console.error("scroll cycles",JSON.stringify(marks),"most views at once",most);
      await expect("views follow the screen, not the history (most at once "+most+")",async()=>most,n=>n<=8,100);
      await expect("a long way from every document, few views stay",async()=>views.size(),n=>n<=3,6000);
      const [first,last]=[marks[0],marks.at(-1)];
      await expect("memory does not climb across cycles ("+first.mb+" MB then "+last.mb+" MB)",async()=>last.mb,n=>n<=first.mb*1.4+80,100);
      await expect("renderer processes do not pile up ("+first.tabs+" then "+last.tabs+")",async()=>last.tabs,n=>n<=first.tabs+2,100);
      await expect("web contents do not leak ("+first.contents+" then "+last.contents+")",async()=>last.contents,n=>n<=first.contents+2,100);
      await expect("the view slots are reused, never added",async()=>views.partitions().length,n=>n<=48,100);
    }
    const cover=n=>js(`(()=>{const e=document.querySelector('.inline-popout[aria-label="Open Document ${n} in panel"]')?.closest(".inline-html")?.querySelector("[data-artifact-view]");if(!e)return null;const b=e.getBoundingClientRect();return {id:e.dataset.artifactView,l:b.left,t:b.top,r:b.right,b:b.bottom,w:b.width,h:b.height}})()`);
    const meet=(a,b)=>a.l<b.r&&b.l<a.r&&a.t<b.b&&b.t<a.b;
    const inWindow=(r,z)=>({l:r.l*z,t:r.t*z,r:r.r*z,b:r.b*z});
    const frameRect=id=>{const b=views.bounds(id)?.frame;return b?{l:b.x,t:b.y,r:b.x+b.width,b:b.y+b.height,w:b.width,h:b.height}:null;};

    if(want("zoom")){
      // Page zoom (what Ctrl+wheel does) and the display scale: the view is laid out at the placeholder's size, scaled the same way.
      const dpr=await js("devicePixelRatio");
      for(const z of [1.25,0.8,1]){
        wc.setZoomFactor(z);await sleep(700);
        await scrollTo(1);
        const c=await showing(1,"zoom "+z+": document 1 loaded");
        if(!c)continue;
        await sleep(600);
        const place=await cover(1),b=views.bounds(place.id),cw=await c.executeJavaScript("innerWidth"),cd=await c.executeJavaScript("devicePixelRatio"),hd=await js("devicePixelRatio");
        say("zoom",z,JSON.stringify({place,b,cw,cd,hd,dpr}));
        await expect("zoom "+z+": the view is as wide as the placeholder is on screen (view "+b.view.width+", placeholder "+Math.round(place.w*z)+")",async()=>Math.abs(b.view.width-Math.round(place.w*z)),n=>n<=3,100);
        await expect("zoom "+z+": the document is laid out at the placeholder's width (document "+cw+", placeholder "+Math.round(place.w)+")",async()=>Math.abs(cw-place.w),n=>n<=2,100);
        await expect("zoom "+z+": the document's pixel ratio is the page's ("+cd+" and "+hd+")",async()=>Math.abs(cd-hd),n=>n<0.01,100);
      }
      console.error("zoom: device pixel ratio",dpr,"scale argument",scale||"display default");
    }

    const tree=async target=>{
      if(!target.debugger.isAttached())target.debugger.attach("1.3");
      await target.debugger.sendCommand("Accessibility.enable");
      const {nodes}=await target.debugger.sendCommand("Accessibility.getFullAXTree");
      return nodes.map(n=>({role:n.role?.value,name:n.name?.value??"",ignored:!!n.ignored}));
    };

    if(want("a11y")){
      // The accessibility tree that a screen reader would be given, read through the browser's own protocol: no reader is run.
      await scrollTo(1);
      const c=await showing(1,"a11y: document 1 loaded");
      const host=await tree(wc);
      const seen=host.filter(n=>!n.ignored);
      await expect("a11y: the page names the document as a group, 'Document 1'",async()=>seen.some(n=>n.role==="group"&&n.name==="Document 1"),v=>v===true,100);
      await expect("a11y: the page has the pop-out button 'Open Document 1 in panel'",async()=>seen.some(n=>n.role==="button"&&n.name==="Open Document 1 in panel"),v=>v===true,100);
      const picture=await js(`(()=>{const e=document.querySelector('[data-artifact-view] img');return e?{alt:e.getAttribute("alt"),hidden:e.getAttribute("aria-hidden")}:null})()`);
      await expect("a11y: the stand-in picture is decoration, not read out",async()=>picture===null||(picture.alt===""&&picture.hidden==="true"),v=>v===true,100);
      if(c){
        const inner=(await tree(c)).filter(n=>!n.ignored);
        say("a11y document",JSON.stringify(inner.filter(n=>n.name||n.role!=="generic").slice(0,40)));
        const named=(role,name)=>inner.some(n=>n.role===role&&n.name===name);
        await expect("a11y: the document's text box is 'Note'",async()=>named("textbox","Note"),v=>v===true,100);
        await expect("a11y: the document's check box is 'Confirmed'",async()=>named("checkbox","Confirmed"),v=>v===true,100);
        await expect("a11y: the document's password field is 'Secret'",async()=>inner.some(n=>/textbox|password/i.test(n.role)&&n.name==="Secret"),v=>v===true,100);
        await expect("a11y: the document's choice is a combo box",async()=>inner.some(n=>/combo|popup/i.test(n.role)),v=>v===true,100);
        await expect("a11y: the document's button is 'Count'",async()=>named("button","Count"),v=>v===true,100);
        await expect("a11y: the document's heading is exposed",async()=>inner.some(n=>n.role==="heading"&&n.name==="Document 1"),v=>v===true,100);
      }
    }

    if(want("overlay")){
      // What the user sees in front of a document: a menu over its middle, a toast at its corner, a floating bar along its foot, and whatever fixed
      // elements the page really has there. The view may not be in front of any of them, and it comes back whole when they are gone.
      await scrollTo(1);
      const c=await showing(1,"overlay: document 1 loaded");
      if(c){
        const place=await cover(1),z=wc.getZoomFactor();
        const full=place.w*place.h;
        const cases={
          menu:{l:place.l+place.w/2-90,t:place.t+place.h/2-55,w:180,h:110},
          toast:{l:place.r-170,t:place.t+8,w:160,h:46},
          bar:{l:place.l+10,t:place.b-44,w:place.w-20,h:36}
        };
        for(const [name,o] of Object.entries(cases)){
          await js(`(()=>{const m=document.createElement("div");m.id="__overlay";m.setAttribute("role","${name==="menu"?"menu":"status"}");m.style.cssText="position:fixed;left:${o.l}px;top:${o.t}px;width:${o.w}px;height:${o.h}px;z-index:99999;background:#223;color:#fff";m.textContent="${name}";document.body.append(m)})()`);
          const rect={l:o.l,t:o.t,r:o.l+o.w,b:o.t+o.h};
          let last=null;
          await expect("overlay "+name+": the view is not in front of it",async()=>{
            await sleep(250);
            const f=frameRect(place.id);last={visible:views.visible(place.id),f};
            return !views.visible(place.id)||!f||!meet(inWindow(rect,z),f);
          },v=>v===true,5000);
          say("overlay",name,JSON.stringify(last));
          await js(`document.getElementById("__overlay").remove()`);
          await expect("overlay "+name+": the whole document is back when it is gone",async()=>{
            await sleep(250);
            const f=frameRect(place.id);return views.visible(place.id)&&f&&Math.abs(f.w-place.w*z)<=3&&Math.abs(f.h-place.h*z)<=3;
          },v=>v===true,5000);
        }
        // Whatever is fixed on the page and overlaps the document's place at the foot of the screen (the real floating bar, toasts).
        await js(`(()=>{const e=document.querySelector('.inline-popout[aria-label="Open Document 1 in panel"]')?.closest(".inline-html");e.scrollIntoView({block:"end"})})()`);
        await sleep(900);
        const fixed=await js(`(()=>{const h=document.querySelector("[data-artifact-view]").getBoundingClientRect();return [...document.querySelectorAll("body *")].filter(e=>getComputedStyle(e).position==="fixed"&&!e.closest("[data-artifact-view]")).map(e=>{const b=e.getBoundingClientRect();return {tag:e.tagName+"."+String(e.className).slice(0,40),l:b.left,t:b.top,r:b.right,b:b.bottom,hit:b.left<h.right&&h.left<b.right&&b.top<h.bottom&&h.top<b.bottom&&b.width>4&&b.height>4}})})()`);
        const hits=fixed.filter(x=>x.hit);
        console.error("overlay: fixed page elements",fixed.length,"over the document",hits.map(x=>x.tag).join(", ")||"none");
        const place2=await cover(1);
        await expect("overlay real: the view is not in front of the page's own fixed elements",async()=>{
          const f=frameRect(place2.id);
          return !views.visible(place2.id)||!f||hits.every(x=>!meet(inWindow(x,z),f));
        },v=>v===true,5000);
      }
    }

    if(want("crash")){
      // A document's renderer dies: the view comes back loaded with what was typed, and nothing is left behind.
      await scrollTo(2);
      const c=await showing(2,"crash: document 2 loaded");
      if(c){
        const hid=(await holder(2)).id;
        await type(c,"#note","kept through a crash");if(!(await c.executeJavaScript("ok.checked")))await click(c,"#ok");await sleep(800);
        const before=metrics();
        c.forcefullyCrashRenderer();
        await expect("crash: the document is loaded again with the typed note and the checkbox",async()=>{
          const now=views.contents(hid);if(!now||!views.loaded(hid))return null;
          return now.executeJavaScript(`({note:note.value,ok:ok.checked})`).catch(()=>null);
        },v=>v&&v.note.endsWith("kept through a crash")&&v.ok===true,20000);
        await sleep(2500);
        const after=metrics();
        console.error("crash recovery",JSON.stringify({before,after}));
        await expect("crash: no process or web contents is left behind",async()=>after,m=>m.tabs<=before.tabs&&m.contents<=before.contents,100);
        clean("after a renderer crash the window is still hidden, unfocused and alone");
      }
    }

    const lanServer=()=>`stun:${lan}:${outside.udp}`;
    const gather=target=>target.executeJavaScript(`new Promise(done=>{try{const pc=new RTCPeerConnection({iceServers:[{urls:${JSON.stringify(lanServer())}}]});pc.createDataChannel("x");const found=[];pc.onicecandidate=e=>{if(e.candidate)found.push(e.candidate.candidate)};pc.createOffer().then(o=>pc.setLocalDescription(o));setTimeout(()=>{pc.close();done({found})},3000)}catch(error){done({error:String(error)})}})`);

    if(want("udp")){
      // Only the generated documents are kept off the network: their WebRTC must send nothing, the page's own WebRTC (Voice) is left at its default.
      if(!lan){h.passed.push("udp: skipped, this PC has no LAN address to count on");}
      else{
        docs.set(ids[3],page(4,`<iframe id="nest" srcdoc="<p>nested</p>" style="width:100px;height:40px"></iframe>`));
        await scrollTo(4);
        const c=await showing(4,"udp: document 4 loaded");
        const base=outside.stats.udp;
        if(c){
          const r=await gather(c);say("document gather",JSON.stringify(r));
          await sleep(500);
          // The prelude removes RTCPeerConnection from the document itself, so this case proves that layer; the nested frame below proves the UDP lock.
          await expect("udp: the document has no RTCPeerConnection ("+(r.error?"removed by the prelude":"present")+") and reaches nothing on this PC's LAN address ("+(outside.stats.udp-base)+" packets)",async()=>r.error&&outside.stats.udp-base,n=>n===0,100);
          const frames=c.mainFrame.framesInSubtree.filter(f=>f!==c.mainFrame);
          console.error("udp: nested frames in the document",frames.length);
          if(frames.length){
            const n=await frames[0].executeJavaScript(`new Promise(done=>{try{const pc=new RTCPeerConnection({iceServers:[{urls:${JSON.stringify(lanServer())}}]});pc.createDataChannel("x");pc.createOffer().then(o=>pc.setLocalDescription(o));setTimeout(()=>{pc.close();done("tried")},2500)}catch(error){done(String(error))}})`).catch(error=>"blocked: "+error);
            await sleep(500);
            say("nested",n);
            await expect("udp: a frame nested in a document really ran WebRTC ("+n+") and still reaches nothing",async()=>n==="tried"&&outside.stats.udp-base,v=>v===0,100);
          }else h.passed.push("udp: the document's security policy does not allow a nested frame at all (nothing to test)");
        }
        const hostBase=outside.stats.udp;
        await gather(wc);await sleep(800);
        await expect("udp: the page's own WebRTC still reaches the network by default ("+(outside.stats.udp-hostBase)+" packets)",async()=>outside.stats.udp-hostBase,n=>n>0,3000);
        await expect("udp: nothing reached this PC's HTTP counter",async()=>outside.stats.hits.length,n=>n===0,100);
      }
    }

    // A stand-in for Voice: two peer connections inside the page, a data channel that carries a tick every 100 ms. The voice section and the 80-picture
    // case both run documents under it; the channel must stay open and keep delivering, and no connection may be restarted.
    const voiceStart=async()=>{
      await js(`(async()=>{
        const a=new RTCPeerConnection(),b=new RTCPeerConnection();window.__v={got:0,gaps:0,last:Date.now(),states:[],a,b};
        a.onicecandidate=e=>e.candidate&&b.addIceCandidate(e.candidate);b.onicecandidate=e=>e.candidate&&a.addIceCandidate(e.candidate);
        const ch=a.createDataChannel("voice");b.ondatachannel=e=>{e.channel.onmessage=()=>{const t=Date.now();if(t-window.__v.last>1500)window.__v.gaps++;window.__v.last=t;window.__v.got++}};
        a.onconnectionstatechange=()=>window.__v.states.push(a.connectionState);
        const o=await a.createOffer();await a.setLocalDescription(o);await b.setRemoteDescription(o);const n=await b.createAnswer();await b.setLocalDescription(n);await a.setRemoteDescription(n);
        window.__v.timer=setInterval(()=>{if(ch.readyState==="open")ch.send("tick")},100);
      })()`);
      await expect("voice: the stand-in call connects and delivers",voiceState,v=>v.state==="connected"&&v.got>5,12000);
    };
    const voiceState=()=>js(`({got:window.__v.got,gaps:window.__v.gaps,state:window.__v.a.connectionState,restarts:window.__v.states.filter(s=>s==="connected").length})`);
    const voiceStop=()=>js(`(()=>{clearInterval(window.__v.timer);window.__v.a.close();window.__v.b.close()})()`);
    const voiceHeld=async(label,start)=>{
      const end=await voiceState();
      console.error(label,JSON.stringify({start,end}));
      await expect(label+": the call is still connected",async()=>end,v=>v.state==="connected",100);
      await expect(label+": it kept delivering ("+start.got+" then "+end.got+" ticks)",async()=>end.got-start.got,n=>n>=30,100);
      await expect(label+": no tick was ever more than 1.5 s late ("+end.gaps+" gaps)",async()=>end.gaps,n=>n===0,100);
      await expect(label+": it connected only once, never restarted",async()=>end.restarts,n=>n===1,100);
    };

    if(want("voice")){
      await voiceStart();
      const start=await voiceState();
      for(const n of [1,2,3,4,5,6,7,8,9,10,1]){
        await scrollTo(n);await showing(n,"voice: document "+n+" showing during the call");await sleep(500);
      }
      await scrollEnd(true);await sleep(3000);
      await voiceHeld("voice ("+COUNT+" documents opened and released)",start);
      await voiceStop();
    }

    const loaded=(c,id)=>c.executeJavaScript(`(()=>{const e=document.getElementById(${JSON.stringify(id)});return !!e&&e.complete&&e.naturalWidth>0})()`).catch(()=>null);

    if(want("images")){
      if(!tls)h.passed.push("images: skipped, openssl is not available to make the test certificate");
      else{
        await scrollTo(5);
        const c=await showing(5,"images: document 5 loaded");
        if(c){
          await sleep(3500);
          for(const id of ["i-ok","i-redir","i-run","i-data","i-blob"])await expect("images: "+id+" is drawn",()=>loaded(c,id),v=>v===true,6000);
          for(const id of ["i-priv","i-http","i-html","i-svg","i-fake","i-missing","i-lan","i-lans"])await expect("images: "+id+" is refused and shows its alt text",async()=>await loaded(c,id),v=>v===false,3000);
          const heads=tls.seen.map(s=>s.headers);
          const leaked=heads.filter(x=>x.cookie||x.authorization||x.referer||x.origin||x["proxy-authorization"]);
          await expect("images: "+heads.length+" requests reached the test server, none with a cookie, credential, referer or origin",async()=>leaked.length,n=>n===0,100);
          await expect("images: nothing reached the LAN or loopback HTTP counter",async()=>outside.stats.hits.length,n=>n===0,100);
          await expect("images: the private-address redirect never reached the server",async()=>tls.seen.some(s=>String(s.headers.host).startsWith("private.test")),v=>v===false,100);
          console.error("images: broker totals for this document",JSON.stringify(views.images((await holder(5)).id)));
          clean("after the picture cases the window is still hidden, unfocused and alone");
        }
      }
    }

    if(want("cycles")){
      // More pictures than the old lifetime cap of 64 over 14 open and close cycles: every fresh document draws all of its pictures, memory and
      // web contents stay flat, and view slots are reused.
      if(!tls)h.passed.push("cycles: skipped, openssl is not available to make the test certificate");
      else{
        let served=0;const marks=[];
        for(let cycle=1;cycle<=14;cycle++){
          await scrollTo(1);
          const c=await showing(1,"cycle "+cycle+": document 1 showing");
          if(!c)continue;
          await expect("cycle "+cycle+": all 20 pictures are drawn by a freshly opened document",()=>c.executeJavaScript(`[...document.querySelectorAll("#grid img")].filter(e=>e.complete&&e.naturalWidth>0).length`).catch(()=>0),v=>v===20,8000);
          served+=20;
          await scrollTo(COUNT);await sleep(2600);
          if(cycle%3===0){const m=metrics();marks.push({cycle,views:views.size(),...m});say("cycle",JSON.stringify(marks.at(-1)));}
        }
        console.error("cycles: pictures fetched across the cycles",served,"; marks",JSON.stringify(marks));
        const [first,last]=[marks[0],marks.at(-1)];
        await expect("cycles: "+served+" pictures over 14 cycles (the lifetime cap would be 64) and none refused",async()=>served,n=>n>64,100);
        await expect("cycles: memory does not climb ("+first.mb+" then "+last.mb+" MB)",async()=>last.mb,n=>n<=first.mb*1.4+80,100);
        await expect("cycles: web contents do not leak ("+first.contents+" then "+last.contents+")",async()=>last.contents,n=>n<=first.contents+2,100);
        await expect("cycles: view slots are reused ("+views.partitions().length+")",async()=>views.partitions().length,n=>n<=48,100);
        // One document, 80 distinct valid pictures, with the Voice stand-in running and input arriving while they load: all 80 are drawn, none refused,
        // at most 4 fetches at a time (the rest wait their turn). No clock is moved. Then it is released, reopened and drawn 80 of 80 again.
        const drawnOf=c=>c.executeJavaScript(`[...document.querySelectorAll("#grid img")].filter(e=>e.complete&&e.naturalWidth>0).length`).catch(()=>0);
        await voiceStart();
        const callStart=await voiceState();
        for(const round of [1,2]){
          const base=tls.seen.length;
          await scrollTo(6);
          const c=await showing(6,"80 pictures (open "+round+"): document 6 showing");
          if(!c)continue;
          // Input while the queue is busy: the page is scrolled to and fro and the document is typed into and clicked, all through Chromium's own pipeline.
          for(let i=0;i<6;i++){await scrollTo(i%2?6:5);await sleep(150);}
          await scrollTo(6);
          const own=await showing(6,"80 pictures (open "+round+"): document 6 still showing after the page moved");
          if(own){
            await type(own,"#note","typed "+round);await click(own,"#n");await click(own,"#n");
            await expect("80 pictures (open "+round+"): the document still answers while the pictures load",()=>read(own),v=>v.note.endsWith("typed "+round)&&v.c==="2",4000);
          }
          await expect("80 pictures (open "+round+"): all 80 distinct valid pictures are drawn",()=>drawnOf(c),v=>v===80,30000);
          const id=(await holder(6)).id,stats=views.images(id);
          console.error("80 pictures",round,JSON.stringify({requests:tls.seen.length-base,stats}));
          await expect("80 pictures (open "+round+"): none refused ("+JSON.stringify(stats?.reasons)+")",async()=>stats?.refused,n=>n===0,100);
          await expect("80 pictures (open "+round+"): 80 served",async()=>stats?.served,n=>n===80,100);
          await expect("80 pictures (open "+round+"): never more than 4 fetches at once (peak "+stats?.peakActive+", queue peak "+stats?.peakQueued+")",async()=>stats?.peakActive,n=>n>=1&&n<=4,100);
          // The document is released by scrolling away; its fetches and queue go with it, and the next open starts clean.
          await scrollTo(COUNT);await sleep(2600);
          await expect("80 pictures (open "+round+"): releasing the document leaves no view behind",async()=>views.contents(id)===null||views.contents(id)===undefined,v=>v===true,4000);
        }
        await voiceHeld("80 pictures under the call",callStart);
        await voiceStop();
        clean("after the 80 pictures the window is still hidden, unfocused and alone");
      }
    }
    // Leaves for an end of the transcript and waits for the documents far from it to be released. A document close to the newest answers stays open while
    // they are on screen (document 8 may), so a case that needs a document to open afresh leaves for the far end and checks that it was released.
    const away=async(end=COUNT)=>{await scrollTo(end);await sleep(2600);};
    const idOf=async n=>{for(let i=0;i<40;i++){const x=await holder(n);if(x)return x.id;await sleep(250);}return undefined;};
    const released=(n,label)=>expect(label+": document "+n+" was released while the page was away",async()=>{const x=await holder(n);return !x||!views.contents(x.id);},v=>v===true,12000);
    if(want("reopen")){
      // No fault: from the newest message a document a few answers up, one far up and the same one again each show within 20 s after the one before has been
      // released. A failure here is the transcript or the placeholder, not a recovery path; the trace says where the transcript was put and where it ended up.
      // Each jump is explained the same way whether it passes or not: the open request's phases (request, first navigation, commit, dom-ready, finished, in ms
      // after the request), the renderer's own navigation timing, and what the processes and the main loop were doing over that stretch.
      for(const n of [7,8,2,7]){
        const since=elapsed();
        await scrollTo(n);
        await expect("reopen: document "+n+" has a placeholder once it is scrolled to",async()=>!!(await idOf(n)),v=>v===true,100);
        const t0=Date.now(),id=await idOf(n);
        const c=await showing(n,"reopen: document "+n+" shows within 20 s of the jump",20000);
        const timing=c&&!lean?await c.executeJavaScript(`(()=>{const e=performance.getEntriesByType("navigation")[0];return e?JSON.stringify({fetch:Math.round(e.fetchStart),response:Math.round(e.responseStart),end:Math.round(e.responseEnd),interactive:Math.round(e.domInteractive),dcl:Math.round(e.domContentLoadedEventEnd),load:Math.round(e.loadEventEnd)}):null})()`).catch(()=>null):null;
        diag("reopen document",n,c?"showing after":"NOT showing after",Date.now()-t0,"ms",JSON.stringify({why:explain(id,since),renderer:timing&&JSON.parse(timing)}));
        await away(n>COUNT/2?1:COUNT);
        await released(n,"reopen");
      }
      clean("after the reopen cases the window is still hidden, unfocused and alone");
    }
    if(want("recovery")||want("restore")){
      const cases=want("recovery");
      // A document the page wants showing must appear, or end as failed, in bounded time. Every fault here is injected, deterministic and bounded:
      // a capture that answers late or never, a "loaded" report that arrives late, is lost once, or is always lost. No real input, no network.
      const closed=(id,ms)=>expect("recovery: the document's view is gone",async()=>!views.contents(id),v=>v===true,ms);
      const noteBack=async(n,text)=>{
        await scrollTo(n);
        const c=await showing(n,"recovery: document "+n+" is drawn again");
        if(c)await expect("recovery: what was typed in document "+n+" is kept",()=>read(c),v=>v.note.endsWith(text),6000);
      };
      // What a case did, in one line: requests, WebContents, navigations, dom-ready events, reports and views alive, with the verdict of the ledger. And the
      // same document's timeline on the run's clock (CHAT_TRACE=1): each open with the page's 20 s deadline, each load, each report, and when it was released.
      const verdict=(label,id)=>{
        const t=tally(id);
        diag(label+":",JSON.stringify(t),"why",JSON.stringify(explain(id,0)));
        note(label,"timeline",tagOf(id),JSON.stringify({
          asked:marks.asked.filter(a=>a.id===id).map(a=>({token:a.token,at:a.at,deadline:a.at+20000})),
          closed:marks.closed.filter(a=>a.id===id).map(a=>({through:a.through,keep:a.keep,at:a.at})),
          pages:marks.pages.filter(p=>p.id===id).map(p=>({wc:p.wc,pid:p.pid,frame:p.frame,at:p.at,navs:p.navs,domReady:p.domReady,finished:p.finished,failed:p.failed,gone:p.gone,boot:p.boot})),
          reports:marks.reports.filter(r=>r.id===id).map(r=>({wc:r.wc,token:r.token,result:r.result,at:r.at,deliveredAt:r.deliveredAt}))}));
        return t;
      };
      // What is typed or chosen in a document before it is left: a text, the checkbox and a choice. A password and a script's counter are never kept.
      // The tick is set to the state asked for, never toggled: a document restored from an earlier case may already have it ticked, and a click would turn it
      // off. What the document held before and after is printed, and the state is asserted, so a setup that did not do what the case needs is a setup fault.
      const fill=async(c,label,text,{tick=true}={})=>{
        const before=await look(c);
        await c.executeJavaScript(`(()=>{note.value="";note.dispatchEvent(new Event("input",{bubbles:true}))})()`);
        await type(c,"#note",text);
        await c.executeJavaScript(`(()=>{if(ok.checked!==${tick})ok.click();pick.value="Evening";pick.dispatchEvent(new Event("change",{bubbles:true}))})()`);
        await sleep(500);
        const after=await look(c),shape=v=>({note:v.note,ok:v.ok,pick:v.pick});
        diag("setup:",label,JSON.stringify({set:{note:text,ok:tick,pick:"Evening"},before:shape(before),after:shape(after)}));
        await expect(label+": setup: the document holds exactly what the case sets",()=>look(c),v=>v.note===text&&v.ok===tick&&v.pick==="Evening",3000);
      };
      // A view that was closed answers with an error; here it is a result to assert on, not a reason to stop the run.
      const look=c=>read(c).catch(error=>({gone:String(error?.message??error)}));
      // What the document the manager holds now says, so a view that was replaced is read as the new one: the edit is judged, not the view that was seen.
      const now=id=>{const live=views.contents(id);return live?look(live):{gone:"no view"};};
      // The exact state, not a part of it: the text, the checkbox and the choice are each what the case expects.
      const kept=(label,id,want)=>expect(label+": document 8 holds exactly "+JSON.stringify(want),()=>now(id),v=>v.note===want.note&&v.ok===want.ok&&v.pick===want.pick,8000);
      // One view alive for the document, and it is the one the manager has: a second view that was not released would show here.
      const alone=(label,id)=>expect(label+": one view is alive for the document and it is the one shown",async()=>({...tally(id),shown:views.contents(id)?.id??null,last:marks.pages.filter(p=>p.id===id).at(-1)?.wc??null}),
        v=>v.alive===1&&v.shown!==null&&v.shown===v.last,6000);
      const delayed=(channel,value,report)=>setTimeout(()=>{
        if(report)report.deliveredAt=elapsed();
        note("report",value.state,tagOf(value.id,value.token),"delivered 3000 ms late");
        if(!wc.isDestroyed())wc.send(channel,value);
      },3000);
      fault.later=delayed;
      // A report held until the page's own probe has found the view loaded after the page's 20 s deadline, then delivered 4 s after that probe: inside the
      // 8 s grace the probe starts. The delivery waits for the probe it is meant to follow, not for a clock, and the gate records what happened.
      const holdUntilProbe=gate=>(channel,value,report)=>{
        const heldAt=elapsed(),asked=marks.asked.filter(a=>a.id===value.id).at(-1)??null;
        Object.assign(gate,{id:value.id,asked:asked?.at??null,heldAt,probeAt:null,deliveredAt:null,timedOut:false});
        const deliver=timedOut=>{
          clearInterval(poll);
          Object.assign(gate,{deliveredAt:elapsed(),timedOut});
          if(report)report.deliveredAt=gate.deliveredAt;
          note("report",value.state,tagOf(value.id,value.token),"delivered after the probe",JSON.stringify(gate));
          if(!wc.isDestroyed())wc.send(channel,value);
        };
        const poll=setInterval(()=>{
          if(gate.probeAt==null){
            // Only a probe after the page's 20 s deadline counts (the page's own deadline starts a few ms before the main process hears of the open).
            const probe=gate.asked==null?null:probes.find(p=>p.id===value.id&&p.at>=heldAt&&p.at>=gate.asked+19500&&p.exists&&p.loaded);
            if(probe){gate.probeAt=probe.at;setTimeout(()=>deliver(false),4000);}
            else if(elapsed()-heldAt>60000)deliver(true);
          }
        },100);
      };
      if(cases)for(const [label,set,reset] of [["a capture that answers 1.2 s late",()=>{fault.delay=1200;},()=>{fault.delay=0;}],["a capture that never answers",()=>{fault.hang=true;},()=>{fault.hang=false;}]]){
        await scrollTo(7);
        const c=await showing(7,"recovery ("+label+"): document 7 showing");
        if(!c)continue;
        const id=await idOf(7),text="kept "+label.length;
        await type(c,"#note",text);
        set();
        const t0=Date.now();
        await scrollTo(COUNT);
        await closed(id,12000);
        const took=Date.now()-t0;
        diag("recovery",label,"released after",took,"ms");
        await expect("recovery ("+label+"): the document is released within 10 s ("+took+" ms), the picture of it never holds it",async()=>took,n=>n<10000,100);
        reset();
        await sleep(1000);
        await noteBack(7,text);
        await away();
      }
      // A "loaded" report that comes 3 s late is not a fault: the document is loaded once, not again, no second view is alive, and what was typed comes
      // back. The ledger tells a second load (another WebContents, or another navigation) from a second report of the one load.
      if(cases){
        const label="recovery (a report 3 s late)",text="late edit";
        await scrollTo(8);
        const before=await showing(8,label+": document 8 shows before it is left");
        if(before)await fill(before,label,text);
        await away(1);await released(8,label);
        forget();
        await scrollTo(8);
        const id=await idOf(8);
        await expect(label+": document 8 has a placeholder",async()=>!!id,v=>v===true,100);
        fault.target=id;fault.lateLoaded=1;
        say("case: report 3 s late, fault armed for",tagOf(id),"- its next report is held 3000 ms");
        const c=await showing(8,label+": document 8 shows once it is loaded");
        say("case: report 3 s late, document 8",c?"shown":"not shown");
        await sleep(3500);
        verdict(label,id);
        await expect(label+": the document was opened once, not again",async()=>tally(id),v=>v.loads===1,100);
        await expect(label+": one open request and one WebContents",async()=>tally(id),v=>v.asked===1&&v.pages===1,100);
        await expect(label+": the page was told once",async()=>tally(id),v=>v.reports===1,100);
        await alone(label,id);
        if(c){
          await expect(label+": the shown document is the one that reached dom-ready, not one loaded again",async()=>({boot:(await now(id)).boot,first:marks.pages.find(p=>p.id===id)?.boot}),v=>v.boot>0&&(v.first==null||v.boot===v.first),3000);
          h.passed.push(label+": loaded and visible");
        }
        await kept(label,id,{note:text,ok:true,pick:"Evening"});
        fault.lateLoaded=0;fault.target=null;
      }
      // A "loaded" report that arrives after the page's 20 s deadline, once the page's own probe has found the view loaded: the page gives it the grace
      // period that probe starts, the document is not opened again, and what the person typed and ticked in the meantime is still there afterwards.
      // While the report is held the page does not yet place the view (it has not been told the document loaded), so a small scroll stands in for the
      // person moving the page, which makes the page place it, and the document is then edited with real keys and a real mouse press.
      if(cases){
        const label="recovery (a report after its 20 s deadline)",text="saved edit",gate={};
        await scrollTo(8);
        const before=await showing(8,label+": document 8 shows before it is left");
        // Saved with the box not ticked; the edit made during the hold ticks it, so the exact post-state tells a restore over the edit from one that kept it.
        if(before)await fill(before,label,text,{tick:false});
        await away(1);await released(8,label);
        forget();
        await scrollTo(8);
        const id=await idOf(8);
        await expect(label+": document 8 has a placeholder",async()=>!!id,v=>v===true,100);
        fault.target=id;fault.lateLoaded=1;fault.later=holdUntilProbe(gate);
        say("case: report after its deadline, fault armed for",tagOf(id),"- its next report is held until the page's probe after 20 s, then delivered 4 s later");
        const t0=elapsed();
        await expect(label+": the main process has the document loaded while its report is held",async()=>({loaded:views.loaded(id),held:marks.reports.some(r=>r.id===id&&r.result==="held"),delivered:gate.deliveredAt??null}),v=>v.loaded&&v.held&&v.delivered==null,90000);
        const loadedAt=elapsed()-t0;
        await nudge(8);
        await expect(label+": the page placed the view once the document was loaded",async()=>views.visible(id),v=>v===true,8000);
        const c=views.contents(id);
        const pre=c&&{wc:c.id,pid:c.getOSProcessId(),...await look(c)};
        await expect(label+": a fresh document before the edit (nothing restored yet)",async()=>pre,v=>v&&v.note===""&&v.ok===false&&v.pick==="Morning",100);
        if(c&&pre?.note===""){
          await type(c,"#note","+typed");
          await click(c,"#ok");
        }
        const inHold=c?await look(c):null,heldWhile=gate.deliveredAt==null;
        diag("hold: edited during the hold",JSON.stringify({loadedAt,inHold:inHold&&{note:inHold.note,ok:inHold.ok,pick:inHold.pick},heldWhile,gate:{...gate}}));
        await expect(label+": the edit was made while the report was still held (not a late setup)",async()=>({heldWhile,deliveredAt:gate.deliveredAt}),v=>v.heldWhile,100);
        await expect(label+": during the hold the document shows exactly the edit",async()=>inHold,v=>v&&v.note==="+typed"&&v.ok===true&&v.pick==="Morning",100);
        await expect(label+": the held report is delivered after the page's probe",async()=>({...gate}),v=>v.deliveredAt!=null,90000);
        await expect(label+": the probe came after the page's 20 s deadline ("+(gate.probeAt-gate.asked)+" ms after the open) and found the view loaded",async()=>({...gate}),v=>!v.timedOut&&v.probeAt!=null&&v.probeAt-v.asked>=19500,100);
        await expect(label+": the report was delivered inside the 8 s grace after that probe ("+(gate.deliveredAt-gate.probeAt)+" ms)",async()=>({...gate}),v=>v.probeAt!=null&&v.deliveredAt-v.probeAt>0&&v.deliveredAt-v.probeAt<8000,100);
        await expect(label+": the restore reached the document",()=>now(id),v=>v.pick==="Evening",8000);
        await sleep(1500);
        verdict(label,id);
        note(label,"gate",JSON.stringify(gate));
        // The saved note and tick were the older ones (the text, not ticked); the edit made in the gap wins for the controls it touched, the control it left alone is restored.
        await kept(label,id,{note:"+typed",ok:true,pick:"Evening"});
        const after=views.contents(id),post=after&&{wc:after.id,pid:after.getOSProcessId(),boot:(await look(after)).boot};
        diag("hold: identities",JSON.stringify({pre:pre&&{wc:pre.wc,pid:pre.pid,boot:pre.boot},post}));
        await expect(label+": the same view, process and page as before the edit",async()=>({pre:pre&&{wc:pre.wc,pid:pre.pid,boot:pre.boot},post}),v=>v.pre&&v.post&&v.pre.wc===v.post.wc&&v.pre.pid===v.post.pid&&v.pre.boot===v.post.boot&&v.post.boot>0,100);
        await expect(label+": opened once, one request, one WebContents, one report, nothing closed",async()=>tally(id),v=>v.loads===1&&v.asked===1&&v.pages===1&&v.reports===1&&v.closed===0,100);
        await alone(label,id);
        fault.lateLoaded=0;fault.target=null;fault.later=delayed;
      }
      // A "loaded" report lost once: the page opens the document again from the start after the grace period, and it is drawn. Two loads, two views one after the other.
      if(cases){
        const label="recovery (a report lost once)",text="lost edit";
        await scrollTo(8);
        const before=await showing(8,label+": document 8 shows before it is left");
        if(before)await fill(before,label,text);
        await away(1);await released(8,label);
        forget();
        await scrollTo(8);
        const id=await idOf(8);
        await expect(label+": document 8 has a placeholder",async()=>!!id,v=>v===true,100);
        fault.target=id;fault.dropLoaded=1;
        say("case: report lost once, fault armed for",tagOf(id));
        await expect(label+": the document is opened again within 90 s",async()=>tally(id).loads,n=>n===2,90000);
        say("lost once: loads",tally(id).loads,"place",JSON.stringify(await geometry(8)));
        const c=await showing(8,label+": document 8 is drawn after the second open");
        await sleep(3000);
        verdict(label,id);
        await expect(label+": it stopped at two loads",async()=>tally(id),v=>v.loads===2,100);
        await expect(label+": two open requests, two WebContents and two reports, the first one lost",async()=>({...tally(id),dropped:marks.reports.filter(r=>r.id===id&&r.result==="dropped").length}),v=>v.asked===2&&v.pages===2&&v.reports===2&&v.dropped===1,100);
        await alone(label,id);
        if(c)await expect(label+": the new view is a working page",()=>now(id),v=>v.boot>0,3000);
        await kept(label,id,{note:text,ok:true,pick:"Evening"});
        fault.dropLoaded=0;fault.target=null;
      }
      // A report that never comes: a bounded number of loads, then the document is reported failed and nothing loops.
      if(cases){
        const label="recovery (a report never comes)";
        await away();await released(2,label);
        forget();
        await scrollTo(2);
        const id=await idOf(2);
        await expect(label+": document 2 has a placeholder",async()=>!!id,v=>v===true,100);
        fault.target=id;fault.dropLoaded=1e9;
        say("case: report never comes, fault armed for",tagOf(id));
        await expect(label+": the document ends as failed within 3 minutes (a 20 s wait, three times, and the asking)",()=>js(`document.body.innerText.includes("This artifact could not be displayed.")`),v=>v===true,180000);
        const first=tally(id).loads;
        await sleep(12000);
        const last=tally(id).loads;
        verdict(label,id);
        await expect(label+": at most 3 loads ("+first+")",async()=>first,n=>n>=1&&n<=3,100);
        await expect(label+": no further load over 12 s ("+last+")",async()=>last,n=>n===first,100);
        await expect(label+": its view was closed and none is alive",async()=>({...tally(id),shown:views.contents(id)?.id??null}),v=>v.alive===0&&v.shown===null,5000);
        fault.dropLoaded=0;fault.target=null;
      }
      if(want("restore")){
        // What a person chose in an answer must survive an older saved copy of the same form arriving late, and what they left alone must still come back.
        // Document 9 has radios (see above); each case first saves one choice in every group, a note, a ticked box and a choice, then reopens the document.
        // The keys are real ones through Chromium's input pipeline (focus emulation as in "keys", because the window is hidden); the harness records whether the
        // browser's own input and change events were trusted. A password typed along the way must never come back.
        const order=["a","b","x","y","l1","l2","u1","u2","o"],on=ids=>order.filter(i=>ids.includes(i)).join(",");
        const saved={note:"saved note",ok:true,pick:"Evening"};
        const state=async id=>{
          const live=views.contents(id);
          if(!live)return {gone:"no view"};
          try{return {...await read(live),radios:await live.executeJavaScript(`[...document.querySelectorAll("input[type=radio]")].filter(e=>e.checked).map(e=>e.id).join(",")`)};}
          catch(error){return {gone:String(error?.message??error)};}
        };
        const holds=(label,id,want)=>expect(label+": document 9 holds exactly "+JSON.stringify(want),()=>state(id),
          v=>v.note===want.note&&v.ok===want.ok&&v.pick===want.pick&&v.radios===want.radios&&v.pw==="",10000);
        const focused=new WeakSet();
        const emulate=async c=>{
          if(focused.has(c))return;
          try{if(!c.debugger.isAttached())c.debugger.attach("1.3");await c.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});focused.add(c);}catch(error){say("focus emulation",String(error));}
        };
        // Records every input and change event of this page with whether the browser made it and when (the page's own clock is this run's: same Date.now), and
        // returns what the document holds before any of them, so one read does both.
        const watch=c=>c.executeJavaScript(`(()=>{window.__events=[];for(const type of ["input","change"])document.addEventListener(type,e=>window.__events.push({type,id:e.target.id,trusted:e.isTrusted,at:Date.now()}),true);return {note:note.value,ok:ok.checked,pick:pick.value,pw:pw.value,radios:[...document.querySelectorAll("input[type=radio]")].filter(e=>e.checked).map(e=>e.id).join(",")}})()`);
        const events=c=>c.executeJavaScript(`window.__events`).catch(()=>[]);
        // A read of a view that never answers ends as an answer of its own after `ms`, so it cannot hold the case (the watchdog does not wait for it either).
        const bounded=(work,ms)=>new Promise(resolve=>{
          const timer=setTimeout(()=>resolve({gone:"no answer in "+ms+" ms"}),ms);
          Promise.resolve(work).then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);resolve({gone:String(error?.message??error)});});
        });
        // Which radios are checked and every event so far, in one read.
        const seen=c=>bounded(c.executeJavaScript(`({radios:[...document.querySelectorAll("input[type=radio]")].filter(e=>e.checked).map(e=>e.id).join(","),events:window.__events})`),5000);
        const bring=(c,sel)=>c.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.scrollIntoView({block:"center"});e.focus();return document.activeElement===e})()`);
        const tick=async(c,sel)=>{await bring(c,sel);await click(c,sel);};
        // One key press, once (expect would repeat it): whether the control had the keyboard when the key went in, and when it went in (T+ms, taken just before).
        const press=async(c,sel,keyCode)=>{
          await emulate(c);c.focus();
          const there=await bring(c,sel),at=elapsed();
          c.sendInputEvent({type:"keyDown",keyCode});c.sendInputEvent({type:"keyUp",keyCode});
          await sleep(300);
          return {there,at};
        };
        const choose=async(c,label,from)=>{
          const {there,at}=await press(c,from,"Right");
          await expect(label+": the keyboard was on "+from+" when Right went in",async()=>there,v=>v===true,100);
          return at;
        };
        // Holds the report until the case lets it go, and the case lets it go only after it has seen the person's choice made (`gate.release()`). An independent
        // watchdog, set when the report is held, delivers it anyway and fails the case there and then, naming the last step reached. Its bound is the page's own
        // patience: its probe at 20 s after the open request and the 8 s grace after that (blankWatch), past which a late report finds the document opened
        // again, so it is 27 s after the request, but never less than 4 s after the hold; with no request on the ledger it is 12 s after the hold.
        const hold=gate=>(channel,value,report)=>{
          const heldAt=elapsed(),asked=marks.asked.filter(a=>a.id===value.id).at(-1)?.at??null;
          const limit=asked==null?heldAt+12000:Math.max(heldAt+4000,asked+27000);
          Object.assign(gate,{id:value.id,asked,heldAt,limit,step:"held",deliveredAt:null,expired:false});
          const deliver=expired=>{
            if(gate.deliveredAt!=null)return;
            clearTimeout(watchdog);
            Object.assign(gate,{deliveredAt:elapsed(),expired});
            if(report)report.deliveredAt=gate.deliveredAt;
            note("report",value.state,tagOf(value.id,value.token),expired?"delivered by the watchdog":"delivered on release",JSON.stringify(gate));
            if(!wc.isDestroyed())wc.send(channel,value);
          };
          const watchdog=setTimeout(()=>{
            if(gate.deliveredAt!=null)return;
            h.failures.push("restore case 1: the watchdog expired at T+"+elapsed()+" ms (held at T+"+heldAt+", open asked at T+"+asked+", limit T+"+limit+") before the keyboard's B was seen, so the saved copy was delivered by the watchdog and the order is not proven; last step "+gate.step+" "+JSON.stringify({keySentAt:gate.keySentAt??null,changedAt:gate.changedAt??null,observedAt:gate.observedAt??null,freshAt:gate.freshAt??null}));
            deliver(true);
          },Math.max(0,limit-elapsed()));
          gate.release=()=>deliver(false);
        };
        // Leaves document 9 released after one choice in each radio group (the given one in form one), the note, the ticked box and the choice are set, and a password typed.
        const save=async(label,mark)=>{
          await scrollTo(9);
          const c=await showing(9,label+": document 9 shows before it is left");
          if(!c)return false;
          const id=await idOf(9);
          await fill(c,label,saved.note);
          for(const sel of [mark,"#y","#l2","#u2"])await tick(c,sel);
          await type(c,"#pw","s3cret");
          const want=on([mark.slice(1),"y","l2","u2"]);
          await expect(label+": setup: one choice in each group ("+want+") and the password typed",async()=>({...await state(id),typed:await c.executeJavaScript(`pw.value`).catch(()=>null)}),v=>v.radios===want&&v.note===saved.note&&v.ok===true&&v.pick==="Evening"&&v.typed==="s3cret",3000);
          await away(1);await released(9,label);
          forget();
          return true;
        };
        const after=on(["b","y","l2","u2"]);
        // 1. The saved choice is the radio outside the form that belongs to it (o); B is chosen with the keyboard while the saved copy is held back, and the copy
        // is released only after B has been seen chosen. The order is asserted from stamps, each taken where the event happened: the key went in, the browser's own
        // change event on b (stamped by the page), B seen chosen, the copy released, the copy applied. If the watchdog released it first (see `hold`), that is
        // already a failure of its own and the order is not asserted as well.
        {
          const label="restore (a saved choice arrives after the keyboard chose B)",gate={};
          const inOrder=list=>list.every((t,i)=>typeof t==="number"&&(!i||t>=list[i-1]));
          if(await save(label,"#o")){
            await scrollTo(9);
            const id=await idOf(9);
            fault.target=id;fault.lateLoaded=1;fault.later=hold(gate);
            await expect(label+": the main process has the document loaded while its report is held",async()=>({loaded:views.loaded(id),held:marks.reports.some(r=>r.id===id&&r.result==="held"),delivered:gate.deliveredAt??null}),v=>v.loaded&&v.held&&v.delivered==null,30000);
            // The first read into the document is the recorder, and the only one before the key: it goes in as soon as the report is held, so a view that is slow to
            // answer is waited for while the page places it. Readying the keyboard (focus emulation) goes in beside it, and is waited for before the key.
            const c=views.contents(id);
            gate.step="the recorder's first read";
            const recorder=c?bounded(watch(c),20000):Promise.resolve(null),ready=c?bounded(emulate(c),20000):Promise.resolve(null);
            await nudge(9);
            await expect(label+": the page placed the view once the document was loaded",async()=>views.visible(id),v=>v===true,8000);
            const fresh=await recorder;gate.freshAt=elapsed();
            await expect(label+": a fresh document before the key (nothing restored yet)",async()=>fresh,v=>v&&v.note===""&&v.ok===false&&v.pick==="Morning"&&v.radios==="",100);
            if(c){
              gate.step="readying the keyboard";
              await ready;
              gate.step="the key";
              gate.keySentAt=await choose(c,label,"#a");
              gate.step="waiting to see B chosen";
              const choice=await expect(label+": the key chose B (B alone checked, and the browser's own change event on b)",()=>seen(c),v=>v.radios==="b"&&Array.isArray(v.events)&&v.events.some(e=>e.type==="change"&&e.id==="b"&&e.trusted),3000);
              const change=Array.isArray(choice?.events)?choice.events.find(e=>e.type==="change"&&e.id==="b"&&e.trusted):null;
              if(choice?.radios==="b"&&change){gate.changedAt=change.at-clock;gate.observedAt=elapsed();}
            }
            gate.step="releasing the saved copy";
            gate.release();
            await expect(label+": the saved copy reached the document",()=>state(id),v=>v.pick==="Evening",8000);
            gate.restoredAt=elapsed();
            const stamps=[gate.heldAt,gate.freshAt,gate.keySentAt,gate.changedAt,gate.observedAt,gate.deliveredAt,gate.restoredAt];
            diag(label+": order (held, recorder read, key sent, B changed, B seen, released, applied)",JSON.stringify(stamps),gate.expired?"watchdog expired":"released by the case");
            if(!gate.expired)await expect(label+": strict order: key sent, B changed by the key, B seen, copy released, copy applied",async()=>stamps,inOrder,100);
            await sleep(1500);
            verdict(label,id);
            await holds(label,id,{...saved,radios:after});
            if(c)await expect(label+": nothing the document's own scripts or the restore did counted as the person's",async()=>(await events(c)).filter(e=>e.trusted).map(e=>e.id),v=>v.length>0&&v.every(i=>i==="b"),100);
            await expect(label+": opened once, one request, one WebContents, one report, nothing closed",async()=>tally(id),v=>v.loads===1&&v.asked===1&&v.pages===1&&v.reports===1&&v.closed===0,100);
            fault.lateLoaded=0;fault.target=null;fault.later=delayed;
            await away(1);await released(9,label);
            await scrollTo(9);
            const again=await showing(9,label+": document 9 is drawn again");
            if(again)await holds(label+" (after the reopen)",await idOf(9),{...saved,radios:after});
          }
        }
        // 2. The other order: the saved choice is put back first (a), then the keyboard chooses B.
        {
          const label="restore (the keyboard chooses B after the saved choice came back)";
          if(await save(label,"#a")){
            await scrollTo(9);
            const id=await idOf(9);
            const c=await showing(9,label+": document 9 is drawn again");
            await holds(label+" (before the key)",id,{...saved,radios:on(["a","y","l2","u2"])});
            if(c){
              await watch(c);
              await choose(c,label,"#a");
              await expect(label+": the key chose B and cleared A",()=>state(id),v=>v.radios===after,3000);
              await expect(label+": the keyboard's own events were trusted",()=>events(c),v=>v.some(e=>e.type==="change"&&e.id==="b"&&e.trusted),100);
            }
            await sleep(800);
            await holds(label,id,{...saved,radios:after});
            await away(1);await released(9,label);
            await scrollTo(9);
            const again=await showing(9,label+": document 9 is drawn after the reopen");
            if(again)await holds(label+" (after the reopen)",await idOf(9),{...saved,radios:after});
          }
        }
        // 3. A report lost once and a real choice on the document that was loaded but never reported: closing it must keep the choice and what was saved, not the
        // document's own defaults for what the person left alone.
        {
          const label="restore (a report lost once, B chosen on the first load)";
          if(await save(label,"#a")){
            await scrollTo(9);
            const id=await idOf(9);
            fault.target=id;fault.dropLoaded=1;
            await expect(label+": the main process has the document loaded and the page was not told",async()=>({loaded:views.loaded(id),dropped:marks.reports.some(r=>r.id===id&&r.result==="dropped")}),v=>v.loaded&&v.dropped,30000);
            await nudge(9);
            await expect(label+": the page placed the view once the document was loaded",async()=>views.visible(id),v=>v===true,8000);
            const c=views.contents(id);
            await expect(label+": a fresh document before the key (nothing restored yet)",()=>state(id),v=>v.note===""&&v.ok===false&&v.pick==="Morning"&&v.radios==="",100);
            if(c){
              await watch(c);
              await choose(c,label,"#a");
              await expect(label+": the key chose B",()=>state(id),v=>v.radios==="b",3000);
              await type(c,"#pw","s3cret");
              await sleep(500);
            }
            await expect(label+": the document is opened again within 90 s",async()=>tally(id).loads,n=>n===2,90000);
            const again=await showing(9,label+": document 9 is drawn after the second open");
            await sleep(2000);
            verdict(label,id);
            if(again)await holds(label,id,{...saved,radios:after});
            await expect(label+": it stopped at two loads",async()=>tally(id),v=>v.loads===2,100);
            fault.dropLoaded=0;fault.target=null;
            await away(1);await released(9,label);
            await scrollTo(9);
            const last=await showing(9,label+": document 9 is drawn after the reopen");
            if(last)await holds(label+" (after the reopen)",await idOf(9),{...saved,radios:after});
          }
        }
      }
      clean("after the recovery cases the window is still hidden, unfocused and alone");
    }
    for(const timer of timers)clearInterval(timer);
    tls?.close();
    outside.close();
  };
  run({name:"html-integrated",native:true,artifacts:true,artifactRequest,seed,broker:tls?.broker,viewOptions,viewSend,timeout:only==="smoke"?150000:2400000,workspace:()=>undefined},async h=>{
    try{await scenario(h);}finally{summary();}
  });
})();
