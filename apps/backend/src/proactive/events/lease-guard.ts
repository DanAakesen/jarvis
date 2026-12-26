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
  // Names a renewal that never answered may have given a claim. The row holds one of them or the name known before.
  const doubted = new Map<string, Date[]>();
  const remember = (events: QueuedEvent[]) => {
    for (const event of events) if (event.leaseToken) tokens.set(event.id, event.leaseToken);
    return events;
  };
  const claimed = (events: QueuedEvent[]) => {
    for (const event of events) taken.add(event.id);
    return remember(events);
  };
  const leases = (ids: readonly string[]) => new Map(ids.flatMap(id => tokens.has(id) ? [[id, tokens.get(id)!] as const] : []));
  /** Writes under the known names, then again under each doubted one: the store changes a row only for the name it holds. */
  const named = async (ids: readonly string[], write: (some: readonly string[], names: ReadonlyMap<string, Date>) => Promise<void>) => {
    await write(ids, leases(ids));
    for (let round = 0; ; round += 1) {
      const names = new Map(ids.flatMap(id => {
        const name = doubted.get(id)?.[round];
        return name ? [[id, name] as const] : [];
      }));
      if (names.size === 0) return;
      await write([...names.keys()], names);
    }
  };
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
    settle: (settlements, now, given) => inTurn(() => given ? queue.settle(settlements, now, given)
      : named(settlements.map(({ id }) => id),
        (some, names) => queue.settle(settlements.filter(({ id }) => some.includes(id)), now, names))),
    retryLater: (ids, retryAt, reason, receipt, noticeWakeId, given, now) => inTurn(() => given
      ? queue.retryLater(ids, retryAt, reason, receipt, noticeWakeId, given, now)
      : named(ids, (some, names) => queue.retryLater(some, retryAt, reason, receipt, noticeWakeId, names, now))),
    renew: (now, leaseMs) => inTurn(async () => {
      let asked = new Map([...taken].flatMap(id => closed.has(id) ? [] : [[id, tokens.get(id)!] as const]));
      for (let round = 0; asked.size > 0; round += 1) {
        const renewed = await queue.renewClaims(now, leaseMs, asked).catch((error: unknown) => {
          // It may have renamed any of these claims before its answer was lost.
          const name = new Date(now.getTime() + leaseMs);
          for (const id of asked.keys()) doubted.set(id, [...(doubted.get(id) ?? []), name]);
          throw error;
        });
        const again = new Map<string, Date>();
        for (const [id, token] of asked) {
          const next = renewed.get(id);
          if (next === undefined) {
            const name = doubted.get(id)?.[round];
            if (name) again.set(id, name);
            continue;
          }
          doubted.delete(id);
          if (next) tokens.set(id, next);
          // Processed while the claim still held, by this worker or a newer version of the event, so nobody else took it.
          else if (token > now) closed.add(id);
        }
        asked = again;
      }
    }),
    held: (events, now) => claimsHeld(
      events.flatMap(event => closed.has(event.id) ? [] : [{ leaseToken: tokens.get(event.id) ?? event.leaseToken }]), now),
  };
  // Every other method stays the store's own.
  return Object.assign(Object.create(queue) as EventQueueStore, guarded) as HeldClaims;
}
