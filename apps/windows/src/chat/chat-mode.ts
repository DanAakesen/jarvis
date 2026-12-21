import { useCallback, useState } from "react";

export type ChatMode = "interactive" | "manual";

export const CHAT_MODE_STORAGE_KEY = "jarvis.windows.chat-mode.v1";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Reads the local Chat mode preference. Starts in Interactive when none is saved. */
export function readChatMode(storage: StorageLike | null = defaultStorage()): ChatMode {
  try {
    return storage?.getItem(CHAT_MODE_STORAGE_KEY) === "manual" ? "manual" : "interactive";
  } catch {
    return "interactive";
  }
}

export function writeChatMode(mode: ChatMode, storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.setItem(CHAT_MODE_STORAGE_KEY, mode);
  } catch {
    // Preference still applies for the current session.
  }
}

export function useChatMode(): readonly [ChatMode, (mode: ChatMode) => void] {
  const [mode, setModeState] = useState<ChatMode>(() => readChatMode());
  const setMode = useCallback((next: ChatMode) => {
    setModeState(next);
    writeChatMode(next);
  }, []);
  return [mode, setMode] as const;
}
