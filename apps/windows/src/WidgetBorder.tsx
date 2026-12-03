import {motion,useTransform,type MotionValue} from "motion/react";

export function WidgetBorder({width,height,bottom,reduced,trigger}:{
  width:MotionValue<number>;height:MotionValue<number>;bottom:boolean;reduced:boolean;trigger:string;
}){
  function half(side:number){
    const w=width.get(),h=height.get(),r=Math.min(20,(w-1)/2,(h-1)/2);
    const edgeX=side<0 ? 0.5 : w-0.5, inside=edgeX-side*r;
    const startY=bottom?h-.5:.5, finishY=h-startY, dy=bottom?-1:1;
    return `M ${w/2} ${startY} H ${inside} Q ${edgeX} ${startY} ${edgeX} ${startY+dy*r} V ${finishY-dy*r} Q ${edgeX} ${finishY} ${inside} ${finishY} H ${w/2}`;
  }
  const left=useTransform(()=>half(-1)),right=useTransform(()=>half(1));
  return <g key={trigger} className="widget-border" fill="none" stroke="var(--amber)" strokeWidth={0.8} aria-hidden="true">
    {[left,right].map((d,i)=><motion.path key={i} d={d} initial={{pathLength:0,opacity:0.75}}
      animate={{pathLength:1,opacity:[0.75,0.75,0]}} transition={{
        pathLength:{duration:reduced?0:.55,ease:[.2,.7,.3,1]},opacity:{duration:reduced ? 0.12 : 0.9,times:[0,.65,1]}
      }}/>)}
  </g>;
}
