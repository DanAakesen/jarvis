// Run with Electron while the local Vite preview is listening on port 5178.
// A Home message that goes stale or unavailable during a Chat turn or a Voice call, through the real chat and voice
// transports (with fake network ends) and the real hooks. No server, account or private data is involved.
// Chat part 5 opens Home requests beside a waiting draft: same words with other files, a picker that answers late, a newer Home
// request, a failed draft flush, a revisionless Send, and a lost Send or Steer answer. Its simulated server follows the backend's
// draft rules: a draft is consumed only by a write that names its exact revision, and an already sent revision is refused.
const { app, BrowserWindow } = require('electron');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
app.setPath('userData', mkdtempSync(join(tmpdir(), 'jarvis-briefing-turns-')));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const deadline = setTimeout(() => { console.error('Home briefing turn check timed out'); app.exit(1); }, 300000);
void app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1280, height: 840, useContentSize: true, show: false, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  win.webContents.setAudioMuted(true);
  win.webContents.session.setPermissionRequestHandler((_, __, reply) => reply(false));
  await win.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html');
  const result = await win.webContents.executeJavaScript(`(async()=>{
    const {React,createRoot}=window.testRenderer;
    const {usePreviewChat,busyNotice,staleReply,alreadySentNotice,keptAttachedNotice,unconfirmedSendNotice,unconfirmedSteerNotice,notSentNotice,heldAttachmentsNotice,receivedNotice,conflictNotice,unprovenNotice,retryFilesGoneNotice,supersededNotice,supersededGapNotice,supersededGapWhy,dismissedNotice,newerSentNotice}=await import('/src/chat/usePreviewChat.ts');
    const {pickerChangedNotice}=await import('/src/chat/useAttachments.ts');
    const {useDesktopVoice}=await import('/src/chat/useDesktopVoice.ts');
    const {createChatTransport}=await import('/electron/chat-transport.mjs');
    const {createVoiceTransport,briefingVoiceRefusals}=await import('/electron/voice-transport.mjs');
    const {briefingFor,currentFollowUp,forgetBriefing,forgetFollowUp}=await import('/src/home/briefing-store.mjs');
    const {briefingChatRefusals}=await import('/shared/home-briefing-wire.mjs');
    const wait=async(predicate,what)=>{
      for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,30));}
      throw Error("Timeout: "+what);
    };
    const quiet=ms=>new Promise(r=>setTimeout(r,ms));
    const check=(ok,message)=>{if(!ok)throw Error(message)};
    const lines=[];

    // ---- Chat: the real chat transport over a scripted request, the real hook ----
    const requests=[];let controller,refuse,serverDraft={text:"",revision:1},listener,nextId=20;
    // Part 5 only. The backend's draft rules: a write that names the draft's exact revision consumes it, one without a revision
    // consumes nothing, and a revision at or below the one already sent is refused with draft_already_sent. "lose" drops the answer
    // of a write the way the owner service does: the same sentence whether the request never left the PC ("before") or was stored and
    // only its answer was lost ("after"), so the app cannot tell the two apart. "gate" holds a turn's answer back.
    // Stopped passages (the Windows hand-off, trial 2afd037fa): "passage" is what the backend knows about the one it appended (never sent to the app), "marker" travels on the draft read and the
    // 409 body for that revision only, "cut" switches on the rule that a Send of revision r that commits against r+1 with a proven passage leaves only the passage at r+2 (sent revision r+1, no
    // marker), "snapshot" makes a draft read answer with an older copy, "writes" counts the app's draft saves and "hold" shortens the draft hook's 30 s wait for the answer to a Send.
    // Local candidate ccdabd0e4 ("supersede", with "cut"): the earlier part A at revision r commits against the composite A+P at r+1, leaves only P at r+2 with sent revision r (the message holds A only), and
    // the composite is then refused by identity (reason superseded_composite, no message of its own). An older refusal also names the last sent message, which may be unrelated work or the composite itself.
    const server={strict:false,lose:null,failWrite:false,gate:null,sentRevision:0,sentMessageId:null,stored:[],uploads:[],stopping:false,active:[],history:[],cancels:[],receipts:false,echo:true,attachable:false,answer:null,kept:new Map(),reads:null,readGate:null,readFail:false,passage:null,cut:false,supersede:false,superseded:null,snapshot:null,drafts:0,writes:0,writeLog:[],hold:0};
    const lostAnswer="The server could not confirm the change. Refresh before retrying.";
    const sse=(name,data)=>controller.enqueue(new TextEncoder().encode("event: "+name+"\\ndata: "+JSON.stringify(data)+"\\n\\n"));
    let foreign;
    const sseForeign=(name,data)=>foreign.enqueue(new TextEncoder().encode("event: "+name+"\\ndata: "+JSON.stringify(data)+"\\n\\n"));
    // Contract f60546d6d, switched on per section with server.receipts (off = an older backend that keeps no press id and echoes none): a press the
    // server already stores is answered before every other refusal, with submission_conflict when its words or files differ; the receipt is
    // written with the message and a refusal leaves none. server.answer(kind,body) lets a section make the server answer wrongly on purpose.
    const payloadOf=body=>JSON.stringify([String(body.text).trim(),[...(body.attachmentIds??[])].sort()]);
    const sha=async text=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text)))].map(byte=>byte.toString(16).padStart(2,"0")).join("");
    // Trial 2afd037fa: a Send of revision r that commits while the draft is at r+1 by a stopped passage the backend itself appended on top of r, and whose words are exactly that draft's start,
    // is cut: only the passage stays (at r+2). Without that proof the draft is kept whole. The proof is the backend's own record, never the app's.
    const cuts=async(revision,body)=>{
      const known=server.passage;
      return !!(server.cut&&known&&revision!==undefined&&known.baseRevision===revision&&serverDraft.revision===revision+1&&String(body.text)===known.baseText&&await sha(known.passage)===known.digest);
    };
    const strictWrite=async(kind,body,answer,source)=>{
      if(server.gate)await server.gate;
      if(server.lose==="before")throw Error(lostAnswer);
      const override=server.answer?.(kind,body);
      if(override)return override;
      const same=server.receipts&&body.submissionId?server.kept.get(body.submissionId.toLowerCase()):undefined;
      if(same){
        if(same.payload!==payloadOf(body))return Response.json({error:"conflict",code:"submission_conflict",submissionId:body.submissionId},{status:409});
        return Response.json({error:"received",code:"submission_received",submissionId:body.submissionId,kind:same.kind,sessionId:"5",messageId:same.id,sourceTurnId:same.source,...(server.attachable?{turnId:same.source}:{})},{status:409});
      }
      // The backend refuses a reply that is being stopped before it stores or consumes anything: Send as chat_turn_active, Steer as turn_stopping.
      if(server.stopping)return kind==="steer"?Response.json({error:"stopping",code:"turn_stopping",sessionId:"5"},{status:409}):Response.json({error:"stopping",code:"chat_turn_active",sessionId:"5",turnId:"7",stopping:true},{status:409});
      const revision=body.draftRevision;
      if(server.superseded&&revision!==undefined&&revision>=server.superseded.composite&&revision<=(server.superseded.last??server.superseded.composite)){
        return Response.json({code:"draft_already_sent",reason:"superseded_composite",draftRevision:revision,sentRevision:server.superseded.sentRevision,sentMessageId:server.superseded.messageId,sentSessionId:"5",currentRevision:serverDraft.revision},{status:409});
      }
      if(revision!==undefined&&revision<=server.sentRevision){
        return Response.json({code:"draft_already_sent",draftRevision:revision,sentRevision:server.sentRevision,...(revision===server.sentRevision?{messageId:server.sentMessageId}:server.supersede?{sentMessageId:server.sentMessageId}:{}),sessionId:"5"},{status:409});
      }
      const id=String(nextId++),proven=await cuts(revision,body),consumed=revision!==undefined&&(revision===serverDraft.revision||proven);
      server.stored.push({kind,id,body,consumed,cut:proven});
      if(server.receipts&&body.submissionId)server.kept.set(body.submissionId.toLowerCase(),{kind,id,source:kind==="turn"?id:source,payload:payloadOf(body)});
      // Contract 0b574edb4, switched on per section with server.reads: the owner's history names the press that stored a Dan message ("full"),
      // or shows the words with no press at all, as an older server does ("plain").
      if(server.reads)server.history.push({id,text:String(body.text).trim(),role:"dan",sessionId:"5",channel:"chat",at:new Date().toISOString(),...(server.reads==="full"&&server.receipts&&body.submissionId?{submissionId:body.submissionId.toLowerCase(),submissionKind:kind,sourceTurnId:kind==="turn"?id:source}:{})});
      if(revision!==undefined){
        server.sentRevision=proven&&!server.supersede?revision+1:revision;server.sentMessageId=id;
        if(proven&&server.supersede)server.superseded={composite:revision+1,sentRevision:revision,messageId:id};
      }
      if(proven){serverDraft={text:server.passage.passage,revision:serverDraft.revision+1};server.passage=null;}
      else if(consumed){serverDraft={text:"",revision:serverDraft.revision+1};server.passage=null;}
      if(server.lose==="after")throw Error(lostAnswer);
      return answer(id);
    };
    const request=async(method,path,body,headers)=>{
      requests.push({method,path,body,headers});
      if(path==="/conversation/sessions")return Response.json({id:"5"});
      if(path==="/conversation/turns/active")return Response.json({turns:server.active});
      // The owner-scoped lookup of one press (contract ba8fd761e) is not modelled here: this server answers it the way an older backend does (404), so every recovery below runs on the History scan as before.
      // The unit tests carry the 200 answers.
      if(path.startsWith("/conversation/submissions/"))return Response.json({error:"submission_unknown"},{status:404});
      if(path.startsWith("/conversation/history")){
        if(server.readGate)await server.readGate;
        if(server.readFail)throw Error("Jarvis could not reach the server.");
        return Response.json({messages:server.history,nextCursor:null});
      }
      if(path.endsWith("/cancel")){server.cancels.push(path);return Response.json({});}
      if(path.startsWith("/conversation/sessions/5/turns/")&&path.endsWith("/events")||path.startsWith("/conversation/sessions/9/turns/")&&path.endsWith("/events"))return new Response(new ReadableStream({start(c){foreign=c;}}),{status:200,headers:{"content-type":"text/event-stream"}});
      if(path==="/conversation/sessions/5/turns"){
        if(refuse)return Response.json({error:refuse.error},{status:refuse.status});
        const open=()=>new Response(new ReadableStream({start(c){controller=c;}}),{status:200,headers:{"content-type":"text/event-stream"}});
        return server.strict?strictWrite("turn",body,open):open();
      }
      if(path==="/conversation/sessions/5/steer"&&server.strict){
        const target=headers["x-jarvis-turn-id"];
        return strictWrite("steer",body,id=>Response.json({id,text:body.text,role:"dan",at:new Date().toISOString(),...(server.receipts?{sourceTurnId:target,...(server.echo&&body.submissionId?{submissionId:body.submissionId}:{})}:{})}),target);
      }
      throw Error("unexpected "+method+" "+path);
    };
    const chatTransport=createChatTransport(request,event=>listener?.(event),undefined);
    const turns=()=>requests.filter(r=>r.path.endsWith("/turns"));
    const guards=[];
    // Part 5 only: resume and Stop go through the real transport once a section switches them on; before that they do nothing.
    const live={resume:false,stop:false};
    window.jarvisWindow=new Proxy({
      onChatEvent:fn=>{listener=fn;return ()=>{listener=null;};},
      sendChat:(...args)=>chatTransport.send(...args),
      steerChat:(...args)=>chatTransport.steer(...args),
      uploadAttachment:async name=>{const id=crypto.randomUUID();server.uploads.push({name,id});return {id,name};},
      reportUnsaved:what=>{guards.push(what);},
      resumeChat:async()=>live.resume?chatTransport.resume():false,
      findChat:id=>chatTransport.find(id),
      stopChat:async()=>live.stop?chatTransport.stop():undefined,
      workspace:async(operation,input)=>{
        if(operation==="draft"){server.drafts++;return server.snapshot??serverDraft;}
        if(operation==="writeDraft"){
          server.writes++;server.writeLog.push([input.text,input.expectedRevision]);
          if(server.failWrite)throw Error(lostAnswer);
          if(server.strict&&input.expectedRevision!==serverDraft.revision)return input.text===serverDraft.text&&input.expectedRevision<serverDraft.revision?serverDraft:{conflict:serverDraft};
          server.passage=null;
          return serverDraft={text:input.text,revision:serverDraft.revision+1};
        }
        // A page holds the newest rows, so the 2 s probe's one-row read matches the checkpoint like the real server; the whole list made it look like news and refreshed the draft at random.
        if(operation==="history")return {messages:input?.limit?server.history.slice(-input.limit):server.history,nextCursor:null};
        throw Error(operation);
      },
    },{get:(target,key)=>target[key]??(String(key).startsWith("on")?()=>()=>{}:async()=>{})});
    let chat,setOwner;
    // The draft's own 15 s poll is a refresh like the focus event. A timer must not decide a result, so the fixture raises focus
    // itself wherever a refresh matters and the poll never fires here.
    const realSetInterval=window.setInterval,realSetTimeout=window.setTimeout;
    window.setInterval=(handler,delay,...rest)=>delay===15000?0:realSetInterval.call(window,handler,delay,...rest);
    // The draft hook waits 30 s for the answer to a Send before it reads a stopped passage the ordinary way; a section can shorten that wait with server.hold, and nothing else is changed.
    window.setTimeout=(handler,delay,...rest)=>realSetTimeout.call(window,handler,delay===30000&&server.hold?server.hold:delay,...rest);
    // The composer lists every held request and acts on one by its id. The older sections only ever ask about the newest one, as the single button did before: canRetry and retryNewest say that and nothing else.
    function ChatTest(){const [owner,change]=React.useState("fixture");setOwner=change;const hook=usePreviewChat([],owner),newest=hook.kept.at(-1);chat={...hook,canRetry:newest?.canRetry===true,retryNewest:()=>hook.retryHeld(newest.id)};return null;}
    const chatRoot=createRoot(document.body.appendChild(document.createElement("section")));
    chatRoot.render(React.createElement(ChatTest));
    await wait(()=>chat,"chat ready");await quiet(400);
    let homeReads=0;
    const owned=briefingFor("fixture",async()=>{homeReads++;return{state:"empty",generatedAt:null,items:[]};});
    await owned.store.ensure();
    // A refusal means Home's copy is wrong: the next look reads again, young or not, and only once.
    const readsAgain=async what=>{const before=homeReads;await owned.store.ensure();await owned.store.ensure();check(homeReads===before+1,"Home reads after "+what+": "+(homeReads-before));};
    const message=(n,revision="r1")=>({id:"item-"+n,revision,headline:"Headline "+n,body:"Body "+n});
    const compose=async text=>{chat.dispatch({type:"draft",text});await wait(()=>chat.state.draft===text,"draft "+text);};
    const accept=(text,id=String(nextId++))=>{serverDraft={text:"",revision:serverDraft.revision+1};sse("user",{id,text,role:"dan",at:new Date().toISOString()});return id;};
    const send=async()=>{const before=turns().length;chat.dispatch({type:"send",text:chat.state.draft});await wait(()=>turns().length>before,"turn posted");};
    const ordinaryTurn=async(text)=>{
      await compose(text);await send();
      const body=turns().at(-1).body;accept(text);await wait(()=>chat.state.draft==="","ordinary draft consumed");
      sse("done",{id:String(nextId++),text:"Fine.",role:"jarvis",at:new Date().toISOString()});controller.close();
      await wait(()=>!chat.busy,"ordinary turn finished");
      return body;
    };

    // 1. Before the stream: 409 and 503 keep the draft, clear the reference and send nothing by themselves.
    for(const [status,error,sentence] of [[409,"stale_briefing",briefingChatRefusals.stale],[503,"briefing_unavailable",briefingChatRefusals.unavailable]]){
      refuse={status,error};owned.handoff.begin(message(1));
      await compose("Draft before "+status);
      const count=turns().length;await send();
      await wait(()=>chat.error===sentence,"early refusal "+status);
      check(turns().length===count+1,"the refused turn was sent more than once");
      check(turns().at(-1).body.homeBriefingRef?.id==="item-1","the turn did not name the message");
      check(chat.state.draft==="Draft before "+status,"the draft was not kept");
      check(currentFollowUp()===null,"the reference stayed after "+status);
      check(!chat.busy,"still busy after "+status);
      await readsAgain(status);
      await quiet(250);check(turns().length===count+1,"the refused turn was resent");
    }
    refuse=null;
    const plain=await ordinaryTurn("After the refusals");
    check(!("homeBriefingRef" in plain),"an ordinary turn carried a Home message");
    lines.push("pre-stream 409 and 503: draft kept, reference cleared, one request, next turn ordinary");

    // 2. After the stream begins: the error event names the cause by code, also after the server acknowledged the turn.
    for(const [code,sentence] of [["stale_briefing",briefingChatRefusals.stale],["briefing_unavailable",briefingChatRefusals.unavailable]]){
      owned.handoff.begin(message(2));
      await compose("Why is this late? "+code);
      const text=chat.state.draft,count=turns().length;await send();
      check(turns().at(-1).body.homeBriefingRef?.id==="item-2","stream turn did not name the message");
      accept(text);await wait(()=>chat.state.draft==="","draft consumed on acknowledgement");
      sse("error",{error:"The selected Home item is no longer available.",code});
      await wait(()=>chat.error===sentence,"stream refusal "+code);
      check(chat.state.draft===text,"the owner's words were not put back: "+JSON.stringify(chat.state.draft));
      check(currentFollowUp()===null,"the reference stayed after the stream error");
      check(!chat.busy,"still busy after the stream error");
      await readsAgain(code);
      controller.close();
      await quiet(300);
      check(turns().length===count+1,"the turn was sent again by itself");
      check(chat.error===sentence,"a second failure replaced the first");
      const next=await ordinaryTurn("Next ordinary "+code);
      check(!("homeBriefingRef" in next),"the Home message bled into the next ordinary turn");
      check(chat.state.draft==="","an ordinary turn left text behind");
    }
    lines.push("in-stream stale_briefing and briefing_unavailable: one sentence by code, words back in the box, no resend, no carry-over");

    // 3. New words typed before the error, and a newer selection, are never overwritten or cleared.
    owned.handoff.begin(message(3));
    await compose("First question");
    const first=chat.state.draft;await send();
    accept(first);await wait(()=>chat.state.draft==="","consumed");
    await compose("Newer words");
    owned.handoff.begin(message(4));
    sse("error",{error:"x",code:"stale_briefing"});
    await wait(()=>chat.error===briefingChatRefusals.stale,"refusal with newer words");
    check(chat.state.draft==="Newer words","newer words were overwritten");
    check(currentFollowUp()?.id==="item-4","a newer selection was cleared");
    controller.close();await quiet(200);
    owned.handoff.clear();
    await compose("");
    lines.push("newer draft and newer selection survive the refusal of the earlier turn");

    // 4. An error without a code from a Home code is an ordinary failure and restores nothing.
    await compose("Ordinary failure");
    const ordinary=chat.state.draft;await send();
    accept(ordinary);await wait(()=>chat.state.draft==="","consumed ordinary");
    sse("error",{error:"The reply was cut off.",code:"cut_off"});
    await wait(()=>chat.error==="The reply was cut off.","ordinary failure");
    check(chat.state.draft==="","an ordinary failure restored text");
    controller.close();await quiet(100);

    // 5. Home requests beside a waiting Chat draft, against a server that follows the draft rules.
    {
      server.strict=true;server.sentRevision=serverDraft.revision-1;
      Object.defineProperty(document,"hidden",{configurable:true,get:()=>false});
      const fileNames=()=>chat.attachments.items.map(i=>i.file.name);
      const file=name=>new File([name],name,{type:"text/plain"});
      const steers=()=>requests.filter(r=>r.path.endsWith("/steer"));
      const note=()=>JSON.stringify({draft:chat.state.draft,files:fileNames(),chip:currentFollowUp()?.id??null,error:chat.error,attachError:chat.attachments.error,turns:turns().length,steers:steers().length,uploads:server.uploads.length,stored:server.stored.length,held:chat.held,canRetry:chat.canRetry});
      const until=async(predicate,what)=>{try{await wait(predicate,what);}catch(e){throw Error(e.message+" | "+note());}};
      const says=(text,what)=>until(()=>chat.error===text,what);
      const attach=async(...names)=>{const before=chat.attachments.items.length;chat.attachments.add(names.map(file));await until(()=>chat.attachments.items.length===before+names.length,"attached "+names.join());};
      const dropFiles=()=>chat.attachments.clear(chat.attachments.items.map(i=>i.key));
      const clean=async()=>{owned.handoff.clear();dropFiles();await compose("");await until(()=>serverDraft.text==="","empty draft on the server");};
      const synced=text=>until(()=>serverDraft.text===text&&serverDraft.revision>server.sentRevision,"draft on the server: "+text);
      const ack=(text,echoed)=>{const last=server.stored.at(-1),press=echoed??last.body.submissionId;sse("user",{id:last.id,text,role:"dan",at:new Date().toISOString(),...(server.receipts&&server.echo&&press?{submissionId:press}:{})});};
      const reply=async()=>{sse("done",{id:String(nextId++),text:"Fine.",role:"jarvis",at:new Date().toISOString()});controller.close();await until(()=>!chat.busy,"reply finished");};
      const canon=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const post=async text=>{
        const before=turns().length;chat.dispatch({type:"send",text:text??chat.state.draft});
        await until(()=>turns().length>before,"turn posted");await quiet(120);
        check(turns().length===before+1,"one press posted "+(turns().length-before)+" turns: "+note());
        check(canon.test(turns().at(-1).body.submissionId),"a Send went without a canonical press id: "+JSON.stringify(turns().at(-1).body));
        return turns().at(-1).body;
      };
      // The explicit "Send this message again" action: it posts the newest held press exactly as it was made, with its own id. It is never a Send.
      const retry=async(what,steer)=>{
        const before=steer?steers().length:turns().length,list=steer?steers:turns,count=chat.held;
        await until(()=>chat.canRetry,what+": no explicit retry was offered");
        chat.retryNewest();
        await until(()=>list().length>before,what+": the explicit retry was not posted");await quiet(120);
        check(list().length===before+1&&chat.held<=count,what+": one retry posted "+(list().length-before)+" requests, or it added a held press: "+note());
        check(canon.test(list().at(-1).body.submissionId),what+": the retry went without a canonical press id");
        return list().at(-1).body;
      };
      const hold=async(what,text)=>{
        const turnCount=turns().length,steerCount=steers().length,uploadCount=server.uploads.length;
        chat.dispatch({type:"send",text:text??chat.state.draft});await quiet(450);
        check(turns().length===turnCount&&steers().length===steerCount&&server.uploads.length===uploadCount,what+" posted or uploaded: "+note());
      };
      // The press id is checked on its own (canonical, minted per press); the payload shape is everything else.
      const keys=body=>Object.keys(body).filter(key=>key!=="submissionId").sort().join();
      const guard=()=>{const before=guards.length,event=new Event("beforeunload",{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented&&guards.length>before?guards.at(-1):null;};
      const exitGuard="The message you are writing in Chat";
      const ownTurn=async text=>{await compose(text);await post();ack(text);await until(()=>chat.runningTurn&&!chat.foreignTurn,"own reply running");return chat.runningTurn.id;};
      const released=(what)=>until(()=>chat.state.draft===""&&fileNames().length===0&&currentFollowUp()===null,what+": the draft, files and Home message were not all released");
      // Another device's message, stored the way the backend stores it: only a write that names the draft's exact revision consumes the draft.
      const other=(text,revision,attachmentIds)=>{
        const id=String(nextId++),consumed=revision!==undefined&&revision===serverDraft.revision;
        server.stored.push({kind:"other",id,body:{text,...(revision!==undefined?{draftRevision:revision}:{}),...(attachmentIds?{attachmentIds}:{})},consumed});
        if(revision!==undefined){server.sentRevision=revision;server.sentMessageId=id;}
        if(consumed)serverDraft={text:"",revision:serverDraft.revision+1};
        server.history.push({id,text,role:"dan",at:new Date().toISOString()});
        return id;
      };
      const stoppingSend="Another reply is being stopped in this conversation, so this message was not started. Your text is still here and was not sent. Send it again when that reply has stopped.";
      const stoppingSteer="That reply is being stopped, so the follow-up was not added to it. Your text is still here and was not sent.";
      const refusedSend=async(sentence,what)=>{
        const before=turns().length,stored=server.stored.length;
        chat.dispatch({type:"send",text:chat.state.draft});
        await until(()=>turns().length>before,what+": the Send was not posted");
        await says(sentence,what+": the refusal was not explained");await quiet(250);
        check(turns().length===before+1&&server.stored.length===stored,what+": not exactly one refused POST, or something was stored: "+note());
      };
      const refusedSteer=async(target,sentence,what)=>{
        const before=steers().length,stored=server.stored.length;
        chat.steerReply(target);
        await until(()=>steers().length>before,what+": the Steer was not posted");
        await says(sentence,what+": the refusal was not explained");await quiet(250);
        check(steers().length===before+1&&server.stored.length===stored&&steers().at(-1).headers["x-jarvis-turn-id"]===target,what+": not exactly one refused Steer for the chosen reply, or something was stored: "+note());
      };

      // A stopped passage lands on the server draft the way the Windows hand-off writes it (trial 2afd037fa): appended under a blank line as the next revision, with the hand-off marker
      // for that revision only. Any later write or Send replaces the draft and so drops the marker.
      const stopPassage=async passage=>{
        const base=serverDraft,digest=await sha(passage);
        serverDraft={text:base.text.trim()?base.text+"\\n\\n"+passage:passage,revision:base.revision+1,handoff:{id:crypto.randomUUID(),baseRevision:base.revision,digest}};
        server.passage={baseRevision:base.revision,baseText:base.text,passage,digest};
      };

      // 5a. Opening a Home request leaves the waiting draft and its file alone. One Send carries exactly those, once.
      await compose("Waiting draft");await attach("a.txt");
      owned.handoff.begin(message(5));
      await quiet(150);
      check(chat.state.draft==="Waiting draft"&&fileNames().join()==="a.txt"&&currentFollowUp()?.id==="item-5","5a: opening a Home request changed the waiting draft or its file: "+note());
      let uploaded=server.uploads.length;
      const a=await post();
      check(server.uploads.length===uploaded+1,"5a: not exactly one upload: "+note());
      check(keys(a)==="attachmentIds,draftRevision,engine,homeBriefingRef,text"&&a.text==="Waiting draft"&&a.homeBriefingRef.id==="item-5"&&a.homeBriefingRef.revision==="r1"&&JSON.stringify(a.attachmentIds)===JSON.stringify([server.uploads.at(-1).id])&&server.stored.at(-1).consumed,"5a: wrong payload "+JSON.stringify(a));
      ack("Waiting draft");await released("5a");await reply();
      lines.push("waiting draft + file + Home request: the handoff touched neither; one POST and one upload, with text, draftRevision, homeBriefingRef and that file's id, nothing else");

      // 5b. The same words with other files are different messages: each carries its own revision and files, and a same-worded message
      // from elsewhere never releases a pending draft.
      const sameWords=[];
      for(const name of ["b.txt","c.txt"]){
        await compose("Same words");await attach(name);
        sameWords.push(await post());
        if(name==="c.txt"){
          listener({name:"user",data:{id:"900",text:"Same words",role:"dan",at:new Date().toISOString()},turnId:"900",own:false});
          await quiet(300);
          check(chat.state.draft==="Same words"&&fileNames().join()==="c.txt","5b: a same-worded message from elsewhere released this draft or its file: "+note());
        }
        ack("Same words");await released("5b "+name);await reply();
      }
      check(sameWords[0].text===sameWords[1].text&&sameWords[0].attachmentIds.length===1&&sameWords[1].attachmentIds.length===1&&sameWords[0].attachmentIds[0]!==sameWords[1].attachmentIds[0],"5b: the files were mixed or merged: "+JSON.stringify(sameWords));
      check(Number.isInteger(sameWords[0].draftRevision)&&sameWords[1].draftRevision>sameWords[0].draftRevision&&server.stored.slice(-2).every(s=>s.consumed),"5b: the second message did not have its own revision: "+JSON.stringify(sameWords));
      lines.push("same words, other files: two messages, two revisions, each with only its own file; a foreign same-worded event (own:false) released nothing");

      // 5c. A newer Home request replaces the earlier one before Send. Only the newer one is named.
      await compose("Which one?");
      owned.handoff.begin(message(6));owned.handoff.begin(message(7,"r2"));
      const c=await post();
      check(c.homeBriefingRef?.id==="item-7"&&c.homeBriefingRef.revision==="r2"&&!("attachmentIds" in c),"5c: wrong reference or files: "+JSON.stringify(c));
      ack("Which one?");await released("5c");await reply();
      lines.push("newer Home request replaces the earlier: only item-7 named, no files invented");

      // 5d. Returning to the waiting draft: dropping the Home request keeps the draft and its file, and the Send names nothing.
      await compose("Waiting again");await attach("d.txt");
      owned.handoff.begin(message(8));forgetFollowUp();
      await quiet(150);
      check(chat.state.draft==="Waiting again"&&fileNames().join()==="d.txt"&&currentFollowUp()===null,"5d: dropping the Home request touched the draft or file: "+note());
      const d=await post();
      check(!("homeBriefingRef" in d)&&d.attachmentIds.length===1,"5d: wrong payload "+JSON.stringify(d));
      ack("Waiting again");await released("5d");await reply();
      lines.push("back to the waiting draft: Home request removed, draft and file intact, the Send names no Home message");

      // 5e. A picker that answers after the Home request changed attaches nothing to the new context; a fresh picker does.
      await compose("Picker draft");
      owned.handoff.begin(message(9));
      const late=chat.attachments.begin();
      owned.handoff.begin(message(10));
      chat.attachments.add([file("late.txt")],late);
      await quiet(150);
      check(fileNames().length===0&&chat.attachments.error===pickerChangedNotice&&chat.state.draft==="Picker draft"&&currentFollowUp()?.id==="item-10","5e: a late picker attached to another Home request: "+note());
      chat.attachments.add([file("fresh.txt")],chat.attachments.begin());
      await until(()=>fileNames().join()==="fresh.txt"&&chat.attachments.error==="","5e: a fresh picker did not attach");
      await clean();
      lines.push("delayed picker after a newer Home request: refused with one sentence, draft and chip intact; a picker opened afterwards attaches");

      // 5f. A failed draft flush posts nothing and uploads nothing, keeps everything and keeps the exit guard; a conflicting draft is never overwritten.
      await compose("Flush W");await attach("e.txt");owned.handoff.begin(message(11));
      await synced("Flush W");
      server.failWrite=true;
      await compose("Flush W edited");
      const flushTurns=turns().length,flushUploads=server.uploads.length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await says(notSentNotice,"5f: no not-sent notice");await quiet(500);
      check(turns().length===flushTurns&&server.uploads.length===flushUploads,"5f: a failed flush posted or uploaded: "+note());
      check(chat.state.draft==="Flush W edited"&&fileNames().join()==="e.txt"&&currentFollowUp()?.id==="item-11"&&serverDraft.text==="Flush W","5f: the failed flush lost the draft, file or Home message: "+note());
      check(guard()===exitGuard,"5f: the unsynced draft lost its exit guard");
      server.failWrite=false;
      const flushed=await post();
      check(flushed.text==="Flush W edited"&&flushed.homeBriefingRef.id==="item-11"&&flushed.attachmentIds.length===1&&server.stored.at(-1).consumed&&server.uploads.length===flushUploads+1,"5f: the explicit Send after the flush was wrong: "+JSON.stringify(flushed));
      ack("Flush W edited");await released("5f");await reply();
      check(guard()===null,"5f: a sent draft kept its exit guard");
      lines.push("failed draft flush: 0 POSTs, 0 uploads, draft + file + Home request kept, exit guard kept; the explicit Send afterwards posted once");

      await compose("Mine");await attach("k.txt");owned.handoff.begin(message(12));
      await synced("Mine");
      const theirs={text:"Theirs",revision:serverDraft.revision+1};serverDraft=theirs;
      await compose("Mine edited");
      const clashTurns=turns().length,clashUploads=server.uploads.length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await until(()=>chat.conflict&&chat.conflict.text==="Theirs"&&chat.error!=="","5f: the clash was not shown");
      chat.dispatch({type:"send",text:chat.state.draft});
      await says("Choose which draft to keep before sending.","5f: the second Send did not stop at the choice");
      check(turns().length===clashTurns&&server.uploads.length===clashUploads&&serverDraft===theirs,"5f: a draft clash posted, uploaded or overwrote the other device's draft: "+note());
      check(chat.state.draft==="Mine edited"&&fileNames().join()==="k.txt"&&currentFollowUp()?.id==="item-12","5f: the clash lost the draft, file or Home message: "+note());
      chat.chooseDraft(true);
      await until(()=>serverDraft.text==="Mine edited","5f: the chosen draft was not written");
      const chosen=await post();
      check(chosen.text==="Mine edited"&&chosen.homeBriefingRef.id==="item-12"&&chosen.attachmentIds.length===1&&server.stored.at(-1).consumed,"5f: wrong payload after the choice: "+JSON.stringify(chosen));
      ack("Mine edited");await released("5f clash");await reply();
      lines.push("draft changed on another device: 0 POSTs, 0 uploads, the other draft not overwritten, nothing lost; after the choice one POST");

      // 5g. A running reply: Steer takes no files and no Home request, a wrong target is refused, Send never interrupts. The next Send carries them once.
      const run1=await ownTurn("Run one");
      server.failWrite=true;await compose("Steer text");
      let steered=steers().length;
      chat.steerReply(run1);await says(notSentNotice,"5g: no not-sent notice for Steer");await quiet(300);
      check(steers().length===steered&&chat.state.draft==="Steer text","5g: a failed flush still steered or lost the words: "+note());
      server.failWrite=false;
      chat.steerReply("999");await says(staleReply,"5g: a wrong target was not refused");await quiet(300);
      check(steers().length===steered,"5g: a Steer for another reply posted: "+note());
      owned.handoff.begin(message(13));await attach("g.txt");await compose("Carry on");await synced("Carry on");
      uploaded=server.uploads.length;
      chat.steerReply(run1);await says("Send attachments after the active reply finishes.","5g: Steer with files was not refused");await quiet(300);
      check(steers().length===steered,"5g: a Steer with files posted: "+note());
      await hold("5g: Enter during the reply");
      await says("Send attachments after the active reply finishes.","5g: Enter during the reply did not explain");
      check(chat.state.draft==="Carry on"&&fileNames().join()==="g.txt"&&currentFollowUp()?.id==="item-13"&&server.uploads.length===uploaded,"5g: the running reply cost the owner the draft, file or Home request: "+note());
      await reply();
      const carried=await post();
      check(carried.text==="Carry on"&&carried.homeBriefingRef.id==="item-13"&&carried.attachmentIds.length===1&&keys(carried)==="attachmentIds,draftRevision,engine,homeBriefingRef,text","5g: wrong payload after the reply: "+JSON.stringify(carried));
      ack("Carry on");await released("5g");await reply();
      lines.push("running reply: failed flush, wrong target and Steer-with-files each posted 0 steers; Enter posted nothing; the next Send carried draft, file and Home request once");

      // 5h. A Send whose words differ from the waiting draft has no revision: the waiting draft survives, the files and Home request go with the message.
      await compose("Waiting W");await synced("Waiting W");
      owned.handoff.begin(message(14));await attach("h.txt");
      const revisionless=await post("Dictated words");
      check(!("draftRevision" in revisionless)&&revisionless.text==="Dictated words"&&revisionless.homeBriefingRef.id==="item-14"&&revisionless.attachmentIds.length===1&&!server.stored.at(-1).consumed,"5h: wrong revisionless payload "+JSON.stringify(revisionless));
      ack("Dictated words");await until(()=>fileNames().length===0&&currentFollowUp()===null,"5h: files or Home request not released");
      check(chat.state.draft==="Waiting W"&&serverDraft.text==="Waiting W","5h: the waiting draft did not survive a revisionless Send: "+note());
      await reply();await clean();
      lines.push("revisionless Send: no draftRevision field invented, waiting draft kept locally and on the server, file and Home request went with that message");

      // 5i. A lost Send answer is uncertain, not failed and not sent: everything stays, nothing is replayed, and nothing rides on another message.
      await compose("Lost before");await attach("i.txt");owned.handoff.begin(message(15));await synced("Lost before");
      server.lose="before";uploaded=server.uploads.length;
      let storedCount=server.stored.length,turnCount=turns().length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await says(unconfirmedSendNotice,"5i: no unconfirmed notice (never reached the server)");await quiet(500);
      const never=turns().at(-1).body;
      check(turns().length===turnCount+1&&server.stored.length===storedCount&&server.uploads.length===uploaded+1,"5i: not exactly one POST and one upload: "+note());
      check(chat.state.draft==="Lost before"&&fileNames().join()==="i.txt"&&currentFollowUp()?.id==="item-15"&&!chat.busy,"5i: the lost answer lost the draft, file, Home request or left the app busy: "+note());
      server.lose=null;
      check(chat.held===1&&chat.canRetry,"5i: the lost Send was not held for an explicit retry: "+note());
      const again=await retry("5i");
      check(again.submissionId===never.submissionId&&again.draftRevision===never.draftRevision&&JSON.stringify(again.attachmentIds)===JSON.stringify(never.attachmentIds)&&again.homeBriefingRef.id==="item-15"&&server.uploads.length===uploaded+1&&server.stored.length===storedCount+1,"5i: the explicit retry changed the id, revision or files, or uploaded again: "+JSON.stringify(again));
      ack("Lost before");await released("5i");await reply();
      check(chat.held===0&&!chat.canRetry,"5i: the echo of the retry did not release the held press: "+note());
      lines.push("lost Send answer, never stored: 1 POST, notice says unconfirmed, no replay; the explicit retry reused the id, the revision and the uploaded file, and its own echo released the held press");

      await compose("Lost after");await attach("j.txt");owned.handoff.begin(message(16));await synced("Lost after");
      server.lose="after";storedCount=server.stored.length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await says(unconfirmedSendNotice,"5i: no unconfirmed notice (stored, answer lost)");
      check(server.stored.length===storedCount+1,"5i: the simulated server did not store the message");
      window.dispatchEvent(new Event("focus"));
      await until(()=>chat.state.draft==="","5i: the consumed draft was not reconciled");
      check(fileNames().join()==="j.txt"&&currentFollowUp()?.id==="item-16","5i: the files or Home request went when the draft was reconciled: "+note());
      server.lose=null;
      await compose("Unrelated");
      await hold("5i: an unrelated Send behind an unconfirmed one");
      await says(heldAttachmentsNotice,"5i: the unrelated Send was not stopped");
      check(fileNames().join()==="j.txt"&&currentFollowUp()?.id==="item-16"&&chat.state.draft==="Unrelated","5i: the stop lost the files, Home request or new words: "+note());
      forgetFollowUp();dropFiles();await until(()=>fileNames().length===0,"5i: the owner's removal of the files");
      const unrelated=await post();
      check(unrelated.text==="Unrelated"&&keys(unrelated)==="draftRevision,engine,text","5i: the earlier files or Home request rode on the unrelated Send: "+JSON.stringify(unrelated));
      ack("Unrelated");await until(()=>chat.state.draft==="","5i: not released");await reply();
      lines.push("lost Send answer, stored: files and Home request kept; an unrelated Send was stopped with 0 POSTs and 0 uploads; once the owner removed them it went with neither");

      await compose("Lost twice");await attach("l.txt");owned.handoff.begin(message(17));await synced("Lost twice");
      server.lose="after";
      chat.dispatch({type:"send",text:chat.state.draft});
      await says(unconfirmedSendNotice,"5i: no unconfirmed notice (explicit retry case)");
      server.lose=null;storedCount=server.stored.length;turnCount=turns().length;uploaded=server.uploads.length;
      const twiceId=turns().at(-1).body.submissionId;
      check((await retry("5i")).submissionId===twiceId,"5i: the explicit retry did not reuse the held press id");
      await until(()=>chat.error===alreadySentNotice+keptAttachedNotice,"5i: the explicit retry was not answered as already sent");
      check(turns().length===turnCount+1&&server.stored.length===storedCount&&server.uploads.length===uploaded,"5i: the retry stored a duplicate or uploaded again: "+note());
      check(chat.state.draft===""&&fileNames().join()==="l.txt"&&currentFollowUp()?.id==="item-17"&&!chat.busy,"5i: the draft, file or Home request after draft_already_sent was wrong: "+note());
      await clean();
      lines.push("explicit retry after a stored Send: one more POST, refused as draft_already_sent, no duplicate message, no new upload, files and Home request stayed visible");

      // 5j. A lost Steer answer: nothing is replayed, and the owner's explicit retry is answered by the server's draft rule.
      const run2=await ownTurn("Run two");
      await compose("Steer A");await synced("Steer A");
      server.lose="after";steered=steers().length;storedCount=server.stored.length;
      chat.steerReply(run2);await says(unconfirmedSteerNotice,"5j: no unconfirmed notice for Steer");
      check(steers().length===steered+1&&server.stored.length===storedCount+1&&chat.state.draft==="Steer A","5j: not exactly one steer POST, or the words were lost: "+note());
      await quiet(500);check(steers().length===steered+1,"5j: the steer was replayed by itself: "+note());
      server.lose=null;
      const steerAId=steers().at(-1).body.submissionId;
      check((await retry("5j",true)).submissionId===steerAId,"5j: the explicit Steer retry did not reuse the held press id");
      await until(()=>chat.error===alreadySentNotice,"5j: the explicit Steer retry was not answered as already sent");
      check(steers().length===steered+2&&server.stored.length===storedCount+1&&chat.state.draft==="","5j: the retry duplicated the follow-up or kept the words: "+note());
      await reply();
      const run3=await ownTurn("Run three");
      await compose("Steer B");await synced("Steer B");
      server.lose="before";steered=steers().length;storedCount=server.stored.length;
      chat.steerReply(run3);await says(unconfirmedSteerNotice,"5j: no unconfirmed notice for a Steer that never arrived");
      check(steers().length===steered+1&&server.stored.length===storedCount,"5j: not exactly one steer POST: "+note());
      server.lose=null;await reply();
      chat.steerReply(run3);await says(staleReply,"5j: a Steer for a finished reply was not refused");await quiet(300);
      check(steers().length===steered+1&&chat.state.draft==="Steer B"&&!chat.canRetry,"5j: the finished reply was steered, the words were lost or a retry was offered for a reply that ended: "+note());
      const afterSteer=await post();
      check(afterSteer.text==="Steer B"&&Number.isInteger(afterSteer.draftRevision)&&keys(afterSteer)==="draftRevision,engine,text"&&server.stored.at(-1).consumed,"5j: the explicit Send after a lost Steer was wrong: "+JSON.stringify(afterSteer));
      ack("Steer B");await until(()=>chat.state.draft==="","5j: not released");await reply();
      lines.push("lost Steer answer: 1 POST, words kept, no replay; retry while running -> draft_already_sent, no duplicate; after the reply finished -> refused as stale, then one ordinary Send");

      // 5k. A Home request and a file added while a Send waits for its answer are not released by that answer.
      await compose("In flight");owned.handoff.begin(message(18));await synced("In flight");
      let open;server.gate=new Promise(resolve=>{open=resolve;});
      const flightTurns=turns().length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await until(()=>turns().length>flightTurns,"5k: the in-flight Send was not posted");
      const inFlight=turns().at(-1).body;
      owned.handoff.begin(message(19,"r2"));await attach("n.txt");
      storedCount=server.stored.length;server.gate=null;open();
      await until(()=>server.stored.length>storedCount,"5k: the in-flight Send was not stored");await quiet(100);
      ack("In flight");
      await until(()=>chat.state.draft==="","5k: the in-flight draft was not released");
      check(inFlight.homeBriefingRef.id==="item-18"&&!("attachmentIds" in inFlight),"5k: wrong in-flight payload "+JSON.stringify(inFlight));
      check(fileNames().join()==="n.txt"&&currentFollowUp()?.id==="item-19","5k: the answer released the newer file or Home request: "+note());
      await reply();
      await compose("Next words");
      const next=await post();
      check(next.text==="Next words"&&next.homeBriefingRef.id==="item-19"&&next.attachmentIds.length===1&&server.uploads.at(-1).id===next.attachmentIds[0]&&server.uploads.at(-1).name==="n.txt","5k: wrong payload for the newer message: "+JSON.stringify(next));
      ack("Next words");await released("5k");await reply();
      lines.push("Home request and file added while a Send was in flight: its answer released only that Send's own draft; the next message carried item-19 and n.txt alone");

      // 5m. Stop, then type: while the stopped reply unwinds the backend refuses a Send (chat_turn_active, stopping:true) without storing or
      // consuming anything. The draft, the file, the Home request and every newer edit stay, nothing is replayed, and one explicit retry carries them once.
      live.stop=true;
      const run4=await ownTurn("Run four");
      let cancelled=server.cancels.length;
      chat.dispatch({type:"stop"});
      await until(()=>server.cancels.length>cancelled,"5m: Stop did not post");await quiet(150);
      await until(()=>chat.stopping,"5m: the reply that was told to stop was still offered a Steer");
      check(server.cancels.length===cancelled+1&&server.cancels.at(-1)==="/conversation/sessions/5/turns/"+run4+"/cancel","5m: Stop did not name exactly the running reply: "+JSON.stringify(server.cancels));
      server.stopping=true;await reply();
      await compose("After stop");await attach("s1.txt");owned.handoff.begin(message(20));await synced("After stop");
      uploaded=server.uploads.length;storedCount=server.stored.length;turnCount=turns().length;
      const stoppedRevision=serverDraft.revision;
      await refusedSend(stoppingSend,"5m first Send");
      check(server.uploads.length===uploaded+1&&server.uploads[uploaded].name==="s1.txt","5m: the refused Send did not upload exactly its own file: "+note());
      check(serverDraft.text==="After stop"&&serverDraft.revision===stoppedRevision&&chat.state.draft==="After stop"&&fileNames().join()==="s1.txt"&&currentFollowUp()?.id==="item-20"&&!chat.busy,"5m: the refused Send consumed or lost the draft, file or Home request: "+note());
      await compose("After stop, newer");await synced("After stop, newer");
      await refusedSend(stoppingSend,"5m second Send");
      check(server.uploads.length===uploaded+1&&chat.state.draft==="After stop, newer"&&fileNames().join()==="s1.txt"&&serverDraft.text==="After stop, newer","5m: the newer edit or the file was lost, or the file was uploaded again: "+note());
      // Identical words with a different file are a different message.
      dropFiles();await until(()=>fileNames().length===0,"5m: the first file was not removed");await attach("s2.txt");
      await refusedSend(stoppingSend,"5m third Send");
      check(server.uploads.length===uploaded+2&&server.uploads[uploaded+1].name==="s2.txt"&&fileNames().join()==="s2.txt","5m: the swapped file was not its own upload: "+note());
      server.stopping=false;
      const afterStop=await post();
      check(afterStop.text==="After stop, newer"&&afterStop.draftRevision>stoppedRevision&&JSON.stringify(afterStop.attachmentIds)===JSON.stringify([server.uploads[uploaded+1].id])&&afterStop.homeBriefingRef.id==="item-20"&&server.stored.length===storedCount+1&&server.stored.at(-1).consumed&&server.uploads.length===uploaded+2,"5m: the explicit retry was wrong: "+JSON.stringify(afterStop));
      check(server.stored.every(s=>!(s.body.attachmentIds??[]).includes(server.uploads[uploaded].id)),"5m: the file that was swapped out was sent");
      ack("After stop, newer");await released("5m");await reply();
      lines.push("Stop then Send while the reply unwinds (stopping:true): 1 cancel POST for the running reply; 3 refused POSTs stored nothing and consumed no draft; draft, newer edit, Home request and the swapped-in file survived; the explicit retry posted once with the newer words, a newer revision and only the second file");

      // 5n. Stop, then Steer: turn_stopping stores nothing and leaves the draft revision unconsumed. Nothing is retargeted or replayed.
      const run5=await ownTurn("Run five");
      await compose("Steer words");await synced("Steer words");
      server.stopping=true;
      const steerRevision=serverDraft.revision;storedCount=server.stored.length;
      await refusedSteer(run5,stoppingSteer,"5n first Steer");
      check(chat.stopping&&!chat.canRetry,"5n: a reply the server is stopping was still offered a Steer: "+note());
      check(serverDraft.text==="Steer words"&&serverDraft.revision===steerRevision&&chat.state.draft==="Steer words","5n: the refused Steer consumed or lost the draft: "+note());
      await compose("Steer words, newer");await synced("Steer words, newer");
      await refusedSteer(run5,stoppingSteer,"5n second Steer");
      check(chat.state.draft==="Steer words, newer"&&serverDraft.text==="Steer words, newer"&&server.stored.length===storedCount,"5n: the newer words were lost or something was stored: "+note());
      server.stopping=false;await reply();
      check(!chat.stopping,"5n: the next reply still looked like it was being stopped: "+note());
      steered=steers().length;
      chat.steerReply(run5);await says(staleReply,"5n: a Steer for the finished reply was not refused");await quiet(250);
      check(steers().length===steered&&chat.state.draft==="Steer words, newer","5n: the finished reply was steered or the words were lost: "+note());
      const afterSteerStop=await post();
      check(afterSteerStop.text==="Steer words, newer"&&keys(afterSteerStop)==="draftRevision,engine,text"&&server.stored.at(-1).consumed&&server.stored.length===storedCount+1,"5n: the explicit Send was wrong: "+JSON.stringify(afterSteerStop));
      ack("Steer words, newer");await until(()=>chat.state.draft==="","5n: not released");await reply();
      lines.push("Stop then Steer (turn_stopping): 2 refused Steer POSTs each named the chosen reply, stored nothing, left the revision unconsumed, kept the newer words; after the reply ended the Steer was refused with 0 POSTs and one ordinary Send carried the words");

      // 5o. A lost Send while another device sends the same words with other files: neither the cleared draft nor the matching words proves delivery.
      await compose("Twin words");await attach("o1.txt");owned.handoff.begin(message(22));await synced("Twin words");
      server.lose="after";storedCount=server.stored.length;turnCount=turns().length;uploaded=server.uploads.length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await until(()=>turns().length>turnCount,"5o: the Send was not posted (stored, answer lost)");
      await says(unconfirmedSendNotice,"5o: no unconfirmed notice (stored, answer lost)");
      server.lose=null;
      const twin=other("Twin words",undefined,["other-device-file"]);
      window.dispatchEvent(new Event("focus"));
      await until(()=>chat.state.draft===""&&chat.state.messages.some(m=>m.id===twin),"5o: the draft was not reconciled or the other device's message not read");
      await quiet(250);
      check(chat.error===unconfirmedSendNotice&&fileNames().join()==="o1.txt"&&currentFollowUp()?.id==="item-22","5o: the other device's identical message settled the lost Send, or took its file or Home request: "+note());
      check(turns().length===turnCount+1&&server.uploads.length===uploaded+1&&server.stored.length===storedCount+2,"5o: something was posted, uploaded or replayed by itself: "+note());
      forgetFollowUp();dropFiles();await until(()=>fileNames().length===0,"5o: the owner's removal of the files");

      await compose("Race words");await attach("o2.txt");owned.handoff.begin(message(23));await synced("Race words");
      const raceRevision=serverDraft.revision;
      server.lose="before";storedCount=server.stored.length;turnCount=turns().length;uploaded=server.uploads.length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await until(()=>turns().length>turnCount,"5o: the Send was not posted (never stored)");
      await says(unconfirmedSendNotice,"5o: no unconfirmed notice (never stored)");
      await quiet(150);
      server.lose=null;
      other("Race words",raceRevision,["other-device-file"]);
      const raceId=turns().at(-1).body.submissionId;
      check((await retry("5o")).submissionId===raceId,"5o: the explicit retry did not reuse the held press id");
      await until(()=>chat.error===alreadySentNotice+keptAttachedNotice,"5o: the explicit retry was not answered as already sent");
      check(turns().length===turnCount+2&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+1,"5o: the retry stored a duplicate or uploaded again: "+JSON.stringify({turns:turns().length-turnCount,stored:server.stored.length-storedCount,uploads:server.uploads.length-uploaded})+note());
      check(chat.state.draft===""&&fileNames().join()==="o2.txt"&&currentFollowUp()?.id==="item-23"&&!chat.busy,"5o: the file or Home request was lost after another device consumed the draft revision: "+note());
      await clean();
      lines.push("lost Send + another device's identical words: stored-and-lost: the other message in history and the cleared draft left the notice, file and Home request alone, 0 auto POSTs; never-stored while the other device took the draft revision: 1 explicit retry, draft_already_sent, no duplicate, the file stayed attached");

      // 5p. A lost Steer while another device steers with the same words: the words stay, nothing is replayed, the owner's explicit retry is a separate message.
      const run6=await ownTurn("Run six");
      await compose("Twin steer");await synced("Twin steer");
      const twinRevision=serverDraft.revision;
      server.lose="before";steered=steers().length;storedCount=server.stored.length;
      chat.steerReply(run6);
      await until(()=>steers().length>steered,"5p: the Steer was not posted");
      await says(unconfirmedSteerNotice,"5p: no unconfirmed notice for Steer");
      server.lose=null;
      const twinSteer=other("Twin steer");
      sse("continued",{id:twinSteer,text:"Twin steer",role:"dan",at:new Date().toISOString()});
      window.dispatchEvent(new Event("focus"));
      await until(()=>chat.state.messages.some(m=>m.id===twinSteer),"5p: the other device's follow-up was not shown");await quiet(300);
      check(chat.error===unconfirmedSteerNotice&&chat.state.draft==="Twin steer"&&serverDraft.text==="Twin steer"&&steers().length===steered+1&&server.stored.length===storedCount+1,"5p: the other device's identical follow-up settled or replayed the lost Steer: "+note());
      const twinSteerId=steers().at(-1).body.submissionId;
      const twinRetried=await retry("5p",true);
      await quiet(250);
      check(twinRetried.submissionId===twinSteerId&&steers().length===steered+2&&steers().at(-1).body.draftRevision===twinRevision&&server.stored.length===storedCount+2&&server.stored.at(-1).kind==="steer","5p: the explicit retry was wrong: "+note());
      await until(()=>chat.state.draft==="","5p: the retried Steer did not release the draft");await reply();
      lines.push("lost Steer + another device's identical follow-up: 1 lost POST, words and notice kept through the other message, 0 auto POSTs; the explicit retry posted once with the original revision (a Steer cannot carry files, so there is no different-files equivalent)");

      // 5q. A lost Send, then resume() follows another device's reply with the same words. Watching it proves nothing about the lost Send and retargets nothing.
      live.resume=true;
      await compose("Watch words");await attach("q1.txt");owned.handoff.begin(message(24));await synced("Watch words");
      const watchRevision=serverDraft.revision;
      server.lose="before";storedCount=server.stored.length;turnCount=turns().length;uploaded=server.uploads.length;steered=steers().length;
      chat.dispatch({type:"send",text:chat.state.draft});
      await until(()=>turns().length>turnCount,"5q: the Send was not posted");
      await says(unconfirmedSendNotice,"5q: no unconfirmed notice");
      await quiet(150);
      server.lose=null;
      const watched=other("Watch words",undefined,["other-device-file"]);
      server.active=[{sessionId:"5",messageId:watched,own:false}];
      document.dispatchEvent(new Event("visibilitychange"));
      await until(()=>foreign!==undefined,"5q: resume() did not follow the other device's reply");
      sseForeign("user",{id:watched,text:"Watch words",role:"dan",at:new Date().toISOString()});
      sseForeign("delta",{text:"Working"});
      await until(()=>chat.foreignTurn===watched,"5q: the other device's reply was not shown as followed");
      check(chat.error===unconfirmedSendNotice,"5q: following the other device's reply cleared the unconfirmed notice: "+note());
      check(chat.state.draft==="Watch words"&&fileNames().join()==="q1.txt"&&currentFollowUp()?.id==="item-24","5q: following the reply took the draft, file or Home request: "+note());
      check(turns().length===turnCount+1&&steers().length===steered&&server.uploads.length===uploaded+1&&server.stored.length===storedCount+1,"5q: following the reply posted, uploaded or stored something: "+note());
      await hold("5q: Enter while the other device's reply runs");
      await says("Send attachments after the active reply finishes.","5q: Enter did not explain");
      // The held Send is another message than the reply being followed: the retry is not offered, and pressing it anyway posts nothing and retargets nothing.
      const heldQ=chat.held;
      check(!chat.canRetry&&heldQ>0,"5q: the retry was offered while another device's reply runs, or the held press was lost: "+note());
      chat.retryNewest();await says(busyNotice,"5q: a retry during the followed reply was not explained");await quiet(250);
      check(turns().length===turnCount+1&&steers().length===steered&&chat.held===heldQ&&chat.state.draft==="Watch words"&&fileNames().join()==="q1.txt","5q: a retry during the followed reply posted, steered or lost the held press: "+note());
      steered=steers().length;
      chat.steerReply(watched);await says("Send attachments after the active reply finishes.","5q: Steer with files was not refused");await quiet(250);
      chat.steerReply("999");await says(staleReply,"5q: a Steer for another reply was not refused");await quiet(250);
      check(steers().length===steered&&fileNames().join()==="q1.txt"&&chat.state.draft==="Watch words","5q: a refused Steer posted or lost the draft or file: "+note());
      cancelled=server.cancels.length;
      chat.dispatch({type:"stop"});
      await until(()=>server.cancels.length>cancelled,"5q: Stop did not post");await quiet(150);
      check(server.cancels.length===cancelled+1&&server.cancels.at(-1)==="/conversation/sessions/5/turns/"+watched+"/cancel"&&turns().length===turnCount+1&&steers().length===steered,"5q: Stop named another reply or posted something else: "+JSON.stringify(server.cancels)+note());
      // The other device sends the same words again: only the history can show this one.
      const laterTwin=other("Watch words",undefined,["other-device-file-2"]);
      sseForeign("done",{id:String(nextId++),text:"Fine.",role:"jarvis",at:new Date().toISOString()});foreign.close();
      await until(()=>!chat.busy,"5q: the other device's reply did not finish");
      await until(()=>chat.state.messages.some(m=>m.id===laterTwin),"5q: history did not load the other device's later message");await quiet(150);
      check(chat.state.draft==="Watch words"&&fileNames().join()==="q1.txt"&&currentFollowUp()?.id==="item-24"&&turns().length===turnCount+1,"5q: the finished reply or the history released the draft, file or Home request: "+note());
      const watchedId=turns().at(-1).body.submissionId;
      const watchedRetry=await retry("5q");
      check(watchedRetry.submissionId===watchedId,"5q: the explicit retry did not reuse the held press id");
      check(watchedRetry.draftRevision===watchRevision&&JSON.stringify(watchedRetry.attachmentIds)===JSON.stringify([server.uploads.at(-1).id])&&watchedRetry.homeBriefingRef.id==="item-24"&&server.uploads.length===uploaded+1&&server.stored.length===storedCount+3,"5q: the explicit retry was wrong: "+JSON.stringify(watchedRetry)+JSON.stringify({watchRevision,uploads:server.uploads.length-uploaded,stored:server.stored.length-storedCount}));
      ack("Watch words");await released("5q");await reply();
      live.resume=false;live.stop=false;server.active=[];foreign=undefined;
      lines.push("lost Send, then resume() followed another device's identical-worded reply: 0 POSTs, 0 uploads; notice, draft, file and Home request kept; Enter, Steer-with-files and a wrong-target Steer each posted nothing; Stop posted one cancel for the followed reply only; history showed the other message without clearing anything; the explicit retry posted once with the original revision and file");

      // The press ids of the server contract (f60546d6d): every Send and Steer press carries a canonical submissionId minted per press, held with its words
      // and files, reused only by an explicit resend of the same payload, and dropped once the press is settled. A receipt proves storage only.
      const lostSend=async(mode,what)=>{
        const before=turns().length,count=server.stored.length;
        server.lose=mode;
        chat.dispatch({type:"send",text:chat.state.draft});
        await until(()=>turns().length>before,what+": the Send was not posted ("+mode+")");
        await says(unconfirmedSendNotice,what+": no unconfirmed notice ("+mode+")");await quiet(250);
        server.lose=null;
        check(turns().length===before+1&&server.stored.length===count+(mode==="after"?1:0),what+": not exactly one POST, or the wrong storage ("+mode+"): "+note());
        return turns().at(-1).body;
      };
      const same=(a,b)=>a.toLowerCase()===b.toLowerCase();
      // A new account and back: the held presses of the earlier sections are gone, so the counts below are exact.
      const freshHeld=async()=>{chatTransport.reset();setOwner("fixture-2");await quiet(400);setOwner("fixture");await quiet(400);await clean();check(chat.held===0&&!chat.canRetry,"a held press survived the account change: "+note());};

      // 5r. An older backend (no receipts, no echo): a new press id per press even for identical words, reused only by an explicit resend of the same payload.
      server.receipts=false;server.kept.clear();
      await freshHeld();
      await compose("Press one");const pressOne=await post();ack("Press one");await released("5r");await reply();
      await compose("Press one");const pressTwo=await post();ack("Press one");await released("5r");await reply();
      check(!same(pressOne.submissionId,pressTwo.submissionId)&&server.kept.size===0,"5r: identical words in two presses shared a press id, or an older backend kept one: "+pressOne.submissionId+" "+pressTwo.submissionId);
      await compose("Press three");await attach("r1.txt");await synced("Press three");
      uploaded=server.uploads.length;storedCount=server.stored.length;
      const threeLost=await lostSend("before","5r");
      check(chat.held===1&&chat.canRetry,"5r: the lost Send was not held for an explicit retry: "+note());
      const threeRetry=await retry("5r");
      check(threeRetry.submissionId===threeLost.submissionId&&threeRetry.draftRevision===threeLost.draftRevision&&JSON.stringify(threeRetry.attachmentIds)===JSON.stringify(threeLost.attachmentIds)&&server.uploads.length===uploaded+1&&server.stored.length===storedCount+1,"5r: the explicit retry changed the press id, revision or files: "+JSON.stringify([threeLost,threeRetry]));
      ack("Press three");await released("5r");await reply();
      check(chat.held===0,"5r: the retry's echo did not release the held press: "+note());
      await compose("Press four");await synced("Press four");
      const fourLost=await lostSend("before","5r");
      await compose("Press four edited");
      const fourEdited=await post();
      check(!same(fourEdited.submissionId,fourLost.submissionId)&&fourEdited.text==="Press four edited"&&chat.held===1,"5r: edited words after a loss kept the earlier press id, or the held original was dropped: "+JSON.stringify([fourLost,fourEdited])+note());
      ack("Press four edited");await released("5r");await reply();
      check(chat.held===1,"5r: the echo of the edited words released the held original: "+note());
      await compose("Press five");await attach("r2.txt");await synced("Press five");
      const fiveLost=await lostSend("before","5r");
      dropFiles();await until(()=>fileNames().length===0,"5r: the files were not removed");await attach("r3.txt");
      const fiveSwapped=await post();
      check(!same(fiveSwapped.submissionId,fiveLost.submissionId)&&JSON.stringify(fiveSwapped.attachmentIds)!==JSON.stringify(fiveLost.attachmentIds)&&chat.held===2,"5r: other files after a loss kept the earlier press id, or a held original was dropped: "+JSON.stringify([fiveLost,fiveSwapped])+note());
      ack("Press five");await released("5r");await reply();
      check(chat.held===2&&!chat.canRetry,"5r: the files of the held press were gone, but a retry was offered: "+note());
      lines.push("older backend (no receipt, no echo): a canonical press id per press, different for identical words; the explicit retry after a lost Send reused id, revision and uploaded file and its echo released the held press; edited words or other files minted a new id and left the held original in place (held 1 then 2; no retry once its files were gone); each press posted once; the user message settled the draft without an echo");

      // 5s. A backend that keeps the press: a lost Send resent by the owner is answered as already received, once, with nothing stored twice.
      server.receipts=true;server.echo=true;server.kept.clear();
      await compose("Held words");await attach("s1.txt");owned.handoff.begin(message(30));await synced("Held words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const heldLost=await lostSend("after","5s");
      check(server.kept.has(heldLost.submissionId.toLowerCase()),"5s: the simulated backend did not keep the press");
      const heldRetry=await retry("5s");
      await says(receivedNotice({kind:"turn",inThisConversation:true}),"5s: the explicit resend was not answered as already received");
      check(heldRetry.submissionId===heldLost.submissionId&&heldRetry.draftRevision===heldLost.draftRevision&&JSON.stringify(heldRetry.attachmentIds)===JSON.stringify(heldLost.attachmentIds)&&turns().length===turnCount+2&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+1&&!chat.busy,"5s: the resend stored a duplicate, uploaded again, changed the press or opened a reply: "+note());
      await released("5s");
      check(chat.held===2&&!chat.canRetry,"5s: the receipt did not release exactly the held press it proved: "+note());
      await compose("Held words");await synced("Held words");
      const repeat=await post();
      check(!same(repeat.submissionId,heldLost.submissionId)&&server.stored.length===storedCount+2&&server.stored.at(-1).consumed,"5s: a deliberate repeat of the same words reused the earlier press id: "+JSON.stringify(repeat));
      ack("Held words");await released("5s");await reply();
      await compose("Never stored");await synced("Never stored");
      storedCount=server.stored.length;
      const neverStored=await lostSend("before","5s");
      const neverResent=await retry("5s");
      ack("Never stored");await released("5s");await reply();
      check(neverResent.submissionId===neverStored.submissionId&&server.stored.length===storedCount+1&&server.stored.at(-1).consumed&&server.kept.has(neverStored.submissionId.toLowerCase()),"5s: the resend of a never-stored Send was not stored once under its own press: "+JSON.stringify([neverStored,neverResent]));
      lines.push("backend that keeps the press: a stored-and-lost Send resent once got submission_received, no duplicate stored, no new upload, no reply opened, draft, file and Home request released; a deliberate repeat of the same words minted a new id and stored; a never-stored loss resent with the same id stored once and its user echo settled it");

      // 5t. A lost Steer 202: the same press is answered whether the owner resends it as a Steer or, after the reply finished, as the next Send.
      const run7=await ownTurn("Run seven");
      await compose("Steer words");await synced("Steer words");
      server.lose="after";steered=steers().length;storedCount=server.stored.length;turnCount=turns().length;
      chat.steerReply(run7);
      await until(()=>steers().length>steered,"5t: the Steer was not posted");
      await says(unconfirmedSteerNotice,"5t: no unconfirmed notice for the Steer");await quiet(250);
      const steerLost=steers().at(-1).body;server.lose=null;
      check(canon.test(steerLost.submissionId)&&steers().length===steered+1&&server.stored.length===storedCount+1&&chat.state.draft==="Steer words","5t: the lost Steer was not one POST with a press id, or the words were lost: "+note());
      const steerResent=await retry("5t",true);
      await says(receivedNotice({kind:"steer",inThisConversation:true}),"5t: the Steer resend was not answered as already received");await quiet(250);
      check(steerResent.submissionId===steerLost.submissionId&&steers().length===steered+2&&server.stored.length===storedCount+1&&chat.state.draft===""&&turns().length===turnCount,"5t: the Steer resend duplicated the follow-up, changed its press or kept the words: "+note());
      await reply();
      const run8=await ownTurn("Run eight");
      await compose("Steer cross");await synced("Steer cross");
      server.lose="after";steered=steers().length;storedCount=server.stored.length;turnCount=turns().length;
      chat.steerReply(run8);
      await until(()=>steers().length>steered,"5t: the second Steer was not posted");
      await says(unconfirmedSteerNotice,"5t: no unconfirmed notice for the second Steer");await quiet(250);
      const crossLost=steers().at(-1).body;server.lose=null;
      await reply();
      // The reply the Steer was for has ended: the held Steer is not offered again. The owner's Send of the same words is a new press under its own id; the
      // server already consumed that draft revision with the Steer, so it answers draft_already_sent and stores nothing more.
      check(!chat.canRetry&&chat.held>0,"5t: a retry was offered for a Steer whose reply had ended, or the held Steer was dropped: "+note());
      const heldBeforeCross=chat.held;
      const crossSent=await post();
      await says(alreadySentNotice,"5t: the Send after the Steer was not answered as already sent");await quiet(250);
      check(!same(crossSent.submissionId,crossLost.submissionId)&&turns().length===turnCount+1&&steers().length===steered+1&&server.stored.length===storedCount+1&&chat.state.draft===""&&!chat.busy,"5t: the Send of the same words after the reply took the Steer's press id, stored a duplicate or kept the words: "+note());
      check(chat.held===heldBeforeCross&&!chat.canRetry,"5t: the Send released or replaced the held Steer, or offered a retry: "+note());
      lines.push("lost Steer 202: the explicit retry while the reply ran got submission_received kind steer once (1 stored follow-up, same id, no duplicate, no new reply, draft released, 0 auto POSTs); after the reply ended no retry was offered, and the owner's Send of the same words went out under a new id, was answered draft_already_sent, stored nothing and left the held Steer held");

      // 5u. A submission answer that does not prove this press, or a conflict: everything stays, nothing is replayed, an unrelated Send is stopped, and only a deliberate new press gets a new id.
      await freshHeld();
      await compose("Proof words");await attach("u1.txt");owned.handoff.begin(message(32));await synced("Proof words");
      storedCount=server.stored.length;uploaded=server.uploads.length;
      const proofIds=[];
      const proofCases=[
        ["another conversation",()=>({kind:"turn",sessionId:"9",messageId:"31",sourceTurnId:"31"})],
        ["another press",()=>({submissionId:crypto.randomUUID(),kind:"turn",sessionId:"5",messageId:"31",sourceTurnId:"31"})],
        ["the wrong kind",()=>({kind:"steer",sessionId:"5",messageId:"31",sourceTurnId:"31"})],
        ["an unrelated message",()=>({kind:"turn",sessionId:"5",messageId:"31",sourceTurnId:"32"})],
        ["no proof at all",()=>({submissionId:undefined})]
      ];
      for(const [name,fields] of proofCases){
        server.answer=(kind,body)=>kind==="turn"?Response.json({error:"received",code:"submission_received",submissionId:body.submissionId,...fields()},{status:409}):null;
        turnCount=turns().length;steered=steers().length;
        // The first answer belongs to the ordinary Send; every later one is the explicit retry of that same held press.
        if(proofIds.length===0){
          chat.dispatch({type:"send",text:chat.state.draft});
          await until(()=>turns().length>turnCount,"5u "+name+": the Send was not posted");
        }else await retry("5u "+name);
        await says(unprovenNotice,"5u "+name+": the answer was not called unproven");await quiet(250);
        proofIds.push(turns().at(-1).body.submissionId);
        check(turns().length===turnCount+1&&steers().length===steered&&server.stored.length===storedCount&&server.uploads.length===uploaded+1&&chat.state.draft==="Proof words"&&fileNames().join()==="u1.txt"&&currentFollowUp()?.id==="item-32"&&!chat.busy&&chat.held===1,"5u "+name+": the answer posted again, stored, released something, lost the draft, file or Home request, or the press was not held once: "+note());
      }
      check(new Set(proofIds.map(id=>id.toLowerCase())).size===1,"5u: the press id changed across unproven answers: "+JSON.stringify(proofIds));
      await compose("Unrelated words");
      await hold("5u: an unrelated Send behind an unproven answer");
      await says(heldAttachmentsNotice,"5u: the unrelated Send was not stopped");
      check(chat.state.draft==="Unrelated words"&&fileNames().join()==="u1.txt"&&currentFollowUp()?.id==="item-32","5u: the stop lost the newer words, the file or the Home request: "+note());
      await compose("Proof words");
      server.answer=(kind,body)=>Response.json({error:"conflict",code:"submission_conflict",submissionId:body.submissionId},{status:409});
      turnCount=turns().length;
      await retry("5u conflict");
      await says(conflictNotice,"5u: the conflict was not explained");await quiet(250);
      check(same(turns().at(-1).body.submissionId,proofIds[0])&&turns().length===turnCount+1&&server.stored.length===storedCount&&chat.state.draft==="Proof words"&&fileNames().join()==="u1.txt"&&currentFollowUp()?.id==="item-32"&&!chat.busy&&chat.held===0&&!chat.canRetry,"5u: the conflict posted again, stored, released the draft, file or Home request, or the refused id stayed held: "+note());
      server.answer=null;
      const proofFresh=await post();
      check(!same(proofFresh.submissionId,proofIds[0])&&proofFresh.homeBriefingRef.id==="item-32"&&proofFresh.attachmentIds.length===1&&server.stored.length===storedCount+1&&server.stored.at(-1).consumed&&server.uploads.length===uploaded+1,"5u: the deliberate press after the refusals reused the press id or lost its file or Home request: "+JSON.stringify(proofFresh));
      ack("Proof words");await released("5u");await reply();
      lines.push("submission answers that prove nothing (other conversation, other press, wrong kind, unrelated message, no id): 5 POSTs, 0 stored, nothing released or replayed, one press id throughout, an unrelated Send stopped with 0 POSTs and the newer words kept; submission_conflict kept everything and dropped the id, the next deliberate press carried a new id with the same file and Home request");

      // 5v. The user echo, and other devices' identical turns: neither is a receipt for this press.
      server.receipts=true;server.echo=true;server.kept.clear();
      await compose("Echo words");await attach("v1.txt");owned.handoff.begin(message(34));await synced("Echo words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const echoedBody=await post();
      ack("Echo words",crypto.randomUUID());
      await until(()=>chat.error===unconfirmedSendNotice,"5v: an echo for another press was not called unconfirmed");
      // The Home message went out with the accepted POST, but only this press's own echo proves which message the server stored: an echo naming another press keeps the words, the file and the Home message until a correlated proof.
      check(chat.state.draft==="Echo words"&&fileNames().join()==="v1.txt"&&currentFollowUp()?.id==="item-34"&&chat.held===1,"5v: an echo for another press released the draft, file or Home message, or the press was not held: "+note());
      await reply();
      const echoResent=await retry("5v");
      await says(receivedNotice({kind:"turn",inThisConversation:true}),"5v: the resend after a mismatching echo was not answered as already received");
      check(echoResent.submissionId===echoedBody.submissionId&&turns().length===turnCount+2&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+1,"5v: the resend after a mismatching echo stored a duplicate or changed the press: "+note());
      await released("5v");
      server.echo=false;
      await compose("No echo words");await synced("No echo words");
      await post();ack("No echo words");await released("5v");await reply();
      server.echo=true;
      await compose("Upper words");await synced("Upper words");
      const upperBody=await post();ack("Upper words",upperBody.submissionId.toUpperCase());await released("5v");await reply();
      await compose("Twin receipts");await attach("v2.txt");owned.handoff.begin(message(35));await synced("Twin receipts");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const twinLost=await lostSend("after","5v");
      const mineId=server.stored.at(-1).id;
      const twinId=other("Twin receipts",undefined,["other-device-file"]);
      window.dispatchEvent(new Event("focus"));
      await until(()=>chat.state.draft===""&&chat.state.messages.some(m=>m.id===twinId),"5v: the draft was not reconciled or the other device's turn not read");await quiet(250);
      check(chat.error===unconfirmedSendNotice&&fileNames().join()==="v2.txt"&&currentFollowUp()?.id==="item-35"&&turns().length===turnCount+1&&server.uploads.length===uploaded+1,"5v: the other device's identical turn settled the lost Send, took its file or Home request, or something was posted by itself: "+note());
      await compose("Twin receipts");
      const twinResent=await retry("5v");
      // Words typed again after the box was emptied are a newer composer: the file and Home message still attached are kept with them, never released by the words.
      await says(receivedNotice({kind:"turn",inThisConversation:true})+keptAttachedNotice,"5v: the resend after an identical other-device turn was not answered as already received");
      check(twinResent.submissionId===twinLost.submissionId&&server.kept.get(twinLost.submissionId.toLowerCase()).id===mineId&&mineId!==twinId&&server.stored.length===storedCount+2&&turns().length===turnCount+2,"5v: the receipt named the other device's turn, or a duplicate was stored: "+note());
      // A receipt consumes no draft revision, so the words typed again after the other device took the draft come back from the server; nothing is cleared for Dan.
      await quiet(300);
      check(fileNames().join()==="v2.txt"&&currentFollowUp()?.id==="item-35"&&chat.state.draft==="Twin receipts","5v: the receipt released the retyped words' file or Home message, or lost the words: "+note());
      await clean();
      await compose("Twin never");await attach("v3.txt");owned.handoff.begin(message(36));await synced("Twin never");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const neverTwin=await lostSend("before","5v");
      const twinTwo=other("Twin never");
      window.dispatchEvent(new Event("focus"));
      await until(()=>chat.state.messages.some(m=>m.id===twinTwo),"5v: the other device's second identical turn was not read");await quiet(250);
      check(chat.error===unconfirmedSendNotice&&chat.state.draft==="Twin never"&&fileNames().join()==="v3.txt"&&currentFollowUp()?.id==="item-36"&&turns().length===turnCount+1,"5v: an identical other-device turn settled a Send that was never stored, or took its words, file or Home request: "+note());
      const neverTwinResent=await retry("5v");
      check(neverTwinResent.submissionId===neverTwin.submissionId&&server.stored.at(-1).kind==="turn"&&server.stored.length===storedCount+2&&server.kept.has(neverTwin.submissionId.toLowerCase()),"5v: the resend of a never-stored Send was not stored once as its own message: "+JSON.stringify([neverTwin,neverTwinResent]));
      ack("Twin never");await released("5v");await reply();
      server.receipts=false;server.echo=true;server.answer=null;server.kept.clear();
      lines.push("echo: a user message naming another press kept draft and file and was explained as unconfirmed, and the explicit resend got the receipt once; no echo (older backend) and an upper-case echo settled normally; other device's identical turn: after a stored-and-lost Send the receipt named our message, not theirs (1 stored each, no duplicate; the words typed again came back from the server and kept the file and Home request still attached, nothing was cleared for Dan); after a never-stored Send the resend stored once under the original press, 0 auto POSTs");

      // The read side of the contract (0b574edb4): /conversation/turns/active names the press that opened a running turn, and /conversation/history
      // names the press, its kind and the turn it belongs to on each Dan message stored by one. The app looks for a held press by its own id, never by
      // its words, and a hit proves storage only: nothing is posted, no reply is followed and no Stop or Steer target moves.
      const readsOf=path=>requests.filter(r=>r.path.startsWith(path)).length;
      // A focus makes the app read its history and look for the held press. A proof that already ran leaves nothing to look for, so only a case that must have looked asserts the read.
      const looked=async(what,expectRead)=>{
        const before=readsOf("/conversation/turns/active"),end=Date.now()+(expectRead?5000:1000);
        window.dispatchEvent(new Event("focus"));
        while(Date.now()<end&&readsOf("/conversation/turns/active")===before)await quiet(40);
        await quiet(400);
        if(expectRead)check(readsOf("/conversation/turns/active")>before,what+": the press was not looked for by its id: "+note()+" "+JSON.stringify(requests.slice(-8).map(r=>r.method+" "+r.path)));
      };
      const onlyReads=mark=>requests.slice(mark).every(r=>r.method==="GET"&&(r.path==="/conversation/turns/active"||r.path.startsWith("/conversation/history")||r.path.startsWith("/conversation/submissions/")));
      const phone=(text,extra)=>{
        const id=String(nextId++),row={id,text,role:"dan",sessionId:"5",at:new Date().toISOString(),...extra(id)};
        server.history.push(row);return row;
      };
      const turnReceived=receivedNotice({kind:"turn",inThisConversation:true}),steerReceived=receivedNotice({kind:"steer",inThisConversation:true});
      server.receipts=true;server.echo=true;server.kept.clear();server.active=[];server.reads="full";

      // 5w. A Send that was stored and whose answer was lost is recognised by its press id in the owner's history, also with a newer draft and file waiting.
      await compose("Found words");await attach("w1.txt");owned.handoff.begin(message(40));await synced("Found words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;steered=steers().length;cancelled=server.cancels.length;
      const foundLost=await lostSend("after","5w");
      check(server.history.at(-1).submissionId===foundLost.submissionId.toLowerCase()&&server.history.at(-1).submissionKind==="turn"&&server.history.at(-1).sourceTurnId===server.history.at(-1).id,"5w: the simulated read side did not name the press");
      let mark=requests.length;
      await looked("5w");
      await says(turnReceived,"5w: the stored Send was not recognised by its press id");
      await released("5w");
      check(onlyReads(mark)&&turns().length===turnCount+1&&steers().length===steered&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+1&&server.cancels.length===cancelled&&!chat.busy&&chat.runningTurn===null&&chat.foreignTurn===null,"5w: recognising the press posted, uploaded, stored, cancelled or opened a reply: "+note());
      await compose("Found words");await synced("Found words");
      const foundRepeat=await post();
      check(!same(foundRepeat.submissionId,foundLost.submissionId)&&server.stored.length===storedCount+2&&server.stored.at(-1).consumed,"5w: a deliberate repeat of the recognised words reused its press id: "+JSON.stringify(foundRepeat));
      ack("Found words");await released("5w");await reply();
      await compose("Older words");await attach("w2.txt");owned.handoff.begin(message(41));await synced("Older words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const olderLost=await lostSend("after","5w");
      await compose("Newer words");await attach("w3.txt");await synced("Newer words");
      mark=requests.length;
      await looked("5w");
      // Dan typed after the lost Send, so the composer is his newer draft: the proof confirms the stored Send and releases nothing of it. The file and Home request still attached stay (never lost silently) and the notice says so.
      await says(turnReceived+keptAttachedNotice,"5w: the stored Send was not recognised with a newer draft waiting");
      check(onlyReads(mark)&&chat.state.draft==="Newer words"&&fileNames().join()==="w2.txt,w3.txt"&&currentFollowUp()?.id==="item-41"&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+1,"5w: the newer draft, a file or the Home request was lost, or the proof posted: "+note());
      // The stored message's file and Home request are not carried into different words: that Send waits until Dan removes them.
      await hold("5w: different words with the stored message's file and Home request");
      await says(heldAttachmentsNotice,"5w: the newer words were not stopped from carrying the stored message's file and Home request");
      chat.attachments.clear(chat.attachments.items.filter(i=>i.file.name==="w2.txt").map(i=>i.key));
      owned.handoff.clear();
      await until(()=>fileNames().join()==="w3.txt"&&currentFollowUp()===null,"5w: the stored message's file and Home request were not removed");
      const newerSent=await post();
      check(!same(newerSent.submissionId,olderLost.submissionId)&&newerSent.text==="Newer words"&&newerSent.attachmentIds.length===1&&!("homeBriefingRef" in newerSent),"5w: the newer Send reused the recognised press or carried the wrong files: "+JSON.stringify(newerSent));
      ack("Newer words");await released("5w");await reply();
      lines.push("read side: a Send stored and lost was found by its press id in /conversation/history (reads only: 0 POSTs, 0 uploads, 0 cancels, no reply followed): the words, its file and its Home request were released; with a newer typed draft and newer file waiting the stored Send was confirmed and nothing of the composer was released (its file and Home request stayed, Send of different words was stopped with 0 POSTs until Dan removed them), and the newer draft sent once under a new id; a deliberate repeat of the words minted a new id");

      // 5x. A lost Steer 202 whose reply finished and whose conversation another device continued with identical words: the stored follow-up is found by its press id and
      // its source reply, the later root is never followed and Stop and Steer keep their targets.
      const rootOne=await ownTurn("Root one");
      await compose("Correct this");await synced("Correct this");
      server.lose="after";steered=steers().length;storedCount=server.stored.length;turnCount=turns().length;cancelled=server.cancels.length;
      chat.steerReply(rootOne);
      await until(()=>steers().length>steered,"5x: the Steer was not posted");
      await says(unconfirmedSteerNotice,"5x: no unconfirmed notice for the Steer");await quiet(250);
      const correctionLost=steers().at(-1).body;server.lose=null;
      check(server.history.at(-1).submissionKind==="steer"&&server.history.at(-1).sourceTurnId===rootOne&&server.history.at(-1).submissionId===correctionLost.submissionId.toLowerCase(),"5x: the simulated read side did not name the Steer press and its reply");
      mark=requests.length;
      const rootPhone=phone("Correct this",id=>({submissionId:crypto.randomUUID(),submissionKind:"turn",sourceTurnId:id}));
      server.active=[{sessionId:"5",messageId:rootPhone.id,submissionId:rootPhone.submissionId}];
      await reply();
      await says(steerReceived,"5x: the stored Steer was not recognised after its reply finished and another device continued");
      await released("5x");
      check(onlyReads(mark)&&steers().length===steered+1&&turns().length===turnCount&&server.stored.length===storedCount+1&&server.cancels.length===cancelled&&chat.runningTurn===null&&chat.foreignTurn===null&&!chat.busy,"5x: recognising the Steer posted, cancelled or followed the other device's later reply: "+note());
      server.active=[];
      const rootTwo=await ownTurn("Root two");
      await compose("Correct this");await synced("Correct this");
      steered=steers().length;
      chat.steerReply(rootTwo);
      await until(()=>steers().length>steered,"5x: the deliberate repeat was not posted");await quiet(250);
      check(!same(steers().at(-1).body.submissionId,correctionLost.submissionId)&&steers().length===steered+1&&chat.state.draft==="","5x: a deliberate repeat of the correction reused the recognised press id: "+note());
      await reply();
      lines.push("read side: a Steer whose 202 was lost, found after its reply finished and another device started a later root with identical words and its own press: the stored follow-up (kind steer, source = the steered reply) released the words; 0 POSTs, 0 cancels, the later root never followed, runningTurn and foreignTurn null; a deliberate repeat on the next reply got a new id");

      // 5y. Nothing is proven by identical words on another device, by a press still before its commit, by a server that sends no press on its reads, or by an answer that arrives after the account changed.
      await compose("Twin words");await attach("y1.txt");owned.handoff.begin(message(44));await synced("Twin words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;steered=steers().length;
      const phoneLost=await lostSend("before","5y");
      const twinPhone=phone("Twin words",id=>({submissionId:crypto.randomUUID(),submissionKind:"turn",sourceTurnId:id}));
      server.active=[{sessionId:"5",messageId:twinPhone.id,submissionId:twinPhone.submissionId}];
      mark=requests.length;
      await looked("5y",true);
      check(onlyReads(mark)&&chat.error===unconfirmedSendNotice&&chat.state.draft==="Twin words"&&fileNames().join()==="y1.txt"&&currentFollowUp()?.id==="item-44"&&turns().length===turnCount+1&&server.stored.length===storedCount,"5y: another device's identical words with its own press released something, or something was posted: "+note());
      const twinRetry=await retry("5y");
      check(twinRetry.submissionId===phoneLost.submissionId&&server.stored.length===storedCount+1&&server.stored.at(-1).consumed&&server.kept.has(phoneLost.submissionId.toLowerCase()),"5y: the explicit retry did not reuse the held press id and store once: "+JSON.stringify([phoneLost,twinRetry]));
      ack("Twin words");await released("5y");await reply();server.active=[];
      // A press still before its commit is on neither list; a failing read proves nothing; the commit then shows on the active list and proves it.
      server.reads=null;
      await compose("Gap words");await attach("y2.txt");owned.handoff.begin(message(45));await synced("Gap words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const gapLost=await lostSend("after","5y");
      mark=requests.length;
      await looked("5y",true);
      server.readFail=true;
      await looked("5y",true);
      server.readFail=false;
      check(onlyReads(mark)&&chat.error===unconfirmedSendNotice&&fileNames().join()==="y2.txt"&&currentFollowUp()?.id==="item-45"&&turns().length===turnCount+1&&server.uploads.length===uploaded+1,"5y: a press on neither list, or a failing read, released something or posted: "+note());
      server.active=[{sessionId:"5",messageId:server.stored.at(-1).id,submissionId:gapLost.submissionId.toLowerCase()}];
      await looked("5y");
      await says(turnReceived,"5y: the committed press was not recognised on the active list");
      await released("5y");
      check(onlyReads(mark)&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&chat.runningTurn===null&&chat.foreignTurn===null,"5y: recognising the press on the active list posted or followed the reply: "+note());
      server.active=[];
      // An older read side (no press on either list) with a backend that keeps the press: nothing is released by the read, and the explicit retry is the receipt.
      server.reads="plain";
      await compose("Plain words");await attach("y3.txt");owned.handoff.begin(message(46));await synced("Plain words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const plainLost=await lostSend("after","5y");
      check(!("submissionId" in server.history.at(-1)),"5y: the plain read side named the press");
      server.active=[{sessionId:"5",messageId:server.stored.at(-1).id}];
      mark=requests.length;
      await looked("5y",true);
      check(onlyReads(mark)&&chat.error===unconfirmedSendNotice&&fileNames().join()==="y3.txt"&&currentFollowUp()?.id==="item-46"&&turns().length===turnCount+1,"5y: an older read side released something or posted: "+note());
      await compose("Plain words");await synced("Plain words");
      const plainRetry=await retry("5y");
      await says(turnReceived+keptAttachedNotice,"5y: the explicit retry was not answered as already received");
      check(plainRetry.submissionId===plainLost.submissionId&&server.stored.length===storedCount+1&&turns().length===turnCount+2,"5y: the explicit retry changed the press or stored a duplicate: "+note());
      // The words were typed again after the Send was stored, so that composer is Dan's newer draft: the receipt confirms storage and keeps the words, the file and the Home request attached. (A receipt consumes no draft revision: a known gap.)
      await quiet(300);
      check(chat.state.draft==="Plain words"&&fileNames().join()==="y3.txt"&&currentFollowUp()?.id==="item-46","5y: the receipt released the retyped words' file or Home request, or lost the words: "+note());
      server.active=[];await clean();
      // An answer that arrives after the account changed is never used, and the new account's draft is untouched.
      server.reads="full";
      await compose("Switch words");await synced("Switch words");
      let openRead;server.readGate=new Promise(resolve=>{openRead=resolve;});
      const readsBefore=readsOf("/conversation/history");
      const switchLost=await lostSend("after","5y");
      window.dispatchEvent(new Event("focus"));
      await until(()=>readsOf("/conversation/history")>readsBefore,"5y: the history read was not made");
      chatTransport.reset();setOwner("fixture-2");await quiet(400);
      await compose("Second account words");await synced("Second account words");
      turnCount=turns().length;storedCount=server.stored.length;
      openRead();server.readGate=null;await quiet(400);
      check(chat.state.draft==="Second account words"&&chat.error===""&&fileNames().length===0&&turns().length===turnCount&&server.stored.length===storedCount,"5y: a late answer for the earlier account changed the new account's draft or notices: "+note());
      setOwner("fixture");await quiet(400);await clean();
      server.reads=null;server.readGate=null;server.readFail=false;server.active=[];
      server.receipts=false;server.echo=true;server.answer=null;server.kept.clear();
      lines.push("read side proves nothing: another device's identical words with its own press (draft, file, Home request kept; the explicit retry reused the held id and stored once); a press on neither list and a failing read (all kept, 0 POSTs), then the commit on the active list recognised it; a server that sends no press on its reads (all kept, the explicit retry got submission_received once); an answer after an account switch (ignored, the new account's draft untouched)");

      // 5z. Recovery across deliberate repeats, a Home message that changes, leaving Chat and a picker that answers late. A held press is a separate record: it is
      // proven only by its own id, it never takes a newer edit, file or Home message with it, and the explicit retry never edits the owner's words.
      server.receipts=true;server.echo=true;server.kept.clear();server.active=[];server.reads=null;

      // 5z-a. Dan sends identical words again on purpose after a Send whose answer was lost: a new press under a new id, never the retry; the held original stays held, separately,
      // until the owner's History names it, and that proof leaves what was typed after it (words and file) alone.
      await freshHeld();
      await compose("Repeat words");await attach("z1.txt");await synced("Repeat words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const repeatLost=await lostSend("after","5z");
      const repeatStored=server.stored.at(-1).id;
      window.dispatchEvent(new Event("focus"));
      await until(()=>chat.state.draft==="","5z: the draft the stored Send consumed was not read back");
      check(chat.held===1&&chat.canRetry&&fileNames().join()==="z1.txt","5z: the lost Send was not held with its file: "+note());
      await compose("Repeat words");await synced("Repeat words");
      const repeatSent=await post();
      check(!same(repeatSent.submissionId,repeatLost.submissionId)&&repeatSent.text==="Repeat words"&&JSON.stringify(repeatSent.attachmentIds)===JSON.stringify(repeatLost.attachmentIds)&&turns().length===turnCount+2&&server.stored.length===storedCount+2&&server.uploads.length===uploaded+1&&chat.held===1,"5z: the deliberate repeat reused the held press id, or the original was not kept apart: "+JSON.stringify([repeatLost,repeatSent])+note());
      ack("Repeat words");await released("5z");
      check(chat.held===1&&!chat.canRetry&&turns().length===turnCount+2,"5z: the repeat's own echo released the held original, or a retry was offered for files the repeat took: "+note());
      await reply();
      await compose("Typed after");await attach("z2.txt");await synced("Typed after");
      server.reads="full";
      server.history.push({id:repeatStored,text:"Repeat words",role:"dan",sessionId:"5",at:new Date().toISOString(),submissionId:repeatLost.submissionId.toLowerCase(),submissionKind:"turn",sourceTurnId:repeatStored});
      mark=requests.length;
      await looked("5z");
      await says(turnReceived,"5z: the original was not recognised by its own id");
      check(onlyReads(mark)&&chat.held===0&&chat.state.draft==="Typed after"&&fileNames().join()==="z2.txt"&&turns().length===turnCount+2&&server.stored.length===storedCount+2&&server.uploads.length===uploaded+1&&chat.runningTurn===null&&chat.foreignTurn===null,"5z: proving the original posted, released the newer words or file, or followed a reply: "+note());
      await clean();server.reads=null;

      // 5z-b. A user echo naming another press keeps the Home message and the file until a proof that names this press. If Dan opened another Home message meanwhile, the proof
      // releases the words and the file of the proven press only; the later recipient is never overwritten.
      await freshHeld();
      server.reads="full";
      await compose("Chip words");await attach("z3.txt");owned.handoff.begin(message(51));await synced("Chip words");
      storedCount=server.stored.length;turnCount=turns().length;
      const chipBody=await post();
      ack("Chip words",crypto.randomUUID());
      await until(()=>chat.error===unconfirmedSendNotice,"5z: an echo for another press was not called unconfirmed");
      check(chat.state.draft==="Chip words"&&fileNames().join()==="z3.txt"&&currentFollowUp()?.id==="item-51"&&chat.held===1,"5z: a mismatching echo released the Home message, the file or the words: "+note());
      owned.handoff.begin(message(52));
      await reply();
      await looked("5z");
      await until(()=>chat.held===0,"5z: the stored press was not recognised by its own id");
      await until(()=>chat.error===turnReceived+keptAttachedNotice,"5z: the proof did not say the later Home message stays");
      check(fileNames().length===0&&chat.state.draft===""&&currentFollowUp()?.id==="item-52"&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&same(chipBody.submissionId,server.history.at(-1).submissionId),"5z: the proof overwrote the later Home message, kept the proven file, or posted: "+note());
      await clean();server.reads=null;

      // 5z-c. Chat is left after a lost Send and opened again while another device wrote its own draft. The held press, its file and its Home message live in the app, not the
      // composer; the other device's draft is its own and is not replaced; the explicit retry posts the held words and takes nothing from that draft.
      await freshHeld();
      await compose("Away words");await attach("z4.txt");owned.handoff.begin(message(53));await synced("Away words");
      storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
      const awayLost=await lostSend("before","5z");
      serverDraft={text:"Phone draft",revision:serverDraft.revision+1};
      window.dispatchEvent(new Event("focus"));
      await until(()=>chat.state.draft==="Phone draft","5z: the other device's draft was not read");
      check(chat.held===1&&chat.canRetry&&fileNames().join()==="z4.txt"&&currentFollowUp()?.id==="item-53"&&turns().length===turnCount+1&&server.uploads.length===uploaded+1,"5z: leaving Chat lost the held press, its file or its Home message, or posted: "+note());
      const awayRetry=await retry("5z");
      check(awayRetry.submissionId===awayLost.submissionId&&awayRetry.text==="Away words"&&awayRetry.draftRevision===undefined&&JSON.stringify(awayRetry.attachmentIds)===JSON.stringify(awayLost.attachmentIds)&&awayRetry.homeBriefingRef.id==="item-53"&&server.stored.length===storedCount+1&&!server.stored.at(-1).consumed&&server.uploads.length===uploaded+1&&serverDraft.text==="Phone draft","5z: the retry changed the press, took the other device's draft or uploaded again: "+JSON.stringify([awayLost,awayRetry])+note());
      ack("Away words");
      await until(()=>fileNames().length===0&&currentFollowUp()===null&&chat.held===0,"5z: the echo did not release the held press, its file and its Home message");
      check(chat.state.draft==="Phone draft"&&serverDraft.text==="Phone draft","5z: the retry's echo cleared or replaced the other device's draft: "+note());
      await reply();await clean();

      // 5z-d. A picker opened on a Chat screen that was left answers late. The files it chose are counted with the ones added meanwhile (the limit of five holds, nothing is dropped
      // quietly), a changed Home message refuses them, and a held press whose files were removed is never replayed without them.
      await freshHeld();
      await attach("p1.txt","p2.txt");
      const lateAdd=chat.attachments.add,lateTicket=chat.attachments.begin();
      await attach("p3.txt","p4.txt");
      lateAdd([file("late1.txt"),file("late2.txt")],lateTicket);await quiet(150);
      check(chat.attachments.add===lateAdd&&fileNames().join()==="p1.txt,p2.txt,p3.txt,p4.txt"&&chat.attachments.error==="Choose up to five files for one message.","5z: a late picker went past the limit of five or dropped files without saying so: "+note());
      lateAdd([file("late3.txt")],lateTicket);await quiet(150);
      check(fileNames().join()==="p1.txt,p2.txt,p3.txt,p4.txt,late3.txt","5z: a late picker did not attach its file next to the files added meanwhile: "+note());
      dropFiles();await until(()=>fileNames().length===0,"5z: files were not removed");
      const homeTicket=chat.attachments.begin();
      owned.handoff.begin(message(54));
      lateAdd([file("late4.txt")],homeTicket);await quiet(150);
      check(fileNames().length===0&&chat.attachments.error===pickerChangedNotice&&currentFollowUp()?.id==="item-54","5z: a late picker attached to another Home message: "+note());
      await clean();
      await compose("Gone words");await attach("g1.txt");await synced("Gone words");
      turnCount=turns().length;storedCount=server.stored.length;
      await lostSend("before","5z");
      dropFiles();await until(()=>fileNames().length===0,"5z: the held file was not removed");
      check(chat.held===1&&!chat.canRetry,"5z: a retry was offered for a held press whose file was removed: "+note());
      chat.retryNewest();await says(retryFilesGoneNotice,"5z: the retry without its files was not explained");await quiet(250);
      check(turns().length===turnCount+1&&chat.held===1&&chat.state.draft==="Gone words"&&server.stored.length===storedCount,"5z: a retry without its files posted, or released the held press or the words: "+note());
      await clean();
      server.receipts=false;server.echo=true;server.kept.clear();server.reads=null;server.active=[];
      lines.push("recovery separation: identical words sent on purpose after a lost Send minted a new id (2 POSTs, 1 upload, 2 stored) and the held original stayed held until the owner's History named its own id, which left the words and file typed after it; a mismatching echo kept the Home message and file, and the proof released only the proven press's words and file and left a later Home message; after leaving Chat the held press, file and Home message survived another device's own draft, and the explicit retry posted the held words with no draft revision and left that draft alone; a late picker counted the files added meanwhile (limit of five), a changed Home message refused it, and a held press without its files was refused, not replayed");

      // The draft hook (f231635b3) tracks one message at a time and knows no press ids, so the app hands it only the press it last started (a ticket), and a late answer to any older press
      // only makes it read the draft again. These cases drive the real press path and the real hook against a server that follows the draft rules, the 2afd037fa cut rule and the
      // hand-off marker; every case counts the Send POSTs and the draft saves (server.writes, a refused save counts too). Nothing posts again by itself.
      const view=()=>JSON.stringify({draft:chat.state.draft,choice:chat.conflict?.text??null,server:serverDraft.text,revision:serverDraft.revision,writes:server.writes,turns:turns().length,stored:server.stored.length,held:chat.held,files:fileNames(),chip:currentFollowUp()?.id??null,error:chat.error});
      // A Send whose POST is held at the server, so the draft can change under it before the server answers.
      const heldSend=async words=>{
        const before=turns().length;let open;server.gate=new Promise(resolve=>{open=resolve;});
        chat.dispatch({type:"send",text:words});
        await until(()=>turns().length>before,"the Send was not posted");await quiet(50);
        return ()=>{server.gate=null;open();};
      };
      const tidy=async()=>{
        if(chat.conflict)chat.chooseDraft(false);
        server.cut=false;server.gate=null;server.hold=0;server.snapshot=null;server.passage=null;server.reads=null;await quiet(100);await clean();
      };
      const lostEarlier=(from)=>server.writeLog.slice(from).filter(([text])=>text.includes("Ask A")).length;

      // 5z-e. A Send whose answer was lost, then the same words typed again under the same owner (Dan edits away and back), then the proof of the first press arriving late. A press is claimed by
      // the composer it was made from (the box's typing count and its files), never by its words: the proof confirms A as stored and nothing more. The words as they are now, their file,
      // their draft revision and the Home message Dan chose since all stay, and the next Send of them is a new press with its own id.
      server.receipts=true;server.echo=true;server.kept.clear();server.active=[];server.reads=null;
      {
        await freshHeld();
        await compose("Same words");await attach("e1.txt");owned.handoff.begin(message(60));await synced("Same words");
        storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
        const sentA=await lostSend("after","5z-e");
        const storedA=server.stored.at(-1);
        await compose("Away words");await compose("Same words");
        owned.handoff.begin(message(61));
        // The server consumed A, so the hook finds the next (empty) draft when it first tries to save these words and saves them on its next read, which the late proof below makes.
        await quiet(900);
        const writesB=server.writes;
        server.reads="full";
        server.history.push({id:storedA.id,text:"Same words",role:"dan",sessionId:"5",at:new Date().toISOString(),submissionId:sentA.submissionId.toLowerCase(),submissionKind:"turn",sourceTurnId:storedA.id});
        mark=requests.length;
        await looked("5z-e",true);
        await says(turnReceived+keptAttachedNotice,"5z-e: the late proof was not explained with the kept files and Home message");
        await synced("Same words");
        const revisionB=serverDraft.revision;
        check(onlyReads(mark)&&chat.held===0&&chat.state.draft==="Same words"&&fileNames().join()==="e1.txt"&&currentFollowUp()?.id==="item-61"&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+1&&server.writeLog.slice(writesB).every(([text])=>text==="Same words")&&server.writes<=writesB+1,"5z-e: the late proof of the first press cleared or changed what Dan typed after it, saved anything but his words, or posted: "+view()+JSON.stringify(server.writeLog.slice(writesB)));
        server.reads=null;
        const sentB=await post();
        check(!same(sentB.submissionId,sentA.submissionId)&&sentB.draftRevision===revisionB&&sentB.text==="Same words"&&JSON.stringify(sentB.attachmentIds)===JSON.stringify(sentA.attachmentIds)&&sentB.homeBriefingRef.id==="item-61"&&turns().length===turnCount+2&&server.stored.length===storedCount+2&&server.stored.at(-1).consumed,"5z-e: the identical words typed again were not a new press on their own draft revision with the file and the Home message chosen since: "+JSON.stringify([sentA,sentB])+view());
        ack("Same words");await released("5z-e");await reply();
        lines.push("press claims (5z-e): a Send stored and lost, Dan edits away and back to the same words and picks another Home message, the first press's proof arrives late: confirmed as stored only (reads only, 0 saves, 1 POST, 1 stored, 1 upload); the box, its file, the later Home message and the server draft revision were untouched; the same words then sent as a new press (own id, own draft revision, 2 POSTs, 2 stored, 1 upload)");
      }
      // The same words after a Send that never reached the server: the explicit retry posts the held press with its own id and without a draft revision (the box changed since), and never takes Dan's newer words; his own Send is a new press.
      {
        await freshHeld();
        await compose("Retry words");await attach("e2.txt");await synced("Retry words");
        storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
        const lostA=await lostSend("before","5z-e");
        await compose("Away words");await synced("Away words");await compose("Retry words");await synced("Retry words");
        const revisionB=serverDraft.revision;
        const retried=await retry("5z-e");
        check(retried.submissionId===lostA.submissionId&&retried.draftRevision===undefined&&retried.text==="Retry words"&&JSON.stringify(retried.attachmentIds)===JSON.stringify(lostA.attachmentIds)&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+1&&turns().length===turnCount+2&&!server.stored.at(-1).consumed,"5z-e: the explicit retry changed the held press, named a draft revision or stored twice: "+JSON.stringify([lostA,retried])+view());
        ack("Retry words");
        await until(()=>chat.held===0&&fileNames().length===0,"5z-e: the retry's own echo did not release the held press and its file");
        check(chat.state.draft==="Retry words"&&serverDraft.text==="Retry words"&&serverDraft.revision===revisionB&&!chat.conflict,"5z-e: the retry's echo cleared or replaced the words Dan typed after the lost Send: "+view());
        await reply();
        const sentB=await post();
        check(!same(sentB.submissionId,lostA.submissionId)&&sentB.draftRevision===revisionB&&turns().length===turnCount+3&&server.stored.length===storedCount+2,"5z-e: the identical words sent on purpose were not a new press on their own draft revision: "+JSON.stringify(sentB)+view());
        ack("Retry words");await released("5z-e");await reply();
        lines.push("press claims (5z-e): a Send that never reached the server, Dan types away and back to the same words: the explicit retry posted once with the held id and no draft revision (1 stored, no new upload) and left his words in the box; his own Send of them was a new press (own id, own draft revision, 3 POSTs in all)");
      }
      // A Steer whose answer was lost, its reply ended and another reply began: the late proof of the Steer settles that Steer only; the explicit Steer of the same words goes to the reply that runs now.
      {
        await freshHeld();
        const targetOne=await ownTurn("Steer root one");
        await compose("Steer same");await synced("Steer same");
        server.lose="after";steered=steers().length;storedCount=server.stored.length;turnCount=turns().length;
        chat.steerReply(targetOne);
        await until(()=>steers().length>steered,"5z-e: the Steer was not posted");
        await says(unconfirmedSteerNotice,"5z-e: no unconfirmed notice for the Steer");await quiet(250);
        const steerA=steers().at(-1).body,steerStored=server.stored.at(-1);server.lose=null;
        await reply();
        const targetTwo=await ownTurn("Steer root two");
        await compose("Away words");await compose("Steer same");await quiet(900);
        const writesB=server.writes;
        server.reads="full";
        server.history.push({id:steerStored.id,text:"Steer same",role:"dan",sessionId:"5",at:new Date().toISOString(),submissionId:steerA.submissionId.toLowerCase(),submissionKind:"steer",sourceTurnId:targetOne});
        mark=requests.length;
        await looked("5z-e",true);
        await says(steerReceived,"5z-e: the late proof of the Steer was not recognised");
        await synced("Steer same");
        const revisionB=serverDraft.revision;
        check(onlyReads(mark)&&chat.held===0&&chat.state.draft==="Steer same"&&steers().length===steered+1&&turns().length===turnCount+1&&server.stored.length===storedCount+2&&server.writeLog.slice(writesB).every(([text])=>text==="Steer same")&&server.writes<=writesB+1&&chat.runningTurn?.id===targetTwo,"5z-e: the late proof of the Steer moved the running reply, cleared Dan's words or posted: "+view());
        server.reads=null;
        steered=steers().length;
        chat.steerReply(targetTwo);
        await until(()=>steers().length>steered,"5z-e: the explicit Steer was not posted");await quiet(250);
        const steerB=steers().at(-1);
        check(steerB.headers["x-jarvis-turn-id"]===targetTwo&&!same(steerB.body.submissionId,steerA.submissionId)&&steerB.body.draftRevision===revisionB&&steers().length===steered+1&&server.stored.length===storedCount+3&&chat.state.draft==="","5z-e: the explicit Steer of the same words did not go to the running reply under a new press and its own draft revision: "+JSON.stringify(steerB)+view());
        await reply();
        lines.push("press claims (5z-e): a Steer stored and lost for reply one, reply two running, Dan types the same words again: the late proof settled that Steer only (reads only, 1 Steer POST, reply two still the running one, box and draft revision untouched); the explicit Steer of the same words went to reply two with a new press id and its own draft revision (2 Steer POSTs, 3 stored with the two replies)");
      }

      // 5z-f. A stopped passage P arrives on the draft while Send A is being answered. The backend of trial 2afd037fa cuts only a proven append: A is consumed and P stays at the next revision with no
      // marker. A is never restaged and P is shown once. Every case counts the Send POSTs and the saves and posts nothing again by itself.
      {
        await freshHeld();server.cut=true;
        await compose("Ask A");await synced("Ask A");
        storedCount=server.stored.length;turnCount=turns().length;const writes=server.writes;
        const open=await heldSend("Ask A");
        await stopPassage("Passage P");const landed=serverDraft.revision;
        window.dispatchEvent(new Event("focus"));await quiet(300);
        check(chat.state.draft==="Ask A"&&!chat.conflict&&server.writes===writes,"5z-f: a stopped passage was shown, or a draft saved over it, while the Send was being answered: "+view());
        open();
        await until(()=>server.stored.length>storedCount,"5z-f: the Send was not stored");
        check(server.stored.at(-1).cut&&serverDraft.text==="Passage P"&&serverDraft.revision===landed+1&&server.sentRevision===landed&&!serverDraft.handoff,"5z-f: the simulated backend did not cut the proven append: "+view());
        ack("Ask A");
        await until(()=>chat.state.draft==="Passage P","5z-f: the passage was not shown once the Send was taken: "+view());await quiet(600);
        check(chat.state.draft==="Passage P"&&!chat.conflict&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.writes===writes&&serverDraft.text==="Passage P"&&chat.held===0,"5z-f: the passage was lost, shown twice, or A came back or was saved or sent again: "+view());
        await reply();await tidy();
        lines.push("stopped passage before the consume (5z-f): read while the Send was held back (box untouched, 0 saves), the backend cut A off the passage at the next revision, A's echo showed the passage once (1 Send POST, 0 saves, 0 restaged)");
      }
      // Dan keeps typing while A is answered: new words with a file and another Home message, or the same words again (away and back). The hook joins them with the passage on top of the draft it read,
      // the server has cut A since, and Dan's words, file and Home message stay with the passage once. Nothing of A is saved.
      for(const [what,typed,draftNow,choiceNow,saves] of [["new words","Next idea","Next idea\\n\\nPassage P",null,2],["the same words again","Ask A","Ask A","Passage P",0]]){
        await freshHeld();server.cut=true;
        owned.handoff.begin(message(70));
        await compose("Ask A");await synced("Ask A");
        storedCount=server.stored.length;turnCount=turns().length;const writes=server.writes;
        const open=await heldSend("Ask A");
        await stopPassage("Passage P");
        if(typed==="Ask A")await compose("Away words");
        await compose(typed);
        await attach("f1.txt");owned.handoff.begin(message(71));
        await quiet(700);
        open();
        await until(()=>server.stored.length>storedCount,"5z-f: the Send was not stored ("+what+")");
        ack("Ask A");
        await until(()=>chat.state.draft.includes("Passage P")||chat.conflict,"5z-f: neither the passage nor a choice appeared ("+what+"): "+view());await quiet(1000);
        check(chat.state.draft===draftNow&&(chat.conflict?.text??null)===choiceNow&&serverDraft.text===(choiceNow??draftNow)&&fileNames().join()==="f1.txt"&&currentFollowUp()?.id==="item-71"&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&lostEarlier(writes)===0&&chat.held===0&&server.writes===writes+saves,"5z-f: Dan's words, the file, the Home message or the passage were lost or doubled, or A was saved or sent again ("+what+"): "+view()+" "+JSON.stringify(server.writeLog.slice(writes)));
        await reply();await tidy();
      }
      lines.push("stopped passage and typing (5z-f): while A was answered Dan typed other words with a file and another Home message: after the cut the hook put the passage on top of his words and saved them once (2 saves, the first refused by the passage), the file and the Home message stayed, 1 Send POST, A never saved again; the same words typed again (away and back) were not joined (no marker was ever read) and kept with a choice that held the passage (0 saves, file and Home message kept)");

      // 5z-g. The passage arrives after the server consumed A. A read of that draft is taken ordinarily (the box is replaced only if Dan has not typed since); typed words, also the same words again, are never replaced: a choice opens
      // with both, a late answer for A or another read leaves it as it is and rereads the draft, and nothing is posted or saved over it.
      {
        await freshHeld();server.cut=true;
        await compose("Ask A");await synced("Ask A");
        storedCount=server.stored.length;turnCount=turns().length;const writes=server.writes;
        const open=await heldSend("Ask A");open();
        await until(()=>server.stored.length>storedCount,"5z-g: the Send was not stored");
        await stopPassage("Passage P");
        window.dispatchEvent(new Event("focus"));
        await until(()=>chat.state.draft==="Passage P","5z-g: the passage was not read: "+view());
        ack("Ask A");await quiet(600);
        check(chat.state.draft==="Passage P"&&!chat.conflict&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.writes===writes&&chat.held===0,"5z-g: the passage after the consume was lost, shown twice or A came back: "+view());
        await reply();await tidy();
      }
      for(const [what,typed,draftNow] of [["the same words again","Ask A","Ask A"],["new words","Next idea","Next idea"]]){
        await freshHeld();server.cut=true;
        await compose("Ask A");await synced("Ask A");
        storedCount=server.stored.length;turnCount=turns().length;const writes=server.writes;
        const open=await heldSend("Ask A");
        if(typed==="Ask A")await compose("Away words");
        await compose(typed);
        open();
        await until(()=>server.stored.length>storedCount,"5z-g: the Send was not stored ("+what+")");
        await stopPassage("Passage P");
        window.dispatchEvent(new Event("focus"));
        await until(()=>chat.conflict!==null,"5z-g: no choice was offered ("+what+"): "+view());
        const open1=view();
        window.dispatchEvent(new Event("focus"));await quiet(400);
        ack("Ask A");await quiet(900);
        check(chat.state.draft===draftNow&&chat.conflict?.text==="Passage P"&&serverDraft.text==="Passage P"&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.writes===writes&&chat.held===0,"5z-g: Dan's typed words were replaced, saved over or sent again, or the passage was lost ("+what+"): "+open1+" -> "+view());
        await reply();await tidy();
      }
      lines.push("stopped passage after the consume (5z-g): read ordinarily when Dan had not typed (box shows the passage once, 0 saves); typed words, also the same words again after away and back, stayed in the box with the passage in a choice; a poll during the open choice and the late answer for A changed nothing (0 saves, 1 Send POST, A stored once)");

      // 5z-h. The answer for A comes after the draft hook's wait (30 s in the app, shortened here by one timer seam). The wait never settles or erases A's identity: the late answer still settles A, never
      // another press, and the passage that was read meanwhile never brings A back into the box for good.
      {
        await freshHeld();server.cut=true;server.hold=1200;
        await compose("Ask A");await synced("Ask A");
        storedCount=server.stored.length;turnCount=turns().length;const writes=server.writes;
        const open=await heldSend("Ask A");
        await stopPassage("Passage P");
        window.dispatchEvent(new Event("focus"));await quiet(1800);
        const waited=view();
        open();
        await until(()=>server.stored.length>storedCount,"5z-h: the Send was not stored");
        ack("Ask A");
        await until(()=>chat.state.draft==="Passage P","5z-h: the late answer did not settle A: "+view());await quiet(800);
        check(chat.state.draft==="Passage P"&&!chat.conflict&&serverDraft.text==="Passage P"&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.writes===writes&&chat.held===0,"5z-h: the late answer was lost, A came back, or something was saved or sent again: "+waited+" -> "+view());
        await reply();await tidy();
        await freshHeld();server.cut=true;server.hold=1200;
        await compose("Ask A");await synced("Ask A");
        storedCount=server.stored.length;turnCount=turns().length;
        const writesAgain=server.writes;
        const openAgain=await heldSend("Ask A");
        await stopPassage("Passage P");
        window.dispatchEvent(new Event("focus"));await quiet(200);
        await compose("Away words");await compose("Ask A");
        await quiet(1900);
        const typedWait=view();
        check(chat.state.draft==="Ask A"&&chat.conflict!==null,"5z-h: the same words typed again were replaced during the wait: "+typedWait);
        openAgain();
        await until(()=>server.stored.length>storedCount,"5z-h: the Send was not stored (identical edit)");
        ack("Ask A");
        await until(()=>chat.conflict?.text==="Passage P","5z-h: the late answer did not reread the draft: "+view());await quiet(800);
        check(chat.state.draft==="Ask A"&&serverDraft.text==="Passage P"&&turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.writes===writesAgain&&chat.held===0&&lostEarlier(writesAgain)===0,"5z-h: the late answer replaced or saved over the typed words, or sent A again: "+typedWait+" -> "+view());
        await reply();await tidy();
      }
      lines.push("late answer after the hook's wait (5z-h): the wait (shortened by one timer seam) read A and the passage together without a POST or save; the late answer still settled A (A stored once) and left the passage (0 saves); the same words typed again during the wait stayed in the box and the late answer only updated the choice to the passage the server holds");

      // 5z-i. A read that left the server before the cut arrives after the cut was read (the reversed order): an older revision never replaces the draft Dan sees and never offers A again.
      {
        await freshHeld();server.cut=true;
        await compose("Ask A");await synced("Ask A");
        storedCount=server.stored.length;turnCount=turns().length;const writesIn=server.writes;
        const open=await heldSend("Ask A");
        await stopPassage("Passage P");
        const old={text:serverDraft.text,revision:serverDraft.revision,handoff:serverDraft.handoff};
        open();await until(()=>server.stored.length>storedCount,"5z-i: the Send was not stored");
        ack("Ask A");
        await until(()=>chat.state.draft==="Passage P","5z-i: the passage was not shown: "+view());await quiet(500);
        const writes=server.writes;
        server.snapshot=old;window.dispatchEvent(new Event("focus"));await quiet(500);
        check(chat.state.draft==="Passage P"&&!chat.conflict&&server.writes===writes&&lostEarlier(writesIn)===0,"5z-i: an older read brought A back or saved something: "+view());
        await compose("Passage P and my note");
        window.dispatchEvent(new Event("focus"));await quiet(700);
        check(chat.state.draft==="Passage P and my note"&&!chat.conflict&&serverDraft.text==="Passage P and my note"&&server.writes===writes+1,"5z-i: a note typed after the stale read was lost, offered a choice, or saved more than once: "+view());
        server.snapshot=null;
        window.dispatchEvent(new Event("focus"));await quiet(500);
        check(chat.state.draft==="Passage P and my note"&&!chat.conflict&&server.writes===writes+1&&turns().length===turnCount+1&&server.stored.length===storedCount+1,"5z-i: the later read changed the note or sent something: "+view());
        await reply();await tidy();
      }
      lines.push("reversed reads (5z-i): a read from before the cut arriving after the cut was read changed nothing (box stays on the passage, 0 saves, A not restaged); a note typed afterwards saved once at the next revision with no choice");
      // 5z-j. Several unconfirmed presses at once (iPhone 437c19cbb ChatKeptRequestList): every distinct press stays, oldest first, with no cap and no silent eviction. Each is listed with its own words, files and Home message and is posted
      // again or dismissed on its own, never by Send, Enter or a later press. A receipt for a different press settles only that press. An account change clears them all; a conversation change keeps them, and the transport refuses to post a
      // press into another conversation than the one it was first posted to. Nothing posts by itself and Dan's newer words, files and Home message are never touched.
      {
        server.receipts=true;server.echo=true;server.kept.clear();server.active=[];server.reads=null;
        await freshHeld();
        storedCount=server.stored.length;uploaded=server.uploads.length;turnCount=turns().length;
        const ids=()=>chat.kept.map(k=>k.id.toLowerCase());
        const flags=()=>chat.kept.map(k=>k.canRetry?"1":"0").join("");
        const shown=()=>JSON.stringify(chat.kept);
        const lost=[];
        await compose("Req one");owned.handoff.begin(message(80));await synced("Req one");
        lost.push(await lostSend("before","5z-j"));
        await compose("Req two");owned.handoff.begin(message(81));await attach("k2.txt");await synced("Req two");
        lost.push(await lostSend("before","5z-j"));
        dropFiles();await until(()=>fileNames().length===0,"5z-j: the files were not removed");
        await compose("Req three");owned.handoff.begin(message(82));await synced("Req three");
        lost.push(await lostSend("before","5z-j"));
        owned.handoff.clear();
        await compose("Req four");await attach("k4.txt");await synced("Req four");
        lost.push(await lostSend("before","5z-j"));
        const asked=lost.map(body=>body.submissionId.toLowerCase());
        await compose("Newer words");await attach("k5.txt");owned.handoff.begin(message(83));await synced("Newer words");await quiet(700);
        check(JSON.stringify(ids())===JSON.stringify(asked)&&new Set(asked).size===4&&chat.held===4&&chat.kept.map(k=>k.text).join("|")==="Req one|Req two|Req three|Req four","5z-j: the four presses were not all kept, distinct, oldest first with their own words: "+shown()+note());
        check(flags()==="1011"&&chat.kept[1].why==="Its files are no longer attached here."&&chat.kept[0].context==="Home message"&&chat.kept[1].context==="Home message"&&chat.kept[2].context==="Home message"&&chat.kept[3].context===null&&chat.kept[0].files.length===0&&chat.kept[1].files.join()==="k2.txt"&&chat.kept[3].files.join()==="k4.txt","5z-j: a press was listed without its own files or Home message, or its retry was offered wrongly: "+shown());
        check(turns().length===turnCount+4&&server.stored.length===storedCount&&server.uploads.length===uploaded+2&&chat.state.draft==="Newer words"&&fileNames().join()==="k4.txt,k5.txt"&&currentFollowUp()?.id==="item-83","5z-j: something posted by itself, or Dan's newer words, files or Home message changed while four presses were held: "+note());
        // Retry the oldest only: its own id, words and Home message, no draft revision (the box changed), no second upload; the other three and Dan's newer edit stay.
        chat.retryHeld(chat.kept[0].id);
        await until(()=>turns().length>turnCount+4,"5z-j: the explicit retry of the oldest press was not posted");await quiet(150);
        const first=turns().at(-1).body;
        check(turns().length===turnCount+5&&first.submissionId.toLowerCase()===asked[0]&&first.text==="Req one"&&first.homeBriefingRef?.id==="item-80"&&(first.attachmentIds??[]).length===0&&first.draftRevision===undefined&&server.stored.length===storedCount+1&&server.uploads.length===uploaded+2&&!server.stored.at(-1).consumed,"5z-j: the retry of the oldest press was not exactly that press (or posted twice): "+JSON.stringify(first)+note());
        ack("Req one");
        await until(()=>chat.held===3&&chat.kept.every(k=>!k.canRetry&&k.why==="A reply is still running."),"5z-j: the echo did not release only the oldest press, or the others stayed retryable under a running reply: "+shown()+note());
        check(JSON.stringify(ids())===JSON.stringify(asked.slice(1))&&chat.state.draft==="Newer words"&&fileNames().join()==="k4.txt,k5.txt"&&currentFollowUp()?.id==="item-83","5z-j: the retry's echo cleared Dan's newer words, files or Home message: "+shown()+note());
        const running=turns().length;
        chat.retryHeld(chat.kept[1].id);
        await says(busyNotice,"5z-j: a retry under a running reply was not explained");await quiet(250);
        check(turns().length===running&&chat.held===3,"5z-j: a retry under a running reply posted, or lost the press: "+note());
        await reply();
        await until(()=>flags()==="011","5z-j: the retry flags did not follow the finished reply: "+shown());
        // A receipt for a different press, out of order: a row of the right id on another channel proves nothing; the right row settles that press only (and the History is only read).
        server.reads="full";
        const wrong=phone("Req three",id=>({channel:"voice",submissionId:asked[2],submissionKind:"turn",sourceTurnId:id}));
        mark=requests.length;
        await looked("5z-j",true);
        check(chat.held===3&&onlyReads(mark)&&turns().length===running,"5z-j: a row of another channel settled a press, or something posted: "+shown()+note());
        server.history.splice(server.history.indexOf(wrong),1);
        phone("Req three",id=>({channel:"chat",submissionId:asked[2],submissionKind:"turn",sourceTurnId:id}));
        mark=requests.length;
        await looked("5z-j",true);
        await until(()=>chat.held===2&&(chat.error??"").startsWith(turnReceived),"5z-j: the receipt of the middle press did not settle it: "+shown()+note());
        check(JSON.stringify(ids())===JSON.stringify([asked[1],asked[3]])&&onlyReads(mark)&&turns().length===running&&server.stored.length===storedCount+1&&chat.state.draft==="Newer words"&&fileNames().join()==="k4.txt,k5.txt"&&currentFollowUp()?.id==="item-83","5z-j: the receipt of one press settled another, posted, or touched Dan's newer words, files or Home message: "+shown()+note());
        server.reads=null;
        // Dismiss the oldest left: nothing posts and nothing of Dan's changes; its files stay where they are.
        chat.dismissHeld(chat.kept[0].id);
        await says(dismissedNotice,"5z-j: the dismissal was not explained");
        check(JSON.stringify(ids())===JSON.stringify([asked[3]])&&chat.held===1&&turns().length===running&&server.stored.length===storedCount+1&&chat.state.draft==="Newer words"&&fileNames().join()==="k4.txt,k5.txt"&&currentFollowUp()?.id==="item-83","5z-j: the dismissal posted, kept the wrong press, or changed Dan's words, files or Home message: "+shown()+note());
        // The newest one is posted again with its own files (already uploaded) and no Home message; its echo clears only its own file.
        const fourth=await retry("5z-j");
        check(fourth.submissionId.toLowerCase()===asked[3]&&fourth.text==="Req four"&&JSON.stringify(fourth.attachmentIds)===JSON.stringify(lost[3].attachmentIds)&&fourth.homeBriefingRef===undefined&&turns().length===turnCount+6&&server.stored.length===storedCount+2&&server.uploads.length===uploaded+2,"5z-j: the retry of the newest press was not exactly that press: "+JSON.stringify(fourth)+note());
        ack("Req four");
        await until(()=>chat.held===0&&chat.kept.length===0,"5z-j: the echo did not release the last press");
        check(chat.state.draft==="Newer words"&&fileNames().join()==="k5.txt"&&currentFollowUp()?.id==="item-83","5z-j: the last echo cleared Dan's newer words, file or Home message: "+note());
        await reply();
        lines.push("four unconfirmed presses (5z-j): all four kept, distinct and oldest first with their words, files and Home message; 4 POSTs, 0 stored, 2 uploads, 0 auto replays after 700 ms; retry of the oldest posted once with its id and Home message (5 POSTs), the others not retryable under the running reply; a receipt of the right id on another channel settled nothing, the one on chat settled only the middle press (reads only); the oldest left was dismissed with 0 POSTs; the newest was retried once with its own file (6 POSTs, 2 stored, 2 uploads); Dan's newer words, file and Home message were never touched");
        await tidy();
        // An account change clears every held press; the same account back does not bring them back and posts nothing.
        await freshHeld();
        storedCount=server.stored.length;turnCount=turns().length;
        await compose("Acct one");await synced("Acct one");await lostSend("before","5z-j");
        await compose("Acct two");owned.handoff.begin(message(84));await synced("Acct two");await lostSend("before","5z-j");
        check(chat.held===2&&chat.kept.length===2,"5z-j: two lost presses were not both kept: "+shown());
        chatTransport.reset();setOwner("fixture-2");await quiet(400);
        check(chat.held===0&&chat.kept.length===0,"5z-j: a held press survived the account change: "+shown());
        setOwner("fixture");await quiet(400);
        check(chat.held===0&&chat.kept.length===0&&turns().length===turnCount+2&&server.stored.length===storedCount,"5z-j: a held press came back with the account, or posted: "+shown()+note());
        await clean();
        lines.push("account change (5z-j): two held presses were cleared with the owner and did not return with the same account; 2 POSTs in all, 0 stored");
        // A conversation change keeps them. Resume follows a reply in another conversation: a retry is not offered under that reply, and once it has finished the transport refuses to post the press into the other conversation.
        await freshHeld();
        storedCount=server.stored.length;turnCount=turns().length;uploaded=server.uploads.length;
        await compose("Move words");await attach("m1.txt");owned.handoff.begin(message(85));await synced("Move words");
        const moved=await lostSend("before","5z-j");
        await compose("Typed here");await attach("m2.txt");owned.handoff.begin(message(86));await synced("Typed here");
        live.resume=true;server.active=[{sessionId:"9",messageId:"901",own:false}];
        document.dispatchEvent(new Event("visibilitychange"));
        await until(()=>foreign!==undefined,"5z-j: resume() did not follow the reply in the other conversation");
        sseForeign("user",{id:"901",text:"Elsewhere",role:"dan",at:new Date().toISOString()});
        sseForeign("delta",{text:"Working"});
        await until(()=>chat.foreignTurn==="901","5z-j: the reply in the other conversation was not shown as followed");
        check(chat.kept.length===1&&chat.kept[0].id.toLowerCase()===moved.submissionId.toLowerCase()&&!chat.kept[0].canRetry&&chat.kept[0].why==="A reply is still running.","5z-j: the held press was lost or retryable while another conversation's reply ran: "+shown()+note());
        sseForeign("done",{id:String(nextId++),text:"Fine.",role:"jarvis",at:new Date().toISOString()});foreign.close();
        await until(()=>!chat.busy&&chat.kept.length===1&&chat.kept[0].canRetry,"5z-j: the held press was not offered again once the followed reply finished: "+shown()+note());
        chat.retryHeld(chat.kept[0].id);
        await until(()=>/was sent in another conversation/.test(chat.error??""),"5z-j: the retry into another conversation was not refused and explained: "+note());await quiet(250);
        check(turns().length===turnCount+1&&requests.filter(r=>r.method==="POST"&&r.path.startsWith("/conversation/sessions/9/")).length===0&&server.stored.length===storedCount&&server.uploads.length===uploaded+1&&chat.held===1&&chat.state.draft==="Typed here"&&fileNames().join()==="m1.txt,m2.txt"&&currentFollowUp()?.id==="item-86","5z-j: a press was posted into another conversation, lost, or Dan's newer words, files or Home message changed: "+note());
        chat.dismissHeld(chat.kept[0].id);
        await says(dismissedNotice,"5z-j: the dismissal in the other conversation was not explained");
        check(chat.held===0&&chat.kept.length===0&&turns().length===turnCount+1&&chat.state.draft==="Typed here"&&fileNames().join()==="m1.txt,m2.txt"&&currentFollowUp()?.id==="item-86","5z-j: the dismissal changed Dan's words, files or Home message: "+note());
        live.resume=false;server.active=[];foreign=undefined;
        lines.push("conversation change (5z-j): a press lost in conversation 5 stayed held after resume() followed a reply in conversation 9, was not retryable under that reply, and once it finished its retry was refused before any request (0 POSTs to conversation 9, 1 POST in all, no new upload); the owner dismissed it; Dan's newer words, files and Home message were untouched");
        await freshHeld();
      }

      // 5z-k. Send A once while a stopped passage P and later edits B stay unsent, on /turns and on /steer with lost answers. Local candidate ccdabd0e4 (on f158eb135) refuses the composite A+P at revision r+1 by identity once A committed at r
      // (409 draft_already_sent, reason superseded_composite, sentRevision r, sentMessageId = A only, no message of its own); the deployed c93df9222 has no such refusal. The fixture's stale replica is a direct call of the server's write
      // for A, the opposite order is another replica's write of the composite (or of unrelated work) that consumed the draft first. Every case counts the POSTs the app made, the messages the server stored and the draft saves.
      for(const steerKind of [false,true]){
        const label=steerKind?"Steer":"Send";
        const posts=()=>steerKind?steers():turns();
        let target;
        const lostA=async()=>{
          if(!steerKind)return lostSend("before","5z-k");
          const before=steers().length,count=server.stored.length;
          server.lose="before";chat.steerReply(target);
          await until(()=>steers().length>before,"5z-k: the Steer was not posted");
          await says(unconfirmedSteerNotice,"5z-k: no unconfirmed notice for the Steer");await quiet(250);
          server.lose=null;
          check(steers().length===before+1&&server.stored.length===count&&steers().at(-1).headers["x-jarvis-turn-id"]===target,"5z-k: not exactly one lost Steer POST for the chosen reply: "+note());
          return steers().at(-1).body;
        };
        const parked=async()=>{
          if(!steerKind)return heldSend(chat.state.draft);
          const before=steers().length;let release;server.gate=new Promise(resolve=>{release=resolve;});
          chat.steerReply(target);
          await until(()=>steers().length>before,"5z-k: the composite Steer was not posted");await quiet(50);
          return ()=>{server.gate=null;release();};
        };
        const prepare=async()=>{
          await freshHeld();
          server.cut=true;server.supersede=true;server.superseded=null;server.reads="full";server.receipts=true;server.echo=true;
          if(steerKind)target=await ownTurn("Steer root");
          await compose("Ask A");await synced("Ask A");
          return serverDraft.revision;
        };
        const counts=start=>(posts().length-start.posts)+" POSTs, "+(server.stored.length-start.stored)+" stored, "+(server.writes-start.writes)+" saves";
        const composite="Ask A\\n\\nPassage P";

        // Order 1: A (revision r) commits first from a stale replica while the composite (r+1) is on its way; the composite is then refused by identity.
        {
          const r=await prepare();
          const start={posts:posts().length,stored:server.stored.length,writes:server.writes,drafts:server.drafts,requests:requests.length};
          const bodyA=await lostA();
          check(bodyA.draftRevision===r&&bodyA.text==="Ask A"&&chat.held===1,"5z-k ("+label+"): A was not held at revision "+r+": "+JSON.stringify(bodyA)+view());
          await stopPassage("Passage P");
          window.dispatchEvent(new Event("focus"));
          await until(()=>chat.state.draft===composite,"5z-k ("+label+"): the stopped passage was not adopted into the unedited box: "+view());
          check(serverDraft.revision===r+1&&server.writes===start.writes&&chat.held===1,"5z-k ("+label+"): adopting the passage saved a draft or lost A: "+view());
          const open=await parked();
          const composed=posts().at(-1).body;
          check(composed.text===composite&&composed.draftRevision===r+1&&!same(composed.submissionId,bodyA.submissionId)&&posts().length===start.posts+2,"5z-k ("+label+"): the composite was not one POST of A+P at revision "+(r+1)+": "+JSON.stringify(composed)+view());
          const gate=server.gate;server.gate=null;
          await strictWrite(steerKind?"steer":"turn",bodyA,()=>new Response(null),steerKind?target:undefined);
          server.gate=gate;
          const atA=server.stored.at(-1);
          check(atA.cut&&same(atA.body.submissionId,bodyA.submissionId)&&serverDraft.text==="Passage P"&&serverDraft.revision===r+2&&server.sentRevision===r&&server.sentMessageId===atA.id&&server.superseded?.composite===r+1&&server.stored.length===start.stored+1,"5z-k ("+label+"): the simulated backend did not commit A against the composite: "+view());
          await compose("Later B");
          if(!steerKind)owned.handoff.begin(message(90));
          const readsBefore=server.drafts,sinceOpen=requests.length;
          open();
          await until(()=>chat.error===supersededNotice,"5z-k ("+label+"): the composite was not explained as superseded: "+view());await quiet(900);
          const choice=chat.conflict?.text??"";
          const shownP=chat.state.draft.split("Passage P").length-1+choice.split("Passage P").length-1;
          check(posts().length===start.posts+2&&server.stored.length===start.stored+1&&!server.stored.slice(start.stored).some(s=>String(s.body.text).includes("Passage P"))&&lostEarlier(start.writes)===0,"5z-k ("+label+"): the composite was stored or saved, or A was posted or saved again: "+view()+JSON.stringify(server.writeLog.slice(start.writes)));
          check(server.drafts>readsBefore&&shownP===1&&chat.state.draft.includes("Later B")&&(steerKind?chat.runningTurn?.id===target:currentFollowUp()?.id==="item-90")&&chat.held===0&&requests.slice(start.requests).filter(r2=>r2.method==="POST").every(r2=>r2.path==="/conversation/sessions"||r2.path.startsWith("/conversation/sessions/5/")),"5z-k ("+label+"): the draft was not read again, the passage was lost or shown twice, B, the Home message or the reply it goes to changed, or a POST left the conversation: "+view());
          mark=requests.length;
          await looked("5z-k",false);
          await until(()=>chat.held===0,"5z-k ("+label+"): A was not recognised by its own History row: "+view());
          check(onlyReads(mark)&&requests.slice(sinceOpen).every(r2=>r2.method!=="POST")&&posts().length===start.posts+2&&server.stored.length===start.stored+1&&chat.state.draft.includes("Later B"),"5z-k ("+label+"): recognising A posted, stored or changed B: "+view());
          // A stale replica later answers a draft read with the composite's own revision: older than what the app knows, so nothing is saved or posted and nothing changes.
          const now={writes:server.writes,posts:posts().length,draft:chat.state.draft,choice:chat.conflict?.text??null};
          server.snapshot={text:composite,revision:r+1,handoff:{id:crypto.randomUUID(),baseRevision:r,digest:await sha("Passage P")}};
          window.dispatchEvent(new Event("focus"));await quiet(700);
          check(server.writes===now.writes&&posts().length===now.posts&&chat.state.draft===now.draft&&(chat.conflict?.text??null)===now.choice,"5z-k ("+label+"): a stale replica's older read changed the box or saved or posted: "+view());
          server.snapshot=null;
          lines.push("superseded composite (5z-k, "+label+", A committed first): A at revision "+r+" lost, A+P at "+(r+1)+" posted once, A stored once from a stale replica (sentRevision "+r+", sentMessageId = A): the composite was refused by identity and never stored; "+counts(start)+" (composite POST + lost A POST; the stale write is the server's); the draft was read again, P once, B and the "+(steerKind?"reply":"Home message")+" kept; A recognised by its History row (reads only); a stale older read changed nothing");
          if(steerKind)await reply();
          server.supersede=false;server.superseded=null;
          await tidy();
        }

        // Order 2: another replica's write consumed the draft first (the composite, or unrelated work) and the refusal of A at revision r names a message that is not A: A is not marked sent and nothing is stored twice.
        for(const [what,words] of [["composite committed first","Ask A\\n\\nPassage P"],["unrelated work committed first","Unrelated work"]]){
          const r=await prepare();
          const start={posts:posts().length,stored:server.stored.length,writes:server.writes};
          const bodyA=await lostA();
          await stopPassage("Passage P");
          const otherId=other(words,r+1);
          check(server.sentRevision===r+1&&server.sentMessageId===otherId&&serverDraft.text===""&&serverDraft.revision===r+2&&chat.held===1&&chat.kept[0].canRetry,"5z-k ("+label+", "+what+"): the other replica's commit was not modelled, or A was not held and retryable: "+view());
          chat.retryHeld(chat.kept[0].id);
          await until(()=>posts().length>start.posts+1,"5z-k ("+label+", "+what+"): the explicit retry of A was not posted");
          await says(newerSentNotice,"5z-k ("+label+", "+what+"): the older refusal was not explained as a newer version already sent");await quiet(300);
          const retried=posts().at(-1).body;
          check(posts().length===start.posts+2&&same(retried.submissionId,bodyA.submissionId)&&retried.draftRevision===r&&chat.held===1&&chat.kept.length===1&&same(chat.kept[0].id,bodyA.submissionId)&&server.stored.length===start.stored+1&&server.stored.at(-1).kind==="other"&&server.sentMessageId===otherId,"5z-k ("+label+", "+what+"): A was marked sent or released, stored, or posted again after an older refusal: "+JSON.stringify(retried)+view());
          lines.push("older refusal (5z-k, "+label+", "+what+"): A at revision "+r+" retried explicitly once after revision "+(r+1)+" committed elsewhere (sentMessageId names that message, not A): refused as a newer version (1 POST, nothing stored), A stays held and retryable, never marked sent; "+counts(start));
          if(steerKind)await reply();
          server.supersede=false;server.superseded=null;
          await tidy();
        }
      }

      // 5z-m. The longer chain (contract bdb52126b, local server case e4ce2b75b, no wire change): the draft goes A at r, A+P at r+1, A+P+Q at r+2, A+P+Q+R at r+3. The app posts either stale composite once (stale @3 = A+P+Q at r+2, stale @4 = A+P+Q+R at r+3),
      // to the Home message or the reply it was meant for, while another replica (the phone) late accepts A+P at r+1, which leaves only Q+R at r+4. The backend refuses it by identity (sentRevision r+1, sentMessageId = the earlier message,
      // currentRevision r+4, no message of its own). Both span the same two revisions from what was sent to what remains (the single cut of 5z-k spans one), so across that span the app never reads the earlier message's words from sentMessageId and never
      // marks the composite sent: nothing is posted or saved again, the draft is read again (Q+R, later edits and the recipient stay; a stale replica's older copy of the composite, still offered after the refusal, is ignored) and the unproven
      // composite stays in the list apart, with no Send again, no lookup by id and Dismiss only. Longer chains are under backend correction, and production has Chat receipts only. The 409 and the stale replica are simulated by this server.
      for(const steerKind of [false,true])for(const count of [3,4]){
        const label=(steerKind?"Steer":"Send")+", stale @"+count;
        const posts=()=>steerKind?steers():turns();
        await freshHeld();
        server.cut=false;server.supersede=true;server.superseded=null;server.reads="full";server.receipts=true;server.echo=true;
        let target;
        if(steerKind)target=await ownTurn("Steer root");
        let composite="";
        const parts=["Ask A","Passage P","Passage Q","Passage R"],last=parts[count-1],whole=parts.join("\\n\\n");
        for(const part of parts.slice(0,count)){composite=composite?composite+"\\n\\n"+part:part;await compose(composite);await synced(composite);}
        const top=serverDraft.revision,r=top-(count-1);
        const start={posts:posts().length,stored:server.stored.length,drafts:server.drafts,requests:requests.length};
        if(!steerKind)owned.handoff.begin(message(91));
        let open;server.gate=new Promise(resolve=>{open=resolve;});
        if(steerKind)chat.steerReply(target);else chat.dispatch({type:"send",text:composite});
        await until(()=>posts().length>start.posts,"5z-m ("+label+"): the composite was not posted");await quiet(50);
        const posted=posts().at(-1).body;
        check(posts().length===start.posts+1&&posted.text===composite&&posted.draftRevision===top&&canon.test(posted.submissionId),"5z-m ("+label+"): the composite was not one POST at revision "+top+": "+JSON.stringify(posted)+view());
        const earlier=other("Ask A\\n\\nPassage P",r+1);
        serverDraft={text:"Passage Q\\n\\nPassage R",revision:r+4};server.passage=null;
        server.superseded={composite:r+2,last:top,sentRevision:r+1,messageId:earlier};
        check(server.sentRevision===r+1&&server.sentMessageId===earlier&&serverDraft.revision===r+4&&server.stored.length===start.stored+1,"5z-m ("+label+"): the phone's late write of A+P was not modelled: "+view());
        const writesBefore=server.writes,readsBefore=server.drafts;
        await compose("Later B");
        // A stale replica still offers A+P+Q+R at r+3 (older than the r+4 the refusal names) when the app reads the draft again; with Later B typed, applying it would open a choice that brings A and P back.
        server.snapshot={text:whole,revision:r+3};
        server.gate=null;open();
        await until(()=>chat.error===supersededGapNotice,"5z-m ("+label+"): the composite was not explained as partly sent: "+view());await quiet(900);
        const shown=word=>chat.state.draft.split(word).length-1+(chat.conflict?.text??"").split(word).length-1;
        check(posts().length===start.posts+1&&server.stored.length===start.stored+1&&!server.stored.slice(start.stored).some(s=>/Passage [QR]/.test(String(s.body.text)))&&server.writeLog.slice(writesBefore).every(([text])=>text==="Later B"),"5z-m ("+label+"): the composite was stored, saved or posted again: "+view()+JSON.stringify(server.writeLog.slice(writesBefore)));
        check(server.drafts>readsBefore&&shown("Ask A")===0&&shown("Passage P")===0&&shown("Passage Q")===1&&shown("Passage R")===1&&chat.state.draft.includes("Later B")&&(steerKind?chat.runningTurn?.id===target:currentFollowUp()?.id==="item-91")&&requests.slice(start.requests).filter(r2=>r2.method==="POST").every(r2=>r2.path==="/conversation/sessions"||r2.path.startsWith("/conversation/sessions/5/")),"5z-m ("+label+"): the draft was not read again, a stale older copy was applied, Q+R was lost or shown twice, later words, the Home message or the reply changed, or a POST left the conversation: "+view());
        // The replica catches up: the next read is the draft that remains, and nothing else changes.
        server.snapshot=null;window.dispatchEvent(new Event("focus"));await quiet(700);
        check(shown("Ask A")===0&&shown("Passage P")===0&&shown("Passage Q")===1&&shown("Passage R")===1&&chat.state.draft.includes("Later B")&&posts().length===start.posts+1&&server.stored.length===start.stored+1&&server.writeLog.slice(writesBefore).every(([text])=>text==="Later B"),"5z-m ("+label+"): the draft read that caught up changed the box, or posted or saved something else: "+view()+JSON.stringify(server.writeLog.slice(writesBefore)));
        check(chat.held===1&&chat.kept.length===1&&chat.kept[0].text.startsWith("Ask A")&&chat.kept[0].text.endsWith(last)&&chat.kept[0].kind===(steerKind?"steer":"turn")&&!chat.kept[0].canRetry&&chat.kept[0].why===supersededGapWhy&&chat.kept[0].files.length===0&&chat.kept[0].context===null,"5z-m ("+label+"): the unproven composite was not kept apart, or it can be sent again: "+JSON.stringify(chat.kept));
        mark=requests.length;chat.retryHeld(chat.kept[0].id);
        await looked("5z-m",false);
        check(posts().length===start.posts+1&&server.stored.length===start.stored+1&&onlyReads(mark)&&!requests.slice(start.requests).some(r2=>r2.path.startsWith("/conversation/submissions/")),"5z-m ("+label+"): the apart composite was posted again or looked for by its id: "+JSON.stringify(requests.slice(mark).map(r2=>r2.method+" "+r2.path)));
        chat.dismissHeld(chat.kept[0].id);
        await says(dismissedNotice,"5z-m ("+label+"): the dismissal was not explained");
        check(chat.held===0&&chat.state.draft.includes("Later B")&&posts().length===start.posts+1&&(steerKind?chat.runningTurn?.id===target:currentFollowUp()?.id==="item-91"),"5z-m ("+label+"): the dismissal changed Dan's words or recipient, or posted: "+view());
        lines.push("longer chain (5z-m, "+label+"): "+(count===3?"A+P+Q":"A+P+Q+R")+" posted once at revision "+top+" while the phone late accepted A+P at revision "+(r+1)+" (Q+R left at "+(r+4)+"; sent to current spans two revisions either way): refused by identity (sentRevision "+(r+1)+", sentMessageId = the earlier message, currentRevision "+(r+4)+", no message of its own); "+(posts().length-start.posts)+" POST, "+(server.stored.length-start.stored)+" stored (the phone's), "+(server.writes-writesBefore)+" save (Later B, refused); a stale replica's older copy of A+P+Q+R at "+(r+3)+" was ignored, then the draft was read again with Q+R once, Later B and the "+(steerKind?"reply":"Home message")+" kept; the composite stayed in the list apart (Send again off, not looked up by id, never marked sent) until dismissed");
        if(steerKind)await reply();
        server.supersede=false;server.superseded=null;
        await tidy();
      }

      // 5z-l. Send A, type a fresh B identical to A while A is in flight, then lose A's answer after the server stored A and consumed its draft (the next draft is empty). B stays unsent in the box with no second POST, and A keeps its press
      // and its conversation in the list. 5z-e covers the nearest cases (the same words typed again after the loss, with the late proof of A); f231635b3 covers a differing B (released) and the same words (accepted) in the draft hook.
      {
        await freshHeld();
        server.cut=false;server.supersede=false;server.superseded=null;server.reads=null;server.receipts=true;server.echo=true;
        await compose("Same words");owned.handoff.begin(message(95));await synced("Same words");
        storedCount=server.stored.length;turnCount=turns().length;const writesIn=server.writes,requestsIn=requests.length;
        const openA=await heldSend("Same words");
        const bodyA=turns().at(-1).body;
        await compose("Away words");await compose("Same words");
        server.lose="after";
        openA();
        await says(unconfirmedSendNotice,"5z-l: the lost answer of A was not explained");await quiet(900);
        server.lose=null;
        window.dispatchEvent(new Event("focus"));await quiet(700);
        check(turns().length===turnCount+1&&server.stored.length===storedCount+1&&server.stored.at(-1).consumed&&chat.held===1&&same(chat.kept[0].id,bodyA.submissionId)&&chat.kept[0].text==="Same words"&&chat.kept[0].context==="Home message"&&chat.kept[0].canRetry,"5z-l: A was posted twice, lost from the list, or its press changed: "+view()+JSON.stringify(chat.kept));
        check(chat.state.draft==="Same words"&&serverDraft.text==="Same words"&&serverDraft.revision>server.sentRevision&&currentFollowUp()?.id==="item-95"&&server.writeLog.slice(writesIn).every(([text])=>text==="Same words")&&requests.slice(requestsIn).filter(r=>r.method==="POST").every(r=>r.path==="/conversation/sessions"||r.path==="/conversation/sessions/5/turns"),"5z-l: the fresh B was cleared, replaced or sent, or something left the conversation: "+view()+JSON.stringify(server.writeLog.slice(writesIn)));
        lines.push("fresh identical B after a lost receipt (5z-l): A sent, B typed with the same words while A was in flight, A's answer lost after the server stored it and consumed the draft (empty): 1 POST, 1 stored, "+(server.writes-writesIn)+" draft saves (all of B's words, none a Send), B unsent in the box with its Home message, A kept in the list under its own press id (still retryable by Dan's choice), conversation 5 only");
        await freshHeld();
      }

      server.cut=false;server.hold=0;server.snapshot=null;server.passage=null;server.reads=null;server.receipts=false;server.echo=true;server.kept.clear();server.supersede=false;server.superseded=null;

      // 5l. A picker that answers after the account changed attaches nothing.
      const stale=chat.attachments.begin();
      setOwner("fixture-2");await quiet(400);
      chat.attachments.add([file("owner.txt")],stale);
      await quiet(150);
      check(fileNames().length===0&&chat.attachments.error===pickerChangedNotice,"5l: a late picker attached to another account: "+note());
      setOwner("fixture");await quiet(400);
      server.strict=false;
      lines.push("delayed picker after an account change: refused");
    }
    chatRoot.unmount();chatTransport.reset();forgetBriefing();window.setInterval=realSetInterval;window.setTimeout=realSetTimeout;

    // ---- Voice: the real voice transport and hook ----
    const context=new AudioContext(),osc=context.createOscillator(),output=context.createMediaStreamDestination();
    osc.connect(output);osc.start();await context.resume();
    let track;
    navigator.mediaDevices.getUserMedia=async()=>{const stream=output.stream.clone();track=stream.getAudioTracks()[0];return stream;};
    const sockets=[];
    class Socket extends EventTarget{
      constructor(headers){super();this.headers=headers;this.readyState=1;this.bufferedAmount=0;this.frames=[];}
      send(value){this.frames.push(JSON.parse(value));}
      close(){this.readyState=3;this.dispatchEvent(new Event("close"));}
      receive(type,extra={}){this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type,...extra})}));}
      closedBy(code){const event=new Event("close");event.code=code;this.dispatchEvent(event);}
      audio(){return this.frames.filter(f=>f.type==="jarvis.voice.input_audio.append");}
    }
    const captureOrigin=()=>({lease:"sample",surface:"widget",clientId:"sample"});
    const origins={captureOrigin,liveGrant:()=>undefined,resolveOrigin:async c=>({sessionId:"sample-session",surface:c.surface,clientId:c.clientId})};
    let emit,errors=[],ended=0,state={};
    const voiceTransport=createVoiceTransport({origin:"https://jarvis.invalid",owner:async()=>({token:"fixture"}),origins,emit:e=>emit?.(e),
      connect:(url,protocols,headers)=>{const s=new Socket(headers);sockets.push(s);return s;},diagnostics:false});
    window.jarvisWindow={
      prepareMicrophone:async()=>({}),onMediaStop:()=>()=>{},onPanelBrowser:()=>()=>{},
      onVoiceEvent:fn=>{emit=fn;return()=>{emit=null;};},
      startVoice:ref=>voiceTransport.start(captureOrigin(),ref),stopVoice:async()=>voiceTransport.stop(),voiceFrame:voiceTransport.send,
    };
    let voice;
    function VoiceTest(){voice=useDesktopVoice("fixture",{patch:p=>Object.assign(state,p),status:()=>{},error:e=>{if(e)errors.push(e);},ended:()=>ended++});return null;}
    const voiceRoot=createRoot(document.createElement("div"));
    voiceRoot.render(React.createElement(VoiceTest));await wait(()=>voice,"voice ready");
    const ref={id:"item-9",revision:"r1"};
    const capable={homeBriefingVersion:1,sessionId:"voice"};
    const callAbout=async()=>{
      errors=[];ended=0;
      await voice.start(ref);
      const socket=sockets.at(-1);
      check(socket.headers["x-jarvis-home-briefing"]==="1","the call did not opt in");
      socket.receive("jarvis.session.ready",capable);
      await wait(()=>socket.audio().some(f=>f.homeBriefingRef),"the first audio names the message");
      return socket;
    };
    const finishedCleanly=async(socket,count,sentence,connections)=>{
      await wait(()=>errors.length>0,"a visible failure");
      await quiet(300);
      check(errors.length===1&&errors[0]===sentence,"not exactly one failure: "+JSON.stringify(errors));
      check(!state.voice&&ended===1,"the call did not end once");
      check(track.readyState==="ended","the microphone stayed open");
      check(sockets.length===connections,"the call reconnected");
      check(socket.audio().length===count,"audio was sent after the call ended");
    };
    for(const status of ["stale","unavailable"]){
      // After bound: the status, then the relay's 1008 close.
      let socket=await callAbout();
      socket.receive("jarvis.voice.home_briefing",{status:"bound"});
      await quiet(100);check(errors.length===0&&state.voice,"bound ended or failed the call");
      socket.receive("jarvis.voice.home_briefing",{status});
      const count=socket.audio().length;
      socket.closedBy(1008);
      let connections=sockets.length;
      await finishedCleanly(socket,count,briefingVoiceRefusals[status],connections);
      // Before bound: the status arrives first.
      socket=await callAbout();
      socket.receive("jarvis.voice.home_briefing",{status});
      socket.closedBy(1008);
      await finishedCleanly(socket,socket.audio().length,briefingVoiceRefusals[status],sockets.length);
    }
    // A bare 1008 with no status is one failure too.
    let bare=await callAbout();bare.closedBy(1008);
    await finishedCleanly(bare,bare.audio().length,briefingVoiceRefusals.unavailable,sockets.length);
    // The next call, about nothing, carries no Home message and opts in to nothing.
    errors=[];await voice.start();
    const ordinaryCall=sockets.at(-1);
    check(!("x-jarvis-home-briefing" in ordinaryCall.headers),"the next call was opted in");
    ordinaryCall.receive("jarvis.session.ready",{});
    await wait(()=>ordinaryCall.audio().length>0,"audio on the ordinary call");
    check(ordinaryCall.frames.every(f=>!("homeBriefingRef" in f)),"the Home message carried into the next call");
    voice.stop();voiceRoot.unmount();await quiet(300);voiceTransport.reset();

    // ---- The page: a call about a Home message that goes stale or unavailable lets go of that message's follow-up ----
    // The same real transport and the real Chat hook. The call named item-9. Whether the status comes before or after "bound", and whether the Chat follow-up is that message or another one, decides what stays.
    // The press reads the Voice model first and starts nothing without a choice; this section runs Realtime.
    const realtimeProfile=${JSON.stringify(require("./chat-harness.cjs").realtimeVoiceProfile)};
    const pageApi={...window.jarvisWindow,resumeChat:async()=>false,findChat:async()=>undefined,stopChat:async()=>undefined,workspace:async operation=>operation==="draft"?{text:"",revision:1}:operation==="history"?{messages:[],nextCursor:null}:operation==="voiceSettings"?realtimeProfile:undefined};
    window.jarvisWindow=new Proxy(pageApi,{get:(target,key)=>target[key]??(String(key).startsWith("on")?()=>()=>{}:undefined)});
    let page;
    function PageTest(){page=usePreviewChat([],"fixture");return null;}
    const pageRoot=createRoot(document.body.appendChild(document.createElement("section")));
    pageRoot.render(React.createElement(PageTest));await wait(()=>page,"page ready");await quiet(400);
    const callFromHome=async()=>{
      const before=sockets.length;
      page.dispatch({type:"voice",active:true,homeBriefingRef:ref});
      try{await wait(()=>sockets.length>before,"the call from Home connects");}
      catch(e){throw Error(e.message+" "+JSON.stringify({error:page.error,voice:page.state.voice,status:page.state.status,sockets:sockets.length,before}));}
      const socket=sockets.at(-1);
      socket.receive("jarvis.session.ready",capable);
      await wait(()=>socket.audio().some(f=>f.homeBriefingRef),"the first audio names the message");
      return socket;
    };
    for(const [status,afterBound,selected,letGo] of [["stale",true,9,true],["unavailable",false,9,true],["stale",true,3,false],["unavailable",false,3,false]]){
      const what=status+(afterBound?" after bound":" before bound")+" with the follow-up on item-"+selected;
      forgetBriefing();
      const owned=briefingFor("fixture",async()=>({state:"empty",generatedAt:null,items:[]}));
      owned.handoff.begin(message(selected));
      check(currentFollowUp()?.id==="item-"+selected,what+": the follow-up was not selected");
      const socket=await callFromHome();
      if(afterBound){socket.receive("jarvis.voice.home_briefing",{status:"bound"});await quiet(150);check(currentFollowUp()?.id==="item-"+selected&&page.state.voice,what+": bound changed the follow-up or ended the call");}
      socket.receive("jarvis.voice.home_briefing",{status});
      socket.closedBy(1008);
      await wait(()=>!page.state.voice,what+": the call did not end");
      await quiet(150);
      check((currentFollowUp()===null)===letGo,what+": the follow-up was "+(letGo?"kept":"let go")+" wrongly: "+JSON.stringify(currentFollowUp()));
      // The next call, from the microphone, names nothing.
      const before=sockets.length;
      page.dispatch({type:"voice",active:true});
      await wait(()=>sockets.length>before,what+": the next call did not connect");
      const next=sockets.at(-1);
      check(!("x-jarvis-home-briefing" in next.headers),what+": the next call opted in");
      next.receive("jarvis.session.ready",{});
      await wait(()=>next.audio().length>0,what+": no audio on the next call");
      check(next.frames.every(f=>!("homeBriefingRef" in f)),what+": the Home message carried into the next call");
      page.dispatch({type:"voice",active:false});
      await wait(()=>next.frames.some(f=>f.type==="jarvis.session.end"),what+": the next call was not told to end");
      next.closedBy(1000);
      await wait(()=>!page.state.voice,what+": the next call did not end");
      await quiet(200);
    }
    pageRoot.unmount();forgetBriefing();
    voiceTransport.reset();osc.stop();await context.close();
    lines.push("a call about a Home message that went stale or unavailable, before and after bound: that message's Chat follow-up is let go once and no later turn or call carries it, a follow-up on another message stays, the next call names nothing");
    lines.push("voice stale and unavailable, before and after bound, then 1008: exactly one failure, microphone released, no reconnect, no replay, next call ordinary");
    return lines.join("\\n");
  })()`);
  console.log(result);
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
