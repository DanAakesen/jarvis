import {Check,CircleNotch,Copy,WarningCircle} from "@phosphor-icons/react";
import {useEffect,useRef,useState} from "react";
import {IconButton} from "../design/Buttons";
import "./copy-action.css";

// A user-initiated copy event requires no persistent clipboard permission.
export async function write(value:string){
  let provided=false;
  function copy(event:ClipboardEvent){
    if(!event.clipboardData)return;
    event.clipboardData.setData("text/plain",value);
    event.preventDefault();
    provided=true;
  }
  document.addEventListener("copy",copy);
  try{if(document.execCommand("copy")&&provided)return;}
  finally{document.removeEventListener("copy",copy);}
  await navigator.clipboard.writeText(value);
}

export function CopyAction({label,value,disabled}:{label:string;value:(signal:AbortSignal)=>string|Promise<string>;disabled?:boolean}){
  const pending=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const [result,setResult]=useState("");
  useEffect(()=>{
    if(!result)return;
    const timer=setTimeout(()=>setResult(""),2400);
    return ()=>clearTimeout(timer);
  },[result]);
  const Icon=busy?CircleNotch:result==="Copied"?Check:result?WarningCircle:Copy;
  return <span className="copy-action" data-busy={busy} data-feedback={!!result}>
    <IconButton label={"Copy "+label} disabled={disabled||busy} title={busy?"Copying…":result||"Copy "+label} onClick={async()=>{
      if(pending.current)return;
      const controller=pending.current=new AbortController();
      try{
        const data=value(controller.signal);
        // Keep ordinary copies within the original click, even when a list can also need more pages.
        if(typeof data==="string")await write(data);
        else{
          setBusy(true);
          const text=await data;
          if(controller.signal.aborted)return;
          await write(text);
        }
        setResult("Copied");
      }catch{setResult("Copy failed. Please try again.");}
      finally{pending.current=null;setBusy(false);}
    }}><Icon size={16}/></IconButton>
    <span className="sr-only" role="status">{busy?"Copying…":result}</span>
  </span>;
}
