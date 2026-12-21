import { useExitGuard } from "../ui/useExitGuard";
import { useCallback, useEffect, useRef, useState } from "react";

import {online} from "../ui/connectivity";
import {joinPassage,plainDraft,verifiedPassage,type Draft,type Passage} from "./draft-handoff";
// A draft read, a save answer or a 409 body may carry the stopped-passage marker; it is checked once and never kept or sent back.
type Incoming=Draft&{handoff?:unknown};
type Response=Incoming|{conflict:Incoming};
const passageNotice="A passage was added to your draft. Read it, then send again.";
// The message being sent from the moment it is saved: the draft it was saved as (the revision the server consumes it at), whether that revision was sent,
// how far the box had moved on, and a stopped passage held back until the server answers. It is read by revision and by edits, never by comparing texts.
// `typed` counts only what Dan typed, so typing the same words again is seen as an edit of the box even though the text equals the sent one.
type Outgoing={base:Draft;proven:boolean;edits:number;typed:number;taken:boolean;late:boolean;held:{remote:Draft;proof:Passage}|null;timer:number};
// How long a stopped passage waits for the answer to a message being sent before it is read the ordinary way.
const holdLimit=30000;

export function useSharedDraft(owner:string|null, render:(value:string)=>void) {
  const local=useRef(""), baseline=useRef<Draft|null>(null), collision=useRef<Draft|null>(null);
  // The stops already joined, and the joined text while the box still holds exactly that text.
  const joinedStops=useRef<string[]>([]),joinedText=useRef<string|null>(null);
  // The text in the message box is kept on this PC as it is typed and comes back the next time, so closing loses it only when that copy could not be written.
  useExitGuard(() => !!owner && local.current !== (baseline.current?.text ?? "") && lastSaved.current !== JSON.stringify({text:local.current,base:baseline.current}) && "The message you are writing in Chat");
  const outgoing=useRef<Outgoing|null>(null),edits=useRef(0),typed=useRef(0);
  // The draft a joined passage was staged on, and that passage: if the server then keeps only the passage (the message was cut off it), the joined draft stays and is saved on top.
  const rebased=useRef<{remote:Draft;passage:string}|null>(null);
  const [conflict,setConflict]=useState<Draft|null>(null),[error,setError]=useState("");
  const life=useRef(0),queue=useRef<Promise<unknown>>(Promise.resolve()),timer=useRef(0);
  // The revision a refusal named as the current draft: a draft read older than it is a stale replica's and is dropped until one at or past it arrives.
  const floor=useRef(0);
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
  // Taking the server's draft counts as an edit of the box only when it changes what the box holds, so a read that finds the same text (a poll or a focus while a message is
  // being sent) leaves that message's claim on the box as it was and its acceptance still empties it.
  function adopt(draft:Draft){if(local.current!==draft.text)edits.current++;baseline.current=draft;local.current=draft.text;joinedText.current=null;render(draft.text);showConflict(null);}
  function stage(remote:Draft,proof:Passage,next:string,joined:boolean){
    joinedStops.current=[...joinedStops.current,proof.id].slice(-32);
    baseline.current=remote;local.current=next;edits.current++;joinedText.current=joined?next:null;rebased.current=joined?{remote,passage:proof.passage}:null;render(next);showConflict(null);keep();
    clearTimeout(timer.current);
    if(online())timer.current=window.setTimeout(()=>void flush().catch(e=>setError(e.message)),450);
  }
  // Dan's unsent edit and a verified stopped passage become one draft saved on top of the server's. The marker only allows this join; a save never carries it.
  function join(base:Draft,remote:Draft,proof:Passage){
    const next=joinPassage(local.current,base,remote,proof,joinedStops.current,collision.current!==null);
    if(next===null)return false;
    stage(remote,proof,next,true);
    return true;
  }
  // A stop that landed on a message the server has since taken starts the next message: it joins what Dan typed meanwhile or stands alone, and the sent message never comes back.
  function takePassage(remote:Draft,proof:Passage){
    const typed=local.current.trim()!=="";
    const next=typed?joinPassage(local.current,{text:"",revision:remote.revision-1},remote,proof,joinedStops.current):proof.passage;
    if(next===null)showConflict(remote);else stage(remote,proof,next,typed);
  }
  /** True when the box still holds a joined passage and the message being sent is not that text, so the passage would be saved but not seen. */
  const unseen=(sent?:string)=>sent!==undefined&&joinedText.current!==null&&local.current===joinedText.current&&sent!==local.current;
  async function receive(raw:Incoming,generation:number){
    const remote=plainDraft(raw),base=baseline.current,sub=outgoing.current;
    // Once the server has taken the message, a stop that landed on it is checked against the draft that was sent, not the emptied box.
    const over=sub&&sub.taken&&sub.proven&&base&&base.revision===sub.base.revision?sub.base:base;
    const proof=await verifiedPassage(over,remote,raw.handoff);
    if(generation!==life.current)return;
    reconcile(remote,baseline.current===base?proof:null);
  }
  function reconcile(remote:Draft,proof:Passage|null=null) {
    const base=baseline.current,sub=outgoing.current,joined=rebased.current;
    // The box equals the draft last read only while Dan has not typed since the message was sent (the same words typed again are an edit) and no choice is open.
    const unedited=collision.current===null&&(!sub||typed.current===sub.typed);
    if(joined&&base&&base.revision===joined.remote.revision&&remote.revision===base.revision+1&&remote.text===joined.passage&&collision.current===null&&joinedText.current!==null&&local.current===joinedText.current){
      // The server took the message the passage had landed on and kept only the passage, which carries no marker: the joined draft stays and is saved on top of it.
      baseline.current=remote;rebased.current=null;keep();
      clearTimeout(timer.current);
      if(online())timer.current=window.setTimeout(()=>void flush().catch(e=>setError(e.message)),450);
      return;
    }
    if(sub&&sub.proven&&base&&base.revision===sub.base.revision&&remote.revision===sub.base.revision+1){
      if(remote.text===""&&(sub.taken||edits.current!==sub.edits)){
        // The server consumed the message in the step that stored it, so this is the next draft, not a change Dan has to choose.
        // What he typed while it was being sent stays and is saved on top.
        baseline.current=remote;showConflict(null);
        outgoing.current=null;
        return;
      }
      if(proof&&collision.current===null&&(sub.taken||!sub.late)){
        if(!sub.taken){sub.held={remote,proof};return;}
        outgoing.current=null;takePassage(remote,proof);return;
      }
    }
    // The revision after the message has been read once, so the record has done its work.
    if(sub&&(sub.taken||sub.proven)&&remote.revision>sub.base.revision)outgoing.current=null;
    if(local.current===remote.text || (base? local.current===base.text&&unedited : !local.current)) adopt(remote);
    else if(!base && !remote.text) baseline.current=remote;
    else if(!base || remote.revision!==base.revision){if(!(base&&proof&&join(base,remote,proof)))showConflict(remote);}
  }
  // The message being sent has not been taken (refused, failed or too slow to tell): a stop held back for it is read the ordinary way.
  function settle(end:boolean){
    const sub=outgoing.current;if(!sub||sub.taken)return;
    const held=sub.held;sub.held=null;sub.late=true;
    if(end){clearTimeout(sub.timer);outgoing.current=null;}
    if(held&&baseline.current?.revision===sub.base.revision)reconcile(held.remote,held.proof);
  }
  function begin(draft:Draft,proven:boolean,at:number){
    if(outgoing.current)clearTimeout(outgoing.current.timer);
    const sub:Outgoing={base:draft,proven,edits:at,typed:typed.current,taken:false,late:false,held:null,timer:0};
    sub.timer=window.setTimeout(()=>{if(outgoing.current===sub)settle(false);},holdLimit);
    outgoing.current=sub;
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
        // Reads can arrive out of order: one that left the server before a draft already applied is older news and is not applied.
        // The same holds for a read older than the current revision a refusal named (`floor`): a stale replica's copy of the composite that was refused is never applied over newer edits.
        const known=baseline.current,read=plainDraft(remote).revision;
        if(!(read<Math.max(known?.revision??0,floor.current)))await receive(remote,generation);
        if(generation===life.current){if(read>=floor.current)floor.current=0;keep();setError("");}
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
      // A new message ends the last one's wait: a stop held back for it is read the ordinary way first, and may open the choice.
      if(sent!==undefined&&outgoing.current?.held)settle(false);
      if(!baseline.current){
        const remote=await api.workspace<Incoming>("draft");
        if(generation!==life.current)return;
        await receive(remote,generation);
        if(generation!==life.current)return;
      }
      const base=baseline.current;
      if(!base || collision.current)throw new Error("Choose which draft to keep before sending.");
      if(unseen(sent))throw new Error(passageNotice);
      // The server is already past the revision a box saved before the stop would use, so nothing is saved over a stop that is waiting for the message being sent.
      if(sent===undefined&&outgoing.current?.held)return base;
      const text=local.current;
      if(text.length>20000)throw new Error("Shorten the draft to 20,000 characters to sync or send. Your full text is still here.");
      // From here the box holds the message being sent. Its draft is the one the server consumes, and what Dan does to the box afterwards is counted by edits.
      const submitted=(draft:Draft|undefined)=>{
        if(draft&&sent!==undefined&&local.current===sent)begin(draft,draft.text===sent,edits.current);
        return draft;
      };
      if(base.text===text)return submitted(base);
      const result=await api.workspace<Response>("writeDraft",{text,expectedRevision:base.revision});
      if(generation!==life.current)return;
      if("conflict" in result){
        await receive(result.conflict,generation);
        if(generation!==life.current)return;
        if(collision.current)throw new Error("This draft also changed on another device.");
        if(unseen(sent))throw new Error(passageNotice);
        return submitted(baseline.current??undefined);
      }
      // A marker on a save answer is ignored: when it applies, the text Dan saved is already the server's.
      const saved=plainDraft(result);
      baseline.current=saved;keep();setError("");return submitted(saved);
    });
  }
  function edit(text:string){
    local.current=text;edits.current++;typed.current++;joinedText.current=null;render(text);clearTimeout(timer.current);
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
  /**
   * The server took the message that was being sent (`from` is the owner it was sent for, when the caller knows it). The box is emptied only if Dan has
   * not touched it since, so the next message he is typing stays; what the server did to the draft is read by revision. The text is not used to decide anything.
   */
  function accepted(_text?:string,from?:string|null){
    if(from!==undefined&&from!==owner)return;
    const sub=outgoing.current;
    if(sub&&!sub.taken){
      clearTimeout(sub.timer);sub.taken=true;
      if(edits.current===sub.edits){local.current="";edits.current++;joinedText.current=null;render("");}
      const held=sub.held,base=baseline.current;sub.held=null;
      if(sub.proven&&base&&base.revision===sub.base.revision){
        // Consumed: what is saved next is the next message, read from the revision after the one that was sent.
        baseline.current={text:"",revision:base.revision};
        if(held)reconcile(held.remote,held.proof);
      }else outgoing.current=null;
      keep();
    }
    void fetchNow().catch(e=>setError(e.message));
  }
  /** The message being sent was refused or its answer never came: a stop held back for it is read the ordinary way, and the box stays as it is. The record is kept only to read the revision a consume would have made. */
  function released(){settle(false);}
  /** Puts back a message the server accepted and then refused, only into an empty box; a newer draft is never overwritten. */
  function restore(text:string){
    if(!text||local.current!=="")return false;
    edit(text);return true;
  }
  const fetchRef=useRef(fetchNow);fetchRef.current=fetchNow;
  const refresh=useCallback((atLeast?:number)=>{
    if(atLeast!==undefined&&atLeast>floor.current)floor.current=atLeast;
    void fetchRef.current().catch(e=>setError(e.message));
  },[]);
  useEffect(()=>{
    life.current++;floor.current=0;baseline.current=null;rebased.current=null;if(outgoing.current)clearTimeout(outgoing.current.timer);outgoing.current=null;local.current="";joinedStops.current=[];joinedText.current=null;showConflict(null);setError("");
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
    return ()=>{life.current++;if(outgoing.current)clearTimeout(outgoing.current.timer);outgoing.current=null;window.clearTimeout(timer.current);window.clearInterval(poll);window.removeEventListener("online",visible);window.removeEventListener("focus",visible);document.removeEventListener("visibilitychange",visible);};
  },[api,owner,refresh,render]);
  return {edit,restore,flush,accepted,released,choose,conflict,error,refresh};
}
