/**
 * The feed Dan explicitly selected (a window, a display or the camera), as the page holds it, so the optional Live call can offer it in its one offer (shared/live-voice.mjs).
 * `useVisualFeed` is the only writer and keeps owning the capture: Live reads the feed, follows `gone`, and ends the capture only through `stop`. Nothing here selects a source:
 * Dan's own choice in the picker (or the camera) is the only way a feed appears.
 */
export type SharedFeed={source:"camera"|"screen";stream:MediaStream;label:string;stop:()=>void};
export type FeedEvent={type:"added"|"gone";feed:SharedFeed};
type Listener=(event:FeedEvent)=>void;

const feeds=new Map<object,SharedFeed>();
const listeners=new Set<Listener>();
const emit=(event:FeedEvent)=>{for(const listener of [...listeners])listener(event);};

/** One owner (one `useVisualFeed`) publishes its feed, or `null` when it ends. A replaced feed is `gone` first. */
export function publishFeed(owner:object,feed:SharedFeed|null){
  const before=feeds.get(owner);
  if(feed)feeds.set(owner,feed);else feeds.delete(owner);
  if(before&&before!==feed)emit({type:"gone",feed:before});
  if(feed&&feed!==before)emit({type:"added",feed});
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
 * so a choice Dan was still making for the call (the picker, the permission, the start) ends with it and never leaves a capture running; a feed he chose before the call is left alone.
 */
let calling=false;
const callEnds=new Set<()=>void>();
export const callBegan=()=>{calling=true;};
export const inCall=()=>calling;
export function callOver(){
  calling=false;
  for(const end of [...callEnds])end();
}
export function watchCallEnd(end:()=>void){
  callEnds.add(end);
  return ()=>{callEnds.delete(end);};
}
