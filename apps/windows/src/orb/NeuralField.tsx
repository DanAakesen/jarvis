import { useEffect, useRef } from "react";
import { createOrbAnimator } from "./shared/jarvis-orb-motion";
import type { JarvisOrbState } from "./shared/voice-presentation";

// Normalized anchors and undirected links from JarvisCore/JarvisNeuralNetwork.swift.
const anchors = [
  [.81,.055],[.143,.238],[.977,.284],[.027,.488],[.904,.665],[.089,.794],[.911,.859],
  [-.08,.185],[.97,-.05],[1.08,.36],[-.08,.55],[.32,1.05],[.74,1.05],[1.08,.62],
];
const edges = [[1,4],[0,5],[0,1],[0,2],[2,4],[4,6],[3,5],[1,3],[1,7],[0,8],[2,9],[3,10],[5,11],[6,12],[4,13],[2,14],[3,14],[6,14]];
// Visible destinations alternate with the branches that carry a signal offscreen.
const routes = [
  [14,2,0], [14,3,5], [14,6,4], [14,3,1], [14,2], [14,6], [14,3],
  [14,2,9], [14,3,1,7], [14,6,12], [14,2,0,8], [14,3,5,11], [14,2,4,13], [14,3,10],
];
type Point = {x:number;y:number};

function routePoint(points:Point[],lengths:number[],distance:number):Point {
  for(let i=0;i<lengths.length;i++){
    if(distance<=lengths[i] || i===lengths.length-1){
      const blend=Math.max(0,Math.min(1,distance/Math.max(1,lengths[i])));
      return {x:points[i].x+(points[i+1].x-points[i].x)*blend,y:points[i].y+(points[i+1].y-points[i].y)*blend};
    }
    distance-=lengths[i];
  }
  return points[0];
}

export function NeuralField({activity,still,voice,levels}:{activity:JarvisOrbState;still:boolean;voice:boolean;levels:()=>{input:number;playback:number}}) {
  const audio=useRef(levels);
  audio.current=levels;
  const ref=useRef<HTMLCanvasElement>(null);
  const state=useRef({activity,still,voice});
  const wake=useRef(()=>{});
  useEffect(()=>{state.current={activity,still,voice};wake.current();},[activity,still,voice]);
  useEffect(()=>{
    const canvas=ref.current;
    const context=canvas?.getContext("2d");
    const orb=canvas?.parentElement?.querySelector(".chat-orb-depth");
    if(!canvas||!context||!orb)return;
    const ctx=context;
    let width=0,height=0,frame=0,lastPaint=0,lastTick=0,untilNext=.12,sequence=0,measureUntil=0;
    const animator=createOrbAnimator();
    const volleys = new Map<number,{route:number;start:number;inbound:boolean;warm:boolean}>();
    let center={x:0,y:0},radius=0,secondary="",primary="";
    function measureOrb(){
      const scene=canvas!.getBoundingClientRect(), globe=orb!.getBoundingClientRect();
      if(!scene.width||!scene.height)return;
      center={x:(globe.left+globe.width/2-scene.left)*width/scene.width,y:(globe.top+globe.height/2-scene.top)*height/scene.height};
      radius=globe.width*width/scene.width*.46;
    }
    function circle(point:Point,r:number){
      ctx.beginPath();ctx.arc(point.x,point.y,r,0,Math.PI*2);ctx.fill();
    }
    function light(point:Point,tone:string,level:number,size:number){
      if(level<=0)return;
      ctx.fillStyle=tone;ctx.globalAlpha=.07*level;circle(point,size*3.4);
      ctx.globalAlpha=.17*level;circle(point,size*1.9);
      ctx.globalAlpha=.9*level;circle(point,size);
    }
    function draw(now:number){
      frame=0;
      if(document.hidden||!width||!height)return;
      const {activity,still,voice}=state.current;
      if(now<measureUntil)measureOrb();
      if(!still&&now-lastPaint<15){frame=requestAnimationFrame(draw);return;}
      const dt=lastTick?Math.min(.08,(now-lastTick)/1000):0;
      lastTick=lastPaint=now;
      const busy=activity==="tool"||activity==="thinking";
      const level=voice?audio.current():undefined;
      const {flow:clock,motion}=animator.step(dt,{awake:(voice||busy) ? .65 : .35,state:activity,
        reducedMotion:still,input:level?.input??0,playback:level?.playback??0});
      if(still){volleys.clear();untilNext=.12;}
      const points=anchors.map(([x,y])=>({x:x*width,y:y*height})).concat(center);
      ctx.clearRect(0,0,width,height);
      ctx.save();
      ctx.beginPath();ctx.rect(0,0,width,height);ctx.moveTo(center.x+radius,center.y);ctx.arc(center.x,center.y,radius,0,2*Math.PI);ctx.clip("evenodd");
      ctx.strokeStyle=secondary;ctx.lineWidth=.85;ctx.globalAlpha=voice ? .23 : .155;
      ctx.beginPath();
      for(const [a,b] of edges){ctx.moveTo(points[a].x,points[a].y);ctx.lineTo(points[b].x,points[b].y);}
      ctx.stroke();
      for(let i=0;i<7;i++)light(points[i],secondary,.47,1.45);
      if(!still){
        const rate=.34+.2*motion.awake+1.5*motion.think+2.4*motion.tool+
          motion.speak*(.5+1.6*motion.speech)+motion.listen*(.25+1.6*motion.input);
        untilNext=Math.min(untilNext-dt,1.6/rate);
        if(untilNext<=0 && volleys.size<9){
          const route=(sequence*5)%routes.length;
          volleys.set(sequence++,{route,start:clock,inbound:motion.listen>.5,warm:motion.tool>.5});
          untilNext=(.8+.35*Math.abs(Math.sin(sequence*2.7)))/rate;
        }
        for(const [id,volley] of volleys){
          const path=routes[volley.route].map(index=>points[index]);
          const lengths=path.slice(1).map((p,i)=>Math.hypot(p.x-path[i].x,p.y-path[i].y));
          const length=lengths.reduce((sum,n)=>sum+n,0);
          const speed=Math.max(110,Math.min(390,Math.hypot(width,height)*.31));
          const {inbound}=volley;
          const outward=inbound?0:length/speed;
          const age=clock-volley.start;
          const returning=inbound||age>outward+.28;
          const distance=returning?length-Math.max(0,age-outward-(inbound?0:.28))*speed*(inbound?1:1.25):Math.min(length,age*speed);
          const tone=volley.warm?primary:secondary;
          const flash=age-(inbound?0:outward);
          if(flash>=0&&flash<2.4)light(path[path.length-1],tone,Math.exp(-flash*2.7),2.6);
          if(distance<0 && flash>=2.4){volleys.delete(id);continue;}
          if(distance<0||(!returning&&age>outward))continue;
          const trail=Math.min(48,length*.17);
          const head=routePoint(path,lengths,distance);
          let previous=routePoint(path,lengths,distance+(returning?trail:-trail));
          ctx.strokeStyle=tone;ctx.lineCap="round";
          for(let step=1;step<=5;step++){
            const t=step/5;
            const next=routePoint(path,lengths,distance+(returning?1:-1)*trail*(1-t));
            ctx.globalAlpha=.65*t*t;ctx.lineWidth=1+t;
            ctx.beginPath();ctx.moveTo(previous.x,previous.y);ctx.lineTo(next.x,next.y);ctx.stroke();previous=next;
          }
          light(head,tone,.92,1.9);
        }
      }
      ctx.restore();
      if(!still||now<measureUntil)frame=requestAnimationFrame(draw);
    }
    function refresh(){
      cancelAnimationFrame(frame);frame=0;lastTick=0;
      width=canvas!.clientWidth;height=canvas!.clientHeight;
      if(!width||!height||document.hidden)return;
      const ratio=Math.min(window.devicePixelRatio||1,1.5);
      const w=Math.round(width*ratio),h=Math.round(height*ratio);
      if(canvas!.width!==w||canvas!.height!==h){canvas!.width=w;canvas!.height=h;}
      ctx.setTransform(w/width,0,0,h/height,0,0);
      secondary=getComputedStyle(canvas!).color;
      primary=getComputedStyle(canvas!).getPropertyValue("--amber").trim()||"#ffb45c";
      measureUntil=performance.now()+750;measureOrb();
      frame=requestAnimationFrame(draw);
    }
    wake.current=refresh;
    const resize=new ResizeObserver(refresh);resize.observe(canvas);
    const theme=new MutationObserver(refresh);
    theme.observe(document.documentElement,{attributes:true,attributeFilter:["style","data-theme"]});
    document.addEventListener("visibilitychange",refresh);refresh();
    return ()=>{wake.current=()=>{};cancelAnimationFrame(frame);resize.disconnect();theme.disconnect();document.removeEventListener("visibilitychange",refresh);};
  },[]);
  return <canvas className="chat-orb-field" ref={ref} aria-hidden="true"/>;
}
