import { MailError, partial, type Detail, type Label, type Page, type Thread } from "./mail-types.ts";

/**
 * What the Mail page may reuse instead of asking the service again, kept for the life of the app window and shared by every
 * Mail page this window opens, so leaving Mail and coming back does not repeat the reads. Everything is keyed by account, so
 * nothing crosses accounts; a mutation, an account change or a sign-out drops it. It also joins reads of the same view that
 * are already in flight and holds off further reads after a failure (a cooldown that a manual Retry also respects).
 * Opened conversations are kept the same way, in memory only (never written to disk), a few at a time and only for seconds, and
 * only ever shown for the revision the list holds for that conversation.
 */
export type Copy = { items: Thread[]; nextCursor: string | null; syncCursor: string | null; fetchedAt: string | null; partial: boolean; at: number };

/** A copy this young is shown as it is, with no request. */
export const FRESH_MS = 20_000;
/** A manual refresh of a view read this recently is answered from that read. */
export const MANUAL_GAP_MS = 3_000;
/** A copy this old is not shown even to cover a failure. */
export const COPY_MS = 30 * 60_000;
const COPIES = 8;
/** Opened conversations kept in memory per account. */
const DETAILS = 8;
/** Conversations whose content failure is remembered per account. */
const BROKEN = 32;
const WHOLE = "*";
/** The hold key of one conversation's read. */
export const detailKey = (threadId: string) => "detail:" + threadId;

const seconds = (ms: number) => Math.min(300_000, Math.max(1_000, ms));
/** How long reads stop after a failure. `[ms, whole account]` or null when a failure says nothing about asking again. */
function holdFor(error: unknown): [number, boolean] | null {
  if (!(error instanceof MailError)) return [3_000, false];
  switch (error.code) {
    case "throttled": return [seconds(error.retryAfterMs ?? 30_000), true];
    case "scope": return [10_000, false];
    case "network": case "unavailable": case "server": return [3_000, false];
    default: return null;
  }
}

export function createMailCache(now: () => number = Date.now) {
  const copies = new Map<string, Map<string, Copy>>();
  const flights = new Map<string, Promise<Page>>();
  const holds = new Map<string, { until: number; error: unknown }>();
  const labelCopies = new Map<string, { items: Label[]; at: number }>();
  const labelFlights = new Map<string, Promise<Label[]>>();
  const generation = new Map<string, number>();
  const gen = (account: string) => generation.get(account) ?? 0;
  const details = new Map<string, Map<string, { detail: Detail; at: number }>>();
  const detailFlights = new Map<string, Promise<Detail>>();
  const dkey = (threadId: string, messageId?: string) => threadId + "|" + (messageId ?? "");
  // A conversation the service read and could not show whole, remembered per revision for the life of the window (memory only). It is not a pause:
  // it sets no hold, so no other conversation waits for it, and it is asked again only when the revision changes, after COPY_MS, or when the person asks.
  const broken = new Map<string, Map<string, { revision: string | undefined; error: MailError; at: number }>>();

  const api = {
    /**
     * What the last read of this conversation said when it was a content failure, while it is still true for `revision` (the one the list holds).
     * A row without a revision accepts only a young answer. Reopening or scrolling back is answered from this with no request.
     */
    contentFailure(account: string, threadId: string, revision: string | undefined): MailError | null {
      const own = broken.get(account), found = own?.get(threadId);
      if (!own || !found) return null;
      const age = now() - found.at;
      if (age >= COPY_MS || (revision === undefined ? age >= FRESH_MS : found.revision !== revision)) { own.delete(threadId); return null; }
      return found.error;
    },
    noteContentFailure(account: string, threadId: string, revision: string | undefined, error: MailError) {
      const own = broken.get(account) ?? new Map();
      broken.set(account, own);
      own.delete(threadId);
      own.set(threadId, { revision, error, at: now() });
      while (own.size > BROKEN) own.delete(own.keys().next().value!);
    },
    /** The person asked again, or the conversation was read whole: the memory of its failure goes. */
    clearContentFailure(account: string, threadId: string) { broken.get(account)?.delete(threadId); },
    /**
     * An opened conversation kept for a few seconds, only when its own revision is the one the list holds (a row without one
     * asks for nothing older than this). Nothing is written to disk; a mutation, an account change or a sign-out drops it.
     */
    detailCopy(account: string, threadId: string, messageId: string | undefined, revision: string | undefined): Detail | null {
      const found = details.get(account)?.get(dkey(threadId, messageId));
      if (!found) return null;
      if (now() - found.at >= FRESH_MS || (revision !== undefined && found.detail.thread.revision !== revision)) { details.get(account)!.delete(dkey(threadId, messageId)); return null; }
      return found.detail;
    },
    /** One read of a conversation. A caller that finds the same read in flight shares it (`fresh` starts its own, for after a change). A failure holds reads as a list failure does. */
    detail(account: string, threadId: string, messageId: string | undefined, load: () => Promise<Detail>, fresh = false): Promise<Detail> {
      const id = account + "|" + dkey(threadId, messageId);
      if (!fresh) { const flight = detailFlights.get(id); if (flight) return flight; }
      const start = gen(account);
      const promise: Promise<Detail> = load().then(detail => {
        if (gen(account) === start) {
          const own = details.get(account) ?? new Map<string, { detail: Detail; at: number }>();
          details.set(account, own);
          own.delete(dkey(threadId, messageId));
          own.set(dkey(threadId, messageId), { detail, at: now() });
          while (own.size > DETAILS) own.delete(own.keys().next().value!);
        }
        holds.delete(account + "|" + detailKey(threadId));
        api.clearContentFailure(account, threadId);
        return detail;
      }, error => { api.noteFailure(account, detailKey(threadId), error); throw error; }).finally(() => { if (detailFlights.get(id) === promise) detailFlights.delete(id); });
      detailFlights.set(id, promise);
      return promise;
    },
    /** The conversation was changed or read again by something else: its kept copy goes. */
    dropDetail(account: string, threadId: string) {
      const own = details.get(account);
      if (own) for (const k of [...own.keys()]) if (k.startsWith(threadId + "|")) own.delete(k);
    },
    copy(account: string, key: string): Copy | null {
      const found = copies.get(account)?.get(key);
      if (!found) return null;
      if (now() - found.at >= COPY_MS) { copies.get(account)!.delete(key); return null; }
      return found;
    },
    /** Time left before the view may be read again, with the failure that set it. The account-wide hold (a rate limit) counts for every view. */
    hold(account: string, key: string): { ms: number; error: unknown } | null {
      let best: { ms: number; error: unknown } | null = null;
      for (const id of [account + "|" + key, account + "|" + WHOLE]) {
        const h = holds.get(id);
        if (!h) continue;
        const ms = h.until - now();
        if (ms <= 0) { holds.delete(id); continue; }
        if (!best || ms > best.ms) best = { ms, error: h.error };
      }
      return best;
    },
    noteFailure(account: string, key: string, error: unknown) {
      const hold = holdFor(error);
      if (hold) holds.set(account + "|" + (hold[1] ? WHOLE : key), { until: now() + hold[0], error });
    },
    /** One read of a view. A caller that finds the same read in flight shares it (`fresh` starts its own, for after a change). */
    read(account: string, key: string, load: () => Promise<Page>, fresh = false): Promise<Page> {
      const id = account + "|" + key;
      if (!fresh) { const flight = flights.get(id); if (flight) return flight; }
      const start = gen(account);
      const promise: Promise<Page> = load().then(page => {
        // An answer that began before a change (an action, another account) is shown to its asker but not kept.
        if (gen(account) === start) api.put(account, key, page);
        holds.delete(id);
        return page;
      }, error => { api.noteFailure(account, key, error); throw error; }).finally(() => { if (flights.get(id) === promise) flights.delete(id); });
      flights.set(id, promise);
      return promise;
    },
    put(account: string, key: string, page: Page) {
      const own = copies.get(account) ?? new Map<string, Copy>();
      copies.set(account, own);
      own.delete(key);
      own.set(key, { items: page.items, nextCursor: page.nextCursor, syncCursor: page.syncCursor, fetchedAt: page.fetchedAt, partial: partial(page), at: now() });
      while (own.size > COPIES) own.delete(own.keys().next().value!);
    },
    drop(account: string, key: string) { copies.get(account)?.delete(key); },
    /** Something changed that the copies cannot know about. */
    forget(account: string) {
      generation.set(account, gen(account) + 1);
      copies.delete(account); labelCopies.delete(account); details.delete(account);
      for (const id of [...flights.keys()]) if (id.startsWith(account + "|")) flights.delete(id);
      for (const id of [...detailFlights.keys()]) if (id.startsWith(account + "|")) detailFlights.delete(id);
      labelFlights.delete(account);
    },
    /** One conversation changed and nothing else: the lists and counts go, with that conversation's kept copy; other opened conversations stay. */
    changed(account: string, threadId: string) {
      generation.set(account, gen(account) + 1);
      copies.delete(account); labelCopies.delete(account); labelFlights.delete(account);
      for (const id of [...flights.keys()]) if (id.startsWith(account + "|")) flights.delete(id);
      for (const id of [...detailFlights.keys()]) if (id.startsWith(account + "|" + threadId + "|")) detailFlights.delete(id);
      api.dropDetail(account, threadId);
    },
    /** Sign-out or another owner: nothing stays. */
    clear() { copies.clear(); flights.clear(); holds.clear(); labelCopies.clear(); labelFlights.clear(); generation.clear(); details.clear(); detailFlights.clear(); broken.clear(); },
    labels(account: string, load: () => Promise<Label[]>, reuse: boolean): Promise<Label[]> {
      const kept = labelCopies.get(account);
      if (reuse && kept && now() - kept.at < FRESH_MS) return Promise.resolve(kept.items);
      const flight = labelFlights.get(account);
      if (reuse && flight) return flight;
      const start = gen(account);
      const promise: Promise<Label[]> = load().then(items => { if (gen(account) === start) labelCopies.set(account, { items, at: now() }); return items; }).finally(() => { if (labelFlights.get(account) === promise) labelFlights.delete(account); });
      labelFlights.set(account, promise);
      return promise;
    },
  };
  return api;
}
export type MailCache = ReturnType<typeof createMailCache>;
