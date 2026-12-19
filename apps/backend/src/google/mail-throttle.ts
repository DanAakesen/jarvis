import { digest, fault, MailFault, ModelLimit, throttleSeconds } from './mail-session.js';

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
      if (failure.code === 429 && failure.reason === 'throttled' && !(failure instanceof ModelLimit)) {
        if (until.size >= 16) until.delete(until.keys().next().value!);
        until.set(key(account), Date.now() + (failure.retryAfterSeconds || throttleSeconds) * 1000);
      }
      return error;
    },
  };
}

/** At most `concurrency` calls at once and one start per `gapMs`, across every request, so Home and Mail together stay under Gmail's per-user quota. */
export function createLimiter(concurrency: number, gapMs: number) {
  let active = 0;
  let next = 0;
  const waiting = new Set<() => void>();
  function release() {
    const waiter = waiting.values().next().value;
    if (waiter) { waiting.delete(waiter); waiter(); } else active--;
  }
  async function acquire(signal: AbortSignal) {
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
    next = Math.max(next, now) + gapMs;
    if (wait) {
      try { await pause(wait, signal); }
      catch (error) { release(); throw error; }
    }
  }
  return async function limited<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    await acquire(signal);
    try { return await task(); }
    finally { release(); }
  };
}
