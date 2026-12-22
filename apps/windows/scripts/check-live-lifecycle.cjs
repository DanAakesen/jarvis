// Offline, rendered: the lifetime of a Live call and of what it shares while Dan moves around Jarvis, and recovery after a start that failed (#2634). The real Electron window (hidden
// from creation), the real page, the real Live host preload, the real controller and the real Live peer around a SYNTHETIC main process, server, peer connection, camera and screen:
// no host, no relay, no account, no device, no network, no paid call. The camera and the screen are canvas streams; the microphone is an oscillator that is never played. It proves:
//  - camera and screen sharing and the call survive other pages, the widget, its folded states, blur and focus, with no new capture and no share stop, and Stop sharing and End stay
//    reachable away from the voice screen; so does a source picked in the composer before the call;
//  - End, main's media stop (sign-out, lock, suspend, close), a capture that ends by itself and the bar's Stop sharing each end the capture, and nothing is captured again on its own;
//  - a voice read or a start that fails (HTTP 503, a refused or failed Live entry) says so, starts nothing and works on the next press without reloading the app.
// Not covered: a real host, provider, camera or screen, a real lock or sleep, a packaged app. Build first (vite build) and run: npx electron scripts/check-live-lifecycle.cjs
const {ipcMain}=require("electron");
const {run}=require("./chat-harness.cjs");

const REV="1".repeat(64);
const voiceProfile=()=>({scope:"windows",revision:REV,voice:"marin",turnDetectionEagerness:"medium",startupGreetingEnabled:true,noiseReduction:"near_field",interruptResponse:true,speed:1,englishStyle:"natural",
  options:{voices:["marin"],turnDetectionEagerness:["medium"],noiseReduction:["near_field"],speed:{min:0.25,max:1.5,step:0.05},interruptResponse:true,englishStyle:["natural"],voiceModels:[{id:"realtime",available:true},{id:"live",available:true}]},
  appliesTo:"next_session",voiceModel:"live"});
const server={down:false,reads:0};
// What the synthetic Live host answers to the next start: "ok", a refused entry or a failed request.
const live={starts:0,stops:0,running:false,next:"ok",controls:[]};
const waiting=new Map();
let requests=0;
ipcMain.on("owner:live-peer-result",(_event,result)=>{waiting.get(result?.id)?.(result);waiting.delete(result?.id);});
const peer=(wc,request)=>new Promise(resolve=>{const id=++requests;waiting.set(id,resolve);wc.send("owner:live-peer",{id,...request});});

// Runs inside the page: canvas pictures for the camera and the screen, and a peer connection that records what its video sender carries.
function mediaStubs(){
  const captures=[];
  const microphone=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const picture=kind=>{
    const canvas=document.createElement("canvas");canvas.width=64;canvas.height=36;
    const draw=canvas.getContext("2d");let n=0;
    const timer=setInterval(()=>{draw.fillStyle=n++%2?"#333":"#666";draw.fillRect(0,0,64,36);},100);
    const stream=canvas.captureStream(10),track=stream.getVideoTracks()[0],stop=track.stop.bind(track);
    track.stop=()=>{clearInterval(timer);stop();};
    captures.push({kind,track});
    return stream;
  };
  navigator.mediaDevices.getUserMedia=async constraints=>constraints?.video?picture("camera"):microphone(constraints);
  navigator.mediaDevices.getDisplayMedia=async()=>picture("screen");
  let sender=null;
  window.RTCPeerConnection=class{
    constructor(){this.iceGatheringState="complete";this.localDescription=null;this.ontrack=null;sender=null;}
    addTransceiver(track,options){
      const made={track:typeof track==="string"?null:track,async replaceTrack(next){this.track=next;}};
      if(options?.direction==="sendonly")sender=made;
      return {sender:made};
    }
    createDataChannel(label){return {label,close(){}};}
    async createOffer(){return {type:"offer",sdp:"v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=candidate:1 1 udp 2113937151 192.0.2.1 9 typ host\r\n"};}
    async setLocalDescription(description){this.localDescription=description;}
    async setRemoteDescription(){}
    addEventListener(){}
    removeEventListener(){}
    close(){}
  };
  window.__cap={
    state(){
      const preview=document.querySelector('video[aria-label="Sharing preview"]'),shown=preview?.srcObject?.getVideoTracks()[0];
      return {captures:captures.map(c=>c.kind+(c.track.readyState==="live"?":live":":ended")),sending:sender?.track?captures.findIndex(c=>c.track===sender.track):null,
        preview:shown?captures.findIndex(c=>c.track===shown):null,bar:!!document.querySelector(".jv-vbar"),
        buttons:[...document.querySelectorAll(".jv-vbar button")].map(b=>b.getAttribute("aria-label")),voice:!!document.querySelector(".jv-ic-voice,.voice-view")};
    },
    // The capture ends on its own: the window closed, the camera was unplugged, the system's own Stop.
    end(index){const track=captures[index].track;track.stop();track.dispatchEvent(new Event("ended"));return true;},
  };
  return true;
}

run({name:"live-lifecycle",native:true,live:true,timeout:400000,workspace:(op,input)=>{
  if(op==="voiceSettings"){server.reads++;if(server.down)throw Error("Jarvis returned HTTP 503.");return input?.version===3?voiceProfile():{refused:{status:404}};}
  if(server.down&&["noteTree","notes","tasks","calendar","history"].includes(op))throw Error("Jarvis returned HTTP 503.");
  if(op==="noteTree")return {directories:[]};
  return undefined;
},handlers:({wc})=>({
  "owner:live-start":async()=>{
    live.starts++;
    const mode=live.next;live.next="ok";
    if(mode==="refused")return {status:"refused",reason:"entry_failed"};
    if(mode==="error")throw Error("Jarvis returned HTTP 503.");
    const offer=await peer(wc,{op:"offer",shares:["camera","screen"],reserveVideo:true});
    if(!offer.ok)throw Error("No offer.");
    await peer(wc,{op:"answer",sdp:"v=0\r\n",video:true});
    live.running=true;
    setTimeout(()=>wc.send("owner:live-event",{type:"jarvis.voice.input_text.ready",maxChars:4000}),50);
    return {status:"started",mode:"live",video:true,reserved:["camera","screen"],...(offer.share?{share:offer.share}:{})};
  },
  "owner:live-state":()=>({mode:live.running?"live":"idle"}),
  "owner:live-stop":()=>{live.stops++;live.running=false;return {};},
  "owner:live-control":request=>{live.controls.push(request);return request?.kind==="share"?{status:"applied"}:{status:"nothing_running"};},
  "owner:live-settle":()=>({verdicts:[],answers:[]}),
  "owner:live-text":()=>({status:"unconfirmed"}),
  "owner:live-forget":()=>({}),
  "owner:display-list":()=>[{id:"window:1",name:"Synthetic window"}],
})},async h=>{
  const {p,expect,press,until,sleep,wc,calls,failures}=h;
  const is=(label,value,ok)=>expect(label,async()=>value,ok,0);
  const step=async(name,fn)=>{try{await fn();}catch(error){failures.push(name+" threw: "+(error?.message||error));}};
  const cap=()=>wc.executeJavaScript("window.__cap.state()");
  const shares=()=>live.controls.filter(c=>c.kind==="share").map(c=>c.source+" "+c.state);
  const stubs=async()=>{await h.stubMicrophone();await wc.executeJavaScript("("+mediaStubs.toString()+")()");};
  const pressVoice=()=>wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");
  const running=async()=>(await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls, .jv-vbar')"))&&live.running;
  const startCall=async()=>{
    const starts=live.starts;
    await pressVoice();
    await until(async()=>live.starts===starts+1&&await running(),"the Live call");
    await sleep(400);
  };
  const shareCamera=async()=>{
    const before=(await cap()).captures.length;
    await until(()=>p("click","Live camera"),"Live camera");
    await until(async()=>{const s=await cap();return s.captures.length===before+1&&s.sending===before&&s.preview===before;},"the camera in the preview and in the call");
  };
  const shareScreen=async()=>{
    const before=(await cap()).captures.length;
    await until(()=>p("click","Share window or screen"),"Share window or screen");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.visual-feed select, .visual-feed [role=combobox], .visual-feed button[aria-haspopup]')"),"the source picker");
    await wc.executeJavaScript(`(()=>{const s=document.querySelector('.visual-feed select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set.call(s,"window:1");s.dispatchEvent(new Event("change",{bubbles:true}));return true;})()`);
    await until(()=>p("click","Preview"),"Preview");
    await until(async()=>{const s=await cap();return s.captures.length===before+1&&s.sending===before&&s.preview===before;},"the window in the preview and in the call");
  };
  const rail=async name=>{await press(name,".jv-rail");await sleep(700);};
  // The same capture still sends, nothing was captured again, the call was not ended and no share stop was sent.
  const survives=async(where,index,sent,stops)=>{
    const s=await cap();
    await is(where+": the same capture keeps sending, nothing new was captured, no share stop and no End",{s,shares:shares().length,stops:live.stops},
      v=>v.s.sending===index&&v.s.captures.length===index+1&&v.s.captures[index].endsWith(":live")&&v.shares===sent&&v.stops===stops);
    return s;
  };
  const endFromBar=async()=>{await press("End voice",".jv-vbar");await sleep(500);};

  await h.openChat("interactive");
  await stubs();
  await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-dock [data-slot=voice]')"),"the Voice button");

  for(const [kind,share] of [["camera",shareCamera],["screen",shareScreen]]){
    await step(kind+" sharing and the call survive moving around Jarvis",async()=>{
      const index=(await cap()).captures.length,stops=live.stops;
      await startCall();
      await share();
      const sent=shares().length;
      await wc.executeJavaScript("window.dispatchEvent(new Event('blur'));window.dispatchEvent(new Event('focus'));true");
      await sleep(500);
      await survives(kind+" after blur and focus on Chat",index,sent,stops);
      for(const page of ["Notes","Home","Usage"]){
        await rail(page);
        const s=await survives(kind+" on "+page,index,sent,stops);
        await is(kind+" on "+page+": the call bar offers Stop sharing and End",s,v=>v.bar&&v.buttons.includes("Stop sharing "+kind)&&v.buttons.includes("End voice"));
      }
      await rail("Chat");
      const back=await survives(kind+" back on Chat",index,sent,stops);
      await is(kind+": the preview on Chat shows that same capture again",back,v=>v.preview===index);
      await press("Return to widget");await sleep(1200);
      await survives(kind+" in the widget",index,sent,stops);
      if(await p("click","Notes",".jv-wg__head")){await sleep(900);await survives(kind+" on the widget's Notes",index,sent,stops);}
      if(await p("click","Return to orb or mini bar")){
        await sleep(1200);
        const s=await survives(kind+" folded to the edge",index,sent,stops);
        await is(kind+" folded: the bar offers Stop sharing and End",s,v=>v.bar&&v.buttons.includes("Stop sharing "+kind)&&v.buttons.includes("End voice"));
      }else failures.push(kind+": the widget panel could not be folded");
      await h.openChat("interactive");await sleep(800);
      const again=await survives(kind+" in the full app again",index,sent,stops);
      await is(kind+": the preview is back with that capture",again,v=>v.preview===index);
      // Stop from another page: the capture ends and the call goes on; sharing again is Dan's own press.
      await rail("Notes");
      await press("Stop sharing "+kind,".jv-vbar");
      await sleep(500);
      await is(kind+": Stop sharing on the bar ends the capture and tells the host once, and the call goes on",{s:await cap(),shares:shares().slice(sent),stops:live.stops},
        v=>v.s.captures[index].endsWith(":ended")&&v.s.sending===null&&v.shares.length===1&&v.shares[0]===kind+" stopped"&&v.stops===stops&&v.s.bar&&!v.s.buttons.includes("Stop sharing "+kind));
      await rail("Chat");
      await is(kind+": nothing is captured again on its own",await cap(),v=>v.captures.length===index+1&&v.preview===null);
      await share();
      await rail("Notes");
      await endFromBar();
      await is(kind+": End from another page ends the capture and the call once",{s:await cap(),stops:live.stops},v=>v.s.captures.every(c=>c.endsWith(":ended"))&&v.stops===stops+1&&!v.s.bar);
      await rail("Chat");
      await is(kind+": after End nothing is shared or captured again",await cap(),v=>v.preview===null&&v.captures.length===index+2);
    });
  }

  await step("a source picked in the composer before the call, then another page",async()=>{
    const index=(await cap()).captures.length,stops=live.stops;
    await press("Add to conversation",".jv-dock");
    await until(()=>p("click","Live camera"),"Live camera in the composer menu");
    await until(async()=>(await cap()).preview===index,"the composer's preview");
    await startCall();
    await expect("the call takes the composer's pick",async()=>cap(),v=>v.sending===index,8000);
    const sent=shares().length;
    await rail("Notes");
    const away=await survives("composer pick on Notes",index,sent,stops);
    await is("composer pick on Notes: the call bar offers Stop sharing and End",away,v=>v.bar&&v.buttons.includes("Stop sharing camera")&&v.buttons.includes("End voice"));
    await rail("Chat");
    const back=await survives("composer pick back on Chat",index,sent,stops);
    await is("composer pick: the voice screen's preview shows that same capture",back,v=>v.preview===index);
    await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");
    await sleep(500);
    await is("composer pick: End ends the capture",await cap(),v=>v.captures.every(c=>c.endsWith(":ended"))&&v.preview===null);
  });

  await step("main's media stop (sign-out, lock, suspend, close) while on another page",async()=>{
    const index=(await cap()).captures.length;
    await startCall();await shareCamera();
    await rail("Notes");
    wc.send("owner:media-stop");live.running=false;
    await sleep(800);
    await is("the capture ends and the call is over",await cap(),v=>v.captures[index].endsWith(":ended")&&v.sending===null&&!v.bar);
    await rail("Chat");
    await sleep(500);
    await is("nothing is captured or shown again on return",await cap(),v=>v.captures.length===index+1&&v.preview===null);
  });

  await step("a capture that ends by itself while on another page",async()=>{
    const index=(await cap()).captures.length,stops=live.stops;
    await startCall();await shareCamera();
    const sent=shares().length;
    await rail("Notes");
    await wc.executeJavaScript("window.__cap.end("+index+")");
    await sleep(700);
    await is("the host is told once and the call goes on without a share",{s:await cap(),shares:shares().slice(sent),stops:live.stops},
      v=>v.s.sending===null&&v.shares.length===1&&v.shares[0]==="camera stopped"&&v.stops===stops&&v.s.bar&&!v.s.buttons.includes("Stop sharing camera"));
    await rail("Chat");
    await is("nothing is captured again",await cap(),v=>v.captures.length===index+1&&v.preview===null);
    await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");
    await sleep(500);
  });

  await step("HTTP 503 on the voice read and the pages, then recovery on a manual press",async()=>{
    await h.reload();
    if(!await wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"))await h.openChat("interactive");
    await stubs();
    await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-dock [data-slot=voice]')"),"the Voice button");
    const starts=live.starts;
    server.down=true;
    for(let attempt=1;attempt<=3;attempt++){
      await pressVoice();
      await expect("press "+attempt+" while Jarvis answers 503 says nothing started",async()=>p("alert"),a=>a.some(t=>/Could not check which Voice model this device uses\. Nothing started\./.test(t)),8000);
      await rail("Notes");await rail("Chat");
    }
    await is("no Live start, no Realtime start and no microphone while the read fails",{starts:live.starts-starts,realtime:calls.start,mic:await p("mic")},v=>v.starts===0&&v.realtime===0&&v.mic===0);
    server.down=false;
    await startCall();
    await is("the next press after recovery starts the Live call, with no reload",{starts:live.starts-starts,realtime:calls.start},v=>v.starts===1&&v.realtime===0);
    await shareCamera();
    server.down=true;
    await rail("Notes");await rail("Home");
    await is("a 503 while a call runs does not end the call or its share",await cap(),v=>v.bar&&v.captures.at(-1).endsWith(":live")&&v.sending===v.captures.length-1);
    server.down=false;
    await endFromBar();
    await rail("Chat");
  });

  for(const mode of ["refused","error"]){
    await step("a "+mode+" Live start recovers on the next press",async()=>{
      const starts=live.starts,mics=await p("mic");
      live.next=mode;
      await pressVoice();
      await expect(mode+": the page says the call did not start",async()=>p("alert"),a=>a.length>0,8000);
      await sleep(500);
      await is(mode+": one start, no call and no share left behind",{starts:live.starts-starts,s:await cap()},v=>v.starts===1&&!v.s.bar&&v.s.captures.every(c=>c.endsWith(":ended")));
      await startCall();
      await is(mode+": the next press starts the call with a fresh microphone",{starts:live.starts-starts,mic:await p("mic")-mics},v=>v.starts===2&&v.mic===2);
      await shareCamera();
      await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");
      await sleep(500);
      await is(mode+": End ends the share",await cap(),v=>v.captures.every(c=>c.endsWith(":ended")));
    });
  }
});
