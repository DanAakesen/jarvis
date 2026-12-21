import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, X } from "@phosphor-icons/react";
import { briefingFor, quietWords, viewOf } from "./briefing-store.mjs";

type Store = NonNullable<ReturnType<typeof briefingFor>>["store"];

const nothing = () => () => {};
export const briefingCall = (operation: string, input: object): Promise<unknown> => {
  const api = window.jarvisWindow;
  // A plain browser has no server behind it: the briefing is quiet instead of showing anything made up.
  return api ? api.workspace(operation, input as Record<string, string | number | boolean>) : Promise.resolve({ state: "empty", generatedAt: null, items: [] });
};

/** Whether this window is shown and in front, so a page reads only when the owner can see it. */
export function useAwake() {
  const [awake, setAwake] = useState(() => !document.hidden && document.hasFocus());
  useEffect(() => {
    const wake = () => setAwake(!document.hidden && document.hasFocus());
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("blur", wake);
    return () => { document.removeEventListener("visibilitychange", wake); window.removeEventListener("focus", wake); window.removeEventListener("blur", wake); };
  }, []);
  return awake;
}

/** Home asks the owner's store whether there is a message to show, so the panel takes room only for one. This is the same single read the
 * panel makes when it is shown (the store decides whether its copy is still good); nothing here polls, generates or navigates.
 * `enabled` is false when the owner removed the widget: then nothing is read for it. */
export function useBriefingPresent(account: string | null, enabled: boolean) {
  const store = enabled && account ? briefingFor(account, briefingCall).store : null;
  const awake = useAwake();
  const present = useSyncExternalStore(store?.subscribe ?? nothing, () => !!store && viewOf(store.getState()) === "ready");
  useEffect(() => { if (store && awake) void store.ensure(); }, [store, awake]);
  return { present, store };
}

/** What stays of the briefing in the page header while the panel takes no room: a failure and Retry, the answer to Look again, and Look again itself. */
export function BriefingQuiet({ store }: { store: Store }) {
  const state = useSyncExternalStore<import("./briefing-store.mjs").BriefingState>(store.subscribe, store.getState);
  const view = viewOf(state);
  const trouble = view === "unavailable" || view === "old" || view === "offline" || view === "error";
  const cooling = Date.now() < state.coolUntil;
  return <span className="jv-briefing-quiet">
    <span className="jv-briefing-quiet__text" role="status">
      {trouble && <span className="jv-sub">{quietWords[view]}</span>}
      {state.notice && <span className="jv-sub">{state.notice}</span>}
    </span>
    {state.notice && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss message" onClick={() => store.dismissNotice()}><X size={12} aria-hidden="true" /></button>}
    {trouble
      ? view !== "old" && <button type="button" className="jv-btn jv-btn--sm" disabled={Date.now() < (state.holdUntil ?? 0)} title={Date.now() < (state.holdUntil ?? 0) ? "Jarvis asked the app to wait before reading again." : undefined} onClick={() => void store.retry()}><ArrowClockwise size={14} aria-hidden="true" />Retry</button>
      : <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Look again for a Home message" data-tip="Look again" aria-busy={state.refreshing || undefined}
          disabled={state.refreshing || cooling} onClick={() => void store.refresh()}><ArrowClockwise size={14} className={state.refreshing ? "is-spinning" : undefined} aria-hidden="true" /></button>}
  </span>;
}
