import { createHash } from 'node:crypto';
import type { InboxStore } from '../inbox/store.js';
import type { InboxIndex } from '../inbox/item-index.js';
import { MAX_INBOX_NOTE_BYTES } from '../inbox/note.js';
import type { WatchNotice } from './x-watch-rules.js';
import type { ProactiveEventSink } from './events/types.js';

export function createXWatchDelivery(
  inbox: Pick<InboxStore, 'create'>,
  index: Pick<InboxIndex, 'complete'> | undefined,
  pushMessage: (id: string, text: string, signal: AbortSignal, title?: string) => Promise<void>,
  review?: ProactiveEventSink,
) {
  return async (notice: DeliveryNotice, signal: AbortSignal) => {
    const id = createHash('sha256').update('x-watch-post:' + notice.id).digest('hex').slice(0, 32);
    const footer = [notice.push ? 'Watch delivery: Inbox and notification.' : 'Watch delivery: Inbox only.',
      ...(notice.watchIds?.length ? ['<!-- watched-x ' + JSON.stringify(notice.watchIds) + ' -->'] : [])].join('\n\n');
    let text = notice.text;
    if (notice.sourceText) {
      const link = 'https://x.com/i/web/status/' + notice.id;
      const end = '\n\n' + link;
      const limit = MAX_INBOX_NOTE_BYTES - Buffer.byteLength(end + '\n\n' + footer);
      const source = Buffer.from(notice.sourceText.trim());
      const excerpt = source.length > limit
        ? source.subarray(0, limit - 3).toString('utf8').replace(/\uFFFD$/u, '') + '…' : source.toString('utf8');
      text = excerpt + end;
    }
    const { item } = await inbox.create({
      id, title: notice.title, fileTitle: 'X post ' + notice.id,
      note: text + '\n\n' + footer,
      source: 'People and topics on X', at: new Date(notice.createdAt),
    }, signal);
    if (!item.closed) await index?.complete(id, item.path, item.sha, signal);
    if (notice.push) await pushMessage(notice.id, notice.text, signal, notice.title);
    if (review && !item.closed) {
      await review.enqueue({
        source: 'x', kind: 'watch.matched', dedupeKey: 'x:watched-post:' + notice.id, material: notice.id,
        occurredAt: new Date(notice.createdAt), summary: notice.title,
        detail: { inboxId: id, path: item.path, url: 'https://x.com/i/web/status/' + notice.id,
          watchIds: notice.watchIds?.slice(0, 8) ?? [], matchedWatchCount: notice.watchIds?.length ?? 0,
          text: notice.text.slice(0, 550),
          delivery: notice.push ? 'already_notified' : 'inbox_only' },
      });
    }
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
