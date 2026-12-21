// Offline: interactive answers (html-app) drawn in Chat the way the app ships them. Each visible document has its own WebContentsView; a
// document that scrolls away is released and drawn again, with what was typed, when it comes back. The real window, preload, artifact store,
// scheme handler, view manager, frame guards, image broker and renderer run around synthetic documents, a fake Voice and local counters.
// Nothing here uses the network beyond 127.0.0.1 and this PC's own LAN address, the model, a microphone, the real desktop's input or an account.
// Input is delivered through Chromium's own input pipeline (sendInputEvent, insertText), not by physical keys: that gap is stated in the report.
// The window is created hidden, unfocusable and off the taskbar, every show/focus path is a recorded violation, and no screen is captured:
// see chat-harness.cjs. Build first, then: npx electron scripts/check-html-integrated.cjs [scale=1.5] [section=name]
const {run}=require("./chat-harness.cjs");
const {app,webContents}=require("electron");
const http=require("node:http"),https=require("node:https"),dgram=require("node:dgram"),os=require("node:os");
const fs=require("node:fs"),path=require("node:path"),{execFileSync,spawnSync}=require("node:child_process");

const scale=Number((process.argv.find(a=>a.startsWith("scale="))??"scale=0").slice(6));
if(scale)app.commandLine.appendSwitch("force-device-scale-factor",String(scale));
const only=process.argv.find(a=>a.startsWith("section="))?.slice(8);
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
  const fault={delay:0,hang:false,dropLoaded:0,lateLoaded:0,target:null,later:null,loads:new Map()};
  const viewOptions={capture:contents=>fault.hang?new Promise(()=>{}):fault.delay?new Promise(r=>setTimeout(r,fault.delay)).then(()=>contents.capturePage()):contents.capturePage()};
  const viewSend=(channel,value)=>{
    if(process.env.CHAT_TRACE&&channel==="artifact-view:state")console.error(".. report",value.state,String(value.id).slice(-4),Date.now()%100000);
    if(channel!=="artifact-view:state"||value.state!=="loaded")return undefined;
    // Each report is one document that reached dom-ready, so this counts how many times a placeholder's document was opened and loaded.
    fault.loads.set(value.id,(fault.loads.get(value.id)??0)+1);
    // The fault is for the document under test only: a neighbour that loads at the same moment keeps its report.
    if(fault.target&&value.id!==fault.target)return undefined;
    if(fault.dropLoaded>0){fault.dropLoaded--;return false;}
    if(fault.lateLoaded>0){fault.lateLoaded--;fault.later(channel,value);return false;}
    return undefined;
  };
  run({name:"html-integrated",native:true,artifacts:true,artifactRequest,seed,broker:tls?.broker,viewOptions,viewSend,timeout:only==="smoke"?150000:2400000,workspace:()=>undefined},async h=>{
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
    const scrollTo=n=>js(`(()=>{const e=document.querySelector('.inline-popout[aria-label="Open Document ${n} in panel"]')?.closest(".inline-html");if(!e)return false;let s=e.parentElement;while(s&&!(s.scrollHeight>s.clientHeight+1&&/auto|scroll/.test(getComputedStyle(s).overflowY)))s=s.parentElement;if(!s)return false;s.style.scrollBehavior="auto";const r=e.getBoundingClientRect(),t=s.getBoundingClientRect();s.scrollTop=Math.max(0,Math.min(s.scrollHeight-s.clientHeight,s.scrollTop+r.top-t.top-(s.clientHeight-r.height)/2));return true})()`);
    // Where the transcript, the page and the containers between them are, and whether the jump-to-latest button is up (the transcript is not following the newest message).
    const geometry=n=>js(`(()=>{const e=document.querySelector('.inline-popout[aria-label="Open Document ${n} in panel"]')?.closest(".inline-html");if(!e)return null;let s=e.parentElement;while(s&&!(s.scrollHeight>s.clientHeight+1&&/auto|scroll/.test(getComputedStyle(s).overflowY)))s=s.parentElement;const up=[];for(let a=s?.parentElement;a;a=a.parentElement)if(a.scrollTop)up.push((a.className||a.tagName)+":"+a.scrollTop);const r=e.getBoundingClientRect(),t=s?.getBoundingClientRect();return {top:s&&Math.round(s.scrollTop),max:s&&s.scrollHeight-s.clientHeight,h:s&&s.clientHeight,doc:t&&[Math.round(r.top-t.top),Math.round(r.bottom-t.top)],up,page:document.scrollingElement.scrollTop,jump:!!document.querySelector(".jv-chat__jump")}})()`);
    const scrollEnd=top=>js(`(()=>{let n=document.querySelector(".inline-html");while(n&&!(n.scrollHeight>n.clientHeight+50&&/auto|scroll/.test(getComputedStyle(n).overflowY)))n=n.parentElement;if(n)n.scrollTop=${top?0:"n.scrollHeight"};return !!n})()`);
    const showing=async(n,label,wait=60000)=>{
      let seen=null;
      const start=await geometry(n);
      await expect(label??"document "+n+" is showing and loaded",async()=>{
        const x=await holder(n);if(!x)return "no placeholder";
        const c=views.contents(x.id);if(!c||!views.visible(x.id))return "not visible";
        const state=await c.executeJavaScript("document.readyState+':'+!!window.__boot").catch(()=>"error");
        seen={id:x.id};return state;
      },state=>state==="complete:true",wait);
      if(!seen){
        const x=await holder(n);
        say("not showing",n,JSON.stringify({x,start,end:await geometry(n),all:(await holders()).map(e=>e.label.slice(9)+"@"+Math.round(e.t)+"/"+Math.round(e.b)),visible:x&&views.visible(x.id),loaded:x&&views.loaded(x.id),size:views.size(),win:await js(`({h:innerHeight,w:innerWidth,top:(()=>{const e=document.elementFromPoint(innerWidth/2,${x?(x.t+x.b)/2:0});return e&&(e.className||e.tagName)})(),text:document.querySelector(".inline-html")?.innerText.slice(0,160),att:(()=>{const e=document.querySelector('[data-artifact-view="${x?.id}"]');return e&&{cls:e.className,st:e.getAttribute("data-state"),ds:{...e.dataset}}})()})`)}));
      }
      return seen?views.contents(seen.id):null;
    };
    const read=c=>c.executeJavaScript(`({note:note.value,ok:ok.checked,pick:pick.value,pw:pw.value,c:document.getElementById("c").textContent,boot:window.__boot,title:document.title})`);
    const point=(c,sel)=>c.executeJavaScript(`(()=>{const b=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
    // A real mouse press through the browser's input pipeline into the document, at the control's own position.
    const click=async(c,sel)=>{
      const o=await point(c,sel),z=c.getZoomFactor(),x=Math.round(o.x*z),y=Math.round(o.y*z);
      c.sendInputEvent({type:"mouseMove",x,y});c.sendInputEvent({type:"mouseDown",x,y,button:"left",clickCount:1});c.sendInputEvent({type:"mouseUp",x,y,button:"left",clickCount:1});
      await sleep(120);
    };
    const type=async(c,sel,text)=>{c.focus();await c.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.focus();if(e.setSelectionRange)e.setSelectionRange(1e4,1e4)})()`);await c.insertText(text);await sleep(80);};
    const trace=process.env.CHAT_TRACE;
    const say=(...a)=>{if(trace)console.error("..",...a);};

    await h.openChat("manual");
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
            await type(c,"#note","note-"+n);await click(c,"#ok");await c.executeJavaScript(`pick.value="Evening";pick.dispatchEvent(new Event("change",{bubbles:true}))`);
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
      for(const n of [7,8,2,7]){
        await scrollTo(n);
        await expect("reopen: document "+n+" has a placeholder once it is scrolled to",async()=>!!(await idOf(n)),v=>v===true,100);
        const t0=Date.now();
        const c=await showing(n,"reopen: document "+n+" shows within 20 s of the jump",20000);
        if(c)console.error("reopen document",n,"showing after",Date.now()-t0,"ms");
        await away(n>COUNT/2?1:COUNT);
        await released(n,"reopen");
      }
      clean("after the reopen cases the window is still hidden, unfocused and alone");
    }
    if(want("recovery")){
      // A document the page wants showing must appear, or end as failed, in bounded time. Every fault here is injected, deterministic and bounded:
      // a capture that answers late or never, a "loaded" report that arrives late, is lost once, or is always lost. No real input, no network.
      const opens=fault.loads;
      fault.later=(channel,value)=>setTimeout(()=>{if(!wc.isDestroyed())wc.send(channel,value);},3000);
      const closed=(id,ms)=>expect("recovery: the document's view is gone",async()=>!views.contents(id),v=>v===true,ms);
      const noteBack=async(n,text)=>{
        await scrollTo(n);
        const c=await showing(n,"recovery: document "+n+" is drawn again");
        if(c)await expect("recovery: what was typed in document "+n+" is kept",()=>read(c),v=>v.note.endsWith(text),6000);
      };
      for(const [label,set,reset] of [["a capture that answers 1.2 s late",()=>{fault.delay=1200;},()=>{fault.delay=0;}],["a capture that never answers",()=>{fault.hang=true;},()=>{fault.hang=false;}]]){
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
        console.error("recovery",label,"released after",took,"ms");
        await expect("recovery ("+label+"): the document is released within 10 s ("+took+" ms), the picture of it never holds it",async()=>took,n=>n<10000,100);
        reset();
        await sleep(1000);
        await noteBack(7,text);
        await away();
      }
      // A "loaded" report that comes 3 s late is not a fault: nothing is opened a second time.
      {
        await away(1);await released(8,"recovery (a report 3 s late)");
        opens.clear();
        await scrollTo(8);
        fault.target=await idOf(8);fault.lateLoaded=1;
        await expect("recovery (a report 3 s late): document 8 has a placeholder",async()=>!!fault.target,v=>v===true,100);
        const c=await showing(8,"recovery (a report 3 s late): document 8 shows once it is loaded");
        await sleep(3500);
        await expect("recovery (a report 3 s late): the document was opened once, not again",async()=>opens.get(fault.target)??0,n=>n===1,100);
        if(c)h.passed.push("recovery (a report 3 s late): loaded and visible");
        fault.lateLoaded=0;fault.target=null;
      }
      // A "loaded" report lost once: the page opens the document again from the start after the grace period, and it is drawn.
      {
        await away(1);await released(8,"recovery (a report lost once)");
        opens.clear();
        await scrollTo(8);
        const id=await idOf(8);
        await expect("recovery (a report lost once): document 8 has a placeholder",async()=>!!id,v=>v===true,100);
        fault.target=id;fault.dropLoaded=1;
        await expect("recovery (a report lost once): the document is opened again within 90 s",async()=>opens.get(id)??0,n=>n===2,90000);
        say("lost once: opens",opens.get(id)??0,"place",JSON.stringify(await geometry(8)));
        const c=await showing(8,"recovery (a report lost once): document 8 is drawn after the second open");
        await sleep(3000);
        await expect("recovery (a report lost once): it stopped at two opens",async()=>opens.get(id)??0,n=>n===2,100);
        if(c)await expect("recovery (a report lost once): the new view is a working page",()=>read(c),v=>v.boot>0,3000);
        fault.dropLoaded=0;fault.target=null;
      }
      // A report that never comes: a bounded number of opens, then the document is reported failed and nothing loops.
      {
        await away();await released(2,"recovery (a report never comes)");
        opens.clear();
        await scrollTo(2);
        const id=await idOf(2);
        await expect("recovery (a report never comes): document 2 has a placeholder",async()=>!!id,v=>v===true,100);
        fault.target=id;fault.dropLoaded=1e9;
        await expect("recovery (a report never comes): the document ends as failed within 3 minutes (a 20 s wait, three times, and the asking)",()=>js(`document.body.innerText.includes("This artifact could not be displayed.")`),v=>v===true,180000);
        const first=opens.get(id)??0;
        await sleep(12000);
        const last=opens.get(id)??0;
        console.error("recovery never loaded: opens",first,"then",last);
        await expect("recovery (a report never comes): at most 3 opens that reached dom-ready ("+first+")",async()=>first,n=>n>=1&&n<=3,100);
        await expect("recovery (a report never comes): no further open over 12 s ("+last+")",async()=>last,n=>n===first,100);
        await expect("recovery (a report never comes): its view was closed",async()=>!views.contents(id),v=>v===true,5000);
        fault.dropLoaded=0;fault.target=null;
      }
      clean("after the recovery cases the window is still hidden, unfocused and alone");
    }
    tls?.close();
    outside.close();
  });
})();
