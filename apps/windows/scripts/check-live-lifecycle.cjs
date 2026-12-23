// Offline, rendered: the lifetime of a Live call and of what it shares while Dan moves around Jarvis, and recovery after a start that failed (#2634). The real Electron window (hidden
// from creation), the real page, the real Live host preload, the real controller and the real Live peer around a SYNTHETIC main process, server, peer connection, camera and screen:
// no host, no relay, no account, no device, no network, no paid call. The camera and the screen are canvas streams; the microphone is an oscillator that is never played. It proves:
//  - camera and screen sharing and the call survive other pages, the widget, its folded states, blur and focus, with no new capture and no share stop, and the preview's Stop sharing
//    and the bar's End stay reachable away from the voice screen; so does a source picked in the composer before the call;
//  - End, main's media stop (sign-out, lock, suspend, close), a capture that ends by itself and the preview's Stop sharing each end the capture, and nothing is captured again on its own;
//    a media stop also voids a press still reading the Voice model, and a later press starts one call;
//  - a voice read or a start that fails (HTTP 503, a refused or failed Live entry) says so, starts nothing and works on the next press without reloading the app.
// Not covered: a real host, provider, camera or screen, a real lock or sleep, a packaged app. Build first (vite build) and run: npx electron scripts/check-live-lifecycle.cjs
const {ipcMain}=require("electron");
const {run}=require("./chat-harness.cjs");

const REV="1".repeat(64);
const voiceProfile=()=>({scope:"windows",revision:REV,voice:"marin",turnDetectionEagerness:"medium",startupGreetingEnabled:true,noiseReduction:"near_field",interruptResponse:true,speed:1,englishStyle:"natural",
  options:{voices:["marin"],turnDetectionEagerness:["medium"],noiseReduction:["near_field"],speed:{min:0.25,max:1.5,step:0.05},interruptResponse:true,englishStyle:["natural"],voiceModels:[{id:"realtime",available:true},{id:"live",available:true}]},
  appliesTo:"next_session",voiceModel:"live"});
const server={down:false,slow:0,reads:0};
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
  navigator.mediaDevices.getDisplayMedia=async()=>{
    const stream=picture("screen");
    stream.getVideoTracks()[0].getSettings=()=>({displaySurface:"monitor",deviceId:"screen:1:0"});
    return stream;
  };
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
      // The hidden test window does not advance animations: finish them, or an opened widget is measured at its first frame.
      for(const animation of document.getAnimations())try{animation.finish();}catch{/* An endless one. */}
      const preview=document.querySelector('video[aria-label="Sharing preview"]'),shown=preview?.srcObject?.getVideoTracks()[0];
      // A control counts only where Dan could press it: inside the window and not covered.
      const reach=selector=>[...document.querySelectorAll(selector)].some(e=>{
        const box=e.getBoundingClientRect(),hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);
        return box.width>0&&box.left>=0&&box.top>=0&&box.right<=innerWidth&&box.bottom<=innerHeight&&e.contains(hit);
      });
      return {captures:captures.map(c=>c.kind+(c.track.readyState==="live"?":live":":ended")),sending:sender?.track?captures.findIndex(c=>c.track===sender.track):null,
        preview:shown?captures.findIndex(c=>c.track===shown):null,stop:reach(".share-preview__stop"),bar:!!document.querySelector(".desktop-call"),
        // `bar` is the call shown outside Chat: Chat's composer in the full app, the call bar in the widget. End is that one's, the voice view's or Chat's composer's.
        end:reach('button[aria-label^="End voice"]')};
    },
    // The capture ends on its own: the window closed, the camera was unplugged, the system's own Stop.
    end(index){const track=captures[index].track;track.stop();track.dispatchEvent(new Event("ended"));return true;},
  };
  return true;
}

run({name:"live-lifecycle",native:true,live:true,timeout:400000,workspace:(op,input)=>{
  if(op==="voiceSettings"){
    server.reads++;
    const answer=()=>{if(server.down)throw Error("Jarvis returned HTTP 503.");return input?.version===3?voiceProfile():{refused:{status:404}};};
    return server.slow?new Promise(resolve=>setTimeout(resolve,server.slow)).then(answer):answer();
  }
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
  "owner:display-list":()=>[{kind:"screen",id:"screen:1:0",name:"Entire screen"}],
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
  // Pages stay mounted behind the one shown, so only the composer Dan can see is pressed.
  const press1=selector=>wc.executeJavaScript(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.offsetParent&&!e.disabled);e?.click();return !!e;})()`);
  const pick=async label=>{
    await until(()=>press1(".jv-dock .jv-dock__plus"),"the composer's +");
    await until(()=>wc.executeJavaScript(`(()=>{const b=[...document.querySelectorAll('.jv-dock__menu [role=menuitem]')].find(b=>b.textContent.trim()===${JSON.stringify(label)});b?.click();return !!b;})()`),label+" in the + menu");
  };
  const stopSharing=()=>until(()=>press1(".share-preview__stop"),"the preview's Stop sharing");
  const share=(label,what)=>async()=>{
    const before=(await cap()).captures.length;
    await pick(label);
    await until(async()=>{const s=await cap();return s.captures.length===before+1&&s.sending===before&&s.preview===before;},what+" in the preview and in the call");
  };
  const shareCamera=share("Live camera","the camera"),shareScreen=share("Share entire screen","the screen");
  const rail=async name=>{await press(name,".jv-rail");await sleep(700);};
  // The same capture still sends, nothing was captured again, the call was not ended and no share stop was sent.
  const survives=async(where,index,sent,stops)=>{
    const s=await cap();
    await is(where+": the same capture keeps sending, nothing new was captured, no share stop and no End",{s,shares:shares().length,stops:live.stops},
      v=>v.s.sending===index&&v.s.captures.length===index+1&&v.s.captures[index].endsWith(":live")&&v.shares===sent&&v.stops===stops);
    return s;
  };
  const endAway=async()=>{await press("End voice and return to typing",".desktop-call .jv-ic-voice-controls");await sleep(500);};
  // The widget at the size and placement main gives its window on a 1920×1040 work area, docked right.
  const frame=require("electron").BrowserWindow.fromWebContents(wc);
  const widgetWindow=async()=>{
    const {nativeEnvelope}=await import("../shared/geometry.mjs"),workArea={x:0,y:0,width:1920,height:1040};
    const layout=nativeEnvelope(workArea,"right",0.5);
    frame.setContentSize(layout.bounds.width,layout.bounds.height);
    wc.send("widget:placement-changed",{...layout,dragging:false,resizing:false,workArea});
    await sleep(800);
  };
  const foldTo=async choice=>{
    await until(()=>p("click","More options"),"the widget's More");
    await until(()=>wc.executeJavaScript(`(()=>{const e=[...document.querySelectorAll('.jv-wmenu [role^=menuitem]')].find(e=>e.textContent.trim()===${JSON.stringify(choice)});e?.click();return !!e;})()`),choice+" in More");
    await sleep(1200);
  };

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
      // The same capture in the preview, with its Stop and the call's End both within reach.
      const reachable=(where,s)=>is(where+": the preview shows that capture, and Stop sharing and End are within reach",s,v=>v.preview===index&&v.stop&&v.end);
      for(const page of ["Notes","Home","Usage"]){
        await rail(page);
        await reachable(kind+" on "+page,await survives(kind+" on "+page,index,sent,stops));
      }
      await rail("Chat");
      await reachable(kind+" back on Chat",await survives(kind+" back on Chat",index,sent,stops));
      await press("Return to widget");await sleep(600);await widgetWindow();
      await reachable(kind+" in the widget",await survives(kind+" in the widget",index,sent,stops));
      if(await p("click","Notes",".jv-wg__head")){await sleep(900);await reachable(kind+" on the widget's Notes",await survives(kind+" on the widget's Notes",index,sent,stops));}
      else failures.push(kind+": the widget's Notes tab could not be opened");
      if(await p("click","Return to orb or mini bar")){
        await sleep(1200);
        // Orb only draws no bar: the preview keeps Stop sharing, and one press on the orb brings End back.
        const folded=await survives(kind+" folded to the orb",index,sent,stops);
        await is(kind+" folded to the orb: the preview shows that capture, with Stop sharing within reach",folded,v=>v.preview===index&&v.stop);
        await wc.executeJavaScript("document.querySelector('.orb-button').click()");await sleep(900);
        await reachable(kind+" opened from the orb",await survives(kind+" opened from the orb",index,sent,stops));
        await foldTo("Mini bar");
        await reachable(kind+" folded to the mini bar",await survives(kind+" folded to the mini bar",index,sent,stops));
        await foldTo("Orb only");
      }else failures.push(kind+": the widget panel could not be folded");
      frame.setContentSize(1360,940);
      await h.openChat("interactive");await sleep(800);
      await reachable(kind+" in the full app again",await survives(kind+" in the full app again",index,sent,stops));
      // Stop from another page: the capture ends and the call goes on; sharing again is Dan's own press.
      await rail("Notes");
      await stopSharing();
      await sleep(500);
      await is(kind+": Stop sharing on another page ends the capture and tells the host once, and the call goes on",{s:await cap(),shares:shares().slice(sent),stops:live.stops},
        v=>v.s.captures[index].endsWith(":ended")&&v.s.sending===null&&v.s.preview===null&&v.shares.length===1&&v.shares[0]===kind+" stopped"&&v.stops===stops&&v.s.bar);
      await rail("Chat");
      await is(kind+": nothing is captured again on its own",await cap(),v=>v.captures.length===index+1&&v.preview===null);
      await share();
      await rail("Notes");
      await endAway();
      await is(kind+": End from another page ends the capture chosen during the call, and the call once",{s:await cap(),stops:live.stops},v=>v.s.captures.every(c=>c.endsWith(":ended"))&&v.s.preview===null&&v.stops===stops+1&&!v.s.bar);
      await rail("Chat");
      await is(kind+": after End nothing is shared or captured again",await cap(),v=>v.preview===null&&v.captures.length===index+2);
    });
  }

  // A source picked in the composer before the call: the call takes it, and ending that call ends it.
  const pickFirst=async()=>{
    const index=(await cap()).captures.length;
    await pick("Live camera");
    await until(async()=>(await cap()).preview===index,"the composer's preview");
    return index;
  };
  const endsPick=async(label,end)=>{
    const stops=live.stops,index=(await cap()).captures.length-1;
    await end();
    await is(label+": End ends the call and the picked capture",{s:await cap(),stops:live.stops},
      v=>v.stops===stops+1&&v.s.captures.every(c=>c.endsWith(":ended"))&&v.s.captures.length===index+1&&v.s.sending===null&&v.s.preview===null&&!v.s.bar);
  };
  const endFromComposer=async()=>{await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");await sleep(500);};

  await step("a source picked in the composer before the call, then another page",async()=>{
    const stops=live.stops,index=await pickFirst();
    await startCall();
    await expect("the call takes the composer's pick",async()=>cap(),v=>v.sending===index,8000);
    const sent=shares().length;
    await rail("Notes");
    const away=await survives("composer pick on Notes",index,sent,stops);
    await is("composer pick on Notes: Stop sharing and End are within reach",away,v=>v.preview===index&&v.stop&&v.end);
    await rail("Chat");
    await survives("composer pick back on Chat",index,sent,stops);
    await endsPick("composer pick",endFromComposer);
  });

  // A slow read of the device's Voice model is the time between the press and the call: nothing runs yet, and Dan may already be elsewhere.
  const pressVisibleVoice=()=>press1(".jv-dock [data-slot=voice]");
  for(const from of ["Chat","Home"]){
    await step("leaving "+from+" while the press is still reading the Voice model keeps the picked camera",async()=>{
      await rail(from);
      const stops=live.stops,starts=live.starts,index=await pickFirst();
      server.slow=1800;
      await pressVisibleVoice();
      // Home's Voice button goes to Chat by itself; from Chat, Dan goes to Notes before the read answers.
      if(from==="Chat")await rail("Notes");
      await until(async()=>live.starts===starts+1&&await running(),"the Live call");
      server.slow=0;
      await sleep(600);
      await expect("from "+from+": the call takes the picked camera",async()=>cap(),v=>v.sending===index&&v.captures.length===index+1&&v.captures[index].endsWith(":live"),4000);
      await is("from "+from+": no End was sent",{stops:live.stops},v=>v.stops===stops);
      await rail("Notes");
      await endsPick("from "+from+", ended on another page",endAway);
      await rail("Chat");
    });
  }

  const working=()=>wc.executeJavaScript("!!document.querySelector('.jv-dock[aria-busy=true]') && !document.body.innerText.includes('Starting Voice')");
  await step("a press that fails after Dan left says so, and startup is quiet",async()=>{
    await rail("Chat");
    const starts=live.starts,index=await pickFirst();
    server.slow=1500;server.down=true;
    const unchecked=alerts=>alerts.some(t=>/Could not check .*Voice model/.test(t));
    await pressVoice();
    await expect("the press is busy without a startup notice",working,v=>v===true,1200);
    await rail("Notes");
    await sleep(1800);
    await is("no call started, and the picked camera is still shown with Stop sharing",{s:await cap(),starts:live.starts-starts},v=>v.s.preview===index&&v.s.stop&&v.starts===0&&!v.s.bar&&v.s.sending===null);
    await rail("Chat");
    await is("back on Chat the reason is shown and nothing is captured again",{alerts:await p("alert"),s:await cap(),working:await working()},v=>unchecked(v.alerts)&&v.s.captures.length===index+1&&!v.working);
    // The same failure again must still look like a press: the old message goes, the busy state changes, the message returns.
    await pressVoice();
    await sleep(300);
    await is("a new press clears the old notification without startup text",{alerts:await p("alert"),working:await working()},v=>v.working&&!unchecked(v.alerts));
    await expect("then says again that nothing started",async()=>p("alert"),unchecked,4000);
    await is("and the progress is gone",await working(),v=>v===false);
    server.slow=0;server.down=false;
    await startCall();
    await is("the next press after recovery starts the call with the picked camera",{starts:live.starts-starts,s:await cap()},v=>v.starts===1&&v.s.sending===index);
    await endsPick("after the recovered call",endFromComposer);
  });

  await step("main's media stop (sign-out, lock, suspend, close) while on another page",async()=>{
    await rail("Chat");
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

  await step("main's media stop while a press is still reading the Voice model",async()=>{
    await rail("Chat");
    // The second round presses again while the stopped press's read is still unanswered.
    for(const again of ["after the old read answered","before the old read answered"]){
      const starts=live.starts,prepared=calls.prepare,mics=await p("mic"),captured=(await cap()).captures.length;
      const made=async()=>({starts:live.starts-starts,prepare:calls.prepare-prepared,mic:await p("mic")-mics,realtime:calls.start,s:await cap(),working:await working()});
      const nothing=v=>v.starts===0&&v.prepare===0&&v.mic===0&&v.realtime===0&&v.s.captures.length===captured&&!v.s.bar&&!v.working;
      server.slow=1500;
      await pressVoice();
      await expect("the press is busy without a startup notice",working,v=>v===true,1200);
      wc.send("owner:media-stop");
      server.slow=0;
      await sleep(again.startsWith("after")?2300:300);
      await is("media stop voids the press: no microphone, no call ("+again+")",await made(),nothing);
      await startCall();
      await sleep(1500);
      await is("a new press "+again+" starts exactly one call",{...await made(),running:await running()},v=>v.starts===1&&v.prepare===1&&v.mic===1&&v.realtime===0&&v.running);
      await endFromComposer();
    }
  });

  await step("a capture that ends by itself while on another page",async()=>{
    await rail("Chat");
    const index=(await cap()).captures.length,stops=live.stops;
    await startCall();await shareCamera();
    const sent=shares().length;
    await rail("Notes");
    await wc.executeJavaScript("window.__cap.end("+index+")");
    await sleep(700);
    await is("the host is told once and the call goes on without a share",{s:await cap(),shares:shares().slice(sent),stops:live.stops},
      v=>v.s.sending===null&&v.s.preview===null&&v.shares.length===1&&v.shares[0]==="camera stopped"&&v.stops===stops&&v.s.bar);
    await rail("Chat");
    await is("the composer says sharing stopped, and nothing is captured again",{alerts:await p("alert"),s:await cap()},v=>v.alerts.some(t=>/Sharing stopped: Camera is no longer available\./.test(t))&&v.s.captures.length===index+1&&v.s.preview===null);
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
      await expect("press "+attempt+" while Jarvis answers 503 says nothing started",async()=>p("alert"),a=>a.some(t=>/Could not check .*Voice model.*Nothing started\./.test(t)),8000);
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
    await endAway();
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
