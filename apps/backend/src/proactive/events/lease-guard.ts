import type { EventQueueStore } from './event-queue.js';
import type { QueuedEvent } from './types.js';

/** A worker starts no further effect this close to the end of its claim, so the effect lands while the claim still holds. */
export const CLAIM_MARGIN_MS = 30_000;

/** True while every claim on these events has time left, so no other worker can hold one of them. */
export const claimsHeld = (events: readonly Pick<QueuedEvent, 'leaseToken'>[], now: Date): boolean =>
  events.every(event => !event.leaseToken || event.leaseToken.getTime() - now.getTime() > CLAIM_MARGIN_MS);

export interface HeldClaims extends EventQueueStore {
  /** Extends every claim this worker took and has not closed. One that ran out stays lost. */
  renew(now: Date, leaseMs: number): Promise<void>;
  /** As `claimsHeld`, against the claim this worker now has on each event. One it closed in time counts as held. */
  held(events: readonly QueuedEvent[], now: Date): boolean;
}

/**
 * Names, on every settle and retry, the claim this worker saw on the row: the one it took, or the run-out one it read. The
 * store changes a claimed row only for that name, so a worker whose claim was taken again changes nothing of its successor's.
 * Use one per run: a call that lands after its run ended must not learn a later run's claims.
 */
export function holdingClaims(queue: EventQueueStore): HeldClaims {
  const tokens = new Map<string, Date>();
  const taken = new Set<string>();
  const closed = new Set<string>();
  const remember = (events: QueuedEvent[]) => {
    for (const event of events) if (event.leaseToken) tokens.set(event.id, event.leaseToken);
    return events;
  };
  const claimed = (events: QueuedEvent[]) => {
    for (const event of events) taken.add(event.id);
    return remember(events);
  };
  const leases = (ids: readonly string[]) => new Map(ids.flatMap(id => tokens.has(id) ? [[id, tokens.get(id)!] as const] : []));
  // A renewal changes the name of a claim, so it never runs beside a settle or retry that uses the old one.
  let tail: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => undefined);
    return result;
  };
  type Guarded = 'peekDue' | 'claim' | 'claimIds' | 'settle' | 'retryLater' | 'renew' | 'held';
  const guarded: Pick<HeldClaims, Guarded> = {
    peekDue: async (...args) => {
      const events = await queue.peekDue(...args);
      // Reading never replaces the name of a claim this worker took itself.
      remember(events.filter(event => !tokens.has(event.id)));
      return events;
    },
    claim: async (...args) => claimed(await queue.claim(...args)),
    claimIds: async (...args) => claimed(await queue.claimIds(...args)),
    settle: (settlements, now, given) =>
      inTurn(() => queue.settle(settlements, now, given ?? leases(settlements.map(({ id }) => id)))),
    retryLater: (ids, retryAt, reason, receipt, noticeWakeId, given, now) =>
      inTurn(() => queue.retryLater(ids, retryAt, reason, receipt, noticeWakeId, given ?? leases(ids), now)),
    renew: (now, leaseMs) => inTurn(async () => {
      const mine = new Map([...taken].flatMap(id => closed.has(id) ? [] : [[id, tokens.get(id)!] as const]));
      if (mine.size === 0) return;
      const renewed = await queue.renewClaims(now, leaseMs, mine);
      for (const [id, token] of mine) {
        const next = renewed.get(id);
        if (next) tokens.set(id, next);
        // Processed while the claim still held, by this worker or a newer version of the event, so nobody else took it.
        else if (next === null && token > now) closed.add(id);
      }
    }),
    held: (events, now) => claimsHeld(
      events.flatMap(event => closed.has(event.id) ? [] : [{ leaseToken: tokens.get(event.id) ?? event.leaseToken }]), now),
  };
  // Every other method stays the store's own.
  return Object.assign(Object.create(queue) as EventQueueStore, guarded) as HeldClaims;
}
