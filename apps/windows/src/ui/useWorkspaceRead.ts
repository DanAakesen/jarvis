import { useEffect, useState } from "react";

type State<T> = { key: string; data?: T; loading: boolean; error?: string };

// A refresh may retain the last snapshot for this owner and query only.
export function useWorkspaceRead<T>(
  account: string | null, operation: string, parameters: Record<string, string|number|boolean>, preview: () => T,
  validate: (value: T) => boolean, enabled = true
) {
  const serialized = JSON.stringify(parameters);
  const key = JSON.stringify([account, operation, serialized]);
  const [version, setVersion] = useState(0);
  const [stored, setStored] = useState<State<T>>({ key, loading: true });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const api = window.jarvisWindow;
    setStored(previous => ({key, loading:true, data:previous.key === key ? previous.data : undefined}));
    async function read() {
      if (api && !account) throw new Error("Sign in to load your workspace.");
      const data = api ? await api.workspace<T>(operation, JSON.parse(serialized)) : preview();
      if (!validate(data)) throw new Error("Jarvis returned an incomplete report. Refresh to try again.");
      if (current) setStored({key, loading:false, data});
    }
    void read().catch(e => {
      if (current) setStored(previous => ({...previous, loading:false, error:e instanceof Error ? e.message : "Could not read the workspace."}));
    });
    return () => {current = false;};
  }, [key, version, account, operation, serialized, preview, validate, enabled]);
  const result = enabled && stored.key === key ? stored : {key,loading:enabled,data:undefined,error:undefined};
  return {...result, refresh:() => setVersion(n => n + 1)};
}
