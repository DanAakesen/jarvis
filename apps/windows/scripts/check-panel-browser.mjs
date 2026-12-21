// Drives the browser pane's real engine (the WebView2 helper in dist/native/browser-host; run `npm run build` first)
// with two local pages: npx electron scripts/check-panel-browser.mjs
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { app, BrowserWindow, screen } from "electron";
import { registerPanelBrowser } from "../electron/panel-browser.mjs";

const userData=mkdtempSync(join(tmpdir(),"jarvis-panel-smoke-"));
app.setPath("userData",userData);
const timeout=setTimeout(()=>{console.error("Native panel smoke timed out.");app.exit(1);},120000);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
void app.whenReady().then(async()=>{
const held=new Set();
let imageReleased=false,resolveImageRequest,releaseImage=()=>{imageReleased=true;};
const imageRequested=new Promise(resolve=>{resolveImageRequest=resolve;});
const docWaiters=[];
const nextDocRequest=()=>new Promise(resolve=>{docWaiters.push(resolve);});
// What the controls page reports: each real click it received and where its list and the page were scrolled to.
const hits=[];
const controlsPage=`<!doctype html><title>Controls</title><style>body{margin:0;font:14px sans-serif}div,button,label{margin:6px 8px}
#row{position:relative;height:44px;border:1px solid #888}#row button{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)}
#list{height:120px;overflow:auto;border:1px solid #888}.veiled{position:relative;display:inline-block}.veil{position:absolute;top:0;bottom:0;background:rgba(0,0,0,.04)}</style>
<script>const hit=n=>fetch("/hit?n="+encodeURIComponent(n));addEventListener("scroll",()=>hit("page:"+Math.round(scrollY)));</script>
<h1>Controls fixture</h1>
<div id="row" role="button" tabindex="0" aria-label="Open order 42" onclick="hit('row')">Order 42<button onclick="event.stopPropagation();hit('archive')">Archive</button></div>
<div tabindex="0" onclick="hit('card')"><p>Card text</p><a href="/forecast">Card link</a></div>
<div id="list" tabindex="0" aria-label="Messages" onscroll="hit('list:'+Math.round(this.scrollTop))">${Array.from({length:30},(_,i)=>`<p>Message ${i+1}</p>`).join("")}</div>
<x-panel></x-panel><script>customElements.define("x-panel",class extends HTMLElement{constructor(){super();this.attachShadow({mode:"open"}).innerHTML="<button>Shadow save</button>";this.shadowRoot.querySelector("button").onclick=()=>hit("shadow");}});</script>
<label><input type="checkbox" style="opacity:0;position:absolute" onchange="hit('subscribe:'+this.checked)"><span>Subscribe</span></label>
<div class="veiled"><button onclick="hit('covered')">Covered button</button><div class="veil" style="left:0;right:0"></div></div>
<div class="veiled"><button style="width:200px" onclick="hit('partial')">Partly hidden</button><div class="veil" style="left:60px;width:80px"></div></div>
<button onclick="hit('delete')">Delete draft</button><div style="height:2400px"></div><p>Bottom</p>`;
const edgeCasesPage=`<!doctype html><title>Edge cases</title><style>body{margin:0;font:14px sans-serif}div,button,label,fieldset{margin:4px 8px}
.scroll-box{height:80px;overflow:auto;border:1px solid #888}</style>
<script>const hit=n=>fetch("/hit?n="+encodeURIComponent(n));</script>
<h1>Edge cases fixture</h1>
<div id="ghost-parent" onclick="hit('ghost-parent')" style="padding:8px;border:1px solid #666"><button style="pointer-events:none" onclick="hit('ghost-child')">Ghost button</button></div>
<label id="ghost-label" onclick="hit('ghost-label')" style="display:inline-block;padding:8px;border:1px solid #666"><button style="pointer-events:none" onclick="hit('ghost-label-child')">Ghost label button</button></label>
<div class="scroll-box"><form><p>LEAK_FORM_SCROLL_TEXT</p><input type="password" value="LEAK_PASS_VAL"><div style="height:220px"></div></form></div>
<div class="scroll-box"><div contenteditable="true" style="height:220px">LEAK_EDITABLE_SCROLL_TEXT</div></div>
<textarea class="scroll-box" aria-label="Notes">LEAK_TEXTAREA_BODY\n${"line\n".repeat(25)}</textarea>
<ul><li><form><p>LEAK_LI_FORM_TEXT</p><input name="iban" value="LEAK_IBAN"></form></li></ul>
<form><input type="text" aria-label="IBAN account" placeholder="DE89"><button type="submit" onclick="event.preventDefault();hit('pay')">Pay now</button></form>
<fieldset disabled><input type="text" aria-label="Fieldset input"><button onclick="hit('fs-btn')">Fieldset button</button></fieldset>
<input type="text" readonly aria-label="Readonly input" value="locked">
<div role="button" aria-disabled="true" tabindex="0" onclick="hit('aria-dis')">Aria disabled button</div>
<select aria-label="Tier" onchange="hit('tier:'+this.value)"><option value="free">Free</option><option value="plus">Plus</option><optgroup disabled label="Locked"><option value="pro">Pro</option></optgroup></select>
<button onclick="hit('ok-edge')">Safe edge button</button>`;
const scrollSinglePage=`<!doctype html><title>Scroll shell</title><style>html,body{margin:0;height:100%;overflow:hidden;font:14px sans-serif}
#header{height:50px;padding:6px}#sole{height:120px;overflow:auto;border:1px solid #888;margin:8px}</style>
<script>const hit=n=>fetch("/hit?n="+encodeURIComponent(n));</script>
<aside id="header"><p>Header item</p></aside>
<div id="sole" aria-label="Sole pane" onscroll="hit('sole:'+Math.round(this.scrollTop))">${Array.from({length:30},(_,i)=>`<p>Pane row ${i+1}</p>`).join("")}</div>`;
const scrollGuardsPage=`<!doctype html><title>Scroll guards</title><style>body{margin:0;padding:8px;font:14px sans-serif}
.box{height:100px;overflow:auto;border:1px solid #888;margin:8px 0}</style>
<script>
const hit=n=>fetch("/hit?n="+encodeURIComponent(n));
addEventListener("scroll",()=>hit("page:"+Math.round(scrollY)));
addEventListener("DOMContentLoaded",async()=>{
  await fetch("/guard-step?n=1");document.body.style.overflow="hidden";await hit("state:locked");
  await fetch("/guard-step?n=2");document.body.style.overflow="";await hit("state:unlocked");
  await fetch("/guard-step?n=3");document.getElementById("modal-box").showModal();await hit("state:modal-open");
  await fetch("/guard-step?n=4");document.getElementById("modal-box").close();await hit("state:modal-closed");
});
</script>
<h1>Scroll guards fixture</h1>
<div id="spoof-aria" class="box" aria-label="Page" onscroll="hit('spoof-aria:'+Math.round(this.scrollTop))">${Array.from({length:25},(_,i)=>`<p>Spoof aria ${i+1}</p>`).join("")}</div>
<div id="spoof-head" class="box" onscroll="hit('spoof-head:'+Math.round(this.scrollTop))"><h2>Page</h2>${Array.from({length:25},(_,i)=>`<p>Spoof head ${i+1}</p>`).join("")}</div>
<dialog id="modal-box"><p>Modal dialog active</p></dialog>
<div style="height:2200px"></div><p>Guard bottom</p>`;
const longPage=`<!doctype html><title>Long site</title><style>body{margin:0;padding:8px;font:14px sans-serif}p,button{display:block;margin:6px 0}
#consent{position:fixed;left:10px;right:10px;bottom:10px;background:#fff;border:2px solid #222;padding:8px;z-index:10}</style>
<script>const hit=n=>fetch("/hit?n="+encodeURIComponent(n));</script>
<h1>Long site fixture</h1>
${Array.from({length:115},(_,i)=>`<p>Article paragraph ${i+1}</p><button onclick="hit('early-${i+1}')">Early button ${i+1}</button>`).join("")}
<button onclick="hit('bottom-action')">Bottom action</button>
<a href="/first">Bottom link</a>
<div id="consent" role="dialog" aria-modal="true"><p>Cookie preferences</p><button onclick="this.closest('#consent').remove();hit('consent-accepted')">Accept cookies</button></div>`;
const readingScrollPage=`<!doctype html><title>Reading scroll</title><style>body{margin:0;padding:8px;font:14px sans-serif}
#outer{height:200px;overflow:auto;border:1px solid #888;padding:6px;margin:8px 0}
#inner{height:110px;overflow:auto;border:1px solid #444;padding:4px;margin:6px 0}
#side{height:100px;overflow:auto;border:1px solid #888;padding:4px;margin:8px 0}</style>
<script>
const hit=n=>fetch("/hit?n="+encodeURIComponent(n));
const lastSent={root:0,outer:0,inner:0,side:0};
const report=(name,pos,force=false)=>{
  const now=performance.now();
  if(!force&&now-lastSent[name]<60)return;
  lastSent[name]=now;
  void hit("rs:"+name+":"+Math.round(pos)+":"+Math.round(now));
};
const stateHit=tag=>hit("rs-pos:"+tag+":"+Math.round(scrollY)+":"+Math.round(outer.scrollTop)+":"+Math.round(inner.scrollTop)+":"+Math.round(side.scrollTop));
addEventListener("scroll",()=>report("root",scrollY));
addEventListener("DOMContentLoaded",async()=>{
  const outer=document.getElementById("outer"),inner=document.getElementById("inner"),side=document.getElementById("side"),modal=document.getElementById("reading-modal");
  window.outer=outer;window.inner=inner;window.side=side;
  outer.addEventListener("scroll",()=>report("outer",outer.scrollTop));
  inner.addEventListener("scroll",()=>report("inner",inner.scrollTop));
  side.addEventListener("scroll",()=>report("side",side.scrollTop));
  for(;;){
    const r=await fetch("/reading-cmd");
    if(!r.ok)break;
    const cmd=(await r.text()).trim();
    if(cmd==="done")break;
    if(cmd==="wheel"){window.dispatchEvent(new WheelEvent("wheel",{deltaY:24,bubbles:true}));await stateHit("after-wheel");}
    else if(cmd==="keydown"){window.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}));await stateHit("after-keydown");}
    else if(cmd==="modal-open"){modal.showModal();await stateHit("modal-open");}
    else if(cmd==="modal-close"){modal.close();await stateHit("modal-close");}
    else if(cmd==="near-inner-edge"){inner.scrollTop=Math.max(0,inner.scrollHeight-inner.clientHeight-14);await stateHit("near-inner-edge");}
    else if(cmd.startsWith("snap:")){await stateHit(cmd.slice(5));}
  }
});
</script>
<h1>Reading scroll fixture</h1>
<div id="outer" aria-label="Outer feed">
  <div id="inner" aria-label="Inner thread">${Array.from({length:18},(_,i)=>`<p>Thread line ${i+1}</p>`).join("")}</div>
  ${Array.from({length:24},(_,i)=>`<p>Outer item ${i+1}</p>`).join("")}
</div>
<div id="side" aria-label="Side pane">${Array.from({length:20},(_,i)=>`<p>Side note ${i+1}</p>`).join("")}</div>
<dialog id="reading-modal"><p>Reading modal active</p></dialog>
<div style="height:2400px"></div><p>Reading bottom</p>`;
const readingCmdQueue=[];
let readingCmdRes=null;
const sendReadingCmd=cmd=>{
  if(readingCmdRes&&!readingCmdRes.writableEnded){
    const res=readingCmdRes;readingCmdRes=null;held.delete(res);
    res.writeHead(200,{"content-type":"text/plain"});res.end(cmd);
    return;
  }
  readingCmdQueue.push(cmd);
};
const guardSteps=new Map();
const releaseGuardStep=n=>{
  const step=guardSteps.get(n);
  if(step?.res){if(!step.res.writableEnded){step.res.writeHead(204);step.res.end();}held.delete(step.res);guardSteps.delete(n);return;}
  guardSteps.set(n,{released:true});
};
function releaseHeld(){
  imageReleased=true;
  for(const res of held){
    if(!res.writableEnded){
      try{res.writeHead(200,{"content-type":"image/svg+xml"});res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>');}catch{}
    }
  }
  held.clear();
}
const fixture=createServer((req,res)=>{
  if(req.url==="/icon.svg"){
    res.writeHead(200,{"content-type":"image/svg+xml"});
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7"/></svg>');
    return;
  }
  if(req.url==="/held-image.svg"){
    held.add(res);
    res.on("close",()=>held.delete(res));
    releaseImage=()=>{
      imageReleased=true;
      held.delete(res);
      if(!res.writableEnded){
        res.writeHead(200,{"content-type":"image/svg+xml"});
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>');
      }
    };
    resolveImageRequest();
    return;
  }
  if(req.url?.startsWith("/held-document")){
    held.add(res);
    res.on("close",()=>held.delete(res));
    docWaiters.shift()?.();
    return;
  }
  if(req.url?.startsWith("/hit?")){
    hits.push(new URL(req.url,"http://fixture").searchParams.get("n"));
    res.writeHead(204);res.end();
    return;
  }
  if(req.url==="/controls"){
    res.writeHead(200,{"content-type":"text/html"});
    res.end(controlsPage);
    return;
  }
  if(req.url==="/edge-cases"){
    res.writeHead(200,{"content-type":"text/html"});
    res.end(edgeCasesPage);
    return;
  }
  if(req.url?.startsWith("/guard-step?")){
    const step=Number(new URL(req.url,"http://fixture").searchParams.get("n"));
    if(guardSteps.get(step)?.released){guardSteps.delete(step);res.writeHead(204);res.end();return;}
    held.add(res);
    res.on("close",()=>held.delete(res));
    guardSteps.set(step,{res});
    return;
  }
  if(req.url==="/scroll-guards"){
    res.writeHead(200,{"content-type":"text/html"});
    res.end(scrollGuardsPage);
    return;
  }
  if(req.url==="/scroll-single"){
    res.writeHead(200,{"content-type":"text/html"});
    res.end(scrollSinglePage);
    return;
  }
  if(req.url==="/long-page"){
    res.writeHead(200,{"content-type":"text/html"});
    res.end(longPage);
    return;
  }
  if(req.url==="/reading-scroll"){
    res.writeHead(200,{"content-type":"text/html"});
    res.end(readingScrollPage);
    return;
  }
  if(req.url==="/reading-cmd"){
    if(readingCmdQueue.length){
      res.writeHead(200,{"content-type":"text/plain"});
      res.end(readingCmdQueue.shift());
      return;
    }
    held.add(res);
    readingCmdRes=res;
    res.on("close",()=>{held.delete(res);if(readingCmdRes===res)readingCmdRes=null;});
    return;
  }
  if(req.url==="/plain"){
    res.writeHead(200,{"content-type":"text/plain"});
    res.end("Plain text fixture");
    return;
  }
  if(req.url==="/slow-image"){
    res.writeHead(200,{"content-type":"text/html"});
    res.end('<title>Slow image</title><h1>Readable before image</h1><img src="/held-image.svg" alt="slow">');
    return;
  }
  res.writeHead(200,{"content-type":"text/html"});
  res.end(req.url==="/escape"?`<title>Escape</title><script>location.href="jarvis-custom:open"</script>`:
    `<title>Panel ${req.url.slice(1)}</title><link rel="icon" href="/icon.svg"><p>Local browser fixture</p><a href="/forecast">Open forecast</a><form><input type="password" value="hidden-example"></form>`);
});
fixture.listen(0,"127.0.0.1");
await once(fixture,"listening");
const url="http://127.0.0.1:"+fixture.address().port;
const closedServer=createServer();
closedServer.listen(0,"127.0.0.1");
await once(closedServer,"listening");
const unreachable=`http://127.0.0.1:${closedServer.address().port}/unreachable`;
await new Promise(resolve=>closedServer.close(resolve));
const win=new BrowserWindow({width:900,height:600,show:true,frame:false,transparent:true,webPreferences:{sandbox:true,contextIsolation:true}});
await win.loadURL("about:blank");
const events=[];
let call;
win.webContents.send=(channel,value)=>{
  if(channel==="panel:state"){
    events.push(value);
    if(value.openUrl&&call)void call(owner,value.id,"bounds",{x:0,y:65,width:440,height:500}).catch(()=>{});
  }
};
const owner={},one="web-"+crypto.randomUUID(),two="web-"+crypto.randomUUID();
const panel=registerPanelBrowser({window:win,owns:e=>e===owner,allowed:()=>true,userData,ipcMain:{handle:(_channel,fn)=>{call=fn;}},
  scale:()=>screen.getDisplayMatching(win.getBounds()).scaleFactor});
const latest=id=>events.findLast(e=>e.id===id&&"url" in e);
async function until(id,test,what){
  for(const end=Date.now()+15000;Date.now()<end;await sleep(50)){const e=latest(id);if(e&&test(e))return e;}
  throw Error("Waited for "+what+": "+JSON.stringify(latest(id)));
}
try{
  await assert.rejects(call({},one,"navigate",url));
  await assert.rejects(call(owner,one,"navigate","file:///windows/"));
  await Promise.all([call(owner,one,"navigate",url+"/first"),call(owner,two,"navigate",url+"/second")]);
  await call(owner,one,"bounds",{x:0,y:65,width:440,height:500});
  await call(owner,two,"bounds",{x:450,y:65,width:440,height:500});
  await until(one,e=>e.url===url+"/first"&&e.title==="Panel first"&&!e.loading,"first page");
  await until(two,e=>e.url===url+"/second"&&!e.loading,"second page");
  await until(one,()=>events.some(e=>e.id===one&&e.favicon?.startsWith("iVBORw0KGgo")),"Edge site icon");
  await call(owner,one,"navigate",url+"/second");
  await until(one,e=>e.url===url+"/second"&&e.back&&!e.loading,"history");
  await call(owner,one,"back");
  await until(one,e=>e.url===url+"/first"&&e.forward&&e.title==="Panel first","back");
  await call(owner,two,"navigate",url+"/escape");
  await until(two,e=>e.url===url+"/escape"&&!e.loading,"escape page");
  await sleep(500);
  assert.equal(latest(two).url,url+"/escape","a page left http(s)");
  const signal=new AbortController().signal;
  const decision=(kind,tabId,input)=>panel.runDecision({kind,tabId,input,expiresAt:Date.now()+10000},signal);
  const seen=await decision("inspect",one);
  const activity=id=>events.filter(e=>e.id===id&&"operation" in e).map(e=>e.operation);
  assert.deepEqual(activity(one),["Reading",""]);
  assert.deepEqual(activity(two),[]);
  assert.equal(seen.url,url+"/first");
  assert.ok(!seen.elements.some(e=>e.role==="scroll area"&&e.name==="Page"),"unscrollable page must not list root Page scroll area");
  assert.doesNotMatch(JSON.stringify(seen),/hidden-example/);
  const link=seen.elements.find(e=>e.role==="link"&&e.name==="Open forecast");
  assert.ok(link);
  const follow={tabId:one,snapshotId:seen.snapshotId,elementIndex:link.index,action:"click"};
  await assert.rejects(decision("act",two,follow));
  await decision("act",one,follow);
  assert.equal((await decision("inspect",one)).url,url+"/forecast");
  assert.equal((await decision("inspect",two)).url,url+"/escape");
  await assert.rejects(decision("act",one,follow));
  assert.deepEqual(activity(one).slice(-2),["Interacting",""],"failed actions also clear the working indicator");
  await call(owner,one,"share",true);
  assert.equal(panel.sharedContext(one).windowsTab.id,one);
  // An explicit new tab must leave the shared page intact and cannot inherit its permission.
  const grant=panel.sharedContext(one).windowsTab.grant;
  const fresh="web-"+crypto.randomUUID();
  const createFresh={kind:"open",create:true,tabId:fresh,url:url+"/first",expiresAt:Date.now()+10000};
  await assert.rejects(panel.runDecision({...createFresh,grant},signal),/Sharing ended/);
  assert.equal((await panel.runDecision(createFresh,signal)).tabId,fresh);
  assert.equal(events.filter(e=>e.id===fresh&&e.openUrl).length,1);
  assert.equal((await decision("inspect",fresh)).url,url+"/first");
  assert.equal(panel.sharedContext(fresh),undefined);
  const readOriginal=()=>panel.runDecision({kind:"inspect",tabId:one,grant,expiresAt:Date.now()+5000},signal);
  assert.equal((await readOriginal()).url,url+"/forecast");
  await call(owner,fresh,"close");
  await call(owner,one,"hide");
  assert.equal(panel.sharedContext(one),undefined,"a hidden tab is still shared without a grant check");
  await call(owner,one,"bounds",{x:0,y:65,width:440,height:500});
  await call(owner,one,"share",false);
  await assert.rejects(readOriginal(),/Sharing ended/);
  await call(owner,one,"share",true);
  await assert.rejects(readOriginal(),/Sharing ended/);
  assert.notEqual(panel.sharedContext(one).windowsTab.grant,grant);
  await call(owner,one,"share",false);
  await call(owner,two,"close");
  await assert.rejects(decision("inspect",two));

  // Automated open + follow-up inspect succeeds once the HTML main document is readable, even while an image hangs.
  const slow="web-"+crypto.randomUUID();
  const opened=await panel.runDecision({kind:"open",create:true,tabId:slow,url:url+"/slow-image",expiresAt:Date.now()+8000},signal);
  assert.equal(opened.tabId,slow);
  await imageRequested;
  assert.equal(imageReleased,false,"open waited for the held image");
  assert.equal(latest(slow)?.loading,true,"tab should stay loading while the held image is pending");
  const slowSeen=await panel.runDecision({kind:"inspect",tabId:slow,expiresAt:Date.now()+5000},signal);
  assert.equal(slowSeen.url,url+"/slow-image");
  assert.ok(slowSeen.elements.some(e=>e.role==="heading"&&e.name==="Readable before image"),"heading not readable before image release");
  assert.equal(imageReleased,false,"inspect waited for the held image");
  assert.equal(latest(slow)?.loading,true,"tab finished loading before the held image was released");
  releaseImage();
  await until(slow,e=>e.url===url+"/slow-image"&&!e.loading,"held image completion");

  // Non-HTML HTTP response still resolves cleanly.
  await panel.runDecision({kind:"open",tabId:slow,url:url+"/plain",expiresAt:Date.now()+8000},signal);
  assert.equal(latest(slow)?.url,url+"/plain");

  // Negative evidence: an HTTP error page (DOMContentLoaded with IsErrorPage=true) must still fail load.
  await assert.rejects(panel.runDecision({kind:"open",tabId:slow,url:unreachable,expiresAt:Date.now()+8000},signal),/The browser could not load this address\./);

  // Negative evidence: a hung main document must not claim success; it fails on expiry and can be superseded.
  const firstHung=nextDocRequest();
  const cancelHung=new AbortController();
  const hungOpen=panel.runDecision({kind:"open",tabId:slow,url:url+"/held-document?case=expire",expiresAt:Date.now()+3000},cancelHung.signal);
  await firstHung;
  await sleep(300);
  cancelHung.abort("expired");
  await assert.rejects(hungOpen,/The browser operation expired\./);

  const secondHung=nextDocRequest();
  const superseded=panel.runDecision({kind:"open",tabId:slow,url:url+"/held-document?case=supersede",expiresAt:Date.now()+8000},signal);
  await secondHung;
  const replacement=panel.runDecision({kind:"open",tabId:slow,url:url+"/first",expiresAt:Date.now()+8000},signal);
  await assert.rejects(superseded,/A newer address replaced this one\./);
  assert.equal((await replacement).tabId,slow);
  assert.equal((await decision("inspect",slow)).url,url+"/first");
  await call(owner,slow,"close");

  // Shared control and scrolling on a page built the way real sites are: nested controls, wrappers, an inner list
  // that scrolls, an open shadow root, a checkbox drawn by its label, overlays and a long page.
  const ctl="web-"+crypto.randomUUID();
  await call(owner,ctl,"navigate",url+"/controls");
  await call(owner,ctl,"bounds",{x:0,y:65,width:440,height:500});
  await until(ctl,e=>e.url===url+"/controls"&&!e.loading,"controls page");
  const named=(page,name,role)=>{const found=page.elements.find(e=>e.name===name&&(!role||e.role===role));assert.ok(found,name+" listed: "+JSON.stringify(page.elements.map(e=>[e.role,e.name])));return found;};
  const waitHit=async(test,what)=>{for(const end=Date.now()+5000;Date.now()<end;await sleep(50))if(hits.some(test))return;throw Error("No "+what+": "+JSON.stringify(hits));};
  const quiet=async()=>{await sleep(400);return hits.splice(0);};
  // Not shared: reading, links and scroll areas only; index 0 is reserved for the scrollable root Page.
  let page=await decision("inspect",ctl);
  assert.ok(!page.elements.some(e=>["button","checkbox"].includes(e.role)),"an unshared tab lists no controls");
  assert.deepEqual(page.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  assert.deepEqual(Object.keys(page.elements[0]).sort(),["index","name","role","value"],"Page entry must keep existing shape");
  assert.equal(named(page,"Messages","scroll area").value,"more below");
  named(page,"Message 3","text");
  // Explicit root Page scroll at top edge refuses without moving the page or the inner list.
  await assert.rejects(decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:0,action:"scroll",direction:"up"}),/unavailable/,"root Page at top edge");
  assert.deepEqual(await quiet(),[],"root Page up at top edge moved something");
  // Explicit root Page scroll down moves only the root window, and stale snapshot reuse is rejected.
  page=await decision("inspect",ctl);
  const rootDownSnap=page.snapshotId;
  await decision("act",ctl,{tabId:ctl,snapshotId:rootDownSnap,elementIndex:0,action:"scroll",direction:"down"});
  await waitHit(h=>/^page:[1-9]/.test(h),"explicit root Page scroll down");
  assert.ok(!(await quiet()).some(h=>h.startsWith("list:")),"explicit root Page scroll moved inner list");
  await assert.rejects(decision("act",ctl,{tabId:ctl,snapshotId:rootDownSnap,elementIndex:0,action:"scroll",direction:"down"}),/The page changed/,"stale snapshot rejected on root Page scroll");
  assert.deepEqual(await quiet(),[],"stale root Page scroll moved something");
  page=await decision("inspect",ctl);
  assert.deepEqual(page.elements[0],{index:0,role:"scroll area",name:"Page",value:"more above and below"});
  // Explicit root Page scroll up returns to the top.
  await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:0,action:"scroll",direction:"up"});
  await waitHit(h=>h==="page:0","explicit root Page scroll up");
  await quiet();
  page=await decision("inspect",ctl);
  assert.deepEqual(page.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  // Scroll root Page all the way to the bottom end using explicit index 0, verify "more above", and refuse further down.
  for(let step=0;step<20;step++){
    page=await decision("inspect",ctl);
    if(page.elements[0]?.value==="more above")break;
    await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:0,action:"scroll",direction:"down"});
  }
  await quiet();
  page=await decision("inspect",ctl);
  assert.deepEqual(page.elements[0],{index:0,role:"scroll area",name:"Page",value:"more above"});
  await assert.rejects(decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:0,action:"scroll",direction:"down"}),/unavailable/,"root Page at bottom edge");
  assert.deepEqual(await quiet(),[],"root Page down at bottom edge moved something");
  // Return root Page to the top via explicit index 0 before checking inner scroller and shared controls.
  for(let step=0;step<20;step++){
    page=await decision("inspect",ctl);
    if(page.elements[0]?.value==="more below")break;
    await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:0,action:"scroll",direction:"up"});
  }
  await waitHit(h=>h==="page:0","root Page returned to top");
  await quiet();
  page=await decision("inspect",ctl);
  assert.deepEqual(page.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Message 3").index,action:"scroll",direction:"down"});
  await waitHit(h=>/^list:[1-9]/.test(h),"inner list scroll");
  assert.ok(!(await quiet()).some(h=>h.startsWith("page:")),"the inner list moved, not the page");
  page=await decision("inspect",ctl);
  assert.equal(named(page,"Messages","scroll area").value,"more above and below");
  await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Messages").index,action:"scroll",direction:"up"});
  await waitHit(h=>h==="list:0","inner list back at the top");
  page=await decision("inspect",ctl);
  await assert.rejects(decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Messages").index,action:"scroll",direction:"up"}),/unavailable/,"nothing moves further up");
  page=await decision("inspect",ctl);
  await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Controls fixture").index,action:"scroll",direction:"down"});
  await waitHit(h=>/^page:[1-9]/.test(h),"page scroll down");
  page=await decision("inspect",ctl);
  await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Controls fixture").index,action:"scroll",direction:"up"});
  await waitHit(h=>h==="page:0","page scroll up");
  await quiet();

  await call(owner,ctl,"share",true);
  const ctlGrant=panel.sharedContext(ctl).windowsTab.grant;
  const shared=(kind,input)=>panel.runDecision({kind,tabId:ctl,grant:ctlGrant,input,expiresAt:Date.now()+10000},signal);
  const click=async name=>{const seen=await shared("inspect");return shared("act",{tabId:ctl,snapshotId:seen.snapshotId,elementIndex:named(seen,name).index,action:"click"});};
  page=await shared("inspect");
  assert.deepEqual(page.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  // Preserve ordering of real controls after the reserved Page entry.
  const controlOrder=["Open order 42","Archive","Shadow save","Subscribe","Partly hidden","Delete draft"].map(n=>named(page,n).index);
  assert.ok(controlOrder.every((idx,i)=>i===0||idx>controlOrder[i-1]),"real control ordering drifted: "+JSON.stringify(controlOrder));
  // A wrapper around its own text and link is not a control; the row and the button inside it are two controls.
  assert.ok(!page.elements.some(e=>e.role==="button"&&/Card/.test(e.name)),"a wrapper around a link is not a button");
  named(page,"Card link","link");named(page,"Card text","text");named(page,"Message 3","text");
  await click("Open order 42");
  await waitHit(h=>h==="row","row click");
  assert.deepEqual(await quiet(),["row"],"the row was clicked beside its own Archive button");
  await click("Archive");
  await waitHit(h=>h==="archive","nested button click");
  await click("Shadow save");
  await waitHit(h=>h==="shadow","click inside an open shadow root");
  await click("Subscribe");
  await waitHit(h=>h==="subscribe:true","checkbox drawn by its label");
  await click("Partly hidden");
  await waitHit(h=>h==="partial","click beside a partial overlay");
  await quiet();
  await assert.rejects(click("Covered button"),/covers/);
  await assert.rejects(click("Delete draft"),/owner's yes/);
  assert.ok(!(await quiet()).some(h=>h==="covered"||h==="delete"),"a covered or irreversible control was clicked");
  // Grant loss: the old grant is refused, and a shared snapshot gives no control to the unshared tab.
  page=await shared("inspect");
  await call(owner,ctl,"share",false);
  const save={tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Shadow save").index,action:"click"};
  await assert.rejects(shared("act",save),/Sharing ended/);
  await assert.rejects(decision("act",ctl,save),/changed/);
  assert.ok(!(await quiet()).includes("shadow"),"a click landed after sharing ended");
  // Inner-list edge isolation when the page itself CAN scroll: scrolling the inner list up at its top edge must not scroll the page.
  page=await decision("inspect",ctl);
  await decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Controls fixture").index,action:"scroll",direction:"down"});
  await waitHit(h=>/^page:[1-9]/.test(h),"page scrolled down before inner edge check");
  await quiet();
  page=await decision("inspect",ctl);
  await assert.rejects(decision("act",ctl,{tabId:ctl,snapshotId:page.snapshotId,elementIndex:named(page,"Messages").index,action:"scroll",direction:"up"}),/unavailable/);
  assert.ok(!(await quiet()).some(h=>h.startsWith("page:")),"inner list at top edge transferred scroll to page");
  await call(owner,ctl,"close");

  // Scroll shell: targeting a non-scrolling entry must not transfer scroll to an unrelated single scrolling pane.
  const shell="web-"+crypto.randomUUID();
  await call(owner,shell,"navigate",url+"/scroll-single");
  await call(owner,shell,"bounds",{x:0,y:65,width:440,height:500});
  await until(shell,e=>e.url===url+"/scroll-single"&&!e.loading,"scroll shell page");
  await quiet();
  page=await decision("inspect",shell);
  assert.ok(!page.elements.some(e=>e.role==="scroll area"&&e.name==="Page"),"locked root shell must not list Page scroll area");
  named(page,"Sole pane","scroll area");
  await assert.rejects(decision("act",shell,{tabId:shell,snapshotId:page.snapshotId,elementIndex:named(page,"Header item").index,action:"scroll",direction:"down"}),/unavailable/);
  assert.deepEqual(await quiet(),[],"scroll on non-scrolling header transferred to unrelated pane");
  // Whole-page scroll (no elementIndex) still moves the sole open pane; out-of-range elementIndex is rejected as changed.
  page=await decision("inspect",shell);
  await assert.rejects(decision("act",shell,{tabId:shell,snapshotId:page.snapshotId,elementIndex:99,action:"scroll",direction:"down"}),/The page changed/);
  assert.deepEqual(await quiet(),[],"out-of-range scroll index moved pane");
  page=await decision("inspect",shell);
  await decision("act",shell,{tabId:shell,snapshotId:page.snapshotId,action:"scroll",direction:"down"});
  await waitHit(h=>/^sole:[1-9]/.test(h),"whole-page scroll on sole pane");
  await quiet();
  await call(owner,shell,"close");

  // Root scroll guards: spoofed inner "Page" labels are distinguished, and root lock / modal-block are skipped on
  // inspect and rechecked on scroll without falling back to an inner pane.
  const guard="web-"+crypto.randomUUID();
  await call(owner,guard,"navigate",url+"/scroll-guards");
  await call(owner,guard,"bounds",{x:0,y:65,width:440,height:500});
  await until(guard,e=>e.url===url+"/scroll-guards"&&!e.loading,"scroll guards page");
  await quiet();
  let guardSeen=await decision("inspect",guard);
  assert.deepEqual(guardSeen.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  assert.equal(guardSeen.elements.filter(e=>e.role==="scroll area"&&e.name==="Page").length,1,"only index 0 may use name Page");
  const spoofAreas=guardSeen.elements.filter(e=>e.role==="scroll area"&&e.name==="Inner pane: Page");
  assert.equal(spoofAreas.length,2,"spoofed inner Page scrollers must remain listed with a distinguished label");
  // Scrolling a spoofed inner scroller moves only that inner pane, never the root.
  await decision("act",guard,{tabId:guard,snapshotId:guardSeen.snapshotId,elementIndex:spoofAreas[0].index,action:"scroll",direction:"down"});
  await waitHit(h=>/^spoof-aria:[1-9]/.test(h),"spoofed inner scroller moved");
  assert.ok(!(await quiet()).some(h=>h.startsWith("page:")),"spoofed inner scroller moved root window");
  // Lock root AFTER inspect: scrolling index 0 must recheck lock, refuse as unavailable, and never fall back to inner panes.
  guardSeen=await decision("inspect",guard);
  assert.deepEqual(guardSeen.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  releaseGuardStep(1);
  await waitHit(h=>h==="state:locked","root locked");
  await quiet();
  await assert.rejects(decision("act",guard,{tabId:guard,snapshotId:guardSeen.snapshotId,elementIndex:0,action:"scroll",direction:"down"}),/unavailable/,"locked root recheck must refuse");
  assert.deepEqual(await quiet(),[],"locked root scroll moved root or fell back to inner pane");
  guardSeen=await decision("inspect",guard);
  assert.ok(!guardSeen.elements.some(e=>e.role==="scroll area"&&e.name==="Page"),"locked root must not list Page");
  assert.equal(guardSeen.elements.filter(e=>e.role==="scroll area"&&e.name==="Inner pane: Page").length,2,"spoofed inner panes stay distinguished while root is locked");
  // Unlock, then open a native modal dialog AFTER inspect: scrolling index 0 must recheck modal block and refuse without fallback.
  releaseGuardStep(2);
  await waitHit(h=>h==="state:unlocked","root unlocked");
  await quiet();
  guardSeen=await decision("inspect",guard);
  assert.deepEqual(guardSeen.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  releaseGuardStep(3);
  await waitHit(h=>h==="state:modal-open","modal opened");
  await quiet();
  await assert.rejects(decision("act",guard,{tabId:guard,snapshotId:guardSeen.snapshotId,elementIndex:0,action:"scroll",direction:"down"}),/unavailable/,"modal-blocked root recheck must refuse");
  assert.deepEqual(await quiet(),[],"modal-blocked root scroll moved root or fell back to inner pane");
  guardSeen=await decision("inspect",guard);
  assert.ok(!guardSeen.elements.some(e=>e.role==="scroll area"&&e.name==="Page"),"modal-blocked root must not list Page");
  releaseGuardStep(4);
  await waitHit(h=>h==="state:modal-closed","modal closed");
  await quiet();
  guardSeen=await decision("inspect",guard);
  assert.deepEqual(guardSeen.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  await call(owner,guard,"close");

  // Edge cases: pointer-events:none over clickable parent, sensitive form & scroll-area text guard, disabled fields, stale grant/ids.
  const edge="web-"+crypto.randomUUID();
  await call(owner,edge,"navigate",url+"/edge-cases");
  await call(owner,edge,"bounds",{x:0,y:65,width:440,height:500});
  await until(edge,e=>e.url===url+"/edge-cases"&&!e.loading,"edge cases page");
  await quiet();
  // Unshared: no controls, no leaked form/editable/textarea text, shared actions refused.
  let edgeSeen=await decision("inspect",edge);
  assert.ok(!edgeSeen.elements.some(e=>["button","textbox","combobox","checkbox","radio"].includes(e.role)),"unshared edge page listed controls");
  assert.doesNotMatch(JSON.stringify(edgeSeen),/LEAK_/,"sensitive form/editable/textarea text leaked on unshared tab");
  assert.ok(!edgeSeen.elements.some(e=>e.role==="scroll area"&&!(e.index===0&&e.name==="Page")),"sensitive scroll containers must not be listed as scroll areas");
  await assert.rejects(decision("act",edge,{tabId:edge,snapshotId:edgeSeen.snapshotId,action:"keys",keys:["Tab"]}),/unavailable/);
  // Shared: sensitive text still guarded, disabled/readonly fields excluded, pointer-events:none never clicks parent, optgroup disabled refused.
  await call(owner,edge,"share",true);
  const edgeGrant1=panel.sharedContext(edge).windowsTab.grant;
  const edgeAct=(grant,kind,input)=>panel.runDecision({kind,tabId:edge,grant,input,expiresAt:Date.now()+10000},signal);
  edgeSeen=await edgeAct(edgeGrant1,"inspect");
  assert.doesNotMatch(JSON.stringify(edgeSeen),/LEAK_/,"sensitive form/editable/textarea text leaked on shared tab");
  for(const forbidden of ["Pay now","IBAN account","Fieldset input","Fieldset button","Readonly input","Aria disabled button"]){
    assert.ok(!edgeSeen.elements.some(e=>e.name===forbidden),forbidden+" should not be listed");
  }
  await assert.rejects(edgeAct(edgeGrant1,"act",{tabId:edge,snapshotId:edgeSeen.snapshotId,elementIndex:named(edgeSeen,"Ghost button").index,action:"click"}),/covers/);
  edgeSeen=await edgeAct(edgeGrant1,"inspect");
  await assert.rejects(edgeAct(edgeGrant1,"act",{tabId:edge,snapshotId:edgeSeen.snapshotId,elementIndex:named(edgeSeen,"Ghost label button").index,action:"click"}),/covers/);
  assert.deepEqual(await quiet(),[],"pointer-events:none child clicked its clickable parent");
  // Disabled optgroup option is rejected while enabled option succeeds.
  edgeSeen=await edgeAct(edgeGrant1,"inspect");
  await assert.rejects(edgeAct(edgeGrant1,"act",{tabId:edge,snapshotId:edgeSeen.snapshotId,elementIndex:named(edgeSeen,"Tier","combobox").index,action:"select",value:"Pro"}),/changed/);
  edgeSeen=await edgeAct(edgeGrant1,"inspect");
  await edgeAct(edgeGrant1,"act",{tabId:edge,snapshotId:edgeSeen.snapshotId,elementIndex:named(edgeSeen,"Tier","combobox").index,action:"select",value:"Plus"});
  await waitHit(h=>h==="tier:plus","enabled option selected");
  await quiet();
  // Re-sharing invalidates prior snapshot for shared actions even when re-shared with a fresh grant.
  edgeSeen=await edgeAct(edgeGrant1,"inspect");
  await call(owner,edge,"share",false);
  await call(owner,edge,"share",true);
  const edgeGrant2=panel.sharedContext(edge).windowsTab.grant;
  assert.notEqual(edgeGrant2,edgeGrant1);
  await assert.rejects(edgeAct(edgeGrant2,"act",{tabId:edge,snapshotId:edgeSeen.snapshotId,elementIndex:named(edgeSeen,"Safe edge button").index,action:"click"}),/changed/);
  assert.deepEqual(await quiet(),[],"snapshot from earlier grant clicked after re-share");
  await call(owner,edge,"close");

  // Long page (>100 elements): preserves unshared behavior, exposes late consent dialog on-screen, and exposes on-screen controls after scroll.
  const longTab="web-"+crypto.randomUUID();
  await call(owner,longTab,"navigate",url+"/long-page");
  await call(owner,longTab,"bounds",{x:0,y:65,width:440,height:500});
  await until(longTab,e=>e.url===url+"/long-page"&&!e.loading,"long page");
  await quiet();
  const checkIndices=snap=>{
    assert.ok(snap.elements.length<=100,"snapshot exceeded 100 elements: "+snap.elements.length);
    snap.elements.forEach((e,i)=>assert.equal(e.index,i,"snapshot indices must stay contiguous"));
  };
  let longSeen=await decision("inspect",longTab);
  checkIndices(longSeen);
  assert.ok(!longSeen.elements.some(e=>e.role==="button"),"unshared long page exposed buttons");
  assert.ok(!longSeen.elements.some(e=>e.role==="scroll area"&&e.name==="Page"),"modal consent dialog must block root Page scroll area");
  named(longSeen,"Cookie preferences","text");
  await call(owner,longTab,"share",true);
  const longGrant=panel.sharedContext(longTab).windowsTab.grant;
  const longShared=(kind,input)=>panel.runDecision({kind,tabId:longTab,grant:longGrant,input,expiresAt:Date.now()+10000},signal);
  longSeen=await longShared("inspect");
  checkIndices(longSeen);
  assert.ok(!longSeen.elements.some(e=>e.role==="scroll area"&&e.name==="Page"),"modal consent dialog must block root Page on shared inspect too");
  assert.ok(!longSeen.elements.some(e=>e.name==="Bottom action"),"Bottom action should be past the initial 100-element budget before scroll");
  const acceptBtn=named(longSeen,"Accept cookies","button");
  await longShared("act",{tabId:longTab,snapshotId:longSeen.snapshotId,elementIndex:acceptBtn.index,action:"click"});
  await waitHit(h=>h==="consent-accepted","late consent dialog click on >100-element page");
  await quiet();
  // After dismissing the modal, root Page is reserved at index 0 within the 100-element cap and scrolls the long page explicitly.
  longSeen=await longShared("inspect");
  checkIndices(longSeen);
  assert.equal(longSeen.elements.length,100,"long page should keep exact 100-element cap with reserved Page entry");
  assert.deepEqual(longSeen.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  let sawMiddle=false,clickedBottom=false;
  for(let step=0;step<35;step++){
    longSeen=await longShared("inspect");
    checkIndices(longSeen);
    assert.equal(longSeen.elements[0]?.role,"scroll area");
    assert.equal(longSeen.elements[0]?.name,"Page");
    if(longSeen.elements[0].value==="more above and below")sawMiddle=true;
    if(!clickedBottom){
      const bottomBtn=longSeen.elements.find(e=>e.role==="button"&&e.name==="Bottom action");
      if(bottomBtn){
        try{
          await longShared("act",{tabId:longTab,snapshotId:longSeen.snapshotId,elementIndex:bottomBtn.index,action:"click"});
          clickedBottom=true;
          continue;
        }catch(err){if(!/covers|unavailable/.test(String(err)))throw err;}
      }
    }
    if(longSeen.elements[0].value==="more above")break;
    await longShared("act",{tabId:longTab,snapshotId:longSeen.snapshotId,elementIndex:0,action:"scroll",direction:"down"});
  }
  assert.ok(sawMiddle,"expected intermediate 'more above and below' state while scrolling long page");
  await waitHit(h=>h==="bottom-action","on-screen control after scrolling >100-element page");
  longSeen=await longShared("inspect");
  checkIndices(longSeen);
  assert.deepEqual(longSeen.elements[0],{index:0,role:"scroll area",name:"Page",value:"more above"});
  await assert.rejects(longShared("act",{tabId:longTab,snapshotId:longSeen.snapshotId,elementIndex:0,action:"scroll",direction:"down"}),/unavailable/,"long page bottom edge must refuse further down scroll");
  await quiet();
  await call(owner,longTab,"close");

  // Smooth one-shot + continuous reading scroll in real WebView2: motion over time, stop, manual cancel, modal cancel,
  // edge auto-stop/refusal, stale/re-share rejection, unshared rejection, later-action cancel, and nested isolation.
  const readTab="web-"+crypto.randomUUID();
  await call(owner,readTab,"navigate",url+"/reading-scroll");
  await call(owner,readTab,"bounds",{x:0,y:65,width:440,height:500});
  await until(readTab,e=>e.url===url+"/reading-scroll"&&!e.loading,"reading scroll page");
  await quiet();
  const samplePos=async tag=>{
    hits.length=0;
    sendReadingCmd("snap:"+tag);
    await waitHit(h=>h.startsWith("rs-pos:"+tag+":"),"reading position "+tag);
    const entry=hits.findLast(h=>h.startsWith("rs-pos:"+tag+":"));
    const [,,r,o,i,s]=entry.split(":");
    return {root:Number(r),outer:Number(o),inner:Number(i),side:Number(s)};
  };
  const triggerCmd=async(cmd,tag)=>{
    hits.length=0;
    sendReadingCmd(cmd);
    await waitHit(h=>h.startsWith("rs-pos:"+tag+":"),"reading cmd "+cmd);
    const entry=hits.findLast(h=>h.startsWith("rs-pos:"+tag+":"));
    const [,,r,o,i,s]=entry.split(":");
    return {root:Number(r),outer:Number(o),inner:Number(i),side:Number(s)};
  };

  // 1. Unshared: continuous and stop are refused, while one-shot smooth scroll glides over time (~0.8 viewport).
  let rSeen=await decision("inspect",readTab);
  assert.equal("supportsContinuousScroll" in rSeen,false,"unshared inspect must omit supportsContinuousScroll");
  assert.deepEqual(rSeen.elements[0],{index:0,role:"scroll area",name:"Page",value:"more below"});
  await assert.rejects(decision("act",readTab,{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",mode:"continuous",direction:"down",elementIndex:0}),/Sharing ended|unavailable/);
  await assert.rejects(decision("act",readTab,{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",mode:"stop"}),/Sharing ended|unavailable/);
  assert.deepEqual(await samplePos("unshared-zero"),{root:0,outer:0,inner:0,side:0});
  hits.length=0;
  const stepStart=Date.now();
  const oneShotOut=await decision("act",readTab,{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",direction:"down",elementIndex:0});
  const stepElapsed=Date.now()-stepStart;
  assert.deepEqual(oneShotOut,{acted:true,action:"scroll"});
  assert.equal("scrollState" in oneShotOut,false);
  const stepPos=await samplePos("after-oneshot");
  assert.ok(stepPos.root>=300&&stepPos.root<=460,"expected ~0.8 viewport one-shot glide, got "+stepPos.root);
  assert.ok(stepElapsed>=220,"one-shot scroll should glide over time, not jump instantly ("+stepElapsed+"ms)");
  assert.equal(stepPos.outer,0);assert.equal(stepPos.inner,0);assert.equal(stepPos.side,0);
  // Return to top via one-shot up.
  rSeen=await decision("inspect",readTab);
  await decision("act",readTab,{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",direction:"up",elementIndex:0});
  assert.equal((await samplePos("back-top")).root,0);

  // 2. Re-share invalidates prior snapshot for continuous scroll.
  await call(owner,readTab,"share",true);
  const rGrant1=panel.sharedContext(readTab).windowsTab.grant;
  const rSnapOld=await panel.runDecision({kind:"inspect",tabId:readTab,grant:rGrant1,expiresAt:Date.now()+10000},signal);
  await call(owner,readTab,"share",false);
  await call(owner,readTab,"share",true);
  const rGrant2=panel.sharedContext(readTab).windowsTab.grant;
  let endedCount=0;
  const rShared=(kind,input)=>panel.runDecision({kind,tabId:readTab,grant:rGrant2,input,expiresAt:Date.now()+10000},signal,()=>endedCount++);
  await assert.rejects(rShared("act",{tabId:readTab,snapshotId:rSnapOld.snapshotId,action:"scroll",mode:"continuous",direction:"down",elementIndex:0}),/The page changed/);
  assert.equal((await samplePos("reshare-zero")).root,0);

  // 3. Continuous root reading motion (~30px/s over time) + real stop with stale snapshot and no elementIndex/direction.
  rSeen=await rShared("inspect");
  assert.equal(rSeen.supportsContinuousScroll,true,"shared inspect must advertise supportsContinuousScroll:true");
  const contSnap=rSeen.snapshotId;
  await assert.rejects(rShared("act",{tabId:readTab,snapshotId:contSnap,action:"scroll",mode:"bogus",direction:"down",elementIndex:0}),/Invalid page action/);
  await assert.rejects(rShared("act",{tabId:readTab,snapshotId:contSnap,action:"scroll",mode:"stop",direction:"down"}),/Invalid page action/);
  await assert.rejects(rShared("act",{tabId:readTab,snapshotId:contSnap,action:"scroll",mode:"stop",elementIndex:0}),/Invalid page action/);
  const contStart=await rShared("act",{tabId:readTab,snapshotId:contSnap,action:"scroll",mode:"continuous",direction:"down",elementIndex:0});
  assert.deepEqual(contStart,{acted:true,action:"scroll",scrollState:"running"});
  const p1=await samplePos("cont-t0");
  assert.ok(p1.root>=1,"continuous scroll must measure real movement before replying");
  await sleep(650);
  const p2=await samplePos("cont-t1");
  const deltaRoot=p2.root-p1.root;
  assert.ok(deltaRoot>=10&&deltaRoot<=45,"continuous root scroll should glide slowly over time (~30px/s), moved "+deltaRoot+"px in 650ms");
  assert.equal(p2.outer,0);assert.equal(p2.inner,0);assert.equal(p2.side,0);
  // Stale snapshot reuse is rejected without starting a second loop.
  await assert.rejects(rShared("act",{tabId:readTab,snapshotId:contSnap,action:"scroll",mode:"continuous",direction:"down",elementIndex:0}),/The page changed/);
  // Re-start continuous scroll, then stop using the already-consumed (stale in-page) start snapshotId with NO elementIndex/direction.
  rSeen=await rShared("inspect");
  const activeStartSnap=rSeen.snapshotId;
  await rShared("act",{tabId:readTab,snapshotId:activeStartSnap,action:"scroll",mode:"continuous",direction:"down",elementIndex:0});
  await sleep(200);
  const stopOut=await rShared("act",{tabId:readTab,snapshotId:activeStartSnap,action:"scroll",mode:"stop"});
  assert.deepEqual(stopOut,{acted:true,action:"scroll",scrollState:"stopped"});
  // Second stop is idempotent.
  const stopOut2=await rShared("act",{tabId:readTab,snapshotId:activeStartSnap,action:"scroll",mode:"stop"});
  assert.deepEqual(stopOut2,{acted:true,action:"scroll",scrollState:"stopped"});
  const stoppedAt=await samplePos("stopped-t0");
  await sleep(350);
  const stoppedLater=await samplePos("stopped-t1");
  assert.equal(stoppedLater.root,stoppedAt.root,"real stop must freeze reading scroll completely");

  // 4. Manual wheel, manual keydown, and native modal dialog each cancel continuous scroll immediately.
  for(const [cmd,tag] of [["wheel","after-wheel"],["keydown","after-keydown"],["modal-open","modal-open"]]){
    rSeen=await rShared("inspect");
    await rShared("act",{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",mode:"continuous",direction:"down",elementIndex:0});
    await sleep(180);
    const beforeEnd=endedCount;
    const atCancel=await triggerCmd(cmd,tag);
    await sleep(350);
    const afterCancel=await samplePos("post-"+tag);
    assert.equal(endedCount,beforeEnd+1,"one end notification for "+cmd);
    assert.equal(afterCancel.root,atCancel.root,cmd+" must cancel continuous scroll immediately");
  }
  await triggerCmd("modal-close","modal-close");

  // 5. Nested inner scroll area isolation + later-action cancel + edge auto-stop & edge refusal.
  rSeen=await rShared("inspect");
  const innerArea=named(rSeen,"Inner thread","scroll area");
  const beforeNested=await samplePos("nested-t0");
  await rShared("act",{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",mode:"continuous",direction:"down",elementIndex:innerArea.index});
  await sleep(450);
  const duringNested=await samplePos("nested-t1");
  assert.ok(duringNested.inner>=beforeNested.inner+8,"nested inner scroll area must advance over time");
  assert.equal(duringNested.outer,beforeNested.outer,"nested inner scroll must not move outer pane");
  assert.equal(duringNested.root,beforeNested.root,"nested inner scroll must not move root page");
  assert.equal(duringNested.side,0,"nested inner scroll must not move unrelated side pane");
  // Later action (wait) cancels active continuous scroll.
  rSeen=await rShared("inspect");
  await rShared("act",{tabId:readTab,snapshotId:rSeen.snapshotId,action:"wait",waitMs:40});
  const afterWait0=await samplePos("after-wait-0");
  await sleep(320);
  const afterWait1=await samplePos("after-wait-1");
  assert.equal(afterWait1.inner,afterWait0.inner,"later action must cancel active continuous scroll");
  // Move inner near its bottom edge, start continuous down, verify auto-stop at edge without leaking to outer/root/side, then refuse at edge.
  const beforeEdge=endedCount;
  await triggerCmd("near-inner-edge","near-inner-edge");
  rSeen=await rShared("inspect");
  await rShared("act",{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",mode:"continuous",direction:"down",elementIndex:named(rSeen,"Inner thread","scroll area").index});
  await sleep(750);
  const atEdge0=await samplePos("edge-t0");
  await sleep(300);
  const atEdge1=await samplePos("edge-t1");
  assert.equal(endedCount,beforeEdge+1,"one end notification at boundary");
  assert.equal(atEdge1.inner,atEdge0.inner,"inner continuous scroll must auto-stop at bottom edge");
  assert.equal(atEdge1.outer,beforeNested.outer,"edge auto-stop must not transfer to outer pane");
  assert.equal(atEdge1.root,beforeNested.root,"edge auto-stop must not transfer to root page");
  assert.equal(atEdge1.side,0,"edge auto-stop must not transfer to unrelated side pane");
  rSeen=await rShared("inspect");
  await assert.rejects(rShared("act",{tabId:readTab,snapshotId:rSeen.snapshotId,action:"scroll",mode:"continuous",direction:"down",elementIndex:named(rSeen,"Inner thread","scroll area").index}),/unavailable/,"continuous scroll at bottom edge must refuse");
  sendReadingCmd("done");
  await call(owner,readTab,"close");

  console.log("PASS: two WebView2 tabs displayed together, independent navigation and history, http(s) only, tab-bound link navigation, post-action observation, stale-snapshot rejection, sharing, hide/restore, close, held-image open/inspect readiness, error-page rejection, hung-document handling, shared clicks on nested, shadow-root, label-drawn and partly covered controls, refusal of covered/pointer-events:none/irreversible ones, inner-list and page scrolling without edge transfer, sensitive form/scroll-area text guards, disabled/readonly field guards, long-page (>100 elements) late consent dialog and post-scroll controls, smooth one-shot and continuous shared reading scroll (motion over time, stop, manual/modal/action cancel, nested isolation, edge auto-stop, stale/unshared rejection), and grant isolation.");
}catch(e){console.error(e);process.exitCode=1;}
finally{releaseHeld();clearTimeout(timeout);await panel.reset();win.destroy();fixture.closeAllConnections();fixture.close();app.exit(process.exitCode??0);}

}).catch(e=>{console.error(e);app.exit(1);});
