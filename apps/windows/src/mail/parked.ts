import type { DraftMode } from "./mail-types.ts";

/** Replies the person closed, by draft: a conversation can hold several, for different messages. Only hints; the draft in the service says what it answers. */
export type Held = { threadId: string; mode: DraftMode; messageId?: string };
export type Parked = Record<string, Held>;
/** Said when the saved copy retires a pointer, so an open Mail page reads them again. */
export const parkedEvent = "jarvis-mail-parked";

const key = (account: string) => "jarvis.windows.mail.replies." + account;
const modes: DraftMode[] = ["reply", "reply_all", "forward", "compose"];

export const readParked = (account: string): Parked => {
  const out: Parked = {};
  try {
    const raw = JSON.parse(localStorage.getItem(key(account)) ?? "{}");
    if (!raw || typeof raw !== "object") return out;
    for (const [name, v] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
      if (!v || typeof v !== "object") continue;
      const mode = modes.includes(v.mode as DraftMode) ? v.mode as DraftMode : "reply";
      const messageId = typeof v.messageId === "string" ? v.messageId : undefined;
      // The first version kept one entry per conversation, keyed by the conversation and holding the draft id.
      if (typeof v.draftId === "string") out[v.draftId] = { threadId: name, mode, messageId };
      else if (typeof v.threadId === "string") out[name] = { threadId: v.threadId, mode, messageId };
    }
  } catch { /* no pointers: the drafts are still in the Drafts folder */ }
  return out;
};
export const writeParked = (account: string, all: Parked) => { try { if (Object.keys(all).length) localStorage.setItem(key(account), JSON.stringify(all)); else localStorage.removeItem(key(account)); } catch { /* the pointer then lasts until the draft is found in Drafts */ } };

export const parkedPointers = {
  held: (account: string) => Object.entries(readParked(account)).map(([draftId, h]) => ({ draftId, threadId: h.threadId })),
  drop(account: string, draftId: string) {
    const all = readParked(account);
    if (!all[draftId]) return;
    delete all[draftId];
    writeParked(account, all);
    window.dispatchEvent(new window.Event(parkedEvent));
  },
};
