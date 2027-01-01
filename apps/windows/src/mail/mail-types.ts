/**
 * The Windows Mail client, against the agreed `/mail` service (the Windows v1 agreement with the orchestrator).
 * These types mirror the shared contract shapes (`MailThread`, `MailMessage`, `MailDraft`, `MailReceipt` and the rest in
 * `@jarvis/contracts`); when the backend candidate is pinned they are swapped for the shared types and the golden
 * fixtures are run against `fixture.ts` (see `tests/mail.test.mjs`).
 * Nothing here deletes a message for good, and nothing asks for a wider Google scope.
 */

export type Address = { email: string; name?: string };
/** A sender the service could not turn into a verified address. `name` is header text to show, never an address to write to. The service's word for it is `unknown: true`; the empty `email` keeps clients that read `.email` working, and a sender without `email` is treated the same. */
export type UnknownSender = { email?: ""; unknown: true; name?: string };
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
/** What tells list rows apart across pages: a Drafts row by its draft (two can answer one conversation), any other by its conversation. */
export const rowKey = (t: Pick<Thread, "threadId" | "draftId">) => t.draftId ? "draft:" + t.draftId : t.threadId;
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
/** `saved`: the service could not be asked, so this is the copy kept on this PC. It is shown, but it is not a load that may change anything. */
export type Detail = { thread: Thread; messages: Message[]; saved?: true };

export type Status = {
  accountId: string | null;
  state: "ready" | "reconnect" | "unavailable" | "not_connected";
  capabilities: { read: boolean; modify: boolean; labels: boolean; drafts: boolean; send: boolean; attachments: boolean; assist: boolean };
  undoSeconds: number;
  syncCursor: string | null;
};
export type Label = { id: string; name: string; type: "system" | "user"; unread: number | null; revision: string };

export type Page = {
  items: Thread[]; nextCursor: string | null; syncCursor: string | null; stale: boolean; fetchedAt: string;
  /** The mirror (or the local copy) holds the whole history, so counts are exhaustive. Absent on the direct service. */
  complete?: boolean;
  /** Search terms outside the supported subset. They were not applied, so the result is not exhaustive for them. */
  unsupported?: string[];
};
/** A search result may be called exhaustive only when nothing is stale, the history is whole and no term was left out. */
export const exhaustive = (page: Page) => page.complete === true && !page.stale && (page.unsupported ?? []).length === 0;
/** The page itself says more may exist. The direct service makes no claim, so it is not partial. */
export const partial = (page: Page) => page.complete === false || (page.unsupported ?? []).length > 0;
export type ThreadsQuery = { folder: FolderId | "label"; labelId?: string; q?: string; cursor?: string; limit?: number };
export type Changes = { changedThreadIds: string[]; removedThreadIds: string[]; syncCursor: string; resetRequired: boolean };
/**
 * The additive mirror reads (`/mail/sync/*`): the shapes of the direct reads plus freshness. Its cursors are its own and opaque, never exchanged
 * with the direct `changes` feed. Writes stay on `/mail/*` with the exact Gmail revision.
 */
export type SyncPhase = "idle" | "recent" | "history" | "recovering" | "paused" | "reconnect" | "error";
export type SyncState = {
  accountId: string; phase: SyncPhase; recentReady: boolean; historyComplete: boolean;
  counts: { threads: number; messages: number; bodiesPending: number; bodiesUnavailable: number; files: number };
  syncCursor: string | null; lastSyncedAt: string | null; nextAttemptAt: string | null;
  notifications: { state: "off" | "watching" | "expired"; expiresAt: string | null }; error: string | null;
};
export type SyncChanges = Changes & { hasMore: boolean; phase: SyncPhase };
export interface Mirror {
  state(): Promise<SyncState>;
  threads(query: ThreadsQuery): Promise<Page>;
  home(filter: HomeFilter, limit: number): Promise<Page>;
  /** Messages carry `bodyState` and `contentGap` exactly as the mirror stated them. */
  detail(threadId: string): Promise<Detail>;
  changes(cursor: string, limit?: number): Promise<SyncChanges>;
  download(messageId: string, attachmentId: string): Promise<{ mimeType: string; bytes: ArrayBuffer }>;
  /**
   * Asks the service to read the truncated bodies of one conversation of any age again (`POST /mail/sync/refresh`, scope `bodies` with `threadId`). Only Dan's explicit request calls it.
   * The answer is `bodies.result` of the 200 body. A conversation the mirror does not hold is `not-found` with reason `not_synced`, one Gmail dropped is `not-found` with reason `missing`.
   */
  refreshThread(threadId: string): Promise<{ result: BodiesResult; retryAfterMs?: number }>;
}
/** `refreshed`: nothing is cut short any more. `still_incomplete`: Gmail was read and a body is still cut short. `deferred`: nothing was read now (the service is busy, paused or did not finish in time). `complete`: nothing was cut short and Gmail was not read. */
export type BodiesResult = "refreshed" | "still_incomplete" | "deferred" | "complete";
/** What a read-again gave back: the saved conversation and what the service said. `direct` is the one direct read made when the mirror did not hold the conversation. */
export type Reread = { detail: Detail; result: BodiesResult | "direct"; retryAfterMs?: number };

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
  /** The service's own short reason (`incomplete_content` for a `content` failure; `not_synced`, `missing`, `stale_cursor`... from the mirror), when it gave one. Never shown; only used to tell apart answers that share a status. */
  code: ErrorCode; retryAfterMs?: number; outcomeUnknown: boolean; status: number; reason?: string;
  /** The service said the same request fails the same way (`retryable: false`). */
  retryable?: false;
  constructor(code: ErrorCode, message: string, opts: { retryAfterMs?: number; outcomeUnknown?: boolean; status?: number; reason?: string; retryable?: false } = {}) {
    super(message); this.name = "MailError"; this.code = code;
    this.retryAfterMs = opts.retryAfterMs; this.outcomeUnknown = opts.outcomeUnknown ?? false; this.status = opts.status ?? 0; this.retryable = opts.retryable;
    if (opts.reason) this.reason = opts.reason;
  }
}
export const isContentError = (error: unknown): error is MailError => error instanceof MailError && error.code === "content";
/** Only `404 missing` says a draft is gone; any other not-found (a route, a source, an attachment) leaves it where it is. */
export const draftGone = (error: unknown) => error instanceof MailError && error.code === "not-found" && error.reason === "missing";

export interface MailAdapter {
  status(): Promise<Status>;
  labels(): Promise<Label[]>;
  /** When `labels` answered from a saved copy, the read already under way that replaces it (once). */
  pendingLabels?(): Promise<Label[]> | null;
  createLabel(name: string): Promise<Label>;
  renameLabel(id: string, revision: string, name: string): Promise<Label>;
  /** Removes the label from every thread. The threads stay. */
  deleteLabel(id: string, revision: string): Promise<void>;
  threads(query: ThreadsQuery): Promise<Page>;
  /** Gmail's own drafts list, never a saved copy: each row names its draft and that draft's message. */
  drafts(cursor?: string): Promise<Page>;
  home(filter: HomeFilter, limit: number): Promise<Page>;
  detail(threadId: string, messageId?: string): Promise<Detail>;
  /** The service's formatted HTML for one message, or null when it has none. Only for display; never saved, quoted or sent. */
  presentation(threadId: string, messageId: string): Promise<string | null>;
  /** The conversation as Gmail holds it now, never a saved or mirrored copy, for the revision the next change names. Absent when `detail` is already that. */
  current?(threadId: string): Promise<Detail>;
  changes(cursor: string): Promise<Changes>;
  /** Dan's explicit request to read a truncated message again: the service re-reads Gmail once for that conversation (bounded, rate limited) and the saved result is read back. Absent when there is no mirror. */
  recover?(threadId: string): Promise<Reread>;
  /** The saved copy of one conversation and nothing else: `GET /mail/sync/threads/:id`, never a POST, never Gmail and never a direct read. It is how a body the service finished after a `deferred` answer arrives. Absent when there is no mirror. */
  settle?(threadId: string): Promise<Detail>;
  /** The shared Mail mirror. Absent on a transport that has none; a service without the routes answers `not-found` to `state()`. */
  mirror?: Mirror;
  act(items: ActionItem[], action: ActionKind, labelId?: string): Promise<ActionResult[]>;
  /** A replay can return the original receipt long after the draft was edited. */
  createDraft(input: DraftCreate, key: string, options?: { replay: true }): Promise<Draft>;
  getDraft(id: string, options?: { fresh: true }): Promise<Draft>;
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
