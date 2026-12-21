import { inspectOrFollow, readStoppedPassage, stopReadingScript, verifyStoppedPassage } from "./panel-reading.mjs";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { externalWebUrl } from "../shared/markdown-links.mjs";
import { restartGate, startBrowserHost } from "./browser-host.mjs";

import { tabLanes } from "./browser-reasons.mjs";
const tabPattern = /^web-[a-f0-9-]{36}$/i;
const goneText = "This tab stopped responding. Enter its address to reopen it.";

/** The pane's place in the window in DIPs: the renderer's CSS pixels times the app zoom, cut to the window. The
 *  edges stay unrounded until `pixelBounds`. */
export function fitPanelBounds(rect, size, zoom=1) {
  if (!rect || ![rect.x,rect.y,rect.width,rect.height].every(Number.isFinite) || !(zoom>0)) return null;
  const x=Math.max(0,rect.x*zoom),y=Math.max(0,rect.y*zoom);
  const right=Math.min(size[0],(rect.x+rect.width)*zoom),bottom=Math.min(size[1],(rect.y+rect.height)*zoom);
  return right-x>=1 && bottom-y>=1 ? {x,y,width:right-x,height:bottom-y} : null;
}

/** DIPs to the window's physical pixels. `scale` is Electron's for the window's display; it includes the Windows
 *  text size, which the display's DPI alone does not. Each edge is rounded, so two panes side by side meet exactly. */
export function pixelBounds(bounds, scale) {
  const s=scale>0&&Number.isFinite(scale)?scale:1;
  const x=Math.round(bounds.x*s),y=Math.round(bounds.y*s);
  return {x,y,width:Math.max(1,Math.round((bounds.x+bounds.width)*s)-x),height:Math.max(1,Math.round((bounds.y+bounds.height)*s)-y)};
}

/** The browsing profile: a folder per signed-in account that keeps sign-ins and saved passwords, or a throwaway
 *  InPrivate folder without an account. */
export function browserProfile(root, key) {
  return typeof key==="string"&&/^[a-z0-9-]{1,128}$/i.test(key)
    ? {dir:join(root,key),remember:true}
    : {dir:join(root,"temp-"+randomUUID()),remember:false};
}

const helperErrors={url:"Enter an HTTP or HTTPS address.",load:"The browser could not load this address.",full:"Close a browser tab to open another."};
const plain=error=>Error(helperErrors[error?.code]??error?.message??"The browser could not do that.");

/** `onShareChange` hears that a tab's share began or ended, so a live Voice call can update what its server holds. */
export function registerPanelBrowser({window,owns,allowed,ipcMain,userData,profile=()=>null,scale=()=>1,startHost=startBrowserHost,gate=restartGate(),onShareChange=()=>{}}) {
  const tabs=new Map();
  const awaitingView=new Map();
  const root=join(userData,"browser");
  let host,current,idle;
  const send=(value)=>{if(!window.isDestroyed())window.webContents.send("panel:state",value);};
  // Electron believes its page already has the keyboard, so its own focus call does nothing; the helper hands the keyboard back first.
  const focusApp=()=>{
    const app=()=>{if(!window.isDestroyed())window.webContents.focus();};
    if(host?.alive)void host.request("release").catch(()=>{}).then(app);else app();
  };
  // A tab is another program's window inside ours, so Windows leaves the keyboard with it when the owner clicks in
  // the app (the composer, a menu). A click in the app's own page takes the keyboard back.
  window.webContents.on?.("input-event",(_event,input)=>{if(input.type==="mouseDown"&&tabs.size){for(const tab of tabs.values())tab.focused=false;focusApp();}});
  // Throwaway folders left by an earlier run.
  void readdir(root).then(names=>Promise.all(names.filter(n=>n.startsWith("temp-")).map(n=>rm(join(root,n),{recursive:true,force:true})))).catch(()=>{});

  function parentHandle(){
    const handle=window.getNativeWindowHandle();
    return (handle.length===8?handle.readBigUInt64LE(0):BigInt(handle.readUInt32LE(0))).toString();
  }
  function ensureHost(){
    clearTimeout(idle);
    if(host?.alive)return host;
    const wait=gate.wait();
    if(wait>0)throw Error("The browser keeps stopping. Try again in a minute.");
    current??=browserProfile(root,profile());
    // A sign-out whose browsing data could not be deleted at once finishes here, before anything can read it.
    const marker=current.dir+".clear";
    if(existsSync(marker)){
      try{rmSync(current.dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});rmSync(marker,{force:true});}
      catch{throw Error("The browser is still clearing the last sign-in. Try again in a moment.");}
    }
    mkdirSync(current.dir,{recursive:true});
    const started=startHost({parent:parentHandle(),profile:current.dir,remember:current.remember,
      onEvent:event=>{if(host===started)onEvent(started,event);},
      onExit:({started:wasReady,message})=>{
        if(host!==started)return;
        // Only a crash counts towards the restart limit; a helper that cannot start says why every time.
        host=undefined;if(wasReady)gate.failed();
        for(const [id,tab] of [...tabs])if(tab.host===started){close(id);send({id,error:wasReady?goneText:message});}
      }});
    host=started;
    return started;
  }
  function stopHost(){
    const previous=host;host=undefined;
    return previous?previous.stop():Promise.resolve();
  }
  function add(id,h,start){
    const tab={id,host:h,attached:false,focused:false,bounds:null,error:"",grant:null,url:"",title:"",back:false,forward:false,loading:false,readable:false};
    tabs.set(id,tab);
    tab.ready=h.ready.then(start).catch(error=>{
      if(tabs.get(id)===tab){close(id);send({id,error:plain(error).message});}
      throw plain(error);
    });
    tab.ready.catch(()=>{});
    return tab;
  }
  function create(id){
    if(tabs.size>=16)throw Error("Close a browser tab to open another.");
    const h=ensureHost();
    return add(id,h,()=>h.request("create",{tab:id}));
  }
  /** Sends one operation for a tab once the helper made it. */
  async function op(tab,name,fields={},timeout){
    await tab.ready;
    try{return await tab.host.request(name,{...fields,tab:tab.id},timeout);}catch(error){throw plain(error);}
  }
  const publish=(id,tab)=>send({id,shared:!!tab.grant,url:tab.url,title:tab.title,back:tab.back,forward:tab.forward,loading:tab.loading,error:tab.error});
  // A page animation runs in the isolated WebView world after its start receipt.
  // Keep the originating signal alive and cancel it even without another model turn.
  function stopMotion(tab,notify=true){
    if(!tab.motion)return;
    const {signal,cancel,onEnded}=tab.motion;
    tab.motion=null;
    signal.removeEventListener("abort",cancel);
    onEnded?.();
    if(notify&&tab.host.alive)void op(tab,"evaluate",{script:stopReadingScript}).catch(()=>{});
  }
  function hide(tab){
    stopMotion(tab);
    if(!tab.attached)return;
    tab.attached=false;
    void op(tab,"hide").catch(()=>{});
    // A hidden page must not keep the keyboard.
    if(tab.focused){tab.focused=false;focusApp();}
  }
  function close(id){
    const tab=tabs.get(id);if(!tab)return;
    stopMotion(tab);
    awaitingView.get(id)?.(false);
    tab.shareLife?.abort();
    tabs.delete(id);
    if(tab.grant){send({id,shared:false});onShareChange();}
    if(tab.host.alive)void tab.ready.then(()=>tab.host.request("close",{tab:id})).catch(()=>{});
    if(tab.focused)focusApp();
    // An idle helper holds a WebView2 browser process; it starts again with the next tab.
    if(!tabs.size){clearTimeout(idle);idle=setTimeout(()=>{if(!tabs.size)void stopHost();},120000);idle.unref?.();}
  }
  function reset(preserve=false){
    for(const id of [...tabs.keys()])close(id);
    clearTimeout(idle);
    // A sign-out deletes the account's browsing data even when the pane was not opened in this run.
    const previous=current??(preserve?undefined:browserProfile(root,profile()));current=undefined;
    const stopped=stopHost();
    if(!previous||preserve&&previous.remember)return stopped;
    const marker=previous.dir+".clear";
    if(previous.remember)try{mkdirSync(root,{recursive:true});writeFileSync(marker,"");}catch{/* The folder is deleted below anyway. */}
    return stopped.then(()=>rm(previous.dir,{recursive:true,force:true,maxRetries:10,retryDelay:300})).then(()=>rm(marker,{force:true})).catch(()=>{});
  }
  function onEvent(h,event){
    if(event.type==="popup"){popup(h,event);return;}
    const id=event.tab,tab=typeof id==="string"?tabs.get(id):undefined;
    if(!tab||tab.host!==h)return;
    if(event.type==="icon"){
      const png=event.png;
      if(typeof png==="string"&&png.length<=21848&&(!png||/^iVBORw0KGgo[a-zA-Z0-9+/]*={0,2}$/.test(png)))send({id,favicon:png});
    }else if(event.type==="state"){
      if(event.url!==tab.url){
        stopMotion(tab);
        tab.lastSharedRead=tab.readingStart=undefined;
      }
      tab.url=typeof event.url==="string"?event.url.slice(0,8192):"";
      tab.title=typeof event.title==="string"?event.title.slice(0,1000):"";
      tab.back=event.back===true;tab.forward=event.forward===true;tab.loading=event.loading===true;tab.readable=event.readable===true;
      publish(id,tab);
    }else if(event.type==="failed"){tab.readable=false;tab.error="This page could not be loaded.";publish(id,tab);}
    else if(event.type==="focus"){tab.focused=event.focused===true;if(tab.focused&&tab.attached)send({id,focused:true});}
    else if(event.type==="focus-out")focusApp();
    else if(event.type==="closing"){close(id);send({id,closed:true});}
    else if(event.type==="gone"){close(id);send({id,error:goneText});}
  }
  // A page's new window (a link with a target, or a sign-in popup) opens as a tab. The tab's WebView2 becomes the
  // page's new window, so a sign-in popup keeps `window.opener` and can report back to the page that opened it.
  function popup(h,event){
    const request=event.request,opener=tabs.get(event.tab),url=externalWebUrl(event.url);
    if(!Number.isSafeInteger(request))return;
    if(!opener||opener.host!==h||!opener.attached||!allowed()||!url||event.user!==true||tabs.size>=16){
      void h.request("refuse",{request}).catch(()=>{});return;
    }
    const id="web-"+randomUUID();
    add(id,h,()=>h.request("adopt",{tab:id,request}));
    send({id,openUrl:url});
  }
  const place=tab=>op(tab,"bounds",pixelBounds(tab.bounds,scale()));
  function relayout(){
    for(const tab of tabs.values())if(tab.attached&&tab.bounds)void place(tab).catch(()=>{});
  }
  // A move to a screen with another scale changes the window's pixels but not the pane's DIPs.
  window.on?.("moved",relayout);
  const lanes=tabLanes();
  const ended=signal=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(Error("The browser operation expired.")),{once:true}));
  /** One command from the server. The commands of a tab run one at a time, in the order they came. */
  async function runDecision(command, signal, onEnded, onStopped) {
    const {tabId:id} = command;
    if (!tabPattern.test(id) || Date.now() >= command.expiresAt || signal.aborted) throw Error("The browser operation expired.");
    // Refused at once, before anything is started: there is no pane in the widget, and no room past the tab limit.
    if(command.kind==="open"){
      if(!allowed())throw Error("Open the full Jarvis window to browse.");
      if(command.create&&tabs.size>=16&&!tabs.has(id))throw Error("Close a browser tab to open another.");
    }
    const scroll=command.kind==="act"&&command.input?.action==="scroll";
    const tabAtRequest=tabs.get(id);
    if(scroll&&command.input.mode==="stop"){
      // Stop must not wait behind an inspection or start a previously queued animation.
      if(!command.grant||tabAtRequest?.grant!==command.grant)throw Error("Sharing ended for this tab.");
      if(command.input.tabId!==id||!/^[a-f0-9-]{36}$/i.test(command.input.snapshotId)||
         command.input.direction!==undefined||command.input.elementIndex!==undefined)throw Error("Invalid page action.");
      // The page consumes its snapshot on act. Retain the last shared read and
      // the reading session's start reference so stop never needs another read.
      if(command.input.snapshotId!==tabAtRequest.lastSharedRead&&command.input.snapshotId!==tabAtRequest.readingStart)
        throw Error("The page changed.");
      tabAtRequest.stopEpoch=(tabAtRequest.stopEpoch??0)+1;
      return decide(command,signal,signal,undefined,onStopped);
    }
    const epoch=tabAtRequest?.stopEpoch;
    // Until it is confirmed or refused, a start is one an owner Stop cancels (see `readOrAct`), also while it waits in the line.
    const starting=scroll&&command.input.mode==="continuous"&&command.grant?tabAtRequest:undefined, startKey=Symbol();
    if(starting)(starting.starts??=new Map()).set(startKey,command.grant);
    const run=lanes(id,command.kind==="open",signal,async replaced=>{
      if(scroll&&command.input.mode==="continuous"&&epoch!==tabAtRequest?.stopEpoch)throw Error("The browser operation expired.");
      // Send only a status for this pane. Never echo the instruction, input, or page data to the UI.
      const result=decide(command,signal,replaced,onEnded);
      const tab=tabs.get(id);
      if(!tab||command.grant&&command.grant!==tab.grant)return result;
      const token=Symbol();
      tab.operation=token;
      send({id,operation:command.kind==="inspect"?"Reading":command.kind==="act"?"Interacting":"Opening"});
      try{return await result;}
      finally{
        if(tabs.get(id)===tab&&tab.operation===token){tab.operation=null;send({id,operation:""});}
      }
    });
    return starting?run.finally(()=>starting.starts.delete(startKey)):run;
  }
  /** Waits until the renderer has placed the tab in the pane. With a token, only bounds the renderer sent for that
   *  reveal count, so a placement from before it (a pane that was already closing) cannot stand in for it. */
  function awaitView(id,signal,expiresAt,token,announce){
    let finish=()=>{};
    const shown=new Promise(resolve=>{
      finish=(value,seen)=>{
        if(value&&token&&seen!==token)return;
        if(awaitingView.get(id)!==finish)return;
        awaitingView.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort",cancel);
        resolve(value);
      };
      const cancel=()=>finish(false);
      const timer=setTimeout(cancel,Math.min(8000,Math.max(0,expiresAt-Date.now())));
      awaitingView.set(id,finish);
      signal.addEventListener("abort",cancel,{once:true});
      if(signal.aborted)cancel();else announce();
    });
    return {shown,cancel:()=>finish(false)};
  }
  async function decide(command, signal, replaced, onEnded, onStopped) {
    const {tabId:id} = command;
    if (Date.now() >= command.expiresAt) throw Error("The browser operation expired.");
    let tab=tabs.get(id);
    if(command.grant && tab?.grant!==command.grant)throw Error("Sharing ended for this tab.");
    if(command.grant)signal=AbortSignal.any([signal,tab.shareLife.signal]);
    if(command.kind==="open") {
      const url=externalWebUrl(command.url);
      if(!url)throw Error("Invalid browser address.");
      if(tab&&!command.create)stopMotion(tab);
      if(command.create) {
        if(tab)throw Error("Tab already exists.");
        tab=create(id);
        const shown=await awaitView(id,signal,command.expiresAt,null,()=>send({id,openUrl:url})).shown;
        if(!shown){close(id);send({id,closed:true});throw Error("The browser pane did not open.");}
        return navigateShown(id,tab,url,command,signal,replaced,null);
      }
      // An existing tab, also a blank or hidden one, is brought into view first: the pane opens on it from any page,
      // in place of a result, and the address bar drops a draft or an old error. The tab, its history and its share stay.
      if(!tab)throw Error("The originating tab is unavailable.");
      const token=randomUUID(),view=awaitView(id,AbortSignal.any([signal,replaced]),command.expiresAt,token,()=>send({id,reveal:token,revealUrl:url}));
      try{
        // A tab already in view is navigated at once; it still has to be in view, or come back into view, before success.
        if(!tab.attached&&!await view.shown)throw Error(tabs.get(id)===tab?"The browser pane did not open.":"The originating tab is unavailable.");
        view.cancel();
        return await navigateShown(id,tab,url,command,signal,replaced,token);
      }catch(error){
        // Nothing is closed. The pane shows the tab as it really is again, unless a newer address now owns it.
        if(tabs.get(id)===tab&&!replaced.aborted)publish(id,tab);
        throw replaced.aborted?Error("A newer address replaced this one."):error;
      }finally{view.cancel();}
    }
    if(!tab || !allowed())throw Error("The originating tab is unavailable.");
    return readOrAct(id,tab,command,signal,onEnded,onStopped);
  }
  /** Navigates a tab that is in the pane, once, and succeeds only when the page loaded in that same tab and the tab is
   *  still in the pane then. `token` is the reveal's, or null for a tab this command created. */
  async function navigateShown(id,tab,url,command,signal,replaced,token){
    const live=()=>tabs.get(id)===tab && allowed() && !signal.aborted && !replaced.aborted && Date.now()<command.expiresAt;
    if(!live() || !tab.attached)throw Error("The originating tab is unavailable.");
    // An earlier page that failed to load must not keep the pane on its error.
    tab.error="";
    const loaded=op(tab,"navigate",{url,wait:true},30000);
    loaded.catch(()=>{});
    // The wait ends with the command (expired, cancelled, sharing ended) or when a newer open takes the tab; the page itself may still finish loading.
    await Promise.race([loaded,ended(signal),new Promise((_,reject)=>replaced.addEventListener("abort",()=>reject(Error("A newer address replaced this one.")),{once:true}))]);
    signal.throwIfAborted();
    if(tabs.get(id)!==tab)throw Error("The originating tab is unavailable.");
    // An earlier placement is not enough: the owner may have left the pane while the page loaded. A pane that is only
    // placing the tab again (its address changed) gets a moment, within the command's time.
    if(!tab.attached&&!await awaitView(id,AbortSignal.any([signal,replaced]),Math.min(command.expiresAt,Date.now()+1000),token,()=>{}).shown){
      signal.throwIfAborted();
      throw Error(tabs.get(id)===tab?"The browser pane did not open.":"The originating tab is unavailable.");
    }
    signal.throwIfAborted();
    if(!live() || !tab.attached)throw Error("The originating tab is unavailable.");
    return {tabId:id};
  }
  async function readOrAct(id,tab,command,signal,onEnded,onStopped){
    const sameAddress=(a,b)=>{try{return new URL(a).href===new URL(b).href;}catch{return false;}};
    const scroll=command.kind==="act"&&command.input?.action==="scroll";
    const continuous=scroll&&command.input.mode==="continuous", stopping=scroll&&command.input.mode==="stop";
    const epoch=tab.stopEpoch;
    // Besides a motion that is running, a stop cancels the starts of this share that were sent and are not confirmed yet.
    // This runs in the same turn as the stop's check, so no start can finish in between; each is cancelled once.
    let cancelsStart=false;
    if(stopping&&tab.starts)for(const [token,grant] of tab.starts)if(grant===command.grant){tab.starts.delete(token);cancelsStart=true;}
    if(continuous&&(!command.grant||!tab.attached))throw Error("Sharing ended for this tab.");
    if(command.kind==="act"&&!(scroll&&command.input.mode==="stop"))stopMotion(tab);
    // A page still loading subresources is read once its main document is ready, within the time the command has.
    while(!stopping&&tab.loading&&!tab.readable&&tabs.get(id)===tab&&!signal.aborted&&Date.now()<command.expiresAt-1500)await new Promise(resolve=>setTimeout(resolve,100));
    const page={url:()=>tabs.get(id)===tab?tab.url:"",closed:()=>tabs.get(id)!==tab,
      evaluate:script=>op(tab,"evaluate",{script},10000),load:url=>op(tab,"navigate",{url,wait:true},30000),
      input:events=>op(tab,"input",{events},10000)};
    signal.throwIfAborted();
    if(continuous&&!tab.attached)throw Error("The originating tab is unavailable.");
    // An owner Stop that came after this start was sent wins: the start is refused as expired, which clears nothing the broker keeps.
    if(continuous&&epoch!==tab.stopEpoch)throw Error("The browser operation expired.");
    const previous=tab.motion;
    if(scroll&&command.input.mode!=="stop"){
      const cancel=()=>stopMotion(tab);
      // `acked` is set once the page has confirmed the start; a stop names a motion only after that.
      tab.motion={signal,cancel,id:command.id,continuous,snapshot:continuous?command.input.snapshotId:"",acked:false};
      signal.addEventListener("abort",cancel,{once:true});
    }
    let keep=false,stopped;
    try{
      const result=await inspectOrFollow(id,page,command,signal,stopping?found=>{stopped=found;}:undefined,cancelsStart);
      signal.throwIfAborted();
      if(command.kind==="inspect"&&command.grant&&command.grant===tab.grant){
        tab.lastSharedRead=result.snapshotId;
      }
      // The place of this stop is only reported while the tab, the share and its address are still the ones it was read in.
      const place=stopped&&tabs.get(id)===tab&&tab.grant===command.grant&&allowed()&&sameAddress(stopped.url,tab.url)?
        {url:stopped.url,load:stopped.load,passage:stopped.passage}:undefined;
      // The stop is credited whatever it cancelled, but it names a motion only when it cancelled the one that was
      // confirmed here and had moved the page. A start still waiting for its first movement is never named.
      const named=!!stopped&&stopped.began&&previous?.continuous&&previous.acked&&previous.snapshot===stopped.started;
      if(stopping&&previous===tab.motion)stopMotion(tab,false);
      if(place&&named&&typeof onStopped==="function")onStopped({tabId:id,motionId:previous.id,stopId:command.id,grant:command.grant,...place});
      if(tabs.get(id)!==tab||!allowed()||continuous&&(!tab.motion||epoch!==tab.stopEpoch))throw Error("The originating tab is unavailable.");
      keep=continuous;
      if(continuous){
        tab.readingStart=command.input.snapshotId;
        // One awaited promise in the existing isolated world. A stop before
        // attachment has already removed the session. Never poll page state.
        const motion=tab.motion;
        motion.acked=true;
        motion.onEnded=onEnded;
        const script="(()=>{const s=globalThis.jarvisReadingScroll;return s?.snapshotId==="+JSON.stringify(tab.readingStart)+"?s.ended:true;})()";
        void op(tab,"evaluate",{script},24*60*60*1000).then(()=>{
          if(tab.motion===motion)stopMotion(tab,false);
        },()=>{
          if(tab.motion===motion)stopMotion(tab);
        });
      }
      return result;
    }catch(error){
      // A start the owner's Stop cancelled before its first movement ends as expired, not as unavailable.
      if(continuous&&epoch!==tab.stopEpoch&&!signal.aborted)throw Error("The browser operation expired.");
      throw error;
    }finally{
      if(tab.motion?.signal===signal&&!keep)stopMotion(tab,continuous);
    }
  }
  /** Whether the passage a stop recorded is still there, for the one tab it was recorded on: "current", "changed",
   *  "no-passage" or "unavailable" (see `verifyStoppedPassage`). A hidden, closed or unshared tab is unavailable. */
  async function verifyPassage(id,record){
    const tab=typeof id==="string"?tabs.get(id):undefined;
    if(!tab||!allowed()||!tab.grant||!tab.attached||record?.tabId!==id)return "unavailable";
    const grant=tab.grant;
    const page={url:()=>tabs.get(id)===tab?tab.url:"",closed:()=>tabs.get(id)!==tab||tab.grant!==grant,
      evaluate:script=>op(tab,"evaluate",{script},10000)};
    return verifyStoppedPassage(page,record);
  }
  /** The text of the passage a stop recorded, only while everything it was recorded under still stands: this tab, shown
   *  in the pane, under the very share grant the stop was made with (a new grant, even for the same tab, is another
   *  share), at the same address and load of the page, with the same anchor and text digest. All of it is checked again
   *  after the page answered, and the text returned is the one the answer carried. Anything else is `undefined`, with no
   *  reason: what failed is not told, and neither text nor address is kept or logged here. */
  async function resolvePassage(id,record){
    const tab=typeof id==="string"?tabs.get(id):undefined;
    const standing=()=>tabs.get(id)===tab&&allowed()&&tab.attached&&!!tab.grant&&tab.grant===record.grant&&!tab.shareLife?.signal.aborted;
    if(!tab||record?.tabId!==id||typeof record.grant!=="string"||!record.passage||!standing())return undefined;
    const page={url:()=>tabs.get(id)===tab?tab.url:"",closed:()=>!standing(),
      evaluate:script=>op(tab,"evaluate",{script},10000)};
    const read=await readStoppedPassage(page,record);
    return read.state==="current"&&standing()?read.text:undefined;
  }
  ipcMain.handle("panel:browser",async(event,id,action,value)=>{
    if(!owns(event)||typeof id!=="string"||!tabPattern.test(id))throw Error("Invalid browser tab.");
    if(action==="close"){close(id);return;}
    let tab=tabs.get(id);
    if(action==="hide"){if(tab)hide(tab);return;}
    if(!allowed()&&!(action==="share"&&value===false))throw Error("Open desktop Chat to browse.");
    if(action==="share"){
      if(!tab || value&&!tab.attached || typeof value!=="boolean")throw Error("Open this tab to share it.");
      stopMotion(tab);
      tab.shareLife?.abort();
      tab.lastSharedRead=tab.readingStart=undefined;
      tab.shareLife=value?new AbortController():null;
      tab.grant=value ? randomUUID() : null;
      send({id,shared:!!tab.grant});onShareChange();return;
    }
    if(action==="register"){if(!tab)create(id);return;}
    if(action==="navigate"){
      const url=externalWebUrl(value);if(!url)throw Error("Enter an HTTP or HTTPS address.");
      tab??=create(id);tab.error="";
      stopMotion(tab);
      await op(tab,"navigate",{url});
      return;
    }
    if(!tab)return;
    if(["back","forward","reload"].includes(action))stopMotion(tab);
    if(action==="bounds"){
      const bounds=fitPanelBounds(value,window.getContentSize(),window.webContents.getZoomFactor());
      if(!bounds){hide(tab);return;}
      tab.bounds=bounds;tab.attached=true;
      await place(tab);
      awaitingView.get(id)?.(true,typeof value?.reveal==="string"?value.reveal:undefined);
    }else if(action==="back"&&tab.back)await op(tab,"back");
    else if(action==="forward"&&tab.forward)await op(tab,"forward");
    else if(action==="reload"){tab.error="";await op(tab,"reload");}
  });
  function sharedContext(id,expectedGrant){
    const tab=tabs.get(id);
    if(!tab?.grant||!allowed())return undefined;
    if(expectedGrant?expectedGrant!==tab.grant:!tab.attached)return undefined;
    const url=externalWebUrl(tab.url);
    if(!url)return undefined;
    const title=tab.title.replace(/[\x00-\x1f\x7f-\x9f]/g," ").trim().slice(0,200)||new URL(url).hostname;
    return {screenDescription:"The owner shared the Jarvis panel tab on "+new URL(url).hostname+".",sharedWindowTitle:title,windowsTab:{id,grant:tab.grant}};
  }
  /** Ends one grant at once: what still runs under it stops, and a command that names it is refused. The tab stays
   *  shared, under a new grant, because Dan did not stop sharing it; only the holder of the old grant (a Voice call
   *  that moved to another tab or ended) loses it. */
  function revokeShare(id,grant){
    const tab=tabs.get(id);
    if(!tab?.grant||tab.grant!==grant)return;
    tab.shareLife.abort();
    tab.lastSharedRead=tab.readingStart=undefined;
    tab.shareLife=new AbortController();tab.grant=randomUUID();
  }
  /** Ends the helper when the app quits; a throwaway profile is deleted. */
  function shutdown(){
    clearTimeout(idle);
    const previous=current;
    void stopHost().then(()=>previous&&!previous.remember?rm(previous.dir,{recursive:true,force:true,maxRetries:5,retryDelay:200}):undefined).catch(()=>{});
  }
  return {reset,runDecision,verifyPassage,resolvePassage,sharedContext,revokeShare,shutdown,relayout,hideAll:()=>{for(const tab of tabs.values())hide(tab);}};
}
