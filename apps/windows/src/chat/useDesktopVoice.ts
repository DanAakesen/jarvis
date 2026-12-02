import { useEffect, useRef, useState } from "react";
import { browserAudio, type VoiceAudio } from "./voice-audio";

type Callbacks={patch:(values:Record<string,unknown>)=>void;status:(s:string)=>void;error:(s:string)=>void;ended:()=>void};
type Run={audio:VoiceAudio;off:()=>void;muted:boolean;ready:boolean;id:string;response:string;input:string;inputId?:string;speaker?:"user"|"assistant";finished:boolean;played:boolean;acked:boolean;opened:boolean};
export function useDesktopVoice(owner:string|null,callbacks:Callbacks) {
  const sink=useRef(callbacks);sink.current=callbacks;
  const active=useRef<Run|null>(null);
  const api=window.jarvisWindow;
  const [sharedTab,setSharedTab]=useState<{id:string;title:string}|null>(null);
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
    setSharedTab(null);active.current=null;run.off();run.audio.dispose();
  }
  function stop(){
    const run=active.current;
    if(!run)return;
    release(run);
    sink.current.patch({voice:false,input:"typing",muted:false,phase:"idle",transcript:""});
    sink.current.status("");
    if(run.opened)void api?.stopVoice().catch(()=>sink.current.error("Could not confirm the end of voice."));
    sink.current.ended();
  }
  useEffect(()=>()=>{const run=active.current;if(run){release(run);if(run.opened)void api?.stopVoice().catch(()=>{});}},[owner,api]);
  useEffect(()=>api?.onMediaStop(stop),[api]);
  async function start(){
    if(!api||!owner||active.current)return;
    const run:Run={audio:browserAudio(),off:()=>{},muted:false,ready:false,id:"",response:"",input:"",finished:false,played:false,acked:false,opened:false};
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
      api!.voiceFrame({type:"jarvis.voice.playback.completed",responseId:run.id,audible:run.played});
      patch({phase:"idle"});status(run.muted?"Microphone muted":"Listening");
    }
    sink.current.error("");patch({voice:true,input:"voice",phase:"idle",muted:false,transcript:"",speaker:"user"});status("Opening microphone…");
    run.audio.setPlaybackStartedHandler(()=>{run.played=true;patch({phase:"speaking"});status("Speaking");});
    run.audio.setPlaybackEndedHandler(playbackDone);
    run.audio.setInputEndedHandler(()=>fail("The microphone disconnected. Reconnect it and start voice again."));
    run.off=api.onVoiceEvent(e=>{
      if(active.current!==run)return;
      switch(e.type){
        case "jarvis.session.ready":
          run.ready=true;status(run.muted?"Microphone muted":"Listening");
          void run.audio.open(audio=>{if(active.current===run&&run.ready&&!run.muted)api.voiceFrame({type:"jarvis.voice.input_audio.append",audio});}).then(()=>{
            if(active.current===run&&run.ready)api.voiceFrame({type:run.muted?"jarvis.microphone.muted":"jarvis.microphone.active"});
          }).catch(()=>fail("Could not open the microphone."));
          break;
        case "jarvis.voice.input_transcript.delta":
          if(typeof e.delta==="string"){
            if(typeof e.itemId==="string"&&e.itemId!==run.inputId){
              run.inputId=e.itemId;run.input="";
            }
            run.input+=e.delta;run.speaker="user";
            patch({transcript:run.input,speaker:"user"});
          }break;
        case "jarvis.voice.input_transcript.completed":
          if(run.inputId&&e.itemId&&run.inputId!==e.itemId)break;
          if(typeof e.transcript==="string"&&run.speaker!=="assistant")patch({transcript:e.transcript,speaker:"user"});
          run.input="";run.inputId=undefined;break;
        case "jarvis.voice.activity":
          if(e.state==="thinking"){patch({phase:"thinking"});status("Thinking");}
          else if(e.state==="listening"&&!run.audio.hasPlayback()){patch({phase:"idle"});status(run.muted?"Microphone muted":"Listening");}break;
        case "jarvis.voice.response.started":
          run.id=String(e.responseId??"");run.response="";run.finished=false;run.played=false;run.acked=false;break;
        case "jarvis.voice.output_transcript.delta":
          if(run.id&&!run.finished&&typeof e.delta==="string"&&(!e.responseId||e.responseId===run.id)){run.response+=e.delta;run.speaker="assistant";patch({transcript:run.response,speaker:"assistant"});}break;
        case "jarvis.voice.audio.delta":
          if(run.id && !run.finished && e.responseId===run.id && typeof e.delta==="string")run.audio.play(e.delta);break;
        case "jarvis.voice.response.cancelled":
          if(e.responseId===run.id){run.audio.stopPlayback();run.played=false;run.finished=true;playbackDone();}break;
        case "jarvis.voice.response.completed":
          if(e.responseId===run.id){run.finished=true;playbackDone();}break;
        case "reconnecting":
          run.ready=false;run.id="";run.finished=true;patch({phase:"idle"});run.input="";run.inputId=undefined;run.speaker=undefined;run.audio.detachInput();run.audio.stopPlayback();status("Reconnecting…");break;
        case "failed":fail(String(e.message??"Voice connection failed."));break;
        case "ended":run.opened=false;stop();break;
      }
    });
    try{
      const [tab]=await Promise.all([api.prepareMicrophone(),run.audio.prepare()]);
      if(active.current!==run)return;
      setSharedTab(tab??null);
      await run.audio.requestMicrophone();
      if(active.current!==run)return;
      status("Connecting to Jarvis…");run.opened=true;
      await api.startVoice();
    }catch(e){if(active.current===run)fail(e instanceof Error?e.message:"Could not start voice.");}
  }
  function mute(value:boolean){
    const run=active.current;if(!run)return;
    run.muted=value;run.audio.setMuted(value);
    if(run.ready)api?.voiceFrame({type:value?"jarvis.microphone.muted":"jarvis.microphone.active"});
    sink.current.patch({muted:value});sink.current.status(value?"Microphone muted":"Listening");
  }
  function levels() {
    const audio=active.current?.audio;
    return {input:audio?.inputLevel()??0,playback:audio?.playbackLevel()??0};
  }
  return {start,stop,mute,levels,sharedTab,stopSharing};
}
