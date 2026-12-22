import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, Monitor, X } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../design/Buttons";
import { devicePreferences } from "../ui/device-preferences";
import { leaveCapture, startCapture, takeCapture, type Capture } from "./kept-capture";

type Choice = {id:string;name:string};
const release=(stream?:MediaStream)=>stream?.getTracks().forEach(t=>t.stop());

export function useVisualFeed(voice=false,shared:"running"|"stopped"|"revoked"|"off"|null=null) {
  const api=window.jarvisWindow;
  const video=useRef<HTMLVideoElement|null>(null);
  const live=useRef<Capture|null>(null);
  const epoch=useRef(0);
  const [feed,setFeed]=useState<Capture|null>(null);
  const [choices,setChoices]=useState<Choice[]>();
  const [selection,setSelection]=useState("");
  const [error,setError]=useState("");
  const [starting,setStarting]=useState(false);

  const dropped=()=>{live.current=null;setFeed(null);};
  function stop() {
    epoch.current++;
    live.current?.stop();
    live.current=null;
    setFeed(null);setChoices(undefined);setSelection("");setStarting(false);setError("");
  }
  useEffect(()=>{
    const off=api?.onMediaStop(stop);
    const hide=()=>{if(document.hidden)stop();};
    document.addEventListener("visibilitychange",hide);
    // A view that comes back (another page, the widget unfolding) shows the capture the running call kept.
    const own=live.current,capture=takeCapture(own,voice);
    live.current=capture;
    if(capture){capture.ended=dropped;setFeed(capture);}else if(own)setFeed(null);
    setStarting(false);
    return ()=>{
      off?.();
      document.removeEventListener("visibilitychange",hide);
      epoch.current++;
      if(live.current)leaveCapture(live.current);
    };
  },[api]);
  // A ref, not an effect: the preview can be mounted again (its place appears later) while the feed stays the same.
  const preview=useCallback((element:HTMLVideoElement|null)=>{
    video.current=element;
    if(element&&feed)element.srcObject=feed.stream;
  },[feed]);

  async function list(){
    if(!api)return;
    stop();
    const request=epoch.current;
    setStarting(true);
    try{
      const devices=await api.listDisplays();
      if(epoch.current===request)setChoices(devices);
    }catch{
      if(epoch.current===request)setError("Could not list windows. Try again.");
    }finally{if(epoch.current===request)setStarting(false);}
  }
  async function start(source:"camera"|"screen",choice?:Choice){
    if(!api||source==="screen"&&!choice)return;
    stop();
    setStarting(true);
    const request=epoch.current;
    try{
      const camera=devicePreferences().camera;
      if(choice)await api.chooseDisplay(choice.id);
      else await api.prepareCamera();
      if(request!==epoch.current)return;
      const stream=choice
        ?await navigator.mediaDevices.getDisplayMedia({video:{frameRate:5},audio:false})
        :await navigator.mediaDevices.getUserMedia({video:{...(camera?{deviceId:{exact:camera}}:{}),width:{ideal:1280}},audio:false});
      if(epoch.current!==request){release(stream);return;}
      // The optional Live call reads this feed only through the registry, and ends the capture only through `stop` (a stale call never stops a newer feed).
      const picked=startCapture(source,stream,choice?.name??"Camera");
      if(picked.done)return;
      picked.ended=dropped;
      live.current=picked;
      setFeed(picked);
    }catch{
      if(epoch.current===request)setError("Sharing could not start. Check Windows permissions and select the source again.");
    }finally{if(epoch.current===request)setStarting(false);}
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
      <video ref={preview} autoPlay muted playsInline aria-label="Sharing preview"/>
      <div><strong>{feed.label}</strong><small>{shared==="running"?"Shared live with Jarvis":shared!==null?"Not shared with Jarvis yet":voice?"One frame per spoken request":"One frame with each sent message"}</small></div>
      {close}
    </div>}
    {error&&<div className="visual-feed" role="alert">{error}<IconButton label="Dismiss" onClick={()=>setError("")}><X/></IconButton></div>}
  </>;
  const actions=api?[
    {label:"Share window or screen",Icon:Monitor,run:list,source:"screen" as const},
    {label:"Live camera",Icon:Camera,run:()=>start("camera"),source:"camera" as const},
  ]:[];
  return {actions,controls,stop,sample,setError,starting,source:feed?.source};
}

/**
 * The share buttons and the preview of a voice call. On a Live call (`live` is the continuous video's state, or "off" when nothing is shared) the per-request frames of the Realtime call do not
 * exist, so that bridge stays off. The buttons show only after Dan stopped the video: choosing the same source again resumes it. A call that declared no video, or whose video Jarvis ended, takes
 * none until a new Live call, so there is nothing to press (shared/live-voice.mjs). A call whose host reserved video (`choices`: the sources Dan may still choose) shows the buttons for those sources
 * from the start and after a Stop: a choice is announced to Jarvis first and captured only when it accepts, and switching source is a Stop and a new choice.
 */
export function VoiceSharing({slot,preview,live=null,choices=null}:{slot:HTMLElement|null;preview?:HTMLElement|null;live?:"running"|"stopped"|"revoked"|"off"|null;choices?:("camera"|"screen")[]|null}) {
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
  const buttons=live===null||live==="stopped"||(live==="off"&&!!choices?.length);
  const offered=feed.actions.filter(({source})=>!choices||choices.includes(source));
  // The two share buttons sit with the other voice controls; the picker and the preview stay at the top of the stage.
  return <>{slot&&buttons&&createPortal(offered.map(({Icon,label,run})=>
    <IconButton key={label} label={label} aria-pressed={feed.source===(label==="Live camera"?"camera":"screen")} disabled={feed.starting||!!feed.source} onClick={()=>void run()}><Icon size={19}/></IconButton>),slot)}
    {preview?createPortal(feed.controls,preview):<div className="voice-visual">{feed.controls}</div>}</>;
}
