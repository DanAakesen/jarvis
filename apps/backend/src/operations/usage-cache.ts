/** A part of a Usage answer that cannot be read until the owner connects or permits something: the reason says what. */
export class UsageNotConnected extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'UsageNotConnected';
  }
}

export type UsagePart<T extends object> =
  | (T & { status: 'ok'; fetchedAt: string; stale: boolean; refreshError?: string })
  | { status: 'not_connected'; reason: string; checkedAt: string }
  | { status: 'unavailable'; reason: string; checkedAt: string };

export interface UsageCacheOptions {
  /** How long an answer counts as current. An older one is still served, marked stale, while a refresh runs. */
  ttlMs: number;
  /** After a failed refresh, how long to keep serving what there is before calling the provider again. */
  retryAfterFailureMs: number;
  /** Time limit for one refresh; it is aborted after this. */
  timeoutMs: number;
  /** Plain words shown when a refresh failed and there is no earlier answer. */
  unavailableReason: string;
  /** Plain words shown instead when the provider refused with 429; defaults to `unavailableReason`. */
  throttledReason?: string;
  now?: () => number;
  /** `served` says what the reader saw: the last good answer (`stale`) or an unavailable part (`none`). */
  onRefreshFailed?: ((key: string, error: unknown, served: 'stale' | 'none') => void) | undefined;
}

interface Entry {
  good?: { value: object; at: number };
  notConnected?: { reason: string; at: number };
  failure?: { at: number; until: number; throttled: boolean };
  refresh?: Promise<void> | undefined;
}

const maxEntries = 64;
/** The longest a provider's own back-off may keep a part from refreshing. */
const maxThrottleWaitMs = 60 * 60_000;

/** A 429, and how long the provider asked us to wait when it said (`retryAfterMs` on the error). */
function throttle(error: unknown): { retryAfterMs: number } | undefined {
  if (error === null || typeof error !== 'object' || (error as { statusCode?: unknown }).statusCode !== 429) return undefined;
  const wait = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return { retryAfterMs: typeof wait === 'number' && Number.isFinite(wait) && wait > 0 ? wait : 0 };
}

/**
 * In-memory answers for slow, rate-limited billing APIs. One refresh runs at a time per cache, each under a time
 * limit; a reader waits only when there is nothing to show yet. Memory is enough: one backend replica, and a
 * restart costs one cold read per view.
 */
export function createUsageCache(options: UsageCacheOptions) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const running = new Set<AbortController>();
  let queue: Promise<void> = Promise.resolve();
  let closed = false;

  async function run(key: string, entry: Entry, load: (signal: AbortSignal) => Promise<object>) {
    if (closed) return;
    const controller = new AbortController();
    running.add(controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error('Usage refresh timed out'), { name: 'TimeoutError' }));
      }, options.timeoutMs);
    });
    try {
      const value = await Promise.race([load(controller.signal), limit]);
      entry.good = { value, at: now() };
      delete entry.notConnected;
      delete entry.failure;
    } catch (error) {
      if (error instanceof UsageNotConnected) {
        entry.notConnected = { reason: error.reason, at: now() };
        delete entry.good;
        delete entry.failure;
      } else {
        // Wait at least the usual pause, and as long as the provider asked (up to an hour) after a 429.
        const at = now();
        const limited = throttle(error);
        const wait = Math.max(options.retryAfterFailureMs, Math.min(maxThrottleWaitMs, limited?.retryAfterMs ?? 0));
        entry.failure = { at, until: at + wait, throttled: limited !== undefined };
        if (!closed) options.onRefreshFailed?.(key, error, entry.good ? 'stale' : 'none');
      }
    } finally {
      clearTimeout(timer);
      running.delete(controller);
    }
  }

  function startRefresh(key: string, entry: Entry, load: (signal: AbortSignal) => Promise<object>) {
    if (entry.refresh) return;
    const refresh = queue.then(() => run(key, entry, load)).finally(() => { entry.refresh = undefined; });
    entry.refresh = refresh;
    queue = refresh;
  }

  function view<T extends object>(entry: Entry): UsagePart<T> {
    const at = now();
    const failed = entry.failure?.throttled ? options.throttledReason ?? options.unavailableReason : options.unavailableReason;
    if (entry.good) {
      return {
        ...entry.good.value as T,
        status: 'ok',
        fetchedAt: new Date(entry.good.at).toISOString(),
        stale: at - entry.good.at >= options.ttlMs,
        ...(entry.failure && entry.failure.at >= entry.good.at ? { refreshError: failed } : {}),
      };
    }
    if (entry.notConnected) {
      return { status: 'not_connected', reason: entry.notConnected.reason, checkedAt: new Date(entry.notConnected.at).toISOString() };
    }
    return { status: 'unavailable', reason: failed, checkedAt: new Date(entry.failure?.at ?? at).toISOString() };
  }

  return {
    async read<T extends object>(key: string, load: (signal: AbortSignal) => Promise<T>, waitForFresh = false): Promise<UsagePart<T>> {
      let entry = entries.get(key);
      if (!entry) {
        entry = {};
        entries.set(key, entry);
        for (const [oldKey, old] of entries) {
          if (entries.size <= maxEntries) break;
          if (!old.refresh) entries.delete(oldKey);
        }
      }
      const at = now();
      const settled = entry.good?.at ?? entry.notConnected?.at;
      const current = settled !== undefined && at - settled < options.ttlMs;
      const coolingDown = entry.failure !== undefined && at < entry.failure.until;
      if (!current && !coolingDown && !closed) startRefresh(key, entry, load);
      if ((waitForFresh || settled === undefined) && entry.refresh) await entry.refresh;
      return view<T>(entry);
    },
    async close() {
      closed = true;
      for (const controller of running) controller.abort();
      await queue.catch(() => undefined);
    },
  };
}

export type UsageCache = ReturnType<typeof createUsageCache>;
