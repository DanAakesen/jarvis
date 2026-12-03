import { useEffect, useRef, useState } from "react";
import { attachmentType } from "../../shared/attachments.mjs";

type Item={key:string;file:File};
export function useAttachments(owner:string|null){
  const [items,setItems]=useState<Item[]>([]),[error,setError]=useState(""),[uploading,setUploading]=useState(false);
  const receipts=useRef(new WeakMap<File,string>());
  const generation=useRef(0);
  useEffect(()=>{
    generation.current++;setItems([]);setError("");setUploading(false);receipts.current=new WeakMap();
    return ()=>{generation.current++;};
  },[owner]);
  function add(files:File[]){
    if(!files.length)return;
    try{
      if(items.length+files.length>5)throw new Error("Choose up to five files for one message.");
      for(const file of files)attachmentType(file.name,file.size);
      setItems(old=>[...old,...files.map(file=>({key:crypto.randomUUID(),file}))]);setError("");
    }catch(e){setError(e instanceof Error?e.message:"Could not attach the file.");}
  }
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
  return {items,add,clear,prepare,error,uploading};
}
