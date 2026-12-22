// Offline: one live Voice document on this device and its archived answer in history, joined through the REAL workspace feed, the real preload, the real
// artifact fetch and the real renderer. The frames and history blocks are the backend's own pinned fixture (tests/html-delivery-fixture.mjs), unaltered; only the
// transport under the feed is synthetic (a fake /now/events stream), so no account, device, model or outside network is involved.
// Journey: the feed asks for delivery identities, the stream says it negotiated them, a Voice create or update carries {id, artifactVersion} beside the
// command, and the archived `voice-window` block with the same id is replaced by a one-line note only while that live view is loaded, visible and
// confirmed at that revision. Everything else leaves the archive as it was: another turn with the same revision, a reused window with another artifact, an
// older server, an unconfirmed revision, a failed load, a closed view, a lost session, another account and a history that arrives late.
// The window is the native, hidden one of chat-harness.cjs; no screen is captured. Build first, then (with HTML_DELIVERY_FIXTURE pointing at the pinned bytes if git history is not at hand):
//   npx electron scripts/check-html-delivery.cjs
const {run}=require("./chat-harness.cjs");

const minute=60000,now=Date.now();
const at=ms=>new Date(now-ms).toISOString();
const feedLease="11111111-1111-4111-8111-111111111111",feedLease2="22222222-2222-4222-8222-222222222222",feedLease3="33333333-3333-4333-8333-333333333333";

const page=(name,html)=>`<!doctype html><html><head><meta charset="utf-8"><meta name="doc" content="${name}"><title>${name}</title></head><body style="font:14px system-ui;background:var(--jarvis-surface);color:var(--jarvis-text)">${html}<script>window.__boot=Math.random()</script></body></html>`;

(async()=>{
  const {fixture,fixtureMissing}=await import("../tests/html-delivery-fixture.mjs");
  if(!fixture){console.error("FAIL "+fixtureMissing);process.exit(1);}
  const {workspaceFeed}=await import("../electron/workspace-feed.mjs");
  const [first,revised,later,other]=fixture.deliveries;
  const A=first.artifactId,B=other.artifactId;
  const legacyBlock=fixture.legacyHistoryBlock;

  // The server's documents: the revision asked for is the revision answered, and includeVersion adds it. `noOption` plays a server that answers 400 to the option;
  // `offline` fails a read.
  const docs=new Map(),calls=[],noOption=new Set(),offline=new Set();
  const put=(id,version,name,actual=version)=>docs.set(id+"@"+(version??"latest"),{actual,doc:{id,kind:"html",title:"Weekly report",html:page(name,"<h2>"+name+"</h2>"),sources:[],createdAt:new Date(now).toISOString(),pinned:false}});
  put(A,1,"weekly-v1");put(A,2,"weekly-v2");put(A,undefined,"weekly-v2",2);put(B,1,"other-v1");put(B,undefined,"other-v1",1);
  const artifactRequest=async(method,path)=>{
    const m=/^\/factory\/workspace-artifacts\/html\/([^?]+)(?:\?(.*))?$/.exec(path);
    if(method!=="GET"||!m)throw Error("Unexpected request "+method+" "+path);
    const query=new URLSearchParams(m[2]??"");
    const key=m[1]+"@"+(query.get("version")??"latest"),include=query.get("includeVersion")==="1";
    calls.push(key+(include?"+include":""));
    if(offline.has(key))throw Error("offline");
    if(include&&noOption.has(key))return {status:400,ok:false,json:async()=>({})};
    const found=docs.get(key);if(!found)throw Error("Not found");
    return {status:200,json:async()=>({...found.doc,...(include?{version:found.actual}:{})})};
  };

  // The history the backend's fixture describes: the first two blocks are one turn revised, then a later turn, a reused window and an older server's block.
  const row=(n,role,text,ms,extra={})=>({id:String(n),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:at(ms),toolCalls:[],attachments:[],...extra});
  const seed=[
    row(1,"dan","Show me the weekly report.",50*minute),
    row(2,"jarvis","",49*minute,{channel:"voice",blocks:[first.historyBlock,revised.historyBlock]}),
    row(3,"dan","And again for this week.",30*minute),
    row(4,"jarvis","",29*minute,{channel:"voice",blocks:[later.historyBlock]}),
    row(5,"dan","Now the other one.",20*minute),
    row(6,"jarvis","",19*minute,{channel:"voice",blocks:[other.historyBlock]}),
    row(7,"jarvis","",10*minute,{channel:"voice",blocks:[legacyBlock]}),
  ];
  const blockIds=[first,revised,later,other].map(d=>d.historyBlock.id).concat(legacyBlock.id);
  const NAMES={[first.deliveryId]:"first turn",[revised.deliveryId]:"same turn, revised",[later.deliveryId]:"later turn, same version",[other.deliveryId]:"reused window, other artifact"};
  let historyGate=null;

  run({name:"html-delivery",native:true,seed:[],timeout:660000,artifacts:true,artifactRequest,
    workspace:op=>op==="history"?(historyGate?historyGate.then(()=>({messages:seed.map(r=>({...r})),nextCursor:null})):{messages:seed.map(r=>({...r})),nextCursor:null}):undefined},async h=>{
    const {expect,sleep,wc,receipts}=h;
    const js=code=>wc.executeJavaScript(code);
    const emit=event=>{if(!wc.isDestroyed())wc.send("owner:workspace-event",event);};

    // The REAL feed over a fake /now/events: the fixture's ready events and frames go through it exactly as the backend would send them.
    const enc=new TextEncoder(),streams=[],asks=[];
    const request=async(method,path,_payload,headers,_allow,_raw,signal)=>{
      if(path!=="/now/events")return new Response(null,{status:204});
      asks.push(headers?.["x-jarvis-html-delivery"]);
      let controller;
      const body=new ReadableStream({start(c){controller=c;}});
      const stream={push:(name,data)=>controller.enqueue(enc.encode("event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n")),close(){try{controller.close();}catch{/* closed */}}};
      signal.addEventListener("abort",()=>stream.close(),{once:true});
      streams.push(stream);return new Response(body);
    };
    const feed=workspaceFeed(request,emit);
    const connect=async(lease,ready)=>{
      const before=streams.length;feed.start(lease);
      for(let i=0;i<100&&streams.length===before;i++)await sleep(50);
      streams.at(-1).push("workspace-ready",ready);await sleep(400);
    };
    const frame=d=>streams.at(-1).push("workspace-command",d.negotiatedFrame);
    // Fresh commands for the controls the fixture does not carry (closing the view), and a fixture frame sent a second time with a new commandId only: the
    // window deliberately draws a command id it has already applied once, so a repeat of the very same frame onto an open view changes nothing.
    let n=0;const fresh=()=>"5a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b"+String(++n).padStart(4,"0");
    const control=extra=>streams.at(-1).push("workspace-command",{command:{commandId:fresh(),target:"all",...extra},expiresAt:fixture.deliveries[0].negotiatedFrame.expiresAt});
    const repeat=d=>streams.at(-1).push("workspace-command",{...d.negotiatedFrame,command:{...d.negotiatedFrame.command,commandId:fresh()}});

    const panel=()=>js(`(()=>{const e=document.querySelector(".ws-document [data-result-id]");return e?{status:e.dataset.renderStatus,version:e.dataset.artifactVersion,revision:e.dataset.artifactRevision,id:e.dataset.resultId}:null})()`);
    const panelDoc=async()=>{try{const id=await js(`document.querySelector(".ws-document [data-artifact-view]")?.dataset.artifactView`);const c=id&&h.views.contents(id);if(!c)return null;return await Promise.race([c.executeJavaScript(`document.querySelector("meta[name=doc]")?.content`),new Promise(resolve=>setTimeout(()=>resolve(null),3000))]);}catch{}return null;};
    const hidden=()=>js(`[...document.querySelectorAll("[data-html-suppressed]")].map(e=>e.dataset.htmlSuppressed).sort()`);
    const rows=()=>js(`document.querySelectorAll(".inline-results > section").length`);
    const ids=(...ds)=>ds.map(d=>d.historyBlock.id).sort();
    const note=(label,wanted,wait=8000)=>expect(label,async()=>[await hidden(),await rows()],v=>JSON.stringify(v[0])===JSON.stringify(wanted)&&v[1]===blockIds.length,wait);
    const where=async()=>({panel:await panel(),hidden:(await hidden()).map(i=>NAMES[Object.values(fixture.deliveries).find(d=>d.historyBlock.id===i)?.deliveryId]??(i===legacyBlock.id?"LEGACY":i))});
    const log=async label=>h.passed.push("state | "+label+" | "+JSON.stringify(await where()));

    await h.openChat("manual");
    await expect("the archived voice answers are on screen before any live view",async()=>rows(),c=>c===blockIds.length,15000);
    await note("no live view yet: nothing is hidden",[]);

    // ── Negotiation. ──
    await connect(feedLease,fixture.ready.negotiated);
    await expect("the feed asks for delivery identities on its stream",async()=>asks,a=>a.length===1&&a[0]==="1");
    await note("a negotiated session alone hides nothing",[]);

    // ── Live create: the first turn. ──
    frame(first);
    await expect("the live view of the first turn opens at its verified revision",panel,v=>v&&v.status==="ready"&&v.version==="1",12000);
    await expect("it is pinned to the delivered revision: a pinned read that opts in to the revision",async()=>calls.filter(c=>c===A+"@1+include").length,c=>c>=1);
    await note("the live first turn hides exactly its own archived block",ids(first));
    await log("first turn live");

    // ── Same turn, revised: the same window, the next revision. ──
    frame(revised);
    await expect("the same window now shows revision 2",async()=>[(await panel())?.version,await panelDoc()],v=>v[0]==="2"&&v[1]==="weekly-v2",12000);
    await note("the revised block is the one hidden; the first one comes back",ids(revised));
    await log("same turn, revised");

    // ── A later turn with the same artifact and the same revision. ──
    frame(later);
    await expect("the later turn's live view shows the same artifact at revision 2",async()=>(await panel())?.version,v=>v==="2",12000);
    await note("only the later turn's block is hidden; the earlier turn's block with the same artifact and revision stays",ids(later));
    await log("later turn, same version");

    // ── A reused window showing another artifact. ──
    frame(other);
    await expect("the reused window now shows the other artifact",async()=>panelDoc(),v=>v==="other-v1",12000);
    await note("the other artifact's block is hidden alone; the weekly report's blocks all come back",ids(other));
    await log("reused window, other artifact");

    // ── Close restores; a replay of the same real frame on a new session hides again. ──
    control({operation:"close",viewId:other.viewId});
    await expect("closing removes the live view",panel,v=>v===null,8000);
    await note("closed: every archived block is back, none duplicated",[]);
    await log("closed");
    feed.stop(feedLease);await sleep(300);
    await connect(feedLease2,fixture.ready.negotiated);
    repeat(revised);
    const refusedId=n&&"5a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b"+String(n).padStart(4,"0");
    await expect("an update for a view that is closed is refused, as before",async()=>receipts.filter(r=>r.id===refusedId).map(r=>r.applied===false&&/closed/.test(r.reason||"")),v=>v.includes(true),8000);
    await expect("the refused update opened nothing",panel,v=>v===null);
    await note("and hid nothing",[]);
    repeat(later);
    await expect("the later turn's create on the new session reopens the view at revision 2",async()=>[(await panel())?.version,await panelDoc()],v=>v[0]==="2"&&v[1]==="weekly-v2",12000);
    await note("reopened: its archived block is hidden, and no other block with that artifact and revision",ids(later));
    await log("reopened after a new session");

    // ── Minimise: the row is back whenever the live view is not actually shown. ──
    control({operation:"minimise",viewId:later.viewId});
    await note("a minimised live view hides nothing",[]);
    control({operation:"restore",viewId:later.viewId});
    await note("restored, it hides its block again",ids(later),12000);
    await log("minimised then restored");

    // ── Session loss: the stream ends. ──
    streams.at(-1).close();
    await note("a lost session brings the archived block back at once",[],8000);
    await log("session lost");
    // The feed reconnects by itself; an older server answers with no negotiation and its frames carry no identity.
    await expect("the feed reconnects and asks again",async()=>asks,a=>a.length>=3&&a.slice(1).every(x=>x==="1"),8000);
    streams.at(-1).push("workspace-ready",fixture.ready.legacy);await sleep(400);
    streams.at(-1).push("workspace-command",{...first.legacyFrame,command:{...first.legacyFrame.command,commandId:fresh()}});
    await expect("an older server's frame still opens the live view, unpinned, at the latest copy",async()=>[(await panel())?.status,await panelDoc()],v=>v[0]==="ready"&&v[1]==="weekly-v2",12000);
    await note("an older server hides nothing, and its block with no artifactVersion is never hidden",[]);
    await log("legacy server");
    streams.at(-1).push("workspace-command",{...first.negotiatedFrame,command:{...first.negotiatedFrame.command,commandId:"6a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d"}});await sleep(800);
    await note("an identity on a session that never negotiated is not believed",[]);
    feed.stop(feedLease2);await sleep(300);

    // ── Unconfirmed revision: the server answers 400 to includeVersion. ──
    noOption.add(A+"@2");
    await connect(feedLease3,fixture.ready.negotiated);
    repeat(revised);
    await expect("an older artifact server still shows the pinned revision (one retry without the option)",async()=>[(await panel())?.status,await panelDoc(),calls.filter(c=>c===A+"@2").length],v=>v[0]==="ready"&&v[1]==="weekly-v2"&&v[2]>=1,12000);
    await expect("the retry was made once, without the option, for that revision only",async()=>calls.filter(c=>c===A+"@2+include").length>=1&&calls.filter(c=>c===A+"@2").length>=1,v=>v===true);
    await note("an unconfirmed revision cannot prove the live view matches, so nothing is hidden",[]);
    await log("unconfirmed revision");
    noOption.delete(A+"@2");
    repeat(revised);
    await note("once the server confirms the revision it hides its block",ids(revised),12000);

    // ── Failure: the next delivery cannot be loaded. ──
    offline.add(B+"@1");
    repeat(other);
    await expect("a failed load shows an error, never the old document",async()=>(await panel())?.status,s=>s==="error",12000);
    await note("a failed live view hides nothing",[]);
    await log("failed load");
    offline.delete(B+"@1");

    // ── Account change: nothing of the old owner hides anything for another. ──
    repeat(revised);
    await note("the revised block is hidden again before the account changes",ids(revised),12000);
    h.account("Someone else");await js(`window.dispatchEvent(new Event("focus"))`);
    await expect("under another account the live view is gone",panel,v=>v===null,8000);
    await expect("and nothing the old account's view covered stays hidden",async()=>hidden(),l=>l.length===0,8000);
    await log("other account");
    h.account("Fixture");await js(`window.dispatchEvent(new Event("focus"))`);await sleep(1200);
    feed.stop(feedLease3);await sleep(300);

    // ── History that arrives after the live view. ──
    historyGate=new Promise(r=>{h.releaseHistory=r;});
    await h.reload();
    if(!await js(`!!document.querySelector(".jv-dock textarea")`))await h.openChat("manual");
    feed.start(feedLease);
    for(let i=0;i<100&&streams.length<5;i++)await sleep(50);
    streams.at(-1).push("workspace-ready",fixture.ready.negotiated);await sleep(500);
    frame(later);
    await expect("the live view is up while the history has not arrived",async()=>[(await panel())?.version,await rows()],v=>v[0]==="2"&&v[1]===0,12000);
    h.releaseHistory();
    await note("when the history arrives it arrives with the right block already replaced",ids(later),15000);
    await log("history arrived after the live view");

    // ── The same live view through Manual and Interactive: one continuous Chat, one document, no extra window. ──
    // With the browser open Interactive shows the live view beside a one-reply summary. That reply is the older server's block, which names no delivery and so is never hidden; no other archived block is drawn.
    const interactive=label=>expect(label,async()=>[await hidden(),await rows(),await js(`document.querySelectorAll("[data-message]").length`)],v=>v[0].length===0&&v[1]===1&&v[2]===0,12000);
    const alone=label=>expect(label+": one hidden window, none shown",async()=>{const s=h.hidden();return s.windows===1&&s.visibleWindows===0&&!s.visible&&!s.focused&&s.problems.length===0;},v=>v===true,4000);
    await h.press("Interactive",".jv-mode-switch");
    await expect("Interactive keeps the live view of the later turn at revision 2, once",async()=>[(await panel())?.version,await panelDoc(),await js(`document.querySelectorAll(".ws-document [data-result-id]").length`)],v=>v[0]==="2"&&v[1]==="weekly-v2"&&v[2]===1,12000);
    await interactive("Interactive with the browser open mounts no thread: only the newest reply is drawn, once");
    await alone("Interactive");
    for(const [label,d,doc] of [["revised",revised,"weekly-v2"],["other artifact",other,"other-v1"],["first",first,"weekly-v1"],["later again",later,"weekly-v2"]]){
      repeat(d);
      await expect("Interactive: the "+label+" delivery replaces the one view in place",async()=>[(await panel())?.version,await panelDoc(),await js(`document.querySelectorAll(".ws-document [data-result-id]").length`)],v=>v[2]===1&&v[1]===doc,12000);
      await interactive("Interactive: after the "+label+" delivery the newest reply is still drawn once and no archived copy joins the one live view");
      await alone("Interactive after the "+label+" delivery");
    }
    await h.press("Manual",".jv-mode-switch");
    await expect("back in Manual the same live view and the same hidden block are there, once",async()=>[(await panel())?.version,await hidden(),await rows()],v=>v[0]==="2"&&JSON.stringify(v[1])===JSON.stringify(ids(later))&&v[2]===blockIds.length,30000);
    await alone("Manual again");
    await log("Interactive and back");

    await expect("no command was refused",async()=>receipts.filter(r=>r.applied===false),l=>l.length===0||l.every(r=>/closed|did not open|could not be displayed|unavailable/i.test(r.reason||"")));
    feed.stop();
  });
})();
