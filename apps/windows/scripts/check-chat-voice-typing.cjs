// Offline: a message typed during an active Voice call goes to the call itself, never to Chat. Real Electron window, real preload,
// real IPC, real main-process voice transport over a synthetic socket, real renderer voice hook and composer, synthetic relay
// (a fake backend that offers the capability, persists the typed words, answers by voice and sends the receipt). No account,
// network, microphone or model. Proves, in Manual and Interactive, from Send and from Enter, while Voice is listening, speaking
// and muted: exactly one jarvis.voice.input_text frame on the call's own socket, zero Chat sends or steers, no unmute and no
// audio frame, one history row, the spoken answer and caption through Voice, and the draft cleared only by the receipt. A busy
// answer (speaking) keeps the draft, interrupts nothing and sends nothing else. A refused message while connecting,
// reconnecting or before the capability sends nothing and keeps the draft; a rejection keeps it; an unconfirmed message is
// never resent by itself and, resent by Dan on the same connection, keeps its id so the server can answer it once; a double
// submit sends once; attachments are refused, not dropped; an account change ends the call and forgets the message. Muted-first:
// Dan mutes while the call connects, selects an email and types first; the first typed frame binds the call, the microphone
// waits (and nothing is captured or queued), the selected email follows as one update, the first real audio carries only the
// timing, and an unanswered first message is never replayed. Interruption: with interruptResponse true an accepted Send stops
// the buffered old playback (even after server idle) and keeps the new answer; false or absent never flushes. A superseded,
// rejected, unknown or interrupted turn leaves no Thinking or Sending state behind. Journey: speech, mute, typed constraint,
// explicit unmute (microphone.active before the first audio), spoken follow-up on the same socket, zero Chat sends, one history
// row. Unanswered: when the server reports an accepted typed message abandoned (jarvis.voice.reply.unavailable, reason timeout or
// ambiguous) the stored user message shows "Message saved. No reply received." as a status, once, on that message only, in both
// modes, even when History holds the row later and even when an unrelated assistant row sits beside it (the server's event is
// final, so no adjacent reply hides it); it shows on its thread row and, while that is the newest exchange, in the compact summary; an unknown or
// client id, a rejected or answered turn, a bad reason, a duplicate and an event after the call ended or from an old call add
// nothing; the notice survives mode switches, history refresh and the end of the call, a new Voice call (same owner) or an account
// change clears it, and the next send, the draft and the mute still work. With Voice off, Send is a normal Chat turn.
// Build first (vite build) and run with Electron: npx electron scripts/check-chat-voice-typing.cjs
const {run}=require("./chat-harness.cjs");

run({name:"voice-typing",voiceTransport:true,windowsContext:true,receiptWait:900,timeout:480000},async h=>{
  const {p,expect,press,until,sleep,calls,rows,make}=h;
  await h.openChat();
  await h.stubMicrophone();
  // Records every playback node: its length in samples, whether it was started and whether it was stopped before it ended.
  await h.wc.executeJavaScript(`(()=>{window.__spy=[];const make=AudioContext.prototype.createBufferSource;AudioContext.prototype.createBufferSource=function(){
    const node=make.call(this),rec={len:0,started:false,stopped:false};window.__spy.push(rec);const start=node.start.bind(node),stop=node.stop.bind(node);
    node.start=(...a)=>{rec.len=node.buffer?node.buffer.length:0;rec.started=true;return start(...a);};node.stop=(...a)=>{rec.stopped=true;return stop(...a);};return node;};return true;})()`);

  const frames=socket=>socket.sent.filter(f=>f.type==="jarvis.voice.input_text");
  const allFrames=()=>h.sockets.flatMap(frames);
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const textReady={type:"jarvis.voice.input_text.ready",maxChars:4000};
  const known=new Set();
  // The fake backend: persists the typed words once per id, speaks the answer, then (unless it is lost) sends the receipt.
  function backend(socket,frame,reply,{receipt="accepted",reason}={}){
    if(receipt==="accepted"&&!known.has(frame.clientMessageId)){
      known.add(frame.clientMessageId);
      rows.push(make("dan",frame.text,{channel:"voice"}),make("jarvis",reply,{channel:"voice"}));
      socket.receive({type:"jarvis.voice.response.started",responseId:"r-"+frame.clientMessageId});
      socket.receive({type:"jarvis.voice.output_transcript.delta",responseId:"r-"+frame.clientMessageId,delta:reply});
    }
    // The receipt may follow the first events of the reply.
    if(receipt==="accepted")socket.receive({type:"jarvis.voice.input_text.receipt",clientMessageId:frame.clientMessageId,status:"accepted",messageId:"chat-"+frame.clientMessageId.slice(-6)});
    else if(receipt)socket.receive({type:"jarvis.voice.input_text.receipt",clientMessageId:frame.clientMessageId,status:"rejected",reason});
  }
  const field=()=>p("field");
  const typeAndFocus=async text=>{await until(()=>p("type",text),"type");await sleep(250);};
  async function submit(how){
    if(how==="Send")await press("Send to Jarvis in Voice");
    else{await p("focusField");await h.key("Enter");}
  }
  const said=fragment=>p("text",fragment);
  // Every "saved, no reply" notice on screen, with the message row or compact summary that holds it.
  const notices=()=>h.wc.executeJavaScript(`[...document.querySelectorAll(".jv-unanswered")].map(e=>({id:e.dataset.unanswered,
    owner:e.closest("[data-message]")?.dataset.message??(e.closest(".jv-ic-compact")?"compact":null),
    where:e.closest("[data-message]")?"turn":e.closest(".jv-ic-compact")?"compact":"none",
    text:e.textContent.trim(),role:e.getAttribute("role"),
    hidden:!!e.closest("[aria-hidden=true]")||getComputedStyle(e).display==="none"||e.getClientRects().length===0}))`);
  // The message ids on screen: the thread rows, the same in both modes.
  const shownIds=async()=>new Set((await p("turns")).map(t=>t.id));
  const noticeText="Message saved. No reply received.";
  const reply=(socket,frame,messageId)=>socket.receive({type:"jarvis.voice.input_text.receipt",clientMessageId:frame.clientMessageId,status:"accepted",messageId});
  const unavailable=(messageId,reason="timeout",extra={})=>({type:"jarvis.voice.reply.unavailable",messageId,reason,...extra});
  // The ids the fake server really reported as saved and never answered: only these may carry a notice.
  const reported=new Map();

  /** Opens a call. `capable` true: ready and the typed-text capability; false: ready only (typing not offered yet); null: neither. */
  async function startCall(label,capable=true){
    const before=h.sockets.length;
    await h.wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");
    await until(async()=>h.sockets.length===before+1,label+": the call opens its socket");
    const socket=h.socket();
    if(capable!==null)socket.receive({type:"jarvis.session.ready",sessionId:"s"+h.sockets.length});
    if(capable)socket.receive(textReady);
    return socket;
  }
  async function endCall(socket){
    await press("End voice and return to typing").catch(()=>{});
    socket.receive({type:"jarvis.session.ended"});
    await expect("the call ended",()=>p("voice"),v=>!v);
  }

  for(const mode of ["manual","interactive"]){
    await press(mode==="manual"?"Manual":"Interactive",".jv-mode-switch");
    await until(()=>h.wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"),mode+" composer");
    const sends0=calls.send,steers0=calls.steer;
    const noChat=label=>expect(label+": zero independent Chat sends or steers",async()=>({send:calls.send-sends0,steer:calls.steer-steers0}),s=>s.send===0&&s.steer===0,400);

    // Connecting: the call exists but is not ready. Nothing is sent, nothing falls back to Chat, the words stay.
    const socket=await startCall(mode,null);
    await expect(mode+" / connecting: the composer says it is Voice and is usable",()=>h.wc.executeJavaScript("document.querySelector('.jv-dock textarea')?.placeholder"),v=>v==="Message Jarvis in Voice");
    const waiting="Typed while Voice was still connecting in "+mode;
    await typeAndFocus(waiting);
    const wireBefore=allFrames().length;
    await p("focusField");await h.key("Enter");
    await expect(mode+" / connecting: Enter is refused with a reason, sends nothing and keeps the draft",async()=>({frames:allFrames().length-wireBefore,field:(await field())?.value,said:await said("connecting")}),
      s=>s.frames===0&&s.field===waiting&&s.said>=1);
    await noChat(mode+" / connecting");

    socket.receive({type:"jarvis.session.ready",sessionId:"s-"+mode});
    socket.receive(textReady);
    await expect(mode+" / ready: the Voice send is offered and usable, with the affordance in the field",async()=>({
      send:await p("has","Send to Jarvis in Voice"),placeholder:await h.wc.executeJavaScript("document.querySelector('.jv-dock textarea')?.placeholder"),steer:await p("has","Steer this reply")}),
      s=>s.send&&s.placeholder==="Message Jarvis in Voice"&&!s.steer);
    await until(()=>p("type",""),"clear");

    const mic=await p("mic"),prepare=calls.prepare,start=calls.start;
    for(const phase of ["listening","speaking","muted"]){
      if(phase==="speaking"){
        socket.receive({type:"jarvis.voice.response.started",responseId:"talk"});
        socket.receive({type:"jarvis.voice.output_transcript.delta",responseId:"talk",delta:"Jarvis is talking."});
      }else if(phase==="muted")await press("Mute microphone");
      else socket.receive({type:"jarvis.voice.activity",state:"listening"});
      for(const how of ["Send","Enter"]){
        const label=mode+" / "+phase+" / "+how;
        const text="Move my 3 pm to 4 pm ("+label+")",reply="Done, "+label+".";
        await expect(label+": the composer is usable",field,f=>f&&!f.disabled&&!f.readOnly);
        if(phase==="speaking"){
          // Jarvis is mid-answer: the server says busy. The typed words stay, nothing is stopped and nothing else is sent.
          const mark=socket.sent.length,sends=calls.send;
          socket.receive({type:"jarvis.voice.response.started",responseId:"talk"});
          await typeAndFocus(text);
          await submit(how);
          await until(async()=>frames(socket).at(-1)?.text===text,label+": busy frame");
          backend(socket,frames(socket).at(-1),"",{receipt:"rejected",reason:"busy"});
          await expect(label+": busy keeps the draft, says so, interrupts nothing and falls back to nothing",async()=>({field:(await field())?.value,said:await said("still answering or working"),
            other:socket.sent.slice(mark).filter(f=>f.type!=="jarvis.voice.input_text"&&f.type!=="jarvis.voice.input_audio.append").map(f=>f.type),chat:calls.send-sends}),
            s=>s.field===text&&s.said>=1&&s.other.length===0&&s.chat===0);
          socket.receive({type:"jarvis.voice.response.completed",responseId:"talk"});
          await sleep(200);
        }
        const before=allFrames().length,mark=socket.sent.length;
        await typeAndFocus(text);
        await submit(how);
        await expect(label+": exactly one frame reaches the call's own socket, with a UUID and the typed words",async()=>({n:allFrames().length-before,frame:frames(socket).at(-1)}),
          s=>s.n===1&&s.frame?.text===text&&uuid.test(s.frame.clientMessageId)&&Object.keys(s.frame).sort().join()==="clientMessageId,text,type");
        const frame=frames(socket).at(-1);
        await expect(label+": the words stay in the field until the receipt",async()=>(await field())?.value,v=>v===text,300);
        backend(socket,frame,reply);
        await expect(label+": the draft clears on the receipt",async()=>(await field())?.value,v=>v==="");
        await expect(label+": one history row, and the spoken answer shows through Voice",async()=>({user:(await p("turns")).filter(t=>t.user&&t.text.includes(text)).length,said:await said(reply)}),
          s=>s.user===1&&s.said>=1,8000);
        await expect(label+": no unmute and no audio after the typed frame, and no Chat",async()=>{
          const after=socket.sent.slice(mark);
          return {audio:after.filter(f=>f.type==="jarvis.voice.input_audio.append"||f.type==="jarvis.microphone.active").length,text:after.filter(f=>f.type==="jarvis.voice.input_text").length};
        },s=>s.text===1&&(phase!=="muted"||s.audio===0));
        await noChat(label);
        await expect(label+": Voice untouched (same call, no second microphone or session)",async()=>({mic:await p("mic"),prepare:calls.prepare,start:calls.start,voice:await p("voice"),sockets:h.sockets.length}),
          s=>s.mic===mic&&s.prepare===prepare&&s.start===start&&s.voice&&s.sockets>=1);
      }
    }
    await expect(mode+" / muted stays muted: no frame ever opened the microphone after the mute",async()=>{
      const states=socket.sent.filter(f=>f.type==="jarvis.microphone.muted"||f.type==="jarvis.microphone.active").map(f=>f.type);
      return states.at(-1);
    },s=>s==="jarvis.microphone.muted");

    // A rejection keeps the words and says why; sending again is a new message.
    const rejected="Rejected once in "+mode;
    await typeAndFocus(rejected);await submit("Send");
    await until(async()=>frames(socket).at(-1)?.text===rejected,"rejected frame");
    backend(socket,frames(socket).at(-1),"",{receipt:"rejected",reason:"invalid"});
    await expect(mode+" / rejection: the draft is kept and the reason is shown",async()=>({field:(await field())?.value,said:await said("Jarvis could not use that message")}),s=>s.field===rejected&&s.said>=1);
    await submit("Send");
    await until(async()=>frames(socket).filter(f=>f.text===rejected).length===2,"second try");
    const [one,two]=frames(socket).filter(f=>f.text===rejected);
    backend(socket,two,"Taken the second time.");
    await expect(mode+" / rejection: a deliberate second send is a new message and clears the draft",async()=>({field:(await field())?.value,sameId:one.clientMessageId===two.clientMessageId}),s=>s.field===""&&!s.sameId);

    // Uncertain receipt: never resent by itself; a deliberate resend keeps the id and the server answers it once.
    const lost="The receipt for this one is lost in "+mode;
    await typeAndFocus(lost);await submit("Send");
    await until(async()=>frames(socket).at(-1)?.text===lost,"lost frame");
    const first=frames(socket).at(-1);
    known.add(first.clientMessageId);
    await expect(mode+" / unconfirmed: the draft stays, the owner is told to check, and nothing is resent by itself",async()=>({field:(await field())?.value,told:await said("did not confirm"),frames:frames(socket).filter(f=>f.text===lost).length}),
      s=>s.field===lost&&s.told>=1&&s.frames===1,6000);
    await sleep(1200);
    await expect(mode+" / unconfirmed: still one frame after waiting",async()=>frames(socket).filter(f=>f.text===lost).length,n=>n===1,300);
    await submit("Send");
    await until(async()=>frames(socket).filter(f=>f.text===lost).length===2,"deliberate resend");
    const again=frames(socket).filter(f=>f.text===lost).at(-1);
    rows.push(make("dan",lost,{channel:"voice"}),make("jarvis","Answered anyway.",{channel:"voice"}));
    backend(socket,again,"Answered anyway.");
    await expect(mode+" / unconfirmed: the resend keeps the id, the draft clears and history shows one row",async()=>({same:again.clientMessageId===first.clientMessageId,field:(await field())?.value,
      user:(await p("turns")).filter(t=>t.user&&t.text.includes(lost)).length}),s=>s.same&&s.field===""&&s.user<=1,8000);

    // A receipt that arrives after the unconfirmed notice settles the message without any resend.
    const slow="The receipt for this one is late in "+mode;
    await typeAndFocus(slow);await submit("Send");
    await until(async()=>frames(socket).at(-1)?.text===slow,"slow frame");
    const late=frames(socket).at(-1);
    await expect(mode+" / late receipt: unconfirmed first",async()=>await said("did not confirm"),n=>n>=1,6000);
    backend(socket,late,"Late but answered.");
    await expect(mode+" / late receipt: the draft clears and nothing was resent",async()=>({field:(await field())?.value,frames:frames(socket).filter(f=>f.text===slow).length}),s=>s.field===""&&s.frames===1,6000);

    // A double submit is one message.
    const twice="Submitted twice quickly in "+mode;
    await typeAndFocus(twice);
    await h.wc.executeJavaScript("(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.ariaLabel==='Send to Jarvis in Voice');b.click();b.click();return true;})()");
    await sleep(500);
    await expect(mode+" / duplicate: a double submit sends one frame",async()=>frames(socket).filter(f=>f.text===twice).length,n=>n===1);
    backend(socket,frames(socket).find(f=>f.text===twice),"Once.");
    await expect(mode+" / duplicate: cleared by the one receipt",async()=>(await field())?.value,v=>v==="");

    // Attachments are refused, never dropped.
    await h.wc.executeJavaScript("(()=>{const i=document.querySelector('input[type=file]');const d=new DataTransfer();d.items.add(new File(['x'],'notes.txt',{type:'text/plain'}));i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));return true;})()");
    await until(()=>p("has","Remove notes.txt"),"attachment chip");
    const withFile="Message with a file in "+mode,framesBefore=allFrames().length;
    await typeAndFocus(withFile);await submit("Send");
    await expect(mode+" / attachment: refused with a reason, nothing sent, draft and file kept",async()=>({frames:allFrames().length-framesBefore,field:(await field())?.value,chip:await p("has","Remove notes.txt"),said:await said("Attachments cannot go into a call")}),
      s=>s.frames===0&&s.field===withFile&&s.chip&&s.said>=1);
    await press("Remove notes.txt");await until(()=>p("type",""),"clear");

    // Reconnect: nothing is sent while reconnecting; the draft stays; after the new session is ready the message rides the new socket.
    const dropped="Typed while the call reconnects in "+mode;
    const sockets0=h.sockets.length;
    socket.close();
    await expect(mode+" / reconnect: the call shows it is reconnecting",async()=>await h.wc.executeJavaScript("!!document.body.innerText.match(/reconnect/i)"),v=>v,6000);
    await typeAndFocus(dropped);await p("focusField");await h.key("Enter");
    await expect(mode+" / reconnect: refused while reconnecting, nothing sent, draft kept",async()=>({frames:allFrames().filter(f=>f.text===dropped).length,field:(await field())?.value,said:await said("reconnecting")}),
      s=>s.frames===0&&s.field===dropped&&s.said>=1);
    await until(async()=>h.sockets.length===sockets0+1,"new socket after the reconnect timer");
    const next=h.socket();
    next.receive({type:"jarvis.session.ready",sessionId:"s2-"+mode});
    next.receive(textReady);
    await sleep(300);
    await submit("Send");
    await until(async()=>frames(next).some(f=>f.text===dropped),"message on the new socket");
    backend(next,frames(next).find(f=>f.text===dropped),"Back on the new session.");
    await expect(mode+" / reconnect: sent once, on the new session's socket only",async()=>({old:frames(socket).filter(f=>f.text===dropped).length,fresh:frames(next).filter(f=>f.text===dropped).length,field:(await field())?.value}),
      s=>s.old===0&&s.fresh===1&&s.field==="");
    await noChat(mode+" / reconnect");
    await endCall(next);

    // A server that has not offered typed text yet (ready, but no capability): no silent fallback to Chat.
    const old=await startCall(mode+" old server",false);
    await expect(mode+" / waiting: Voice is on and the Voice send is offered",async()=>({voice:await p("voice"),send:await p("has","Send to Jarvis in Voice")}),s=>s.voice);
    const unsupported="Typed before the server offered text input in "+mode;
    await typeAndFocus(unsupported);await p("focusField");await h.key("Enter");
    await expect(mode+" / waiting: nothing sent, no Chat fallback, draft kept, reason shown",async()=>({frames:frames(old).length,field:(await field())?.value,said:await said("not ready for a typed message")}),
      s=>s.frames===0&&s.field===unsupported&&s.said>=1);
    await noChat(mode+" / waiting");
    old.receive(textReady);
    await sleep(300);
    await submit("Send");
    await until(async()=>frames(old).at(-1)?.text===unsupported,mode+" / waiting: the capability arrives and the same words go");
    backend(old,frames(old).at(-1),"Now it is offered.");
    await expect(mode+" / waiting: sent once the capability arrived, draft cleared",async()=>({frames:frames(old).length,field:(await field())?.value}),s=>s.frames===1&&s.field==="");
    await endCall(old);

    // Muted-first: Dan mutes while the call connects, has an email selected and types first. The first typed frame binds the
    // call (origin only), the microphone waits and captures nothing, the email follows as one update, and the first real audio
    // carries only the timing.
    const mail={accountId:"a1",threadId:"t1",messageId:"m2",revision:"r3"};
    await h.wc.executeJavaScript("window.jarvisWindow.mailSelect("+JSON.stringify(mail)+")");
    const mf=await startCall(mode+" muted-first",null);
    await press("Mute microphone");
    mf.receive({type:"jarvis.session.ready",sessionId:"mf-"+mode,windowsVoiceContextUpdates:true,timingVersion:1});
    mf.receive(textReady);
    await sleep(500);
    await expect(mode+" / muted-first: muted from the start, so no audio before the first typed message",async()=>mf.sent.filter(f=>f.type==="jarvis.voice.input_audio.append").length,n=>n===0,300);
    const firstTyped="Typed first, muted, with an email selected in "+mode;
    const revoked0=h.revoked.length;
    await typeAndFocus(firstTyped);await submit("Send");
    await until(async()=>frames(mf).at(-1)?.text===firstTyped,mode+" / muted-first: the typed frame");
    const bind=frames(mf).at(-1);
    await expect(mode+" / muted-first: the first typed frame binds the origin and the selected email, with no timing and no grant",async()=>Object.keys(bind).sort().join()+" "+bind.windowsOrigin?.tabId+" "+bind.mailSelection?.messageId,s=>s==="clientMessageId,mailSelection,text,type,windowsOrigin tab-1 m2");
    await expect(mode+" / muted-first: the microphone shows it is waiting and cannot be unmuted",async()=>({waiting:await p("has","Microphone waiting for Jarvis to take your message"),unmute:await p("has","Unmute microphone"),
      audio:mf.sent.filter(f=>f.type==="jarvis.voice.input_audio.append"||f.type==="jarvis.microphone.active").length}),s=>s.waiting&&!s.unmute&&s.audio===0);
    backend(mf,bind,"Taken on the first typed message.");
    await expect(mode+" / muted-first: accepted, the draft clears, the microphone can be opened again, and history shows the row once",async()=>({field:(await field())?.value,unmute:await p("has","Unmute microphone"),
      user:(await p("turns")).filter(t=>t.user&&t.text.includes(firstTyped)).length}),s=>s.field===""&&s.unmute&&s.user===1,8000);
    await expect(mode+" / muted-first: the grant follows as one update with no email repeated",async()=>mf.sent.filter(f=>f.type==="jarvis.voice.windows.context"),
      u=>u.length===1&&u[0].windowsTabGrant==="grant-1"&&!("mailSelection" in u[0]),4000);
    await press("Unmute microphone");
    await expect(mode+" / muted-first: microphone.active precedes the first real audio; it adds only the timing, later audio is plain",async()=>{
      const types=mf.sent.map(f=>f.type),audio=mf.sent.filter(f=>f.type==="jarvis.voice.input_audio.append");
      return {order:types.lastIndexOf("jarvis.microphone.active")>types.lastIndexOf("jarvis.microphone.muted")&&types.lastIndexOf("jarvis.microphone.active")<types.indexOf("jarvis.voice.input_audio.append"),audio};
    },s=>s.order&&s.audio.length>=2&&s.audio[0].timingVersion===1&&Object.keys(s.audio[0]).sort().join()==="audio,timingVersion,type"&&s.audio.slice(1).every(f=>Object.keys(f).sort().join()==="audio,type"),8000);
    // Dan clears the selected email after the call took it: the call hears about it at once, before the next turn reaches PI.
    await h.wc.executeJavaScript("window.jarvisWindow.mailSelect(null)");
    await expect(mode+" / muted-first: deselecting the email revokes it with one more context update",async()=>mf.sent.filter(f=>f.type==="jarvis.voice.windows.context").slice(1),
      u=>u.length===1&&u[0].mailSelection===null,4000);
    await noChat(mode+" / muted-first");
    await endCall(mf);
    await expect(mode+" / muted-first: ending the call revoked its grant",async()=>h.revoked.slice(revoked0),r=>r.some(([tab,grant])=>tab==="tab-1"&&grant==="grant-1"),3000);
    await h.wc.executeJavaScript("window.jarvisWindow.mailSelect(null)");

    // Muted-first with no answer: the outcome is unknown, so the connection is replaced and nothing is replayed.
    const mf2=await startCall(mode+" muted-first, no answer",null);
    await press("Mute microphone");
    mf2.receive({type:"jarvis.session.ready",sessionId:"mf2-"+mode});
    mf2.receive(textReady);
    await sleep(500);
    const unknown="Typed first and never confirmed in "+mode,revoked1=h.revoked.length,sockets1=h.sockets.length;
    await typeAndFocus(unknown);await submit("Send");
    await until(async()=>frames(mf2).at(-1)?.text===unknown,mode+" / unknown: the typed frame");
    const unknownFrame=frames(mf2).at(-1);
    await expect(mode+" / unknown: the owner is told, the draft stays, the grant it carried is revoked and the connection is replaced",async()=>({told:await said("did not confirm"),field:(await field())?.value,
      revoked:h.revoked.length-revoked1,closed:mf2.readyState===3,frame:unknownFrame.windowsTabGrant}),s=>s.told>=1&&s.field===unknown&&s.revoked>=1&&s.closed&&s.frame==="grant-1",6000);
    await until(async()=>h.sockets.length===sockets1+1,mode+" / unknown: a fresh connection");
    const fresh=h.socket();
    fresh.receive({type:"jarvis.session.ready",sessionId:"mf3-"+mode});
    fresh.receive(textReady);
    await sleep(300);
    await submit("Send");
    await expect(mode+" / unknown: the first Send after the drop sends nothing and says the message may already be there",async()=>({frames:frames(fresh).length,field:(await field())?.value,said:await said("may already have that message")}),
      s=>s.frames===0&&s.field===unknown&&s.said>=1);
    await expect(mode+" / unknown: waiting for Dan's choice is not a spinner",()=>p("spin"),s=>s.length===0);
    await submit("Send");
    await until(async()=>frames(fresh).at(-1)?.text===unknown,mode+" / unknown: the deliberate second Send");
    const replacement=frames(fresh).at(-1);
    await expect(mode+" / unknown: the text goes again only as a new message, never under the old id",async()=>({fresh:replacement.clientMessageId!==unknownFrame.clientMessageId,n:frames(fresh).length}),s=>s.fresh&&s.n===1);
    backend(fresh,replacement,"Taken on the new connection.");
    await expect(mode+" / unknown: accepted, the draft clears",async()=>(await field())?.value,v=>v==="");
    await expect(mode+" / unknown: the replaced and the unknown attempt leave no spinner",()=>p("spin"),s=>s.length===0);
    await noChat(mode+" / unknown");
    await endCall(fresh);

    // Correction during speech. The server offers interruption (ready.interruptResponse). Dan speaks, mutes, types while Jarvis
    // is still talking, and sends: keystrokes and a rejected send stop nothing; the accepted send drops the old audio even though
    // the server finished that answer long ago and the speakers are still draining it; the new answer, which began before the
    // receipt, is heard; old events that arrive late are ignored; a late conflict changes nothing; one history row per turn;
    // the microphone stays muted until Dan opens it, and microphone.active goes out before any audio.
    const old1="old-"+mode,new2="new-"+mode,new3="more-"+mode;
    const pcm=bytes=>Buffer.alloc(bytes,0x10).toString("base64");
    const OLD=240000,NEW=480000,MORE=7200;
    const alive=len=>h.wc.executeJavaScript("window.__spy.filter(r=>r.len==="+len+"&&r.started&&!r.stopped).length");
    const total=len=>h.wc.executeJavaScript("window.__spy.filter(r=>r.len==="+len+").length");
    await h.wc.executeJavaScript("window.__spy.length=0");
    const ic=await startCall(mode+" interrupt",null);
    ic.receive({type:"jarvis.session.ready",sessionId:"ic-"+mode});
    ic.receive({...textReady,interruptResponse:true});
    await expect(mode+" / interrupt: microphone.active is sent before any audio",async()=>{
      const types=ic.sent.map(f=>f.type),first=types.indexOf("jarvis.voice.input_audio.append");
      return {active:types.indexOf("jarvis.microphone.active"),first};
    },s=>s.active>=0&&s.first>s.active,6000);
    ic.receive({type:"jarvis.voice.response.started",responseId:old1});
    ic.receive({type:"jarvis.voice.output_transcript.delta",responseId:old1,delta:"The long answer."});
    ic.receive({type:"jarvis.voice.audio.delta",responseId:old1,delta:pcm(OLD*2)});
    ic.receive({type:"jarvis.voice.response.completed",responseId:old1});
    await expect(mode+" / interrupt: the finished answer is still draining from the local queue",()=>alive(OLD),n=>n===1,4000);
    await press("Mute microphone");
    const iMark=ic.sent.length,chat0=calls.send;
    const correction="Actually make that 5 pm ("+mode+")";
    await typeAndFocus(correction);
    await sleep(400);
    await expect(mode+" / interrupt: keystrokes alone stop nothing and send nothing",async()=>({alive:await alive(OLD),frames:frames(ic).length}),s=>s.alive===1&&s.frames===0);
    await submit("Send");
    await until(async()=>frames(ic).at(-1)?.text===correction,mode+" / interrupt: the correction frame");
    backend(ic,frames(ic).at(-1),"",{receipt:"rejected",reason:"busy"});
    await expect(mode+" / interrupt: a rejected send (the microphone was busy) keeps the draft and stops nothing",async()=>({field:(await field())?.value,alive:await alive(OLD),said:await said("still answering or working")}),
      s=>s.field===correction&&s.alive===1&&s.said>=1);
    await expect(mode+" / interrupt: a rejected turn leaves no spinner behind",()=>p("spin"),s=>s.length===0);
    // Jarvis is working on the interrupted speech when the second Send goes out (the muted band hides the word, so no control here).
    ic.receive({type:"jarvis.voice.activity",state:"thinking"});
    await submit("Send");
    await until(async()=>frames(ic).filter(f=>f.text===correction).length===2,mode+" / interrupt: the second Send");
    const sent=frames(ic).at(-1);
    // The new answer arrives before the receipt; so do late events of the old one.
    known.add(sent.clientMessageId);
    rows.push(make("dan",correction,{channel:"voice"}),make("jarvis","Moved to 5 pm.",{channel:"voice"}));
    ic.receive({type:"jarvis.voice.response.started",responseId:new2});
    ic.receive({type:"jarvis.voice.output_transcript.delta",responseId:new2,delta:"Moved to 5 pm."});
    ic.receive({type:"jarvis.voice.audio.delta",responseId:new2,delta:pcm(NEW*2)});
    await expect(mode+" / interrupt: nothing is stopped before the server accepts",()=>alive(OLD),n=>n===1,300);
    ic.receive({type:"jarvis.voice.input_text.receipt",clientMessageId:sent.clientMessageId,status:"accepted",messageId:"chat-"+sent.clientMessageId.slice(-6)});
    await expect(mode+" / interrupt: accepted: the old audio stops although the server had finished it, and the new audio plays",async()=>({old:await alive(OLD),fresh:await alive(NEW),field:(await field())?.value}),
      s=>s.old===0&&s.fresh===1&&s.field==="",4000);
    await expect(mode+" / interrupt: the accepted Send ends the interrupted turn's spinner",()=>p("spin"),s=>s.length===0,4000);
    ic.receive({type:"jarvis.voice.audio.delta",responseId:old1,delta:pcm(OLD*2)});
    ic.receive({type:"jarvis.voice.response.cancelled",responseId:old1});
    ic.receive({type:"jarvis.voice.input_text.receipt",clientMessageId:sent.clientMessageId,status:"rejected",reason:"conflict"});
    await sleep(500);
    await expect(mode+" / interrupt: late old events and a late conflict change nothing",async()=>({old:await total(OLD),oldAlive:await alive(OLD),fresh:await alive(NEW),field:(await field())?.value,conflict:await said("could not use that message")}),
      s=>s.old===1&&s.oldAlive===0&&s.fresh===1&&s.field===""&&s.conflict===0);
    await expect(mode+" / interrupt: one history row for the turn, no Chat send, microphone still muted and silent",async()=>({user:(await p("turns")).filter(t=>t.user&&t.text.includes(correction)).length,chat:calls.send-chat0,
      other:ic.sent.slice(iMark).filter(f=>f.type==="jarvis.microphone.active"||f.type==="jarvis.voice.input_audio.append").length}),s=>s.user===1&&s.chat===0&&s.other===0,8000);
    await press("Unmute microphone");
    await expect(mode+" / interrupt: an explicit unmute sends microphone.active before the first audio",async()=>{
      const after=ic.sent.slice(iMark).map(f=>f.type);
      return {active:after.indexOf("jarvis.microphone.active"),audio:after.indexOf("jarvis.voice.input_audio.append")};
    },s=>s.active>=0&&s.audio>s.active,6000);
    // The follow-up supersedes the previous reply: only that reply's audio goes, nothing plays twice.
    const nodesBefore=await total(NEW);
    ic.receive({type:"jarvis.voice.response.started",responseId:new3});
    ic.receive({type:"jarvis.voice.audio.delta",responseId:new3,delta:pcm(MORE*2)});
    ic.receive({type:"jarvis.voice.response.cancelled",responseId:new2});
    await expect(mode+" / interrupt: a follow-up supersedes the earlier reply without replaying it",async()=>({prev:await alive(NEW),next:await alive(MORE),replays:(await total(NEW))-nodesBefore}),s=>s.prev===0&&s.next===1&&s.replays===0,4000);
    await expect(mode+" / interrupt: neither the interrupted nor the superseded turn leaves a spinner",()=>p("spin"),s=>s.length===0);
    await noChat(mode+" / interrupt");
    await endCall(ic);

    // Cancellation names one reply, and only that reply's audio goes (relay 45fe97fd9 sends it for a finished reply whose audio is still
    // queued, for the newest reply, and late for an earlier one). Never a flush of the whole queue; a repeated, empty or unknown id
    // changes nothing; the reply's playback ends once; a call that starts over forgets every earlier id.
    const ids=(socket,type="jarvis.voice.playback.completed")=>socket.sent.filter(f=>f.type===type);
    const LA=240000,LB=480000,LC=360000;
    const reply1=(socket,id,len,{done=true}={})=>{
      socket.receive({type:"jarvis.voice.response.started",responseId:id});
      socket.receive({type:"jarvis.voice.audio.delta",responseId:id,delta:pcm(len*2)});
      if(done)socket.receive({type:"jarvis.voice.response.completed",responseId:id});
    };
    const cancelCall=async label=>{
      await h.wc.executeJavaScript("window.__spy.length=0");
      const socket=await startCall(mode+" "+label,null);
      socket.receive({type:"jarvis.session.ready",sessionId:label+"-"+mode});
      socket.receive({...textReady,interruptResponse:true});
      return socket;
    };

    // 1. A cancel for the earlier reply A arrives after B has already started: only A stops, B is still heard, nothing is flushed.
    const c1=await cancelCall("cancel A");
    c1.receive({type:"jarvis.voice.response.cancelled",responseId:"nothing-yet"});
    c1.receive({type:"jarvis.voice.response.cancelled",responseId:""});
    c1.receive({type:"jarvis.voice.response.cancelled"});
    await sleep(200);
    await expect(mode+" / cancel by id: a first cancel before any reply, an empty one and one without an id change nothing",async()=>({nodes:await h.wc.executeJavaScript("window.__spy.length"),done:ids(c1).length}),s=>s.nodes===0&&s.done===0,2000);
    reply1(c1,"A-"+mode,LA);
    reply1(c1,"B-"+mode,LB,{done:false});
    await expect(mode+" / cancel by id: A is queued behind nothing and B has started",async()=>({a:await alive(LA),b:await alive(LB)}),s=>s.a===1&&s.b===1,4000);
    c1.receive({type:"jarvis.voice.response.cancelled",responseId:"A-"+mode});
    await expect(mode+" / cancel by id: the delayed cancel of A stops only A; B is still queued and audible",async()=>({a:await alive(LA),b:await alive(LB)}),s=>s.a===0&&s.b===1,4000);
    const bNodes=await total(LB);
    for(const id of ["A-"+mode,"A-"+mode,"never-"+mode])c1.receive({type:"jarvis.voice.response.cancelled",responseId:id});
    c1.receive({type:"jarvis.voice.audio.delta",responseId:"A-"+mode,delta:pcm(LA*2)});
    c1.receive({type:"jarvis.voice.response.completed",responseId:"A-"+mode});
    await sleep(400);
    await expect(mode+" / cancel by id: a repeated, an unknown and a late event for A change nothing; A's playback ends once; B is not touched",async()=>({a:await alive(LA),aTotal:await total(LA),b:await alive(LB),
      bExtra:(await total(LB))-bNodes,done:ids(c1).map(f=>f.responseId+":"+f.audible)}),
      s=>s.a===0&&s.aTotal===1&&s.b===1&&s.bExtra===0&&s.done.join()==="A-"+mode+":false",3000);
    c1.receive({type:"jarvis.voice.response.completed",responseId:"B-"+mode});
    c1.receive({type:"jarvis.voice.response.cancelled",responseId:"B-"+mode});
    await expect(mode+" / cancel by id: the newest reply's own cancel then stops it, once",async()=>({b:await alive(LB),done:ids(c1).map(f=>f.responseId).sort().join()}),
      s=>s.b===0&&s.done==="A-"+mode+",B-"+mode,4000);
    await endCall(c1);

    // 2. The newest reply B is cancelled while an unrelated earlier reply X is still queued: X keeps playing and nothing else is acknowledged for it.
    const c2=await cancelCall("cancel newest");
    reply1(c2,"X-"+mode,LA);
    reply1(c2,"Y-"+mode,LB,{done:false});
    await expect(mode+" / cancel newest: both replies are queued",async()=>({x:await alive(LA),y:await alive(LB)}),s=>s.x===1&&s.y===1,4000);
    c2.receive({type:"jarvis.voice.response.cancelled",responseId:"Y-"+mode});
    c2.receive({type:"jarvis.voice.response.cancelled",responseId:"Y-"+mode});
    await expect(mode+" / cancel newest: only the newest reply stops (no global flush), once; the unrelated reply still plays",async()=>({x:await alive(LA),y:await alive(LB),
      done:ids(c2).map(f=>f.responseId+":"+f.audible)}),s=>s.x===1&&s.y===0&&s.done.join()==="Y-"+mode+":false",4000);
    c2.receive({type:"jarvis.voice.audio.delta",responseId:"Y-"+mode,delta:pcm(LB*2)});
    await sleep(300);
    await expect(mode+" / cancel newest: late audio of the cancelled reply is not played",async()=>({y:await total(LB),x:await alive(LA)}),s=>s.y===1&&s.x===1,2000);
    await endCall(c2);

    // 3. Speech or typed text after the provider finished the reply while its audio is still queued: the relay cancels the reply that owns the
    // audio and the newest one (two ids when the newest made no sound); both end, one acknowledgement each, nothing replays.
    const c3=await cancelCall("cancel tail");
    reply1(c3,"T1-"+mode,LC);
    c3.receive({type:"jarvis.voice.response.started",responseId:"T2-"+mode});
    c3.receive({type:"jarvis.voice.response.completed",responseId:"T2-"+mode});
    await expect(mode+" / cancel tail: the finished reply is still draining",()=>alive(LC),n=>n===1,4000);
    c3.receive({type:"jarvis.voice.response.cancelled",responseId:"T1-"+mode});
    c3.receive({type:"jarvis.voice.response.cancelled",responseId:"T2-"+mode});
    await expect(mode+" / cancel tail: the queued audio stops and each reply is acknowledged once, as not audible",async()=>({t:await alive(LC),done:ids(c3).map(f=>f.responseId+":"+f.audible).sort().join()}),
      s=>s.t===0&&s.done==="T1-"+mode+":false,T2-"+mode+":false",4000);
    // Then the next reply is heard.
    reply1(c3,"T3-"+mode,LB,{done:false});
    await expect(mode+" / cancel tail: the reply after the interruption plays",()=>alive(LB),n=>n===1,4000);
    await endCall(c3);

    // 4. The call starts over: every earlier reply is dropped with the old session, and an old id cancels nothing in the new one.
    const c4=await cancelCall("cancel reset");
    reply1(c4,"R1-"+mode,LA);
    await expect(mode+" / cancel reset: the reply is playing",()=>alive(LA),n=>n===1,4000);
    const sockets4=h.sockets.length;
    c4.close();
    await expect(mode+" / cancel reset: the old session's audio is dropped",()=>alive(LA),n=>n===0,6000);
    await until(async()=>h.sockets.length===sockets4+1,mode+" / cancel reset: the new socket");
    const n4=h.socket();
    n4.receive({type:"jarvis.session.ready",sessionId:"r2-"+mode});
    n4.receive({...textReady,interruptResponse:true});
    n4.receive({type:"jarvis.voice.audio.delta",responseId:"R1-"+mode,delta:pcm(LA*2)});
    n4.receive({type:"jarvis.voice.response.cancelled",responseId:"R1-"+mode});
    reply1(n4,"R2-"+mode,LB,{done:false});
    n4.receive({type:"jarvis.voice.response.cancelled",responseId:"R1-"+mode});
    await sleep(300);
    await expect(mode+" / cancel reset: late audio of the old session is silent, its cancel changes nothing, and the new reply plays",async()=>({old:await alive(LA),oldTotal:await total(LA),fresh:await alive(LB),
      done:ids(n4).length}),s=>s.old===0&&s.oldTotal===1&&s.fresh===1&&s.done===0,3000);
    await endCall(n4);
    await noChat(mode+" / cancel by id");

    // 5. Replies that came after the cancelled one never make its audio uncancellable: 40 later text-only replies (more than the old 32-id window),
    // then the newest with audio. A late cancel of A stops A only (one acknowledgement, not audible), B keeps playing, and a repeated, a stale
    // (a long-finished text-only reply) and a late-audio event change nothing. Then B's own cancel stops B.
    const textOnly=(socket,prefix,count)=>{for(let n=1;n<=count;n+=1){socket.receive({type:"jarvis.voice.response.started",responseId:prefix+n});socket.receive({type:"jarvis.voice.response.completed",responseId:prefix+n});}};
    const c5=await cancelCall("cancel after many");
    reply1(c5,"MA-"+mode,LA);
    textOnly(c5,"mt-"+mode+"-",40);
    reply1(c5,"MB-"+mode,LB,{done:false});
    await expect(mode+" / cancel after 40 later replies: A is still queued, B is playing, nothing was acknowledged",async()=>({a:await alive(LA),b:await alive(LB),done:ids(c5).length}),s=>s.a===1&&s.b===1&&s.done===0,4000);
    c5.receive({type:"jarvis.voice.response.cancelled",responseId:"MA-"+mode});
    await expect(mode+" / cancel after 40 later replies: the late cancel of A stops A, acknowledged once as not audible; B is still audible",async()=>({a:await alive(LA),b:await alive(LB),
      done:ids(c5).map(f=>f.responseId+":"+f.audible)}),s=>s.a===0&&s.b===1&&s.done.join()==="MA-"+mode+":false",4000);
    const b5=await total(LB);
    for(const id of ["MA-"+mode,"MA-"+mode,"mt-"+mode+"-1","mt-"+mode+"-40","never-"+mode])c5.receive({type:"jarvis.voice.response.cancelled",responseId:id});
    c5.receive({type:"jarvis.voice.audio.delta",responseId:"MA-"+mode,delta:pcm(LA*2)});
    c5.receive({type:"jarvis.voice.response.completed",responseId:"MA-"+mode});
    await sleep(400);
    await expect(mode+" / cancel after 40 later replies: repeated, stale, unknown and late events change nothing; B keeps playing",async()=>({a:await alive(LA),aTotal:await total(LA),b:await alive(LB),bExtra:(await total(LB))-b5,
      done:ids(c5).map(f=>f.responseId+":"+f.audible)}),s=>s.a===0&&s.aTotal===1&&s.b===1&&s.bExtra===0&&s.done.join()==="MA-"+mode+":false",3000);
    c5.receive({type:"jarvis.voice.response.cancelled",responseId:"MB-"+mode});
    await expect(mode+" / cancel after 40 later replies: B's own cancel stops it, once",async()=>({b:await alive(LB),done:ids(c5).map(f=>f.responseId).sort().join()}),s=>s.b===0&&s.done==="MA-"+mode+",MB-"+mode,4000);
    await endCall(c5);

    // 6. The same through a typed Send that interrupts: A (long finished, 40 replies behind) is silenced, the reply that began before the receipt is heard.
    const c6=await cancelCall("typed after many");
    reply1(c6,"TA-"+mode,LA);
    textOnly(c6,"tt-"+mode+"-",40);
    await expect(mode+" / typed after 40 later replies: A is still draining",()=>alive(LA),n=>n===1,4000);
    await press("Mute microphone");
    const fix="Make that 6 pm ("+mode+")";
    await typeAndFocus(fix);
    await submit("Send");
    await until(async()=>frames(c6).at(-1)?.text===fix,mode+" / typed after many: the frame");
    const sent6=frames(c6).at(-1);
    known.add(sent6.clientMessageId);
    rows.push(make("dan",fix,{channel:"voice"}),make("jarvis","Moved to 6 pm.",{channel:"voice"}));
    c6.receive({type:"jarvis.voice.response.started",responseId:"TB-"+mode});
    c6.receive({type:"jarvis.voice.audio.delta",responseId:"TB-"+mode,delta:pcm(LB*2)});
    await expect(mode+" / typed after 40 later replies: nothing stops before the server accepts",()=>alive(LA),n=>n===1,300);
    c6.receive({type:"jarvis.voice.input_text.receipt",clientMessageId:sent6.clientMessageId,status:"accepted",messageId:"chat-"+sent6.clientMessageId.slice(-6)});
    await expect(mode+" / typed after 40 later replies: accepted: A stops, the reply that began before the receipt is heard, nothing is acknowledged for the overtaken text-only replies",async()=>({a:await alive(LA),b:await alive(LB),
      field:(await field())?.value,done:ids(c6).length}),s=>s.a===0&&s.b===1&&s.field===""&&s.done===0,4000);
    c6.receive({type:"jarvis.voice.response.cancelled",responseId:"TA-"+mode});
    await sleep(300);
    await expect(mode+" / typed after 40 later replies: a late cancel of A changes nothing",async()=>({b:await alive(LB),done:ids(c6).length}),s=>s.b===1&&s.done===0,2000);
    await endCall(c6);
    await noChat(mode+" / cancel after many");

    // 7. A is queued behind a newer text-only reply B (relay 2abe947a3 names only A): A stops; B is neither cancelled nor heard, and its single
    // acknowledgement says it was not audible although A's sound was playing while it finished.
    const c7=await cancelCall("cancel behind text");
    reply1(c7,"QA-"+mode,LC);
    c7.receive({type:"jarvis.voice.response.started",responseId:"QB-"+mode});
    c7.receive({type:"jarvis.voice.response.completed",responseId:"QB-"+mode});
    await expect(mode+" / cancel behind text: A is draining and B waits for it",async()=>({a:await alive(LC),done:ids(c7).length}),s=>s.a===1&&s.done===0,4000);
    c7.receive({type:"jarvis.voice.response.cancelled",responseId:"QA-"+mode});
    c7.receive({type:"jarvis.voice.response.cancelled",responseId:"QA-"+mode});
    await expect(mode+" / cancel behind text: A stops; each reply is acknowledged once and neither was audible",async()=>({a:await alive(LC),done:ids(c7).map(f=>f.responseId+":"+f.audible).sort().join()}),
      s=>s.a===0&&s.done==="QA-"+mode+":false,QB-"+mode+":false",4000);
    reply1(c7,"QC-"+mode,LB,{done:false});
    await expect(mode+" / cancel behind text: the next reply is heard",()=>alive(LB),n=>n===1,4000);
    await endCall(c7);
    await noChat(mode+" / cancel behind text");

    // Interruption not offered: an accepted-looking Send does not touch what is playing, and a busy answer keeps the draft.
    await h.wc.executeJavaScript("window.__spy.length=0");
    const nc=await startCall(mode+" no interrupt",null);
    nc.receive({type:"jarvis.session.ready",sessionId:"nc-"+mode});
    nc.receive({...textReady,interruptResponse:false});
    nc.receive({type:"jarvis.voice.response.started",responseId:"nc-old"});
    nc.receive({type:"jarvis.voice.audio.delta",responseId:"nc-old",delta:pcm(OLD*2)});
    await expect(mode+" / no interrupt: the answer is playing",()=>alive(OLD),n=>n===1,4000);
    const noInt="Typed while Jarvis cannot be interrupted in "+mode;
    await typeAndFocus(noInt);await submit("Send");
    await until(async()=>frames(nc).at(-1)?.text===noInt,mode+" / no interrupt: the frame");
    backend(nc,frames(nc).at(-1),"",{receipt:"rejected",reason:"busy"});
    await expect(mode+" / no interrupt: busy keeps the draft and the answer keeps playing",async()=>({field:(await field())?.value,alive:await alive(OLD)}),s=>s.field===noInt&&s.alive===1);
    await expect(mode+" / no interrupt: a rejected turn leaves no spinner behind",()=>p("spin"),s=>s.length===0);
    // Accepted without interruption: the server's answer to a Send never flushes the speakers, whether it said false or nothing.
    const accepted="Typed and accepted without interruption in "+mode;
    await until(()=>p("type",accepted),"type");await sleep(250);await submit("Send");
    await until(async()=>frames(nc).at(-1)?.text===accepted,mode+" / no interrupt: the accepted frame");
    backend(nc,frames(nc).at(-1),"Noted.");
    await expect(mode+" / interruptResponse false: an accepted Send keeps the old audio playing, clears the draft and leaves one history row",async()=>({alive:await alive(OLD),field:(await field())?.value,
      rows:(await p("turns")).filter(t=>t.user&&t.text.includes(accepted)).length}),s=>s.alive===1&&s.field===""&&s.rows===1,6000);
    await endCall(nc);

    await h.wc.executeJavaScript("window.__spy.length=0");
    const na=await startCall(mode+" interrupt absent",null);
    na.receive({type:"jarvis.session.ready",sessionId:"na-"+mode});
    na.receive(textReady);
    na.receive({type:"jarvis.voice.response.started",responseId:"na-old"});
    na.receive({type:"jarvis.voice.audio.delta",responseId:"na-old",delta:pcm(OLD*2)});
    await expect(mode+" / interruptResponse absent: the answer is playing",()=>alive(OLD),n=>n===1,4000);
    const absent="Typed and accepted, interruption not mentioned, in "+mode;
    await typeAndFocus(absent);await submit("Send");
    await until(async()=>frames(na).at(-1)?.text===absent,mode+" / interruptResponse absent: the frame");
    backend(na,frames(na).at(-1),"Noted again.");
    await expect(mode+" / interruptResponse absent: an accepted Send keeps the old audio playing, clears the draft and leaves one history row",async()=>({alive:await alive(OLD),field:(await field())?.value,
      rows:(await p("turns")).filter(t=>t.user&&t.text.includes(absent)).length}),s=>s.alive===1&&s.field===""&&s.rows===1,6000);
    await endCall(na);

    // The natural journey on one socket: Dan speaks, mutes, types a constraint nobody has heard, sends it, opens the microphone
    // himself and refers to the typed words aloud. One call, zero Chat sends, one history row for the typed turn, no replay of
    // the earlier answer, and microphone.active goes out before the spoken follow-up's first audio.
    const jSockets=h.sockets.length;
    await h.wc.executeJavaScript("window.__spy.length=0");
    const jr=await startCall(mode+" journey",null);
    jr.receive({type:"jarvis.session.ready",sessionId:"jr-"+mode});
    jr.receive({...textReady,interruptResponse:true});
    await expect(mode+" / journey: the microphone is open and sending audio",()=>jr.sent.some(f=>f.type==="jarvis.voice.input_audio.append"),v=>v===true,6000);
    jr.receive({type:"jarvis.voice.input_transcript.completed",itemId:"j1",eventId:"je1",transcript:"Plan my Friday trip to Aarhus."});
    jr.receive({type:"jarvis.voice.response.started",responseId:"jr-plan"});
    jr.receive({type:"jarvis.voice.output_transcript.delta",responseId:"jr-plan",delta:"Plan: train at 8, meeting at 10, back at 6."});
    jr.receive({type:"jarvis.voice.audio.delta",responseId:"jr-plan",delta:pcm(OLD*2)});
    jr.receive({type:"jarvis.voice.response.completed",responseId:"jr-plan"});
    await press("Mute microphone");
    const jMark=jr.sent.length,jChat=calls.send;
    const constraint="Add the constraint: no trains before 9 ("+mode+")";
    await typeAndFocus(constraint);
    await submit("Send");
    await until(async()=>frames(jr).at(-1)?.text===constraint,mode+" / journey: the typed constraint");
    const typed=frames(jr).at(-1);
    known.add(typed.clientMessageId);
    rows.push(make("dan",constraint,{channel:"voice"}),make("jarvis","Noted: train after 9.",{channel:"voice"}));
    jr.receive({type:"jarvis.voice.response.started",responseId:"jr-fix"});
    jr.receive({type:"jarvis.voice.output_transcript.delta",responseId:"jr-fix",delta:"Noted: train after 9."});
    jr.receive({type:"jarvis.voice.input_text.receipt",clientMessageId:typed.clientMessageId,status:"accepted",messageId:"chat-"+typed.clientMessageId.slice(-6)});
    await expect(mode+" / journey: accepted while muted, the draft clears and nothing is captured or unmuted",async()=>({field:(await field())?.value,
      other:jr.sent.slice(jMark).filter(f=>f.type==="jarvis.microphone.active"||f.type==="jarvis.voice.input_audio.append").length}),s=>s.field===""&&s.other===0,6000);
    await press("Unmute microphone");
    jr.receive({type:"jarvis.voice.input_transcript.completed",itemId:"j2",eventId:"je2",transcript:"Is the constraint I just typed reflected in the plan?"});
    await expect(mode+" / journey: an explicit unmute sends microphone.active before any new audio",async()=>{
      const after=jr.sent.slice(jMark).map(f=>f.type);
      return {active:after.indexOf("jarvis.microphone.active"),audio:after.indexOf("jarvis.voice.input_audio.append")};
    },s=>s.active>=0&&s.audio>s.active,6000);
    jr.receive({type:"jarvis.voice.activity",state:"thinking"});
    await expect(mode+" / journey: control, the probe does see Jarvis thinking",()=>p("spin"),s=>s.length>0,4000);
    jr.receive({type:"jarvis.voice.response.started",responseId:"jr-answer"});
    jr.receive({type:"jarvis.voice.output_transcript.delta",responseId:"jr-answer",delta:"Yes, the train now leaves after 9."});
    jr.receive({type:"jarvis.voice.response.completed",responseId:"jr-answer"});
    await expect(mode+" / journey: one call, one socket, zero Chat sends, one history row for the typed turn and no frame resent",async()=>({sockets:h.sockets.length-jSockets,chat:calls.send-jChat,
      typedRows:(await p("turns")).filter(t=>t.user&&t.text.includes(constraint)).length,frames:frames(jr).length}),s=>s.sockets===1&&s.chat===0&&s.typedRows===1&&s.frames===1,6000);
    await expect(mode+" / journey: Jarvis is not left spinning after the follow-up",()=>p("spin"),s=>s.length===0,6000);
    await endCall(jr);

    // Saved but never answered. The notice belongs to the typed message alone, in both render modes, and the conversation stays one.
    const un=await startCall(mode+" unanswered");
    reported.clear();
    await press("Mute microphone");
    const unMark=un.sent.length,unChat=calls.send;
    const rowsBefore=(await p("turns")).length;
    const savedText="Book the 7 am train ("+mode+")";
    await typeAndFocus(savedText);await submit("Send");
    await until(async()=>frames(un).at(-1)?.text===savedText,mode+" / unanswered: the typed frame");
    const savedFrame=frames(un).at(-1);
    known.add(savedFrame.clientMessageId);
    // Delayed persistence: the receipt and the server's give-up arrive in the same tick, before History holds the row.
    const savedRow=make("dan",savedText,{channel:"voice"}),savedId=savedRow.id;
    reply(un,savedFrame,savedId);un.receive(unavailable(savedId,"timeout"));reported.set(savedId,"timeout");
    await expect(mode+" / unanswered: the draft clears on the receipt and no notice or row exists before History has the message",async()=>({field:(await field())?.value,
      notices:(await notices()).length,rows:(await p("turns")).length-rowsBefore}),s=>s.field===""&&s.rows===0&&s.notices===0,1000);
    rows.push(savedRow);
    const visibleOwners=async()=>({visible:await shownIds(),found:await notices()});
    const onlyReported=async(label,must)=>expect(label,async()=>{
      const {visible,found}=await visibleOwners();
      const wanted=[...reported.keys()].filter(id=>visible.has(id)).sort();
      return {owners:found.map(n=>n.owner).sort(),ids:found.map(n=>n.id).sort(),wanted,must:must.filter(id=>visible.has(id)).every(id=>found.some(n=>n.owner===id&&n.id===id)),
        shown:found.every(n=>n.text===noticeText&&n.role==="status"&&!n.hidden)};
    },s=>s.owners.join()===s.wanted.join()&&s.ids.join()===s.wanted.join()&&s.must&&s.shown,8000);
    await onlyReported(mode+" / unanswered: once History has the row, the notice shows on that message alone, as an accessible status",[savedId]);
    await expect(mode+" / unanswered: one history row, and no synthetic Chat row or Chat send",async()=>({rows:(await p("turns")).filter(t=>t.text.includes(savedText)).length,chat:calls.send-unChat}),s=>s.rows===1&&s.chat===0);
    // An unrelated assistant row right after the message proves nothing about it: the server's event is final, so the notice stays.
    const unrelated=make("jarvis","Unrelated note from Jarvis ("+mode+")",{channel:"chat"});rows.push(unrelated);
    await h.wc.executeJavaScript("window.dispatchEvent(new Event('focus'))");
    await expect(mode+" / unanswered: an unrelated assistant row directly after it is shown and the notice stays",async()=>{
      const ids=(await p("turns")).map(t=>t.id);
      return {adjacent:ids.indexOf(unrelated.id)>=0&&ids.indexOf(unrelated.id)===ids.indexOf(savedId)+1,found:(await notices()).filter(n=>n.id===savedId&&n.owner===savedId&&n.where==="turn").length};
    },s=>s.adjacent&&s.found===1,8000);
    await onlyReported(mode+" / unanswered: with the unrelated row beside it, still that message alone",[savedId]);
    if(mode==="interactive"){
      // The compact summary above the browser shows the same notice although the exchange now has a reply.
      await press("Show browser");
      await until(()=>h.wc.executeJavaScript("!!document.querySelector('.jv-ic-compact')"),"interactive / unanswered: compact summary");
      await expect("interactive / unanswered: the compact summary shows the notice for its question beside the unrelated reply",async()=>({found:await notices(),reply:await said("Unrelated note from Jarvis")}),
        s=>s.found.length===1&&s.found[0].where==="compact"&&s.found[0].id===savedId&&s.found[0].text===noticeText&&s.found[0].role==="status"&&!s.found[0].hidden&&s.reply>=1,8000);
      await press("Close browser");
      await until(async()=>(await p("turns")).some(t=>t.id===savedId),"interactive / unanswered: the thread is back");
    }
    // Duplicates and ids this call never accepted change nothing.
    un.receive(unavailable(savedId,"ambiguous"));un.receive(unavailable(savedId,"timeout"));
    un.receive(unavailable("987654","timeout"));un.receive(unavailable(savedFrame.clientMessageId,"timeout"));un.receive(unavailable(savedId,"later"));
    await sleep(400);
    await onlyReported(mode+" / unanswered: a duplicate, an unknown id, the client id and a bad reason change nothing",[savedId]);
    // Switching render mode and back keeps one conversation and the same single notice.
    for(const other of [mode==="manual"?"Interactive":"Manual",mode==="manual"?"Manual":"Interactive"]){
      await press(other,".jv-mode-switch");
      await until(()=>h.wc.executeJavaScript("!!document.querySelector('.jv-dock textarea')"),mode+" / unanswered: composer in "+other);
      await onlyReported(mode+" / unanswered: the notice follows the message into "+other,[savedId]);
    }
    // An unrelated draft, a history refresh and a mute are untouched, and a rejected turn gets no notice.
    const rejectedText="Rejected after the notice in "+mode;
    await typeAndFocus(rejectedText);await submit("Send");
    await until(async()=>frames(un).at(-1)?.text===rejectedText,mode+" / unanswered: rejected frame");
    const rejectedFrame=frames(un).at(-1);
    backend(un,rejectedFrame,"",{receipt:"rejected",reason:"busy"});
    un.receive(unavailable(rejectedFrame.clientMessageId));
    await expect(mode+" / unanswered: a rejected message keeps its draft and shows no notice",async()=>({field:(await field())?.value,found:(await notices()).filter(n=>n.owner!==savedId).length}),s=>s.field===rejectedText&&s.found===0);
    await h.wc.executeJavaScript("window.dispatchEvent(new Event('focus'))");
    await sleep(400);
    await onlyReported(mode+" / unanswered: a refresh keeps the draft and the notice",[savedId]);
    // The next send is a normal answered turn: no notice on it, the notice before it stays, the microphone is still muted.
    const nextText="Then book the 8 am one ("+mode+")",nextReply="Booked both ("+mode+").";
    await until(()=>p("type",nextText),"type next");await sleep(250);await submit("Send");
    await until(async()=>frames(un).at(-1)?.text===nextText,mode+" / unanswered: the next frame");
    const nextFrame=frames(un).at(-1);
    backend(un,nextFrame,nextReply);
    await expect(mode+" / unanswered: the next send works, is answered and clears the draft",async()=>({field:(await field())?.value,said:await said(nextReply)}),s=>s.field===""&&s.said>=1,8000);
    await onlyReported(mode+" / unanswered: an answered turn carries no notice and the earlier one stays",[savedId]);
    // One stable transcript: in both modes the earlier message is still its own thread row (no earlier-exchange preview exists), and
    // the notice sits on that row alone, once, visible, as a status, while the compact summary has moved on to the newest exchange.
    await expect(mode+" / unanswered: the earlier message keeps its notice on its own thread row",async()=>({
      mine:(await notices()).filter(n=>n.id===savedId),rowShown:(await shownIds()).has(savedId),
      previews:await h.wc.executeJavaScript(`document.querySelectorAll("[data-prior-exchange]").length`)}),
      s=>s.mine.length===1&&s.mine[0].where==="turn"&&s.mine[0].owner===savedId&&s.mine[0].text===noticeText&&s.mine[0].role==="status"&&!s.mine[0].hidden&&s.rowShown&&s.previews===0,8000);
    await expect(mode+" / unanswered: the microphone was never opened and nothing went to Chat",async()=>({audio:un.sent.slice(unMark).filter(f=>f.type==="jarvis.microphone.active"||f.type==="jarvis.voice.input_audio.append").length,chat:calls.send-unChat}),s=>s.audio===0&&s.chat===0);
    // The other reason, on a message whose row is already stored when the notice arrives.
    const ambiguousText="Last one, ambiguous ("+mode+")";
    await typeAndFocus(ambiguousText);await submit("Send");
    await until(async()=>frames(un).at(-1)?.text===ambiguousText,mode+" / unanswered: the ambiguous frame");
    const ambiguousFrame=frames(un).at(-1);
    known.add(ambiguousFrame.clientMessageId);
    const ambiguousRow=make("dan",ambiguousText,{channel:"voice"});rows.push(ambiguousRow);
    reply(un,ambiguousFrame,ambiguousRow.id);
    await until(async()=>(await p("turns")).some(t=>t.id===ambiguousRow.id),mode+" / unanswered: the stored row shows");
    un.receive(unavailable(ambiguousRow.id,"ambiguous"));reported.set(ambiguousRow.id,"ambiguous");
    await onlyReported(mode+" / unanswered: the ambiguous reason shows the same notice on its own message",[ambiguousRow.id]);
    // The call ends: the notice stays on its message, and an event from the old call reaches nothing.
    await endCall(un);
    un.receive(unavailable("chat-"+nextFrame.clientMessageId.slice(-6)));un.receive(unavailable(nextFrame.clientMessageId));un.receive(unavailable("987655","ambiguous"));
    await sleep(500);
    await onlyReported(mode+" / unanswered: after the call ends the notices stay, and nothing from the old call adds one",[ambiguousRow.id]);
    // The whole conversation in Manual must still carry every reported notice, each on its own message.
    await press("Manual",".jv-mode-switch");
    await expect(mode+" / unanswered: the whole conversation in Manual still shows every reported notice, each on its own message",async()=>{
      const visible=new Set((await p("turns")).map(t=>t.id)),found=await notices();
      return {all:[...reported.keys()].every(id=>visible.has(id)&&found.some(n=>n.owner===id&&n.id===id)),extra:found.filter(n=>!reported.has(n.id)).length,shown:found.every(n=>n.text===noticeText)};
    },s=>s.all&&s.extra===0&&s.shown,8000);
    await press(mode==="manual"?"Manual":"Interactive",".jv-mode-switch");

    // Another Voice session, same owner: the old marks go, an old call's events reach nothing, and a new typed message is judged on its own.
    const second=await startCall(mode+" second call");
    await expect(mode+" / new call: the earlier call's notices are gone though its messages are still shown",async()=>({notices:(await notices()).length,shown:(await shownIds()).has(savedId)&&(await shownIds()).has(ambiguousRow.id)}),s=>s.notices===0&&s.shown,8000);
    un.receive(unavailable(savedId));un.receive(unavailable(ambiguousRow.id,"ambiguous"));
    second.receive(unavailable(savedId));second.receive(unavailable(ambiguousRow.id,"ambiguous"));
    await sleep(500);
    await expect(mode+" / new call: an event from the old call or for an id this call never accepted shows nothing",async()=>(await notices()).length,n=>n===0,300);
    const againText="Back on a new call ("+mode+")";
    await typeAndFocus(againText);await submit("Send");
    await until(async()=>frames(second).at(-1)?.text===againText,mode+" / new call: the typed frame");
    const againFrame=frames(second).at(-1);
    known.add(againFrame.clientMessageId);
    const againRow=make("dan",againText,{channel:"voice"});rows.push(againRow);
    reply(second,againFrame,againRow.id);
    await until(async()=>(await shownIds()).has(againRow.id),mode+" / new call: its row shows");
    second.receive(unavailable(againRow.id,"timeout"));
    reported.clear();reported.set(againRow.id,"timeout");
    await onlyReported(mode+" / new call: its own unanswered message is marked and the earlier call's are not",[againRow.id]);
    await endCall(second);

    // Voice off: Send is a normal Chat turn and nothing goes to Voice.
    const wire0=allFrames().length;
    const chat="Plain chat after the call in "+mode,chatBefore=calls.send;
    await until(()=>p("type",chat),"type chat");await sleep(250);
    await expect(mode+" / voice off: the composer is the normal Chat composer",async()=>({send:await p("has","Send message"),voiceSend:await p("has","Send to Jarvis in Voice")}),s=>s.send&&!s.voiceSend);
    await press("Send message");
    await expect(mode+" / voice off: Send is one normal Chat turn and no Voice frame",async()=>({send:calls.send-chatBefore,wire:allFrames().length-wire0}),s=>s.send===1&&s.wire===0);
    const answer=make("jarvis","Chat answer in "+mode+".");rows.push(answer);h.send("done",answer);h.close();
    await sleep(600);
  }

  // An account change ends the call and forgets a message that was still waiting for its receipt.
  await press("Interactive",".jv-mode-switch");
  const call=await startCall("account");
  const accText="Saved and never answered, just before the account changed";
  await typeAndFocus(accText);await submit("Send");
  await until(async()=>frames(call).at(-1)?.text===accText,"saved frame before the switch");
  const accFrame=frames(call).at(-1),accRow=make("dan",accText,{channel:"voice"});
  known.add(accFrame.clientMessageId);rows.push(accRow);
  reply(call,accFrame,accRow.id);call.receive(unavailable(accRow.id,"ambiguous"));
  await expect("account switch: before the switch the notice shows on that message",async()=>(await notices()).map(n=>n.id+"@"+n.where).join(),v=>v.startsWith(accRow.id+"@"),8000);
  const owned="Typed just before the account changed";
  await typeAndFocus(owned);await submit("Send");
  await until(async()=>frames(call).at(-1)?.text===owned,"frame before the switch");
  const framesThen=allFrames().length,sendsThen=calls.send;
  h.account("Someone Else");h.resetVoice();
  await h.wc.executeJavaScript("window.dispatchEvent(new Event('focus'))");
  await expect("account switch: Voice ends and no reply or notice of the old account is shown",async()=>({voice:await p("voice"),told:await said("did not confirm"),notices:(await notices()).length}),s=>!s.voice&&s.told===0&&s.notices===0,8000);
  await expect("account switch: nothing more reached any socket and Chat was not used",async()=>({frames:allFrames().length-framesThen,send:calls.send-sendsThen}),s=>s.frames===0&&s.send===0,600);
  // The same stored rows are still served, but the other account sees none of this account's "saved, no reply" notices.
  await press("Manual",".jv-mode-switch");
  await expect("account switch: the history is shown again with no notice carried over from the old account",async()=>({turns:(await p("turns")).length,notices:(await notices()).length,served:(await shownIds()).has(accRow.id)}),s=>s.turns>0&&s.served&&s.notices===0,8000);
  call.receive(unavailable(accRow.id,"ambiguous"));
  await sleep(500);
  await expect("account switch: a late event from the old account's call shows nothing",async()=>(await notices()).length,n=>n===0,300);
});
