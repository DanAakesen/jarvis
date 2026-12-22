// Offline, rendered: Live 1.2 as the device's own Voice model, reached through the usual Voice button. The real Electron window (hidden from creation, never shown or focused),
// the real Windows page (src/chat), the real Live host preload (window.jarvisLive) and the real Live controller around a SYNTHETIC main process and a SYNTHETIC server: the device's
// Voice settings answer what this script says, the owner:live-* channels answer what this script says, no host, no relay, no account, no network, no paid call. The microphone is an
// oscillator stream that is never played. It proves, on the rendered page and the calls that reach main:
//  - an older server (it refuses the version 3 voice read with its legacy unsupported-version error) keeps Voice on Realtime 2.1, with no standalone Live button, also when it appears mid-session;
//    the call it starts is labelled "Realtime 2.1 (available choice)", nothing is saved and the label leaves with the call;
//  - a device set to Live: the usual Voice button starts exactly one Live call (no Realtime start, no second start, one microphone start even for a double press), there is no standalone Live
//    button, and End ends that call once;
//  - every press reads the device's Voice model again (fresh, version 3, Windows scope): switching the model between presses, without relaunching, applies from the next press;
//  - the device switched back to Realtime 2.1 and the app relaunched: the same Voice button starts exactly one Realtime call and never opens Live;
//  - a server that rolls back mid-call leaves the running Live call alone, and another device taking the one Live call ends it with a plain notice, never a connection problem;
//  - a read that cannot be confirmed (missing route, server error, offline, no answer, malformed answer) starts nothing and never falls back to either provider; the next press recovers;
//  - a device set to Live whose server says Live is unavailable, and a Live host that refuses the start: nothing starts, no silent fallback to Realtime, and the page says so and where to change it.
// Not covered: the Settings control itself (scripts/check-voice-settings.cjs), a real host, a real packaged app, audible audio. Build first (vite build) and run: npx electron scripts/check-voice-model.cjs
const {run}=require("./chat-harness.cjs");

const REV="1".repeat(64);
const LEGACY="version must be 1 or 2, and version 2 requires scope=windows";
const server={model:"live",liveAvailable:true,mode:"offered",inputs:[],saves:0};
const profile=()=>{
  const base={scope:"windows",revision:REV,voice:"marin",turnDetectionEagerness:"medium",startupGreetingEnabled:true,noiseReduction:"near_field",interruptResponse:true,speed:1,englishStyle:"natural",
    options:{voices:["marin","cedar"],turnDetectionEagerness:["auto","medium"],noiseReduction:["near_field","off"],speed:{min:0.25,max:1.5,step:0.05},interruptResponse:true,englishStyle:["natural","british_masculine"]},appliesTo:"next_session"};
  return {...base,voiceModel:server.model,options:{...base.options,voiceModels:[{id:"realtime",available:true},{id:"live",available:server.liveAvailable}]}};
};
// What the synthetic server answers to the version 3 voice read, by mode.
const answer=()=>{
  switch(server.mode){
    case "offered":return profile();
    case "legacy":return {refused:{status:400,message:LEGACY}};
    case "missing":return {refused:{status:404}};
    case "error":return {refused:{status:500}};
    case "offline":throw new Error("offline");
    case "hang":return new Promise(()=>{});
    case "malformed":return {scope:"windows",revision:REV};
  }
};
const live={starts:0,stops:0,refuse:false};

run({name:"voice-model",native:true,live:true,timeout:300000,workspace:(op,input)=>{
  if(op==="voiceSettings"){server.inputs.push(input);return input?.version===3?answer():{refused:{status:404}};}
  if(op==="saveVoiceSettings"){server.saves++;return {refused:{status:500}};}
  return undefined;
},handlers:()=>({
  "owner:live-start":()=>{live.starts++;if(live.refuse)return {status:"refused",unavailable:true};live.running=true;return {status:"started",mode:"live"};},
  "owner:live-state":()=>({mode:live.running?"live":"idle"}),
  "owner:live-stop":()=>{live.stops++;live.running=false;return {};},
  "owner:live-control":()=>({status:"nothing_running"}),
  "owner:live-settle":()=>({verdicts:[],answers:[]}),
  "owner:live-text":()=>({status:"unconfirmed"}),
  "owner:live-forget":()=>({}),
})},async h=>{
  const {p,expect,press,until,sleep,wc,calls,failures}=h;
  const is=(label,value,ok)=>expect(label,async()=>value,ok,0);
  const send=event=>wc.send("owner:live-event",event);
  const dock=()=>wc.executeJavaScript(`({entry:[...document.querySelectorAll('.jv-dock button')].filter(b=>b.getAttribute('aria-label')==='Start a Live call').length,
    voice:!!document.querySelector('.jv-dock [data-slot=voice]'),liveCall:!!document.querySelector('.jv-ic-voice-controls')})`);
  const pressVoice=async()=>{await wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");};
  // Two clicks in the same tick on the same button: one user press that lands twice must still be one start.
  const doublePress=async()=>{await wc.executeJavaScript("(()=>{const b=document.querySelector('.jv-dock [data-slot=voice]');b.click();b.click();})()");};
  const counts=()=>({live:live.starts,stops:live.stops,realtime:calls.start});
  const step=async(name,fn)=>{try{await fn();}catch(error){failures.push(name+" threw: "+(error?.message||error));}};
  const openFresh=async()=>{
    await h.reload();
    if(!await wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"))await h.openChat("interactive");
    await h.stubMicrophone();
    await until(async()=>(await dock()).voice,"the Voice button");
  };
  const endCall=async()=>{await press("End voice and return to typing");await sleep(300);};

  await step("older server",async()=>{
    server.mode="legacy";
    await h.openChat("interactive");
    await h.stubMicrophone();
    await until(async()=>(await dock()).voice,"the Voice button");
    await expect("a server with no Voice model choice shows the one Voice button and no standalone Live button",dock,d=>d.entry===0&&d.voice);
    await pressVoice();
    await expect("Voice on that server starts Realtime 2.1 once and never opens Live",async()=>counts(),c=>c.realtime===1&&c.live===0,8000);
    await is("the older server's refusal was asked for the Windows scope at version 3, fresh, and nothing else was tried",server.inputs.at(-1),i=>i?.version===3&&i?.fresh===true);
    await expect("the call says which model started: Realtime 2.1 as the available choice, never an unlabelled Realtime",async()=>wc.executeJavaScript("document.body.innerText"),t=>/Realtime 2\.1 \(available choice\)/.test(t),8000);
    await is("pressing Voice saved nothing, so the server's own choice is not overwritten",server.saves,n=>n===0);
    await press("End voice and return to typing");
    await expect("End ends the Realtime call",async()=>calls.stop,n=>n>=1);
    await expect("the label leaves with the call",async()=>wc.executeJavaScript("document.body.innerText"),t=>!/Realtime 2\.1 \(available choice\)/.test(t),8000);
  });

  await step("device set to Live: the usual Voice button starts one Live call",async()=>{
    server.mode="offered";server.model="live";server.liveAvailable=true;
    const before=counts();
    await openFresh();
    await expect("with the choice offered the usual Voice button is there and there is still no standalone Live button",dock,d=>d.entry===0&&d.voice);
    await is("opening the app or reading the setting starts nothing",{...counts()},c=>c.live===before.live&&c.realtime===before.realtime);
    await doublePress();
    await until(async()=>live.starts===before.live+1&&(await dock()).liveCall,"the Live call from the usual Voice button");
    send({type:"jarvis.voice.input_text.ready",maxChars:4000});
    await sleep(500);
    await is("one press is one Live start, one microphone start and no Realtime start, even when the click lands twice",{c:counts(),mic:await p("mic")},s=>s.c.live===before.live+1&&s.c.realtime===before.realtime&&s.mic===1);
    await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");
    await expect("End ends that one Live call and the page returns to typing with the Voice button",async()=>({c:counts(),d:await dock()}),s=>s.c.stops===before.stops+1&&!s.d.liveCall&&s.d.voice&&s.d.entry===0);
  });

  await step("a rolled-back server never touches a running Live call, and another device taking the one Live call ends it with a notice, not an error",async()=>{
    server.mode="offered";server.model="live";server.liveAvailable=true;
    const before=counts();
    await openFresh();
    await pressVoice();
    await until(async()=>live.starts===before.live+1&&(await dock()).liveCall,"the Live call");
    send({type:"jarvis.voice.input_text.ready",maxChars:4000});
    // The server now answers like the older version. A running call is not read again, ended or swapped: Live is still the call, and Realtime is never started.
    server.mode="legacy";
    await sleep(800);
    await is("the call stays Live and nothing was stopped or started",{c:counts(),d:await dock()},s=>s.c.live===before.live+1&&s.c.stops===before.stops&&s.c.realtime===before.realtime&&s.d.liveCall);
    live.running=false;
    send({type:"live.ended",reason:"replaced"});
    await expect("the page says where the call went, in plain words",async()=>wc.executeJavaScript("document.body.innerText"),t=>/Live moved to your other device, so this call ended here\./.test(t),8000);
    await is("that is not a connection problem",await p("alert"),a=>!a.some(t=>/Live moved|Connection problem/.test(t)));
    await expect("the page is back to typing and the Voice button, with no Realtime start in the call's place",async()=>({c:counts(),d:await dock()}),s=>!s.d.liveCall&&s.d.voice&&s.c.realtime===before.realtime);
    server.mode="offered";
  });

  await step("device switched back to Realtime and relaunched",async()=>{
    server.model="realtime";
    const before=counts();
    await openFresh();
    await is("relaunching on Realtime starts nothing and still shows no standalone Live entry",{c:counts(),d:await dock()},s=>s.c.live===before.live&&s.c.realtime===before.realtime&&s.d.entry===0);
    await doublePress();
    await expect("the same Voice button now starts exactly one Realtime call and never opens Live",async()=>counts(),c=>c.realtime===before.realtime+1&&c.live===before.live,8000);
    await sleep(500);
    await is("that press was one microphone start",await p("mic"),n=>n===1);
    await endCall();
  });

  await step("the model is read again on every press, so a switch applies to the next call without relaunching",async()=>{
    server.mode="offered";server.model="realtime";server.liveAvailable=true;
    await openFresh();
    const reads=()=>server.inputs.length;
    const r0=reads(),c0=counts();
    await pressVoice();
    await expect("Realtime selected: the press starts Realtime once",async()=>counts(),c=>c.realtime===c0.realtime+1&&c.live===c0.live,8000);
    await endCall();
    server.model="live";
    await pressVoice();
    await until(async()=>live.starts===c0.live+1&&(await dock()).liveCall,"the Live call after the model was switched on the server");
    await is("the very next press used the new model (Live), no Realtime start in its place",counts(),c=>c.realtime===c0.realtime+1&&c.live===c0.live+1);
    await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");
    await sleep(300);
    server.model="realtime";
    await pressVoice();
    await expect("switching back applies at the next press too",async()=>counts(),c=>c.realtime===c0.realtime+2&&c.live===c0.live+1,8000);
    await endCall();
    await is("each press read the device's setting fresh at version 3 for the Windows scope",{n:reads()-r0,all:server.inputs.slice(r0).every(i=>i?.version===3&&i?.fresh===true)},s=>s.n>=3&&s.all);
  });

  for(const mode of ["missing","error","offline","hang","malformed"]){
    await step("a read that cannot be confirmed ("+mode+") starts nothing",async()=>{
      server.mode=mode;server.model="live";server.liveAvailable=true;
      const before=counts();
      await openFresh();
      await pressVoice();
      await expect("the page says nothing started and why ("+mode+")",async()=>p("alert"),a=>a.some(t=>/Could not check which Voice model this device uses\. Nothing started\./.test(t)),8000);
      await is("no Live start, no Realtime start and no microphone: no silent fallback to either provider ("+mode+")",{c:counts(),mic:await p("mic")},s=>s.c.live===before.live&&s.c.realtime===before.realtime&&s.mic===0);
      server.mode="offered";
      await pressVoice();
      await until(async()=>live.starts===before.live+1&&(await dock()).liveCall,"the Live call once the server answers again ("+mode+")");
      await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");
      await sleep(300);
    });
  }

  await step("Live chosen but unavailable on the server",async()=>{
    server.mode="offered";server.model="live";server.liveAvailable=false;
    const before=counts();
    await openFresh();
    await pressVoice();
    await expect("the page says Live is not available and nothing started, and names where to choose Realtime",async()=>p("alert"),a=>a.some(t=>/Live 1\.2 is not available right now\. Nothing started\./.test(t)&&/Settings → Voice/.test(t)));
    await is("no Live start, no Realtime start and no microphone: Jarvis never falls back to Realtime on its own",{c:counts(),mic:await p("mic")},s=>s.c.live===before.live&&s.c.realtime===before.realtime&&s.mic===0);
  });

  await step("Live host refuses the start",async()=>{
    server.mode="offered";server.model="live";server.liveAvailable=true;live.refuse=true;
    const before=counts();
    await openFresh();
    await pressVoice();
    await expect("the host's refusal is told as Live unavailable with where to change it",async()=>p("alert"),a=>a.some(t=>/Live 1\.2 is not available right now\. Nothing started\./.test(t)&&/Settings → Voice/.test(t)));
    await sleep(500);
    await is("the host was asked once and Realtime was never started in its place",counts(),c=>c.live===before.live+1&&c.realtime===before.realtime);
    live.refuse=false;
  });
});
