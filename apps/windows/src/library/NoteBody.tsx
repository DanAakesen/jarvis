import { useState } from "react";
import { resolveNoteLink } from "../../shared/markdown-links.mjs";
import { MarkdownText } from "../ui/MarkdownText";
import type { Note } from "./useLibrary";

export function NoteBody({note,existing,notes,onChange,onOpen}:{note:Note;existing:boolean;notes:Note[];onChange:(text:string)=>void;onOpen:(id:string)=>void}) {
  const [preview,setPreview]=useState(false);
  const [error,setError]=useState("");
  function open(target:string) {
    const path=resolveNoteLink(target,note.id,notes);
    if(path){setError("");onOpen(path);}
    else setError("This link does not identify a unique note in your vault.");
  }
  return <>
    <label className="body-field"><span className={existing?"sr-only":undefined}>Note body</span>
      <textarea className={existing?"ui-field ui-field-inline":"ui-field"} rows={4}
        placeholder="Write a note…" value={note.body} onChange={event=>onChange(event.target.value)}/>
    </label>
    {note.body&&<details className="note-reading" onToggle={event=>setPreview(event.currentTarget.open)}>
      <summary>Markdown preview</summary>
      {preview&&<MarkdownText source={note.body} onNote={open}/>}
      {error&&<p role="status">{error}</p>}
    </details>}
  </>;
}
