// Offline, rendered: Live 1.2 as the device's own Voice model, reached through the usual Voice button. The real Electron window (hidden from creation, never shown or focused),
// the real Windows page (src/chat), the real optional-Live preload (window.jarvisLive) and the real Live controller around a SYNTHETIC main process and a SYNTHETIC server: the device's
// Voice settings answer what this script says, the owner:live-* channels answer what this script says, no host, no relay, no account, no network, no paid call. The microphone is an
// oscillator stream that is never played. It proves, on the rendered page and the calls that reach main:
//  - an older server (no Voice model choice) keeps Voice on Realtime 2.1 and the one explicit Live entry;
//  - a device set to Live: the usual Voice button starts exactly one Live call (no Realtime start, no second start), the standalone Live entry is gone, and End ends that call once;
//  - the device switched back to Realtime 2.1 and the app relaunched: the same Voice button starts exactly one Realtime call and never opens Live;
//  - a device set to Live whose server says Live is unavailable, and a Live host that refuses the start: nothing starts, no silent fallback to Realtime, and the page says so and where to change it.
// Not covered: the Settings control itself (scripts/check-voice-settings.cjs), a real host, a real packaged app, audible audio. Build first (vite build) and run: npx electron scripts/check-voice-model.cjs
const {run}=require("./chat-harness.cjs");

const REV="1".repeat(64);
const server={model:"live",liveAvailable:true,offered:true,reads:0};
const profile=()=>{
  const base={scope:"windows",revision:REV,voice:"marin",turnDetectionEagerness:"medium",startupGreetingEnabled:true,noiseReduction:"near_field",interruptResponse:true,speed:1,englishStyle:"natural",
    options:{voices:["marin","cedar"],turnDetectionEagerness:["auto","medium"],noiseReduction:["near_field","off"],speed:{min:0.25,max:1.5,step:0.05},interruptResponse:true,englishStyle:["natural","british_masculine"]},appliesTo:"next_session"};
  if(!server.offered)return base;
  return {...base,voiceModel:server.model,options:{...base.options,voiceModels:[{id:"realtime",available:true},{id:"live",available:server.liveAvailable}]}};
};
const live={starts:0,stops:0,refuse:false};

run({name:"voice-model",native:true,live:true,timeout:240000,workspace:(op,input)=>{
  if(op==="voiceSettings"){server.reads++;return input?.version===3?profile():{refused:{status:404}};}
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
  const counts=()=>({live:live.starts,stops:live.stops,realtime:calls.start});
  const step=async(name,fn)=>{try{await fn();}catch(error){failures.push(name+" threw: "+(error?.message||error));}};
  const openFresh=async()=>{
    await h.reload();
    if(!await wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"))await h.openChat("interactive");
    await h.stubMicrophone();
    await until(async()=>(await dock()).voice,"the Voice button");
  };

  await step("older server",async()=>{
    server.offered=false;
    await h.openChat("interactive");
    await h.stubMicrophone();
    await until(async()=>(await dock()).voice,"the Voice button");
    await expect("a server with no Voice model choice keeps the one explicit Live entry beside Voice",dock,d=>d.entry===1&&d.voice);
    await pressVoice();
    await expect("Voice on that server starts Realtime 2.1 once and never opens Live",async()=>counts(),c=>c.realtime===1&&c.live===0,8000);
    await press("End voice and return to typing");
    await expect("End ends the Realtime call",async()=>calls.stop,n=>n>=1);
  });

  await step("device set to Live: the usual Voice button starts one Live call",async()=>{
    server.offered=true;server.model="live";server.liveAvailable=true;
    const before=counts();
    await openFresh();
    await expect("once the server offers the choice the standalone Live entry is gone and the usual Voice button stays",dock,d=>d.entry===0&&d.voice);
    await is("opening the app or reading the setting starts nothing",{...counts()},c=>c.live===before.live&&c.realtime===before.realtime);
    await pressVoice();
    await until(async()=>live.starts===before.live+1&&(await dock()).liveCall,"the Live call from the usual Voice button");
    send({type:"jarvis.voice.input_text.ready",maxChars:4000});
    await sleep(500);
    await is("one press is one Live start and no Realtime start",counts(),c=>c.live===before.live+1&&c.realtime===before.realtime);
    await press("End voice and return to typing",".jv-dock .jv-ic-voice-controls");
    await expect("End ends that one Live call and the page returns to typing with the Voice button",async()=>({c:counts(),d:await dock()}),s=>s.c.stops===before.stops+1&&!s.d.liveCall&&s.d.voice&&s.d.entry===0);
  });

  await step("device switched back to Realtime and relaunched",async()=>{
    server.model="realtime";
    const before=counts();
    await openFresh();
    await is("relaunching on Realtime starts nothing and still shows no standalone Live entry",{c:counts(),d:await dock()},s=>s.c.live===before.live&&s.c.realtime===before.realtime&&s.d.entry===0);
    await pressVoice();
    await expect("the same Voice button now starts exactly one Realtime call and never opens Live",async()=>counts(),c=>c.realtime===before.realtime+1&&c.live===before.live,8000);
    await press("End voice and return to typing");
    await sleep(300);
  });

  await step("Live chosen but unavailable on the server",async()=>{
    server.model="live";server.liveAvailable=false;
    const before=counts();
    await openFresh();
    await pressVoice();
    await expect("the page says Live is not available and nothing started, and names where to choose Realtime",async()=>p("alert"),a=>a.some(t=>/Live 1\.2 is not available right now\. Nothing started\./.test(t)&&/Settings → Voice/.test(t)));
    await is("no Live start, no Realtime start and no microphone: Jarvis never falls back to Realtime on its own",{c:counts(),mic:await p("mic")},s=>s.c.live===before.live&&s.c.realtime===before.realtime&&s.mic===0);
  });

  await step("Live host refuses the start",async()=>{
    server.model="live";server.liveAvailable=true;live.refuse=true;
    const before=counts();
    await openFresh();
    await pressVoice();
    await expect("the host's refusal is told as Live unavailable with where to change it",async()=>p("alert"),a=>a.some(t=>/Live 1\.2 is not available right now\. Nothing started\./.test(t)&&/Settings → Voice/.test(t)));
    await sleep(500);
    await is("the host was asked once and Realtime was never started in its place",counts(),c=>c.live===before.live+1&&c.realtime===before.realtime);
    live.refuse=false;
  });
});
