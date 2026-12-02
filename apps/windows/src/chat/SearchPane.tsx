import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { ArrowLeft, ArrowUpRight, MagnifyingGlass, X } from "@phosphor-icons/react";
import type { ConversationSearchHit } from "@jarvis/contracts";
import { Button,IconButton } from "../ui/Controls";
import {NotesView,TasksView} from "../library/LibraryView";
import type {Library,Note,Task} from "../library/useLibrary";
import { PaneResizer,type PaneSize } from "./PaneResizer";
import { Context } from "./ConversationSearch";
import "./chat-side-panel.css";
import "./search-space.css";

export type Detail =
  | {kind:"Note"; note:Pick<Note,"id">; open:()=>void; parent?:Detail}
  | {kind:"Task"; task:Pick<Task,"id">; open:()=>void}
  | {kind:"Conversation"; hit:ConversationSearchHit};

type EditorProps={library:Library;source:(id:string)=>void;back:()=>void};
function Content({detail,library,source,back}:EditorProps & {detail:Detail}){
  const opened=useRef(false);
  const draft=detail.kind==="Task"?library.tasks.draft:library.notes.draft;
  const id=detail.kind==="Task"?detail.task.id:detail.kind==="Note"?detail.note.id:undefined;
  const matches=!!id&&draft?.id===id;
  useEffect(()=>{
    if(matches)opened.current=true;
    // A move or a new record can change identity. Never edit a different selection.
    else if(opened.current&&!library.saving)back();
  },[matches,library.saving,back]);
  if(detail.kind==="Conversation")return <Context key={detail.hit.messageId} hit={detail.hit}/>;
  if(!matches){
    if(detail.kind==="Task")return <p>This task has changed. Return to the results to reopen it.</p>;
    return library.error?<p role="alert">Could not open this note. <Button onClick={()=>void library.notes.open(detail.note.id)}>Retry</Button></p>:<p role="status">Opening note…</p>;
  }
  const properties=detail.kind==="Note"?library.notes.draft?.parts?.head.trim():null;
  return <>
    {library.error&&<p role="alert">{library.error}</p>}
    {detail.kind==="Note"?<NotesView library={{...library,openSource:source}} detail={back}/>
      :<TasksView library={library} detail={back} showSource={source}/>}
    {properties&&<details><summary>Properties</summary><pre>{properties}</pre></details>}
  </>;
}
export function SearchPane({pane,children,detail,back,close,reduced,host,library,source,origin}:EditorProps & {
  origin?:string;
  pane:PaneSize;children:ReactNode;detail?:Detail;back:()=>void;close:()=>void;reduced:boolean;host:HTMLElement;
}){
  const body=useRef<HTMLDivElement>(null);
  const returnFocus=useRef<HTMLElement|null>(null);
  useEffect(()=>{
    if(detail){if(!body.current?.contains(document.activeElement))body.current?.focus({preventScroll:true});}
    else if(returnFocus.current?.isConnected){
      returnFocus.current.focus({preventScroll:true});
      returnFocus.current=null;
    }
  },[detail]);
  return createPortal(<motion.aside className="chat-side-panel search-panel" data-origin={origin} aria-label={origin?"Record details":"Search results"}
      style={{width:pane.width+"%"}} initial={reduced?false:{opacity:0,x:24}} animate={{opacity:1,x:0}}
      transition={{duration:reduced?0:.32,ease:[.16,1,.3,1]}}
      onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();if(detail)back();else close();}}}>
    <PaneResizer {...pane} label={origin?"Resize details panel":"Resize search side panel"}/>
    <header><span>{detail?<IconButton label={detail.kind==="Note"&&detail.parent?"Back to task":origin?"Back to "+origin:"Back to results"} onClick={back}><ArrowLeft size={18}/></IconButton>:<MagnifyingGlass size={18}/>}
      {detail?.kind??"Results"}</span>
      <div className="context-actions">
      {detail&&detail.kind!=="Conversation"&&<IconButton label={"Open in "+detail.kind+"s"} onClick={detail.open}><ArrowUpRight size={18}/></IconButton>}
      <IconButton label={origin?"Close details":"Hide search results"} onClick={close}><X size={18}/></IconButton></div>
    </header>
    <div className="pane-list" hidden={!!detail} onClickCapture={e=>{returnFocus.current=(e.target as HTMLElement).closest("button");}}>{children}</div>
    {detail&&<motion.div ref={body} className="search-detail" tabIndex={-1}
        key={detail.kind==="Note"?detail.note.id:detail.kind==="Task"?detail.task.id:detail.hit.messageId}
        initial={reduced?false:{opacity:0,x:16}} animate={{opacity:1,x:0}} transition={{duration:reduced?0:.22}}>
      <Content key={detail.kind} library={library} detail={detail} source={source} back={back}/>
    </motion.div>}
  </motion.aside>,host);
}
