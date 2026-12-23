import { useEffect, useRef, useState } from "react";
import { devicePreferences } from "../ui/device-preferences";
import { Camera, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { watchStopAll } from "./live-video";

export function CameraCapture({onClose,onPhoto}:{onClose:()=>void;onPhoto:(file:File)=>void}){
  const video=useRef<HTMLVideoElement>(null);
  const close=useRef(onClose);
  close.current=onClose;
  const [ready,setReady]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    let cancelled=false;
    let stream:MediaStream|undefined;
    const stop=()=>{
      cancelled=true;
      stream?.getTracks().forEach(track=>track.stop());
    };
    const end=()=>{stop();close.current();};
    const off=window.jarvisWindow?.onMediaStop(end);
    const offEnd=watchStopAll(end);
    const hidden=()=>{if(document.hidden)end();};
    const escape=(event:KeyboardEvent)=>{
      if(event.key==="Escape"){event.stopImmediatePropagation();end();}
    };
    document.addEventListener("visibilitychange",hidden);
    window.addEventListener("keydown",escape,true);
    async function start(){
      await window.jarvisWindow?.prepareCamera();
      if(cancelled)return;
      stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{...(devicePreferences().camera?{deviceId:{exact:devicePreferences().camera}}:{}),width:{ideal:1920},height:{ideal:1080}}});
      if(cancelled||!video.current){stop();return;}
      video.current.srcObject=stream;
      stream.getVideoTracks()[0].onended=end;
    }
    void start().catch(()=>{if(!cancelled)setError("Camera unavailable. Check Windows camera access or choose a photo.");});
    return ()=>{stop();off?.();offEnd();document.removeEventListener("visibilitychange",hidden);window.removeEventListener("keydown",escape,true);};
  },[]);
  function capture(){
    const source=video.current;
    if(!source?.videoWidth)return;
    setReady(false);
    const canvas=document.createElement("canvas");
    canvas.width=source.videoWidth;
    canvas.height=source.videoHeight;
    canvas.getContext("2d")!.drawImage(source,0,0);
    canvas.toBlob(blob=>{
      if(!video.current)return;
      if(!blob){setError("Could not capture this photo.");return;}
      onPhoto(new File([blob],"Camera-"+Date.now()+".jpg",{type:"image/jpeg"}));
      onClose();
    },"image/jpeg",.92);
  }
  return <section className="composer-camera" aria-label="Camera">
    {error?<p role="alert">{error}</p>:<video ref={video} autoPlay muted playsInline onLoadedData={()=>setReady(true)}/>}
    <footer><IconButton label="Close camera" autoFocus onClick={onClose}><X size={19}/></IconButton>
      <Button variant="primary" disabled={!ready||!!error} onClick={capture}><Camera size={18}/>Take photo</Button>
    </footer>
  </section>;
}
