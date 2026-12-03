import { openChromeHost } from "./chrome-host.mjs";
import { inspectOrFollow } from "./panel-reading.mjs";
import { randomUUID } from "node:crypto";
import { externalWebUrl } from "../shared/markdown-links.mjs";

export function fitPanelBounds(rect, size, zoom=1) {
  if (!rect || ![rect.x,rect.y,rect.width,rect.height].every(Number.isFinite) || !(zoom>0)) return null;
  const x=Math.max(0,Math.round(rect.x*zoom)),y=Math.max(0,Math.round(rect.y*zoom));
  const right=Math.min(size[0],Math.round((rect.x+rect.width)*zoom)),bottom=Math.min(size[1],Math.round((rect.y+rect.height)*zoom));
  return right>x && bottom>y ? {x,y,width:right-x,height:bottom-y} : null;
}

export function registerPanelBrowser({window,owns,allowed,ipcMain,WebContentsView,session,profile=()=>null}) {
  const tabs=new Map();
  const awaitingView=new Map();
  let partition;
  const send=(value)=>{if(!window.isDestroyed())window.webContents.send("panel:state",value);};
  function browserSession(){
    if(partition)return partition;
    const key=profile();
    partition=session.fromPartition(key?"persist:jarvis-"+key:"jarvis-browsing-"+randomUUID());
    partition.setPermissionRequestHandler((_contents,_permission,answer)=>answer(false));
    partition.setPermissionCheckHandler(()=>false);
    partition.on("will-download",event=>event.preventDefault());
    return partition;
  }
  function hide(tab){
    if(tab.attached&&!window.isDestroyed())window.contentView.removeChildView(tab.view);
    tab.chrome?.hide();
    tab.attached=false;
  }
  function close(id){
    const tab=tabs.get(id);if(!tab)return;
    awaitingView.get(id)?.(false);
    tab.shareLife?.abort();
    if(tab.grant)send({id,shared:false});
    tabs.delete(id);hide(tab);tab.chrome?.close();if(!tab.view.webContents.isDestroyed())tab.view.webContents.close();
  }
  function reset(preserve=false){
    for(const id of [...tabs.keys()])close(id);
    const previous=partition;partition=undefined;
    if(previous&&!preserve)void previous.clearStorageData().catch(()=>{});
  }
  function create(id){
    if(tabs.size>=16)throw Error("Close a browser tab to open another.");
    const view=new WebContentsView({webPreferences:{session:browserSession(),sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,allowRunningInsecureContent:false}});
    const contents=view.webContents,tab={view,attached:false,error:"",grant:null};
    tabs.set(id,tab);
    const publish=()=>{if(!tabs.has(id)||contents.isDestroyed())return;const history=contents.navigationHistory;
      send({id,shared:!!tab.grant,url:contents.getURL(),title:contents.getTitle(),back:history.canGoBack(),forward:history.canGoForward(),loading:contents.isLoadingMainFrame(),error:tab.error});};
    for(const event of ["did-navigate","did-navigate-in-page","page-title-updated","did-start-loading","did-stop-loading"])contents.on(event,publish);
    contents.on("focus",()=>{if(tab.attached)send({id,focused:true});});
    const allowNav=(event)=>{if(event.isMainFrame!==false&&!externalWebUrl(event.url))event.preventDefault();};
    contents.on("will-frame-navigate",allowNav);contents.on("will-redirect",allowNav);
    contents.on("will-attach-webview",event=>event.preventDefault());
    contents.setWindowOpenHandler(({url})=>{if(allowed() && tab.attached && externalWebUrl(url))send({id,popup:url});return {action:"deny"};});
    contents.on("did-fail-load",(_e,code,_description,_url,main)=>{if(main&&code!==-3){tab.error="This page could not be loaded.";publish();}});
    contents.on("render-process-gone",()=>{close(id);send({id,error:"This tab stopped responding. Enter its address to reopen it."});});
    return tab;
  }
  async function runDecision(command, signal) {
    const {tabId:id} = command;
    if (!/^web-[a-f0-9-]{36}$/i.test(id) || Date.now() >= command.expiresAt || signal.aborted) throw Error("The browser operation expired.");
    let tab=tabs.get(id);
    if(tab?.chrome||tab?.opening)throw Error("This Chrome profile tab is for personal browsing.");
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
      if(!tab || !allowed() || signal.aborted || Date.now()>=command.expiresAt)throw Error("The originating tab is unavailable.");
      await tab.view.webContents.loadURL(url);
      signal.throwIfAborted();
      return {tabId:id};
    }
    if(!tab || !allowed())throw Error("The originating tab is unavailable.");
    const result=await inspectOrFollow(id,tab.view.webContents,command,signal);
    signal.throwIfAborted();
    if(tabs.get(id)!==tab||!allowed())throw Error("The originating tab is unavailable.");
    return result;
  }
  ipcMain.handle("panel:browser",async(event,id,action,value)=>{
    if(!owns(event)||typeof id!=="string"||!/^web-[a-f0-9-]{36}$/i.test(id))throw Error("Invalid browser tab.");
    if(action==="close"){close(id);return;}
    let tab=tabs.get(id);
    if(action==="hide"){if(tab)hide(tab);return;}
    if(!allowed()&&!(action==="share"&&value===false))throw Error("Open desktop Chat to browse.");
    if(action==="chrome"){
      tab??=create(id);
      if(!tab||tab.opening||tab.chrome||tab.grant||tab.view.webContents.getURL())throw Error("Open a new tab to use your Dan profile.");
      const destination=value?externalWebUrl(value):"https://www.google.com/";
      if(!destination)throw Error("Enter an HTTP or HTTPS address.");
      tab.opening=true;
      try {
        const chrome=await openChromeHost(window,()=>{
          if(tabs.get(id)===tab && tab.chrome){tab.chrome=null;close(id);send({id,closed:true});}
        },destination);
        if(tabs.get(id)!==tab||!allowed()){chrome.close();return;}
        tab.chrome=chrome;
        send({id,chrome:true,title:"Chrome · Dan"});
      } finally {tab.opening=false;}
      return;
    }
    if(tab?.chrome && !["bounds","register"].includes(action))throw Error("Use the Chrome toolbar in this pane.");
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
      try{await tab.view.webContents.loadURL(url);}catch(e){if(e.code!=="ERR_ABORTED")throw Error("The browser could not load this address.");}
      return;
    }
    if(!tab)return;
    const c=tab.view.webContents;
    if(action==="bounds"){
      const bounds=fitPanelBounds(value,window.getContentSize(),window.webContents.getZoomFactor());
      if(!bounds){hide(tab);return;}
      if(tab.chrome){tab.chrome.bounds(bounds);return;}
      tab.view.setBounds(bounds);
      if(!tab.attached){window.contentView.addChildView(tab.view);tab.attached=true;}
      awaitingView.get(id)?.(true);
    }else if(action==="back"&&c.navigationHistory.canGoBack())c.navigationHistory.goBack();
    else if(action==="forward"&&c.navigationHistory.canGoForward())c.navigationHistory.goForward();
    else if(action==="reload"){tab.error="";c.reload();}
  });
  function sharedContext(id,expectedGrant){
    const tab=tabs.get(id);
    if(!tab?.grant||!allowed())return undefined;
    if(expectedGrant?expectedGrant!==tab.grant:!tab.attached)return undefined;
    const contents=tab.view.webContents;
    const url=externalWebUrl(contents.getURL());
    if(!url)return undefined;
    const title=contents.getTitle().replace(/[\x00-\x1f\x7f-\x9f]/g," ").trim().slice(0,200)||new URL(url).hostname;
    return {screenDescription:"The owner shared the Jarvis panel tab on "+new URL(url).hostname+".",sharedWindowTitle:title,windowsTab:{id,grant:tab.grant}};
  }
  return {reset,runDecision,sharedContext,hideAll:()=>{for(const tab of tabs.values())hide(tab);}};
}
