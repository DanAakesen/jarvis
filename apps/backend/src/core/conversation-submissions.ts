import { createHash } from 'node:crypto';

/**
 * A client-minted ID names one logical Send or Steer for its owner, whichever of the two routes carries it. The client mints it
 * when Dan presses the button, keeps it with the held text, and reuses it only for an explicit retry of that same press; a new
 * press, including a deliberate repeat of the same words, mints a new one. Nothing here compares or infers from text.
 *
 * `voice` is a typed Voice press (Realtime or Live). It shares the ID space but never replays to a Chat route, and a Chat ID never
 * replays to Voice: the two answer different questions about what was accepted.
 */
export type SubmissionKind = 'turn' | 'steer' | 'voice';

/** What the server stored when it accepted the submission. */
export interface SubmissionReceipt {
  readonly kind: SubmissionKind;
  /** Hash of the words and attachments the ID was first used with. Never the words themselves. */
  readonly payloadHash: string;
  readonly sessionId: string;
  /** Dan's stored message. */
  readonly messageId: string;
  /** The turn the message belongs to: its own ID for a turn, the running turn's root message for a steer. */
  readonly turnId: string;
  /**
   * Typed Voice only, and only when present: the press's first writer recorded, once, that it never handed the press to the model.
   * Absent means unknown (not recorded, an older server, a crash or any ambiguous failure), never "sent".
   */
  readonly undispatched?: boolean;
}

/**
 * Why a reused ID is not the same press: different words, a different kind of press, a different conversation, or (typed Voice
 * only) a correction that names another press than the one the ID first joined, or that joined at all.
 */
export type SubmissionConflictReason = 'payload' | 'kind' | 'conversation' | 'target';

export type SubmissionDecision =
  | { readonly accept: true }
  /** The ID was already accepted with this payload: answer with the receipt and send nothing. */
  | { readonly replay: SubmissionReceipt }
  /** The ID was already accepted for something else. */
  | { readonly conflict: true; readonly reason: SubmissionConflictReason };

// A pattern rather than `format: 'uuid'`, which also accepts a `urn:uuid:` prefix SQL Server cannot read.
export const submissionIdSchema = {
  type: 'string',
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
} as const;

export function submissionKey(id: string): string {
  return id.toLowerCase();
}

/** The words as stored (trimmed) and the attachment IDs, so a retry with the same press hashes the same. */
export function submissionPayloadHash(text: string, attachmentIds: readonly string[] = []): string {
  return createHash('sha256')
    .update(JSON.stringify({ text, attachmentIds: attachmentIds.map(id => id.toLowerCase()).sort() }))
    .digest('hex');
}

/**
 * One rule for the SQL store, the route pre-check and test fakes, applied where the receipt is read under the key's lock.
 * A Chat route passes no `voice` scope: a turn and a steer replay to each other, and a Voice receipt never replays to Chat.
 * A typed Voice press passes its conversation: only a Voice receipt from that same conversation replays. It may also pass the press
 * it says it corrects (`joins`). A retry that names one asserts it, so it replays only to a receipt that joined exactly that press;
 * a retry that names none asserts nothing and replays the receipt's own binding, which is how a reconnect that lost that
 * metadata still finds its press.
 */
export function decideSubmission(
  existing: SubmissionReceipt | undefined,
  payloadHash: string,
  voice?: { readonly sessionId: string; readonly joins?: string },
): SubmissionDecision {
  if (!existing) return { accept: true };
  if ((existing.kind === 'voice') !== (voice !== undefined)) return { conflict: true, reason: 'kind' };
  if (voice && existing.sessionId !== voice.sessionId) return { conflict: true, reason: 'conversation' };
  if (existing.payloadHash !== payloadHash) return { conflict: true, reason: 'payload' };
  if (voice?.joins !== undefined && !(existing.turnId === voice.joins && existing.turnId !== existing.messageId)) {
    return { conflict: true, reason: 'target' };
  }
  return { replay: existing };
}

/** The `source_item_id` of the one Jarvis answer to a typed Voice press; derived from the stored message, never taken from a transport. */
export function typedAnswerSourceItemId(requestMessageId: string): string {
  return `typed-answer:${requestMessageId}`;
}

export type VoiceJoinRefusal = 'no_turn' | 'turn_answered';

/**
 * A typed correction joins a running typed press the way a Chat steer joins a running turn: the same owner and conversation, the
 * root itself a press rather than another correction, and no answer stored yet (the Chat `turn_finishing` refusal). Refused, nothing
 * is stored and the press ID stays free for an independent press.
 */
export function decideVoiceJoin(
  root: SubmissionReceipt | undefined,
  sessionId: string,
  answered: boolean,
): VoiceJoinRefusal | undefined {
  if (!root || root.kind !== 'voice' || root.sessionId !== sessionId || root.turnId !== root.messageId) return 'no_turn';
  return answered ? 'turn_answered' : undefined;
}

export type TypedAnswerRefusal = 'no_press' | 'joined';

/**
 * The receipt written with the owner's own press is the only evidence that a typed answer may be stored: no receipt for this owner
 * and conversation, or a correction whose words belong to the turn it joined, has no answer of its own.
 */
export function decideTypedAnswer(press: SubmissionReceipt | undefined, sessionId: string): TypedAnswerRefusal | undefined {
  if (!press || press.kind !== 'voice' || press.sessionId !== sessionId) return 'no_press';
  return press.turnId === press.messageId ? undefined : 'joined';
}

export type UndispatchedRefusal = 'no_press' | 'answered';

/**
 * Whether the first writer of a typed Voice press may record that it never handed the press to the model. As for an answer, the owner's
 * receipt is the only authority for owner, conversation and kind. A press that already has its own stored answer was dispatched, so
 * nothing is written and the contradiction stays visible as it is. A correction has no answer of its own (its words belong to the turn
 * it joined), so the root's answer proves nothing about whether the correction was heard and never blocks it; `answered` is therefore
 * only asked for a press that is its own turn. `already` makes a repeat idempotent.
 */
export function decideUndispatched(
  press: SubmissionReceipt | undefined,
  sessionId: string,
  answered: boolean,
): UndispatchedRefusal | 'already' | 'record' {
  if (!press || press.kind !== 'voice' || press.sessionId !== sessionId) return 'no_press';
  if (press.undispatched) return 'already';
  return press.turnId === press.messageId && answered ? 'answered' : 'record';
}
