// A generated document is drawn in its own WebContentsView, never in a frame of the owner window.
// Why: Chromium applies the strong WebRTC UDP control (`disable_non_proxied_udp`) per WebContents. A frame shares its owner's, so locking it
// would turn WebRTC off for the whole app, Voice included. A view has its own WebContents, so each document gets the strong control and the
// owner window keeps normal WebRTC. The document keeps everything artifact-store.mjs gives it (opaque origin, CSP, no network, prelude).
//
// What a view has: an in-memory partition of its own, the artifact scheme and a request filter, the frame/navigation guards, every permission
// and device request refused, no preload and no Node. What the owner page may ask of it: open one stored document, place it, give it focus,
// take a snapshot, set its theme, restore saved form values, close it. The document has no channel to the owner and no way to run code in the
// owner's world; the few things the owner must hear (its form values, a Tab that leaves it) arrive through a console line that carries a
// secret the document cannot read, sent from an isolated world the document cannot see.
//
// Allocation: the owner page asks for a view only for a document that is near the screen and closes it again when the document is far away, so
// there is no count the person ever meets. `limit` only keeps a runaway page from starting processes without end.
//
// Clipping: a native view paints above the page and is not clipped by the page's scrollers. Each view therefore sits inside a plain `View` whose
// bounds are the part of the placeholder that is visible; the view keeps its full size and moves inside it, so the document is clipped the way an
// iframe would be and never re-lays-out while the page scrolls. Something of the page's own that lies over the placeholder (a menu, a toast) is
// the one thing that cannot be clipped: the page then shows a snapshot and the view is hidden until the cover is gone.
//
// Zoom: the owner page sends CSS pixels. The window's zoom factor turns them into the window's units, and the view is zoomed the same, so the
// document lays out at the width the placeholder has, as it would in a frame.
//
// Pictures: a document may show https pictures (iPhone does), and nothing else may leave the view. The view has an in-memory partition per open
// document (a slot, emptied when the document closes), and in that partition the only https that is not cancelled is an image request, which the
// main process answers itself through artifact-images.mjs: a public https destination, checked on every redirect, no cookie, authorization or
// referrer, only a picture type, size and count limits, never anything of the app. The document is never given a reason a picture failed.
import {randomBytes} from "node:crypto";
import {allowsRequest,guardArtifactFrames} from "./artifact-guard.mjs";
import {validSnapshot} from "../src/chat/frame-state.mjs";
import {createImageBroker} from "./artifact-images.mjs";

export const artifactViewPartition="jarvis-artifact-view";
const limits={views:24,id:64,coordinate:100000,state:150000};
const snapshotWait=2000;
// Every wait on a view's page or storage ends: a page that never answers must not hold the owner page's queue for that document, or a slot, for good.
const bounded=(work,ms,fallback)=>new Promise(resolve=>{
  const timer=setTimeout(()=>resolve(fallback),ms);
  Promise.resolve(work).then(value=>{clearTimeout(timer);resolve(value);},()=>{clearTimeout(timer);resolve(fallback);});
});
// `quiet`: how long a view that has not loaded may go without any sign of progress before `status` calls it stuck instead of slow.
export const artifactWaits={snapshot:snapshotWait,script:3000,storage:5000,slot:5000,quiet:15000};
const tokenOf=value=>Number.isSafeInteger(value)&&value>0&&value<Number.MAX_SAFE_INTEGER?value:0;
const progressEvents=["did-start-loading","did-start-navigation","did-navigate","did-redirect-navigation","did-stop-loading","did-finish-load","dom-ready"];
const number=value=>typeof value==="number"&&Number.isFinite(value)&&Math.abs(value)<=limits.coordinate;
const size=value=>number(value)&&value>=0;
// A placeholder scrolled partly out of the window has a negative origin; its visible part never does.
const rectOf=(value,placed=false)=>value&&typeof value==="object"&&(placed?number(value.x)&&number(value.y):size(value.x)&&size(value.y))&&size(value.width)&&size(value.height)?{x:value.x,y:value.y,width:value.width,height:value.height}:null;
// Isolated world 999: the document's own script cannot see or change what runs here, only the DOM and the messages it posts to itself.
const world=999;
const tabbables=`
const tabbables=()=>{
  const all=[...document.querySelectorAll('a[href],area[href],button,input,select,textarea,summary,iframe,[contenteditable]:not([contenteditable="false"]),[tabindex]')].filter(e=>{
    if(e.disabled||e.inert||e.closest("[inert]"))return false;
    const index=e.getAttribute("tabindex");
    if(index!==null&&Number(index)<0)return false;
    if(e.localName==="input"&&e.type==="hidden")return false;
    const look=getComputedStyle(e);
    if(look.visibility!=="visible"||look.display==="none"||!e.getClientRects().length)return false;
    if(e.localName==="input"&&e.type==="radio"&&e.name){
      const group=[...document.querySelectorAll('input[type="radio"]')].filter(r=>r.name===e.name&&r.form===e.form),picked=group.find(r=>r.checked);
      if(e!==(picked||group[0]))return false;
    }
    return true;
  });
  const order=e=>{const n=Number(e.getAttribute("tabindex"));return n>0?n:Infinity;};
  return all.map((e,i)=>[e,i]).sort((a,b)=>order(a[0])-order(b[0])||a[1]-b[1]).map(pair=>pair[0]);
};`;
const inject=nonce=>`(()=>{if(window.__jarvisView!==undefined)return;window.__jarvisView=null;
const tell=(kind,text)=>console.debug(${JSON.stringify(nonce)}+" "+kind+" "+text);
addEventListener("message",event=>{const d=event.data;if(event.source===window&&d&&d.type==="jarvis-state"){window.__jarvisView=d;try{tell("state",JSON.stringify(d));}catch{}}});
${tabbables}
window.__jarvisEnter=back=>{const list=tabbables(),target=back?list[list.length-1]:list[0];if(target)target.focus();return list.length;};
// Tab moves through the document; at its first or last stop (or when it has none) it leaves, so the keyboard is never trapped in a view.
addEventListener("keydown",event=>{
  if(event.key!=="Tab"||event.defaultPrevented||event.ctrlKey||event.altKey||event.metaKey)return;
  const list=tabbables(),at=document.activeElement;
  const edge=list.length===0||(event.shiftKey?at===list[0]:at===list[list.length-1]);
  if(!edge)return;
  event.preventDefault();
  tell("exit",event.shiftKey?"back":"forward");
});
// Electron's input-event carries no position or delta, so the document's own wheel events are noted here, in the isolated world, for the owner to collect.
// Only scrolling that nothing under the pointer can use is noted, and only if the page did not cancel it: that is what an inline frame passes to its page.
const room=(element,dx,dy)=>{for(let e=element;e&&e!==document;e=e.parentElement){const s=getComputedStyle(e),v=/auto|scroll/.test(s.overflowY),h=/auto|scroll/.test(s.overflowX);
  if(v&&((dy<0&&e.scrollTop>0)||(dy>0&&e.scrollTop+e.clientHeight<e.scrollHeight-1)))return true;
  if(h&&((dx<0&&e.scrollLeft>0)||(dx>0&&e.scrollLeft+e.clientWidth<e.scrollWidth-1)))return true;}
  const r=document.scrollingElement;return !!r&&((dy<0&&r.scrollTop>0)||(dy>0&&r.scrollTop+r.clientHeight<r.scrollHeight-1)||(dx<0&&r.scrollLeft>0)||(dx>0&&r.scrollLeft+r.clientWidth<r.scrollWidth-1));};
addEventListener("wheel",event=>{if(event.defaultPrevented||event.ctrlKey||room(event.target,event.deltaX,event.deltaY))return;
  const unit=event.deltaMode===1?40:event.deltaMode===2?innerHeight:1,p=window.__jarvisWheel||(window.__jarvisWheel={x:0,y:0,dx:0,dy:0});
  p.x=event.clientX;p.y=event.clientY;p.dx+=event.deltaX*unit;p.dy+=event.deltaY*unit;});})()`;
const takeWheel=`(()=>{const w=window.__jarvisWheel||null;window.__jarvisWheel=null;return w;})()`;

export function createArtifactViews({WebContentsView,View,session,window,artifacts,send=()=>{},limit=limits.views,broker=createImageBroker(),images=true,keys=()=>false,capture=contents=>contents.capturePage(),waits={}}){
  const wait={...artifactWaits,...waits};
  const views=new Map(),slots=[];let serial=0;
  const picture=(slot,request)=>{
    const run=slot.run;
    if(request.method!=="GET"||!run)return Promise.resolve(new Response(null,{status:403}));
    return run.get(request.url,request.signal).then(
      ({bytes,type})=>new Response(bytes,{headers:{"Content-Type":type,"Content-Length":String(bytes.byteLength),"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}}),
      ()=>new Response(null,{status:502}));
  };
  function slotSession(slot){
    if(slot.ses)return slot.ses;
    const ses=slot.ses=session.fromPartition(slot.name);
    ses.protocol.handle("jarvis-artifact",request=>artifacts.serve(request,{images}));
    if(images)ses.protocol.handle("https",request=>picture(slot,request));
    // Only a picture the document itself asks for may be https, and only while this slot has a document.
    ses.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!(allowsRequest(details.url,{artifacts})||images&&slot.run&&details.resourceType==="image"&&details.url.startsWith("https:"))}));
    ses.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    ses.setPermissionCheckHandler(()=>false);
    ses.setDevicePermissionHandler(()=>false);
    ses.setDisplayMediaRequestHandler((_request,callback)=>callback({}));
    ses.setSpellCheckerEnabled(false);
    return ses;
  }
  // A slot is a partition that holds one document at a time and is emptied before another document may use it.
  async function take(){
    let slot=slots.find(candidate=>!candidate.busy&&!candidate.cleaning);
    if(!slot&&slots.length<limit*2){slot={name:artifactViewPartition+"-"+serial++,ses:null,run:null,busy:false,cleaning:null};slots.push(slot);}
    if(!slot){await Promise.race([...slots.filter(candidate=>candidate.cleaning).map(candidate=>candidate.cleaning),new Promise(resolve=>setTimeout(resolve,wait.slot))]);slot=slots.find(candidate=>!candidate.busy&&!candidate.cleaning);}
    if(!slot)throw Error("Too many open documents.");
    slot.busy=true;slot.run=images?broker.session():null;
    slotSession(slot);
    return slot;
  }
  async function empty(slot){
    slot.run?.close();slot.run=null;
    if(!slot.ses)return;
    // A partition that could not be emptied in time is never given to another document: it is dropped from the pool and a new one is made when needed.
    const stuck=Symbol();
    const done=slot.cleaning=bounded(slot.ses.clearStorageData(),wait.storage,stuck).then(first=>first===stuck?first:bounded(slot.ses.clearCache(),wait.storage,stuck)).then(result=>{
      if(result===stuck){const at=slots.indexOf(slot);if(at>=0)slots.splice(at,1);}
      else if(slot.cleaning===done)slot.cleaning=null;
    });
    await done;
  }
  const entry=id=>typeof id==="string"&&id.length>0&&id.length<=limits.id?views.get(id)??null:null;
  const tell=(id,state,token)=>{try{send("artifact-view:state",{id,state,token});}catch{/* The page is gone. */}};
  // Each open carries the page's own counter for that placeholder. `open` is the newest counter seen, `closed` the newest the page has closed through,
  // `pending` the opens still being made. An open that was closed or replaced while it waited (for a slot, for the last view to go) never makes a view,
  // and a close for an older counter never touches a newer view, so a late call cannot bring back what the page has given up on.
  const marks=new Map();
  const mark=id=>{
    let m=marks.get(id);
    if(m)return m;
    m={open:0,closed:0,pending:0};marks.set(id,m);
    if(marks.size>512)for(const [key,old] of marks){if(marks.size<=512)break;if(key!==id&&!old.pending&&!views.has(key))marks.delete(key);}
    return m;
  };
  const named=id=>typeof id==="string"&&id.length>0&&id.length<=limits.id;
  const zoom=()=>{try{const z=window.webContents.getZoomFactor();return Number.isFinite(z)&&z>0?z:1;}catch{return 1;}};
  const toHost=()=>{try{if(!window.isDestroyed()&&!window.webContents.isDestroyed())window.webContents.focus();}catch{/* Closing. */}};

  /** Opens one stored document. A url the store did not mint is refused, so the page cannot point a view anywhere else. The view starts hidden
   *  and stays hidden until the document has loaded and the page has placed it. */
  async function open({id,url,rect,token}){
    const box=rectOf(rect,true);
    if(!named(id)||typeof url!=="string"||!artifacts.has(url)||!box)throw Error("Unsupported document.");
    const m=mark(id),tok=tokenOf(token)||m.open+1;
    if(tok<=m.closed||tok<=m.open)throw Error("Superseded.");
    m.open=tok;m.pending++;
    const stale=()=>m.open!==tok||m.closed>=tok;
    let slot=null;
    try{
      if(views.has(id))await shut({id,through:tok-1});
      if(stale())throw Error("Superseded.");
      if(views.size>=limit)throw Error("Too many open documents.");
      slot=await take();
      if(stale()||views.size>=limit||views.has(id)){
        const why=stale()?"Superseded.":"Too many open documents.";
        slot.run?.close();slot.run=null;slot.busy=false;slot=null;
        throw Error(why);
      }
    }finally{m.pending--;}
    const view=new WebContentsView({webPreferences:{partition:slot.name,sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:false,
      webSecurity:true,spellcheck:false,safeDialogs:true,disableDialogs:true,enableWebSQL:false,webviewTag:false,navigateOnDragDrop:false}});
    const frame=new View();
    frame.addChildView(view);
    frame.setVisible(false);
    window.contentView.addChildView(frame);
    const contents=view.webContents,nonce=randomBytes(12).toString("hex"),item={view,frame,url,slot,visible:false,loaded:false,crashed:false,rect:box,zoom:0,nonce,state:null,token:tok,progress:Date.now()};
    const current=()=>views.get(id)===item;
    const say=state=>{if(current())tell(id,state,tok);};
    guardArtifactFrames(contents,artifacts);
    for(const name of progressEvents)contents.on(name,()=>{item.progress=Date.now();});
    // A navigation starts at the partition's own zoom, so the window's zoom is applied again once the document exists.
    // The document is shown as soon as it is parsed and its scripts have run (dom-ready), not when its last picture has arrived: a document with many
    // pictures, which wait their turn in the broker's queue, must not stay invisible until the queue is empty.
    contents.on("dom-ready",()=>{
      if(!current())return;
      const z=zoom();
      try{contents.setZoomFactor(z);item.zoom=z;}catch{/* The view is closing. */}
      if(item.loaded)return;
      contents.executeJavaScriptInIsolatedWorld(world,[{code:inject(nonce)}]).catch(()=>{});
      item.loaded=true;
      say("loaded");
    });
    contents.on("did-fail-load",(_event,_code,_reason,_url,isMainFrame)=>{if(isMainFrame)say("failed");});
    contents.on("render-process-gone",()=>{item.loaded=false;item.crashed=true;if(item.visible){item.frame.setVisible(false);item.visible=false;}say("gone");});
    contents.on("console-message",event=>{
      const text=typeof event?.message==="string"?event.message:"";
      if(!text.startsWith(nonce+" "))return;
      const kind=text.slice(nonce.length+1,nonce.length+6).trim();
      if(kind==="state"){
        const body=text.slice(nonce.length+7);
        if(body.length>limits.state)return;
        try{const state=validSnapshot(JSON.parse(body));if(state)item.state=state;}catch{/* Not what the prelude sends. */}
      }else if(kind==="exit"&&current()){
        toHost();
        say(text.endsWith(" back")?"exit-back":"exit-forward");
      }
    });
    contents.on("before-input-event",(event,input)=>{
      if(input.type!=="keyDown")return;
      // F6 is the Windows way to move between panes: it hands the keyboard back to the page.
      if(input.key==="F6"&&!input.control&&!input.alt&&!input.meta){event.preventDefault();toHost();say("exit-forward");return;}
      // The app's own zoom keys still work while the keyboard is in a document.
      if(keys(input))event.preventDefault();
    });
    // A scroll that the document cannot use (it fits, or it is at its end) goes on to the page, as it would from an inline frame.
    const forward=(again=true)=>contents.executeJavaScriptInIsolatedWorld(world,[{code:takeWheel}]).then(value=>{
      if(window.isDestroyed()||window.webContents.isDestroyed())return;
      if(!value){if(again)setTimeout(()=>forward(false),20);return;}
      const n=v=>Number.isFinite(v)?Math.max(-limits.coordinate,Math.min(limits.coordinate,Math.round(v))):0;
      const dx=n(value.dx),dy=n(value.dy);
      if(!dx&&!dy)return;
      // The page's wheel delta is positive downwards; the input event's is positive upwards. The view's zoom scales the document's own pixels.
      const z=zoom(),at=item.frame.getBounds();
      window.webContents.sendInputEvent({type:"mouseWheel",x:at.x+Math.round(n(value.x)*z),y:at.y+Math.round(n(value.y)*z),deltaX:-dx,deltaY:-dy,wheelTicksX:-dx/120,wheelTicksY:-dy/120,hasPreciseScrollingDeltas:true,canScroll:true});
    }).catch(()=>{});
    contents.on("input-event",(_event,input)=>{if(input.type==="mouseWheel")forward();});
    views.set(id,item);
    applyBounds(item,box,null);
    // A load that ends because the view was closed (or replaced) is not a failure of the document.
    contents.loadURL(url).catch(()=>say("failed"));
    return {id};
  }

  /** The page's CSS rectangles in the window's units. `part` is the visible part of `box`, or null while the view is not shown. */
  function applyBounds(item,box,part){
    const z=zoom(),r=Math.round;
    if(item.zoom!==z&&!item.view.webContents.isDestroyed()){item.view.webContents.setZoomFactor(z);item.zoom=z;}
    const view={x:r(box.x*z),y:r(box.y*z),width:r(box.width*z),height:r(box.height*z)};
    if(!part){item.view.setBounds({x:0,y:0,width:view.width,height:view.height});return;}
    const left=r(part.x*z),top=r(part.y*z),right=r((part.x+part.width)*z),bottom=r((part.y+part.height)*z);
    item.frame.setBounds({x:left,y:top,width:Math.max(0,right-left),height:Math.max(0,bottom-top)});
    item.view.setBounds({x:view.x-left,y:view.y-top,width:view.width,height:view.height});
  }

  /** `rect` is where the placeholder sits in the page (CSS pixels), `visible` the part of it that the page's scrollers leave showing (null: none)
   *  and `occluded` that something of the page's own lies over it. Returns whether the view is showing. */
  function place({id,rect,visible,occluded}){
    const item=entry(id),box=rectOf(rect,true),part=visible===null||visible===undefined?null:rectOf(visible);
    if(!item||!box)return false;
    item.rect=box;
    const shown=!!part&&part.width>0&&part.height>0&&!occluded&&item.loaded;
    applyBounds(item,box,shown?part:null);
    if(item.visible!==shown){item.frame.setVisible(shown);item.visible=shown;}
    return shown;
  }

  /** The page tabbed (or pressed) into the placeholder: the keyboard goes to the document, at its first stop (or its last, going backwards).
   *  Returns false when the document has nothing to focus, so the page keeps the keyboard and the next Tab passes on. */
  async function focus({id,direction}){
    const item=entry(id);
    if(!item||!item.visible)return false;
    item.view.webContents.focus();
    try{
      const stops=await bounded(item.view.webContents.executeJavaScriptInIsolatedWorld(world,[{code:"window.__jarvisEnter?window.__jarvisEnter("+(direction==="back"?"true":"false")+"):0"}]),wait.script,0);
      if(stops>0)return true;
    }catch{/* The document is not ready. */}
    toHost();
    return false;
  }

  async function snapshot({id}){
    const item=entry(id);
    if(!item||!item.loaded||item.view.webContents.isDestroyed())return null;
    try{
      // A view that is not being drawn may never produce a frame; the page's per-document queue must not wait on it for good.
      let timer;
      const image=await Promise.race([capture(item.view.webContents),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),wait.snapshot);})]);
      clearTimeout(timer);
      if(!image){console.warn("artifact-view: snapshot timed out");return null;}
      return image.isEmpty()?null:"data:image/jpeg;base64,"+image.toJPEG(82).toString("base64");
    }catch{return null;}
  }

  /** What the document last reported, read from the document when it can be and from the last report when it cannot (a crashed view). */
  async function saved(id){
    const item=entry(id);
    if(!item)return null;
    try{
      const state=validSnapshot(await bounded(item.view.webContents.executeJavaScriptInIsolatedWorld(world,[{code:"window.__jarvisView??null"}]),wait.script,null));
      if(state)return state;
    }catch{/* The process is gone: the last report is what there is. */}
    return item.state;
  }

  async function restore({id,sig,values}){
    const item=entry(id),state=validSnapshot({type:"jarvis-state",sig,values});
    if(!item||!state||!state.sig)return false;
    const message=JSON.stringify({type:"jarvis-restore",sig:state.sig,values:state.values});
    await bounded(item.view.webContents.executeJavaScriptInIsolatedWorld(world,[{code:"postMessage("+message+",'*')"}]),wait.script);
    return true;
  }

  /** The app's theme changed: the document is told in place, so what it holds is kept. */
  async function theme({id,theme:look}){
    const item=entry(id);
    if(!item||!item.loaded||!look||typeof look!=="object")return false;
    const text=value=>typeof value==="string"?value.slice(0,80):"";
    const message=JSON.stringify({type:"jarvis-theme",theme:{dark:look.dark!==false,ink:text(look.ink),accent:text(look.accent),surface:text(look.surface)}});
    await bounded(item.view.webContents.executeJavaScriptInIsolatedWorld(world,[{code:"postMessage("+message+",'*')"}]),wait.script);
    return true;
  }

  /** What the page needs to tell a slow document from a stuck one, and a working one from one that was lost: whether the main process still has the
   *  view (`exists`) or is still making it (`pending`), whether it has loaded, and whether it is still making progress (`busy`: loading, or heard from
   *  within `quiet` ms). Reads state only; it never touches the document. */
  function status({id}){
    const m=named(id)?marks.get(id):null,pending=!!m&&m.pending>0,item=entry(id);
    if(!item)return {exists:false,pending,loaded:false,busy:pending,quiet:0};
    const contents=item.view.webContents,gone=item.crashed||contents.isDestroyed();
    const quiet=Math.max(0,Date.now()-item.progress);
    const busy=!gone&&!item.loaded&&(contents.isLoading()||quiet<wait.quiet);
    return {exists:!gone,pending,loaded:item.loaded&&!gone,busy,quiet};
  }

  /** The page gives up on this placeholder's views up to `through` (default: all it has asked for). Returns what the document held in its form
   *  controls, so the page can keep it before the view goes. */
  function close({id,keep,through}){
    if(!named(id))return Promise.resolve(null);
    return shut({id,keep,through:tokenOf(through)||mark(id).open});
  }
  async function shut({id,keep,through}){
    const m=mark(id);
    m.closed=Math.max(m.closed,through);
    const item=entry(id);
    if(!item||item.token>through)return null;
    const state=keep?await saved(id):null;
    if(views.get(id)!==item)return state;
    views.delete(id);
    const focused=!item.view.webContents.isDestroyed()&&item.view.webContents.isFocused();
    try{window.contentView.removeChildView(item.frame);}catch{/* The window is already gone. */}
    if(!item.view.webContents.isDestroyed())item.view.webContents.close();
    if(focused)toHost();
    item.slot.run?.close();item.slot.run=null;item.slot.busy=false;
    empty(item.slot);
    return state;
  }

  /** Account switch, sign-out, window close: everything goes and the in-memory partition is emptied. */
  async function clear(){
    for(const id of [...views.keys()])await close({id});
    await Promise.all(slots.map(empty));
  }

  return {open,place,focus,snapshot,restore,theme,close,status,clear,images:id=>entry(id)?.slot.run?.stats()??null,partitions:()=>slots.map(slot=>slot.name),contents:id=>entry(id)?.view.webContents??null,size:()=>views.size,visible:id=>entry(id)?.visible??false,loaded:id=>entry(id)?.loaded??false,
    bounds:id=>{const item=entry(id);return item?{frame:item.frame.getBounds(),view:item.view.getBounds()}:null;}};
}

/** The channels the owner page may use, each answered only for the owner's own main frame. */
export function registerArtifactViews({ipcMain,owns,views}){
  const guarded=handler=>(event,input)=>{if(!owns(event)||!input||typeof input!=="object")throw Error("Unsupported request.");return handler(input);};
  for(const name of ["open","place","focus","snapshot","restore","theme","close","status"])ipcMain.handle("artifact-view:"+name,guarded(input=>views[name](input)));
}
