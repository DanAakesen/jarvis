// Offline: Interactive Voice next to Chat, using the real preload, the real chat transport, the real voice hook
// and the relay's real event shapes (jarvis.voice.tool.started / finished carry only toolCallId and running) around fakes.
// The microphone is an oscillator stream and the voice socket is a synthetic main-process handler: no device, no account, no network.
// Proves: no microphone before the Voice press; tool progress is one honest aggregate row that updates in place (thread and
// compact browser); typing during Voice goes to the call (never a Chat turn, steer or stop); drafts, captions and focus survive;
// and the row clears on reconnect, end, owner change and a late finish.
// Build first (vite build) and run with Electron: npx electron scripts/check-interactive-voice.cjs
const {app,BrowserWindow,ipcMain}=require("electron");
const {join}=require("node:path");
const {mkdtempSync,readFileSync,rmSync}=require("node:fs");
const {tmpdir}=require("node:os");
const temp=mkdtempSync(join(tmpdir(),"jarvis-ivoice-"));
app.setPath("userData",temp);
app.disableHardwareAcceleration();
const finish=code=>{try{rmSync(temp,{recursive:true,force:true});}catch{}app.exit(code);};
setTimeout(()=>{console.error("Interactive Voice check timed out");finish(1);},170000).unref();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// Synthetic chat server: one typed turn at a time, exactly as conversation.ts frames it.
const rows=[],snapshots=[],receipts=[],frames=[],calls={prepare:0,start:0,stop:0,steer:0,send:0,chatStop:0,text:0};
let nextId=100,draft={text:"",revision:0},queue=null,account={name:"Fixture"};
const encoder=new TextEncoder();
const frame=(name,data)=>"event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n";
function openBody(){
  const chunks=[];let wake=null,closed=false;
  queue={push(name,data){chunks.push(encoder.encode(frame(name,data)));wake?.();},close(){closed=true;wake?.();}};
  return {async *[Symbol.asyncIterator](){for(;;){if(chunks.length){yield chunks.shift();continue;}if(closed)return;await new Promise(r=>{wake=r;});}}};
}
const answer=(status,json,body)=>({status,ok:status<400,json:async()=>json,body,text:async()=>JSON.stringify(json)});
const row=(role,text)=>({id:String(nextId++),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:new Date().toISOString(),toolCalls:[],attachments:[]});
async function request(method,path,body){
  if(method==="POST"&&path==="/conversation/sessions")return answer(200,{id:"900"});
  if(method==="POST"&&path==="/conversation/sessions/900/turns"){
    calls.send++;
    const user=row("dan",body.text);rows.push(user);draft={text:"",revision:draft.revision+1};
    const stream=openBody();queue.push("user",user);
    return answer(200,{},stream);
  }
  if(method==="POST"&&path==="/conversation/sessions/900/steer"){
    calls.steer++;
    const steering=row("dan",body.text);rows.push(steering);draft={text:"",revision:draft.revision+1};
    return answer(202,steering);
  }
  if(method==="GET"&&path==="/conversation/turns/active")return answer(200,{turns:[]});
  if(method==="POST"&&/\/stop$/.test(path)){calls.chatStop++;return answer(200,{});}
  throw Error("Unexpected fixture request "+method+" "+path);
}

// Probes that run inside the page and only read what the owner sees.
const probe=`window.__p={
  rect:s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {l:b.left,t:b.top,r:b.right,b:b.bottom,h:b.height};},
  work:scope=>[...document.querySelectorAll((scope||".jv-ic-voice-work")+" .jv-ic-beat")].map(e=>({status:e.dataset.insightStatus,text:e.querySelector(".jv-ic-beat__text")?.textContent??"",meta:e.querySelector(".jv-ic-beat__meta")?.textContent??""})),
  panel:scope=>{const e=document.querySelector((scope||".jv-ic-voice-work")+" .jv-ic-insights");return e?{open:e.dataset.insightsOpen==="true",live:e.dataset.insightsLive==="true"}:null;},
  tap:s=>{const b=document.querySelector(s);if(!b)return false;b.click();return true;},
  has:label=>[...document.querySelectorAll("button")].some(e=>e.ariaLabel===label||e.textContent.trim()===label),
  click:(label,scope)=>{const b=[...document.querySelectorAll((scope||"")+" button")].find(e=>e.ariaLabel===label||e.textContent.trim()===label);if(!b||b.disabled)return false;b.click();return true;},
  type:text=>{const f=document.querySelector(".jv-dock textarea")||document.querySelector("textarea");f.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(f,text);f.dispatchEvent(new Event("input",{bubbles:true}));return true;},
  field:()=>{const f=document.querySelector(".jv-dock textarea")||document.querySelector("textarea");return f?{value:f.value,disabled:f.disabled,focused:document.activeElement===f}:null;},
  caption:()=>document.querySelector(".jv-ic-voice__caption")?.textContent??"",
  voice:()=>!!document.querySelector(".jv-ic-voice"),
  mode:()=>document.querySelector(".jv-chat")?.dataset.chatMode,
  mic:()=>window.__mic,
  turns:()=>[...document.querySelectorAll(".jv-turn[data-message]")].map(e=>({id:e.dataset.message,user:e.classList.contains("is-user"),text:e.textContent.trim()})),
  page:()=>document.querySelector(".desktop-page-content")?.getAttribute("data-destination")??null,
  callBar:()=>[...document.querySelectorAll(".jv-vbar")].filter(b=>!b.closest("[inert],[aria-hidden=true]")&&b.getClientRects().length).length,
  text:needle=>document.body.innerText.split(needle).length-1,
  html:needle=>document.body.innerHTML.includes(needle),
};true`;

app.whenReady().then(async()=>{
  const {createChatTransport}=await import("../electron/chat-transport.mjs");
  const preload=join(__dirname,"../electron/preload.cjs");
  const w=new BrowserWindow({show:false,width:1360,height:940,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false,preload}});
  const wc=w.webContents;
  wc.setWindowOpenHandler(()=>({action:"deny"}));
  wc.on("will-navigate",e=>e.preventDefault());
  wc.on("console-message",d=>{if(d.level==="error")console.error("[renderer]",d.message);});
  const chat=createChatTransport(request,event=>{if(!wc.isDestroyed())wc.send("owner:chat-event",event);});
  const handlers={
    "owner:account":()=>account,
    "owner:appearance":()=>({data:{appearance:{},effective:{theme:"dark"},options:{fields:{},orbPresets:[]}},etag:'"1"'}),
    "widget:full-app":()=>true,
    "widget:placement":()=>({edge:"right",x:0,y:0}),
    "app:update-state":()=>({state:"idle"}),
    "owner:load-library-drafts":()=>({lease:"fixture",data:{format:1,notes:[],tasks:[]}}),
    "owner:chat-send":(...a)=>chat.send(...a),
    "owner:chat-resume":()=>chat.resume(),
    "owner:chat-stop":()=>chat.stop(),
    "owner:chat-steer":(...a)=>chat.steer(...a),
    "owner:prepare-microphone":()=>{calls.prepare++;return {};},
    "owner:voice-start":()=>{calls.start++;return {};},
    "owner:voice-stop":()=>{calls.stop++;return {};},
    "owner:voice-text":()=>{calls.text++;return {status:"accepted"};},
    "owner:display-list":()=>[{kind:"screen",id:"screen:1:0",name:"Entire screen"}],
    "owner:workspace-snapshot":(lease,snapshot)=>{snapshots.push(snapshot);return {};},
    "owner:workspace-receipt":(lease,id,applied,reason)=>{receipts.push({id,applied,reason});return {};},
    "owner:workspace":(op,input)=>{
      switch(op){
        case "history":return {messages:rows.map(r=>({...r})),nextCursor:null};
        case "draft":return {...draft};
        case "writeDraft":draft={text:input.text,revision:draft.revision+1};return {...draft};
        case "loadLocal":return null;
        case "homeBrief":return {text:"",maxVisibleLines:2,state:"generated",unavailableSources:[]};
        case "preferences":case "preferenceOperations":return {noteSort:"updated",taskSort:"due",pinnedNotePaths:[],pinnedTaskIds:[],recentVisits:[]};
        case "notes":return {notes:[],hasMore:false};
        case "tasks":return {items:[]};
        case "calendar":return {events:[]};
        case "voiceSettings":return {refused:{status:400,message:"version must be 1 or 2, and version 2 requires scope=windows"}};
        default:return {};
      }
    },
  };
  for(const channel of new Set(Array.from(readFileSync(preload,"utf8").matchAll(/(?:invoke|send)\("([^"]+)"/g),m=>m[1]))){
    const handle=(event,...args)=>{
      if(event.sender!==wc)throw Error("Unexpected sender");
      return (handlers[channel]??(()=>({})))(...args);
    };
    if(channel==="owner:voice-frame")ipcMain.on(channel,(_event,sent)=>frames.push(sent));else ipcMain.handle(channel,handle);
  }
  await w.loadFile(join(__dirname,"../dist/index.html"));
  await wc.executeJavaScript(probe);
  const failures=[],passed=[];
  const p=(name,...args)=>wc.executeJavaScript("window.__p."+name+"("+args.map(a=>JSON.stringify(a??null)).join(",")+")");
  const voiceEvent=(type,extra={})=>wc.send("owner:voice-event",{type,...extra});
  const h={p,sleep,failures,passed,voiceEvent,calls,rows,snapshots,receipts,frames,wc,account:name=>{account={name};},
    async expect(name,read,ok,wait=6000){
      let last;
      for(let spent=0;spent<=wait;spent+=100){
        last=await read();
        if(ok(last)){passed.push(name);return last;}
        await sleep(100);
      }
      failures.push(name+" -> "+JSON.stringify(last));
      return last;
    },
    async until(read,label){for(let i=0;i<100;i++){if(await read())return;await sleep(100);}throw Error("Timed out: "+label);},
    async press(label,scope){await h.until(()=>p("click",label,scope),"press "+label);await sleep(150);},
    send:(name,data)=>queue.push(name,data),
    close:()=>queue.close(),
  };
  try{await scenario(h);}catch(error){failures.push(String(error?.stack||error));}
  console.log(passed.map(x=>"ok   "+x).join("\n"));
  if(failures.length)console.error(failures.map(f=>"FAIL "+f).join("\n"));
  finish(failures.length?1:0);
}).catch(e=>{console.error(e);finish(1);});

async function scenario(h){
  const {p,expect,press,until,sleep,voiceEvent,calls,rows}=h;
  const secret1="call_SECRET_ALPHA",secret2="call_SECRET_BETA";
  let stopBefore=0;
  const started=(id,running)=>voiceEvent("jarvis.voice.tool.started",{toolCallId:id,running});
  const ended=(id,running)=>voiceEvent("jarvis.voice.tool.finished",{toolCallId:id,running});
  const work=scope=>p("work",scope);
  const oneRow=(text,status)=>w=>w.length===1&&w[0].text===text&&w[0].status===status;
  // A finished row folds like any Insights; opening it shows the final aggregate.
  async function endedRow(scope,text,name){
    await expect(name+": folds when nothing runs",async()=>p("panel",scope),s=>s&&!s.live&&!s.open);
    await until(()=>p("tap",(scope||".jv-ic-voice-work")+" .jv-ic-insights__toggle"),"open Insights");
    await expect(name+": opening shows one ended row",()=>work(scope),oneRow(text,"info"));
  }

  await until(()=>p("click","Open Chat"),"Open Chat");
  await press("Expand to full app");
  await press("Chat",".jv-rail");
  await until(()=>h.wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"),"composer");
  await press("Interactive",".jv-mode-switch");

  // The spy is installed before any Voice press: nothing may reach the microphone until Dan asks for Voice.
  await h.wc.executeJavaScript(`(async()=>{
    window.__mic=0;const context=new AudioContext(),osc=context.createOscillator(),out=context.createMediaStreamDestination();
    osc.connect(out);osc.start();await context.resume();
    navigator.mediaDevices.getUserMedia=async()=>{window.__mic++;return out.stream.clone();};return true;})()`);
  await press("Manual",".jv-mode-switch");await press("Interactive",".jv-mode-switch");
  await press("Show browser");await sleep(300);await press("Hide browser");await sleep(300);
  await expect("No microphone, voice session or prepare call before the Voice press, across mode and browser switches",
    async()=>({mic:await p("mic"),...calls,voice:await p("voice")}),s=>s.mic===0&&s.prepare===0&&s.start===0&&!s.voice,1200);
  await expect("Without a Live host in this harness the composer draws no Live button (it never has one), only Voice",async()=>({live:await h.wc.executeJavaScript("typeof window.jarvisLive"),
    entry:await h.wc.executeJavaScript("!!document.querySelector('[aria-label=\"Start a Live call\"]')"),voice:await p("has","Voice")}),s=>s.live==="undefined"&&!s.entry&&s.voice,1200);

  // Voice starts from the empty composer; a draft typed afterwards is kept and editable.
  await h.wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");
  await expect("Voice press opens the microphone once and starts one session",async()=>({mic:await p("mic"),prepare:calls.prepare,start:calls.start}),s=>s.mic===1&&s.prepare===1&&s.start===1,8000);

  // A screen shared from "+" while the Realtime session connects is announced again once it is ready, and answers its frame request.
  await h.wc.executeJavaScript(`(()=>{const canvas=document.createElement("canvas");canvas.width=640;canvas.height=360;const g=canvas.getContext("2d");
    setInterval(()=>{g.fillStyle="#333";g.fillRect(0,0,640,360);},100);
    navigator.mediaDevices.getDisplayMedia=async()=>{const s=canvas.captureStream(10);window.__track=s.getVideoTracks()[0];window.__track.getSettings=()=>({displaySurface:"monitor",deviceId:"screen:1:0"});return s;};return true;})()`);
  const plusItems=()=>h.wc.executeJavaScript("[...document.querySelectorAll('.jv-dock__menu [role=menuitem]')].map(b=>b.textContent.trim())");
  const plusClick=()=>h.wc.executeJavaScript("document.querySelector('.jv-dock__plus').click()");
  await plusClick();
  await expect("during a Realtime call + offers the camera and screen choices",plusItems,i=>i.join("|")==="Photos|Camera|Files|Share Jarvis window|Share entire screen|Live camera");
  await h.wc.executeJavaScript("[...document.querySelectorAll('.jv-dock__menu [role=menuitem]')].find(b=>b.textContent.trim()==='Share entire screen').click()");
  const share=()=>h.wc.executeJavaScript("({line:document.querySelector('.visual-feed')?.textContent??'',playing:(document.querySelector('.share-preview video')?.readyState??0)>=2,track:window.__track?.readyState??null})");
  const sources=()=>h.frames.filter(f=>f.type==="jarvis.voice.visual.source").map(f=>f.source);
  await expect("the composer names the share and the preview plays it",share,s=>s.line.includes("Entire screen")&&s.line.includes("One frame per spoken request")&&s.playing);
  voiceEvent("jarvis.session.ready",{});
  await expect("the ready session is told about the screen share again",async()=>sources(),s=>s.join("|")==="screen|screen");
  voiceEvent("jarvis.voice.visual.request",{id:"v1",source:"screen"});
  await expect("a frame request is answered once with a frame of the share",async()=>h.frames.filter(f=>f.type==="jarvis.voice.visual.result"),
    r=>r.length===1&&r[0].id==="v1"&&!!r[0].frame?.startsWith("/9j/"));
  // The widget has little room: the preview must not rest on the mark or the bar, where Expand and Close live.
  const window_=BrowserWindow.fromWebContents(h.wc),size=window_.getContentSize();
  h.wc.send("app:return-to-widget");window_.setContentSize(580,574);
  await expect("in the widget the preview stays clear of the widget's mark and bar",
    ()=>h.wc.executeJavaScript("(()=>{const box=document.querySelector('.share-preview')?.getBoundingClientRect();if(!box||!document.querySelector('.jv-wg__head'))return 'not in the widget';return [...document.querySelectorAll('.jv-wg .orb-button, .jv-wg__head')].filter(e=>{const r=e.getBoundingClientRect();return !(r.right<=box.left||r.left>=box.right||r.bottom<=box.top||r.top>=box.bottom)}).map(e=>e.className)})()"),
    covered=>Array.isArray(covered)&&covered.length===0);
  window_.setContentSize(...size);await press("Expand to full app");
  await press("Stop sharing");
  await expect("Stop ends the capture, removes the preview and withdraws the source",async()=>({...await share(),last:sources().at(-1)}),s=>s.track==="ended"&&!s.line&&!s.playing&&s.last===null);
  voiceEvent("jarvis.voice.input_text.ready",{maxChars:4000});
  await p("type","a draft I have not sent");
  await expect("Interactive Voice band is inline and the typed draft is kept and editable",async()=>({voice:await p("voice"),field:await p("field")}),
    s=>s.voice&&s.field?.value==="a draft I have not sent"&&!s.field.disabled);
  await expect("During Voice the composer offers a send into the call, never Steer or Stop",async()=>({
    text:await p("has","Send to Jarvis in Voice"),steer:await p("has","Steer this reply"),stop:await p("has","Stop reply")}),s=>s.text&&!s.steer&&!s.stop);

  // Voice speaks: caption shown once, phase busy must not offer Steer / Stop.
  voiceEvent("jarvis.voice.response.started",{responseId:"r1"});
  voiceEvent("jarvis.voice.output_transcript.delta",{responseId:"r1",delta:"Your Friday is open."});
  voiceEvent("jarvis.voice.activity",{state:"thinking"});
  await expect("Voice thinking shows the caption once and no Chat-only Steer or Stop",async()=>({cap:await p("caption"),n:await p("text","Your Friday is open."),
    steer:await p("has","Steer this reply"),stop:await p("has","Stop reply")}),s=>s.cap==="Your Friday is open."&&s.n===1&&!s.steer&&!s.stop);

  // Real relay progress: only toolCallId and running. One aggregate row, no ids, no invented names or success.
  started(secret1,1);
  await expect("tool.started shows one honest running row without ids or names",()=>work(),oneRow("1 step running of 1 started","running"));
  started(secret2,2);started(secret2,2);
  await expect("a second start updates the same row and a duplicate start does not count",()=>work(),oneRow("2 steps running of 2 started","running"));
  ended("call_unknown",2);
  await sleep(200);
  await expect("a finish for an unknown id changes nothing",()=>work(),oneRow("2 steps running of 2 started","running"),600);
  ended(secret1,1);
  await expect("finish updates the row in place",()=>work(),oneRow("1 step running of 2 started","running"));
  await expect("the row never shows ids, success words or tool names; captions stay unduplicated",async()=>({
    id:await p("html","call_SECRET"),ok:/done|success|complete|succeeded|failed/i.test((await work())[0]?.text??""),n:await p("text","Your Friday is open.")}),s=>!s.id&&!s.ok&&s.n===1);
  ended(secret2,0);
  await endedRow(undefined,"2 steps ended","the last finish ends the row as ended, not as success");

  // Draft and focus: events never steal focus or reset the draft.
  await p("type","half typed while Jarvis works");
  started("call_SECRET_GAMMA",1);
  await expect("a typed draft and focus survive voice progress",async()=>({field:await p("field"),work:await work()}),
    s=>s.field?.value==="half typed while Jarvis works"&&s.field.focused&&s.work.length===1&&s.work[0].text==="1 step running of 1 started");
  ended("call_SECRET_GAMMA",0);

  // A typed send during Voice goes to the call itself: one voice-text request, never a Chat turn, steer or stop, and Voice keeps running.
  await p("type","");
  await p("type","Move my 3 pm to 4 pm");
  await press("Send to Jarvis in Voice");
  await expect("a typed send during Voice reaches the call once, never Chat, and keeps Voice running",async()=>({text:calls.text,send:calls.send,steer:calls.steer,chatStop:calls.chatStop,stop:calls.stop,voice:await p("voice"),mic:await p("mic")}),
    s=>s.text===1&&s.send===0&&s.steer===0&&s.chatStop===0&&s.stop===0&&s.voice&&s.mic===1);
  await expect("the accepted message leaves the composer",async()=>(await p("field"))?.value,v=>v==="");
  await p("type","a second typed line");
  await expect("with a draft in Voice the composer offers only the Voice send, never Steer or Stop",async()=>({voice:await p("has","Send to Jarvis in Voice"),
    steer:await p("has","Steer this reply"),stop:await p("has","Stop reply")}),s=>s.voice&&!s.steer&&!s.stop);
  started("call_SECRET_DELTA",1);
  await expect("voice progress stays one row and is not mixed into a typed turn",async()=>({voice:await work(),all:await h.wc.executeJavaScript("document.querySelectorAll('.jv-ic-beat').length")}),
    s=>s.voice.length===1&&s.voice[0].text==="1 step running of 1 started"&&s.all===1);
  await p("type","");
  ended("call_SECRET_DELTA",0);
  await sleep(150);
  stopBefore=calls.chatStop;

  // Compact browser + Voice: the band, the compact summary and the page stay apart; focus and the typed field stay.
  await press("Show browser");
  await until(()=>h.wc.executeJavaScript("!!document.querySelector('.jv-ic-compact')&&!!document.querySelector('.jv-ic-voice.is-browser')"),"compact browser with Voice");
  await p("type","draft in the compact browser");
  const field0=await p("rect",".jv-dock textarea"),band0=await p("rect",".jv-ic-voice");
  started("call_SECRET_EPS",1);
  await expect("compact browser shows the same aggregate row in place",()=>work(".jv-ic-compact"),oneRow("1 step running of 1 started","running"));
  started("call_SECRET_ZETA",2);
  await expect("compact row updates in place without a second row",()=>work(".jv-ic-compact"),oneRow("2 steps running of 2 started","running"));
  await expect("compact geometry: band above the composer, clear of the page, stable layout, focus kept",async()=>{
    const band=await p("rect",".jv-ic-voice"),dock=await p("rect",".jv-dock"),pages=await p("rect",".jv-ic-browser__pages"),compact=await p("rect",".jv-ic-compact"),
      field=await p("rect",".jv-dock textarea"),f=await p("field");
    const apart=(a,b)=>!a||!b||a.r<=b.l+1||b.r<=a.l+1||a.b<=b.t+1||b.b<=a.t+1;
    return {above:band.b<=dock.t+1,band:apart(band,pages),compact:apart(compact,pages),sameBand:Math.abs(band.h-band0.h)<2,
      sameField:Math.abs(field.t-field0.t)<2&&Math.abs(field.h-field0.h)<2,focused:f.focused,value:f.value};
  },s=>s.above&&s.band&&s.compact&&s.sameBand&&s.sameField&&s.focused&&s.value==="draft in the compact browser");
  ended("call_SECRET_EPS",1);ended("call_SECRET_ZETA",0);
  await endedRow(".jv-ic-compact","2 steps ended","compact row");
  await press("Back to Chat");await sleep(300);

  // Reconnect clears the row; late events from before the reconnect cannot revive it.
  started("call_SECRET_ETA",1);
  await expect("a row exists before reconnect",()=>work(),oneRow("1 step running of 1 started","running"));
  voiceEvent("reconnecting");
  await expect("reconnecting clears the row and caption",async()=>({work:(await work()).length,voice:await p("voice")}),s=>s.work===0&&s.voice);
  ended("call_SECRET_ETA",0);
  await sleep(250);
  await expect("a late finish after reconnect shows nothing",async()=>(await work()).length,n=>n===0,500);

  // Ending Voice releases the row; a late event cannot revive it.
  voiceEvent("jarvis.session.ready");
  started("call_SECRET_THETA",1);
  await expect("a new row appears after reconnect",()=>work(),oneRow("1 step running of 1 started","running"));
  await plusClick();
  await expect("the + menu is open when Voice ends",plusItems,i=>i.length>0);
  await press("End voice and return to typing");
  await expect("ending Voice removes the band and the row and stops the session once",async()=>({voice:await p("voice"),work:(await work()).length,stop:calls.stop}),
    s=>!s.voice&&s.work===0&&s.stop===1);
  await expect("ending Voice also closes the + menu that was left open",plusItems,i=>i.length===0);
  started("call_SECRET_LATE",1);await sleep(300);
  await expect("a late tool event after the end shows nothing",async()=>(await work()).length,n=>n===0,500);
  await expect("after Voice the composer returns to a plain send",async()=>({send:await p("has","Send message"),steer:await p("has","Steer this reply")}),s=>s.send&&!s.steer);

  // Second call; the server ends it (peer disconnect) and then the owner changes.
  await p("type","");
  await h.wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");
  await expect("a second explicit Voice press opens the microphone again",async()=>({mic:await p("mic"),start:calls.start}),s=>s.mic===2&&s.start===2,8000);
  voiceEvent("jarvis.session.ready");
  started("call_SECRET_IOTA",1);
  await expect("row shows in the second call",()=>work(),oneRow("1 step running of 1 started","running"));
  await p("type","draft kept through owner change check");
  voiceEvent("ended");
  await expect("a server end clears Voice and the row but keeps the draft",async()=>({voice:await p("voice"),work:(await work()).length,field:await p("field")}),
    s=>!s.voice&&s.work===0&&s.field?.value==="draft kept through owner change check");
  await p("type","");
  await h.wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");
  await expect("a third explicit Voice press opens the microphone again",async()=>({mic:await p("mic"),start:calls.start}),s=>s.mic===3&&s.start===3,8000);
  voiceEvent("jarvis.session.ready");
  started("call_SECRET_KAPPA",1);
  await expect("row shows in the third call",()=>work(),oneRow("1 step running of 1 started","running"));
  await voiceHistoryAndNavigation(h);
  await visualHistoryHomeAndClose(h);
  h.account("Someone Else");
  await h.wc.executeJavaScript("window.dispatchEvent(new Event('focus'))");
  await expect("an owner change ends Voice, clears the row and stops the session",async()=>({voice:await p("voice"),work:(await work()).length,stop:calls.stop}),
    s=>!s.voice&&s.work===0&&s.stop===2,8000);
  await expect("no stop was sent to Chat without a real typed turn",async()=>calls.chatStop,n=>n===stopBefore,300);
  await expect("mode switching leaves Interactive intact",async()=>p("mode"),m=>m==="interactive",300);
}

// A real Voice call: captions go intermediate -> completed, and the user bubble comes only from the persisted history row
// (role dan, channel voice); then an explicit workspace command navigates to Settings while Voice stays active.
async function voiceHistoryAndNavigation(h){
  const {p,expect,press,until,sleep,voiceEvent,calls,rows,receipts,snapshots,wc}=h;
  // Interactive reads one exchange at a time; the whole thread is read in Manual, over the same Voice call, then Interactive returns.
  const wholeThread=async read=>{await press("Manual",".jv-mode-switch");try{return await read();}finally{await press("Interactive",".jv-mode-switch");}};
  const workspace=event=>wc.send("owner:workspace-event",event);
  const refresh=async()=>{workspace({type:"conversation"});await sleep(450);};
  const voiceRow=(role,text,at)=>({...row(role,text),channel:"voice",at:new Date(at).toISOString()});
  const turnsWith=async text=>(await p("turns")).filter(t=>t.text.includes(text));
  const t0=Date.now()+60000;
  workspace({type:"ready"});
  const stopBefore=calls.stop;

  voiceEvent("jarvis.voice.input_transcript.intermediate",{itemId:"vi1",eventId:"e1",transcript:"Open sett"});
  await expect("the interim caption shows what is being heard",()=>p("caption"),c=>c==="Open sett");
  await expect("interim words are never a user bubble",()=>turnsWith("Open sett"),t=>t.length===0,500);
  voiceEvent("jarvis.voice.input_transcript.completed",{itemId:"vi1",eventId:"e2",transcript:"Open settings."});
  await expect("the completed caption replaces the interim one",()=>p("caption"),c=>c==="Open settings.");
  await refresh();
  await expect("a completed caption alone is no user bubble until the server persists it",()=>turnsWith("Open settings."),t=>t.length===0,500);

  // The assistant row can be persisted first; the user row, persisted later, still sorts before it by time.
  const reply=voiceRow("jarvis","Opening Settings.",t0+800);rows.push(reply);
  await refresh();
  await expect("a persisted Jarvis voice reply shows once and no user bubble is invented",async()=>({reply:(await turnsWith("Opening Settings.")).length,user:(await p("turns")).filter(t=>t.user&&t.text.includes("Open settings.")).length}),s=>s.reply===1&&s.user===0);
  rows.push(voiceRow("dan","Open settings.",t0));
  await refresh();
  await expect("the persisted voice user bubble appears exactly once and before the reply",async()=>{
    const turns=await p("turns"),at=text=>turns.findIndex(t=>t.text.includes(text));
    return {users:turns.filter(t=>t.user&&t.text.includes("Open settings.")).length,replies:turns.filter(t=>!t.user&&t.text.includes("Opening Settings.")).length,before:at("Open settings.")>=0&&at("Open settings.")<at("Opening Settings.")};
  },s=>s.users===1&&s.replies===1&&s.before);
  await refresh();await refresh();
  await expect("more history refreshes and a repeated completed event do not duplicate bubbles or captions",async()=>{
    voiceEvent("jarvis.voice.input_transcript.completed",{itemId:"vi1",eventId:"e2",transcript:"Open settings."});
    await sleep(250);
    return {users:(await p("turns")).filter(t=>t.user&&t.text.includes("Open settings.")).length,caption:await p("caption")};
  },s=>s.users===1&&s.caption==="Open settings.");

  // Jarvis acknowledged "Open Settings" twice in Dan's report: a second utterance is its own persisted bubble, not a merge.
  voiceEvent("jarvis.voice.input_transcript.intermediate",{itemId:"vi2",eventId:"e3",transcript:"Open"});
  voiceEvent("jarvis.voice.input_transcript.completed",{itemId:"vi2",eventId:"e4",transcript:"Open settings."});
  rows.push(voiceRow("dan","Open settings.",t0+2000));rows.push(voiceRow("jarvis","Opening Settings.",t0+2800));
  await refresh();
  await wholeThread(()=>expect("a second utterance becomes a second user bubble in order, each once",async()=>(await p("turns")).filter(t=>/Open settings\.|Opening Settings\./.test(t.text)).map(t=>t.user?"U":"J").join(""),s=>s==="UJUJ"));

  // An explicit workspace command: page settings, no section, while Voice is active.
  const draftBefore=(await p("field"))?.value;
  const command={commandId:"nav-settings-1",operation:"navigate",page:"settings"};
  workspace({type:"command",command,expiresAt:Date.now()+15000});
  await expect("navigating to Settings shows the Settings page",()=>p("page"),page=>page==="settings",10000);
  await expect("the command is acknowledged as applied once",async()=>receipts.filter(r=>r.id===command.commandId),r=>r.length===1&&r[0].applied===true&&!r[0].reason,8000);
  await expect("the next snapshot reports Settings",async()=>snapshots.at(-1)?.view?.page,page=>page==="settings",8000);
  await expect("Voice stays active with the call bar while Settings is open",async()=>({bar:await p("callBar"),stop:calls.stop-stopBefore,mic:await p("mic")}),s=>s.bar===1&&s.stop===0&&s.mic===3);
  workspace({type:"command",command:{...command,commandId:"nav-settings-2"},expiresAt:Date.now()+15000});
  await expect("a repeated Settings command is acknowledged once and changes nothing else",async()=>({page:await p("page"),receipts:receipts.filter(r=>r.id==="nav-settings-2")}),
    s=>s.page==="settings"&&s.receipts.length===1&&s.receipts[0].applied===true,8000);
  workspace({type:"command",command:{commandId:"nav-unreachable",operation:"navigate",page:"settings",section:"not-a-section"},expiresAt:Date.now()+15000});
  await expect("an unknown Settings section is refused truthfully and does not navigate",async()=>({page:await p("page"),r:receipts.filter(x=>x.id==="nav-unreachable")}),
    s=>s.page==="settings"&&s.r.length===1&&s.r[0].applied===false&&!!s.r[0].reason,8000);

  await press("Chat",".jv-rail");
  await expect("back in Chat the Voice band and draft are intact",async()=>({voice:await p("voice"),page:await p("page"),field:(await p("field"))?.value}),s=>s.voice&&s.page==="chat"&&s.field===draftBefore,8000);
  await wholeThread(()=>expect("back in Chat the bubbles are intact",async()=>({
    users:(await p("turns")).filter(t=>t.user&&t.text.includes("Open settings.")).length}),
    s=>s.users===2,8000));
}

// A new Voice session over a history that already holds two archived visuals. The new utterance pairs with its own reply,
// "Home" is an explicit command, and closing the live visual removes exactly that window: its command gets one receipt,
// focus moves only to an open window (never to a minimised or stale one), and the second view and the archive survive.
async function visualHistoryHomeAndClose(h){
  const {p,expect,press,sleep,voiceEvent,calls,rows,receipts,snapshots,wc}=h;
  // Interactive reads one exchange at a time; the whole thread is read in Manual, over the same Voice call, then Interactive returns.
  const wholeThread=async read=>{await press("Manual",".jv-mode-switch");try{return await read();}finally{await press("Interactive",".jv-mode-switch");}};
  const workspace=event=>wc.send("owner:workspace-event",event);
  const refresh=async()=>{workspace({type:"conversation"});await sleep(450);};
  const voiceRow=(role,text,at)=>({...row(role,text),channel:"voice",at:new Date(at).toISOString()});
  const archived=(title,id,at)=>({...voiceRow("jarvis",title,at),blocks:[{version:1,id,type:"voice-window",title,summary:title,
    source:{label:"Jarvis",issuedAt:new Date(at).toISOString()},data:{view:{version:1,title,renderer:"text",source:{id:"now",status:"complete"},data:{format:"plain",content:"Archived "+title}}}}]});
  const visual=(commandId,viewId,title)=>({commandId,operation:"create",viewId,view:{version:1,title,renderer:"text",source:{id:"now",status:"complete"},data:{format:"plain",content:title+" body"}}});
  const send=(command,wait=15000)=>workspace({type:"command",command,expiresAt:Date.now()+wait});
  const receipt=id=>receipts.filter(r=>r.id===id);
  const applied=id=>expect("command "+id+" gets one applied receipt",async()=>receipt(id),r=>r.length===1&&r[0].applied===true&&!r[0].reason,8000);
  const refused=(id,reason)=>expect("command "+id+" is refused once with a reason",async()=>receipt(id),r=>r.length===1&&r[0].applied===false&&r[0].reason===reason,8000);
  const state=()=>({windows:(snapshots.at(-1)?.windows??[]).map(w=>[w.viewId,w.state,w.front]),focused:snapshots.at(-1)?.view?.focusedViewId??null,page:snapshots.at(-1)?.view?.page??null,surface:snapshots.at(-1)?.controlContext?.surface??null});
  const snap=ok=>expect("snapshot",async()=>state(),ok,8000);
  const cards=()=>wc.executeJavaScript("[...document.querySelectorAll('.inline-result')].map(e=>e.getAttribute('aria-label'))");
  const stopBefore=calls.stop,steerBefore=calls.steer,chatStopBefore=calls.chatStop,t0=Date.now()+120000;
  const rain="Hourly rain forecast",wind="Wind this week",live="voice_rain_live",other="voice_other",mini="voice_mini";

  rows.push(archived(rain,"3b0e5c6c-2d79-4d6d-9d6a-0d3c4a8b0a11",t0-3600000),archived(wind,"4c1f6d7d-3e8a-4e7e-8e7b-1e4d5b9c1b22",t0-3500000));
  await refresh();
  await wholeThread(()=>expect("both archived visuals render once in the history",cards,c=>c.filter(t=>t===rain).length===1&&c.filter(t=>t===wind).length===1));

  voiceEvent("jarvis.voice.input_transcript.completed",{itemId:"vh1",eventId:"h1",transcript:"Hey, can you go to the homepage?"});
  await refresh();
  await expect("the caption alone adds no bubble and replays nothing",async()=>(await p("turns")).filter(t=>t.text.includes("go to the homepage")).length,n=>n===0,500);
  rows.push(voiceRow("dan","Hey, can you go to the homepage?",t0),voiceRow("jarvis","Opening the homepage.",t0+900));
  await refresh();
  await wholeThread(()=>expect("the new utterance pairs with its own reply after the archived visuals, each once",async()=>{
    const turns=await p("turns"),at=text=>turns.findIndex(t=>t.text.includes(text));
    return {user:turns.filter(t=>t.user&&t.text.includes("go to the homepage")).length,reply:turns.filter(t=>!t.user&&t.text.includes("Opening the homepage.")).length,
      order:at(rain)>=0&&at(rain)<at(wind)&&at(wind)<at("go to the homepage")&&at("go to the homepage")<at("Opening the homepage."),cards:(await cards()).length};
  },s=>s.user===1&&s.reply===1&&s.order&&s.cards===2));

  const home={commandId:"nav-home-1",operation:"navigate",page:"home"};
  send(home);
  await expect("Home opens and Voice, history and steering state are untouched",async()=>({page:await p("page"),bar:await p("callBar"),stop:calls.stop-stopBefore,steer:calls.steer-steerBefore,chatStop:calls.chatStop-chatStopBefore}),
    s=>s.page==="home"&&s.bar===1&&s.stop===0&&s.steer===0&&s.chatStop===0,10000);
  await applied(home.commandId);
  // The contract names both Chat and Home "home"; controlContext.surface is what tells them apart.
  await snap(s=>s.page==="home"&&s.surface==="home"&&s.focused===null&&s.windows.every(w=>!w[2]));

  // A live visual opens on Chat; a second one stays open and a third is minimised before the live one is added.
  send(visual("vis-mini","voice_mini","Mini note"));await applied("vis-mini");
  send({commandId:"vis-mini-min",operation:"minimise",viewId:mini});await applied("vis-mini-min");
  send(visual("vis-other","voice_other","Other note"));await applied("vis-other");
  send(visual("vis-live","voice_rain_live","Hourly rain visual"));await applied("vis-live");
  await expect("the live visual is on Chat, in front and focused with the exact id; the minimised one never is",async()=>({dom:await p("page"),...state()}),
    s=>s.dom==="chat"&&s.page==="home"&&s.surface==="chat"&&s.focused===live&&JSON.stringify(s.windows.find(w=>w[0]===live))===JSON.stringify([live,"open",true])&&
      JSON.stringify(s.windows.find(w=>w[0]===other))===JSON.stringify([other,"open",false])&&JSON.stringify(s.windows.find(w=>w[0]===mini))===JSON.stringify([mini,"minimised",false]),8000);

  const closeLive={commandId:"close-live",operation:"close",viewId:live};
  send(closeLive);await applied(closeLive.commandId);
  await snap(s=>s.windows.length===2&&!s.windows.some(w=>w[0]===live)&&s.focused===other&&
    JSON.stringify(s.windows.find(w=>w[0]===other))===JSON.stringify([other,"open",true])&&s.windows.find(w=>w[0]===mini)?.[1]==="minimised"&&!s.windows.find(w=>w[0]===mini)?.[2]);
  // With a browser panel open Interactive Voice shows the compact summary (the Voice band stays); the full history is back when the panel closes.
  await expect("closing the live visual keeps the call, Chat and the second view",async()=>({voice:await p("voice"),stop:calls.stop-stopBefore,page:await p("page"),other:await p("html","Other note")}),
    s=>s.voice&&s.stop===0&&s.page==="chat"&&s.other);

  // Stale, repeated, archived-only and unknown targets are refused; none of them closes or focuses anything.
  const before=JSON.stringify(state());
  for(const [id,viewId] of [["close-live-again",live],["close-archived","history_3b0e5c6c-2d79-4d6d-9d6a-0d3c4a8b0a11"],["close-unknown","voice_never_opened"]]){
    send({commandId:id,operation:"close",viewId});await refused(id,"The requested view is closed.");
  }
  await sleep(450);
  await expect("refused closes change neither the windows nor the focus",async()=>JSON.stringify(state()),s=>s===before,500);

  // With only a minimised view left nothing is in front; focus is never given to it implicitly.
  send({commandId:"close-other",operation:"close",viewId:other});await applied("close-other");
  await snap(s=>s.windows.length===1&&s.windows[0][0]===mini&&s.windows[0][1]==="minimised"&&s.windows[0][2]===false&&s.focused!==mini);
  await expect("the call still stands after the last open view closes",async()=>({voice:await p("voice"),stop:calls.stop-stopBefore}),s=>s.voice&&s.stop===0);
  send({commandId:"close-mini",operation:"close",viewId:mini});await applied("close-mini");
  await snap(s=>s.windows.length===0&&s.focused===null);
  send({commandId:"panel-close",operation:"context-panel",action:"close"});await applied("panel-close");
  await wholeThread(()=>expect("with every visual closed the archived visuals and the voice turns are all still in the history, each once",async()=>{
    const turns=await p("turns"),all=await cards();
    return {rain:all.filter(t=>t===rain).length,wind:all.filter(t=>t===wind).length,user:turns.filter(t=>t.user&&t.text.includes("go to the homepage")).length,
      reply:turns.filter(t=>!t.user&&t.text.includes("Opening the homepage.")).length,stop:calls.stop-stopBefore};
  },s=>s.rain===1&&s.wind===1&&s.user===1&&s.reply===1&&s.stop===0));
  await expect("the call is still active in Interactive",async()=>p("voice"),v=>v===true);
  // The renderer sees device and controlContext only; the Voice origin (session id, surface) is bound in the main process.
  await expect("snapshots name this desktop surface",async()=>({device:snapshots.at(-1)?.device,hasContext:!!snapshots.at(-1)?.controlContext}),s=>s.device?.kind==="desktop"&&s.hasContext);
}
