import { AsyncLocalStorage } from 'node:async_hooks';

/** Survives an awaited post-run callback even after its scheduled run row has finished.
 * Only work entered by the PI runner has this context. Interactive writes have none. */
export const piWorker = new AsyncLocalStorage<{
  owner: string;
  token: string;
  signal: AbortSignal;
  current: () => boolean;
  refresh?: () => Promise<boolean>;
}>();

export function currentPiWorker() {
  const worker = piWorker.getStore();
  if (worker) {
    worker.signal.throwIfAborted();
    if (!worker.current()) throw new Error('lease_lost');
  }
  return worker;
}
