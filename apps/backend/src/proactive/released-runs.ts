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
  const waiting = new Set<() => void>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retrying = false;
  let wait = FIRST_RETRY_MS;
  let closing = false;
  let closeWait: Promise<void> | undefined;

  async function writeOne(id: string, generation: number) {
    // Once closing there is no later retry, so a refused write is made once more at once.
    for (let left = closing ? 2 : 1; left > 0; left -= 1) {
      try {
        // Only this claim's row moves, and only while it is still running, so a repeated or late write changes nothing.
        await options.runs.finish(id, generation, 'skipped', RELEASED_RUN_REASON, 0, options.now());
        if (pending.get(id) === generation) pending.delete(id);
        return;
      } catch (error) {
        try {
          options.logger?.warn({ reason: 'internal_error', stage: 'run_finish', errorClass: errorClassName(error) }, 'proactive.failed');
        } catch { /* Logging cannot change the write. */ }
      }
    }
  }

  /** All at once, so a write that never answers holds back no other. Never rejects. */
  async function write() {
    await Promise.all([...pending].map(([id, generation]) => writeOne(id, generation)));
  }

  /** Never rejects. Resolves when its write ends, or earlier if `close` ends the wait. */
  function flush(): Promise<void> {
    if (!pending.size) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        waiting.delete(done);
        resolve();
      };
      waiting.add(done);
      // Once closing, a database that never answers may not hold the close.
      if (closing) {
        timer = setTimeout(done, CLOSE_WAIT_MS);
        timer.unref();
      }
      void write().then(done);
    });
  }

  /** One timer at a time, however many releases wait, each wait twice the last. */
  function retryLater() {
    if (!pending.size) {
      wait = FIRST_RETRY_MS;
      return;
    }
    if (retrying || closing) return;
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
    /** The shutdown has begun, so nothing new should be claimed. */
    get closing() { return closing; },
    async release(id: string, generation: number): Promise<void> {
      pending.set(id, generation);
      await flush();
      retryLater();
    },
    flush,
    /**
     * One more write while the database is still open, and no retries after it. Call it before waiting for anything that may
     * itself be waiting on an older write, which may never answer: those waits end with this one. Each call writes what is
     * still pending, and all calls together hold the shutdown for one close wait at most. Never rejects.
     */
    close(): Promise<void> {
      closing = true;
      clearTimeout(retry);
      const older = [...waiting];
      closeWait ??= new Promise<void>((resolve) => { setTimeout(resolve, CLOSE_WAIT_MS).unref(); });
      return Promise.race([flush().then(() => { for (const done of older) done(); }), closeWait]);
    },
  };
}
