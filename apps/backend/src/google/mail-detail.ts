import { aborted } from './mail-session.js';

export type DetailSource = 'hit' | 'shared' | 'miss';
type Read<T> = { value: T; history: string | undefined };
interface Entry<T> {
  account: string; thread: string; stop: AbortController; callers: number; stale: boolean;
  promise: Promise<Read<T>>; history?: string; expires: number;
}

/**
 * Thread detail reads cost Gmail 120 quota units each. Identical concurrent opens share one read, and a finished read is
 * kept for a short while. Nothing outlives a change: a list row whose Gmail history ID differs evicts the detail, any
 * mail write clears everything, and a failed read is never kept. Keys are built by the caller from the credential, the
 * account, the thread and the focused message, so one mailbox never sees another's detail. Content stays in memory only.
 */
export function createDetailCache<T>(ttlMs = 15_000, capacity = 16) {
  const entries = new Map<string, Entry<T>>();
  const finished = (entry: Entry<T>) => entry.expires > 0;

  function drop(key: string, entry: Entry<T>) {
    if (entries.get(key) === entry) entries.delete(key);
  }
  function prune() {
    const now = Date.now();
    for (const [key, entry] of entries) if (finished(entry) && entry.expires <= now) entries.delete(key);
    while (entries.size >= capacity) entries.delete(entries.keys().next().value!);
  }
  return {
    /** Serves a fresh copy, joins a read in flight, or starts `work`. The shared read stops when its last caller leaves. */
    async load(key: string, account: string, thread: string, signal: AbortSignal,
      work: (stop: AbortSignal) => Promise<Read<T>>): Promise<{ value: T; source: DetailSource }> {
      signal.throwIfAborted();
      prune();
      let entry = entries.get(key);
      // A read that is stopping never serves a new open, whatever is still unwinding upstream.
      if (entry && entry.stop.signal.aborted) { drop(key,entry); entry = undefined; }
      const source: DetailSource = entry ? (finished(entry) ? 'hit' : 'shared') : 'miss';
      if (!entry) {
        const stop = new AbortController();
        const created: Entry<T> = { account, thread, stop, callers: 0, stale: false, expires: 0,
          promise: undefined as never };
        created.promise = work(stop.signal).then(result => {
          if (created.stale || !result.history || stop.signal.aborted) drop(key, created);
          else { created.history = result.history; created.expires = Date.now() + ttlMs; }
          return result;
        }, error => { drop(key, created); throw error; });
        created.promise.catch(() => undefined);
        entries.set(key, created);
        entry = created;
      }
      if (source === 'hit') return { value: (await entry.promise).value, source };
      const joined = entry;
      joined.callers++;
      try { return { value: (await Promise.race([joined.promise, aborted(signal)])).value, source }; }
      finally {
        if (!--joined.callers && !finished(joined)) { joined.stop.abort(); drop(key, joined); }
      }
    },
    /** A list row reported this Gmail history ID. Any detail read at a different one is out of date. */
    observe(account: string, thread: string, history: string) {
      for (const [key, entry] of entries) {
        if (entry.account !== account || entry.thread !== thread || entry.history === history) continue;
        entry.stale = true;
        entries.delete(key);
      }
    },
    /** After a write the next open must read Gmail again, including a read that started before the write. */
    clear() {
      for (const entry of entries.values()) entry.stale = true;
      entries.clear();
    },
    get size() { return entries.size; },
  };
}
export type DetailCache<T> = ReturnType<typeof createDetailCache<T>>;
