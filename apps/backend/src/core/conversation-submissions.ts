import { createHash } from 'node:crypto';

/**
 * A client-minted ID names one logical Send or Steer for its owner, whichever of the two routes carries it. The client mints it
 * when Dan presses the button, keeps it with the held text, and reuses it only for an explicit retry of that same press; a new
 * press, including a deliberate repeat of the same words, mints a new one. Nothing here compares or infers from text.
 */
export type SubmissionKind = 'turn' | 'steer';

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
}

export type SubmissionDecision =
  | { readonly accept: true }
  /** The ID was already accepted with this payload: answer with the receipt and send nothing. */
  | { readonly replay: SubmissionReceipt }
  /** The ID was already accepted with different words or attachments. */
  | { readonly conflict: true };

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

/** One rule for the SQL store, the route pre-check and test fakes, applied where the receipt is read under the key's lock. */
export function decideSubmission(existing: SubmissionReceipt | undefined, payloadHash: string): SubmissionDecision {
  if (!existing) return { accept: true };
  return existing.payloadHash === payloadHash ? { replay: existing } : { conflict: true };
}
