import {useEffect,useRef,useState} from "react";
import type {Note,Task} from "./useLibrary";

type Edit<T>={anchor:T|null;draft:T};
type Collection<T>={
  edits:Map<string,Edit<T>>;
  selected:()=>string|undefined;
  open:(id:string)=>void;
};
export type Drafts={format:1;notes:Edit<Note>[];tasks:Edit<Task>[]};

function restore<T extends {id:string;title:string}>(collection:Collection<T>,rows:Edit<T>[]) {
  for(const row of rows){
    const id=row.draft.id;
    // Never overwrite typing that started before the local storage read finished.
    if(collection.edits.has(id)){
      const copy=crypto.randomUUID();
      collection.edits.set(copy,{anchor:null,draft:{...row.draft,id:copy,title:row.draft.title+" (recovered)"}});
    }else{
      collection.edits.set(id,row);
      if(collection.selected()===id)collection.open(id);
    }
  }
}

export function useRecovery(account:string|null,notes:Collection<Note>,tasks:Collection<Task>){
  const api=window.jarvisWindow;
  const [error,setError]=useState("");
  const [lease,setLease]=useState("");
  const previous=useRef<Drafts|null>(null);
  // The copy that is known to be on disk. Unsaved edits that match it come back at the next start, so closing does not lose them.
  const stored=useRef<Drafts|null>(null);
  const timer=useRef<number|undefined>(undefined);
  const epoch=useRef(0);
  useEffect(()=>{
    setLease("");setError("");previous.current=null;
    if(!account||!api?.loadLibraryDrafts)return;
    const run=++epoch.current;
    void api.loadLibraryDrafts().then(result=>{
      if(run!==epoch.current)return;
      restore(notes,result.data.notes);restore(tasks,result.data.tasks);
      previous.current=stored.current=result.data;
      setLease(result.lease);
    }).catch(()=>{
      if(run===epoch.current)setError("Local draft recovery is unavailable. Save before closing Jarvis.");
    });
    return ()=>{epoch.current++;window.clearTimeout(timer.current);previous.current=null;};
  },[account,api]);

  useEffect(()=>{
    const old=previous.current;
    if(!lease||!old||!account||!api)return;
    if(old.notes.length===notes.edits.size&&old.tasks.length===tasks.edits.size&&
      old.notes.every(e=>notes.edits.get(e.draft.id)===e)&&old.tasks.every(e=>tasks.edits.get(e.draft.id)===e))return;
    const data:Drafts={format:1,notes:[...notes.edits.values()],tasks:[...tasks.edits.values()]};
    previous.current=data;
    window.clearTimeout(timer.current);
    const run=epoch.current;
    const persist=()=>{
      void api.storeLibraryDrafts(lease,data).then(()=>{
        if(run===epoch.current){stored.current=data;setError("");}
      }).catch(()=>{
        if(run===epoch.current)setError("Could not update local recovery copies. Check your drafts before closing.");
      });
    };
    if(old.notes.some(e=>!notes.edits.has(e.draft.id))||old.tasks.some(e=>!tasks.edits.has(e.draft.id)))persist();
    else timer.current=window.setTimeout(persist,300);
  });
  async function persistNow(){
    if(!api||!lease)throw Error("Recovery is still loading. Try again shortly.");
    window.clearTimeout(timer.current);
    const data:Drafts={format:1,notes:[...notes.edits.values()],tasks:[...tasks.edits.values()]};
    previous.current=data;
    await api.storeLibraryDrafts(lease,data);
    stored.current=data;
  }
  const kept=()=>{
    const data=stored.current;
    return !!data&&data===previous.current&&data.notes.length===notes.edits.size&&data.tasks.length===tasks.edits.size&&
      data.notes.every(e=>notes.edits.get(e.draft.id)===e)&&data.tasks.every(e=>tasks.edits.get(e.draft.id)===e);
  };
  return {error,persistNow,kept,ready:!!lease};
}
