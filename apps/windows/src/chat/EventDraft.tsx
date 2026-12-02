import {createContext, useContext, useMemo, useSyncExternalStore, type ReactNode} from "react";
import type {CalendarEntry} from "./calendar-data";
import {useExitGuard} from "../ui/useExitGuard";

type Draft = CalendarEntry & {fresh:boolean; original?:CalendarEntry};
function session() {
  let state={draft:null as Draft|null, initial:null as Draft|null, busy:false, error:"", revision:0};
  const listeners=new Set<()=>void>();
  function update(fields:Partial<typeof state>) {
    state={...state,...fields};
    listeners.forEach(fn=>fn());
  }
  return {
    snapshot:()=>state,
    subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn);};},
    begin(draft:Draft, changed=false){update({draft,initial:changed?null:draft,error:""});},
    setDraft(draft:Draft|null){update(draft?{draft}:{draft,initial:null});},
    setError(error:string){update({error});},
    setBusy(busy:boolean){update({busy});},
    accepted(){update({draft:null,initial:null,revision:state.revision+1});}
  };
}
const Context=createContext<ReturnType<typeof session>|null>(null);

export function EventDraft({owner,children}:{owner:string|null;children:ReactNode}) {
  // A late reply can only update its originating session.
  const store=useMemo(session,[owner]);
  useExitGuard(()=>{
    const {busy,draft,initial}=store.snapshot();
    return busy||!!draft&&JSON.stringify(draft)!==JSON.stringify(initial);
  });
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

export function useEventDraft() {
  const store=useContext(Context);
  if (!store) throw Error("Missing calendar session");
  return {...useSyncExternalStore(store.subscribe,store.snapshot),...store};
}
