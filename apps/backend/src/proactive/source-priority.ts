import {
  defaultTiboResetWatch, isSourcePriority, normalizePrioritizedXWatches, normalizeXWatches,
  type NewsFeedItem, type PrioritizedXWatch, type SourcePriority, type XWatch,
} from '@jarvis/contracts';
import { validateFeedUrl } from './sources/news-url.js';

export function strongestPriority(values: SourcePriority[]): SourcePriority {
  return values.includes('critical') ? 'critical' : values.includes('high') ? 'high' : 'normal';
}

export function isResetWatch(watch: XWatch): boolean {
  return watch.id === defaultTiboResetWatch.id && watch.handle === defaultTiboResetWatch.handle;
}

export function watchPriority(watch: XWatch): SourcePriority {
  return 'priority' in watch && isSourcePriority(watch.priority) ? watch.priority : isResetWatch(watch) ? 'critical' : 'normal';
}

export function storedWatches(value: unknown): XWatch[] | null {
  return normalizeXWatches(value) ?? normalizePrioritizedXWatches(value);
}

export function prioritizedWatches(watches: XWatch[], previous = watches): PrioritizedXWatch[] {
  const prior = new Map(previous.map(watch => [watch.id, watchPriority(watch)]));
  return watches.map(watch => ({ ...watch, priority: prior.get(watch.id) ?? 'normal' }));
}

export function legacyWatches(watches: XWatch[]): XWatch[] {
  return watches.map(({ id, handle, interest, delivery, enabled }) => ({ id, handle, interest, delivery, enabled }));
}

type Feeds = { newsFeeds: string[]; newsFeedItems?: NewsFeedItem[] };

function feedKey(url: string): string {
  return validateFeedUrl(url)?.href ?? url;
}

export function feedItems(settings: Feeds, urls = settings.newsFeeds): NewsFeedItem[] {
  const prior = new Map(settings.newsFeedItems?.map(item => [feedKey(item.url), item.priority]));
  return urls.map(url => ({ url, priority: prior.get(feedKey(url)) ?? 'normal' }));
}

export function updateFeeds(current: Feeds, patch: Partial<Feeds>): Feeds {
  const items = patch.newsFeedItems?.map(item => ({ ...item })) ?? feedItems(current, patch.newsFeeds);
  return { newsFeeds: items.map(item => item.url), newsFeedItems: items };
}

export function storedFeeds(value: unknown, defaults: string[]): Feeds {
  if (Array.isArray(value) && value.every(url => typeof url === 'string')) return { newsFeeds: value };
  if (Array.isArray(value) && value.every(item => typeof item?.url === 'string' && isSourcePriority(item.priority))) {
    return { newsFeeds: value.map(item => item.url), newsFeedItems: value };
  }
  return { newsFeeds: [...defaults] };
}
