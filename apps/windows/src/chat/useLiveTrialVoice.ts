import { useEffect, useMemo, useRef, useState } from "react";
import { devicePreferences, subscribeDevicePreferences } from "../ui/device-preferences";
import { createLivePeer, createLiveVoice, liveMessages } from "../../shared/live-voice.mjs";
import { callBegan, callOver, currentFeed, stopAllCaptures, watchFeeds } from "./live-video";
import { notify } from "../design/Feedback";
import { createVoicePress, voiceModelMessages, voiceModels } from "./voice-model";
import { voiceSavesSettled } from "../ui/voice-autosave";
import type { useDesktopVoice } from "./useDesktopVoice";

type Realtime=ReturnType<typeof useDesktopVoice>;
type Callbacks=Parameters<typeof useDesktopVoice>[1]&{
  /** Main's exact lookup located the answer of a press the host called ambiguous: the ids to find in the original History (the Realtime hook has no such path). */
  answered?:(found:{messageId:string;answerMessageId:string;sessionId:string})=>void;
};
/** The Live stops. They answer for the Live call alone: with no Live call they do nothing, and a Realtime call never shows them. `stopAll` and `stopOne` ask the host to stop work; there is no speaker control, because the microphone is the only mute and Jarvis's voice plays on. `stopVideo` ends the call's continuous video: the capture stops here first, then the host is told, and the call goes on. */
export type LiveControls={stopAll:()=>Promise<unknown>;stopOne:(key:string)=>Promise<unknown>;stopVideo:()=>Promise<unknown>};

const after=(ms:number,run:()=>void)=>{const timer=window.setTimeout(run,ms);return ()=>window.clearTimeout(timer);};

/**
 * The shared Voice controls, with Live 1.2 as a choice beside Realtime 2.1. The one Voice button (`start`, also the wake word) reads the Voice model chosen
 * in Settings → Voice on this PC or iPhone (the server's profile, read fresh on every press, `voice-model.ts`) and starts exactly that one: Realtime 2.1 by default, Live only when chosen, once. It never
 * changes provider on its own: a choice that cannot be read or that the server does not offer (an older or rolled-back one), a build with no Live and a Live
 * the server says is unavailable all stop with a plain message and start nothing. A press from Home's "Talk about this" carries that Home message to whichever model starts: Realtime 2.1 sends it with its first audio, and Live 1.2 sends its id and revision with its one offer, and the Live host
 * says in words when the message has changed or cannot be read (shared/live-voice.mjs), never replacing the call with another. Changing the setting never starts or ends a call;
 * it applies from the next press. `window.jarvisLive` is the Live host that every package ships (electron/live-trial-preload.cjs); without it (a plain page) the Realtime controls are unchanged
 * and a device that chose Live refuses the press. A running call is controlled by whichever path owns it. The grant, the epoch and the token never reach this page.
 *
 * A tab Dan shared is shown as "Sharing" only while a Live call holds it (the host took it: shared/live-voice.mjs `shared`), through the same `sharedTab` and `stopSharing` the Realtime
 * controls use. "Stop sharing" ends the share in the browser panel at once (the panel then refuses the old grant), and the row clears when the panel says the share or the tab is gone.
 */
/** One frame of what is shared, read from the page's preview. */
export type Look=()=>{source:"camera"|"screen";frame:string}|undefined;
export type LiveTrial=Omit<Realtime,"sendText">&{sendText:(id:string,text:string,look?:Look,mail?:import("../mail/mail-types").Selection)=>ReturnType<Realtime["sendText"]>;controls:LiveControls|null;starting:boolean};
export function useLiveTrialVoice(owner:string|null,callbacks:Callbacks,realtime:Realtime):LiveTrial{
  const live=window.jarvisLive,api=window.jarvisWindow;
  const sink=useRef(callbacks);sink.current=callbacks;
  const shipped=useRef(realtime);shipped.current=realtime;
  // `standard` marks a Live call begun by the usual Voice press so its unavailable notice points to Settings instead of to a Voice button that is already the one pressed.
  const standard=useRef(false);
  const controllerRef=useRef<{control:{active:()=>boolean;start:(briefing?:{id:string;revision:string})=>Promise<unknown>}}|null>(null);
  const [starting,setStarting]=useState(false);
  const press=useMemo(()=>createVoicePress({
    // An earlier failure's message would read as this press's answer, so a new press clears it at once.
    choosing:active=>{setStarting(active);if(active)sink.current.error("");},
    // A change still on its way from Settings is written first, so this call reads it.
    choice:()=>voiceSavesSettled().then(()=>voiceModels.resolve()),
    liveHost:()=>!!controllerRef.current,
    liveActive:()=>!!controllerRef.current?.control.active(),
    realtime:briefing=>shipped.current.start(briefing),
    live:async briefing=>{
      const host=controllerRef.current;
      if(!host)return;
      standard.current=true;
      try{await host.control.start(briefing);}finally{standard.current=false;}
    },
    refuse:message=>sink.current.error(message)
  }),[]);
  useEffect(()=>{
    voiceModels.bind(owner,api&&owner?()=>api.workspace<unknown>("voiceSettings",{fresh:true,version:3,press:true}):null);
    press.cancel();
    return ()=>voiceModels.bind(null,null);
  },[owner,api,press]);
  // Lock, suspend and tray close void a press still reading the Voice model, so it never reaches the microphone afterwards.
  useEffect(()=>api?.onMediaStop(press.cancel),[api,press]);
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
      video:{current:currentFeed,began:callBegan,over:callOver},
      after,
      callbacks:{
        patch:values=>sink.current.patch(values),status:text=>sink.current.status(text),
        error:text=>sink.current.error(standard.current&&text===liveMessages.unavailable?voiceModelMessages.unavailable:text),ended:()=>sink.current.ended(),
        // Another device took the one Live call this account may hold: said once as a plain notice, not as an error.
        replaced:text=>notify(text),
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
    // The page's own share ending (Dan, the picker or the OS) is the video ending; a feed Dan picks later resumes a video he stopped, or, on a call whose host reserved video, starts the one he chooses.
    const offFeeds=watchFeeds(event=>{
      if(event.type==="gone")controller.control.videoEnded(event.feed);
      else void controller.control.startVideo(event.feed);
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
  controllerRef.current=controller;
  /** The usual Voice press: the chosen Voice model, started once (see the hook's comment). */
  async function start(homeBriefingRef?:{id:string;revision:string}){
    // Without the app bridge or an owner the shipped start does nothing; that stays exactly so.
    if(!api||!owner)return shipped.current.start(homeBriefingRef);
    return press.start(homeBriefingRef);
  }
  function stop(){
    // End also ends a press that is still asking which model to use: it never starts afterwards.
    press.cancel();
    if(controller?.control.active())controller.control.stop();else shipped.current.stop();
    // After the call is down, so releasing a capture tells the host nothing more.
    stopAllCaptures();
  }
  if(!controller)return {...realtime,start,stop,controls:null,starting,sendText:(id,text,_look,mail)=>realtime.sendText(id,text,mail)};
  const {control}=controller;
  return {
    ...realtime,
    start,
    stop,
    controls,
    starting,
    // A Live call's tab is Live's; otherwise the Realtime hook's own.
    sharedTab:sharedTab??realtime.sharedTab,
    stopSharing:()=>{if(sharedTab)stopSharing();else shipped.current.stopSharing();},
    mute(value){if(control.active())control.mute(value);else shipped.current.mute(value);},
    // Only a Live call takes a view with the message; Realtime asks for its own frames.
    sendText(id,text,look,mail){return control.active()?control.sendText(id,text,look,mail):shipped.current.sendText(id,text,mail);}
  };
}
