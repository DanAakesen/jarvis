import {
  isUiNavigationBindingToken, isUiNavigationCancelFrame, isUiNavigationCapability, isUiNavigationCommand,
  isUiNavigationContextSnapshot, isUiNavigationReceipt, isWorkspaceCommand, isWorkspaceSnapshot,
  uiNavigationHeaders, uiNavigationProtocolVersion,
} from "@jarvis/contracts";
import { readEvents } from "./chat-transport.mjs";
import { browserReason } from "./browser-reasons.mjs";
import { mailSendEvent, mailToolEvent } from "../shared/mail-routes.mjs";
import { windowsUiRoutes } from "../shared/ui-navigation-routes.mjs";
import { commandDelivery } from "../shared/html-delivery.mjs";
import { toolStepEvent, workItemEvent } from "../shared/tool-step.mjs";

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const uiContextRepeat=45_000;
const validId=id=>typeof id==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(id);
const legacyControlActions=new Set(["open","select","resume"]);
const legacyControlCommandKeys=new Set(["commandId","operation","target","revision","ref","action"]);

function prepareSnapshot(snapshot,useV2){
  // Validate before projection too, so no unsupported keys are silently dropped.
  if(!isWorkspaceSnapshot(snapshot))return null;
  const ctx=snapshot.controlContext;
  if(!ctx)return snapshot;
  if(useV2)return {...snapshot,controlContext:{...ctx,version:2}};
  const legacy=entries=>entries.map(({ref,label,actions})=>({
    ref,label,actions:actions.filter(action=>legacyControlActions.has(action))
  })).filter(entry=>entry.actions.length);
  return {...snapshot,controlContext:{
    revision:ctx.revision,surface:ctx.surface,targets:legacy(ctx.targets),recent:legacy(ctx.recent)
  }};
}

// The pinned wire shape of `result.stoppedPassage` (windowsStoppedPassageSchema in d13ba155d): the stop's own ids, the
// element's id and a digest of its text. Never the page address, the text or the share grant. `source` is a document
// and revision stated by an authority; a web page has none, so it is never sent from here.
const wireLoad=/^[\u0021-\u007e]{1,64}$/,wireAnchor=/^[^\s\u0000-\u001f\u007f]{1,128}$/,wireDigest=/^[0-9a-f]{32}$/;
/** The reference a stop's receipt may carry, or `undefined`: anything that does not match this very stop, tab and
 *  session, or is not in the pinned shape, leaves the receipt exactly as it was. Nothing is read here. */
export function stoppedPassageWire(frame,sessionId,place,standing){
  const passage=place?.passage;
  if(!place||place.sessionId!==undefined&&place.sessionId!==sessionId||place.tabId!==frame.tabId||place.stopId!==frame.id||
     typeof place.motionId!=="string"||!uuid.test(place.motionId)||place.motionId===frame.id||
     typeof place.load!=="string"||!wireLoad.test(place.load)||
     typeof passage?.anchor?.id!=="string"||!wireAnchor.test(passage.anchor.id)||
     typeof passage.digest!=="string"||!wireDigest.test(passage.digest)||standing?.()!==true)return undefined;
  return {motionId:place.motionId,tabId:frame.tabId,load:place.load,anchor:{id:passage.anchor.id},digest:passage.digest};
}

const sameKeys=(value,keys)=>!!value&&typeof value==="object"&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
/** The owner's request to read a stopped passage again (`windowsPassageRequestSchema` in bd6e421bc), exactly: the frame's own
 *  id, tab, expiry and the grant of the share the stop was made under, and the stop's reference. No other key, no address,
 *  no text and no document source passes. `undefined` for anything else, so nothing is read for it. */
export function passageRequest(frame,now=Date.now()){
  const ref=frame?.reference;
  if(!sameKeys(frame,["id","kind","tabId","expiresAt","grant","reference"])||frame.kind!=="passage"||
     !sameKeys(ref,["sessionId","stopId","motionId","tabId","load","anchor","digest"])||!sameKeys(ref.anchor,["id"]))return undefined;
  if(![frame.id,frame.grant,ref.sessionId,ref.stopId,ref.motionId].every(id=>typeof id==="string"&&uuid.test(id))||
     typeof frame.tabId!=="string"||!/^web-[a-fA-F0-9-]{36}$/.test(frame.tabId)||ref.tabId!==frame.tabId||
     !Number.isSafeInteger(frame.expiresAt)||frame.expiresAt<=now||frame.expiresAt>now+30_000||
     typeof ref.load!=="string"||!wireLoad.test(ref.load)||typeof ref.anchor.id!=="string"||!wireAnchor.test(ref.anchor.id)||
     typeof ref.digest!=="string"||!wireDigest.test(ref.digest))return undefined;
  return frame;
}

const isV2OnlyCommand=cmd=>cmd&&(
  cmd.operation==="show-data"||
  (cmd.operation==="control"&&(!legacyControlActions.has(cmd.action)||!Object.keys(cmd).every(key=>legacyControlCommandKeys.has(key))))
);

/** `pc` is the PC host (`pc-host.mjs`): with it, this connection also announces the app as the host for PC commands. */
export function workspaceFeed(request,emit,runBrowser,sharedTab,pc,readPassage) {
  let connection;
  // A stop's place is good while the share it was made under is: a revoked or given-again grant, a share that ended
  // and a closed tab all end it. Only the stop's own compact record is held, never text, so no count limits it.
  const live=record=>sharedTab?.(record.tabId,record.grant)?.windowsTab.grant===record.grant;
  const prune=c=>{
    for(const [id,record] of c.stops)if(!live(record))c.stops.delete(id);
    for(const [tabId,record] of c.stopped)if(!live(record))c.stopped.delete(tabId);
  };
  const invalidate=c=>{
    if(c.pc){c.pc=false;pc?.detach();}
    c.session=null;c.registered=false;c.controlVersion=1;c.delivery=false;
    c.sessionAbort?.abort();c.sessionAbort=null;
    // The binding belongs to one workspace session; a new session negotiates its own.
    const navigations=c.ui?[...c.ui.pending.keys()]:[];clearTimeout(c.ui?.beat);c.ui=null;
    for(const id of navigations)emit({type:"ui-cancel",id});
    const cancelled=[...c.pending.keys()];c.pending.clear();
    for(const op of c.browserCalls.values())op.abort();c.browserCalls.clear();c.stopped?.clear();c.stops?.clear();
    for(const id of cancelled)emit({type:"cancel",id});
  };
  function stop(lease){
    if(!connection||lease!==undefined&&connection.lease!==lease)return;
    const c=connection;connection=undefined;clearTimeout(c.timer);c.abort.abort();invalidate(c);
  }
  async function sendReceipt(c,id,applied,reason,sessionId=c.session){
    if(!sessionId||c.session!==sessionId||connection!==c)return;
    await request("POST","/now/workspace/commands/"+id+"/ack",{sessionId,applied,...(!applied?{outcome:"refused",reason:reason||"This view is unavailable on Windows."}:{})},{},[],false,c.sessionAbort?.signal??c.abort.signal);
  }
  /** Offers the routes this app can apply to a backend that supports UI navigation. A backend that does not (404) or refuses leaves the app exactly as it was: no binding, no headers. */
  async function negotiateUi(c,sessionId){
    const capability={version:uiNavigationProtocolVersion,platform:"windows",deviceInstanceId:"win-"+c.lease.replaceAll("-","").slice(0,24),supportedRoutes:[...windowsUiRoutes],supportedCommands:["navigate"]};
    if(!isUiNavigationCapability(capability))return;
    try{
      const response=await request("POST","/ui-navigation/capabilities",{sessionId,capability},{},[404],false,c.sessionAbort?.signal??c.abort.signal);
      if(!response.ok)return;
      const answer=await response.json();
      if(connection!==c||c.session!==sessionId||answer?.negotiated!==true||answer.sessionId!==sessionId||answer.deviceInstanceId!==capability.deviceInstanceId||!isUiNavigationBindingToken(answer.bindingToken))return;
      c.ui={sessionId,device:capability.deviceInstanceId,binding:answer.bindingToken,sequence:0,version:0,live:false,route:undefined,queue:Promise.resolve(),pending:new Map(),seen:new Map()};
      emit({type:"ui-ready"});
    }catch{ /* No UI navigation on this connection. */ }
  }
  /** Writes in the order they were asked: a receipt is always on the server before the context that follows it, because any newer context cancels a pending command. */
  function uiWrite(ui,send){
    ui.queue=ui.queue.catch(()=>{}).then(send);
    return ui.queue;
  }
  async function uiReceipt(c,ui,commandId,outcome,appliedRoute,reason){
    const receipt={version:uiNavigationProtocolVersion,commandId,sessionId:ui.sessionId,deviceInstanceId:ui.device,outcome,...(appliedRoute?{appliedRoute}:{}),...(reason?{reason}:{}),receivedAt:new Date().toISOString()};
    if(!isUiNavigationReceipt(receipt)||(outcome==="applied"&&!windowsUiRoutes.includes(appliedRoute)))throw Error("Invalid navigation receipt.");
    await uiWrite(ui,async()=>{
      if(connection!==c||c.ui!==ui)return;
      await request("POST","/ui-navigation/receipt",receipt,{[uiNavigationHeaders.binding]:ui.binding},[404,409],false,c.sessionAbort?.signal??c.abort.signal);
    });
  }
  function uiCommand(c,data){
    const ui=c.ui;
    if(!ui||!isUiNavigationCommand(data)||data.action!=="navigate"||data.sessionId!==ui.sessionId||data.deviceInstanceId!==ui.device)return;
    const now=Date.now();
    if(data.expiresAt<=now||data.expiresAt>now+30_000)return;
    for(const [id,end] of ui.seen)if(end<=now)ui.seen.delete(id);
    if(ui.seen.has(data.commandId)||ui.seen.size>=128)return;
    ui.seen.set(data.commandId,data.expiresAt);
    if(!windowsUiRoutes.includes(data.route)){
      void uiReceipt(c,ui,data.commandId,"unsupported",undefined,"Jarvis Windows cannot open this page.").catch(()=>{});
      return;
    }
    ui.pending.set(data.commandId,data.expiresAt);
    emit({type:"ui-command",navigation:{commandId:data.commandId,route:data.route},expiresAt:data.expiresAt});
  }

  async function browserOperation(c, frame) {
    if(!runBrowser || !c.session || !uuid.test(frame?.id) || typeof frame?.tabId!=="string" ||
       !frame.tabId.startsWith("web-") || !uuid.test(frame.tabId.slice(4)) || !["open","inspect","act"].includes(frame.kind) ||
       !Number.isSafeInteger(frame.expiresAt) || frame.expiresAt<=Date.now() || frame.expiresAt>Date.now()+30_000) return;
    for(const [id,end] of c.seenBrowser)if(end<=Date.now())c.seenBrowser.delete(id);
    if(c.seenBrowser.has(frame.id)||c.seenBrowser.size>=128)return;
    const sessionId=c.session;
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort("expired"),frame.expiresAt-Date.now());
    c.seenBrowser.set(frame.id,frame.expiresAt);c.browserCalls.set(frame.id,controller);
    let result,success=false,reason="failed";
    const lifetime=c.sessionAbort.signal;
    let ended=false,accepted=false,sent=false,stoppedAt;
    const notifyEnded=()=>{
      if(!ended||!accepted||sent||lifetime.aborted||connection!==c||c.session!==sessionId)return;
      sent=true;
      void request("POST","/now/windows/browser/"+frame.id+"/scroll-ended",
        {sessionId,tabId:frame.tabId},{},[404,409],false,lifetime).catch(()=>{});
    };
    try {
      // Continuous reading can outlive its start receipt, but never its workspace session.
      result=await runBrowser(frame,AbortSignal.any([controller.signal,lifetime]),()=>{ended=true;notifyEnded();},place=>{stoppedAt=place;});
      success=!controller.signal.aborted;
      if(!success)reason=browserReason(undefined,controller.signal);
    } catch(error) { reason=browserReason(error,controller.signal); /* A fixed code: the website never supplies the receipt status or error text. */ }
    finally {clearTimeout(timeout);c.browserCalls.delete(frame.id);}
    if(lifetime.aborted||connection!==c||c.session!==sessionId)return;
    // A confirmed stop may name where it ended, as one optional reference inside `result`. It never decides the stop and
    // nothing is read for it: it comes from what this very stop already recorded, while its share still stands.
    let body=success?result:{reason};
    if(success&&frame.kind==="act"&&frame.input?.action==="scroll"&&frame.input.mode==="stop"&&result?.scrollState==="stopped"){
      const stoppedPassage=stoppedPassageWire(frame,sessionId,stoppedAt,()=>live({tabId:stoppedAt.tabId,grant:stoppedAt.grant}));
      if(stoppedPassage)body={...result,stoppedPassage};
    }
    // Every command gets a receipt, an expired or cancelled one too. The reason travels inside `result`, the one free field of the route; a server that already gave up answers 409.
    const receipt=await request("POST","/now/windows/browser/"+frame.id+"/receipt",
      {sessionId,tabId:frame.tabId,success,result:body},{},[409],false,lifetime);
    accepted=receipt.ok&&success&&frame.kind==="act"&&frame.input?.action==="scroll"&&
      frame.input.mode==="continuous"&&result?.scrollState==="running";
    notifyEnded();
    // Where a stop ended a motion is kept only once the server took that stop's receipt, in the session it was made in.
    // The record stays local: the receipt carried only its compact reference, and a new workspace session forgets it.
    if(receipt.ok&&success&&stoppedAt&&stoppedAt.tabId===frame.tabId&&stoppedAt.stopId===frame.id&&!lifetime.aborted&&connection===c&&c.session===sessionId&&live(stoppedAt)){
      const record={sessionId,...stoppedAt};
      c.stopped.set(frame.tabId,record);
      // The stops of this session stay findable by their own command, so a later stop on the same tab does not take a
      // passage away from whoever still refers to the earlier one, for as long as its share and session last.
      c.stops.set(frame.id,record);
      prune(c);
    }
  }
  /** The owner's request to carry one stopped passage out: a `windows-browser` frame of kind `passage`, answered once on the
   *  same receipt route. It runs beside the commands of the tab, never through them, so a stop is never held up by it and a
   *  motion that is running is never touched. The frame must be exactly the pinned one and name this session's own stop,
   *  its motion, load, anchor and digest and the grant that stop was made under. That grant must still be the live share
   *  before the read, after the awaited read and immediately before the receipt; the text sent is only what that one read
   *  returned. Anything else says `unavailable`, with no reason, and a cancel, an expiry or a session that ended says
   *  nothing at all. Nothing is retried, replayed, cached or logged. */
  async function passageOperation(c,data){
    const frame=passageRequest(data);
    if(!frame||!readPassage||!c.session)return;
    for(const [id,end] of c.seenBrowser)if(end<=Date.now())c.seenBrowser.delete(id);
    if(c.seenBrowser.has(frame.id)||c.seenBrowser.size>=128)return;
    const sessionId=c.session,ref=frame.reference,lifetime=c.sessionAbort.signal,controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort("expired"),frame.expiresAt-Date.now());
    c.seenBrowser.set(frame.id,frame.expiresAt);c.browserCalls.set(frame.id,controller);
    const signal=AbortSignal.any([controller.signal,lifetime]);
    const record=c.stops.get(ref.stopId);
    const asking=()=>!signal.aborted&&connection===c&&c.session===sessionId&&Date.now()<frame.expiresAt;
    const standing=()=>asking()&&ref.sessionId===sessionId&&!!record&&c.stops.get(ref.stopId)===record&&record.sessionId===sessionId&&
      record.tabId===ref.tabId&&record.stopId===ref.stopId&&record.motionId===ref.motionId&&record.grant===frame.grant&&
      record.load===ref.load&&record.passage?.anchor?.id===ref.anchor.id&&record.passage.digest===ref.digest&&live(record);
    try{
      let text;
      if(standing()){
        try{text=await readPassage(record.tabId,record);}catch{text=undefined;}
      }
      // A cancel, an expiry or a session that ended is not answered: the server has already given up on this command.
      if(!asking())return;
      const answer=typeof text==="string"&&text.length>0&&text.length<=4000&&standing()?{status:"resolved",text}:{status:"unavailable"};
      text=undefined;
      await request("POST","/now/windows/browser/"+frame.id+"/receipt",{sessionId,tabId:frame.tabId,success:true,result:answer},{},[409],false,signal);
    }catch{ /* The server's own limit turns a missing answer into unavailable; nothing is sent twice. */ }
    finally{clearTimeout(timeout);c.browserCalls.delete(frame.id);}
  }
  /** Reads one stop's passage if its share is still live, and hands it to `deliver` in the same step when one is given. */
  async function resolveStop(ref,deliver){
    const c=connection;
    if(!c?.session||!readPassage||![ref?.sessionId,ref?.tabId,ref?.motionId,ref?.stopId].every(v=>typeof v==="string")||
       ref.sessionId!==c.session||!uuid.test(ref.stopId)||!uuid.test(ref.motionId))return undefined;
    const record=c.stops.get(ref.stopId),lifetime=c.sessionAbort?.signal;
    if(!record||record.sessionId!==c.session||record.tabId!==ref.tabId||record.stopId!==ref.stopId||record.motionId!==ref.motionId||!record.passage)return undefined;
    // Authorized before anything is read: a share that is gone is never read, and its record goes.
    if(!live(record)){prune(c);return undefined;}
    let text;
    try{text=await readPassage(record.tabId,record);}catch{return undefined;}
    if(typeof text!=="string"||!text||connection!==c||c.session!==ref.sessionId||c.stops.get(ref.stopId)!==record||lifetime?.aborted||!live(record))return undefined;
    if(deliver){try{deliver(text);}catch{return undefined;}}
    return text;
  }
  async function listen(c){
    let ready=false;
    try{
      const response=await request("GET","/now/events",undefined,{Accept:"text/event-stream","x-jarvis-windows-client":c.lease,"x-jarvis-html-delivery":"1",...(runBrowser?{"x-jarvis-panel-browser":"1"}:{}),...(pc?{"x-jarvis-pc-host":"1"}:{})},[],true,c.abort.signal);
      for await(const {name,data} of readEvents(response.body,320*1024)){
        if(connection!==c)break;
        // Which tool ran and how it ended, for the Chat's sources and actions; the event's other handling below is unchanged.
        const step=name==="jarvis-activity"?toolStepEvent(data):null;
        if(step)emit({type:"tool_step",...step});
        const item=name==="jarvis-activity"?workItemEvent(data):null;
        if(item)emit({type:"work_item",...item});
        if(name==="workspace-ready"){
          if(!uuid.test(data?.sessionId))throw Error("Invalid workspace connection.");
          invalidate(c);
          c.voiceTab=data.windowsVoiceTab===true;
          c.session=data.sessionId;
          c.sessionAbort=new AbortController();
          c.controlVersion=data.windowsControlVersion===2?2:1;
          c.aware=data.windowsTurnOrigin===true;
          // Delivery identities are believed only after this very session said it negotiated them; an older server never does.
          c.delivery=data.htmlDelivery===true;
          c.host=typeof data.trustedBlobHost==="string"&&/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(data.trustedBlobHost)?data.trustedBlobHost:undefined;
          // An older backend does not say pcHost: then the app sends nothing as a PC host.
          if(pc&&data.pcHost===true){c.pc=true;pc.attach(c.session,(path,body)=>request("POST",path,body,{},[409],false,c.sessionAbort?.signal??c.abort.signal));}
          c.backoff=1000;ready=true;emit({type:"ready",trustedBlobHost:c.host,windowsTurnOrigin:c.aware,windowsVoiceTab:c.voiceTab,windowsControlVersion:c.controlVersion,htmlDelivery:c.delivery});
          void negotiateUi(c,c.session);
        }else if(name==="windows-map"&&c.session&&uuid.test(data?.lookupId)){
          emit({type:"map",id:data.lookupId});
        }else if(name==="mail_send_receipt"&&c.aware){
          // Only the content-free receipt crosses to the page; anything else on this event is dropped.
          const event=mailSendEvent(data);
          if(event)emit({type:"mail_send_receipt",accountId:event.accountId,receipt:event.receipt});
        }else if(name==="jarvis-activity"&&c.aware&&data?.toolName==="mail_send"){
          // A finished mail_send from Chat or Voice is a prompt to ask the service, never a source of receipts or ids.
          const event=mailToolEvent(data);
          if(event)emit({type:"mail_tool_finished",...event});
        }else if(name==="windows-browser"&&c.session&&c.aware){
          void (data?.kind==="passage"?passageOperation(c,data):browserOperation(c,data)).catch(()=>{});
        }else if(name==="pc-command"&&c.pc){
          pc.command(data);
        }else if(name==="pc-cancel"&&c.pc){
          pc.cancel(data?.id);
        }else if(name==="pc-voice-state"&&c.pc){
          pc.voiceState(data?.active===true);
        }else if(name==="windows-browser-cancel"){
          c.browserCalls.get(data?.id)?.abort("cancelled");
        }else if(name==="workspace-command"&&c.session){
          const cmd=data?.command, until=data?.expiresAt;
          if(!validId(cmd?.commandId)||!Number.isSafeInteger(until)||until<=Date.now())continue;
          if((c.controlVersion!==2&&isV2OnlyCommand(cmd))||!isWorkspaceCommand(cmd,c.host?{trustedBlobHost:c.host}:{})){
            await sendReceipt(c,cmd.commandId,false,"This command is unavailable on this version of Jarvis Windows.");continue;
          }
          for(const [id,end] of c.pending)if(end<=Date.now())c.pending.delete(id);
          // Receipts, cancellation and reconnect end pending work, but do not authorize replay.
          for(const [id,end] of c.seenCommands)if(end<=Date.now())c.seenCommands.delete(id);
          if(c.seenCommands.has(cmd.commandId))continue;
          c.seenCommands.set(cmd.commandId,until);
          if((cmd.operation==="create"||cmd.operation==="update"||cmd.operation==="context-panel")&&cmd.view?.renderer==="image"){
            for(const image of cmd.view.data.images)c.images.add(image.url);
            while(c.images.size>256)c.images.delete(c.images.values().next().value);
          }
          // A delivery identity rides beside the command, never inside it: it is passed on only for a document create or update on a session that negotiated it, and only in its exact shape. Otherwise the command applies as before and hides nothing.
          const delivery=commandDelivery(cmd,data.delivery,c.delivery);
          c.pending.set(cmd.commandId,until);emit({type:"command",command:cmd,expiresAt:until,...(delivery?{delivery}:{})});
        }else if(name==="ui-navigation-command"&&c.session){
          uiCommand(c,data);
        }else if(name==="ui-navigation-cancel"&&c.ui&&isUiNavigationCancelFrame(data)&&data.sessionId===c.ui.sessionId&&data.deviceInstanceId===c.ui.device){
          if(c.ui.pending.delete(data.commandId))emit({type:"ui-cancel",id:data.commandId});
        }else if(name==="workspace-cancel"&&validId(data?.commandId)){
          c.pending.delete(data.commandId);emit({type:"cancel",id:data.commandId});
        }else if(name==="jarvis-activity"&&["thinking","ended","failed","interrupted"].includes(data?.type)){
          emit({type:"conversation",started:data.source==="chat"&&data.type==="thinking"});
        }else if(["now","board","job","mode","mode_changed","settings_changed"].includes(name))emit({type:name.startsWith("mode")?"now":name});
      }
    }catch{ /* The owner expiry path disposes this connection. Recover network interruptions below. */ }
    if(connection!==c)return;
    invalidate(c);emit({type:"disconnected"});
    c.timer=setTimeout(()=>void listen(c),c.backoff);
    if(!ready)c.backoff=Math.min(c.backoff*2,30000);
  }
  /** Says what the app shows now (a contract route, or none for a page without one) and whether it is in front. */
  async function publishUi(lease,route,foreground){
    const c=connection,ui=c?.ui;
    if(!ui||c.lease!==lease||typeof foreground!=="boolean"||(route!==null&&!windowsUiRoutes.includes(route)))throw Error("Invalid navigation context.");
    if(route)ui.route=route;
    // A page without a route has no honest activeRoute; the server only reads it from a foreground context.
    const front=foreground&&route!==null;
    const version=++ui.version;
    ui.live=false;clearTimeout(ui.beat);
    await uiWrite(ui,async()=>{
      if(connection!==c||c.ui!==ui||ui.version!==version)return;
      const snapshot={version:uiNavigationProtocolVersion,sessionId:ui.sessionId,deviceInstanceId:ui.device,sequence:++ui.sequence,activeRoute:ui.route??"home",allowedCommands:["navigate"],rowRefs:[],foreground:front,capturedAt:new Date().toISOString()};
      if(!isUiNavigationContextSnapshot(snapshot))throw Error("Invalid navigation context.");
      // A newer context cancels any pending command on the server, so the app's own pending ones end too.
      for(const id of ui.pending.keys())emit({type:"ui-cancel",id});ui.pending.clear();
      await request("PUT","/ui-navigation/context",snapshot,{[uiNavigationHeaders.binding]:ui.binding},[],false,c.sessionAbort?.signal??c.abort.signal);
      if(c.ui!==ui||ui.version!==version)return;
      ui.live=front;
      // The server forgets a context after two minutes, so a page the owner stays on is confirmed again, but never while a command waits for its receipt.
      if(front){
        const again=()=>{
          if(c.ui!==ui||ui.version!==version)return;
          if(ui.pending.size){ui.beat=setTimeout(again,5_000);ui.beat.unref?.();return;}
          void publishUi(lease,route,true).catch(()=>{});
        };
        ui.beat=setTimeout(again,uiContextRepeat);ui.beat.unref?.();
      }
    });
  }
  return {
    start(lease){if(!uuid.test(lease))throw Error("Invalid connection lease.");if(connection?.lease===lease)return;stop();const c={lease,session:null,controlVersion:1,sessionAbort:null,pending:new Map(),seenCommands:new Map(),browserCalls:new Map(),seenBrowser:new Map(),stopped:new Map(),stops:new Map(),images:new Set(),abort:new AbortController(),backoff:1000};connection=c;void listen(c);},
    stop,
    permitsImage(url){return connection?.images.has(url)===true;},
    async publish(lease,snapshot,surface="desktop"){
      const c=connection;
      if(!c?.session||c.lease!==lease)throw Error("Workspace connection changed.");
      const controlVersion=c.controlVersion;
      const wire=prepareSnapshot(snapshot,controlVersion===2);
      if(!wire||!isWorkspaceSnapshot(wire)||wire.device?.kind!=="desktop")throw Error("Invalid workspace snapshot.");
      if(surface!=="widget"&&surface!=="desktop")throw Error("Invalid Windows surface.");
      const sessionId=c.session;
      const focused=wire.contextPanelOpen?wire.view?.focusedViewId:null;
      const tabId=typeof focused==="string"&&focused.startsWith("web-")&&uuid.test(focused.slice(4))&&wire.windows.some(w=>w.viewId===focused)?focused:null;
      c.context=tabId&&surface==="desktop"?{surface:"browser",tabId}:{surface};
      // Record the selection before waiting for a previous HTTP write. A Chat click behind
      // this IPC call must see this tab even on a slow connection.
      const version=(c.version??0)+1;
      c.version=version;
      const send=async()=>{
        if(connection!==c||c.session!==sessionId||c.controlVersion!==controlVersion)throw Error("Workspace connection changed.");
        if(c.version!==version)return;
        await request("POST","/now/workspace/state",{...wire,sessionId},c.aware?{"x-jarvis-windows-client":c.lease}:{},[],false,c.sessionAbort?.signal??c.abort.signal);
        if(connection===c&&c.session===sessionId)c.registered=true;
      };
      c.publishing=(c.publishing??Promise.resolve()).catch(()=>{}).then(send);
      await c.publishing;
    },
    captureOrigin(){
      const c=connection;
      if(!c?.aware||!c.session)throw Error("Windows is reconnecting. Try again when the workspace is ready.");
      const context=c.context;
      if(!context)throw Error("Windows is reconnecting. Try again when the workspace is ready.");
      const share=context.tabId?sharedTab?.(context.tabId):undefined;
      return {lease:c.lease,...context,...(share?{share}:{})};
    },
    voiceTabGrant(captured){
      if(!captured?.share)return undefined;
      if(connection?.lease!==captured.lease||!connection.voiceTab)
        throw Error("Voice sharing is unavailable. Stop sharing this tab to start a regular call.");
      return captured.share.windowsTab.grant;
    },
    /** The captured share's grant while that very grant is still live on this Windows client, for a server that takes
     *  a Voice tab; otherwise nothing, so a share that ended or was replaced is never handed to a Voice session. */
    liveGrant(captured){
      const grant=captured?.share?.windowsTab.grant;
      if(!grant||captured.surface!=="browser"||connection?.lease!==captured.lease||!connection.voiceTab)return undefined;
      return sharedTab?.(captured.tabId,grant)?.windowsTab.grant===grant?grant:undefined;
    },
    confirmShare(captured){
      if(!captured?.share)return;
      const grant=captured.share.windowsTab.grant;
      if(connection?.lease!==captured.lease||sharedTab?.(captured.tabId,grant)?.windowsTab.grant!==grant)
        throw Error("Sharing ended before this message was sent. Check the selected tab and try again.");
    },
    async resolveOrigin(captured){
      if(!captured)return undefined;
      const c=connection;
      if(!c||c.lease!==captured.lease)throw Error("The originating Windows app has closed.");
      await c.publishing;
      if(connection!==c||!c.session||!c.registered)throw Error("Windows is reconnecting. Try again when the workspace is ready.");
      return {sessionId:c.session,surface:captured.surface,...(captured.tabId?{tabId:captured.tabId}:{})};
    },
    publishUi,
    /** Where Dan's last stop ended a reading motion on this tab, in this workspace session: which session, which
     *  motion and stop commands, the address and load of the page, and the page's own anchor and a digest of its text.
     *  Nothing for another session, a tab with no stop, or a stop that was refused or whose receipt was not taken.
     *  Local only: no wire route carries it. */
    stoppedPassage(tabId){
      const c=connection;
      if(c?.session)prune(c);
      const record=c?.session?c.stopped.get(tabId):undefined;
      if(!record||record.sessionId!==c.session)return undefined;
      const {grant:_grant,...kept}=record;
      return structuredClone(kept);
    },
    /** Ends the records of stops whose share is gone. The app calls it when a share changes, so a closed tab or ended
     *  share leaves nothing behind; it is also done on every new stop and every lookup. */
    pruneStops(){if(connection?.session)prune(connection);},
    /** The text of the passage one accepted stop ended on, for the Windows session that made the stop and no other.
     *  `ref` names the stop the way the stop itself was named: `sessionId`, `tabId`, `motionId` (the start command) and
     *  `stopId`. It is looked up here, never guessed; then the tab, its original share grant, the address and load of
     *  the page, the anchor and the text digest are all checked again against the page (`resolvePassage`), and the
     *  session, the record and the grant once more after that read. The result is that verified text, or `undefined` for anything
     *  else (a stop with no passage, another session, a changed or reloaded page, a share that ended or was given again,
     *  a tab that went) without saying which. It never changes a stop, a motion or a receipt, and nothing it reads is
     *  kept, sent or logged. Local only: no wire route carries it. */
    resolveStoppedPassage:ref=>resolveStop(ref),
    /** The owner's request to carry one stop's passage into the conversation or draft that is open and authorized. The
     *  share is checked before anything is read, the verified text is read once, the share is checked again after it,
     *  and only then is `deliver(text)` called, in the same step, with nothing kept here. A share that ended, was given
     *  again or moved to another device before or during the read delivers nothing; one that ends after delivery does not
     *  take back text already handed over. Answers whether `deliver` was called. Never started by a stop. */
    async handOffStoppedPassage(ref,deliver){
      return typeof deliver==="function"&&await resolveStop(ref,deliver)!==undefined;
    },
    /** The receipt for one UI navigation command, for a command that is still pending. Nothing for an expired, cancelled or unknown one. */
    async receiptUi(lease,commandId,outcome,appliedRoute,reason){
      const c=connection,ui=c?.ui;
      if(!ui||c.lease!==lease||!validId(commandId)||!["applied","unsupported","unverified","stale","cancelled"].includes(outcome)||(reason!==undefined&&typeof reason!=="string"))throw Error("Invalid navigation receipt.");
      const until=ui.pending.get(commandId);
      if(!until||until<=Date.now())return;
      ui.pending.delete(commandId);
      await uiReceipt(c,ui,commandId,outcome,appliedRoute,reason?.slice(0,200));
    },
    /** The headers that bind a Chat turn to the page the owner is on: only on a negotiated connection whose last context said the app is in front. */
    async uiHeaders(captured){
      const c=connection;
      if(!c?.ui||!captured||captured.lease!==c.lease)return undefined;
      const ui=c.ui;
      await ui.queue.catch(()=>{});
      if(connection!==c||c.ui!==ui||!ui.live)return undefined;
      return {[uiNavigationHeaders.session]:ui.sessionId,[uiNavigationHeaders.device]:ui.device,[uiNavigationHeaders.binding]:ui.binding};
    },
    async ack(lease,id,applied,reason){
      const c=connection;
      if(!c||lease!==c.lease||!validId(id)||typeof applied!=="boolean"||(reason!==undefined&&(typeof reason!=="string"||reason.length>300)))throw Error("Invalid workspace receipt.");
      const until=c.pending.get(id);
      if(!until||until<=Date.now())return;
      const sessionId=c.session;
      c.pending.delete(id);
      await sendReceipt(c,id,applied,reason,sessionId);
    }
  };
}
