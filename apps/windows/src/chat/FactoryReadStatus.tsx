import { useCallback, useEffect, useRef } from "react";
import { sampleReleases, validReleases, type Releases } from "./factory-data";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { WarningCircle } from "@phosphor-icons/react";
import { Button } from "../design/Buttons";
import { Loading, type LoadShape } from "../design/Loading";
import { keepFailure, type Failure } from "../factory/overview";

export function FactoryReadStatus({read}:{read:{loading:boolean;data?:unknown;error?:string;refresh:()=>void}}) {
  if(read.error)return <div role="alert" className="factory-status">{read.error} <Button variant="quiet" onClick={read.refresh}>Retry</Button></div>;
  if(read.loading&&!read.data)return <Loading shape="chart"/>;
  return null;
}
/** The same two states for a read inside a Factory panel of the design system: the outline of what is coming, or the error with a way to retry. */
export function FactoryState({read,what,shape="rows",rows=4}:{read:{loading:boolean;data?:unknown;error?:string;refresh:()=>void};what:string;shape?:LoadShape;rows?:number}) {
  if(read.error&&!read.data)return <div className="jv-empty" role="alert"><WarningCircle className="is-critical" aria-hidden="true"/><strong>Could not load {what}</strong><span>{read.error}</span>
    <button type="button" className="jv-btn jv-btn--sm" onClick={read.refresh}>Retry</button></div>;
  if(read.error)return <p className="jv-fac-note is-bad" role="alert">{read.error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={read.refresh}>Retry</button></p>;
  if(read.loading&&!read.data)return <Loading shape={shape} rows={rows}/>;
  return null;
}
/** useWorkspaceRead drops its error as soon as a retry starts. This keeps it while the old report is still on screen. */
export function useLastAvailable<R extends {key:string;loading:boolean;data?:unknown;error?:string}>(read:R):R {
  const failure=useRef<Failure>(null);
  failure.current=keepFailure(failure.current,read);
  return read.data===undefined?read:{...read,error:failure.current?.error};
}
/** Reads again when the page's Refresh button is pressed, not each time a view is opened after it was pressed once. */
export function useTick(tick:number,refresh:()=>void) {
  const seen=useRef(tick);
  useEffect(()=>{if(seen.current!==tick){seen.current=tick;refresh();}},[tick]);
}
export function useProjectReleases(account:string|null, projectId:string) {
  const valid=useCallback((value:Releases)=>validReleases(value)&&value.project.id===projectId,[projectId]);
  return useLastAvailable(useWorkspaceRead(account,"factoryReleases",{projectId},sampleReleases,valid));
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
    window.addEventListener("jarvis-factory-changed",coalesce);
    window.addEventListener("focus",coalesce);
    document.addEventListener("visibilitychange",coalesce);
    return ()=>{
      clearTimeout(pending);clearInterval(timer);
      window.removeEventListener("jarvis-workspace-update",coalesce);
      window.removeEventListener("jarvis-factory-changed",coalesce);
      window.removeEventListener("focus",coalesce);
      document.removeEventListener("visibilitychange",coalesce);
    };
  },[]);
}
