import {useSyncExternalStore} from "react";

let reachable=true;
const listeners=new Set<()=>void>();
function notify(){listeners.forEach(fn=>fn());}
window.addEventListener("offline",notify);
window.addEventListener("online",()=>{reachable=true;notify();});
window.jarvisWindow?.onConnectivity?.(value=>{reachable=value;notify();});
export const online=()=>navigator.onLine&&reachable;
const subscribe=(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};};
export function useOnline(){return useSyncExternalStore(subscribe,online);}
