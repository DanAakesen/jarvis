import { useEffect, useMemo } from "react";
import { createGroceryStore } from "./grocery-store.mjs";
import type { GrocerySnapshot } from "./grocery-types";

export type Groceries = ReturnType<typeof createGroceryStore>;

/** The Groceries view holds until Tasks is chosen again, or a task is opened from somewhere else. */
export const showsGroceries = (state: GrocerySnapshot, draftId: string | undefined) =>
  state.view === "groceries" && (!draftId || draftId === state.viewDraft);

/** One grocery store for the signed-in owner, kept while pages change so nothing typed or queued is lost. */
export function useGroceries(account: string | null): Groceries {
  const store = useMemo(() => createGroceryStore({ account, api: account ? window.jarvisWindow ?? null : null }), [account]);
  useEffect(() => {
    void store.start();
    const api = window.jarvisWindow;
    const wake = () => store.wake();
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    const offNet = api?.onConnectivity?.(connected => { if (connected) wake(); });
    // Chat and Voice can change the list through Jarvis' shared tools.
    const offChat = api?.onChatEvent?.(event => { if (event.name === "done") wake(); });
    const offVoice = api?.onVoiceEvent?.(event => { if (event.type === "jarvis.voice.response.completed") wake(); });
    return () => {
      window.removeEventListener("online", wake);
      window.removeEventListener("focus", wake);
      offNet?.(); offChat?.(); offVoice?.();
      store.stop();
    };
  }, [store]);
  return store;
}
