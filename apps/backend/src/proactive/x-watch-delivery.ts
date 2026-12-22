import { createHash } from 'node:crypto';
import type { XWatchlist } from '@jarvis/contracts';
import type { InboxStore } from '../inbox/store.js';
import { withoutIdComment } from '../inbox/note.js';
import { BrainCommsRefusal, MAX_BRAIN_MESSAGE_CHARACTERS } from '../pi/brain/comms.js';
import { isResetWatch, strongestPriority, watchPriority } from './source-priority.js';
import { watchAlertText, currentMatches, type WatchNotice } from './x-watch-rules.js';
import type { ProactiveEventSink } from './events/types.js';
import { groupKey } from './events/priority/signals.js';
import type { PiProactiveEvidence } from '../pi/store.js';
import type { FindingInput, ProactiveItemsStore } from './store.js';

/** Automatic X results are findings. Notes saved for them by earlier releases still settle their own replays. */
type SavedXNotes = Pick<InboxStore, 'find'> | undefined;
const maxFindingBodyLength = 4_000;
const maxFindingTitleLength = 200;

function xFinding(dedupeKey: string, title: string, body: string, urgency: FindingInput['urgency'], observedAt: string): FindingInput {
  return {
    dedupeKey, keepExisting: true, ownerRequested: true, body, urgency,
    title: title.length <= maxFindingTitleLength ? title : title.slice(0, maxFindingTitleLength - 1) + '…',
    category: 'news', dueAt: null, runId: null,
    evidence: [{ source: 'x', label: 'People and topics on X', observedAt: new Date(observedAt).toISOString() }],
  };
}

export function createXFindingDelivery(items: Pick<ProactiveItemsStore, 'upsertFinding'>, notes?: SavedXNotes,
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
      for (const entry of evidence) {
        const matches = currentMatches(watches, entry.xWatchIds, entry.xWatchRevision);
        if (!matches) throw new BrainCommsRefusal('The X watch changed since this post was received.');
        if (!matches.length) throw new BrainCommsRefusal('This X finding no longer has an active watch.');
        inboxOnly ||= matches.every(watch => watch.delivery === 'inbox');
      }
    }
    if (!inboxOnly && Array.from(message).length > MAX_BRAIN_MESSAGE_CHARACTERS) {
      throw new BrainCommsRefusal('Shorten the finding so the message and its source links fit in the notification.');
    }
    // A replay after a saved result must deliver the same saved finding, even if PI rephrased it.
    const note = await notes?.find(id, signal);
    if (note) {
      const savedBody = withoutIdComment(note.content).replace(/^# [^\n]*\n+/u, '').split('\n## Trail\n')[0]!.trim();
      return { id, path: note.path, title: note.title, text: savedBody, inboxOnly: note.closed || inboxOnly };
    }
    if (message.length > maxFindingBodyLength) {
      throw new BrainCommsRefusal('Shorten the finding so it and its source links fit in the Inbox.');
    }
    signal.throwIfAborted();
    const item = await items.upsertFinding(xFinding('x-finding:' + id, title, message, 'normal', evidence[0]!.observedAt!));
    return { id, itemId: item.id, title: item.title, text: item.body,
      inboxOnly: item.state === 'dismissed' || item.state === 'snoozed' || inboxOnly };
  };
}

export function createXWatchDelivery(
  items: Pick<ProactiveItemsStore, 'upsertFinding' | 'listByKey'>,
  notes: SavedXNotes,
  pushMessage: (id: string, text: string, signal: AbortSignal, title?: string) => Promise<void>,
  review?: ProactiveEventSink,
  readActive?: () => Promise<XWatchlist>,
  onSkipped?: (reason: 'watch_changed' | 'watch_inactive') => void,
  chatSaved?: (postId: string) => Promise<boolean>,
) {
  async function current(received: DeliveryNotice) {
    if (!readActive) return received;
    const { watches } = await readActive();
    const ids = received.watchIds ?? (received.reset ? watches.filter(isResetWatch).map(watch => watch.id) : []);
    const active = currentMatches(watches, ids, received.watchRevision);
    if (!active) { onSkipped?.('watch_changed'); return; }
    const matches = received.reset || received.resetFact ? active.filter(isResetWatch) : active;
    if (!matches.length) { onSkipped?.('watch_inactive'); return; }
    const priority = strongestPriority(matches.map(watchPriority));
    return { ...received, priority, reset: received.reset && priority === 'critical',
      push: received.push && matches.some(watch => watch.delivery === 'push') };
  }
  return async (received: DeliveryNotice, signal: AbortSignal) => {
    const notice = await current(received);
    if (!notice) return;
    const url = 'https://x.com/i/web/status/' + notice.id;
    let itemDetail: Record<string, string> = {};
    let delivery = notice.push ? 'push' : 'inbox';
    // A prior attempt may have committed Inbox or Chat before the event enqueue failed.
    // Reconcile those receipts before letting a downgrade change the post's delivery path.
    const id = createHash('sha256').update('x-watch-post:' + notice.id).digest('hex').slice(0, 32);
    const key = 'x-watch:' + id;
    const changed = received.reset && (!notice.reset || received.push !== notice.push);
    const saved = changed && await chatSaved?.(notice.id);
    const note = !saved && (changed || notice.reset) ? await notes?.find(id, signal) : undefined;
    const prior = changed && !saved && (note ?? (await items.listByKey(key, 1))[0]);
    if (saved || prior) {
      itemDetail = { inboxId: id, ...(note ? { path: note.path } : {}) };
      delivery = saved ? 'already_notified' : 'inbox_only';
    } else if (notice.reset) {
      // The owner's immediate reset alert contains the derived Copenhagen time and source link.
      const text = watchAlertText(notice);
      if (note?.closed) return;
      if (!note) {
        signal.throwIfAborted();
        const item = await items.upsertFinding(xFinding(key, notice.title, text, 'time_critical', notice.createdAt));
        if (item.state === 'dismissed') return;
      }
      const latest = await current(notice);
      if (!latest) return;
      const push = latest.reset && latest.push;
      if (push) await pushMessage(notice.id, text, signal, notice.title);
      itemDetail = { inboxId: id, ...(note ? { path: note.path } : {}) };
      delivery = push ? 'already_notified' : 'inbox_only';
    }
    // PI may share the wake across posts. Each post still receives its own review outcome.
    const group = itemDetail.inboxId ? undefined : groupKey('x-watch', ...[...new Set(notice.watchIds ?? [])].sort());
    await review?.enqueue({
      source: 'x', kind: 'watch.matched', dedupeKey: 'x:watched-post:' + notice.id, material: notice.id,
      occurredAt: new Date(notice.createdAt), summary: notice.title,
      signals: { group, importance: notice.priority },
      detail: { postId: notice.id, url, watchIds: notice.watchIds ?? [], delivery, ...itemDetail,
        ...(notice.watchRevision ? { watchRevision: notice.watchRevision } : {}),
        ...(notice.resetFact ? { content: notice.resetFact } : {}),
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
