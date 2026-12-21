// Offline: a verified calendar answer is drawn as a real week layout in Chat, in Manual and in Interactive. Over the real preload, the
// real chat transport and synthetic history, with each event read through the real workspace bridge (calendarEvent) from fixtures.
// Proves: the reply's list box and the numbered "Open event N" buttons are replaced by one layout, all-day events are bars that span
// their days with an exclusive end, a timed event that ends at local midnight stays on its own day, an overnight event shows on both
// days, times follow the reply's time zone and the zone is named, event names open the event after a fresh read, a read-only event
// says so, and if an event cannot be read the list and numbered buttons come back with nothing lost and a way to try again.
// Screenshots: CHAT_SHOTS or ./chat-shots. Build first, then: npx electron scripts/check-calendar-result.cjs
// This is the older, event-by-event calendar answer (no schedule): since the schedule path exists it is one closed disclosure, and the
// checks below open it first. The schedule path itself is covered by check-calendar-schedule.cjs.
const {run}=require("./chat-harness.cjs");

const minute=60000,now=Date.now();
const at=ms=>new Date(now-ms).toISOString();
const zone="Europe/Copenhagen";
const events=[
  {id:"ev-standup",subject:"Standup",start:"2026-12-21T08:30:00Z",end:"2026-12-21T09:00:00Z",allDay:false,location:"Room 4"},
  {id:"ev-offsite",subject:"Offsite",start:"2026-12-22",end:"2026-12-25",allDay:true},
  {id:"ev-night",subject:"Night shift",start:"2026-12-23T21:00:00Z",end:"2026-12-24T00:00:00Z",allDay:false},
  {id:"ev-dinner",subject:"Dinner",start:"2026-12-25T18:00:00Z",end:"2026-12-25T23:00:00Z",allDay:false},
  {id:"ev-holiday",subject:"Holiday call",start:"2026-12-26T10:00:00Z",end:"2026-12-26T11:00:00Z",allDay:false,readOnly:true},
].map(e=>({etag:"\"1\"",calendarId:"primary",readOnly:false,transparency:"opaque",...e}));
const TEXT=[
  "Here is next week:",
  "- Standup, Monday 09:30–10:00, Room 4",
  "- Offsite, Tuesday to Thursday, all day",
  "- Night shift, Wednesday 22:00 to Thursday 01:00",
  "- Dinner, Friday 19:00–00:00",
  "- Holiday call, Saturday 11:00–12:00",
].join("\n");
const blockId="5d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c11";
const block={version:1,id:blockId,type:"view",title:"Next week",source:{label:"Jarvis",issuedAt:new Date(now).toISOString()},summary:"Five events next week.",
  data:{view:{version:1,renderer:"list",title:"Next week",source:{id:"now",status:"complete"},data:{items:events.map(e=>({title:e.subject,description:e.start+" – "+e.end}))}}}};
const bound=[{version:1,blockId,kind:"calendar",events:events.map(e=>({eventId:e.id,calendarId:"primary",readOnly:e.readOnly}))}];
const row=(id,role,text,ms,extra={})=>({id:String(id),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:at(ms),toolCalls:[],attachments:[],...extra});
const seed=[
  row(1,"dan","Show me my calendar for next week.",3*minute),
  row(2,"jarvis",TEXT,2*minute,{blocks:[block],nativeResults:bound}),
];
let failing=false;const reads=[];

run({name:"calendar-result",seed,shots:process.env.CHAT_SHOTS,timeout:420000,
  workspace:(op,input)=>{
    if(op!=="calendarEvent")return;
    reads.push(input.id);
    const event=events.find(e=>e.id===input.id&&e.calendarId===input.calendarId);
    if(failing||!event)throw Error("unavailable");
    return {event,timeZone:zone};
  }},async h=>{
  const {p,expect,press,sleep,wc,calls}=h;
  const ev=js=>wc.executeJavaScript(js);
  const shot=name=>h.shot(name);
  const mode=name=>press(name==="manual"?"Manual":"Interactive",".jv-mode-switch");
  const calendar=()=>ev(`(()=>{
    const d=document.querySelector(".jv-chatscroll .cal-disclosure[aria-expanded=false]");if(d)d.click();
    const a=document.querySelector(".jv-chatscroll .inline-calendar");if(!a)return null;
    const cells=[...a.querySelectorAll(".cal-cell")].map(c=>({day:c.querySelector(".cal-cell__day")?.textContent,names:[...c.querySelectorAll(".cal-ev")].map(b=>b.querySelector(".cal-ev__name")?.textContent.trim()),times:[...c.querySelectorAll(".cal-ev time")].map(t=>t.textContent.trim())}));
    const bars=[...a.querySelectorAll(".cal-ev--bar")].map(b=>({name:b.querySelector(".cal-ev__name").textContent.trim(),area:getComputedStyle(b.closest("li")).gridColumnStart+" / "+getComputedStyle(b.closest("li")).gridColumnEnd}));
    return {title:a.querySelector("h3")?.textContent,zone:a.querySelector(".cal-zone")?.textContent,cells,bars,
      list:document.querySelectorAll(".jv-chatscroll .inline-results .ws-document").length,numbered:[...document.querySelectorAll(".jv-chatscroll button")].filter(b=>/^(Open|View) event/.test(b.textContent.trim())).length,
      buttons:a.querySelectorAll("button.cal-ev").length,text:document.querySelector(".jv-chatscroll").textContent.split("Standup").length-1}})()`);

  await h.openChat("manual");
  await h.stubMicrophone();
  const manual=await expect("Manual shows one calendar layout instead of the list box and numbered buttons",calendar,s=>s&&s.list===0&&s.numbered===0&&s.title==="Next week");
  await expect("the layout names its time zone",async()=>manual?.zone,t=>/Time zone/.test(t)&&t.includes(zone));
  await expect("the week has six day columns from Monday to Saturday in order",async()=>manual?.cells.map(c=>c.day.split(/[ ,]/)[0]).join(),v=>v==="Monday,Tuesday,Wednesday,Thursday,Friday,Saturday");
  await expect("all-day Offsite is one bar spanning Tuesday to Thursday (exclusive end)",async()=>manual?.bars,b=>b.length===1&&b[0].name==="Offsite"&&/^2 \/ span 3$/.test(b[0].area));
  await expect("timed events sit on their own day in the reply's zone, Dinner ending at midnight stays on Friday",async()=>manual?.cells.map(c=>c.names.join("+")).join("|"),v=>v==="Standup|Offsite|Night shift|Offsite+Night shift|Dinner|Holiday call"||v==="Standup||Night shift|Night shift|Dinner|Holiday call");
  await expect("times follow the zone: Standup 09:30 and Dinner 19:00",async()=>manual?.cells[0].times.concat(manual?.cells[4].times).join("|"),v=>/9:30/.test(v)&&/7:00|19:00/.test(v));
  await expect("an overnight event is shown from and until",async()=>manual?.cells[2].times.concat(manual?.cells[3].times).join("|"),v=>/→/.test(v));
  await expect("the chat text stays once in the conversation",()=>ev(`document.querySelector(".jv-chatscroll").textContent.split("Here is next week:").length-1`),n=>n===1);
  await expect("the read-only event says so",()=>ev(`[...document.querySelectorAll(".cal-ev")].find(b=>b.textContent.includes("Holiday call")).getAttribute("aria-label")`),t=>/read-only/.test(t));
  await shot("01-calendar-manual-wide-dark");

  await mode("interactive");
  await expect("Interactive draws the same layout once",async()=>({...await calendar(),n:await ev(`document.querySelectorAll(".jv-chatscroll .inline-calendar").length`)}),s=>s&&s.n===1&&s.list===0&&s.numbered===0);
  await shot("02-calendar-interactive-wide-dark");
  await h.resize(760,900);
  await expect("narrow: the same events stack by day with nothing missing",()=>ev(`(()=>{const a=document.querySelector(".inline-calendar");return {buttons:a.querySelectorAll("button.cal-ev").length,wide:a.querySelector(".cal-cells").getBoundingClientRect().width,over:a.scrollWidth>a.clientWidth+1}})()`),s=>s.buttons>=5&&!s.over);
  await shot("03-calendar-interactive-narrow-dark");
  await h.resize(1360,940);
  await p("theme","light");await sleep(500);
  await shot("04-calendar-interactive-wide-light");
  await h.resize(760,900);await sleep(300);
  await shot("05-calendar-interactive-narrow-light");
  await h.resize(1360,940);await p("theme","dark");await sleep(300);

  // An event name opens that event after a fresh read.
  const readsBefore=reads.length;
  await ev(`[...document.querySelectorAll(".inline-calendar button.cal-ev")].find(b=>b.textContent.includes("Standup")).click()`);
  await expect("choosing an event name reads that event again and opens it",async()=>({fresh:reads.slice(readsBefore),page:await ev(`document.querySelector("main h1, .full-chat-heading h1")?.textContent??""`),dock:await ev(`!!document.querySelector(".jv-dock textarea")`),cur:await ev(`document.querySelector("[aria-current]")?.textContent??""`)}),s=>s.fresh.includes("ev-standup")&&(!s.dock||/Calendar/.test(s.page+s.cur)));

  // A failed read restores the list and the numbered buttons with nothing lost, and can be retried.
  failing=true;
  await h.reload();
  if(!await ev(`!!document.querySelector(".jv-dock textarea")`))await h.openChat("interactive");
  await expect("when an event cannot be read the list and numbered buttons come back, not a half layout",()=>ev(`(()=>{const d=document.querySelector(".jv-chatscroll .cal-disclosure[aria-expanded=false]");if(d)d.click();return ({layout:!!document.querySelector(".inline-calendar .cal-week"),numbered:[...document.querySelectorAll("button")].filter(b=>/^(Open|View) event \\d$/.test(b.textContent.trim())).length,list:document.querySelectorAll(".jv-chatscroll .inline-results .ws-document").length,note:/could not be built/.test(document.querySelector(".jv-chatscroll").textContent)})})()`),
    s=>!s.layout&&s.numbered===5&&s.list===1&&s.note);
  await shot("06-calendar-fallback-dark");
  failing=false;
  await press("Try again",".jv-chatscroll");
  await expect("Try again draws the layout and removes the numbered buttons",()=>calendar(),s=>s&&s.numbered===0&&s.list===0&&s.buttons>=5);

  await expect("Voice, the microphone and live calls were never used",async()=>({mic:await p("mic"),start:calls.start,voice:await p("voice")}),s=>!s.mic&&s.start===0&&!s.voice);
});
