import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { ArrowsInSimple, CalendarBlank, ChartBar, ChatCircle, CheckCircle, GearSix, Graph, Kanban, Heartbeat, House, MagnifyingGlass, NotePencil, Pulse, SidebarSimple } from "@phosphor-icons/react";
import { Button } from "../ui/Controls";
import "./desktop-navigation.css";

const groups = [
  [{id:"home",label:"Home",Icon:House}, {id:"search",label:"Search",Icon:MagnifyingGlass}],
  [{id:"chat",label:"Chat",Icon:ChatCircle}, {id:"notes",label:"Notes",Icon:NotePencil}, {id:"tasks",label:"Tasks",Icon:CheckCircle}, {id:"calendar",label:"Calendar",Icon:CalendarBlank}],
  [{id:"knowledge",label:"Knowledge graph",Icon:Graph},{id:"factory",label:"Factory",Icon:Kanban}, {id:"health",label:"Health",Icon:Heartbeat}, {id:"usage",label:"Usage",Icon:ChartBar}, {id:"status",label:"Service status",Icon:Pulse}],
] as const;
const settings = {id:"settings",label:"Settings",Icon:GearSix} as const;
export const destinations=[...groups.flat(),settings];
type Link = typeof groups[number][number] | typeof settings;
export type Section = "chat" | "notes" | "tasks";
export type Destination = Link["id"] | "appearance";
export type DesktopPage = Exclude<Destination,Section>;
export function navigationLabel(current:Destination) {
  return current==="appearance"?"Appearance":destinations.find(item=>item.id===current)?.label;
}
const preference = "jarvis.windows.sidebar.collapsed";
function storedPreference(): boolean | null {
  try {
    const value=localStorage.getItem(preference);
    return value==="true" ? true : value==="false" ? false : null;
  } catch { return null; }
}

export function DesktopNavigation({current,onOpen,onReturn,reduced}:{current:Destination;onOpen:(id:Destination)=>void;onReturn:()=>void;reduced:boolean}) {
  const aside=useRef<HTMLElement>(null),toggle=useRef<HTMLButtonElement>(null);
  const [narrow,setNarrow]=useState(()=>matchMedia("(max-width:760px)").matches);
  const [saved,setSaved]=useState(storedPreference);
  const [drawer,setDrawer]=useState(false);
  const collapsed=narrow?!drawer:saved??false;
  const [hint,setHint]=useState<{name:string;left:number;top:number}|null>(null);
  function showHint(target:HTMLElement,name:string){
    if(!collapsed)return;
    const rect=target.getBoundingClientRect();
    setHint({name,left:rect.right+9,top:rect.top+rect.height/2});
  }
  useEffect(()=>{
    const mq=matchMedia("(max-width:760px)");
    const resize=()=>{setNarrow(mq.matches);setDrawer(false);setHint(null);};
    mq.addEventListener("change",resize);
    window.addEventListener("resize",resize);
    return ()=>{mq.removeEventListener("change",resize);window.removeEventListener("resize",resize);};
  },[]);
  useEffect(()=>{
    if(!drawer || !narrow)return;
    const dismiss=(e:PointerEvent)=>{if(!aside.current?.contains(e.target as Node))setDrawer(false);};
    const esc=(e:KeyboardEvent)=>{if(e.key==="Escape"){e.preventDefault();e.stopPropagation();setDrawer(false);toggle.current?.focus();}};
    document.addEventListener("pointerdown",dismiss,true);document.addEventListener("keydown",esc,true);
    return ()=>{document.removeEventListener("pointerdown",dismiss,true);document.removeEventListener("keydown",esc,true);};
  },[drawer,narrow]);
  function changeWidth(){
    setHint(null);
    if(narrow){setDrawer(!drawer);return;}
    setSaved(!collapsed);
    try {localStorage.setItem(preference,String(!collapsed));} catch { /* The preference still applies to this window. */ }
  }
  function link({id,label,Icon}:Link) {
    const active=current===id || id==="settings" && current==="appearance";
    const name=id==="search"?"Search notes, tasks and conversation":label;
    return <Button key={id} variant="quiet" className="nav-destination" aria-label={name} aria-current={active?"page":undefined}
      aria-keyshortcuts={id==="search"?"Control+k":undefined} data-tone={["calendar","tasks","status","health"].includes(id)?"secondary":"primary"}
      onMouseEnter={e=>showHint(e.currentTarget,name)} onMouseLeave={()=>setHint(null)}
      onFocus={e=>showHint(e.currentTarget,name)} onBlur={()=>setHint(null)}
      onClick={()=>{setHint(null);setDrawer(false);onOpen(id);}}>
      {active&&<motion.i aria-hidden="true" layoutId="desktop-nav-selection" className="nav-selection" transition={reduced?{duration:0}:{type:"spring",stiffness:520,damping:40}}/>}
      <Icon aria-hidden="true" size={21} weight={active?"duotone":"regular"}/><span className="nav-label">{label}</span>
    </Button>;
  }
  return <div className="nav-slot" data-collapsed={collapsed} data-reduced={reduced}>
    <aside ref={aside} className="desktop-nav" aria-label="Sidebar" onScrollCapture={()=>setHint(null)}>
      <div className="nav-brand"><Button ref={toggle} variant="icon" className="nav-toggle" aria-label={collapsed?"Expand sidebar":"Collapse sidebar"}
        title={collapsed?"Expand sidebar":"Collapse sidebar"} aria-expanded={!collapsed} aria-controls="desktop-destinations" onClick={changeWidth}><SidebarSimple size={21} aria-hidden="true"/></Button><span className="nav-label">Jarvis</span></div>
      <nav id="desktop-destinations" aria-label="App navigation">{groups.map(group=><div key={group[0].id} className="nav-group">{group.map(link)}</div>)}</nav>
      <footer>{link(settings)}<Button variant="quiet" className="nav-destination nav-back" aria-label="Back to widget" onMouseEnter={e=>showHint(e.currentTarget,"Back to widget")} onMouseLeave={()=>setHint(null)} onFocus={e=>showHint(e.currentTarget,"Back to widget")} onBlur={()=>setHint(null)} onClick={onReturn}><ArrowsInSimple size={20}/><span className="nav-label">Back to widget</span></Button></footer>
    </aside>
    {hint&&collapsed&&createPortal(<span className="nav-hint" aria-hidden="true" style={{left:hint.left,top:hint.top}}>{hint.name}</span>,document.body)}
  </div>;
}
