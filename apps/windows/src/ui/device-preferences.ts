import { useSyncExternalStore } from "react";

type Preferences={
  solid:boolean; reduceMotion:boolean; microphone:string; speaker:string;
  camera:string; language:string; notifications:boolean;
};
const key="jarvis.windows.devices.v1";
const defaults:Preferences={solid:false,reduceMotion:false,microphone:"",speaker:"",camera:"",language:"",notifications:false};
function load(){
  try{
    const saved=JSON.parse(localStorage.getItem(key)??"{}");
    return Object.fromEntries(Object.entries(defaults).map(([key,value])=>[key,typeof saved[key]===typeof value?saved[key]:value])) as Preferences;
  }catch{return defaults;}
}
let value=load();
const listeners=new Set<()=>void>();
const subscribe=(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};};
export const devicePreferences=()=>value;
export function setDevicePreferences(changes:Partial<Preferences>){
  const next={...value,...changes};
  localStorage.setItem(key,JSON.stringify(next));
  value=next;
  listeners.forEach(fn=>fn());
}
export const useDevicePreferences=()=>useSyncExternalStore(subscribe,devicePreferences);
