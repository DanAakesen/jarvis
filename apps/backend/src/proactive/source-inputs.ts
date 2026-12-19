import type { XWatchlist, XWatch } from '@jarvis/contracts';
import type { ProactiveSettings } from './types.js';
import { feedItems, strongestPriority, watchPriority } from './source-priority.js';
import { currentMatches } from './x-watch-rules.js';
import { validateFeedUrl } from './sources/news-url.js';
import { groupKey } from './events/priority/signals.js';
import type { SourceInput } from './events/priority/service.js';
import { isPromptXWatchEvent, type QueuedEvent } from './events/types.js';
import { contentField, eventContent } from './events/content.js';

type SourceRow = Pick<QueuedEvent, 'id' | 'source' | 'kind' | 'detail'>;
type Eligibility = SourceInput & { matches?: XWatch[] };

/** Shared by scoring, queue fallback and final notice delivery. A failed read is never a removal. */
export async function sourceEligibility(
  events: readonly SourceRow[], read: () => Promise<ProactiveSettings>, readWatches?: (() => Promise<XWatchlist>) | undefined,
) {
  const result = new Map<string, Eligibility>();
  for (const event of events) {
    if (event.source !== 'x' || event.kind !== 'watch.matched' || !event.detail.inboxId) continue;
    const delivery = event.detail.delivery;
    if (delivery === 'already_notified' || delivery === 'inbox_only') {
      result.set(event.id, { receipt: delivery === 'already_notified' ? 'x:chat_saved' : 'x:inbox_only' });
    }
  }
  const posts = events.filter(event => isPromptXWatchEvent(event) && Array.isArray(event.detail.watchIds));
  const stories = events.filter(event => event.source === 'news' && Array.isArray(event.detail.feedKeys));
  if (!posts.length && !stories.length) return result;
  const settings = await read().catch(() => undefined);
  const feeds = settings && feedItems(settings).map(({ url, priority }) =>
    ({ key: groupKey('news-feed', validateFeedUrl(url)?.href), priority }));
  for (const story of stories) {
    const keys = story.detail.feedKeys;
    const current = feeds?.filter(feed => Array.isArray(keys) && keys.includes(feed.key));
    result.set(story.id, !settings || settings.paused ? { defer: true } : !settings.sources.news || !current?.length
      ? { unavailable: 'source disabled' } : { importance: strongestPriority(current.map(item => item.priority)) });
  }
  const watches = posts.length && settings?.sources.x && readWatches
    ? await readWatches().then(value => value.watches).catch(() => undefined) : [];
  for (const event of posts) {
    if (!settings || settings.paused || !watches || (settings.sources.x && !readWatches)) { result.set(event.id, { defer: true }); continue; }
    const matches = currentMatches(watches, event.detail.watchIds, event.detail.watchRevision);
    result.set(event.id, matches?.length ? { matches, importance: strongestPriority(matches.map(watchPriority)) }
      : { unavailable: matches ? 'source disabled' : 'source changed' });
  }
  return result;
}

/** Resolve current owner settings in one read per batch. Only the signal and PI verdict may survive screening. */
export function createSourceInputs(
  read: () => Promise<ProactiveSettings>, readWatches: () => Promise<XWatchlist>, live: (id: string) => string | undefined,
) {
  return async (events: readonly SourceRow[], metadataOnly = false) => {
    const overrides = await sourceEligibility(events, read, readWatches);
    if (metadataOnly) return overrides;
    for (const event of events) {
      const eligibility = overrides.get(event.id);
      if (!eligibility?.matches) continue;
      const { matches, importance } = eligibility;
      const { postId } = event.detail;
      const text = typeof postId === 'string' ? live(postId) : undefined;
      // A verified, derived reset fact survives expiry. Never infer a post's relevance from its URL or re-fetch it.
      if (!text && !event.detail.content) {
        overrides.set(event.id, { unavailable: 'unread:text_unavailable' });
        continue;
      }
      overrides.set(event.id, {
        importance,
        content: text ? eventContent(contentField('Watch', matches.map(match => match.interest).join(' / '), 96), text) : undefined,
      });
    }
    return overrides;
  };
}
