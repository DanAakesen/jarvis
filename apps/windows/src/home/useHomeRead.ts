import { createContext, useContext, useEffect, useRef } from "react";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";

/** Counts up whenever Home should read again: every minute while the window is visible, and when it regains focus. */
export const HomeRefresh = createContext(0);

/** A workspace read that follows Home's refresh, so figures such as active energy update without a manual refresh. */
export function useHomeRead<T>(account: string | null, operation: string, parameters: Record<string, string | number | boolean>, preview: () => T, validate: (value: T) => boolean) {
  const read = useWorkspaceRead(account, operation, parameters, preview, validate);
  const tick = useContext(HomeRefresh), seen = useRef(tick), refresh = useRef(read.refresh);
  refresh.current = read.refresh;
  useEffect(() => {
    if (seen.current === tick) return;
    seen.current = tick;
    refresh.current();
  }, [tick]);
  return read;
}
