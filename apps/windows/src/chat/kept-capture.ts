/**
 * The capture behind a selected feed. It belongs to the view that started it (`useVisualFeed`) and ends with that view, unless a running Live call still needs it: then it is kept here,
 * still published and still sending, until another view takes it back or the call lets it go. It never starts anything, and Dan's stop, the window's media stop, a hidden window and the
 * end of the track end it wherever it is.
 */
import { publishFeed, watchCallEnd, type SharedFeed } from "./live-video";

export type Capture=SharedFeed&{done:boolean;ended?:()=>void};

const kept=new Set<Capture>();
let holds:(capture:Capture)=>boolean=()=>false;

/** The capture is the published feed itself, so the call's own `stop` ends it wherever it is. `forCall`: it was chosen during a Live call, and ends with that call. Check `done`: the call may refuse it at once. */
export function startCapture(source:Capture["source"],stream:MediaStream,label:string,forCall=false):Capture{
  const hide=()=>{if(document.hidden)capture.stop();};
  const capture:Capture={source,stream,label,done:false,stop(){
    if(capture.done)return;
    capture.done=true;
    kept.delete(capture);
    off?.();
    over?.();
    document.removeEventListener("visibilitychange",hide);
    for(const track of stream.getTracks())track.stop();
    publishFeed(capture,null);
    capture.ended?.();
  }};
  const off=window.jarvisWindow?.onMediaStop(capture.stop);
  const over=forCall?watchCallEnd(()=>capture.stop()):undefined;
  document.addEventListener("visibilitychange",hide);
  stream.getVideoTracks()[0].onended=()=>capture.stop();
  publishFeed(capture,capture);
  return capture;
}
/** A view is going away. */
export function leaveCapture(capture:Capture){
  capture.ended=undefined;
  if(!capture.done&&holds(capture))kept.add(capture);else capture.stop();
}
/** A view is back or new: its own capture if that one was kept, or, for a call's view (`any`), whichever capture the call kept. */
export function takeCapture(own:Capture|null,any:boolean):Capture|null{
  if(own&&kept.delete(own))return own;
  const found=any?kept.values().next().value:undefined;
  if(found)kept.delete(found);
  return found??null;
}
/** Ends every kept capture the call no longer needs. */
export function sweepCaptures(){for(const capture of [...kept])if(!holds(capture))capture.stop();}
/** The call says which captures it needs. The returned function withdraws that. */
export function keepFor(needs:(capture:Capture)=>boolean){
  holds=needs;
  return ()=>{holds=()=>false;sweepCaptures();};
}
