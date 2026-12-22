import type { GmailSession } from './api-client.js';
import { digest, fault, MailFault, OwnLimit, throttleSeconds } from './mail-session.js';

/** A wait that the signal can cut short. Uses the global timer so tests can drive it. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** One pause per owner and mailbox after Google throttles, shared by every Mail read route. Never retried automatically. */
export function createCooldown(owner: string) {
  const until = new Map<string, number>();
  const key = (account: string) => digest('mail-cooldown', owner.toLowerCase(), account);
  return {
    /** Throws a 429 with the seconds left while the mailbox is paused. */
    check(account: string) {
      const remaining = (until.get(key(account)) ?? 0) - Date.now();
      if (remaining > 0) throw new MailFault(429, 'throttled', false, Math.ceil(remaining / 1000));
    },
    /** Pauses the mailbox when `error` is a throttle, for the wait Google asked for. Returns the error unchanged. */
    trip(account: string, error: unknown) {
      const failure = fault(error);
      if (failure.code === 429 && failure.reason === 'throttled' && !(failure instanceof OwnLimit)) {
        if (until.size >= 16) until.delete(until.keys().next().value!);
        until.set(key(account), Date.now() + (failure.retryAfterSeconds || throttleSeconds) * 1000);
      }
      return error;
    },
  };
}

/** At most `concurrency` calls at once and one start per `gapMs` for a 40-unit call (more for heavier calls), across every request. */
export function createLimiter(concurrency: number, gapMs: number) {
  let active = 0;
  let next = 0;
  const waiting = new Set<() => void>();
  function release() {
    const waiter = waiting.values().next().value;
    if (waiter) { waiting.delete(waiter); waiter(); } else active--;
  }
  async function acquire(signal: AbortSignal, weight: number) {
    signal.throwIfAborted();
    if (active < concurrency) active++;
    else await new Promise<void>((resolve, reject) => {
      const grant = () => { signal.removeEventListener('abort', abort); resolve(); };
      const abort = () => { waiting.delete(grant); reject(signal.reason); };
      waiting.add(grant);
      signal.addEventListener('abort', abort, { once: true });
    });
    const now = Date.now();
    const wait = Math.max(0, next - now);
    next = Math.max(next, now) + gapMs * weight;
    if (wait) {
      try { await pause(wait, signal); }
      catch (error) { release(); throw error; }
    }
  }
  return async function limited<T>(signal: AbortSignal, task: () => Promise<T>, weight = 1): Promise<T> {
    await acquire(signal, weight);
    try { return await task(); }
    finally { release(); }
  };
}

/** Gmail quota units for one call, from the documented per-method table. Anything not listed counts 5. */
export function quotaUnits(path: string, method = 'GET'): number {
  const [route = '', query = ''] = path.split('?');
  const [kind, id, action] = route.split('/').filter(Boolean);
  const format = new URLSearchParams(query).get('format') ?? 'full';
  const full = format === 'full' || format === 'raw';
  switch (kind) {
    case 'threads':
      if (!id) return 10;
      if (method === 'GET') return full ? 120 : 40;
      return action === 'trash' || method === 'DELETE' ? 20 : 10;
    case 'messages':
      if (!id) return method === 'GET' ? 5 : 25;
      if (id === 'send') return 100;
      if (method === 'GET') return action === 'attachments' ? 20 : full ? 60 : 20;
      return action === 'trash' ? 20 : method === 'DELETE' ? 10 : 5;
    case 'drafts':
      if (id === 'send' || action === 'send') return 100;
      if (!id) return method === 'GET' ? 5 : 10;
      return method === 'GET' ? (full ? 60 : 20) : method === 'DELETE' ? 10 : 15;
    case 'history': return 2;
    case 'profile': return 1;
    case 'labels': case 'settings': return method === 'GET' ? 1 : 5;
    default: return 5;
  }
}

/** What one request spent against Gmail, for diagnostics. */
export interface Tally { calls: number; units: number; budget: boolean }
export const newTally = (): Tally => ({ calls: 0, units: 0, budget: false });

export type Lane = 'list' | 'read' | 'write' | 'sync';
const gmailUnitsPerMinute = 6000;

/**
 * Gmail gives one user 6,000 quota units a minute across every caller. This replica spends at most 80% of it and keeps
 * a share for the explicit reader: lists stop at 50% of the minute, a reader may use the rest, and writes are always
 * charged but never refused. The mirror's background reads (`sync`) stop at 30% so browsing and Undo never wait for a
 * backfill. A refused call spends nothing and carries the seconds until the minute has room.
 */
export function createQuota(perMinute = gmailUnitsPerMinute * 0.8, listUnits = gmailUnitsPerMinute * 0.5, syncUnits = gmailUnitsPerMinute * 0.3) {
  const window = 60_000;
  const spent: { at: number; units: number }[] = [];
  function take(lane: Lane, units: number): number {
    const now = Date.now();
    while (spent[0] && spent[0].at <= now - window) spent.shift();
    if (lane !== 'write') {
      const cap = lane === 'list' ? listUnits : lane === 'sync' ? syncUnits : perMinute;
      let total = spent.reduce((sum, entry) => sum + entry.units, 0);
      if (total + units > cap) {
        for (const entry of spent) {
          total -= entry.units;
          if (total + units <= cap) return Math.max(1, Math.ceil((entry.at + window - now) / 1000));
        }
        return window / 1000;
      }
    }
    spent.push({ at: now, units });
    return 0;
  }
  return {
    take,
    /** The session with every call charged to `lane` first. Throws an `OwnLimit` before Gmail is called when the lane is full. */
    meter(session: GmailSession, lane: Lane, tally?: Tally): GmailSession {
      return { ...session, call: (path, options) => {
        const units = quotaUnits(path, options?.method);
        const wait = take(lane, units);
        if (tally) { tally.budget ||= wait > 0; if (!wait) { tally.calls++; tally.units += units; } }
        if (wait) return Promise.reject(new OwnLimit(wait));
        return session.call(path, options);
      } };
    },
  };
}
export type Quota = ReturnType<typeof createQuota>;
