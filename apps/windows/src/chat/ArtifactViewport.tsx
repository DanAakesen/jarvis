import { useEffect, useRef, useState } from "react";
import { Button } from "../design/Buttons";
import { frameStates } from "./frame-state.mjs";
import { allocation, blankWatch, clearRegion, crashBudget, gapOf, rectOfBox, snapshots, visibleIn } from "./artifact-viewport.mjs";

type Theme={dark:boolean;ink:string;accent:string;surface:string};
type Rect={x:number;y:number;width:number;height:number};
type Views=NonNullable<NonNullable<Window["jarvisWindow"]>["artifactViews"]>;
type Health={at:number;exists:boolean;pending:boolean;loaded:boolean;busy:boolean};
type Sub={tick:(now:number)=>void;hot:()=>boolean};

// One loop serves every placeholder: every animation frame while a document is open (so a native view follows a scroll or a panel that slides),
// every 100 ms otherwise (so a document that nears the screen is noticed), and always at least every 250 ms.
const subs=new Set<Sub>();
let timer=0,raf=0;
function frame(){
  cancelAnimationFrame(raf);clearTimeout(timer);raf=0;timer=0;
  const now=performance.now();
  for(const sub of [...subs])sub.tick(now);
  schedule();
}
// While a document is open the loop runs every animation frame, and a timer runs it as well: a window that is covered or minimised pauses animation
// frames, and a document that scrolled away must still be released and one that came near must still be placed when it returns.
function schedule(){
  cancelAnimationFrame(raf);clearTimeout(timer);raf=0;timer=0;
  if(!subs.size)return;
  if([...subs].some(sub=>sub.hot())){raf=requestAnimationFrame(frame);timer=window.setTimeout(frame,250);}
  else timer=window.setTimeout(frame,100);
}
function wake(){
  if(!subs.size||raf)return;
  clearTimeout(timer);timer=0;
  raf=requestAnimationFrame(frame);
}
// What the page changes in front of a document (a menu opening, a toast sliding in) is noticed from these, so the page is looked at often only when it moves.
let epoch=0,observer:MutationObserver|null=null;
const pageEvents=["transitionrun","transitionend","animationstart","animationend"];
const moved=()=>{epoch++;wake();};
function join(sub:Sub){
  if(!subs.size){
    window.addEventListener("scroll",wake,true);window.addEventListener("resize",wake);
    for(const name of pageEvents)document.addEventListener(name,moved,true);
    observer=new MutationObserver(moved);
    observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["style","class","hidden","open","aria-hidden"]});
  }
  subs.add(sub);
  schedule();
  return ()=>{
    subs.delete(sub);
    if(!subs.size){
      cancelAnimationFrame(raf);clearTimeout(timer);raf=0;timer=0;window.removeEventListener("scroll",wake,true);window.removeEventListener("resize",wake);
      for(const name of pageEvents)document.removeEventListener(name,moved,true);
      observer?.disconnect();observer=null;
    }
  };
}

// The main process reports each view's state on one channel; one listener hands each report to its placeholder.
// `token` names the open the report is about, so one from a view that has since been closed or opened again is told apart and dropped.
type Report={id:string;state:"loaded"|"failed"|"gone"|"exit-forward"|"exit-back";token?:number};
const listeners=new Map<string,(report:Report)=>void>();
let unsubscribe:(()=>void)|null=null;
function listen(views:Views,id:string,handler:(report:Report)=>void){
  if(!unsubscribe)unsubscribe=views.onState(report=>listeners.get(report.id)?.(report));
  listeners.set(id,handler);
  return ()=>{listeners.delete(id);if(!listeners.size){unsubscribe?.();unsubscribe=null;}};
}

// Which way the last Tab went, so a placeholder that takes the keyboard knows whether to enter its document at the first or the last stop.
let backwards=false;
if(typeof window!=="undefined")window.addEventListener("keydown",event=>{if(event.key==="Tab")backwards=event.shiftKey;},true);

const stops='a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"],audio[controls],video[controls]';
function tabbables(){
  return [...document.querySelectorAll<HTMLElement>(stops)].filter(node=>{
    if(node.tabIndex<0||node.matches(":disabled")||node.closest("[inert]"))return false;
    const style=getComputedStyle(node);
    return style.visibility!=="hidden"&&style.display!=="none"&&node.getClientRects().length>0;
  });
}
/** Moves the keyboard to the page's next (or previous) stop after `from`, skipping `from` and what it holds. */
function moveFocus(from:HTMLElement,back:boolean){
  const all=tabbables(),at=all.indexOf(from);
  const order=back?all.slice(0,Math.max(0,at)).reverse().concat(all.slice(at+1).reverse()):all.slice(at+1).concat(all.slice(0,Math.max(0,at)));
  const next=order.find(node=>node!==from&&!from.contains(node));
  if(next)next.focus();else (document.activeElement as HTMLElement|null)?.blur();
}

// Every step of a placeholder's queue ends: a call to the main process that never answers is given up on, so one stalled step cannot hold that
// document's queue (and so its picture, its theme and its release) for good.
const within=<T,>(work:Promise<T>,ms:number)=>new Promise<T>((resolve,reject)=>{
  const timer=window.setTimeout(()=>reject(new Error("timeout")),ms);
  work.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});
});
const wait={open:15000,step:6000,status:3000};

const scrollersOf=(element:HTMLElement)=>{
  const found:HTMLElement[]=[];
  for(let node=element.parentElement;node&&node!==document.documentElement;node=node.parentElement){
    const style=getComputedStyle(node);
    if(style.overflowX!=="visible"||style.overflowY!=="visible")found.push(node);
  }
  return found;
};

/** Stands where a generated document is drawn. The document runs in a native view of its own, made only while this placeholder is on or near
 *  the screen and released when it has been far away for a while, so a long history costs nothing and no page ever runs behind the user's
 *  back. What the owner typed is kept across a release; state held in the document's own scripts is not. While the view is hidden, loading
 *  or released, the placeholder shows the last picture of the document. */
export function ArtifactViewport({title,url,owner,stateKey,cacheKey,themeName,theme,onLoad,onFail}:{title:string;url:string;owner:string|null;stateKey:string;cacheKey:string;themeName:string;theme:()=>Theme;onLoad:()=>void;onFail:()=>void}){
  const box=useRef<HTMLDivElement>(null),picture=useRef<HTMLImageElement>(null);
  const [id]=useState(()=>"v"+(crypto.randomUUID?.()??String(Math.random()).slice(2)));
  const live=useRef({theme,onLoad,onFail,owner,stateKey,cacheKey});
  live.current.theme=theme;live.current.onLoad=onLoad;live.current.onFail=onFail;
  const [slow,setSlow]=useState(false);
  const control=useRef({pushTheme:()=>{},enter:(_back:boolean)=>{},retry:()=>{}});
  useEffect(()=>{control.current.pushTheme();},[themeName]);
  useEffect(()=>{
    const element=box.current,views=window.jarvisWindow?.artifactViews;
    if(!element||!views)return;
    // The account and the document this placeholder began with: what it hands back is for them, whatever the page shows by then.
    const {owner:who,stateKey:key,cacheKey:cache}=live.current;
    let opened=false,shown=false,loaded=false,everLoaded=false,dead=false,inside=false,failed=false;
    let since:number|null=null,lastKey="",inflight=false,sampledAt=0,region:Rect|null=null,regionPart="",clips:HTMLElement[]=[],clipsAt=-1e9,seenEpoch=epoch,busyUntil=0;
    let changedAt=0,capturedAt=0,retryAt=0,fails=0,opens=0,wasHidden=false,slowShown=false,probing:Promise<Health>|null=null,health:Health|null=null;
    let ready:Promise<unknown>=Promise.resolve();
    const crash=crashBudget(),watch=blankWatch();
    const flag=(on:boolean)=>{if(on!==slowShown){slowShown=on;if(!dead)setSlow(on);}};
    // Asks the main process about this document: separate from the queue, so a stuck queue cannot hide the answer, and bounded. No answer is
    // read as "unknown", which is never taken for blank.
    const ask=()=>{
      if(probing)return probing;
      const own=opens;
      const asked=within(views.status({id}),wait.status).then(result=>({...result,at:performance.now()})).catch(()=>({exists:true,pending:false,loaded:true,busy:true,at:performance.now()}));
      probing=asked;
      asked.then(result=>{if(own===opens&&!dead)health=result;}).finally(()=>{if(probing===asked)probing=null;});
      return asked;
    };
    const show=(data:string|null)=>{
      const image=picture.current;
      if(!image||!data)return;
      image.src=data;image.style.display="block";
    };
    const cached=snapshots.get(who,cache);
    if(cached)show(cached);

    const clear=(x:number,y:number)=>{
      const top=document.elementsFromPoint(x,y)[0];
      return !top||element.contains(top);
    };
    const measure=(now:number)=>{
      if(now-clipsAt>1000){clips=scrollersOf(element);clipsAt=now;}
      const areas:Rect[]=[{x:0,y:0,width:innerWidth,height:innerHeight}];
      for(const node of clips){
        const edge=node.getBoundingClientRect();
        areas.push({x:edge.left+node.clientLeft,y:edge.top+node.clientTop,width:node.clientWidth,height:node.clientHeight});
      }
      const box=rectOfBox(element.getBoundingClientRect());
      return {box,part:visibleIn(box,areas),gap:gapOf(box,areas)};
    };
    const store=(data:string|null)=>{if(data&&!dead){snapshots.set(who,cache,data);show(data);}};
    const capture=(now:number)=>{
      capturedAt=now;
      ready=ready.then(()=>opened&&loaded?within(views.snapshot({id}),wait.step).then(store):undefined).catch(()=>{});
    };
    const remember=(state:{sig:string;values:unknown[];edited?:number[]}|null)=>{
      if(state)frameStates.remember(who,key,{type:"jarvis-state",sig:state.sig,values:state.values,edited:state.edited} as never);
    };
    // Every open carries the number of this placeholder's latest open, and every close the latest one it means to end: the main process refuses an
    // open that a close or a newer open has overtaken, so a late or repeated call cannot leave a second view or bring back one that was closed.
    const start=(box:Rect)=>{
      opened=true;loaded=false;shown=false;lastKey="";health=null;
      const own=++opens;
      // A slow start is waited for a little longer each time before it counts as a failure.
      ready=ready.then(()=>within(views.open({id,url,rect:box,token:own}),wait.open*(fails+1))).then(()=>{if(own===opens)fails=0;}).catch(()=>{
        if(own!==opens||dead)return;
        opened=false;fails++;retryAt=performance.now()+1000;
        if(fails>=3&&!failed){
          // An open that only answered late must not leave a view behind once the document is given up on.
          failed=true;live.current.onFail();
          const through=++opens;
          ready=within(views.close({id,keep:true,through}),wait.step).then(remember).catch(()=>{});
        }else flag(true);
      });
    };
    const release=()=>{
      const through=++opens;
      opened=false;loaded=false;shown=false;inflight=false;lastKey="";since=null;health=null;watch.reset();flag(false);
      ready=ready.then(()=>within(views.snapshot({id}),wait.step).then(store).catch(()=>{})).then(()=>within(views.close({id,keep:true,through}),wait.step)).then(remember).catch(()=>{});
    };
    // A document the page wants showing that has not become visible: it is opened again from the start, on a fresh queue (the old one may be the
    // thing that is stuck; whatever it still completes is ignored). What the owner typed is kept. After a few tries it is reported as failed.
    const recover=(now:number,verdict:string)=>{
      const through=++opens;
      opened=false;loaded=false;shown=false;inflight=false;inside=false;lastKey="";since=null;health=null;retryAt=now+300;
      ready=within(views.close({id,keep:true,through}),wait.step).then(remember).catch(()=>{});
      if(verdict==="fail"&&!failed){failed=true;live.current.onFail();}
    };
    const place=(box:Rect,part:Rect|null,now:number)=>{
      let visible=part;
      if(visible&&loaded){
        const sig=Math.round(visible.x)+","+Math.round(visible.y)+","+Math.round(visible.width)+","+Math.round(visible.height);
        // Something of the page over the document is looked for at once when the part showing changed or the page moved, for a moment afterwards (a
        // menu or toast that slides in), about every 250 ms while something covers it, and about every second otherwise.
        if(epoch!==seenEpoch){seenEpoch=epoch;busyUntil=now+700;}
        const every=now<busyUntil?100:region!==visible?250:1000;
        if(sig!==regionPart||now-sampledAt>=every){region=clearRegion(visible,clear);regionPart=sig;sampledAt=now;}
        visible=region;
      }
      const verdict=watch.check(now,!!visible,loaded&&shown,loaded,health);
      flag(watch.slow);
      if(verdict==="recover"||verdict==="fail"){recover(now,verdict);return;}
      if(verdict==="probe")void ask();
      // The document is loaded and the main process has it: it is put in its place again, never closed.
      else if(verdict==="place")lastKey="";
      const hidden=!visible;
      const keyNow=[box.x,box.y,box.width,box.height].map(Math.round).join(",")+"|"+(visible?[visible.x,visible.y,visible.width,visible.height].map(Math.round).join(","):"-");
      if(keyNow!==lastKey)changedAt=now;
      if(hidden&&!wasHidden&&loaded&&now-capturedAt>400)capture(now);
      wasHidden=hidden;
      if(keyNow!==lastKey&&!inflight){
        inflight=true;lastKey=keyNow;
        const own=opens;
        ready=ready.then(()=>opened?within(views.place({id,rect:box,visible,occluded:!!part&&!visible}),wait.step):false).then(result=>{if(own===opens)shown=result===true;}).catch(()=>{if(own===opens)lastKey="";}).finally(()=>{if(own===opens)inflight=false;});
      }
      // A picture of the document as it was a moment ago, kept up to date while it sits unchanged on screen.
      if(shown&&loaded&&now-changedAt>400&&now-capturedAt>4000)capture(now);
    };
    const sub:Sub={
      hot:()=>opened,
      tick:now=>{
        if(dead||failed||!element.isConnected)return;
        const measured=measure(now);
        const plan=allocation({gap:measured.gap,opened,since,now});
        since=plan.since;
        if(!opened&&plan.open&&now>=retryAt)start(measured.box);
        if(opened&&plan.release&&!inside){release();return;}
        if(opened)place(measured.box,measured.part,now);
      },
    };
    const push=()=>{
      if(!opened||!loaded)return;
      ready=ready.then(()=>views.theme({id,theme:live.current.theme()})).catch(()=>{});
    };
    control.current.pushTheme=push;
    control.current.enter=back=>{
      ready=ready.then(()=>views.focus({id,direction:back?"back":"forward"})).then(entered=>{
        inside=entered===true;
        if(!entered&&element.matches(":focus"))moveFocus(element,back);
      }).catch(()=>{});
    };
    control.current.retry=()=>{
      if(dead||failed||(shown&&loaded))return;
      if(!opened){retryAt=0;fails=0;return;}
      const own=opens;
      if(!loaded){recover(performance.now(),"manual");return;}
      // A loaded document is a working one: it is put in its place again, and opened afresh only if the main process no longer has it.
      void ask().then(result=>{
        if(own!==opens||dead||!opened)return;
        if(!result.exists||!result.loaded&&!result.busy)recover(performance.now(),"manual");else lastKey="";
      });
    };
    const stop=listen(views,id,report=>{
      const {state}=report;
      if(dead||!opened||report.token!==opens)return;
      if(state==="loaded"){
        loaded=true;lastKey="";health=null;
        if(!everLoaded){everLoaded=true;live.current.onLoad();}
        push();
        const saved=frameStates.recall(who,key);
        if(saved)ready=ready.then(()=>views.restore({id,sig:saved.sig,values:saved.values})).catch(()=>{});
        window.setTimeout(()=>{if(!dead&&loaded)capture(performance.now());},300);
      }else if(state==="failed"){
        if(!failed){failed=true;live.current.onFail();}
      }else if(state==="gone"){
        loaded=false;shown=false;inside=false;
        if(crash(performance.now())){
          // The page keeps what the owner typed, and the next tick opens the document again.
          const through=++opens;
          opened=false;inflight=false;lastKey="";since=null;health=null;
          ready=ready.then(()=>views.close({id,keep:true,through})).then(remember).catch(()=>{});
        }else if(!failed){failed=true;live.current.onFail();}
      }else{
        inside=false;
        moveFocus(element,state==="exit-back");
      }
    });
    const leave=join(sub);
    return ()=>{
      dead=true;leave();stop();
      control.current.pushTheme=()=>{};control.current.enter=()=>{};control.current.retry=()=>{};
      // The state is taken before the view goes, so a document drawn again (a new revision, the panel, a returning tab) starts from it.
      const through=++opens;
      ready=ready.then(()=>views.close({id,keep:true,through})).then(remember).catch(()=>{});
    };
  },[id,url]);
  const into=(back:boolean)=>control.current.enter(back);
  return <div ref={box} className="artifact-viewport" role="group" aria-label={title} tabIndex={0} data-artifact-view={id} data-artifact-url={url}
    onFocus={event=>{if(event.target===event.currentTarget&&event.currentTarget.matches(":focus-visible"))into(backwards);}}
    onKeyDown={event=>{if(event.target===event.currentTarget&&(event.key==="Enter"||event.key===" ")){event.preventDefault();into(false);}}}>
    <img ref={picture} className="artifact-picture" alt="" aria-hidden="true" style={{display:"none"}}/>
    {slow&&<div className="artifact-slow" role="status"><span>Still opening this document.</span><Button variant="quiet" onClick={()=>control.current.retry()}>Try again</Button></div>}
  </div>;
}
