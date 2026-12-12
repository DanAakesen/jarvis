import { z } from 'zod';
import type { XWatchlist } from '@jarvis/contracts';
import { readBoundedJson } from './sources/bounded-json.js';
import type { SourceStatus } from './types.js';
import { desiredWatchRules, managedTag, matchWatchPost, type WatchNotice, type WatchRule } from './x-watch-rules.js';

const streamUrl = 'https://api.x.com/2/tweets/search/stream';
const recentSearchUrl = 'https://api.x.com/2/tweets/search/recent';
const tweetFields = 'author_id,created_at,referenced_tweets,note_tweet';
const tweetExpansions = 'referenced_tweets.id';

export const X_STREAM_CHECKPOINT_KEY = 'x_watch.stream_checkpoint';
/** Minimum gap before running recent-search catch-up (avoids no-gap reloads and satisfies X's 10s search-index lag). */
export const X_CATCHUP_MIN_GAP_MS = 15_000;
/** Maximum lookback window for one catch-up after an extended outage (4 hours). */
export const X_CATCHUP_MAX_WINDOW_MS = 4 * 60 * 60_000;
/** Maximum primary posts processed in one catch-up pass (~0.70 DKK at ~0.035 DKK/post, before daily cap). */
export const X_CATCHUP_MAX_POSTS = 20;
/** Maximum recent-search requests in one catch-up pass (one page per rule, no pagination). */
export const X_CATCHUP_MAX_QUERIES = 25;
/** Results requested per recent-search query (X API v2 minimum is 10). */
export const X_CATCHUP_PAGE_SIZE = 10;
const CHECKPOINT_HEARTBEAT_MS = 2 * 60_000;

export interface XStreamCheckpoint {
  readonly lastConnectedAt: string | null;
  readonly gapStartedAt: string | null;
}

const checkpointSchema = z.object({
  lastConnectedAt: z.iso.datetime({ offset: true }).nullable(),
  gapStartedAt: z.iso.datetime({ offset: true }).nullable(),
});

export function parseXStreamCheckpoint(raw: string | undefined): XStreamCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed = checkpointSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const ruleSchema = z.object({ id: z.string().regex(/^\d+$/u), value: z.string(), tag: z.string().optional() });
const rulesSchema = z.object({
  data: z.array(ruleSchema).optional(), meta: z.object({
    next_token: z.string().optional(), summary: z.object({ deleted: z.number().optional() }).optional(),
  }).optional(),
  errors: z.array(z.unknown()).optional(),
});
const streamTweetSchema = z.object({
  id: z.string().regex(/^[1-9]\d{0,19}$/u), author_id: z.string(), text: z.string(), created_at: z.iso.datetime({ offset: true }),
  note_tweet: z.object({ text: z.string() }).optional(),
  referenced_tweets: z.array(z.object({ type: z.string(), id: z.string().optional() })).optional(),
});
const includedTweetSchema = z.object({
  id: z.string().regex(/^[1-9]\d{0,19}$/u),
  text: z.string(),
  note_tweet: z.object({ text: z.string() }).optional(),
});
const postSchema = z.object({
  data: streamTweetSchema,
  includes: z.object({ tweets: z.array(includedTweetSchema).optional() }).optional(),
  matching_rules: z.array(z.object({ id: z.string() })),
});
const recentSearchSchema = z.object({
  data: z.array(streamTweetSchema).optional(),
  includes: z.object({ tweets: z.array(includedTweetSchema).optional() }).optional(),
  meta: z.object({ result_count: z.number(), next_token: z.string().optional() }).optional(),
});

export const tiboStreamStates = [
  'awaiting_credential', 'connected', 'delivery_retry', 'received_reset', 'rate_limited', 'access_denied',
  'credits_required', 'rule_error', 'mixed_rules', 'disconnected', 'provider_error', 'credential_error', 'idle', 'received_post', 'settings_error',
  'daily_cap', 'catchup_completed', 'catchup_failed', 'catchup_aborted', 'catchup_truncated',
] as const;
type State = typeof tiboStreamStates[number];
type StreamSourceStatus = Pick<SourceStatus, 'state' | 'reason' | 'observedAt'>;

function sourceState(state: State): Omit<StreamSourceStatus, 'observedAt'> | undefined {
  switch (state) {
    case 'connected': return { state: 'ok', reason: null };
    case 'idle': return { state: 'not_run', reason: null };
    case 'awaiting_credential': return { state: 'unavailable', reason: 'no_provider' };
    case 'access_denied': return { state: 'unavailable', reason: 'not_authorised' };
    case 'rate_limited': return { state: 'unavailable', reason: 'rate_limited' };
    case 'daily_cap': return { state: 'unavailable', reason: 'daily_cap_reached' };
    case 'catchup_failed': return { state: 'stale', reason: 'read_failed' };
    case 'delivery_retry': case 'received_reset': case 'received_post':
    case 'catchup_completed': case 'catchup_aborted': case 'catchup_truncated': return;
    default: return { state: 'unavailable', reason: 'read_failed' };
  }
}

interface Options {
  token: (signal: AbortSignal) => Promise<string | undefined>;
  getWatchlist: () => Promise<XWatchlist>;
  receive: (
    postId: string,
    watchIds: string[],
    receivedAt: Date,
    notice: WatchNotice | null,
    signal: AbortSignal,
    liveText: string,
    quotedText?: string,
  ) => Promise<void>;
  log: (state: State) => void;
  /**
   * The owner's cap on posts received per UTC day (X bills each one) and the count already received today, from the daily
   * accounting of unique post IDs. Without it nothing is capped.
   */
  dailyCap?: {
    limit: () => Promise<number>;
    receivedToday: (utcDay: string, signal: AbortSignal) => Promise<number>;
  };
  /** Records billed expanded-post and undelivered catch-up post IDs toward daily read accounting. */
  recordExpandedReads?: (postIds: string[], receivedAt: Date, signal: AbortSignal) => Promise<void>;
  /** Returns post IDs already evaluated by X watch since `sinceUtcDay`, so gap catch-up never reports a post twice. */
  alreadyRead?: (postIds: string[], sinceUtcDay: string, signal: AbortSignal) => Promise<Set<string>>;
  /** Persisted stream checkpoint across deploys and reconnects. */
  checkpoint?: {
    read: (signal: AbortSignal) => Promise<XStreamCheckpoint | null>;
    write: (value: XStreamCheckpoint, signal: AbortSignal) => Promise<void>;
  };
  fetcher?: typeof fetch;
  now?: () => Date;
}

/** Posts received on one UTC day against the cap, as the stream last counted them. */
export interface XDailyPosts { utcDay: string; received: number; cap: number }
const utcDay = (at: Date) => at.toISOString().slice(0, 10);
const untilNextUtcDay = (at: Date) => Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1) - at.getTime();

class StreamError extends Error {
  constructor(readonly state: State, readonly delayMs = 0) { super(state); }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener('abort', done, { once: true });
  });
}

async function checkStatus(response: Response) {
  if (response.ok) return;
  await response.body?.cancel();
  if (response.status === 429) {
    const seconds = response.headers.get('retry-after');
    const wait = seconds && /^\d+$/u.test(seconds) ? Number(seconds) * 1000 : Date.parse(seconds ?? '') - Date.now();
    const reset = Number(response.headers.get('x-rate-limit-reset')) * 1000 - Date.now();
    throw new StreamError('rate_limited', Math.max(60_000, wait || 0, reset || 0));
  }
  if (response.status === 402) throw new StreamError('credits_required', 15 * 60_000);
  if ([401, 403].includes(response.status)) throw new StreamError('access_denied', 15 * 60_000);
  throw new StreamError('provider_error', response.status >= 400 && response.status < 500 ? 300_000 : 0);
}

async function reconcileRules(desired: Map<string, WatchRule>, fetcher: typeof fetch, headers: Record<string, string>, signal: AbortSignal) {
  const url = new URL(streamUrl + '/rules');
  const request = async (init?: RequestInit) => {
    const response = await fetcher(url, { ...init, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: 'error' });
    await checkStatus(response);
    const parsed = rulesSchema.safeParse(await readBoundedJson(response));
    if (!parsed.success || parsed.data.errors?.length) throw new StreamError('rule_error', 300_000);
    return parsed.data;
  };
  const cursors = new Set<string>();
  let next: string | undefined;
  const active = new Map<string, WatchRule>();
  const retained = new Set<string>();
  const obsolete: string[] = [];
  let foreign = false;
  do {
    if (next) url.searchParams.set('pagination_token', next);
    const page = await request();
    // X applies every app rule to each connection. Read every page before incurring any Post reads.
    for (const rule of page.data ?? []) {
      const wanted = desired.get(rule.value);
      if (wanted) { active.set(rule.id, wanted); retained.add(rule.value); }
      else if (rule.tag === managedTag(rule.value)) obsolete.push(rule.id);
      else if (rule.tag === 'jarvis-tibo-codex-resets') throw new StreamError('rule_error', 300_000);
      else foreign = true;
    }
    next = page.meta?.next_token;
    if (next && cursors.has(next)) throw new StreamError('rule_error', 300_000);
    if (next) cursors.add(next);
  } while (next);
  url.search = '';
  if (obsolete.length) {
    const deleted = await request({ method: 'POST', body: JSON.stringify({ delete: { ids: obsolete } }) });
    if (deleted.meta?.summary?.deleted !== obsolete.length) throw new StreamError('rule_error', 300_000);
  }
  if (desired.size && foreign) throw new StreamError('mixed_rules', 300_000);
  const add = [...desired.values()].filter(rule => !retained.has(rule.value)).map(({ value, tag }) => ({ value, tag }));
  if (add.length) {
    const added = await request({ method: 'POST', body: JSON.stringify({ add }) });
    for (const rule of added.data ?? []) {
      const wanted = desired.get(rule.value);
      if (!wanted || rule.tag !== wanted.tag) throw new StreamError('rule_error', 300_000);
      active.set(rule.id, wanted); retained.add(rule.value);
    }
  }
  if (retained.size !== desired.size) throw new StreamError('rule_error', 300_000);
  return active;
}

interface DailyCount {
  /** Reads today's count when the UTC day changed, and refuses to consume once the cap is reached. */
  check(signal: AbortSignal): Promise<void>;
  /** Remaining post reads allowed today, or null when uncapped. */
  remaining(): number | null;
  /** Counts all billed post IDs returned by X, updating usage even past the cap, then refuses further consumption once reached. */
  received(postIds: readonly string[], signal: AbortSignal): Promise<void>;
}

type StreamTweet = z.infer<typeof streamTweetSchema>;
type IncludedTweet = z.infer<typeof includedTweetSchema>;

function extractQuotedPost(
  referencedTweets: StreamTweet['referenced_tweets'],
  includedTweets: readonly IncludedTweet[] | undefined,
): { id: string; text: string } | undefined {
  const quotedRef = referencedTweets?.find(ref => ref.type === 'quoted' && typeof ref.id === 'string');
  if (!quotedRef?.id || !includedTweets?.length) return undefined;
  const match = includedTweets.find(tweet => tweet.id === quotedRef.id);
  if (!match) return undefined;
  const text = (match.note_tweet?.text ?? match.text).trim();
  return text ? { id: match.id, text } : undefined;
}

function isoSeconds(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

async function deliverWatchPost(
  options: Options,
  data: StreamTweet,
  includedTweets: readonly IncludedTweet[] | undefined,
  candidates: WatchRule[],
  daily: DailyCount,
  signal: AbortSignal,
  shutdown: AbortSignal,
  now: () => Date,
  countExpanded = true,
): Promise<void> {
  const watchIds = [...new Set(candidates.flatMap(rule => rule.criteria.map(item => item.watch.id)))];
  if (!watchIds.length) return;
  const liveText = data.note_tweet?.text ?? data.text;
  const quoted = extractQuotedPost(data.referenced_tweets, includedTweets);
  const receivedAt = now();
  const personOnly = candidates.every(rule => rule.criteria.every(item => item.mode === 'person'));
  const excludedRef = data.referenced_tweets?.some(ref => ref.type === 'retweeted' || (personOnly && ref.type === 'replied_to')) ?? false;
  const notice = excludedRef ? null : matchWatchPost({
    id: data.id, authorId: data.author_id, text: liveText, createdAt: data.created_at,
  }, candidates);
  // Finish an already received event even if watch settings change during its delivery.
  let retryMs = 1000;
  for (;;) {
    shutdown.throwIfAborted();
    try {
      await options.receive(data.id, watchIds, receivedAt, notice, shutdown, liveText, quoted?.text);
      break;
    } catch {
      shutdown.throwIfAborted();
      options.log('delivery_retry');
      await wait(retryMs, shutdown);
      retryMs = Math.min(60_000, retryMs * 2);
    }
  }
  if (notice) options.log(notice.reset ? 'received_reset' : 'received_post');
  // referenced_tweets.id also expands replied_to parents; bill every returned included ID even though only quoted text goes to PI.
  const expandedIds = countExpanded
    ? [...new Set((includedTweets ?? []).map(tweet => tweet.id).filter(id => id !== data.id))]
    : [];
  if (expandedIds.length && options.recordExpandedReads) {
    await options.recordExpandedReads(expandedIds, receivedAt, shutdown).catch(() => {});
  }
  signal.throwIfAborted();
  await daily.received(expandedIds.length ? [data.id, ...expandedIds] : [data.id], signal);
}

interface CatchupPlan {
  readonly startTime: Date;
  readonly windowTruncated: boolean;
  readonly finish: (keepGap: boolean) => Promise<void>;
}

async function runGapCatchup(
  options: Options,
  rules: readonly WatchRule[],
  startTime: Date,
  windowTruncated: boolean,
  fetcher: typeof fetch,
  headers: Record<string, string>,
  daily: DailyCount,
  seenOnStream: Set<string>,
  seenInCatchup: Set<string>,
  signal: AbortSignal,
  shutdown: AbortSignal,
  now: () => Date,
): Promise<{ hitDailyCap?: StreamError; aborted?: boolean }> {
  const sinceUtcDay = utcDay(new Date(startTime.getTime() - 60 * 60_000));
  const startIso = isoSeconds(startTime);
  let processedPosts = 0;
  let failed = false;
  let aborted = false;
  let truncated = windowTruncated || rules.length > X_CATCHUP_MAX_QUERIES;
  let hitDailyCap: StreamError | undefined;

  for (const rule of rules.slice(0, X_CATCHUP_MAX_QUERIES)) {
    if (signal.aborted || shutdown.aborted) { aborted = true; break; }
    if (processedPosts >= X_CATCHUP_MAX_POSTS) { truncated = true; break; }
    const remaining = daily.remaining();
    if (remaining !== null && remaining <= 0) break;

    const url = new URL(recentSearchUrl);
    url.searchParams.set('query', rule.value);
    url.searchParams.set('start_time', startIso);
    url.searchParams.set('max_results', String(X_CATCHUP_PAGE_SIZE));
    url.searchParams.set('tweet.fields', tweetFields);
    url.searchParams.set('expansions', tweetExpansions);

    let parsed: z.infer<typeof recentSearchSchema>;
    try {
      const response = await fetcher(url, {
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        failed = true;
        break;
      }
      const checked = recentSearchSchema.safeParse(await readBoundedJson(response));
      if (!checked.success || (!checked.data.data && checked.data.meta?.result_count !== 0)) {
        failed = true;
        break;
      }
      parsed = checked.data;
    } catch {
      if (signal.aborted || shutdown.aborted) aborted = true;
      else failed = true;
      break;
    }

    const rows = parsed.data ?? [];
    const included = parsed.includes?.tweets ?? [];
    if (parsed.meta?.next_token) truncated = true;
    const allPageIds = [...new Set([...rows.map(row => row.id), ...included.map(tweet => tweet.id)])];
    if (!allPageIds.length) continue;

    const pageReceivedAt = now();
    const deliveredPrimaryIds = new Set<string>();
    let known = new Set<string>();

    // X recent search returns newest-first; reverse to deliver chronologically.
    const chronological = [...rows].reverse();
    const candidateIds = chronological
      .map(row => row.id)
      .filter(id => !seenOnStream.has(id) && !seenInCatchup.has(id));

    if (candidateIds.length && options.alreadyRead) {
      try {
        known = await options.alreadyRead(candidateIds, sinceUtcDay, signal);
      } catch {
        if (signal.aborted || shutdown.aborted) aborted = true;
        else failed = true;
      }
    }

    if (!aborted && !failed && candidateIds.length) {
      for (const row of chronological) {
        if (seenOnStream.has(row.id) || seenInCatchup.has(row.id) || known.has(row.id)) continue;
        if (signal.aborted || shutdown.aborted) { aborted = true; break; }
        if (processedPosts >= X_CATCHUP_MAX_POSTS) { truncated = true; break; }
        const left = daily.remaining();
        if (left !== null && left <= 0) break;
        seenInCatchup.add(row.id);
        processedPosts += 1;
        try {
          await deliverWatchPost(options, row, included, [rule], daily, signal, shutdown, now, false);
          deliveredPrimaryIds.add(row.id);
        } catch (cause) {
          if (cause instanceof StreamError && cause.state === 'daily_cap') {
            deliveredPrimaryIds.add(row.id);
            hitDailyCap = cause;
            break;
          }
          if (signal.aborted || shutdown.aborted) { aborted = true; break; }
          failed = true;
          break;
        }
      }
    }

    // X billed every post and expanded tweet returned on this page, including posts skipped by caps or aborts.
    const alreadyCountedToday = sinceUtcDay === utcDay(pageReceivedAt) ? known : undefined;
    const billedIds = allPageIds.filter(id => !alreadyCountedToday?.has(id));
    const unrecorded = billedIds.filter(id => !deliveredPrimaryIds.has(id));
    if (unrecorded.length && options.recordExpandedReads) {
      await options.recordExpandedReads(unrecorded, pageReceivedAt, shutdown).catch(() => {});
    }
    if (billedIds.length) {
      try {
        await daily.received(billedIds, shutdown);
      } catch (cause) {
        if (cause instanceof StreamError && cause.state === 'daily_cap') hitDailyCap ??= cause;
      }
    }

    if (hitDailyCap || aborted || failed) break;
  }

  if (hitDailyCap) {
    if (truncated) options.log('catchup_truncated');
    return { hitDailyCap };
  }
  if (aborted) {
    options.log('catchup_aborted');
    return { aborted: true };
  }
  if (truncated) options.log('catchup_truncated');
  options.log(failed ? 'catchup_failed' : 'catchup_completed');
  return {};
}

interface ReadStreamHooks {
  onIdle: () => Promise<void>;
  onConnected: () => Promise<CatchupPlan | null>;
  onHeartbeat: () => Promise<void>;
}

async function readStream(
  options: Options,
  token: string,
  settings: XWatchlist,
  daily: DailyCount,
  signal: AbortSignal,
  shutdown: AbortSignal,
  now: () => Date,
  hooks: ReadStreamHooks,
) {
  const fetcher = options.fetcher ?? fetch;
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'user-agent': 'Jarvis-Tibo-Reset/1.0' };
  const rules = await reconcileRules(desiredWatchRules(settings), fetcher, headers, signal);
  if (!rules.size) {
    await hooks.onIdle();
    options.log('idle');
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return;
  }
  // Rules cost nothing; posts do. A reached cap keeps the stream closed until the next UTC day.
  await daily.check(signal);
  const url = new URL(streamUrl);
  url.searchParams.set('tweet.fields', tweetFields);
  url.searchParams.set('expansions', tweetExpansions);
  const idle = new AbortController();
  const connection = AbortSignal.any([signal, idle.signal]);
  // X sends a blank line every 20 seconds. Allow transmission jitter on the next heartbeat.
  let timer: NodeJS.Timeout | undefined;
  const arm = () => { timer = setTimeout(() => idle.abort(), 30_000); timer.unref(); };
  arm();
  try {
    const response = await fetcher(url, { headers, signal: connection, redirect: 'error' });
    await checkStatus(response);
    if (!response.body) throw new StreamError('disconnected');
    if (connection.aborted) {
      await response.body.cancel().catch(() => {});
      return;
    }
    options.log('connected');
    const seenOnStream = new Set<string>();
    const seenInCatchup = new Set<string>();
    const catchupPlan = await hooks.onConnected();
    let catchupActive = Boolean(catchupPlan);
    let catchupCapError: StreamError | undefined;
    const catchupTask = catchupPlan
      ? (async () => {
        try {
          const result = await runGapCatchup(
            options,
            [...rules.values()],
            catchupPlan.startTime,
            catchupPlan.windowTruncated,
            fetcher,
            headers,
            daily,
            seenOnStream,
            seenInCatchup,
            connection,
            shutdown,
            now,
          );
          await catchupPlan.finish(Boolean(result.aborted) || shutdown.aborted);
          if (result.hitDailyCap) {
            catchupCapError = result.hitDailyCap;
            idle.abort();
          }
        } finally {
          catchupActive = false;
          seenOnStream.clear();
        }
      })()
      : undefined;
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    connection.addEventListener('abort', cancel, { once: true });
    try {
      let pending = '';
      const decoder = new TextDecoder('utf-8', { fatal: true });
      for (;;) {
        if (connection.aborted) throw catchupCapError ?? new StreamError('disconnected');
        const { value, done } = await reader.read();
        clearTimeout(timer);
        if (catchupCapError) throw catchupCapError;
        if (done) throw new StreamError('disconnected');
        await hooks.onHeartbeat();
        pending += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, end).trim();
          pending = pending.slice(end + 1);
          if (!line) continue;
          if (line.length > 128 * 1024) throw new StreamError('provider_error');
          const event = JSON.parse(line);
          if (event?.errors && !event.data) throw new StreamError('provider_error', 60_000);
          // A rule may be added while connected. Stop consuming if X starts sending that traffic.
          if (event?.data?.id && Array.isArray(event.matching_rules) &&
              event.matching_rules.some((match: { id?: unknown } | null) => typeof match?.id === 'string' && !rules.has(match.id))) {
            throw new StreamError('mixed_rules', 300_000);
          }
          const parsed = postSchema.safeParse(event);
          if (!parsed.success) continue;
          const { data, includes, matching_rules } = parsed.data;
          const candidates = matching_rules.flatMap(match => rules.get(match.id) ?? []);
          if (!candidates.length) continue;
          if (seenInCatchup.has(data.id)) continue;
          if (catchupActive) seenOnStream.add(data.id);
          await deliverWatchPost(options, data, includes?.tweets, candidates, daily, signal, shutdown, now);
        }
        if (pending.length > 128 * 1024) throw new StreamError('provider_error');
        arm();
      }
    } catch (cause) {
      if (catchupCapError) throw catchupCapError;
      throw cause;
    } finally {
      connection.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      idle.abort();
      await catchupTask?.catch(() => {});
    }
  } finally { clearTimeout(timer); idle.abort(); }
}

export function createTiboResetStream(options: Options) {
  const notRun: StreamSourceStatus = { state: 'not_run', reason: null, observedAt: null };
  const now = options.now ?? (() => new Date());
  let status = notRun;
  function report(state: State) {
    const next = sourceState(state);
    if (next) status = { ...next, observedAt: now().toISOString() };
    options.log(state);
  }
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  let cycle: AbortController | undefined;
  let settingsKey: string | undefined;
  let revision = 0;
  let usage: XDailyPosts | null = null;
  let checkpointLoaded = false;
  let hasConnected = false;
  let lastConnectedAt: string | null = null;
  let activeGapStartedAt: string | null = null;
  let lastCheckpointWriteMs = 0;

  async function saveCheckpoint(next: XStreamCheckpoint, signal?: AbortSignal) {
    lastConnectedAt = next.lastConnectedAt;
    activeGapStartedAt = next.gapStartedAt;
    lastCheckpointWriteMs = now().getTime();
    if (!options.checkpoint) return;
    await options.checkpoint.write(next, signal ?? AbortSignal.timeout(1_500)).catch(() => {});
  }

  async function readSettings() {
    const [settings, cap] = await Promise.all([options.getWatchlist(), options.dailyCap?.limit()]);
    return { settings, cap, key: JSON.stringify([settings.watches, cap ?? null]) };
  }
  function dailyCount(cap: number | undefined): DailyCount {
    let day: string | undefined;
    let seen = new Set<string>();
    let received = 0;
    const reached = () => {
      if (cap === undefined || received < cap) return;
      throw new StreamError('daily_cap', untilNextUtcDay(now()));
    };
    const count: DailyCount = {
      async check(signal) {
        if (!options.dailyCap || cap === undefined) return;
        const today = utcDay(now());
        if (today !== day) {
          received = await options.dailyCap.receivedToday(today, signal)
            .catch(() => { throw new StreamError('settings_error', 60_000); });
          day = today;
          seen = new Set();
          usage = { utcDay: today, received, cap };
        }
        reached();
      },
      remaining() {
        if (cap === undefined || !day) return null;
        return Math.max(0, cap - received);
      },
      async received(postIds, signal) {
        if (cap === undefined || !day || !postIds.length) return;
        // A new UTC day: the stored count already includes these posts.
        if (utcDay(now()) !== day) return count.check(signal);
        for (const postId of postIds) {
          if (seen.has(postId)) continue;
          seen.add(postId);
          received += 1;
        }
        usage = { utcDay: day, received, cap };
        reached();
      },
    };
    return count;
  }
  async function refresh() {
    if (!running || controller?.signal.aborted) return;
    const check = ++revision;
    try {
      const latest = await readSettings();
      if (check === revision && latest.key !== settingsKey) cycle?.abort();
    } catch { if (check === revision) cycle?.abort(); }
  }
  async function run(signal: AbortSignal) {
    let failures = 0;
    let lastState: State | undefined;
    try {
      if (!checkpointLoaded && options.checkpoint) {
        const persisted = await options.checkpoint.read(AbortSignal.any([signal, AbortSignal.timeout(5_000)])).catch(() => null);
        checkpointLoaded = true;
        if (persisted) {
          lastConnectedAt = persisted.lastConnectedAt;
          activeGapStartedAt = persisted.gapStartedAt;
        }
      }
      while (!signal.aborted) {
        const started = now().getTime();
        cycle = new AbortController();
        const current = AbortSignal.any([signal, cycle.signal]);
        let error: StreamError;
        try {
          const { settings, cap, key } = await readSettings().catch(() => { throw new StreamError('settings_error', 60_000); });
          settingsKey = key;
          current.throwIfAborted();
          const token = await options.token(AbortSignal.any([current, AbortSignal.timeout(10_000)]))
            .catch(() => { throw new StreamError('credential_error', 300_000); });
          if (!token?.trim()) throw new StreamError('awaiting_credential', 300_000);
          await readStream(
            { ...options, log(state) { report(state); lastState = state; } },
            token.trim(),
            settings,
            dailyCount(cap),
            current,
            signal,
            now,
            {
              async onIdle() {
                hasConnected = false;
                if (lastConnectedAt !== null || activeGapStartedAt !== null) {
                  await saveCheckpoint({ lastConnectedAt: null, gapStartedAt: null }, signal);
                }
              },
              async onConnected() {
                const connectedAt = now();
                const connectedIso = connectedAt.toISOString();
                const candidate = activeGapStartedAt ?? (!hasConnected ? lastConnectedAt : null);
                const candidateMs = candidate ? Date.parse(candidate) : Number.NaN;
                const gapMs = Number.isFinite(candidateMs) ? connectedAt.getTime() - candidateMs : 0;
                hasConnected = true;
                if (gapMs >= X_CATCHUP_MIN_GAP_MS) {
                  activeGapStartedAt = candidate;
                  const minStartMs = connectedAt.getTime() - X_CATCHUP_MAX_WINDOW_MS;
                  const startTimeMs = Math.max(candidateMs, minStartMs);
                  return {
                    startTime: new Date(startTimeMs),
                    windowTruncated: candidateMs < minStartMs,
                    finish: async (keepGap) => {
                      if (!keepGap) {
                        await saveCheckpoint({ lastConnectedAt: now().toISOString(), gapStartedAt: null }, signal);
                      }
                    },
                  };
                }
                await saveCheckpoint({ lastConnectedAt: connectedIso, gapStartedAt: null }, signal);
                return null;
              },
              async onHeartbeat() {
                const currentMs = now().getTime();
                if (!activeGapStartedAt && currentMs - lastCheckpointWriteMs >= CHECKPOINT_HEARTBEAT_MS) {
                  await saveCheckpoint({ lastConnectedAt: new Date(currentMs).toISOString(), gapStartedAt: null }, signal);
                }
              },
            },
          );
          error = new StreamError('disconnected');
        } catch (cause) { error = cause instanceof StreamError ? cause : new StreamError('disconnected'); }
        if (signal.aborted) return;
        if (current.aborted) {
          status = notRun;
          lastState = undefined;
          failures = 0;
          continue;
        }
        if (error.state === 'daily_cap') {
          hasConnected = false;
          await saveCheckpoint({ lastConnectedAt: null, gapStartedAt: null }, signal);
        } else if (hasConnected || activeGapStartedAt || error.state === 'rate_limited') {
          const gapStart = activeGapStartedAt ?? now().toISOString();
          await saveCheckpoint({ lastConnectedAt, gapStartedAt: gapStart }, signal);
        }
        if (lastState !== error.state) report(error.state);
        lastState = error.state;
        if (now().getTime() - started > 120_000) failures = 0;
        const base = error.state === 'rate_limited' ? 60_000 : 5000;
        // After a deploy X refuses the new revision (429) until the old one has closed its connection: X itself allows only one,
        // so retrying every two minutes cannot open a second. A provider reset header still sets the minimum wait.
        const delay = Math.max(error.delayMs, Math.min(error.state === 'rate_limited' ? 120_000 : 320_000, base * 2 ** Math.min(failures, 8)));
        failures = ['awaiting_credential', 'daily_cap'].includes(error.state) ? 0 : failures + 1;
        const providerBackoff = ['rate_limited', 'credits_required', 'access_denied'].includes(error.state);
        await wait(delay, providerBackoff ? signal : current);
      }
    } finally {
      if (signal.aborted && (hasConnected || activeGapStartedAt)) {
        const stopIso = now().toISOString();
        await saveCheckpoint(
          {
            lastConnectedAt: activeGapStartedAt ? lastConnectedAt : stopIso,
            gapStartedAt: activeGapStartedAt ?? stopIso,
          },
          AbortSignal.timeout(1_500),
        );
      }
    }
  }
  return {
    refresh,
    status: () => status,
    /** Today's received posts against the owner's cap, or null before the first count or without a cap. */
    dailyPosts: () => usage && usage.utcDay === utcDay(now()) ? usage : null,
    start() { if (!running) { controller = new AbortController(); running = run(controller.signal); } },
    async stop() {
      const active = running;
      controller?.abort();
      await active;
      if (running === active) running = undefined;
      status = notRun;
    },
  };
}
