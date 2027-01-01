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

/**
 * Canonical categories for non-throwing tool result `status` strings.
 * Every status returned by a backend tool must map to one of these seven categories.
 */
export type ResultStatusCategory =
  | 'done_with_proof'
  | 'unchanged'
  | 'requested_or_queued'
  | 'awaiting_confirmation'
  | 'partial'
  | 'unverified'
  | 'not_done';

/** A confirmation line is one bullet in a notification, so a single line always fits the 1,500-character message. */
export const MAX_ACTION_CONFIRMATION_CHARACTERS = 600;

/** Positive completion statuses. A status string alone never proves a change without a tool-declared receipt or handler. */
const DONE_STATUSES: ReadonlySet<string> = new Set([
  'completed', 'complete', 'committed', 'saved', 'created', 'updated', 'deleted', 'written', 'closed', 'reopened',
  'merged', 'commented', 'reviewed', 'archived', 'applied', 'added', 'sent', 'stored', 'uploaded', 'done', 'ok',
  'approved', 'ready', 'ended', 'linked', 'changed', 'matched', 'available', 'claimed', 'answering',
]);
/** Statuses that say nothing changed because the target already matched or was already handled. */
const UNCHANGED_STATUSES: ReadonlySet<string> = new Set([
  'unchanged', 'no_change', 'noop', 'already_exists', 'already_applied', 'already_deleted', 'already_done',
  'already_closed', 'already_open', 'existing', 'duplicate', 'replayed', 'skipped', 'none', 'ignored', 'no_offer', 'stale',
  // Live's answer to a stop when no call was running: nothing was stopped and nothing changed. It says nothing about the device.
  'nothing_running',
]);
/** Statuses that say work was requested, queued or started, not finished. */
const REQUESTED_OR_QUEUED_STATUSES: ReadonlySet<string> = new Set([
  'requested', 'queued', 'pending', 'dispatched', 'rerun_requested', 'accepted', 'running', 'building', 'pausing',
  // A Voice correction the provider answered: it was handed over, and that does not say the answer used it.
  'delivered',
  // A spoken control request passed to PI because one control action could not do it.
  'handed_to_pi',
  // Live's own close of an orphaned session that Foundry has not confirmed yet: asked for, not known to be over.
  'closing',
]);
/** Statuses that ask the owner for confirmation, consent, choice or more information before acting. */
const AWAITING_CONFIRMATION_STATUSES: ReadonlySet<string> = new Set([
  'choose_attachment', 'unanswered',
]);
/** Statuses that say only part of the work succeeded. */
const PARTIAL_STATUSES: ReadonlySet<string> = new Set(['partial', 'degraded']);
/**
 * Statuses that say a change was attempted and may have happened without proof. A bare `stopped` is one of them: it is also what a
 * reminder answer returns when nothing completed, so the word proves nothing. Only `confirmsScrollStop` makes it a stop.
 */
const UNVERIFIED_STATUSES: ReadonlySet<string> = new Set([
  'unverified', 'opened_unverified', 'unknown', 'interrupted', 'unconfirmed', 'stopped',
  // A Voice call cut off after its request went out: an effect may already exist.
  'interrupted_after_dispatch',
]);
/** Statuses that say the action or read definitely did not succeed. */
const NOT_DONE_STATUSES: ReadonlySet<string> = new Set([
  'conflict', 'cancelled', 'canceled', 'declined', 'rejected', 'refused', 'blocked', 'unavailable',
  'failed', 'failure', 'timeout', 'error', 'not_attempted', 'not_found', 'not_complete', 'not_completed', 'mismatch', 'down',
  'daily_limit', 'limit', 'invalid_range', 'session_missing', 'too_large', 'no_text', 'unreadable',
  'unsupported', 'not_configured', 'unsafe_content', 'label_failed', 'not_stopped',
  // What the Voice relay hands the model when it refuses or cancels a call before anything ran, and a Voice correction no turn took.
  'cancelled_before_dispatch', 'refused_ambiguous', 'transcription_unavailable', 'uncorrelated_turn', 'typed_answer_only', 'invalid_arguments', 'too_late',
  // What a Live call's handshake answers when it refuses the device (`denied`) or hands it to the existing Realtime path
  // (`fallback`). Neither means a Live call exists. Only a Live door returns `status: 'fallback'`: elsewhere the word is an `outcome` or a source.
  'denied', 'fallback',
]);

const ALREADY_PREFIX = /^already_/u;
const PENDING_PREFIX = /^pending_/u;
const AWAITING_OR_NEEDS_PREFIX = /^(?:needs_|awaiting_)/u;

export const normalizeResultStatus = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value.trim().replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase().replace(/[\s-]+/gu, '_')
    : undefined;

/** Maps a tool result `status` string to its canonical category, or undefined if unrecognized. */
export function classifyResultStatus(value: unknown): ResultStatusCategory | undefined {
  const status = normalizeResultStatus(value);
  if (!status) return undefined;
  if (PARTIAL_STATUSES.has(status)) return 'partial';
  if (UNVERIFIED_STATUSES.has(status)) return 'unverified';
  if (AWAITING_CONFIRMATION_STATUSES.has(status) || AWAITING_OR_NEEDS_PREFIX.test(status)) return 'awaiting_confirmation';
  if (REQUESTED_OR_QUEUED_STATUSES.has(status) || PENDING_PREFIX.test(status)) return 'requested_or_queued';
  if (UNCHANGED_STATUSES.has(status) || ALREADY_PREFIX.test(status)) return 'unchanged';
  if (NOT_DONE_STATUSES.has(status)) return 'not_done';
  if (DONE_STATUSES.has(status)) return 'done_with_proof';
  return undefined;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/**
 * True only for the app's confirmed receipt of a continuous-scroll stop: `stopped` with the shared tab, the motion that ended on that
 * same tab and the stop command it answered. A `stopped` that lacks any of them, or names a motion on another tab, is not one.
 */
export function confirmsScrollStop(result: Record<string, unknown>): boolean {
  if (normalizeResultStatus(result.status) !== 'stopped') return false;
  const { outcome } = result;
  if (!isRecord(outcome) || outcome.stopped !== true) return false;
  const { tabId, motion, stopId } = outcome;
  return isText(tabId) && isText(stopId) && isRecord(motion) &&
    isText(motion.workspaceSessionId) && isText(motion.motionId) && motion.tabId === tabId;
}

/** The category of a whole result: its status, except that a matching scroll-stop receipt is proof where a bare `stopped` is not. */
export function classifyResult(result: Record<string, unknown>): ResultStatusCategory | undefined {
  return confirmsScrollStop(result) ? 'done_with_proof' : classifyResultStatus(result.status);
}

/** True when a result's own typed fields say it is not the whole of what was asked, whatever the tool is about. */
export function saysSomethingIsMissing(result: unknown): boolean {
  if (!isRecord(result)) return false;
  const flagged = ['partial', 'truncated', 'hasMore', 'mayHaveMore', 'incomplete', 'incompleteResults', 'unavailable', 'limited']
    .some(key => result[key] === true) || result.complete === false;
  const listed = ['nextCursor', 'nextPageToken', 'omitted', 'notInView', 'unavailableDates', 'incompleteHourlyDates', 'overdueNotListed']
    .some(key => { const value = result[key]; return Array.isArray(value) ? value.length > 0 : Boolean(value); });
  return flagged || listed || result.status === 'partial' || (isRecord(result.source) && result.source.status === 'partial');
}

/** True when a returned object carries an explicit flag saying no new write happened. */
export function hasNoChangeFlag(result: Record<string, unknown>): boolean {
  return result.changed === false || result.updated === false || result.saved === false ||
    result.intakeLogged === false || result.unchanged === true || result.replayed === true ||
    result.duplicate === true || result.noop === true || result.alreadyPosted === true ||
    result.alreadyAdded === true || (result.created === false && result.changed !== true) ||
    result.needsDetails === true;
}

const isUnconfirmedStatus = (value: unknown): boolean => {
  const category = classifyResultStatus(value);
  return category === 'partial' || category === 'unverified';
};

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
  const items = Array.isArray(result.items) && result.items.length > 0 && result.items.every(isRecord)
    ? result.items as Record<string, unknown>[] : undefined;
  if (hasNoChangeFlag(result)) {
    // A repeat of a write whose outcome is unknown is still unknown.
    return result.replayed === true && (items?.some(item => isUnconfirmedStatus(item.status)) ||
      isUnconfirmedStatus(result.status)) ? unconfirmed() : unchanged;
  }
  if (items) {
    const completed = items.filter(item => normalizeResultStatus(item.status) === 'completed');
    if (completed.length === 0) {
      return items.some(item => isUnconfirmedStatus(item.status)) ? unconfirmed() : unchanged;
    }
    if (completed.length < items.length) return { kind: 'unconfirmed', confirmation: mixedBatchConfirmation(items, completed) };
  } else {
    const category = classifyResult(result);
    if (category === 'partial' || category === 'unverified') return unconfirmed();
    if (category === 'unchanged' || category === 'requested_or_queued' ||
        category === 'awaiting_confirmation' || category === 'not_done') {
      return unchanged;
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
