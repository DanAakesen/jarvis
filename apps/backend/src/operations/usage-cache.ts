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

export const observedAt = Symbol('Usage observation time');

export interface UsageSnapshot {
  value: object;
  at: number;
  olderRange?: boolean;
}

export interface UsageHistory {
  domain(key: string): string;
  restore(key: string): Promise<UsageSnapshot | undefined>;
  save(key: string, snapshot: UsageSnapshot, started: number): Promise<void>;
  revoke(key: string, at: number): Promise<void>;
}

export interface UsageCacheOptions {
  history?: UsageHistory;
  lane?: (key: string) => string;
  /** Briefly wait for an immediate refusal before returning stale data. */
  staleWaitMs?: number;
  maxThrottleWaitMs?: number;
  onStorageError?: (() => void) | undefined;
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
  good?: UsageSnapshot;
  restoring?: Promise<void> | undefined;
  notConnected?: { reason: string; at: number };
  failure?: { at: number; until: number; throttled: boolean };
  refresh?: Promise<void> | undefined;
}

const maxEntries = 64;

/** A 429, and how long the provider asked us to wait when it said (`retryAfterMs` on the error). */
function throttle(error: unknown): { retryAfterMs: number } | undefined {
  if (error === null || typeof error !== 'object' || (error as { statusCode?: unknown }).statusCode !== 429) return undefined;
  const wait = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return { retryAfterMs: typeof wait === 'number' && Number.isFinite(wait) && wait > 0 ? wait : 0 };
}

/** Refresh serially within a lane. A slow optional refresh never holds the primary lane. */
export function createUsageCache(options: UsageCacheOptions) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const running = new Set<AbortController>();
  const lanes = new Map<string, Promise<void>>();
  const history = options.history;
  const revoked = new Map<string, number>();
  const affected = (target: string, domain: string) => target === domain || target.startsWith(domain + ':');
  function denied(key: string, started: number) {
    if (!history || !revoked.size) return false;
    const target = history.domain(key);
    for (const [domain, at] of revoked) {
      if (at >= started && affected(target, domain)) return true;
    }
    return false;
  }
  const storageError = () => { options.onStorageError?.(); };
  let closed = false;

  async function run(key: string, entry: Entry, load: (signal: AbortSignal) => Promise<object>) {
    if (closed) return;
    const started = now();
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
      if (closed || denied(key, started)) return;
      const observation = observedAt in value ? value[observedAt] : undefined;
      entry.good = { value, at: typeof observation === 'number' && Number.isFinite(observation) ? observation : now() };
      delete entry.notConnected;
      delete entry.failure;
      await history?.save(key, entry.good, started).catch(storageError);
    } catch (error) {
      if (error instanceof UsageNotConnected) {
        if (history) {
          const domain = history.domain(key);
          const at = now();
          revoked.set(domain, at);
          for (const [otherKey, other] of entries) {
            if (!affected(history.domain(otherKey), domain)) continue;
            delete other.good;
            delete other.failure;
            other.notConnected = { reason: error.reason, at };
          }
          await history.revoke(key, at).catch(storageError);
        }
        entry.notConnected = { reason: error.reason, at: now() };
        delete entry.good;
        delete entry.failure;
      } else {
        // Wait at least the usual pause, and as long as the provider asked (up to a day) after a 429.
        const at = now();
        const limited = throttle(error);
        const cooldown = error instanceof Error && 'reason' in error &&
          (error.reason === 'cost_cooldown' || error.reason === 'budget_cooldown');
        const wait = Math.max(cooldown ? 0 : options.retryAfterFailureMs, Math.min(options.maxThrottleWaitMs ?? 60 * 60_000, limited?.retryAfterMs ?? 0));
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
    const lane = options.lane?.(key) ?? '';
    const queue = lanes.get(lane) ?? Promise.resolve();
    const refresh = queue.then(() => run(key, entry, load)).finally(() => { entry.refresh = undefined; });
    entry.refresh = refresh;
    lanes.set(lane, refresh);
  }

  function view<T extends object>(entry: Entry): UsagePart<T> {
    const at = now();
    const failed = entry.failure?.throttled ? options.throttledReason ?? options.unavailableReason : options.unavailableReason;
    if (entry.good) {
      return {
        ...entry.good.value as T,
        status: 'ok',
        fetchedAt: new Date(entry.good.at).toISOString(),
        stale: !!entry.good.olderRange || at - entry.good.at >= options.ttlMs,
        ...(entry.failure && entry.failure.at >= entry.good.at ? { refreshError: failed } : {}),
      };
    }
    if (entry.notConnected) {
      return { status: 'not_connected', reason: entry.notConnected.reason, checkedAt: new Date(entry.notConnected.at).toISOString() };
    }
    return { status: 'unavailable', reason: failed, checkedAt: new Date(entry.failure?.at ?? at).toISOString() };
  }

  return {
    async read<T extends object>(key: string, load: (signal: AbortSignal) => Promise<T>, mode: boolean | 'cached' = false): Promise<UsagePart<T>> {
      let entry = entries.get(key);
      if (!entry) {
        entry = {};
        entries.set(key, entry);
        if (history) {
          const target = entry;
          target.restoring = history.restore(key).then(saved => {
            if (saved && !denied(key, saved.at) && saved.at <= now()) target.good = saved;
          }).catch(storageError).finally(() => { target.restoring = undefined; });
        }
        for (const [oldKey, old] of entries) {
          if (entries.size <= maxEntries) break;
          if (!old.refresh && !old.restoring) entries.delete(oldKey);
        }
      }
      if (entry.restoring) await entry.restoring;
      const at = now();
      const settled = entry.good?.at ?? entry.notConnected?.at;
      const current = !entry.good?.olderRange && settled !== undefined && at - settled < options.ttlMs;
      const coolingDown = entry.failure !== undefined && at < entry.failure.until;
      if (!current && !coolingDown && !closed && mode !== 'cached') startRefresh(key, entry, load);
      if (mode === 'cached') return view<T>(entry);
      if ((mode || settled === undefined) && entry.refresh) await entry.refresh;
      else if (options.staleWaitMs && entry.refresh) {
        // Catch an immediate access denial or throttle without waiting out a slow refresh.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([entry.refresh, new Promise<void>(resolve => { timer = setTimeout(resolve, options.staleWaitMs); })]);
        } finally { clearTimeout(timer); }
      }
      return view<T>(entry);
    },
    async close() {
      closed = true;
      for (const controller of running) controller.abort();
      await Promise.allSettled(lanes.values());
    },
  };
}

export type UsageCache = ReturnType<typeof createUsageCache>;
