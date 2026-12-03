import { createHash } from 'node:crypto';
import type { InboxStore } from '../inbox/store.js';
import type { InboxIndex } from '../inbox/item-index.js';
import type { WatchNotice } from './x-watch-rules.js';

export function createXWatchDelivery(
  inbox: Pick<InboxStore, 'create'>,
  index: Pick<InboxIndex, 'complete'> | undefined,
  pushMessage: (id: string, text: string, signal: AbortSignal) => Promise<void>,
) {
  return async (notice: WatchNotice, signal: AbortSignal) => {
    const id = createHash('sha256').update('x-watch-post:' + notice.id).digest('hex').slice(0, 32);
    const { item } = await inbox.create({
      id, title: notice.title, fileTitle: 'X post ' + notice.id, note: notice.text, source: 'People and topics on X', at: new Date(notice.createdAt),
    }, signal);
    if (!item.closed) await index?.complete(id, item.path, item.sha, signal);
    if (notice.push) await pushMessage(notice.id, notice.text, signal);
  };
}
