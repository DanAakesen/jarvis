import { useId, useLayoutEffect, useRef } from "react";
import "./composer-glass.css";

import compact from './glass-compact.png';
import wide from './glass-wide.png';
import tall from './glass-tall.png';

export function ComposerGlass() {
  const id="lens-"+useId().replace(/[^a-z0-9_-]/gi,"");
  const map=useRef<SVGFEImageElement>(null);
  useLayoutEffect(()=>{
    const image=map.current!;
    const form=image.closest("form")!, lane=form.parentElement!;
    const feed=lane.querySelector<HTMLElement>(".chat-messages");
    const settled=performance.now()+(form.closest(".widget")?240:0);
    let size="",timer=0,frame=0;
    function measure(){
      const width=form.offsetWidth,height=form.offsetHeight;
      const next=width+"x"+height;
      if(!width||!height||size===next)return;
      const atEnd=feed&&feed.scrollHeight-feed.scrollTop-feed.clientHeight<4;
      lane.style.setProperty("--composer-room",height+"px");
      if(atEnd)feed.scrollTop=feed.scrollHeight;
      size=next;
      clearTimeout(timer);
      timer=window.setTimeout(()=>{
        // The immutable textures encode rounded-edge refraction at common composer aspect ratios.
        image.setAttribute("href",height>145?tall:width/height>6.5?wide:compact);
        form.style.setProperty("--composer-lens","url(#"+id+")");
      },Math.max(60,settled-performance.now()));
    }
    const schedule=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(measure);};
    schedule();
    const observer=new ResizeObserver(schedule);
    observer.observe(form);
    return ()=>{
      clearTimeout(timer);cancelAnimationFrame(frame);observer.disconnect();
      lane.style.removeProperty("--composer-room");
      form.style.removeProperty("--composer-lens");
    };
  },[id]);
  return <svg width="0" height="0" aria-hidden="true" style={{position:"absolute",pointerEvents:"none"}}>
    <defs><filter id={id} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
      <feImage ref={map} x="0%" y="0%" width="100%" height="100%" preserveAspectRatio="none" result="bend"/>
      {/* Keep the bend inside the bevel so text passing under the rim stays upright. */}
      <feDisplacementMap in="SourceGraphic" in2="bend" scale="6" xChannelSelector="R" yChannelSelector="G"/>
    </filter></defs>
  </svg>;
}
