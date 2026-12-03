import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowElbowDownLeft, Globe, MagnifyingGlass, Palette, Plus } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import type { Library } from "../library/useLibrary";
import { destinations, type Destination } from "./DesktopNavigation";
import "./desktop-commands.css";

export function DesktopCommands({page,go,library,browse}:{
  page:Destination;go:(id:Destination)=>void;library:Library;browse:()=>void;
}){
  const [trail,setTrail]=useState({pages:[page],position:0});
  const [query,setQuery]=useState("");
  const [index,setIndex]=useState(0);
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    setTrail(old=>{
      if(old.pages[old.position]===page)return old;
      const pages=[...old.pages.slice(0,old.position+1),page].slice(-80);
      return {pages,position:pages.length-1};
    });
  },[page]);
  function step(delta:number){
    const position=trail.position+delta;
    if(!trail.pages[position])return;
    setTrail({...trail,position});
    go(trail.pages[position]);
  }
  const draft=(kind:"notes"|"tasks")=>{
    const {draft:item,anchor}=library[kind];
    return !!item&&(!anchor||JSON.stringify(item)!==JSON.stringify(anchor));
  };
  function create(kind:"notes"|"tasks"){
    go(kind);
    if(!draft(kind)&&!library.saving){
      if(kind==="notes")library.newNote();
      else library.newTask();
    }
  }
  const actions=[
    {label:draft("notes")?"Resume note":"New note",Icon:Plus,key:"Ctrl N",run:()=>create("notes")},
    {label:draft("tasks")?"Resume task":"New task",Icon:Plus,key:"Ctrl ⇧ N",run:()=>create("tasks")},
    {label:"New browser tab",Icon:Globe,key:"Ctrl T",run:browse},
    ...destinations.map(d=>({...d,key:d.id==="search"?"Ctrl K":"",run:()=>go(d.id)})),
    {label:"Appearance",Icon:Palette,key:"",run:()=>go("appearance")}
  ];
  const matches=actions.filter(a=>a.label.toLowerCase().includes(query.trim().toLowerCase()));
  function invoke(i:number){
    const action=matches[i];
    if(action){dialog.current?.close();action.run();}
  }
  function show(){
    setQuery("");setIndex(0);
    const sheet=dialog.current;
    const bounds=sheet?.closest(".full-chat-app")?.querySelector(".full-chat-main")?.getBoundingClientRect();
    if(!sheet||!bounds)return;
    const width=Math.min(520,bounds.width-24);
    Object.assign(sheet.style,{top:bounds.top+16+"px",left:bounds.left+(bounds.width-width)/2+"px",width:width+"px",maxHeight:bounds.height-32+"px"});
    sheet.showModal();
    sheet.querySelector("input")?.focus();
  }
  useEffect(()=>{
    const handler=(event:KeyboardEvent)=>{
      if(event.defaultPrevented||event.isComposing||event.repeat||document.querySelector("dialog[open]"))return;
      const key=event.key.toLowerCase();
      if(event.altKey&&!event.ctrlKey&&["arrowleft","arrowright"].includes(key)){
        event.preventDefault();step(key==="arrowleft"?-1:1);
      }else if(event.ctrlKey&&!event.altKey){
        if(key==="p"&&event.shiftKey){event.preventDefault();show();}
        if(key==="n"){event.preventDefault();create(event.shiftKey?"tasks":"notes");}
        if(key==="t"&&!event.shiftKey){event.preventDefault();browse();}
      }
    };
    window.addEventListener("keydown",handler);
    return ()=>window.removeEventListener("keydown",handler);
  });
  useLayoutEffect(()=>{dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block:"nearest"});},[query,index]);
  return <div className="desktop-commands">
    <IconButton label="Back" disabled={trail.position===0} onClick={()=>step(-1)}><ArrowLeft size={16}/></IconButton>
    <IconButton label="Forward" disabled={trail.position===trail.pages.length-1} onClick={()=>step(1)}><ArrowRight size={16}/></IconButton>
    <IconButton label="Quick actions" aria-keyshortcuts="Control+Shift+P" onClick={show}><MagnifyingGlass size={16}/></IconButton>
    <dialog ref={dialog} className="command-palette" aria-label="Quick actions"
      onKeyDown={e=>{
        e.stopPropagation();
        if(e.key==="Enter"){e.preventDefault();invoke(index);}
        if(matches.length&&(e.key==="ArrowUp"||e.key==="ArrowDown")){
          e.preventDefault();setIndex(i=>(i+(e.key==="ArrowUp"?-1:1)+matches.length)%matches.length);
        }
      }}
      onClick={e=>{if(e.target===dialog.current)dialog.current?.close();}}>
      <label><MagnifyingGlass size={19}/>
        <input role="combobox" aria-label="Find an action" aria-controls="quick-actions" aria-expanded="true"
          aria-activedescendant={matches[index]?"quick-"+index:undefined} placeholder="Open a page or start something…"
          value={query} onChange={e=>{setQuery(e.target.value);setIndex(0);}}/>
        <Button variant="quiet" onClick={()=>dialog.current?.close()}>Esc</Button>
      </label>
      <div id="quick-actions" role="listbox" aria-label="Actions">
        {matches.map(({label,Icon,key},i)=><Button key={label} variant="quiet" role="option" id={"quick-"+i} tabIndex={-1}
          aria-selected={index===i} onPointerMove={()=>setIndex(i)} onClick={()=>invoke(i)}>
          <Icon size={19}/>{label}<small>{key}</small>{index===i&&<ArrowElbowDownLeft size={15}/>}
        </Button>)}
        {!matches.length&&<p>No matching actions</p>}
      </div>
    </dialog>
  </div>;
}
