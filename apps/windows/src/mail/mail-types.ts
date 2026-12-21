/**
 * The Windows Mail client, against the agreed `/mail` service (the Windows v1 agreement with the orchestrator).
 * These types mirror the shared contract shapes (`MailThread`, `MailMessage`, `MailDraft`, `MailReceipt` and the rest in
 * `@jarvis/contracts`); when the backend candidate is pinned they are swapped for the shared types and the golden
 * fixtures are run against `fixture.ts` (see `tests/mail.test.mjs`).
 * Nothing here deletes a message for good, and nothing asks for a wider Google scope.
 */

export type Address = { email: string; name?: string };
/** A sender the service could not turn into a verified address. `name` is header text to show, never an address to write to. */
export type UnknownSender = { email: ""; unknown: true; name?: string };
export type Sender = Address | UnknownSender;
export type Attachment = { id: string; name: string; mimeType: string; size: number };

export type FolderId = "inbox" | "starred" | "sent" | "drafts" | "archive" | "spam" | "trash" | "needs_reply" | "waiting";
export const folderIds: readonly FolderId[] = ["inbox", "starred", "sent", "drafts", "archive", "spam", "trash"];
/** Heuristic suggestions the service works out; they are never confirmed obligations. */
export const suggestionIds: readonly FolderId[] = ["needs_reply", "waiting"];
export const folderNames: Record<FolderId, string> = {
  inbox: "Inbox", starred: "Starred", sent: "Sent", drafts: "Drafts", archive: "Archive", spam: "Spam", trash: "Trash",
  needs_reply: "Needs reply", waiting: "Waiting for others",
};
export type Place = { kind: "folder"; id: FolderId } | { kind: "label"; id: string };
/** The Home widget's filters; `waiting` and `needs_reply` are service suggestions. */
export type HomeFilter = "needs_reply" | "all" | "unread" | "waiting";

export type Thread = {
  threadId: string; messageId: string; revision: string;
  subject: string; snippet: string; from: Sender; at: string; labelIds: string[];
  unread: boolean; starred: boolean; important: boolean; hasAttachments: boolean; count: number;
  draftId?: string;
};
/** `html` is sanitized by the service, and sanitized again here before it reaches the screen (`sanitize.ts`). */
export type Message = {
  threadId: string; messageId: string; revision: string;
  subject: string; from: Sender; at: string; labelIds: string[];
  to: Address[]; cc: Address[]; replyTo: Address[]; text: string; html?: string; attachments: Attachment[];
  /** Present only when a part of the body could not be proven complete (`GET /mail/threads/:id`). Absent means the text is whole. */
  contentGap?: ContentGap;
  /** The mirror's word for this body (`bodyStates[]` of the sync detail), set by its decoder. Absent on the direct service, where `contentGap` says it. */
  bodyState?: "ready" | "pending" | "unavailable";
};
export type ContentGap = { status: "alternative" | "partial" | "unavailable"; parts: { part: "text" | "html"; reason: "incomplete" | "invalid" | "unsupported_encoding" | "too_large" | "missing" }[] };
export type Detail = { thread: Thread; messages: Message[] };

export type Status = {
  accountId: string | null;
  state: "ready" | "reconnect" | "unavailable" | "not_connected";
  capabilities: { read: boolean; modify: boolean; labels: boolean; drafts: boolean; send: boolean; attachments: boolean; assist: boolean };
  undoSeconds: number;
  syncCursor: string | null;
};
export type Label = { id: string; name: string; type: "system" | "user"; unread: number | null; revision: string };

export type Page = { items: Thread[]; nextCursor: string | null; syncCursor: string | null; stale: boolean; fetchedAt: string };
export type ThreadsQuery = { folder: FolderId | "label"; labelId?: string; q?: string; cursor?: string; limit?: number };
export type Changes = { changedThreadIds: string[]; removedThreadIds: string[]; syncCursor: string; resetRequired: boolean };

export type ActionKind = "read" | "unread" | "star" | "unstar" | "important" | "unimportant" | "archive" | "inbox" | "spam" | "unspam" | "trash" | "restore" | "add_label" | "remove_label";
export type ActionItem = { threadId: string; messageId?: string; expectedRevision: string };
export type ActionStatus = "applied" | "unchanged" | "conflict" | "failed" | "uncertain";
export type ActionResult = { threadId: string; messageId?: string; status: ActionStatus; error?: string; revision?: string };

export type DraftMode = "compose" | "reply" | "reply_all" | "forward";
export type Selection = { accountId: string; threadId: string; messageId: string; revision: string };
export type Draft = {
  draftId: string; revision: string; mode: DraftMode; threadId?: string; messageId?: string;
  to: Address[]; cc: Address[]; bcc: Address[]; subject: string; text: string; html?: string; attachments: Attachment[];
  /** The service held back inferred recipients because the reply addresses could not be verified. */
  recipientReviewRequired?: true;
  mailSelection?: Selection;
};
export type AttachmentRef = { uploadId: string } | { attachmentId: string };
/** Every field is optional: omitted keeps what the service holds, `html: null` clears the HTML. `attachments` replaces the whole list. */
export type DraftPatch = { to?: Address[]; cc?: Address[]; bcc?: Address[]; subject?: string; text?: string; html?: string | null; attachments?: AttachmentRef[] };
export type DraftCreate = { mode: DraftMode; threadId?: string; messageId?: string } & Omit<DraftPatch, "html"> & { html?: string };

export type SendStatus = "queued" | "cancelled" | "sending" | "sent" | "failed" | "uncertain";
export type Receipt = { sendId: string; status: SendStatus; cancelUntil: string; messageId?: string };

/** `content`: the service read the conversation and found a message it cannot show whole. The same read gives the same answer, so it is never retried by itself. */
export type ErrorCode = "auth" | "scope" | "reconnect" | "not-found" | "conflict" | "too-large" | "throttled" | "unavailable" | "invalid" | "network" | "server" | "content";
export class MailError extends Error {
  code: ErrorCode; retryAfterMs?: number; outcomeUnknown: boolean; status: number;
  /** The service's own word for a `content` failure (for example `incomplete_content`). */
  reason?: string;
  /** The service said the same request fails the same way (`retryable: false`). */
  retryable?: false;
  constructor(code: ErrorCode, message: string, opts: { retryAfterMs?: number; outcomeUnknown?: boolean; status?: number; reason?: string; retryable?: false } = {}) {
    super(message); this.name = "MailError"; this.code = code;
    this.retryAfterMs = opts.retryAfterMs; this.outcomeUnknown = opts.outcomeUnknown ?? false; this.status = opts.status ?? 0; this.reason = opts.reason; this.retryable = opts.retryable;
  }
}
export const isContentError = (error: unknown): error is MailError => error instanceof MailError && error.code === "content";

export interface MailAdapter {
  status(): Promise<Status>;
  labels(): Promise<Label[]>;
  createLabel(name: string): Promise<Label>;
  renameLabel(id: string, revision: string, name: string): Promise<Label>;
  /** Removes the label from every thread. The threads stay. */
  deleteLabel(id: string, revision: string): Promise<void>;
  threads(query: ThreadsQuery): Promise<Page>;
  home(filter: HomeFilter, limit: number): Promise<Page>;
  detail(threadId: string, messageId?: string): Promise<Detail>;
  changes(cursor: string): Promise<Changes>;
  act(items: ActionItem[], action: ActionKind, labelId?: string): Promise<ActionResult[]>;
  createDraft(input: DraftCreate, key: string): Promise<Draft>;
  getDraft(id: string): Promise<Draft>;
  patchDraft(id: string, revision: string, patch: DraftPatch, key: string): Promise<Draft>;
  deleteDraft(id: string, revision: string, key: string): Promise<void>;
  upload(file: { name: string; mimeType: string; bytes: ArrayBuffer }, key: string): Promise<Attachment>;
  download(messageId: string, attachmentId: string): Promise<{ mimeType: string; bytes: ArrayBuffer }>;
  /** `key` is persisted before the call: a repeat with the same key replays the original receipt and never sends twice. */
  send(draftId: string, revision: string, key: string): Promise<Receipt>;
  receipt(sendId: string): Promise<Receipt>;
  cancel(sendId: string, key: string): Promise<Receipt>;
  /** 404 means the service never saw that key. */
  receiptByKey(key: string): Promise<Receipt>;
  /** The cancellable sends of this account, for startup and reconnect. Never polled. */
  queued(): Promise<Receipt[]>;
  /** The send of one draft revision, captured when a Chat or Voice turn submitted it. `null` means the service holds none. */
  sendLookup(draftId: string, revision: string): Promise<Receipt | null>;
  /** The plain suggested body for one exact message (`Message.revision`). Nothing is saved or sent; the caller decides what to do with the text. */
  replySuggestion(source: { threadId: string; messageId: string; revision: string }, key: string): Promise<string>;
}
/** `mail_send_receipt` on the owner event stream: content-free. */
export type SendEvent = { accountId: string; receipt: Receipt };
