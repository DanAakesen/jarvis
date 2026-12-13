import { createContext, type ReactNode } from "react";

export const ChatResultSlot = createContext<ReactNode>(null);

/** One reading position for the conversation across both desktop placements. */
export type Reading = { id?: string; offset?: number; first?: string };
export const ChatReading = createContext<Reading | null>(null);
