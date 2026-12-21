import { useSyncExternalStore } from "react";

type Preferences={
  solid:boolean; reduceMotion:boolean; microphone:string; speaker:string;
  camera:string; language:string; notifications:boolean; approvalButtons:boolean;
  voiceVolume:number;
};
const key="jarvis.windows.devices.v1";
const captionsKey="jarvis.windows.voice.captions";
const defaults:Preferences={solid:false,reduceMotion:false,microphone:"",speaker:"",camera:"",language:"",notifications:false,approvalButtons:false,voiceVolume:100};
function clampVolume(raw:unknown){
  if(typeof raw!=="number"||!Number.isFinite(raw))return defaults.voiceVolume;
  return Math.max(0,Math.min(100,Math.round(raw)));
}
function load():Preferences{
  if(typeof localStorage==="undefined")return defaults;
  try{
    const saved=JSON.parse(localStorage.getItem(key)??"{}");
    return {
      solid:typeof saved.solid==="boolean"?saved.solid:defaults.solid,
      reduceMotion:typeof saved.reduceMotion==="boolean"?saved.reduceMotion:defaults.reduceMotion,
      microphone:typeof saved.microphone==="string"?saved.microphone:defaults.microphone,
      speaker:typeof saved.speaker==="string"?saved.speaker:defaults.speaker,
      camera:typeof saved.camera==="string"?saved.camera:defaults.camera,
      language:typeof saved.language==="string"?saved.language:defaults.language,
      notifications:typeof saved.notifications==="boolean"?saved.notifications:defaults.notifications,
      approvalButtons:typeof saved.approvalButtons==="boolean"?saved.approvalButtons:defaults.approvalButtons,
      voiceVolume:clampVolume(saved.voiceVolume),
    };
  }catch{return defaults;}
}
function loadCaptions():boolean{
  if(typeof localStorage==="undefined")return true;
  try{return localStorage.getItem(captionsKey)!=="off";}catch{return true;}
}
let value=load();
let captionsValue=loadCaptions();
const listeners=new Set<()=>void>();
const captionListeners=new Set<()=>void>();
const subscribe=(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};};
const subscribeCaptions=(fn:()=>void)=>{captionListeners.add(fn);return ()=>{captionListeners.delete(fn);};};
if(typeof window!=="undefined"&&typeof window.addEventListener==="function"){
  window.addEventListener("storage",event=>{
    if(event.key===null||event.key===key){value=load();listeners.forEach(fn=>fn());}
    if(event.key===null||event.key===captionsKey){captionsValue=loadCaptions();captionListeners.forEach(fn=>fn());}
  });
}
export const devicePreferences=()=>value;
export const subscribeDevicePreferences=subscribe;
export function setDevicePreferences(changes:Partial<Preferences>){
  const next:Preferences={...value,...changes};
  if("voiceVolume" in changes)next.voiceVolume=clampVolume(changes.voiceVolume);
  if(typeof localStorage!=="undefined")localStorage.setItem(key,JSON.stringify(next));
  value=next;
  listeners.forEach(fn=>fn());
}
export const useDevicePreferences=()=>useSyncExternalStore(subscribe,devicePreferences);
export const voiceCaptions=()=>captionsValue;
export function setVoiceCaptions(enabled:boolean){
  captionsValue=enabled;
  if(typeof localStorage!=="undefined"){
    try{localStorage.setItem(captionsKey,enabled?"on":"off");}catch{/* Keep the choice for this session when storage is blocked. */}
  }
  captionListeners.forEach(fn=>fn());
}
export const useVoiceCaptions=()=>useSyncExternalStore(subscribeCaptions,voiceCaptions);
