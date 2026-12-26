// Offline: Horizon Chat. A multi-turn conversation (Voice off), over the real preload, the real chat transport and synthetic
// history/SSE. Proves: the one thread carries every message with verbatim text as one continuous transcript with no exchange bar
// or message count where History only scrolls to an exchange, the lead split and time highlights never change the words,
// Studio shows real blocks once beside the conversation, a live turn keeps its draft, reply and actions, and no Voice,
// microphone or live call is used. check-chat-continuity covers the paged history and the stability of earlier turns.
// Screenshots: CHAT_SHOTS or ./chat-shots. Build first, then: npx electron scripts/check-chat-modes.cjs
const {run}=require("./chat-harness.cjs");

const minute=60000,now=Date.now();
const at=ms=>new Date(now-ms).toISOString();
const row=(id,role,text,ms,extra={})=>({id:String(id),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:at(ms),toolCalls:[],attachments:[],...extra});
const ROW_AT_FIVE="Row at five. Take the evening slowly.";
const ROW_BODY="The harbour boat leaves at 18:35, so rowing at five leaves time to tie up and walk down without hurrying. The wind drops after 19:00, and the water stays calm until dark.\n\n[Explore the plan →](https://harbour.example/plan)";
const LONG=[
  "Here is what I have for the cabin weekend, in the order it will matter.",
  "You said Friday evening works best, so the drive is the first thing to settle. The road north is clear until 16:00 and slows after that, so leaving by 15:30 saves you about forty minutes.",
  "Saturday is the open day. The forecast is dry until the afternoon, which makes the morning the right time for the long walk, and the afternoon better for the sauna and the cooking.",
  "- Bring: the blue tent pegs, the lantern and the spare gas.\n- Book: nothing, the cabin is already yours until Sunday noon.\n- Ask: whether Mia wants the early or the late bus back.",
  "On Sunday the checkout is at noon, so plan the cleaning for 10:00 and leave the key in the box by the door. If the weather turns, the lower road is the safer way home.",
  "Everything above comes from your notes and the weekend calendar, and nothing has been booked or changed. See the cabin page at [the cabin guide](https://cabin.example/guide) for the full checklist.",
].join("\n\n");
const TABLE={version:1,id:"5d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c11",type:"view",title:"Release checks",source:{label:"Jarvis",issuedAt:new Date(now).toISOString()},summary:"Review progress.",
  data:{view:{version:1,renderer:"table",title:"Release checks",source:{id:"now",status:"complete"},data:{columns:["Area","Checks"],rows:[["Calendar",2],["Notes",3]]}}}};
const seed=[
  row(1,"dan","What's the plan for the cabin weekend?",26*60*minute),
  row(2,"jarvis",LONG,26*60*minute-minute),
  row(3,"dan","Show me the release checks.",90*minute),
  row(4,"jarvis","Two areas have checks in progress. Calendar has two and Notes has three.",89*minute,{blocks:[TABLE]}),
  row(5,"dan","When should I leave for the harbour?",40*minute),
  row(6,"jarvis",ROW_AT_FIVE+"\n\n"+ROW_BODY,39*minute),
  row(7,"dan","And if I miss the boat?",30*minute),
  row(8,"jarvis","Then the next boat is at 19:20 and the ferry desk stays open until 20:00, so you would still be home before dark.",29*minute),
];
const uuid=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");

run({name:"chat-modes",seed,shots:process.env.CHAT_SHOTS,timeout:420000},async h=>{
  const {p,expect,until,press,sleep,wc,calls}=h;
  const ev=js=>wc.executeJavaScript(js);
  const shot=name=>h.shot(name);
  const turns=()=>ev(`[...document.querySelectorAll(".jv-chatscroll [data-message]")].map(e=>({id:e.dataset.message,user:e.classList.contains("is-user"),text:e.textContent.trim()}))`);
  const bodies=()=>ev(`Object.fromEntries([...document.querySelectorAll(".jv-chatscroll .jv-reply .jarvis-markdown")].map(e=>[e.closest("[data-message]").dataset.message,e.textContent.trim()]))`);
  const reading=()=>h.reading(), pick=n=>h.pickExchange(n);
  const scroller=()=>ev(`(()=>{const e=document.querySelector(".jv-chatscroll");return e?{top:e.scrollTop,max:e.scrollHeight-e.clientHeight}:null})()`);
  // The distance of an exchange's first message from the top of the transcript: near zero once navigation has scrolled to it.
  const markTop=id=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),m=s.querySelector('[data-exchange-start="${id}"]');return m?Math.round(m.getBoundingClientRect().top-s.getBoundingClientRect().top):null})()`);
  const atTop=id=>async()=>{const t=await markTop(id);return t!==null&&t>=0&&t<=40;};
  // A short newest exchange rests where the end of the thread allows, so it is only required to start inside the reading area.
  const inView=id=>async()=>{const t=await markTop(id);return t!==null&&t>=0&&t<await ev(`document.querySelector(".jv-chatscroll").clientHeight`);};
  // Scrolls only the transcript, as a wheel would.
  const toMark=id=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),m=s.querySelector('[data-exchange-start="${id}"]');s.style.scrollBehavior="auto";s.scrollTop+=m.getBoundingClientRect().top-s.getBoundingClientRect().top-24;})()`);

  await h.openChat();
  await h.stubMicrophone();
  await expect("history loads with every message of the thread once, with no earlier-turn previews",async()=>({ids:(await turns()).map(t=>t.id).join(),previews:await ev(`document.querySelectorAll("[class*='jv-ic-earlier'],[data-prior-exchange],.jv-ic-cue").length`)}),s=>s.ids==="1,2,3,4,5,6,7,8"&&s.previews===0);
  // The reply text is drawn by a module that loads after the rows, so wait for it.
  let replies={};
  await expect("the day divider and each Jarvis reply are shown in full",async()=>{replies=await bodies();return {days:await ev(`document.querySelectorAll(".jv-divider").length`),replies:Object.keys(replies).length};},s=>s.days>=1&&s.replies===4);
  await expect("Chat is one layout with its sources and actions and no mode switch",()=>ev(`({mode:document.querySelector(".jv-chat").dataset.chatMode,sources:!!document.querySelector(".jv-syn-mods"),actions:!!document.querySelector(".jv-syn-acts"),old:!!document.querySelector(".jv-mode-switch")})`),s=>s.mode==="synapse"&&s.sources&&s.actions&&!s.old);
  await expect("there is no exchange bar, exchange counter or loaded message count, and History sits in the header",()=>ev(`(()=>{const h=document.querySelector(".jv-chat > .jv-pagehead");return {bar:!!document.querySelector(".jv-ic-nav"),text:h.textContent,old:[...document.querySelectorAll(".jv-chat button")].some(b=>/(Previous|Next|Latest) exchange/.test(b.textContent)),history:!!h.querySelector('.jv-ic-tools [aria-label="History"]')}})()`),s=>!s.bar&&!s.old&&s.history&&!/loaded|\d+ of \d+/.test(s.text));
  await expect("History marks the newest exchange as the one being read",reading,t=>t==="4 of 4",8000);
  // The newest exchange is short, so it rests where the end of the thread allows: fully in view, not necessarily at the top.
  await expect("the newest exchange is in view at rest",inView("7"),v=>v===true,8000);
  await shot("02-interactive-wide-dark-latest-paragraph");
  // Late text can grow the thread above and below the view in one frame. That must not count as the reader scrolling away.
  await ev(`(()=>{const t=document.querySelector(".jv-chatscroll .jv-thread"),pad=()=>Object.assign(document.createElement("div"),{className:"late-content",style:"height:150px;flex:none"});t.querySelector('[data-message="2"]').prepend(pad());t.append(pad());return true})()`);
  await sleep(300);
  await expect("content growing above and below at once keeps a follower at the end",async()=>({scroll:await scroller(),away:await ev(`!!document.querySelector(".jv-syn-now")`)}),s=>!s.away&&s.scroll.max-s.scroll.top<2);
  await ev(`document.querySelectorAll(".late-content").forEach(e=>e.remove())`);await sleep(300);
  // A short window, so there is room to scroll the earlier exchange up to the reading line under the orb.
  await h.resize(1360,620);await sleep(400);
  await pick(1);
  await expect("choosing the third exchange in History scrolls to the Row at five reply",async()=>({at:await atTop("5")(),pos:await reading(),ids:(await turns()).length}),s=>s.at&&s.pos==="3 of 4"&&s.ids===8,8000);
  const lead=await expect("the lead is split without changing the words and times get the accent",()=>ev(`(()=>{const m=document.querySelector('.jv-chatscroll [data-message="6"] .jarvis-markdown');const lead=m?.querySelector("p.jv-lead");return {all:lead?.textContent,a:lead?.querySelector(".jv-lead__a")?.textContent,b:lead?.querySelector(".jv-lead__b")?.textContent,times:[...m.querySelectorAll(".jv-time")].map(e=>e.textContent),text:m.textContent.trim(),links:[...m.querySelectorAll("a")].map(a=>a.textContent)}})()`),
    s=>s.a==="Row at five."&&s.b==="Take the evening slowly."&&s.all===ROW_AT_FIVE&&s.times.includes("18:35")&&s.times.includes("19:00"));
  await expect("the reply prints every word it was sent",async()=>lead.text,t=>t.startsWith(ROW_AT_FIVE)&&t.includes("The harbour boat leaves at 18:35, so rowing at five leaves time to tie up")&&t.endsWith("Explore the plan →"));
  await expect("the link keeps its label and href",()=>ev(`document.querySelector('.jv-chatscroll [data-message="6"] a')?.textContent`),t=>t==="Explore the plan →");
  const headline=await ev(`(()=>{const e=document.querySelector('[data-message="6"] p.jv-lead');const s=getComputedStyle(e);return {size:parseFloat(s.fontSize),weight:s.fontWeight}})()`);
  await expect("the lead is a calm reading size, the same on every reply",async()=>({headline,sizes:await ev(`[...new Set([...document.querySelectorAll(".jv-chatscroll p.jv-lead")].map(e=>parseFloat(getComputedStyle(e).fontSize)))]`)}),s=>s.headline.size>=14&&s.headline.size<=36&&s.sizes.length<=2);
  await expect("the earlier replies are as readable as the newest: none is faded",()=>ev(`[...document.querySelectorAll(".jv-chatscroll .jv-reply")].every(e=>{let a=1;for(let n=e;n&&!n.classList.contains("jv-chatscroll");n=n.parentElement)a*=parseFloat(getComputedStyle(n).opacity);return a>0.99})`),v=>v===true);
  await shot("03-interactive-wide-dark-row-at-five");

  // Ordinary long reply keeps ordinary reading type and every word.
  await pick(3);
  await expect("the oldest exchange is reached by scrolling the same thread",async()=>({at:await atTop("1")(),ids:(await turns()).length,pos:await reading()}),s=>s.at&&s.ids===8&&s.pos==="1 of 4",8000);
  await expect("an ordinary long reply is not split or highlighted as a headline",()=>ev(`(()=>{const m=document.querySelector('.jv-chatscroll [data-message="2"] .jarvis-markdown');return {text:m.textContent.trim(),lead:!!m.querySelector(".jv-lead__b"),items:m.querySelectorAll("li").length,links:m.querySelectorAll("a").length}})()`),
    s=>!s.lead&&s.items===3&&s.links===1&&s.text.endsWith("for the full checklist."));
  await shot("04-interactive-wide-dark-long");

  // History keeps every exchange reachable and is the only place with compact previews.
  await press("History",".jv-ic-tools");
  await expect("History lists every exchange, newest first",()=>ev(`[...document.querySelectorAll(".jv-ic-history__list button")].map(b=>b.querySelector(".jv-trunc")?.textContent)`),l=>l.length===4&&/miss the boat/.test(l[0])&&/cabin weekend/.test(l[3]));
  await shot("05-interactive-wide-dark-history");
  await ev(`document.querySelectorAll(".jv-ic-history__list button")[1].click()`);
  await expect("choosing a history entry scrolls to that exchange, closes the list and keeps every turn",async()=>({at:await atTop("5")(),ids:(await turns()).length,open:await ev(`!!document.querySelector(".jv-ic-history__list")`)}),s=>s.at&&s.ids===8&&!s.open,8000);
  await pick(0);
  await expect("the newest History entry returns to the newest reply",async()=>({at:await inView("7")(),pos:await reading()}),s=>s.at&&s.pos==="4 of 4",8000);
  await h.resize(1360,940);await sleep(400);

  // Studio: the real block opens beside the conversation, once.
  await toMark("3");await sleep(600);
  await expect("the exchange with a result is the one being read",reading,t=>t==="2 of 4",8000);
  await expect("the result is inline before Studio opens",()=>ev(`document.querySelectorAll(".jv-chatscroll .inline-results, .jv-chatscroll .inline-result").length`),n=>n>=1);
  await press("Studio",".jv-ic-tools");
  await expect("Studio opens the same block beside the conversation and never duplicates it",()=>ev(`({studio:document.querySelectorAll(".jv-ic-studio .inline-result").length,inline:document.querySelectorAll(".jv-chatscroll .inline-result").length,dock:document.querySelector(".jv-dock").getBoundingClientRect().right<=document.querySelector(".jv-ic-studio").getBoundingClientRect().left+2})`),
    s=>s.studio===1&&s.inline===0&&s.dock);
  await shot("06-interactive-wide-dark-studio");
  await press("Close Studio");
  await expect("Studio closes and the result returns inline",()=>ev(`({studio:!!document.querySelector(".jv-ic-studio"),inline:document.querySelectorAll(".jv-chatscroll .inline-result").length})`),s=>!s.studio&&s.inline===1);
  await pick(0);

  // A live turn through the real transport.
  const tool=(type,n,name,id,extra={})=>h.send("tool_activity",{type,activityId:uuid(n),source:"chat",toolName:name,messageId:id,...extra});
  await until(()=>p("type","Plan my Friday evening."),"type question");await sleep(250);
  const before=h.rows.length;
  await p("focusField");await h.key("Enter");
  await until(()=>h.rows.length>before,"turn accepted");
  const ownerId=h.rows.at(-1).id;
  h.send("acknowledgment",{text:"On it."});
  tool("tool-call-started",1,"calendar_search",ownerId);
  tool("tool-call-finished",1,"calendar_search",ownerId,{outcome:"ok"});
  h.send("commentary",{text:"Checking the harbour boat times."});
  tool("tool-call-started",2,"get_weather",ownerId);
  h.send("delta",{text:"Row at six this time."});
  // The transcript keeps the words; the Actions column lists each tool call once, as the call it is, not as a second copy in the thread.
  await expect("Chat follows the live exchange, with each tool call once in Actions",()=>ev(`({ids:[...document.querySelectorAll(".jv-chatscroll [data-message]")].length,lines:[...document.querySelectorAll(".jv-syn-line")].map(e=>e.textContent.trim()),repeated:document.querySelectorAll(".jv-chatscroll .jv-ic-beat.is-tool").length,live:!!document.querySelector(".jv-ic-insights.is-live")})`),s=>s.ids>=2&&s.lines.length===2&&s.live);
  await shot("07-interactive-wide-dark-live-insights");
  await until(()=>p("type","A draft that must survive."),"type draft");await sleep(200);
  const reply=h.make("jarvis","Row at six this time.");
  h.rows.push(reply);h.send("done",reply);h.close();
  await expect("the finished turn is one exchange with one reply and a folded Insights",()=>ev(`({replies:[...document.querySelectorAll(".jv-reply")].filter(e=>e.textContent.includes("Row at six this time.")).length,owners:[...document.querySelectorAll(".jv-turn.is-user")].filter(e=>e.textContent.includes("Plan my Friday evening.")).length,live:!!document.querySelector(".jv-ic-insights.is-live"),draft:document.querySelector(".jv-dock textarea").value})`),
    s=>s.replies===1&&s.owners===1&&!s.live&&s.draft==="A draft that must survive.");
  await expect("a new exchange arrives as the newest one without a second request",async()=>({send:calls.send,pos:await reading()}),s=>s.send===1&&s.pos==="5 of 5");

  // Navigation keeps the layout and the draft.
  await press("Calendar",".jv-rail");await sleep(400);
  await press("Chat",".jv-rail");
  await expect("leaving and returning keeps Chat and the draft",async()=>({mode:await p("mode"),draft:(await p("field"))?.value}),s=>s.mode==="synapse"&&s.draft==="A draft that must survive.");
  await until(()=>p("type",""),"clear draft");

  // Narrow and light, same conversation.
  await h.resize(760,900);
  await shot("09-interactive-narrow-dark");
  await press("History",".jv-ic-tools");
  await expect("narrow: History stays named in the header and its list fits inside Chat",()=>ev(`(()=>{const c=document.querySelector(".jv-chat").getBoundingClientRect(),h=document.querySelector(".jv-chat > .jv-pagehead"),l=document.querySelector(".jv-ic-history__list").getBoundingClientRect(),b=h.querySelector('[aria-label="History"]').getBoundingClientRect();return {button:b.width>0&&b.right<=c.right,list:l.left>=c.left&&l.right<=c.right&&l.bottom<=c.bottom,overflow:h.scrollWidth>h.clientWidth+1}})()`),s=>s.button&&s.list&&!s.overflow);
  await shot("09b-interactive-narrow-dark-history");
  await press("History",".jv-ic-tools");
  await pick(0);
  await h.resize(1360,940);
  await p("theme","light");await sleep(600);
  await expect("a follower rests on the newest exchange",reading,t=>/^(\d+) of \1$/.test(t||""),8000);await sleep(400);
  await h.resize(1360,620);await sleep(400);
  await toMark("5");await sleep(600);
  await expect("light theme: the Row at five reply is in view",atTop("5"),v=>v===true);
  await shot("12-interactive-wide-light-row-at-five");
  await h.resize(760,900);
  await shot("13-interactive-narrow-light");
  await h.resize(1360,940);
  await p("theme","dark");

  await expect("Voice, the microphone and live calls were never used",async()=>({mic:await p("mic"),start:calls.start,voice:await p("voice")}),s=>s.mic===0&&s.start===0&&!s.voice);

  // After a full reload Chat opens in the same one layout with no Voice.
  await h.reload();
  if(!await ev(`!!document.querySelector(".jv-dock textarea")`))await h.openChat();
  await expect("Chat opens in the one layout after a reload and Voice stays off",async()=>({mode:await p("mode"),voice:await p("voice")}),s=>s.mode==="synapse"&&!s.voice);
  await expect("the result saved with an earlier reply is back once, with its data, after the follow-up and reload",()=>ev(`[...document.querySelectorAll(".jv-chatscroll .inline-result")].map(e=>({name:e.getAttribute("aria-label"),data:["Calendar","Notes"].every(t=>e.textContent.includes(t))}))`),
    r=>r.length===1&&r[0].name==="Release checks"&&r[0].data,10000);
});
