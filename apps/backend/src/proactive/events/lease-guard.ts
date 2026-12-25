import type { EventQueueStore } from './event-queue.js';
import type { QueuedEvent } from './types.js';

/** A worker starts no further effect this close to the end of its claim, so the effect lands while the claim still holds. */
export const CLAIM_MARGIN_MS = 30_000;

/** True while every claim on these events has time left, so no other worker can hold one of them. */
export const claimsHeld = (events: readonly QueuedEvent[], now: Date): boolean =>
  events.every(event => !event.leaseToken || event.leaseToken.getTime() - now.getTime() > CLAIM_MARGIN_MS);

/**
 * Names, on every settle and retry, the claim this worker saw on the row: the one it took, or the run-out one it read. The
 * store changes a claimed row only for that name, so a worker whose claim was taken again changes nothing of its successor's.
 * Use one per run: a call that lands after its run ended must not learn a later run's claims.
 */
export function holdingClaims(queue: EventQueueStore): EventQueueStore {
  const held = new Map<string, Date>();
  const remember = (events: QueuedEvent[]) => {
    for (const event of events) if (event.leaseToken) held.set(event.id, event.leaseToken);
    return events;
  };
  const leases = (ids: readonly string[]) => new Map(ids.flatMap(id => held.has(id) ? [[id, held.get(id)!] as const] : []));
  const guarded: Pick<EventQueueStore, 'peekDue' | 'claim' | 'claimIds' | 'settle' | 'retryLater'> = {
    peekDue: async (...args) => {
      const events = await queue.peekDue(...args);
      // Reading never replaces the name of a claim this worker took itself.
      remember(events.filter(event => !held.has(event.id)));
      return events;
    },
    claim: async (...args) => remember(await queue.claim(...args)),
    claimIds: async (...args) => remember(await queue.claimIds(...args)),
    settle: (settlements, now, given) => queue.settle(settlements, now, given ?? leases(settlements.map(({ id }) => id))),
    retryLater: (ids, retryAt, reason, receipt, noticeWakeId, given, now) =>
      queue.retryLater(ids, retryAt, reason, receipt, noticeWakeId, given ?? leases(ids), now),
  };
  // Every other method stays the store's own.
  return Object.assign(Object.create(queue) as EventQueueStore, guarded);
}
