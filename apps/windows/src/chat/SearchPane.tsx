import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { ArrowLeft, ArrowUpRight, MagnifyingGlass, X } from "@phosphor-icons/react";
import type { ConversationSearchHit } from "@jarvis/contracts";
import { Button,IconButton } from "../ui/Controls";
import { MarkdownText } from "../ui/MarkdownText";
import { openMarkdown } from "../../shared/vault-note.mjs";
import { formatDate,type Note,type Task } from "../library/useLibrary";
import { PaneResizer,type PaneSize } from "./PaneResizer";
import { Context } from "./ConversationSearch";
import "./chat-side-panel.css";

export type Detail =
  | {kind:"Note"; note:Note; open:()=>void; visited:()=>void; parent?:Detail}
  | {kind:"Task"; task:Task; open:()=>void; source?:()=>void}
  | {kind:"Conversation"; hit:ConversationSearchHit};

function NoteContent({note,visited}:{note:Note;visited:()=>void}) {
  const recorded=useRef(false);
  const [content,setContent]=useState<string>(),[failed,setFailed]=useState(false),[attempt,retry]=useState(0);
  useEffect(()=>{
    let current=true;
    if(!window.jarvisWindow){setContent(note.body);return;}
    setFailed(false);
    window.jarvisWindow.workspace<{path:string;content:string}>("note",{path:note.id}).then(result=>{
      if(result.path!==note.id||typeof result.content!=="string")throw Error("Unexpected note");
      if(current)setContent(result.content);
    }).catch(()=>{if(current)setFailed(true);});
    return ()=>{current=false;};
  },[note.id,note.body,attempt]);
  useEffect(()=>{
    if(content!==undefined&&!failed&&!recorded.current){
      recorded.current=true;
      visited();
    }
  },[content,failed,visited]);
  if(failed)return <p role="status">Could not load this note. <Button onClick={()=>retry(attempt+1)}>Retry</Button></p>;
  if(content===undefined)return <p role="status">Opening note…</p>;
  const parts=openMarkdown(content,note.id);
  return <>
    <small>{note.folder||"Vault"}</small><h2>{parts.originalTitle||note.title}</h2>
    {parts.head.trim()&&<details><summary>Properties</summary><pre>{parts.head.trim()}</pre></details>}
    <MarkdownText source={parts.body}/>
  </>;
}
function Content({detail}:{detail:Detail}){
  if(detail.kind==="Note")return <NoteContent key={detail.note.id} note={detail.note} visited={detail.visited}/>;
  if(detail.kind==="Conversation")return <Context key={detail.hit.messageId} hit={detail.hit}/>;
  const t=detail.task;
  return <><small>{t.scope||"Task"}</small><h2>{t.title}</h2>
    <dl>{Object.entries({Status:t.done?"Completed":"Open",Priority:t.priority,
      Due:t.due?[formatDate(t.due),t.time].filter(Boolean).join(" · "):"No due date",
      Source:t.noteId,Line:t.line}).filter(([,value])=>value!=null&&value!=="").map(([key,value])=>
      <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
      {detail.source&&<Button variant="quiet" onClick={detail.source}>Read source note<ArrowUpRight size={16}/></Button>}
    </>;
}
export function SearchPane({pane,children,detail,back,close,reduced,host}:{
  pane:PaneSize;children:ReactNode;detail?:Detail;back:()=>void;close:()=>void;reduced:boolean;host:HTMLElement;
}){
  const body=useRef<HTMLDivElement>(null);
  const returnFocus=useRef<HTMLElement|null>(null);
  useEffect(()=>{
    if(detail)body.current?.focus({preventScroll:true});
    else if(returnFocus.current?.isConnected){
      returnFocus.current.focus({preventScroll:true});
      returnFocus.current=null;
    }
  },[detail]);
  return createPortal(<motion.aside className="chat-side-panel search-panel" aria-label="Search results"
      style={{width:pane.width+"%"}} initial={reduced?false:{opacity:0,x:24}} animate={{opacity:1,x:0}}
      transition={{duration:reduced?0:.32,ease:[.16,1,.3,1]}}
      onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();if(detail)back();else close();}}}>
    <PaneResizer {...pane} label="Resize search side panel"/>
    <header><span>{detail?<IconButton label={detail.kind==="Note"&&detail.parent?"Back to task":"Back to results"} onClick={back}><ArrowLeft size={18}/></IconButton>:<MagnifyingGlass size={18}/>}
      {detail?.kind??"Results"}</span>
      <div className="context-actions">
      {detail&&detail.kind!=="Conversation"&&<IconButton label={"Open in "+detail.kind+"s"} onClick={detail.open}><ArrowUpRight size={18}/></IconButton>}
      <IconButton label="Hide search results" onClick={close}><X size={18}/></IconButton></div>
    </header>
    <div className="pane-list" hidden={!!detail} onClickCapture={e=>{returnFocus.current=(e.target as HTMLElement).closest("button");}}>{children}</div>
    {detail&&<motion.div ref={body} className="search-detail" tabIndex={-1}
        key={detail.kind==="Note"?detail.note.id:detail.kind==="Task"?detail.task.id:detail.hit.messageId}
        initial={reduced?false:{opacity:0,x:16}} animate={{opacity:1,x:0}} transition={{duration:reduced?0:.22}}>
      <Content detail={detail}/>
    </motion.div>}
  </motion.aside>,host);
}
