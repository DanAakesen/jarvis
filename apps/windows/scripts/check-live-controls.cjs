// Offline, rendered: the Live call's controls as Dan sees and uses them. The real Electron window (hidden from creation, never shown or focused),
// the real Windows page (src/chat: Interactive thread, compact browser summary, Manual voice screen and Chat's composer on another page), the real Live host preload
// (window.jarvisLive) and the real Live controller (shared/live-voice.mjs) around a SYNTHETIC main process: the owner:live-* channels answer what this script says,
// no host, no relay, no account, no network and no device. Until the mic-only step there is no RTCPeerConnection (the peer's offer is never asked for). The microphone is an oscillator stream that is
// never played. Keyboard presses go through Chromium's in-process input pipeline of the hidden page with renderer focus emulation (the debugger protocol), never the
// operating system's input or focus. It proves, on the rendered controls: Mute microphone as the only mute of a Live call (there is no speaker control), Stop all work and End beside it, in order, with the running count;
// the work list (stoppable line, two lines that share a name with a disabled and explained Stop, a lookup shown as "Outcome unknown" with no Stop, a long name kept to its
// row), the exact stop each button sends and the one note it leaves (and the device's own report as its own word); the stops disabled and explained while reconnecting;
// the uncertainty notice (an ambiguous reply stays until the verified answer's row of the SAME conversation is in History; another conversation's row and a timeout never
// clear it); keyboard use (Tab order, Enter and Space, focus kept, a visible focus ring, disabled stops skipped, Mute by key); the fixed Voice band and the composer
// holding every control, with nothing clipped, covered or off screen, in the Interactive thread, the compact browser summary, Manual and another page, at two window
// sizes; text contrast of the state words; and that the conversation and an unrelated draft are still there after End; that, with the device's Voice model set to Live, the one Voice button is an explicit press that starts
// nothing by itself and can start another call after End (there is no standalone Live button), and that the same button is the Realtime path once the device is set back to Realtime 2.1.
// Its last two steps run on one more Live call and then on Usage. The call gets a SYNTHETIC peer connection (an offer with a documentation-range candidate, no network) and a synthetic remote track
// that a recorded speaker element "plays" (play and pause are recorded, never run: no audio device is opened and nothing is audible). On that call Mute microphone is the only mute, the muted
// microphone stays disabled, one typed message goes to the same call, and the synthetic playback is neither paused, detached nor restarted. Then the Usage page: Jarvis estimates → the Live voice panel
// is drawn for each shared fixture case (tests/fixtures/live-usage.fixtures.json, served unchanged at its own period; only the page's first, unasserted read at its default period has the period set), and a call with no end seen shows an unknown provider duration and an unknown charge, never 0.
// Last, two more Live calls are ended from the composer with Usage open: Jarvis estimates read again after End and show the provider's later answer, a read still in flight at End never replaces it and the report read before End is not shown on opening again; and with a stale Azure bill (one 429) there is exactly one refresh warning, with Refresh, that End neither repeats nor answers again and that is not told a second time on returning to Azure.
// A call whose Live start result names reserved video (the host's `reserveVideo`, negotiated) shows one "Video · Not shared · Choose camera or screen" row and nothing is captured; a call that reserved nothing shows no video row.
// On that same reserved call "+" offers the Jarvis window, the entire screen and the camera from the start (and only there, and only while nothing is shared), and a choice made there goes through the one Live path: the host is told
// `started` first, the capture (a synthetic canvas stream, never a device) is attached to the offer's video section only after it applied, a refusal releases it with nothing attached, Stop and End release it, a lookup keeps running
// through a share and its Stop with no stop sent for it, End with the monitor choice still open closes it with nothing captured, and a call that reserved nothing offers no camera or screen in "+". Last, a Realtime 2.1 call ended
// from the composer with Usage open reads the report again once, as a Live call does.
// Not covered: a real peer, host or device, audible audio, real Live usage from a host, production ids and the light theme. Build first (vite build) and run with Electron: npx electron scripts/check-live-controls.cjs
const {run}=require("./chat-harness.cjs");
const fixtureCases=require("../tests/fixtures/live-usage.fixtures.json").cases;

const live={starts:0,stops:0,settles:0,running:false,reserved:false,secondDisplay:false,controls:[],staged:[],next:[],texts:[],textResult:{status:"unconfirmed"}};
// The device's Voice model, as the synthetic server answers the version 3 voice read: every Voice press reads it again, so these steps call through the one Voice button.
const voiceModel={value:"live"};
const voiceProfile=()=>({scope:"windows",revision:"1".repeat(64),voice:"marin",turnDetectionEagerness:"medium",startupGreetingEnabled:true,noiseReduction:"near_field",interruptResponse:true,speed:1,englishStyle:"natural",
  options:{voices:["marin","cedar"],turnDetectionEagerness:["auto","medium"],noiseReduction:["near_field","off"],speed:{min:0.25,max:1.5,step:0.05},interruptResponse:true,englishStyle:["natural","british_masculine"],
    voiceModels:[{id:"realtime",available:true},{id:"live",available:true}]},appliesTo:"next_session",voiceModel:voiceModel.value});
// The report `usage` answers, by fixture case name; null until the Usage step, so nothing earlier reads it. `hold` keeps the next read unanswered until `held` is run.
const usageState={name:null,reads:[],hold:false,held:[]};
// A 429 leaves the last bill visible. A successful manual refresh starts a new episode.
const azureState={status:"unavailable",reads:[]};
const azureBill=(input,stale)=>({period:input.period,groupBy:input.groupBy,timeZone:"Europe/Copenhagen",today:"2026-07-14",
  bill:{status:"ok",fetchedAt:"2026-07-14T10:00:00.000Z",stale,refreshError:stale?"Azure returned 429":null,currency:"DKK",from:"2026-07-01",to:"2026-07-14",total:100,billedThrough:"2026-07-13",
    series:["Compute"],groups:[{name:"Compute",cost:100}],groupCount:1,daily:[{date:"2026-07-13",complete:true,total:100,costs:[100]}],previousAvailable:false,partial:false,delayed:false}});
const longName="reconcile_calendar_travel_and_mail_commitments_this_week";
const dockControls=".jv-dock .jv-ic-voice-controls";
const unsure="Message saved. We could not confirm its reply, and one may exist. Check this conversation.";
const unanswered="Message saved. No reply received.";

// Runs inside the page: reads what the owner sees and measures where it is drawn. It presses nothing.
function pageProbe(){
  const box=b=>({l:Math.round(b.left),t:Math.round(b.top),r:Math.round(b.right),b:Math.round(b.bottom),w:Math.round(b.width),h:Math.round(b.height)});
  const name=e=>e.getAttribute("aria-label")||e.textContent.trim();
  const tag=e=>e.tagName.toLowerCase()+(typeof e.className==="string"&&e.className?"."+e.className.split(" ")[0]:"");
  const all=sel=>[...document.querySelectorAll(sel)];
  const one=sel=>document.querySelector(sel);
  const shown=e=>{const b=e.getBoundingClientRect();return b.width>0&&b.height>0&&!e.closest(".jv-sr");};
  const color=value=>{
    let m=/^rgba?\(([^)]+)\)$/.exec(value);
    if(m){const n=m[1].split(/[\s,/]+/).filter(Boolean).map(Number);return {r:n[0],g:n[1],b:n[2],a:n.length>3?n[3]:1};}
    m=/^color\(srgb ([^)]+)\)$/.exec(value);
    if(m){const n=m[1].split(/[\s/]+/).filter(Boolean).map(Number);return {r:n[0]*255,g:n[1]*255,b:n[2]*255,a:n.length>3?n[3]:1};}
    return null;
  };
  const over=(top,under)=>({r:top.r*top.a+under.r*(1-top.a),g:top.g*top.a+under.g*(1-top.a),b:top.b*top.a+under.b*(1-top.a),a:1});
  const lum=c=>{const f=v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);};return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);};
  window.__lv={
    viewport:()=>({w:innerWidth,h:innerHeight}),
    box:sel=>{const e=one(sel);return e?box(e.getBoundingClientRect()):null;},
    buttons:scope=>all(scope+" button").filter(shown).map(b=>({label:name(b),disabled:b.disabled,pressed:b.getAttribute("aria-pressed")})),
    work:()=>all(".jv-livework__row").map(r=>{
      const stop=r.querySelector(".jv-livework__stop");
      return {phase:r.dataset.phase,tool:r.querySelector(".jv-livework__tool")?.textContent??"",kind:r.querySelector(".jv-livework__kind")?.textContent??"",
        states:[...r.querySelectorAll(".jv-livework__state")].map(s=>s.textContent),unknownTitle:r.querySelector(".jv-livework__state.is-unknown")?.title??null,
        stop:stop?{label:stop.getAttribute("aria-label"),disabled:stop.disabled}:null};
    }),
    words:()=>({note:one(".jv-livework__note")?.textContent??"",caption:one(".jv-ic-voice__caption")?.textContent??"",state:one(".jv-ic-voice__state")?.textContent??"",
      awayState:one(".desktop-call .jv-ic-voice__state")?.textContent??"",awayCaption:one(".desktop-call .jv-ic-voice__caption")?.textContent??""}),
    notices:()=>all(".jv-unanswered").map(e=>({id:e.dataset.unanswered,owner:e.closest("[data-message]")?.dataset.message??(e.closest(".jv-ic-compact")?"compact":null),text:e.textContent.trim(),
      role:e.getAttribute("role"),hidden:!!e.closest("[aria-hidden=true]")||getComputedStyle(e).display==="none"||e.getClientRects().length===0})),
    active:()=>{
      const a=document.activeElement;
      if(!a||a===document.body)return null;
      const s=getComputedStyle(a);
      return {label:name(a),tag:a.tagName,focusVisible:a.matches(":focus-visible"),outline:s.outlineStyle,outlineWidth:parseFloat(s.outlineWidth)};
    },
    focus:sel=>{const e=one(sel);if(!e||e.disabled)return false;e.focus();return document.activeElement===e;},
    scrollBottom:()=>{const e=one(".jv-chatscroll");if(e)e.scrollTop=e.scrollHeight;return !!e;},
    scroll:sel=>{const e=one(sel);return e?{sh:e.scrollHeight,ch:e.clientHeight}:null;},
    fit:(sel,skip)=>{
      const root=one(sel);
      if(!root)return null;
      const r=root.getBoundingClientRect(),out=[];
      for(const e of root.querySelectorAll("*")){
        if(e.closest(".jv-sr")||(skip&&e.closest(skip))||(e instanceof SVGElement&&e.tagName!=="svg")||e.parentElement instanceof SVGElement)continue;
        const b=e.getBoundingClientRect();
        if(!b.width&&!b.height)continue;
        if(b.left<r.left-1||b.right>r.right+1||b.top<r.top-1||b.bottom>r.bottom+1)out.push({el:tag(e),text:name(e).slice(0,40),box:box(b)});
      }
      return {root:box(r),sw:root.scrollWidth,cw:root.clientWidth,sh:root.scrollHeight,ch:root.clientHeight,n:out.length,outside:out.slice(0,6)};
    },
    inView:(sel,rootSel)=>{
      const r=one(rootSel)?.getBoundingClientRect();
      if(!r)return null;
      return all(sel).filter(shown).map(e=>{const b=e.getBoundingClientRect();return {el:tag(e),text:name(e).slice(0,48),in:b.top>=r.top-1&&b.bottom<=r.bottom+1&&b.left>=r.left-1&&b.right<=r.right+1,top:Math.round(b.top-r.top),bottom:Math.round(b.bottom-r.top)};});
    },
    hit:sel=>all(sel).filter(shown).map(e=>{
      const b=e.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;
      if(x<0||y<0||x>innerWidth||y>innerHeight)return {label:name(e).slice(0,48),ok:false,why:"off screen"};
      const top=document.elementFromPoint(x,y);
      return {label:name(e).slice(0,48),ok:top===e||e.contains(top),why:top===e||e.contains(top)?"":tag(top)};
    }),
    sizes:sel=>{
      const items=all(sel).filter(shown).map(e=>{const b=e.getBoundingClientRect();return {label:name(e).slice(0,40),w:Math.round(b.width),h:Math.round(b.height)};});
      return {n:items.length,minW:Math.min(...items.map(i=>i.w)),minH:Math.min(...items.map(i=>i.h)),items};
    },
    trunc:sel=>{const e=one(sel);return e?{sw:e.scrollWidth,cw:e.clientWidth,w:Math.round(e.getBoundingClientRect().width),title:e.title,text:e.textContent}:null;},
    reveal:sel=>{const e=one(sel);if(!e)return false;e.scrollIntoView({block:"center"});return true;},
    // What the Usage page's Live voice panel says and where it is drawn.
    live:()=>{
      const e=one('section[aria-label="Live voice"].is-live');
      if(!e)return null;
      const flat=t=>(t??"").replace(/\s+/g," ").trim();
      return {head:flat(e.querySelector(".jv-panel__head")?.textContent),text:flat(e.textContent),note:flat(e.querySelector(".jv-usage-note")?.textContent),foot:flat(e.querySelector(".jv-panel__foot")?.textContent),
        kpis:all('section[aria-label="Live voice"].is-live .jv-kpi').map(k=>({label:flat(k.querySelector(".jv-kpi__label")?.textContent),value:flat(k.querySelector(".jv-kpi__value")?.textContent),foot:flat(k.querySelector(".jv-kpi__foot")?.textContent)})),
        rows:[...e.querySelectorAll("tbody tr")].map(r=>[...r.children].map(c=>flat(c.textContent))),box:box(e.getBoundingClientRect())};
    },
    // The nonblocking notices of the window. `keep` marks the ones shown now, so a notice that is announced again is told apart from the one seen before.
    toasts:keep=>all(".jv-feedback-stack .jv-toast").map(e=>{
      const kept=e.dataset.kept==="1";
      if(keep)e.dataset.kept="1";
      return {text:(e.querySelector("[role=alert],[role=status]")?.textContent??"").replace(/\s+/g," ").trim(),actions:[...e.querySelectorAll("button")].map(b=>b.textContent.trim()).filter(Boolean),kept};
    }),
    chip:()=>{const e=one(".jv-fresh");return e?e.textContent.replace(/\s+/g," ").trim():null;},
    contrast:sel=>{
      const e=one(sel);
      if(!e)return null;
      const layers=[];
      let opaque=false;
      for(let n=e;n;n=n.parentElement){
        const c=color(getComputedStyle(n).backgroundColor);
        if(!c)return {ratio:null,why:"background "+getComputedStyle(n).backgroundColor};
        if(c.a>0){layers.push(c);if(c.a>=1){opaque=true;break;}}
      }
      if(!opaque){
        // The page is painted by a backdrop layer, so the text sits on the page token.
        const probe=document.createElement("div");
        probe.style.background="var(--page)";
        (e.closest(".jv")??document.body).appendChild(probe);
        const page=color(getComputedStyle(probe).backgroundColor);
        probe.remove();
        if(!page||page.a<1)return {ratio:null,why:"no opaque background behind the text"};
        layers.push(page);
      }
      let bg=layers.pop();
      for(const layer of layers.reverse())bg=over(layer,bg);
      const fg0=color(getComputedStyle(e).color);
      if(!fg0)return {ratio:null,why:"colour "+getComputedStyle(e).color};
      const a=lum(over(fg0,bg)),b=lum(bg);
      return {ratio:Math.round((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)*100)/100};
    },
  };
  return true;
}

// Runs inside the page, only for the mic-only and reserved-video steps: a synthetic peer connection and a recorded speaker, so a Live call gets its offer and a remote track with no network, no audio device
// and no real playback. play and pause are recorded for the element that holds a stream and never run; the original methods are put back by `restore`.
function mediaStubs(){
  const log=[],streams=[],attached=new WeakMap(),playing=new WeakMap(),elements=[],senders=[];
  const original={connection:window.RTCPeerConnection,getUserMedia:navigator.mediaDevices.getUserMedia,play:HTMLMediaElement.prototype.play,pause:HTMLMediaElement.prototype.pause,
    srcObject:Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,"srcObject")};
  const microphone=original.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=async(...args)=>{const stream=await microphone(...args);streams.push(stream);return stream;};
  class SyntheticConnection{
    constructor(){this.iceGatheringState="complete";this.localDescription=null;this.remoteDescription=null;this.ontrack=null;window.__pc=this;}
    // The sender records the one track it carries, so a check can see that nothing is sent until the host accepted a choice and that a stop lets go of it.
    addTransceiver(source){
      const sender={track:null,async replaceTrack(track){sender.track=track;}};
      senders.push({pc:this,kind:typeof source==="string"?source:source?.kind??"audio",sender});
      return {sender};
    }
    createDataChannel(label){return {label,close(){}};}
    async createOffer(){return {type:"offer",sdp:"v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=candidate:1 1 udp 2113937151 192.0.2.1 9 typ host\r\n"};}
    async setLocalDescription(description){this.localDescription=description;}
    async setRemoteDescription(description){this.remoteDescription=description;}
    addEventListener(){}
    removeEventListener(){}
    close(){}
  }
  window.RTCPeerConnection=SyntheticConnection;
  Object.defineProperty(HTMLMediaElement.prototype,"srcObject",{configurable:true,
    get(){return attached.get(this)??null;},
    set(value){
      const before=attached.get(this)??null;
      attached.set(this,value??null);
      if(value&&!elements.includes(this))elements.push(this);
      if(value)log.push("attach");else if(before)log.push("detach");
    }});
  HTMLMediaElement.prototype.play=function(){if(attached.get(this)){playing.set(this,true);log.push("play");}return Promise.resolve();};
  HTMLMediaElement.prototype.pause=function(){if(attached.get(this)){playing.set(this,false);log.push("pause");}};
  window.__media={
    // A synthetic remote track from an oscillator that is never connected to an output device, handed to the call's peer the way the browser hands it Jarvis's audio.
    async remote(){
      const context=new AudioContext(),tone=context.createOscillator(),out=context.createMediaStreamDestination();
      tone.connect(out);tone.start();void context.resume().catch(()=>false);
      const stream=out.stream,track=stream.getAudioTracks()[0];
      window.__remote={context,tone,stream,track};
      window.__pc.ontrack({track,streams:[stream]});
      return !!track;
    },
    // What the latest call's video sections carry: null for no track, else the track's state.
    video:()=>senders.filter(s=>s.pc===window.__pc&&s.kind==="video").map(s=>s.sender.track?s.sender.track.readyState:null),
    state(){
      const call=streams.at(-1),remote=window.__remote,speaker=remote&&elements.find(e=>attached.get(e)===remote.stream);
      return {calls:streams.length,mic:call?call.getAudioTracks().map(t=>({enabled:t.enabled,live:t.readyState==="live"})):[],
        remote:remote?{enabled:remote.track.enabled,live:remote.track.readyState==="live"}:null,speaker:speaker?{playing:!!playing.get(speaker)}:null,log:[...log]};
    },
    restore(){
      window.RTCPeerConnection=original.connection;navigator.mediaDevices.getUserMedia=original.getUserMedia;
      HTMLMediaElement.prototype.play=original.play;HTMLMediaElement.prototype.pause=original.pause;Object.defineProperty(HTMLMediaElement.prototype,"srcObject",original.srcObject);
      const remote=window.__remote;
      if(remote){remote.tone.stop();void remote.context.close();}
      return true;
    },
  };
  return true;
}

// Runs inside the page, only for the reserved-video step, after `mediaStubs`: a camera or a screen is a synthetic canvas stream, never a device, a window or the screen, and an audio request still goes to the
// microphone stub. Every request and every track it made is recorded; `restore` stops the tracks and puts the earlier methods back.
function videoStubs(){
  const devices=navigator.mediaDevices,original={getUserMedia:devices.getUserMedia,getDisplayMedia:devices.getDisplayMedia};
  const canvas=document.createElement("canvas");
  canvas.width=320;canvas.height=180;
  const paint=canvas.getContext("2d"),timer=setInterval(()=>{paint.fillStyle="#3b7a57";paint.fillRect(0,0,320,180);},100);
  const asked=[],tracks=[];
  const capture=what=>{asked.push(what);const stream=canvas.captureStream(5);tracks.push(stream.getVideoTracks()[0]);return stream;};
  devices.getUserMedia=async constraints=>constraints?.video?capture("camera"):original.getUserMedia.call(devices,constraints);
  // The page takes a screen only when the track says it is that screen.
  devices.getDisplayMedia=async()=>{const stream=capture("screen");stream.getVideoTracks()[0].getSettings=()=>({displaySurface:"monitor",deviceId:"screen:1:0"});return stream;};
  window.__video={
    asked:()=>[...asked],
    tracks:()=>tracks.map(t=>t.readyState),
    restore(){clearInterval(timer);devices.getUserMedia=original.getUserMedia;devices.getDisplayMedia=original.getDisplayMedia;for(const t of tracks)t.stop();return true;},
  };
  return true;
}

run({name:"live-controls",native:true,live:true,timeout:600000,workspace:(op,input)=>{
  if(op==="voiceSettings")return input?.version===3?voiceProfile():{refused:{status:404}};
  if(op==="noteTree")return {directories:[]};
  if(usageState.name&&op==="usage"){
    usageState.reads.push({name:usageState.name,period:input.period});
    // The answer is fixed when the read is asked, as a server does; a held read delivers it late.
    const answer={...fixtureCases[usageState.name],period:input.period};
    if(usageState.hold&&input.period==="30d"){usageState.hold=false;return new Promise(resolve=>usageState.held.push(()=>resolve(answer)));}
    return answer;
  }
  // The Usage page opens on the Azure bill: it is answered as unavailable unless the call-end steps ask for a stale bill.
  if(usageState.name&&op==="azureBill"){
    azureState.reads.push({period:input.period,groupBy:input.groupBy});
    return azureState.status!=="unavailable"?azureBill(input,azureState.status==="stale"):{period:input.period,groupBy:input.groupBy,timeZone:"Europe/Copenhagen",today:"2026-07-14",bill:{status:"unavailable",reason:"Not used by this check.",checkedAt:"2026-07-14T12:00:00.000Z"}};
  }
  return undefined;
},handlers:()=>({
  "owner:live-start":()=>{live.starts++;live.running=true;return live.reserved?{status:"started",mode:"live",video:true,reserved:["camera","screen"]}:{status:"started",mode:"live"};},
  "owner:live-state":()=>({mode:live.running?"live":"idle"}),
  "owner:live-stop":()=>{live.stops++;live.running=false;return {};},
  "owner:live-control":request=>{live.controls.push(request);return live.next.length?live.next.shift():{status:"nothing_running"};},
  "owner:live-settle":()=>{live.settles++;return {verdicts:[],answers:live.staged.map(a=>({...a}))};},
  "owner:live-text":(id,text)=>{live.texts.push({id,text});return {...live.textResult};},
  "owner:live-forget":()=>({}),
  // The camera and screen choices of the composer: one display to list (a second one where the monitor choice itself is checked), and a choice or a camera permission that is always granted.
  "owner:display-list":()=>[{kind:"screen",id:"screen:1:0",name:"Sample display"},...live.secondDisplay?[{kind:"screen",id:"screen:2:0",name:"Second display"}]:[]],
  "owner:display-select":()=>({}),
  "owner:prepare-camera":()=>({}),
})},async h=>{
  const {p,expect,press,until,sleep,rows,make,wc,failures,calls,voiceEvent}=h;
  const measured={};
  const lv=(fn,...args)=>wc.executeJavaScript("window.__lv."+fn+"("+args.map(a=>JSON.stringify(a??null)).join(",")+")");
  const step=async(name,fn)=>{try{await fn();}catch(error){failures.push(name+" threw: "+(error?.message||error));}};
  const is=(label,value,ok)=>expect(label,async()=>value,ok,0);
  const send=event=>wc.send("owner:live-event",event);
  const work=(phase,fields)=>send({type:"live.work",phase,...fields});
  const last=()=>live.controls.at(-1);
  // The one Voice button: with the device set to Live it starts the Live call, with Realtime 2.1 the Realtime one. There is no other entry.
  const pressVoice=()=>wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");
  const refresh=()=>wc.executeJavaScript("window.dispatchEvent(new Event('focus'))");
  // A device report on the long lookup: it renews the one note (it clears after ten seconds) on whichever surface is showing.
  const renewNote=async()=>{work("effect",{callId:"typed_1002",effect:"device_not_stopped"});await sleep(250);};
  const names=list=>list.map(b=>b.label);
  const wordsOf=async()=>lv("words");
  // As the real main does for a Live start: ask the call's peer for its one offer, then hand it the host's answer.
  const askPeer=request=>new Promise(resolve=>{
    const listener=(_event,result)=>{if(result?.id!==request.id)return;clearTimeout(timer);wc.ipc.removeListener("owner:live-peer-result",listener);resolve(result);};
    const timer=setTimeout(()=>{wc.ipc.removeListener("owner:live-peer-result",listener);resolve(null);},5000);
    wc.ipc.on("owner:live-peer-result",listener);
    wc.send("owner:live-peer",request);
  });

  // A real key through the hidden page's input pipeline, never the operating system's.
  const tab=async shift=>{const modifiers=shift?["shift"]:[];wc.sendInputEvent({type:"keyDown",keyCode:"Tab",modifiers});wc.sendInputEvent({type:"keyUp",keyCode:"Tab",modifiers});await sleep(350);};
  const enter=async()=>{wc.sendInputEvent({type:"keyDown",keyCode:"Enter"});wc.sendInputEvent({type:"char",keyCode:"\r"});wc.sendInputEvent({type:"keyUp",keyCode:"Enter"});await sleep(250);};
  const space=async()=>{wc.sendInputEvent({type:"keyDown",keyCode:"Space"});wc.sendInputEvent({type:"char",keyCode:" "});wc.sendInputEvent({type:"keyUp",keyCode:"Space"});await sleep(250);};

  await step("setup",async()=>{
    await wc.executeJavaScript("("+pageProbe.toString()+")()");
    rows.push(make("dan","What is on my calendar tomorrow?"),make("jarvis","You have two meetings: planning at 10:00 and a review at 14:30."));
    await h.openChat("interactive");
    await h.stubMicrophone();
  });

  await step("before the call",async()=>{
    const before=await wc.executeJavaScript(`({live:typeof window.jarvisLive,win:typeof window.jarvisWindow,extra:document.querySelectorAll('.jv-livework,.jv-ic-voice-controls,.jv-ic-voice,.desktop-call').length,
      voice:!!document.querySelector('.jv-dock [data-slot=voice]'),entry:[...document.querySelectorAll('.jv-dock button')].filter(b=>b.getAttribute('aria-label')==='Start a Live call').map(b=>b.textContent.trim()),
      textarea:Math.round(document.querySelector('.jv-dock textarea').getBoundingClientRect().width),preview:document.body.innerText.includes('Preview')})`);
    measured.before=before;
    await is("the Live host is present and, before a call, the composer offers Voice only (no standalone Live button) and no Live control, work line or voice band is drawn",before,
      s=>s.live==="object"&&s.win==="object"&&s.extra===0&&s.voice&&s.entry.length===0);
    await is("nothing started by itself: no Live start, no Realtime start and no microphone before a press",{live:live.starts,realtime:calls.start,mic:await p("mic")},s=>s.live===0&&s.realtime===0&&!s.mic);
    await is("the page reads as connected (no Preview label) and has a conversation",{preview:before.preview,turns:(await p("turns")).length},s=>!s.preview&&s.turns>=2);
  });

  await step("start the call",async()=>{
    await pressVoice();
    await until(async()=>live.starts===1&&await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice')&&!!document.querySelector('.jv-ic-voice-controls')"),"the live call");
    send({type:"jarvis.voice.input_text.ready",maxChars:4000});
    await sleep(300);
    // The composer offers Voice only while its field is empty, so the unrelated draft is written during the call and must survive it.
    await p("type","Remember to call the dentist");
    await sleep(200);
    const buttons=await lv("buttons",dockControls),order=["Mute microphone","Stop all work","End voice and return to typing"].map(l=>names(buttons).findIndex(n=>n.startsWith(l)));
    measured.dockButtons=buttons;
    await is("Stop all work sits in the composer between Mute microphone and End, in that order, enabled, and the microphone is the only mute (no speaker control)",{order,buttons},
      s=>s.order.every(i=>i>=0)&&s.order.every((v,i,a)=>i===0||v>a[i-1])&&s.buttons.filter(b=>/^Stop/.test(b.label)).every(b=>!b.disabled)&&s.buttons.filter(b=>/^Stop/.test(b.label)).length===1&&!s.buttons.some(b=>/speaker|Hear Jarvis/i.test(b.label))&&s.buttons.some(b=>b.label==="Mute microphone"&&b.pressed==="false"));
    await is("the call starts through the synthetic main once and the draft and conversation are untouched",{starts:live.starts,field:(await p("field"))?.value,turns:(await p("turns")).length},
      s=>s.starts===1&&s.field==="Remember to call the dentist"&&s.turns>=2);
  });

  await step("work list",async()=>{
    work("started",{callId:"call_a",delegationId:"del_1",tool:"search_mail"});
    work("started",{callId:"call_b",delegationId:"del_2",tool:"fetch_calendar"});
    work("started",{callId:"call_c",delegationId:"del_2",tool:"fetch_calendar"});
    work("started",{callId:"typed_1001",tool:"find_answer"});
    work("ended",{callId:"typed_1001",outcome:"unknown"});
    work("started",{callId:"typed_1002",tool:longName});
    const shared="Stop fetch_calendar is unavailable: another item shares its name. Use Stop all work.";
    const list=await expect("the work list shows five lines in order: one stoppable, two that share a name (Stop disabled and explained), a lookup whose outcome is unknown (no Stop) and a long name",()=>lv("work"),
      r=>r.length===5&&r.map(x=>x.phase).join()==="running,running,running,unknown,running"
        &&r[0].tool==="search_mail"&&r[0].kind==="Work"&&r[0].stop?.label==="Stop search_mail"&&!r[0].stop.disabled
        &&r[1].stop?.label===shared&&r[1].stop.disabled&&r[2].stop?.label===shared&&r[2].stop.disabled
        &&r[3].tool==="find_answer"&&r[3].kind==="Lookup"&&r[3].states.join()==="Outcome unknown"&&r[3].stop===null&&/not known/.test(r[3].unknownTitle??"")
        &&r[4].tool===longName&&r[4].kind==="Lookup"&&r[4].stop?.label==="Stop "+longName&&!r[4].stop.disabled);
    measured.work=list;
    const buttons=await lv("buttons",dockControls),words=await wordsOf();
    await is("Stop all work says how many lines run (four) in the composer and in the band",{label:buttons.find(b=>/^Stop all/.test(b.label))?.label,state:words.state},s=>s.label==="Stop all work, 4 running"&&/4 running/.test(s.state));
    const contrast={unknown:await lv("contrast",".jv-livework__state.is-unknown"),state:await lv("contrast",".jv-livework__row .jv-livework__state"),tool:await lv("contrast",".jv-livework__tool")};
    measured.contrast=contrast;
    await is("the state words are readable (contrast at least 4.5 where measurable)",contrast,c=>Object.values(c).every(v=>v&&(v.ratio===null||v.ratio>=4.5)));
  });

  await step("reconnecting",async()=>{
    send({type:"live.phase",phase:"between"});
    await expect("while reconnecting Stop all work is disabled and says why; Mute microphone is local and stays available",async()=>({dock:await lv("buttons",dockControls),rows:await lv("work")}),
      s=>s.dock.filter(b=>/^Stop/.test(b.label)).length===1&&s.dock.filter(b=>/^Stop/.test(b.label)).every(b=>b.disabled&&/unavailable while reconnecting to Jarvis$/.test(b.label))
        &&s.dock.some(b=>b.label==="Mute microphone"&&!b.disabled)&&s.rows[0].stop.disabled&&/unavailable while reconnecting/.test(s.rows[0].stop.label),4000);
    send({type:"live.phase",phase:"live"});
    send({type:"jarvis.voice.input_text.ready",maxChars:4000});
    await expect("when the call is back Stop all work is enabled again with its plain label",async()=>({dock:await lv("buttons",dockControls),rows:await lv("work")}),
      s=>s.dock.filter(b=>/^Stop/.test(b.label)).length===1&&s.dock.filter(b=>/^Stop/.test(b.label)).every(b=>!b.disabled&&!/unavailable/.test(b.label))&&s.rows[0].stop.label==="Stop search_mail"&&!s.rows[0].stop.disabled,4000);
  });

  await step("stops by pointer",async()=>{
    live.next=[{status:"applied",receipt:{calls:[{effect:"requested"}]}}];
    await press("Stop search_mail",".jv-livework");
    await expect("Stop on one line sends that delegation only and says a stop was sent, not that movement stopped",async()=>({c:last(),words:await wordsOf(),row:(await lv("work"))[0]}),
      s=>s.c?.kind==="stop_work"&&s.c.delegationId==="del_1"&&Object.keys(s.c).length===2&&s.words.note==="Stop sent for search_mail. Movement is not confirmed."&&s.row.states.includes("Stop sent")&&s.row.phase==="running");
    live.next=[{status:"unconfirmed",reason:"send_failed"}];
    await press("Stop all work, 4 running",dockControls);
    await expect("Stop all work asks for all work and an unsent stop says so",async()=>({c:last(),words:await wordsOf()}),
      s=>s.c?.kind==="stop"&&s.c.target==="all_work"&&s.words.note==="The stop could not be sent. Work may still be running.");
    live.next=[{status:"nothing_running"}];
    await press("Stop "+longName,".jv-livework");
    await expect("Stop on the long lookup is addressed by its call id and the answer names the outcome as unknown",async()=>({c:last(),words:await wordsOf(),row:(await lv("work"))[4]}),
      s=>s.c?.kind==="stop_retained"&&s.c.callId==="typed_1002"&&s.words.note===longName+": Jarvis found nothing running. Outcome unknown."&&s.row.states.includes("Nothing running")&&s.row.phase==="running");
    work("effect",{callId:"call_a",delegationId:"del_1",effect:"device_not_stopped"});
    await expect("a device's own report is its own word on the line and in the note",async()=>({words:await wordsOf(),row:(await lv("work"))[0]}),
      s=>s.words.note==="Device reports it did not stop: search_mail."&&s.row.states.includes("Device reports it did not stop"));
    measured.controls=live.controls.map(c=>({...c}));
  });

  await step("the uncertainty notice",async()=>{
    const stored=async row=>{rows.push(row);await refresh();await until(async()=>(await p("turns")).some(t=>t.id===row.id),"row "+row.id);};
    const gone=async id=>(await lv("notices")).every(n=>n.id!==id);
    const A=make("dan","Book the 7 am train",{channel:"voice"});
    await stored(A);
    live.staged.push({messageId:A.id,answerMessageId:"7001",sessionId:"900"});
    send({type:"jarvis.voice.reply.unavailable",messageId:A.id,reason:"ambiguous"});
    await expect("an ambiguous reply shows the uncertainty on its message, as a status that does not say the reply is lost",()=>lv("notices"),
      n=>n.length===1&&n[0].id===A.id&&n[0].owner===A.id&&n[0].text===unsure&&n[0].role==="status"&&!n[0].hidden);
    await sleep(700);
    await is("a located answer id with no such row in History clears nothing",await lv("notices"),n=>n.length===1&&n[0].id===A.id&&n[0].text===unsure);
    rows.push(make("jarvis","The 7:12 train is booked.",{id:"7001",sessionId:"900",channel:"voice"}));
    await refresh();
    await expect("once the verified answer's row is in the original conversation the notice clears and the answer is shown",async()=>({gone:await gone(A.id),shown:(await p("turns")).some(t=>t.id==="7001")}),s=>s.gone&&s.shown,8000);
    const B=make("dan","Add milk to my list",{channel:"voice"});
    await stored(B);
    live.staged.push({messageId:B.id,answerMessageId:"7002",sessionId:"901"});
    send({type:"jarvis.voice.reply.unavailable",messageId:B.id,reason:"ambiguous"});
    await expect("a second ambiguous reply shows its own notice",()=>lv("notices"),n=>n.length===1&&n[0].id===B.id&&n[0].text===unsure);
    rows.push(make("jarvis","Added milk.",{id:"7002",sessionId:"900",channel:"voice"}));
    await refresh();
    await until(async()=>(await p("turns")).some(t=>t.id==="7002"),"row 7002");
    await sleep(700);
    await is("an answer row of ANOTHER conversation never clears the notice",await lv("notices"),n=>n.length===1&&n[0].id===B.id&&n[0].owner===B.id&&n[0].text===unsure);
    const C=make("dan","Cancel my 3 pm",{channel:"voice"});
    await stored(C);
    send({type:"jarvis.voice.reply.unavailable",messageId:C.id,reason:"timeout"});
    await expect("a timeout shows its own text on its own message beside the other notice",()=>lv("notices"),
      n=>n.length===2&&n.some(x=>x.id===B.id&&x.owner===B.id&&x.text===unsure)&&n.some(x=>x.id===C.id&&x.owner===C.id&&x.text===unanswered&&x.role==="status"&&!x.hidden));
    measured.noticeContrast={uncertain:await lv("contrast",".jv-unanswered")};
    measured.settles=live.settles;
  });

  await step("keyboard",async()=>{
    if(!wc.debugger.isAttached())wc.debugger.attach("1.3");
    await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
    const active=()=>lv("active");
    await is("Mute takes keyboard focus",await lv("focus",dockControls+' [aria-label="Mute microphone"]'),ok=>ok===true);
    // A Live call that declared no video has no share buttons (they show only to resume a video Dan stopped), so the walk passes only the call's own stops.
    const walk=[];
    for(let i=0;i<2;i++){await tab();walk.push(await active());}
    await is("Tab walks the composer's controls in the order they are drawn, each with a visible focus ring, and reaches Stop all work with the count and End; there is no speaker control and no share button on a call with no video",walk,
      w=>w.map(a=>a?.label).join("|")==="Stop all work, 4 running|End voice and return to typing"&&w.every(a=>a.focusVisible&&a.outline!=="none"&&a.outlineWidth>=1.5));
    await tab(true);
    await is("Shift+Tab goes back to Stop all work",await active(),a=>/^Stop all work/.test(a?.label??""));
    live.next=[{status:"applied",receipt:{calls:[{effect:"requested"},{effect:"never_started"}]}}];
    const all=live.controls.length;
    await space();
    await expect("Space on Stop all work stops all work once, with the plain count in the note, and focus stays",async()=>({n:live.controls.length-all,c:last(),words:await wordsOf(),a:await active()}),
      s=>s.n===1&&s.c?.kind==="stop"&&s.c.target==="all_work"&&s.words.note==="Stop sent for 2 items, 1 never started. Movement is not confirmed."&&/^Stop all work/.test(s.a?.label??""));
    await is("a line's Stop takes keyboard focus",await lv("focus",'.jv-livework__stop[aria-label="Stop search_mail"]'),ok=>ok===true);
    await tab();
    await is("Tab from the first line's Stop skips the two disabled Stops and the lookup with no Stop, and lands on the long lookup's Stop",await active(),a=>a?.label==="Stop "+longName&&a.focusVisible&&a.outline!=="none");
    live.next=[{status:"applied",receipt:{calls:[{effect:"requested"}]}}];
    await enter();
    await expect("Enter on the line's Stop sends that call's stop and marks only that line",async()=>({c:last(),words:await wordsOf(),row:(await lv("work"))[4],a:await active()}),
      s=>s.c?.kind==="stop_retained"&&s.c.callId==="typed_1002"&&s.words.note==="Stop sent for "+longName+". Movement is not confirmed."&&s.row.states.includes("Stop sent")&&s.a?.label==="Stop "+longName);
    await lv("focus",dockControls+' [aria-label="Mute microphone"]');
    await space();
    await expect("Space on Mute mutes (pressed, and the band says Muted)",async()=>({b:(await lv("buttons",dockControls)).find(x=>/microphone$/.test(x.label)),w:await wordsOf()}),s=>s.b?.label==="Unmute microphone"&&s.b.pressed==="true"&&/Muted/.test(s.w.state));
    await enter();
    await expect("Enter on Unmute unmutes",async()=>(await lv("buttons",dockControls)).find(x=>/microphone$/.test(x.label)),b=>b?.label==="Mute microphone"&&b.pressed==="false");
  });

  // Where each surface draws the controls and what it shows beside them, at the current window size.
  const thread=async tag=>{
    await renewNote();
    await lv("scrollBottom");await sleep(250);
    const m={vp:await lv("viewport"),band:await lv("fit",".jv-dock > .jv-ic-voice"),dock:await lv("fit",".jv-dock",".jv-ic-voice"),work:await lv("fit",".jv-livework"),block:await lv("box",".jv-ic-voice-work"),
      textarea:await lv("box",".jv-dock textarea"),dockBox:await lv("box",".jv-dock"),sizes:await lv("sizes",dockControls+" button, .jv-livework__stop"),
      hits:await lv("hit",dockControls+" button:not(:disabled), .jv-livework__stop:not(:disabled)"),tool:await lv("trunc",".jv-livework__row:last-child .jv-livework__tool"),words:await wordsOf()};
    measured[tag]=m;
    await is(tag+": the fixed Voice band keeps its height and nothing in it is clipped",{h:m.band?.root.h,n:m.band?.n,out:m.band?.outside,sh:m.band?.sh,ch:m.band?.ch},s=>s.h===82&&s.n===0&&s.sh<=s.ch+1);
    await is(tag+": the composer holds every control, inside the window, with a usable text field",{dock:m.dock?.n,out:m.dock?.outside,r:m.dockBox?.r,l:m.dockBox?.l,vw:m.vp.w,field:m.textarea?.w},s=>s.dock===0&&s.l>=0&&s.r<=s.vw&&s.field>=200);
    await is(tag+": every control is at least 24 by 24 and is the element a click reaches (nothing covers it)",{min:[m.sizes.minW,m.sizes.minH],bad:m.hits.filter(x=>!x.ok)},s=>s.min[0]>=24&&s.min[1]>=24&&s.bad.length===0&&m.hits.length>=6);
    await is(tag+": the work list fits its own width, and the thread's work block ends above the band",{n:m.work?.n,out:m.work?.outside,block:m.block?.b,band:m.band?.root.t},s=>s.n===0&&s.block<=s.band+1);
    await is(tag+": a long lookup name is cut to its row and its full name stays in the title",{title:m.tool?.title},s=>s.title===longName);
  };
  const compact=async tag=>{
    await renewNote();
    const m={vp:await lv("viewport"),band:await lv("fit",".jv-dock > .jv-ic-voice"),box:await lv("box",".jv-ic-compact"),bandBox:await lv("box",".jv-dock > .jv-ic-voice"),browser:await lv("box",".jv-ic-browser"),scroll:await lv("scroll",".jv-ic-compact"),
      seen:await lv("inView",".jv-ic-compact .jv-livework__row, .jv-ic-compact .jv-livework__note, .jv-ic-compact .jv-unanswered, .jv-ic-compact__row button",".jv-ic-compact"),
      hits:await lv("hit",dockControls+" button:not(:disabled)"),sizes:await lv("sizes",dockControls+" button")};
    measured[tag]=m;
    await is(tag+": the browser-mode band keeps its smaller fixed height and nothing in it is clipped",{h:m.band?.root.h,n:m.band?.n,out:m.band?.outside},s=>s.h===58&&s.n===0);
    await is(tag+": the browser sits above the summary and the summary ends above the band",{browser:m.browser?.b,c:m.box?.b,top:m.box?.t,band:m.bandBox?.t,browserH:m.browser?.h},s=>s.browser<=s.top+1&&s.c<=s.band+1);
    await is(tag+": the composer's controls are all reachable",{n:m.hits.length,bad:m.hits.filter(x=>!x.ok),min:[m.sizes.minW,m.sizes.minH]},s=>s.n>=4&&s.bad.length===0&&s.min[0]>=24&&s.min[1]>=24);
    await is(tag+": the summary shows the notice and the note without scrolling",{notice:m.seen.filter(x=>/unanswered/.test(x.el)),note:m.seen.filter(x=>/note/.test(x.el))},s=>s.notice.length===1&&s.notice.every(x=>x.in)&&s.note.length===1&&s.note.every(x=>x.in));
    await is(tag+": every work line and its Stop is visible without scrolling the summary",{rows:m.seen.filter(x=>/livework__row/.test(x.el)).length,hidden:m.seen.filter(x=>!x.in),scroll:m.scroll},s=>s.rows===5&&s.hidden.length===0);
  };
  const manual=async tag=>{
    await renewNote();
    const m={vp:await lv("viewport"),view:await lv("fit",".voice-view"),controls:await lv("fit",".voice-controls"),
      seen:await lv("inView",".voice-view .jv-livework__row, .voice-view .jv-livework__note, .voice-controls button",".voice-view"),hits:await lv("hit",".voice-controls button:not(:disabled), .voice-view .jv-livework__stop:not(:disabled)"),
      sizes:await lv("sizes",".voice-controls button, .voice-view .jv-livework__stop"),words:await lv("work")};
    measured[tag]=m;
    await is(tag+": the Manual voice screen shows the work list and the stops",{rows:m.words.length,hits:m.hits.length},s=>s.rows===5&&s.hits>=5);
    await is(tag+": the controls and work are inside the screen, uncovered and at least 24 by 24",{seen:m.seen.filter(x=>!x.in),bad:m.hits.filter(x=>!x.ok),min:[m.sizes.minW,m.sizes.minH]},s=>s.seen.length===0&&s.bad.length===0&&s.min[0]>=24&&s.min[1]>=24);
  };
  const away=async tag=>{
    await renewNote();
    const m={vp:await lv("viewport"),fit:await lv("fit",".desktop-call"),box:await lv("box",".desktop-call .jv-dock"),hits:await lv("hit",".desktop-call button:not(:disabled)"),
      sizes:await lv("sizes",".desktop-call .jv-ic-voice-controls button"),words:await wordsOf(),buttons:await lv("buttons",".desktop-call .jv-ic-voice-controls")};
    measured[tag]=m;
    await is(tag+": the composer is inside the window with every control and no clipped content",{l:m.box?.l,r:m.box?.r,b:m.box?.b,vw:m.vp.w,vh:m.vp.h,n:m.fit?.n,out:m.fit?.outside},s=>s.l>=0&&s.r<=s.vw&&s.b<=s.vh&&s.n===0);
    await is(tag+": the composer has Mute, Stop all work and End and no speaker control, each uncovered and at least 24 by 24",{names:names(m.buttons),bad:m.hits.filter(x=>!x.ok),min:[m.sizes.minW,m.sizes.minH]},
      s=>["Mute microphone","Stop all work","End voice"].every(l=>s.names.some(n=>n.startsWith(l)))&&!s.names.some(n=>/speaker|Hear Jarvis/i.test(n))&&s.bad.length===0&&s.min[0]>=24&&s.min[1]>=24);
    await is(tag+": the voice band says how many run and carries the whole note",{state:m.words.awayState,caption:m.words.awayCaption},
      s=>/4 running/.test(s.state)&&/^Device reports it did not stop: /.test(s.caption)&&s.caption.includes(longName));
  };

  await step("Interactive thread at the full size",async()=>{await h.resize(1360,940);await thread("thread-1360");});
  await step("compact browser summary at the full size",async()=>{
    await press("Show browser");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-ic-compact')"),"compact summary");
    await sleep(300);
    await compact("compact-1360");
    await press("Close browser");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-chatscroll')"),"the thread is back");
  });
  await step("Manual voice screen at the full size",async()=>{await press("Manual",".jv-mode-switch");await until(()=>wc.executeJavaScript("!!document.querySelector('.voice-view')"),"Manual voice view");await sleep(300);await manual("manual-1360");});
  await step("composer on another page at the full size",async()=>{
    await press("Notes",".jv-rail");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.desktop-call .jv-dock')"),"the composer on Notes");
    await sleep(300);
    await away("away-1360");
    const active=()=>lv("active");
    await lv("focus",'.desktop-call [aria-label="Mute microphone"]');
    await tab();
    await is("in the composer on another page, Tab goes Mute to Stop all work to End",await (async()=>{const out=[(await active())?.label];await tab();out.push((await active())?.label);return out;})(),
      o=>/^Stop all work/.test(o[0]??"")&&o[1]==="End voice and return to typing");
  });
  await step("composer on another page at the narrow size",async()=>{await h.resize(760,680);await away("away-760");});
  await step("Manual voice screen at the narrow size",async()=>{
    await press("Chat",".jv-rail");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.voice-view')"),"Manual voice view");
    await sleep(300);
    await manual("manual-760");
  });
  await step("Interactive thread at the narrow size",async()=>{
    await press("Interactive",".jv-mode-switch");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-chatscroll')&&!!document.querySelector('.jv-ic-voice')"),"Interactive thread");
    await sleep(300);
    await thread("thread-760");
  });
  await step("compact browser summary at the narrow size",async()=>{
    await press("Show browser");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-ic-compact')"),"compact summary");
    await sleep(300);
    await compact("compact-760");
    await press("Close browser");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-chatscroll')"),"the thread is back");
  });

  await step("End",async()=>{
    await h.resize(1360,940);
    await press("End voice and return to typing",dockControls);
    await expect("End ends the call once, and the controls, work list and band are gone",async()=>({stops:live.stops,left:await wc.executeJavaScript("document.querySelectorAll('.jv-livework,.jv-ic-voice,.jv-ic-voice-controls,.desktop-call').length"),
      buttons:names(await lv("buttons",".jv-dock")).filter(n=>/^(Stop|Mute speaker|Hear Jarvis again)/.test(n))}),s=>s.stops===1&&s.left===0&&s.buttons.length===0);
    await expect("the conversation, the answer located for the verified press and Dan's unrelated draft are all still there",async()=>({turns:(await p("turns")).map(t=>t.text),field:(await p("field"))?.value}),
      s=>s.turns.some(t=>t.includes("What is on my calendar tomorrow?"))&&s.turns.some(t=>t.includes("The 7:12 train is booked."))&&s.turns.some(t=>t.includes("Cancel my 3 pm"))&&s.field==="Remember to call the dentist");
  });

  await step("another deliberate Live start, and ordinary Voice after it",async()=>{
    // After End the composer shows the one Voice button again once its field is empty; the device set to Live starts Live by a press and again by another press, and with Realtime 2.1 chosen the same button is the Realtime path.
    await p("type","");
    await expect("after End the composer offers the one Voice button and no standalone Live button",async()=>({voice:await p("rect",".jv-dock [data-slot=voice]"),entry:names(await lv("buttons",".jv-dock")).filter(n=>n==="Start a Live call").length}),s=>!!s.voice&&s.entry===0);
    const before={live:live.starts,realtime:calls.start};
    await pressVoice();
    await until(async()=>live.starts===2&&await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the second live call");
    await is("a second press starts a second Live call once and never opens Realtime",{before,starts:live.starts,realtime:calls.start,stops:live.stops},s=>s.before.live===1&&s.starts===2&&s.realtime===0&&s.stops===1);
    await press("End voice and return to typing",dockControls);
    await expect("the second End ends only that call and the controls are gone",async()=>({stops:live.stops,left:await wc.executeJavaScript("document.querySelectorAll('.jv-livework,.jv-ic-voice,.jv-ic-voice-controls,.desktop-call').length")}),s=>s.stops===2&&s.left===0);
    // With the device set back to Realtime 2.1 the same press is the Realtime path: one owner:voice-start, no Live start.
    voiceModel.value="realtime";
    await p("type","");
    await pressVoice();
    await expect("ordinary Voice starts Realtime once and does not open Live",async()=>({realtime:calls.start,starts:live.starts}),s=>s.realtime===1&&s.starts===2,8000);
    voiceEvent("jarvis.session.ready",{});
    await expect("the Realtime call has its own band and no Live stop controls",async()=>({voice:await p("voice"),stops:names(await lv("buttons",".jv-dock")).filter(n=>/^(Stop (Jarvis|all)|Mute speaker|Hear Jarvis again)/.test(n)).length}),s=>s.voice&&s.stops===0);
    await press("End voice and return to typing");
    await expect("End ends the Realtime call through the Realtime stop, not the Live one",async()=>({stop:calls.stop,live:live.stops,voice:await p("voice")}),s=>s.stop===1&&s.live===2&&!s.voice);
    voiceModel.value="live";
  });

  await step("mic-only Live call: one typed send while muted, during synthetic playback",async()=>{
    const base={starts:live.starts,stops:live.stops,controls:live.controls.length,texts:live.texts.length,realtime:calls.start};
    const media=()=>wc.executeJavaScript("window.__media.state()");
    const micButton=async()=>(await lv("buttons",dockControls)).find(x=>/microphone$/.test(x.label));
    await wc.executeJavaScript("("+mediaStubs.toString()+")()");
    live.textResult={status:"accepted"};
    try{
      await p("type","");
      await pressVoice();
      await until(async()=>live.starts===base.starts+1&&await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the Live call for the typed send");
      send({type:"jarvis.voice.input_text.ready",maxChars:4000});
      await sleep(300);
      // As the real main does for a Live start: ask the call's peer for its one offer, then hand it the host's answer.
      const offer=await askPeer({id:1,op:"offer"}),answer=await askPeer({id:2,op:"answer",sdp:"v=0\r\n"});
      await is("the call's synthetic peer makes its one offer, with a route, and takes the host's answer",{offer:offer?.ok===true&&typeof offer.sdp==="string"&&/^a=candidate:/m.test(offer.sdp),answer:answer?.ok===true},s=>s.offer&&s.answer);
      await wc.executeJavaScript("window.__media.remote()");
      await expect("Jarvis's synthetic voice plays on the call's one speaker element, from an enabled, live remote track",media,
        s=>s.speaker?.playing===true&&s.remote?.enabled===true&&s.remote.live&&s.log.join()==="attach,play"&&s.calls===1);
      const dock=await lv("buttons",".jv-dock"),everywhere=await lv("buttons","body");
      const hasSpeakerWords=await wc.executeJavaScript("/Mute speaker|Hear Jarvis again/i.test(document.body.innerText+' '+[...document.querySelectorAll('[aria-label],[title]')].map(e=>(e.getAttribute('aria-label')||'')+' '+e.title).join(' '))");
      measured.mic={before:{dock:names(dock),playback:(await media()).log}};
      await is("Mute microphone is the only mute rendered, and it is not pressed: no speaker toggle and no way to pause or silence Jarvis anywhere in the window",
        {mutes:dock.filter(b=>/^(Mute|Unmute)\b/.test(b.label)).map(b=>b.label+":"+b.pressed),speaker:everywhere.filter(b=>/speaker|hear jarvis|stop speech|pause jarvis/i.test(b.label)).map(b=>b.label),hasSpeakerWords},
        s=>s.mutes.length===1&&s.mutes[0]==="Mute microphone:false"&&s.speaker.length===0&&!s.hasSpeakerWords);
      await press("Mute microphone",dockControls);
      await expect("Mute microphone mutes the microphone only: pressed, the band says Muted, every track of the call's microphone is disabled and still live, and Jarvis keeps playing",
        async()=>({b:await micButton(),w:await wordsOf(),m:await media()}),
        s=>s.b?.label==="Unmute microphone"&&s.b.pressed==="true"&&/Muted/.test(s.w.state)&&s.m.mic.length>0&&s.m.mic.every(t=>!t.enabled&&t.live)&&s.m.speaker?.playing===true&&s.m.log.join()==="attach,play");
      const typed="Typed once while muted, with Jarvis still talking";
      await until(()=>p("type",typed),"type the message");
      await sleep(250);
      await expect("while the microphone is muted the composer offers the Voice send of the same call, and no Chat send",async()=>({voice:await p("has","Send to Jarvis in Voice"),chat:await p("has","Send message")}),s=>s.voice&&!s.chat);
      // A Live uncertainty from the earlier notice step stays across a new call by design, so the send is compared with what was there before it.
      const noticesBefore=(await lv("notices")).map(n=>n.id+"|"+n.text).sort().join();
      await press("Send to Jarvis in Voice");
      await expect("one typed send reaches the same call, once, with that text",async()=>live.texts.slice(base.texts),t=>t.length===1&&t[0].text===typed&&typeof t[0].id==="string"&&t[0].id!=="");
      // Time for a second send, a stop, a restart or a pause to show up if the send caused one.
      await sleep(800);
      await is("the send touched nothing else of the call: still one send, one microphone, no Live or Realtime start or stop, and no stop request",
        {texts:live.texts.length-base.texts,mics:(await media()).calls,starts:live.starts-base.starts,stops:live.stops-base.stops,controls:live.controls.length-base.controls,realtime:calls.start-base.realtime},
        s=>s.texts===1&&s.mics===1&&s.starts===1&&s.stops===0&&s.controls===0&&s.realtime===0);
      const after=await media(),button=await micButton();
      measured.mic.after={button,media:after};
      await is("after the send the microphone is still muted and Jarvis's playback went on: no pause, no detach and no restart of the speaker, and the remote track is untouched",
        {button,mic:after.mic,remote:after.remote,speaker:after.speaker,playback:after.log.join()},
        s=>s.button?.label==="Unmute microphone"&&s.button.pressed==="true"&&s.mic.length>0&&s.mic.every(t=>!t.enabled&&t.live)&&s.remote?.enabled===true&&s.remote.live&&s.speaker?.playing===true&&s.playback==="attach,play");
      await expect("the accepted message cleared the draft and raised no alert or reply notice of its own: the notices are the same as before the send",
        async()=>({field:(await p("field"))?.value,alert:await p("alert"),notices:(await lv("notices")).map(n=>n.id+"|"+n.text).sort().join()}),
        s=>s.field===""&&s.alert.length===0&&s.notices===noticesBefore);
      await press("End voice and return to typing",dockControls);
      await expect("End ends this one call once and its controls are gone",async()=>({stops:live.stops-base.stops,left:await wc.executeJavaScript("document.querySelectorAll('.jv-livework,.jv-ic-voice,.jv-ic-voice-controls,.desktop-call').length")}),s=>s.stops===1&&s.left===0);
    }finally{
      live.textResult={status:"unconfirmed"};
      if(live.running)await p("click","End voice and return to typing",dockControls).catch(()=>false);
      await wc.executeJavaScript("window.__media.restore()").catch(()=>false);
    }
  });

  await step("a Live call whose host reserved video: Dan may choose camera or screen, and an ordinary call offers no video row",async()=>{
    const videoRow=()=>wc.executeJavaScript("[...document.querySelectorAll('[aria-label=\"Live video\"] .jv-livework__row')].map(r=>r.innerText.replace(/\\s+/g,' ').trim())");
    live.reserved=true;
    try{
      await p("type","");
      await pressVoice();
      await until(async()=>await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the reserved Live call");
      await expect("the call that reserved video shows one Video row that says Not shared and what Dan may choose, and nothing is captured",videoRow,s=>s.length===1&&/^Video\s*Not shared\s*Choose camera or screen$/.test(s[0].replace(/ ?· ?/g," ")));
      await press("End voice and return to typing",dockControls);
      await expect("End removes the row",async()=>({rows:await videoRow(),left:await wc.executeJavaScript("document.querySelectorAll('.jv-livework,.jv-ic-voice-controls').length")}),s=>s.rows.length===0&&s.left===0);
    }finally{
      live.reserved=false;
      if(live.running)await p("click","End voice and return to typing",dockControls).catch(()=>false);
    }
    await p("type","");
    await pressVoice();
    await until(async()=>await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the ordinary Live call");
    await is("a call whose host reserved nothing has no video row",{rows:await videoRow()},s=>s.rows.length===0);
    await press("End voice and return to typing",dockControls);
    await expect("the ordinary call ends",async()=>live.running,s=>s===false);
  });

  await step("a reserved Live call: + offers camera and screen from the start, a choice there is one Live share with one preview, and End lets go of it",async()=>{
    const menu=()=>wc.executeJavaScript("[...document.querySelectorAll('.jv-dock__menu [role=menuitem]')].map(b=>b.textContent.trim())");
    const plus=()=>wc.executeJavaScript("document.querySelector('.jv-dock__plus').click()");
    // The menu is read and closed again: opening "+" shares nothing.
    const items=async()=>{await plus();await until(async()=>(await menu()).length>0,"the + menu");const found=await menu();await plus();await until(async()=>(await menu()).length===0,"the + menu closed");return found;};
    const pick=async label=>{
      await plus();
      await until(async()=>(await menu()).includes(label),"the + menu with "+label);
      await wc.executeJavaScript("[...document.querySelectorAll('.jv-dock__menu [role=menuitem]')].find(b=>b.textContent.trim()==="+JSON.stringify(label)+").click()");
    };
    const media=name=>wc.executeJavaScript("window.__media."+name+"()");
    const capture=name=>wc.executeJavaScript("window.__video."+name+"()");
    const shares=()=>live.controls.filter(c=>c.kind==="share").map(c=>c.source+" "+c.state);
    const videoRow=()=>wc.executeJavaScript("[...document.querySelectorAll('[aria-label=\"Live video\"] .jv-livework__row')].map(r=>r.innerText.replace(/\\s+/g,' ').trim())");
    const caption=()=>wc.executeJavaScript("[...document.querySelectorAll('.visual-feed small')].map(e=>e.textContent.trim())");
    const plain=["Photos","Camera","Files"],both=[...plain,"Share Jarvis window","Share entire screen","Live camera"];
    const previews=()=>wc.executeJavaScript("({shown:document.querySelectorAll('.share-preview').length,videos:document.querySelectorAll('.share-preview video').length,stops:document.querySelectorAll('.share-preview__stop').length})");
    const stopVideo=async()=>{live.next.push({status:"applied"});await press("Stop video",'[aria-label="Live video"]');};
    const none=a=>a.length===1&&a[0]===null;
    // The lookups on the call, apart from the Video row. Releasing or refusing a capture never touches them.
    const lookups=()=>wc.executeJavaScript("[...document.querySelectorAll('.jv-livework__row')].filter(r=>!r.closest('[aria-label=\"Live video\"]')).map(r=>({tool:r.querySelector('.jv-livework__tool')?.textContent??'',phase:r.dataset.phase}))");
    const stopsSent=()=>live.controls.filter(c=>c.kind!=="share").length;
    const lookupRuns=s=>s.length===1&&s[0].tool==="find_answer"&&s[0].phase==="running";
    live.reserved=true;
    await wc.executeJavaScript("("+mediaStubs.toString()+")()");
    await wc.executeJavaScript("("+videoStubs.toString()+")()");
    try{
      await p("type","");
      await pressVoice();
      await until(async()=>await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the reserved Live call");
      const offer=await askPeer({id:1,op:"offer",shares:["camera","screen"],reserveVideo:true}),answer=await askPeer({id:2,op:"answer",sdp:"v=0\r\n",video:true});
      await is("the reserved call's offer keeps one video section with no capture, and takes the host's answer",
        {offer:offer?.ok===true&&offer.reserveVideo===true,answer:answer?.ok===true,video:await media("video")},s=>s.offer&&s.answer&&none(s.video));
      work("started",{callId:"typed_2001",tool:"find_answer"});
      await expect("a lookup runs on the call, apart from the Video row",lookups,lookupRuns);
      const sentBefore=stopsSent();
      await expect("+ offers camera and screen from the start of the call, after Photos, Camera and Files, and opening it asks for no capture and tells the host nothing",
        async()=>({list:await items(),shares:shares().length,asked:(await capture("asked")).length}),s=>s.list.join("|")===both.join("|")&&s.shares===0&&s.asked===0);
      // A display chosen from "+": the host is asked first, and only its answer lets the capture leave this PC.
      live.next.push({status:"applied"});
      await pick("Share entire screen");
      await expect("a display chosen in + is announced to the host once, then shared on the call's video section: the row says Sharing screen, the composer says it is shared live and one floating preview has Stop",
        async()=>({shares:shares(),row:await videoRow(),video:await media("video"),caption:await caption(),previews:await previews()}),
        s=>s.shares.join()==="screen started"&&s.row.length===1&&/Sample display/.test(s.row[0])&&/Sharing screen/.test(s.row[0])&&s.video.join()==="live"&&s.caption.join()==="Shared live with Jarvis"&&s.previews.shown===1&&s.previews.videos===1&&s.previews.stops===1);
      await expect("while the screen is shared + offers neither camera nor screen, and no second capture was asked for",async()=>({list:await items(),asked:await capture("asked")}),s=>s.list.join("|")===plain.join("|")&&s.asked.join()==="screen");
      await stopVideo();
      await expect("Stop ends the capture here and tells the host once, the call goes on, and + offers camera and screen again",
        async()=>({shares:shares(),video:await media("video"),tracks:await capture("tracks"),row:await videoRow(),list:await items(),running:live.running}),
        s=>s.shares.join()==="screen started,screen stopped"&&none(s.video)&&s.tracks.join()==="ended"&&s.row.length===1&&/Stopped/.test(s.row[0])&&/Choose camera or screen to share again/.test(s.row[0])&&s.list.join("|")===both.join("|")&&s.running);
      await expect("the lookup kept running through the share and its Stop, and the host was sent no stop for it",async()=>({rows:await lookups(),sent:stopsSent()-sentBefore}),s=>lookupRuns(s.rows)&&s.sent===0);
      // The camera is the other source of the same call: no switch, only a new choice after the Stop.
      live.next.push({status:"applied"});
      await pick("Live camera");
      await expect("the camera chosen in + is announced once and shared on the same call",
        async()=>({shares:shares().slice(2),row:await videoRow(),video:await media("video"),asked:await capture("asked")}),
        s=>s.shares.join()==="camera started"&&s.row.length===1&&/Sharing camera/.test(s.row[0])&&s.video.join()==="live"&&s.asked.join()==="screen,camera");
      await stopVideo();
      await expect("the camera Stop is told once",async()=>({shares:shares().slice(3),video:await media("video")}),s=>s.shares.join()==="camera stopped"&&none(s.video));
      // A host that does not accept the share: no silent fallback, nothing is attached and the capture the choice opened is released.
      live.next.push({status:"refused"});
      await pick("Live camera");
      await expect("a camera the host does not accept is announced, then released: nothing is attached, no Sharing row, one note, and + still offers both",
        async()=>({shares:shares().slice(4),video:await media("video"),tracks:await capture("tracks"),row:await videoRow(),note:(await wordsOf()).note,list:await items()}),
        s=>s.shares.join()==="camera started"&&none(s.video)&&s.tracks.at(-1)==="ended"&&!/Sharing/.test(s.row.join())&&s.note.length>0&&s.list.join("|")===both.join("|"));
      // End while a share runs: the call ends once and the capture goes with it.
      live.next.push({status:"applied"});
      await pick("Live camera");
      await expect("sharing the camera again",async()=>({row:await videoRow(),video:await media("video")}),s=>s.row.length===1&&/Sharing camera/.test(s.row[0])&&s.video.join()==="live");
      const stops=live.stops;
      await press("End voice and return to typing",dockControls);
      await expect("End while sharing ends the call once and releases the camera: no row, no preview, no call controls, and + is the ordinary list again",
        async()=>({stops:live.stops-stops,tracks:await capture("tracks"),row:await videoRow(),preview:await wc.executeJavaScript("document.querySelectorAll('.visual-feed,.share-preview').length"),
          left:await wc.executeJavaScript("document.querySelectorAll('.jv-livework,.jv-ic-voice-controls,.desktop-call').length"),list:await items()}),
        s=>s.stops===1&&s.tracks.at(-1)==="ended"&&s.row.length===0&&s.preview===0&&s.left===0&&s.list.join("|")===both.join("|"));
      // A monitor choice still open when the call ends is closed with it, and nothing is captured for it.
      live.secondDisplay=true;
      await p("type","");
      await pressVoice();
      await until(async()=>await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the reserved Live call");
      const askedBefore=(await capture("asked")).length,toldBefore=shares().length;
      await pick("Share entire screen");
      await until(async()=>(await menu()).join("|")==="Sample display|Second display","the monitor choice");
      await press("End voice and return to typing",dockControls);
      await expect("End closes a monitor choice left open: no menu, no capture asked for or alive, no share announced, and + is the ordinary list",
        async()=>({open:(await menu()).length,asked:(await capture("asked")).length-askedBefore,alive:(await capture("tracks")).filter(t=>t==="live").length,
          running:live.running,told:shares().length-toldBefore,list:await items()}),
        s=>s.open===0&&s.asked===0&&s.alive===0&&s.running===false&&s.told===0&&s.list.join("|")===both.join("|"));
      live.secondDisplay=false;
      // A call whose host reserved nothing offers no camera or screen in + and shares nothing.
      live.reserved=false;
      const sent=shares().length;
      await p("type","");
      await pressVoice();
      await until(async()=>await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the ordinary Live call");
      await expect("a call whose host reserved nothing offers no camera or screen in +, and tells the host nothing",async()=>({list:await items(),sent:shares().length-sent}),s=>s.list.join("|")===plain.join("|")&&s.sent===0);
      await press("End voice and return to typing",dockControls);
      // End stops what began before the call too: a share the call never took, and a capture whose permission is still being asked for.
      const alive=async()=>(await capture("tracks")).filter(t=>t==="live").length;
      const onScreen=()=>wc.executeJavaScript("document.querySelectorAll('.visual-feed,.share-preview').length");
      const start=async()=>{await p("type","");await pressVoice();await until(async()=>await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"a call after a Chat capture");};
      await pick("Live camera");
      await until(async()=>(await previews()).shown===1,"the Chat camera preview");
      await start();
      await press("End voice and return to typing",dockControls);
      await expect("End stops a camera shared before the call: no preview and no live track",async()=>({alive:await alive(),shown:await onScreen()}),s=>s.alive===0&&s.shown===0);
      await wc.executeJavaScript("(()=>{const devices=navigator.mediaDevices,real=devices.getDisplayMedia;devices.getDisplayMedia=()=>new Promise(resolve=>window.__grant=()=>{devices.getDisplayMedia=real;resolve(real());});return true;})()");
      await pick("Share entire screen");
      await until(async()=>await wc.executeJavaScript("!!window.__grant"),"the pending screen permission");
      await start();
      await press("End voice and return to typing",dockControls);
      await wc.executeJavaScript("window.__grant();window.__grant=null;true");
      await sleep(400);
      await is("a screen permission granted after End starts no share: no preview, no live track and nothing told to the host",{alive:await alive(),shown:await onScreen(),sent:shares().length-sent},s=>s.alive===0&&s.shown===0&&s.sent===0);
    }finally{
      live.reserved=false;
      live.secondDisplay=false;
      if(live.running)await p("click","End voice and return to typing",dockControls).catch(()=>false);
      await wc.executeJavaScript("window.__video.restore()").catch(()=>false);
      await wc.executeJavaScript("window.__media.restore()").catch(()=>false);
    }
  });

  await step("Usage: the Jarvis estimates view and its Live voice panel",async()=>{
    const panel='section[aria-label="Live voice"].is-live',flat=value=>(value??"").replace(/\s+/g,""),kpi=(v,i)=>v?.kpis[i]??{};
    const noMoney=v=>!/\b0[.,]00\b|\bDKK\b|\bUSD\b/.test(v.text);
    // The charge is never an amount: the figure is exactly "Not known" and the foot says where it can be seen.
    const unknownCharge=v=>kpi(v,3).label==="Estimated cost"&&kpi(v,3).value==="–"&&kpi(v,4).label==="Actual charge"&&kpi(v,4).value==="Not known"&&/Only the Azure bill shows it/.test(kpi(v,4).foot)&&noMoney(v);
    const cases=[
      {name:"endedUnconfirmed",what:"two calls ended in Jarvis, the provider has confirmed neither: a reported but not final duration, the charge not known, and a call that may still be open is a possibility",
        ok:v=>v&&kpi(v,0).label==="Provider-reported time"&&flat(kpi(v,0).value)==="4min22s"&&/Not final, may still grow · 2 calls/.test(kpi(v,0).foot)&&kpi(v,1).label==="Elapsed in Jarvis"&&flat(kpi(v,1).value)==="4min51s"
          &&flat(kpi(v,2).value)==="0of2calls"&&/2 without a provider receipt/.test(kpi(v,2).foot)&&unknownCharge(v)&&/possibility, not a charge/.test(v.note)
          &&v.rows.length===2&&v.rows.every(r=>/Ended in Jarvis/.test(r[2])&&/Provider has not confirmed/.test(r[2])&&/not final/.test(r[3]))&&/Provider-reported time is not billed time/.test(v.foot)},
      {name:"neverReported",what:"a call whose end was never seen and never reported: provider duration unknown, elapsed unknown, charge unknown, never zero",
        ok:v=>v&&kpi(v,0).value==="–"&&/No figure reported · 1 call/.test(kpi(v,0).foot)&&kpi(v,1).value==="–"&&/No call end seen in Jarvis/.test(kpi(v,1).foot)&&flat(kpi(v,2).value)==="0of1call"
          &&/1 without a provider receipt/.test(kpi(v,2).foot)&&unknownCharge(v)&&/possibility, not a charge/.test(v.note)
          &&v.rows.length===1&&v.rows[0][1]==="Not seen"&&/No end seen/.test(v.rows[0][2])&&/May still be open/.test(v.rows[0][2])&&v.rows[0][3]==="No figure"&&v.rows[0][4]==="No figure"},
      {name:"partlyReported",what:"one call without a provider figure: the total is a lower bound and one row says No figure",
        ok:v=>v&&kpi(v,0).label==="Provider-reported time, at least"&&flat(kpi(v,0).value)==="3min36s"&&/1 of 2 calls not reported, so a lower bound/.test(kpi(v,0).foot)&&unknownCharge(v)
          &&v.rows.length===2&&v.rows[0][3]==="No figure"&&/3 min 36 s/.test(v.rows[1][3])},
      {name:"orphanUnconfirmed",what:"a provider session the host reported as orphaned, with no receipt: nothing known about its length or charge",
        ok:v=>v&&kpi(v,0).value==="–"&&unknownCharge(v)&&v.rows.length===1&&/Orphaned/.test(v.rows[0][2])&&/Host reported it orphaned, no receipt/.test(v.rows[0][2])},
      {name:"providerConfirmed",what:"the provider confirmed every call: closure confirmed, no may-still-be-open note, and still no amount, since only the Azure bill shows a charge",
        ok:v=>v&&flat(kpi(v,2).value)==="2of2calls"&&/Provider confirmed every call/.test(kpi(v,2).foot)&&/Final · 2 calls/.test(kpi(v,0).foot)&&unknownCharge(v)&&v.note===""
          &&v.rows.length===2&&v.rows.every(r=>/Closed/.test(r[2]))},
      {name:"estimated",what:"priced calls: a period and per-call estimate marked as one, beside the Azure bill's own figure, and no estimate for a call with no provider seconds",
        ok:v=>v&&kpi(v,3).label==="Estimated cost"&&/^(1[.,]27DKK|0[.,]19USD)est\.$/.test(flat(kpi(v,3).value))&&/so far/.test(kpi(v,3).foot)&&/2 of 3 calls priced/.test(kpi(v,3).foot)
          &&kpi(v,4).label==="Actual charge"&&/^1[.,]19DKK$/.test(flat(kpi(v,4).value))&&/Azure bill to 2026-12-25/.test(kpi(v,4).foot)
          &&v.rows.length===3&&v.rows[0][5]==="–"&&/so far/.test(v.rows[1][5])&&/est\./.test(v.rows[2][5])&&/list price, not a charge/.test(v.foot)},
      {name:"olderBackend",what:"a report without Live figures for a dated period: an empty state that says actual usage is unknown and where older undated calls show, and no tiles",
        ok:v=>v&&v.kpis.length===0&&/The server reported no Live calls for this period\.\s*Actual usage is unknown\. Older calls with no recorded date may appear only in All time\./.test(v.text)&&noMoney(v)},
    ];
    // Every asserted read is at the fixtures' own period, so each case is served exactly as the shared file has it. The page's first read, at its default period, is the one that
    // carries a fixture with only its period set to the one asked for (and is not asserted).
    const fixturePeriod="30d",readsAt=()=>usageState.reads.filter(r=>r.period===fixturePeriod);
    measured.live={};
    usageState.name=cases[0].name;
    await press("Usage",".jv-rail");
    await until(()=>wc.executeJavaScript("!!document.querySelector('[role=group][aria-label=\"Usage view\"]')"),"the Usage page");
    await press("Jarvis estimates",'[role=group][aria-label="Usage view"]');
    await press("30 days",'[aria-label="Period"]');
    await until(()=>readsAt().length>=1,"the first read at the fixtures' period");
    await sleep(400);
    for(const c of cases){
      if(c!==cases[0]){
        usageState.name=c.name;
        const before=readsAt().length;
        await press("Refresh usage",".jv-pagehead");
        await until(()=>readsAt().length>before,"a fresh read for "+c.name);
        await sleep(400);
      }
      const seen=await expect("Usage / Jarvis estimates / Live voice, "+c.name+": "+c.what,async()=>{await lv("reveal",panel);return lv("live");},c.ok,12000);
      if(seen){const {text,...kept}=seen;measured.live[c.name]=kept;}
      if(c===cases[0]){
        // The panel was just scrolled to the centre; let any smooth scroll settle before measuring where it is drawn.
        await sleep(500);
        await lv("reveal",panel);
        await sleep(300);
        const placed=await lv("live"),fit=await lv("fit",panel),view=await lv("viewport");
        measured.liveFit={box:placed?.box,fit:fit&&{sw:fit.sw,cw:fit.cw,n:fit.n,outside:fit.outside},view};
        await is("the Live voice panel is drawn inside the window, with content and no sideways overflow",{box:placed?.box,view,fit:fit&&{sw:fit.sw,cw:fit.cw}},
          s=>!!s.box&&s.box.w>0&&s.box.h>0&&s.box.l>=0&&s.box.r<=s.view.w+1&&s.box.b>0&&s.box.t<s.view.h&&s.fit&&s.fit.sw<=s.fit.cw+1);
      }
    }
    measured.usageReads=usageState.reads;
    await is("the synthetic server was asked for each case in turn at the fixtures' period, so what was drawn is what each fixture says",
      [...new Set(readsAt().map(r=>r.name))],names=>names.length===cases.length&&cases.every((c,i)=>names[i]===c.name));
  });

  // A Live call books its usage when it ends, so what Usage shows after End must be read after it. Both steps end a real Live call from the composer with Usage open.
  const pending=v=>!!v&&/Not final, may still grow/.test(v.kpis[0]?.foot??"");
  const confirmed=v=>!!v&&/Provider confirmed every call/.test(v.kpis[2]?.foot??"")&&v.rows.length===2&&v.rows.every(r=>/Closed/.test(r[2]));
  const readsAt30=()=>usageState.reads.filter(r=>r.period==="30d");
  const usageViews='[role=group][aria-label="Usage view"]';
  const startLiveCall=async()=>{
    const starts=live.starts;
    await press("Chat",".jv-rail");
    await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"),"the composer");
    await p("click","Interactive",".jv-mode-switch");
    await pressVoice();
    await until(async()=>live.starts===starts+1&&await wc.executeJavaScript("!!document.querySelector('.jv-ic-voice-controls')"),"the Live call");
  };
  const endAway=async()=>{
    const stops=live.stops;
    await press("End voice and return to typing",".desktop-call .jv-ic-voice-controls");
    await until(async()=>live.stops===stops+1&&await wc.executeJavaScript("document.querySelectorAll('.desktop-call').length===0"),"the call to end");
  };
  const openEstimates=async()=>{
    await until(()=>wc.executeJavaScript("!!document.querySelector('"+usageViews+"')"),"the Usage page");
    await press("Jarvis estimates",usageViews);
    await press("30 days",'[aria-label="Period"]');
  };
  const release=()=>usageState.held.splice(0).forEach(answer=>answer());

  await step("Usage open when a Live call ends: the report is read again, and a read still in flight at the end never replaces it",async()=>{
    azureState.status="unavailable";
    usageState.name="endedUnconfirmed";
    await startLiveCall();
    await press("Usage",".jv-rail");
    await openEstimates();
    await expect("Usage shows the report read while the call was running",async()=>{await lv("reveal",'section[aria-label="Live voice"].is-live');return lv("live");},pending,12000);
    const before=readsAt30().length,azureBefore=azureState.reads.length;
    // A refresh that the server has not answered when the call ends, then End with the server now reporting the provider's confirmation.
    usageState.hold=true;
    await press("Refresh usage",".jv-pagehead");
    await until(()=>readsAt30().length===before+1,"a read that stays unanswered");
    usageState.name="providerConfirmed";
    await endAway();
    await expect("End asked for the report again and Usage shows the fresh one, with the provider's confirmation",async()=>{await lv("reveal",'section[aria-label="Live voice"].is-live');return lv("live");},confirmed,12000);
    release();
    await sleep(800);
    await is("the answer of the read that was in flight at the end arrived late and changed nothing",await lv("live"),confirmed);
    await is("the end caused exactly one new read, of the new state, and never one for the Azure bill",
      {after:readsAt30().slice(before+1).map(r=>r.name),azure:azureState.reads.length-azureBefore},s=>s.after.length===1&&s.after[0]==="providerConfirmed"&&s.azure===0);
  });

  await step("Azure bill open when a Live call ends: one refresh warning that End neither repeats nor answers again, and Jarvis estimates are read fresh afterwards",async()=>{
    azureState.status="stale";
    usageState.name="endedUnconfirmed";
    await startLiveCall();
    await press("Usage",".jv-rail");
    await openEstimates();
    await expect("Jarvis estimates show the report read while the call was running",async()=>{await lv("reveal",'section[aria-label="Live voice"].is-live');return lv("live");},pending,12000);
    const before=readsAt30().length;
    await press("Azure bill",usageViews);
    await expect("the stale Azure bill raises one warning with Refresh, and the header says stale",async()=>({toasts:await lv("toasts",true),chip:await lv("chip")}),
      s=>s.toasts.length===1&&s.toasts[0].text==="The bill could not refresh just now. Showing the last successful read."&&s.toasts[0].actions.join()==="Refresh"&&/^Azure · stale · read /.test(s.chip??""));
    const azure=azureState.reads.length;
    usageState.name="providerConfirmed";
    await endAway();
    await sleep(700);
    await is("End left the very same warning in place: still one, not announced again, and the bill was not read again",
      {toasts:await lv("toasts"),azure:azureState.reads.length-azure,usage:readsAt30().length-before},s=>s.toasts.length===1&&s.toasts[0].kept&&s.azure===0&&s.usage===0);
    await expect("the last Azure cost stays visible after End",
      ()=>wc.executeJavaScript(`document.querySelector('section[aria-label="Cost"] .jv-kpi__value')?.innerText`),
      text=>/^100[.,]00\s*DKK$/.test(text??""));
    // The report read before the end is not what Usage shows on opening again, not even while the fresh read is still in flight.
    usageState.hold=true;
    await openEstimates();
    await until(()=>readsAt30().length===before+1,"the fresh read, not yet answered");
    await sleep(300);
    const early=await lv("live");
    await is("while the fresh read is unanswered, the report read before the call ended is not shown",{pending:pending(early),confirmed:confirmed(early)},s=>!s.pending&&!s.confirmed);
    release();
    await expect("Jarvis estimates show the fresh report once it arrives",async()=>{await lv("reveal",'section[aria-label="Live voice"].is-live');return lv("live");},confirmed,12000);
    await is("the warning went with the Azure view",await lv("toasts"),t=>t.length===0);
    await press("Azure bill",usageViews);
    await sleep(700);
    await is("a failure that lasts is not told a second time on opening Azure again, and the header still says stale",{toasts:await lv("toasts"),chip:await lv("chip")},s=>s.toasts.length===0&&/^Azure · stale · read /.test(s.chip??""));
    const refresh=async(status,fromNotice=false)=>{
      const before=azureState.reads.length;
      azureState.status=status;
      if(fromNotice)await press("Refresh",".jv-feedback-stack");
      else await press("Refresh Azure cost",".jv-pagehead");
      await expect("manual Refresh from "+(fromNotice?"the notice":"the header")+" reads once and shows a "+status+" bill",
        async()=>({reads:azureState.reads.length-before,toasts:await lv("toasts"),chip:await lv("chip")}),
        s=>s.reads===1&&(status==="stale"
          ? /^Azure · stale · read /.test(s.chip??"")&&s.toasts.length===1&&s.toasts[0].actions.join()==="Refresh"
          : /^Azure · read /.test(s.chip??"")&&s.toasts.length===0));
    };
    await refresh("fresh");
    await refresh("stale");
    await refresh("fresh",true);
  });

  await step("Usage open when a Realtime 2.1 call ends: the report is read again once, exactly as for a Live call, and no Live call is involved",async()=>{
    azureState.status="unavailable";
    usageState.name="providerConfirmed";
    voiceModel.value="realtime";
    try{
      const base={realtime:calls.start,stops:calls.stop,live:live.starts,liveStops:live.stops};
      await press("Chat",".jv-rail");
      await until(()=>wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"),"the composer");
      await p("click","Interactive",".jv-mode-switch");
      await pressVoice();
      await until(()=>calls.start===base.realtime+1,"the Realtime call");
      voiceEvent("jarvis.session.ready",{});
      await press("Usage",".jv-rail");
      await openEstimates();
      await sleep(600);
      const before=readsAt30().length,azureBefore=azureState.reads.length;
      await press("End voice and return to typing",".desktop-call .jv-ic-voice-controls");
      await until(()=>calls.stop===base.stops+1,"the Realtime call to end");
      await sleep(800);
      await is("End of the Realtime call ended it through the Realtime stop and asked for the report once, never for the Azure bill, and Live was not started or stopped",
        {stops:calls.stop-base.stops,reads:readsAt30().length-before,azure:azureState.reads.length-azureBefore,live:live.starts-base.live,liveStops:live.stops-base.liveStops},
        s=>s.stops===1&&s.reads===1&&s.azure===0&&s.live===0&&s.liveStops===0);
    }finally{
      voiceModel.value="live";
    }
  });

  console.log("measured "+JSON.stringify(measured));
  console.log("controls "+JSON.stringify(live.controls)+" starts "+live.starts+" stops "+live.stops+" settles "+live.settles+" texts "+live.texts.length);
});
