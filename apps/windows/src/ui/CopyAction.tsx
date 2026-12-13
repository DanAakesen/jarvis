import {Check,Copy,WarningCircle} from "@phosphor-icons/react";
import {useEffect,useState} from "react";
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

export function CopyAction({label,value}:{label:string;value:()=>string}){
  const [result,setResult]=useState("");
  useEffect(()=>{
    if(!result)return;
    const timer=setTimeout(()=>setResult(""),2400);
    return ()=>clearTimeout(timer);
  },[result]);
  const Icon=result==="Copied"?Check:result?WarningCircle:Copy;
  return <span className="copy-action" data-feedback={!!result}>
    <IconButton label={"Copy "+label} title={result||"Copy "+label} onClick={async()=>{
      try{await write(value());setResult("Copied");}
      catch{setResult("Copy failed. Select the text and press Ctrl+C.");}
    }}><Icon size={16}/></IconButton>
    <span className="sr-only" role="status">{result}</span>
  </span>;
}
