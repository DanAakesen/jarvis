// The session credential and WebSocket stay in main. Only voice frames reach the renderer, and never a tab grant.
import { createVoiceTiming } from "./voice-timing.mjs";
import { validMailSelection } from "../shared/mail-routes.mjs";
import { briefingCallRefusals, validRef, validVoiceStatus } from "../shared/home-briefing-wire.mjs";
import { acceptsSuspendedMicrophone, gateType, inputTextFrame, inputTextReadyType, interruptsResponse, lateReceiptType, receiptType, receiptWaitMs, refusals, replyUnavailableType, validReady, validReceipt, validReplyUnavailable } from "../shared/voice-text-wire.mjs";
import { controlReadyType, pairKey, stopFrame, validControlReady, validStopResult, validWorkActive, workActiveType, workRefusals, workStopResultType, workStopWaitMs } from "../shared/voice-work-wire.mjs";

export const WINDOWS_VOICE_SCOPE_HEADER = Object.freeze({ "x-jarvis-voice-scope": "windows" });
// A call about one Home message opts in on its own new connection, in addition to the Windows scope. The message itself is
// never in a header: it travels once, with the first audio.
export const HOME_BRIEFING_VOICE_HEADERS = Object.freeze({ ...WINDOWS_VOICE_SCOPE_HEADER, "x-jarvis-home-briefing": "1" });
export const briefingVoiceRefusals = Object.freeze({
  ...briefingCallRefusals,
  origin: "Jarvis lost track of where this call began. Start it again from Home.",
  interrupted: "The call about this Home message ended. Start it again from Home.",
});

export function connectVoiceWebSocket(url, protocols, headers = WINDOWS_VOICE_SCOPE_HEADER) {
  // Electron main / Node 22+ global WebSocket (undici) natively sends upgrade headers without adding query params.
  return new WebSocket(url, { protocols, headers: { ...headers } });
}

export function createVoiceTransport({ origin, owner, emit, origins, request, revokeShare=()=>{}, connect=connectVoiceWebSocket, diagnostics, receiptWait=receiptWaitMs, stopWait=workStopWaitMs }) {
  const timing=createVoiceTiming(diagnostics);
  // Typed text on this call's socket: one message waits for its receipt at a time. A message whose receipt never came is
  // `unconfirmed` and its outcome unknown. It is only sent again on the same connection and under the same id (the server
  // answers that from its own record); on another connection it is never sent again, and History decides what happened.
  let textInput=false,suspendedOk=false,textPending,gate,typedBound=false;
  const unconfirmed=new Map();
  // The canonical ids this call's connection accepted. The server may report one of them saved but never answered, once;
  // anything else it names (unknown, rejected, never confirmed, another connection) is dropped here and never reaches the renderer.
  const accepted=new Map();
  function accept(id,ws){accepted.set(id,{ws,notified:false});if(accepted.size>64)accepted.delete(accepted.keys().next().value);}
  function replyUnavailable(event,ws){
    const notice=validReplyUnavailable(event),held=notice&&accepted.get(notice.messageId);
    if(!held||held.ws!==ws||held.notified)return;
    held.notified=true;emit(notice);
  }
  function settleText(result){
    const held=textPending;if(!held)return;
    textPending=undefined;clearTimeout(held.timer);
    if(result.status==="accepted")accept(result.messageId,held.ws);
    if(result.status==="unconfirmed"){unconfirmed.set(held.id,{text:held.text,ws:held.ws});if(unconfirmed.size>16)unconfirmed.delete(unconfirmed.keys().next().value);}
    else unconfirmed.delete(held.id);
    if(held.binding)closeGate(held,result);
    held.resolve(result);
  }
  /** The first typed message of a connection also named the Windows context. `accepted` makes that the call's binding, so a
   *  first real audio only adds the timing handshake. A zero-change rejection keeps the binding for the first audio or the next
   *  text. An unknown outcome binds nothing: the grant it carried is revoked and the connection is replaced, never reused. */
  function closeGate(held,result){
    const dropped=gate?.dropped===true;gate=undefined;
    const {binding,grant,ws}=held;
    if(result.status==="accepted"&&socket===ws&&wire===binding){
      wire=undefined;
      bind({...binding,grant,title:undefined},ws,binding.grant);
      // The server holds the selection the typed frame carried; a change made while it waited follows as an update.
      typedBound=true;mailHeld=held.mail??null;
      void refresh();
    }else if(result.status==="unconfirmed"){
      if(wire===binding)wire=undefined;
      if(grant)revokeShare(binding.tabId,grant);
    }
    notify(gateType,{waiting:false,...(dropped?{dropped:true}:{})});
  }
  function textReceipt(event,ws){
    const receipt=validReceipt(event);if(!receipt)return;
    const {clientMessageId:id,...rest}=receipt;
    if(textPending?.id===id){settleText(rest);return;}
    if(unconfirmed.get(id)?.ws===ws){unconfirmed.delete(id);if(rest.status==="accepted")accept(rest.messageId,ws);emit({...rest,clientMessageId:id,type:lateReceiptType});}
  }
  // Stopping one running lookup. `workStop` is this connection's own `jarvis.voice.control.ready`, never anything else; `work` is the set the
  // server last announced (replaced whole, `[]` clears it) and the only pairs a stop may name; `stops` holds each stop that waits for its own
  // result, by pair and connection. Everything here is cleared when the connection drops or the call ends, so a reconnect, a replacement or a
  // Home call starts with no capability and nothing to stop, and nothing is ever sent again for a stop whose result did not come.
  let workStop=false,work=[];
  const stops=new Map();
  function settleStop(key,result){
    const held=stops.get(key);if(!held)return;
    stops.delete(key);clearTimeout(held.timer);held.resolve(result);
  }
  function clearWork(){
    workStop=false;work=[];
    for(const key of [...stops.keys()])settleStop(key,{status:"unconfirmed"});
  }
  /** A result counts only on the connection that sent the stop and for the exact pair it names. `invalid` names no pair, so it settles the
   *  one stop this connection has open and nothing when there is more than one; any other result (stale, unknown pair, other connection) is dropped. */
  function stopResult(event,ws){
    const result=validStopResult(event);if(!result)return;
    let key;
    if(result.callId!==undefined){
      if(result.responseId===undefined)return;
      key=pairKey(result.callId,result.responseId);
    }else{
      const open=[...stops].filter(([,held])=>held.ws===ws);
      if(open.length!==1)return;
      key=open[0][0];
    }
    if(stops.get(key)?.ws!==ws)return;
    settleStop(key,{status:result.status,...(result.reason?{reason:result.reason}:{})});
  }
  let socket=null, epoch=0, ready=false, ending=false, timer, reconnectTimer, attempts=0, running=false;
  // The settings this call's latest ready reported, sent back only when the same call reconnects. Never logged.
  let callSettings;
  // The server starts every connection muted and ends it on audio that comes before `jarvis.microphone.active`; `micActive` is per connection.
let captured,wire,connected=false,micActive=false;
  // The Windows context the server holds for this call: the first audio of a connection binds it, and on a server that
  // takes updates a `jarvis.voice.windows.context` replaces it whole. `boundOn` is the connection it was bound on.
  let bound,boundOn,updates=false,revision=0,offered,queue=Promise.resolve();
  let vision,source,pending,upload;
  // The Mail message the renderer has selected for assist, and the value the server holds for this call. Ids and the saved
  // message revision only; `null` clears. The renderer owns it, so a call ending does not reset it.
  let mail=null,mailHeld=null,mailExpired=false;
  // An explicit Mail button must know the server took the context before its
  // words can travel alone. A later selection or connection cannot inherit it.
  let waitingMail;
  function settleMail(applied=false){
    const waiting=waitingMail;
    if(!waiting)return;
    waitingMail=undefined;
    clearTimeout(waiting.timer);
    waiting.resolve(applied);
  }
  const mailKey=value=>value?[value.accountId,value.threadId,value.messageId,value.revision].join(" "):"";
  /** True while the server of a bound call still holds another Mail selection than the window shows. */
  const mailBehind=()=>ready&&!ending&&!optIn&&updates&&!!bound&&boundOn===socket&&(mailExpired||mailKey(mail)!==mailKey(mailHeld));
  let timingHandshake=false,audioSent=false,negotiatedTiming=false;
  // A call about one Home message: `optIn` marks the whole connection; `brief` is the exact reference, held until the first
  // audio carries it once. It never replays, and the call never reconnects.
  let brief,optIn=false,homeBound=false;
  function cancelCapture(notifyTiming=true){if(notifyTiming&&(pending||upload))timing.visualCancelled();pending=undefined;upload?.abort();upload=undefined;}
  function publishSource(){
    if(!ready||ending||socket?.readyState!==1)return;
    if(vision)socket.send(JSON.stringify({type:"jarvis.voice.visual.source",source}));
    else if(source)notify("jarvis.voice.visual.error");
  }
  async function caption(event){
    if(!pending||pending.id!==event.id||!source||!vision)return;
    const {id,question}=pending, ws=socket;
    timing.visualFrameReceived(id);
    cancelCapture(false);
    const controller=upload=new AbortController();
    let context;
    try{
      if(typeof event.frame!=="string"||event.frame.length>1400000||!event.frame.startsWith("/9j/"))throw Error();
      const response=await request("POST","/screen/frames",{sessionId:vision,turnId:id,question,frame:event.frame},
        {},[],false,AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]));
      const {description,capturedAt}=await response.json();
      context={description,capturedAt};
    }catch{if(!controller.signal.aborted)notify("jarvis.voice.visual.error");}
    if(!controller.signal.aborted&&socket===ws&&ws.readyState===1&&!ending){
      ws.send(JSON.stringify({type:"jarvis.voice.visual.result",id,...context}));
      timing.visualResultSent(id,context?"sent":"error");
    }
  }
  const url=new URL("/voice",origin);
  if(url.protocol!=="https:")throw new Error("Voice requires a secure Jarvis server.");
  url.protocol="wss:";
  const notify=(type,extra={})=>emit({type,...extra});
  /** What the call shows as shared: a tab id and title, never its grant. */
  const shown=context=>context?.grant?{id:context.tabId,title:context.title}:null;
  // A context the server refused never matches, so the next change of focus or share offers it again.
  // The workspace session is part of it: after the workspace reconnects, the server needs the origin on its new session.
  const keyOf=context=>context.refused?"":[context.origin.sessionId,context.origin.surface,context.origin.tabId??"",context.grant??""].join(" ");
  /** The Windows context of this moment, after the snapshot that names it reached the server; a grant only for a
   *  browser tab whose share is still live. */
  async function contextOf(capture){
    const resolved=await origins.resolveOrigin(capture);
    if(!resolved)return undefined;
    const grant=origins.liveGrant?.(capture);
    return {origin:resolved,capture,tabId:capture.tabId,grant,title:grant?capture.share.sharedWindowTitle:undefined};
  }
  /** The server now holds `next`. A grant it no longer holds (other than `keep`, which is about to follow as an update)
   *  is revoked here at once, which also stops what still runs under it, so a turn's read or action cannot outlive a
   *  switch to another tab or surface. */
  function bind(next,ws,keep){
    const previous=bound;bound=next;boundOn=ws;
    if(previous?.grant&&previous.grant!==next?.grant&&previous.grant!==keep)revokeShare(previous.tabId,previous.grant);
  }
  /** Runs at once when Dan's focus or share changes, before the snapshot that says so is published: a grant the call
   *  holds or is about to bind, for a tab that is no longer the one in focus with that same share, is revoked now. */
  function revokeStale(){
    if(!running||!captured||!origins?.captureOrigin)return;
    // A workspace that is reconnecting says nothing about Dan's focus, so it revokes nothing.
    let capture;
    try{capture=origins.captureOrigin();}catch{return;}
    const current=held=>capture.lease===captured.lease&&capture.tabId===held.tabId&&capture.share?.windowsTab.grant===held.grant;
    for(const held of [bound,wire])if(held?.grant&&!current(held)){
      revokeShare(held.tabId,held.grant);
      if(held===bound)notify("windows-share",{tab:null});
    }
  }
  /** Ending the call ends every grant it holds or was about to bind, so its reads and actions stop at once. The tabs
   *  stay shared under new grants; a Chat turn still using an old one stops too. */
  function revokeHeld(){
    for(const held of [bound,wire])if(held?.grant)revokeShare(held.tabId,held.grant);
  }
  function reset(){
    settleMail();
    cancelCapture();source=vision=undefined;
    revokeHeld();
    captured=wire=bound=boundOn=offered=brief=undefined;optIn=false;homeBound=false;connected=false;updates=false;revision=0;mailHeld=null;
    timingHandshake=false;audioSent=false;callSettings=undefined;
    settleText({status:"unconfirmed"});unconfirmed.clear();accepted.clear();textInput=false;suspendedOk=false;typedBound=false;gate=undefined;clearWork();
    ++epoch;running=false;ending=false;ready=false;
    clearTimeout(timer);clearTimeout(reconnectTimer);
    const previous=socket;socket=null;
    try{previous?.close();}catch{}
    timing.sessionReset();
  }
  function finish(type,message){
    timing.sessionTerminal(type);
    reset();notify(type,message?{message}:{});
  }
  /** Sends the current Windows context when it differs from what the server holds. Updates run one at a time, each
   *  after the snapshot it depends on reached the server; a stale grant is revoked before that wait. */
  function refresh(pressed=false){
    revokeStale();
    queue=queue.then(()=>update(pressed)).catch(()=>{});
    return queue;
  }
  async function update(pressed){
    const ws=socket;
    if(!updates||!bound||boundOn!==ws||!ready||ending||!captured)return;
    // Throws while the workspace reconnects; its next snapshot or share change tries again.
    const capture=origins.captureOrigin();
    // Only the Windows app that began the call may change what it shares.
    if(capture.lease!==captured.lease)return;
    const next=await contextOf(capture);
    const selected=mail,mailChanged=mailKey(selected)!==mailKey(mailHeld)||(pressed===true&&mailExpired);
    if(!next||socket!==ws||boundOn!==ws||!ready||ending||!updates||(keyOf(next)===keyOf(bound)&&!mailChanged))return;
    // The server drops its Mail selection with a change of workspace session, surface or tab, so it goes again with one.
    const withMail=mailChanged||(!!selected&&["sessionId","surface","tabId"].some(key=>bound.origin[key]!==next.origin[key]));
    bind(next,ws);
    settleMail();
    offered={revision:++revision,context:next};
    ws.send(JSON.stringify({type:"jarvis.voice.windows.context",revision,windowsOrigin:next.origin,...(next.grant?{windowsTabGrant:next.grant}:{}),...(withMail?{mailSelection:selected}:{})}));
    mailHeld=selected;
    if(withMail)mailExpired=false;
    timing.contextUpdateSent();
    // Nothing shows as shared until the server says it took this revision.
    notify("windows-share",{tab:null});
  }
  function updated(event){
    if(!offered||event.revision!==offered.revision||typeof event.applied!=="boolean")return;
    // A refusal also clears the server's Mail selection, so the next change sends it again.
    if(event.applied===false){mailHeld=null;mailExpired=false;}
    settleMail(event.applied);
    timing.contextUpdateResult(event.applied);
    const tab=shown(offered.context),context=offered.context;offered=undefined;
    // A late answer cannot show a share Dan has since moved away from or ended: its grant must still be live and held.
    if(event.applied){notify("windows-share",{tab:tab&&bound===context&&origins.liveGrant?.(context.capture)===context.grant?tab:null});return;}
    // The server ended any grant it refused: the tab gets a new one, so no later turn names the old one. Not offered
    // again by itself (it would be refused again), but by Dan's next change of focus or share.
    if(context.grant)revokeShare(context.tabId,context.grant);
    if(bound===context)bound={...bound,grant:undefined,refused:true};
    if(tab)notify("windows-share",{tab:null,refused:true});
  }
  async function open(id){
    const value=await owner();
    // A reconnect binds where Dan is now, in the same Windows app: the call's first connection binds where it began.
    const capture=connected&&captured&&origins?.captureOrigin?origins.captureOrigin():captured;
    if(capture&&capture.lease!==captured.lease)throw Error("The originating Windows app has closed.");
    const next=capture&&origins?await contextOf(capture):undefined;
    if(id!==epoch||!running)return;
    if(!value)throw new Error("Sign in to start voice.");
    // A call about a Home message needs to say where it began; without that nothing is connected at all.
    if(optIn&&!next)throw new Error(briefingVoiceRefusals.origin);
    mailExpired=false;
    wire=optIn?{origin:next.origin,capture:next.capture,tabId:next.tabId}:next;connected=true;updates=false;revision=0;offered=undefined;timingHandshake=false;audioSent=false;micActive=false;suspendedOk=false;
    const target=new URL(url);
    if(callSettings)target.searchParams.set("callSettings",callSettings);
    const ws=connect(target.href,["jarvis.voice.v2","jarvis.auth."+value.token],optIn?HOME_BRIEFING_VOICE_HEADERS:WINDOWS_VOICE_SCOPE_HEADER);
    negotiatedTiming=false;
    socket=ws;
    timing.socketConnect(attempts);
    timer=setTimeout(()=>{if(socket===ws)ws.close();},65000);
    ws.addEventListener("message",e=>{
      if(socket!==ws || typeof e.data!=="string" || e.data.length>2_000_000)return;
      let event;try{event=JSON.parse(e.data);}catch{return;}
      if(!event || typeof event.type!=="string")return;
      if(event.type==="jarvis.session.ready"){
        if(ending)return;
        // The server must say it takes a Home message before anything else happens: the renderer opens the microphone on the
        // ready event, so a server that does not answer with the capability never gets one frame of audio.
        if(optIn&&(event.homeBriefingVersion!==1||!next)){finish("failed",briefingVoiceRefusals.capability);return;}
        clearTimeout(timer);ready=true;attempts=0;
        // A server that does not offer this refuses the parameter.
        callSettings=event.callSettingsReconnect===true&&event.voiceSettings?JSON.stringify(event.voiceSettings):undefined;
        textInput=false;suspendedOk=false;clearWork();
        updates=!optIn&&event.windowsVoiceContextUpdates===true&&!!next;
        vision=!optIn&&event.windowsVision&&next?event.sessionId:undefined;
        timingHandshake=!optIn&&timing.enabled&&!audioSent&&event.timingVersion===1&&!!next;
        timing.sessionReady({windowsVision:!!vision,contextUpdates:updates,controlTiming:timingHandshake});
        if(source)publishSource();
      } else if(event.type==="jarvis.voice.home_briefing"){
        // Only the opted-in connection hears this. A bound message is
        // just bound; it does not say that Jarvis read any source.
        if(optIn&&ready&&!ending&&validVoiceStatus(event)){
          if(event.status!=="bound")finish("failed",briefingVoiceRefusals[event.status]);
          else if(audioSent&&!brief)homeBound=true;
        }
        return;
      } else if(event.type===inputTextReadyType){
        // A Home call must bind its card before accepting the separate typing and Stop capabilities.
        if(ready&&!ending&&(!optIn||homeBound)&&validReady(event)){
          // `suspendedOk` belongs to this connection alone: it is cleared on every reconnect and is only set again by the next ready.
          textInput=true;suspendedOk=acceptsSuspendedMicrophone(event);
          emit({type:inputTextReadyType,maxChars:event.maxChars,interruptResponse:interruptsResponse(event),acceptsMicrophoneSuspended:suspendedOk});
        }
        return;
      } else if(event.type===controlReadyType){
        // Its own frame, once per call. Only this exact shape on this connection allows a stop: `input_text.ready` and `session.ready` never do, and `joins` (never advertised) is dropped here, so the renderer cannot learn or use it.
        if(ready&&!ending&&(!optIn||homeBound)&&validControlReady(event)){workStop=true;emit({type:controlReadyType,workStop:true});}
        return;
      } else if(event.type===workActiveType){
        // The announced set replaces the held one whole, and `[]` clears it. Anything else, or a set before this connection's capability, changes nothing.
        const next=ready&&!ending&&workStop?validWorkActive(event):null;
        if(next){work=next;emit({type:workActiveType,work:next.map(pair=>({...pair}))});}
        return;
      } else if(event.type===workStopResultType){
        if(ready&&!ending&&workStop)stopResult(event,ws);
        return;
      } else if(event.type===receiptType){
        if(ready&&!ending)textReceipt(event,ws);
        return;
      } else if(event.type===replyUnavailableType){
        if(ready&&!ending)replyUnavailable(event,ws);
        return;
      } else if(event.type==="jarvis.voice.windows.context.result"){
        if(ready&&!ending)updated(event);
        return;
      } else if(event.type==="jarvis.voice.control_timing"){
        if(ready&&!ending&&negotiatedTiming)timing.controlTiming(event);
        return;
      } else if(event.type==="jarvis.voice.visual.request"){
        if(!source||event.source!==source||!vision||!ready||ending)return;
        cancelCapture();pending=event;
        timing.visualRequest(event.id);
      } else if(event.type==="jarvis.session.ended"){finish("ended");return;}
      else if(event.type==="jarvis.session.failed"){
        if(event.retryable&&!ending)ws.close();else finish("failed","The voice service ended the session.");
        return;
      }
      if(ready&&!ending && (event.type.startsWith("jarvis.voice.")||event.type==="jarvis.session.ready"||event.type==="jarvis.visual_context")){
        if(event.type.startsWith("jarvis.voice."))timing.serverEvent(event);
        if(event.type==="jarvis.session.ready"&&"timingVersion" in event){
          const {timingVersion:_,...rest}=event;
          emit(rest);
        }else emit(event);
      }
    });
    ws.addEventListener("error",()=>{if(socket===ws)ws.close();});
    ws.addEventListener("close",e=>{
      if(socket!==ws)return;
      settleMail();
      cancelCapture();vision=undefined;socket=null;ready=false;updates=false;textInput=false;suspendedOk=false;typedBound=false;offered=undefined;timingHandshake=false;audioSent=false;micActive=false;clearTimeout(timer);clearWork();
      settleText({status:"unconfirmed"});
      if(ending){finish("ended");return;}
      if(e.code===1008){finish("failed",optIn?briefingVoiceRefusals.unavailable:"Voice authorization failed. Check your account.");return;}
      // A call about one Home message never reconnects: its reference was used or never sent, and it is never replayed.
      if(optIn){finish("failed",briefingVoiceRefusals.interrupted);return;}
      // No server holds the tab now, and it has ended this connection's grants: the next binding, Voice's or Chat's, needs
      // a new one, and decides what shows.
      revokeHeld();
      notify("windows-share",{tab:null});
      reconnect(id);
    });
  }
  function reconnect(id){
    if(id!==epoch||!running||ending)return;
    if(++attempts>8){finish("failed","Voice could not reconnect.");return;}
    timing.reconnecting(attempts);
    notify("reconnecting");
    reconnectTimer=setTimeout(()=>{void open(id).catch(()=>reconnect(id));},Math.min(10000,1000*2**(attempts-1)));
  }
  async function start(originAtClick,ref){
    if(running)throw new Error("Voice is already open.");
    if(ref!==undefined&&!validRef(ref))throw new Error("Invalid Home message.");
    origins?.confirmShare?.(originAtClick);
    reset();captured=originAtClick;running=true;attempts=0;micActive=false;
    if(ref){optIn=true;brief={id:ref.id,revision:ref.revision};}
    timing.sessionStart();
    const id=epoch;
    try{await open(id);}catch(error){if(epoch===id)reset();throw error;}
  }
  function send(event){
    if(event?.type==="jarvis.voice.visual.source"){
      cancelCapture();
      source=["screen","camera"].includes(event.source)?event.source:undefined;
      publishSource();return;
    }
    if(event?.type==="jarvis.voice.visual.result"){void caption(event);return;}
    if(!ready||ending||socket?.readyState!==1||!event)return;
    const type=event.type;
    if(type==="jarvis.voice.input_audio.append"){
      if(!micActive||typeof event.audio!=="string" || event.audio.length>96000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(event.audio) || socket.bufferedAmount>192000)return;
      // The first typed message is binding the call: audio is dropped, never queued or delayed, so no fragment can arrive
      // late under a binding the answer may change. Dropping is reported, so Dan knows to say it again.
      if(gate){gate.dropped=true;return;}
      // Only a connection's first audio names the Windows context; later changes travel as updates, never in audio. A
      // server that takes updates gets the grant as one, so its answer can confirm the share; an older server gets it
      // here, while it is still live, and nothing shows as shared because nothing confirms it.
      const binding=wire;wire=undefined;
      // A first typed message may already have bound the call, with its origin, grant and Mail selection; the first audio then
      // adds only the timing handshake, and anything else there would end the call.
      const afterTyped=!binding&&typedBound&&!audioSent&&bound&&boundOn===socket;
      const sendTimingVersion=!audioSent&&timingHandshake&&(!!binding||afterTyped);
      if(!audioSent)negotiatedTiming=sendTimingVersion;
      audioSent=true;timingHandshake=false;
      if(optIn){
        // The one frame that names the message: its origin and exact reference, no tab grant, no Mail, nothing again later.
        const message=brief;brief=undefined;
        socket.send(JSON.stringify({type,audio:event.audio,...(binding&&message?{windowsOrigin:binding.origin,homeBriefingRef:message}:{})}));
        timing.inputAudioSent(event.audio);
        return;
      }
      const grant=binding?.grant&&!updates&&origins.liveGrant?.(binding.capture)===binding.grant?binding.grant:undefined;
      if(binding)mailHeld=mail;
      socket.send(JSON.stringify({type,audio:event.audio,...(binding?{windowsOrigin:binding.origin,...(grant?{windowsTabGrant:grant}:{}),...(sendTimingVersion?{timingVersion:1}:{}),...(mail?{mailSelection:mail}:{})}
        :afterTyped&&sendTimingVersion?{timingVersion:1}:{})}));
      timing.inputAudioSent(event.audio);
      if(binding){bind({...binding,grant,title:undefined},socket,binding.grant);void refresh();}
    }else if(type==="jarvis.voice.playback.completed"){
      if(typeof event.responseId!=="string" || !/^[A-Za-z0-9_-]{1,128}$/.test(event.responseId) || typeof event.audible!=="boolean")return;
      socket.send(JSON.stringify({type,responseId:event.responseId,audible:event.audible}));
      timing.playbackCompletedSent(event.responseId,event.audible);
    }else if(["jarvis.microphone.active","jarvis.microphone.muted"].includes(type)){
      micActive=type==="jarvis.microphone.active";
      socket.send(JSON.stringify({type}));
      timing.microphoneStateSent(!micActive);
    }
  }
  /** Types into the running call. Resolves with the server's receipt (`accepted` or `rejected`) or `unconfirmed`; throws,
   *  having sent nothing, when the call cannot take it now. It never touches the microphone, so it works while muted.
   *  `signal.microphoneSuspended` is the renderer's live reading of its own capture right now. It goes out as the frame's
   *  `microphoneSuspended:true` only when this connection advertised it and the microphone is open on it (a manual mute sends
   *  `jarvis.microphone.muted`, which closes it); it is evaluated for this one frame and kept nowhere. */
  function sendText(clientMessageId,text,signal){
    const expected=signal?.expectedMail;
    if(expected!==undefined&&(!validMailSelection(expected)||mailKey(expected)!==mailKey(mail)))throw new Error(refusals.mail);
    // A typed question must not overtake the Mail selection it is about, so a change still on its way goes out first.
    if(mailBehind()){
      const pressed=mailKey(mail), ws=socket;
      return refresh(true).then(()=>{
        if(socket!==ws||mailKey(mail)!==pressed||mailBehind())throw new Error(refusals.mail);
        return sendText(clientMessageId,text,signal);
      });
    }
    if(expected&&!(wire&&!audioSent)){
      if(!bound||boundOn!==socket||mailKey(mailHeld)!==mailKey(expected))throw new Error(refusals.mail);
      if(offered){
        if(waitingMail)throw new Error(refusals.pending);
        const ws=socket, offer=offered;
        return new Promise(resolve=>{
          waitingMail={resolve,timer:setTimeout(()=>{
            if(socket!==ws||offered!==offer||waitingMail?.resolve!==resolve)return;
            // The context may have arrived without its acknowledgement. Ignore its
            // late result and require a new offer on the next explicit attempt.
            offered=undefined;
            // Keep the last offered value so clearing Mail still sends a revocation.
            mailExpired=true;
            settleMail();
          },receiptWait)};
        }).then(applied=>{
          if(!applied||socket!==ws||revision!==offer.revision)throw new Error(refusals.mail);
          return sendText(clientMessageId,text,signal);
        });
      }
    }
    const suspended=signal?.microphoneSuspended===true&&suspendedOk&&micActive;
    const frame=inputTextFrame(clientMessageId,text,undefined,undefined,suspended);
    if(!frame)throw new Error(refusals.invalid);
    if(!running||ending)throw new Error(refusals.idle);
    if(optIn&&!textInput)throw new Error(refusals.briefing);
    if(!ready||socket?.readyState!==1)throw new Error(attempts>0?refusals.reconnecting:refusals.connecting);
    if(!textInput)throw new Error(refusals.waiting);
    if(textPending)throw new Error(refusals.pending);
    const earlier=unconfirmed.get(clientMessageId);
    // The server holds an unanswered id for this connection only: the same text answers from its record, another text on the
    // same id would end the call, and on another connection the outcome is unknown and nothing is sent.
    if(earlier&&earlier.ws!==socket)throw new Error(refusals.unknown);
    if(earlier&&earlier.text!==text)throw new Error(refusals.invalid);
    const ws=socket;
    // The call's first typed message also binds it (origin and live grant, like a first audio) when no audio has done so.
    const binding=wire&&!audioSent?wire:undefined;
    const grant=binding?.grant&&!updates&&origins?.liveGrant?.(binding.capture)===binding.grant?binding.grant:undefined;
    const sent=binding?inputTextFrame(clientMessageId,text,{origin:binding.origin,grant},mail,suspended):frame;
    const sentMail=binding?mail:undefined;
    try{ws.send(JSON.stringify(sent));}catch{throw new Error(refusals.reconnecting);}
    if(binding){gate={dropped:false};notify(gateType,{waiting:true});}
    return new Promise(resolve=>{
      textPending={id:clientMessageId,text,resolve,ws,...(binding?{binding,grant,mail:sentMail}:{}),timer:setTimeout(()=>{
        if(socket!==ws)return;
        const held=textPending;settleText({status:"unconfirmed"});
        // What the server bound is unknown, so this connection is replaced and its binding never reused.
        if(held?.binding)ws.close();
      },receiptWait)};
    });
  }
  /** Stops ONE announced lookup of the running call, over its own socket. Resolves with the server's own answer for that pair and connection
   *  (`stopped`, `not_running`, or `rejected` with its reason) or `unconfirmed`; throws, having sent nothing, when this connection cannot take
   *  it: no capability from this connection's `control.ready` (an older server, an unbound Home call), a pair the server did not announce, or no ready
   *  call. It never touches audio, the microphone, a share, the scroll, another lookup or any message, and it is never sent again for a lookup
   *  whose result did not come. A second request for a pair that is already waiting shares the one frame. */
  function stopWork(callId,responseId){
    const frame=stopFrame(callId,responseId);
    if(!frame)throw new Error(workRefusals.invalid);
    if(!running||ending)throw new Error(workRefusals.idle);
    if(optIn&&!workStop)throw new Error(workRefusals.briefing);
    if(!ready||socket?.readyState!==1)throw new Error(attempts>0?workRefusals.reconnecting:workRefusals.connecting);
    if(!workStop)throw new Error(workRefusals.capability);
    const key=pairKey(callId,responseId);
    if(!work.some(pair=>pairKey(pair.callId,pair.responseId)===key))throw new Error(workRefusals.notRunning);
    const earlier=stops.get(key);
    if(earlier?.ws===socket)return earlier.promise;
    const ws=socket,held={ws};
    held.promise=new Promise(resolve=>{
      held.resolve=resolve;
      held.timer=setTimeout(()=>{if(stops.get(key)===held)settleStop(key,{status:"unconfirmed"});},stopWait);
    });
    stops.set(key,held);
    try{ws.send(JSON.stringify(frame));}
    catch{stops.delete(key);clearTimeout(held.timer);throw new Error(workRefusals.reconnecting);}
    return held.promise;
  }
  function stop(){
    cancelCapture();
    if(!running)return;
    if(!socket||socket.readyState!==1){finish("ended");return;}
    if(ending)return;
    ending=true;ready=false;clearTimeout(timer);revokeHeld();settleText({status:"unconfirmed"});clearWork();
    timing.sessionStopRequested();
    socket.send(JSON.stringify({type:"jarvis.session.end"}));
    timer=setTimeout(()=>finish("failed","Voice ended locally. The server did not confirm the end."),15000);
  }
  /** Sets or clears (`null`) the selected Mail message; an invalid value clears it. A running call gets the change as a context update. */
  function selectMail(value){
    mail=validMailSelection(value)?{accountId:value.accountId,threadId:value.threadId,messageId:value.messageId,revision:value.revision}:null;
    if(mailKey(mail)!==mailKey(mailHeld))settleMail();
    if(!optIn&&mailKey(mail)!==mailKey(mailHeld))void refresh();
  }
  return {start,send,sendText,stopWork,stop,reset,refresh,selectMail};
}
