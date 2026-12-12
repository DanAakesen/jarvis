import { Loading } from "../design/Loading";
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { ArrowLeft, ArrowUpRight, MagnifyingGlass, X } from "@phosphor-icons/react";
import type { ConversationSearchHit } from "@jarvis/contracts";
import { IconButton } from "../design/Buttons";
import {NoteDetail,useNoteMode} from "../library/NotesDesktop";
import {TaskDetail} from "../library/TasksDesktop";
import type {RecordPane} from "../library/DesktopParts";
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
// A note or a task is shown with the editor of its own page, which brings its own header; the pane adds only what leads out of it.
function Record({detail,library,source,back,close,origin}:EditorProps & {detail:Exclude<Detail,{kind:"Conversation"}>;close:()=>void;origin?:string}){
  const [mode,setMode]=useNoteMode();
  const opened=useRef(false);
  const draft=detail.kind==="Task"?library.tasks.draft:library.notes.draft;
  const id=detail.kind==="Task"?detail.task.id:detail.note.id;
  const matches=draft?.id===id;
  useEffect(()=>{
    if(matches)opened.current=true;
    // A move or a new record can change identity. Never edit a different selection.
    else if(opened.current&&!library.saving)back();
  },[matches,library.saving,back]);
  const parent=detail.kind==="Note"&&!!detail.parent;
  const pane:RecordPane={close,open:{label:"Open in "+detail.kind+"s",go:detail.open},
    back:parent?{label:"Back to task",go:back}:undefined};
  if(!matches||!draft)return <section className="jv-panel jv-lib-detail" aria-label={detail.kind}>
    <header className="jv-panel__head"><h3>{detail.kind}</h3><span className="jv-grow"/>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={origin?"Close details":"Hide search results"} onClick={close}><X size={14} aria-hidden="true"/></button></header>
    <div className="jv-panel__body">{detail.kind==="Task"?<p>This task has changed. Close this and open it again.</p>
      :library.error?<p role="alert">Could not open this note. <button type="button" className="jv-btn jv-btn--sm" onClick={()=>void library.notes.open(detail.note.id)}>Retry</button></p>
      :<Loading shape="text" rows={6} bare/>}</div></section>;
  return detail.kind==="Task"
    ?<TaskDetail key={draft.id} library={library} task={library.tasks.draft!} existing={!!library.tasks.anchor} showSource={source} pane={pane}/>
    :<NoteDetail key={draft.id} library={{...library,openSource:source}} note={library.notes.draft!} existing={!!library.notes.anchor} mode={mode} setMode={setMode} pane={pane}/>;
}
function Content({detail,library,source,back}:EditorProps & {detail:Detail}){
  void library;void source;void back;
  return detail.kind==="Conversation"?<Context key={detail.hit.messageId} hit={detail.hit}/>:null;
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
  const record=detail&&detail.kind!=="Conversation"?detail:undefined;
  return createPortal(<motion.aside className={"chat-side-panel search-panel"+(record?" jv jv-lib-page jv-record":"")} data-origin={origin} aria-label={origin?"Record details":"Search results"}
      style={{width:pane.width+"%"}} initial={reduced?false:{opacity:0,x:24}} animate={{opacity:1,x:0}}
      transition={{duration:reduced?0:.32,ease:[.16,1,.3,1]}}
      onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();if(detail)back();else close();}}}>
    <PaneResizer {...pane} label={origin?"Resize details panel":"Resize search side panel"}/>
    {!record&&<header><span>{detail?<IconButton label={detail.kind==="Note"&&detail.parent?"Back to task":origin?"Back to "+origin:"Back to results"} onClick={back}><ArrowLeft size={18}/></IconButton>:<MagnifyingGlass size={18}/>}
      {detail?.kind??"Results"}</span>
      <div className="context-actions">
      {detail&&detail.kind!=="Conversation"&&<IconButton label={"Open in "+detail.kind+"s"} onClick={detail.open}><ArrowUpRight size={18}/></IconButton>}
      <IconButton label={origin?"Close details":"Hide search results"} onClick={close}><X size={18}/></IconButton></div>
    </header>}
    <div className="pane-list" hidden={!!detail} onClickCapture={e=>{returnFocus.current=(e.target as HTMLElement).closest("button");}}>{children}</div>
    {detail&&<motion.div ref={body} className="search-detail" tabIndex={-1}
        key={detail.kind==="Note"?detail.note.id:detail.kind==="Task"?detail.task.id:detail.hit.messageId}
        initial={reduced?false:{opacity:0,x:16}} animate={{opacity:1,x:0}} transition={{duration:reduced?0:.22}}>
      {record?<>{library.error&&<p className="jv-lib-note" role="alert">{library.error}</p>}<Record key={record.kind} library={library} detail={record} source={source} back={back} close={close} origin={origin}/></>
        :<Content key={detail.kind} library={library} detail={detail} source={source} back={back}/>}
    </motion.div>}
  </motion.aside>,host);
}
