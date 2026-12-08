import { clipGraphemes, intentOf, isRecord, receiptName, unconfirmedText, type ToolReceipt } from '../core/tool-receipt.js';
import { shouldRedact } from '../vault/index.js';

/**
 * What a returned tool result means for an autonomous-action receipt. A tool that fails throws (a `ToolRefusal` or `ToolFailure`) and
 * never reaches this module, but a returned result can still say that nothing changed (a conflict, an approval that is still pending,
 * a replay, an idempotent no-op), or that a change may have happened without being verified.
 *
 * `changed` needs a positive signal: the tool's own `ToolReceipt.changed` must find one in the result. A result nobody declared a
 * meaning for is never a change.
 */
export type ReceiptOutcome =
  | { readonly kind: 'changed'; readonly confirmation: string }
  /** The change may have happened. The text says so honestly and asks the owner to check; it never says "done". */
  | { readonly kind: 'unconfirmed'; readonly confirmation: string }
  | { readonly kind: 'unchanged' };

/** A confirmation line is one bullet in a notification, so a single line always fits the 1,500-character message. */
export const MAX_ACTION_CONFIRMATION_CHARACTERS = 600;

/** Statuses a tool returns, without throwing, when it definitely did not make the change. */
const NO_CHANGE_STATUSES: ReadonlySet<string> = new Set([
  'conflict', 'cancelled', 'canceled', 'declined', 'rejected', 'refused', 'blocked', 'unavailable',
  'failed', 'failure', 'error', 'not_attempted', 'not_found', 'skipped', 'stale', 'mismatch',
  'unchanged', 'no_change', 'noop', 'already_exists', 'already_applied', 'already_deleted', 'already_done', 'existing',
  'duplicate', 'replayed', 'none', 'pending', 'queued', 'requested', 'needs_details', 'needs_confirmation',
]);
/** Statuses that say a change was attempted and may have happened. */
const UNCONFIRMED_STATUSES: ReadonlySet<string> = new Set(['partial', 'unverified', 'unknown']);
const NO_CHANGE_PREFIX = /^(?:needs_|awaiting_|pending_|already_)/u;

const statusOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/gu, '_') : undefined;

/** One line that fits a notification bullet, cut between grapheme clusters so no emoji or surrogate pair is split. */
export function boundedConfirmation(text: string): string {
  return clipGraphemes(text.trim(), MAX_ACTION_CONFIRMATION_CHARACTERS);
}

/** The confirmation of a batch where only some items went through: it names the ones that did, so the others are not implied. */
function mixedBatchConfirmation(items: readonly Record<string, unknown>[], completed: readonly Record<string, unknown>[]): string {
  const named = completed.flatMap(item => receiptName(item.summary ?? item.title) ?? []).filter(name => !shouldRedact(name)).slice(0, 5);
  const unnamed = completed.length - named.length;
  const list = named.length === 0 ? '' : `: ${named.map(title => `"${title}"`).join(', ')}${unnamed > 0 ? ` and ${unnamed} more` : ''}`;
  const missing = items.length - completed.length;
  return `I completed ${completed.length} of ${items.length} requested changes${list}. ` +
    `${missing} ${missing === 1 ? 'was' : 'were'} not completed or could not be verified, so please check ${missing === 1 ? 'it' : 'them'}.`;
}

/** Classifies a returned result of a tool that declares a receipt. */
export function receiptOutcome(receipt: ToolReceipt, input: unknown, result: unknown): ReceiptOutcome {
  const unchanged: ReceiptOutcome = { kind: 'unchanged' };
  if (!isRecord(result)) return unchanged;
  const args = isRecord(input) ? input : {};
  const unconfirmed = (): ReceiptOutcome => unconfirmedOutcome(receipt, args);
  if (result.changed === false || result.updated === false || result.unchanged === true ||
      result.replayed === true || result.duplicate === true || result.noop === true ||
      result.alreadyPosted === true || result.alreadyAdded === true || result.created === false ||
      result.needsDetails === true) {
    return unchanged;
  }
  const items = Array.isArray(result.items) && result.items.length > 0 && result.items.every(isRecord)
    ? result.items as Record<string, unknown>[] : undefined;
  if (items) {
    const completed = items.filter(item => statusOf(item.status) === 'completed');
    if (completed.length === 0) {
      return items.some(item => UNCONFIRMED_STATUSES.has(statusOf(item.status) ?? '')) ? unconfirmed() : unchanged;
    }
    if (completed.length < items.length) return { kind: 'unconfirmed', confirmation: mixedBatchConfirmation(items, completed) };
  } else {
    const status = statusOf(result.status);
    if (status !== undefined) {
      if (UNCONFIRMED_STATUSES.has(status)) return unconfirmed();
      if (NO_CHANGE_STATUSES.has(status) || NO_CHANGE_PREFIX.test(status)) return unchanged;
    }
  }
  // A vault write that produced no commit found the change already there.
  if (result.commit === null) return unchanged;
  let text: string | undefined;
  try { text = receipt.changed(result, args)?.trim(); }
  // A result the declaration cannot read is not a positive signal; the write may still have happened.
  catch { return unconfirmed(); }
  return text ? { kind: 'changed', confirmation: text } : unchanged;
}

/** What Jarvis says about an attempt whose outcome is unknown (a timeout, an abort or an unexpected failure). */
export function unconfirmedOutcome(receipt: ToolReceipt, input: unknown): Extract<ReceiptOutcome, { kind: 'unconfirmed' }> {
  return { kind: 'unconfirmed', confirmation: unconfirmedText(intentOf(receipt, input)) };
}
