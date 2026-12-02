import { useId, useLayoutEffect, useRef } from "react";
import "./composer-glass.css";

// R and G encode horizontal and vertical offsets. Flat glass in the
// middle, with a smooth bend along the rounded perimeter.
function lensMap(width:number,height:number,radius:number) {
  const canvas=document.createElement("canvas");
  canvas.width=Math.min(480,Math.ceil(width/2));
  canvas.height=Math.min(240,Math.ceil(height/2));
  const ctx=canvas.getContext("2d")!;
  const pixels=ctx.createImageData(canvas.width,canvas.height);
  for(let i=0;i<pixels.data.length;i+=4){
    const x=((i/4%canvas.width+.5)/canvas.width-.5)*width;
    const y=((Math.floor(i/4/canvas.width)+.5)/canvas.height-.5)*height;
    const nx=Math.max(0,Math.abs(x)-width/2+radius);
    const ny=Math.max(0,Math.abs(y)-height/2+radius);
    const length=Math.hypot(nx,ny);
    const t=Math.max(0,Math.min(1,(radius-length)/17));
    const bend=length?116*Math.sin(Math.PI*t)*(1-t)/length:0;
    pixels.data[i]=128-Math.sign(x)*nx*bend;
    pixels.data[i+1]=128-Math.sign(y)*ny*bend;
    pixels.data[i+2]=128;
    pixels.data[i+3]=255;
  }
  ctx.putImageData(pixels,0,0);
  return canvas.toDataURL();
}

export function ComposerGlass() {
  const id="lens-"+useId().replace(/[^a-z0-9_-]/gi,"");
  const map=useRef<SVGFEImageElement>(null);
  useLayoutEffect(()=>{
    const image=map.current!;
    const form=image.closest("form")!, lane=form.parentElement!;
    const feed=lane.querySelector<HTMLElement>(".chat-messages");
    const settled=performance.now()+(form.closest(".widget")?240:0);
    let size="",timer=0;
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
        const radius=parseFloat(getComputedStyle(form).borderTopLeftRadius)||24;
        image.setAttribute("href",lensMap(width,height,radius));
        form.style.setProperty("--composer-lens","url(#"+id+")");
      },Math.max(60,settled-performance.now()));
    }
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(form);
    return ()=>{
      clearTimeout(timer);observer.disconnect();
      lane.style.removeProperty("--composer-room");
      form.style.removeProperty("--composer-lens");
    };
  },[id]);
  return <svg width="0" height="0" aria-hidden="true" style={{position:"absolute",pointerEvents:"none"}}>
    <defs><filter id={id} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
      <feImage ref={map} x="0%" y="0%" width="100%" height="100%" preserveAspectRatio="none" result="bend"/>
      <feDisplacementMap in="SourceGraphic" in2="bend" scale="36" xChannelSelector="R" yChannelSelector="G"/>
    </filter></defs>
  </svg>;
}
