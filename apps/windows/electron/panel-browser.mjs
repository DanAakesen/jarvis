import { inspectOrFollow } from "./panel-reading.mjs";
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

export function registerPanelBrowser({window,owns,allowed,ipcMain,userData,profile=()=>null,scale=()=>1,startHost=startBrowserHost,gate=restartGate()}) {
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
    const tab={id,host:h,attached:false,focused:false,bounds:null,error:"",grant:null,url:"",title:"",back:false,forward:false,loading:false};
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
  function hide(tab){
    if(!tab.attached)return;
    tab.attached=false;
    void op(tab,"hide").catch(()=>{});
    // A hidden page must not keep the keyboard.
    if(tab.focused){tab.focused=false;focusApp();}
  }
  function close(id){
    const tab=tabs.get(id);if(!tab)return;
    awaitingView.get(id)?.(false);
    tab.shareLife?.abort();
    if(tab.grant)send({id,shared:false});
    tabs.delete(id);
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
      tab.url=typeof event.url==="string"?event.url.slice(0,8192):"";
      tab.title=typeof event.title==="string"?event.title.slice(0,1000):"";
      tab.back=event.back===true;tab.forward=event.forward===true;tab.loading=event.loading===true;
      publish(id,tab);
    }else if(event.type==="failed"){tab.error="This page could not be loaded.";publish(id,tab);}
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
  async function runDecision(command, signal) {
    const {tabId:id} = command;
    if (!tabPattern.test(id) || Date.now() >= command.expiresAt || signal.aborted) throw Error("The browser operation expired.");
    // Refused at once, before anything is started: there is no pane in the widget, and no room past the tab limit.
    if(command.kind==="open"&&command.create){
      if(!allowed())throw Error("Open the full Jarvis window to browse.");
      if(tabs.size>=16&&!tabs.has(id))throw Error("Close a browser tab to open another.");
    }
    return lanes(id,command.kind==="open",signal,async replaced=>{
      // Send only a status for this pane. Never echo the instruction, input, or page data to the UI.
      const result=decide(command,signal,replaced);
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
  }
  async function decide(command, signal, replaced) {
    const {tabId:id} = command;
    if (Date.now() >= command.expiresAt) throw Error("The browser operation expired.");
    let tab=tabs.get(id);
    if(command.grant && tab?.grant!==command.grant)throw Error("Sharing ended for this tab.");
    if(command.grant)signal=AbortSignal.any([signal,tab.shareLife.signal]);
    if(command.kind==="open") {
      const url=externalWebUrl(command.url);
      if(!url)throw Error("Invalid browser address.");
      if(command.create) {
        if(tab)throw Error("Tab already exists.");
        tab=create(id);
        const shown=await new Promise(resolve=>{
          const finish=value=>{
            if(!awaitingView.delete(id))return;
            clearTimeout(timer);
            signal.removeEventListener("abort",cancel);
            resolve(value);
          };
          const cancel=()=>finish(false);
          const timer=setTimeout(cancel,Math.min(8000,Math.max(0,command.expiresAt-Date.now())));
          awaitingView.set(id,finish);
          signal.addEventListener("abort",cancel,{once:true});
          send({id,openUrl:url});
        });
        if(!shown){close(id);send({id,closed:true});throw Error("The browser pane did not open.");}
      }
      if(!tab || tabs.get(id)!==tab || !allowed() || signal.aborted || Date.now()>=command.expiresAt)throw Error("The originating tab is unavailable.");
      // An earlier page that failed to load must not keep the pane on its error.
      if(tab.error){tab.error="";publish(id,tab);}
      const loaded=op(tab,"navigate",{url,wait:true},30000);
      loaded.catch(()=>{});
      // The wait ends with the command (expired, cancelled, sharing ended) or when a newer open takes the tab; the page itself may still finish loading.
      await Promise.race([loaded,ended(signal),new Promise((_,reject)=>replaced.addEventListener("abort",()=>reject(Error("A newer address replaced this one.")),{once:true}))]);
      signal.throwIfAborted();
      return {tabId:id};
    }
    if(!tab || !allowed())throw Error("The originating tab is unavailable.");
    // A page still loading (the owner typed an address, a link was followed) is read when it has arrived, within the time the command has.
    while(tab.loading&&tabs.get(id)===tab&&!signal.aborted&&Date.now()<command.expiresAt-1500)await new Promise(resolve=>setTimeout(resolve,100));
    const page={url:()=>tabs.get(id)===tab?tab.url:"",closed:()=>tabs.get(id)!==tab,
      evaluate:script=>op(tab,"evaluate",{script},10000),load:url=>op(tab,"navigate",{url,wait:true},30000),
      input:events=>op(tab,"input",{events},10000)};
    const result=await inspectOrFollow(id,page,command,signal);
    signal.throwIfAborted();
    if(tabs.get(id)!==tab||!allowed())throw Error("The originating tab is unavailable.");
    return result;
  }
  ipcMain.handle("panel:browser",async(event,id,action,value)=>{
    if(!owns(event)||typeof id!=="string"||!tabPattern.test(id))throw Error("Invalid browser tab.");
    if(action==="close"){close(id);return;}
    let tab=tabs.get(id);
    if(action==="hide"){if(tab)hide(tab);return;}
    if(!allowed()&&!(action==="share"&&value===false))throw Error("Open desktop Chat to browse.");
    if(action==="share"){
      if(!tab || value&&!tab.attached || typeof value!=="boolean")throw Error("Open this tab to share it.");
      tab.shareLife?.abort();
      tab.shareLife=value?new AbortController():null;
      tab.grant=value ? randomUUID() : null;
      send({id,shared:!!tab.grant});return;
    }
    if(action==="register"){if(!tab)create(id);return;}
    if(action==="navigate"){
      const url=externalWebUrl(value);if(!url)throw Error("Enter an HTTP or HTTPS address.");
      tab??=create(id);tab.error="";
      await op(tab,"navigate",{url});
      return;
    }
    if(!tab)return;
    if(action==="bounds"){
      const bounds=fitPanelBounds(value,window.getContentSize(),window.webContents.getZoomFactor());
      if(!bounds){hide(tab);return;}
      tab.bounds=bounds;tab.attached=true;
      await place(tab);
      awaitingView.get(id)?.(true);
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
  /** Ends the helper when the app quits; a throwaway profile is deleted. */
  function shutdown(){
    clearTimeout(idle);
    const previous=current;
    void stopHost().then(()=>previous&&!previous.remember?rm(previous.dir,{recursive:true,force:true,maxRetries:5,retryDelay:200}):undefined).catch(()=>{});
  }
  return {reset,runDecision,sharedContext,shutdown,relayout,hideAll:()=>{for(const tab of tabs.values())hide(tab);}};
}
