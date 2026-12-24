import { randomBytes, randomInt } from 'node:crypto';
import type { BrowserConfirmation } from '../core/owner-interactions.js';
import type { ConfirmationDecision } from '../database/confirmation-store.js';
import type { ConversationMessage } from '../core/conversation-store.js';
import { approvalNotPending } from '../core/approval.js';
import {
  fastApprovalDecider, type ApprovalDecider, type ApprovalVerdict,
} from '../core/approval-interpreter.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import { PendingAction as Confirmation } from '../core/pending-action.js';
import { GoogleApiError } from './api-client.js';

const ACTION_TTL_MS = 10 * 60_000;
const MAX_PENDING_ACTIONS = 50;
const MAX_REMEMBERED_REPLIES = 500;
const remembered = <T>(entries: Map<string, T>, key: string, value: T): void => {
  entries.set(key, value);
  if (entries.size > MAX_REMEMBERED_REPLIES) entries.delete(entries.keys().next().value!);
};
const COMPLETED_ACTION_REPLY_INSTRUCTION =
  'The action is done. Confirm it in one short sentence without reading the details aloud; they are on screen.';

/** A write Google refused before changing anything. An uncertain write, or any unexpected error, may have happened. */
const failedWithoutEffect = (error: unknown): boolean =>
  error instanceof ToolFailure && error.cause instanceof GoogleApiError && error.cause.kind !== 'uncertain';

/** A batch in which no event was created and none is unverified. */
const batchChangedNothing = (result: unknown): boolean => {
  const items = result !== null && typeof result === 'object' ? (result as { items?: unknown }).items : undefined;
  return Array.isArray(items) && items.length > 0 && items.every((item) =>
    item !== null && typeof item === 'object' && ['failed', 'not_attempted'].includes((item as { status?: string }).status ?? ''));
};

export type GoogleActionScope = 'calendar' | 'mail';

// The general reading takes "send it" as agreement. Sending is another action, so such words never approve a delete.
const sendWording = /send|forward|(?<!\p{L})(?:re)?sent(?!\p{L})/iu;
export const asksToSend = (text: string): boolean => sendWording.test(text.normalize('NFC'));

/** What one of Dan's messages may authorise. Deleting a draft is its own kind, apart from other mail writes. */
export type GoogleAuthority = GoogleActionScope | 'mail-delete';

/** The Now card an action gets. Every calendar change has one; a mail action only when it asks for it. */
const cardKind = (action: { readonly scope: GoogleActionScope; readonly card?: 'delete' }) =>
  action.scope === 'calendar' ? 'calendar_change' as const : action.card;

interface PendingAction {
  readonly browserId: string;
  readonly code: string;
  readonly scope: GoogleActionScope;
  readonly sourceMessageId: string;
  /** Only a later Dan message in this same session can decide the action. Required, so no stage is ever unbound. */
  readonly sourceSessionId: string;
  readonly createdAt: number;
  readonly summary: string;
  readonly items?: readonly string[];
  /** A destructive write: a card tap approves it, and a reply only when the caller's gate also accepts that reply. */
  readonly guardedReply?: true;
  /** The server's own words asking Dan about this write, stored at the end of a reply so a typed yes has something to answer. */
  readonly question?: string;
  readonly card?: 'delete';
  /** The stored reply that carried the question. Unset means Dan was never provably asked. */
  askedReplyId?: string;
  /** Identifies the exact write, so a repeated proposal is not asked twice. */
  readonly requestKey?: string;
  readonly execute: (signal: AbortSignal) => Promise<unknown>;
  readonly confirmation: Confirmation;
  notificationReady?: Promise<void>;
}

/** A guarded (delete) action settles send wording itself, before the fixed phrases or the model see it. */
const readingFor = (action: { readonly guardedReply?: true }, decide: ApprovalDecider): ApprovalDecider =>
  action.guardedReply
    ? async (question, signal) => asksToSend(question.reply) ? 'neither' : decide(question, signal)
    : decide;

/** Throws a refusal when an agreeing reply is not proof enough for a guarded action. */
export type ReplyGate = (
  action: { readonly scope: GoogleActionScope; readonly sourceSessionId: string; readonly askedReplyId?: string },
  reply: ConversationMessage,
) => Promise<void>;

/** What a stored question asked about: enough to judge a later reply the way its confirmation would. */
export interface AskedQuestion {
  readonly scope: GoogleActionScope;
  readonly summary: string;
  readonly actionKey: string;
}

export class PendingGoogleActions {
  onChanged: () => void = () => {};
  onConfirmationPending: (confirmation: BrowserConfirmation) => void | Promise<void> = () => {};
  private readonly actions = new Map<string, PendingAction>();
  private calendarProposal: PendingAction | undefined;
  private calendarReceipt: {
    readonly sourceSessionId: string;
    readonly expiresAt: number;
    readonly result: Record<string, unknown>;
  } | undefined;

  /** Stored replies that showed a delete or mail question, kept after the action itself is gone. */
  private readonly questionReplies = new Map<string, AskedQuestion>();
  /** What each of Dan's messages was used to authorise. */
  private readonly authority = new Map<string, GoogleAuthority>();

  constructor(private readonly now: () => number = Date.now) {}

  questionShownIn(replyId: string): AskedQuestion | undefined {
    return this.questionReplies.get(replyId);
  }

  /** One message authorises one kind of thing. False when it was already used for another. */
  claim(messageId: string, kind: GoogleAuthority): boolean {
    if ((this.authority.get(messageId) ?? kind) !== kind) return false;
    remembered(this.authority, messageId, kind);
    return true;
  }

  private readonly requested = new Map<string, { expiresAt: number; result: Promise<unknown> }>();

  /** Run an authenticated owner's resolved request without staging another approval. */
  executeRequested(input: Omit<PendingAction, 'code' | 'browserId' | 'createdAt' | 'confirmation'> & {
    readonly signal: AbortSignal;
    readonly requestKey: string;
  }): Promise<unknown> {
    if (!input.sourceSessionId || !input.sourceMessageId) throw new ToolRefusal('A verified owner request is required.');
    input.signal.throwIfAborted();
    for (const [key, receipt] of this.requested) {
      if (receipt.expiresAt <= this.now()) this.requested.delete(key);
    }
    const key = JSON.stringify([input.sourceSessionId, input.sourceMessageId, input.scope, input.requestKey, input.summary, input.items]);
    const prior = this.requested.get(key);
    if (prior) {
      return prior.result.then((value) => (
        value !== null && typeof value === 'object' && !Array.isArray(value)
          ? { ...(value as Record<string, unknown>), replayed: true }
          : value
      ));
    }
    if (this.requested.size >= MAX_PENDING_ACTIONS) {
      throw new ToolRefusal(`Too many calendar and mail changes were requested in the last ${ACTION_TTL_MS / 60_000} minutes (the limit is ${MAX_PENDING_ACTIONS}). Wait a few minutes and try again.`);
    }
    const result = Promise.resolve().then(() => input.execute(input.signal));
    // The receipt stops a duplicate call from sending or creating twice, so it stays after a success and after an uncertain
    // failure. A call known to have changed nothing (rate limit, rejection, missing item) may be tried again.
    const receipt = { expiresAt: this.now() + ACTION_TTL_MS, result };
    this.requested.set(key, receipt);
    const forget = () => { if (this.requested.get(key) === receipt) this.requested.delete(key); };
    result.then((value) => { if (batchChangedNothing(value)) forget(); }, (error) => { if (failedWithoutEffect(error)) forget(); });
    return result;
  }


  stage(input: Omit<PendingAction, 'code' | 'browserId' | 'createdAt' | 'confirmation'>): {
    readonly status: 'awaiting_confirmation';
    readonly summary: string;
    readonly confirmationCode: string;
    readonly expiresAt: string;
    readonly instruction: string;
    readonly items?: readonly { readonly summary: string }[];
  } {
    this.removeExpired();
    if (typeof input.sourceSessionId !== 'string' || input.sourceSessionId.length === 0) {
      throw new TypeError('A pending Google action must be bound to the session that staged it');
    }
    if (input.scope === 'calendar' && input.summary.length > 40_000) {
      throw new ToolRefusal('The calendar proposal is too large to review. Prepare a smaller proposal.');
    }
    if (this.actions.size >= MAX_PENDING_ACTIONS) {
      throw new Error('Too many pending Google actions');
    }
    for (const [code, action] of this.actions) {
      if (action.scope === input.scope) {
        action.confirmation.cancel();
        this.actions.delete(code);
      }
    }
    let code: string;
    do {
      code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    } while (this.actions.has(code));
    const createdAt = this.now();
    const confirmation = new Confirmation({
      key: code, summary: input.summary, family: input.scope,
      sourceMessageId: input.sourceMessageId, sourceSessionId: input.sourceSessionId,
      createdAt, lifetimeMs: ACTION_TTL_MS, now: this.now,
    });
    const action: PendingAction = {
      ...input, ...(input.items ? { items: Object.freeze([...input.items]) } : {}),
      // A mail approval is never taken from a reply to something else.
      ...(input.scope === 'mail' ? { guardedReply: true as const } : {}),
      code, browserId: randomBytes(32).toString('base64url'), createdAt, confirmation,
    };
    this.actions.set(code, action);
    if (input.scope === 'calendar') {
      this.calendarProposal = action;
      this.calendarReceipt = undefined;
    }
    this.onChanged();
    const actionKind = cardKind(action);
    if (actionKind) {
      try {
        action.notificationReady = Promise.resolve(this.onConfirmationPending({
          id: action.browserId,
          actionKind,
          summary: action.summary,
          expiresAt: action.confirmation.presentation.expiresAt,
          turnMessageId: action.sourceMessageId,
        })).catch(() => undefined);
      } catch {
        action.notificationReady = Promise.resolve();
      }
    }
    return {
      ...confirmation.presentation,
      confirmationCode: code,
      ...(input.items ? { items: input.items.map((summary) => ({ summary })) } : {}),
    };
  }

  /**
   * Provenance only: the action exists in this scope and the message is a verified, later, Dan-authored message in the
   * same session and window. Nothing here looks at what the message says.
   */
  private eligible(
    scope: GoogleActionScope,
    code: string,
    message: ConversationMessage | undefined,
  ): { readonly action: PendingAction; readonly message: ConversationMessage } | undefined {
    this.removeExpired();
    const action = this.actions.get(code);
    if (!action || action.scope !== scope || !action.confirmation.eligible(message)) {
      return undefined;
    }
    return { action, message };
  }

  /** What Dan's later message means for this pending action, or undefined when it may not decide it at all. */
  async decision(
    scope: GoogleActionScope,
    code: string,
    message: ConversationMessage | undefined,
    decide: ApprovalDecider,
    signal: AbortSignal,
  ): Promise<ApprovalVerdict | undefined> {
    const eligible = this.eligible(scope, code, message);
    if (!eligible) return undefined;
    return eligible.action.confirmation.decision(eligible.message, readingFor(eligible.action, decide), signal);
  }

  async confirm(
    scope: GoogleActionScope,
    code: string,
    message: ConversationMessage | undefined,
    signal: AbortSignal,
    decide: ApprovalDecider = fastApprovalDecider,
    gate?: ReplyGate,
  ): Promise<unknown> {
    const eligible = this.eligible(scope, code, message);
    if (!eligible) throw new ToolRefusal(approvalNotPending);
    const { action } = eligible;
    const verdict = await action.confirmation.decision(eligible.message, readingFor(action, decide), signal);
    if (verdict === 'approve' && action.guardedReply) {
      if (!gate) throw new ToolRefusal(approvalNotPending);
      await gate(action, eligible.message);
    }
    // The interpreter and gate awaited: another confirmation may have consumed, replaced or expired this action meanwhile.
    // Nothing below this check awaits before the action is consumed, so exactly one confirmation can proceed.
    this.removeExpired();
    if (signal.aborted || this.actions.get(code) !== action) throw new ToolRefusal(approvalNotPending);
    return this.complete(action, verdict, signal);
  }

  /** The proposal still waiting for Dan in this session, if any. */
  waiting(scope: GoogleActionScope, sessionId: string) {
    this.removeExpired();
    const action = [...this.actions.values()].find((candidate) =>
      candidate.scope === scope && candidate.sourceSessionId === sessionId);
    return action ? {
      sourceMessageId: action.sourceMessageId,
      sourceSessionId: action.sourceSessionId,
      requestKey: action.requestKey,
      askedReplyId: action.askedReplyId,
      summary: action.summary,
      confirmationCode: action.code,
      expiresAt: action.confirmation.presentation.expiresAt,
    } : undefined;
  }

  /**
   * The question still to be shown for a proposal staged by this chat turn or one of its follow-ups.
   * `shown` records the stored reply; only an answerable one lets a typed reply approve.
   */
  unaskedQuestion(sessionId: string, turnRootMessageId: string):
    { readonly question: string; readonly shown: (replyId: string, answerable: boolean) => void } | undefined {
    this.removeExpired();
    const action = [...this.actions.values()].find((candidate) => candidate.question !== undefined &&
      candidate.askedReplyId === undefined && candidate.sourceSessionId === sessionId &&
      BigInt(candidate.sourceMessageId) >= BigInt(turnRootMessageId));
    if (action?.question === undefined) return undefined;
    return {
      question: action.question,
      shown: (replyId, answerable) => {
        remembered(this.questionReplies, replyId,
          { scope: action.scope, summary: action.summary, actionKey: action.code });
        if (answerable) action.askedReplyId = replyId;
      },
    };
  }

  pendingBrowserConfirmations(): readonly BrowserConfirmation[] {
    this.removeExpired();
    return [...this.actions.values()].flatMap((action) => {
      const actionKind = cardKind(action);
      return actionKind ? [{
        id: action.browserId, actionKind, summary: action.summary,
        expiresAt: action.confirmation.presentation.expiresAt,
      }] : [];
    });
  }

  private carded(id: string): PendingAction | undefined {
    return [...this.actions.values()].find((action) => action.browserId === id && cardKind(action) !== undefined);
  }

  /** The chat session and summary behind a pending card, so a tap can be answered in that chat. */
  browserActionContext(id: string): {
    readonly sessionId: string; readonly summary: string; readonly scope: GoogleActionScope;
  } | undefined {
    this.removeExpired();
    const action = this.carded(id);
    return action ? { sessionId: action.sourceSessionId, summary: action.summary, scope: action.scope } : undefined;
  }

  async resolveBrowserConfirmation(
    id: string, decision: ConfirmationDecision, signal: AbortSignal,
  ): Promise<false | { readonly result: unknown }> {
    this.removeExpired();
    const action = this.carded(id);
    if (!action || (decision !== 'approve' && decision !== 'reject')) return false;
    return { result: await this.complete(action, decision === 'approve' ? 'approve' : 'decline', signal) };
  }

  private async complete(action: PendingAction, verdict: ApprovalVerdict | undefined, signal: AbortSignal) {
    await action.notificationReady;
    signal.throwIfAborted();
    const { scope, code } = action;
    const decision = action.confirmation.consume(verdict, signal);
    this.actions.delete(code);
    this.onChanged();
    const remember = (result: Record<string, unknown>) => {
      if (scope === 'calendar' && this.calendarProposal === action) {
        this.calendarReceipt = {
          sourceSessionId: action.sourceSessionId,
          expiresAt: action.createdAt + ACTION_TTL_MS,
          result: structuredClone({
            ...result, ...(action.items ? { sourceMessageId: action.sourceMessageId } : {}),
          }),
        };
      }
      return result;
    };
    if (decision === 'decline') {
      return remember({
        status: 'cancelled', summary: action.summary,
        detail: `The pending ${scope === 'calendar' ? 'calendar' : 'Google'} change was discarded. No change was made.`,
        ...(action.items ? { items: action.items.map((summary) => ({ summary, status: 'cancelled' })) } : {}),
      });
    }
    // Keep an honest receipt even if execution is interrupted before a result returns.
    remember({
      status: 'unverified', summary: action.summary,
      detail: 'The approval was consumed, but the calendar result is unverified. Check the calendar before proposing a retry; do not repeat the write.',
    });
    const result = await action.confirmation.execute(() => action.execute(signal), signal);
    if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
    const resultObject = result as Record<string, unknown>;
    const completed = resultObject.status === 'completed' &&
      (!Array.isArray(resultObject.items) || (resultObject.items.length > 0 &&
        resultObject.items.every((item) => typeof item === 'object' && item !== null &&
          !Array.isArray(item) && (item as Record<string, unknown>).status === 'completed')));
    return remember({
      ...resultObject,
      summary: action.summary,
      ...(completed ? { instruction: COMPLETED_ACTION_REPLY_INSTRUCTION } : {}),
    });
  }

  /** Recover the real process-local stage after private tool results leave turn history. */
  pendingCalendarChange(message?: ConversationMessage) {
    this.removeExpired();
    const visible = (sourceSessionId: string) =>
      message?.role === 'dan' && Boolean(message.sessionId) && message.sessionId === sourceSessionId;
    const action = [...this.actions.values()].find((candidate) =>
      candidate.scope === 'calendar' && visible(candidate.sourceSessionId));
    return action ? {
      ...action.confirmation.presentation,
      confirmationCode: action.code,
      ...(action.items ? { sourceMessageId: action.sourceMessageId } : {}),
      ...(action.items ? { items: action.items.map((summary) => ({ summary })) } : {}),
    } : {
      status: 'none' as const,
      detail: 'No calendar change is pending. Pending state does not establish whether an event exists.',
      ...(this.calendarReceipt && visible(this.calendarReceipt.sourceSessionId)
        ? { lastChange: structuredClone(this.calendarReceipt.result) } : {}),
    };
  }

  get size(): number {
    this.removeExpired();
    return this.actions.size;
  }

  private removeExpired(): void {
    const cutoff = this.now() - ACTION_TTL_MS;
    for (const [code, action] of this.actions) {
      if (!action.confirmation.pending) {
        this.actions.delete(code);
        this.onChanged();
      }
    }
    if (this.calendarProposal && this.calendarProposal.createdAt <= cutoff) {
      this.calendarProposal = undefined;
    }
    if (this.calendarReceipt && this.calendarReceipt.expiresAt <= this.now()) {
      this.calendarReceipt = undefined;
    }
  }
}
