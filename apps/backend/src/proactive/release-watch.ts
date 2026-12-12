import { parse as parseDomain } from 'tldts';
import { createHash } from 'node:crypto';
import { contentField, contentText, EVENT_CONTENT_KEY, eventContent } from './events/content.js';
import type { ProactiveEventInput, ProactiveEventSink } from './events/types.js';
import { parseFeed, type ParsedNewsItem } from './sources/news-parse.js';
import { validateFeedUrl } from './sources/news-url.js';
import { FEED_MAX_REDIRECTS, fetchFeedText, NewsFetchError, type NewsFetchFailure } from './sources/safe-fetch.js';
import { dayKey, nextSlotAfter } from './time.js';

/**
 * Release watches (#2464): product release feeds (RSS or Atom) Jarvis follows for the owner. Jarvis keeps the list itself: its
 * scheduled morning look adds the products that matter to him and drops the ones that no longer do, and a conversation can
 * correct it. The list is data in the global settings store; nothing about a product lives in code. `live` items wake PI
 * promptly within the bounded prompt wake allowance shared with X watch matches; `morning` items wait for the 07:00 look.
 */
export const releaseWatchModes = ['live', 'morning'] as const;
export type ReleaseWatchMode = typeof releaseWatchModes[number];
export const releaseWatchAuthors = ['jarvis', 'owner'] as const;
export interface ReleaseWatch {
  readonly id: string;
  readonly name: string;
  readonly feedUrl: string;
  readonly mode: ReleaseWatchMode;
  /** `jarvis` when a background look added it, `owner` when it was added in a conversation with him. */
  readonly addedBy: typeof releaseWatchAuthors[number];
  /** Why it matters to him, in Jarvis's words; release messages use it for their "why it matters" line. */
  readonly reason: string;
}
/** A product the owner asked Jarvis to stop watching. Jarvis never adds it back on its own. */
export interface DeclinedRelease {
  readonly name: string;
  readonly feedUrl?: string;
  readonly at: string;
  readonly messageId?: string;
}
export interface ReleaseWatchlist { readonly watches: ReleaseWatch[]; readonly declined: DeclinedRelease[] }

/** At most 20 products, at most 8 of them pushed live: the rest wait for the morning check-in. */
export const MAX_RELEASE_WATCHES = 20;
export const MAX_LIVE_RELEASE_WATCHES = 8;
export const MAX_DECLINED_RELEASES = 100;
export const RELEASE_WATCH_NAME_MAX = 80;
export const RELEASE_WATCH_REASON_MAX = 160;
export const RELEASE_POLL_MS = 5 * 60_000;
/** The event source and kind; `detail.mode` says whether it may force a prompt wake (`isPromptWatchEvent`). */
export const RELEASE_EVENT_SOURCE = 'release';
export const RELEASE_EVENT_KIND = 'item.published';

/** Newest items read from one feed. */
const MAX_ITEMS = 20;
/** Item markers kept per watch: more than one read can return, so an item still in the feed is never seen as new. */
const SEEN_MAX = 60;
/** Includes the one live item. A changing feed cannot fill the morning queue. */
const MAX_RELEASES_PER_DAY = 3;
/** An item older than this when first seen is recorded, not reported: it is backlog, and the queue would settle it stale. */
const REPORT_MAX_AGE_MS = 24 * 60 * 60_000;
const FETCH_CONCURRENCY = 5;

export const releaseMarkerKey = (watchId: string) => `release_watch.seen.${watchId}`;

/** Text as one clean line of at most `max` characters, or null when it is not text, empty or too long. */
export function releaseText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return text && Array.from(text).length <= max ? text : null;
}

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/** The stored list, or null when any entry is invalid, two share an id, name or feed, or a cap is exceeded. */
export function normalizeReleaseWatches(value: unknown): ReleaseWatch[] | null {
  if (!Array.isArray(value) || value.length > MAX_RELEASE_WATCHES) return null;
  const watches: ReleaseWatch[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    const name = releaseText(record.name, RELEASE_WATCH_NAME_MAX);
    const reason = releaseText(record.reason, RELEASE_WATCH_REASON_MAX);
    const url = typeof record.feedUrl === 'string' ? validateFeedUrl(record.feedUrl.trim()) : null;
    if (typeof record.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/u.test(record.id) || !name || !reason || !url ||
        !(releaseWatchModes as readonly unknown[]).includes(record.mode) ||
        !(releaseWatchAuthors as readonly unknown[]).includes(record.addedBy)) return null;
    if (watches.some(watch => watch.id === record.id || watch.feedUrl === url.href || sameName(watch.name, name))) return null;
    watches.push({
      id: record.id, name, feedUrl: url.href, mode: record.mode as ReleaseWatchMode,
      addedBy: record.addedBy as ReleaseWatch['addedBy'], reason,
    });
  }
  return watches.filter(watch => watch.mode === 'live').length <= MAX_LIVE_RELEASE_WATCHES ? watches : null;
}

export function normalizeDeclinedReleases(value: unknown): DeclinedRelease[] | null {
  if (!Array.isArray(value) || value.length > MAX_DECLINED_RELEASES) return null;
  const declined: DeclinedRelease[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    const name = releaseText(record.name, RELEASE_WATCH_NAME_MAX);
    const url = record.feedUrl === undefined ? undefined : typeof record.feedUrl === 'string' ? validateFeedUrl(record.feedUrl) : null;
    if (!name || url === null || typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) return null;
    const messageId = record.messageId;
    if (messageId !== undefined && (typeof messageId !== 'string' || !/^[1-9]\d{0,18}$/u.test(messageId))) return null;
    declined.push({ name, ...(url ? { feedUrl: url.href } : {}), at: new Date(record.at).toISOString(), ...(messageId ? { messageId } : {}) });
  }
  return declined;
}

export function matchesDecline(entry: DeclinedRelease, name: string, feedUrl?: string): boolean {
  return sameName(entry.name, name) || (feedUrl !== undefined && entry.feedUrl === feedUrl);
}

const hash = (value: string, length: number) => createHash('sha256').update(value).digest('hex').slice(0, length);

/** Keep a second key for feeds that mint a different GUID and link on every read. */
function titleKey(item: Pick<ParsedNewsItem, 'title' | 'publishedAt'>): string {
  const title = item.title.normalize('NFKC').replace(/<[^>]*>/gu, ' ').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().toLowerCase();
  return hash(`${title}\u0000${item.publishedAt.toISOString()}`, 16);
}

type ReleaseItem = ParsedNewsItem & { readonly releaseKey?: string };

// Atom often supplies only updated. Editing the release notes must not announce the same tag again.
export function releaseItemKey(item: ReleaseItem): string {
  if (item.releaseKey) return item.releaseKey;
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

export interface DiscoveredReleaseFeed { feedUrl: string; items: ReleaseItem[] }
export type ReleaseFeedFailure = NewsFetchFailure | 'invalid_feed';
/** `page` also accepts an HTML page, for feed discovery; `feed` (the default) accepts only RSS or Atom. */
export type ReleaseFeedFetcher = (url: URL, options: { signal: AbortSignal; accept?: 'feed' | 'page' }) => Promise<string>;
export const fetchReleaseFeed: ReleaseFeedFetcher = (url, options) =>
  fetchFeedText(url, { signal: options.signal, maxRedirects: FEED_MAX_REDIRECTS, ...(options.accept ? { accept: options.accept } : {}) });

function newestItems(items: ParsedNewsItem[]): ReleaseItem[] {
  // Detect shared changelog pages before cutting the feed. Keep the resolved key for both the marker and the queue.
  const keys = items.map(releaseItemKey);
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return items.map((item, index) => {
    const key = keys[index]!;
    return { ...item, releaseKey: counts.get(key) === 1 ? key : titleKey(item) };
  }).sort((left, right) => right.publishedAt.getTime() - left.publishedAt.getTime() || left.releaseKey.localeCompare(right.releaseKey))
    .slice(0, MAX_ITEMS);
}

function failureOf(error: unknown, signal: AbortSignal): ReleaseFeedFailure {
  signal.throwIfAborted();
  return error instanceof NewsFetchError ? error.reason : 'read_failed';
}

/** Fetches and parses a feed under the hostile-input rules: newest items first, at most `MAX_ITEMS`. */
export async function readReleaseFeed(
  feedUrl: string, fetchFeed: ReleaseFeedFetcher, signal: AbortSignal, now: Date,
): Promise<{ items: ReleaseItem[] } | { failure: ReleaseFeedFailure }> {
  const url = validateFeedUrl(feedUrl);
  if (!url) return { failure: 'blocked_address' };
  let xml: string;
  try { xml = await fetchFeed(url, { signal }); } catch (error) { return { failure: failureOf(error, signal) }; }
  const items = parseFeed(xml, now);
  return !items?.length ? { failure: 'invalid_feed' } : { items: newestItems(items) };
}

/** At most this many addresses are tried for one product, within one deadline. */
const DISCOVERY_MAX_FETCHES = 6;
const DISCOVERY_TIMEOUT_MS = 25_000;
const DISCOVERY_PAGE_SCAN_CHARS = 200_000;
/** Feed paths many projects and repository hosts publish, tried below the given address. */
const wellKnownFeedPaths = ['releases.atom', 'releases.rss', 'feed.xml', 'atom.xml', 'rss.xml', 'feed'];

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'iu').exec(tag);
  return match ? match[1] ?? match[2] ?? match[3] : undefined;
}

/** The RSS or Atom links a page declares in `<link rel="alternate">`, release feeds first. Every one is validated. */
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
  return links.sort((left, right) => Number(!/release/iu.test(left.pathname)) - Number(!/release/iu.test(right.pathname)));
}

function wellKnownFeeds(base: URL): URL[] {
  const path = base.pathname.replace(/\/+$/u, '');
  return wellKnownFeedPaths.flatMap(suffix => {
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
  return isIcann && domain && (!subdomain || subdomain === 'www') ? url : null;
}

/**
 * Finds the release feed for a product from its home page or repository, with no browsing by PI: the address
 * itself when it is a feed, then the feeds the page declares, then a few well-known paths. Every address, including each
 * redirect, passes the same checks as the poller's reads (https, public name and address, size and time limits).
 */
export async function discoverReleaseFeed(
  address: string, fetchFeed: ReleaseFeedFetcher, signal: AbortSignal, now: Date,
): Promise<DiscoveredReleaseFeed | { failure: ReleaseFeedFailure | 'no_feed' }> {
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
    const read = await readReleaseFeed(candidate.href, fetchFeed, bounded, now)
      .catch((): { failure: ReleaseFeedFailure } => ({ failure: 'timeout' }));
    if ('items' in read) return { feedUrl: candidate.href, items: read.items };
  }
  signal.throwIfAborted();
  return { failure: 'no_feed' };
}

function nextMorning(now: Date): Date {
  const next = nextSlotAfter(now);
  return next.key.endsWith('T07:00') ? next.at : nextSlotAfter(next.at).at;
}

/** The owner-facing event for one new item. Feed text is bounded, cleaned and carried only as `content`: data, never instructions. */
export function releaseEvent(watch: ReleaseWatch, item: ReleaseItem, now: Date): ProactiveEventInput {
  const identity = `release:${hash(watch.feedUrl, 16)}:${releaseItemKey(item)}`;
  // A feed title may carry markup; only its words are kept.
  const plainTitle = item.title.replace(/<[^>]*>/gu, ' ');
  const title = contentText(plainTitle, 160);
  const content = eventContent(contentField('Release', plainTitle, 160), contentField('Notes', item.excerpt, 300));
  return {
    source: RELEASE_EVENT_SOURCE,
    kind: RELEASE_EVENT_KIND,
    dedupeKey: identity,
    identity,
    material: identity,
    occurredAt: item.publishedAt.getTime() > now.getTime() ? now : item.publishedAt,
    summary: `${watch.name}: ${title ?? 'new release'}`,
    ...(watch.mode === 'morning' ? { notBeforeAt: nextMorning(now) } : {}),
    // A live watch is one the owner asked to hear about at once: the screen never closes it on score alone.
    ...(watch.mode === 'live' ? { signals: { importance: 'high' as const } } : {}),
    detail: {
      watchId: watch.id, mode: watch.mode,
      // Jarvis's own words on why this product matters to the owner: the base for the "why it matters" line.
      why: watch.reason,
      // Release feeds are feeds: they follow the News source switch and cite it as evidence.
      evidenceSources: ['news'],
      ...(content ? { [EVENT_CONTENT_KEY]: content } : {}),
    },
  };
}

export interface ReleaseMarker {
  readonly recordedAt: number;
  readonly seen: readonly string[];
  readonly titles?: readonly string[];
  /** Reserve one live identity per local day before enqueue, including across simultaneous revisions and retries. */
  readonly live?: { day: string; key: string };
  readonly daily?: { day: string; keys: readonly string[]; noisy: boolean };
}
export interface ReleaseMarkerStore {
  read(watchId: string): Promise<string | undefined>;
  write(watchId: string, marker: ReleaseMarker, expected: string | undefined): Promise<boolean>;
}

export function parseReleaseMarker(value: string | undefined): ReleaseMarker | null {
  if (!value) return null;
  try {
    const marker = JSON.parse(value) as ReleaseMarker;
    return Number.isFinite(marker.recordedAt) && Array.isArray(marker.seen) && marker.seen.length <= SEEN_MAX &&
      marker.seen.every(entry => typeof entry === 'string' && /^[\da-f]{16}$/u.test(entry)) ? marker : null;
  } catch { return null; }
}

export function releaseBaseline(items: readonly ReleaseItem[], at: Date): ReleaseMarker {
  return { recordedAt: at.getTime(), seen: [...new Set(items.map(releaseItemKey))], titles: [...new Set(items.map(titleKey))] };
}

export interface ReleaseFeedStatus {
  readonly state: 'ok' | 'unavailable';
  readonly reason: string | null;
  readonly observedAt: string;
}

export interface ReleaseWatchPollerOptions {
  readonly readWatches: () => Promise<readonly ReleaseWatch[] | null>;
  readonly markers: ReleaseMarkerStore;
  readonly sink: ProactiveEventSink;
  readonly writeStatus: (status: ReleaseFeedStatus) => Promise<void>;
  readonly fetchFeed?: ReleaseFeedFetcher;
  readonly now: () => Date;
  readonly log?: (reason: string, count?: number) => void;
  readonly intervalMs?: number;
}

/**
 * One small poller. Each feed is read on its own, so one broken feed never stops the others. Double reporting is prevented
 * twice: the per-watch marker (stored outside the owner's list, so an owner edit never rewinds it) survives restarts and
 * deploys, and the event queue's identity lock makes enqueueing the same item idempotent across two running revisions.
 */
export function createReleaseWatchPoller(options: ReleaseWatchPollerOptions) {
  const fetchFeed = options.fetchFeed ?? fetchReleaseFeed;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  const controller = new AbortController();

  async function pollWatch(watch: ReleaseWatch, signal: AbortSignal): Promise<ReleaseFeedFailure | 'noisy_feed' | null> {
    const now = options.now();
    const read = await readReleaseFeed(watch.feedUrl, fetchFeed, signal, now);
    if ('failure' in read) return read.failure;
    const keys = read.items.map(releaseItemKey);
    const raw = await options.markers.read(watch.id);
    let marker = parseReleaseMarker(raw);
    if (!marker) {
      // Includes an old marker with no first-recorded time. Racing readers cannot rewind it.
      await options.markers.write(watch.id, releaseBaseline(read.items, now), raw);
      options.log?.('release_baseline', keys.length);
      return null;
    }
    const seen = new Set(marker.seen);
    const titles = new Set(marker.titles ?? marker.seen);
    const fresh = read.items.filter(item => {
      const key = releaseItemKey(item);
      const title = titleKey(item);
      if (seen.has(key) || titles.has(title)) return false;
      seen.add(key);
      titles.add(title);
      return true;
    });
    const day = dayKey(now);
    const previous = marker.daily?.day === day ? marker.daily : undefined;
    if (!fresh.length) return previous?.noisy ? 'noisy_feed' : null;
    const recordedAt = marker.recordedAt;
    const eligible = fresh.filter(item => item.publishedAt.getTime() > recordedAt &&
      now.getTime() - item.publishedAt.getTime() <= REPORT_MAX_AGE_MS);
    // Reuse a reservation after a crash. Only a successful compare-and-swap can admit a new identity.
    const reserved = new Set(previous?.keys ?? (marker.live?.day === day ? [marker.live.key] : []));
    const reportable = eligible.filter(item => {
      const key = releaseItemKey(item);
      if (!reserved.has(key) && reserved.size >= MAX_RELEASES_PER_DAY) return false;
      reserved.add(key);
      return true;
    });
    const overflow = eligible.length - reportable.length;
    const noisy = overflow > 0 || previous?.noisy === true;
    let expected = raw;
    if (eligible.length) {
      const daily = { day, keys: [...reserved], noisy };
      marker = { ...marker, daily };
      if (watch.mode === 'live' && reportable[0] && (!marker.live || marker.live.day < day)) {
        marker = { ...marker, live: { day, key: releaseItemKey(reportable[0]) } };
      }
      if (!await options.markers.write(watch.id, marker, raw)) return null;
      expected = JSON.stringify(marker);
    }
    // Reserve before enqueue, advance seen only afterwards. A crash retries the same live identity under queue dedupe.
    for (const item of reportable.reverse()) {
      const live = watch.mode === 'live' && marker.live?.day === day && marker.live.key === releaseItemKey(item);
      await options.sink.enqueue(releaseEvent(live ? watch : { ...watch, mode: 'morning' }, item, now));
    }
    if (overflow) options.log?.('release_daily_overflow', overflow);
    if (fresh.length > eligible.length) options.log?.('release_backlog_recorded', fresh.length - eligible.length);
    if (reportable.length > 0) options.log?.('release_new_items', reportable.length);
    const next = { ...marker, seen: [...new Set([...keys, ...marker.seen])].slice(0, SEEN_MAX),
      titles: [...new Set([...read.items.map(titleKey), ...titles])].slice(0, SEEN_MAX) };
    await options.markers.write(watch.id, next, expected);
    return noisy ? 'noisy_feed' : null;
  }

  async function pollOnce(signal: AbortSignal = controller.signal): Promise<void> {
    const list = await options.readWatches();
    if (!list) {
      options.log?.('release_invalid_watchlist');
      await options.writeStatus({ state: 'unavailable', reason: 'invalid_watchlist', observedAt: options.now().toISOString() });
      return;
    }
    const watches = list.slice(0, MAX_RELEASE_WATCHES);
    let noisy = false;
    const failures: ReleaseFeedFailure[] = [];
    for (let start = 0; start < watches.length; start += FETCH_CONCURRENCY) {
      const results = await Promise.allSettled(watches.slice(start, start + FETCH_CONCURRENCY).map(watch => pollWatch(watch, signal)));
      signal.throwIfAborted();
      for (const result of results) {
        const failure = result.status === 'fulfilled' ? result.value : 'read_failed';
        if (failure === 'noisy_feed') noisy = true;
        else if (failure) {
          failures.push(failure);
          options.log?.(`release_feed_${failure}`);
        }
      }
    }
    await options.writeStatus({
      state: watches.length > 0 && failures.length === watches.length ? 'unavailable' : 'ok',
      reason: noisy ? (failures.length ? 'noisy_feed_and_failures' : 'noisy_feed') : watches.length === 0 ? 'no_watches'
        : failures.length === 0 ? null
          : failures.length === watches.length ? failures[0]! : 'some_feeds_failed',
      observedAt: options.now().toISOString(),
    });
  }

  function schedule(delayMs: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      running = pollOnce().catch(() => { if (!stopped) options.log?.('release_poll_failed'); })
        .finally(() => { running = undefined; schedule(options.intervalMs ?? RELEASE_POLL_MS); });
    }, delayMs);
    timer.unref();
  }

  return {
    pollOnce,
    /** Starts polling; the first read waits a minute so a starting revision does its own work first. */
    start(firstDelayMs = 60_000) { schedule(firstDelayMs); },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller.abort();
      await running?.catch(() => undefined);
    },
  };
}
