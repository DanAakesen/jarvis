import { createHash } from 'node:crypto';
import type { MailSelection } from '@jarvis/contracts';
import {
  ConversationSubmissionConflictError,
  ConversationSubmissionJoinError,
  ConversationSubmissionReceivedError,
  InvalidConversationAttachmentsError,
  type ConversationMessage,
  type ConversationStore,
  type TypedAnswerResult,
  type UndispatchedResult,
} from './conversation-store.js';
import {
  decideSubmission,
  submissionKey,
  type SubmissionConflictReason,
  type SubmissionReceipt,
  type TypedAnswerRefusal,
  type UndispatchedRefusal,
  type VoiceJoinRefusal,
} from './conversation-submissions.js';
import type { WindowsOriginInput } from './windows-origin.js';

/**
 * The shared owner persistence of one typed Voice press, for the Realtime relay and the Live broker alike. Both pass the same owner,
 * the press's own client message ID and the conversation the call confirmed; the store keeps one receipt per owner and ID, in the
 * transaction that stores the Dan message, so a press a reconnect or another replica sends again finds what was saved instead of
 * running its effects a second time. Nothing here compares or infers from text: only the client's own ID names an earlier press.
 */

/** What changes the meaning of the press: pass the same fields on every retry (the Windows origin, the mail selection). */
export type VoicePressContext = Readonly<Record<string, unknown>>;

/** The only two identities that belong in a press's context. Anything else a transport knows (see `voicePressContext`) stays out. */
export interface VoicePressContextFields {
  readonly windowsOrigin?: WindowsOriginInput;
  readonly mailSelection?: MailSelection;
}

/**
 * The one context both transports pass, so a press hashes the same from Realtime, Live and a reconnect of either: the Windows
 * origin the client named (`sessionId`, `surface`, `tabId` for a browser tab) and the mail selection it named (`accountId`,
 * `threadId`, `messageId`, `revision`), exactly as sent. It picks those keys and nothing else, so a tab-share grant or its epoch,
 * the call identity, the Live grant, a source item or any other per-call or per-connection value passed by mistake is dropped,
 * never hashed. Nothing absent is invented, and no fields give `undefined`, which hashes the same as no context.
 */
export function voicePressContext(fields: VoicePressContextFields): VoicePressContext | undefined {
  const { windowsOrigin: origin, mailSelection: mail } = fields;
  if (!origin && !mail) return undefined;
  return {
    ...(origin ? { windowsOrigin: { sessionId: origin.sessionId, surface: origin.surface, tabId: origin.tabId } } : {}),
    ...(mail ? { mailSelection: { accountId: mail.accountId, threadId: mail.threadId, messageId: mail.messageId, revision: mail.revision } } : {}),
  };
}

export interface VoicePress {
  /** The owner's object ID, from the authenticated session. */
  readonly owner: string;
  /** The client's ID for this one press, reused only for an explicit retry of it. */
  readonly id: string;
  /** The conversation the call confirmed. A retry from another conversation is a conflict, never a replay. */
  readonly sessionId: string;
  /** The words exactly as the transport stores them; every retry must pass the same text. */
  readonly text: string;
  /**
   * Hashed with the text, never stored. Build it with `voicePressContext`. Leave out whatever is per call or per connection (grant,
   * epoch, call identity): a retry after a reconnect carries new ones and must still find its own press.
   */
  readonly context?: VoicePressContext;
  readonly sourceItemId?: string;
  /**
   * The stored message of a running press this one corrects. Verified against the owner's own unanswered press in this
   * conversation; otherwise `join_refused` and nothing is stored, so the ID can still be used for an independent press.
   *
   * It is part of the press's identity once the ID is saved: a retry that names another press, or names one for an ID that
   * was saved as an independent press, is a `target` conflict, never a replay. A retry that leaves it out (a reconnect that lost
   * that metadata) asserts nothing and is answered with the press's actual binding in `turnId`.
   */
  readonly joins?: string;
}

/** What a saved press answers with: ids only, never the words or the hash. */
export interface VoicePressSaved {
  readonly messageId: string;
  readonly sessionId: string;
  /** The press's own message, or the running press's message when this one joined it. */
  readonly turnId: string;
  /**
   * Present only when the press's first writer recorded that it never handed the press to the model (`markVoicePressUndispatched`).
   * Absent is unknown, never "sent": the first writer may have dispatched it, crashed, or run on a server that does not record this.
   */
  readonly dispatch?: 'undispatched';
}

export type VoicePressRead =
  | { readonly status: 'fresh' }
  | { readonly status: 'saved'; readonly saved: VoicePressSaved }
  | { readonly status: 'conflict'; readonly reason: SubmissionConflictReason }
  | { readonly status: 'unavailable' };

export type VoicePressSave =
  | { readonly status: 'stored'; readonly message: ConversationMessage }
  | { readonly status: 'saved'; readonly saved: VoicePressSaved }
  | { readonly status: 'conflict'; readonly reason: SubmissionConflictReason }
  | { readonly status: 'join_refused'; readonly reason: VoiceJoinRefusal }
  | { readonly status: 'unavailable' };

export type VoiceAnswerSave = TypedAnswerResult | { readonly status: 'unavailable'; readonly reason: TypedAnswerRefusal | 'no_store' };

export type VoiceUndispatchedSave = UndispatchedResult | { readonly status: 'unavailable'; readonly reason: UndispatchedRefusal | 'no_store' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const BIGINT_ID = /^[1-9]\d{0,18}$/u;
const MAX_CONTEXT_DEPTH = 6;

function canonical(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (depth >= MAX_CONTEXT_DEPTH) throw new TypeError('Voice press context is too deep');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, canonical(item, depth + 1)]));
  }
  throw new TypeError('Voice press context is not plain data');
}

/** One-way: the words and the context decide it, and neither can be read back from it. No context and an empty one are the same. */
export function voicePressPayloadHash(text: string, context?: VoicePressContext): string {
  const fields = context === undefined ? {} : canonical(context) as Record<string, unknown>;
  return createHash('sha256')
    .update(JSON.stringify({ kind: 'voice', text, context: Object.keys(fields).length === 0 ? null : fields }))
    .digest('hex');
}

function checked(press: VoicePress) {
  if (!UUID.test(press.owner) || !UUID.test(press.id) || !BIGINT_ID.test(press.sessionId) ||
      typeof press.text !== 'string' || press.text.trim() === '' ||
      (press.joins !== undefined && !BIGINT_ID.test(press.joins))) {
    throw new TypeError('Invalid voice press');
  }
  return {
    owner: press.owner.toLowerCase(),
    id: submissionKey(press.id),
    payloadHash: voicePressPayloadHash(press.text, press.context),
  };
}

const savedFrom = (receipt: SubmissionReceipt): VoicePressSaved =>
  ({ messageId: receipt.messageId, sessionId: receipt.sessionId, turnId: receipt.turnId,
    ...(receipt.undispatched ? { dispatch: 'undispatched' as const } : {}) });

/**
 * A lock-free look at what was saved for this ID, to tell a fresh press from a saved one before any effect. It is not the authority:
 * only `saveVoicePress` decides, under the key's lock, and a press another replica saves a moment later is still found there.
 * `saved` proves only that the message was stored with the binding in `turnId`; it does not prove its effects were dispatched or
 * finished, which the transport must settle from its own state and the one answer (`saveTypedAnswer`), never by running it blind.
 */
export async function readVoicePress(store: Pick<ConversationStore, 'readSubmission'>, press: VoicePress): Promise<VoicePressRead> {
  const { owner, id, payloadHash } = checked(press);
  if (!store.readSubmission) return { status: 'unavailable' };
  const decision = decideSubmission((await store.readSubmission(owner, id)) ?? undefined, payloadHash, {
    sessionId: press.sessionId,
    ...(press.joins === undefined ? {} : { joins: press.joins }),
  });
  if ('accept' in decision) return { status: 'fresh' };
  return 'replay' in decision ? { status: 'saved', saved: savedFrom(decision.replay) } : { status: 'conflict', reason: decision.reason };
}

/**
 * Saves the press and its receipt in one transaction. `stored` is the only outcome that means this call stored the message, so it
 * is the only one after which the transport runs the press's effects; `saved` means an earlier attempt stored it and nothing new
 * was stored, which is not a record that the earlier attempt ran its effects. A reused ID with different words, context, kind,
 * conversation or `joins` target is a `conflict`, never a success. A conflict stores nothing and keeps the receipt as it was:
 * the transport keeps the typed text for Dan, and neither demotes it to an independent press nor sends it again.
 */
export async function saveVoicePress(store: Pick<ConversationStore, 'addMessage'>, press: VoicePress): Promise<VoicePressSave> {
  const { owner, id, payloadHash } = checked(press);
  try {
    const message = await store.addMessage({
      sessionId: press.sessionId,
      role: 'dan',
      text: press.text,
      model: null,
      ...(press.sourceItemId === undefined ? {} : { sourceItemId: press.sourceItemId }),
      submission: { owner, id, kind: 'voice', payloadHash, ...(press.joins === undefined ? {} : { turnId: press.joins }) },
    });
    return message ? { status: 'stored', message } : { status: 'unavailable' };
  } catch (error) {
    if (error instanceof ConversationSubmissionReceivedError) return { status: 'saved', saved: savedFrom(error.receipt) };
    if (error instanceof ConversationSubmissionConflictError) return { status: 'conflict', reason: error.reason };
    if (error instanceof ConversationSubmissionJoinError) return { status: 'join_refused', reason: error.reason };
    throw error;
  }
}

/**
 * Saves the files Dan sent into a call as one message of his with no words, linked in the same transaction as its receipt, so a
 * resend of the same ID finds it (`saved`) instead of storing it twice. `unavailable` covers a file that is gone, expired, already
 * linked elsewhere or not the owner's: nothing is stored.
 */
export async function saveVoiceAttachments(
  store: Pick<ConversationStore, 'addMessage'>,
  press: Pick<VoicePress, 'owner' | 'id' | 'sessionId'> & { readonly attachmentIds: readonly string[]; readonly retentionDays: number },
): Promise<Exclude<VoicePressSave, { readonly status: 'join_refused' }>> {
  if (!UUID.test(press.owner) || !UUID.test(press.id) || !BIGINT_ID.test(press.sessionId) ||
      press.attachmentIds.length === 0 || !press.attachmentIds.every(id => UUID.test(id))) {
    throw new TypeError('Invalid voice attachment');
  }
  try {
    const message = await store.addMessage({
      sessionId: press.sessionId,
      role: 'dan',
      text: '',
      model: null,
      attachmentIds: [...press.attachmentIds],
      attachmentOwnerObjectId: press.owner,
      attachmentRetentionDays: press.retentionDays,
      submission: {
        owner: press.owner.toLowerCase(),
        id: submissionKey(press.id),
        kind: 'voice',
        // Sorted, so a retry that lists the same files in another order is still the same send.
        payloadHash: createHash('sha256').update(JSON.stringify({ kind: 'voice', attachmentIds: [...press.attachmentIds].sort() })).digest('hex'),
      },
    });
    return message ? { status: 'stored', message } : { status: 'unavailable' };
  } catch (error) {
    if (error instanceof ConversationSubmissionReceivedError) return { status: 'saved', saved: savedFrom(error.receipt) };
    if (error instanceof ConversationSubmissionConflictError) return { status: 'conflict', reason: error.reason };
    if (error instanceof InvalidConversationAttachmentsError) return { status: 'unavailable' };
    throw error;
  }
}

/**
 * Saves the one Jarvis answer to a saved press, in that press's conversation. The owner's receipt is the authority: the store derives
 * the answer's identity from the press's stored message and ignores any key a transport keeps for itself, so a second attempt or
 * replica gets `existing` with the same saved message, and another owner or conversation gets `unavailable` with nothing stored.
 */
export async function saveTypedAnswer(
  store: Pick<ConversationStore, 'addTypedAnswer'>,
  answer: Parameters<NonNullable<ConversationStore['addTypedAnswer']>>[0],
): Promise<VoiceAnswerSave> {
  if (!store.addTypedAnswer) return { status: 'unavailable', reason: 'no_store' };
  return store.addTypedAnswer({ ...answer, owner: answer.owner.toLowerCase() });
}

/**
 * Records that a press this call just stored (`saveVoicePress` returned `stored`) was never handed to the model, for the one case a
 * transport can prove it: the call had already ended when the save finished, so no dispatch was attempted. Only that first writer may
 * call it, once, and only on that proof. A `saved` replay, a failed or abandoned dispatch, a crash and any other doubt leave the press
 * unmarked, which History and replays report as unknown. It adds evidence to the owner's receipt and starts nothing: the press is
 * never sent, retried or replaced, and an `answered` refusal keeps the stored answer and the contradiction as they are.
 */
export async function markVoicePressUndispatched(
  store: Pick<ConversationStore, 'markPressUndispatched'>,
  press: Parameters<NonNullable<ConversationStore['markPressUndispatched']>>[0],
): Promise<VoiceUndispatchedSave> {
  if (!store.markPressUndispatched) return { status: 'unavailable', reason: 'no_store' };
  return store.markPressUndispatched({ ...press, owner: press.owner.toLowerCase() });
}
