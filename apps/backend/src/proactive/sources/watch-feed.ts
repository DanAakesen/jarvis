import { parse as parseDomain } from 'tldts';
import { createHash } from 'node:crypto';
import { parseFeed, type ParsedNewsItem } from './news-parse.js';
import { validateFeedUrl } from './news-url.js';
import { FEED_MAX_REDIRECTS, fetchFeedText, NewsFetchError, type NewsFetchFailure } from './safe-fetch.js';

const MAX_ITEMS = 20;
const hash = (value: string, length: number) => createHash('sha256').update(value).digest('hex').slice(0, length);

/** Keep a second key for feeds that mint a different GUID and link on every read. */
export function titleKey(item: Pick<ParsedNewsItem, 'title' | 'publishedAt'>): string {
  const title = item.title.normalize('NFKC').replace(/<[^>]*>/gu, ' ').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().toLowerCase();
  return hash(`${title}\u0000${item.publishedAt.toISOString()}`, 16);
}

type WatchItem = ParsedNewsItem & { readonly itemKey?: string };

// Atom often supplies only updated. Editing the page must not announce the same item again.
export function watchItemKey(item: WatchItem): string {
  if (item.itemKey) return item.itemKey;
  const address = item.link ?? item.identity;
  if (address?.startsWith('tag:')) return hash(address, 16);
  if (address?.startsWith('https://') && URL.canParse(address)) {
    const url = new URL(address);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.*|fbclid|gclid)$/iu.test(key)) url.searchParams.delete(key);
    }
    if (url.pathname !== '/' || url.search || url.hash) return hash(url.origin + url.pathname + url.search + url.hash, 16);
  }
  return titleKey(item);
}

export interface DiscoveredWatchFeed { feedUrl: string; items: WatchItem[] }
export type WatchFeedFailure = NewsFetchFailure | 'invalid_feed';
/** `page` also accepts an HTML page, for feed discovery; `feed` (the default) accepts only RSS or Atom. */
export type WatchFeedFetcher = (url: URL, options: { signal: AbortSignal; accept?: 'feed' | 'page' }) => Promise<string>;
export const fetchWatchFeed: WatchFeedFetcher = (url, options) =>
  fetchFeedText(url, { signal: options.signal, maxRedirects: FEED_MAX_REDIRECTS, ...(options.accept ? { accept: options.accept } : {}) });

function newestItems(items: ParsedNewsItem[]): WatchItem[] {
  // Detect shared pages before cutting the feed. Keep the resolved key for both the marker and the queue.
  const keys = items.map(watchItemKey);
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return items.map((item, index) => {
    const key = keys[index]!;
    return { ...item, itemKey: counts.get(key) === 1 ? key : titleKey(item) };
  }).sort((left, right) => right.publishedAt.getTime() - left.publishedAt.getTime() || left.itemKey.localeCompare(right.itemKey))
    .slice(0, MAX_ITEMS);
}

function failureOf(error: unknown, signal: AbortSignal): WatchFeedFailure {
  signal.throwIfAborted();
  return error instanceof NewsFetchError ? error.reason : 'read_failed';
}

/** Fetches and parses a feed under the hostile-input rules: newest items first, at most `MAX_ITEMS`. */
export async function readWatchFeed(
  feedUrl: string, fetchFeed: WatchFeedFetcher, signal: AbortSignal, now: Date,
): Promise<{ items: WatchItem[] } | { failure: WatchFeedFailure }> {
  const url = validateFeedUrl(feedUrl);
  if (!url) return { failure: 'blocked_address' };
  let xml: string;
  try { xml = await fetchFeed(url, { signal }); } catch (error) { return { failure: failureOf(error, signal) }; }
  const items = parseFeed(xml, now);
  return !items?.length ? { failure: 'invalid_feed' } : { items: newestItems(items) };
}

/** At most this many addresses are tried for one address, within one deadline. */
const DISCOVERY_MAX_FETCHES = 6;
const DISCOVERY_TIMEOUT_MS = 25_000;
const DISCOVERY_PAGE_SCAN_CHARS = 200_000;
/** Feed paths many projects and repository hosts publish, tried below the given address. */
const wellKnownFeedPaths = ['feed.xml', 'atom.xml', 'rss.xml', 'feed'];

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'iu').exec(tag);
  return match ? match[1] ?? match[2] ?? match[3] : undefined;
}

/** The RSS or Atom links a page declares in `<link rel="alternate">`. Every one is validated. */
export function declaredFeedLinks(html: string, base: URL): URL[] {
  const links: URL[] = [];
  for (const [tag] of html.slice(0, DISCOVERY_PAGE_SCAN_CHARS).matchAll(/<link\b[^>]{0,1000}>/giu)) {
    const rel = attribute(tag, 'rel')?.toLowerCase().split(/\s+/u) ?? [];
    const type = attribute(tag, 'type')?.toLowerCase().trim();
    const href = attribute(tag, 'href');
    if (!rel.includes('alternate') || (type !== 'application/atom+xml' && type !== 'application/rss+xml') || !href) continue;
    let url: URL | null;
    try { url = validateFeedUrl(new URL(href.replace(/&amp;/gu, '&'), base).href); } catch { url = null; }
    if (url && !links.some(link => link.href === url.href)) links.push(url);
  }
  return links;
}

function wellKnownFeeds(base: URL): URL[] {
  const path = base.pathname.replace(/\/+$/u, '');
  return (path ? ['releases.atom', ...wellKnownFeedPaths] : wellKnownFeedPaths).flatMap(suffix => {
    const url = validateFeedUrl(`${base.origin}${path}/${suffix}`);
    return url ? [url] : [];
  });
}

// Check the literal input first. URL parsing alone erases default ports, dot segments, fragments and empty credentials.
// Use ICANN boundaries, rejecting private suffixes too: a tenant label must never become part of a supplied hostname.
export function discoveryAddress(address: string): URL | null {
  if (address.length > 300 || !/^https:\/\/[a-zA-Z0-9.-]+(?:\/|\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99})?$/u.test(address)) return null;
  const url = validateFeedUrl(address);
  if (!url || url.hostname.endsWith('.')) return null;
  if (url.pathname !== '/') return url.hostname === 'github.com' ? url : null;
  const { domain, isIcann, subdomain } = parseDomain(url.hostname, { allowPrivateDomains: true });
  return isIcann && domain && !subdomain ? url : null;
}

/**
 * Finds the feed from a home page or repository, with no browsing by PI: the address
 * itself when it is a feed, then the feeds the page declares, then a few well-known paths. Every address, including each
 * redirect, passes the same checks as the poller's reads (https, public name and address, size and time limits).
 */
export async function discoverWatchFeed(
  address: string, fetchFeed: WatchFeedFetcher, signal: AbortSignal, now: Date,
): Promise<DiscoveredWatchFeed | { failure: WatchFeedFailure | 'no_feed' }> {
  const start = discoveryAddress(address);
  if (!start) return { failure: 'blocked_address' };
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
  let page = '';
  try {
    page = await fetchFeed(start, { signal: bounded, accept: 'page' });
  } catch (error) {
    const failure = failureOf(error, signal);
    if (failure === 'blocked_address') return { failure };
  }
  const own = page ? parseFeed(page, now) : null;
  // A page read allows HTML. Even XML-looking content must pass the poller's stricter MIME and date checks.
  const candidates = [...(own ? [start] : []), ...declaredFeedLinks(page, start), ...wellKnownFeeds(start)]
    .filter((url, index, all) => all.findIndex(other => other.href === url.href) === index)
    .slice(0, DISCOVERY_MAX_FETCHES - 1);
  for (const candidate of candidates) {
    if (bounded.aborted) break;
    const read = await readWatchFeed(candidate.href, fetchFeed, bounded, now)
      .catch((): { failure: WatchFeedFailure } => ({ failure: 'timeout' }));
    if ('items' in read) return { feedUrl: candidate.href, items: read.items };
  }
  signal.throwIfAborted();
  return { failure: 'no_feed' };
}
