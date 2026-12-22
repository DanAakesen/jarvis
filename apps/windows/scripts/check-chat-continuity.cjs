// Offline: Interactive Chat is one continuous transcript. Every loaded turn keeps the full message components, one size and one
// width, and a new reply never shrinks, fades, remounts or restyles the turns above it. History and search only scroll to anchors
// in that transcript; History alone lists compact previews.
// Same real preload, real chat transport and synthetic history/SSE as check-chat-modes, with paged history.
// Proves, in the real Electron window: no earlier-turn previews, no Open exchange, no faded turn; no exchange bar or message
// count; long and short prior replies, several proactive replies and a heading/list/code/table reply read in full; Interactive
// prints the words Manual prints; a new reply leaves the earlier DOM nodes and their style untouched; a reader who scrolled back
// is not moved by streaming; History scrolls and marks the exchange being read and still loads older turns; a mode switch and
// older-history pagination keep the reading line; Studio keeps its exchange; narrow, wide, dark and light; Voice, the microphone
// and live calls are never used.
// Screenshots: CHAT_SHOTS or ./chat-shots. Build first, then: npx electron scripts/check-chat-continuity.cjs
const {run}=require("./chat-harness.cjs");

const minute=60000,now=Date.now();
const at=ms=>new Date(now-ms).toISOString();
const row=(id,role,text,ms,extra={})=>({id:String(id),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:at(ms),toolCalls:[],attachments:[],...extra});
const GREETING="Good morning, Dan. Quiet start today, and the roads are dry.";
const NEWS="Two things changed overnight.\n\nThe harbour plan was moved to Thursday, and Mia confirmed she is joining from the boat. Neither needs anything from you yet.";
const CHECKIN="Quick check-in before lunch: the 13:00 table is held under your name until 13:20, and the walk back is about eleven minutes.";
const AGENDA=[
  "Here is today in the order it will matter.",
  "09:30 Standup with the platform team, which is the only fixed meeting before lunch.",
  "11:00 Review of the harbour plan, with Mia joining from the boat.",
  "13:00 Lunch with the neighbours, and nothing else is booked until the afternoon.",
  "15:30 Dentist, so leave the house by 15:00 to be on time.",
  "17:00 The evening is open, which makes it the best time for the long walk.",
  "Nothing here has been booked or changed, and every time comes from your calendar.",
].join("\n\n");
const REPORT=[
  "Here is the weekend plan, grouped by what needs a decision.",
  "## Decide today\n\nThe cabin is yours until Sunday noon, so the only open choice is the bus home. Mia wants the late one, which leaves at 19:20.",
  "## Pack\n\n- The blue tent pegs and the lantern.\n- The spare gas, because the cabin stove is almost empty.\n- A warm layer for the evening on the water.",
  "## The route\n\n```\nFriday 15:30  leave home\nFriday 17:10  cabin, key in the box\nSunday 10:00  clean and lock up\n```",
  "Everything above comes from your notes and the calendar, and nothing has been booked or changed. See [the cabin guide](https://cabin.example/guide) for the full checklist.",
].join("\n\n");
const TABLE={version:1,id:"5d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c11",type:"view",title:"Release checks",source:{label:"Jarvis",issuedAt:new Date(now).toISOString()},summary:"Review progress.",
  data:{view:{version:1,renderer:"table",title:"Release checks",source:{id:"now",status:"complete"},data:{columns:["Area","Checks"],rows:[["Calendar",2],["Notes",3]]}}}};
const older=[];
for(let n=0;n<20;n++){
  older.push(row(100+n*2,"dan","Earlier question number "+(n+1)+".",(900-n*30)*minute));
  older.push(row(101+n*2,"jarvis","Earlier answer number "+(n+1)+".",(900-n*30)*minute-minute));
}
const seed=[
  ...older,
  row(200,"jarvis",GREETING,300*minute),
  row(201,"jarvis",NEWS,240*minute),
  row(202,"jarvis",CHECKIN,200*minute),
  row(210,"dan","What is on my agenda today?",170*minute),
  row(211,"jarvis",AGENDA,169*minute),
  row(220,"dan","Show me the release checks.",120*minute),
  row(221,"jarvis","Two areas have checks in progress. Calendar has two and Notes has three.",119*minute,{blocks:[TABLE]}),
  row(230,"dan","Thanks.",90*minute),
  row(231,"jarvis","Anytime.",89*minute),
  row(240,"dan","Plan the cabin weekend for me, and keep it in the order it will matter, with what to pack and the route.",60*minute),
  row(241,"jarvis",REPORT,59*minute),
];
const PAGE=14;

let live=null;
run({name:"chat-continuity",seed,firstId:1000,shots:process.env.CHAT_SHOTS,timeout:540000,
  // Newest rows first, page by page, like the server: `before` is exclusive and nextCursor names the oldest row sent.
  workspace:(op,input)=>{
    if(op==="conversationSearch"){
      const q=String(input?.q??"").toLowerCase();
      return {hasMore:false,results:(live??seed).filter(r=>r.text.toLowerCase().includes(q)).reverse().map(r=>({role:r.role,snippet:r.text.slice(0,120),messageId:r.id,sessionId:"900",at:r.at,source:"chat"}))};
    }
    if(op!=="history"||input?.sourceMessageId)return undefined;
    const rows=(live??seed).filter(r=>input?.before?Number(r.id)<Number(input.before):true);
    const page=rows.slice(-PAGE);
    return {messages:page.map(r=>({...r})),nextCursor:rows.length>page.length?page[0].id:null};
  },
},async h=>{
  const {p,expect,until,press,sleep,wc,calls}=h;
  live=h.rows;
  const ev=js=>wc.executeJavaScript(js);
  const shot=name=>h.shot(name);
  const mode=name=>press(name==="manual"?"Manual":"Interactive",".jv-mode-switch");
  const reading=()=>h.reading(), pick=n=>h.pickExchange(n);
  const barGone=()=>ev(`(()=>{const c=document.querySelector(".jv-chat");return !c.querySelector(".jv-ic-nav")&&!/messages loaded|Previous exchange|Next exchange|Latest exchange/.test(c.querySelector(":scope > .jv-pagehead").textContent)&&!!c.querySelector('.jv-pagehead .jv-ic-tools [aria-label="History"]')})()`);
  const ids=()=>ev(`[...document.querySelectorAll(".jv-chatscroll [data-message]")].map(e=>e.dataset.message)`);
  const count=needle=>ev(`document.querySelector(".jv-chatscroll").textContent.split(${JSON.stringify(needle)}).length-1`);
  const scroll=top=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll");s.style.scrollBehavior="auto";s.scrollTop=${top};})()`);
  const pos=()=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll");return {top:s.scrollTop,max:s.scrollHeight-s.clientHeight,h:s.clientHeight}})()`);
  // Where each message sits against the top of the scroller, its own size, and what the reader would actually see of it.
  const layout=()=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),t=s.getBoundingClientRect().top;
    return Object.fromEntries([...s.querySelectorAll("[data-message]")].map(e=>{
      const r=e.getBoundingClientRect(),md=e.querySelector(".jarvis-markdown"),b=e.querySelector(".jv-bubble");
      const g=b||md;let alpha=1;for(let n=g||e;n&&n!==s;n=n.parentElement)alpha*=parseFloat(getComputedStyle(n).opacity);
      return [e.dataset.message,{top:Math.round(r.top-t),h:Math.round(r.height),alpha:+alpha.toFixed(2),font:g?parseFloat(getComputedStyle(g).fontSize):0,width:Math.round((g||e).getBoundingClientRect().width),user:e.classList.contains("is-user"),text:(g||e).textContent.trim()}];}));})()`);
  const leads=()=>ev(`[...document.querySelectorAll(".jv-chatscroll .jv-reply p.jv-lead")].map(e=>({id:e.closest("[data-message]").dataset.message,size:parseFloat(getComputedStyle(e).fontSize),width:Math.round(e.getBoundingClientRect().width)}))`);
  const marks=()=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),t=s.getBoundingClientRect().top;return [...s.querySelectorAll("[data-exchange-start]")].map(e=>({id:e.dataset.exchangeStart,top:Math.round(e.getBoundingClientRect().top-t)}))})()`);
  const stamp=()=>ev(`document.querySelectorAll(".jv-chatscroll [data-message]").forEach(e=>e.setAttribute("data-stamp","kept"))`);
  const stamped=()=>ev(`[...document.querySelectorAll(".jv-chatscroll [data-message][data-stamp]")].map(e=>e.dataset.message)`);
  const lineOf=id=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),e=s.querySelector('[data-message="${id}"]');return e?Math.round(e.getBoundingClientRect().top-s.getBoundingClientRect().top):null})()`);
  const firstSeen=()=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),t=s.getBoundingClientRect().top;return [...s.querySelectorAll("[data-message]")].find(x=>x.getBoundingClientRect().bottom>t+1).dataset.message})()`);
  const styles=()=>ev(`Object.fromEntries([...document.querySelectorAll(".jv-chatscroll [data-message]")].map(e=>{const g=e.querySelector(".jv-bubble")||e.querySelector(".jarvis-markdown")||e;const s=getComputedStyle(g);return [e.dataset.message,[s.fontSize,s.opacity,Math.round(g.getBoundingClientRect().width),g.textContent.trim()].join("|")]}))`);
  const near=(a,b,d=4)=>a!==null&&b!==null&&Math.abs(a-b)<=d;
  // Scrolls only the transcript, as a wheel would; scrollIntoView would also move the page around it.
  const toMark=id=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),m=s.querySelector('[data-exchange-start="${id}"]');s.style.scrollBehavior="auto";s.scrollTop+=m.getBoundingClientRect().top-s.getBoundingClientRect().top-24;})()`);

  await h.openChat("manual");
  await h.stubMicrophone();
  await expect("Manual loads the newest page and offers Earlier messages",async()=>({n:(await ids()).length,more:await ev(`[...document.querySelectorAll(".jv-chatscroll button")].some(b=>/Earlier messages/.test(b.textContent))`)}),s=>s.n>=2&&s.n<PAGE&&s.more);

  // Interactive: one transcript with every loaded turn, never a preview.
  await mode("interactive");
  await expect("Interactive mounts every loaded turn as a full message",async()=>(await ids()).length,n=>n===PAGE);
  await expect("there are no earlier-turn previews, no Open exchange, no Show more and no cue",()=>ev(`({previews:document.querySelectorAll("[class*='jv-ic-earlier'],[data-prior-exchange],.jv-ic-cue").length,open:/Open exchange|Show more/.test(document.querySelector(".jv-chatscroll").textContent)})`),s=>s.previews===0&&!s.open);
  await expect("the newest exchange rests at the top of the reading area",async()=>(await marks()).at(-1).top,t=>t>=0&&t<=40);
  await shot("01-interactive-wide-dark-rest");

  // Full prose, identical to Manual, with the Markdown hierarchy kept.
  const interactiveLayout=await layout();
  await mode("manual");await sleep(500);
  const manualLayout=await layout();
  await mode("interactive");await sleep(500);
  const squash=t=>t.replace(/\s+/g,"");
  await expect("Interactive prints exactly the words Manual prints for every loaded message",async()=>Object.keys(manualLayout).every(id=>interactiveLayout[id]&&squash(interactiveLayout[id].text)===squash(manualLayout[id].text)),v=>v===true);
  await expect("every loaded turn is fully readable: none is faded and every reply has one size and one width",async()=>{
    const l=Object.values(await layout()),replies=l.filter(x=>!x.user);
    return {faded:l.filter(x=>x.alpha<0.99).length,sizes:new Set(replies.map(x=>x.font)).size,widths:new Set(replies.map(x=>x.width)).size};
  },s=>s.faded===0&&s.sizes===1&&s.widths===1);
  await expect("the lead is a calm size on every reply, never a poster headline",async()=>{const l=await leads();return {n:l.length,max:Math.max(...l.map(x=>x.size)),sizes:new Set(l.map(x=>x.size)).size};},s=>s.n>=3&&s.max<=36&&s.sizes<=2);
  await expect("the report keeps its headings, list, code and link",()=>ev(`(()=>{const m=document.querySelector('[data-message="241"] .jarvis-markdown');return {h:m.querySelectorAll("h2").length,li:m.querySelectorAll("li").length,pre:m.querySelectorAll("pre").length,a:m.querySelectorAll("a").length}})()`),s=>s.h===3&&s.li===3&&s.pre===1&&s.a===1);
  await expect("owner messages are right-aligned bubbles",()=>ev(`(()=>{const s=document.querySelector(".jv-thread").getBoundingClientRect();return [...document.querySelectorAll(".jv-turn.is-user .jv-bubble")].every(b=>{const r=b.getBoundingClientRect();return r.right>=s.right-4&&r.left>s.left+40})})()`),v=>v===true);
  await expect("each reply carries the Jarvis identity",()=>ev(`[...document.querySelectorAll(".jv-chatscroll .jv-turn.is-reply")].every(e=>e.querySelector(".jv-reply-head"))`),v=>v===true);

  // History only scrolls; the transcript is never swapped.
  await expect("there is no exchange bar or message count, and History is in the header",barGone,v=>v===true);
  const total=await h.inHistory("return b.length;");
  await expect("History marks the newest exchange as being read",reading,c=>c===total+" of "+total);
  await stamp();
  const before=await pos();
  await pick(1);
  await expect("choosing the previous exchange scrolls up through the same transcript",async()=>({top:(await pos()).top,c:await reading(),ids:(await ids()).length}),s=>s.top<before.top&&s.c===(total-1)+" of "+total&&s.ids===PAGE,8000);
  await expect("the exchange it went to is at the top",async()=>(await marks()).find(x=>x.id==="230")?.top,t=>t>=0&&t<=40);
  await shot("02-interactive-wide-dark-previous");
  await pick(3);
  await expect("History reaches the agenda exchange, still the same transcript",async()=>({c:await reading(),ids:(await ids()).length,stamped:(await stamped()).length}),s=>s.c===(total-3)+" of "+total&&s.ids===PAGE&&s.stamped===PAGE,8000);
  await pick(0);
  await expect("the newest History entry returns to the newest reply",async()=>({c:await reading(),rest:(await marks()).at(-1).top}),s=>s.c===total+" of "+total&&s.rest<=40,8000);

  // History: the only compact previews. A jump scrolls, and nothing in the transcript changes.
  await press("History",".jv-ic-tools");
  await expect("History lists every loaded exchange, newest first, and offers older ones",()=>ev(`(()=>{const b=[...document.querySelectorAll(".jv-ic-history__list button")];return {n:b.length,first:b[0]?.textContent,more:b.at(-1)?.textContent}})()`),s=>s.n>=total&&/Plan the cabin weekend/.test(s.first)&&/Load earlier/.test(s.more));
  await shot("03-interactive-wide-dark-history");
  await ev(`[...document.querySelectorAll(".jv-ic-history__list button")].find(b=>/agenda today/.test(b.textContent)).click()`);
  await expect("choosing an exchange scrolls to it, closes the list and keeps every turn",async()=>({open:await ev(`!!document.querySelector(".jv-ic-history__list")`),top:(await marks()).find(x=>x.id==="210")?.top,ids:(await ids()).length,stamped:(await stamped()).length}),s=>!s.open&&s.top>=0&&s.top<=40&&s.ids===PAGE&&s.stamped===PAGE,8000);
  await expect("the agenda reads in full beside the turns around it",()=>count("Nothing here has been booked or changed, and every time comes from your calendar."),n=>n===1);
  await shot("04-interactive-wide-dark-agenda");

  // Studio keeps the exchange it was opened on, even while reading on.
  await toMark("220");await sleep(700);
  await expect("the result is inline before Studio opens",()=>ev(`document.querySelectorAll(".jv-chatscroll .inline-result").length`),n=>n===1);
  await press("Studio",".jv-ic-tools");
  await expect("Studio shows the same result beside the conversation once",()=>ev(`({studio:document.querySelectorAll(".jv-ic-studio .inline-result").length,inline:document.querySelectorAll(".jv-chatscroll .inline-result").length})`),s=>s.studio===1&&s.inline===0);
  await shot("05-interactive-wide-dark-studio");
  await pick(0);
  await expect("reading on does not move the result out of Studio",()=>ev(`({studio:document.querySelectorAll(".jv-ic-studio .inline-result").length,inline:document.querySelectorAll(".jv-chatscroll .inline-result").length})`),s=>s.studio===1&&s.inline===0);
  await press("Close Studio");
  await expect("closing Studio returns the result inline",()=>ev(`document.querySelectorAll(".jv-chatscroll .inline-result").length`),n=>n===1);

  // A new reply while following: the turns above are the same nodes, the same size, the same words.
  await pick(0);await sleep(500);
  await stamp();
  const stylesBefore=await styles();
  await until(()=>p("type","And what about tomorrow?"),"type follow-up");await sleep(250);
  const sent=h.rows.length;
  await p("focusField");await h.key("Enter");
  await until(()=>h.rows.length>sent,"turn accepted");
  h.send("delta",{text:"Tomorrow is lighter: only the 10:00 call."});
  await expect("the new question joins the newest exchange in view and the reply streams below it",async()=>({m:(await marks()).at(-1),reply:await count("Tomorrow is lighter"),h:(await pos()).h}),s=>s.reply===1&&s.m.top>=0&&s.m.top<s.h);
  const reply=h.make("jarvis","Tomorrow is lighter: only the 10:00 call.");
  h.rows.push(reply);h.send("done",reply);h.close();
  await sleep(700);
  await expect("every earlier turn is the same element as before, with the same size, opacity, width and words",async()=>{
    const now=await styles(),kept=await stamped(),all=await ids();
    return {same:Object.keys(stylesBefore).every(id=>now[id]===stylesBefore[id]),kept:kept.length===Object.keys(stylesBefore).length,duplicate:all.length-new Set(all).size};
  },s=>s.same&&s.kept&&s.duplicate===0);
  await expect("the previous reply is still readable above, not previewed",async()=>{const l=await layout();return {text:l["241"].text.includes("blue tent pegs"),alpha:l["241"].alpha};},s=>s.text&&s.alpha===1);
  await expect("History lists the new exchange once, as the one being read",reading,c=>c===(total+1)+" of "+(total+1));
  await shot("06-interactive-wide-dark-new-reply");
  await expect("Time and Copy sit beside the Jarvis name, readable, never out by the sun",()=>ev(`(()=>{const h=[...document.querySelectorAll(".jv-chatscroll .jv-reply-head")].at(-1),b=h.querySelector(":scope > b").getBoundingClientRect(),el=h.querySelector(".jv-reply-meta"),m=el.getBoundingClientRect();return {gap:Math.round(m.left-b.right),op:getComputedStyle(el).opacity,time:!!el.textContent.trim()}})()`),s=>s.gap>=0&&s.gap<=48&&s.op==="1"&&s.time);
  await expect("the top edge of the transcript does not fade readable lines",()=>ev(`getComputedStyle(document.querySelector(".jv-chatscroll")).maskImage`),m=>!/^linear-gradient\([^,]+, rgba\(0, 0, 0, 0\)/.test(m));
  await expect("a new reply brings back no exchange bar or message count",barGone,v=>v===true);

  // A reader who scrolled back mid-stream keeps the line while the reply grows and lands.
  await until(()=>p("type","Anything else I should know?"),"type second follow-up");await sleep(250);
  const sent2=h.rows.length;
  await p("focusField");await h.key("Enter");
  await until(()=>h.rows.length>sent2,"second turn accepted");
  h.send("delta",{text:"Only that "});await sleep(400);
  await scroll(40);await sleep(500);
  const readingId=await firstSeen();
  const lineBefore=await lineOf(readingId);
  for(const text of ["the ferry desk ","closes at 20:00."]){h.send("delta",{text});await sleep(300);}
  await expect("while a reply streams the reader's line does not move",()=>lineOf(readingId),l=>near(l,lineBefore,3));
  const reply2=h.make("jarvis","Only that the ferry desk closes at 20:00.");
  h.rows.push(reply2);h.send("done",reply2);h.close();
  await sleep(600);
  await expect("after the reply arrives the line is where it was and Jump to latest is offered",async()=>({line:await lineOf(readingId),jump:await ev(`!!document.querySelector(".jv-chat__jump")`)}),s=>near(s.line,lineBefore,3)&&s.jump);
  await ev(`document.querySelector(".jv-chat__jump").click()`);
  await expect("Jump to latest returns to the newest exchange",async()=>({c:await reading(),total,m:(await marks()).at(-1).top,h:(await pos()).h}),s=>{const [a,b]=s.c.split(" of ").map(Number);return a===b&&b>=s.total+2&&s.m>=0&&s.m<s.h;},8000);

  // Mode switch from a scrolled position keeps the reading line, both ways.
  await toMark("210");await sleep(600);
  const anchorId=await firstSeen();
  const lineA=await lineOf(anchorId);
  await mode("manual");await sleep(700);
  await expect("Manual keeps the reading line",async()=>({line:await lineOf(anchorId),was:lineA}),s=>near(s.line,s.was,6));
  await mode("interactive");await sleep(700);
  await expect("Interactive returns to the same reading line",async()=>({line:await lineOf(anchorId),was:lineA}),s=>near(s.line,s.was,6));
  await expect("History marks the exchange being read, not the newest",reading,c=>/^\d+ of /.test(c)&&c!==(total+2)+" of "+(total+2));

  // Search jumps scroll the transcript and nothing around it: the page header stays, the match is in view and the line survives a mode switch.
  const chrome=()=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),h=document.querySelector(".jv-chat > .jv-pagehead").getBoundingClientRect();let up=0;for(let n=s.parentElement;n;n=n.parentElement)up+=n.scrollTop;return {head:h.top>=0&&h.bottom>0,up,page:document.scrollingElement.scrollTop}})()`);
  const search=async(needle,label)=>{
    await ev(`(()=>{const f=document.querySelector(".jv-chatsearch input");f.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(f,${JSON.stringify(needle)});f.dispatchEvent(new Event("input",{bubbles:true}))})()`);
    await expect(label+": search finds the loaded message",()=>ev(`document.querySelectorAll(".jv-chatsearch .jv-hit").length`),n=>n>=1,8000);
    await ev(`document.querySelector(".jv-chatsearch .jv-hit").click()`);
    await sleep(900);
    await ev(`document.querySelector('.jv-chatsearch [aria-label="Clear search"]')?.click()`);
  };
  const inScroller=id=>ev(`(()=>{const s=document.querySelector(".jv-chatscroll"),e=s.querySelector('[data-message="${id}"]');if(!e)return null;const r=e.getBoundingClientRect(),t=s.getBoundingClientRect();return {top:Math.round(r.top-t.top),bottom:Math.round(r.bottom-t.top),h:s.clientHeight}})()`);
  await pick(0);await sleep(600);
  await search("dentist","Interactive");
  await expect("a search jump in Interactive keeps the page header and shows the match inside the transcript",async()=>({c:await chrome(),at:await inScroller("211")}),s=>s.c.head&&s.c.up===0&&s.c.page===0&&s.at&&s.at.top>=0&&s.at.top<s.at.h-40,8000);
  await expect("History marks the exchange the match belongs to",async()=>({c:await reading(),want:(await marks()).findIndex(m=>m.id==="210")+1}),s=>/^(\d+) of /.test(s.c)&&Number(s.c.split(" of ")[0])===s.want);
  await shot("15-interactive-wide-dark-search-jump");
  await mode("manual");await sleep(700);
  await expect("the match stays in view when Manual takes over",async()=>({at:await inScroller("211"),c:await chrome()}),s=>s.at&&s.at.top>=0&&s.at.top<s.at.h-40&&s.c.head&&s.c.up===0);
  await mode("interactive");await sleep(700);
  await expect("and again when Interactive returns",async()=>({at:await inScroller("211"),c:await chrome()}),s=>s.at&&s.at.top>=0&&s.at.top<s.at.h-40&&s.c.head&&s.c.up===0);
  // Manual-origin reading position: scrolled somewhere unaligned in Manual, carried to Interactive and back.
  await mode("manual");await sleep(700);
  const manualMax=(await pos()).max;
  await scroll(Math.round(manualMax*0.45));await sleep(700);
  const manualId=await firstSeen(), manualLine=await lineOf(manualId);
  await expect("Manual is mid-thread, not following",()=>ev(`!!document.querySelector(".jv-chat__jump")`),v=>v===true);
  await mode("interactive");await sleep(900);
  await expect("Interactive lands on the line Manual was reading and is not at the newest exchange",async()=>({line:await lineOf(manualId),c:await reading(),jump:await ev(`!!document.querySelector(".jv-chat__jump")`)}),s=>near(s.line,manualLine,6)&&s.jump&&Number(s.c.split(" of ")[0])<Number(s.c.split(" of ")[1]),8000);
  await mode("manual");await sleep(900);
  await expect("Manual returns to that line",async()=>({line:await lineOf(manualId)}),s=>near(s.line,manualLine,6));
  await search("Thanks","Manual");
  await expect("Manual search jump also scrolls only the transcript",async()=>({c:await chrome(),at:await inScroller("230")}),s=>s.c.head&&s.c.up===0&&s.c.page===0&&s.at&&s.at.top>=0&&s.at.top<s.at.h-20,10000);
  await mode("interactive");await sleep(700);
  await pick(0);await sleep(500);

  // Older history joins the transcript above the reader without moving them, from History and by scrolling up.
  const beforeMore=(await ids()).length;
  await h.inHistory(`document.querySelector(".jv-ic-history__more").click();`);
  await expect("History still loads earlier conversations, each turn once",async()=>{const all=await ids();return {n:all.length,dup:all.length-new Set(all).size};},s=>s.n>beforeMore&&s.dup===0,10000);
  await sleep(800);
  const beforeScroll=(await ids()).length;
  await scroll(0);
  await expect("scrolling to the top loads older turns once and keeps every turn once",async()=>{const all=await ids();return {n:all.length,dup:all.length-new Set(all).size,old:await count("Earlier question number 1.")};},s=>s.n>beforeScroll&&s.dup===0&&s.old===1,10000);
  await sleep(800);
  await scroll(0);await sleep(300);
  const seen=await firstSeen(), lineP=await lineOf(seen);
  await sleep(1200);
  await expect("older pages keep the reading line and never duplicate",async()=>{const all=await ids();return {line:await lineOf(seen),dup:all.length-new Set(all).size};},s=>near(s.line,lineP,8)&&s.dup===0,8000);
  await pick(0);
  await shot("07-interactive-wide-dark-after-older");

  // Several complete exchanges read together on a tall window: nothing shrinks, fades or becomes a preview.
  await h.resize(1360,1200);
  await toMark("220");await sleep(700);
  await expect("several full exchanges are on screen at once, every one at full strength",async()=>{
    const s=await marks(),l=Object.values(await layout()),h2=(await pos()).h;
    return {inView:s.filter(m=>m.top>=0&&m.top<h2-120).length,faded:l.filter(x=>x.alpha<0.99).length};
  },s=>s.inView>=3&&s.faded===0,8000);
  await shot("16-interactive-wide-dark-several-exchanges");
  await h.resize(1360,940);await sleep(500);
  await pick(0);await sleep(500);

  // Narrow and light, same transcript.
  await h.resize(760,900);
  await expect("narrow: nothing overflows and the newest exchange is in view",async()=>({m:(await marks()).at(-1).top,h:(await pos()).h,overflow:await ev(`document.querySelector(".jv-chatscroll").scrollWidth>document.querySelector(".jv-chatscroll").clientWidth+1`)}),s=>s.m>=0&&s.m<s.h&&!s.overflow,8000);
  await shot("08-interactive-narrow-dark");
  await expect("narrow: the header fits, with History as a named icon and no message count",async()=>({gone:await barGone(),fits:await ev(`(()=>{const h=document.querySelector(".jv-chat > .jv-pagehead"),b=h.querySelector('[aria-label="History"]');return h.scrollWidth<=h.clientWidth+1&&b.getBoundingClientRect().right<=h.getBoundingClientRect().right&&getComputedStyle(b.querySelector("span")).display==="none"})()`)}),s=>s.gone&&s.fits);
  await search("dentist","Narrow");
  await expect("narrow: a search jump keeps the page header and shows the match",async()=>({c:await chrome(),at:await inScroller("211")}),s=>s.c.head&&s.c.up===0&&s.c.page===0&&s.at&&s.at.top>=0&&s.at.top<s.at.h-40,8000);
  await pick(1);await sleep(700);
  await shot("09-interactive-narrow-dark-previous");
  await h.resize(1360,940);
  await p("theme","light");await sleep(600);
  await ev(`document.querySelector(".jv-chat__jump")?.click()`);await sleep(500);
  await shot("10-interactive-wide-light");
  await toMark("240");await sleep(700);
  await shot("11-interactive-wide-light-report");
  await h.resize(760,900);await sleep(300);
  await shot("12-interactive-narrow-light");
  await mode("manual");await sleep(500);
  await shot("13-manual-narrow-light");
  await h.resize(1360,940);
  await shot("14-manual-wide-light");
  await p("theme","dark");
  await mode("interactive");

  await expect("Voice, the microphone and live calls were never used",async()=>({mic:await p("mic"),start:calls.start,voice:await p("voice")}),s=>s.mic===0&&s.start===0&&!s.voice);
});
