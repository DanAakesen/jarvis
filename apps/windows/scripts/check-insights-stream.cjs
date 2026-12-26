// Offline: the real preload, the real chat transport and the backend's real SSE framing (conversation.ts streamEvent,
// hub events from isJarvisActivityEvent) around a synthetic server. Nothing leaves this PC and no account is used.
// Proves what a streamed turn renders in Chat: the narrow thread's Insights, the wide Actions column, the compact browser and the widget's Activity.
// Build first (vite build) and run with Electron: npx electron scripts/check-insights-stream.cjs
const {app,BrowserWindow,ipcMain}=require("electron");
const {join}=require("node:path");
const {mkdtempSync,readFileSync,rmSync}=require("node:fs");
const {tmpdir}=require("node:os");
const temp=mkdtempSync(join(tmpdir(),"jarvis-insights-"));
app.setPath("userData",temp);
app.disableHardwareAcceleration();
const finish=code=>{try{rmSync(temp,{recursive:true,force:true});}catch{}app.exit(code);};
setTimeout(()=>{console.error("Insights stream check timed out");finish(1);},170000).unref();

// The server side. The turn body is a queue the scenario feeds, written exactly as conversation.ts frames it.
const rows=[];let nextId=100,persistedCall=500,draft={text:"",revision:0},queue=null,hold=null;
const encoder=new TextEncoder();
const frame=(name,data)=>"event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n";
function openBody(){
  const chunks=[];let wake=null,closed=false;
  queue={
    push(name,data){
      // A frame can arrive split across network chunks.
      const bytes=encoder.encode(frame(name,data)),cut=Math.max(1,bytes.length>>1);
      chunks.push(bytes.slice(0,cut),bytes.slice(cut));wake?.();
    },
    close(){closed=true;wake?.();},
  };
  return {async *[Symbol.asyncIterator](){
    for(;;){
      if(chunks.length){yield chunks.shift();continue;}
      if(closed)return;
      await new Promise(r=>{wake=r;});
    }
  }};
}
const answer=(status,json,body)=>({status,ok:status<400,json:async()=>json,body,text:async()=>JSON.stringify(json)});
const ownerRow=text=>({id:String(nextId++),sessionId:"900",channel:"chat",language:"en",role:"dan",text,model:null,interrupted:false,voiceMinutes:0,at:new Date().toISOString(),toolCalls:[],attachments:[]});
async function request(method,path,body){
  if(method==="POST"&&path==="/conversation/sessions")return answer(200,{id:"900"});
  if(method==="POST"&&path==="/conversation/sessions/900/turns"){
    const user=ownerRow(body.text);
    rows.push(user);draft={text:"",revision:draft.revision+1};
    const stream=openBody();
    queue.push("user",user);
    return answer(200,{},stream);
  }
  if(method==="POST"&&path==="/conversation/sessions/900/steer"){
    const steering=ownerRow(body.text);
    rows.push(steering);draft={text:"",revision:draft.revision+1};
    return answer(202,steering);
  }
  if(method==="GET"&&path==="/conversation/turns/active"){await hold;return answer(200,{turns:[]});}
  // A dropped stream is rejoined through the turn's own events; the fixture's turn has ended, as a real finished one answers 404.
  if(method==="GET"&&/^\/conversation\/sessions\/900\/turns\/[^/]+\/events$/.test(path)){await hold;return answer(404,{error:"That turn is no longer running."});}
  throw Error("Unexpected fixture request "+method+" "+path);
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// Probes that run inside the page. They only read what the owner can see.
const probe=`window.__probe={
  beats:scope=>[...document.querySelectorAll((scope||"")+" .jv-ic-beat")].map(e=>({id:e.dataset.insightId,status:e.dataset.insightStatus,
    text:e.querySelector(".jv-ic-beat__text")?.textContent??"",meta:e.querySelector(".jv-ic-beat__meta")?.textContent??""})),
  // The newest turn's own Insights, so rows of earlier unanswered turns above it are never counted.
  last:()=>[...(([...document.querySelectorAll(".jv-ic-insights")].at(-1))?.querySelectorAll(".jv-ic-beat")??[])].map(e=>({id:e.dataset.insightId,status:e.dataset.insightStatus,
    text:e.querySelector(".jv-ic-beat__text")?.textContent??"",meta:e.querySelector(".jv-ic-beat__meta")?.textContent??""})),
  manual:()=>[...(([...document.querySelectorAll(".jv-activity")].at(-1))?.querySelectorAll(".jv-activity__list li")??[])].map(e=>({status:e.dataset.insightStatus,
    text:e.querySelector(".jv-activity__text")?.textContent??"",meta:e.querySelector(".jv-activity__meta")?.textContent??""})),
  reel:scope=>{
    const reel=document.querySelector((scope||"")+" .jv-ic-reel");
    if(!reel)return null;
    const box=reel.getBoundingClientRect(),rows=[...reel.querySelectorAll(".jv-ic-beat")];
    const inside=rows.filter(e=>{const b=e.getBoundingClientRect();return b.top>=box.top-1&&b.bottom<=box.bottom+1;}).length;
    const room=Math.max(0,reel.scrollHeight-reel.clientHeight);
    return {rows:rows.length,visible:inside,scrollable:room>6,atBottom:room-reel.scrollTop<=14,top:reel.scrollTop,latest:!!document.querySelector((scope||"")+" .jv-ic-insights__latest")};
  },
  panel:scope=>{
    const el=document.querySelector((scope||"")+" .jv-ic-insights");
    return el?{open:el.dataset.insightsOpen==="true",live:el.dataset.insightsLive==="true",count:el.querySelector(".jv-ic-insights__count")?.textContent??""}:null;
  },
  warn:()=>({
    activity:[...document.querySelectorAll(".jv-activity__warn")].at(-1)?.textContent?.trim()??"",
    insights:[...document.querySelectorAll(".jv-ic-insights__warn")].at(-1)?.textContent?.trim()??"",
  }),
  // How many places show this notice: the composer's notice line, and any assertive alert (Voice's duplicate used to be one).
  notices:text=>({
    composer:[...document.querySelectorAll(".jv-dock [role=alert], .jv-dock [role=status]")].filter(e=>e.textContent.includes(text)).length,
    alerts:[...document.querySelectorAll("[role=alert]")].filter(e=>e.textContent.includes(text)).length,
  }),
  activity:()=>{
    const el=[...document.querySelectorAll(".jv-activity")].at(-1);
    return el?{live:el.dataset.activityLive==="true",open:el.classList.contains("is-open"),count:el.querySelector(".jv-activity__count")?.textContent??"",
      latest:el.querySelector(".jv-activity__latest")?.textContent??""}:null;
  },
  lines:()=>[...document.querySelectorAll(".jv-syn-line:not([data-past])")].map(e=>({state:e.dataset.state,
    text:e.querySelector(".jv-syn-line__label")?.textContent??""})),
  messages:()=>[...document.querySelectorAll("[data-message]")].map(e=>e.dataset.message),
  compact:()=>{
    const el=document.querySelector(".jv-ic-compact");
    return el?{reply:el.querySelector(".jv-ic-compact__reply")?.textContent??"",text:el.textContent}:null;
  },
  click:(label,scope)=>{
    const b=[...document.querySelectorAll((scope||"")+" button")].find(e=>e.ariaLabel===label||e.innerText===label||e.textContent===label);
    if(!b)return false;b.click();return true;
  },
  tap:selector=>{const b=[...document.querySelectorAll(selector)].at(-1);if(!b)return false;b.click();return true;},
  scrollReel:(top,scope)=>{const r=document.querySelector((scope||"")+" .jv-ic-reel");if(!r)return false;r.scrollTop=top;return true;},
  type:text=>{
    const field=document.querySelector("textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,text);
    field.dispatchEvent(new Event("input",{bubbles:true}));return true;
  },
};true`;

app.whenReady().then(async()=>{
  const {createChatTransport}=await import("../electron/chat-transport.mjs");
  const preload=join(__dirname,"../electron/preload.cjs");
  const w=new BrowserWindow({show:false,width:1360,height:940,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false,preload}});
  const wc=w.webContents;
  wc.setWindowOpenHandler(()=>({action:"deny"}));
  wc.on("will-navigate",e=>e.preventDefault());
  wc.on("console-message",d=>{if(d.level==="error")console.error("[renderer]",d.message);});
  const chat=createChatTransport(request,event=>{if(!wc.isDestroyed())wc.send("owner:chat-event",event);});
  const handlers={
    "owner:account":()=>({name:"Fixture"}),
    "owner:appearance":()=>({data:{appearance:{},effective:{theme:"dark"},options:{fields:{},orbPresets:[]}},etag:'"1"'}),
    "widget:full-app":()=>true,
    "widget:placement":()=>({edge:"right",x:0,y:0}),
    "app:update-state":()=>({state:"idle"}),
    "owner:load-library-drafts":()=>({lease:"fixture",data:{format:1,notes:[],tasks:[]}}),
    "owner:chat-send":(...a)=>chat.send(...a),
    "owner:chat-resume":()=>chat.resume(),
    "owner:chat-stop":()=>chat.stop(),
    "owner:chat-steer":(...a)=>chat.steer(...a),
    "owner:workspace":(op,input)=>{
      switch(op){
        case "history":return {messages:rows.map(r=>({...r})),nextCursor:null};
        case "draft":return {...draft};
        case "writeDraft":draft={text:input.text,revision:draft.revision+1};return {...draft};
        case "loadLocal":return null;
        case "homeBrief":return {text:"",maxVisibleLines:2,state:"generated",unavailableSources:[]};
        case "preferences":case "preferenceOperations":return {noteSort:"updated",taskSort:"due",pinnedNotePaths:[],pinnedTaskIds:[],recentVisits:[]};
        case "notes":return {notes:[],hasMore:false};
        case "tasks":return {items:[]};
        case "calendar":return {events:[]};
        default:return {};
      }
    },
  };
  for(const channel of new Set(Array.from(readFileSync(preload,"utf8").matchAll(/invoke\("([^"]+)"/g),m=>m[1]))){
    ipcMain.handle(channel,(event,...args)=>{
      if(event.sender!==wc)throw Error("Unexpected sender");
      return (handlers[channel]??(()=>({})))(...args);
    });
  }
  await w.loadFile(join(__dirname,"../dist/index.html"));
  await wc.executeJavaScript(probe);
  const page=(expression,...args)=>wc.executeJavaScript("("+expression+")("+args.map(a=>JSON.stringify(a)).join(",")+")");
  const failures=[],passed=[];
  const h={
    page,sleep,failures,passed,rows,wc,
    size:(width,height)=>w.setContentSize(width,height),
    probe:(name,...args)=>wc.executeJavaScript("window.__probe."+name+"("+args.map(a=>JSON.stringify(a??null)).join(",")+")"),
    send:(name,data)=>queue.push(name,data),
    close:()=>queue.close(),
    // Holds the answer to "is a turn still running?" so a lost stream stays in its interrupted state until released.
    hold:()=>{let release;hold=new Promise(r=>{release=r;});return ()=>{hold=null;release();};},
    // Poll what the page shows until it satisfies the check, so no pixel or timing number is pinned.
    async expect(name,read,ok,wait=5000){
      let last;
      for(let spent=0;spent<=wait;spent+=100){
        last=await read();
        if(ok(last)){passed.push(name);return last;}
        await sleep(100);
      }
      failures.push(name+" -> "+JSON.stringify(last));
      return last;
    },
  };
  try{
    await scenario(h);
  }catch(error){failures.push(String(error?.stack||error));}
  console.log(passed.map(p=>"ok   "+p).join("\n"));
  if(failures.length)console.error(failures.map(f=>"FAIL "+f).join("\n"));
  finish(failures.length?1:0);
}).catch(e=>{console.error(e);finish(1);});

const uuid=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const started=(n,toolName,messageId)=>({type:"tool-call-started",activityId:uuid(n),source:"chat",toolName,messageId});
const finished=(n,toolName,messageId,outcome="ok")=>({type:"tool-call-finished",activityId:uuid(n),source:"chat",toolName,messageId,outcome});
const kinds=beats=>beats.map(b=>b.id.startsWith("tool:")?"tool":"say");

async function scenario(h){
  const {probe,expect,send,sleep,rows}=h;
  const until=async(read,label)=>{for(let i=0;i<100;i++){if(await read())return;await sleep(100);}throw Error("Timed out: "+label);};
  const press=async(label,scope)=>{await until(()=>probe("click",label,scope),"press "+label);await sleep(150);};
  const text=value=>probe("type",value);
  // Sends a message through the composer and returns the owner message id the server assigned.
  async function ask(value){
    const before=rows.length;
    await sleep(300);
    await until(()=>probe("type",value),"composer");await sleep(250);
    await press("Send message");
    await until(()=>rows.length>before,"turn accepted");
    return rows.at(-1).id;
  }
  const say=(kind,value)=>send(kind,{text:value});
  const tool=(event)=>send("tool_activity",event);
  function settle(userId,answerText,calls){
    // The tool_calls table is keyed by the owner message that started the turn, with its own numeric ids.
    rows.find(r=>r.id===userId).toolCalls=calls.map(([name,outcome="ok"])=>({id:String(persistedCall++),tool:name,outcome,taskId:null}));
    const reply={id:String(nextId++),sessionId:"900",channel:"chat",language:"en",role:"jarvis",text:answerText,model:null,interrupted:false,voiceMinutes:0,at:new Date().toISOString(),toolCalls:[],attachments:[]};
    rows.push(reply);send("done",reply);h.close();
    return reply;
  }

  await until(()=>probe("click","Open Chat"),"Open Chat");
  await press("Expand to full app");
  await press("Chat");
  await until(()=>h.page("()=>!!document.querySelector('textarea')"),"composer");
  // A narrow window has no Actions column, so the thread keeps every tool row.
  h.size(900,940);await sleep(400);

  // Interactive: live tool rows through the normal stream.
  let id=await ask("What is on my calendar tomorrow?");
  say("acknowledgment","On it.");
  tool(started(1,"calendar_search",id));
  const running=await expect("Interactive: tool_activity started renders a running row",()=>probe("beats"),
    b=>b.some(r=>r.id==="tool:"+uuid(1)&&r.status==="running"&&r.text==="Calendar search"&&r.meta.length>0));
  tool(finished(1,"calendar_search",id));
  await expect("Interactive: finished updates the same row in place",()=>probe("beats"),
    b=>b.filter(r=>r.id==="tool:"+uuid(1)).length===1&&b.find(r=>r.id==="tool:"+uuid(1))?.status==="ok"&&b.find(r=>r.id==="tool:"+uuid(1))?.meta.includes("Done")&&b.length===running.length);
  say("commentary","Now checking the weather.");
  tool(started(2,"get_weather",id));tool(finished(2,"get_weather",id,"error"));
  say("progress","Reading the lunch note.");
  tool(started(3,"vault_read_note",id));
  await expect("Interactive: public commentary interleaves with tool rows in arrival order",()=>probe("beats"),
    b=>kinds(b).join()==="say,tool,say,tool,say,tool"&&b[3].status==="error"&&b[3].meta.includes("Failed")&&b[5].status==="running");
  tool(finished(3,"vault_read_note",id));
  for(const [n,name] of [[4,"list_tasks"],[5,"mail_search"],[6,"workspace_command"]]){
    tool(started(n,name,id));tool(finished(n,name,id));
  }
  send("delta",{text:"Lunch at noon."});
  const reel=await expect("Interactive: a long live turn shows 4-5 rows in a scrollable reel that follows the latest",()=>probe("reel"),
    r=>r&&r.rows>=9&&r.scrollable&&r.visible>=4&&r.visible<=5&&r.atBottom);
  await probe("scrollReel",0);
  await expect("Interactive: scrolling up stops following and offers Latest",()=>probe("reel"),r=>r&&r.top<=4&&r.latest);
  tool(started(7,"calendar_search",id));
  await sleep(400);
  await expect("Interactive: a new live row does not pull the reel while the owner reads earlier rows",()=>probe("reel"),r=>r&&r.top<=4&&r.latest);
  await press("Latest");
  await expect("Interactive: Latest returns to the newest row",()=>probe("reel"),r=>r&&r.atBottom&&!r.latest);
  tool(finished(7,"calendar_search",id));
  const reply=settle(id,"Lunch at noon.",[["calendar_search"],["get_weather","error"],["vault_read_note"],["list_tasks"],["mail_search"],["workspace_command"],["calendar_search"]]);
  const folded=await expect("Interactive: the finished turn folds and history does not duplicate the rows",()=>probe("panel"),
    p=>p&&!p.open&&!p.live&&p.count==="10 updates");
  await until(()=>probe("tap",".jv-ic-insights__toggle"),"Insights toggle");await sleep(200);
  await expect("Interactive: reopening shows each live row once with its final status",()=>probe("beats"),
    b=>b.length===10&&b.filter(r=>r.id.startsWith("tool:")).length===7&&!b.some(r=>r.status==="running")&&b.find(r=>r.id==="tool:"+uuid(2))?.status==="error");
  void folded;void reel;void reply;

  // Steering: the server keeps one stream open and, after `continued`, tags tool events with the steering message id.
  id=await ask("Plan my Friday.");
  say("commentary","Checking Friday.");
  tool(started(31,"calendar_search",id));
  await until(()=>probe("type","Also add lunch with Sam."),"steer composer");await sleep(250);
  const beforeSteer=rows.length;
  await press("Send message");
  await until(()=>rows.length>beforeSteer,"steering accepted");
  const steerId=rows.at(-1).id;
  send("continued",{id:String(nextId++),sessionId:"900",channel:"chat",language:"en",role:"jarvis",text:"Friday is open.",model:null,interrupted:false,voiceMinutes:0,at:new Date().toISOString(),toolCalls:[],attachments:[]});
  tool(started(32,"calendar_search",steerId));
  await expect("Steering: tool events keyed by the steering message render as rows",()=>probe("beats"),
    b=>b.some(r=>r.id==="tool:"+uuid(32)&&r.status==="running"));
  tool(finished(32,"calendar_search",steerId));
  await expect("Steering: the steering tool row finishes in place",()=>probe("beats"),
    b=>b.filter(r=>r.id==="tool:"+uuid(32)).length===1&&b.find(r=>r.id==="tool:"+uuid(32))?.status==="ok");
  settle(steerId,"Lunch with Sam is added.",[["calendar_search"]]);
  await expect("Steering: the turn finishes without a stuck running row",()=>probe("panel"),p=>p&&!p.live);

  // The widget: the same stream shows an Activity summary that opens to real rows.
  async function widgetScenarios(){
  h.wc.send("app:return-to-widget");h.size(580,620);await sleep(600);
  await until(()=>h.page("()=>!!document.querySelector('.jv-chat--widget textarea')"),"widget composer");
  let id=await ask("Any mail from Sam?");
  say("commentary","Looking at the inbox.");
  tool(started(11,"mail_search",id));
  await expect("Widget: Activity is live and names the running tool",()=>probe("activity"),a=>a&&a.live&&a.latest.includes("Mail search"));
  await until(()=>probe("tap",".jv-activity__toggle"),"Activity toggle");await sleep(200);
  await expect("Widget: opening Activity lists the running tool row",()=>probe("manual"),m=>m.some(r=>r.status==="running"&&r.text==="Mail search"&&r.meta.length>=0)&&m.length===2);
  tool(finished(11,"mail_search",id));
  await expect("Widget: finish updates that row in place",()=>probe("manual"),m=>m.length===2&&m.find(r=>r.text==="Mail search")?.status==="ok"&&m.find(r=>r.text==="Mail search")?.meta.includes("Done"));
  settle(id,"Nothing new from Sam.",[["mail_search"]]);
  await expect("Widget: the finished turn keeps one row per tool",()=>probe("activity"),a=>a&&!a.live&&a.count==="2 updates");
  await mixedTurn(41,"Check my mail, run the cleanup and read the calendar.");
  await expect("Widget failure: one failed step and the turn's error read 1 failed, not 2",()=>probe("warn"),w=>w.activity==="1 failed");
  await expect("Widget failure: the server's own text shows once as a notice and never as a second alert",()=>probe("notices",serverError),n=>n.composer===0&&n.alerts===1);
  await until(()=>probe("tap",".jv-activity__toggle"),"Activity toggle");await sleep(200);
  await expect("Widget failure: Activity keeps each step with its own outcome and states the error once",()=>probe("manual"),
    m=>m.map(r=>r.status).join()==="ok,error,ok,error"&&m[1].meta.includes("Failed")&&m[0].meta.includes("Done")&&m.filter(r=>r.text===serverError).length===1);
  }

  // A wide window: each tool call is one line in the Actions column, updated in place.
  async function columnScenarios(){
  h.size(1360,940);await sleep(600);
  const turn=await ask("Find the cabin mail.");
  tool(started(71,"mail_search",turn));
  await expect("Actions: a running call is one running line",()=>probe("lines"),l=>l.length===1&&l[0].state==="running"&&l[0].text.startsWith("Mail search"));
  tool(finished(71,"mail_search",turn));tool(finished(71,"mail_search",turn));
  await expect("Actions: finishing updates that line, and a repeated event adds none",()=>probe("lines"),l=>l.length===1&&l[0].state==="ok"&&l[0].text==="Mail search");
  tool(started(72,"calendar_search",turn));tool(finished(72,"calendar_search",turn,"error"));
  await expect("Actions: a failed call is its own failed line",()=>probe("lines"),l=>l.map(r=>r.state).join()==="ok,error");
  await expect("Actions: the thread beside the column does not repeat the calls",()=>probe("last"),b=>!b.some(r=>r.id==="tool:"+uuid(71)||r.id==="tool:"+uuid(72)));
  settle(turn,"Anna wrote about the cabin.",[["mail_search"],["calendar_search","error"]]);
  await expect("Actions: the finished turn keeps one line per call",()=>probe("lines"),l=>l.map(r=>r.state).join()==="ok,error");
  }

  const serverError="The model could not finish this turn.";
  async function mixedTurn(base,question){
    const turn=await ask(question);
    tool(started(base,"mail_search",turn));tool(finished(base,"mail_search",turn));
    tool(started(base+1,"workspace_command",turn));tool(finished(base+1,"workspace_command",turn,"error"));
    tool(started(base+2,"calendar_search",turn));tool(finished(base+2,"calendar_search",turn));
    send("error",{error:serverError});h.close();
    return turn;
  }

  // Failures: one turn with a good, a failed and a good step that ends in the server's own error text. The failed step
  // counts once (the turn's error adds no second failure) and the notice shows once.
  // It runs after the compact browser, because these turns end without a reply and the browser shows the last reply.
  async function failureScenarios(){
  await mixedTurn(51,"Do the same again.");
  await expect("Interactive failure: one failed step and the turn's error read 1 failed, not 2",()=>probe("warn"),w=>w.insights==="1 failed");
  await expect("Interactive failure: the server's own text shows once as a notice and never as a second alert",()=>probe("notices",serverError),n=>n.composer===0&&n.alerts===1);
  // This turn follows an unanswered one that ran the same tools; its Insights must list its own three steps and its error once.
  await expect("Interactive failure: Insights keep each step with its own outcome and state the error once, with no rows repeated from the turn before",()=>probe("last"),
    b=>b.length===4&&b.map(r=>r.status).join()==="ok,error,ok,error"&&b[1].meta.includes("Failed")&&b.filter(r=>r.text===serverError).length===1);

  // A stream that drops mid-step: the step is not claimed as failed, the interruption notice shows once, and the saved
  // outcome later settles that same row instead of adding a second one.
  const lostTurn=await ask("Search the web for hotels.");
  tool(started(61,"web_search",lostTurn));
  await expect("Interrupted: the step is running while the stream is up",()=>probe("last"),b=>b.at(-1)?.id==="tool:"+uuid(61)&&b.at(-1).status==="running");
  rows.find(r=>r.id===lostTurn).toolCalls=[{id:String(persistedCall++),tool:"web_search",outcome:"ok",taskId:null}];
  const release=h.hold();
  const interrupted="The reply was interrupted. Reconnect to check its status.";
  h.close();
  await expect("Interrupted: the unconfirmed step is not shown as failed",()=>probe("last"),
    b=>b.some(r=>r.id==="tool:"+uuid(61)&&r.status==="info"&&!r.meta.includes("Failed")));
  await expect("Interrupted: the interruption notice shows once",()=>probe("notices",interrupted),n=>n.composer===0&&n.alerts===1);
  release();
  await expect("Interrupted: the saved outcome settles the same row, with no second copy",()=>probe("last"),
    b=>{const row=b.find(r=>r.id==="tool:"+uuid(61));return !!row&&row.status==="ok"&&b.filter(r=>r.text===row.text).length===1;});
  await expect("Interrupted: the notice clears once Jarvis has checked the turn",()=>probe("notices",interrupted),n=>n.composer===0&&n.alerts===0);
  }

  // The compact browser shows only the current turn.
  await press("Show browser");
  await until(()=>h.page("()=>!!document.querySelector('.jv-ic-compact')"),"compact browser");
  await expect("Compact browser: the last turn's reply is shown before a new turn",()=>probe("compact"),c=>c&&c.reply.includes("Lunch with Sam is added."));
  id=await ask("And tomorrow's tasks?");
  await expect("Compact browser: a new turn does not show the previous reply",()=>probe("compact"),c=>c&&!c.text.includes("Lunch with Sam is added."));
  tool(started(21,"list_tasks",id));
  await expect("Compact browser: live tool rows show for the new turn",()=>probe("beats",".jv-ic-compact"),b=>b.some(r=>r.id==="tool:"+uuid(21)&&r.status==="running"));
  tool(finished(21,"list_tasks",id));
  await expect("Compact browser: finished updates in place",()=>probe("beats",".jv-ic-compact"),b=>b.length===1&&b[0].status==="ok");
  settle(id,"Two tasks are due.",[["list_tasks"]]);
  await expect("Compact browser: the new reply replaces the old one",()=>probe("compact"),c=>c&&c.reply.includes("Two tasks are due.")&&!c.text.includes("Lunch with Sam is added."));
  await press("Close browser");
  await failureScenarios();
  await columnScenarios();
  await widgetScenarios();
}
