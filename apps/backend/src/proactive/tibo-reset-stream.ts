import { z } from 'zod';
import { readBoundedJson } from './sources/bounded-json.js';
import { formatTiboResetPost } from './tibo-reset-message.js';

const streamUrl = 'https://api.x.com/2/tweets/search/stream';
const ruleValue = 'from:thsottiaux (reset OR resets OR resetting OR limit OR limits OR quota OR quotas) -is:retweet';
const tiboAuthorId = '1953337039510003712';
const ruleTag = 'jarvis-tibo-codex-resets';
const ruleSchema = z.object({ id: z.string().regex(/^\d+$/u), value: z.string(), tag: z.string().optional() });
const rulesSchema = z.object({
  data: z.array(ruleSchema).optional(), meta: z.object({ next_token: z.string().optional() }).optional(),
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
  'credits_required', 'rule_error', 'mixed_rules', 'disconnected', 'provider_error', 'credential_error',
] as const;
type State = typeof tiboStreamStates[number];
interface Options {
  token: (signal: AbortSignal) => Promise<string | undefined>;
  deliver: (id: string, text: string, signal: AbortSignal) => Promise<void>;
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

async function ensureRule(fetcher: typeof fetch, headers: Record<string, string>, signal: AbortSignal): Promise<string> {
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
  let matchingId: string | undefined;
  do {
    if (next) url.searchParams.set('pagination_token', next);
    const page = await request();
    // X applies every app rule to each connection. Read every page before incurring any Post reads.
    for (const rule of page.data ?? []) {
      if (rule.value !== ruleValue) throw new StreamError(rule.tag === ruleTag ? 'rule_error' : 'mixed_rules', 300_000);
      matchingId = rule.id;
    }
    next = page.meta?.next_token;
    if (next && cursors.has(next)) throw new StreamError('rule_error', 300_000);
    if (next) cursors.add(next);
  } while (next);
  if (matchingId) return matchingId;
  url.search = '';
  const added = await request({ method: 'POST', body: JSON.stringify({ add: [{ value: ruleValue, tag: ruleTag }] }) });
  const newRule = added.data?.find(rule => rule.value === ruleValue && rule.tag === ruleTag);
  if (!newRule) throw new StreamError('rule_error', 300_000);
  return newRule.id;
}

async function readStream(options: Options, token: string, signal: AbortSignal) {
  const fetcher = options.fetcher ?? fetch;
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'user-agent': 'Jarvis-Tibo-Reset/1.0' };
  const rule = await ensureRule(fetcher, headers, signal);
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
              event.matching_rules.some((match: { id?: unknown } | null) => typeof match?.id === 'string' && match.id !== rule)) {
            throw new StreamError('mixed_rules', 300_000);
          }
          const parsed = postSchema.safeParse(event);
          if (!parsed.success) continue;
          const { data, matching_rules } = parsed.data;
          if (!matching_rules.some(match => match.id === rule) || data.referenced_tweets?.some(ref => ref.type === 'retweeted') ||
              data.author_id !== tiboAuthorId) continue;
          const text = formatTiboResetPost({ id: data.id, text: data.note_tweet?.text ?? data.text, createdAt: data.created_at });
          if (!text) continue;
          // Keep the event until the chat message and push outbox transaction commits.
          let retryMs = 1000;
          for (;;) {
            signal.throwIfAborted();
            try { await options.deliver(data.id, text, signal); break; }
            catch {
              signal.throwIfAborted();
              options.log('delivery_retry');
              await wait(retryMs, signal);
              retryMs = Math.min(60_000, retryMs * 2);
            }
          }
          options.log('received_reset');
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
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  async function run(signal: AbortSignal) {
    let failures = 0;
    let lastState: State | undefined;
    while (!signal.aborted) {
      const started = Date.now();
      let error: StreamError;
      try {
        const token = await options.token(AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
          .catch(() => { throw new StreamError('credential_error', 300_000); });
        if (!token?.trim()) throw new StreamError('awaiting_credential', 300_000);
        await readStream({ ...options, log(state) { options.log(state); lastState = state; } }, token.trim(), signal);
        error = new StreamError('disconnected');
      } catch (cause) { error = cause instanceof StreamError ? cause : new StreamError('disconnected'); }
      if (signal.aborted) return;
      if (lastState !== error.state) options.log(error.state);
      lastState = error.state;
      if (Date.now() - started > 120_000) failures = 0;
      const base = error.state === 'rate_limited' ? 60_000 : 5000;
      const delay = Math.max(error.delayMs, Math.min(error.state === 'rate_limited' ? 900_000 : 320_000, base * 2 ** Math.min(failures, 8)));
      failures = error.state === 'awaiting_credential' ? 0 : failures + 1;
      await wait(delay, signal);
    }
  }
  return {
    start() { if (!running) { controller = new AbortController(); running = run(controller.signal); } },
    async stop() { controller?.abort(); await running; running = undefined; },
  };
}
