import type { MailLabel, MailMessage, MailThread } from '@jarvis/contracts';

/** Search index kinds: any text, from, to and cc, subject, attachment file name. */
export type TokenKind = 'x' | 'f' | 't' | 's' | 'a';
export interface Token { kind: TokenKind; token: string }

export interface StreamProgress {
  /** Next page to read, or null at the start. */
  pageToken: string | null;
  done: boolean;
  /** Threads read so far in this pass. */
  count: number;
  /** Drafts only: Gmail's list was cut short, shifted while read or names a draft the mirror cannot show. */
  partial?: boolean;
  /** Drafts only: `draftsRequested` when the list was read. Missing or older means it must be read again. */
  listed?: number;
}
export type StreamName = 'all' | 'spam' | 'trash' | 'drafts';
export type Stage = 'recent' | 'history' | 'idle';

export interface SyncState {
  stage: Stage;
  /** Gmail history cursor: everything up to here is in the mirror. */
  historyId: string | null;
  generation: number;
  /** Latest change sequence and the oldest one still in the log. */
  seq: number;
  floorSeq: number;
  /** Every thread a complete listing sees is stamped with the sweep. Unstamped threads are pruned when listings finish. */
  sweep: number;
  streams: Record<StreamName, StreamProgress>;
  /** Counts the times the draft list may have changed. Only `invalidateDrafts` moves it, so no state write can lose one. */
  draftsRequested: number;
  /** Threads a history read named that are not yet re-read. */
  pending: string[];
  /**
   * Threads Gmail has that could not be read as mail (a thread-level fault, not a damaged message) and are therefore not mirrored.
   * A listing that omits them is not complete, and a missing thread among them is "unreadable for now", never final "missing".
   * Bounded to `maxSkipped`; a thread is retried only when Gmail reports a change for it or a full re-list runs.
   */
  skipped: string[];
  recentReady: boolean;
  historyComplete: boolean;
  /** Gmail history expired and the mirror is being re-listed against the current mailbox. */
  recovering: boolean;
  lastSyncedAt: string | null;
  nextAttemptAt: string | null;
  failures: number;
  error: string | null;
  labelsAt: string | null;
  notifyState: 'off' | 'watching' | 'expired';
  notifyExpiresAt: string | null;
}

export interface MirrorMessage {
  messageId: string;
  historyId: string;
  at: number;
  labelIds: string[];
  message: MailMessage;
  state: 'ready' | 'unavailable';
  /** Row for the Drafts folder when this message is a draft; its draftId is attached from the draft mapping when read. */
  draft?: MailThread;
}
export interface MirrorThread {
  threadId: string;
  historyId: string;
  summary: MailThread;
  at: number;
  needsReply: boolean;
  waiting: boolean;
  /** The message the `asks` decision was made for, so an unchanged last message is never read again. */
  askMessageId: string | null;
  asks: boolean;
  messages: MirrorMessage[];
  tokens: Token[];
}
export interface KnownMessage { historyId: string; state: 'ready' | 'unavailable'; revision: string }
export interface KnownThread {
  historyId: string;
  askMessageId: string | null;
  asks: boolean;
  messages: Map<string, KnownMessage>;
}

export interface TermFilter { kind: TokenKind; token: string; exact: boolean; not: boolean }
/** A parsed list or search. Every filter must hold. */
export interface ThreadQuery {
  labels: string[];
  notLabels: string[];
  /** At least one message of the thread carries none of these labels. */
  anyMessageWithout?: string[];
  needsReply?: boolean;
  waiting?: boolean;
  hasAttachment?: boolean;
  terms: TermFilter[];
  beforeMs?: number;
  afterMs?: number;
  limit: number;
  cursor?: { at: number; id: string };
}
export interface ThreadPage { items: MailThread[]; next: { at: number; id: string } | null }
export interface DraftRow { draftId: string; messageId: string; threadId: string }

export interface ChangeRead {
  changed: string[];
  removed: string[];
  seq: number;
  more: boolean;
  /** The generation differs or the cursor is older than the log. */
  reset: boolean;
  generation: number;
}
export interface Counts { threads: number; messages: number; bodiesUnavailable: number; files: number }
export interface StoredFile { data: Buffer }

/** Everything the mirror persists. Each method is scoped to one account; callers verify ownership first. */
export interface MailSyncStore {
  state(account: string): Promise<SyncState | undefined>;
  /** Creates the state when none exists. Returns the stored state either way. */
  init(account: string, state: SyncState): Promise<SyncState>;
  /** Replaces the given fields. `seq` and `floorSeq` are owned by `put`, `remove` and `compact`, never patched. */
  patch(account: string, patch: Partial<Omit<SyncState, 'seq' | 'floorSeq' | 'draftsRequested'>>): Promise<SyncState>;
  /** Atomically records that Gmail's draft list may have changed, so a list read before now no longer covers it. */
  invalidateDrafts(account: string): Promise<void>;
  /** One writer per account across replicas. True when `holder` now holds the lease. */
  claim(account: string, holder: string, ttlMs: number): Promise<boolean>;
  release(account: string, holder: string): Promise<void>;
  /** Accounts with a mirror that may still need work. */
  accounts(owner: string): Promise<string[]>;

  known(account: string, ids: string[]): Promise<Map<string, KnownThread>>;
  /** For each thread, the labels of each of its unread messages; a thread with none is absent. */
  unreadLabels(account: string, ids: string[]): Promise<Map<string, string[][]>>;
  /** Stamps threads a listing confirmed, without rewriting them. */
  stamp(account: string, ids: string[], sweep: number): Promise<void>;
  put(account: string, thread: MirrorThread, sweep: number): Promise<void>;
  remove(account: string, id: string): Promise<boolean>;
  /** Removes threads no listing of `sweep` confirmed. Returns the removed ids. */
  prune(account: string, sweep: number): Promise<string[]>;
  replaceDrafts(account: string, drafts: DraftRow[]): Promise<void>;
  replaceLabels(account: string, labels: MailLabel[]): Promise<void>;
  /** Drops log entries older than the newest `keep`, moving the floor. */
  compact(account: string, keep: number): Promise<void>;

  labels(account: string): Promise<MailLabel[]>;
  threads(account: string, query: ThreadQuery): Promise<ThreadPage>;
  /** The newest drafts whose message the mirror can show, up to `limit`. */
  drafts(account: string, limit: number): Promise<ThreadPage>;
  /** Threads, up to `limit`, holding a mirrored draft outside Bin and Spam that the draft list does not name. */
  unlistedDrafts(account: string, limit: number): Promise<string[]>;
  thread(account: string, id: string): Promise<MirrorThread | undefined>;
  threadOfMessage(account: string, messageId: string): Promise<string | undefined>;
  changes(account: string, generation: number, after: number, limit: number): Promise<ChangeRead>;
  counts(account: string): Promise<Counts>;
  /** Threads holding a body that was stored unavailable because a part was incomplete (possibly a transient truncated read), newest first, after `cursor`. */
  recoverable(account: string, limit: number, cursor?: { at: number; id: string }): Promise<{ at: number; id: string }[]>;

  file(account: string, messageId: string, attachmentId: string): Promise<StoredFile | undefined>;
  putFile(account: string, messageId: string, attachmentId: string, data: Buffer, budget: number): Promise<void>;
}
