import type { EventQueueStore } from './event-queue.js';
import type { QueuedEvent } from './types.js';

/** A worker starts no further effect this close to the end of its claim, so the effect lands while the claim still holds. */
export const CLAIM_MARGIN_MS = 30_000;

/** True while every claim on these events has time left, so no other worker can hold one of them. */
export const claimsHeld = (events: readonly QueuedEvent[], now: Date): boolean =>
  events.every(event => !event.leaseToken || event.leaseToken.getTime() - now.getTime() > CLAIM_MARGIN_MS);

/**
 * Names each claim on its later settle and retry, so a worker whose claim expired and was taken again changes nothing of its
 * successor's. Call `releaseHeld` when a new run starts and no earlier claim is still in use.
 */
export function holdingClaims(queue: EventQueueStore): EventQueueStore & { releaseHeld(): void } {
  const held = new Map<string, Date>();
  const remember = (events: QueuedEvent[]) => {
    for (const event of events) if (event.leaseToken) held.set(event.id, event.leaseToken);
    return events;
  };
  const leases = (ids: readonly string[]) => {
    const named = new Map(ids.flatMap(id => held.has(id) ? [[id, held.get(id)!] as const] : []));
    return named.size ? named : undefined;
  };
  const guarded: Pick<EventQueueStore, 'claim' | 'claimIds' | 'settle' | 'retryLater'> & { releaseHeld(): void } = {
    releaseHeld: () => held.clear(),
    claim: async (...args) => remember(await queue.claim(...args)),
    claimIds: async (...args) => remember(await queue.claimIds(...args)),
    settle: (settlements, now, given) => {
      const named = given ?? leases(settlements.map(({ id }) => id));
      return named ? queue.settle(settlements, now, named) : queue.settle(settlements, now);
    },
    retryLater: (ids, retryAt, reason, receipt, noticeWakeId, given) => {
      const named = given ?? leases(ids);
      return named ? queue.retryLater(ids, retryAt, reason, receipt, noticeWakeId, named)
        : queue.retryLater(ids, retryAt, reason, receipt, noticeWakeId);
    },
  };
  // Every other method stays the store's own.
  return Object.assign(Object.create(queue) as EventQueueStore, guarded);
}
