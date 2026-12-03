import {useEffect,useRef} from "react";
import idleHeader from "./idle-112.webp";
import idleStage from "./idle-360.webp";
import type {OrbInput} from "./orb-worker";
import type {JarvisOrbState} from "./shared/voice-presentation";

export function JarvisOrb({awake,reduced,activity="idle",levels,large=false}:{
  awake:boolean; reduced:boolean; activity?:JarvisOrbState; large?:boolean; levels?:()=>{input:number;playback:number};
}){
  const reactive=activity!=="idle"||!!levels;
  const host=useRef<HTMLSpanElement>(null);
  const current=useRef({awake,reduced,activity,levels});
  current.current={awake,reduced,activity,levels};
  const refresh=useRef(()=>{});
  useEffect(()=>{refresh.current();},[awake,reduced,activity,levels]);
  useEffect(()=>{
    const parent=host.current;
    if(!parent||!reactive)return;
    const canvas=document.createElement("canvas");
    canvas.style.cssText="display:block;width:100%;height:100%";
    let worker:Worker,surface:OffscreenCanvas;
    try{
      worker=new Worker(new URL("./orb-worker.ts",import.meta.url),{type:"module"});
      surface=canvas.transferControlToOffscreen();
    }catch{return;}
    worker.onmessage=event=>{if(event.data==="painted")parent!.dataset.painted="true";};
    worker.onerror=()=>{delete parent!.dataset.painted;canvas.hidden=true;worker.terminate();};
    parent.append(canvas);
    let size=parent.clientWidth;
    let inView=true;
    function values():OrbInput{
      const state=current.current;
      return {awake:state.awake,reduced:state.reduced,activity:state.activity,...(state.levels?.()??{input:0,playback:0}),size,dpr:Math.min(devicePixelRatio,2),visible:inView&&!document.hidden};
    }
    worker.postMessage({surface,settings:values()},[surface]);
    const send=()=>worker.postMessage({settings:values()});
    refresh.current=send;
    const resize=new ResizeObserver(([entry])=>{size=entry.contentRect.width;send();});
    resize.observe(parent);
    const visibility=new IntersectionObserver(([entry])=>{inView=entry.isIntersecting;send();});
    visibility.observe(parent);
    document.addEventListener("visibilitychange",send);
    const audioTimer=window.setInterval(()=>{if(current.current.levels&&inView&&!document.hidden)send();},80);
    return ()=>{
      refresh.current=()=>{};resize.disconnect();visibility.disconnect();clearInterval(audioTimer);
      document.removeEventListener("visibilitychange",send);worker.terminate();canvas.remove();delete parent!.dataset.painted;
    };
  },[reactive]);
  return <span ref={host} className="orb-canvas" style={{display:"block"}} aria-hidden="true"><img className="orb-poster" src={reduced?"./jarvis-orb.png":large?idleStage:idleHeader} alt=""/></span>;
}