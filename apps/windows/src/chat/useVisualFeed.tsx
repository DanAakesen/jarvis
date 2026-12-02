import { useEffect, useRef, useState } from "react";
import { Camera, Monitor, X } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../ui/Controls";
import { devicePreferences } from "../ui/device-preferences";

type Choice = {id:string;name:string};
type Feed = {source:"screen"|"camera";stream:MediaStream;label:string};
const release=(stream?:MediaStream)=>stream?.getTracks().forEach(t=>t.stop());

export function useVisualFeed() {
  const api=window.jarvisWindow;
  const video=useRef<HTMLVideoElement>(null);
  const live=useRef<Feed|null>(null);
  const epoch=useRef(0);
  const [feed,setFeed]=useState<Feed|null>(null);
  const [choices,setChoices]=useState<Choice[]>();
  const [selection,setSelection]=useState("");
  const [error,setError]=useState("");
  const [starting,setStarting]=useState(false);

  function stop() {
    epoch.current++;
    release(live.current?.stream);
    live.current=null;
    setFeed(null);setChoices(undefined);setSelection("");setStarting(false);setError("");
  }
  useEffect(()=>{
    const off=api?.onMediaStop(stop);
    const hide=()=>{if(document.hidden)stop();};
    document.addEventListener("visibilitychange",hide);
    return ()=>{
      off?.();
      document.removeEventListener("visibilitychange",hide);
      epoch.current++;
      release(live.current?.stream);
    };
  },[api]);
  useEffect(()=>{
    if(feed&&video.current)video.current.srcObject=feed.stream;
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
      stream.getVideoTracks()[0].onended=()=>{if(epoch.current===request)stop();};
      live.current={source,stream,label:choice?.name??"Camera"};
      setFeed(live.current);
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
      <video ref={video} autoPlay muted playsInline aria-label="Sharing preview"/>
      <div><strong>{feed.label}</strong><small>One frame with each sent message</small></div>
      {close}
    </div>}
    {error&&<div className="visual-feed" role="alert">{error}<IconButton label="Dismiss" onClick={()=>setError("")}><X/></IconButton></div>}
  </>;
  const actions=api?[
    {label:"Share window or screen",Icon:Monitor,run:list},
    {label:"Live camera",Icon:Camera,run:()=>start("camera")},
  ]:[];
  return {actions,controls,stop,sample,setError,starting};
}
