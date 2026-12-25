import { errorClassName } from '../logging.js';
import type { ProactiveStore } from './store.js';
import { RELEASED_RUN_REASON } from './types.js';

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** Well inside the shutdown deadline, for a database that does not answer. */
const CLOSE_WAIT_MS = 2_000;

export interface ReleasedRunsOptions {
  runs: Pick<ProactiveStore['runs'], 'finish'>;
  now: () => Date;
  logger?: { warn: (fields: object, message: string) => void } | undefined;
}

export type ReleasedRuns = ReturnType<typeof createReleasedRuns>;

/**
 * Releases the database has not taken yet, for runs that did nothing. Only that fenced write is repeated, never the run:
 * until it lands the row holds its lease, and once the lease is reclaimed the run counts against the manual allowance.
 */
export function createReleasedRuns(options: ReleasedRunsOptions) {
  const pending = new Map<string, number>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retrying = false;
  let wait = FIRST_RETRY_MS;
  let closed = false;
  let deadline: Promise<void> | undefined;

  async function write() {
    for (const [id, generation] of pending) {
      try {
        // Only this claim's row moves, and only while it is still running, so a repeated or late write changes nothing.
        await options.runs.finish(id, generation, 'skipped', RELEASED_RUN_REASON, 0, options.now());
        if (pending.get(id) === generation) pending.delete(id);
      } catch (error) {
        try {
          options.logger?.warn({ reason: 'internal_error', stage: 'run_finish', errorClass: errorClassName(error) }, 'proactive.failed');
        } catch { /* Logging cannot change the write. */ }
      }
    }
  }

  /** Never rejects. Once closing, whatever is still waiting shares one short wait, which starts with the first such write. */
  function flush(): Promise<void> {
    if (!closed || !pending.size) return write();
    deadline ??= new Promise<void>((resolve) => { setTimeout(resolve, CLOSE_WAIT_MS).unref(); });
    return Promise.race([write(), deadline]);
  }

  /** One timer at a time, however many releases wait, each wait twice the last. */
  function retryLater() {
    if (!pending.size) {
      wait = FIRST_RETRY_MS;
      return;
    }
    if (retrying || closed) return;
    retrying = true;
    retry = setTimeout(() => {
      void write().then(() => {
        retrying = false;
        wait = Math.min(wait * 2, MAX_RETRY_MS);
        retryLater();
      });
    }, wait);
    retry.unref();
  }

  return {
    async release(id: string, generation: number): Promise<void> {
      pending.set(id, generation);
      await flush();
      retryLater();
    },
    flush,
    /** One more write while the database is still open, and no retries after it. */
    close(): Promise<void> {
      closed = true;
      clearTimeout(retry);
      return flush();
    },
  };
}
