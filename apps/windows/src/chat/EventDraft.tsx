import {createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode} from "react";
import {eventFields} from "../../shared/event-time.mjs";
import {online,useOnline} from "../ui/connectivity";
import {useExitGuard} from "../ui/useExitGuard";
import type {CalendarEntry} from "./calendar-data";

export type Draft = CalendarEntry & {fresh:boolean; original?:CalendarEntry};
/** What a save sends: the times and title, the place only when it changed, a repeat rule only when one is set, and the
 *  work calendar choice for a new event or when it changed. */
export function eventPayload(draft:Draft) {
  const location=(draft.location??"").trim(), before=draft.fresh?"":draft.original?.location??"";
  // A change is written to the calendar the event is in, not always the main one.
  const calendar=!draft.fresh&&draft.calendarId&&draft.calendarId!=="primary"?{calendarId:draft.calendarId}:{};
  const work=typeof draft.workMirror==="boolean"&&(draft.fresh||draft.workMirror!==draft.original?.workMirror)?{workMirror:draft.workMirror}:{};
  return {...eventFields(draft),...calendar,...work,...(location!==before.trim()?{location}:{}),...(draft.recurrence?.length?{recurrence:draft.recurrence}:{})};
}
type Pending = {draft:Draft; review?:string};
type Local = {draft:Draft|null; initial:Draft|null; pending:Pending[]; queued?:boolean};

function session(owner:string|null) {
  let state={draft:null as Draft|null, initial:null as Draft|null, pending:[] as Pending[], syncingId:null as string|null, busy:false, error:"", revision:0};
  const api=window.jarvisWindow;
  let loaded=!api?.onConnectivity, last="", writing:Promise<unknown>=Promise.resolve();
  const listeners=new Set<()=>void>();
  function persist(){
    if(!loaded||!api?.onConnectivity||!owner)return Promise.resolve();
    const {draft,initial,pending}=state;
    const dirty=draft&&JSON.stringify(draft)!==JSON.stringify(initial);
    const value=dirty||pending.length?{draft:dirty?draft:null,initial:dirty?initial:null,pending}:null;
    const text=JSON.stringify(value);
    if(text!==last){
      last=text;
      writing=api.workspace("saveLocal",{owner,key:"calendar-edit",value}).catch(e=>{
        if(last===text){last="";update({error:"Could not save calendar changes on this PC."},false);}
        throw e;
      });
      void writing.catch(()=>{});
    }
    return writing;
  }
  function update(fields:Partial<typeof state>,save=true){
    state={...state,...fields};
    if(save)void persist();
    listeners.forEach(fn=>fn());
  }
  function restore(saved:Local|null){
    loaded=true;
    const pending=saved?.pending??(saved?.queued&&saved.draft?[{draft:saved.draft}]:[]);
    const recovered=saved?.queued?null:saved?.draft;
    const draft=state.draft??recovered??null;
    update({draft,initial:state.draft?state.initial:saved?.initial??null,pending});
  }
  return {
    update,restore,persist,snapshot:()=>state,
    subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn);};},
    begin(draft:Draft, changed=false){update({draft,initial:changed?null:draft,error:""});},
    setDraft(draft:Draft|null){update(draft?{draft}:{draft,initial:null});},
    setError(error:string){update({error},false);},
    setBusy(busy:boolean){update({busy},false);},
    async enqueue(draft:Draft){
      if(!loaded)throw Error("Calendar recovery is still loading. Try Save again.");
      const pending=[...state.pending.filter(item=>item.draft.id!==draft.id),{draft}];
      update({pending,draft:null,initial:null,revision:state.revision+1});
      try{await persist();}catch(e){update({draft,initial:null});throw e;}
    },
    accepted(){update({pending:state.pending.filter(item=>item.draft.id!==state.draft?.id),draft:null,initial:null,revision:state.revision+1});}
  };
}
const Context=createContext<ReturnType<typeof session>|null>(null);

export function EventDraft({owner,children}:{owner:string|null;children:ReactNode}) {
  const store=useMemo(()=>session(owner),[owner]);
  const connected=useOnline();
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!owner||!api?.onConnectivity)return;
    let active=true;
    void api.workspace<Local|null>("loadLocal",{owner,key:"calendar-edit"}).then(saved=>{
      if(active)store.restore(saved);
    }).catch(()=>{if(active)store.setError("Could not recover your calendar edits.");});
    return ()=>{active=false;};
  },[owner,store]);
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!connected||!owner||!api)return;
    let active=true,flushing=false,retryTimer=0,retryDelay=30000;
    async function flush(){
      if(!active||flushing||retryTimer||!online())return;
      const state=store.snapshot();
      const next=state.pending.find(item=>!item.review&&item.draft.id!==state.draft?.id);
      if(!next||state.busy)return;
      flushing=true;
      const {draft}=next;
      store.update({syncingId:draft.id},false);
      const change=(replacement?:Pending)=>{
        const state=store.snapshot();
        store.update({pending:state.pending.flatMap(item=>item.draft===draft?(replacement?[replacement]:[]):[item]),revision:state.revision+1});
      };
      try{
        // A restart after dispatch cannot establish whether the server accepted the write.
        change({draft,review:"Sync was interrupted. Check the event before retrying."});
        await store.persist();
        if(!active||!online()){change(next);return;}
        await api!.workspace(draft.fresh?"createEvent":"saveEvent",{...eventPayload(draft),id:draft.id,...(draft.fresh?{}:{etag:draft.etag})});
        retryDelay=30000;change();
      }catch(e){
        const message=e instanceof Error?e.message:"The event needs review.";
        if(message.includes("server could not confirm the change")){
          // Creates retain their event ID and updates retain their original If-Match.
          if(active){
            retryTimer=window.setTimeout(()=>{retryTimer=0;void flush();},retryDelay);
            retryDelay=Math.min(300000,retryDelay*2);
          }
          change({draft});
        }else change({draft,review:message});
      }
      finally{store.update({syncingId:null},false);flushing=false;if(active&&online())void flush();}
    }
    const off=store.subscribe(()=>void flush());void flush();
    return ()=>{active=false;clearTimeout(retryTimer);off();};
  },[connected,owner,store]);
  useExitGuard(()=>{
    const {busy,draft,initial}=store.snapshot();
    return busy?"A calendar change that is still being saved":!!draft&&JSON.stringify(draft)!==JSON.stringify(initial)&&"A calendar event you are editing";
  });
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

export function useEventDraft() {
  const store=useContext(Context);
  if(!store)throw Error("Missing calendar session");
  return {...useSyncExternalStore(store.subscribe,store.snapshot),...store};
}
