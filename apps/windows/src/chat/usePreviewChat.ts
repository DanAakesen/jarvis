import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  chatTransition,
  sampleConversation,
  initialChat,
  isBusy,
  sampleTranscript,
} from "../../shared/chat.mjs";
import type { JarvisOrbState } from "../orb/shared/voice-presentation";

import { localDate, type Task } from "../library/useLibrary";

import { mergeActivity, type ToolCall } from "./ToolActivity";
import { devicePreferences } from "../ui/device-preferences";
import { useDesktopVoice } from "./useDesktopVoice";
import { useAttachments } from "./useAttachments";
import { useSharedDraft } from "./useSharedDraft";
type OwnerMessage={id:string;role:string;text:string;at:string;blocks?:unknown[];toolCalls?:unknown[]};
function message(row:OwnerMessage,historical=false){
  return {...row,role:row.role==="dan"?"user":"assistant",historical};
}
export function usePreviewChat(tasks: Task[],owner:string|null) {
  const api=window.jarvisWindow;
  const [error,setError]=useState(""), [historyError,setHistoryError]=useState("");
  const [next,setNext]=useState<string|null>(null);
  const [cursorBusy,setCursorBusy]=useState(false);
  const activeOwner=useRef(owner);activeOwner.current=owner;
  const sending=useRef(false),pending=useRef<string|null>(null);
  const [activity,setActivity]=useState<string>("");
  const [tools,setTools]=useState<ToolCall[]>([]);
  const agenda = useRef(tasks);
  useEffect(() => {
    agenda.current = tasks;
  }, [tasks]);
  const [state, reduce] = useReducer(chatTransition, api?initialChat:sampleConversation);
  const renderDraft=useCallback((draft:string)=>reduce({type:"native-patch",patch:{draft}}),[]);
  const attachments=useAttachments(owner);
  const attachmentBatch=useRef<string[]>([]);
  const shared=useSharedDraft(owner,renderDraft);
  const sharedRef=useRef(shared);sharedRef.current=shared;
  const loaded=useRef(false), reading=useRef(false);
  const conversation=useRef(state);
  conversation.current=state;
  async function history(before?:string){
    if(!api||!owner)return;
    const generation=owner;
    if(reading.current)return;
    reading.current=true;
    if(before)setCursorBusy(true);
    try{
      const data=await api.workspace<{messages:OwnerMessage[];nextCursor:string|null}>("history",{limit:50,before});
      if(activeOwner.current!==generation)return;
      setHistoryError("");
      const sync=!before&&loaded.current;
      reduce({type:"native-history",sync,messages:data.messages.map(m=>message(m,true))});
      if(!sync)setNext(data.nextCursor);
      loaded.current=true;
    }catch(e){if(activeOwner.current===generation)setHistoryError(e instanceof Error?e.message:"Could not load history.");}
    finally{if(activeOwner.current===generation){reading.current=false;setCursorBusy(false);}}
  }
  useEffect(()=>{
    if(!api)return;
    loaded.current=reading.current=false;
    reduce({type:"native-reset"});setTools([]);setActivity("");setError("");setHistoryError("");setNext(null);pending.current=null;
    if(!owner)return;
    let active=true;
    const unsub=api.onChatEvent(({name,data})=>{
      if(!active)return;
      if(name==="user"||name==="continued"||name==="interrupted"||name==="done"){
        if(typeof data?.id!=="string"||typeof data.text!=="string")return;
        reduce({type:"native-message",message:message(data as OwnerMessage)});
        if(name==="user"){setError("");if(pending.current!==null && pending.current.trim()===data.text.trim()){sharedRef.current.accepted(pending.current);attachments.clear(attachmentBatch.current);attachmentBatch.current=[];pending.current=null;}}
        if(name==="done"||name==="interrupted")setActivity("");
      }else if(name==="delta" && typeof data?.text==="string"){reduce({type:"native-delta",text:data.text,at:new Date().toISOString()});}
      else if(name==="tool_activity" && data){setTools(prev=>mergeActivity(prev,data));reduce({type:"native-patch",patch:{phase:"working"}});}
      else if(["commentary","acknowledgment","progress"].includes(name) && typeof data?.text==="string")setActivity(data.text);
      else if(["error","disconnected","superseded"].includes(name)){setError(typeof data?.error==="string"?data.error:"The turn ended. Check conversation history.");reduce({type:"native-patch",patch:{phase:"idle"}});}
    });
    void history();
    void api.resumeChat().catch(e=>{if(active)setError(e.message);});
    let timer=0;
    const sync=()=>{
      if(timer)return;
      timer=window.setTimeout(()=>{
        timer=0;
        if(!active||sending.current||conversation.current.voice||isBusy(conversation.current.phase))return;
        void history();
      },450);
    };
    const off=api.onWorkspaceEvent(event=>{if(event.type==="ready"||event.type==="now")sync();});
    window.addEventListener("focus",sync);window.addEventListener("online",sync);
    const poll=window.setInterval(sync,30000);
    return ()=>{active=false;unsub();off();clearTimeout(timer);clearInterval(poll);window.removeEventListener("focus",sync);window.removeEventListener("online",sync);};
  },[api,owner]);
  const dictation=useRef<string|null>(null), finishingDictation=useRef(false);
  const draftNow=useRef(state.draft);draftNow.current=state.draft;
  useEffect(()=>{
    if(!api||!owner)return;
    const stop=api.onMediaStop(()=>{
      if(!dictation.current)return;
      dictation.current=null;finishingDictation.current=false;
      reduce({type:"cancel-capture"});
    });
    const off=api.onDictationEvent(({id,type,text})=>{
      if(id!==dictation.current)return;
      if(type==="partial")reduce({type:"transcript",text});
      if(type==="final"||type==="error"){
        dictation.current=null;finishingDictation.current=false;
        reduce({type:"cancel-capture"});
        if(type==="final")sharedRef.current.edit([draftNow.current,text].filter(Boolean).join(" "));
        else setError(text||"Windows could not finish dictation.");
      }
    });
    return ()=>{stop();off();if(dictation.current)void api.stopDictation(dictation.current,false).catch(()=>{});dictation.current=null;finishingDictation.current=false;};
  },[api,owner]);
  const voice=useDesktopVoice(owner,{
    patch:(patch)=>reduce({type:"native-patch",patch}),
    status:setActivity, error:setError, ended:()=>{void history();}
  });
  const sendLive=async(text:string,steer=false,visual?:{source:"screen"|"camera";frame:string})=>{
    if(!api||!owner||sending.current)return;
    const generation=owner;
    sending.current=true;setError("");
    try{
      const saved=await shared.flush();
      if(activeOwner.current!==generation)return;
      const revision=saved?.text===text?saved.revision:undefined;
      if(steer&&visual)throw Error("Wait for this reply to finish or stop sharing before steering.");
      if(steer&&attachments.items.length)throw new Error("Send attachments after the active reply finishes.");
      if(steer){
        const row=await api.steerChat(text,revision);
        reduce({type:"native-message",message:{...row,at:new Date().toISOString(),role:"user"}});
        shared.accepted(text);
      }else{
        const batch=await attachments.prepare();
        if(activeOwner.current!==generation)return;
        attachmentBatch.current=batch.map(item=>item.key);
        pending.current=text;reduce({type:"native-patch",patch:{phase:"thinking"}});
        await api.sendChat(text,revision,batch.map(item=>item.id),visual);
      }
    }catch(e){if(activeOwner.current===generation){setError(e instanceof Error?e.message:"Could not send this message.");if(!steer)reduce({type:"native-patch",patch:{phase:"idle"}});pending.current=null;}}
    finally{sending.current=false;}
  };
  const dispatch=(event:{type:string;text?:string;[key:string]:unknown})=>{
    if(!api){
      if(event.type==="send"&&!isBusy(state.phase)&&String(event.text??state.draft).trim()){
        reduce({...event,attachments:attachments.items.map(i=>({id:i.key,name:i.file.name,size:i.file.size}))});attachments.clear(attachments.items.map(i=>i.key));
      } else reduce(event);
      return;
    }
    if(event.type==="draft"){shared.edit(String(event.text??""));return;}
    if(event.type==="send"){void sendLive(String(event.text??state.draft),isBusy(state.phase),event.visual as Parameters<typeof sendLive>[2]);return;}
    if(event.type==="stop"){void api.stopChat().catch(e=>setError(e.message));return;}
    if(event.type==="retry"){void api.resumeChat().then(found=>{if(!found)void history();}).catch(e=>setError(e.message));return;}
    if(event.type==="voice"){if(event.active)void voice.start();else voice.stop();return;}
    if(event.type==="capture"&&event.input==="voice")return;
    if(event.type==="mute"&&state.voice){voice.mute(!state.muted);return;}
    if(event.type==="capture"&&event.input==="dictation"){
      if(dictation.current||!owner||state.voice)return;
      const id=crypto.randomUUID();dictation.current=id;finishingDictation.current=false;
      setError("");reduce(event);
      void api.startDictation(id,devicePreferences().language).catch(e=>{if(dictation.current===id){dictation.current=null;reduce({type:"cancel-capture"});setError(e.message);}});return;
    }
    if(dictation.current&&(event.type==="finish-dictation"||event.type==="cancel-capture")){
      const accept=event.type==="finish-dictation",id=dictation.current;
      if(accept&&finishingDictation.current)return;
      finishingDictation.current=accept;
      if(!accept){dictation.current=null;reduce(event);}
      void api.stopDictation(id,accept).catch(e=>{setError(e.message);finishingDictation.current=false;});return;
    }
    reduce(event);
  };
  useEffect(() => {
    if (api || state.phase !== "thinking") return;
    const request = state.request;
    const timer = window.setTimeout(
      () => dispatch({ type: "working", request }),
      1600,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.phase !== "working") return;
    const request = state.request;
    const timer = window.setTimeout(
      () =>
        dispatch({
          type: "reply",
          request,
          agenda: agenda.current
            .filter((task) => !task.done && task.due === localDate())
            .map((task) => task.title + (task.time ? " at " + task.time : "")),
        }),
      2000,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.phase !== "speaking") return;
    const request = state.request;
    const timer = window.setTimeout(
      () => dispatch({ type: "settle", request }),
      4200,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.input === "typing") return;
    let count = 0;
    const words = sampleTranscript.split(" ");
    const timer = window.setInterval(() => {
      count += 1;
      const text = words.slice(0, count).join(" ");
      dispatch({ type: "transcript", text });
      if (count >= words.length) {
        clearInterval(timer);
        dispatch(
          state.input === "dictation"
            ? { type: "finish-dictation" }
            : { type: "send", text },
        );
      }
    }, 270);
    return () => clearInterval(timer);
  }, [state.input]);
  const busy = isBusy(state.phase);
  const orbState: JarvisOrbState =
    state.messages.at(-1)?.id==="streaming" && !state.voice ? "speaking" : state.voice && state.phase==="speaking" ? "speaking" : state.voice && state.phase==="thinking" ? "thinking" : state.input !== "typing" && !state.muted
      ? "listening"
      : state.phase === "working"
        ? "tool"
        : state.phase === "thinking"
          ? "thinking"
          : state.phase === "speaking"
            ? "speaking"
            : "idle";
  const status =
    state.input !== "typing"
      ? "Listening"
      : state.phase === "thinking"
        ? "Thinking"
        : state.phase === "working"
          ? "Working on your reply"
          : state.phase === "speaking"
            ? "Speaking"
            : state.phase === "stopped"
              ? "Reply stopped"
              : state.voice && state.muted
                ? "Voice paused"
                : "Ready when you are";
  const reason=(error || shared.error || historyError).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,"");
  const offline=/could not reach the server/i.test(reason);
  const retrySync=offline?()=>{
    if(error)setError("");
    shared.refresh();void history();
  }:undefined;
  const statusError=offline
    ? error?"Connection lost. Check Chat before sending again."
      : shared.error?"Draft sync paused. Your text stays here.":"Chat could not refresh. Retrying automatically."
    : reason;
  return { state, dispatch, attachments, busy, retrySync, levels:voice.levels, orbState, status:activity || status, error:statusError, conflict:shared.conflict, chooseDraft:shared.choose, tools, live:!!api, more:next&&!cursorBusy?()=>void history(next):null };
}
export type PreviewChat = ReturnType<typeof usePreviewChat>;
