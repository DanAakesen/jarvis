import { useLayoutEffect, useRef } from "react";

// Read refs at close time, including edits made while a save was in flight.
export function useExitGuard(pending: () => boolean) {
  const check = useRef(pending);
  useLayoutEffect(() => { check.current = pending; });
  useLayoutEffect(() => {
    if (!window.jarvisWindow) return;
    const protect = (event: BeforeUnloadEvent) => {
      if (!check.current()) return;
      event.preventDefault();
      event.returnValue = "Unsaved changes";
    };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, []);
}
