import { createHash } from 'node:crypto';
import type { InboxStore } from '../inbox/store.js';
import type { InboxIndex } from '../inbox/item-index.js';
import type { WatchNotice } from './x-watch-rules.js';

export function createXWatchDelivery(
  inbox: Pick<InboxStore, 'create'>,
  index: Pick<InboxIndex, 'complete'> | undefined,
  pushMessage: (id: string, text: string, signal: AbortSignal, title?: string) => Promise<void>,
) {
  return async (notice: DeliveryNotice, signal: AbortSignal) => {
    const id = createHash('sha256').update('x-watch-post:' + notice.id).digest('hex').slice(0, 32);
    const { item } = await inbox.create({
      id, title: notice.title, fileTitle: 'X post ' + notice.id, note: notice.text, source: 'People and topics on X', at: new Date(notice.createdAt),
    }, signal);
    if (!item.closed) await index?.complete(id, item.path, item.sha, signal);
    if (notice.push) await pushMessage(notice.id, notice.text, signal, notice.title);
  };
}

type DeliveryNotice = Omit<WatchNotice, 'reset'>;
export interface PendingXPost { day: string; notice: DeliveryNotice; waitMs: number }
export interface XPostDeliveryStore {
  next(): Promise<PendingXPost | null>;
  acknowledge(post: PendingXPost): Promise<void>;
  defer(post: PendingXPost): Promise<void>;
}

// The existing chat receipt and Inbox key make replay safe on either side of every write.
export function createXDeliveryWorker(
  store: XPostDeliveryStore,
  deliver: (notice: DeliveryNotice, signal: AbortSignal) => Promise<void>,
  onRetry: () => void,
) {
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  let revision = 0;
  let resume: (() => void) | undefined;

  function wake() { revision++; resume?.(); }
  function wait(delay?: number) {
    return new Promise<void>(resolve => {
      const timer = delay === undefined ? undefined : setTimeout(() => resume?.(), delay);
      timer?.unref();
      resume = () => { clearTimeout(timer); resume = undefined; resolve(); };
    });
  }

  async function run() {
    const { signal } = controller;
    while (!signal.aborted) {
      const checked = revision;
      let delay: number | undefined;
      try {
        const post = await store.next();
        if (signal.aborted) return;
        if (post && post.waitMs <= 0) {
          try {
            await deliver(post.notice, signal);
            await store.acknowledge(post);
          } catch {
            if (signal.aborted) return;
            onRetry();
            await store.defer(post);
          }
          continue;
        }
        delay = post?.waitMs;
      } catch {
        onRetry();
        delay = 30_000;
      }
      if (!signal.aborted && revision === checked) await wait(delay);
    }
  }
  return {
    start() { running ??= run(); },
    wake,
    async stop() { controller.abort(); wake(); await running; },
  };
}
