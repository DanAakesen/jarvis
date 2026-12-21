// Real-time reading on Windows, hidden and offscreen: the owner's shared document scrolls with real Chromium motion while a
// lookup is in flight; the stop lands on the exact line, nothing else is interrupted, and every receipt says only what happened.
// Real here: the page scroll engine, requestAnimationFrame motion, panel-browser.runDecision, workspace-feed, the Chat and Voice
// transports. Synthetic: the server (frames and receipts), the helper program (it runs `evaluate` in a hidden page) and the
// owner's wheel (a dispatched page event). Nothing is shown, focused, typed into, sent to a live service or heard.
import {app,BrowserWindow} from "electron";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import {once} from "node:events";
import {registerPanelBrowser} from "../electron/panel-browser.mjs";
import {lineDecoder,startBrowserHost} from "../electron/browser-host.mjs";
import {workspaceFeed} from "../electron/workspace-feed.mjs";
import {createChatTransport} from "../electron/chat-transport.mjs";
import {createVoiceTransport} from "../electron/voice-transport.mjs";

app.setPath("userData",mkdtempSync(join(tmpdir(),"jarvis-realtime-")));
app.disableHardwareAcceleration();
// The joined run has many more steps (it took about three minutes on a saturated CPU); the runner's own 240 s limit still bounds it.
setTimeout(()=>{console.error("Real-time reading check timed out.");app.exit(1);},process.env.JARVIS_JOINED_BACKEND?210000:120000).unref();

const wait=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,what,ms=6000)=>{const end=Date.now()+ms;for(;;){const v=await fn();if(v)return v;if(Date.now()>end)throw Error("Timed out: "+what);await wait(20);}};
const uuid=()=>crypto.randomUUID();
const enc=new TextEncoder();
const lines=300,lineHeight=40;

function document(title,organizer){
  const rows=Array.from({length:lines},(_,i)=>`<p id="line-${i}" style="margin:0;height:${lineHeight}px">${i===120?`Meeting notes. Organizer: ${organizer}.`:"Line "+i}</p>`).join("");
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="margin:0">${rows}`;
}

// The page without anchors: a wrapper with an id that is the whole page, a pinned header, and paragraphs with no id.
function plain(){
  const rows=Array.from({length:lines},(_,i)=>`<p style="margin:0;height:${lineHeight}px">Plain line ${i}</p>`).join("");
  return `<!doctype html><meta charset="utf-8"><title>Plain</title><body style="margin:0"><header id="top" style="position:fixed;top:0;left:0;right:0;height:30px;background:white">Site</header><main id="main">${rows}</main>`;
}
const digest=text=>createHash("sha256").update(text).digest("hex").slice(0,32);
let organizer="Ada";

async function main(){
  const server=createServer((request,response)=>{
    response.writeHead(200,{"Content-Type":"text/html"});
    response.end(request.url.startsWith("/plain")?plain():document(request.url==="/calendar"?"Calendar":"Shared document",organizer));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const site="http://127.0.0.1:"+server.address().port;

  // One hidden offscreen page per tab. The fake helper answers `evaluate` in the page and refuses native input.
  const pages=new Map(),inputs=[],focuses=[];
  const make=async path=>{
    const win=new BrowserWindow({show:false,width:900,height:600,useContentSize:true,focusable:false,
      webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
    win.webContents.setAudioMuted(true);
    await win.loadURL(site+path);
    const id="web-"+uuid();
    pages.set(id,{win,url:site+path,hold:null,evaluations:[]});
    return id;
  };
  const tabA=await make("/doc"),tabB=await make("/calendar"),tabC=await make("/plain"),tabD=await make("/doc"),tabF=await make("/doc");
  const wc=id=>pages.get(id).win.webContents;
  const js=(id,code)=>wc(id).executeJavaScript(code);
  const top=id=>js(id,"document.scrollingElement.scrollTop");
  const topLine=id=>js(id,"[...document.querySelectorAll('p')].find(p=>p.getBoundingClientRect().bottom>0).id");
  assert.equal(await js(tabA,"document.hidden"),false,"the hidden page must still animate");
  assert.equal(wc(tabA).isOffscreen(),true);

  const children=[];
  const spawn=()=>{
    const child=new EventEmitter();
    child.stdin=new PassThrough();child.stdout=new PassThrough();child.kill=()=>child.emit("exit",1);
    child.stdin.on("data",lineDecoder(message=>{
      const reply=value=>child.stdout.write(JSON.stringify({type:"reply",id:message.id,ok:true,value})+"\n");
      if(message.op==="input"){inputs.push(message);child.stdout.write(JSON.stringify({type:"reply",id:message.id,ok:false,error:"refused"})+"\n");return;}
      if(message.op!=="evaluate"){reply(null);return;}
      const page=pages.get(message.tab);
      const stopping=message.script.includes('(...["stop",'),verifying=message.script.includes('(...["verify",');
      // A stop can be held after it ran in the page, to let something else happen while its answer is still on the way.
      // So can a read of a recorded passage: the page answered, the answer has not arrived.
      const run=()=>wc(message.tab).executeJavaScript(message.script).then(async value=>{
        if(stopping&&page.holdStop){page.stopRan=true;await page.holdStop;}
        if(verifying&&page.holdVerify){page.verifyRan=true;await page.holdVerify;}
        reply(value);
      },()=>child.stdout.write(JSON.stringify({type:"reply",id:message.id,ok:false,error:"failed"})+"\n"));
      page.evaluations.push(message.script);
      if(page.hold&&message.script.includes('(...["inspect",'))void page.hold.then(run);else void run();
    }));
    children.push(child);
    setImmediate(()=>child.stdout.write(JSON.stringify({type:"ready"})+"\n"));
    return child;
  };
  const owner={};let call;
  const window={isDestroyed:()=>false,getContentSize:()=>[1000,700],getNativeWindowHandle:()=>Buffer.alloc(8),on(){},
    webContents:{send(){},focus(){focuses.push(1);},getZoomFactor:()=>1}};
  const panel=registerPanelBrowser({window,owns:e=>e===owner,allowed:()=>true,userData:app.getPath("userData"),
    ipcMain:{handle:(_,fn)=>call=fn},startHost:o=>startBrowserHost({...o,spawn})});
  const openShared=async id=>{
    await call(owner,id,"navigate",pages.get(id).url);
    children[0].stdout.write(JSON.stringify({type:"state",tab:id,url:pages.get(id).url,loading:false,readable:true})+"\n");
    await call(owner,id,"bounds",{x:0,y:0,width:500,height:300});
    await call(owner,id,"share",true);
  };
  for(const id of [tabA,tabB,tabC,tabD,tabF])await openShared(id);
  const grant=id=>panel.sharedContext(id).windowsTab.grant;

  // Joined mode: the same real feed, panel and pages, against the real backend channel, receipt route and draft routes that
  // `check-passage-handoff-parity.mjs --joined` runs on a loopback port. It replaces the synthetic server below.
  if(process.env.JARVIS_JOINED_BACKEND){
    const {joinedBackend}=await import("./realtime-reading-joined.mjs");
    await joinedBackend({base:process.env.JARVIS_JOINED_BACKEND,panel,workspaceFeed,make,openShared,pages,js,wc,top,call,owner,until,wait,uuid,lineHeight,inputs,focuses});
    assert.equal(inputs.length,0,"no native input was ever sent");
    assert.equal(focuses.length,0,"nothing took the keyboard");
    console.log("Joined passage check passed: the real feed, panel and Chromium pages against the real channel, receipt route, hand-off and draft routes, no native input.");
    // Electron has been seen to hang while quitting here, so the process ends itself instead of waiting for a clean exit.
    process.kill(process.pid);
    return;
  }

  // The real feed against a synthetic server; every POST is recorded.
  const lease=uuid();
  let stream,session=uuid();
  const posts=[],ready=[];
  let gate=null;
  const request=async(method,path,body,headers,_ok,_raw,signal)=>{
    if(path==="/now/events"){
      return new Response(new ReadableStream({start(c){
        stream={push:(name,data)=>c.enqueue(enc.encode("event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n"))};
        signal?.addEventListener("abort",()=>{try{c.close();}catch{/* closed */}},{once:true});
      }}));
    }
    posts.push({method,path,body});
    // A receipt can be held on its way, to let the workspace session change while the server has not answered yet.
    if(gate&&path===gate.path)await gate.promise;
    return new Response(null,{status:204});
  };
  const feed=workspaceFeed(request,e=>{if(e.type==="ready")ready.push(e);},panel.runDecision,panel.sharedContext,undefined,panel.resolvePassage);
  feed.start(lease);
  await until(()=>stream,"event stream");
  const connect=async()=>{const n=ready.length;session=uuid();stream.push("workspace-ready",{sessionId:session,windowsTurnOrigin:true,windowsVoiceTab:true});await until(()=>ready.length>n,"workspace-ready");};
  await connect();

  // Chat and Voice capture the same shared tab through the real transports; each carries the grant the server will echo.
  const snapshot={device:{kind:"desktop",label:"Jarvis Windows"},contextPanelOpen:true,view:{page:"home",focusedViewId:tabA},
    windows:[tabA,tabB].map(viewId=>({viewId,title:"Document",front:viewId===tabA,state:"open",pinned:false,placement:"auto"}))};
  await feed.publish(lease,snapshot);
  const captured=feed.captureOrigin();
  let submitted;
  const chat=createChatTransport(async(_m,path,body)=>{if(path==="/conversation/sessions")return Response.json({id:"1"});submitted=body;throw Error("Intercepted");},()=>{},feed);
  await assert.rejects(chat.send("Who organized yesterday's meeting about this?"),/Intercepted/);
  const chatGrant=submitted.sharedScreenContext.windowsTab.grant;
  assert.equal(submitted.sharedScreenContext.windowsTab.id,tabA);
  class Socket extends EventTarget{readyState=1;bufferedAmount=0;send(data){this.frame=JSON.parse(data);}close(){}}
  const socket=new Socket();
  const voice=createVoiceTransport({origin:"https://example.org",owner:async()=>({token:"fixture"}),emit(){},origins:feed,connect:()=>socket});
  await voice.start(captured);
  socket.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"jarvis.session.ready"})}));
  voice.send({type:"jarvis.microphone.active"});
  voice.send({type:"jarvis.voice.input_audio.append",audio:"AAAA"});
  await until(()=>socket.frame,"voice frame");
  const voiceGrant=socket.frame.windowsTabGrant;
  assert.equal(chatGrant,grant(tabA));
  assert.equal(voiceGrant,grant(tabA));

  // A server frame, delivered like the real stream. `receipt(id)` waits for its answer.
  const frame=(tabId,kind,fields={})=>({id:uuid(),tabId,kind,expiresAt:Date.now()+10000,...fields});
  const send=f=>stream.push("windows-browser",f);
  const receiptOf=async id=>(await until(()=>posts.find(p=>p.path==="/now/windows/browser/"+id+"/receipt"),"receipt "+id)).body;
  const receipts=id=>posts.filter(p=>p.path==="/now/windows/browser/"+id+"/receipt");
  const ended=id=>posts.filter(p=>p.path==="/now/windows/browser/"+id+"/scroll-ended");
  const inspect=async(tabId,g)=>{const f=frame(tabId,"inspect",g?{grant:g}:{});send(f);const r=await receiptOf(f.id);assert.equal(r.success,true);return r.result;};
  const act=(tabId,g,input)=>frame(tabId,"act",{grant:g,input:{tabId,...input}});
  const start=(tabId,g,snapshotId)=>act(tabId,g,{action:"scroll",mode:"continuous",direction:"down",elementIndex:0,snapshotId});
  const stop=(tabId,g,snapshotId,extra={})=>act(tabId,g,{action:"scroll",mode:"stop",snapshotId,...extra});
  const moving=async id=>{const a=await top(id);await wait(500);return (await top(id))-a;};
  const frozen=async(id,ms=700)=>{const a=await top(id);await wait(ms);return (await top(id))===a;};

  // The owner scrolls the shared document to the meeting and asks who organized it: Jarvis reads the page, never moves it.
  await js(tabA,"scrollTo(0,"+(118*lineHeight)+")");
  const read=await inspect(tabA,chatGrant);
  assert.equal(read.supportsContinuousScroll,true);
  assert.equal(await top(tabA),118*lineHeight,"reading does not scroll");
  assert.equal(inputs.length,0);

  // Continuous reading starts on the document and on the independent calendar page: real motion at about 30 px/s.
  const calendarGrant=grant(tabB);
  const readB=await inspect(tabB,calendarGrant);
  const startA=start(tabA,chatGrant,read.snapshotId),startB=start(tabB,calendarGrant,readB.snapshotId);
  send(startA);send(startB);
  for(const f of [startA,startB]){const r=await receiptOf(f.id);assert.equal(r.success,true);assert.equal(r.result.scrollState,"running");}
  const [aDelta,bDelta]=[await moving(tabA),await moving(tabB)];
  assert(aDelta>5&&aDelta<40,"document moves at reading speed: "+aDelta);
  assert(bDelta>5&&bDelta<40,"calendar moves at reading speed: "+bDelta);

  // A newer read while it moves does not stop it, and the lookup keeps its own answer.
  const second=await inspect(tabA,chatGrant);
  assert.notEqual(second.snapshotId,read.snapshotId);
  assert((await moving(tabA))>5,"a lookup does not interrupt reading");
  assert.equal(ended(startA.id).length,0);

  // Stale and wrong targets never stop or claim anything.
  const wrong=[
    stop(tabA,chatGrant,uuid()),                                    // a page state that never existed
    stop(tabA,uuid(),read.snapshotId),                              // another share
    stop(tabB,calendarGrant,read.snapshotId),                       // the document's snapshot on the calendar tab
    stop(tabA,chatGrant,read.snapshotId,{tabId:tabB}),              // an input aimed at a different tab
    stop(tabA,chatGrant,read.snapshotId,{direction:"up"}),          // a stop may carry no direction
    stop(tabA,chatGrant,read.snapshotId,{elementIndex:0}),          // nor an element
  ];
  for(const f of wrong){send(f);assert.equal((await receiptOf(f.id)).success,false,"refused: "+JSON.stringify(f.input));}
  assert.equal(ended(startA.id).length,0,"a refused stop ends nothing");
  assert((await moving(tabA))>5&&(await moving(tabB))>5,"both pages still read");

  // The stop arrives by Voice's grant for the motion Chat started: it lands on one exact line, and only that page stops.
  const stopFrame=stop(tabA,voiceGrant,read.snapshotId);
  send(stopFrame);
  const stopped=await receiptOf(stopFrame.id);
  assert.equal(stopped.success,true);
  assert.equal(stopped.result.scrollState,"stopped");
  const at=await top(tabA),line=await topLine(tabA);
  assert(at>118*lineHeight,"it moved before it stopped");
  await until(()=>ended(startA.id).length===1,"scroll-ended of the document");
  assert(await frozen(tabA,900),"the document stays on its line");
  assert.equal(await top(tabA),at);
  assert.equal(await topLine(tabA),line);
  // The stop kept where it ended, in the page's own terms: the session and both commands, the page and its load, the
  // element at the top edge by its id and a digest of its text. The wire receipt carries the pinned reference of it
  // (the ids, the load, the anchor and the digest) and nothing else: no address, no text, no grant and no source.
  const topId=await js(tabA,"[...document.querySelectorAll('p')].find(p=>p.getBoundingClientRect().bottom>2).id");
  const rec1=feed.stoppedPassage(tabA);
  assert(rec1,"the stop kept the place it ended at");
  assert.deepEqual(Object.keys(stopped).sort(),["result","sessionId","success","tabId"]);
  assert.deepEqual(stopped.result,{acted:true,action:"scroll",scrollState:"stopped",
    stoppedPassage:{motionId:startA.id,tabId:tabA,load:rec1.load,anchor:{id:topId},digest:rec1.passage.digest}});
  assert.deepEqual(Object.keys(stopped.result.stoppedPassage),["motionId","tabId","load","anchor","digest"]);
  const sameUrl=(a,b)=>new URL(a).href===new URL(b).href;
  assert.deepEqual(Object.keys(rec1).sort(),["load","motionId","passage","sessionId","stopId","tabId","url"]);
  assert.equal(rec1.sessionId,session);assert.equal(rec1.tabId,tabA);
  assert.equal(rec1.motionId,startA.id,"the motion is the start command's");
  assert.equal(rec1.stopId,stopFrame.id,"the stop is the stop command's");
  assert(sameUrl(rec1.url,pages.get(tabA).url));
  assert.equal(rec1.load,String(await js(tabA,"performance.timeOrigin")));
  assert.equal(rec1.passage.anchor.id,topId);
  assert.equal(rec1.passage.digest,digest(await js(tabA,"document.getElementById("+JSON.stringify(topId)+").innerText")));
  assert(posts.filter(p=>JSON.stringify(p.body??"").includes("anchor")).every(p=>/\/receipt$/.test(p.path)&&p.body.result?.stoppedPassage),"an anchor leaves only inside a stop receipt's reference");
  const stopWire=JSON.stringify(posts.filter(p=>/\/scroll-ended$/.test(p.path)||p.path==="/now/windows/browser/"+stopFrame.id+"/receipt"));
  assert(!stopWire.includes(new URL(pages.get(tabA).url).pathname)&&!stopWire.includes("Organizer")&&!stopWire.includes(chatGrant)&&!stopWire.includes(voiceGrant)&&!stopWire.includes("source"),"the stop's receipt names no address, text, share or source");
  assert((await moving(tabB))>5,"the calendar page reads on");
  assert.equal(ended(startB.id).length,0,"no end is reported for the page that still moves");

  // A replayed stop frame is ignored; a new stop is honestly idempotent and ends nothing twice.
  send({...stopFrame});await wait(150);
  assert.equal(receipts(stopFrame.id).length,1);
  const again=stop(tabA,voiceGrant,read.snapshotId);
  send(again);assert.equal((await receiptOf(again.id)).result.scrollState,"stopped");
  assert.deepEqual(feed.stoppedPassage(tabA),rec1,"a stop with nothing moving keeps the earlier place and adds none");
  assert.equal(ended(startA.id).length,1);
  assert.equal(await top(tabA),at);
  // A start from the old read finds a page that moved on: it fails and starts nothing.
  const late=start(tabA,chatGrant,read.snapshotId);
  send(late);assert.equal((await receiptOf(late.id)).success,false);
  assert(await frozen(tabA,500));

  // A start queued behind a slow lookup, then a stop: the stop lands first and the start is refused when its turn comes.
  const fresh=await inspect(tabA,chatGrant);
  let release;pages.get(tabA).hold=new Promise(r=>{release=r;});
  const slow=frame(tabA,"inspect",{grant:chatGrant}),queued=start(tabA,chatGrant,fresh.snapshotId),stopQueued=stop(tabA,chatGrant,fresh.snapshotId);
  const inspections=()=>pages.get(tabA).evaluations.filter(s=>s.includes('(...["inspect",')).length,before=inspections();
  send(slow);await until(()=>inspections()>before,"lookup in flight");
  send(queued);await wait(100);send(stopQueued);
  assert.equal((await receiptOf(stopQueued.id)).success,true,"stop does not wait behind the lookup");
  pages.get(tabA).hold=null;release();
  assert.equal((await receiptOf(queued.id)).success,false,"a start overtaken by a stop never runs");
  assert.equal((await receiptOf(slow.id)).success,true,"the lookup still completes");
  assert(await frozen(tabA,500));
  assert.equal(ended(queued.id).length,0);

  // The owner takes over (a wheel turn in the page): the end is reported once and the page does not move on.
  const regain=await inspect(tabA,chatGrant);
  const restart=start(tabA,chatGrant,regain.snapshotId);
  send(restart);assert.equal((await receiptOf(restart.id)).result.scrollState,"running");
  assert((await moving(tabA))>5);
  await js(tabA,"window.dispatchEvent(new WheelEvent('wheel',{deltaY:40}))");
  await until(()=>ended(restart.id).length===1,"scroll-ended after the owner's wheel");
  assert(await frozen(tabA,500));
  // A stop that arrives after the owner already stopped it reports the true state and adds no second end.
  const lateStop=stop(tabA,chatGrant,regain.snapshotId);
  send(lateStop);assert.equal((await receiptOf(lateStop.id)).result.scrollState,"stopped");
  await wait(100);assert.equal(ended(restart.id).length,1);
  assert.deepEqual(feed.stoppedPassage(tabA),rec1,"a stop after the owner's own stop captures nothing new");

  // The shared scenario, Windows part: the document is read to P120 while a lookup is in flight, the stop lands on it,
  // and the lookup's answers, in whatever order, never move the place that was kept.
  await js(tabA,"scrollTo(0,"+(118*lineHeight)+")");
  const lookupBase=await inspect(tabA,chatGrant);
  const p120Start=start(tabA,chatGrant,lookupBase.snapshotId);
  send(p120Start);assert.equal((await receiptOf(p120Start.id)).result.scrollState,"running");
  await until(async()=>(await top(tabA))>=120*lineHeight+4,"the document reaches line 120",9000);
  let releaseLookup;pages.get(tabA).hold=new Promise(r=>{releaseLookup=r;});
  const lookup1=frame(tabA,"inspect",{grant:chatGrant}),lookup2=frame(tabA,"inspect",{grant:chatGrant});
  const lookupRuns=()=>pages.get(tabA).evaluations.filter(s=>s.includes('(...["inspect",')).length,lookupsBefore=lookupRuns();
  send(lookup1);await until(()=>lookupRuns()>lookupsBefore,"the first lookup is in flight");
  const p120Stop=stop(tabA,voiceGrant,lookupBase.snapshotId);
  send(p120Stop);
  assert.equal((await receiptOf(p120Stop.id)).success,true,"the stop does not wait for the lookup");
  const p120=await until(()=>feed.stoppedPassage(tabA)?.stopId===p120Stop.id&&feed.stoppedPassage(tabA),"the stop kept P120");
  assert.equal(p120.passage.anchor.id,"line-120");
  assert.equal(p120.passage.digest,digest("Meeting notes. Organizer: Ada."));
  assert.equal(p120.motionId,p120Start.id);assert.equal(p120.sessionId,session);
  assert(await frozen(tabA,600),"the document stays at P120");
  send(lookup2);await wait(100);
  pages.get(tabA).hold=null;releaseLookup();
  for(const f of [lookup1,lookup2])assert.equal((await receiptOf(f.id)).success,true);
  assert.deepEqual(feed.stoppedPassage(tabA),p120,"lookup answers never move the kept place");
  assert.equal(ended(p120Start.id).length,1);

  // Later, from another device's point of view: the stop is named by what named it, and the passage's own text comes
  // back once the page, the share and the anchor are checked again. Nothing is posted, and no later stop on the page
  // (or an earlier one's identity swapped in) takes it over.
  const ref=r=>({sessionId:r.sessionId,tabId:r.tabId,motionId:r.motionId,stopId:r.stopId});
  const reads=id=>pages.get(id).evaluations.filter(s=>s.includes('(...["verify",')).length;
  const P120Text="Meeting notes. Organizer: Ada.";
  const postsBeforeResolve=posts.length,readsBefore=reads(tabA);
  assert.equal(await feed.resolveStoppedPassage(ref(p120)),P120Text,"later, P120 resolves to its own text");
  assert.equal(reads(tabA),readsBefore+1,"one read of the page, nothing else");
  assert.equal(posts.length,postsBeforeResolve,"resolving sends nothing");
  assert.equal(digest(await feed.resolveStoppedPassage(ref(rec1))),rec1.passage.digest,"the earlier stop on the same page still resolves to its own passage");
  const readsAfterIds=reads(tabA);
  for(const [what,bad] of [
    ["another session",{...ref(p120),sessionId:uuid()}],
    ["another tab",{...ref(p120),tabId:tabB}],
    ["another motion",{...ref(p120),motionId:uuid()}],
    ["another stop",{...ref(p120),stopId:uuid()}],
    ["the stop of one passage with the motion of another",{...ref(p120),stopId:rec1.stopId}],
    ["a motion given as the stop",{...ref(p120),stopId:p120.motionId}],
    ["a stop that was refused",{...ref(p120),stopId:wrong[0].id}],
    ["a stop with no motion",{sessionId:p120.sessionId,tabId:tabA,stopId:p120.stopId}],
    ["a number for an id",{...ref(p120),stopId:1}],
  ])assert.equal(await feed.resolveStoppedPassage(bad),undefined,"refused: "+what);
  assert.equal(reads(tabA),readsAfterIds,"a wrong identity is refused before the page is read");

  // The stop never waits for a resolution, and a resolution never waits for a stop: the page has answered the read,
  // the answer is on its way, and meanwhile a second motion starts and stops on the same page. The first passage is
  // still there afterwards, because only its own anchor and text count.
  const afterP120=await inspect(tabA,chatGrant),m2Start=start(tabA,chatGrant,afterP120.snapshotId);
  send(m2Start);assert.equal((await receiptOf(m2Start.id)).result.scrollState,"running");
  let releaseRead;pages.get(tabA).holdVerify=new Promise(r=>{releaseRead=r;});pages.get(tabA).verifyRan=false;
  const pendingRead=feed.resolveStoppedPassage(ref(p120));
  await until(()=>pages.get(tabA).verifyRan,"the page answered the read");
  const m2Stop=stop(tabA,chatGrant,afterP120.snapshotId);
  send(m2Stop);assert.equal((await receiptOf(m2Stop.id)).result.scrollState,"stopped","the stop does not wait for the read");
  assert(await frozen(tabA,500));
  const m2=await until(()=>feed.stoppedPassage(tabA)?.stopId===m2Stop.id&&feed.stoppedPassage(tabA),"the second stop kept its passage");
  pages.get(tabA).holdVerify=null;releaseRead();
  assert.equal(await pendingRead,P120Text,"the read in flight is not changed by a later stop");
  assert.equal(await feed.resolveStoppedPassage(ref(p120)),P120Text);
  const m2Text=await feed.resolveStoppedPassage(ref(m2));
  assert.equal(digest(m2Text),m2.passage.digest);
  assert.equal(ended(m2Start.id).length,1);
  assert.equal(feed.stoppedPassage(tabA).stopId,m2Stop.id,"the page's latest place is its latest stop");

  // Whether the place is still there, by its own anchor and text: the same page, a changed text, a lost anchor,
  // another address, and every load of the page (a reload with the same text is another load).
  assert.equal(await panel.verifyPassage(tabA,p120),"current");
  await js(tabA,"document.getElementById('line-120').textContent='Meeting notes. Organizer: Bea.'");
  assert.equal(await panel.verifyPassage(tabA,p120),"changed","a changed text");
  await js(tabA,"document.getElementById('line-120').textContent='Meeting notes. Organizer: Ada.'");
  assert.equal(await panel.verifyPassage(tabA,p120),"current");
  await js(tabA,"document.getElementById('line-120').id='moved'");
  assert.equal(await panel.verifyPassage(tabA,p120),"changed","a lost anchor");
  await js(tabA,"document.getElementById('moved').id='line-120'");
  assert.equal(await panel.verifyPassage(tabA,{...p120,tabId:tabB}),"unavailable","a record of another tab");
  children[0].stdout.write(JSON.stringify({type:"state",tab:tabA,url:site+"/doc?other",loading:false,readable:true})+"\n");
  await until(async()=>(await panel.verifyPassage(tabA,p120))==="changed","another address");
  children[0].stdout.write(JSON.stringify({type:"state",tab:tabA,url:pages.get(tabA).url,loading:false,readable:true})+"\n");
  await until(async()=>(await panel.verifyPassage(tabA,p120))==="current","the address is back");
  const reload=async()=>{const done=once(wc(tabA),"did-finish-load");wc(tabA).reload();await done;};
  organizer="Bea";await reload();
  assert.equal(await panel.verifyPassage(tabA,p120),"changed","a new revision of the page");
  organizer="Ada";await reload();
  assert.equal(await js(tabA,"document.getElementById('line-120').textContent"),"Meeting notes. Organizer: Ada.");
  assert.equal(await panel.verifyPassage(tabA,p120),"changed","the same text in a new load is a new load");
  assert.equal(await feed.resolveStoppedPassage(ref(p120)),undefined,"after a reload the earlier stop no longer resolves, though the text is the same");
  assert.equal(await feed.resolveStoppedPassage(ref(rec1)),undefined);

  // Another share of the same page: M1 stops at P120 on a page of its own, so grants and reads can change under it
  // without touching the other sections. Every change is also made while the read is in flight: the page answered, the
  // answer has not arrived, and nothing from that read is returned.
  const gF=grant(tabF);
  await js(tabF,"scrollTo(0,"+(118*lineHeight)+")");
  const baseF=await inspect(tabF,gF),startF=start(tabF,gF,baseF.snapshotId);
  send(startF);assert.equal((await receiptOf(startF.id)).result.scrollState,"running");
  await until(async()=>(await top(tabF))>=120*lineHeight+4,"the second document reaches line 120",9000);
  const stopF=stop(tabF,gF,baseF.snapshotId);
  send(stopF);assert.equal((await receiptOf(stopF.id)).success,true);
  const recF=await until(()=>feed.stoppedPassage(tabF),"the second document kept P120");
  assert.equal(recF.passage.anchor.id,"line-120");
  assert(!("grant" in recF),"the share grant is not part of the record that leaves the feed");
  const inFlight=async change=>{
    let release;pages.get(tabF).holdVerify=new Promise(r=>{release=r;});pages.get(tabF).verifyRan=false;
    const pending=feed.resolveStoppedPassage(ref(recF));
    await until(()=>pages.get(tabF).verifyRan,"the read ran in the page");
    await change();
    pages.get(tabF).holdVerify=null;release();
    return pending;
  };
  const stateF=url=>children[0].stdout.write(JSON.stringify({type:"state",tab:tabF,url,loading:false,readable:true})+"\n");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),P120Text);
  // The page read is one step: what it verified is what is returned, and a change made after it is caught by the next one.
  assert.equal(await inFlight(()=>js(tabF,"document.getElementById('line-120').textContent='Meeting notes. Organizer: Bea.'")),P120Text,"text changed after the page was read");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),undefined,"changed text");
  await js(tabF,"document.getElementById('line-120').textContent='Meeting notes. Organizer: Ada.'");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),P120Text,"the text is back");
  assert.equal(await inFlight(()=>js(tabF,"document.getElementById('line-120').id='moved'")),P120Text,"anchor lost after the page was read");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),undefined,"a lost anchor");
  await js(tabF,"document.getElementById('moved').id='line-120'");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),P120Text);
  assert.equal(await inFlight(async()=>stateF(site+"/doc?other")),undefined,"address changed during the read");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),undefined,"another address");
  stateF(pages.get(tabF).url);
  await until(async()=>(await feed.resolveStoppedPassage(ref(recF)))===P120Text,"the address is back");
  assert.equal(await inFlight(()=>call(owner,tabF,"share",false).then(()=>call(owner,tabF,"share",true))),undefined,"share ended and began again during the read");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),undefined,"a new share is not the original grant");
  const regranted=grant(tabF);
  assert.notEqual(regranted,gF);
  assert.equal(feed.stoppedPassage(tabF),undefined,"a stop's place ends with the share it was made under");
  // A stop under the new share resolves, until that share is revoked while its read is in flight.
  const baseF2=await inspect(tabF,regranted),startF2=start(tabF,regranted,baseF2.snapshotId);
  send(startF2);assert.equal((await receiptOf(startF2.id)).result.scrollState,"running");
  await wait(400);
  const stopF2=stop(tabF,regranted,baseF2.snapshotId);
  send(stopF2);assert.equal((await receiptOf(stopF2.id)).success,true);
  const recF2=await until(()=>feed.stoppedPassage(tabF)?.stopId===stopF2.id&&feed.stoppedPassage(tabF),"the new share's stop");
  assert.equal(await feed.resolveStoppedPassage(ref(recF)),undefined,"the first share's stop stays unresolvable");
  assert.equal(typeof await feed.resolveStoppedPassage(ref(recF2)),"string","a stop under the current share resolves");
  let releaseF2;pages.get(tabF).holdVerify=new Promise(r=>{releaseF2=r;});pages.get(tabF).verifyRan=false;
  const pendingF2=feed.resolveStoppedPassage(ref(recF2));
  await until(()=>pages.get(tabF).verifyRan,"the read ran in the page");
  panel.revokeShare(tabF,regranted);
  pages.get(tabF).holdVerify=null;releaseF2();
  assert.equal(await pendingF2,undefined,"share revoked during the read");
  assert.notEqual(grant(tabF),regranted,"a revoked share is a new grant");
  assert.equal(await feed.resolveStoppedPassage(ref(recF2)),undefined);
  assert.equal(feed.stoppedPassage(tabF),undefined,"a revoked share leaves no place behind");

  // The owner hands the passage over (the only way its text leaves Windows). Real: the feed, the panel and the page. Simulated,
  // and not Windows evidence: the recipient (another device) that already retains organizer Bea and an unsent draft.
  // A stop copies nothing by itself; the share is checked before the read and again after it; text already handed over
  // stays where it was put; revoking never waits for a read.
  const phone={retained:"Meeting notes. Organizer: Bea.",draft:"Who sent the agenda?",received:[],passage:"available",reshare:false};
  const handOff=async r=>{
    const ok=await feed.handOffStoppedPassage(r,text=>phone.received.push(text));
    if(!ok){phone.passage="unavailable";phone.reshare=true;}
    return ok;
  };
  const stopHandoff=async()=>{
    const g=grant(tabF),base=await inspect(tabF,g),s=start(tabF,g,base.snapshotId);
    send(s);assert.equal((await receiptOf(s.id)).result.scrollState,"running");
    await wait(400);
    const e=stop(tabF,g,base.snapshotId);
    send(e);assert.equal((await receiptOf(e.id)).success,true);
    return await until(()=>feed.stoppedPassage(tabF)?.stopId===e.id&&feed.stoppedPassage(tabF),"a stop to hand over");
  };
  const h1=await stopHandoff(),readsBeforeHandoff=reads(tabF);
  await wait(200);
  assert.equal(reads(tabF),readsBeforeHandoff,"a stop reads and copies nothing by itself");
  assert.deepEqual(phone.received,[]);
  assert.equal(await handOff(ref(h1)),true,"handed over while authorized");
  assert.deepEqual(phone.received,[P120Text],"only the verified text, once");
  assert.equal(phone.passage,"available");
  // Transfer after the hand-over: the share ends, the text already handed over stays, the old share gives nothing more.
  const handedGrant=grant(tabF);
  panel.revokeShare(tabF,handedGrant);
  const readsAfterHandoff=reads(tabF);
  assert.equal(await handOff(ref(h1)),false,"before the read: a revoked share is not read at all");
  assert.equal(reads(tabF),readsAfterHandoff);
  assert.deepEqual(phone.received,[P120Text],"what was handed over is not taken back");
  assert.deepEqual([phone.retained,phone.draft,phone.passage,phone.reshare],["Meeting notes. Organizer: Bea.","Who sent the agenda?","unavailable",true],"simulated recipient: keeps its text and draft, says the passage is unavailable and offers to share again");
  // Transfer during the read: the page answered, the share is given up, nothing is delivered and nothing waited.
  phone.passage="available";phone.reshare=false;
  const h2=await stopHandoff();
  let releaseHandoff;pages.get(tabF).holdVerify=new Promise(r=>{releaseHandoff=r;});pages.get(tabF).verifyRan=false;
  const pendingHandoff=handOff(ref(h2));
  await until(()=>pages.get(tabF).verifyRan,"the page answered the read");
  const revokedAt=Date.now();
  await call(owner,tabF,"share",false);
  assert(Date.now()-revokedAt<500,"giving up the share does not wait for the read");
  pages.get(tabF).holdVerify=null;releaseHandoff();
  assert.equal(await pendingHandoff,false,"revoked during the read");
  assert.deepEqual(phone.received,[P120Text],"nothing from that read was delivered");
  assert.equal(phone.passage,"unavailable");
  await call(owner,tabF,"share",true);
  const stopPosts=JSON.stringify(posts.filter(p=>/\/scroll-ended$/.test(p.path)||[stopF.id,stopF2.id].some(id=>p.path==="/now/windows/browser/"+id+"/receipt")));
  assert(!stopPosts.includes("Organizer")&&!stopPosts.includes("/doc")&&!stopPosts.includes(gF),"the stop's receipt and end say nothing of the passage's text, its address or the share");
  assert.deepEqual((await receiptOf(stopF.id)).result.stoppedPassage,{motionId:startF.id,tabId:tabF,load:recF.load,anchor:{id:recF.passage.anchor.id},digest:recF.passage.digest},"the stop's receipt carries the reference of its own passage");
  assert(!JSON.stringify(posts).includes("/doc?other"),"the address never went anywhere");

  // A page with no anchors: the stop still stops and ends the motion once, and claims no passage. A wrapper's id or a
  // pinned header is not a passage.
  const gC=grant(tabC),readC=await inspect(tabC,gC),startC=start(tabC,gC,readC.snapshotId);
  send(startC);assert.equal((await receiptOf(startC.id)).result.scrollState,"running");
  assert((await moving(tabC))>5);
  const stopC=stop(tabC,gC,readC.snapshotId);
  send(stopC);assert.deepEqual((await receiptOf(stopC.id)).result,{acted:true,action:"scroll",scrollState:"stopped"});
  await until(()=>ended(startC.id).length===1,"scroll-ended of the plain page");
  assert(await frozen(tabC,600));
  const plainRec=await until(()=>feed.stoppedPassage(tabC),"the stop on the plain page");
  assert.equal(plainRec.passage,null);
  assert.equal(plainRec.motionId,startC.id);assert.equal(plainRec.stopId,stopC.id);
  assert(sameUrl(plainRec.url,pages.get(tabC).url)&&plainRec.load);
  assert.equal(await panel.verifyPassage(tabC,plainRec),"no-passage");
  assert.equal(await feed.resolveStoppedPassage(ref(plainRec)),undefined,"a stop with no anchor stops and has no passage to resolve");

  // The page navigates while the stop is on its way: the stop is true and honest, and no place is kept for the old page.
  const readN=await inspect(tabC,gC),startN=start(tabC,gC,readN.snapshotId);
  send(startN);assert.equal((await receiptOf(startN.id)).result.scrollState,"running");
  let releaseStop;pages.get(tabC).holdStop=new Promise(r=>{releaseStop=r;});
  const stopN=stop(tabC,gC,readN.snapshotId);
  send(stopN);await until(()=>pages.get(tabC).stopRan,"the stop ran in the page");
  children[0].stdout.write(JSON.stringify({type:"state",tab:tabC,url:site+"/plain?next",loading:false,readable:true})+"\n");
  pages.get(tabC).holdStop=null;pages.get(tabC).stopRan=false;releaseStop();
  assert.equal((await receiptOf(stopN.id)).result.scrollState,"stopped");
  assert.equal(feed.stoppedPassage(tabC)?.stopId,stopC.id,"a navigation during the stop keeps no place for the old page");
  children[0].stdout.write(JSON.stringify({type:"state",tab:tabC,url:pages.get(tabC).url,loading:false,readable:true})+"\n");

  // The share ends while the stop is on its way: the receipt is a failure, nothing is kept, and a tab that is not shared
  // or no longer open answers nothing about a place.
  const gD=grant(tabD),readD=await inspect(tabD,gD),startD=start(tabD,gD,readD.snapshotId);
  send(startD);assert.equal((await receiptOf(startD.id)).result.scrollState,"running");
  pages.get(tabD).holdStop=new Promise(r=>{releaseStop=r;});
  const stopD=stop(tabD,gD,readD.snapshotId);
  send(stopD);await until(()=>pages.get(tabD).stopRan,"the stop ran in the second page");
  await call(owner,tabD,"share",false);
  pages.get(tabD).holdStop=null;releaseStop();
  assert.equal((await receiptOf(stopD.id)).success,false);
  assert.equal(feed.stoppedPassage(tabD),undefined);
  assert(await frozen(tabD,500));
  assert.equal(await panel.verifyPassage(tabD,{...p120,tabId:tabD}),"unavailable","a tab that is not shared");
  await call(owner,tabD,"close");
  assert.equal(await panel.verifyPassage(tabD,{...p120,tabId:tabD}),"unavailable","a tab that is closed");

  // Taking the share away from the page ends its motion for good, with one end and no later stop accepted.
  assert.equal(ended(startB.id).length,0);
  await call(owner,tabB,"share",false);
  await until(()=>ended(startB.id).length===1,"scroll-ended after the share ended");
  assert(await frozen(tabB,500));
  const gone=stop(tabB,calendarGrant,readB.snapshotId);
  send(gone);assert.equal((await receiptOf(gone.id)).success,false);
  assert.equal(ended(startB.id).length,1);

  // The workspace session changes while the stop's receipt is still on its way to the server: the stop was real, but
  // the place is not kept for the new session, and a place kept before the change is gone with the old session.
  const gE=grant(tabC),readE=await inspect(tabC,gE),startE=start(tabC,gE,readE.snapshotId);
  send(startE);assert.equal((await receiptOf(startE.id)).result.scrollState,"running");
  assert(feed.stoppedPassage(tabA),"the document's place is still kept in this session");
  const stopE=stop(tabC,gE,readE.snapshotId);
  let releaseReceipt;gate={path:"/now/windows/browser/"+stopE.id+"/receipt",promise:new Promise(r=>{releaseReceipt=r;})};
  send(stopE);await until(()=>posts.some(p=>p.path===gate.path),"the stop's receipt is on its way");
  assert(await frozen(tabC,400),"the page itself stopped");
  await connect();
  gate=null;releaseReceipt();await wait(200);
  assert.equal(feed.stoppedPassage(tabC),undefined,"a stop whose session changed before its receipt is kept for no session");
  assert.equal(feed.stoppedPassage(tabA),undefined,"a place kept in the old session is gone");
  assert.equal(await feed.resolveStoppedPassage(ref(p120)),undefined,"a stop of the old session resolves in no session");
  assert.equal(await feed.resolveStoppedPassage({...ref(p120),sessionId:session}),undefined,"nor does its identity under the new session");

  // A new workspace session ends motion without an end for the old session: the old server never hears a false state.
  const after=await inspect(tabA,chatGrant);
  const third=start(tabA,chatGrant,after.snapshotId);
  send(third);assert.equal((await receiptOf(third.id)).result.scrollState,"running");
  const endedBefore=posts.filter(p=>p.path.endsWith("/scroll-ended")).length;
  await connect();
  assert(await until(async()=>(await frozen(tabA,300)),"motion stops with the session",4000));
  assert.equal(posts.filter(p=>p.path.endsWith("/scroll-ended")).length,endedBefore);
  const expired={...frame(tabA,"inspect",{grant:chatGrant}),expiresAt:Date.now()-1};
  send(expired);await wait(150);
  assert.equal(receipts(expired.id).length,0,"an expired frame is dropped");

  assert.equal(inputs.length,0,"no native input was ever sent");
  assert.equal(focuses.length,0,"nothing took the keyboard");
  assert.equal(await js(tabA,"document.hidden"),false);
  voice.reset();
  await panel.reset();
  for(const {win} of pages.values())win.destroy();
  server.close();
  console.log(`Real-time reading check passed: document ${Math.round(aDelta*2)} px/s and calendar ${Math.round(bDelta*2)} px/s while reading, stopped on ${line} at ${at} px and on ${p120.passage.anchor.id}, one end per motion, no native input.`);
}

app.whenReady().then(main).then(()=>app.exit(0),error=>{console.error(error);app.exit(1);});
