import { useEffect, useRef } from "react";
import { Button } from "../ui/Controls";

export function FactoryReadStatus({read}:{read:{loading:boolean;data?:unknown;error?:string;refresh:()=>void}}) {
  if(read.error)return <div role="alert" className="factory-status">{read.error} <Button variant="quiet" onClick={read.refresh}>Try again</Button></div>;
  if(read.loading&&!read.data)return <p role="status">Loading…</p>;
  return null;
}
export function useFactoryRefresh(refresh:()=>void) {
  const latest=useRef(refresh);
  useEffect(()=>{latest.current=refresh;},[refresh]);
  useEffect(()=>{
    const update=()=>{if(document.visibilityState==="visible")latest.current();};
    const timer=window.setInterval(update,30000);
    let pending=0;
    const coalesce=()=>{clearTimeout(pending);pending=window.setTimeout(update,250);};
    window.addEventListener("jarvis-workspace-update",coalesce);
    window.addEventListener("focus",update);
    return ()=>{clearTimeout(pending);window.removeEventListener("jarvis-workspace-update",coalesce);clearInterval(timer);window.removeEventListener("focus",update);};
  },[]);
}
