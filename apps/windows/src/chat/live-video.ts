/**
 * The feed Dan explicitly selected (a window, a display or the camera), as the page holds it, so the optional Live call can offer it in its one offer (shared/live-voice.mjs).
 * `useVisualFeed` is the only writer and keeps owning the capture: Live reads the feed, follows `gone`, and ends the capture only through `stop`. Nothing here selects a source:
 * Dan's own choice in the picker (or the camera) is the only way a feed appears.
 */
export type SharedFeed={source:"camera"|"screen";stream:MediaStream;label:string;stop:()=>void};
export type FeedEvent={type:"added"|"gone";feed:SharedFeed};
type Listener=(event:FeedEvent)=>void;

const feeds=new Map<object,SharedFeed>();
// Owners whose capture is still being asked for (the permission, the start): held from the choice until the feed is published or the choice ends.
const holds=new Set<object>();
const listeners=new Set<Listener>();
const emit=(event:FeedEvent)=>{for(const listener of [...listeners])listener(event);};
const watchers=new Set<()=>void>();
const changed=()=>{for(const watcher of [...watchers])watcher();};

/** One owner (one `useVisualFeed`) publishes its feed, or `null` when it ends. A replaced feed is `gone` first. Either way the owner no longer holds a pending choice. */
export function publishFeed(owner:object,feed:SharedFeed|null){
  const before=feeds.get(owner);
  holds.delete(owner);
  if(feed)feeds.set(owner,feed);else feeds.delete(owner);
  if(before&&before!==feed)emit({type:"gone",feed:before});
  if(feed&&feed!==before)emit({type:"added",feed});
  changed();
}
/** The most recent feed whose capture is still running. */
export function currentFeed():SharedFeed|null{
  let found:SharedFeed|null=null;
  for(const feed of feeds.values())if(feed.stream.getVideoTracks().some(track=>track.readyState==="live"))found=feed;
  return found;
}
export function watchFeeds(listener:Listener){
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}

/**
 * Whether a Live call is on, from its press until the host let go of everything it took. The host says so (shared/live-voice.mjs `video.began` and `video.over`), however the call ends,
 * so a choice Dan was still making for the call (the picker, the permission, the start) ends with it and never leaves a capture running; a feed he chose before the call survives a call that fails or drops, and ends when he presses End (`stopAllCaptures`).
 * Each call has its own number, and a choice carries the number of the call it was made in (0: no call, an ordinary Chat capture), so a permission that arrives after End, or after the next call began, is
 * recognised as another call's and its tracks are released, never kept as a preview.
 */
let calling=false;
let calls=0;
const callEnds=new Set<(call:number)=>void>();
export function callBegan(){
  // A call that begins while another is still on ends the older one first: its choices never carry over.
  if(calling)callOver();
  calls++;
  calling=true;
  changed();
}
export const inCall=()=>calling;
/** The number of the Live call that is on, or 0 when none is. */
export const currentCall=()=>(calling?calls:0);
export function callOver(){
  if(!calling)return;
  const ended=calls;
  calling=false;
  changed();
  for(const end of [...callEnds])end(ended);
}
export function watchCallEnd(end:(call:number)=>void){
  callEnds.add(end);
  return ()=>{callEnds.delete(end);};
}

/** Dan pressed End: every capture stops, pending or running, including one asked for or chosen before the call. */
const stopAlls=new Set<()=>void>();
export function stopAllCaptures(){
  for(const stop of [...stopAlls])stop();
}
export function watchStopAll(stop:()=>void){
  stopAlls.add(stop);
  return ()=>{stopAlls.delete(stop);};
}

/**
 * One capture at a time on a Live call: while one is being asked for or running (whoever started it, the composer's "+" or the Voice stage), another choice is refused and Dan stops the first one before choosing the other.
 * Two captures would leave the call with one it shares and one it never takes. Without a call nothing is refused: a new Chat choice replaces the old one.
 */
export const captureHeld=()=>captureState()===2;
/** 0: no Live call, 1: a call with no capture in hand, 2: a call with a capture being asked for or running. A primitive, so a component can follow it. */
export const captureState=():0|1|2=>(calling?(holds.size>0||feeds.size>0?2:1):0);
/** The owner begins a choice's capture; returns the call it was made in (0: none). It is held until the feed is published or `publishFeed(owner,null)` ends it. */
export function holdCapture(owner:object){
  holds.add(owner);
  changed();
  return currentCall();
}
export function watchCaptures(watcher:()=>void){
  watchers.add(watcher);
  return ()=>{watchers.delete(watcher);};
}
