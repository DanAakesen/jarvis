import {useLayoutEffect,useRef,useState} from "react";
import {ArrowsOutSimple,Minus,Plus,X} from "@phosphor-icons/react";
import {Button, IconButton} from "../design/Buttons";
import "./image-viewer.css";

export function ImageViewer({url,title,loaded,fail}:{url:string;title:string;loaded:()=>void;fail:()=>void}) {
  const [open,setOpen]=useState(false);
  const [zoom,setZoom]=useState(1);
  const dialog=useRef<HTMLDialogElement>(null);
  const view=useRef<HTMLDivElement>(null);
  const center=useRef([.5,.5]);

  useLayoutEffect(()=>{
    const node=dialog.current;
    if(!node)return;
    const area=node.closest(".context-tile,.chat-view,.full-chat-main,.panel-shell")??document.documentElement;
    function place(){
      const rect=area.getBoundingClientRect();
      const left=Math.max(0,rect.left),top=Math.max(0,rect.top);
      Object.assign(node!.style,{left:left+"px",top:top+"px",width:Math.min(innerWidth,rect.right)-left+"px",height:Math.min(innerHeight,rect.bottom)-top+"px"});
    }
    place();
    node.showModal();
    const observer=new ResizeObserver(place);observer.observe(area);
    window.addEventListener("resize",place);
    return ()=>{observer.disconnect();window.removeEventListener("resize",place);};
  },[open]);

  function scale(next:number){
    const el=view.current!;
    center.current=[(el.scrollLeft+el.clientWidth/2)/el.scrollWidth,(el.scrollTop+el.clientHeight/2)/el.scrollHeight];
    setZoom(Math.min(8,Math.max(1,next)));
  }
  useLayoutEffect(()=>{
    const el=view.current;
    if(el){
      el.scrollLeft=center.current[0]*el.scrollWidth-el.clientWidth/2;
      el.scrollTop=center.current[1]*el.scrollHeight-el.clientHeight/2;
    }
  },[zoom]);
  return <>
    <button type="button" className="image-preview" aria-label={"Enlarge "+title} onClick={()=>{setZoom(1);setOpen(true);}}>
      <img alt={title} src={url} onLoad={loaded} onError={fail}/>
      <ArrowsOutSimple size={18} aria-hidden/>
    </button>
    {open&&<dialog ref={dialog} className="image-viewer" aria-label={title||"Image"} onClose={()=>setOpen(false)}
      onKeyDown={e=>{
        if(e.key==="Escape"){e.stopPropagation();return;}
        if(e.ctrlKey||e.metaKey||e.altKey)return;
        if(["+","=","-","0"].includes(e.key)){
          e.preventDefault();e.stopPropagation();
          scale(e.key==="0"?1:zoom+(e.key==="-"?-.5:.5));
        }
      }}>
      <div className="image-actions">
        <span title={title}>{title}</span>
        <IconButton label="Zoom out" disabled={zoom===1} onClick={()=>scale(zoom-.5)}><Minus size={17}/></IconButton>
        <Button variant="quiet" aria-label="Fit image" onClick={()=>scale(1)}>{zoom===1?"Fit":zoom+"×"}</Button>
        <IconButton label="Zoom in" disabled={zoom===8} onClick={()=>scale(zoom+.5)}><Plus size={17}/></IconButton>
        <IconButton label="Close image" onClick={()=>dialog.current?.close()}><X size={17}/></IconButton>
      </div>
      <div ref={view} tabIndex={0} aria-label="Scroll image" onDoubleClick={()=>scale(zoom===1?2:1)}>
        <img src={url} alt={title} draggable={false} onError={fail} style={{width:100*zoom+"%",height:100*zoom+"%"}}/>
      </div>
    </dialog>}
  </>;
}
