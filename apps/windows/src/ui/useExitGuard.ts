import { useLayoutEffect, useRef } from "react";

/**
 * Asks before Jarvis closes while something would be lost. `pending` says what, in plain words ("2 notes with unsaved
 * changes"), or false when nothing is at stake; the close question lists what every guard reported.
 * It is read at close time, so it also sees edits made while a save was in flight.
 */
export function useExitGuard(pending: () => string | boolean) {
  const check = useRef(pending);
  useLayoutEffect(() => { check.current = pending; });
  useLayoutEffect(() => {
    if (!window.jarvisWindow) return;
    const protect = (event: BeforeUnloadEvent) => {
      const what = check.current();
      if (!what) return;
      if (typeof what === "string") window.jarvisWindow?.reportUnsaved?.(what);
      event.preventDefault();
      event.returnValue = "Unsaved changes";
    };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, []);
}
