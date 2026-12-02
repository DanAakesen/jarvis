import { useState } from "react";
import { ArrowDown, ArrowUp, Check, FolderPlus, SlidersHorizontal, Trash, X } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../ui/Controls";
import type { Library } from "./useLibrary";

export function RemoveRecord({kind,title,library}:{kind:"note"|"task";title:string;library:Library}){
  const [confirm,setConfirm]=useState(false);
  return confirm?<div className="record-delete-confirm" role="group" aria-label={"Delete "+kind+" confirmation"}><span>Delete “{title}”?</span><Button variant="quiet" disabled={library.saving} onClick={()=>void library.deleteRecord(kind)}>Delete</Button><IconButton label="Keep item" onClick={()=>setConfirm(false)}><X size={15}/></IconButton></div>:
    <IconButton label={"Delete "+kind} onClick={()=>setConfirm(true)}><Trash size={16}/></IconButton>;
}

function Reorder({labels,ids,onChange,disabled}:{labels:string[];ids:string[];onChange:(ids:string[])=>void;disabled:boolean}){
  function move(i:number,direction:number){const ordered=ids.slice();[ordered[i],ordered[i+direction]]=[ordered[i+direction],ordered[i]];onChange(ordered);}
  return <ul className="library-order">{ids.map((id,i)=><li key={id}><span>{labels[i]}</span><IconButton disabled={disabled||i===0} label={"Move "+labels[i]+" up"} onClick={()=>move(i,-1)}><ArrowUp size={15}/></IconButton><IconButton disabled={disabled||i===ids.length-1} label={"Move "+labels[i]+" down"} onClick={()=>move(i,1)}><ArrowDown size={15}/></IconButton></li>)}</ul>;
}

export function LibraryOrganize({library,kind,folders=[]}:{library:Library;kind:"note"|"task";folders?:string[]}){
  const [open,setOpen]=useState(false),[name,setName]=useState(""),[adding,setAdding]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const note=kind==="note";
  const pins=note?library.prefs.pinnedNotePaths:library.prefs.pinnedTaskIds;
  async function perform(fn:()=>Promise<unknown>){if(busy)return;setBusy(true);setError("");try{await fn();}catch(e){setError(e instanceof Error?e.message:"The change could not be saved.");}finally{setBusy(false);}}
  return <div className="library-organize"><div className="library-tool-row"><Button variant="quiet" onClick={()=>setOpen(!open)} aria-expanded={open}><SlidersHorizontal size={17}/>Organize</Button>
    {note&&<IconButton label="New folder" aria-expanded={adding} onClick={()=>{setAdding(!adding);setError("");}}><FolderPlus size={19}/></IconButton>}</div>
    {adding&&note&&<form onSubmit={e=>{e.preventDefault();void perform(async()=>{const path=await library.createFolder(library.folder,name);library.setFolder(path);library.notes.setQuery("");setAdding(false);setName("");});}}><input autoFocus className="ui-field" aria-label="New folder name" value={name} onChange={e=>setName(e.target.value)} placeholder={"New folder in "+(library.folder||"Vault")} required maxLength={150}/><IconButton type="submit" disabled={!name.trim()||busy} label="Create folder"><Check/></IconButton></form>}
    {open&&<div className="library-organizer"><SelectField label={note?"Sort notes":"Sort tasks"} value={note?library.prefs.noteSort:library.prefs.taskSort} onChange={v=>void perform(()=>library.preference({op:note?"noteSort":"taskSort",value:v}))}>
      {note?<><option value="updated">Last updated</option><option value="title">Title</option><option value="manual">Manual order</option></>:<><option value="due">Due</option><option value="priority">Priority</option></>}</SelectField>
      {note&&folders.length>1&&<details><summary>Folder order</summary><Reorder ids={folders} labels={folders.map(f=>f.split("/").at(-1)!)} disabled={busy} onChange={list=>void perform(()=>library.orderFolders(library.folder,list))}/></details>}
      {pins.length>1&&<details><summary>Pinned order</summary><Reorder ids={pins} labels={pins.map(id=>note?library.notes.items.find(n=>n.id===id)?.title??id:library.tasks.items.find(t=>library.taskPinId(t)===id)?.title??id)} disabled={busy} onChange={ids=>void perform(()=>library.preference(note?{op:"orderNotes",paths:ids}:{op:"orderTasks",ids}))}/></details>}
    </div>}{error&&<p role="alert">{error}</p>}</div>;
}
