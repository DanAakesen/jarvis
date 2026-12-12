import { createHash } from 'node:crypto';
import type { XWatchlist } from '@jarvis/contracts';
import type { InboxStore } from '../inbox/store.js';
import type { InboxIndex } from '../inbox/item-index.js';
import { withoutIdComment } from '../inbox/note.js';
import { BrainCommsRefusal, MAX_BRAIN_MESSAGE_CHARACTERS } from '../pi/brain/comms.js';
import { watchAlertText, type WatchNotice } from './x-watch-rules.js';
import type { ProactiveEventSink } from './events/types.js';
import { groupKey } from './events/priority/signals.js';
import type { PiProactiveEvidence } from '../pi/store.js';

export function createXFindingDelivery(inbox: Pick<InboxStore, 'create'>, index?: Pick<InboxIndex, 'complete'>,
  readWatchlist?: () => Promise<XWatchlist>, textUnavailable?: (postId: string) => boolean) {
  return async (evidence: readonly PiProactiveEvidence[], title: string, text: string, signal: AbortSignal) => {
    const ids = [...new Set(evidence.map(entry => entry.xPostId))].sort();
    if (!ids.length || ids.some(id => !id || !/^[1-9]\d{0,19}$/u.test(id))) throw new Error('Unverified X reference');
    if (ids.some(id => textUnavailable?.(id!))) {
      throw new BrainCommsRefusal('The post text for this X watch candidate is no longer available, so its relevance cannot be judged. Leave it quiet.');
    }
    const id = createHash('sha256').update('x-finding:' + ids.join(',')).digest('hex').slice(0, 32);
    const links = ids.map(postId => 'https://x.com/i/web/status/' + postId);
    const message = [text, ...links.filter(link => !text.includes(link))].join('\n\n');
    let inboxOnly = evidence.some(entry => entry.xDelivery === 'inbox');
    if (readWatchlist) {
      const { watches } = await readWatchlist();
      const matches = evidence.map(entry => watches.filter(watch => watch.enabled && entry.xWatchIds?.includes(watch.id)));
      if (matches.some(group => !group.length)) throw new BrainCommsRefusal('This X finding no longer has an active watch.');
      inboxOnly = matches.some(group => group.every(watch => watch.delivery === 'inbox'));
    }
    if (!inboxOnly && Array.from(message).length > MAX_BRAIN_MESSAGE_CHARACTERS) {
      throw new BrainCommsRefusal('Shorten the finding so the message and its source links fit in the notification.');
    }
    const { item } = await inbox.create({ id, title, note: message, fileTitle: 'Watch finding ' + id,
      source: 'Jarvis', at: new Date(evidence[0]!.observedAt!) }, signal);
    if (!item.closed) await index?.complete(id, item.path, item.sha, signal);
    // A replay after an Inbox write must deliver the same saved finding, even if PI rephrased it.
    const savedBody = withoutIdComment(item.content).replace(/^# [^\n]*\n+/u, '').split('\n## Trail\n')[0]!.trim();
    return { id, path: item.path, title: item.title, text: savedBody, inboxOnly: item.closed || inboxOnly };
  };
}

export function createXWatchDelivery(
  inbox: Pick<InboxStore, 'create'>,
  index: Pick<InboxIndex, 'complete'> | undefined,
  pushMessage: (id: string, text: string, signal: AbortSignal, title?: string) => Promise<void>,
  review?: ProactiveEventSink,
) {
  return async (notice: DeliveryNotice, signal: AbortSignal) => {
    const url = 'https://x.com/i/web/status/' + notice.id;
    let itemDetail: Record<string, string> = {};
    let delivery = notice.push ? 'push' : 'inbox';
    if (notice.reset) {
      // The owner's immediate reset alert contains the derived Copenhagen time and source link.
      const id = createHash('sha256').update('x-watch-post:' + notice.id).digest('hex').slice(0, 32);
      const text = watchAlertText(notice);
      const { item } = await inbox.create({ id, title: notice.title, fileTitle: 'X post ' + notice.id,
        note: text, source: 'People and topics on X', at: new Date(notice.createdAt) }, signal);
      if (!item.closed) await index?.complete(id, item.path, item.sha, signal);
      if (notice.push) await pushMessage(notice.id, text, signal, notice.title);
      if (item.closed) return;
      itemDetail = { inboxId: id, path: item.path };
      delivery = notice.push ? 'already_notified' : 'inbox_only';
    }
    // Posts of the same watch share a group, so a busy day folds into one summary item instead of one wake line each.
    const group = notice.reset ? undefined : groupKey('x-watch', ...[...new Set(notice.watchIds ?? [])].sort());
    const signals = notice.reset
      ? undefined
      : {
        ownerDirect: true,
        ...(notice.push ? { importance: 'high' as const } : {}),
        ...(group ? { group } : {}),
      };
    await review?.enqueue({
      source: 'x', kind: 'watch.matched', dedupeKey: 'x:watched-post:' + notice.id, material: notice.id,
      occurredAt: new Date(notice.createdAt), summary: notice.title, ...(signals ? { signals } : {}),
      detail: { postId: notice.id, url, watchIds: notice.watchIds ?? [], delivery, ...itemDetail,
        ...(notice.semanticReviewCandidate ? { semanticReviewCandidate: true } : {}) },
    });
  };
}

type DeliveryNotice = WatchNotice;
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
