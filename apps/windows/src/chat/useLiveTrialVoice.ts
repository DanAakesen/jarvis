import { useEffect, useMemo, useRef, useState } from "react";
import { devicePreferences, subscribeDevicePreferences } from "../ui/device-preferences";
import { createLivePeer, createLiveVoice } from "../../shared/live-voice.mjs";
import { currentFeed, watchFeeds } from "./live-video";
import type { useDesktopVoice } from "./useDesktopVoice";

type Realtime=ReturnType<typeof useDesktopVoice>;
type Callbacks=Parameters<typeof useDesktopVoice>[1]&{
  /** Main's exact lookup located the answer of a press the host called ambiguous: the ids to find in the original History (the Realtime hook has no such path). */
  answered?:(found:{messageId:string;answerMessageId:string;sessionId:string})=>void;
};
/** The optional Live stops. They exist only in the opt-in trial and answer for the Live call alone: with no Live call they do nothing, and a Realtime call never shows them. `stopAll` and `stopOne` ask the host to stop work; there is no speaker control, because the microphone is the only mute and Jarvis's voice plays on. `stopVideo` ends the call's continuous video: the capture stops here first, then the host is told, and the call goes on. */
export type LiveControls={stopAll:()=>Promise<unknown>;stopOne:(key:string)=>Promise<unknown>;stopVideo:()=>Promise<unknown>};

const after=(ms:number,run:()=>void)=>{const timer=window.setTimeout(run,ms);return ()=>window.clearTimeout(timer);};

/**
 * The shared Voice controls with the optional Live trial beside Realtime. `window.jarvisLive` exists only in the private preview package (built with --live-preview) or an
 * unpackaged run that opts in (electron/live-trial-preload.cjs); without it this returns the Realtime controls unchanged and `liveEntry` is false. With it, ordinary Voice
 * (`start`) is always Realtime. A Live call starts only from the explicit `startLive`, once per press: an unavailable Live is reported and nothing else starts. A running
 * call is controlled by whichever path owns it. The grant, the epoch and the token never reach this page.
 *
 * A tab Dan shared is shown as "Sharing" only while a Live call holds it (the host took it: shared/live-voice.mjs `shared`), through the same `sharedTab` and `stopSharing` the Realtime
 * controls use. "Stop sharing" ends the share in the browser panel at once (the panel then refuses the old grant), and the row clears when the panel says the share or the tab is gone.
 */
export type LiveTrial=Realtime&{controls:LiveControls|null;liveEntry:boolean;startLive:()=>Promise<void>};
export function useLiveTrialVoice(owner:string|null,callbacks:Callbacks,realtime:Realtime):LiveTrial{
  const live=window.jarvisLive,api=window.jarvisWindow;
  const sink=useRef(callbacks);sink.current=callbacks;
  const shipped=useRef(realtime);shipped.current=realtime;
  const [sharedTab,setSharedTab]=useState<{id:string;title:string}|null>(null);
  // Tabs whose share ended since the press began, so a share that ended during the setup is never shown afterwards.
  const ended=useRef(new Set<string>());
  useEffect(()=>api?.onPanelBrowser?.(e=>{
    if(e.closed||e.shared===false)ended.current.add(e.id);
    setSharedTab(tab=>{
      if(!tab||tab.id!==e.id)return tab;
      if(e.closed||e.shared===false)return null;
      return e.title&&e.title!==tab.title?{...tab,title:e.title}:tab;
    });
  }),[api]);
  function stopSharing(){
    if(!sharedTab||!api)return;
    void api.panelBrowser(sharedTab.id,"share",false).catch(()=>sink.current.error("Could not stop sharing. End the call to disconnect."));
  }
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
      createPeer:(stream,picture)=>createLivePeer({RTCPeerConnection:window.RTCPeerConnection,stream,onRemote:playRemote,after,video:picture}),
      // The feed Dan selected before the press, if any; only the offer can start video (shared/live-voice.mjs).
      video:{current:currentFeed},
      after,
      callbacks:{
        patch:values=>sink.current.patch(values),status:text=>sink.current.status(text),error:text=>sink.current.error(text),ended:()=>sink.current.ended(),
        late:receipt=>sink.current.late?.(receipt),unavailable:notice=>sink.current.unavailable?.(notice),answered:found=>sink.current.answered?.(found),
        began:()=>{ended.current.clear();sink.current.began?.();},
        shared:tab=>setSharedTab(tab&&!ended.current.has(tab.id)?tab:null)
      }
    });
    return {control,speaker,unwatch:subscribeDevicePreferences(volume)};
  },[live,api,owner]);
  useEffect(()=>{
    if(!controller||!live)return;
    const off=live.onEvent(controller.control.receive),offMedia=api?.onMediaStop(()=>controller.control.stop());
    // The page's own share ending (Dan, the picker or the OS) is the video ending; a feed Dan picks later resumes a video he stopped.
    const offFeeds=watchFeeds(event=>{
      if(event.type==="gone")controller.control.videoEnded(event.feed);
      else void controller.control.resumeVideo(event.feed);
    });
    return ()=>{
      off();offMedia?.();offFeeds();controller.unwatch();
      controller.control.dispose();
      controller.speaker.pause();controller.speaker.srcObject=null;
    };
  },[controller]);
  const controls=useMemo<LiveControls|null>(()=>controller?{
    stopAll:()=>controller.control.stopAll(),stopOne:key=>controller.control.stopOne(key),stopVideo:()=>controller.control.stopVideo()
  }:null,[controller]);
  if(!controller)return {...realtime,controls:null,liveEntry:false,startLive:async()=>{}};
  const {control}=controller;
  return {
    ...realtime,
    controls,
    liveEntry:true,
    // A Live call's tab is Live's; otherwise the Realtime hook's own.
    sharedTab:sharedTab??realtime.sharedTab,
    stopSharing:()=>{if(sharedTab)stopSharing();else shipped.current.stopSharing();},
    async startLive(){
      if(control.active())return;
      await control.start();
    },
    stop(){if(control.active())control.stop();else shipped.current.stop();},
    mute(value){if(control.active())control.mute(value);else shipped.current.mute(value);},
    sendText(id,text){return control.active()?control.sendText(id,text):shipped.current.sendText(id,text);}
  };
}
