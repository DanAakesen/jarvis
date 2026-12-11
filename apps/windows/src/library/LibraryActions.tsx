import { useState } from "react";
import { Trash, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import type { Library } from "./useLibrary";

export function RemoveRecord({kind,title,library}:{kind:"note"|"task";title:string;library:Library}){
  const [confirm,setConfirm]=useState(false);
  return confirm?<div className="record-delete-confirm" role="group" aria-label={"Delete "+kind+" confirmation"}><span>Delete “{title}”?</span><Button variant="quiet" disabled={library.saving} onClick={()=>void library.deleteRecord(kind)}>Delete</Button><IconButton label="Keep item" onClick={()=>setConfirm(false)}><X size={15}/></IconButton></div>:
    <IconButton label={"Delete "+kind} onClick={()=>setConfirm(true)}><Trash size={16}/></IconButton>;
}
