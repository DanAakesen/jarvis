import { useEffect, useMemo, useRef } from "react";
import { devicePreferences, subscribeDevicePreferences } from "../ui/device-preferences";
import { createLivePeer, createLiveVoice } from "../../shared/live-voice.mjs";
import type { useDesktopVoice } from "./useDesktopVoice";

type Realtime=ReturnType<typeof useDesktopVoice>;
type Callbacks=Parameters<typeof useDesktopVoice>[1]&{
  /** Main's exact lookup located the answer of a press the host called ambiguous: the ids to find in the original History (the Realtime hook has no such path). */
  answered?:(found:{messageId:string;answerMessageId:string;sessionId:string})=>void;
};
/** The optional Live stops. They exist only in the opt-in trial and answer for the Live call alone: with no Live call they do nothing, and a Realtime call never shows them. `stopAll` and `stopOne` ask the host to stop work; there is no speaker control, because the microphone is the only mute and Jarvis's voice plays on. */
export type LiveControls={stopAll:()=>Promise<unknown>;stopOne:(key:string)=>Promise<unknown>};

const after=(ms:number,run:()=>void)=>{const timer=window.setTimeout(run,ms);return ()=>window.clearTimeout(timer);};

/**
 * The shared Voice controls with the optional Live trial beside Realtime. `window.jarvisLive` exists only in the private preview package (built with --live-preview) or an
 * unpackaged run that opts in (electron/live-trial-preload.cjs); without it this returns the Realtime controls unchanged and `liveEntry` is false. With it, ordinary Voice
 * (`start`) is always Realtime. A Live call starts only from the explicit `startLive`, once per press: an unavailable Live is reported and nothing else starts. A running
 * call is controlled by whichever path owns it. The grant, the epoch and the token never reach this page.
 */
export type LiveTrial=Realtime&{controls:LiveControls|null;liveEntry:boolean;startLive:()=>Promise<void>};
export function useLiveTrialVoice(owner:string|null,callbacks:Callbacks,realtime:Realtime):LiveTrial{
  const live=window.jarvisLive,api=window.jarvisWindow;
  const sink=useRef(callbacks);sink.current=callbacks;
  const shipped=useRef(realtime);shipped.current=realtime;
  const controller=useMemo(()=>{
    if(!live||!api||!owner)return null;
    const speaker=new Audio();
    const volume=()=>{speaker.volume=Math.max(0,Math.min(1,devicePreferences().voiceVolume/100));};
    // The one element that plays the call's remote track. Nothing mutes or pauses it while the call runs: the microphone is the only mute.
    const playRemote=(track:MediaStreamTrack,streams:readonly MediaStream[])=>{
      speaker.srcObject=streams[0]??new MediaStream([track]);
      volume();
      const chosen=devicePreferences().speaker,output=speaker as HTMLAudioElement&{setSinkId?:(id:string)=>Promise<void>};
      if(chosen)output.setSinkId?.(chosen).catch(()=>sink.current.error("Could not use the chosen speaker. Choose Windows default."));
      void speaker.play().catch(()=>sink.current.error("Could not play Jarvis's voice."));
    };
    const control=createLiveVoice({
      live,
      prepareMicrophone:()=>api.prepareMicrophone(),
      openMicrophone:()=>{
        const input=devicePreferences().microphone;
        if(!navigator.mediaDevices?.getUserMedia)throw new DOMException("Microphone capture is unavailable in this browser.","NotSupportedError");
        return navigator.mediaDevices.getUserMedia({audio:input?{deviceId:{exact:input}}:true});
      },
      createPeer:stream=>createLivePeer({RTCPeerConnection:window.RTCPeerConnection,stream,onRemote:playRemote,after}),
      after,
      callbacks:{
        patch:values=>sink.current.patch(values),status:text=>sink.current.status(text),error:text=>sink.current.error(text),ended:()=>sink.current.ended(),
        late:receipt=>sink.current.late?.(receipt),unavailable:notice=>sink.current.unavailable?.(notice),began:()=>sink.current.began?.(),answered:found=>sink.current.answered?.(found)
      }
    });
    return {control,speaker,unwatch:subscribeDevicePreferences(volume)};
  },[live,api,owner]);
  useEffect(()=>{
    if(!controller||!live)return;
    const off=live.onEvent(controller.control.receive),offMedia=api?.onMediaStop(()=>controller.control.stop());
    return ()=>{
      off();offMedia?.();controller.unwatch();
      controller.control.dispose();
      controller.speaker.pause();controller.speaker.srcObject=null;
    };
  },[controller]);
  const controls=useMemo<LiveControls|null>(()=>controller?{
    stopAll:()=>controller.control.stopAll(),stopOne:key=>controller.control.stopOne(key)
  }:null,[controller]);
  if(!controller)return {...realtime,controls:null,liveEntry:false,startLive:async()=>{}};
  const {control}=controller;
  return {
    ...realtime,
    controls,
    liveEntry:true,
    async startLive(){
      if(control.active())return;
      await control.start();
    },
    stop(){if(control.active())control.stop();else shipped.current.stop();},
    mute(value){if(control.active())control.mute(value);else shipped.current.mute(value);},
    sendText(id,text){return control.active()?control.sendText(id,text):shipped.current.sendText(id,text);}
  };
}
