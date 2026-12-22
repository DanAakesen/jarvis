import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Camera, Monitor, X } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../design/Buttons";
import { devicePreferences } from "../ui/device-preferences";
import { captureHeld, captureState, currentCall, holdCapture, publishFeed, watchCallEnd, watchCaptures } from "./live-video";

type Choice = {id:string;name:string};
type Feed = {source:"screen"|"camera";stream:MediaStream;label:string};
const release=(stream?:MediaStream)=>stream?.getTracks().forEach(t=>t.stop());

export function useVisualFeed(voice=false,shared:LiveShare=null) {
  const api=window.jarvisWindow;
  const video=useRef<HTMLVideoElement>(null);
  const live=useRef<Feed|null>(null);
  const epoch=useRef(0);
  // The Live call the choice or capture in hand was made in (0: no call, an ordinary Chat capture). It ends with that call (`watchCallEnd` below), and a permission that answers after another call began is not kept either.
  const bound=useRef(0);
  const owner=useRef({});
  // 0: no Live call; 1: a Live call with no capture in hand; 2: a Live call that has one being asked for or running (this hook's or the other one's).
  const onCall=useSyncExternalStore(watchCaptures,captureState);
  const [feed,setFeed]=useState<Feed|null>(null);
  const [choices,setChoices]=useState<Choice[]>();
  const [selection,setSelection]=useState("");
  const [error,setError]=useState("");
  const [starting,setStarting]=useState(false);

  function stop() {
    epoch.current++;
    bound.current=0;
    release(live.current?.stream);
    live.current=null;
    publishFeed(owner.current,null);
    setFeed(null);setChoices(undefined);setSelection("");setStarting(false);setError("");
  }
  useEffect(()=>{
    const off=api?.onMediaStop(stop);
    // A pick still open, asking for permission or starting when its Live call ends stops with it, so a late grant never leaves the camera or screen running.
    const over=watchCallEnd(call=>{if(bound.current===call)stop();});
    const hide=()=>{if(document.hidden)stop();};
    document.addEventListener("visibilitychange",hide);
    return ()=>{
      off?.();
      over();
      document.removeEventListener("visibilitychange",hide);
      epoch.current++;
      release(live.current?.stream);
      live.current=null;
      publishFeed(owner.current,null);
    };
  },[api]);
  useEffect(()=>{
    if(feed&&video.current)video.current.srcObject=feed.stream;
  },[feed]);
  // A picker left open while the other one (the composer's "+" or the Voice stage) took the call's capture closes: the call has its one capture.
  useEffect(()=>{
    if(onCall===2&&choices&&!feed&&!starting){setChoices(undefined);setSelection("");}
  },[onCall,choices,feed,starting]);

  // One capture at a time on a Live call: a second choice while one is being asked for or running leaves it as it is and says what to do. A choice with no call replaces the old one.
  function refused(){
    if(!captureHeld())return false;
    setChoices(undefined);setSelection("");
    setError("Stop the sharing in hand before choosing another source.");
    return true;
  }
  // The choice is still wanted: nothing stopped it, and the call it was made in is still the one that is on.
  const wanted=(request:number,call:number)=>epoch.current===request&&(call===0||currentCall()===call);

  async function list(){
    if(!api||refused())return;
    stop();
    const call=bound.current=currentCall();
    const request=epoch.current;
    setStarting(true);
    try{
      const devices=await api.listDisplays();
      if(wanted(request,call))setChoices(devices);
    }catch{
      if(wanted(request,call))setError("Could not list windows. Try again.");
    }finally{
      if(epoch.current===request){
        if(wanted(request,call))setStarting(false);else stop();
      }
    }
  }
  async function start(source:"camera"|"screen",choice?:Choice){
    if(!api||source==="screen"&&!choice||refused())return;
    stop();
    const call=bound.current=holdCapture(owner.current);
    setStarting(true);
    const request=epoch.current;
    try{
      const camera=devicePreferences().camera;
      if(choice)await api.chooseDisplay(choice.id);
      else await api.prepareCamera();
      if(!wanted(request,call))return;
      const stream=choice
        ?await navigator.mediaDevices.getDisplayMedia({video:{frameRate:5},audio:false})
        :await navigator.mediaDevices.getUserMedia({video:{...(camera?{deviceId:{exact:camera}}:{}),width:{ideal:1280}},audio:false});
      if(!wanted(request,call)){release(stream);return;}
      stream.getVideoTracks()[0].onended=()=>{if(epoch.current===request)stop();};
      const picked:Feed={source,stream,label:choice?.name??"Camera"};
      live.current=picked;
      // The optional Live call reads this feed only through the registry, and ends the capture only through `stop` (a stale call never stops a newer feed).
      publishFeed(owner.current,{...picked,stop:()=>{if(live.current===picked)stop();}});
      setFeed(picked);
    }catch{
      if(wanted(request,call))setError("Sharing could not start. Check Windows permissions and select the source again.");
    }finally{
      if(epoch.current===request){
        if(!wanted(request,call))stop();
        else{setStarting(false);if(!live.current)publishFeed(owner.current,null);}
      }
    }
  }
  function sample() {
    if(!feed)return undefined;
    const v=video.current;
    if(!v||!feed.stream.active||!v.videoWidth||v.readyState<2||feed.stream.getVideoTracks()[0]?.muted){
      throw Error("Wait for the preview or stop sharing.");
    }
    const c=document.createElement("canvas");
    const scale=Math.min(1,1280/v.videoWidth,720/v.videoHeight);
    c.width=Math.max(1,Math.round(v.videoWidth*scale));
    c.height=Math.max(1,Math.round(v.videoHeight*scale));
    try{
      c.getContext("2d")!.drawImage(v,0,0,c.width,c.height);
      return {source:feed.source,frame:c.toDataURL("image/jpeg",0.7).split(",")[1]};
    }finally{c.width=c.height=0;}
  }
  const close=<IconButton label="Stop sharing" onClick={stop}><X size={16}/></IconButton>;
  // What the preview says is about its own source: only the capture the call actually shares reads as shared.
  const caption=(picked:Feed)=>!shared
    ?voice?"One frame per spoken request":"One frame with each sent message"
    :shared.state==="running"&&shared.source===picked.source&&shared.label===picked.label?"Shared live with Jarvis":"Not shared with Jarvis yet";
  const controls=<>
    {starting&&<div className="visual-feed" role="status">Starting preview…{close}</div>}
    {choices&&<div className="visual-feed">
      <SelectField label="Share" value={selection} onChange={setSelection}>
        <option value="">Choose a window or display</option>
        {choices.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
      </SelectField>
      <Button disabled={!selection} onClick={()=>void start("screen",choices.find(x=>x.id===selection))}>Preview</Button>{close}
    </div>}
    {feed&&<div className="visual-feed">
      <video ref={video} autoPlay muted playsInline aria-label="Sharing preview"/>
      <div><strong>{feed.label}</strong><small>{caption(feed)}</small></div>
      {close}
    </div>}
    {error&&<div className="visual-feed" role="alert">{error}<IconButton label="Dismiss" onClick={()=>setError("")}><X/></IconButton></div>}
  </>;
  const actions=api?[
    {label:"Share window or screen",Icon:Monitor,run:list,source:"screen" as const},
    {label:"Live camera",Icon:Camera,run:()=>start("camera"),source:"camera" as const},
  ]:[];
  return {actions,controls,stop,sample,setError,starting,busy:onCall===2,source:feed?.source};
}

/** The Live call's continuous video as the page knows it: `state` is "off" when nothing is shared (`null`: no Live call), and `source` and `label` name the capture that is shared, stopped or revoked. */
export type LiveShare={state:"running"|"stopped"|"revoked"|"off";source?:"camera"|"screen";label?:string}|null;
export const NOT_SHARING:LiveShare={state:"off"};

/**
 * The camera and screen actions a call offers: the Voice stage's buttons (VoiceSharing) and the composer's "+" (ChatComposer) both read it, so there is one rule. Without a Live call (`live` null) every action is offered.
 * On a Live call (`live` is the continuous video's state, or "off" when nothing is shared) they are offered only where the call takes video (shared/live-voice.mjs): after Dan stopped the video (choosing the same source
 * again resumes it), and, on a call whose host reserved video (`choices`: the sources Dan may still choose), from the start for those sources only. Never while a video is sharing, and never on a call that declared
 * no video or whose video Jarvis ended.
 */
export function offeredSources<T extends {source:"camera"|"screen"}>(actions:T[],live:LiveShare,choices:("camera"|"screen")[]|null=null):T[] {
  const open=live===null||live.state==="stopped"||(live.state==="off"&&!!choices?.length);
  return open?actions.filter(({source})=>!choices||choices.includes(source)):[];
}

/**
 * The share buttons and the preview of a voice call. On a Live call the per-request frames of the Realtime call do not exist, so that bridge stays off; the buttons follow `offeredSources`.
 * A choice is announced to Jarvis first and captured only when it accepts, and switching source is a Stop and a new choice.
 */
export function VoiceSharing({slot,preview,live=null,choices=null}:{slot:HTMLElement|null;preview?:HTMLElement|null;live?:LiveShare;choices?:("camera"|"screen")[]|null}) {
  const feed=useVisualFeed(true,live);
  const api=window.jarvisWindow;
  const ref=useRef(feed);ref.current=feed;
  useEffect(()=>{
    if(!api||!feed.source||live)return;
    const off=api.onVoiceEvent(e=>{
      if(e.type==="jarvis.voice.visual.error")ref.current.setError("Jarvis could not see this frame.");
      if(e.type==="jarvis.voice.visual.request"&&e.source===ref.current.source){
        let frame;
        try{frame=ref.current.sample()?.frame;}catch{ref.current.setError("Preview unavailable.");}
        api.voiceFrame({type:"jarvis.voice.visual.result",id:e.id,frame});
      }
    });
    api.voiceFrame({type:"jarvis.voice.visual.source",source:feed.source});
    return ()=>{off();api.voiceFrame({type:"jarvis.voice.visual.source",source:null});};
  },[feed.source,api,live]);
  const offered=offeredSources(feed.actions,live,choices);
  // The two share buttons sit with the other voice controls; the picker and the preview stay at the top of the stage.
  return <>{slot&&offered.length>0&&createPortal(offered.map(({Icon,label,run})=>
    <IconButton key={label} label={label} aria-pressed={feed.source===(label==="Live camera"?"camera":"screen")} disabled={feed.starting||!!feed.source||feed.busy} onClick={()=>void run()}><Icon size={19}/></IconButton>),slot)}
    {preview?createPortal(feed.controls,preview):<div className="voice-visual">{feed.controls}</div>}</>;
}
