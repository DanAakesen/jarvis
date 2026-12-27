import { errorClassName } from '../logging.js';
import type { ProactiveStore } from './store.js';
import { RELEASED_RUN_REASON } from './types.js';

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** Every wait open this long after the first close ends then, well inside the shutdown deadline. */
const CLOSE_WAIT_MS = 2_000;
/** A release that comes after that is still waited for, until this long after the first close at the latest. */
const LAST_WAIT_MS = 4_000;

export interface ReleasedRunsOptions {
  runs: Pick<ProactiveStore['runs'], 'finish'>;
  now: () => Date;
  logger?: { warn: (fields: object, message: string) => void } | undefined;
}

export type ReleasedRuns = ReturnType<typeof createReleasedRuns>;

/**
 * Releases the database has not taken yet, for runs that did nothing. Only that fenced write is repeated, never the run:
 * until it lands the row holds its lease. Once a lapsed lease is closed by another process, the run counts against its slot and
 * the manual allowance unless it gave itself up (`freeReclaimed`).
 */
export function createReleasedRuns(options: ReleasedRunsOptions) {
  const pending = new Map<string, { generation: number; freeReclaimed: boolean }>();
  const waiting = new Set<() => void>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retrying = false;
  let wait = FIRST_RETRY_MS;
  let closing = false;
  let closeWait: Promise<void> | undefined;
  let waitsOver = false;

  async function writeOne(id: string, release: { generation: number; freeReclaimed: boolean }) {
    // Once closing there is no later retry, so a refused write is made once more at once.
    for (let left = closing ? 2 : 1; left > 0; left -= 1) {
      try {
        // Only this claim's row moves, and only while it is still running or, for a run that gave itself up, closed for its
        // lapsed lease. So a repeated or late write changes nothing, and either answer ends the retries.
        await options.runs.finish(id, release.generation, 'skipped', RELEASED_RUN_REASON, 0, options.now(), release.freeReclaimed);
        if (pending.get(id) === release) pending.delete(id);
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
    await Promise.all([...pending].map(([id, release]) => writeOne(id, release)));
  }

  /** Never rejects. Resolves when its write ends, or earlier if `close` ends the wait. */
  function flush(): Promise<void> {
    if (!pending.size) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        waiting.delete(done);
        resolve();
      };
      waiting.add(done);
      void write().then(done);
      if (waitsOver) done();
    });
  }

  function endWaits() {
    for (const done of waiting) done();
  }

  /**
   * The first close starts both deadlines. Waits share them whenever they began, so a database that never answers
   * holds the shutdown no longer, however late a release or another close comes.
   */
  function startDeadlines(): Promise<void> {
    setTimeout(() => {
      waitsOver = true;
      endWaits();
    }, LAST_WAIT_MS).unref();
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        endWaits();
        resolve();
      }, CLOSE_WAIT_MS).unref();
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
    /** Whether the run's release is still unwritten, so its row does not yet say how it ended. */
    has(id: string): boolean { return pending.has(id); },
    async release(id: string, generation: number, freeReclaimed = false): Promise<void> {
      pending.set(id, { generation, freeReclaimed });
      await flush();
      retryLater();
    },
    flush,
    /**
     * One more write while the database is still open, and no retries after it. Call it before waiting for anything that may
     * itself be waiting on an older write, which may never answer: those waits end with this one. Each call writes what is
     * still pending; the returned promise resolves no later than the first call's close wait. Never rejects.
     */
    close(): Promise<void> {
      closing = true;
      clearTimeout(retry);
      const older = [...waiting];
      closeWait ??= startDeadlines();
      return Promise.race([flush().then(() => { for (const done of older) done(); }), closeWait]);
    },
  };
}
