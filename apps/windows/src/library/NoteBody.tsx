import { useRef, useState } from "react";
import { resolveNoteLink } from "../../shared/markdown-links.mjs";
import { MarkdownText } from "../ui/MarkdownText";
import type { Note } from "./useLibrary";

export function NoteBody({note,existing,notes,onChange,onOpen}:{note:Note;existing:boolean;notes:Note[];onChange:(text:string)=>void;onOpen:(id:string)=>void}) {
  const [editing,setEditing]=useState(!existing);
  const [error,setError]=useState("");
  const input=useRef<HTMLTextAreaElement>(null);
  function open(target:string) {
    const path=resolveNoteLink(target,note.id,notes);
    if(path){setError("");onOpen(path);}
    else setError("This link does not identify a unique note in your vault.");
  }
  function edit() { setEditing(true);requestAnimationFrame(()=>input.current?.focus({preventScroll:true})); }
  if(editing||!existing) return <label className="body-field"><span className={existing?"sr-only":undefined}>Note body</span>
    <textarea ref={input} className={existing?"ui-field ui-field-inline":"ui-field"} rows={4} placeholder="Write a note…" value={note.body}
      onChange={event=>onChange(event.target.value)} onBlur={()=>{if(existing)setEditing(false);}}/></label>;
  return <div className="note-reading"><div className="note-readable-body" role="group" aria-label="Note body" tabIndex={0}
    aria-description="Press Enter to type in this note." onKeyDown={e=>{if(e.target===e.currentTarget&&e.key==="Enter"){e.preventDefault();edit();}}}
    onClick={e=>{if((e.target as HTMLElement).closest("a,button,input,summary")||window.getSelection()?.toString())return;edit();}}>
    {note.body?<MarkdownText source={note.body} onNote={open}/>:<span>Write a note…</span>}
  </div>{error&&<p role="status">{error}</p>}</div>;
}
