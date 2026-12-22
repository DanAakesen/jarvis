import { createHash } from 'node:crypto';
import type { EventPriority } from './types.js';

/** The first half identifies the ranking inputs. Older releases either stored a bare digest or left the column alone. */
export function rankingPrefix(context: { text: string; fingerprint?: string }) {
  return 'p0:' + createHash('sha256').update(context.fingerprint ?? context.text).digest('hex').slice(0, 29);
}

/** Keep the ASCII encoding in sync with SQL peekWindow. An older writer may replace any score field but leave the stamp. */
export function scoreStamp(prefix: string, priority: EventPriority) {
  const values = [priority.scoredAt.getTime(), priority.method, priority.score, priority.policyVersion, priority.reasons.join(',')];
  return prefix + createHash('sha256').update(values.join('|')).digest('hex').slice(0, 32);
}

export function matchesRanking(prefix: string | null | undefined, priority: EventPriority): boolean {
  return !!prefix && priority.contextHash === scoreStamp(prefix, priority);
}

/** A fallback may be retried after five minutes. Until then it only orders events. */
export function dueForRescore(priority: EventPriority, now: Date): boolean {
  return priority.method === 'fallback' && now.getTime() - priority.scoredAt.getTime() >= 5 * 60_000;
}
