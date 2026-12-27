import { createContext, useContext, useEffect, useState } from "react";
import {PageReads,endsWithCall} from "./page-reads";
import {onCallEnd} from "./call-end";
export const FloorVisit=createContext<number|undefined>(undefined);
export const PageReadContext=createContext(new PageReads(null));

type State<T> = { key: string; data?: T; loading: boolean; error?: string };

// A refresh may retain the last snapshot for this owner and query only.
// `maxAge` (ms): a snapshot of this owner and query younger than that is used as it is, without asking the server again; only a refresh does.
export function useWorkspaceRead<T>(
  account: string | null, operation: string, parameters: Record<string, string|number|boolean>, preview: () => T,
  validate: (value: T) => boolean, enabled = true, maxAge?: number
) {
  const serialized = JSON.stringify(parameters);
  const key = JSON.stringify([account, operation, serialized]);
  const [version, setVersion] = useState(0);
  const reads=useContext(PageReadContext);
  const visit=useContext(FloorVisit);
  const slot=enabled&&window.jarvisWindow?reads.key(account,operation,serialized):"";
  // A call that ends while this page is open books its usage, so the read is repeated. The older response is dropped like any superseded one.
  useEffect(()=>enabled&&endsWithCall(operation)?onCallEnd(()=>setVersion(n=>n+1)):undefined,[enabled,operation]);
  const [stored, setStored] = useState<State<T>>(()=>({key,loading:true,data:reads.peek(slot,validate,maxAge)}));
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const revision = reads.factoryRevision, sleepRevision = reads.sleepRevision;
    const relevant = () => current && (!slot.startsWith("factory") || reads.factoryRevision === revision)
      && (operation !== "sleepTarget" || reads.sleepRevision === sleepRevision);
    const api = window.jarvisWindow;
    setStored(previous => ({key, loading:true, data:previous.key === key ? previous.data : reads.peek(slot,validate,maxAge)}));
    async function read() {
      if (api && !account) throw new Error("Sign in to load your workspace.");
      const params=JSON.parse(serialized);
      if(version>0&&(operation==="models"||operation==="settings"||operation==="piSettings"||operation==="voiceSettings"))params.fresh=true;
      const statusVisit = operation === "factoryTaskStatus" ? visit : undefined;
      const kept = version > 0 ? undefined
        : statusVisit !== undefined ? reads.statusSince(slot,validate,statusVisit)
        : maxAge ? reads.peek(slot,validate,maxAge) : reads.recent(slot,validate);
      const data = kept ?? (api ? await reads.read(slot,()=>api.workspace<T>(operation, params),validate,version>0,statusVisit) : preview());
      if (!validate(data)) throw new Error("Jarvis returned an incomplete report. Refresh to try again.");
      if (relevant()) setStored({key, loading:false, data});
    }
    void read().catch(e => {
      if (relevant()) setStored(previous => ({...previous, loading:false, error:e instanceof Error ? e.message : "Could not read the workspace."}));
    });
    return () => {current = false;};
  }, [reads,visit,slot,key, version, account, operation, serialized, preview, validate, enabled, maxAge]);
  const result = enabled && stored.key === key ? stored : {key,loading:enabled,data:undefined,error:undefined};
  // True while the copy from an earlier visit is read again, which is not a change Dan asked for.
  return {...result, revalidating:result.loading&&result.data!==undefined&&version===0, refresh:() => setVersion(n => n + 1)};
}
