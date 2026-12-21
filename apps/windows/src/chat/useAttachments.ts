import { useCallback, useEffect, useRef, useState } from "react";
import { attachmentType } from "../../shared/attachments.mjs";
import { followUpSelection } from "../home/briefing-store.mjs";

type Item={key:string;file:File};
/** What a file picker was opened for: this account and this Home message selection. */
export type PickerTicket={run:number;selection:number};
export const pickerChangedNotice="The files you chose were not attached, because the account or the Home message changed while the picker was open. Choose them again.";
export function useAttachments(owner:string|null){
  const [items,setItems]=useState<Item[]>([]),[error,setError]=useState(""),[uploading,setUploading]=useState(false);
  const receipts=useRef(new WeakMap<File,string>());
  const generation=useRef(0);
  // The files held right now, read by `add` from whichever render asked for it: a file picker that answers after the screen was left
  // still counts the files that were added meanwhile, so the limit of five holds.
  const held=useRef<Item[]>([]);held.current=items;
  useEffect(()=>{
    generation.current++;held.current=[];setItems([]);setError("");setUploading(false);receipts.current=new WeakMap();
    return ()=>{generation.current++;};
  },[owner]);
  /** Taken when the picker opens. A late answer is attached only if that context is still current; files are never moved to another one. */
  function begin():PickerTicket{return {run:generation.current,selection:followUpSelection()};}
  const add=useCallback((files:File[],ticket?:PickerTicket)=>{
    if(!files.length)return;
    if(ticket&&(ticket.run!==generation.current||ticket.selection!==followUpSelection())){setError(pickerChangedNotice);return;}
    try{
      if(held.current.length+files.length>5)throw new Error("Choose up to five files for one message.");
      for(const file of files)attachmentType(file.name,file.size);
      const added=files.map(file=>({key:crypto.randomUUID(),file}));
      held.current=[...held.current,...added];
      setItems(old=>[...old,...added]);setError("");
    }catch(e){setError(e instanceof Error?e.message:"Could not attach the file.");}
  },[]);
  function clear(keys:string[]){setItems(old=>old.filter(i=>!keys.includes(i.key)));setError("");}
  async function prepare(){
    const api=window.jarvisWindow;
    if(!api||!items.length)return [];
    const run=generation.current;
    setUploading(true);
    try{
      const batch:{key:string;id:string}[]=[];
      for(const item of items){
        let id=receipts.current.get(item.file);
        if(!id){
          const bytes=new Uint8Array(await item.file.arrayBuffer());
          if(run!==generation.current)throw new Error("Account changed during upload.");
          const receipt=await api.uploadAttachment(item.file.name,bytes);
          if(run!==generation.current)throw new Error("Account changed during upload.");
          id=receipt.id;receipts.current.set(item.file,id);
        }
        batch.push({key:item.key,id});
      }
      return batch;
    }finally{if(run===generation.current)setUploading(false);}
  }
  return {items,begin,add,clear,prepare,error,uploading};
}
