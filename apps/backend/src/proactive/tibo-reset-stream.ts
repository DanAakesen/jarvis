import { z } from 'zod';
import type { XWatchlist } from '@jarvis/contracts';
import { sqlErrorFields, type SqlErrorFields } from '../database/sql-error.js';
import { readBoundedJson } from './sources/bounded-json.js';
import type { SourceStatus } from './types.js';
import { isResetWatch, watchPriority } from './source-priority.js';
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
/** While a stream stays open, its content-free counts are logged on the first chunk after this long, and once more when it closes. */
export const X_STREAM_COUNTS_MS = 30 * 60_000;
/** A heartbeat checkpoint that timed out or that the database refused is tried again on the first heartbeat after this, not a full interval later. */
const CHECKPOINT_RETRY_MS = 30_000;
const MAX_RATE_WAIT_MS = 15 * 60_000;

export interface XStreamCheckpoint {
  readonly lastConnectedAt: string | null;
  readonly gapStartedAt: string | null;
  readonly retryAt?: string | undefined;
}

const checkpointSchema = z.object({
  lastConnectedAt: z.iso.datetime({ offset: true }).nullable(),
  gapStartedAt: z.iso.datetime({ offset: true }).nullable(),
  retryAt: z.iso.datetime({ offset: true }).optional(),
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
const postIdShape = /^[1-9]\d{0,19}$/u;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * A post's text for PI (#2527): the full text of a long post when X sent a usable `note_tweet.text`, otherwise the post's own
 * validated `text`. `note_tweet` is optional, so a malformed one (not an object, or its `text` missing, not a string or blank)
 * never rejects the post; it falls back to the ordinary text, which X always sends for a long post too, and is counted as
 * `noteFallback`. The required fields stay strict.
 */
function withPostText<T extends { text: string; note_tweet?: unknown }>(post: T): Omit<T, 'note_tweet'> & { text: string; noteFallback: boolean } {
  const { note_tweet: note, ...rest } = post;
  const long = isRecord(note) && typeof note.text === 'string' && note.text.trim() ? note.text : undefined;
  return { ...rest, text: long ?? post.text, noteFallback: note !== undefined && long === undefined };
}
const streamTweetSchema = z.object({
  id: z.string().regex(postIdShape), author_id: z.string(), text: z.string(), created_at: z.iso.datetime({ offset: true }),
  note_tweet: z.unknown().optional(),
  referenced_tweets: z.array(z.object({ type: z.string(), id: z.string().optional() })).optional(),
}).transform(withPostText);
const includedTweetSchema = z.object({
  id: z.string().regex(postIdShape),
  text: z.string(),
  note_tweet: z.unknown().optional(),
}).transform(withPostText);
// Expansions are read entry by entry (readExpansions), so a malformed included post never discards the valid primary post.
const postSchema = z.object({
  data: streamTweetSchema,
  includes: z.unknown().optional(),
  matching_rules: z.array(z.object({ id: z.string() })),
});
/**
 * Why a stream post was rejected (#2527), as fixed count names only: which validated field failed and how. `Missing` means
 * the field is absent, `Type` that it holds the wrong JSON type (null included), `Form` that the type is right but the
 * value is not (an ID or time in another form, or a malformed entry inside a list or object). `rejectedDataType` is a
 * `data` that is not one object; `rejectedOther` is any other path. A post can count under several names. Never a value.
 */
const rejectionFields = {
  id: 'Id', author_id: 'AuthorId', text: 'Text', created_at: 'CreatedAt',
  referenced_tweets: 'ReferencedTweets', matching_rules: 'MatchingRules',
} as const;
const rejectionKinds = ['Missing', 'Type', 'Form'] as const;
type RejectionKey = 'rejectedDataType' | 'rejectedOther' |
  `rejected${typeof rejectionFields[keyof typeof rejectionFields]}${typeof rejectionKinds[number]}`;
export const tiboRejectionKeys: readonly RejectionKey[] = [
  'rejectedDataType', 'rejectedOther',
  ...Object.values(rejectionFields).flatMap(field => rejectionKinds.map(kind => `rejected${field}${kind}` as const)),
];

function rejectionReasons(event: Record<string, unknown>, issues: readonly z.core.$ZodIssue[]): Set<RejectionKey> {
  const reasons = new Set<RejectionKey>();
  const data = event.data;
  if (!isRecord(data)) return reasons.add('rejectedDataType');
  for (const { path } of issues) {
    const field = path[0] === 'matching_rules' ? 'matching_rules' : path[0] === 'data' ? path[1] : undefined;
    if (typeof field !== 'string' || !Object.hasOwn(rejectionFields, field)) { reasons.add('rejectedOther'); continue; }
    const name = rejectionFields[field as keyof typeof rejectionFields];
    const value = field === 'matching_rules' ? event.matching_rules : data[field];
    const rightType = field === 'referenced_tweets' || field === 'matching_rules' ? Array.isArray(value) : typeof value === 'string';
    reasons.add(`rejected${name}${value === undefined ? 'Missing' : rightType ? 'Form' : 'Type'}`);
  }
  return reasons;
}
// Rows and expansions are read one by one, so one malformed entry never discards the page's valid posts.
const recentSearchSchema = z.object({
  data: z.array(z.unknown()).optional(),
  includes: z.unknown().optional(),
  meta: z.object({ result_count: z.number(), next_token: z.string().optional() }).optional(),
});

export const tiboStreamStates = [
  'awaiting_credential', 'connected', 'delivery_retry', 'received_reset', 'rate_limited', 'access_denied',
  'credits_required', 'rule_error', 'mixed_rules', 'disconnected', 'provider_error', 'credential_error', 'idle', 'received_post', 'settings_error',
  'lease_acquired', 'lease_wait', 'lease_lost', 'lease_released', 'lease_error', 'checkpoint_error', 'status_error', 'retry_capped',
  'connecting', 'closed', 'retry', 'delivery_failed', 'connection_limit', 'heartbeat_timeout', 'disconnect_notice', 'catchup_started', 'catchup_cap',
  'daily_cap', 'catchup_completed', 'catchup_failed', 'catchup_aborted', 'catchup_truncated', 'stream_counts',
] as const;
type State = typeof tiboStreamStates[number];
/**
 * Why a checkpoint write failed (#2527): the stream was stopping or reconnecting (`stopped`), the write's own 1.5 s bound ran out
 * (`timeout`), another process holds the stream (`lease_lost`), or the database refused it (`database`, with its SQL error fields).
 */
export const tiboCheckpointCauses = ['stopped', 'timeout', 'lease_lost', 'database'] as const;
type CheckpointCause = typeof tiboCheckpointCauses[number];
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
    case 'connecting': case 'closed': case 'retry': case 'catchup_started': case 'catchup_cap':
    case 'delivery_retry': case 'received_reset': case 'received_post':
    case 'catchup_completed': case 'catchup_aborted': case 'catchup_truncated': case 'stream_counts': return;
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
  log: (state: State, fields?: StreamFields) => void;
  publishStatus?: (status: StreamSourceStatus) => Promise<void>;
  lease?: {
    claim: (requestHandover: boolean) => Promise<boolean>;
    renew: () => Promise<boolean>;
    release: () => Promise<void>;
  };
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

interface StreamFields extends SqlErrorFields, Partial<StreamCounts>, Partial<Record<RejectionKey, number>> {
  cause?: CheckpointCause;
  endpoint?: 'rules' | 'stream' | 'recent';
  refusal?: 'connection' | 'request' | 'unknown';
  httpStatus?: number;
  limit?: number;
  remaining?: number;
  reset?: number;
  retryAfterMs?: number;
  delayMs?: number;
  gapMs?: number;
  queries?: number;
  returned?: number;
  processed?: number;
  matched?: number;
}

/**
 * What one open stream connection received, as counts only: blank keep-alive lines, non-blank lines, and how each line ended.
 * No ID, text, rule or error ever goes in. Logged as `stream_counts` while open and on `closed`.
 */
interface StreamCounts {
  openMs: number;
  /** Blank lines: X's keep-alive, about every 20 seconds. */
  keepalives: number;
  /** Non-blank lines of any kind. */
  lines: number;
  /** Lines that could not be decoded as UTF-8 JSON; the first one closes the connection. */
  unreadable: number;
  /** Lines without a post that were not a disconnect notice. */
  ignored: number;
  /** Lines with a post whose primary fields or rule list failed validation: never delivered. Split by field in the `rejected…` counts. */
  rejected: number;
  /** Posts naming a rule this connection does not own; the first one closes the connection (`mixed_rules`). */
  unknownRules: number;
  /** Valid posts without a matching watch rule. */
  unmatched: number;
  /** Valid posts already handled by the running catch-up. */
  duplicates: number;
  /** Valid posts stored with an alert notice for PI. */
  eligible: number;
  /** Valid posts stored for billing only, because the watch filters declined them. */
  filtered: number;
  /** Malformed included posts dropped from otherwise valid posts. */
  dropped: number;
  /** Valid posts, primary or included, whose malformed optional long text fell back to their ordinary text. */
  noteFallback: number;
}

class StreamError extends Error {
  constructor(readonly state: State, readonly delayMs = 0, readonly fields?: StreamFields) { super(state); }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  // Node collapses overflowing timer delays to 1 ms.
  if (ms > 2_147_483_647) return wait(2_147_483_647, signal).then(() => wait(ms - 2_147_483_647, signal));
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener('abort', done, { once: true });
  });
}

const connectionProblem = z.object({ connection_issue: z.literal('TooManyConnections') });
function tooManyConnections(value: unknown): boolean {
  if (connectionProblem.safeParse(value).success) return true;
  const errors = z.object({ errors: z.array(z.unknown()) }).safeParse(value).data?.errors;
  return errors?.some(error => connectionProblem.safeParse(error).success) ?? false;
}
const limitProblem = z.object({
  remaining: z.number().int().nonnegative().optional(), reset: z.number().int().nonnegative().max(999_999_999_999).optional(),
  retry_after: z.number().int().nonnegative().max(999_999_999_999).optional(),
});

async function checkStatus(response: Response, endpoint: 'rules' | 'stream' | 'recent') {
  if (response.ok) return;
  const fields: StreamFields = { endpoint, httpStatus: response.status };
  if (response.status === 429) {
    const body = await readBoundedJson(response).catch(() => null);
    const problem = limitProblem.safeParse(body).data;
    const header = (name: string) => {
      const value = response.headers.get(name);
      return value && /^\d{1,12}$/u.test(value) ? Number(value) : undefined;
    };
    const limit = header('x-rate-limit-limit');
    const remaining = header('x-rate-limit-remaining') ?? problem?.remaining;
    const reset = Math.max(header('x-rate-limit-reset') ?? 0, problem?.reset ?? 0);
    const seconds = header('retry-after');
    const retryAfterMs = Math.max((problem?.retry_after ?? 0) * 1000, seconds !== undefined ? seconds * 1000
      : Date.parse(response.headers.get('retry-after') ?? '') - Date.now() || 0);
    if (limit !== undefined) fields.limit = limit;
    if (remaining !== undefined) fields.remaining = remaining;
    if (reset) fields.reset = reset;
    if (retryAfterMs) fields.retryAfterMs = retryAfterMs;
    const exhausted = remaining === 0 || problem?.remaining === 0;
    if (endpoint === 'stream' && !exhausted && tooManyConnections(body)) {
      throw new StreamError('connection_limit', retryAfterMs, { ...fields, refusal: 'connection' });
    }
    throw new StreamError('rate_limited', Math.max(60_000, retryAfterMs, reset * 1000 - Date.now()),
      { ...fields, refusal: exhausted ? 'request' : 'unknown' });
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 402) throw new StreamError('credits_required', 15 * 60_000, fields);
  if ([401, 403].includes(response.status)) throw new StreamError('access_denied', 15 * 60_000, fields);
  throw new StreamError('provider_error', response.status >= 400 && response.status < 500 ? 300_000 : 0, fields);
}

async function reconcileRules(desired: Map<string, WatchRule>, fetcher: typeof fetch, headers: Record<string, string>, signal: AbortSignal) {
  const url = new URL(streamUrl + '/rules');
  const request = async (init?: RequestInit) => {
    const response = await fetcher(url, { ...init, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: 'error' });
    await checkStatus(response, 'rules');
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

/** The included posts X returned with a post or page, read one by one. */
interface Expansions {
  /** Included posts that passed validation: the only source of quoted text. */
  readonly valid: readonly IncludedTweet[];
  /** Every included post ID X returned in a readable form, valid or not, because X bills each one. */
  readonly billedIds: readonly string[];
  /** IDs carried by a malformed entry. A quote with one of these IDs is never attributed. */
  readonly suspectIds: ReadonlySet<string>;
  /** Malformed entries dropped (an unreadable `includes` or `includes.tweets` counts as one). */
  readonly dropped: number;
  /** Valid entries whose malformed long text fell back to their ordinary text. */
  readonly noteFallback: number;
}
const noExpansions: Expansions = { valid: [], billedIds: [], suspectIds: new Set(), dropped: 0, noteFallback: 0 };

function readExpansions(includes: unknown): Expansions {
  if (includes === undefined) return noExpansions;
  if (typeof includes !== 'object' || includes === null || Array.isArray(includes)) return { ...noExpansions, dropped: 1 };
  const tweets = (includes as { tweets?: unknown }).tweets;
  if (tweets === undefined) return noExpansions;
  if (!Array.isArray(tweets)) return { ...noExpansions, dropped: 1 };
  const valid: IncludedTweet[] = [];
  const billedIds: string[] = [];
  const suspectIds = new Set<string>();
  let dropped = 0;
  let noteFallback = 0;
  for (const entry of tweets) {
    const parsed = includedTweetSchema.safeParse(entry);
    if (parsed.success) {
      valid.push(parsed.data);
      billedIds.push(parsed.data.id);
      if (parsed.data.noteFallback) noteFallback += 1;
      continue;
    }
    dropped += 1;
    const id: unknown = typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined;
    if (typeof id === 'string' && postIdShape.test(id)) { billedIds.push(id); suspectIds.add(id); }
  }
  return { valid, billedIds, suspectIds, dropped, noteFallback };
}

function extractQuotedPost(
  referencedTweets: StreamTweet['referenced_tweets'],
  expansions: Expansions,
): { id: string; text: string } | undefined {
  const quotedRef = referencedTweets?.find(ref => ref.type === 'quoted' && typeof ref.id === 'string');
  if (!quotedRef?.id || !expansions.valid.length || expansions.suspectIds.has(quotedRef.id)) return undefined;
  const match = expansions.valid.find(tweet => tweet.id === quotedRef.id);
  if (!match) return undefined;
  const text = match.text.trim();
  return text ? { id: match.id, text } : undefined;
}

function isoSeconds(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

/** How a delivered post ended: stored with an alert notice, stored for billing only, or no watch to store it for. */
type Delivery = 'eligible' | 'filtered' | 'unmatched';

function noticeFor(data: StreamTweet, candidates: WatchRule[]) {
  const reply = data.referenced_tweets?.some(ref => ref.type === 'replied_to');
  const eligible = reply ? candidates.map(rule => ({ ...rule, criteria: rule.criteria.filter(item => item.mode !== 'person') })) : candidates;
  const excludedRef = data.referenced_tweets?.some(ref => ref.type === 'retweeted') ?? false;
  return excludedRef ? null : matchWatchPost({
    id: data.id, authorId: data.author_id, text: data.text, createdAt: data.created_at,
  }, eligible);
}

async function deliverWatchPost(
  options: Options,
  data: StreamTweet,
  expansions: Expansions,
  candidates: WatchRule[],
  signal: AbortSignal,
  receivedAt: Date,
): Promise<Delivery> {
  const watchIds = [...new Set(candidates.flatMap(rule => rule.criteria.map(item => item.watch.id)))];
  if (!watchIds.length) return 'unmatched';
  const liveText = data.text;
  const quoted = extractQuotedPost(data.referenced_tweets, expansions);
  const notice = noticeFor(data, candidates);
  let retryMs = 1000;
  for (;;) {
    signal.throwIfAborted();
    try {
      await options.receive(data.id, watchIds, receivedAt, notice, signal, liveText, quoted?.text);
      break;
    } catch {
      signal.throwIfAborted();
      if (retryMs > 4_000) throw new StreamError('delivery_failed', X_CATCHUP_MIN_GAP_MS);
      options.log('delivery_retry', { delayMs: retryMs });
      await wait(retryMs, signal);
      retryMs *= 2;
    }
  }
  if (notice) options.log(notice.reset ? 'received_reset' : 'received_post');
  return notice ? 'eligible' : 'filtered';
}

// Only the result of the storage write determines whether a replay has a receipt.
// Counting a successfully stored live post can independently stop the provider.
type LiveWrite = { at: Date; stored: Promise<boolean> };

async function countLivePost(
  options: Options, data: StreamTweet, expansions: Expansions, receivedAt: Date,
  daily: DailyCount, signal: AbortSignal, shutdown: AbortSignal,
) {
  // referenced_tweets.id also expands replied_to parents; bill every returned included ID, malformed entries too,
  // even though only valid quoted text goes to PI.
  const expandedIds = [...new Set(expansions.billedIds.filter(id => id !== data.id))];
  if (expandedIds.length && options.recordExpandedReads) {
    await options.recordExpandedReads(expandedIds, receivedAt, shutdown).catch(() => {});
  }
  signal.throwIfAborted();
  await daily.received(expandedIds.length ? [data.id, ...expandedIds] : [data.id], signal);
}

interface CatchupPlan {
  readonly startTime: Date;
  readonly connectedAt: Date;
  readonly windowTruncated: boolean;
  readonly finish: (keepGap: boolean) => Promise<void>;
}

async function runGapCatchup(
  options: Options,
  rules: readonly WatchRule[],
  startTime: Date,
  connectedAt: Date,
  windowTruncated: boolean,
  fetcher: typeof fetch,
  headers: Record<string, string>,
  daily: DailyCount,
  liveWrites: ReadonlyMap<string, LiveWrite>,
  seenInCatchup: Set<string>,
  cap: AbortController,
  signal: AbortSignal,
  shutdown: AbortSignal,
  now: () => Date,
): Promise<{ aborted: boolean }> {
  // The cap stops provider traffic in both directions. Work already admitted is still
  // subject to connection loss, owner settings, shutdown and lease cancellation.
  const reads = AbortSignal.any([signal, cap.signal]);
  const sinceUtcDay = utcDay(new Date(startTime.getTime() - 60 * 60_000));
  const startIso = isoSeconds(startTime);
  let processedPosts = 0;
  let queries = 0;
  let returned = 0;
  let matched = 0;
  let rejected = 0;
  let dropped = 0;
  let noteFallback = 0;
  let failure: StreamFields | undefined;
  // Recent search lags the live stream. Keep reading live while the last second of the gap indexes.
  const endTime = new Date(Math.ceil(connectedAt.getTime() / 1000) * 1000);
  options.log('catchup_started');
  await wait(11_000, reads);
  let failed = false;
  let aborted = false;
  let truncated = windowTruncated || rules.length > X_CATCHUP_MAX_QUERIES;

  // The provider searches one rule per request. A later page may supply a stronger match
  // for the same ID. Keep at most one pass of candidates in memory and charge each page at once.
  type Candidate = { row: StreamTweet; included: Expansions; rules: WatchRule[]; at: Date };
  const pending = new Map<string, Candidate>();
  async function flush(onlyResets: boolean) {
    for (const [id, candidate] of pending) {
      // A live replay owns this write, but may still be retrying. Settle the
      // independent rows first so their bounded retries can run concurrently.
      if (liveWrites.has(id)) continue;
      if (signal.aborted || shutdown.aborted || aborted) { aborted = true; break; }
      // The verified reset is the sole authority for that alert, independent of other rules.
      if (onlyResets && !noticeFor(candidate.row, candidate.rules)?.reset) continue;
      seenInCatchup.add(id);
      try {
        const matchedRules = rules.filter(rule => candidate.rules.includes(rule));
        const outcome = await deliverWatchPost(options, candidate.row, candidate.included, matchedRules, signal, candidate.at);
        if (outcome === 'eligible') matched++;
        pending.delete(id);
      } catch {
        seenInCatchup.delete(id);
        aborted = true;
        break;
      }
    }
  }

  // With limited credit, search the most important rules first. Never infer unqueried matches.
  const rank = (rule: WatchRule) => Math.max(...rule.criteria.map(({ watch }) =>
    isResetWatch(watch) ? 3 : ['normal', 'high', 'critical'].indexOf(watchPriority(watch))));
  const ordered = [...rules].sort((a, b) => rank(b) - rank(a));
  for (const rule of ordered.slice(0, X_CATCHUP_MAX_QUERIES)) {
    if (aborted || signal.aborted || shutdown.aborted) { aborted = true; break; }
    if (cap.signal.aborted) break;
    if (processedPosts >= X_CATCHUP_MAX_POSTS) { truncated = true; break; }
    const remaining = daily.remaining();
    if (remaining !== null && remaining <= 0) break;

    const url = new URL(recentSearchUrl);
    url.searchParams.set('query', rule.value);
    url.searchParams.set('start_time', startIso);
    url.searchParams.set('end_time', isoSeconds(endTime));
    queries++;
    url.searchParams.set('max_results', String(X_CATCHUP_PAGE_SIZE));
    url.searchParams.set('tweet.fields', tweetFields);
    url.searchParams.set('expansions', tweetExpansions);

    let parsed: z.infer<typeof recentSearchSchema>;
    try {
      const response = await fetcher(url, {
        headers,
        signal: AbortSignal.any([reads, AbortSignal.timeout(15_000)]),
        redirect: 'error',
      });
      await checkStatus(response, 'recent');
      const checked = recentSearchSchema.safeParse(await readBoundedJson(response));
      if (!checked.success || (!checked.data.data && checked.data.meta?.result_count !== 0)) {
        failed = true;
        break;
      }
      parsed = checked.data;
    } catch (cause) {
      if (cause instanceof StreamError) failure = cause.fields;
      if (signal.aborted || shutdown.aborted) aborted = true;
      else if (!cap.signal.aborted) failed = true;
      break;
    }

    const rows: StreamTweet[] = [];
    // A malformed row is never delivered, but X billed it: keep its ID when it has a readable one.
    const rejectedIds: string[] = [];
    for (const entry of parsed.data ?? []) {
      const row = streamTweetSchema.safeParse(entry);
      if (row.success) {
        rows.push(row.data);
        if (row.data.noteFallback) noteFallback += 1;
        continue;
      }
      rejected += 1;
      const id: unknown = typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined;
      if (typeof id === 'string' && postIdShape.test(id)) rejectedIds.push(id);
    }
    returned += parsed.data?.length ?? 0;
    const included = readExpansions(parsed.includes);
    dropped += included.dropped;
    noteFallback += included.noteFallback;
    if (parsed.meta?.next_token) truncated = true;
    const allPageIds = [...new Set([...rows.map(row => row.id), ...rejectedIds, ...included.billedIds])];
    if (!allPageIds.length) continue;

    const pageReceivedAt = now();
    let known = new Set<string>();

    // X recent search returns newest-first; reverse to deliver chronologically.
    const chronological = [...rows].reverse();
    const candidateIds = chronological
      .map(row => row.id)
      .filter(id => !liveWrites.has(id) && !seenInCatchup.has(id) && !pending.has(id));

    if (candidateIds.length && options.alreadyRead) {
      try {
        known = await options.alreadyRead(candidateIds, sinceUtcDay, signal);
      } catch {
        if (signal.aborted || shutdown.aborted) aborted = true;
        else failed = true;
      }
    }

    if (!aborted) {
      let left = daily.remaining() ?? X_CATCHUP_MAX_POSTS;
      for (const row of chronological) {
        if (liveWrites.has(row.id) || seenInCatchup.has(row.id) || known.has(row.id)) continue;
        const prior = pending.get(row.id);
        if (prior) {
          if (!prior.rules.includes(rule)) prior.rules.push(rule);
          const quote = prior.row.referenced_tweets?.find(ref => ref.type === 'quoted')?.id;
          if (quote && !prior.included.suspectIds.has(quote) &&
            (included.suspectIds.has(quote) || !extractQuotedPost(prior.row.referenced_tweets, prior.included))) prior.included = included;
          continue;
        }
        if (failed) continue;
        if (processedPosts >= X_CATCHUP_MAX_POSTS || !left) { truncated = true; continue; }
        pending.set(row.id, { row, included, rules: [rule], at: pageReceivedAt });
        processedPosts++;
        left--;
      }
    }

    // X billed every post and expanded tweet returned on this page, including posts skipped by caps or aborts.
    const alreadyCountedToday = sinceUtcDay === utcDay(pageReceivedAt) ? known : undefined;
    const billedIds = allPageIds.filter(id => !alreadyCountedToday?.has(id));
    const unrecorded = billedIds.filter(id => !pending.has(id) && !seenInCatchup.has(id) && !liveWrites.has(id));
    if (unrecorded.length && options.recordExpandedReads) {
      await options.recordExpandedReads(unrecorded, pageReceivedAt, shutdown).catch(() => {});
    }
    if (billedIds.length) {
      try {
        await daily.received(billedIds, shutdown);
      } catch (cause) {
        if (cause instanceof StreamError && cause.state === 'daily_cap') cap.abort(cause);
      }
    }

    if (cap.signal.aborted || aborted || failed) break;
    if (rule.criteria.some(item => isResetWatch(item.watch))) await flush(true);
  }

  // A failed later search cannot erase a successful earlier lookup. An aborted delivery
  // remains eligible for retry, with a billing-only receipt for every unprocessed ID.
  await flush(false);
  // Include live-first overlaps too, which never entered pending. Snapshot the
  // writes at the end of this pass so later traffic cannot extend the checkpoint.
  const unprocessed = new Map([...pending].map(([id, candidate]) => [id, candidate.at]));
  for (const [id, write] of [...liveWrites]) {
    if (await write.stored) unprocessed.delete(id);
    else {
      aborted = true;
      unprocessed.set(id, write.at);
    }
  }
  for (const [id, at] of unprocessed) {
    await options.recordExpandedReads?.([id], at, shutdown).catch(() => {});
  }

  const counts = { queries, returned, processed: processedPosts, matched, ...(rejected ? { rejected } : {}), ...(dropped ? { dropped } : {}),
    ...(noteFallback ? { noteFallback } : {}) };
  if (truncated) options.log('catchup_truncated');
  if (aborted) options.log('catchup_aborted', counts);
  else if (cap.signal.aborted) options.log('catchup_cap', counts);
  else options.log(failed ? 'catchup_failed' : 'catchup_completed', { ...counts, ...failure });
  return { aborted };
}

interface ReadStreamHooks {
  onIdle: () => Promise<void>;
  onConnected: (at: Date, httpStatus: number) => Promise<CatchupPlan | null>;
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
  const cap = new AbortController();
  const active = AbortSignal.any([signal, idle.signal]);
  const connection = AbortSignal.any([active, cap.signal]);
  // X sends a blank line every 20 seconds. Allow transmission jitter on the next heartbeat.
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const arm = () => { timer = setTimeout(() => { timedOut = true; idle.abort(); }, 30_000); timer.unref(); };
  arm();
  try {
    options.log('connecting');
    const response = await fetcher(url, { headers, signal: connection, redirect: 'error' });
    await checkStatus(response, 'stream');
    if (!response.body) throw new StreamError('disconnected');
    if (connection.aborted) {
      await response.body.cancel().catch(() => {});
      return;
    }
    const connectedAt = now();
    const liveWrites = new Map<string, LiveWrite>();
    const seenInCatchup = new Set<string>();
    const catchupPlan = await hooks.onConnected(connectedAt, response.status);
    let catchupActive = Boolean(catchupPlan);
    const catchupTask = catchupPlan
      ? (async () => {
        try {
          const result = await runGapCatchup(
            options,
            [...rules.values()],
            catchupPlan.startTime,
            catchupPlan.connectedAt,
            catchupPlan.windowTruncated,
            fetcher,
            headers,
            daily,
            liveWrites,
            seenInCatchup,
            cap,
            active,
            shutdown,
            now,
          );
          await catchupPlan.finish(result.aborted || active.aborted);
        } finally {
          catchupActive = false;
          liveWrites.clear();
        }
      })()
      : undefined;
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    connection.addEventListener('abort', cancel, { once: true });
    const counts: StreamCounts = {
      openMs: 0, keepalives: 0, lines: 0, unreadable: 0, ignored: 0, rejected: 0, unknownRules: 0,
      unmatched: 0, duplicates: 0, eligible: 0, filtered: 0, dropped: 0, noteFallback: 0,
    };
    // Only the rejection reasons seen on this connection, so a quiet connection logs none of them.
    const reasons: Partial<Record<RejectionKey, number>> = {};
    const snapshot = (): StreamFields => ({ ...counts, ...reasons, openMs: Math.max(0, now().getTime() - connectedAt.getTime()) });
    let countsLoggedAt = connectedAt.getTime();
    try {
      let pending = '';
      const decoder = new TextDecoder('utf-8', { fatal: true });
      for (;;) {
        if (connection.aborted) throw cap.signal.reason ?? new StreamError('disconnected');
        const { value, done } = await reader.read();
        clearTimeout(timer);
        cap.signal.throwIfAborted();
        if (done) throw new StreamError('disconnected');
        try {
          pending += decoder.decode(value, { stream: true });
        } catch (cause) {
          counts.unreadable += 1;
          throw cause;
        }
        let end: number;
        while ((end = pending.indexOf('\n')) >= 0) {
          cap.signal.throwIfAborted();
          const line = pending.slice(0, end).trim();
          pending = pending.slice(end + 1);
          if (!line) { counts.keepalives += 1; continue; }
          counts.lines += 1;
          if (line.length > 128 * 1024) throw new StreamError('provider_error');
          let event: ReturnType<typeof JSON.parse>;
          try {
            event = JSON.parse(line);
          } catch (cause) {
            counts.unreadable += 1;
            throw cause;
          }
          if (!event?.data) {
            if (tooManyConnections(event)) {
              throw new StreamError('connection_limit', 0, { endpoint: 'stream', refusal: 'connection' });
            }
            if (event?.disconnect || event?.disconnect_type || event?.errors || event?.connection_issue) {
              throw new StreamError('disconnect_notice');
            }
          }
          // A rule may be added while connected. Stop consuming if X starts sending that traffic.
          if (event?.data?.id && Array.isArray(event.matching_rules) &&
              event.matching_rules.some((match: { id?: unknown } | null) => typeof match?.id === 'string' && !rules.has(match.id))) {
            counts.unknownRules += 1;
            throw new StreamError('mixed_rules', 300_000);
          }
          const parsed = postSchema.safeParse(event);
          if (!parsed.success) {
            if (event?.data) {
              counts.rejected += 1;
              for (const key of rejectionReasons(event, parsed.error.issues)) reasons[key] = (reasons[key] ?? 0) + 1;
            } else counts.ignored += 1;
            continue;
          }
          const { data, includes, matching_rules } = parsed.data;
          if (data.noteFallback) counts.noteFallback += 1;
          const candidates = matching_rules.flatMap(match => rules.get(match.id) ?? []);
          if (!candidates.length) { counts.unmatched += 1; continue; }
          if (seenInCatchup.has(data.id) || liveWrites.has(data.id)) { counts.duplicates += 1; continue; }
          const expansions = readExpansions(includes);
          counts.dropped += expansions.dropped;
          counts.noteFallback += expansions.noteFallback;
          const at = now();
          // While recovery owns the checkpoint, a replay observes the same owner
          // cancellation as its recovered counterpart, independently of the read cap.
          const write = deliverWatchPost(options, data, expansions, candidates, catchupActive ? active : shutdown, at);
          if (catchupActive) liveWrites.set(data.id, { at, stored: write.then(() => true, () => false) });
          const outcome = await write;
          await countLivePost(options, data, expansions, at, daily, signal, shutdown);
          counts[outcome] += 1;
        }
        if (pending.length > 128 * 1024) throw new StreamError('provider_error');
        // Riding on the heartbeat: no timer of its own, and one line per interval however many chunks arrive.
        if (now().getTime() - countsLoggedAt >= X_STREAM_COUNTS_MS) {
          countsLoggedAt = now().getTime();
          options.log('stream_counts', snapshot());
        }
        await hooks.onHeartbeat();
        arm();
      }
    } catch (cause) {
      if (cause instanceof StreamError && cause.state === 'daily_cap') cap.abort(cause);
      // A cap still owns the provider backoff. Report a simultaneous failed
      // write separately, and let recovery retain its checkpoint and bill the ID.
      if (cap.signal.aborted && cause instanceof StreamError && cause.state === 'delivery_failed') options.log('delivery_failed');
      throw cap.signal.reason ?? cause;
    } finally {
      clearTimeout(timer);
      connection.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => {});
      options.log('closed', snapshot());
      reader.releaseLock();
      // A real disconnect cancels recovery. A cap only cancels the outstanding provider
      // request, so the existing delivery retries can settle before the checkpoint is saved.
      if (!cap.signal.aborted) idle.abort();
      await catchupTask?.catch(() => {});
    }
  } catch (cause) {
    if (timedOut && !signal.aborted && !(cause instanceof StreamError && cause.state === 'rate_limited')) {
      throw new StreamError('heartbeat_timeout');
    }
    throw cause;
  } finally { clearTimeout(timer); idle.abort(); }
}

export function createTiboResetStream(options: Options) {
  const notRun: StreamSourceStatus = { state: 'not_run', reason: null, observedAt: null };
  const now = options.now ?? (() => new Date());
  let status = notRun;
  let retryStatus = false;
  function publish(observation: StreamSourceStatus) {
    retryStatus = false;
    void options.publishStatus?.(observation).catch(() => {
      if (observation === status) retryStatus = true;
      options.log('status_error');
    });
  }
  function report(state: State, fields?: StreamFields) {
    const next = sourceState(state);
    if (next) {
      status = { ...next, observedAt: now().toISOString() };
      publish(status);
    }
    if (fields) options.log(state, fields);
    else options.log(state);
  }
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  let cycle: AbortController | undefined;
  let settingsKey: string | undefined;
  let revision = 0;
  let usage: XDailyPosts | null = null;
  let holding = !options.lease;
  let retryUntil = 0;
  let hasConnected = false;
  let lastConnectedAt: string | null = null;
  let activeGapStartedAt: string | null = null;
  let lastCheckpointWriteMs = 0;

  async function saveCheckpoint(next: XStreamCheckpoint, signal: AbortSignal) {
    lastConnectedAt = next.lastConnectedAt;
    activeGapStartedAt = next.gapStartedAt;
    lastCheckpointWriteMs = now().getTime();
    if (!options.checkpoint) return;
    const checkpoint = retryUntil > now().getTime() ? { ...next, retryAt: new Date(retryUntil).toISOString() } : next;
    const bound = AbortSignal.timeout(1_500);
    await options.checkpoint.write(checkpoint, AbortSignal.any([signal, bound])).catch((error: unknown) => {
      const cause: CheckpointCause = error instanceof Error && error.message === 'x_stream_lease_lost' ? 'lease_lost'
        : signal.aborted ? 'stopped' : bound.aborted ? 'timeout' : 'database';
      options.log('checkpoint_error', { cause, ...(cause === 'database' ? sqlErrorFields(error) : {}) });
      if (cause === 'timeout' || cause === 'database') {
        lastCheckpointWriteMs = Math.min(lastCheckpointWriteMs, now().getTime() - CHECKPOINT_HEARTBEAT_MS + CHECKPOINT_RETRY_MS);
      }
    });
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
    let lastTraffic = now();
    hasConnected = false;
    lastConnectedAt = activeGapStartedAt = null;
    try {
      if (options.checkpoint) {
        const persisted = await options.checkpoint.read(AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
        lastConnectedAt = persisted?.lastConnectedAt ?? null;
        activeGapStartedAt = persisted?.gapStartedAt ?? lastConnectedAt;
        retryUntil = Math.max(retryUntil, Date.parse(persisted?.retryAt ?? '') || 0);
        const loadedAt = now().getTime();
        const remaining = retryUntil - loadedAt;
        const delayMs = Math.min(remaining, MAX_RATE_WAIT_MS);
        if (remaining > delayMs) {
          // Repair a legacy deadline once, so another deploy cannot start the full wait again.
          retryUntil = loadedAt + delayMs;
          options.log('retry_capped', { delayMs });
          await saveCheckpoint({ lastConnectedAt, gapStartedAt: activeGapStartedAt }, signal);
        }
        if (delayMs > 0) {
          report('rate_limited');
          options.log('retry', { delayMs });
          await wait(delayMs, signal);
        }
      }
      while (!signal.aborted) {
        const started = now().getTime();
        cycle = new AbortController();
        const current = AbortSignal.any([signal, cycle.signal]);
        lastTraffic = now();
        let error: StreamError;
        try {
          const { settings, cap, key } = await readSettings().catch(() => { throw new StreamError('settings_error', 60_000); });
          settingsKey = key;
          current.throwIfAborted();
          const token = await options.token(AbortSignal.any([current, AbortSignal.timeout(10_000)]))
            .catch(() => { throw new StreamError('credential_error', 300_000); });
          if (!token?.trim()) throw new StreamError('awaiting_credential', 300_000);
          await readStream(
            { ...options, log: report },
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
              async onConnected(connectedAt, httpStatus) {
                lastTraffic = connectedAt;
                const connectedIso = connectedAt.toISOString();
                const candidate = activeGapStartedAt;
                const candidateMs = candidate ? Date.parse(candidate) : Number.NaN;
                const gapMs = Number.isFinite(candidateMs) ? connectedAt.getTime() - candidateMs : 0;
                hasConnected = true;
                report('connected', { gapMs: Math.max(0, gapMs), httpStatus });
                if (gapMs >= X_CATCHUP_MIN_GAP_MS) {
                  activeGapStartedAt = candidate;
                  const minStartMs = Math.ceil(connectedAt.getTime() / 1000) * 1000 - X_CATCHUP_MAX_WINDOW_MS;
                  const startTimeMs = Math.max(candidateMs, minStartMs);
                  return {
                    startTime: new Date(startTimeMs),
                    connectedAt,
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
                lastTraffic = now();
                const currentMs = lastTraffic.getTime();
                if (!activeGapStartedAt && currentMs - lastCheckpointWriteMs >= CHECKPOINT_HEARTBEAT_MS) {
                  await saveCheckpoint({ lastConnectedAt: new Date(currentMs).toISOString(), gapStartedAt: null }, signal);
                }
              },
            },
          );
          error = new StreamError('disconnected');
        } catch (cause) { error = cause instanceof StreamError ? cause : new StreamError('disconnected'); }
        if (signal.aborted && error.state !== 'rate_limited') return;
        if (current.aborted && error.state !== 'rate_limited') {
          if (hasConnected && !activeGapStartedAt) await saveCheckpoint({ lastConnectedAt, gapStartedAt: now().toISOString() }, signal);
          status = notRun;
          failures = 0;
          continue;
        }
        if (now().getTime() - started > 120_000) failures = 0;
        // A confirmed occupied slot gets short retries (5, 10, 20, 40s), then normal capped HTTP backoff.
        const limited = error.state === 'rate_limited';
        const base = limited ? 60_000 : 5_000;
        const requested = Math.max(error.delayMs, Math.min(limited ? 120_000 : 320_000, base * 2 ** Math.min(failures, 8)));
        const delayMs = limited || error.state === 'connection_limit' ? Math.min(requested, MAX_RATE_WAIT_MS) : requested;
        failures = ['awaiting_credential', 'daily_cap'].includes(error.state) ? 0 : failures + 1;
        report(error.state, error.fields);
        if (delayMs < requested) options.log('retry_capped', { delayMs });
        options.log('retry', { delayMs });
        if (limited) retryUntil = now().getTime() + delayMs;
        if (error.state === 'daily_cap') {
          hasConnected = false;
          // Successful recovery cleared its gap. Keep an unresolved one across the cap
          // so an interrupted or failed write can be retried on the next permitted connection.
          await saveCheckpoint({ lastConnectedAt: activeGapStartedAt ? lastConnectedAt : null, gapStartedAt: activeGapStartedAt }, signal);
        } else {
          // A silent socket may have stopped delivering long before the read failed.
          const lostTraffic = ['heartbeat_timeout', 'disconnected', 'delivery_failed'].includes(error.state);
          const gapStart = activeGapStartedAt ?? (lostTraffic ? lastTraffic : now()).toISOString();
          await saveCheckpoint({ lastConnectedAt, gapStartedAt: gapStart }, signal);
        }
        const providerBackoff = limited || ['connection_limit', 'credits_required', 'access_denied'].includes(error.state);
        await wait(delayMs, providerBackoff ? signal : current);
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
  async function supervise(signal: AbortSignal) {
    const lease = options.lease;
    if (!lease) return run(signal);
    const requestUntil = Date.now() + 60_000;
    let retired = false;
    while (!signal.aborted) {
      const session = new AbortController();
      const lifetime = AbortSignal.any([signal, session.signal]);
      const start = Date.now();
      let watchdog: NodeJS.Timeout | undefined;
      try {
        // A retiring standby may reclaim between polls. Repeat the request during startup only.
        holding = await lease.claim(!retired && start < requestUntil);
        if (!holding) {
          const delayMs = retired ? 20_000 : 2_000;
          options.log('lease_wait', { delayMs });
          await wait(delayMs, signal);
          continue;
        }
        options.log('lease_acquired');
        // Stop locally before SQL's 40s expiry, even if a renewal hangs. Count from request start.
        const maintain = async () => {
          let since = start;
          while (!lifetime.aborted) {
            clearTimeout(watchdog);
            const left = 30_000 - (Date.now() - since);
            if (left <= 0) break;
            watchdog = setTimeout(() => session.abort(), left);
            watchdog.unref();
            await wait(10_000, lifetime);
            if (lifetime.aborted) return;
            since = Date.now();
            // A false result means yield or loss of ownership. Only a transport error merits a retry.
            // Keep the original watchdog armed throughout both attempts.
            try {
              if (!await lease.renew()) break;
            } catch {
              options.log('lease_error', { delayMs: 2_000 });
              await wait(2_000, lifetime);
              if (lifetime.aborted) return;
              since = Date.now();
              if (!await lease.renew().catch(() => { options.log('lease_error'); return false; })) break;
            }
            if (!lifetime.aborted && retryStatus && status !== notRun) publish(status);
          }
          session.abort();
        };
        void maintain();
        await run(lifetime);
        if (!signal.aborted) options.log('lease_lost');
      } catch {
        options.log('lease_error');
      } finally {
        session.abort();
        clearTimeout(watchdog);
        if (holding) {
          holding = false;
          status = notRun;
          await lease.release().then(() => options.log('lease_released'), () => options.log('lease_error'));
          retired = true;
        }
      }
      // A yielding process stays available for rollback but never preempts the replacement.
      const delayMs = retired ? 20_000 : 5_000;
      if (!signal.aborted) options.log('lease_wait', { delayMs });
      await wait(delayMs, signal);
    }
  }
  return {
    refresh,
    holding: () => holding,
    status: () => status,
    /** Today's received posts against the owner's cap, or null before the first count or without a cap. */
    dailyPosts: () => usage && usage.utcDay === utcDay(now()) ? usage : null,
    start() { if (!running) { controller = new AbortController(); running = supervise(controller.signal); } },
    async stop() {
      const active = running;
      controller?.abort();
      await active;
      if (running === active) running = undefined;
      status = notRun;
    },
  };
}
