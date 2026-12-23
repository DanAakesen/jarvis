// Offline harness for Chat checks: the real Electron window, the real preload and the real chat transport around a synthetic
// chat server and synthetic voice events. No account, device, network or live data. Used by check-chat-voice-typing.cjs and
// check-chat-modes.cjs. With the `live` option the Live host's preload is registered too (check-live-controls.cjs). Build first (vite build) and run with Electron: npx electron scripts/check-chat-voice-typing.cjs
const {app,BrowserWindow,WebContentsView,View,session,screen,ipcMain}=require("electron");
const {join}=require("node:path");
const {mkdtempSync,readFileSync,rmSync,mkdirSync,writeFileSync,writeSync}=require("node:fs");
const {tmpdir}=require("node:os");

const encoder=new TextEncoder();
const frame=(name,data)=>"event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n";
const answer=(status,json,body)=>({status,ok:status<400,json:async()=>json,body,text:async()=>JSON.stringify(json)});
// The synthetic Voice profile with Realtime 2.1 chosen, so an ordinary Voice press starts Realtime.
const realtimeVoiceProfile={scope:"windows",revision:"1".repeat(64),voice:"marin",turnDetectionEagerness:"medium",startupGreetingEnabled:true,noiseReduction:"near_field",interruptResponse:true,speed:1,voiceModel:"realtime",voiceModelShared:true,appliesTo:"next_session",
  options:{voices:["marin","cedar"],turnDetectionEagerness:["auto","medium"],noiseReduction:["near_field","off"],speed:{min:0.25,max:1.5,step:0.05},interruptResponse:true,voiceModels:[{id:"realtime",available:true},{id:"live",available:false}]}};
// A synthetic voice socket: the real voice transport talks to it exactly as it would to the relay, and the check reads what arrived.
class FakeSocket extends EventTarget{
  readyState=1;bufferedAmount=0;sent=[];
  send(data){this.sent.push(JSON.parse(data));}
  close(){this.readyState=3;this.dispatchEvent(new Event("close"));}
  receive(payload){this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(payload)}));}
}

// Probes that run inside the page and only read what the owner sees or press what the owner can press.
const probe=`window.__p={
  rect:s=>{const e=document.querySelector(s);if(!e)return null;const b=e.getBoundingClientRect();return {l:b.left,t:b.top,r:b.right,b:b.bottom,w:b.width,h:b.height};},
  tap:s=>{const b=document.querySelector(s);if(!b)return false;b.click();return true;},
  has:label=>[...document.querySelectorAll("button")].some(e=>e.ariaLabel===label||e.textContent.trim()===label),
  click:(label,scope)=>{const b=[...document.querySelectorAll((scope||"")+" button")].find(e=>e.ariaLabel===label||e.textContent.trim()===label);if(!b||b.disabled)return false;b.click();return true;},
  type:text=>{const f=document.querySelector(".jv-dock textarea")||document.querySelector("textarea");f.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(f,text);f.dispatchEvent(new Event("input",{bubbles:true}));return true;},
  focusField:()=>{const f=document.querySelector(".jv-dock textarea")||document.querySelector("textarea");if(!f)return false;f.focus();return document.activeElement===f;},
  field:()=>{const f=document.querySelector(".jv-dock textarea")||document.querySelector("textarea");return f?{value:f.value,disabled:f.disabled,readOnly:f.readOnly,focused:document.activeElement===f}:null;},
  caption:()=>document.querySelector(".jv-ic-voice__caption")?.textContent??"",
  voice:()=>!!document.querySelector(".jv-ic-voice,.voice-view"),
  mode:()=>document.querySelector(".jv-chat")?.dataset.chatMode,
  mic:()=>window.__mic,
  turns:()=>[...document.querySelectorAll(".jv-turn[data-message]")].map(e=>({id:e.dataset.message,user:e.classList.contains("is-user"),text:e.textContent.trim()})),
  text:needle=>document.body.innerText.split(needle).length-1,
  // What still says Jarvis is working (not speaking, listening or muted): "Thinking", "Working…" in the activity line, the reply status or the Interactive voice band, and "Sending to Jarvis…".
  spin:()=>[...document.querySelectorAll(".chat-activity,.jv-thinking,.jv-reply[role=status],.jv-ic-voice__state")].map(e=>e.textContent.trim()).filter(t=>/Thinking|Working/.test(t)).concat(document.body.innerText.includes("Sending to Jarvis")?["Sending to Jarvis"]:[]),
  alert:()=>[...document.querySelectorAll(".jv-feedback [role=alert],.jv-chat [role=alert]")].map(e=>e.textContent.trim()).filter(Boolean),
  theme:value=>{document.documentElement.dataset.theme=value;return true;},
};true`;

// A synthetic server for the UI navigation contract: the real workspace feed talks to it exactly as it talks to Jarvis, and it
// enforces the rules of the real broker that matter to the app (binding header, strictly increasing sequence, a newer context
// cancels a pending command, one receipt per command, a command only for a bound Chat turn). No account, network or live data.
function uiBackend(contracts,fallback,{workspaceSession="22222222-2222-4222-8222-222222222222"}={}){
  const {isUiNavigationCapability,isUiNavigationContextSnapshot,isUiNavigationReceipt,isUiNavigationCommand,isUiNavigationCancelFrame,uiNavigationHeaders}=contracts;
  const log=[],turns=[],pending=new Map(),settled=new Map();
  let stream=null,capability=null,binding=null,sequence=0,commandCount=0;
  const bound=headers=>!!binding&&headers?.[uiNavigationHeaders.session]===workspaceSession&&headers?.[uiNavigationHeaders.device]===capability?.deviceInstanceId&&headers?.[uiNavigationHeaders.binding]===binding;
  const refuse=(status,error)=>answer(status,{error});
  function open(signal){
    const chunks=[];let wake=null,closed=false;
    stream={push(event,data){chunks.push(encoder.encode(frame(event,data)));wake?.();},close(){closed=true;wake?.();}};
    signal?.addEventListener("abort",()=>stream.close(),{once:true});
    stream.push("workspace-ready",{sessionId:workspaceSession,windowsTurnOrigin:true,windowsControlVersion:2});
    return {async *[Symbol.asyncIterator](){for(;;){if(chunks.length){yield chunks.shift();continue;}if(closed)return;await new Promise(r=>{wake=r;});}}};
  }
  async function request(method,path,body,headers,allowed,streaming,signal){
    if(method==="GET"&&path==="/now/events")return answer(200,{},open(signal));
    if(method==="POST"&&path==="/now/workspace/state")return answer(204,{});
    if(method==="POST"&&path==="/ui-navigation/capabilities"){
      if(!isUiNavigationCapability(body.capability)||body.sessionId!==workspaceSession)return refuse(400,"invalid_capability");
      if(!api.supported)return refuse(404,"Not Found");
      capability=body.capability;sequence=0;binding="uibind_"+require("node:crypto").randomBytes(24).toString("base64url");
      log.push({type:"capability",capability});
      return answer(200,{version:1,negotiated:true,sessionId:workspaceSession,deviceInstanceId:capability.deviceInstanceId,bindingToken:binding,platform:capability.platform,supportedRoutes:capability.supportedRoutes,supportedCommands:capability.supportedCommands});
    }
    if(method==="PUT"&&path==="/ui-navigation/context"){
      if(headers?.[uiNavigationHeaders.binding]!==binding)return refuse(403,"binding_mismatch");
      if(!isUiNavigationContextSnapshot(body)||body.sessionId!==workspaceSession||body.deviceInstanceId!==capability.deviceInstanceId)return refuse(400,"invalid_context");
      if(body.sequence<=sequence)return refuse(409,"stale_sequence");
      sequence=body.sequence;
      for(const [id] of pending){pending.delete(id);settled.set(id,"cancelled:manual_navigation");log.push({type:"command-cancelled",id,reason:"manual_navigation"});
        const cancel={version:1,commandId:id,sessionId:workspaceSession,deviceInstanceId:capability.deviceInstanceId,reason:"manual_navigation"};
        if(isUiNavigationCancelFrame(cancel))stream.push("ui-navigation-cancel",cancel);}
      api.context=body;log.push({type:"context",sequence:body.sequence,route:body.activeRoute,foreground:body.foreground!==false});
      return answer(200,{version:1,sequence:body.sequence,foreground:body.foreground!==false});
    }
    if(method==="POST"&&path==="/ui-navigation/receipt"){
      if(headers?.[uiNavigationHeaders.binding]!==binding)return refuse(403,"binding_mismatch");
      if(!isUiNavigationReceipt(body))return refuse(400,"invalid_receipt");
      if(!pending.has(body.commandId))return refuse(404,"Not Found");
      pending.delete(body.commandId);settled.set(body.commandId,body.outcome);
      log.push({type:"receipt",id:body.commandId,outcome:body.outcome,appliedRoute:body.appliedRoute,reason:body.reason});
      return answer(200,{version:1,commandId:body.commandId,outcome:body.outcome,deduplicated:false});
    }
    if(method==="POST"&&/\/turns$/.test(path))turns.push({headers:{...headers},text:body.text});
    return fallback(method,path,body,headers,allowed,streaming,signal);
  }
  const api={request,log,turns,pending,settled,context:null,supported:true,
    get capability(){return capability;},
    receipts:()=>log.filter(e=>e.type==="receipt"),
    contexts:()=>log.filter(e=>e.type==="context"),
    // What the model's navigate_jarvis_ui does: only a Chat turn that carried the binding may open a page, and the command is
    // addressed to the device that negotiated. `ttl` lets a check send an already expired command.
    command(route,{id="cmd-"+(++commandCount)+"-"+Date.now(),ttl=20_000,device,session,duplicate=false}={}){
      const last=turns.at(-1);
      if(!bound(last?.headers))return {sent:false,id,reason:"unbound turn"};
      const command={version:1,commandId:id,turnId:"turn-"+id,sessionId:session??workspaceSession,deviceInstanceId:device??capability.deviceInstanceId,revision:"nav_rev_"+String(commandCount).padStart(4,"0"),action:"navigate",route,expiresAt:Date.now()+ttl};
      if(!isUiNavigationCommand(command))throw Error("The fixture built an invalid command.");
      pending.set(id,route);log.push({type:"command",id,route});
      stream.push("ui-navigation-command",command);
      if(duplicate)stream.push("ui-navigation-command",command);
      return {sent:true,id};
    },
    // The same frame without the bound-turn rule, for a command a real server would never send to this app.
    raw:(event,data)=>stream.push(event,data),
    drop(){stream?.close();},
  };
  return api;
}

function run(options,scenario){
  const {name="chat",width=1360,height=940,theme="dark",seed=[],timeout=240000,shots}=options;
  // Generated documents are served from a custom scheme that must be declared before the app is ready.
  if(options.artifacts)require("electron").protocol.registerSchemesAsPrivileged([{scheme:"jarvis-artifact",privileges:{standard:true,secure:true}}]);
  const temp=mkdtempSync(join(tmpdir(),"jarvis-"+name+"-"));
  app.setPath("userData",temp);
  // `capturable` builds a real window that a window capture can read (an offscreen or hidden one has nothing to capture); it keeps the GPU as the app does.
  if(!options.capturable)app.disableHardwareAcceleration();
  // Electron's main process fires no 'exit' event under app.exit, so the code is written synchronously just before it; the launcher's own WaitForExit/ExitCode says how the process really ended.
  const finish=code=>{try{rmSync(temp,{recursive:true,force:true});}catch{}try{writeSync(2,name+" exit requested "+code+"\n");}catch{/* No stderr. */}app.exit(code);};
  setTimeout(()=>{console.error(name+" check timed out");finish(1);},timeout).unref();
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));

  const rows=seed.map(r=>({...r})),receipts=[],snapshots=[],calls={prepare:0,start:0,stop:0,steer:0,send:0,chatStop:0,text:0};
  let nextId=options.firstId??100+seed.length,draft={text:"",revision:0},queue=null,account={name:"Fixture"},refuse=null,appearance={theme};
  const make=(role,text,extra={})=>({id:String(nextId++),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:new Date().toISOString(),toolCalls:[],attachments:[],...extra});
  function openBody(){
    const chunks=[];let wake=null,closed=false;
    queue={push(event,data){chunks.push(encoder.encode(frame(event,data)));wake?.();},close(){closed=true;wake?.();}};
    return {async *[Symbol.asyncIterator](){for(;;){if(chunks.length){yield chunks.shift();continue;}if(closed)return;await new Promise(r=>{wake=r;});}}};
  }
  async function request(method,path,body){
    if(method==="POST"&&path==="/conversation/sessions")return answer(200,{id:"900"});
    if(method==="POST"&&path==="/conversation/sessions/900/turns"){
      calls.send++;
      if(refuse)throw Error(refuse.error);
      const user=make("dan",body.text);rows.push(user);draft={text:"",revision:draft.revision+1};
      const stream=openBody();queue.push("user",user);
      return answer(200,{},stream);
    }
    if(method==="POST"&&path==="/conversation/sessions/900/steer"){
      calls.steer++;
      const steering=make("dan",body.text);rows.push(steering);draft={text:"",revision:draft.revision+1};
      return answer(202,steering);
    }
    if(method==="GET"&&path==="/conversation/turns/active")return answer(200,{turns:[]});
    if(method==="POST"&&/\/stop$/.test(path)){calls.chatStop++;return answer(200,{});}
    throw Error("Unexpected fixture request "+method+" "+path);
  }

  app.whenReady().then(async()=>{
    const {createChatTransport}=await import("../electron/chat-transport.mjs");
    const preload=join(__dirname,"../electron/preload.cjs");
    // `native` is the shipped arrangement (a frameless window that holds a native view per document), kept hidden from the moment it is created: it is never
    // shown, never focusable and not on the taskbar, every path that could show or activate it is refused and counted, and no other window may exist.
    const guard={violations:[],started:Date.now(),focusCalls:[],seq:0};
    const violate=what=>{guard.violations.push(what);if(process.env.CHAT_TRACE)console.error("HIDDEN-VIOLATION",what);};
    if(options.native){
      let windows=0;
      app.on("browser-window-created",()=>{if(++windows>1)violate("another window was created");});
      app.on("browser-window-focus",()=>violate("a window took focus"));
      app.on("web-contents-created",(_event,created)=>{
        // Nothing may reach the operating system's focus, and a hidden page keeps running. The calls are recorded: they are the keyboard moving between pages.
        created.focus=()=>{guard.focusCalls.push({id:created.id,n:++guard.seq});};
        created.setWindowOpenHandler(()=>({action:"deny"}));
        try{created.setBackgroundThrottling(false);}catch{/* A webview. */}
      });
    }
    const w=new BrowserWindow(options.capturable?{...options.capturable(),webPreferences:{sandbox:true,backgroundThrottling:false,preload}}:options.native
      ?{width,height,show:false,focusable:false,skipTaskbar:true,frame:false,resizable:false,minimizable:false,maximizable:false,fullscreenable:false,paintWhenInitiallyHidden:true,backgroundColor:"#f2efe9",webPreferences:{sandbox:true,backgroundThrottling:false,preload}}
      :{show:false,width,height,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false,preload}});
    if(options.native){
      for(const name of ["show","showInactive","focus","restore","moveTop","setAlwaysOnTop","maximize","flashFrame","setFullScreen"])w[name]=()=>{violate(name+" was called");};
      for(const name of ["show","focus","restore","maximize","enter-full-screen"])w.on(name,()=>violate(name+" event"));
    }
    const wc=w.webContents;
    // With `artifacts` the window gets the same store, scheme handler, frame guards, request filter and permission guards as the shipped
    // window, and prepare-artifact runs the real html-artifact code over `artifactRequest`, a synthetic stand-in for the owner's GET.
    // With `native` too, documents are drawn in their own views (electron/artifact-view.mjs) exactly as main.mjs wires them.
    const stored={artifacts:null,views:null},navs=[];
    if(options.artifacts){
      const {protocol}=require("electron");
      const {createArtifactStore}=await import("../electron/artifact-store.mjs");
      const guards=await import("../electron/artifact-guard.mjs");
      const {prepareHtmlArtifact}=await import("../electron/html-artifact.mjs");
      const store=createArtifactStore();
      stored.artifacts=store;
      if(options.native){
        protocol.handle("jarvis-artifact",req=>store.serve(req,{documents:false}));
        guards.guardOwnerFrames(wc);store.arm();
        const {createArtifactViews,registerArtifactViews}=await import("../electron/artifact-view.mjs");
        // `viewOptions` (a stand-in capture, shorter waits) and `viewSend` (may drop a report) let a check make the view manager misbehave on purpose.
        stored.views=createArtifactViews({WebContentsView,View,session,window:w,artifacts:store,broker:options.broker,images:options.images??true,limit:options.viewLimit,...options.viewOptions,
          send:(channel,value)=>{if(options.viewSend&&options.viewSend(channel,value)===false)return;if(!wc.isDestroyed())wc.send(channel,value);}});
        registerArtifactViews({ipcMain,owns:event=>event.sender===wc&&event.senderFrame===wc.mainFrame,views:stored.views});
        w.on("closed",()=>stored.views.clear());
      }else{
        protocol.handle("jarvis-artifact",req=>store.serve(req));
        if(options.artifacts!=="unguarded")guards.guardArtifactFrames(wc,store);
      }
      wc.on("will-frame-navigate",e=>navs.push({url:e.url,main:e.isMainFrame,prevented:e.defaultPrevented}));
      wc.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!guards.allowsRequest(details.url,{artifacts:store})}));
      const permissions=guards.permissionGuards({isOwnerContents:c=>c===wc,ownerUrl:()=>wc.getURL(),canShare:()=>true,canUseCamera:()=>true,canUseMicrophone:()=>true});
      wc.session.setPermissionRequestHandler(permissions.request);
      wc.session.setPermissionCheckHandler(permissions.check);
      stored.prepare=(kind,id,themeValue,version)=>{
        if(kind!=="html")throw Error("Only documents are served here.");
        return prepareHtmlArtifact({id,version,theme:themeValue,ownerRequest:options.artifactRequest,artifacts:store,current:async()=>"fixture-account",start:"fixture-account"});
      };
    }else{
      wc.setWindowOpenHandler(()=>({action:"deny"}));
      wc.on("will-navigate",e=>e.preventDefault());
    }
    wc.on("console-message",d=>{if(d.level==="error")console.error("[renderer]",d.message);});
    // With `uiNavigation` the workspace feed is the real one (not stubbed) and talks to a synthetic UI navigation server; the chat
    // transport takes its origins and UI binding from it, as in the app.
    let backend=null,feed=null;
    if(options.uiNavigation){
      const {workspaceFeed}=await import("../electron/workspace-feed.mjs");
      backend=uiBackend(await import("@jarvis/contracts"),request);
      backend.supported=options.uiNavigation.supported!==false;
      feed=workspaceFeed(backend.request,event=>{if(!wc.isDestroyed())wc.send("owner:workspace-event",event);});
    }
    const chat=createChatTransport(backend?backend.request:request,event=>{if(!wc.isDestroyed())wc.send("owner:chat-event",event);},feed??undefined);
    // With `voiceTransport` the real voice transport serves Voice over a fake socket; otherwise Voice is only the events a check injects.
    const sockets=[],revoked=[];
    const capture={lease:"L",surface:"browser",tabId:"tab-1",share:{sharedWindowTitle:"Tab",windowsTab:{grant:"grant-1"}}};
    let voice=null;
    if(options.voiceTransport){
      const {createVoiceTransport}=await import("../electron/voice-transport.mjs");
      // `windowsContext` gives the call a Windows context to bind, as a call opened from a shared tab has, so a typed-first call can be exercised.
      const where={sessionId:"workspace-1",surface:"browser",tabId:"tab-1"};
      voice=createVoiceTransport({origin:"https://jarvis.example",owner:async()=>({token:"fixture"}),receiptWait:options.receiptWait,
        ...(options.windowsContext?{origins:{captureOrigin:()=>capture,resolveOrigin:async()=>where,liveGrant:c=>c.share?.windowsTab.grant},
          revokeShare:(tab,grant)=>revoked.push([tab,grant]),diagnostics:{enabled:true,onRecord(){}}}:{}),
        emit:event=>{if(!wc.isDestroyed())wc.send("owner:voice-event",event);},
        connect:()=>{const socket=new FakeSocket();sockets.push(socket);return socket;}});
    }
    const handlers={
      "owner:account":()=>account,
      "owner:appearance":()=>({data:{appearance:appearance,effective:{theme:appearance.theme},options:{fields:{},orbPresets:[]}},etag:'"1"'}),
      "widget:full-app":()=>true,
      "widget:placement":()=>({edge:"right",x:0,y:0}),
      "app:update-state":()=>({state:"idle"}),
      "owner:load-library-drafts":()=>({lease:"fixture",data:{format:1,notes:[],tasks:[]}}),
      "owner:chat-send":(...a)=>chat.send(...a),
      "owner:chat-resume":()=>chat.resume(),
      "owner:chat-stop":()=>chat.stop(),
      "owner:chat-steer":(...a)=>chat.steer(...a),
      "owner:prepare-microphone":()=>{calls.prepare++;return {};},
      "owner:voice-start":async ref=>{calls.start++;if(voice)await voice.start(options.windowsContext?capture:undefined,ref);return {};},
      "owner:mail-selection":value=>{voice?.selectMail(value);},
      "owner:voice-stop":()=>{calls.stop++;voice?.stop();return {};},
      "owner:voice-text":(id,text,signal)=>{calls.text++;if(!voice)throw Error("Voice is not running.");return voice.sendText(id,text,signal);},
      "owner:workspace-snapshot":(lease,snapshot,surface)=>{snapshots.push(snapshot);return feed?feed.publish(lease,snapshot,surface):{};},
      "owner:workspace-receipt":(lease,id,applied,reason)=>{receipts.push({id,applied,reason});return feed?feed.ack(lease,id,applied,reason):{};},
      ...(feed?{
        "owner:workspace-connect":lease=>feed.start(lease),
        "owner:workspace-disconnect":lease=>feed.stop(lease),
        "owner:ui-navigation-context":(...a)=>feed.publishUi(...a),
        "owner:ui-navigation-receipt":(...a)=>feed.receiptUi(...a),
      }:{}),
      "owner:prepare-artifact":(...a)=>stored.prepare?stored.prepare(...a):{},
      "owner:release-artifact":url=>{stored.artifacts?.release(url);return {};},
      "owner:workspace":(op,input)=>{
        const custom=options.workspace?.(op,input);
        if(custom!==undefined)return custom;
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
          case "folderOrder":return {orders:[]};
          case "voiceSettings":return realtimeVoiceProfile;
          default:return {};
        }
      },
    };
    // A check can replace what a channel answers (for example the dictation start and stop), still only with synthetic results.
    const extra=options.handlers?.({wc})??{};
    for(const channel of new Set(Array.from(readFileSync(preload,"utf8").matchAll(/(?:invoke|send)\("([^"]+)"/g),m=>m[1]))){
      if(options.native&&channel.startsWith("artifact-view:"))continue;
      const handle=(event,...args)=>{
        if(event.sender!==wc)throw Error("Unexpected sender");
        return (extra[channel]??handlers[channel]??(()=>({})))(...args);
      };
      if(channel==="owner:voice-frame")ipcMain.on(channel,(event,frame)=>{if(event.sender===wc)voice?.send(frame);});else ipcMain.handle(channel,handle);
    }
    // With `live` the real Live host preload (window.jarvisLive) is registered as main.mjs does for every package, and its owner channels answer what a check says (synthetic main process).
    if(options.live){
      const livePreload=join(__dirname,"../electron/live-trial-preload.cjs");
      wc.session.registerPreloadScript({type:"frame",filePath:livePreload});
      for(const channel of new Set(Array.from(readFileSync(livePreload,"utf8").matchAll(/\bcall\("([^"]+)"/g),m=>m[1]))){
        ipcMain.handle(channel,(event,...args)=>{
          if(event.sender!==wc)throw Error("Unexpected sender");
          return (extra[channel]??(()=>({})))(...args);
        });
      }
    }
    if(options.reducedMotion)wc.debugger.attach("1.3"),await wc.debugger.sendCommand("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    await w.loadFile(join(__dirname,"../dist/index.html"));
    await wc.executeJavaScript(probe);
    const failures=[],passed=[];
    const p=(fn,...args)=>wc.executeJavaScript("window.__p."+fn+"("+args.map(a=>JSON.stringify(a??null)).join(",")+")");
    const voiceEvent=(type,extra={})=>wc.send("owner:voice-event",{type,...extra});
    const h={p,sleep,failures,passed,voiceEvent,calls,rows,snapshots,receipts,wc,w,make,sockets,revoked,backend,navs,views:stored.views,store:stored.artifacts,
      // What the hidden window has done since it was created. Empty `problems` is the proof that nothing was shown, activated or opened.
      hidden:()=>({native:!!options.native,visible:w.isVisible(),focused:w.isFocused(),focusable:w.isFocusable(),minimized:w.isMinimized(),
        windows:BrowserWindow.getAllWindows().length,visibleWindows:BrowserWindow.getAllWindows().filter(x=>x.isVisible()).length,problems:[...guard.violations]}),
      socket:()=>sockets.at(-1),
      // Which page the keyboard was last handed to (a page's `focus()` is recorded and never reaches the operating system).
      focusCalls:()=>guard.focusCalls,
      seq:()=>++guard.seq,
      // What the owner service does when the account changes or Dan signs out: the call is torn down in the main process.
      resetVoice:()=>voice?.reset(),
      account:value=>{account={name:value};},
      refuse:value=>{refuse=value;},
      setAppearance:value=>{appearance={...appearance,...value};},
      async expect(label,read,ok,wait=6000){
        let last;
        for(let spent=0;spent<=wait;spent+=100){
          last=await read();
          if(ok(last)){passed.push(label);if(process.env.CHAT_TRACE)console.error("ok  ",label);return last;}
          await sleep(100);
        }
        failures.push(label+" -> "+JSON.stringify(last));
        if(process.env.CHAT_TRACE)console.error("FAIL",label,JSON.stringify(last));
        return last;
      },
      async until(read,label){for(let i=0;i<100;i++){if(await read())return;await sleep(100);}throw Error("Timed out: "+label);},
      async press(label,scope){await h.until(()=>p("click",label,scope),"press "+label);await sleep(150);},
      send:(event,data)=>queue.push(event,data),
      close:()=>queue.close(),
      // Chat's History: opens it, runs the script on its exchange entries `b` (newest first) and closes it again.
      inHistory:body=>wc.executeJavaScript(`(async()=>{const tick=()=>new Promise(r=>setTimeout(r,60)),h=document.querySelector('.jv-ic-tools [aria-label="History"]');h.click();await tick();const b=[...document.querySelectorAll(".jv-ic-history__list button:not(.jv-ic-history__more)")];const value=(()=>{${body}})();await tick();if(document.querySelector(".jv-ic-history__list"))h.click();await tick();return value})()`),
      // The exchange History marks as being read, counted from the oldest, such as "3 of 4".
      reading:()=>h.inHistory(`return (b.length-b.findIndex(x=>x.getAttribute("aria-current")))+" of "+b.length;`),
      pickExchange:newestFirst=>h.inHistory(`b[${newestFirst}].click();`),
      // A real key press through the input pipeline, not a synthetic DOM event.
      async key(keyCode,modifiers=[]){
        wc.focus();
        wc.sendInputEvent({type:"keyDown",keyCode,modifiers});
        if(keyCode==="Enter")wc.sendInputEvent({type:"char",keyCode:"\r",modifiers});
        wc.sendInputEvent({type:"keyUp",keyCode,modifiers});
        await sleep(150);
      },
      async shot(file){
        // A hidden window is never captured, and nothing here looks at the screen.
        if(options.native)throw Error("shot is not available in the hidden native window");
        const dir=shots??join(process.cwd(),"chat-shots");
        mkdirSync(dir,{recursive:true});
        for(let i=0;i<120&&await wc.executeJavaScript("!!document.querySelector(`.jv-opening`)");i++)await sleep(100);
        await sleep(1100);
        const image=await wc.capturePage();
        const target=join(dir,file+".png");
        writeFileSync(target,image.toPNG());
        return target;
      },
      async reload(){const loaded=new Promise(resolve=>wc.once("did-finish-load",resolve));wc.reload();await loaded;await wc.executeJavaScript(probe);await sleep(1500);},
      async resize(nextWidth,nextHeight){w.setContentSize(nextWidth,nextHeight);await sleep(500);},
      // Open Chat in the full window, as Dan does.
      async openChat(mode){
        await h.until(()=>p("click","Open Chat"),"Open Chat");
        await h.press("Expand to full app");
        await h.press("Chat",".jv-rail");
        await h.until(()=>wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"),"composer");
        if(mode)await h.press(mode==="manual"?"Manual":"Interactive",".jv-mode-switch");
      },
      async stubMicrophone(){
        await wc.executeJavaScript(`(async()=>{
          window.__mic=0;const context=new AudioContext(),osc=context.createOscillator(),out=context.createMediaStreamDestination();
          osc.connect(out);osc.start();await context.resume();
          navigator.mediaDevices.getUserMedia=async()=>{window.__mic++;return out.stream.clone();};return true;})()`);
      },
    };
    try{await scenario(h);}catch(error){failures.push(String(error?.stack||error));}
    if(options.native){
      const state=h.hidden();
      console.log("hidden proof "+JSON.stringify(state));
      if(state.problems.length||state.visible||state.focused||state.visibleWindows)failures.push("the window was not kept hidden: "+JSON.stringify(state));else passed.push("the window stayed hidden, unfocused and alone for the whole run");
    }
    console.log(passed.map(x=>"ok   "+x).join("\n"));
    if(failures.length)console.error(failures.map(f=>"FAIL "+f).join("\n"));
    finish(failures.length?1:0);
  }).catch(e=>{console.error(e);finish(1);});
}
module.exports={run,realtimeVoiceProfile};
