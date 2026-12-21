// Offline: Ask Jarvis dictation on Home and in Chat, in Manual and Interactive. While dictating, the Dock's trailing button is Send
// (not Voice): Send and Enter finish the dictation and submit the final transcript once through the normal send path; Stop alone only
// finishes for review; Cancel drops it. A real Electron window created hidden and offscreen (see chat-harness.cjs), the real preload and the
// real chat transport, a synthetic chat server and SYNTHETIC dictation events (the main process never starts Windows dictation or a
// microphone). Everything is driven through the page's DOM: no native input, no window focus, no foreground, no live audio, network or model.
// Screenshots: CHAT_SHOTS or ./chat-shots. Build first, then: npx electron scripts/check-dictation-send.cjs
const {run}=require("./chat-harness.cjs");

const minute=60000,now=Date.now();
const row=(id,role,text,ms)=>({id:String(id),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:new Date(now-ms).toISOString(),toolCalls:[],attachments:[]});
const seed=[row(1,"dan","What is on tonight?",50*minute),row(2,"jarvis","Dinner at seven and nothing else.",49*minute)];

const starts=[],stops=[];
let stopFails=false;

run({name:"dictation-send",seed,shots:process.env.CHAT_SHOTS,timeout:420000,
  handlers:()=>({
    "owner:dictation-start":(id)=>{starts.push(id);return {};},
    "owner:dictation-stop":(id,accept)=>{stops.push([id,accept]);if(stopFails){stopFails=false;throw new Error("Windows dictation stopped.");}return {};},
  })},async h=>{
  const {p,expect,until,press,sleep,wc,calls}=h;
  const ev=js=>wc.executeJavaScript(js);
  const emit=(id,type,text="")=>wc.send("owner:dictation-event",{id,type,text});
  // The draft through the page's own setter, as the probe does, but without moving focus.
  const draft=(text,start,end)=>ev(`(()=>{const f=document.querySelector(".jv-dock textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(f,${JSON.stringify(text)});f.dispatchEvent(new Event("input",{bubbles:true}));${start==null?"":`f.setSelectionRange(${start},${end});f.dispatchEvent(new Event("select",{bubbles:true}));`}return true})()`);
  const enter=()=>ev(`(()=>{const f=document.querySelector(".jv-dock textarea");f.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));return true})()`);
  const field=()=>p("field");
  const buttons=()=>ev(`[...document.querySelectorAll(".jv-dock button")].map(b=>({label:b.ariaLabel,slot:b.dataset.slot||"",off:b.disabled}))`);
  const where=()=>ev(`document.querySelector(".jv-home")?"home":document.querySelector(".jv-chat")?"chat":"other"`);
  const alerts=()=>ev(`[...document.querySelectorAll(".jv-dock .composer-sync,.jv-dock [role=alert],.composer-sync")].map(e=>e.textContent.trim())`);
  const userRows=()=>h.rows.filter(r=>r.role==="dan").map(r=>r.text);
  const startDictation=async label=>{
    const before=starts.length;
    await h.press("Start dictation");
    await until(async()=>starts.length>before,label+": dictation started");
    await expect(label+": dictating (read-only field, Listening)",field,f=>f&&f.readOnly);
    return starts.at(-1);
  };
  const finishTurn=text=>{const reply=h.make("jarvis",text);h.rows.push(reply);h.send("done",reply);h.close();};
  const idle=async()=>{await expect("composer idle",async()=>({f:await field(),b:await buttons()}),s=>s.f&&!s.f.readOnly&&s.b.some(b=>b.label==="Start dictation"),8000);};

  async function chatScenarios(mode){
    const tag=mode+" Chat: ";
    // 1. Send during dictation: Voice is gone, Send is on; the final text (not the interim) is sent once.
    await until(()=>p("type",""),"clear");await sleep(300);
    let sent=calls.send,id=await startDictation(tag+"send");
    emit(id,"partial","plan the wee");
    await expect(tag+"interim shows and the trailing button is Send, not Voice",async()=>({f:await field(),b:await buttons()}),
      s=>s.f.value.includes("plan the wee")&&s.b.some(b=>b.slot==="send"&&b.label==="Send message"&&!b.off)&&!s.b.some(b=>b.slot==="voice"&&!b.off)&&s.b.some(b=>b.label==="Cancel dictation")&&s.b.some(b=>b.label==="Use dictation text"));
    if(mode==="interactive")await h.shot("17-dictation-send-chat-interactive");else await h.shot("18-dictation-send-chat-manual");
    const stopsBefore=stops.length;
    await press("Send message",".jv-dock");await press("Send message",".jv-dock");await enter();
    await expect(tag+"three presses ask the main process to finish once, and nothing is sent from the interim",async()=>({stops:stops.slice(stopsBefore),send:calls.send}),
      s=>s.stops.length===1&&s.stops[0][0]===id&&s.stops[0][1]===true&&s.send===sent);
    emit(id,"final","plan the weekend trip");
    await expect(tag+"the final transcript is sent once, never the interim",async()=>({send:calls.send,rows:userRows()}),s=>s.send===sent+1&&s.rows.at(-1)==="plan the weekend trip"&&!s.rows.some(t=>t.includes("wee ")||t==="plan the wee"));
    emit(id,"final","plan the weekend trip");emit(id,"partial","again");emit(id,"final","something else");await sleep(500);
    await expect(tag+"late and duplicate events send nothing more",async()=>({send:calls.send,field:(await field()).value}),s=>s.send===sent+1);
    finishTurn("Noted.");await sleep(300);await idle();

    // 2. Enter alone finishes and submits too; the existing draft and the caret decide where the words go.
    await until(()=>p("type",""),"clear");await sleep(300);
    await draft("Plan: Thanks",6,6);await sleep(250);
    sent=calls.send;id=await startDictation(tag+"enter");
    emit(id,"partial","the quiet");
    await enter();
    emit(id,"final","the quiet evening");
    await expect(tag+"Enter submits the draft with the dictated words at the caret, once",async()=>({send:calls.send,last:userRows().at(-1)}),
      s=>s.send===sent+1&&/^Plan:/.test(s.last)&&/the quiet evening/.test(s.last)&&/Thanks$/.test(s.last)&&s.last.indexOf("the quiet evening")<s.last.indexOf("Thanks"));
    finishTurn("Done.");await sleep(300);await idle();

    // 3. Stop alone never submits: the text stays editable, and a later Send sends the edit once.
    await until(()=>p("type",""),"clear");await sleep(300);
    sent=calls.send;id=await startDictation(tag+"stop");
    emit(id,"partial","buy oat");
    await press("Use dictation text",".jv-dock");
    emit(id,"final","buy oat milk");
    await expect(tag+"Stop leaves the final text in an editable field and sends nothing",async()=>({f:await field(),send:calls.send}),s=>s.f.value==="buy oat milk"&&!s.f.readOnly&&s.send===sent);
    await draft("buy oat milk and bread");await sleep(250);
    await press("Send message",".jv-dock");
    await expect(tag+"after the edit one normal send carries the edited text",async()=>({send:calls.send,last:userRows().at(-1)}),s=>s.send===sent+1&&s.last==="buy oat milk and bread");
    finishTurn("Added.");await sleep(300);await idle();

    // 4. Send then Stop (the latest press wins) and Stop then Send.
    await until(()=>p("type",""),"clear");await sleep(300);
    sent=calls.send;id=await startDictation(tag+"send then stop");
    await press("Send message",".jv-dock");await press("Use dictation text",".jv-dock");
    emit(id,"final","first words");await sleep(600);
    await expect(tag+"Stop pressed after Send keeps the text for review",async()=>({send:calls.send,f:(await field()).value}),s=>s.send===sent&&s.f==="first words");
    await until(()=>p("type",""),"clear");await sleep(300);
    id=await startDictation(tag+"stop then send");
    await press("Use dictation text",".jv-dock");await press("Send message",".jv-dock");
    emit(id,"final","second words");
    await expect(tag+"Send pressed after Stop still submits once",async()=>({send:calls.send,last:userRows().at(-1)}),s=>s.send===sent+1&&s.last==="second words");
    finishTurn("Fine.");await sleep(300);await idle();

    // 5. Cancel, error, no speech and a failed stop send nothing and keep the draft.
    await until(()=>p("type",""),"clear");await sleep(300);
    await draft("Keep this draft");await sleep(250);
    sent=calls.send;id=await startDictation(tag+"cancel");
    await press("Send message",".jv-dock");await press("Cancel dictation",".jv-dock");
    emit(id,"final","late words");await sleep(500);
    await expect(tag+"Cancel after Send sends nothing and a late final is ignored",async()=>({send:calls.send,f:await field()}),s=>s.send===sent&&s.f.value==="Keep this draft"&&!s.f.readOnly);
    id=await startDictation(tag+"error");
    await press("Send message",".jv-dock");emit(id,"error","Windows dictation stopped.");
    await expect(tag+"an error sends nothing, keeps the draft and says so",async()=>({send:calls.send,f:(await field()).value,a:await alerts()}),s=>s.send===sent&&s.f==="Keep this draft"&&s.a.some(t=>/dictation stopped/.test(t)));
    id=await startDictation(tag+"no speech");
    await press("Send message",".jv-dock");emit(id,"final","");
    await expect(tag+"no speech sends nothing, even with a draft, and says so",async()=>({send:calls.send,f:(await field()).value,a:await alerts()}),s=>s.send===sent&&s.f==="Keep this draft"&&s.a.some(t=>/No speech/.test(t)));
    stopFails=true;id=await startDictation(tag+"stop fails");
    await press("Send message",".jv-dock");
    await expect(tag+"a stop the main process refuses reports it and does not send",async()=>({send:calls.send,a:await alerts()}),s=>s.send===sent&&s.a.some(t=>/dictation stopped/.test(t)));
    emit(id,"final","after the failure");await sleep(500);
    await expect(tag+"a final that still arrives is only a draft, never a send",async()=>({send:calls.send,f:(await field()).value}),s=>s.send===sent&&/after the failure/.test(s.f));
    await until(()=>p("type",""),"clear");await sleep(300);

    // 6. Leaving Chat while the final is pending sends nothing; the words wait in the shared draft.
    id=await startDictation(tag+"navigation");
    await press("Send message",".jv-dock");
    await press("Calendar",".jv-rail");await sleep(500);
    emit(id,"final","spoken while away");await sleep(600);
    await press("Chat",".jv-rail");
    await expect(tag+"navigating away drops the submit and keeps the words as the draft",async()=>({send:calls.send,f:await field()}),s=>s.send===sent&&s.f&&/spoken while away/.test(s.f.value));
    await until(()=>p("type",""),"clear");await sleep(300);
  }

  await h.openChat("interactive");
  await chatScenarios("interactive");
  await press("Manual",".jv-mode-switch");await sleep(400);
  await chatScenarios("manual");

  // Home: Send transitions to Chat only after a successful submission; Stop and failures stay on Home with the draft intact.
  await press("Home",".jv-rail");
  await until(async()=>(await where())==="home","Home");
  await until(()=>wc.executeJavaScript(`!!document.querySelector(".jv-dock textarea")`),"Home composer");await sleep(400);
  let sent=calls.send,id=await startDictation("Home send");
  emit(id,"partial","what is on");
  await expect("Home: the trailing button is Send while dictating",buttons,b=>b.some(x=>x.slot==="send"&&x.label==="Send message"&&!x.off)&&!b.some(x=>x.slot==="voice"&&!x.off));
  await h.shot("19-dictation-send-home");
  await press("Send message",".jv-dock");await sleep(500);
  await expect("Home: nothing is sent and Home stays until the final arrives",async()=>({send:calls.send,at:await where()}),s=>s.send===sent&&s.at==="home");
  emit(id,"final","what is on this weekend");
  await expect("Home: the final text is sent once and the normal Home transition opens Chat",async()=>({send:calls.send,at:await where(),last:userRows().at(-1)}),s=>s.send===sent+1&&s.at==="chat"&&s.last==="what is on this weekend",9000);
  finishTurn("A market on Saturday.");await sleep(400);

  await press("Home",".jv-rail");await until(async()=>(await where())==="home","Home again");await sleep(500);
  await until(()=>p("type",""),"clear");await sleep(250);
  sent=calls.send;id=await startDictation("Home stop");
  emit(id,"partial","remind me");
  await press("Use dictation text",".jv-dock");emit(id,"final","remind me to call Mia");
  await expect("Home: Stop keeps the text on Home, editable, and does not send",async()=>({send:calls.send,at:await where(),f:await field()}),s=>s.send===sent&&s.at==="home"&&s.f.value==="remind me to call Mia"&&!s.f.readOnly);
  await press("Chat",".jv-rail");
  await expect("Home to Chat by hand keeps the exact draft",async()=>({at:await where(),f:await field()}),s=>s.at==="chat"&&s.f&&s.f.value==="remind me to call Mia");
  await press("Home",".jv-rail");await until(async()=>(await where())==="home","Home third");await sleep(500);
  id=await startDictation("Home no speech");
  await press("Send message",".jv-dock");emit(id,"final","");await sleep(600);
  await expect("Home: no speech stays on Home with the draft and sends nothing",async()=>({send:calls.send,at:await where(),f:(await field()).value}),s=>s.send===sent&&s.at==="home"&&s.f==="remind me to call Mia");
  id=await startDictation("Home error");
  await press("Send message",".jv-dock");emit(id,"error","Windows dictation stopped.");await sleep(600);
  await expect("Home: an error stays on Home and sends nothing",async()=>({send:calls.send,at:await where()}),s=>s.send===sent&&s.at==="home");

  await expect("no call or microphone was ever started",async()=>({start:calls.start,prepare:calls.prepare}),s=>s.start===0&&s.prepare===0);
  await expect("only the dictation the check started was requested and every stop belonged to one",async()=>starts.length>0&&stops.every(([sid])=>starts.includes(sid)),ok=>ok);
});
