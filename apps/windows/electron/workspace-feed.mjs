import { isWorkspaceCommand, isWorkspaceSnapshot } from "@jarvis/contracts";
import { readEvents } from "./chat-transport.mjs";
import { browserReason } from "./browser-reasons.mjs";

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const validId=id=>typeof id==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(id);

/** `pc` is the PC host (`pc-host.mjs`): with it, this connection also announces the app as the host for PC commands. */
export function workspaceFeed(request,emit,runBrowser,sharedTab,pc) {
  let connection;
  const invalidate=c=>{if(c.pc){c.pc=false;pc?.detach();}c.session=null;c.registered=false;c.pending.clear();for(const op of c.browserCalls.values())op.abort();c.browserCalls.clear();c.seenBrowser.clear();};
  function stop(lease){
    if(!connection||lease!==undefined&&connection.lease!==lease)return;
    const c=connection;connection=undefined;clearTimeout(c.timer);c.abort.abort();invalidate(c);
  }
  async function sendReceipt(c,id,applied,reason){
    if(!c.session||connection!==c)return;
    await request("POST","/now/workspace/commands/"+id+"/ack",{sessionId:c.session,applied,...(!applied?{outcome:"refused",reason:reason||"This view is unavailable on Windows."}:{})},{},[],false,c.abort.signal);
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
    try {
      result=await runBrowser(frame,controller.signal);
      success=!controller.signal.aborted;
      if(!success)reason=browserReason(undefined,controller.signal);
    } catch(error) { reason=browserReason(error,controller.signal); /* A fixed code: the website never supplies the receipt status or error text. */ }
    finally {clearTimeout(timeout);c.browserCalls.delete(frame.id);}
    if(connection!==c||c.session!==sessionId)return;
    // Every command gets a receipt, an expired or cancelled one too. The reason travels inside `result`, the one free field of the route; a server that already gave up answers 409.
    await request("POST","/now/windows/browser/"+frame.id+"/receipt",
      {sessionId,tabId:frame.tabId,success,result:success?result:{reason}},{},[409],false,c.abort.signal);
  }
  async function listen(c){
    let ready=false;
    try{
      const response=await request("GET","/now/events",undefined,{Accept:"text/event-stream","x-jarvis-windows-client":c.lease,...(runBrowser?{"x-jarvis-panel-browser":"1"}:{}),...(pc?{"x-jarvis-pc-host":"1"}:{})},[],true,c.abort.signal);
      for await(const {name,data} of readEvents(response.body,320*1024)){
        if(connection!==c)break;
        if(name==="workspace-ready"){
          if(!uuid.test(data?.sessionId))throw Error("Invalid workspace connection.");
          invalidate(c);c.voiceTab=data.windowsVoiceTab===true;c.session=data.sessionId;c.aware=data.windowsTurnOrigin===true;c.host=typeof data.trustedBlobHost==="string"&&/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(data.trustedBlobHost)?data.trustedBlobHost:undefined;
          // An older backend does not say pcHost: then the app sends nothing as a PC host.
          if(pc&&data.pcHost===true){c.pc=true;pc.attach(c.session,(path,body)=>request("POST",path,body,{},[409],false,c.abort.signal));}
          c.backoff=1000;ready=true;emit({type:"ready",trustedBlobHost:c.host,windowsTurnOrigin:c.aware,windowsVoiceTab:c.voiceTab});
        }else if(name==="windows-map"&&c.session&&uuid.test(data?.lookupId)){
          emit({type:"map",id:data.lookupId});
        }else if(name==="windows-browser"&&c.session&&c.aware){
          void browserOperation(c,data).catch(()=>{});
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
          if(!isWorkspaceCommand(cmd,c.host?{trustedBlobHost:c.host}:{})){
            await sendReceipt(c,cmd.commandId,false,"This command is unavailable on this version of Jarvis Windows.");continue;
          }
          for(const [id,end] of c.pending)if(end<=Date.now())c.pending.delete(id);
          if(c.pending.has(cmd.commandId))continue;
          if((cmd.operation==="create"||cmd.operation==="update"||cmd.operation==="context-panel")&&cmd.view?.renderer==="image"){
            for(const image of cmd.view.data.images)c.images.add(image.url);
            while(c.images.size>256)c.images.delete(c.images.values().next().value);
          }
          c.pending.set(cmd.commandId,until);emit({type:"command",command:cmd,expiresAt:until});
        }else if(name==="workspace-cancel"&&validId(data?.commandId)){
          c.pending.delete(data.commandId);emit({type:"cancel",id:data.commandId});
        }else if(name==="jarvis-activity"&&["thinking","ended","failed","interrupted"].includes(data?.type)){
          emit({type:"conversation",started:data.source==="chat"&&data.type==="thinking"});
        }else if(["now","board","job","mode","mode_changed"].includes(name))emit({type:name.startsWith("mode")?"now":name});
      }
    }catch{ /* The owner expiry path disposes this connection. Recover network interruptions below. */ }
    if(connection!==c)return;
    invalidate(c);emit({type:"disconnected"});
    c.timer=setTimeout(()=>void listen(c),c.backoff);
    if(!ready)c.backoff=Math.min(c.backoff*2,30000);
  }
  return {
    start(lease){if(!uuid.test(lease))throw Error("Invalid connection lease.");if(connection?.lease===lease)return;stop();const c={lease,session:null,pending:new Map(),browserCalls:new Map(),seenBrowser:new Map(),images:new Set(),abort:new AbortController(),backoff:1000};connection=c;void listen(c);},
    stop,
    permitsImage(url){return connection?.images.has(url)===true;},
    async publish(lease,snapshot,surface="desktop"){
      const c=connection;
      if(!c?.session||c.lease!==lease)throw Error("Workspace connection changed.");
      if(!isWorkspaceSnapshot(snapshot)||snapshot.device?.kind!=="desktop")throw Error("Invalid workspace snapshot.");
      if(surface!=="widget"&&surface!=="desktop")throw Error("Invalid Windows surface.");
      const sessionId=c.session;
      const focused=snapshot.contextPanelOpen?snapshot.view?.focusedViewId:null;
      const tabId=typeof focused==="string"&&focused.startsWith("web-")&&uuid.test(focused.slice(4))&&snapshot.windows.some(w=>w.viewId===focused)?focused:null;
      c.context=tabId&&surface==="desktop"?{surface:"browser",tabId}:{surface};
      // Record the selection before waiting for a previous HTTP write. A Chat click behind
      // this IPC call must see this tab even on a slow connection.
      const version=(c.version??0)+1;
      c.version=version;
      const send=async()=>{
        if(connection!==c||c.session!==sessionId)throw Error("Workspace connection changed.");
        if(c.version!==version)return;
        await request("POST","/now/workspace/state",{...snapshot,sessionId},c.aware?{"x-jarvis-windows-client":c.lease}:{},[],false,c.abort.signal);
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
    async ack(lease,id,applied,reason){
      const c=connection;
      if(!c||lease!==c.lease||!validId(id)||typeof applied!=="boolean"||(reason!==undefined&&(typeof reason!=="string"||reason.length>300)))throw Error("Invalid workspace receipt.");
      const until=c.pending.get(id);
      if(!until||until<=Date.now())return;
      await sendReceipt(c,id,applied,reason);c.pending.delete(id);
    }
  };
}
