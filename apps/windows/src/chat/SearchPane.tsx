import { Loading } from "../design/Loading";
import { useEffect, useRef, useState, type ReactNode } from "react";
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
import { trapIndex } from "./record-overlay.mjs";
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

const controls='a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
/** A note opened from Home floats over the page in a compact dialog: the editor of the Notes page with all its controls,
 *  over a light dim, so Home keeps its layout behind it. X, Escape and a click beside it close it; the draft stays under
 *  Unsaved changes, and focus returns to what opened it. */
export function RecordOverlay({detail,library,source,back,close,reduced,host,origin}:EditorProps & {
  detail:Extract<Detail,{kind:"Note"}>;close:()=>void;reduced:boolean;host:HTMLElement;origin:string;
}){
  const panel=useRef<HTMLDivElement>(null);
  const [opener]=useState(()=>document.activeElement instanceof HTMLElement&&document.activeElement!==document.body?document.activeElement:null);
  const live=useRef({close,saving:library.saving});
  live.current={close,saving:library.saving};
  useEffect(()=>{
    if(!panel.current?.contains(document.activeElement))panel.current?.focus({preventScroll:true});
    // Keys are read on the document, so Escape and Tab still work after focus fell to the page (a control that went away,
    // or the form going inert while it saves). The document hears a key before the window, where Escape folds the app
    // to the widget, so Escape stops here. A control inside that answers Escape itself (the editor, the delete question)
    // stops it first or marks it handled, and then the dialog stays open.
    const key=(event:KeyboardEvent)=>{
      const root=panel.current;
      if(!root||event.isComposing)return;
      const target=event.target as Node|null;
      if(target!==document.body&&!root.contains(target))return;
      if(event.key==="Escape"){
        event.stopPropagation();
        if(event.defaultPrevented)return;
        event.preventDefault();
        if(!live.current.saving)live.current.close();
        return;
      }
      if(event.defaultPrevented||event.key!=="Tab"||event.ctrlKey||event.altKey||event.metaKey)return;
      const items=[...root.querySelectorAll<HTMLElement>(controls)].filter(item=>!item.closest("[inert],[hidden]")&&item.getClientRects().length>0);
      const next=trapIndex(items.length,items.indexOf(document.activeElement as HTMLElement),event.shiftKey);
      if(next===null)return;
      event.preventDefault();
      (items[next]??root).focus();
    };
    document.addEventListener("keydown",key);
    return ()=>{document.removeEventListener("keydown",key);if(opener?.isConnected)opener.focus({preventScroll:true});};
  },[]);
  return createPortal(<div className="jv jv-lib-page jv-note-float" data-origin={origin} data-reduced={reduced||undefined}>
    <div className="jv-note-float__scrim" aria-hidden="true" onClick={()=>{if(!library.saving)close();}}/>
    <div ref={panel} className="jv-float jv-note-float__panel" role="dialog" aria-modal="true" aria-label={"Note from "+origin} tabIndex={-1}>
      {library.error&&<p className="jv-lib-note" role="alert">{library.error}</p>}
      <Record library={library} detail={detail} source={source} back={back} close={close} origin={origin}/>
    </div>
  </div>,host);
}
