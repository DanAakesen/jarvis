import type { RuntimeTest } from './runtime-session.js';
import type { ChatBlock, ConversationProvenance, NativeResult } from '@jarvis/contracts';
import type { VisualContext } from './visual-context.js';
import type {
  SubmissionConflictReason, SubmissionEvidence, SubmissionKind, SubmissionReceipt, TypedAnswerRefusal, UndispatchedRefusal, VoiceJoinRefusal,
} from './conversation-submissions.js';

export type ConversationChannel = 'chat' | 'voice' | 'phone';
export type ConversationLanguage = 'da' | 'en';
export type ConversationRole = 'dan' | 'jarvis';

export interface NotificationQuestion {
  id: string;
  sessionId: string;
  messageId: string;
  summary: string;
  options: string[];
  /** When Jarvis asked. */
  sentAt: string;
  expiresAt: string;
}

export interface ConversationSession {
  readonly id: string;
  readonly channel: ConversationChannel;
  readonly language: ConversationLanguage;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly runtimeTest?: RuntimeTest;
}

export interface ConversationMessage {
  readonly reminderItemId?: string;
  readonly id: string;
  readonly sessionId: string;
  readonly role: ConversationRole;
  readonly text: string;
  readonly model: string | null;
  readonly at: Date;
  /** The accepted request that owns this answer, including a single bound spoken input. */
  readonly replyToTurnId?: string;
  readonly metadata?: { readonly visualContext: VisualContext };
  /** Structured content saved with an assistant reply; never changes after the reply is stored. */
  readonly blocks?: readonly ChatBlock[];
  /** Server-derived interactive result descriptors linked to same-message blocks (#2588). */
  readonly nativeResults?: readonly NativeResult[];
}

export interface ProactiveConversationEvidence {
  /** Immutable wake version for crash recovery. Assigned by the server only. */
  readonly workKey?: string;
  readonly source: string;
  readonly ref: string | null;
  readonly identity: string | null;
  readonly label: string;
  readonly observedAt: string | null;
  readonly verifiedAt: string;
  readonly origin?: 'event' | 'situation' | 'direct';
  readonly materialHash?: string | null;
}

/** A stored PI message that a new one may repeat. */
export interface ToldProactiveMessage {
  readonly messageId: string;
  readonly runId: string;
  readonly text: string;
  readonly evidence: readonly ProactiveConversationEvidence[];
}

/** Whether Dan was already told what a new proactive message is about. Read and checked in the message's own transaction. */
export interface ProactiveToldCheck {
  /** Only messages with the same delivery hash are read. */
  covers(messages: readonly ToldProactiveMessage[]): { readonly ids: readonly string[]; readonly text: string } | undefined;
}

export type AddProactiveMessageResult =
  | { readonly status: 'stored'; readonly message: ConversationMessage; readonly pushDeliveries?: number; readonly outreachId?: string }
  | { readonly status: 'existing'; readonly message: ConversationMessage; readonly evidence?: readonly ProactiveConversationEvidence[] }
  | { readonly status: 'already_told'; readonly message: null; readonly earlier: { readonly ids: readonly string[]; readonly text: string } }
  | { readonly status: 'daily_limit'; readonly message: null; readonly limit?: number }
  | { readonly status: 'duplicate' | 'session_missing'; readonly message: null };

/** The dated outreach-history row a stored PI message adds in its own transaction. */
export interface ProactiveOutreachHistoryEntry {
  readonly tier: 'low' | 'medium' | 'high';
  readonly title: string;
  readonly why: string;
  readonly category: string;
  readonly eventIds: readonly string[];
}

export interface ConversationToolCall {
  readonly activityId?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly itemNames?: string[];
  readonly incomplete?: true;
  readonly id: string;
  readonly tool: string;
  readonly outcome: 'ok' | 'refused' | 'error';
  readonly taskId: string | null;
  readonly artifactId?: string;
  readonly status?: 'opened_unverified' | 'partial' | 'not_completed';
  readonly outcomeUnknown?: true;
}

export interface ConversationAttachmentReference {
  readonly id: string;
  readonly name: string;
  readonly contentType: string;
  readonly size: number;
}

export interface ConversationHistoryMessage extends ConversationMessage {
  readonly provenance?: ConversationProvenance;
  /** A stored transcript of what Jarvis said aloud on a Live call, from the server's speech key. It claims no answer identity. */
  readonly liveSpeech?: true;
  /** Internal continuity marker from the server's answer key, never the model's words. */
  readonly liveAnswer?: true;
  /** Realtime receipts can replace their own summary card but cannot authorize a Live quote. */
  readonly realtimeAnswer?: true;
  readonly channel: ConversationChannel;
  readonly language: ConversationLanguage;
  readonly interrupted: boolean;
  readonly voiceMinutes: number | null;
  readonly toolCalls: readonly ConversationToolCall[];
  readonly attachments: readonly ConversationAttachmentReference[];
  /** Present when every push delivery row for this Jarvis message ended in a terminal failure without delivery. */
  readonly pushDelivery?: 'abandoned';
  /**
   * Proof that this stored owner message answers one client submission, read from the receipt written in the message's own transaction.
   * Only for the owner's own Send, Steer or typed Voice press that carried a submission ID; `sourceTurnId` is the turn it belongs to
   * (its own id for a turn or a press, the running press's message for a correction that joined it). The stored Jarvis answer to a
   * typed press names that press's message in `replyToTurnId`.
   */
  readonly submissionId?: string;
  readonly submissionKind?: SubmissionKind;
  readonly sourceTurnId?: string;
  /**
   * Typed Voice press only: the press's first writer recorded that it was saved and never handed to the model. Absent means unknown,
   * not "sent": an older server, a crash, an ambiguous failure and the normal path all leave it absent. It never clears an answer
   * and is never inferred from a missing one.
   */
  readonly submissionDispatch?: 'undispatched';
}

export interface ConversationSteeringMessage {
  readonly id: string;
  readonly text: string;
}

/** Internal continuity data only. Speech has no known speaker turn, tool outcome or reply owner. */
export type LiveTranscriptQuote = Pick<ConversationMessage, 'id' | 'sessionId' | 'at' | 'text'> & {
  readonly bookingRequestId: string;
};

export type LiveSpeechRow = Pick<ConversationMessage, 'id' | 'sessionId' | 'at' | 'text'> & { sourceItemId: string | null };

/** Legacy keys still carry a warning in History, but cannot identify which receipt would qualify a quote. */
export function liveTranscriptQuote({ id, sessionId, at, text, sourceItemId }: LiveSpeechRow): LiveTranscriptQuote[] {
  const bookingRequestId = /^live-speech:unverified:([1-9]\d{0,18}):[a-f0-9]{64}$/u.exec(sourceItemId ?? '')?.[1];
  return bookingRequestId ? [{ id, sessionId, at, text, bookingRequestId }] : [];
}

/** A stored Live speech transcript, by the server's speech key. Only these History rows are marked `liveSpeech`. */
export function isLiveSpeechRow(channel: ConversationChannel, role: ConversationRole, source: string | null | undefined): boolean {
  return channel === 'voice' && role === 'jarvis' && source?.startsWith('live-speech:') === true;
}

export function isStoredVoiceAnswer(message: ConversationMessage, source: string | null): boolean {
  return message.role === 'jarvis' && !!message.replyToTurnId && !message.blocks?.length &&
    (source === `typed-answer:${message.replyToTurnId}` || (message.model === 'pi' && /^live-answer:[a-f0-9]{64}$/u.test(source ?? '')));
}

export function isRealtimeBookingAnswer(message: ConversationMessage, source: string | null): boolean {
  return message.role === 'jarvis' && message.model === 'pi' && !!message.replyToTurnId && !message.blocks?.length &&
    source === `realtime-answer:${message.replyToTurnId}`;
}

export interface ConversationHistoryPage {
  readonly messages: readonly ConversationHistoryMessage[];
  readonly liveTranscriptQuotes?: readonly LiveTranscriptQuote[];
  readonly nextCursor: string | null;
}

// Only decorate the read projection. Search continues to match the original words, even for an excerpt mid-sentence.
export function liveTranscriptText(text: string, language: ConversationLanguage): string {
  const label = language === 'da' ? 'Talt svar (ubekræftet) · ' : 'Voice transcript (unverified) · ';
  return label + text.replace(/^(?:(?:Talt svar \(ubekræftet\)|Voice transcript \(unverified\)) · )+/u, '');
}

export interface ConversationSearchInput {
  readonly query: string;
  readonly from?: Date;
  readonly toExclusive?: Date;
  readonly source?: ConversationChannel;
  readonly limit: number;
}

/**
 * What the draft row records about one revision made by adding a verified Windows passage: the stop it came from, the SHA-256 (hex)
 * of the passage and where the passage starts in the text. It is written in the same statement that makes the revision.
 */
export interface DraftProvenance {
  readonly id: string;
  readonly digest: string;
  readonly start: number;
  /** Set by the store only, from the locked row; a value a caller passes in is ignored. */
  readonly run?: DraftRun;
}

/**
 * The passages the backend added with consecutive exact writes, ending at the revision this provenance describes: one entry per
 * accepted passage, oldest first, so a run of any length has evidence for every boundary. A revision the backend did not write
 * (Dan's own edit) is a jump in the revisions, and the entries on either side of it are separate chains: the newest chain is the
 * one the draft text can still be checked against, and the chains before it stay as evidence of which revisions were composites
 * (the store keeps only the most recent ones, never the text).
 */
export type DraftRun = readonly DraftRunPassage[];

/**
 * The revisions one chain of passages covers: the text of revision `base` is the start of every later revision up to `last`, because
 * each of those revisions is the one before it plus one passage the backend added.
 */
export interface DraftSpan {
  readonly base: number;
  readonly last: number;
}

/**
 * The evidence for one accepted boundary: `revision` is the revision that passage made, `start` is where it starts in the text
 * (after the blank line that ends the text before it) and `digest` is the SHA-256 (hex) of that passage alone. The text of the
 * revision before it is therefore the text before `start` less the blank line.
 */
export interface DraftRunPassage {
  readonly revision: number;
  readonly start: number;
  readonly digest: string;
}

export interface ConversationDraft {
  readonly text: string;
  readonly revision: number;
  /** Set by the store only when the provenance was written together with exactly this revision; any later write ends it. */
  readonly handoff?: DraftProvenance;
}

/**
 * `exact` makes `applied` mean that this very call wrote revision `expectedRevision + 1`. Without it a write of the words already
 * stored is also reported applied (a retried PUT cannot tell its own write from another device's), which is right for a client
 * saving its own draft and wrong for a caller that must know it made the revision, such as the stopped-passage handoff.
 * `handoff` is honoured only with `exact`, and is stored with the revision this call made, in the same statement. A store that
 * cannot keep it simply makes no claim.
 */
export interface DraftWriteOptions {
  readonly exact?: boolean;
  readonly handoff?: DraftProvenance;
}

/** What stays in the draft when a send of `sentRevision` commits after that revision was already added to; `undefined` cuts nothing. */
export type DraftRemainder = (draft: ConversationDraft, sentRevision: number) => string | undefined;

/** `unavailable` stores nothing: the owner has no saved press of this conversation to answer, or the press joined another turn. */
export type TypedAnswerResult =
  | { readonly status: 'stored' | 'existing'; readonly message: ConversationMessage }
  | { readonly status: 'unavailable'; readonly reason: TypedAnswerRefusal };

/** `unavailable` writes nothing; `existing` is a repeat of an earlier record and `stored` is the first one. */
export type UndispatchedResult =
  | { readonly status: 'stored' | 'existing' }
  | { readonly status: 'unavailable'; readonly reason: UndispatchedRefusal };

export interface ConversationStore {
  readDraft?(owner: string): Promise<ConversationDraft>;
  writeDraft?(owner: string, text: string, expectedRevision: number, options?: DraftWriteOptions): Promise<{ applied: boolean; draft: ConversationDraft }>;
  /** What was accepted for a client submission ID, read without a lock; `addMessage` decides under the key's lock. */
  readSubmission?(owner: string, submissionId: string): Promise<SubmissionReceipt | null>;
  /**
   * The owner's stored evidence for one press, by its ID: the receipt with its conversation's channel and the stored answer's ID. `null`
   * for no receipt, another owner's receipt and a runtime-test conversation alike. It holds no words, hash or grant, and it is read from
   * stored rows only, so it is the same after a restart and for any late receipt, however old.
   */
  readSubmissionEvidence?(owner: string, submissionId: string): Promise<SubmissionEvidence | null>;
  initialize?(): Promise<void>;
  createSession(input: {
    readonly channel: ConversationChannel;
    readonly language: ConversationLanguage;
    readonly runtimeTest?: RuntimeTest;
    readonly ownerObjectId?: string;
  }): Promise<ConversationSession>;
  getSession(sessionId: string): Promise<ConversationSession | null>;
  notificationQuestions?(owner: string, id?: string): Promise<NotificationQuestion[]>;
  endSession(sessionId: string, voiceUsage?: {
    /** Cumulative provider-reported live audio duration. */
    readonly providerVoiceSeconds?: number;
    /** Opt in only after a clean provider-confirmed voice terminal. Defaults to false. */
    readonly allowWallClockFallback?: boolean;
  }): Promise<boolean>;
  /** Makes an ended voice conversation current again for a recovered call; false when there is no such conversation. */
  reopenSession?(sessionId: string): Promise<boolean>;
  /** Upserts the window in the voice session that owns the authoritative user turn. */
  saveVoiceWindow?(
    owner: string,
    turnId: string,
    sourceItemId: string,
    block: Extract<ChatBlock, { type: 'voice-window' }>,
    nativeResult?: NativeResult,
  ): Promise<boolean>;
  /** Updates the originating typed chat's background window, including after the reply finishes. */
  saveChatWindow?(
    owner: string,
    turnId: string,
    sourceItemId: string,
    block: Extract<ChatBlock, { type: 'view' }>,
    nativeResult?: NativeResult,
  ): Promise<boolean>;
  addMessage(input: {
    /**
     * Only an explicit send from the shared composer may consume its last observed revision. The same transaction records the
     * revision as sent, and refuses with `ConversationDraftAlreadySentError` when it, or a later one, already was.
     * `remainder` is asked, under the row lock, only when the stored draft is exactly one revision past the sent one: it names what
     * stays when that later revision is proven to be the sent one plus one added passage (then the passage alone is kept at the
     * revision after it, and the sent revision is recorded). `undefined` keeps the stored draft whole.
     */
    readonly draft?: { readonly owner: string; readonly revision: number; readonly remainder?: DraftRemainder };
    /**
     * The client's ID for this one Send, Steer or typed Voice press. The same transaction that stores the message records the receipt,
     * so exactly one message exists for the ID. Checked before anything is stored: an ID already accepted with the same payload
     * throws `ConversationSubmissionReceivedError`; one accepted with different words, voice context, kind or conversation throws
     * `ConversationSubmissionConflictError`. `turnId` is the running turn a steer joins, or the running press a typed Voice
     * correction joins (then verified against the owner's unanswered press in this conversation, else
     * `ConversationSubmissionJoinError`); a turn or a press is its own. For a typed Voice press the joined press is part of its
     * identity: the ID retried with an explicit `turnId` other than the one it was saved with (or one for a press saved on its
     * own) throws `ConversationSubmissionConflictError('target')`, and a retry without one is answered with the saved binding.
     */
    readonly submission?: {
      readonly owner: string;
      readonly id: string;
      readonly kind: SubmissionKind;
      readonly payloadHash: string;
      readonly turnId?: string;
    };
    /** Cancels an uncommitted plain-text write; already committed messages remain history. */
    readonly signal?: AbortSignal;
    readonly sessionId: string;
    readonly role: ConversationRole;
    readonly text: string;
    readonly model: string | null;
    readonly language?: ConversationLanguage;
    /** A partial reply. With `replyToTurnId`, only a `live-answer:` key takes it: the line for a Live reply a lost connection cut off. */
    readonly interrupted?: boolean;
    readonly sourceItemId?: string;
    readonly allowEndedSession?: boolean;
    readonly attachmentIds?: readonly string[];
    readonly attachmentOwnerObjectId?: string;
    readonly attachmentRetentionDays?: number;
    readonly visualContext?: VisualContext;
    readonly blocks?: readonly ChatBlock[];
    readonly nativeResults?: readonly NativeResult[];
    readonly replyToTurnId?: string;
    readonly replyNotification?: {
      readonly ownerObjectId: string;
      readonly turnMessageId?: string;
      readonly notificationTitle?: string;
      /** Bounded source/policy evidence for proactive continuity; only a `notificationBody` in it reaches the APNs payload. */
      readonly evidence?: Readonly<Record<string, unknown>>;
    };
  }): Promise<ConversationMessage | null>;
  /**
   * Stores the one Jarvis answer to a typed Voice press, in the conversation the press was saved in. The answer's identity is derived
   * here from the press's stored message and is checked against the owner's receipt in the same transaction: no receipt for this
   * owner and conversation stores nothing. A second call for the same press, from any connection or replica, stores nothing and
   * returns the answer already saved.
   */
  addTypedAnswer?(input: {
    readonly owner: string;
    readonly sessionId: string;
    /** The stored message of the press, as `addMessage` returned it. */
    readonly requestMessageId: string;
    readonly text: string;
    readonly model: string | null;
    readonly language?: ConversationLanguage;
    /** The reply stands for one a lost connection cut off: History shows it as unfinished, and it is still the press's one reply. */
    readonly interrupted?: boolean;
  }): Promise<TypedAnswerResult>;
  /**
   * Records, once, that a freshly stored typed Voice press was never handed to the model. Only the press's first writer may call it,
   * and only when it can prove it attempted no dispatch; a repeat, a replay or an uncertain failure must not. The owner's receipt is
   * checked in the same transaction as in `addTypedAnswer`. A press that already has its own stored answer was dispatched: nothing
   * is written. It records evidence only, and never starts a dispatch, a retry or a new press.
   */
  markPressUndispatched?(input: {
    readonly owner: string;
    readonly sessionId: string;
    /** The stored message of the press, as `addMessage` returned it. */
    readonly requestMessageId: string;
  }): Promise<UndispatchedResult>;
  /** Only a pending greeting review can be started. A started review is never blindly repeated. */
  takeInboxReview?(owner: string, token: string, runId?: string): Promise<{ runId: string; trigger: 'scheduled' | 'catchup' } | undefined>;
  finishInboxReview?(owner: string, token: string, runId: string, deferred?: boolean): Promise<void>;
  /** Atomically stores a proactive chat message and its durable continuation receipt. */
  addProactiveMessage?(input: {
    readonly questionOptions?: readonly string[];
    readonly reviewAfter?: 'scheduled' | 'catchup';
    readonly signal?: AbortSignal;
    readonly sessionId: string;
    readonly text: string;
    readonly model: string;
    readonly language: ConversationLanguage;
    readonly ownerObjectId: string;
    readonly runId: string;
    readonly textHash: string;
    readonly evidence: readonly ProactiveConversationEvidence[];
    readonly followUpIds: readonly string[];
    readonly replyNotification?: {
      readonly ownerObjectId: string;
      readonly turnMessageId?: string;
      readonly notificationTitle?: string;
      readonly evidence?: Readonly<Record<string, unknown>>;
    };
    /**
     * PI action receipts this message tells the owner about, for the run in `runId`. Coverage commits in the same transaction as the
     * message and its outbox, so a failure stores none of them and a stored message never leaves its receipts pending.
     * Without `claimToken` each listed receipt that is still pending is covered and unknown ids are ignored. With `claimToken`
     * (recovery delivery) each id must be pending and leased to that token, or the whole write is refused with SQL error 51003 and
     * nothing is stored.
     */
    readonly actionReceipts?: {
      readonly actionIds: readonly string[];
      readonly claimToken?: string;
    };
    /** The message is a receipt for an autonomous action: it does not count toward the daily proactive message limit. */
    readonly actionReceipt?: boolean;
    /** Refuses a message about something Dan was already told, with status `covered`. */
    readonly toldCheck?: ProactiveToldCheck;
    readonly at: Date;
    readonly dayStart: Date;
    readonly maxMessages: number;
    /**
     * Reads the owner's current daily outreach limit under the same lock and transaction as the count, so a limit lowered while this
     * message is in flight still applies. `maxMessages` is the fallback when no setting is stored.
     */
    readonly dailyLimitFromSettings?: boolean;
    /** Adds the dated outreach-history row (the message, its rating handle) in the same transaction as the message. */
    readonly outreachHistory?: ProactiveOutreachHistoryEntry;
  }): Promise<AddProactiveMessageResult>;
  /** Count of ordinary proactive outreach messages stored since `dayStart` (exempting subscriptions, legacy notices, and action receipts). */
  countProactiveMessagesSince?(ownerObjectId: string, dayStart: Date): Promise<number>;
  /** Durable receipt for a subscription whose queue acknowledgement may have failed. */
  hasProactiveRun?(ownerObjectId: string, runId: string): Promise<boolean>;
  setVisualContext?(input: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly visualContext: VisualContext;
  }): Promise<boolean>;
  updateMessage?(input: {
    /** A completed spoken answer may already exist as a partial transcript. */
    readonly replyToTurnId?: string;
    readonly messageId: string;
    readonly sessionId: string;
    readonly role: ConversationRole;
    readonly text: string;
  }): Promise<ConversationMessage | null>;
  getDanMessageIdBySourceItemId(sourceItemId: string): Promise<string | null>;
  getMessageSessionId?(messageId: string): Promise<string | null>;
  getLatestDanMessageText?(sessionId: string): Promise<string | null>;
  /** The owner's own messages on every channel since a time, oldest first, at most 100. Used by the daily missed-capture audit. */
  readDanMessagesSince?(since: Date, limit: number): Promise<ReadonlyArray<{ readonly id: string; readonly text: string; readonly at: Date }>>;
  /** Dan's messages after a durable identity cursor, oldest first; excludes runtime-test sessions. */
  readDanMessagesAfter?(messageId: string, limit: number): Promise<ReadonlyArray<{ readonly id: string; readonly text: string; readonly at: Date }>>;
  /** Newest-first user chat text only; defaults to five messages and permits at most twenty. */
  readRecentUserMessages(limit?: number): Promise<string[]>;
  getHistory(input: {
    readonly limit: number;
    /** Route must authorize an explicit session target before calling. */
    readonly sessionId?: string;
    readonly before?: string;
    /** UI feed only; internal context/source reads retain global history. */
    readonly excludeRuntimeTests?: boolean;
    /** Automatic continuity reads select their full window of turns before unverified speech can displace them. */
    readonly excludeLiveTranscripts?: boolean;
    /** The owner's object ID. Only then are the owner's submission receipts attached to their messages; any other caller gets none. */
    readonly submissionOwner?: string;
    /** Stored text and metadata a page may hold. The newest message always comes whole; `nextCursor` reaches the rest. */
    readonly maxBytes?: number;
    /**
     * For internal readers that never show a reply: SQL leaves out `blocks` and `nativeResults`, which can be megabytes a row.
     * Voice rows of a continuity read (`excludeLiveTranscripts`) keep theirs: its booking cards and answer markers read them.
     */
    readonly omitBlocks?: boolean;
  }): Promise<ConversationHistoryPage>;
  searchMessages?(
    input: ConversationSearchInput,
    signal: AbortSignal,
  ): Promise<import('@jarvis/contracts').ConversationSearchPage>;
  getDanMessagesAfter(input: {
    readonly sessionId: string;
    readonly after: string;
    readonly limit: number;
  }): Promise<readonly ConversationSteeringMessage[]>;
}

export class InvalidConversationAttachmentsError extends Error {
  constructor() {
    super('One or more attachments are unavailable.');
    this.name = 'InvalidConversationAttachmentsError';
  }
}

/**
 * `addMessage` stored nothing: the submission ID was already accepted with this payload, and `receipt` is what was stored.
 */
export class ConversationSubmissionReceivedError extends Error {
  constructor(readonly receipt: SubmissionReceipt) {
    super('This message was already received. Nothing new was sent.');
    this.name = 'ConversationSubmissionReceivedError';
  }
}

/** `addMessage` stored nothing: the submission ID was already accepted with different words or attachments, or as another kind or conversation. */
export class ConversationSubmissionConflictError extends Error {
  constructor(readonly reason: SubmissionConflictReason = 'payload') {
    super('This submission ID was already used for different words. Nothing new was sent.');
    this.name = 'ConversationSubmissionConflictError';
  }
}

/** `addMessage` stored nothing: a typed correction named a running press that is not this owner's unanswered press in this conversation. */
export class ConversationSubmissionJoinError extends Error {
  constructor(readonly reason: VoiceJoinRefusal) {
    super('This typed message could not join the earlier one. Nothing new was sent.');
    this.name = 'ConversationSubmissionJoinError';
  }
}

/**
 * `addMessage` stored nothing: a message was already accepted for this draft revision or a later one. `messageId` and
 * `sessionId` are set only when it was exactly this revision, so the sender can tell its own accepted copy from a newer send.
 *
 * `sentMessageId` and `sentSessionId` name the message accepted for `sentRevision` when that is a different revision from the
 * one refused. `currentRevision` is set only for a superseded composite: the refused revision was a passage added to a revision
 * that was sent (`sentRevision`), so sending it again would send that text twice. The draft is now at `currentRevision`.
 */
export class ConversationDraftAlreadySentError extends Error {
  readonly draftRevision: number;
  readonly sentRevision: number;
  readonly messageId: string | undefined;
  readonly sessionId: string | undefined;
  readonly sentMessageId: string | undefined;
  readonly sentSessionId: string | undefined;
  readonly currentRevision: number | undefined;

  constructor(
    draftRevision: number,
    sentRevision: number,
    accepted?: { messageId: string; sessionId?: string },
    evidence: { sent?: { messageId: string; sessionId?: string }; currentRevision?: number } = {},
  ) {
    super('This draft was already sent. Nothing new was sent.');
    this.name = 'ConversationDraftAlreadySentError';
    this.draftRevision = draftRevision;
    this.sentRevision = sentRevision;
    this.messageId = accepted?.messageId;
    this.sessionId = accepted?.sessionId;
    this.sentMessageId = evidence.sent?.messageId;
    this.sentSessionId = evidence.sent?.sessionId;
    this.currentRevision = evidence.currentRevision;
  }
}
