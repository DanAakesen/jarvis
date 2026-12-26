import {inputCaptions} from "./voice-captions";
import { useEffect, useRef, useState } from "react";
import { browserAudio, type VoiceAudio } from "./voice-audio";
import { mailTurnSubmitted, mailVoiceToolFinished } from "../mail/useMailBackground";
import { gateDropped, gateNotice, inputTextReadyType, interruptsResponse, refusals, validReady, validReplyUnavailable } from "../../shared/voice-text-wire.mjs";
import { validStoredId } from "../../shared/submission-history.mjs";
import { controlReadyType, lookupStateAfter, lookupsAfterActive, lookupsAfterStop, stopNotice, validControlReady, validWorkActive, workActiveType, workRefusals } from "../../shared/voice-work-wire.mjs";

export type LateReceipt={clientMessageId:string;status:"accepted"|"rejected";messageId?:string;reason?:string;dispatch?:"undispatched"};
export type ReplyUnavailable={messageId:string;reason:"timeout"|"ambiguous"};
type Callbacks={patch:(values:Record<string,unknown>)=>void;status:(s:string)=>void;error:(s:string)=>void;ended:()=>void;late?:(receipt:LateReceipt)=>void;unavailable?:(notice:ReplyUnavailable)=>void;began?:()=>void};
/** `refused`: nothing was sent, the draft is safe to keep and send again. `unconfirmed`: the server may hold it. `sessionId`: the conversation the call had confirmed when the message was sent, if it named one. */
export type VoiceTextResult={status:"accepted"|"rejected"|"unconfirmed"|"refused";messageId?:string;reason?:string;message?:string;stale?:boolean;sessionId?:string};
type Run={audio:VoiceAudio;off:()=>void;muted:boolean;ready:boolean;session:string|undefined;id:string;response:string;captions:ReturnType<typeof inputCaptions>;finished:boolean;played:boolean;own:boolean;acked:boolean;opened:boolean;tools:Set<string>;started:number;briefing:boolean;text:boolean;workStop:boolean;gate:boolean;reconnected:boolean;interrupt:boolean;micSent:boolean;phase:string;stale:Map<string,{played:boolean;acked:boolean}>;pending:Map<string,{finished:boolean}>;unconfirmed:{id:string;ids:Set<string>}|null;retire:(ids:Set<string>)=>void};
/** One lookup the running call announced, by the pair the server named. `stopping` waits for its own result; nothing else is ever a result. */
export type VoiceLookup={callId:string;responseId:string;state:"running"|"stopping"|"stopped"|"finished"};
// The relay names a running tool step only by an opaque id. Ids stay in memory to dedupe events, never in the UI.
const MAX_TRACKED_TOOLS=200;
export function useDesktopVoice(owner:string|null,callbacks:Callbacks) {
  const sink=useRef(callbacks);sink.current=callbacks;
  const active=useRef<Run|null>(null);
  const api=window.jarvisWindow;
  const [sharedTab,setSharedTab]=useState<{id:string;title:string}|null>(null);
  const [lookups,setLookups]=useState<VoiceLookup[]>([]);
  useEffect(()=>api?.onPanelBrowser?.(e=>setSharedTab(tab=>{
    if(!tab||tab.id!==e.id)return tab;
    if(e.closed||e.shared===false)return null;
    return e.title&&e.title!==tab.title?{...tab,title:e.title}:tab;
  })),[api]);
  function stopSharing(){
    if(!sharedTab||!api)return;
    void api.panelBrowser(sharedTab.id,"share",false).catch(()=>sink.current.error("Could not stop sharing. End the call to disconnect."));
  }
  function release(run:Run){
    if(active.current!==run)return;
    setSharedTab(null);setLookups([]);active.current=null;run.off();run.audio.dispose();
  }
  function stop(){
    const run=active.current;
    if(!run)return;
    release(run);
    sink.current.patch({voice:false,input:"typing",muted:false,voicePhase:"idle",voiceWork:null,voiceText:null,voiceSend:null,micWait:false,transcript:""});
    sink.current.status("");
    if(run.opened)void api?.stopVoice().catch(()=>sink.current.error("Could not confirm the end of voice."));
    sink.current.ended();
  }
  useEffect(()=>()=>{const run=active.current;if(run){release(run);if(run.opened)void api?.stopVoice().catch(()=>{});}},[owner,api]);
  useEffect(()=>api?.onMediaStop(stop),[api]);
  async function start(homeBriefingRef?:{id:string;revision:string}){
    if(!api||!owner||active.current)return;
    const run:Run={audio:browserAudio(),off:()=>{},muted:false,ready:false,session:undefined,id:"",response:"",captions:inputCaptions(),finished:false,played:false,own:false,acked:false,opened:false,tools:new Set(),started:0,briefing:!!homeBriefingRef,text:false,workStop:false,gate:false,reconnected:false,interrupt:false,micSent:false,phase:"idle",stale:new Map(),pending:new Map(),unconfirmed:null,retire:()=>{}};
    active.current=run;
    const patch=(data:Record<string,unknown>)=>{if(active.current===run)sink.current.patch(data);};
    const status=(text:string)=>{if(active.current===run)sink.current.status(text);};
    function fail(message:string){
      if(active.current!==run)return;
      stop();sink.current.error(message);
    }
    function playbackDone(){
      if(active.current!==run||!run.finished||run.acked||run.audio.hasPlayback()||!run.id)return;
      run.acked=true;
      api!.voiceFrame({type:"jarvis.voice.playback.completed",responseId:run.id,audible:run.played&&run.own});
      phase("idle");status(run.muted?"Microphone muted":"Listening");
    }
    function phase(value:string){run.phase=value;patch({voicePhase:value});}
    // A reply that a newer one replaced while its own audio was still queued or playing keeps its playback end: it is acknowledged under its
    // own id, once, when that audio has ended on its own and the server has finished the reply. The newer reply's end is never taken for it.
    function pendingDone(id:string){
      const held=run.pending.get(id);
      if(active.current!==run||!held||!held.finished||run.audio.tags().has(id))return;
      run.pending.delete(id);
      api!.voiceFrame({type:"jarvis.voice.playback.completed",responseId:id,audible:true});
    }
    // A response that was cancelled or superseded: its playback ends at most once, and nothing more of it is shown or heard.
    function retireAck(id:string,audible:boolean){
      const held=run.stale.get(id);
      if(!held||held.acked)return;
      held.acked=true;
      api!.voiceFrame({type:"jarvis.voice.playback.completed",responseId:id,audible});
    }
    /** The server took a typed message and interrupted: what Jarvis was saying before it is dropped, including audio that is
     *  still draining after the server finished it. Responses that started after the message was sent are never in `ids`. */
    function retire(ids:Set<string>){
      run.audio.drop(ids);
      for(const id of ids){
        // Dropped by the interruption: nothing of it is heard any more and the server settles it.
        run.pending.delete(id);
        if(run.stale.has(id))continue;
        if(id===run.id){
          // Only its own audio counts: another reply's sound that was playing while it finished does not make it audible.
          const audible=run.played&&run.own;
          run.stale.set(id,{played:audible,acked:run.acked});
          if(run.finished)retireAck(id,audible);
          run.id="";run.response="";run.played=false;run.finished=true;run.acked=true;
          if(run.stale.get(id)?.acked)run.stale.delete(id);
        }
        if(run.stale.size>64)run.stale.delete(run.stale.keys().next().value as string);
      }
      playbackDone();
      if(run.phase==="speaking"&&!run.audio.hasPlayback()){phase("idle");status(run.muted?"Microphone muted":"Listening");}
    }
    run.retire=retire;
    const work=()=>patch({voiceWork:run.started?{running:run.tools.size,total:run.started}:null});
    function toolEvent(e:{toolCallId?:unknown;running?:unknown},started:boolean){
      const id=e.toolCallId;
      if(typeof id!=="string"||!id)return;
      if(!started)mailVoiceToolFinished();
      if(started){
        if(run.tools.has(id)||run.tools.size>=MAX_TRACKED_TOOLS)return;
        // A start while nothing runs opens a new burst, so the count describes the current activity.
        if(!run.tools.size)run.started=0;
        run.tools.add(id);run.started++;
      }else if(!run.tools.delete(id))return;
      // The server's own count is authoritative once it says nothing is running.
      if(e.running===0)run.tools.clear();
      work();
    }
    sink.current.error("");sink.current.began?.();patch({voice:true,input:"voice",voicePhase:"idle",voiceWork:null,voiceText:run.briefing?"briefing":"connecting",muted:false,transcript:"",speaker:"user"});status("Opening microphone…");
    run.audio.setPlaybackStartedHandler(()=>{run.played=true;phase("speaking");status("Speaking");});
    run.audio.setPlaybackEndedHandler(playbackDone);
    run.audio.setReplyEndedHandler(pendingDone);
    run.audio.setInputEndedHandler(()=>fail("The microphone disconnected. Reconnect it and start voice again."));
    run.off=api.onVoiceEvent(e=>{
      if(active.current!==run)return;
      switch(e.type){
        case "jarvis.session.ready":
          // The conversation the call confirmed. Kept only to compare with History for a typed message whose answer was lost; a server that names none leaves that message unprovable.
          run.ready=true;run.micSent=false;run.text=false;run.workStop=false;setLookups([]);run.interrupt=false;run.session=typeof e.sessionId==="string"&&validStoredId(e.sessionId)?e.sessionId:undefined;patch({voiceText:run.briefing?"briefing":"waiting"});status(run.muted?"Microphone muted":"Listening");
          void run.audio.open(audio=>{if(active.current===run&&run.ready&&!run.muted&&run.micSent)api.voiceFrame({type:"jarvis.voice.input_audio.append",audio});}).then(()=>{
            if(active.current===run&&run.ready){api.voiceFrame({type:run.muted?"jarvis.microphone.muted":"jarvis.microphone.active"});run.micSent=true;}
          }).catch(()=>fail("Could not open the microphone."));
          break;
        case "jarvis.voice.input_transcript.intermediate":
        case "jarvis.voice.input_transcript.delta":
        case "jarvis.voice.input_transcript.completed":{
          const transcript=run.captions.receive(e,!!run.id&&(!run.finished||run.audio.hasPlayback()));
          if(transcript!==undefined)patch({transcript,speaker:"user"});
          break;
        }
        case "jarvis.voice.activity":
          if(e.state==="thinking"){phase("thinking");status("Thinking");}
          else if(e.state==="listening"&&!run.audio.hasPlayback()){phase("idle");status(run.muted?"Microphone muted":"Listening");}break;
        case "jarvis.voice.response.started":{
          // The reply this one replaces is not over for Dan while its audio still plays behind it (a text-only reply follows it). Its end is
          // kept under its own id; nothing is kept for a replaced reply that has no audio left, which the server settles itself.
          const replaced=run.id;
          if(replaced&&!run.acked&&replaced!==String(e.responseId??"")&&run.audio.tags().has(replaced)){
            if(run.pending.size>=64)run.pending.delete(run.pending.keys().next().value as string);
            run.pending.set(replaced,{finished:run.finished});
          }
          run.captions.retire();run.id=String(e.responseId??"");run.response="";run.finished=false;run.played=false;run.own=false;run.acked=false;break;
        }
        case "jarvis.voice.output_transcript.delta":
          if(run.id&&!run.finished&&typeof e.delta==="string"&&(!e.responseId||e.responseId===run.id)){run.response+=e.delta;patch({transcript:run.response,speaker:"assistant"});}break;
        case "jarvis.voice.audio.delta":
          if(run.id && !run.finished && e.responseId===run.id && typeof e.delta==="string"){run.own=true;run.audio.play(e.delta,run.id);}break;
        // Only the audio of the reply named here goes, never the whole queue: an unrelated reply still queued or playing, or one that
        // started after it, is left alone. An id this call never started, or one that is sent again, changes nothing.
        case "jarvis.voice.response.cancelled":{
          const id=e.responseId;
          if(typeof id!=="string"||!id)break;
          if(id===run.id){
            // Its own audio is gone, so its playback is over even while an unrelated reply is still being heard.
            run.audio.drop(new Set([id]));run.played=false;run.finished=true;
            if(!run.acked){
              run.acked=true;api!.voiceFrame({type:"jarvis.voice.playback.completed",responseId:id,audible:false});
              if(!run.audio.hasPlayback()){phase("idle");status(run.muted?"Microphone muted":"Listening");}
            }
          }
          // The reply of an earlier turn, ended after a newer one had started. This call knows it while its audio is still queued or playing
          // (however many replies came after it) or while its playback ending is still owed; nothing else is kept about replies that are over.
          else if(run.stale.has(id)||run.audio.tags().has(id)){
            run.pending.delete(id);
            run.audio.drop(new Set([id]));
            if(!run.stale.has(id))run.stale.set(id,{played:false,acked:false});
            retireAck(id,false);
            run.stale.delete(id);
            // The newest reply may only have been waiting for this audio to end. The sound that played was the cancelled reply's, not its.
            if(!run.own&&!run.audio.hasPlayback())run.played=false;
            playbackDone();
            if(run.phase==="speaking"&&!run.audio.hasPlayback()){phase("idle");status(run.muted?"Microphone muted":"Listening");}
          }break;
        }
        case "jarvis.voice.response.completed":
          if(e.responseId===run.id){run.finished=true;playbackDone();}
          else if(typeof e.responseId==="string"){
            const held=run.pending.get(e.responseId);
            if(held){held.finished=true;pendingDone(e.responseId);}
            retireAck(e.responseId,run.stale.get(e.responseId)?.played??false);run.stale.delete(e.responseId);
          }break;
        // The server takes typed messages once its provider is ready, which can be after the microphone opened.
        case inputTextReadyType:
          if(!run.briefing&&validReady(e)){run.text=true;run.interrupt=interruptsResponse(e);patch({voiceText:"ready"});}break;
        // Its own capability, never taken from `input_text.ready`. A Home call never has it; `joins` is never read.
        case controlReadyType:
          if(!run.briefing&&validControlReady(e))run.workStop=true;break;
        // The announced set replaces what is shown; `[]` clears it. Main already validated it, and it is checked again here before it is shown.
        case workActiveType:{
          const next=run.workStop&&!run.briefing?validWorkActive(e):null;
          if(next)setLookups(shown=>lookupsAfterActive(shown,next));break;
        }
        // The first typed message is binding the call, so the microphone waits for the answer (main drops, never queues, audio).
        case "jarvis.voice.input_gate":
          run.gate=e.waiting===true;patch({micWait:run.gate});
          if(e.dropped===true)sink.current.error(gateDropped);break;
        case "jarvis.voice.input_text.late":
          if(run.unconfirmed?.id===e.clientMessageId){const held=run.unconfirmed;run.unconfirmed=null;if(held&&e.status==="accepted"&&run.interrupt)retire(held.ids);}
          if(typeof e.clientMessageId==="string"&&(e.status==="accepted"||e.status==="rejected"))sink.current.late?.({clientMessageId:e.clientMessageId,status:e.status,...(typeof e.messageId==="string"?{messageId:e.messageId}:{}),...(typeof e.reason==="string"?{reason:e.reason}:{})});
          break;
        // Saved and never answered: the main process only forwards this for an id its own connection accepted. It does not wait for
        // the send promise or for History, and it is never a result of a tool or a retry.
        case "jarvis.voice.reply.unavailable":{
          const notice=validReplyUnavailable(e);
          if(notice)sink.current.unavailable?.({messageId:notice.messageId,reason:notice.reason});break;
        }
        case "jarvis.voice.tool.started":toolEvent(e,true);break;
        case "jarvis.voice.tool.finished":toolEvent(e,false);break;
        case "reconnecting":
          run.tools.clear();run.started=0;run.reconnected=true;run.text=false;run.workStop=false;setLookups([]);run.gate=false;patch({voiceText:"reconnecting",micWait:false});
          run.ready=false;run.session=undefined;run.id="";run.finished=true;run.interrupt=false;run.stale.clear();run.pending.clear();run.unconfirmed=null;phase("idle");patch({voiceWork:null});run.captions=inputCaptions();run.audio.detachInput();run.audio.stopPlayback();status("Reconnecting…");break;
        case "failed":fail(String(e.message??"Voice connection failed."));break;
        case "ended":run.opened=false;stop();break;
        // What the voice server holds: a shared tab shows here only once the server took it.
        case "windows-share":{
          const tab=e.tab as {id?:unknown;title?:unknown}|null;
          setSharedTab(tab&&typeof tab.id==="string"?{id:tab.id,title:typeof tab.title==="string"?tab.title:""}:null);
          if(e.refused===true)sink.current.error("Jarvis could not take the shared tab into this call.");
          break;
        }
      }
    });
    try{
      // A tab shared at the start shows only once the voice server confirms it (see "windows-share").
      await Promise.all([api.prepareMicrophone(),run.audio.prepare()]);
      if(active.current!==run)return;
      await run.audio.requestMicrophone();
      if(active.current!==run)return;
      status("Connecting to Jarvis…");run.opened=true;mailTurnSubmitted("voice");
      await api.startVoice(homeBriefingRef);
    }catch(e){if(active.current===run)fail(e instanceof Error?e.message:"Could not start voice.");}
  }
  function mute(value:boolean){
    const run=active.current;if(!run)return;
    // While the first typed message binds the call the microphone stays as it is, so no speech is clipped or delayed. Mute is always allowed.
    if(!value&&run.gate){sink.current.error(gateNotice);return;}
    run.muted=value;run.audio.setMuted(value);
    if(run.ready){api?.voiceFrame({type:value?"jarvis.microphone.muted":"jarvis.microphone.active"});run.micSent=true;}
    sink.current.patch({muted:value});sink.current.status(value?"Microphone muted":"Listening");
  }
  /** Types into the running call over its own socket. It never starts a Chat turn and never touches the microphone. */
  async function sendText(clientMessageId:string,text:string,expectedMail?:import("../mail/mail-types").Selection):Promise<VoiceTextResult>{
    const run=active.current;
    const refused=(message:string):VoiceTextResult=>({status:"refused",message});
    if(!api||!run)return refused(refusals.idle);
    if(run.briefing)return refused(refusals.briefing);
    if(!run.ready)return refused(run.reconnected?refusals.reconnecting:refusals.connecting);
    if(!run.text)return refused(refusals.waiting);
    // What Jarvis said before this message: the reply being heard or still owed a playback end, and every reply with audio still queued or
    // playing. Dropped only once the server has taken the message and interrupts (never on a keystroke or a rejection).
    const earlier=new Set([...run.audio.tags(),...(run.id?[run.id]:[])]);
    // Read live for this one Send and kept nowhere: the open microphone's own track says the system or source paused it right now. A manual
    // mute, a missing or ended track and a missing signal all leave it out; main adds it to the frame only when this connection advertised it.
    const suspended=run.micSent&&!run.muted&&run.audio.captureSuspended()===true;
    const session=run.session;
    try{
      const signal={...(suspended?{microphoneSuspended:true as const}:{}),...(expectedMail?{expectedMail}:{})};
      const result=await (suspended||expectedMail?api.sendVoiceText(clientMessageId,text,signal):api.sendVoiceText(clientMessageId,text));
      // The call ended or the account changed while it waited: nothing here may claim the message arrived.
      if(active.current!==run)return session?{status:"unconfirmed",stale:true,sessionId:session}:{status:"unconfirmed",stale:true};
      if(result.status==="accepted"&&run.interrupt)run.retire(earlier);
      else if(result.status==="unconfirmed")run.unconfirmed={id:clientMessageId,ids:earlier};
      return session?{...result,sessionId:session}:result;
    }catch(e){
      return active.current===run?refused(e instanceof Error?e.message:refusals.connecting):{status:"refused",stale:true,message:refusals.changed};
    }
  }
  function levels() {
    const audio=active.current?.audio;
    return {input:audio?.inputLevel()??0,playback:audio?.playbackLevel()??0};
  }
  /** The conversation the running call has confirmed, if it named one. */
  const session=()=>active.current?.session;
  /** Stops ONE lookup the running call announced and nothing else: no audio is cut, no scroll or other work stops, no message is changed or sent again.
   *  A row ends only on a result that main correlated to this call's connection and this exact pair; a refusal, a lost, late or stale result leaves it running. */
  async function stopLookup(callId:string,responseId:string){
    const run=active.current;
    const row=lookups.find(entry=>entry.callId===callId&&entry.responseId===responseId);
    if(!api||!run||run.briefing||!run.workStop||!row||row.state!=="running")return;
    setLookups(shown=>lookupsAfterStop(shown,callId,responseId,"stopping"));
    try{
      const result=await api.stopVoiceWork(callId,responseId);
      // The call ended, restarted or the account changed while it waited: nothing here may claim that a lookup stopped.
      if(active.current!==run)return;
      setLookups(shown=>lookupsAfterStop(shown,callId,responseId,lookupStateAfter(result)));
      sink.current.error(stopNotice(result));
    }catch(e){
      if(active.current!==run)return;
      setLookups(shown=>lookupsAfterStop(shown,callId,responseId,"running"));
      sink.current.error(e instanceof Error&&e.message?e.message:workRefusals.connecting);
    }
  }
  return {start,stop,mute,levels,sharedTab,stopSharing,sendText,session,lookups,stopLookup};
}
