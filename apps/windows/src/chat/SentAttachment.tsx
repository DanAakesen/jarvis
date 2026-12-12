import { lazy, Suspense, useState } from "react";
import { DownloadSimple, Image as ImageIcon, FileText, Check } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { photoTypes } from "../../shared/attachments.mjs";

const HostedAsset=lazy(()=>import("./GeneratedResult").then(m=>({default:m.HostedAsset})));
type Attachment={id:string;name:string;size:number};

export function SentAttachment({file}:{file:Attachment}){
  const api=window.jarvisWindow;
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [saved,setSaved]=useState(false);
  const [error,setError]=useState("");
  const image=Object.hasOwn(photoTypes,file.name.split(".").at(-1)?.toLowerCase()??"");
  const label=file.name+" · "+Math.ceil(file.size/1024)+" KB";
  async function download(){
    if(!api||busy)return;
    setBusy(true);setError("");setSaved(false);
    try{setSaved(await api.downloadAttachment(file.id,file.name,file.size));}
    catch{setError("Could not save this file. Try again.");}
    finally{setBusy(false);}
  }
  return <div className="sent-attachment">
    <div>
      {image&&api?<Button variant="quiet" aria-expanded={open} onClick={()=>setOpen(!open)}>
        <ImageIcon size={16}/>{label}</Button>:<span><FileText size={16}/>{label}</span>}
      {api&&<IconButton label={"Save "+file.name} disabled={busy} onClick={()=>void download()}>
        {saved?<Check size={16}/>:<DownloadSimple size={16}/>}</IconButton>}
    </div>
    {error&&<p role="alert">{error}</p>}
    {open&&<Suspense fallback={null}><HostedAsset id={file.id} source={file.id} title={file.name} kind="attachment"/></Suspense>}
  </div>;
}
