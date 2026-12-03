import {getLatticeModel, latticeDetailForSize, makeLatticeScene} from "./shared/jarvis-lattice";
import {createOrbAnimator} from "./shared/jarvis-orb-motion";
import {paintLattice} from "./shared/jarvis-lattice-painter";
import type {JarvisOrbState} from "./shared/voice-presentation";

export type OrbInput = {
  awake:boolean; reduced:boolean; activity:JarvisOrbState; input:number; playback:number;
  size:number; dpr:number; visible:boolean;
};

let canvas:OffscreenCanvas | undefined;
let context:OffscreenCanvasRenderingContext2D | null;
let settings:OrbInput;
let frame=0;
let last=0,painted=false;
const animator=createOrbAnimator();
const model=getLatticeModel();

function draw(now:number){
  frame=0;
  if(!canvas||!context||!settings.visible||!settings.size)return;
  const {size,dpr,reduced,awake,activity,input,playback}=settings;
  const pixels=Math.round(size*dpr);
  if(canvas.width!==pixels)canvas.width=canvas.height=pixels;
  const interval=awake?32:64;
  if(reduced||now-last>=interval){
    const pose=animator.step(Math.min(.12,(now-last)/1000),{awake:awake ? 0.65 : 0.35,state:activity,input,playback,reducedMotion:reduced});
    last=now;
    context.setTransform(dpr,0,0,dpr,0,0);
    // The shared iPhone/web painter uses only the common 2D drawing API.
    paintLattice(context as unknown as CanvasRenderingContext2D,makeLatticeScene(model,pose,latticeDetailForSize(size)),pose,{size});
    if(!painted){painted=true;self.postMessage("painted");}
  }
  if(!reduced)frame=requestAnimationFrame(draw);
}
self.onmessage=(event:MessageEvent<{surface?:OffscreenCanvas;settings:OrbInput}>)=>{
  if(event.data.surface){
    canvas=event.data.surface;
    context=canvas.getContext("2d");
  }
  settings=event.data.settings;
  if(!settings.visible){cancelAnimationFrame(frame);frame=0;}
  else if(!frame)frame=requestAnimationFrame(draw);
};