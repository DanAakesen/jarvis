import type { Detail, FolderId, MailAdapter, Message, Selection } from "./mail-types.ts";

/**
 * What the app window shares with Chat and Voice about Mail: the one message Dan has open (or the saved draft he is writing),
 * as ids and the saved message revision, never its content. Chat attaches it to the turn it sends and Voice to its call, so
 * Jarvis reads that exact message through the mail tools under the existing approval policy.
 */
let selection: Selection | null = null;
let draft: DraftTarget | null = null;
const contexts = new Set<(context: { selection: Selection; draft: DraftTarget | null }) => void>();
export type MailAsk = (text: string, selected: Selection) => boolean;
const asks = new Set<MailAsk>();
const intents = new Set<() => void>();

/**
 * The message Chat and Voice may read. While a draft is open it is the saved, unchanged draft's own `mailSelection` (null when the
 * draft is dirty, stale or not saved), never the message being replied to, the draft id or the thread revision. Otherwise it is the
 * message the person is reading, with its own revision.
 */
export function deriveSelection(input: { ready: boolean; assist: boolean; accountId: string | null; writing: boolean; composerSelection: Selection | null; detail: Detail | null; active: string }): Selection | null {
  if (!input.ready || !input.assist || !input.accountId) return null;
  if (input.writing) return input.composerSelection?.accountId === input.accountId ? input.composerSelection : null;
  const message = chosenMessage(input.detail, input.active);
  return message ? { accountId: input.accountId, threadId: message.threadId, messageId: message.messageId, revision: message.revision } : null;
}

/** A saved, unsent Gmail draft. It sits in its conversation like a message but was never received or sent. */
export const isUnsent = (message: Pick<Message, "labelIds">) => !!message.labelIds?.includes("DRAFT");

/**
 * The one message Mail acts on in an open conversation. Nothing chosen means the latest one that is not an unsent draft, so a reply
 * Jarvis saved never takes the place of the mail Dan is reading; a chosen message (Home's target, a click) is exactly that message with
 * its own confirmed revision, and when it is no longer in the conversation the answer is null, never the latest.
 */
export function chosenMessage(detail: Detail | null | undefined, active: string): Message | null {
  if (!detail) return null;
  if (!active) return detail.messages.filter(m => !isUnsent(m)).at(-1) ?? detail.messages.at(-1) ?? null;
  return detail.messages.find(m => m.messageId === active) ?? null;
}

/** Which saved draft a message of a conversation is. Only Gmail's drafts list says, so it is read; null when it is not there (changed or sent). */
export async function findDraftId(adapter: Pick<MailAdapter, "drafts">, messageId: string): Promise<string | null> {
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const found = await adapter.drafts(cursor);
    const row = found.items.find(t => t.messageId === messageId);
    if (row) return row.draftId ?? null;
    if (!found.nextCursor) return null;
    cursor = found.nextCursor;
  }
  return null;
}

/** The saved draft a selection came from, with its own revision: what a later `GET /mail/sends?draftId&revision` needs. */
export type DraftTarget = { accountId: string; draftId: string; revision: string };

const key = (value: Selection | null, target: DraftTarget | null = null) => value ? [value.accountId, value.threadId, value.messageId, value.revision, target?.draftId, target?.revision].join(" ") : "";
export const getMailSelection = () => selection;
/** The saved draft behind the current selection, or null. Chat takes it with the turn it submits. */
export const getMailDraft = () => selection ? draft : null;
/** Called with every non-empty context, so a Voice call can keep what it was told. Returns the way to stop. */
export function onMailContext(listener: (context: { selection: Selection; draft: DraftTarget | null }) => void) { contexts.add(listener); return () => { contexts.delete(listener); }; }

/** Sets or clears (`null`) the selection. Voice hears of it at once; Chat reads it when a turn is sent. */
export function setMailSelection(next: Selection | null, saved: { draftId: string; revision: string } | null = null) {
  const target = next && saved ? { accountId: next.accountId, ...saved } : null;
  if (key(next, target) === key(selection, draft)) return;
  selection = next;
  draft = target;
  void window.jarvisWindow?.mailSelect?.(next)?.catch(() => {});
  if (next) for (const l of [...contexts]) l({ selection: next, draft: target });
}

/** The Chat dock registers here to send the text of an assist button as a turn. It returns false when Chat cannot take it now. */
export function onMailAsk(handler: MailAsk) { asks.add(handler); return () => { asks.delete(handler); }; }
export function askJarvis(text: string, selected: Selection | null) {
  if (!selected || key(selected) !== key(selection)) return false;
  for (const handler of asks) return handler(text, { ...selected });
  return false;
}

/** Where Mail should open: a conversation, a new message, or a place. Home sets it and opens Mail; Mail consumes it once. */
export type MailIntent = { thread?: { threadId: string; messageId?: string; /** The list the row was in, for what opening it marks read. */ folder?: FolderId }; compose?: boolean };
let intent: MailIntent | null = null;
export function openMailWith(next: MailIntent) { intent = next; for (const l of [...intents]) l(); }
export function takeMailIntent() { const taken = intent; intent = null; return taken; }
export function onMailIntent(listener: () => void) { intents.add(listener); return () => { intents.delete(listener); }; }
