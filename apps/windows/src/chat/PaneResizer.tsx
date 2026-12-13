import type { Dispatch,SetStateAction } from "react";
export type PaneSize={width:number;setWidth:Dispatch<SetStateAction<number>>};
export function PaneResizer({width,setWidth,label,onDrag}:PaneSize & {label:string;onDrag?:(dragging:boolean)=>void}) {
  return <div role="separator" aria-label={label} tabIndex={0} aria-orientation="vertical" aria-valuenow={width} aria-valuemin={28} aria-valuemax={65} className="side-panel-resizer"
      onPointerDown={e=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);onDrag?.(true);}}
      onLostPointerCapture={()=>onDrag?.(false)}
      onDoubleClick={()=>setWidth(40)}
      onPointerMove={e=>{if(!e.currentTarget.hasPointerCapture(e.pointerId))return;const bounds=e.currentTarget.closest(".desktop-columns")!.getBoundingClientRect();setWidth(Math.min(65,Math.max(28,Math.round((bounds.right-e.clientX)/bounds.width*100))));}}
      onPointerUp={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);}}
      onKeyDown={e=>{if(e.key==="ArrowLeft"||e.key==="ArrowRight"){e.preventDefault();setWidth(w=>Math.max(28,Math.min(65,w+(e.key==="ArrowLeft"?2:-2))));}}}/>;
}
