// Run with Electron while the local Vite preview is listening on port 5178.
// A Home message that goes stale or unavailable during a Chat turn or a Voice call, through the real chat and voice
// transports (with fake network ends) and the real hooks. No server, account or private data is involved.
const { app, BrowserWindow } = require('electron');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
app.setPath('userData', mkdtempSync(join(tmpdir(), 'jarvis-briefing-turns-')));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const deadline = setTimeout(() => { console.error('Home briefing turn check timed out'); app.exit(1); }, 90000);
void app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1280, height: 840, useContentSize: true, show: false, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  win.webContents.setAudioMuted(true);
  win.webContents.session.setPermissionRequestHandler((_, __, reply) => reply(false));
  await win.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html');
  const result = await win.webContents.executeJavaScript(`(async()=>{
    const {React,createRoot}=window.testRenderer;
    const {usePreviewChat}=await import('/src/chat/usePreviewChat.ts');
    const {useDesktopVoice}=await import('/src/chat/useDesktopVoice.ts');
    const {createChatTransport}=await import('/electron/chat-transport.mjs');
    const {createVoiceTransport,briefingVoiceRefusals}=await import('/electron/voice-transport.mjs');
    const {briefingFor,currentFollowUp,forgetBriefing}=await import('/src/home/briefing-store.mjs');
    const {briefingChatRefusals}=await import('/shared/home-briefing-wire.mjs');
    const wait=async(predicate,what)=>{
      for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,30));}
      throw Error("Timeout: "+what);
    };
    const quiet=ms=>new Promise(r=>setTimeout(r,ms));
    const check=(ok,message)=>{if(!ok)throw Error(message)};
    const lines=[];

    // ---- Chat: the real chat transport over a scripted request, the real hook ----
    const requests=[];let controller,refuse,serverDraft={text:"",revision:1},listener,nextId=20;
    const sse=(name,data)=>controller.enqueue(new TextEncoder().encode("event: "+name+"\\ndata: "+JSON.stringify(data)+"\\n\\n"));
    const request=async(method,path,body)=>{
      requests.push({method,path,body});
      if(path==="/conversation/sessions")return Response.json({id:"5"});
      if(path==="/conversation/sessions/5/turns"){
        if(refuse)return Response.json({error:refuse.error},{status:refuse.status});
        return new Response(new ReadableStream({start(c){controller=c;}}),{status:200,headers:{"content-type":"text/event-stream"}});
      }
      throw Error("unexpected "+method+" "+path);
    };
    const chatTransport=createChatTransport(request,event=>listener?.(event),undefined);
    const turns=()=>requests.filter(r=>r.path.endsWith("/turns"));
    window.jarvisWindow=new Proxy({
      onChatEvent:fn=>{listener=fn;return ()=>{listener=null;};},
      sendChat:(...args)=>chatTransport.send(...args),
      resumeChat:async()=>false,
      stopChat:async()=>{},
      workspace:async(operation,input)=>{
        if(operation==="draft")return serverDraft;
        if(operation==="writeDraft")return serverDraft={text:input.text,revision:serverDraft.revision+1};
        if(operation==="history")return {messages:[],nextCursor:null};
        throw Error(operation);
      },
    },{get:(target,key)=>target[key]??(String(key).startsWith("on")?()=>()=>{}:async()=>{})});
    let chat;
    function ChatTest(){chat=usePreviewChat([],"fixture");return null;}
    const chatRoot=createRoot(document.body.appendChild(document.createElement("section")));
    chatRoot.render(React.createElement(ChatTest));
    await wait(()=>chat,"chat ready");await quiet(400);
    const owned=briefingFor("fixture",async()=>({state:"empty",generatedAt:null,items:[]}));
    const message=(n,revision="r1")=>({id:"item-"+n,revision,headline:"Headline "+n,body:"Body "+n});
    const compose=async text=>{chat.dispatch({type:"draft",text});await wait(()=>chat.state.draft===text,"draft "+text);};
    const accept=(text,id=String(nextId++))=>{serverDraft={text:"",revision:serverDraft.revision+1};sse("user",{id,text,role:"dan",at:new Date().toISOString()});return id;};
    const send=async()=>{const before=turns().length;chat.dispatch({type:"send",text:chat.state.draft});await wait(()=>turns().length>before,"turn posted");};
    const ordinaryTurn=async(text)=>{
      await compose(text);await send();
      const body=turns().at(-1).body;accept(text);await wait(()=>chat.state.draft==="","ordinary draft consumed");
      sse("done",{id:String(nextId++),text:"Fine.",role:"jarvis",at:new Date().toISOString()});controller.close();
      await wait(()=>!chat.busy,"ordinary turn finished");
      return body;
    };

    // 1. Before the stream: 409 and 503 keep the draft, clear the reference and send nothing by themselves.
    for(const [status,error,sentence] of [[409,"stale_briefing",briefingChatRefusals.stale],[503,"briefing_unavailable",briefingChatRefusals.unavailable]]){
      refuse={status,error};owned.handoff.begin(message(1));
      await compose("Draft before "+status);
      const count=turns().length;await send();
      await wait(()=>chat.error===sentence,"early refusal "+status);
      check(turns().length===count+1,"the refused turn was sent more than once");
      check(turns().at(-1).body.homeBriefingRef?.id==="item-1","the turn did not name the message");
      check(chat.state.draft==="Draft before "+status,"the draft was not kept");
      check(currentFollowUp()===null,"the reference stayed after "+status);
      check(!chat.busy,"still busy after "+status);
      await quiet(250);check(turns().length===count+1,"the refused turn was resent");
    }
    refuse=null;
    const plain=await ordinaryTurn("After the refusals");
    check(!("homeBriefingRef" in plain),"an ordinary turn carried a Home message");
    lines.push("pre-stream 409 and 503: draft kept, reference cleared, one request, next turn ordinary");

    // 2. After the stream begins: the error event names the cause by code, also after the server acknowledged the turn.
    for(const [code,sentence] of [["stale_briefing",briefingChatRefusals.stale],["briefing_unavailable",briefingChatRefusals.unavailable]]){
      owned.handoff.begin(message(2));
      await compose("Why is this late? "+code);
      const text=chat.state.draft,count=turns().length;await send();
      check(turns().at(-1).body.homeBriefingRef?.id==="item-2","stream turn did not name the message");
      accept(text);await wait(()=>chat.state.draft==="","draft consumed on acknowledgement");
      sse("error",{error:"The selected Home item is no longer available.",code});
      await wait(()=>chat.error===sentence,"stream refusal "+code);
      check(chat.state.draft===text,"the owner's words were not put back: "+JSON.stringify(chat.state.draft));
      check(currentFollowUp()===null,"the reference stayed after the stream error");
      check(!chat.busy,"still busy after the stream error");
      controller.close();
      await quiet(300);
      check(turns().length===count+1,"the turn was sent again by itself");
      check(chat.error===sentence,"a second failure replaced the first");
      const next=await ordinaryTurn("Next ordinary "+code);
      check(!("homeBriefingRef" in next),"the Home message bled into the next ordinary turn");
      check(chat.state.draft==="","an ordinary turn left text behind");
    }
    lines.push("in-stream stale_briefing and briefing_unavailable: one sentence by code, words back in the box, no resend, no carry-over");

    // 3. New words typed before the error, and a newer selection, are never overwritten or cleared.
    owned.handoff.begin(message(3));
    await compose("First question");
    const first=chat.state.draft;await send();
    accept(first);await wait(()=>chat.state.draft==="","consumed");
    await compose("Newer words");
    owned.handoff.begin(message(4));
    sse("error",{error:"x",code:"stale_briefing"});
    await wait(()=>chat.error===briefingChatRefusals.stale,"refusal with newer words");
    check(chat.state.draft==="Newer words","newer words were overwritten");
    check(currentFollowUp()?.id==="item-4","a newer selection was cleared");
    controller.close();await quiet(200);
    owned.handoff.clear();
    await compose("");
    lines.push("newer draft and newer selection survive the refusal of the earlier turn");

    // 4. An error without a code from a Home code is an ordinary failure and restores nothing.
    await compose("Ordinary failure");
    const ordinary=chat.state.draft;await send();
    accept(ordinary);await wait(()=>chat.state.draft==="","consumed ordinary");
    sse("error",{error:"The reply was cut off.",code:"cut_off"});
    await wait(()=>chat.error==="The reply was cut off.","ordinary failure");
    check(chat.state.draft==="","an ordinary failure restored text");
    controller.close();await quiet(100);
    chatRoot.unmount();chatTransport.reset();forgetBriefing();

    // ---- Voice: the real voice transport and hook ----
    const context=new AudioContext(),osc=context.createOscillator(),output=context.createMediaStreamDestination();
    osc.connect(output);osc.start();await context.resume();
    let track;
    navigator.mediaDevices.getUserMedia=async()=>{const stream=output.stream.clone();track=stream.getAudioTracks()[0];return stream;};
    const sockets=[];
    class Socket extends EventTarget{
      constructor(headers){super();this.headers=headers;this.readyState=1;this.bufferedAmount=0;this.frames=[];}
      send(value){this.frames.push(JSON.parse(value));}
      close(){this.readyState=3;this.dispatchEvent(new Event("close"));}
      receive(type,extra={}){this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type,...extra})}));}
      closedBy(code){const event=new Event("close");event.code=code;this.dispatchEvent(event);}
      audio(){return this.frames.filter(f=>f.type==="jarvis.voice.input_audio.append");}
    }
    const captureOrigin=()=>({lease:"sample",surface:"widget",clientId:"sample"});
    const origins={captureOrigin,liveGrant:()=>undefined,resolveOrigin:async c=>({sessionId:"sample-session",surface:c.surface,clientId:c.clientId})};
    let emit,errors=[],ended=0,state={};
    const voiceTransport=createVoiceTransport({origin:"https://jarvis.invalid",owner:async()=>({token:"fixture"}),origins,emit:e=>emit?.(e),
      connect:(url,protocols,headers)=>{const s=new Socket(headers);sockets.push(s);return s;},diagnostics:false});
    window.jarvisWindow={
      prepareMicrophone:async()=>({}),onMediaStop:()=>()=>{},onPanelBrowser:()=>()=>{},
      onVoiceEvent:fn=>{emit=fn;return()=>{emit=null;};},
      startVoice:ref=>voiceTransport.start(captureOrigin(),ref),stopVoice:async()=>voiceTransport.stop(),voiceFrame:voiceTransport.send,
    };
    let voice;
    function VoiceTest(){voice=useDesktopVoice("fixture",{patch:p=>Object.assign(state,p),status:()=>{},error:e=>{if(e)errors.push(e);},ended:()=>ended++});return null;}
    const voiceRoot=createRoot(document.createElement("div"));
    voiceRoot.render(React.createElement(VoiceTest));await wait(()=>voice,"voice ready");
    const ref={id:"item-9",revision:"r1"};
    const capable={homeBriefingVersion:1,sessionId:"voice"};
    const callAbout=async()=>{
      errors=[];ended=0;
      await voice.start(ref);
      const socket=sockets.at(-1);
      check(socket.headers["x-jarvis-home-briefing"]==="1","the call did not opt in");
      socket.receive("jarvis.session.ready",capable);
      await wait(()=>socket.audio().some(f=>f.homeBriefingRef),"the first audio names the message");
      return socket;
    };
    const finishedCleanly=async(socket,count,sentence,connections)=>{
      await wait(()=>errors.length>0,"a visible failure");
      await quiet(300);
      check(errors.length===1&&errors[0]===sentence,"not exactly one failure: "+JSON.stringify(errors));
      check(!state.voice&&ended===1,"the call did not end once");
      check(track.readyState==="ended","the microphone stayed open");
      check(sockets.length===connections,"the call reconnected");
      check(socket.audio().length===count,"audio was sent after the call ended");
    };
    for(const status of ["stale","unavailable"]){
      // After bound: the status, then the relay's 1008 close.
      let socket=await callAbout();
      socket.receive("jarvis.voice.home_briefing",{status:"bound"});
      await quiet(100);check(errors.length===0&&state.voice,"bound ended or failed the call");
      socket.receive("jarvis.voice.home_briefing",{status});
      const count=socket.audio().length;
      socket.closedBy(1008);
      let connections=sockets.length;
      await finishedCleanly(socket,count,briefingVoiceRefusals[status],connections);
      // Before bound: the status arrives first.
      socket=await callAbout();
      socket.receive("jarvis.voice.home_briefing",{status});
      socket.closedBy(1008);
      await finishedCleanly(socket,socket.audio().length,briefingVoiceRefusals[status],sockets.length);
    }
    // A bare 1008 with no status is one failure too.
    let bare=await callAbout();bare.closedBy(1008);
    await finishedCleanly(bare,bare.audio().length,briefingVoiceRefusals.unavailable,sockets.length);
    // The next call, about nothing, carries no Home message and opts in to nothing.
    errors=[];await voice.start();
    const ordinaryCall=sockets.at(-1);
    check(!("x-jarvis-home-briefing" in ordinaryCall.headers),"the next call was opted in");
    ordinaryCall.receive("jarvis.session.ready",{});
    await wait(()=>ordinaryCall.audio().length>0,"audio on the ordinary call");
    check(ordinaryCall.frames.every(f=>!("homeBriefingRef" in f)),"the Home message carried into the next call");
    voice.stop();voiceRoot.unmount();voiceTransport.reset();osc.stop();await context.close();
    lines.push("voice stale and unavailable, before and after bound, then 1008: exactly one failure, microphone released, no reconnect, no replay, next call ordinary");
    return lines.join("\\n");
  })()`);
  console.log(result);
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
