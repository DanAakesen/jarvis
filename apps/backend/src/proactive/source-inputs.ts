import type { XWatchlist } from '@jarvis/contracts';
import type { ProactiveSettings } from './types.js';
import { feedItems, strongestPriority, watchPriority } from './source-priority.js';
import { currentMatches } from './x-watch-rules.js';
import { validateFeedUrl } from './sources/news-url.js';
import { groupKey } from './events/priority/signals.js';
import type { SourceInput } from './events/priority/service.js';
import { isPromptXWatchEvent, type QueuedEvent } from './events/types.js';
import { contentField, eventContent } from './events/content.js';

/** Resolve current owner settings in one read per batch. Only the signal and PI verdict may survive screening. */
export function createSourceInputs(
  read: () => Promise<ProactiveSettings>, readWatches: () => Promise<XWatchlist>, live: (id: string) => string | undefined,
) {
  return async (events: readonly QueuedEvent[]) => {
    const overrides = new Map<string, SourceInput>();
    for (const event of events) {
      if (event.source !== 'x' || event.kind !== 'watch.matched' || !event.detail.inboxId) continue;
      const delivery = event.detail.delivery;
      if (delivery === 'already_notified' || delivery === 'inbox_only') {
        overrides.set(event.id, { receipt: delivery === 'already_notified' ? 'x:chat_saved' : 'x:inbox_only' });
      }
    }
    const posts = events.filter(isPromptXWatchEvent);
    const stories = events.filter(event => event.source === 'news' && Array.isArray(event.detail.feedKeys));
    if (!posts.length && !stories.length) return overrides;
    const settings = await read();
    const feeds = feedItems(settings).map(({ url, priority }) =>
      ({ key: groupKey('news-feed', validateFeedUrl(url)?.href), priority }));
    for (const story of stories) {
      const keys = story.detail.feedKeys;
      const current = feeds.filter(feed => Array.isArray(keys) && keys.includes(feed.key));
      overrides.set(story.id, !settings.sources.news || !current.length ? { unavailable: 'source disabled' }
        : { importance: strongestPriority(current.map(item => item.priority)) });
    }
    const watches = posts.length && settings.sources.x ? (await readWatches()).watches : [];
    for (const event of posts) {
      const { postId, watchIds } = event.detail;
      const matches = currentMatches(watches, watchIds, event.detail.watchRevision);
      if (!matches?.length) {
        overrides.set(event.id, { unavailable: matches ? 'source disabled' : 'source changed' });
        continue;
      }
      const text = typeof postId === 'string' ? live(postId) : undefined;
      // A verified, derived reset fact survives expiry. Never infer a post's relevance from its URL or re-fetch it.
      if (!text && !event.detail.content) {
        overrides.set(event.id, { unavailable: 'unread:text_unavailable' });
        continue;
      }
      overrides.set(event.id, {
        importance: strongestPriority(matches.map(watchPriority)),
        content: text ? eventContent(contentField('Watch', matches.map(match => match.interest).join(' / '), 96), text) : undefined,
      });
    }
    return overrides;
  };
}
