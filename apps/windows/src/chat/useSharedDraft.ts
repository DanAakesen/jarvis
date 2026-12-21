import { useExitGuard } from "../ui/useExitGuard";
import { useCallback, useEffect, useRef, useState } from "react";

import {online} from "../ui/connectivity";
import {joinPassage,plainDraft,verifiedPassage,type Draft,type Passage} from "./draft-handoff";
// A draft read, a save answer or a 409 body may carry the stopped-passage marker; it is checked once and never kept or sent back.
type Incoming=Draft&{handoff?:unknown};
type Response=Incoming|{conflict:Incoming};
const passageNotice="A passage was added to your draft. Read it, then send again.";

export function useSharedDraft(owner:string|null, render:(value:string)=>void) {
  const local=useRef(""), baseline=useRef<Draft|null>(null), collision=useRef<Draft|null>(null);
  // The stops already joined, and the joined text while the box still holds exactly that text.
  const joinedStops=useRef<string[]>([]),joinedText=useRef<string|null>(null);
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
  function adopt(draft:Draft){baseline.current=draft;local.current=draft.text;joinedText.current=null;render(draft.text);showConflict(null);}
  // Dan's unsent edit and a verified stopped passage become one draft saved on top of the server's. The marker only allows this join; a save never carries it.
  function join(base:Draft,remote:Draft,proof:Passage){
    const next=joinPassage(local.current,base,remote,proof,joinedStops.current);
    if(next===null)return false;
    joinedStops.current=[...joinedStops.current,proof.id].slice(-32);
    baseline.current=remote;local.current=next;joinedText.current=next;render(next);showConflict(null);keep();
    clearTimeout(timer.current);
    if(online())timer.current=window.setTimeout(()=>void flush().catch(e=>setError(e.message)),450);
    return true;
  }
  /** True when the box still holds a joined passage and the message being sent is not that text, so the passage would be saved but not seen. */
  const unseen=(sent?:string)=>sent!==undefined&&joinedText.current!==null&&local.current===joinedText.current&&sent!==local.current;
  async function receive(raw:Incoming,generation:number){
    const remote=plainDraft(raw),base=baseline.current;
    const proof=await verifiedPassage(base,remote,raw.handoff);
    if(generation!==life.current)return;
    reconcile(remote,baseline.current===base?proof:null);
  }
  function reconcile(remote:Draft,proof:Passage|null=null) {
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
    else if(!base || remote.revision!==base.revision){if(!(base&&proof&&join(base,remote,proof)))showConflict(remote);}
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
      const remote=await api.workspace<Incoming>("draft");
      if(generation===life.current&&(online()||!baseline.current)){
        await receive(remote,generation);
        if(generation===life.current){keep();setError("");}
      }
    });
    if(online()&&generation===life.current&&!collision.current&&baseline.current&&local.current!==baseline.current.text){
      await flush();
    }
  }
  // `sent` is the message being sent: a passage joined while it was being saved must be read in the box before anything is sent.
  async function flush(sent?:string):Promise<Draft|undefined>{
    if(!owner||!api)return;
    const generation=life.current;
    return ordered(async()=>{
      if(generation!==life.current)return;
      if(!baseline.current){
        const remote=await api.workspace<Incoming>("draft");
        if(generation!==life.current)return;
        await receive(remote,generation);
        if(generation!==life.current)return;
      }
      const base=baseline.current;
      if(!base || collision.current)throw new Error("Choose which draft to keep before sending.");
      if(unseen(sent))throw new Error(passageNotice);
      const text=local.current;
      if(text.length>20000)throw new Error("Shorten the draft to 20,000 characters to sync or send. Your full text is still here.");
      if(base.text===text)return base;
      const result=await api.workspace<Response>("writeDraft",{text,expectedRevision:base.revision});
      if(generation!==life.current)return;
      if("conflict" in result){
        await receive(result.conflict,generation);
        if(generation!==life.current)return;
        if(collision.current)throw new Error("This draft also changed on another device.");
        if(unseen(sent))throw new Error(passageNotice);
        return baseline.current??undefined;
      }
      // A marker on a save answer is ignored: when it applies, the text Dan saved is already the server's.
      const saved=plainDraft(result);
      baseline.current=saved;keep();setError("");return saved;
    });
  }
  function edit(text:string){
    local.current=text;joinedText.current=null;render(text);clearTimeout(timer.current);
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
    if(local.current===text){local.current="";joinedText.current=null;render("");}
    // Reload the revision advanced by accepted send/steer. A concurrent edit remains server-owned.
    if(baseline.current)baseline.current={...baseline.current,text:local.current===""?"":baseline.current.text};
    keep();void fetchNow().catch(e=>setError(e.message));
  }
  /** Puts back a message the server accepted and then refused, only into an empty box; a newer draft is never overwritten. */
  function restore(text:string){
    if(!text||local.current!=="")return false;
    edit(text);return true;
  }
  const fetchRef=useRef(fetchNow);fetchRef.current=fetchNow;
  const refresh=useCallback(()=>void fetchRef.current().catch(e=>setError(e.message)),[]);
  useEffect(()=>{
    life.current++;baseline.current=null;consumed.current=null;local.current="";joinedStops.current=[];joinedText.current=null;showConflict(null);setError("");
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
  return {edit,restore,flush,accepted,choose,conflict,error,refresh};
}
