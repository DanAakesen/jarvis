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
 * Names, on every settle and retry, the claim this worker saw on the row: only a claim it took. The
 * store changes a claimed row only for that name, so a worker whose claim was taken again changes nothing of its successor's.
 * Use one per run: a call that lands after its run ended must not learn a later run's claims.
 */
export function holdingClaims(queue: EventQueueStore): HeldClaims {
  const peeked = new Map<string, Date>();
  const owners = new Map<string, string>();
  const deadlines = new Map<string, Date>();
  const closed = new Set<string>();
  const lost = new Set<string>();
  const claimed = (events: QueuedEvent[]) => {
    for (const event of events) {
      if (!event.claimId || !event.leaseToken) throw new Error('Missing event claim identity');
      closed.delete(event.id);
      lost.delete(event.id);
      peeked.delete(event.id);
      owners.set(event.id, event.claimId);
      deadlines.set(event.id, event.leaseToken);
    }
    return events;
  };
  // Serialize writes so that a late renewal cannot replace a newer deadline.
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
      // Seeing an expired claim grants no authority over a concurrent renewal.
      for (const event of events) peeked.set(event.id, args[0]);
      return events.map(event => {
        const view = { ...event };
        delete view.claimId;
        return view;
      });
    },
    claim: async (...args) => claimed(await queue.claim(...args)),
    claimIds: async (...args) => claimed(await queue.claimIds(...args)),
    settle: (settlements, now, given) => inTurn(() => queue.settle(settlements, now, given ?? owners)),
    retryLater: (ids, retryAt, reason, receipt, noticeWakeId, given, now) => inTurn(() =>
      queue.retryLater(ids, retryAt, reason, receipt, noticeWakeId, given ?? owners,
        now ?? (ids.length && ids.every(id => peeked.has(id))
          ? new Date(Math.min(...ids.map(id => peeked.get(id)!.getTime()))) : undefined))),
    renew: (now, leaseMs) => inTurn(async () => {
      const asked = new Map([...deadlines.keys()].filter(id => !closed.has(id) && !lost.has(id)).map(id => [id, owners.get(id)!]));
      if (!asked.size) return;
      // A lost reply leaves the same owner and the last confirmed deadline. Retry by owner, never by a predicted date.
      const renewed = await queue.renewClaims(now, leaseMs, asked);
      for (const id of asked.keys()) {
        const next = renewed.get(id);
        if (next === undefined) lost.add(id);
        else if (next === null) closed.add(id);
        else deadlines.set(id, next);
      }
    }),
    held: (events, now) => events.every(event => !!event.claimId && owners.get(event.id) === event.claimId &&
      !lost.has(event.id) && (closed.has(event.id) ? deadlines.get(event.id)! > now : claimsHeld([{ leaseToken: deadlines.get(event.id) }], now))),
  };
  // Every other method stays the store's own.
  return Object.assign(Object.create(queue) as EventQueueStore, guarded) as HeldClaims;
}
