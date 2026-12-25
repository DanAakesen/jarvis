import { useEffect } from "react";
import type { PageReads } from "./page-reads";

/** The workspace feed stays open when a page closes. Expire hidden snapshots immediately, then
 * let the mounted readers share one refresh after a burst (a save and its server echo, for example). */
export function usePageUpdates(reads: PageReads) {
  useEffect(() => {
    let timer: number | undefined, disconnected = false;
    const health = () => {
      reads.health.invalidate();
      reads.invalidateSleep();
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (document.hidden) return;
        reads.health.checkVisible();
        window.dispatchEvent(new Event("sleep-goal-read"));
      }, 250);
    };
    const factory = () => reads.invalidateFactory();
    const update = (event: Event) => {
      factory();
      // The server emits "now" for committed Health changes, including phone uploads.
      if ((event as CustomEvent).detail === "now") health();
    };
    const reconnect = () => window.dispatchEvent(new CustomEvent("jarvis-workspace-update", { detail: "now" }));
    const unsubscribe = window.jarvisWindow?.onWorkspaceEvent?.(event => {
      if (event.type === "disconnected") disconnected = true;
      if (event.type === "ready" && disconnected) { disconnected = false; reconnect(); }
    });
    window.addEventListener("online", reconnect);
    window.addEventListener("jarvis-workspace-update", update);
    window.addEventListener("jarvis-factory-changed", factory);
    window.addEventListener("jarvis-health-changed", health);
    const goal = () => { reads.health.invalidate(); reads.invalidateSleep(); reads.health.checkVisible(); };
    window.addEventListener("sleep-goal", goal);
    return () => {
      reads.health.discard();
      unsubscribe?.();
      clearTimeout(timer);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("jarvis-workspace-update", update);
      window.removeEventListener("jarvis-factory-changed", factory);
      window.removeEventListener("jarvis-health-changed", health);
      window.removeEventListener("sleep-goal", goal);
    };
  }, [reads]);
}
