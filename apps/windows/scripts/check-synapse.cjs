// Offline: the real preload, chat transport and SSE framing around synthetic data in a hidden window. No account, network, microphone, screen or
// camera is used (the microphone is an oscillator, a shared picture a drawn canvas). Walks the Synapse chat: one layout, a typed question and its
// follow-up, sources and actions from real events, results that move into the header, scrolling, History, the browser, the dividers, the narrow
// layout, themes and finishes, a simulated Realtime call, screen and camera sharing and a simulated Live call.
// Build first (vite build) and run with Electron: npx electron scripts/check-synapse.cjs. SYNAPSE_SHOTS=<folder> keeps a picture of each step.
const {run}=require("./chat-harness.cjs");

const uuid=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const step=(type,n,toolName,messageId,extra={})=>({type,activityId:uuid(n),source:"chat",toolName,messageId,...extra});
const started=(n,tool,message)=>step("tool-call-started",n,tool,message);
const finished=(n,tool,message,outcome="ok")=>step("tool-call-finished",n,tool,message,{outcome});

const seed=[];
[["Remind me what we planned for the weekend.","You planned a cabin weekend with Anna, leaving Friday afternoon."],
 ["Anything about the car?","The car is booked for service on Monday morning."],
 ["What should I pack?","Warm layers, boots, the headlamp and coffee. The forecast is cold in the evenings, so bring a wool sweater too."],
 ["And the dog?","Bring the lead, the bed and food for three days."]].forEach(([question,answer],i)=>{
  const at=new Date(Date.now()-(10-i)*60000).toISOString();
  seed.push({id:String(10+i*2),sessionId:"900",channel:"chat",language:"en",role:"dan",text:question,model:null,interrupted:false,voiceMinutes:0,at,toolCalls:[],attachments:[]});
  seed.push({id:String(11+i*2),sessionId:"900",channel:"chat",language:"en",role:"jarvis",text:answer,model:null,interrupted:false,voiceMinutes:0,at,toolCalls:[],attachments:[]});
});

const voiceModel={value:"realtime"};
const voiceProfile=()=>({scope:"windows",revision:"1".repeat(64),voice:"marin",turnDetectionEagerness:"medium",startupGreetingEnabled:true,noiseReduction:"near_field",interruptResponse:true,speed:1,
  englishStyle:"natural",options:{voices:["marin"],turnDetectionEagerness:["medium"],noiseReduction:["near_field"],speed:{min:0.25,max:1.5,step:0.05},interruptResponse:true,englishStyle:["natural"],
  voiceModels:[{id:"realtime",available:true},{id:"live",available:true}]},appliesTo:"next_session",voiceModel:voiceModel.value,voiceModelShared:true});
const live={starts:0,stops:0,running:false};

run({name:"synapse",width:1360,height:900,seed,live:true,timeout:420000,shots:process.env.SYNAPSE_SHOTS,
  workspace:op=>op==="voiceSettings"?voiceProfile():op==="noteTree"?{directories:[]}:undefined,
  handlers:()=>({
    "owner:live-start":()=>{live.starts++;live.running=true;return {status:"started",mode:"live"};},
    "owner:live-state":()=>({mode:live.running?"live":"idle"}),
    "owner:live-stop":()=>{live.stops++;live.running=false;return {};},
    "owner:live-settle":()=>({verdicts:[],answers:[]}),
    "owner:live-forget":()=>({}),
    "owner:live-control":()=>({status:"nothing_running"}),
    "owner:display-list":()=>[{kind:"screen",id:"screen:1:0",name:"Sample display"}],
    "owner:display-select":()=>({}),
    "owner:prepare-camera":()=>({}),
  })},async h=>{
  const {p,expect,press,until,sleep,rows,make,wc,calls,voiceEvent,receipts}=h;
  const shot=name=>process.env.SYNAPSE_SHOTS?h.shot(name):null;
  const js=code=>wc.executeJavaScript(code);
  const workspace=event=>wc.send("owner:workspace-event",event);
  const feedStep=(event)=>{const {type,...rest}=event;workspace({type:"tool_step",step:type,...rest});};
  const result=(commandId,viewId,title,content)=>workspace({type:"command",expiresAt:Date.now()+15000,
    command:{commandId,operation:"create",viewId,view:{version:1,title,renderer:"text",source:{id:"now",status:"complete"},data:{format:"plain",content}}}});
  const state=()=>js(`(()=>{
    const root=document.querySelector(".jv-chat"),all=s=>[...document.querySelectorAll(s)];
    const seen=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=="hidden";
    return {
      mode:root?.dataset.chatMode,narrow:root?.dataset.narrow??null,reading:root?.dataset.reading??null,
      sources:all(".jv-syn-mod[data-on=true]").map(e=>e.dataset.source),
      running:all(".jv-syn-mod[data-run=true]").map(e=>e.dataset.source),
      status:Object.fromEntries(all(".jv-syn-mod[data-on=true]").map(e=>[e.dataset.source,e.querySelector(".jv-syn-mod__status")?.textContent??""])),
      named:all(".jv-syn-mod .jv-syn-item").map(e=>[e.closest("[data-source]").dataset.source,e.textContent].join(":")),
      items:all(".jv-syn-mod[data-source=notes] .jv-syn-item").map(e=>e.textContent),
      // The label also carries the spoken-only ", running" for screen readers.
      lines:all(".jv-syn-line:not([data-past])").map(e=>e.dataset.state+":"+e.querySelector(".jv-syn-line__label").textContent.trim().replace(/, running$/,"")),
      liveRows:all(".jv-syn-acts .jv-livework__list[aria-label='Work Jarvis is running'] .jv-livework__row").map(e=>e.querySelector(".jv-livework__tool").textContent+":"+e.dataset.phase+":"+(e.querySelector(".jv-livework__stop")?"stop":"")),
      threadLive:all(".jv-chatscroll .jv-livework__row").length,
      windows:all(".jv-syn-win").map(e=>e.getAttribute("aria-label")),
      tray:all(".jv-syn-tray .jv-syn-chip").map(e=>e.textContent.trim()),
      chips:all(".jv-syn-chips .jv-syn-chip").map(e=>e.textContent.trim()),
      nothing:!!document.querySelector(".jv-syn-acts__none"),
      switches:all("button,[role=tab],[role=radio]").filter(e=>/^(Manual|Interactive)$/.test(e.textContent.trim())).length,
      orb:seen(document.querySelector(".jv-syn-orb__box")),
      composer:seen(document.querySelector(".jv-dock textarea")),
      overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth+1,
    };
  })()`);
  async function ask(text){
    const before=rows.length;
    await until(()=>p("type",text),"composer");await sleep(250);
    await press("Send message");
    await until(()=>rows.length>before,"turn accepted");
    return rows.at(-1).id;
  }
  function answer(userId,text,toolCalls){
    rows.find(r=>r.id===userId).toolCalls=toolCalls.map(([tool,outcome="ok",extra],i)=>({id:userId+"0"+i,tool,outcome,taskId:null,...extra}));
    const reply=make("jarvis",text);rows.push(reply);h.send("done",reply);h.close();
  }

  await h.openChat();
  await sleep(1200);
  await expect("One layout: three columns, no Manual or Interactive switch, no sources and nothing running before anything happens",state,
    s=>s.mode==="synapse"&&s.narrow!=="true"&&!s.switches&&!s.sources.length&&!s.lines.length&&!s.windows.length&&s.nothing&&s.orb&&s.composer&&!s.overflow);
  await shot("01-idle-dark-1360");

  // Typed question: the stream and the account's activity feed report the same calls, which are drawn once.
  const first=await ask("What did Anna say about the cabin? Put the key pickup in my calendar.");
  const mail={activityId:uuid(1),itemNames:["Cabin key collection"]};
  const appointment={activityId:uuid(2),itemNames:["Collect the keys"]};
  h.send("tool_activity",started(1,"mail_search",first));
  feedStep(started(1,"mail_search",first));
  await expect("The stream and activity feed show the mail read once, without a guessed title",state,
    s=>s.sources.join()==="mail"&&s.lines.join()==="running:Mail search"&&!s.named.length);
  h.send("tool_activity",{...finished(1,"mail_search",first),...mail});
  feedStep({...finished(1,"mail_search",first),...mail});
  h.send("tool_activity",started(2,"calendar_create_event",first));
  await expect("The returned mail subject stays visible while the event is being created",state,
    s=>s.sources.join()==="calendar,mail"&&s.named.join()==="mail:Cabin key collection"&&s.lines.join()==="ok:Mail search,running:Calendar create event");
  await shot("02-running-dark-1360");
  h.send("tool_activity",{...finished(2,"calendar_create_event",first),...appointment});
  const both=s=>s.named.join()==="calendar:Collect the keys,mail:Cabin key collection"&&s.lines.join()==="ok:Mail search,ok:Calendar create event";
  await expect("Finished calls stay as one named line each",state,s=>both(s)&&!s.running.length&&s.status.mail==="Done");
  h.send("delta",{text:"Anna wrote that the cabin is free from Friday."});
  workspace({type:"ready"});
  result("cmd-cabin","view-cabin","Cabin dates","Friday to Sunday is free.");
  await expect("A pushed result opens beside the conversation and is acknowledged once",async()=>({...await state(),receipts:receipts.length}),
    s=>s.windows.join()==="Cabin dates"&&s.receipts===1);
  // The same delivery twice is acknowledged again and still drawn once.
  result("cmd-cabin","view-cabin","Cabin dates","Friday to Sunday is free.");
  answer(first,"Anna wrote that the cabin is free from Friday, and I added the key pickup.",[["mail_search","ok",mail],["calendar_create_event","ok",appointment]]);
  await sleep(600);
  await expect("Answered: the reply is in the thread, its result once, its sources still lit",async()=>({...await state(),receipts:receipts.length,text:await p("text","I added the key pickup")}),
    s=>s.windows.length===1&&s.sources.join()==="calendar,mail"&&s.text>0&&s.receipts===2&&receipts.every(r=>r.applied===true));
  const delivered=receipts.length;
  await shot("03-answered-dark-1360");

  // Follow-up: the earlier result moves into the header, and the columns show only the new turn's work.
  const second=await ask("And is the Saturday still free?");
  await expect("A follow-up moves the earlier result into a header chip and starts the columns afresh",state,
    s=>s.tray.join()==="Cabin dates"&&!s.windows.length&&!s.sources.length&&!s.lines.length);
  h.send("tool_activity",started(3,"calendar_search",second));h.send("tool_activity",finished(3,"calendar_search",second));
  answer(second,"Yes, Saturday is free all day.",[["calendar_search"]]);
  await expect("The follow-up lights only what it used, in the same conversation",async()=>({...await state(),turns:(await p("turns")).map(t=>t.text)}),
    s=>s.sources.join()==="calendar"&&s.lines.join()==="ok:Calendar search"&&s.turns.some(t=>t.includes("What did Anna say"))&&s.turns.some(t=>t.includes("Saturday is free all day")));
  await shot("04-followup-dark-1360");
  await js(`document.querySelector(".jv-syn-tray .jv-syn-chip").click()`);
  await expect("The header chip brings the earlier result back without a second delivery",async()=>({...await state(),receipts:receipts.length}),
    s=>s.windows.join()==="Cabin dates"&&!s.tray.length&&s.receipts===delivered);
  for(const [label,want] of [["Pin Cabin dates",true],["Unpin Cabin dates",false]]){
    await press(label);
    await expect("Pin toggles: "+label,()=>js(`document.querySelector('.jv-syn-win [aria-pressed]')?.getAttribute("aria-pressed")`),v=>v===String(want));
  }
  await press("Minimise Cabin dates");
  await expect("Minimise sends it to the header",state,s=>s.tray.join()==="Cabin dates"&&!s.windows.length);
  await js(`document.querySelector(".jv-syn-tray .jv-syn-chip").click()`);await sleep(300);

  // Scrolling back reads older turns under the faded orb; "Back to now" returns.
  await js(`(()=>{const el=document.querySelector(".jv-chatscroll");el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,deltaY:-400}));el.scrollTop=0;el.dispatchEvent(new Event("scroll"));})()`);
  await expect("Scrolling up marks the older turns as being read and offers Back to now",async()=>({...await state(),now:await js(`!!document.querySelector(".jv-syn-now")`)}),
    s=>s.reading==="true"&&s.now);
  await shot("05-reading-dark-1360");
  await js(`document.querySelector(".jv-syn-now").click()`);
  await expect("Back to now returns to the newest turn",async()=>({...await state(),bottom:await js(`(()=>{const el=document.querySelector(".jv-chatscroll");return el.scrollHeight-el.scrollTop-el.clientHeight;})()`)}),
    s=>s.reading===null&&s.bottom<8,8000);
  await expect("History still lists every exchange",()=>h.inHistory("return b.length;"),n=>n===6);

  // The browser takes the full width and brings the same conversation and results back.
  await press("Show browser");
  await expect("Show browser opens the shared browser with a compact summary of the conversation",
    ()=>js(`({panel:!!document.querySelector("#chat-side-panel")?.getClientRects().length,compact:!!document.querySelector(".jv-ic-compact")?.getClientRects().length})`),
    s=>s.panel&&s.compact,8000);
  await shot("06-browser-dark-1360");
  await press("Hide browser");
  await expect("Hide browser returns the columns with the result still beside the conversation",state,s=>s.windows.join()==="Cabin dates"&&s.sources.join()==="calendar"&&s.composer,8000);

  // Dividers: keyboard resizing that survives a reload.
  const widths=()=>js(`[...document.querySelectorAll(".jv-syn-divider")].map(e=>Number(e.getAttribute("aria-valuenow")))`);
  const before=await widths();
  await js(`document.querySelector('.jv-syn-divider[data-side=left]').focus()`);await h.key("Right");await h.key("Right");
  await js(`document.querySelector('.jv-syn-divider[data-side=right]').focus()`);await h.key("Left");
  const after=await widths();
  await expect("Arrow keys resize each side column",async()=>after,w=>w[0]===before[0]+20&&w[1]===before[1]+10,0);
  await h.reload();
  if(!await js(`!!document.querySelector(".jv-dock textarea")`))await h.openChat();
  await sleep(1000);
  await expect("The column widths are remembered after a reload",widths,w=>Math.abs(w[0]-after[0])<=1&&Math.abs(w[1]-after[1])<=1);
  await js(`document.querySelector('.jv-syn-divider[data-side=left]').focus()`);await h.key("Enter");
  await js(`document.querySelector('.jv-syn-divider[data-side=right]').dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))`);
  await expect("Enter and double click reset a column",widths,w=>w[0]===before[0]&&w[1]===before[1]);
  await expect("After a reload the saved exchange still shows its sources and calls",state,s=>s.sources.join()==="calendar"&&s.lines.join()==="ok:Calendar search");
  await h.pickExchange(1);
  await expect("History reopens the exact mail and event without another send",state,s=>both(s)&&calls.send===2);
  await h.pickExchange(0);
  await expect("Returning to the latest question drops both earlier titles",state,s=>!s.named.length&&s.lines.join()==="ok:Calendar search");

  // Widths and themes.
  await h.resize(1024,768);
  await expect("1024 wide keeps three columns without overflow",state,s=>s.narrow!=="true"&&s.orb&&s.composer&&!s.overflow);
  await shot("07-dark-1024");
  await h.resize(800,700);
  await expect("Narrow: one column with the sources and actions behind two buttons",async()=>({...await state(),toggles:await js(`document.querySelectorAll(".jv-syn-toggle").length`)}),
    s=>s.narrow==="true"&&s.toggles===2&&s.composer&&!s.overflow);
  await shot("08-narrow-800");
  await press("Sources",".jv-chat");
  await expect("Narrow: Sources opens as a drawer",()=>js(`!!document.querySelector(".jv-syn-mods.jv-syn-drawer")?.getClientRects().length`),v=>v);
  await shot("09-narrow-sources");
  await press("Actions",".jv-chat");
  await expect("Narrow: Actions opens as a drawer instead",()=>js(`({a:!!document.querySelector(".jv-syn-acts.jv-syn-drawer")?.getClientRects().length,s:!!document.querySelector(".jv-syn-mods")})`),v=>v.a&&!v.s);
  await shot("10-narrow-actions");
  await press("Actions",".jv-chat");
  await h.resize(1360,900);
  const theme=async(mode,name)=>{await js(`document.documentElement.dataset.theme=${JSON.stringify(mode)};document.documentElement.dataset.jvTheme=${JSON.stringify(name)};`);await sleep(600);};
  await theme("light","orange");await shot("11-light-1360");
  await theme("light","teal");await shot("12-teal-light-1360");
  await theme("dark","blue");await shot("13-blue-dark-1360");
  await theme("dark","orange");
  // Glass and frost, set the way Appearance sets them, reach both side columns.
  const finish=()=>js(`[".jv-syn-mod[data-on=true]",".jv-syn-line"].map(s=>{const c=getComputedStyle(document.querySelector(s));return c.backgroundColor+"|"+c.backdropFilter;})`);
  const setFinish=value=>js(`for(const k of ["--finish-glass","--finish-frost"])document.documentElement.style.setProperty(k,${JSON.stringify(value)});`);
  await setFinish("0");await sleep(300);
  const solid=await finish();
  await setFinish("1");await sleep(300);
  await expect("Glass and frost settings change both side columns",finish,clear=>clear.every((value,i)=>value!==solid[i]&&!value.includes("|blur(0px)")));
  await shot("14-full-glass-1360");
  await js(`for(const k of ["--finish-glass","--finish-frost"])document.documentElement.style.removeProperty(k);`);

  // Simulated Realtime call from the orb.
  await h.stubMicrophone();
  await js(`document.querySelector(".jv-syn-orb__button").click()`);
  await expect("The orb starts one call",async()=>calls.start,n=>n===1,8000);
  voiceEvent("jarvis.session.ready");
  await expect("The call shows Voice as live on the left",state,s=>s.sources.includes("voice")&&s.status.voice==="Live");
  const spokenQuestion=make("dan","Did Anna mention the keys?",{channel:"voice",sessionId:"901"});
  rows.push(spokenQuestion);
  const spoken=(type,extra)=>feedStep({type,activityId:uuid(20),source:"voice",messageId:spokenQuestion.id,toolName:"mail_search",...extra});
  spoken("tool-call-started");
  await expect("Spoken work lights its source by name",state,s=>s.running.includes("mail")&&s.lines.includes("running:Mail search"));
  spoken("tool-call-finished",{outcome:"ok"});spoken("tool-call-finished",{outcome:"ok"});
  voiceEvent("jarvis.voice.input_transcript.completed",{itemId:"v1",eventId:"e1",transcript:"Did Anna mention the keys?"});
  await expect("Spoken words join the same conversation, and the spoken call stays one line",async()=>({...await state(),said:await p("text","Did Anna mention the keys?")}),
    s=>s.said>0&&s.lines.filter(l=>l.endsWith("Mail search")).join()==="ok:Mail search");
  await shot("15-call-dark-1360");
  await js(`document.querySelector(".jv-syn-orb__button").click()`);
  await expect("The orb ends the call without starting another",async()=>({...calls,...await state()}),s=>s.stop===1&&s.start===1&&!s.sources.includes("voice"),8000);

  // Screen and camera shares appear as sources while shared.
  await js(`(()=>{const canvas=document.createElement("canvas");canvas.width=640;canvas.height=360;const g=canvas.getContext("2d");
    window.__paint=setInterval(()=>{g.fillStyle="#3b7a57";g.fillRect(0,0,640,360);},100);window.__tracks=[];
    const capture=()=>{const s=canvas.captureStream(10);window.__tracks.push(s.getVideoTracks()[0]);return s;};
    const media=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async c=>c?.video?capture():media(c);
    navigator.mediaDevices.getDisplayMedia=async()=>{const s=capture();s.getVideoTracks()[0].getSettings=()=>({displaySurface:"monitor",deviceId:"screen:1:0"});return s;};return true;})()`);
  const share=async label=>{await js(`document.querySelector(".jv-dock__plus").click()`);await sleep(250);
    await js(`[...document.querySelectorAll(".jv-dock__menu [role=menuitem]")].find(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`);};
  await share("Share entire screen");
  await expect("A shared screen is a source, sent per message outside a call",state,s=>s.sources.includes("screen")&&s.status.screen==="Per message",10000);
  const overlap=()=>js(`(()=>{const box=s=>document.querySelector(s)?.getBoundingClientRect();
    const meets=(a,b)=>!!a&&!!b&&a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom;
    const preview=box(".share-preview");
    return {shown:!!preview,actions:meets(preview,box(".jv-syn-acts")),rows:[...document.querySelectorAll(".jv-syn-mod")].filter(row=>meets(preview,row.getBoundingClientRect())).length,
      composer:meets(preview,box(".jv-dock"))};})()`);
  await expect("The share preview docks under the sources without covering them, the actions or the composer",overlap,o=>o.shown&&!o.actions&&!o.rows&&!o.composer,10000);
  await shot("16-screen-shared");
  await press("Stop sharing");
  await expect("Stopping the share closes the source and gives the column its room back",async()=>({...await state(),room:await js(`document.querySelector(".jv-syn-mods").style.getPropertyValue("--syn-preview")`)}),s=>!s.sources.includes("screen")&&!s.room);
  await share("Live camera");
  await expect("A live camera is a source",state,s=>s.sources.includes("camera"),10000);
  await press("Stop sharing");
  await expect("Stopping the camera closes the source and ends every track",async()=>({...await state(),tracks:await js("window.__tracks.map(t=>t.readyState)")}),
    s=>!s.sources.includes("camera")&&s.tracks.every(t=>t==="ended"));

  // Simulated Live call: its work list and the account's activity feed, with PC control left to the existing host.
  voiceModel.value="live";
  await js(`window.dispatchEvent(new Event("focus"))`);await sleep(500);
  await js(`document.querySelector(".jv-syn-orb__button").click()`);
  await expect("The orb starts one Live call",async()=>({...live,realtime:calls.start}),s=>s.starts===1&&s.realtime===1,8000);
  await sleep(500);
  const work=(phase,fields)=>wc.send("owner:live-event",{type:"live.work",phase,...fields});
  work("started",{callId:"call_ask",delegationId:"del_1",tool:"ask_jarvis"});
  const voiceQuestion=make("dan","Find the cabin note",{channel:"voice",sessionId:"902"});
  rows.push(voiceQuestion);
  const noteStep=(type,n,toolName,extra)=>feedStep({type,activityId:uuid(n),source:"voice",messageId:voiceQuestion.id,toolName,...extra});
  noteStep("tool-call-started",30,"vault_search");
  noteStep("tool-call-started",31,"vault_read");
  await expect("A Live call shows its own work once, beside the conversation with its stop, and lights the source of what Jarvis looks up",state,
    s=>s.running.includes("notes")&&s.liveRows.join()==="ask_jarvis:running:stop"&&!s.threadLive&&!s.lines.some(l=>l.includes("Ask jarvis"))&&s.lines.includes("running:Vault search"));
  noteStep("tool-call-finished",31,"vault_read",{outcome:"ok",itemNames:["Cabin trip"]});
  await expect("The actual note appears while a second step is running",state,s=>s.running.includes("notes")&&s.items.join("|")==="Cabin trip");
  await shot("17-live-call");
  noteStep("tool-call-finished",30,"vault_search",{outcome:"ok",itemNames:["Cabin trip"]});
  work("finished",{callId:"call_ask",delegationId:"del_1",outcome:"answered"});
  await expect("Finished Live work stops reading as running",state,s=>!s.running.includes("notes")&&!s.lines.some(l=>l.startsWith("running:"))&&!s.liveRows.some(r=>r.includes(":running:")));
  await js(`document.querySelector(".jv-syn-orb__button").click()`);
  await expect("The orb ends the Live call",async()=>live.stops,n=>n>=1,8000);
  const remote=make("dan","Read the cabin update on my phone",{channel:"voice",sessionId:"903"});
  rows.push(remote);
  const read={activityId:uuid(32),source:"voice",messageId:remote.id,toolName:"mail_search"};
  feedStep({...read,type:"tool-call-started"});
  await expect("An iPhone call lights its own mail step while Windows has no call",state,
    s=>s.running.join()==="mail"&&!s.sources.includes("voice")&&s.named.length===0);
  feedStep({...read,type:"tool-call-finished",outcome:"ok",itemNames:["Cabin update"]});
  await expect("Windows shows the title returned to iPhone without starting a call",state,
    s=>s.named.join()==="mail:Cabin update"&&s.lines.join()==="ok:Mail search");
  await expect("No duplicate sends, deliveries or call starts across the whole journey",async()=>({send:calls.send,steer:calls.steer,receipts:receipts.length,start:calls.start,live:live.starts}),
    s=>s.send===2&&s.steer===0&&s.receipts===delivered&&s.start===1&&s.live===1,0);

  // Reopened after a reload, saved partial bookings keep their receipt in the columns and in the earlier reply's folded header.
  const booked=(id,extra)=>[{id:id+"90",tool:"calendar_create_event",outcome:"error",status:"partial",...extra},{id:id+"91",tool:"calendar_search",outcome:"ok"}];
  // Reopen the original two typed questions from an independent history snapshot.
  rows.splice(rows.indexOf(spokenQuestion));
  rows.find(r=>r.id===first).toolCalls=booked(first,{outcomeUnknown:true});
  rows.find(r=>r.id===second).toolCalls=booked(second);
  // A note from another stream stands alone in the transcript; the question's saved work stays in the columns.
  rows.push(make("jarvis","Leave at nine to make the cabin.",{channel:"voice"}));
  await h.reload();
  if(!await js(`!!document.querySelector(".jv-dock textarea")`))await h.openChat();
  await expect("A reopened partial booking stays partial in the columns and the earlier reply, never Done",
    async()=>({...await state(),folded:await js(`[...document.querySelectorAll(".jv-thread .jv-ic-insights__toggle[aria-expanded=false]")].map(e=>e.textContent)`)}),
    s=>s.status.calendar==="Partially completed"&&s.lines.join()==="partial:Calendar create event,ok:Calendar search"&&
      s.folded.some(text=>text.includes("Partially completed · Some unconfirmed")),10000);
  await shot("18-reopened-partial");
});
