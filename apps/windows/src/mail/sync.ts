import type { Durable } from "./durable.ts";

/** The timer is injected so tests wait on a fake clock. It returns a function that cancels the wait. */
export type Schedule = (run: () => void, ms: number) => () => void;

const real: Schedule = (run, ms) => { const id = setTimeout(run, ms); return () => clearTimeout(id); };

/**
 * The background loop of the durable mailbox: while a Jarvis owner is signed in and a Mail account is connected, it keeps the
 * local copy current (change feed) and fills in older mail one small page at a time. Every pause comes from `Durable.step`
 * (short between pages, long when nothing is left, longer after an error). Stopping lets the running page finish and save.
 */
export function createSyncEngine(durable: Pick<Durable, "step" | "settle">, schedule: Schedule = real) {
  let generation = 0;
  let wake: (() => void) | null = null;

  /** Ends the current loop; the page in flight finishes, and whatever it wrote is saved by `settle`. */
  const stop = () => { generation += 1; wake?.(); };

  /** Starts (or restarts) the loop for one account; the promise ends after the loop has stopped and settled. */
  function start(accountId: string): Promise<void> {
    stop();
    const mine = generation;
    return (async () => {
      try {
        while (generation === mine) {
          let wait = 60_000;
          try { wait = (await durable.step(accountId)).wait; }
          catch { /* A failed step is tried again on the next turn; the store keeps its last good state. */ }
          if (generation !== mine) break;
          await new Promise<void>(resolve => {
            const cancel = schedule(resolve, wait);
            wake = () => { cancel(); resolve(); };
          });
          wake = null;
        }
      } finally { await durable.settle(accountId).catch(() => {}); }
    })();
  }

  return { start, stop };
}

export type SyncEngine = ReturnType<typeof createSyncEngine>;
