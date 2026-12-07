import { z } from 'zod';
import type { XWatchlist } from '@jarvis/contracts';
import { readBoundedJson } from './sources/bounded-json.js';
import type { SourceStatus } from './types.js';
import { desiredWatchRules, managedTag, matchWatchPost, type WatchNotice, type WatchRule } from './x-watch-rules.js';

const streamUrl = 'https://api.x.com/2/tweets/search/stream';
const ruleSchema = z.object({ id: z.string().regex(/^\d+$/u), value: z.string(), tag: z.string().optional() });
const rulesSchema = z.object({
  data: z.array(ruleSchema).optional(), meta: z.object({
    next_token: z.string().optional(), summary: z.object({ deleted: z.number().optional() }).optional(),
  }).optional(),
  errors: z.array(z.unknown()).optional(),
});
const postSchema = z.object({
  data: z.object({
    id: z.string().regex(/^[1-9]\d{0,19}$/u), author_id: z.string(), text: z.string(), created_at: z.iso.datetime({ offset: true }),
    note_tweet: z.object({ text: z.string() }).optional(),
    referenced_tweets: z.array(z.object({ type: z.string() })).optional(),
  }),
  matching_rules: z.array(z.object({ id: z.string() })),
});

export const tiboStreamStates = [
  'awaiting_credential', 'connected', 'delivery_retry', 'received_reset', 'rate_limited', 'access_denied',
  'credits_required', 'rule_error', 'mixed_rules', 'disconnected', 'provider_error', 'credential_error', 'idle', 'received_post', 'settings_error',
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
    case 'delivery_retry': case 'received_reset': case 'received_post': return;
    default: return { state: 'unavailable', reason: 'read_failed' };
  }
}

interface Options {
  token: (signal: AbortSignal) => Promise<string | undefined>;
  getWatchlist: () => Promise<XWatchlist>;
  receive: (postId: string, watchIds: string[], receivedAt: Date, notice: WatchNotice | null, signal: AbortSignal, liveText: string) => Promise<void>;
  log: (state: State) => void;
  fetcher?: typeof fetch;
}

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

async function readStream(options: Options, token: string, settings: XWatchlist, signal: AbortSignal, shutdown: AbortSignal) {
  const fetcher = options.fetcher ?? fetch;
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'user-agent': 'Jarvis-Tibo-Reset/1.0' };
  const rules = await reconcileRules(desiredWatchRules(settings), fetcher, headers, signal);
  if (!rules.size) {
    options.log('idle');
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return;
  }
  const url = new URL(streamUrl);
  url.searchParams.set('tweet.fields', 'author_id,created_at,referenced_tweets,note_tweet');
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
    options.log('connected');
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    connection.addEventListener('abort', cancel, { once: true });
    try {
      let pending = '';
      const decoder = new TextDecoder('utf-8', { fatal: true });
      for (;;) {
        const { value, done } = await reader.read();
        clearTimeout(timer);
        if (done) throw new StreamError('disconnected');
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
          const { data, matching_rules } = parsed.data;
          const candidates = matching_rules.flatMap(match => rules.get(match.id) ?? []);
          if (!candidates.length) continue;
          const watchIds = [...new Set(candidates.flatMap(rule => rule.criteria.map(item => item.watch.id)))];
          const receivedAt = new Date();
          const notice = data.referenced_tweets?.some(ref => ref.type === 'retweeted') ? null : matchWatchPost({
            id: data.id, authorId: data.author_id, text: data.note_tweet?.text ?? data.text, createdAt: data.created_at,
          }, candidates);
          // Finish an already received event even if watch settings change during its delivery.
          let retryMs = 1000;
          for (;;) {
            shutdown.throwIfAborted();
            try {
              await options.receive(data.id, watchIds, receivedAt, notice, shutdown, data.note_tweet?.text ?? data.text);
              break;
            }
            catch {
              shutdown.throwIfAborted();
              options.log('delivery_retry');
              await wait(retryMs, shutdown);
              retryMs = Math.min(60_000, retryMs * 2);
            }
          }
          if (notice) options.log(notice.reset ? 'received_reset' : 'received_post');
          signal.throwIfAborted();
        }
        if (pending.length > 128 * 1024) throw new StreamError('provider_error');
        arm();
      }
    } finally {
      connection.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } finally { clearTimeout(timer); idle.abort(); }
}

export function createTiboResetStream(options: Options) {
  const notRun: StreamSourceStatus = { state: 'not_run', reason: null, observedAt: null };
  let status = notRun;
  function report(state: State) {
    const next = sourceState(state);
    if (next) status = { ...next, observedAt: new Date().toISOString() };
    options.log(state);
  }
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  let cycle: AbortController | undefined;
  let settingsKey: string | undefined;
  let revision = 0;
  async function refresh() {
    if (!running || controller?.signal.aborted) return;
    const check = ++revision;
    try {
      const latest = await options.getWatchlist();
      if (check === revision && JSON.stringify(latest.watches) !== settingsKey) cycle?.abort();
    } catch { if (check === revision) cycle?.abort(); }
  }
  async function run(signal: AbortSignal) {
    let failures = 0;
    let lastState: State | undefined;
    while (!signal.aborted) {
      const started = Date.now();
      cycle = new AbortController();
      const current = AbortSignal.any([signal, cycle.signal]);
      let error: StreamError;
      try {
        const settings = await options.getWatchlist().catch(() => { throw new StreamError('settings_error', 60_000); });
        settingsKey = JSON.stringify(settings.watches);
        current.throwIfAborted();
        const token = await options.token(AbortSignal.any([current, AbortSignal.timeout(10_000)]))
          .catch(() => { throw new StreamError('credential_error', 300_000); });
        if (!token?.trim()) throw new StreamError('awaiting_credential', 300_000);
        await readStream({ ...options, log(state) { report(state); lastState = state; } }, token.trim(), settings, current, signal);
        error = new StreamError('disconnected');
      } catch (cause) { error = cause instanceof StreamError ? cause : new StreamError('disconnected'); }
      if (signal.aborted) return;
      if (current.aborted) {
        status = notRun;
        lastState = undefined;
        failures = 0;
        continue;
      }
      if (lastState !== error.state) report(error.state);
      lastState = error.state;
      if (Date.now() - started > 120_000) failures = 0;
      const base = error.state === 'rate_limited' ? 60_000 : 5000;
      const delay = Math.max(error.delayMs, Math.min(error.state === 'rate_limited' ? 900_000 : 320_000, base * 2 ** Math.min(failures, 8)));
      failures = error.state === 'awaiting_credential' ? 0 : failures + 1;
      const providerBackoff = ['rate_limited', 'credits_required', 'access_denied'].includes(error.state);
      await wait(delay, providerBackoff ? signal : current);
    }
  }
  return {
    refresh,
    status: () => status,
    start() { if (!running) { controller = new AbortController(); running = run(controller.signal); } },
    async stop() { controller?.abort(); await running; running = undefined; status = notRun; },
  };
}
