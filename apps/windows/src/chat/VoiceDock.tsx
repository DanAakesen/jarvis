import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowsInLineHorizontal, ArrowsOutLineHorizontal, Microphone, MicrophoneSlash, PhoneDisconnect, Waveform, X } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { callClock } from "../../shared/chat.mjs";
import type { PreviewChat } from "./usePreviewChat";
import "./voice-dock.css";

const key="jarvis.windows.voice.width";
const clamp=(n:number)=>Math.max(240,Math.min(420,n));
function initialWidth(){
  try{return clamp(Number(localStorage.getItem(key))||300);}catch{return 300;}
}
export function useVoiceDock(active:boolean){
  const root=useRef<HTMLDivElement>(null);
  const [width,setWidth]=useState(initialWidth);
  const [space,setSpace]=useState(0);
  const [compact,shrink]=useState(false);
  const [hidden,hide]=useState<boolean|null>(null);
  useLayoutEffect(()=>{
    const el=root.current;
    if(!active||!el){hide(null);return;}
    const size=()=>setSpace(el.clientWidth);
    size();
    const observer=new ResizeObserver(size);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[active]);
  const max=Math.min(420,space-360);
  const mode=hidden||(hidden===null&&space<410)?"hidden":compact||max<240?"compact":"expanded";
  function resize(value:number){
    const next=clamp(Math.round(Math.min(max,value)));
    setWidth(next);
    try{localStorage.setItem(key,String(next));}catch{/* session only */}
  }
  return {root,mode,max,width:Math.min(width,max),resize,shrink,hide:()=>hide(true),restore:()=>{hide(false);shrink(false);}};
}
function Timer({since}:{since:number|null}){
  const [now,tick]=useState(Date.now);
  useLayoutEffect(()=>{const id=setInterval(()=>tick(Date.now()),1000);return ()=>clearInterval(id);},[]);
  return since===null?null:<time>{callClock(Math.max(0,now-since))}</time>;
}
export function VoiceDock({dock,chat,full,children}:{dock:ReturnType<typeof useVoiceDock>;chat:PreviewChat;full:boolean;children:ReactNode}){
  const grab=useRef(0);
  useLayoutEffect(()=>{
    if(!full||!chat.state.voice)return;
    const root=dock.root.current;
    if(!root)return;
    if(dock.mode==="hidden")root.querySelector<HTMLButtonElement>(".voice-pill button")?.focus({preventScroll:true});
    else if(root.querySelector(".voice-pill")===null&&document.activeElement===document.body)root.querySelector<HTMLButtonElement>(".voice-controls button[aria-pressed]")?.focus({preventScroll:true});
  },[full,chat.state.voice,dock.mode,dock.root]);
  if(!full)return <>{children}</>;
  if(!chat.state.voice)return null;
  const expanded=dock.mode==="expanded";
  return <aside aria-label="Voice" className="jv voice-dock" hidden={dock.mode==="hidden"} style={{width:expanded?dock.width:64}}>
    <div className="voice-dock-head">
      {expanded&&<><b>Voice</b><Timer since={chat.voiceSince}/></>}
      {dock.max>=240&&<IconButton label={expanded?"Compact Voice":"Expand Voice"} onClick={()=>dock.shrink(expanded)}>
        {expanded?<ArrowsInLineHorizontal size={17}/>:<ArrowsOutLineHorizontal size={17}/>}
      </IconButton>}
      <IconButton label="Hide Voice panel" onClick={dock.hide}><X size={16}/></IconButton>
    </div>
    {children}
    {expanded&&<div role="separator" aria-label="Voice panel width" aria-orientation="vertical" tabIndex={0}
      aria-valuenow={dock.width} aria-valuemin={240} aria-valuemax={dock.max}
      className="voice-resize" onDoubleClick={()=>dock.resize(300)}
      onPointerDown={e=>{if(e.button===0){grab.current=e.clientX-dock.width;e.currentTarget.setPointerCapture(e.pointerId);}}}
      onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))dock.resize(e.clientX-grab.current);}}
      onKeyDown={e=>{
        const values:Record<string,number>={ArrowLeft:dock.width-12,ArrowRight:dock.width+12,Home:240,End:dock.max};
        if(Object.hasOwn(values,e.key)){e.preventDefault();dock.resize(values[e.key]);}
      }}/>}
  </aside>;
}
VoiceDock.Header=function VoiceHeader({chat,restore}:{chat:PreviewChat;restore:()=>void}){
  const muted=chat.state.muted;
  return <div className="voice-pill">
    <button className="jv-btn jv-btn--ghost" aria-label="Restore Voice panel" onClick={restore}><Waveform size={18}/><span>{muted?"Muted":chat.status}</span><Timer since={chat.voiceSince}/></button>
    <IconButton label={muted?(chat.state.micWait?"Microphone waiting for Jarvis to take your message":"Unmute microphone"):"Mute microphone"} disabled={chat.state.micWait&&muted} onClick={()=>chat.dispatch({type:"mute"})}>{muted?<MicrophoneSlash/>:<Microphone/>}</IconButton>
    <IconButton className="voice-hangup" label="End voice and return to typing" onClick={()=>chat.dispatch({type:"voice",active:false})}><PhoneDisconnect/></IconButton>
  </div>;
};
