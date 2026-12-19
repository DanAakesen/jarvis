/** A part of a Usage answer that cannot be read until the owner connects or permits something: the reason says what. */
export class UsageNotConnected extends Error {
  constructor(readonly reason: string, readonly domain?: string) {
    super(reason);
    this.name = 'UsageNotConnected';
  }
}

export type UsagePart<T extends object> =
  | (T & { status: 'ok'; fetchedAt: string; stale: boolean; refreshError?: string })
  | { status: 'not_connected'; reason: string; checkedAt: string }
  | { status: 'unavailable'; reason: string; checkedAt: string };

export const costDependency = Symbol('Usage cost permission');
export const observedAt = Symbol('Usage observation time');

export interface UsageSnapshot {
  value: object;
  at: number;
  started: number;
  olderRange?: boolean;
}

export interface UsageHistory {
  domain(key: string): string;
  revocations(signal: AbortSignal): Promise<{ domain: string; at: number }[]>;
  /** null for a local read, undefined if another replica owns the refresh. */
  claim(key: string, signal: AbortSignal): Promise<(() => Promise<void>) | undefined | null>;
  restore(key: string, signal: AbortSignal): Promise<UsageSnapshot | undefined>;
  save(key: string, snapshot: UsageSnapshot, started: number): Promise<void>;
  revoke(domain: string, at: number): Promise<void>;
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
  following?: boolean;
  restoring?: Promise<void> | undefined;
  notConnected?: { reason: string; at: number };
  failure?: { at: number; until: number; throttled: boolean };
  refresh?: Promise<void> | undefined;
}

const maxEntries = 64;

function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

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
  const lifetime = new AbortController();
  const revoked = new Map<string, number>();
  const followers = new WeakSet<object>();
  const captured = new WeakMap<object, { key: string; snapshot: UsageSnapshot }>();
  const storageError = () => { options.onStorageError?.(); };
  let closed = false;

  function denied(key: string, snapshot: UsageSnapshot) {
    if (!history || !revoked.size) return false;
    const target = history.domain(key);
    const dependency = costDependency in snapshot.value ? snapshot.value[costDependency] : undefined;
    for (const [domain, at] of revoked) {
      if (at >= snapshot.started && (target === domain || target.startsWith(domain + ':'))) return true;
      if (domain === dependency && at >= Math.min(snapshot.started, snapshot.at)) return true;
    }
    return false;
  }

  function invalidate(domain: string, at: number, reason: string) {
    if (!history || (revoked.get(domain) ?? -1) >= at) return;
    revoked.set(domain, at);
    for (const [key, entry] of entries) {
      if (!entry.good || !denied(key, entry.good)) continue;
      delete entry.good;
      delete entry.failure;
      // A revoked cost query invalidates derived spend, but Consumption can still answer independently.
      if (history.domain(key) === domain || history.domain(key).startsWith(domain + ':')) {
        entry.notConnected = { reason, at };
      }
    }
  }

  const revokedReason = 'Azure billing access is no longer available for this reading.';
  async function revoke(domain: string, reason = revokedReason) {
    const at = now();
    invalidate(domain, at, reason);
    await history?.revoke(domain, at).catch(storageError);
  }

  async function sync() {
    if (!history || closed) return checked;
    try {
      for (const { domain, at } of await history.revocations(lifetime.signal)) invalidate(domain, at, revokedReason);
      return checked;
    } catch {
      storageError();
      return <T extends object>(part: UsagePart<T>): UsagePart<T> => part.status === 'ok'
        ? { status: 'not_connected', reason: 'Azure billing access could not be verified.', checkedAt: new Date(now()).toISOString() }
        : part;
    }
  }

  // Check the exact snapshot handed to the caller, even if a refresh replaced or evicted its entry meanwhile.
  function checked<T extends object>(part: UsagePart<T>): UsagePart<T> {
    const held = captured.get(part);
    if (!held || !denied(held.key, held.snapshot)) return part;
    return { status: 'not_connected', reason: revokedReason, checkedAt: new Date(now()).toISOString() };
  }

  async function restore(key: string, entry: Entry, signal: AbortSignal) {
    const saved = await history?.restore(key, signal).catch(storageError);
    if (signal.aborted || !saved || saved.at > now() || denied(key, saved)) return false;
    if (saved.started > (entry.good?.started ?? -1)) {
      entry.good = saved;
      delete entry.notConnected;
      delete entry.failure;
    }
    return !saved.olderRange && now() - saved.at < options.ttlMs;
  }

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
    const signal = controller.signal;
    let release: (() => Promise<void>) | undefined | null;
    async function refresh() {
      if (history) {
        release = await history.claim(key, signal);
        entry.following = release === undefined;
        signal.throwIfAborted();
        if (release === undefined) {
          // Follow the winner briefly. Never issue another Azure read while the lease is busy.
          for (const ms of [50, 100, 200, 400, 800]) {
            await pause(ms, signal);
            if (await restore(key, entry, signal)) { entry.following = false; break; }
          }
          return;
        }
        // A winner may have published between our first read and claim.
        if (release && await restore(key, entry, signal)) return;
      }
      signal.throwIfAborted();
      const value = await load(signal);
      if (closed || signal.aborted) return;
      const observation = observedAt in value ? value[observedAt] : undefined;
      const at = typeof observation === 'number' && Number.isFinite(observation) ? observation : now();
      const snapshot = { value, at, started };
      if (denied(key, snapshot)) return;
      entry.good = snapshot;
      delete entry.notConnected;
      delete entry.failure;
      await history?.save(key, snapshot, started).catch(storageError);
    }
    try {
      await Promise.race([refresh(), limit]);
    } catch (error) {
      if (error instanceof UsageNotConnected) {
        if (history) await revoke(error.domain ?? history.domain(key), error.reason);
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
      await release?.().catch(storageError);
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

  function view<T extends object>(key: string, entry: Entry): UsagePart<T> {
    const at = now();
    const failed = entry.failure?.throttled ? options.throttledReason ?? options.unavailableReason : options.unavailableReason;
    if (entry.good) {
      const part: UsagePart<T> = {
        ...entry.good.value as T,
        status: 'ok',
        fetchedAt: new Date(entry.good.at).toISOString(),
        stale: !!entry.good.olderRange || at - entry.good.at >= options.ttlMs,
        ...(entry.failure && entry.failure.at >= entry.good.at ? { refreshError: failed } : {}),
      };
      captured.set(part, { key, snapshot: entry.good });
      return part;
    }
    if (entry.notConnected) {
      return { status: 'not_connected', reason: entry.notConnected.reason, checkedAt: new Date(entry.notConnected.at).toISOString() };
    }
    return { status: 'unavailable', reason: failed, checkedAt: new Date(entry.failure?.at ?? at).toISOString() };
  }

  return {
    sync, revoke,
    // Restore only a newer, independent observation for this exact key. Never start a provider refresh here.
    async recoverIndependent<T extends object>(part: UsagePart<T>): Promise<UsagePart<T>> {
      const held = captured.get(part);
      if (!held || !(costDependency in held.snapshot.value) || !denied(held.key, held.snapshot)) return part;
      const entry = entries.get(held.key) ?? {};
      await restore(held.key, entry, lifetime.signal);
      const replacement = entry.good;
      if (!replacement || replacement.started <= held.snapshot.started || costDependency in replacement.value ||
          denied(held.key, replacement)) return part;
      return view<T>(held.key, entry);
    },
    following: (part: object) => followers.has(part),
    async read<T extends object>(key: string, load: (signal: AbortSignal) => Promise<T>, mode: boolean | 'cached' = false): Promise<UsagePart<T>> {
      let entry = entries.get(key);
      if (!entry) {
        entry = {};
        entries.set(key, entry);
        if (history) {
          const target = entry;
          target.restoring = restore(key, target, lifetime.signal).then(() => { target.restoring = undefined; });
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
      if (mode === 'cached') return view<T>(key, entry);
      if ((mode || settled === undefined) && entry.refresh) await entry.refresh;
      else if (options.staleWaitMs && entry.refresh) {
        // Catch an immediate access denial or throttle without waiting out a slow refresh.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([entry.refresh, new Promise<void>(resolve => { timer = setTimeout(resolve, options.staleWaitMs); })]);
        } finally { clearTimeout(timer); }
      }
      const part = view<T>(key, entry);
      if (entry.following) followers.add(part);
      return part;
    },
    async close() {
      closed = true;
      lifetime.abort();
      for (const controller of running) controller.abort();
      await Promise.allSettled(lanes.values());
    },
  };
}

export type UsageCache = ReturnType<typeof createUsageCache>;
