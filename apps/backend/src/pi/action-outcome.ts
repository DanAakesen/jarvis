import { shouldRedact } from '../vault/index.js';

/**
 * A tool that fails throws (a `ToolRefusal` or `ToolFailure`) and never reaches this module. A result that is returned can still say
 * that nothing changed: a conflict, an approval that is still pending, a replay or an idempotent no-op. A background action receipt
 * promises "this changed", so only a result that confirms a change may produce one.
 */
export type DurableChange =
  | { readonly changed: true; readonly confirmation: string }
  | { readonly changed: false };

/** A confirmation line is one bullet in a notification, so a single line always fits the 1,500-character message. */
export const MAX_ACTION_CONFIRMATION_CHARACTERS = 600;

/** Statuses a tool returns, without throwing, when it did not make the change. */
const NO_CHANGE_STATUSES: ReadonlySet<string> = new Set([
  'conflict', 'cancelled', 'canceled', 'declined', 'rejected', 'refused', 'blocked', 'unavailable',
  'unverified', 'partial', 'failed', 'failure', 'error', 'not_attempted', 'not_found', 'skipped', 'stale', 'mismatch',
  'unchanged', 'no_change', 'noop', 'already_exists', 'already_applied', 'already_deleted', 'already_done', 'existing',
  'duplicate', 'replayed', 'none',
]);
const NO_CHANGE_PREFIX = /^(?:needs_|awaiting_|pending_)/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const statusOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/gu, '_') : undefined;

export function boundedConfirmation(text: string): string {
  const characters = Array.from(text.trim());
  return characters.length <= MAX_ACTION_CONFIRMATION_CHARACTERS
    ? characters.join('')
    : `${characters.slice(0, MAX_ACTION_CONFIRMATION_CHARACTERS - 1).join('').trimEnd()}…`;
}

function titleOf(item: Record<string, unknown>): string | undefined {
  const raw = item.summary ?? item.title;
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!clean || shouldRedact(clean)) return undefined;
  const characters = Array.from(clean);
  return characters.length > 80 ? `${characters.slice(0, 79).join('')}…` : clean;
}

/** The confirmation of a batch where only some items went through: it names the ones that did, so the others are not implied. */
function mixedBatchConfirmation(items: readonly Record<string, unknown>[], completed: readonly Record<string, unknown>[]): string {
  const named = completed.flatMap(item => titleOf(item) ?? []).slice(0, 5);
  const unnamed = completed.length - named.length;
  const list = named.length === 0 ? '' : `: ${named.map(title => `"${title}"`).join(', ')}${unnamed > 0 ? ` and ${unnamed} more` : ''}`;
  const missing = items.length - completed.length;
  return `${completed.length} of ${items.length} requested changes were completed${list}. ` +
    `${missing} ${missing === 1 ? 'was' : 'were'} not completed or could not be verified; check ${missing === 1 ? 'it' : 'them'} before trying again.`;
}

/**
 * Whether a returned tool result is a confirmed durable change, and the confirmation to record for it. A result this module does not
 * recognise as a non-change counts as a change, because a failed write throws.
 */
export function durableChange(result: unknown, confirmation: string): DurableChange {
  if (!isRecord(result)) return { changed: true, confirmation };
  if (result.changed === false || result.updated === false || result.unchanged === true ||
      result.replayed === true || result.duplicate === true || result.noop === true) {
    return { changed: false };
  }
  const items = Array.isArray(result.items) && result.items.length > 0 && result.items.every(isRecord)
    ? result.items as Record<string, unknown>[] : undefined;
  if (items) {
    const completed = items.filter(item => statusOf(item.status) === 'completed');
    if (completed.length === 0) return { changed: false };
    if (completed.length < items.length) return { changed: true, confirmation: mixedBatchConfirmation(items, completed) };
  } else {
    const status = statusOf(result.status);
    if (status !== undefined && (NO_CHANGE_STATUSES.has(status) || NO_CHANGE_PREFIX.test(status))) return { changed: false };
  }
  // A vault write that produced no commit found the change already there.
  if (result.commit === null) return { changed: false };
  return { changed: true, confirmation };
}
