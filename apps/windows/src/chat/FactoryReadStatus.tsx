import { useEffect, useRef } from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { Button } from "../ui/Controls";

export function FactoryReadStatus({read}:{read:{loading:boolean;data?:unknown;error?:string;refresh:()=>void}}) {
  if(read.error)return <div role="alert" className="factory-status">{read.error} <Button variant="quiet" onClick={read.refresh}>Try again</Button></div>;
  if(read.loading&&!read.data)return <p role="status">Loading…</p>;
  return null;
}
/** The same two states for a read inside a Factory panel of the design system: waiting text, or the error with a way to retry. */
export function FactoryState({read,what}:{read:{loading:boolean;data?:unknown;error?:string;refresh:()=>void};what:string}) {
  if(read.error&&!read.data)return <div className="jv-empty" role="alert"><WarningCircle className="is-critical" aria-hidden="true"/><strong>Could not load {what}</strong><span>{read.error}</span>
    <button type="button" className="jv-btn jv-btn--sm" onClick={read.refresh}>Try again</button></div>;
  if(read.error)return <p className="jv-fac-note is-bad" role="alert">{read.error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={read.refresh}>Try again</button></p>;
  if(read.loading&&!read.data)return <p className="jv-fac-note" role="status"><span className="jv-wait">Loading {what}…</span></p>;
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
