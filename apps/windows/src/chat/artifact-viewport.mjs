// Geometry and bookkeeping for the placeholder that stands where a generated document is drawn. The document itself lives in a native view
// owned by the main process (electron/artifact-view.mjs); the page only says where it goes and how much of it the page leaves showing.
// Everything here is plain data in, plain data out, so it can be tested without a window.

export const reach={near:200,far:600,linger:1500};
const clean=value=>Number.isFinite(value)?value:0;

export function intersect(a,b){
  if(!a||!b)return null;
  const left=Math.max(a.x,b.x),top=Math.max(a.y,b.y),right=Math.min(a.x+a.width,b.x+b.width),bottom=Math.min(a.y+a.height,b.y+b.height);
  return right>left&&bottom>top?{x:left,y:top,width:right-left,height:bottom-top}:null;
}

export const rectOfBox=box=>({x:clean(box.left),y:clean(box.top),width:clean(box.width),height:clean(box.height)});

/** The part of `box` that every clipping ancestor leaves showing, or null. */
export function visibleIn(box,clips){
  let part=box.width>0&&box.height>0?box:null;
  for(const clip of clips)part=intersect(part,clip);
  return part;
}

/** How far `box` is from showing in the clipped area, along the scroll direction. Zero while any part of it shows. */
export function gapOf(box,clips){
  if(!(box.width>0&&box.height>0))return Infinity;
  let area=null;
  for(const clip of clips)area=area?intersect(area,clip)??clip:clip;
  if(!area)return 0;
  if(box.y+box.height<area.y)return area.y-(box.y+box.height);
  if(box.y>area.y+area.height)return box.y-(area.y+area.height);
  return 0;
}

/** Hysteresis for holding a view: it opens when the placeholder is near, and is released only after it has been well away for a while, so a
 *  reader who scrolls back and forth does not pay for a new page each time. `since` is when the placeholder first went far, or null. */
export function allocation({gap,opened,since,now}){
  if(!opened)return {open:gap<=reach.near,release:false,since:null};
  if(gap<=reach.far)return {open:false,release:false,since:null};
  const from=since??now;
  return {open:false,release:now-from>=reach.linger,since:from};
}

/** `clear(x,y)` says whether the placeholder itself is what the page shows at that point (nothing of the page lies over it). Returns the
 *  largest top-to-bottom stretch of `part` that is clear across its width, or null when too little remains. A native view cannot have a hole,
 *  so a floating bar over the middle of a document cuts the document at the bar, and the rest of the placeholder shows the last picture. */
export function clearRegion(part,clear,{rows=32,fine=6,gap=48,min=48}={}){
  if(!part)return null;
  // Columns are close enough to meet a toast or a menu of ordinary size wherever it sits, not only at the middle and the edges.
  const inset=Math.min(2,part.width/2),count=Math.max(3,Math.ceil(part.width/gap)+1);
  const xs=Array.from({length:count},(_,i)=>part.x+inset+(part.width-2*inset)*i/(count-1));
  const free=y=>xs.every(x=>clear(x,y));
  const edge=Math.min(2,part.height/2),first=part.y+edge,last=part.y+part.height-edge;
  const ys=[];
  for(let y=first;y<last;y+=rows)ys.push(y);
  ys.push(last);
  const flags=ys.map(free);
  if(flags.every(Boolean))return part;
  let run=null,start=-1;
  for(let i=0;i<=ys.length;i++){
    const ok=i<ys.length&&flags[i];
    if(ok&&start<0)start=i;
    if(!ok&&start>=0){
      if(!run||i-start>run.to-run.from+1)run={from:start,to:i-1};
      start=-1;
    }
  }
  if(!run)return null;
  // The stretch is found a row at a time; its two ends are then moved out to where the cover really starts.
  let top=ys[run.from],bottom=ys[run.to];
  if(run.from===0)top=part.y;else for(let y=ys[run.from]-fine;y>ys[run.from-1];y-=fine){if(!free(y))break;top=y;}
  if(run.to===ys.length-1)bottom=part.y+part.height;else for(let y=ys[run.to]+fine;y<ys[run.to+1];y+=fine){if(!free(y))break;bottom=y;}
  return bottom-top>=min?{x:part.x,y:top,width:part.width,height:bottom-top}:null;
}

/** The last picture of each document, kept in memory so a placeholder that is hidden, loading or released still shows what it looked like. One
 *  account at a time, and a bounded number of pictures. */
export function createSnapshots(limit=40){
  let owner=null;
  const pictures=new Map();
  const switchTo=who=>{if(who!==owner){pictures.clear();owner=who;}};
  return {
    keep:switchTo,
    set(who,key,picture){switchTo(who);pictures.delete(key);if(!picture)return;pictures.set(key,picture);while(pictures.size>limit)pictures.delete(pictures.keys().next().value);},
    get:(who,key)=>who===owner?pictures.get(key)??null:null,
    forget(){pictures.clear();owner=null;},
    size:()=>pictures.size,
  };
}
export const snapshots=createSnapshots();

/** Past this many crashes in a minute a document is reported as failed instead of being opened again. */
export function crashBudget(limit=3,span=60000){
  let times=[];
  return at=>{times=times.filter(t=>at-t<span);times.push(at);return times.length<=limit;};
}

/** Notices a document that the page says should be on screen and is not, and tells a slow one from a stuck one and a working one from one that was
 *  lost. `expected` is whether the page wants the document showing now, `ok` whether it is, `loaded` whether the view has reported itself loaded, and
 *  `health` what the main process said when asked (`{at,exists,pending,loaded,busy}`, or null before it was asked).
 *
 *  - A view that has not loaded is waited for `loading` ms, then asked. While it is still making progress (`busy`) it is waited for again; only one
 *    that is making none is opened again ("recover"), and the `attempts`+1th such time in a row is "fail". Progress does not last for ever either: past
 *    `ceiling` ms of waiting in all, an answer of "busy" no longer counts.
 *  - A view that the main process has already loaded, whose report has not reached the page, is a late report until it is shown to be a lost one: it is
 *    given one more `grace` ms before it is asked again and, only if the report is still missing then, treated as lost. A report that crosses the
 *    `loading` deadline by a little is therefore not a second open, and one that never comes costs `loading`+`grace` ms per try.
 *  - A view that has loaded but is not shown is asked after `grace` ms. If the main process still has it loaded it is only placed again ("place", at
 *    most `places` times, then it is left alone for the person to retry): a working document is never closed for being placed late. Only a view the
 *    main process no longer has is opened again.
 *  - `slow` is true once the wait has lasted `slowAfter` ms, so the page can offer "Try again" long before any of this gives up.
 *  The verdict is "probe" while an answer is needed and "wait" otherwise; showing (`ok`) or nothing expected ends the wait. */
export function blankWatch({grace=8000,loading=20000,slowAfter=8000,ceiling=120000,attempts=2,places=3}={}){
  let since=null,phase=false,tries=0,began=null,slow=false,placed=0,inFlight=false;
  const fresh=(health,limit)=>!!health&&since!==null&&health.at>=since+limit;
  const clear=()=>{since=null;began=null;slow=false;placed=0;inFlight=false;};
  return {
    check(now,expected,ok,loaded=true,health=/** @type {{at:number,exists:boolean,pending:boolean,loaded:boolean,busy:boolean}|null} */(null)){
      if(!expected){clear();return "ok";}
      if(ok){clear();tries=0;return "ok";}
      if(began===null)began=now;
      slow=now-began>=slowAfter;
      if(since===null||phase!==loaded){since=now;phase=loaded;inFlight=false;}
      if(loaded&&placed>places)return "wait";
      const limit=loaded||inFlight?grace:loading;
      if(now-since<limit)return "wait";
      if(!fresh(health,limit))return "probe";
      if(loaded&&health.exists&&health.loaded){since=now;return ++placed<=places?"place":"wait";}
      if(!loaded&&(health.busy||health.pending)&&now-began<ceiling){since=now;return "wait";}
      if(!loaded&&!inFlight&&health.exists&&health.loaded){since=now;inFlight=true;return "wait";}
      since=null;placed=0;inFlight=false;
      return ++tries<=attempts?"recover":"fail";
    },
    get slow(){return slow;},
    reset(){clear();},
  };
}
