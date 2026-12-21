// Offline: the server-built calendar-schedule is one native week in Chat, in Manual, Interactive and Voice history, and in the live panel.
// Over the real preload, the real chat transport and synthetic history; every event is read through the real workspace bridge from fixtures.
// Replay proves: one schedule per answer, no list box, no numbered or generic buttons and no event reads while drawing; a requested week
// shows all seven days, Monday to Sunday, with its empty ones; all-day events span their days with an exclusive end; overlaps stay visible;
// an overnight event shows on both days; the zone is named; a partial result says so; a read-only event says so and keeps its identity;
// a viewId is carried only by the Voice window's copy, so an inline block that has one falls back to the list; a plain list stays text;
// keyboard opens an event after a fresh read with its exact identity. An older calendar answer (v1) stays readable behind ONE
// disclosure, with no read until it is opened, then one read per event and its actions; the answer's own sentence stays once.
// Live proves: a server-built create/update of renderer calendar-schedule whose data.viewId equals the command's draws the actionable
// week in the panel and an update replaces it in place; a mismatched or missing viewId is display-only, never actionable. While that
// exact panel is visible, only the archived copy that links to it by viewId is replaced by one line, so the week is never twice on
// screen; hide the panel and the archive shows it again. A calendar change confirmed in this app marks only the live and archived
// weeks it can touch as "as it was shown", with a way to open the current Calendar; history content never changes, and an event that
// no longer exists says so and acts on nothing else. Closing removes exactly that panel and an account change clears it.
// Screenshots: CHAT_SHOTS or ./chat-shots. Build first, then: npx electron scripts/check-calendar-schedule.cjs
const {run}=require("./chat-harness.cjs");

const minute=60000,now=Date.now();
const at=ms=>new Date(now-ms).toISOString();
const zone="Europe/Copenhagen";
const ev=(id,title,start,end,extra={})=>({eventId:id,calendarId:"primary",readOnly:false,title,allDay:false,start,end,...extra});
const week={timeZone:zone,range:{start:"2026-12-20T23:00:00.000Z",end:"2026-12-27T23:00:00.000Z"},complete:true,events:[
  ev("evt-standup","Standup","2026-12-21T08:00:00.000Z","2026-12-21T08:30:00.000Z",{location:"Room 4"}),
  ev("evt-review","Design review","2026-12-21T08:15:00.000Z","2026-12-21T09:15:00.000Z"),
  ev("evt-night","Night shift","2026-12-22T21:00:00.000Z","2026-12-23T05:00:00.000Z"),
  ev("evt-christmas","Christmas","2026-12-24","2026-12-26",{calendarId:"family",readOnly:true,allDay:true}),
  ev("evt-dinner","Dinner","2026-12-25T18:00:00.000Z","2026-12-25T23:00:00.000Z"),
]};
const partial={timeZone:zone,range:{start:"2026-12-13T23:00:00.000Z",end:"2026-12-20T23:00:00.000Z"},complete:false,events:[
  ev("evt-lunch","Lunch with Maja","2026-12-16T11:00:00.000Z","2026-12-16T12:00:00.000Z"),
]};
const live={...week,viewId:"google-turn-7",events:week.events.filter(e=>e.eventId!=="evt-dinner")};
const liveUpdated={...live,events:live.events.concat(ev("evt-late","Late call","2026-12-26T09:00:00.000Z","2026-12-26T09:30:00.000Z"))};
// Partial weeks: the source says why, so a gap is never read as free time. Two reasons, and one partial result that gives none.
const UNREADABLE="One of your calendars could not be read, so some events may be missing.";
const LIMIT="More than 50 events matched, so only the first 50 are shown.";
const GENERIC="the calendar returned only part of it";
const limited={timeZone:zone,range:{start:"2026-11-29T23:00:00.000Z",end:"2026-12-06T23:00:00.000Z"},complete:false,events:[
  ev("evt-limit-1","Planning","2026-12-01T09:00:00.000Z","2026-12-01T10:00:00.000Z"),
  ev("evt-limit-2","Workshop","2026-12-03T12:00:00.000Z","2026-12-03T14:00:00.000Z"),
]};
const bare={timeZone:zone,range:{start:"2026-12-06T23:00:00.000Z",end:"2026-12-13T23:00:00.000Z"},complete:false,events:[
  ev("evt-gym","Gym","2026-12-08T17:00:00.000Z","2026-12-08T18:00:00.000Z"),
]};
const fixtureEvents=[...week.events,...partial.events,...liveUpdated.events,...limited.events,...bare.events].map(e=>({id:e.eventId,subject:e.title,start:e.start,end:e.end,allDay:e.allDay,location:e.location,
  calendarId:e.calendarId,readOnly:e.readOnly,etag:"\"1\"",transparency:"opaque"}));

const id=n=>"5d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c"+String(n).padStart(2,"0");
const list=(blockId,title,items,type="view",reason)=>({version:1,id:blockId,type,title,source:{label:"Jarvis",issuedAt:new Date(now).toISOString(),...(reason?{reason}:{})},summary:title,
  data:{view:{version:1,renderer:"list",title,source:{id:"now",status:"complete"},data:{items:items.map(t=>({title:t,description:"Fallback "+t}))}}}});
// A viewId is carried only by the copy that belongs to a Voice window; the inline copy of the same answer has none.
const entry=(blockId,data)=>({version:1,blockId,kind:"calendar-schedule",...data});
const v1=(blockId,events)=>({version:1,blockId,kind:"calendar",events:events.map(e=>({eventId:e.eventId,calendarId:e.calendarId,readOnly:e.readOnly}))});
const row=(n,role,text,ms,extra={})=>({id:String(n),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:at(ms),toolCalls:[],attachments:[],...extra});
const seed=[
  row(1,"dan","Show me my calendar for next week.",20*minute),
  row(2,"jarvis","Thursday and Friday are mostly Christmas.",19*minute,{blocks:[list(id(1),"Next week",week.events.map(e=>e.title))],nativeResults:[entry(id(1),week)]}),
  row(4,"jarvis","Two things.",15*minute,{blocks:[list(id(2),"Party list",["Cake","Balloons"])]}),
  row(6,"jarvis","Here you go.",11*minute,{channel:"voice",blocks:[list(id(3),"Last week",["Lunch with Maja"],"voice-window",UNREADABLE)],nativeResults:[entry(id(3),{...partial,viewId:"google-turn-3"})]}),
  row(8,"jarvis","Bad binding.",8*minute,{blocks:[list(id(4),"Bad week",["Standup","Dinner"])],nativeResults:[entry(id(4),{...week,viewId:"google-turn-9"})]}),
  row(10,"jarvis","Two views.",4*minute,{blocks:[list(id(5),"Old style",["Standup","Design review"]),list(id(6),"Next week again",week.events.map(e=>e.title))],
    nativeResults:[v1(id(5),week.events.slice(0,2)),entry(id(6),week)]}),
  row(12,"jarvis","Your week is open.",2*minute,{channel:"voice",blocks:[list(id(7),"Your week",live.events.map(e=>e.title),"voice-window")],nativeResults:[entry(id(7),live)]}),
  row(14,"jarvis","Only part of it came back.",minute,{channel:"voice",blocks:[list(id(8),"Early December",limited.events.map(e=>e.title),"voice-window",LIMIT)],nativeResults:[entry(id(8),{...limited,viewId:"google-turn-11"})]}),
  row(16,"jarvis","Same here.",30000,{blocks:[list(id(9),"Mid December",bare.events.map(e=>e.title))],nativeResults:[entry(id(9),bare)]}),
];
const reads=[],mutations=[],deleted=new Set();let failing=false;

run({name:"calendar-schedule",seed,shots:process.env.CHAT_SHOTS,timeout:480000,
  workspace:(op,input)=>{
    if(op!=="calendarEvent"){
      if(/delete/i.test(op)){mutations.push(op+":"+input.id+"@"+input.calendarId);deleted.add(input.id);return {};}
      return;
    }
    reads.push(input.id+"@"+input.calendarId);
    const event=fixtureEvents.find(e=>e.id===input.id&&e.calendarId===input.calendarId);
    if(failing||!event||deleted.has(input.id))throw Error("unavailable");
    return {event,timeZone:zone};
  }},async h=>{
  const {p,expect,press,sleep,wc,receipts,snapshots}=h;
  const js=code=>wc.executeJavaScript(code);
  const shot=name=>h.shot(name);
  const mode=name=>press(name==="manual"?"Manual":"Interactive",".jv-mode-switch");
  const workspace=event=>wc.send("owner:workspace-event",event);
  const send=(command,wait=15000)=>workspace({type:"command",command,expiresAt:Date.now()+wait});
  const applied=commandId=>expect("command "+commandId+" gets one applied receipt",async()=>receipts.filter(r=>r.id===commandId),r=>r.length===1&&r[0].applied===true&&!r[0].reason,8000);
  const view=(data,reason)=>({version:1,title:"Your week",renderer:"calendar-schedule",source:{id:"now",status:data.complete?"complete":"partial",...(reason?{reason}:{})},data});
  // What a reader sees about a schedule that is only part of the calendar: the note, the reason and how often the reason is on screen.
  const noteOf=(root,text)=>`(()=>{const a=${root};if(!a)return null;return {notes:[...a.querySelectorAll("[data-partial]")].map(n=>n.innerText.trim()),reasons:[...a.querySelectorAll("[data-partial-reason]")].map(n=>n.textContent),
    header:a.querySelectorAll(":scope > p > small").length,visible:a.innerText.split(${JSON.stringify(text)}).length-1,inDom:a.textContent.split(${JSON.stringify(text)}).length-1}})()`;
  const archivedNote=(title,text)=>js(noteOf(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar:not(.is-panel)")].find(x=>x.querySelector("h3")?.textContent===${JSON.stringify(title)})`,text));
  const liveNote=(viewId,text)=>js(noteOf(`document.querySelector('.ws-document[data-renderer="calendar-schedule"][data-result-id="${viewId}"]')`,text));
  const onScreen=text=>js(`document.body.innerText.split(${JSON.stringify(text)}).length-1`);
  // One entry per schedule on screen, in order, with what a reader sees.
  const schedules=()=>js(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar:not(.is-panel)")].map(a=>({
    title:a.querySelector("h3")?.textContent??null,zone:a.querySelector(".cal-zone")?.textContent??null,
    buttons:[...a.querySelectorAll("button.cal-ev")].map(b=>b.querySelector(".cal-ev__name")?.textContent.trim()),
    statics:[...a.querySelectorAll(".cal-ev.is-static")].length,partial:/may be incomplete/.test(a.textContent),
    days:[...a.querySelectorAll(".cal-cell")].map(c=>c.querySelector(".cal-cell__day")?.textContent),heads:a.querySelectorAll(".cal-heads span").length,
    shown:[...a.querySelectorAll(".cal-cell")].filter(c=>c.offsetParent!==null).length,
    bars:[...a.querySelectorAll(".cal-ev--bar")].map(b=>({name:b.querySelector(".cal-ev__name").textContent.trim(),area:getComputedStyle(b.closest("li")).gridColumnStart+" / "+getComputedStyle(b.closest("li")).gridColumnEnd})),
    cells:[...a.querySelectorAll(".cal-cell")].map(c=>[...c.querySelectorAll(".cal-ev")].map(b=>b.querySelector(".cal-ev__name")?.textContent.trim())),
    times:[...a.querySelectorAll(".cal-ev time")].map(t=>t.textContent.trim())}))`);
  const strays=()=>js(`({lists:document.querySelectorAll(".jv-chatscroll .inline-results .ws-document").length,
    generic:[...document.querySelectorAll(".jv-chatscroll button")].filter(b=>/^(Open|View) (event|task|item)?\\s?\\d+$/.test(b.textContent.trim())).length,
    boxes:document.querySelectorAll(".jv-chatscroll .inline-results .ws-document[data-renderer=list]").length})`);
  const panel=()=>js(`(()=>{const a=document.querySelector('.ws-document[data-renderer="calendar-schedule"]');if(!a)return null;
    return {count:document.querySelectorAll('.ws-document[data-renderer="calendar-schedule"]').length,buttons:[...a.querySelectorAll("button.cal-ev")].map(b=>b.querySelector(".cal-ev__name")?.textContent.trim()),
      statics:a.querySelectorAll(".cal-ev.is-static").length,zone:a.querySelector(".cal-zone")?.textContent??null,partial:/may be incomplete/.test(a.textContent)}})()`);
  const scrollTo=index=>js(`document.querySelectorAll(".jv-chatscroll .inline-calendar")[${index}]?.scrollIntoView({block:"center"})`);
  const page=async()=>(await js(`!!document.querySelector(".jv-dock textarea")`))?"chat":"calendar";

  await h.openChat("manual");
  await h.stubMicrophone();
  const all=await expect("Manual draws one layout for each bound answer: chat, voice, the second item of the mixed reply, the archived live week and the two later partial ones",schedules,s=>s.length===6&&s.every(a=>a.buttons.length>0));
  const [first,voice]=all;
  await expect("the first schedule names its zone and has all seven day columns, Monday to Sunday, in view",async()=>({zone:first?.zone,days:first?.days.map(d=>d.split(/[ ,]/)[0]).join(),heads:first?.heads,shown:first?.shown}),
    s=>/Time zone/.test(s.zone)&&s.zone.includes(zone)&&s.days==="Monday,Tuesday,Wednesday,Thursday,Friday,Saturday,Sunday"&&s.heads===7&&s.shown===7);
  await expect("the empty Saturday and Sunday of that week are in the layout, with no event",async()=>first?.cells.slice(5),c=>c.length===2&&c.every(day=>day.length===0));
  await expect("all-day Christmas is one bar over Thursday and Friday only (exclusive end)",async()=>first?.bars,b=>b.length===1&&b[0].name==="Christmas"&&/span 2$/.test(b[0].area));
  await expect("overlapping events both stay visible in order on Monday; the overnight shift is on two days",async()=>first?.cells,
    c=>c[0].join("|")==="Standup|Design review"&&c[1].includes("Night shift")&&c[2].includes("Night shift"));
  await expect("an event ending at local midnight stays on its own day",async()=>first?.cells,c=>c[4].includes("Dinner")&&!c[5]?.includes("Dinner"));
  await expect("event names are the actions: every timed event is a button, the read-only all-day one is a bar button too",async()=>first?.buttons.slice().sort(),
    b=>["Christmas","Design review","Dinner","Night shift","Standup"].every(n=>b.includes(n)));
  await expect("the read-only event says so for assistive technology and in view",()=>js(`[...document.querySelectorAll(".cal-ev")].find(b=>b.textContent.includes("Christmas")).getAttribute("aria-label")`),t=>/read-only/.test(t));
  await expect("the Voice history schedule is partial and says so",async()=>({partial:voice?.partial,buttons:voice?.buttons}),s=>s.partial&&s.buttons.includes("Lunch with Maja"));
  await expect("a complete schedule says nothing about being partial",async()=>first?.partial,v=>v===false);
  // Missing calendar data is not free time: each partial answer says why, once, in view, and the collapsed Source does not say it again.
  const said=(n,text)=>n&&n.notes.length===1&&n.notes[0].startsWith("This schedule may be incomplete.")&&n.notes[0].includes(text)&&n.reasons.join()===text&&n.visible===1&&n.inDom===1;
  await expect("replay: an unreadable calendar is explained inline on the partial week, once, with no generic sentence",()=>archivedNote("Last week",UNREADABLE),n=>said(n,UNREADABLE)&&!n.notes[0].includes(GENERIC));
  await expect("replay: a limit of 50 is explained inline on its partial week, once",()=>archivedNote("Early December",LIMIT),n=>said(n,LIMIT));
  await expect("replay: a partial week with no reason keeps the generic warning and shows no reason",()=>archivedNote("Mid December",UNREADABLE),n=>n&&n.notes.length===1&&n.notes[0].includes(GENERIC)&&n.reasons.length===0);
  await expect("replay: a complete week has no partial note at all",()=>archivedNote("Next week",UNREADABLE),n=>n&&n.notes.length===0&&n.reasons.length===0);
  await expect("each reason is on screen exactly once",async()=>[await onScreen(UNREADABLE),await onScreen(LIMIT)],c=>c.join()==="1,1");
  await expect("no list box and no numbered or generic buttons for a bound answer; the plain list and the bad binding keep their list",strays,
    s=>s.generic===0&&s.boxes===2);
  await expect("the bad binding (a viewId on an inline block) falls back to its list, with no schedule",()=>js(`document.querySelector(".jv-chatscroll").textContent.includes("Bad binding.")&&[...document.querySelectorAll(".ws-document[data-renderer=list]")].some(a=>a.textContent.includes("Fallback Standup"))`),v=>v===true);
  await expect("the plain reply stays a text list",()=>js(`[...document.querySelectorAll(".ws-document[data-renderer=list]")].some(a=>a.textContent.includes("Cake"))`),v=>v===true);
  await expect("each answer's single sentence stays once and is not repeated as a list of events",()=>js(`(()=>{const t=document.querySelector(".jv-chatscroll").textContent;return {once:t.split("Thursday and Friday are mostly Christmas.").length-1,lists:[...document.querySelectorAll(".ws-document[data-renderer=list]")].filter(a=>a.textContent.includes("Fallback Night shift")).length}})()`),s=>s.once===1&&s.lists===0);
  await expect("the older calendar answer is one closed disclosure with its title and count, no layout, no list and no read",()=>js(`(()=>{const d=[...document.querySelectorAll("[data-legacy-calendar] .cal-disclosure")];
    return {n:d.length,open:d[0]?.getAttribute("aria-expanded"),text:d[0]?.textContent,layouts:document.querySelectorAll("[data-legacy-calendar] .inline-calendar").length,
      oldList:[...document.querySelectorAll(".ws-document[data-renderer=list]")].some(a=>a.textContent.includes("Fallback Design review"))}})()`),
    s=>s.n===1&&s.open==="false"&&/Old style/.test(s.text)&&/2 events/.test(s.text)&&s.layouts===0&&!s.oldList);
  await expect("drawing the whole history read no events at all",async()=>reads.length,n=>n===0);
  await scrollTo(0);await shot("01-schedule-manual-wide-dark");
  await scrollTo(1);await shot("02-schedule-voice-history-partial-dark");
  await js(`document.querySelector("[data-legacy-calendar]").scrollIntoView({block:"center"})`);await shot("03-legacy-collapsed-dark");
  await js(`document.querySelector("[data-legacy-calendar] .cal-disclosure").click()`);
  await expect("opening the disclosure reads each of its two events once and draws the layout with its actions",async()=>({r:reads.slice().sort(),b:await js(`document.querySelectorAll("[data-legacy-calendar] button.cal-ev").length`),open:await js(`document.querySelector("[data-legacy-calendar] .cal-disclosure").getAttribute("aria-expanded")`)}),
    s=>s.r.join()==="evt-review@primary,evt-standup@primary"&&s.b===2&&s.open==="true",8000);
  await js(`document.querySelector("[data-legacy-calendar]").scrollIntoView({block:"center"})`);await shot("04-legacy-opened-dark");
  await js(`document.querySelector("[data-legacy-calendar] .cal-disclosure").click()`);
  await expect("closing it hides the layout again without another read",async()=>({reads:reads.length,layouts:await js(`document.querySelectorAll("[data-legacy-calendar] .inline-calendar").length`)}),s=>s.reads===2&&s.layouts===0);
  reads.length=0;

  await mode("interactive");
  await expect("Interactive shows the latest exchange compactly, with earlier schedules above and none duplicated",async()=>({n:(await schedules()).length}),s=>s.n===6);
  await h.resize(760,900);
  await expect("narrow: the schedule does not overflow sideways",()=>js(`[...document.querySelectorAll(".inline-calendar")].every(a=>a.scrollWidth<=a.clientWidth+1)`),v=>v===true);
  await scrollTo(0);await shot("05-schedule-interactive-narrow-dark");
  await h.resize(1360,940);
  await p("theme","light");await sleep(500);
  await mode("manual");await scrollTo(0);await shot("06-schedule-manual-wide-light");
  await h.resize(760,900);await sleep(300);await scrollTo(0);await shot("07-schedule-manual-narrow-light");
  await h.resize(1360,940);await p("theme","dark");await sleep(300);

  // Keyboard: Tab to an event name and press Enter. A fresh read with the exact identity, then the Calendar opens.
  await js(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar")[0].querySelectorAll("button.cal-ev")].find(b=>b.textContent.includes("Standup")).focus()`);
  const readsBefore=reads.length;
  await h.key("Enter");
  await expect("Enter on an event name reads that exact event (id and calendar) again and opens the Calendar",async()=>({fresh:reads.slice(readsBefore),page:await page()}),
    s=>s.fresh.length>=1&&s.fresh.every(r=>r==="evt-standup@primary")&&s.page==="calendar",8000);
  await press("Chat",".jv-rail");
  await expect("back in Chat there is still one schedule per answer, nothing duplicated",async()=>(await schedules()).length,n=>n===6);

  // A read-only event keeps its identity: its calendar is the family one.
  await mode("manual");
  const readsBeforeRo=reads.length;
  await js(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar")[0].querySelectorAll("button.cal-ev")].find(b=>b.textContent.includes("Christmas")).click()`);
  await expect("the read-only all-day event is read from its own calendar",async()=>reads.slice(readsBeforeRo),r=>r.length>=1&&r.every(x=>x==="evt-christmas@family"),8000);
  await expect("it opens read-only, with Close and no Delete",()=>js(`(()=>{const b=[...document.querySelectorAll(".jv-evdialog button")].map(x=>x.textContent.trim());return b.includes("Close")&&!b.includes("Delete")})()`),v=>v===true,8000);
  await js(`[...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Close").click()`);
  await expect("closing it leaves no editor open",()=>js(`!document.querySelector(".jv-evdialog")`),v=>v===true,8000);
  await press("Chat",".jv-rail");
  // Replay: open an event from a partial week and come back; the reason is still there, still once.
  const discard=async()=>{
    await js(`[...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Discard")?.click()`);
    await expect("the editor is closed",()=>js(`!document.querySelector(".jv-evdialog")`),v=>v===true,8000);
  };
  const readsBeforeLunch=reads.length;
  await expect("Chat shows the partial week again after the page change",()=>archivedNote("Last week",UNREADABLE),n=>!!n,8000);
  await js(`[...[...document.querySelectorAll(".jv-chatscroll .inline-calendar:not(.is-panel)")].find(x=>x.querySelector("h3")?.textContent==="Last week").querySelectorAll("button.cal-ev")].find(b=>b.textContent.includes("Lunch with Maja")).click()`);
  await expect("an event of the unreadable-calendar week opens in the Calendar after a fresh read of exactly that event",async()=>({r:reads.slice(readsBeforeLunch),page:await page()}),s=>s.r.length>=1&&s.r.every(x=>x==="evt-lunch@primary")&&s.page==="calendar",8000);
  await discard();
  await press("Chat",".jv-rail");
  await expect("returning to Chat, the partial weeks still say why, once each, and nothing is duplicated",async()=>({a:await archivedNote("Last week",UNREADABLE),b:await archivedNote("Early December",LIMIT),c:await archivedNote("Mid December",UNREADABLE),n:(await schedules()).length}),
    s=>said(s.a,UNREADABLE)&&said(s.b,LIMIT)&&s.c.notes[0].includes(GENERIC)&&s.n===6);

  // Live: the panel's id is the schedule's viewId, and the archived copy of that very week is replaced by one line only while it is visible.
  // Over the real bridge the feed reports ready before commands arrive; the receipts below prove each one was applied.
  workspace({type:"ready"});await sleep(400);
  const panelOf=viewId=>js(`(()=>{const a=document.querySelector('.ws-document[data-renderer="calendar-schedule"][data-result-id="${viewId}"]');if(!a)return null;
    return {buttons:[...a.querySelectorAll("button.cal-ev")].map(b=>b.querySelector(".cal-ev__name")?.textContent.trim()),statics:a.querySelectorAll(".cal-ev.is-static").length,
      stale:!!a.querySelector("[data-stale]")}})()`);
  const suppressed=()=>js(`[...document.querySelectorAll("[data-schedule-suppressed]")].map(n=>n.getAttribute("data-schedule-suppressed")+": "+n.textContent.trim())`);
  const staleCues=()=>js(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar:not(.is-panel)")].map(a=>!!a.querySelector("[data-stale]"))`);
  await expect("before any live panel, the archived live-linked week is drawn like the others",async()=>({n:(await schedules()).length,s:await suppressed(),p:await panel()}),s=>s.n===6&&s.s.length===0&&s.p===null);
  const create={commandId:"live-1",operation:"create",viewId:"google-turn-7",view:view(live)};
  send(create);await applied("live-1");
  await expect("the live panel draws one actionable week with its zone, once",panel,s=>s&&s.count===1&&s.statics===0&&new Set(s.buttons).size===4&&/Time zone/.test(s.zone));
  await expect("with that exact panel visible, its archived copy is one line and the week is not on screen twice; the other answers stay",async()=>({s:await suppressed(),n:(await schedules()).length,titles:(await schedules()).map(a=>a.title)}),
    s=>s.s.length===1&&s.s[0].startsWith("google-turn-7: Your week is open in the panel.")&&s.n===5&&!s.titles.includes("Your week"));
  await shot("08-live-visible-archive-replaced-by-one-line-dark");
  send({commandId:"live-2",operation:"update",viewId:"google-turn-7",view:view(liveUpdated)});await applied("live-2");
  await expect("an update replaces the panel in place, still one, and the archive stays one line",async()=>({p:await panel(),s:await suppressed()}),s=>s.p&&s.p.count===1&&s.p.buttons.includes("Late call")&&s.s.length===1);
  // Closing the panel shows the archived week again, with no second copy; the hidden panel suppresses nothing.
  send({commandId:"live-close-1",operation:"close",viewId:"google-turn-7"});await applied("live-close-1");
  await expect("with the panel closed, the archived week is back, once, and nothing is suppressed",async()=>({s:await suppressed(),n:(await schedules()).length,p:await panel()}),s=>s.s.length===0&&s.n===6&&s.p===null);
  // A panel whose data does not link to its own id has no action authority and hides nothing.
  send({commandId:"live-mismatch",operation:"create",viewId:"google-turn-8",view:view({...live,viewId:"google-turn-7"})});await applied("live-mismatch");
  await expect("a panel whose data.viewId is not its own id is display-only and suppresses no archived week",async()=>({p:await panelOf("google-turn-8"),s:await suppressed(),n:(await schedules()).length}),
    s=>s.p&&s.p.buttons.length===0&&s.p.statics>0&&s.s.length===0&&s.n===6);
  await shot("09-live-mismatched-viewid-display-only-dark");
  send({commandId:"live-mismatch-close",operation:"close",viewId:"google-turn-8"});await applied("live-mismatch-close");

  // Live: a partial week says why in the panel itself, once; the generic header line and the archived copy do not repeat it.
  const partialLive=[["google-turn-3",partial,UNREADABLE,"Last week","evt-lunch@primary","Lunch with Maja","unreadable"],["google-turn-11",limited,LIMIT,"Early December","evt-limit-1@primary","Planning","limit"]];
  for(const [viewId,data,reason,title,eventKey,eventName,tag] of partialLive){
    const other=reason===UNREADABLE?LIMIT:UNREADABLE;
    send({commandId:"live-"+tag,operation:"create",viewId,view:view({...data,viewId},reason)});await applied("live-"+tag);
    await expect("live "+tag+": the panel says why it is partial, once, inline, with no header line repeating it",()=>liveNote(viewId,reason),n=>said(n,reason)&&n.header===0&&!n.notes[0].includes(GENERIC));
    await expect("live "+tag+": the reason is on screen once, and the archived copy of that week is one line",async()=>({n:await onScreen(reason),o:await onScreen(other),s:await suppressed()}),
      s=>s.n===1&&s.o===1&&s.s.length===1&&s.s[0].startsWith(viewId+":"));
    await shot("12-partial-reason-live-"+tag+"-dark");
    const before=reads.length;
    await js(`[...document.querySelectorAll('.ws-document[data-renderer="calendar-schedule"][data-result-id="${viewId}"] button.cal-ev')].find(b=>b.textContent.includes(${JSON.stringify(eventName)})).click()`);
    await expect("live "+tag+": the exact event opens after a fresh read",async()=>({r:reads.slice(before),page:await page()}),s=>s.r.length>=1&&s.r.every(x=>x===eventKey)&&s.page==="calendar",8000);
    await js(`[...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Discard")?.click()`);
    await expect("live "+tag+": the editor closes",()=>js(`!document.querySelector(".jv-evdialog")`),v=>v===true,8000);
    await press("Chat",".jv-rail");
    await expect("live "+tag+": back in Chat the reason is still visible once, in the panel",async()=>({n:await liveNote(viewId,reason),c:await onScreen(reason)}),s=>said(s.n,reason)&&s.n.header===0&&s.c===1);
    send({commandId:"live-close-"+tag,operation:"close",viewId});await applied("live-close-"+tag);
    await expect("live "+tag+": with the panel closed, the replay shows the same reason once and nothing is suppressed",async()=>({n:await archivedNote(title,reason),c:await onScreen(reason),s:await suppressed()}),
      s=>said(s.n,reason)&&s.c===1&&s.s.length===0);
  }
  // No reason given: the generic warning stays and no reason is drawn.
  send({commandId:"live-bare",operation:"create",viewId:"google-turn-12",view:view({...bare,viewId:"google-turn-12"})});await applied("live-bare");
  await expect("live: a partial week with no reason keeps the generic warning, once, with no reason and no header line",()=>liveNote("google-turn-12",UNREADABLE),n=>n&&n.notes.length===1&&n.notes[0].includes(GENERIC)&&n.reasons.length===0&&n.header===0);
  send({commandId:"live-close-bare",operation:"close",viewId:"google-turn-12"});await applied("live-close-bare");
  await expect("nothing is left open or suppressed before the journey",async()=>({p:await panel(),s:await suppressed()}),s=>s.p===null&&s.s.length===0);
  // The journey: open the week, open an event, return, close and revisit.
  send({commandId:"live-3",operation:"create",viewId:"google-turn-7",view:view(liveUpdated)});await applied("live-3");
  await expect("the panel is back",panel,s=>s&&s.count===1&&s.buttons.includes("Late call"));
  const scrollBefore=await js(`document.querySelector(".jv-chatscroll").scrollTop`);
  const liveReads=reads.length;
  await js(`[...document.querySelectorAll('.ws-document[data-renderer="calendar-schedule"] button.cal-ev')].find(b=>b.textContent.includes("Late call")).click()`);
  await expect("choosing an event in the live panel reads that exact event, and only that one, and opens it",async()=>({r:reads.slice(liveReads),page:await page()}),s=>s.r.length>=1&&s.r.every(x=>x==="evt-late@primary")&&s.page==="calendar",8000);
  await expect("the Calendar keeps that event open for editing, so returning to it finds the same selection",()=>js(`({d:!![...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Discard"),t:[...document.querySelectorAll("[role=status],[role=alert],.jv-toast")].map(n=>n.textContent).join("|"),p:document.body.innerText.slice(0,200)})`),v=>v.d===true,8000);
  await js(`[...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Discard").click()`);
  await expect("discarding closes the editor",()=>js(`!document.querySelector(".jv-evdialog")`),v=>v===true,8000);
  await press("Chat",".jv-rail");
  await expect("returning from the event keeps the panel once, the archive one line, and the chat where it was",async()=>({p:await panel(),s:await suppressed(),scroll:await js(`document.querySelector(".jv-chatscroll").scrollTop`)}),
    s=>s.p&&s.p.count===1&&s.s.length===1&&Math.abs(s.scroll-scrollBefore)<=2);

  // A confirmed change in this app marks only what it can touch, keeps the history as it was, and never acts on another item.
  await expect("nothing is marked while nothing has changed",staleCues,c=>c.every(v=>v===false));
  await scrollTo(0);
  await js(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar")[0].querySelectorAll("button.cal-ev")].find(b=>b.textContent.includes("Dinner")).click()`);
  await expect("Dinner opens in the Calendar after a fresh read",async()=>({r:reads.at(-1),page:await page()}),s=>s.r==="evt-dinner@primary"&&s.page==="calendar",8000);
  await expect("the event dialog offers Delete",()=>js(`!![...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Delete")`),v=>v===true,8000);
  await js(`[...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Delete").click()`);
  await expect("Delete asks to confirm",()=>js(`!![...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Confirm delete")`),v=>v===true,8000);
  await js(`[...document.querySelectorAll(".jv-evdialog button")].find(b=>b.textContent.trim()==="Confirm delete").click()`);
  await expect("the one confirmed delete reaches the server for that exact event",async()=>mutations,m=>m.length===1&&/evt-dinner@primary$/.test(m[0]),8000);
  await press("Chat",".jv-rail");
  await expect("back in Chat, the answers that cover that week say they are as shown and offer the current Calendar; the other week does not",async()=>({c:await staleCues(),p:await panelOf("google-turn-7"),s:await suppressed()}),
    s=>s.c.join()==="true,false,true,false,false"&&s.p&&s.p.stale===true&&s.s.length===1,8000);
  await expect("the History snapshot itself is unchanged: its week still lists Dinner and every event stays a button",async()=>(await schedules())[0].buttons.includes("Dinner"),v=>v===true);
  await scrollTo(0);await shot("10-stale-history-and-live-dark");
  await expect("an event that no longer exists says it could not be verified, acts on nothing else and stays in Chat",async()=>{
    await js(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar")[0].querySelectorAll("button.cal-ev")].find(b=>b.textContent.includes("Dinner")).click()`);
    await sleep(600);
    return {page:await page(),msg:await js(`document.querySelectorAll(".jv-chatscroll .inline-calendar")[0].querySelector("[role=alert]")?.textContent??null`),m:mutations.length};
  },s=>s.page==="chat"&&/Couldn’t verify this event/.test(s.msg)&&s.m===1,8000);
  await js(`[...document.querySelectorAll(".jv-chatscroll .inline-calendar")[0].querySelectorAll("button")].find(b=>b.textContent.trim()==="Open Calendar").click()`);
  await expect("Open Calendar goes to the current Calendar",page,v=>v==="calendar",8000);
  await press("Chat",".jv-rail");
  // Close the panel, leave and come back: History still says so, and the archived week is back once.
  send({commandId:"live-close-2",operation:"close",viewId:"google-turn-7"});await applied("live-close-2");
  await mode("interactive");await mode("manual");
  await expect("after closing the panel and revisiting History, the same weeks are still marked, none twice",async()=>({c:await staleCues(),s:await suppressed(),p:await panel()}),
    s=>s.c.join()==="true,false,true,true,false,false"&&s.s.length===0&&s.p===null);
  await scrollTo(3);await shot("11-history-revisited-stale-dark");

  // The real feed refuses a model-authored or unlinked command before it reaches the page; here the harness bypasses the feed, and
  // the page also fails closed. Origin: another account sees none of it.
  send({commandId:"live-4",operation:"create",viewId:"google-turn-9",view:view({...live,viewId:"google-turn-9"})});await applied("live-4");
  await expect("the panel is back for the next test",panel,s=>s&&s.count===1);
  h.account("Someone else");
  await h.reload();
  if(!await js(`!!document.querySelector(".jv-dock textarea")`))await h.openChat("manual");
  await expect("after a reload nothing live survives: no live panel",panel,s=>s===null);

  await expect("Voice, the microphone and live calls were never used",async()=>({mic:await p("mic"),voice:await p("voice")}),s=>!s.mic&&!s.voice);
});
