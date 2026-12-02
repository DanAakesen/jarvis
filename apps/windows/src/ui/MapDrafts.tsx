import {createContext,useContext,useMemo,useSyncExternalStore,type ReactNode} from "react";
import {settingsDraft} from "./settingsDraft";
type Fields={mode:string;query:string;origin:string};
const make=()=>settingsDraft(new Map<string,Fields>());
const Context=createContext<ReturnType<typeof make>|null>(null);
export function MapDrafts({owner,children}:{owner:string|null;children:ReactNode}){
  const cache=useMemo(make,[owner]);
  return <Context.Provider value={cache}>{children}</Context.Provider>;
}
export function useMapDraft(key:string,initial:Fields){
  const local=useMemo(make,[]);
  const cache=useContext(Context)??local;
  const fields=useSyncExternalStore(cache.subscribe,()=>cache.get().get(key))??initial;
  const edit=(patch:Partial<Fields>)=>cache.set(current=>{
    const next=new Map(current);
    next.delete(key);
    next.set(key,{...fields,...patch});
    if(next.size>32)next.delete(next.keys().next().value!);
    return next;
  });
  return {fields,edit};
}
