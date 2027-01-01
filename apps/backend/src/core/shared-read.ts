/** Waits for an earlier read to end, but no longer than `ms`, and not once nobody waits any more. */
function settledWithin(earlier: Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    void earlier.then(done);
  });
}

/**
 * Concurrent callers share a read, but only one that starts after they asked, so nothing written before a call is missed and
 * nothing is kept once the read settles. While a read runs, later callers wait together for the next one; a read slower than
 * `patienceMs` is not waited for. A read's signal aborts once every caller waiting for it has given up, and when it settles,
 * so work it started side by side and left behind, as after one part failed, is cancelled too. `askedAt` is the
 * `performance.now()` of the first caller it answers, whose deadline ends first.
 */
export function sharedRead<T>(read: (signal: AbortSignal, askedAt: number) => Promise<T>, patienceMs: number) {
  type Batch = { result: Promise<T>; readonly stop: AbortController; readonly askedAt: number; callers: number };
  let running: Promise<void> | undefined;
  let next: Batch | undefined;

  async function start(batch: Batch, earlier: Promise<void> | undefined): Promise<T> {
    if (earlier) await settledWithin(earlier, patienceMs, batch.stop.signal);
    else await undefined;
    // Closed to new callers from here on: they need a read that starts after they asked.
    if (next === batch) next = undefined;
    batch.stop.signal.throwIfAborted();
    const result = read(batch.stop.signal, batch.askedAt);
    const settled = result.then(() => undefined, () => undefined);
    running = settled;
    void settled.then(() => { if (running === settled) running = undefined; });
    return result;
  }

  return async (signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted();
    let batch = next;
    if (!batch) {
      batch = { stop: new AbortController(), askedAt: performance.now(), callers: 0 } as Batch;
      next = batch;
      batch.result = start(batch, running);
      const { stop } = batch;
      // No caller keeps a deadline for leftover work once it has this answer or error.
      batch.result.then(() => stop.abort(), error => stop.abort(error));
    }
    batch.callers += 1;
    if (!signal) return structuredClone(await batch.result);
    const joined = batch;
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        reject(signal.reason);
        joined.callers -= 1;
        if (joined.callers > 0) return;
        if (next === joined) next = undefined;
        joined.stop.abort(signal.reason);
      };
      signal.addEventListener('abort', leave, { once: true });
      void joined.result.then(value => resolve(structuredClone(value)), reject)
        .finally(() => signal.removeEventListener('abort', leave));
    });
  };
}
