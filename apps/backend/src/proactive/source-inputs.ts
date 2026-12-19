import type { XWatchlist, XWatch } from '@jarvis/contracts';
import type { ProactiveSettings } from './types.js';
import { feedItems, strongestPriority, watchPriority } from './source-priority.js';
import { newsEvidence } from './events/news-evidence.js';
import { currentMatches, watchRevision } from './x-watch-rules.js';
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
  metadataOnly = false,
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
    ({ key: groupKey('news-feed', validateFeedUrl(url)?.href)!, priority }));
  for (const story of stories) {
    const keys = story.detail.feedKeys;
    const current = feeds?.filter(feed => Array.isArray(keys) && keys.includes(feed.key));
    if (!settings || settings.paused) { result.set(story.id, { defer: true }); continue; }
    if (!settings.sources.news || !current?.length) { result.set(story.id, { unavailable: 'source disabled' }); continue; }
    // Prefer the strongest active supplier, using settings order for ties. Never lend its
    // priority to a headline that appeared only in a different feed.
    const importance = strongestPriority(current.map(item => item.priority));
    const key = current.find(item => item.priority === importance)!.key;
    const versions = story.detail.feedVersions;
    const version = Array.isArray(versions) && Array.isArray(keys) ? versions[keys.indexOf(key)] : undefined;
    const fingerprint = typeof version === 'string' ? version : key;
    if (metadataOnly) { result.set(story.id, { importance, fingerprint }); continue; }
    const selected = newsEvidence(story.detail).find(entry => entry.key === key);
    result.set(story.id, selected
      ? { importance, fingerprint, detail: { content: selected.content, feedKeys: [key] } }
      : { defer: true });
  }
  const watches = posts.length && settings?.sources.x && readWatches
    ? await readWatches().then(value => value.watches).catch(() => undefined) : [];
  for (const event of posts) {
    if (!settings || settings.paused || !watches || (settings.sources.x && !readWatches)) { result.set(event.id, { defer: true }); continue; }
    const matches = currentMatches(watches, event.detail.watchIds, event.detail.watchRevision);
    result.set(event.id, matches?.length
      ? { matches, fingerprint: groupKey('x-interests', watchRevision(matches)), importance: strongestPriority(matches.map(watchPriority)) }
      : { unavailable: matches ? 'source disabled' : 'source changed' });
  }
  return result;
}

/** Resolve current owner settings in one read per batch. Only the signal and PI verdict may survive screening. */
export function createSourceInputs(
  read: () => Promise<ProactiveSettings>, readWatches: () => Promise<XWatchlist>, live: (id: string) => string | undefined,
) {
  return async (events: readonly SourceRow[], metadataOnly = false) => {
    const overrides = await sourceEligibility(events, read, readWatches, metadataOnly);
    if (metadataOnly) return overrides;
    for (const event of events) {
      const eligibility = overrides.get(event.id);
      if (!eligibility?.matches) continue;
      const { matches, importance, fingerprint } = eligibility;
      const { postId } = event.detail;
      const text = typeof postId === 'string' ? live(postId) : undefined;
      // A verified, derived reset fact survives expiry. Never infer a post's relevance from its URL or re-fetch it.
      if (!text && !event.detail.content) {
        overrides.set(event.id, { unavailable: 'unread:text_unavailable' });
        continue;
      }
      overrides.set(event.id, {
        importance, fingerprint,
        content: text ? eventContent(contentField('Watch', matches.map(match => match.interest).join(' / '), 96), text) : undefined,
      });
    }
    return overrides;
  };
}
