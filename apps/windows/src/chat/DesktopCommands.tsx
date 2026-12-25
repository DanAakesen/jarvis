import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { ArrowLeft, ArrowRight, ChatCircleDots, SidebarSimple, CheckCircle, Globe, MagnifyingGlass, NotePencil, Palette, Plus } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { formatDate, type Library } from "../library/useLibrary";
import { useControl, useControlPart } from "../control/useWorkspaceControl";
import { backItems } from "../control/workspace-control.mjs";
import { destinations, navigationLabel, type Destination } from "./DesktopNavigation";

type Row = { id: string; group: "Go to" | "Tasks" | "Notes" | "Actions"; label: string; Icon: ComponentType<{ size?: number }>; hint?: string; key?: string; run: () => void };

/** Back and forward, and the command palette of the Jarvis design system (Ctrl+K): go to a page, open a task or note, or start something. */
export function DesktopCommands({page,go,library,browse,wide,setWide,sideChat,toggleChat}:{
  sideChat:boolean;toggleChat?:()=>void;
  page:Destination;go:(id:Destination)=>void;library:Library;browse:()=>void;wide:boolean;setWide:(wide:boolean)=>void;
}){
  const [trail,setTrail]=useState({pages:[page],position:0});
  const [query,setQuery]=useState("");
  const [index,setIndex]=useState(0);
  const paletteId=useId();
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
  const previous=trail.pages[trail.position-1];
  useControlPart(useControl(),"back",backItems(previous,previous&&navigationLabel(previous),()=>step(-1)),null);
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
  const text=query.trim().toLowerCase();
  const has=(value:string)=>value.toLowerCase().includes(text);
  // Tasks and notes appear only for a search, a few of each, so the list stays a jump surface and not a second Search page.
  const tasks:Row[]=text?library.tasks.items.filter(task=>!task.done&&has(task.title)).slice(0,5).map(task=>({
    id:"task:"+task.id,group:"Tasks",label:task.title,Icon:CheckCircle,
    hint:[library.taskScope(task),task.due?formatDate(task.due):""].filter(Boolean).join(" · "),
    run:()=>{library.setScope("All");library.tasks.setQuery("");library.tasks.open(task.id);go("tasks");},
  })):[];
  const notes:Row[]=text?library.notes.items.filter(note=>has(note.title)).slice(0,5).map(note=>({
    id:"note:"+note.id,group:"Notes",label:note.title,Icon:NotePencil,hint:note.folder.replaceAll("/"," / ")||"Vault",
    run:()=>{library.setFolder(note.folder);library.notes.setQuery("");void library.notes.open(note.id);go("notes");},
  })):[];
  const rows:Row[]=[
    ...([...destinations.map(d=>({id:"go:"+d.id,group:"Go to" as const,label:d.label,Icon:d.Icon,run:()=>go(d.id)})),
      {id:"go:appearance",group:"Go to" as const,label:"Appearance",Icon:Palette,run:()=>go("appearance")}] satisfies Row[]).filter(row=>has(row.label)),
    ...tasks,...notes,
    ...([
      {id:"new-note",group:"Actions",label:draft("notes")?"Resume note":"New note",Icon:Plus,key:"Ctrl N",run:()=>create("notes")},
      {id:"new-task",group:"Actions",label:draft("tasks")?"Resume task":"New task",Icon:Plus,key:"Ctrl ⇧ N",run:()=>create("tasks")},
      {id:"new-tab",group:"Actions",label:"New browser tab",Icon:Globe,key:"Ctrl T",run:browse},
    ] satisfies Row[]).filter(row=>has(row.label)),
  ];
  function invoke(i:number){
    const row=rows[i];
    if(row){dialog.current?.close();row.run();}
  }
  function show(){
    const sheet=dialog.current;
    const bounds=sheet?.closest(".full-chat-app")?.querySelector(".full-chat-main")?.getBoundingClientRect();
    if(!sheet||!bounds||sheet.open)return;
    setQuery("");setIndex(0);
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
        if(key==="k"&&!event.shiftKey||key==="p"&&event.shiftKey){event.preventDefault();show();}
        if(key==="n"){event.preventDefault();create(event.shiftKey?"tasks":"notes");}
        if(key==="j"&&event.shiftKey&&toggleChat){event.preventDefault();toggleChat();}
        if(key==="t"&&!event.shiftKey){event.preventDefault();browse();}
      }
    };
    window.addEventListener("keydown",handler);
    return ()=>window.removeEventListener("keydown",handler);
  });
  useLayoutEffect(()=>{dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block:"nearest"});},[query,index]);
  return <div className="desktop-commands">
    <IconButton label={wide?"Collapse navigation":"Expand navigation"} data-control-toggle="Expand navigation" aria-pressed={wide} onClick={()=>setWide(!wide)}><SidebarSimple size={16}/></IconButton>
    <IconButton label="Back" disabled={trail.position===0} onClick={()=>step(-1)}><ArrowLeft size={16}/></IconButton>
    <IconButton label="Forward" disabled={trail.position===trail.pages.length-1} onClick={()=>step(1)}><ArrowRight size={16}/></IconButton>
    <IconButton label="Command palette" title="Command palette (Ctrl+K)" data-control-activate="Command palette" aria-haspopup="dialog" aria-controls={paletteId} aria-keyshortcuts="Control+K" onClick={show}><MagnifyingGlass size={16}/></IconButton>
    {toggleChat&&<IconButton label={sideChat?"Hide Chat beside page":"Open Chat beside page"} title="Chat beside page (Ctrl+Shift+J)" aria-expanded={sideChat} aria-keyshortcuts="Control+Shift+J" onClick={toggleChat}><ChatCircleDots size={17} weight={sideChat?"fill":"regular"}/></IconButton>}
    <dialog id={paletteId} ref={dialog} className="jv-float jv-palette" aria-label="Command palette"
      onKeyDown={e=>{
        e.stopPropagation();
        if(e.key==="Enter"){e.preventDefault();invoke(index);}
        if(rows.length&&(e.key==="ArrowUp"||e.key==="ArrowDown")){
          e.preventDefault();setIndex(i=>(i+(e.key==="ArrowUp"?-1:1)+rows.length)%rows.length);
        }
      }}
      onClick={e=>{if(e.target===dialog.current)dialog.current?.close();}}>
      <label className="jv-field jv-palette__field"><MagnifyingGlass size={16} aria-hidden="true"/>
        <input role="combobox" aria-label="Search commands" aria-controls="command-rows" aria-expanded="true"
          aria-activedescendant={rows[index]?"command-"+index:undefined} placeholder="Go to a page, find a task or note, or start something"
          value={query} onChange={e=>{setQuery(e.target.value);setIndex(0);}}/>
        <button type="button" className="jv-kbd" aria-label="Close command palette" data-control-activate="Close" aria-controls={paletteId} onClick={()=>dialog.current?.close()}>Esc</button>
      </label>
      <div id="command-rows" className="jv-palette__rows" role="listbox" aria-label="Commands">
        {rows.map(({id,group,label,Icon,hint,key},i)=><div key={id} role="presentation">
          {rows[i-1]?.group!==group&&<div className="jv-menu-head" role="presentation">{group}</div>}
          <button type="button" role="option" id={"command-"+i} tabIndex={-1} className={"jv-menu-row"+(index===i?" is-active":"")}
            aria-selected={index===i} onPointerMove={()=>setIndex(i)} onClick={()=>invoke(i)}>
            <Icon size={16}/><span className="jv-grow jv-trunc">{label}</span>
            {hint&&<span className="jv-faint jv-trunc">{hint}</span>}{key&&<span className="jv-faint">{key}</span>}{index===i&&<span className="jv-kbd" aria-hidden="true">↵</span>}
          </button>
        </div>)}
        {!rows.length&&<p className="jv-palette__none">Nothing matches “{query.trim()}”.</p>}
      </div>
    </dialog>
  </div>;
}
