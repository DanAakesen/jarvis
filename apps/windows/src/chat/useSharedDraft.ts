import { useExitGuard } from "../ui/useExitGuard";
import { useCallback, useEffect, useRef, useState } from "react";

import {online} from "../ui/connectivity";
type Draft={text:string;revision:number};
type Response=Draft|{conflict:Draft};

export function useSharedDraft(owner:string|null, render:(value:string)=>void) {
  const local=useRef(""), baseline=useRef<Draft|null>(null), collision=useRef<Draft|null>(null);
  // The text in the message box is kept on this PC as it is typed and comes back the next time, so closing loses it only when that copy could not be written.
  useExitGuard(() => !!owner && local.current !== (baseline.current?.text ?? "") && lastSaved.current !== JSON.stringify({text:local.current,base:baseline.current}) && "The message you are writing in Chat");
  const consumed=useRef<number|null>(null);
  const [conflict,setConflict]=useState<Draft|null>(null),[error,setError]=useState("");
  const life=useRef(0),queue=useRef<Promise<unknown>>(Promise.resolve()),timer=useRef(0);
  const api=window.jarvisWindow;
  const localReady=useRef(false);
  const lastSaved=useRef("");
  function keep(){
    if(!owner||!api?.onConnectivity||!localReady.current)return;
    const value={text:local.current,base:baseline.current};
    const json=JSON.stringify(value);
    if(lastSaved.current===json)return;
    lastSaved.current=json;
    void api.workspace("saveLocal",{owner,key:"chat-edit",value}).catch(()=>{
      lastSaved.current="";setError("Could not keep your draft on this PC.");
    });
  }
  function showConflict(value:Draft|null){collision.current=value;setConflict(value);}
  function adopt(draft:Draft){baseline.current=draft;local.current=draft.text;render(draft.text);showConflict(null);}
  function reconcile(remote:Draft) {
    const base=baseline.current;
    if(consumed.current!==null&&remote.revision===consumed.current+1&&remote.text===""){
      // The server consumed our submission. Typing the next message while
      // acceptance was in flight must survive that revision change.
      consumed.current=null;
      baseline.current=remote;
      showConflict(null);
      return;
    }
    if(consumed.current!==null&&remote.revision>consumed.current)consumed.current=null;
    if(local.current===remote.text || (base? local.current===base.text : !local.current)) adopt(remote);
    else if(!base && !remote.text) baseline.current=remote;
    else if(!base || remote.revision!==base.revision)showConflict(remote);
  }
  function ordered<T>(run:()=>Promise<T>){
    const previous=queue.current;const current=previous.then(run,run);
    queue.current=current.catch(()=>{});
    return current;
  }
  async function fetchNow(){
    if(!owner||!api)return;
    const generation=life.current;
    await ordered(async()=>{
      if(generation!==life.current)return;
      const remote=await api.workspace<Draft>("draft");
      if(generation===life.current&&(online()||!baseline.current)){reconcile(remote);keep();setError("");}
    });
    if(online()&&generation===life.current&&!collision.current&&baseline.current&&local.current!==baseline.current.text){
      await flush();
    }
  }
  async function flush():Promise<Draft|undefined>{
    if(!owner||!api)return;
    const generation=life.current;
    return ordered(async()=>{
      if(generation!==life.current)return;
      if(!baseline.current){
        const remote=await api.workspace<Draft>("draft");
        if(generation!==life.current)return;
        reconcile(remote);
      }
      const base=baseline.current;
      if(!base || collision.current)throw new Error("Choose which draft to keep before sending.");
      const text=local.current;
      if(text.length>20000)throw new Error("Shorten the draft to 20,000 characters to sync or send. Your full text is still here.");
      if(base.text===text)return base;
      const result=await api.workspace<Response>("writeDraft",{text,expectedRevision:base.revision});
      if(generation!==life.current)return;
      if("conflict" in result){
        reconcile(result.conflict);
        if(collision.current)throw new Error("This draft also changed on another device.");
        return baseline.current??undefined;
      }
      baseline.current=result;keep();setError("");return result;
    });
  }
  function edit(text:string){
    local.current=text;render(text);clearTimeout(timer.current);
    keep();
    if(online())timer.current=window.setTimeout(()=>void flush().catch(e=>setError(e.message)),450);
  }
  function choose(useLocal:boolean){
    const remote=collision.current;if(!remote)return;
    if(useLocal){baseline.current=remote;showConflict(null);void flush().catch(e=>setError(e.message));}
    else adopt(remote);
    keep();
    setError("");
  }
  function accepted(text:string){
    consumed.current=baseline.current?.text===text?baseline.current.revision:null;
    if(local.current===text){local.current="";render("");}
    // Reload the revision advanced by accepted send/steer. A concurrent edit remains server-owned.
    if(baseline.current)baseline.current={...baseline.current,text:local.current===""?"":baseline.current.text};
    keep();void fetchNow().catch(e=>setError(e.message));
  }
  const fetchRef=useRef(fetchNow);fetchRef.current=fetchNow;
  const refresh=useCallback(()=>void fetchRef.current().catch(e=>setError(e.message)),[]);
  useEffect(()=>{
    life.current++;baseline.current=null;consumed.current=null;local.current="";showConflict(null);setError("");
    if(!api)return;
    render("");
    if(!owner)return;
    localReady.current=false;lastSaved.current="";
    const run=life.current;
    if(api.onConnectivity)void ordered(async()=>{
      const saved=await api.workspace<{text:string;base:Draft|null}|null>("loadLocal",{owner,key:"chat-edit"});
      if(run!==life.current)return;
      localReady.current=true;
      if(saved){
        baseline.current=saved.base;
        if(!local.current){local.current=saved.text;render(saved.text);}
      }
      keep();
    }).catch(()=>setError("Could not recover the local Chat draft."));
    const visible=()=>{if(!document.hidden)refresh();};
    visible();window.addEventListener("online",visible);window.addEventListener("focus",visible);document.addEventListener("visibilitychange",visible);
    const poll=window.setInterval(visible,15000);
    return ()=>{life.current++;window.clearTimeout(timer.current);window.clearInterval(poll);window.removeEventListener("online",visible);window.removeEventListener("focus",visible);document.removeEventListener("visibilitychange",visible);};
  },[api,owner,refresh,render]);
  return {edit,flush,accepted,choose,conflict,error,refresh};
}
