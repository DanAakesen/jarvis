import type { Detail, Thread } from "./mail-types.ts";

/**
 * What "unread" means in Mail, kept in one place for the Mail page and the Home widget.
 * A conversation is unread when the service says its `unread` flag is set (some message in it carries UNREAD). Nothing here
 * guesses: a flag changes only from an answer of the service, and an answer that began before a confirmed change cannot undo it.
 */
export const hasUnread = (labelIds: readonly string[]) => labelIds.includes("UNREAD");

/** The label a folder's unread message must carry, as the service decides it (`unreadIn` in the backend's mail-read.ts). */
const folderLabel: Partial<Record<string, string>> = { inbox: "INBOX", needs_reply: "INBOX", starred: "STARRED", sent: "SENT", drafts: "DRAFT", spam: "SPAM", trash: "TRASH" };

/** A message is in Archive when it has none of these labels, as the service files it. */
export const inArchive = (labelIds: readonly string[]) => !["INBOX", "SENT", "DRAFT", "TRASH", "SPAM"].some(l => labelIds.includes(l));

/** A row is unread only for an unread message of its folder, the same messages the folder's count covers. Waiting is whole conversations. */
export function unreadIn(messages: readonly (readonly string[])[], folder: string, labelId?: string): boolean {
  if (folder === "archive") return messages.some(l => hasUnread(l) && inArchive(l));
  const own = folder === "label" ? labelId : folderLabel[folder];
  return messages.some(l => hasUnread(l) && (!own || l.includes(own)) && (own === "TRASH" || (!l.includes("TRASH") && (own === "SPAM" || !l.includes("SPAM")))));
}

/** What an Unread view shows: only conversations whose own flag says unread, whatever the page that brought them held. */
export function showing<T extends { unread: boolean }>(items: readonly T[], unreadOnly: boolean): T[] {
  return unreadOnly ? items.filter(t => t.unread) : [...items];
}

const toggle = (labelIds: readonly string[], on: boolean) => on ? (hasUnread(labelIds) ? [...labelIds] : [...labelIds, "UNREAD"]) : labelIds.filter(l => l !== "UNREAD");

/** The same row with its unread flag set. */
export function flagged<T extends { unread: boolean; labelIds: string[] }>(row: T, unread: boolean): T {
  return row.unread === unread && hasUnread(row.labelIds) === unread ? row : { ...row, unread, labelIds: toggle(row.labelIds, unread) };
}

/**
 * An open conversation after a change. With a `messageId` only that message changes and the conversation stays unread while
 * another message is; without one the whole conversation changes, as the service does for a conversation action.
 */
export function withUnread(detail: Detail, unread: boolean, messageId?: string): Detail {
  const messages = detail.messages.map(m => messageId && m.messageId !== messageId ? m : { ...m, labelIds: toggle(m.labelIds, unread) });
  const any = messageId ? messages.some(m => hasUnread(m.labelIds)) : unread;
  return { messages, thread: { ...detail.thread, unread: any, labelIds: toggle(detail.thread.labelIds, any) } };
}

/**
 * The changes the service has confirmed, so that a list read that began before a confirmation cannot put the old flag back
 * (a slow page, a read joined from before an action, a sync, a page of More). A read notes `epoch` when it starts and passes it
 * to `apply` when it lands; a read that started after a confirmation already holds the service's newer answer and is left alone.
 */
export function createConfirmed(limit = 300) {
  const seen = new Map<string, { unread?: boolean; at: number }>();
  let epoch = 0;
  return {
    get epoch() { return epoch; },
    /** A change to these conversations is confirmed. `unread` is their new flag when the change was about it. */
    note(ids: readonly string[], unread?: boolean) {
      epoch++;
      for (const id of ids) { seen.delete(id); seen.set(id, { unread, at: epoch }); }
      while (seen.size > limit) seen.delete(seen.keys().next().value!);
    },
    /** True when nothing confirmed since `since` can make what a read of that moment holds about this conversation out of date. */
    settled(id: string, since: number) { const c = seen.get(id); return !c || c.at <= since; },
    apply<T extends Pick<Thread, "threadId" | "unread" | "labelIds">>(items: T[], since: number): T[] {
      let changed = false;
      const next = items.map(t => {
        const c = seen.get(t.threadId);
        if (!c || c.at <= since || c.unread === undefined || c.unread === t.unread) return t;
        changed = true;
        return { ...t, unread: c.unread, labelIds: toggle(t.labelIds, c.unread) };
      });
      return changed ? next : items;
    },
    clear() { seen.clear(); },
  };
}
export type Confirmed = ReturnType<typeof createConfirmed>;
