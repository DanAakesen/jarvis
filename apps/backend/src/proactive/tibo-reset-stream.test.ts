import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultTiboResetWatch, type XWatchlist } from '@jarvis/contracts';
import { personRule, watchAlertText } from './x-watch-rules.js';
import { createTiboResetStream, type XStreamCheckpoint } from './tibo-reset-stream.js';
import { createBrainComms } from '../pi/brain/comms.js';
import { memoryConversations } from '../pi/brain/brain.testkit.js';

const rule = { id: '42', value: 'from:thsottiaux (reset OR resets OR resetting OR limit OR limits OR quota OR quotas) -is:retweet', tag: 'jarvis-tibo-codex-resets' };
const post = {
  data: { id: '102', author_id: '1953337039510003712', text: 'Global reset tomorrow around 4pm PST.', created_at: '2026-12-01T06:13:50Z' },
  matching_rules: [{ id: '42' }],
};
const active: ReturnType<typeof createTiboResetStream>[] = [];
type Options = Parameters<typeof createTiboResetStream>[0];
function start(options: Omit<Options, 'getWatchlist' | 'receive'> & Partial<Pick<Options, 'getWatchlist'>> & {
  deliver: (notice: NonNullable<Parameters<Options['receive']>[3]>, signal: AbortSignal, liveText?: string, quotedText?: string) => Promise<void>;
  onCandidate?: (postId: string, watchIds: string[], at: Date) => Promise<void>;
}) {
  const stream = createTiboResetStream({ getWatchlist: async () => ({ watches: [defaultTiboResetWatch] }), ...options,
    receive: async (id, watchIds, at, notice, signal, liveText, quotedText) => {
      await options.onCandidate?.(id, watchIds, at);
      if (notice) await options.deliver(notice, signal, liveText, quotedText);
    },
  });
  active.push(stream);
  stream.start();
  return stream;
}
/** A fake X provider that keeps the app's rules and opens one controllable stream per connection. */
function fakeProvider() {
  let remote: { id: string; value: string; tag: string }[] = [];
  let next = 1;
  const calls: { method: string; url: URL; body?: string }[] = [];
  const feeds: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    calls.push({ method: init.method ?? 'GET', url, body: init.body as string });
    if (!url.pathname.endsWith('/rules')) return new Response(new ReadableStream({ start(controller) { feeds.push(controller); } }));
    if (!init.body) return Response.json({ data: remote });
    const body = JSON.parse(String(init.body));
    if (body.delete) {
      remote = remote.filter(rule => !body.delete.ids.includes(rule.id));
      return Response.json({ meta: { summary: { deleted: body.delete.ids.length } } });
    }
    const data = body.add.map((item: { value: string; tag: string }) => ({ ...item, id: String(next++) }));
    remote.push(...data);
    return Response.json({ data });
  });
  const emit = (id: string, text: string) => feeds.at(-1)!.enqueue(new TextEncoder().encode(JSON.stringify({
    ...post, data: { ...post.data, id, author_id: '44', text }, matching_rules: remote.map(rule => ({ id: rule.id })),
  }) + '\n'));
  return { fetcher: fetcher as unknown as typeof fetch, calls, feeds, emit, remote: () => remote };
}
afterEach(async () => {
  await Promise.all(active.splice(0).map(stream => stream.stop()));
  vi.useRealTimers();
});

describe('direct X reset watch', () => {
  it('rechecks the dedicated credential after five minutes, without any X traffic until supplied', async () => {
    vi.useFakeTimers();
    const token = vi.fn<() => Promise<string | undefined>>().mockResolvedValueOnce(undefined).mockResolvedValue('test');
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    const stream = start({ token, fetcher, deliver: vi.fn(), log: vi.fn() });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetcher).not.toHaveBeenCalled();
    expect(stream.status()).toMatchObject({ state: 'unavailable', reason: 'no_provider' });
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1].headers.authorization).toBe('Bearer test');
    expect(stream.status()).toMatchObject({ state: 'unavailable', reason: 'not_authorised' });
  });

  it('only adds the one managed rule and sends a split original post once through the chat and push ledger', async () => {
    const messages = memoryConversations();
    const push = vi.fn();
    const comms = createBrainComms({ conversations: messages.store, ownerObjectId: 'o', push, announce: vi.fn(), now: () => new Date() });
    const invalidAuthor = { ...post, data: { ...post.data, author_id: '11' } };
    const noRule = { ...post, matching_rules: [] };
    const repost = { ...post, data: { ...post.data, referenced_tweets: [{ type: 'retweeted' }] } };
    const unrelated = { ...post, data: { ...post.data, text: 'Good coffee.' } };
    const reply = { ...post, data: { ...post.data, referenced_tweets: [{ type: 'replied_to' }] } };
    const payload = '\r\n' + [invalidAuthor, noRule, repost, unrelated, reply, reply].map(x => JSON.stringify(x) + '\r\n').join('');
    const encoded = new TextEncoder().encode(payload);
    const feed = new ReadableStream({ start(controller) { controller.enqueue(encoded.slice(0, 80)); controller.enqueue(encoded.slice(80)); } });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [rule] }))
      .mockResolvedValueOnce(new Response(feed));
    const log = vi.fn();
    const stream = start({ token: async () => 'x', fetcher, log, deliver: async (notice, signal) => {
      await comms.send({ text: watchAlertText(notice) }, { runId: 'tibo-reset:' + notice.id, sent: [], wrote: [], looked: [] }, signal);
    } });
    await vi.waitFor(() => expect(log.mock.calls.filter(([state]) => state === 'received_reset')).toHaveLength(2));
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ add: [{ value: rule.value, tag: rule.tag }] }) });
    expect(fetcher.mock.calls[2]?.[0].pathname).toBe('/2/tweets/search/stream');
    expect(fetcher.mock.calls[2]?.[0].searchParams.toString()).toBe('tweet.fields=author_id%2Ccreated_at%2Creferenced_tweets%2Cnote_tweet&expansions=referenced_tweets.id');
    expect(stream.status()).toMatchObject({ state: 'ok', reason: null, observedAt: expect.any(String) });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(push).toHaveBeenCalledTimes(1);
    expect(messages.proactiveReceipts.size).toBe(1);
    expect(messages.addMessageInputs.at(-1)?.replyNotification).toBeDefined();
    expect(messages.messages.at(-1)?.text).toContain('https://x.com/thsottiaux/status/102');
  });

  it('declines a shared app even when the desired rule appears before a foreign rule on another page', async () => {
    const log = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [rule], meta: { next_token: 'p2' } }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: '99', value: 'cats', tag: 'other' }] }));
    start({ token: async () => 'x', fetcher, log, deliver: vi.fn() });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('mixed_rules'));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.every(([url, init]) => url.pathname.endsWith('/rules') && init.method === undefined)).toBe(true);
  });

  it('disconnects when another app rule starts delivering Posts after connection', async () => {
    const log = vi.fn();
    const deliver = vi.fn();
    const foreign = { ...post, matching_rules: [{ id: '99' }] };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [rule] }))
      .mockResolvedValueOnce(new Response(JSON.stringify(foreign) + '\n' + JSON.stringify(post) + '\n'));
    const stream = start({ token: async () => 'x', fetcher, log, deliver });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('mixed_rules'));
    expect(stream.status()).toMatchObject({ state: 'unavailable', reason: 'read_failed' });
    expect(deliver).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reuses a matching rule on a subsequent page and retries the same announcement if storage is unavailable', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const deliver = vi.fn().mockRejectedValueOnce(new Error('db waking')).mockResolvedValueOnce(undefined);
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [], meta: { next_token: 'page2' } }))
      .mockResolvedValueOnce(Response.json({ data: [{ ...rule, tag: 'existing exact rule' }] }))
      .mockResolvedValueOnce(new Response(JSON.stringify(post) + '\n'));
    start({ token: async () => 'test', fetcher, deliver, log });
    await vi.advanceTimersByTimeAsync(50);
    expect(log).toHaveBeenCalledWith('delivery_retry', { delayMs: 1000 });
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(deliver.mock.calls[1]?.[0]).toMatchObject({ id: post.data.id });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[2]?.[1].method).toBeUndefined();
  });

  it('hands over before shutdown, re-reads the released checkpoint and recovers once after explicit slot refusals', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const provider = fakeProvider();
    let holder = '';
    let yielding = false;
    let requests = 0;
    let renewalFailed = false;
    const lease = (id: string) => ({
      async claim(request: boolean) {
        // Simulate a lost first request and a transient renewal failure on the replacement.
        if (holder) { if (request && ++requests > 1) yielding = true; return false; }
        holder = id;
        yielding = false;
        return true;
      },
      async renew() {
        if (id === 'second' && !renewalFailed) { renewalFailed = true; throw new Error('transient'); }
        return !yielding;
      },
      async release() { holder = ''; },
    });
    let saved: XStreamCheckpoint | null = null;
    const checkpoint = {
      read: async () => saved,
      write: async (value: XStreamCheckpoint) => { saved = value; },
    };
    const log = vi.fn();
    const publishStatus = vi.fn(async () => {});
    const base = { token: async () => 'test', deliver: vi.fn(), checkpoint };
    const first = start({ ...base, lease: lease('first'), fetcher: provider.fetcher, log: vi.fn() });
    await vi.advanceTimersByTimeAsync(100);
    const searches: URL[] = [];
    let attempts = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = input as URL;
      if (url.pathname.endsWith('/recent')) {
        searches.push(url);
        return Response.json({ meta: { result_count: 0 } });
      }
      if (url.pathname.endsWith('/stream') && ++attempts <= 2) {
        return Response.json({ connection_issue: 'TooManyConnections' }, { status: 429,
          headers: { 'x-rate-limit-remaining': '48', 'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 899) } });
      }
      return provider.fetcher(input, init);
    };
    const second = start({ ...base, lease: lease('second'), fetcher, log, publishStatus });
    await vi.advanceTimersByTimeAsync(9_899);
    expect(first.holding()).toBe(true);
    expect(attempts).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.holding()).toBe(false);
    expect(() => provider.feeds[0]!.enqueue(new Uint8Array())).toThrow();
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(attempts).toBe(3);
    expect(second.status().state).toBe('ok');
    expect(publishStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'ok', reason: null }));
    expect(log).toHaveBeenCalledWith('connection_limit', expect.objectContaining({ refusal: 'connection', remaining: 48 }));
    expect(log).toHaveBeenCalledWith('retry', { delayMs: 5000 });
    expect(log).toHaveBeenCalledWith('retry', { delayMs: 10000 });
    expect(searches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(searches.map(url => url.searchParams.get('start_time'))).toEqual(['2026-12-12T12:00:10Z']);
    expect(log).toHaveBeenCalledWith('catchup_completed', { queries: 1, returned: 0, processed: 0, matched: 0 });
    expect(holder).toBe('second');
    expect(renewalFailed).toBe(true);
  });

  it('honours the later request reset across a restart and re-reads the credential on reconnect', async () => {
    vi.useFakeTimers();
    const token = vi.fn().mockResolvedValueOnce('old').mockResolvedValue('rotated');
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const log = vi.fn();
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429, headers: {
      'retry-after': '120', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(Date.now() / 1000 + 600),
    } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    let saved: XStreamCheckpoint | null = null;
    const options = { token, fetcher, deliver: vi.fn(), log, checkpoint: {
      read: async () => saved,
      write: async (value: XStreamCheckpoint) => { saved = value; },
    } };
    const first = start(options);
    await vi.advanceTimersByTimeAsync(120_000);
    await first.stop();
    start(options);
    await vi.advanceTimersByTimeAsync(479_999);
    expect(log).toHaveBeenCalledWith('rate_limited', expect.objectContaining({ refusal: 'request', endpoint: 'rules' }));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher.mock.calls[1]?.[1].headers.authorization).toBe('Bearer rotated');
  });

  it('caps extreme rate deadlines before persisting them and repairs legacy waits on load', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const log = vi.fn();
    let saved: XStreamCheckpoint = { lastConnectedAt: null, gapStartedAt: '2026-12-12T11:59:00Z', retryAt: '2099-01-01T00:00:00Z' };
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ retry_after: 999999 }, {
      status: 429, headers: { 'x-rate-limit-reset': '9999999999' },
    }));
    start({ token: async () => 'test', fetcher, deliver: vi.fn(), log, checkpoint: {
      read: async () => saved, write: async value => { saved = value; },
    } });
    await vi.advanceTimersByTimeAsync(899_999);
    expect(saved.retryAt).toBe('2026-12-12T12:15:00.000Z');
    expect(fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(saved.retryAt).toBe('2026-12-12T12:30:00.000Z');
    expect(log.mock.calls.filter(([state]) => state === 'retry_capped')).toHaveLength(2);
  });

  it('distinguishes exhausted credits from denied access and waits before retrying', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [rule] }))
      .mockResolvedValueOnce(new Response(null, { status: 402 }));
    start({ token: async () => 'test', fetcher, deliver: vi.fn(), log });
    await vi.advanceTimersByTimeAsync(899_999);
    expect(log).toHaveBeenCalledWith('credits_required', { endpoint: 'stream', httpStatus: 402 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reconnects after lost heartbeats and leaves conflicting tagged rules intact', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const cancel = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [rule] }))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
      .mockResolvedValueOnce(Response.json({ data: [{ ...rule, value: 'from:somebodyelse' }] }));
    start({ token: async () => 'test', fetcher, deliver: vi.fn(), log });
    await vi.advanceTimersByTimeAsync(36_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('heartbeat_timeout');
    expect(log).toHaveBeenCalledWith('rule_error');
    expect(fetcher.mock.calls.every(([, init]) => init.method === undefined)).toBe(true);
  });

  it('closes on an in-band disconnect even if the socket stays open, then backs off on an immediate network drop', async () => {
    vi.useFakeTimers();
    const provider = fakeProvider();
    const log = vi.fn();
    start({ token: async () => 'test', fetcher: provider.fetcher, deliver: vi.fn(), log });
    await vi.advanceTimersByTimeAsync(1);
    provider.feeds[0]!.enqueue(new TextEncoder().encode('{"errors":[{"disconnect_type":"UpstreamOperationalDisconnect"}]}\n'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(log).toHaveBeenCalledWith('disconnect_notice');
    expect(provider.feeds).toHaveLength(2);
    provider.feeds[1]!.error(new Error('offline'));
    await vi.advanceTimersByTimeAsync(9999);
    expect(log).toHaveBeenCalledWith('disconnected');
    expect(provider.feeds).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.feeds).toHaveLength(3);
  });

  it('uses disjoint expanded rules for originals, quotes and reset replies and never alerts on the quoted author', async () => {
    const provider = fakeProvider();
    const log = vi.fn();
    const deliver = vi.fn();
    const watch = { ...defaultTiboResetWatch, interest: 'Codex resets and new model announcements' };
    start({ getWatchlist: async () => ({ watches: [watch] }), token: async () => 'test', fetcher: provider.fetcher, deliver, log });
    await vi.waitFor(() => expect(provider.feeds).toHaveLength(1));
    const reply = provider.remote().find(item => item.value.endsWith(' is:reply'))!;
    const original = provider.remote().find(item => item.value === personRule('thsottiaux'))!;
    const send = (id: string, type: string, text: string) => provider.feeds[0]!.enqueue(new TextEncoder().encode(JSON.stringify({
      data: { ...post.data, id, text, referenced_tweets: [{ type, id: '98' }] },
      includes: { tweets: [{ id: '98', text: post.data.text }] },
      matching_rules: [{ id: type === 'replied_to' ? reply.id : original.id }],
    }) + '\n'));
    send('501', 'replied_to', 'Reset landing tomorrow by 4pm PST.');
    send('502', 'quoted', 'Today we ship a new model.');
    send('503', 'quoted', 'Global reset tomorrow at 3pm PT.');
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(3));
    expect(deliver.mock.calls.map(([notice]) => [notice.id, notice.reset])).toEqual([['501', true], ['502', false], ['503', true]]);
  });

  it('groups overlapping watches, counts candidates before relevance, and refreshes only after relevant changes', async () => {
    const person = { id: 'person', handle: 'example', interest: 'Azure outages but not maintenance', enabled: true, delivery: 'inbox' as const };
    const topic = { ...person, id: 'topic', handle: null, delivery: 'push' as const };
    let settings: XWatchlist = { watches: [person, topic] };
    const provider = fakeProvider();
    const log = vi.fn();
    const deliver = vi.fn();
    const onCandidate = vi.fn().mockResolvedValue(undefined);
    const watcher = start({ getWatchlist: async () => settings, token: async () => 'test', fetcher: provider.fetcher, deliver, onCandidate, log });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('connected', expect.objectContaining({ httpStatus: 200 })));
    expect(provider.remote().map(rule => rule.value)).toEqual([personRule('example'), expect.stringContaining('"azure"')]);
    provider.emit('103', 'Azure maintenance after an outage.');
    provider.emit('104', 'A regional Azure outage.');
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(onCandidate.mock.calls.map(([id, watches]) => [id, watches])).toEqual([
      ['103', ['person', 'topic']], ['104', ['person', 'topic']],
    ]);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ id: '104', watchIds: ['topic', 'person'], push: true });
    await watcher.refresh();
    expect(provider.calls).toHaveLength(3);
    settings = { watches: [] };
    await watcher.refresh();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('idle'));
    expect(provider.remote()).toEqual([]);
    expect(provider.calls.filter(call => !call.url.pathname.endsWith('/rules'))).toHaveLength(1);
  });

  it.each([{ enabled: false, cap: 100 }, { enabled: true, cap: 0 }])(
    'keeps the expanded reset stream closed for enabled=$enabled and cap=$cap', async ({ enabled, cap }) => {
      vi.useFakeTimers();
      const provider = fakeProvider();
      const deliver = vi.fn();
      const log = vi.fn();
      const watch = { ...defaultTiboResetWatch, interest: 'Codex resets and all new model releases', enabled };
      start({ getWatchlist: async () => ({ watches: [watch] }), token: async () => 'test', fetcher: provider.fetcher, deliver, log,
        dailyCap: { limit: async () => cap, receivedToday: async () => 0 } });
      await vi.advanceTimersByTimeAsync(500);
      expect(log).toHaveBeenCalledWith(enabled ? 'daily_cap' : 'idle');
      expect(provider.calls.every(call => call.url.pathname.endsWith('/rules'))).toBe(true);
      expect(provider.feeds).toHaveLength(0);
      expect(deliver).not.toHaveBeenCalled();
    });

  it('stops consuming at the daily cap, says so, and reconnects on the next UTC day', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-11T23:58:00Z'));
    const provider = fakeProvider();
    const log = vi.fn();
    const deliver = vi.fn();
    const receivedToday = vi.fn(async (day: string) => day === '2026-12-11' ? 1 : 0);
    const watch = { id: 'person', handle: 'example', interest: 'Model launches', enabled: true, delivery: 'inbox' as const };
    const stream = start({ getWatchlist: async () => ({ watches: [watch] }), token: async () => 'test', fetcher: provider.fetcher,
      dailyCap: { limit: async () => 2, receivedToday }, deliver, log });
    await vi.advanceTimersByTimeAsync(10);
    expect(log).toHaveBeenCalledWith('connected', expect.objectContaining({ httpStatus: 200 }));
    provider.emit('201', 'First post.');
    provider.emit('202', 'Second post.');
    await vi.advanceTimersByTimeAsync(10);
    expect(deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['201']);
    expect(log).toHaveBeenCalledWith('daily_cap');
    expect(stream.status()).toMatchObject({ state: 'unavailable', reason: 'daily_cap_reached' });
    expect(stream.dailyPosts()).toEqual({ utcDay: '2026-12-11', received: 2, cap: 2 });
    await vi.advanceTimersByTimeAsync(110_000);
    expect(provider.feeds).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(provider.feeds).toHaveLength(2);
    expect(receivedToday).toHaveBeenLastCalledWith('2026-12-12', expect.anything());
    expect(stream.status()).toMatchObject({ state: 'ok' });
    expect(stream.dailyPosts()).toEqual({ utcDay: '2026-12-12', received: 0, cap: 2 });
  });

  it('closes the open stream cleanly on stop and persists the gap start for the next revision', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T09:00:00Z'));
    let streamSignal: AbortSignal | undefined;
    const cancel = vi.fn();
    const saved: { lastConnectedAt: string | null; gapStartedAt: string | null }[] = [];
    const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname.endsWith('/rules')) return Response.json({ data: [rule] });
      streamSignal = init?.signal as AbortSignal | undefined;
      return new Response(new ReadableStream({ cancel }));
    });
    const log = vi.fn();
    const stream = start({
      token: async () => 'test',
      fetcher: fetcher as unknown as typeof fetch,
      deliver: vi.fn(),
      log,
      checkpoint: { read: async () => null, write: async (state) => { saved.push(state); } },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(log).toHaveBeenCalledWith('connected', expect.objectContaining({ httpStatus: 200 }));
    expect(streamSignal?.aborted).toBe(false);
    vi.setSystemTime(new Date('2026-12-12T09:05:00Z'));
    await stream.stop();
    await stream.stop();
    expect(streamSignal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(saved.at(-1)).toEqual({
      lastConnectedAt: '2026-12-12T09:05:00.000Z',
      gapStartedAt: '2026-12-12T09:05:00.000Z',
    });
  });

  it('says why a checkpoint write failed, with the SQL error class but never its message (#2527)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T09:00:00Z'));
    const fetcher = vi.fn(async (url: URL) => url.pathname.endsWith('/rules')
      ? Response.json({ data: [rule] }) : new Response(new ReadableStream()));
    const failures = [
      Object.assign(new Error('private: Transaction was deadlocked'), { name: 'RequestError', number: 1205, class: 13, state: 51, lineNumber: 1 }),
      new Error('x_stream_lease_lost'),
    ];
    const log = vi.fn();
    const stream = start({
      token: async () => 'test', fetcher: fetcher as unknown as typeof fetch, deliver: vi.fn(), log,
      checkpoint: { read: async () => null, write: async () => { throw failures.shift() ?? new Error('private'); } },
    });
    await vi.advanceTimersByTimeAsync(10);
    await stream.stop();
    const checkpointErrors = log.mock.calls.filter(([state]) => state === 'checkpoint_error').map(([, fields]) => fields);
    expect(checkpointErrors).toEqual([
      { cause: 'database', sqlNumber: 1205, sqlClass: 13, sqlState: 51, sqlLine: 1 },
      { cause: 'lease_lost' },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });

  it('tries a failed checkpoint write again on the first heartbeat after 30 seconds, not a full interval later (#2527)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T09:00:00Z'));
    const provider = fakeProvider();
    let writes = 0;
    const stream = start({
      token: async () => 'test', fetcher: provider.fetcher, deliver: vi.fn(), log: vi.fn(),
      checkpoint: { read: async () => null, write: async () => { if (++writes === 1) throw new Error('unavailable'); } },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(writes).toBe(1);
    const keepAlive = async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      provider.feeds.at(-1)!.enqueue(new TextEncoder().encode('\r\n'));
      await vi.advanceTimersByTimeAsync(10);
    };
    await keepAlive();
    expect(writes).toBe(1);
    await keepAlive();
    expect(writes).toBe(2);
    // Once it succeeds, the ordinary 2-minute interval applies again.
    await keepAlive();
    expect(writes).toBe(2);
    await stream.stop();
  });

  it('catches up missed posts after a gap with bounded recent-search, de-duplicates prior reads, respects caps and passes quoted text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const watch = { id: 'acct-1', handle: 'sampleacct', interest: 'Service status updates', enabled: true, delivery: 'push' as const };
    const provider = fakeProvider();
    const searchCalls: URL[] = [];
    const saved: { lastConnectedAt: string | null; gapStartedAt: string | null }[] = [];
    const expanded: string[][] = [];
    const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname === '/2/tweets/search/recent') {
        searchCalls.push(url);
        return Response.json({
          data: [
            { id: '303', author_id: '55', text: 'Repost should be ignored', created_at: '2026-12-12T11:50:00Z', referenced_tweets: [{ type: 'retweeted', id: '999' }] },
            { id: '302', author_id: '55', text: 'Quoting the outage notice.', created_at: '2026-12-12T11:40:00Z', referenced_tweets: [{ type: 'quoted', id: '900302' }] },
            { id: '301', author_id: '55', text: 'Already read before deploy.', created_at: '2026-12-12T11:30:00Z' },
            { id: '300', author_id: '55', text: 'Reply should be ignored', created_at: '2026-12-12T11:20:00Z', referenced_tweets: [{ type: 'replied_to', id: '888' }] },
          ],
          includes: { tweets: [{ id: '900302', text: 'Short', note_tweet: { text: 'Quoted regional status bulletin.' } }] },
        });
      }
      return provider.fetcher(url, init);
    });
    const deliver = vi.fn();
    const log = vi.fn();
    const stream = start({
      getWatchlist: async () => ({ watches: [watch] }),
      token: async () => 'test',
      fetcher: fetcher as unknown as typeof fetch,
      deliver,
      log,
      dailyCap: { limit: async () => 10, receivedToday: async () => 1 },
      alreadyRead: async () => new Set(['301']),
      recordExpandedReads: async (ids) => { expanded.push(ids); },
      // 10-hour gap should clamp start_time to the 4-hour maximum window (08:00:00Z).
      checkpoint: {
        read: async () => ({ lastConnectedAt: '2026-12-12T02:00:00.000Z', gapStartedAt: '2026-12-12T02:00:00.000Z' }),
        write: async (state) => { saved.push(state); },
      },
    });
    await vi.advanceTimersByTimeAsync(11_020);
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]?.searchParams.get('end_time')).toBe('2026-12-12T12:00:00Z');
    expect(searchCalls[0]?.searchParams.get('start_time')).toBe('2026-12-12T08:00:00Z');
    expect(searchCalls[0]?.searchParams.get('max_results')).toBe('10');
    expect(searchCalls[0]?.searchParams.get('expansions')).toBe('referenced_tweets.id');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ id: '302', watchIds: ['acct-1'] });
    expect(deliver.mock.calls[0]?.[2]).toBe('Quoting the outage notice.');
    expect(deliver.mock.calls[0]?.[3]).toBe('Quoted regional status bulletin.');
    expect(expanded).toEqual([['900302']]);
    expect(stream.dailyPosts()).toEqual({ utcDay: '2026-12-12', received: 5, cap: 10 });
    expect(log.mock.calls.filter(([state]) => state === 'catchup_truncated')).toHaveLength(1);
    expect(log).toHaveBeenCalledWith('catchup_completed', { queries: 1, returned: 4, processed: 3, matched: 1 });
    expect(saved.at(-1)?.gapStartedAt).toBeNull();
  });

  it.each([false, true])('combines overlapping reconnect matches exactly once like live, topic first=%s', async topicFirst => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const person = { id: 'account', handle: 'sampleacct', enabled: true, interest: 'Service updates', priority: 'critical', delivery: 'push' } as const;
    const topic = { ...person, id: 'topic', handle: null, interest: 'Foundry news', priority: 'normal', delivery: 'inbox' } as const;
    const watches = topicFirst ? [topic, person] : [person, topic];
    const provider = fakeProvider();
    const deliver = vi.fn();
    const extra = vi.fn(async () => {});
    const gap = '2026-12-12T11:50:00Z';
    const row = { ...post.data, id: '501', author_id: '44', text: 'Foundry news', created_at: gap };
    let queries = 0;
    const stream = start({
      getWatchlist: async () => ({ watches }), token: async () => 'test', log: vi.fn(), deliver,
      checkpoint: { read: async () => ({ lastConnectedAt: gap, gapStartedAt: gap }), write: async () => {} },
      dailyCap: { limit: async () => 4, receivedToday: async () => 1 },
      recordExpandedReads: extra,
      fetcher: async (url, init) => (url as URL).pathname.endsWith('/recent')
        ? Response.json({ data: ++queries === 1 ? [row] : [{ ...row, id: '503' }, { ...row, id: '502' }, row] })
        : provider.fetcher(url, init),
    });
    await vi.advanceTimersByTimeAsync(1);
    provider.emit('500', row.text);
    await vi.advanceTimersByTimeAsync(11_020);
    expect(queries).toBe(2);
    expect(deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['500', '501', '502']);
    const [live, recovered] = deliver.mock.calls.map(([notice]) => notice);
    expect(live).toMatchObject({ priority: 'critical', push: true, watchIds: expect.arrayContaining(['account', 'topic']) });
    expect(recovered).toEqual({ ...live, id: '501', createdAt: gap });
    expect(extra).toHaveBeenCalledExactlyOnceWith(['503'], expect.any(Date), expect.any(AbortSignal));
    expect(stream.dailyPosts()?.received).toBe(5);
  });

  describe('concurrent catch-up at the daily cap', () => {
    function race(onCandidate?: (id: string) => Promise<void>, lease?: Options['lease'], canBill = () => true) {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-12T23:58:00Z'));
      const gap = '2026-12-12T23:50:00Z';
      let saved: XStreamCheckpoint = { lastConnectedAt: gap, gapStartedAt: gap };
      const watches = [
        { id: 'account', handle: 'sampleacct', enabled: true, interest: 'Service updates', priority: 'critical', delivery: 'push' },
        { id: 'topic', handle: null, enabled: true, interest: 'Foundry news', priority: 'normal', delivery: 'inbox' },
      ] as const;
      const provider = fakeProvider();
      const deliver = vi.fn();
      const log = vi.fn();
      const billingOnly: string[] = [];
      let releasePage!: () => void;
      const searches: AbortSignal[] = [];
      let streamSignal: AbortSignal | undefined;
      let paused = false;
      const stream = start({
        ...(lease ? { lease } : {}), ...(onCandidate ? { onCandidate } : {}),
        getWatchlist: async () => ({ watches: paused ? [] : [...watches] }),
        token: async () => 'test', log, deliver,
        checkpoint: { read: async () => saved, write: async state => { saved = state; } },
        dailyCap: { limit: async () => 10, receivedToday: async day => day === '2026-12-12' ? 8 : 0 },
        recordExpandedReads: async ids => {
          if (!canBill()) throw new Error('storage offline');
          billingOnly.push(...ids);
        },
        fetcher: async (url, init) => {
          const path = (url as URL).pathname;
          if (path.endsWith('/stream')) streamSignal = init!.signal!;
          if (!path.endsWith('/recent')) return provider.fetcher(url, init);
          const signal = init!.signal!;
          searches.push(signal);
          if (searches.length > 3) return Response.json({ meta: { result_count: 0 } });
          if (searches.length !== 2) return Response.json({ data: [
            { ...post.data, id: '501', author_id: '44', text: 'Foundry news', created_at: gap },
          ] });
          return new Promise<Response>((resolve, reject) => {
            releasePage = () => resolve(Response.json({ data: [
              { ...post.data, id: '502', author_id: '44', text: 'Foundry news', created_at: gap },
            ] }));
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      });
      return { stream, gap, deliver, billingOnly, log, searches, secondPage: () => releasePage(), saved: () => saved,
        live: (id: string) => provider.emit(id, 'Foundry news'), disconnected: () => streamSignal?.aborted,
        pause: async () => { paused = true; await stream.refresh(); } };
    }

    it.each([false, true])('settles every admitted ID once when live cancels the second query, replay=%s', async replay => {
      const t = race();
      await vi.advanceTimersByTimeAsync(11_020);
      expect(t.searches).toHaveLength(2);
      expect(t.stream.dailyPosts()?.received).toBe(9);
      if (replay) { t.live('501'); t.live('501'); }
      t.live('502');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.searches[1]?.aborted).toBe(true);
      expect(t.searches).toHaveLength(2);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id).sort()).toEqual(['501', '502']);
      expect(t.deliver.mock.calls.find(([notice]) => notice.id === '501')?.[0]).toMatchObject({ priority: 'critical', push: true });
      expect(t.billingOnly).toEqual([]);
      expect(t.stream.dailyPosts()?.received).toBe(10);
      expect(t.stream.status().reason).toBe('daily_cap_reached');
      expect(t.saved().gapStartedAt).toBeNull();
    });

    it.each([false, true])('keeps an overlapping failed live write recoverable at the cap, live first=%s', async liveFirst => {
      // The live replay owns 501. Its fourth storage attempt fails 80 ms before
      // catch-up's fourth attempt succeeds for 502. Billing shares the outage.
      let recoveredAt = Infinity;
      const available = () => Date.now() >= recoveredAt;
      const store = vi.fn(async () => { if (!available()) throw new Error('storage offline'); });
      const t = race(store, undefined, available);
      await vi.advanceTimersByTimeAsync(liveFirst ? 10_980 : 11_020);
      t.live('501');
      recoveredAt = Date.now() + 7_040;
      await vi.advanceTimersByTimeAsync(80);
      expect(t.searches).toHaveLength(2);
      t.secondPage();
      await vi.advanceTimersByTimeAsync(1);
      expect(t.disconnected()).toBe(true);
      expect(t.stream.dailyPosts()?.received).toBe(10);
      await vi.advanceTimersByTimeAsync(7_050);
      expect(store.mock.calls).toHaveLength(8);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502']);
      expect(t.billingOnly).toEqual(['501']);
      expect(t.saved().gapStartedAt).toBe(t.gap);
      expect(t.log).toHaveBeenCalledWith('catchup_aborted', expect.objectContaining({ matched: 1 }));
      expect(t.stream.status().reason).toBe('daily_cap_reached');
      await vi.advanceTimersByTimeAsync(101_000);
      expect(t.searches).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(22_000);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502', '501']);
      expect(t.saved().gapStartedAt).toBeNull();
      expect(t.stream.dailyPosts()?.received).toBe(1);
    });

    it.each([false, true])('waits for the overlapping live write when recovery finishes first, fails=%s', async fails => {
      const t = race(async id => {
        if (id === '501' && (fails || Date.now() < Date.parse('2026-12-12T23:58:12Z'))) throw new Error('storage offline');
      });
      await vi.advanceTimersByTimeAsync(11_020);
      t.live('501');
      await vi.advanceTimersByTimeAsync(80);
      t.secondPage();
      await vi.advanceTimersByTimeAsync(100);
      expect(t.disconnected()).toBe(true);
      expect(t.saved().gapStartedAt).toBe(t.gap);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502']);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(t.saved().gapStartedAt).toBe(fails ? t.gap : null);
      expect(t.billingOnly).toEqual(fails ? ['501'] : []);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(fails ? ['502'] : ['502', '501']);
      expect(t.stream.dailyPosts()?.received).toBe(10);
      expect(t.searches).toHaveLength(2);
    });

    it('cancels the live replay retry on pause even when the provider is already capped', async () => {
      const t = race(async id => {
        if (id === '501' && Date.now() < Date.parse('2026-12-12T23:58:12Z')) throw new Error('offline');
      });
      await vi.advanceTimersByTimeAsync(11_020);
      t.live('501');
      await vi.advanceTimersByTimeAsync(80);
      t.secondPage();
      await vi.advanceTimersByTimeAsync(100);
      expect(t.disconnected()).toBe(true);
      await t.pause();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502']);
      expect(t.billingOnly).toEqual(['501']);
      expect(t.searches).toHaveLength(2);
    });

    it('stops live reads while the cap-reaching recovery delivery is still in progress', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const t = race(async id => { if (id === '501') await gate; });
      await vi.advanceTimersByTimeAsync(1);
      t.live('502');
      await vi.advanceTimersByTimeAsync(11_020);
      const disconnected = t.disconnected();
      release();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(disconnected).toBe(true);
      expect(t.searches).toHaveLength(1);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502', '501']);
      expect(t.billingOnly).toEqual([]);
      expect(t.stream.dailyPosts()?.received).toBe(10);
      expect(t.stream.status().reason).toBe('daily_cap_reached');
    });

    it('keeps the gap for a billed candidate whose bounded storage retries fail at the cap', async () => {
      let offline = true;
      const store = vi.fn(async (id: string) => { if (offline && id === '501') throw new Error('unavailable'); });
      const t = race(store);
      await vi.advanceTimersByTimeAsync(11_020);
      t.live('502');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(store.mock.calls.filter(([id]) => id === '501')).toHaveLength(4);
      expect(t.billingOnly).toEqual(['501']);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502']);
      expect(t.saved().gapStartedAt).toBe(t.gap);
      expect(t.stream.status().reason).toBe('daily_cap_reached');
      expect(t.stream.dailyPosts()?.received).toBe(10);
      expect(t.searches).toHaveLength(2);
      expect(t.log).toHaveBeenCalledWith('catchup_aborted', expect.objectContaining({ matched: 0 }));
      offline = false;
      await vi.advanceTimersByTimeAsync(78_000);
      expect(t.searches).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(22_000);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502', '501']);
      expect(t.saved().gapStartedAt).toBeNull();
      expect(t.stream.dailyPosts()).toEqual({ utcDay: '2026-12-13', received: 1, cap: 10 });
    });

    it('honors a pause during storage retry even after the cap has closed the provider', async () => {
      const store = vi.fn(async (id: string) => { if (id === '501') throw new Error('unavailable'); });
      const t = race(store);
      await vi.advanceTimersByTimeAsync(11_020);
      t.live('502');
      await vi.advanceTimersByTimeAsync(50);
      expect(t.disconnected()).toBe(true);
      await t.pause();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(store.mock.calls.filter(([id]) => id === '501')).toHaveLength(1);
      expect(t.billingOnly).toEqual(['501']);
      expect(t.deliver.mock.calls.map(([notice]) => notice.id)).toEqual(['502']);
      expect(t.searches).toHaveLength(2);
    });

    it.each(['stop', 'pause', 'lease'])('does not deliver the pending match across %s cancellation', async mode => {
      const t = race(undefined, mode === 'lease' ? {
        claim: async () => true, renew: async () => Date.now() < Date.parse('2026-12-12T23:58:15Z'), release: async () => {},
      } : undefined);
      await vi.advanceTimersByTimeAsync(11_020);
      if (mode === 'stop') await t.stream.stop();
      if (mode === 'pause') await t.pause();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.searches[1]?.aborted).toBe(true);
      expect(t.deliver).not.toHaveBeenCalled();
      expect(t.billingOnly).toEqual(['501']);
      if (mode !== 'pause') expect(t.saved().gapStartedAt).toBe(t.gap);
    });
  });

  it('uses the last available search on the stronger rule and never invents an unqueried match', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const gap = '2026-12-12T11:50:00Z';
    const provider = fakeProvider();
    const deliver = vi.fn();
    const queries: string[] = [];
    const watches = [
      { id: 'topic', handle: null, interest: 'Foundry news', priority: 'normal', delivery: 'inbox', enabled: true },
      { id: 'person', handle: 'sample', interest: 'Model news', priority: 'critical', delivery: 'push', enabled: true },
    ] as const;
    start({
      getWatchlist: async () => ({ watches: [...watches] }), token: async () => 'test', log: vi.fn(), deliver,
      checkpoint: { read: async () => ({ lastConnectedAt: gap, gapStartedAt: gap }), write: async () => {} },
      dailyCap: { limit: async () => 10, receivedToday: async () => 9 },
      fetcher: async (url, init) => {
        if (!(url as URL).pathname.endsWith('/recent')) return provider.fetcher(url, init);
        queries.push((url as URL).searchParams.get('query')!);
        return Response.json({ data: [{ ...post.data, text: 'Foundry news' }] });
      },
    });
    await vi.advanceTimersByTimeAsync(11_020);
    expect(queries).toEqual([personRule('sample')]);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ priority: 'critical', push: true, watchIds: ['person'] });
  });

  it('retains the first verified match when the second reconnect search fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const gap = '2026-12-12T11:50:00Z';
    const provider = fakeProvider();
    const deliver = vi.fn();
    const log = vi.fn();
    let searches = 0;
    const watches = ['first', 'second'].map(id => ({ id, handle: id, interest: 'Model news', enabled: true, delivery: 'push' as const }));
    const stream = start({
      getWatchlist: async () => ({ watches }), token: async () => 'test', log, deliver,
      checkpoint: { read: async () => ({ lastConnectedAt: gap, gapStartedAt: gap }), write: async () => {} },
      dailyCap: { limit: async () => 5, receivedToday: async () => 0 },
      fetcher: async (url, init) => (url as URL).pathname.endsWith('/recent')
        ? (++searches === 1 ? Response.json({ data: [post.data] }) : new Response(null, { status: 500 }))
        : provider.fetcher(url, init),
    });
    await vi.advanceTimersByTimeAsync(11_020);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0]?.[0].watchIds).toEqual(['first']);
    expect(stream.dailyPosts()?.received).toBe(1);
    expect(log).toHaveBeenCalledWith('catchup_failed', expect.objectContaining({ queries: 2, matched: 1 }));
  });

  it('stops catch-up at daily and per-pass caps while still recording and counting every billed post returned on the page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const watches = [
      { id: 'acct-a', handle: 'samplea', interest: 'Status updates', enabled: true, delivery: 'push' as const },
      { id: 'acct-b', handle: 'sampleb', interest: 'Status updates', enabled: true, delivery: 'push' as const },
    ];
    const provider = fakeProvider();
    const searchCalls: URL[] = [];
    const expanded: string[][] = [];
    const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname === '/2/tweets/search/recent') {
        searchCalls.push(url);
        return Response.json({
          data: [
            { id: '502', author_id: '55', text: 'Second missed post', created_at: '2026-12-12T11:50:00Z' },
            { id: '501', author_id: '55', text: 'First missed post', created_at: '2026-12-12T11:40:00Z' },
          ],
          meta: { result_count: 2, next_token: 'page-2' },
        });
      }
      return provider.fetcher(url, init);
    });
    const deliver = vi.fn();
    const log = vi.fn();
    const stream = start({
      getWatchlist: async () => ({ watches }),
      token: async () => 'test',
      fetcher: fetcher as unknown as typeof fetch,
      deliver,
      log,
      dailyCap: { limit: async () => 2, receivedToday: async () => 1 },
      recordExpandedReads: async (ids) => { expanded.push(ids); },
      checkpoint: {
        read: async () => ({ lastConnectedAt: '2026-12-12T11:00:00.000Z', gapStartedAt: '2026-12-12T11:00:00.000Z' }),
        write: async () => {},
      },
    });
    await vi.advanceTimersByTimeAsync(11_020);
    expect(searchCalls).toHaveLength(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ id: '501' });
    // Post 502 was returned on the search page and billed by X even though delivery stopped at the daily cap.
    expect(expanded).toEqual([['502']]);
    expect(stream.dailyPosts()).toEqual({ utcDay: '2026-12-12', received: 3, cap: 2 });
    expect(log.mock.calls.filter(([state]) => state === 'catchup_truncated')).toHaveLength(1);
    expect(log).toHaveBeenCalledWith('daily_cap');
    expect(stream.status()).toMatchObject({ state: 'unavailable', reason: 'daily_cap_reached' });

    // Also verify the 20-post per-pass cap records and counts undelivered posts returned on the cutoff page.
    await stream.stop();
    const provider2 = fakeProvider();
    const expanded2: string[][] = [];
    const deliver2 = vi.fn();
    const log2 = vi.fn();
    const fetcher2 = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname === '/2/tweets/search/recent') {
        return Response.json({
          data: Array.from({ length: 23 }, (_, i) => ({
            id: String(700 + 23 - i),
            author_id: '55',
            text: `Missed post ${23 - i}`,
            created_at: '2026-12-12T11:45:00Z',
          })),
        });
      }
      return provider2.fetcher(url, init);
    });
    const stream2 = start({
      getWatchlist: async () => ({ watches: [watches[0]!] }),
      token: async () => 'test',
      fetcher: fetcher2 as unknown as typeof fetch,
      deliver: deliver2,
      log: log2,
      dailyCap: { limit: async () => 100, receivedToday: async () => 0 },
      recordExpandedReads: async (ids) => { expanded2.push(ids); },
      checkpoint: {
        read: async () => ({ lastConnectedAt: '2026-12-12T11:00:00.000Z', gapStartedAt: '2026-12-12T11:00:00.000Z' }),
        write: async () => {},
      },
    });
    await vi.advanceTimersByTimeAsync(11_020);
    expect(deliver2).toHaveBeenCalledTimes(20);
    expect(expanded2).toEqual([['723', '722', '721']]);
    expect(stream2.dailyPosts()).toEqual({ utcDay: '2026-12-12', received: 23, cap: 100 });
    expect(log2.mock.calls.filter(([state]) => state === 'catchup_truncated')).toHaveLength(1);
    expect(log2).toHaveBeenCalledWith('catchup_completed', expect.objectContaining({ processed: 20 }));
  });

  it('does not run catch-up when there was no gap and surfaces catch-up failure in X source status without retry-storming', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T10:00:00Z'));
    const watch = { id: 'acct-2', handle: 'sampleacct', interest: 'Service status updates', enabled: true, delivery: 'inbox' as const };
    const provider = fakeProvider();
    const searchCalls: URL[] = [];
    let streamAttempts = 0;
    let savedCheckpoint: { lastConnectedAt: string | null; gapStartedAt: string | null } | null = null;
    let liveController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname.endsWith('/rules')) return provider.fetcher(url, init);
      if (url.pathname === '/2/tweets/search/recent') {
        searchCalls.push(url);
        return new Response(null, { status: 500 });
      }
      streamAttempts += 1;
      if (streamAttempts === 1) return new Response(new ReadableStream({ start(c) { c.close(); } }));
      if (streamAttempts === 2) return new Response(null, { status: 429, headers: { 'retry-after': '120' } });
      return new Response(new ReadableStream({ start(c) { liveController = c; } }));
    });
    const log = vi.fn();
    const stream = start({
      getWatchlist: async () => ({ watches: [watch] }),
      token: async () => 'test',
      fetcher: fetcher as unknown as typeof fetch,
      deliver: vi.fn(),
      log,
      checkpoint: {
        read: async () => savedCheckpoint,
        write: async (state) => { savedCheckpoint = state; },
      },
    });
    // Initial start with no stored checkpoint: zero catch-up calls.
    await vi.advanceTimersByTimeAsync(20);
    expect(searchCalls).toHaveLength(0);
    // Stream closed immediately and hit 429 with 120s backoff; advance past backoff so it reconnects after a gap.
    await vi.advanceTimersByTimeAsync(140_000);
    expect(searchCalls).toHaveLength(1);
    expect(log).toHaveBeenCalledWith('catchup_failed', expect.objectContaining({ httpStatus: 500, endpoint: 'recent' }));
    expect(stream.status()).toMatchObject({ state: 'stale', reason: 'read_failed' });
    expect(savedCheckpoint?.gapStartedAt).toBeNull();
    // Stay connected with regular X keepalive heartbeats and verify zero retry-storming on recent search.
    const heartbeat = new TextEncoder().encode('\r\n');
    for (let i = 0; i < 10; i += 1) {
      liveController?.enqueue(heartbeat);
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(searchCalls).toHaveLength(1);
  });

  it('keeps an unstored catch-up post eligible after bounded delivery retries and recovers it once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const gap = '2026-12-12T11:50:00Z';
    let saved: XStreamCheckpoint = { lastConnectedAt: gap, gapStartedAt: gap };
    const provider = fakeProvider();
    const log = vi.fn();
    const stored = new Set<string>();
    const billed = new Set<string>();
    let attempts = 0;
    const deliver = vi.fn();
    const stream = start({
      token: async () => 'test', log, deliver,
      checkpoint: { read: async () => saved, write: async value => { saved = value; } },
      fetcher: async (url, init) => (url as URL).pathname.endsWith('/recent')
        ? Response.json({ data: [{ ...post.data, created_at: '2026-12-12T11:55:00Z' }] })
        : provider.fetcher(url, init),
      dailyCap: { limit: async () => 10, receivedToday: async () => billed.size },
      recordExpandedReads: async ids => { for (const id of ids) billed.add(id); },
      alreadyRead: async () => stored,
      onCandidate: async id => {
        if (++attempts <= 4) throw new Error('storage offline');
        stored.add(id);
      },
    });
    await vi.advanceTimersByTimeAsync(18_001);
    expect(log).toHaveBeenCalledWith('catchup_aborted', expect.objectContaining({ matched: 0 }));
    expect(saved.gapStartedAt).toBe(gap);
    expect(stored.size).toBe(0);
    expect(billed.has(post.data.id)).toBe(true);
    expect(stream.dailyPosts()?.received).toBe(1);
    provider.feeds[0]!.close();
    await vi.advanceTimersByTimeAsync(16_001);
    expect(stored.has(post.data.id)).toBe(true);
    expect(deliver).toHaveBeenCalledOnce();
    expect(saved.gapStartedAt).toBeNull();
  });

  it('keeps the gap checkpoint and retries catch-up on reconnect when the stream drops mid-catch-up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const watch = { id: 'acct-4', handle: 'sampleacct', interest: 'Service status updates', enabled: true, delivery: 'push' as const };
    const provider = fakeProvider();
    const searchCalls: URL[] = [];
    let streamAttempts = 0;
    let savedCheckpoint: { lastConnectedAt: string | null; gapStartedAt: string | null } = {
      lastConnectedAt: '2026-12-12T11:30:00.000Z',
      gapStartedAt: '2026-12-12T11:30:00.000Z',
    };
    const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname.endsWith('/rules')) return provider.fetcher(url, init);
      if (url.pathname === '/2/tweets/search/recent') {
        searchCalls.push(url);
        if (searchCalls.length === 1) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        return Response.json({
          data: [{ id: '601', author_id: '55', text: 'Recovered after abort.', created_at: '2026-12-12T11:45:00Z' }],
        });
      }
      streamAttempts += 1;
      if (streamAttempts === 1) return new Response(new ReadableStream({ start(c) { setTimeout(() => c.close(), 12_000); } }));
      return new Response(new ReadableStream({ start() {} }));
    });
    const deliver = vi.fn();
    const log = vi.fn();
    start({
      getWatchlist: async () => ({ watches: [watch] }),
      token: async () => 'test',
      fetcher: fetcher as unknown as typeof fetch,
      deliver,
      log,
      checkpoint: {
        read: async () => savedCheckpoint,
        write: async (state) => { savedCheckpoint = state; },
      },
    });
    await vi.advanceTimersByTimeAsync(12_020);
    expect(searchCalls).toHaveLength(1);
    expect(log).toHaveBeenCalledWith('catchup_aborted', expect.objectContaining({ queries: 1 }));
    expect(savedCheckpoint.gapStartedAt).toBe('2026-12-12T11:30:00.000Z');
    // Reconnect after the 5s disconnect backoff retries the same window and clears the gap once complete.
    await vi.advanceTimersByTimeAsync(16_100);
    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[1]?.searchParams.get('start_time')).toBe('2026-12-12T11:30:00Z');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ id: '601' });
    expect(log).toHaveBeenCalledWith('catchup_completed', expect.objectContaining({ matched: 1 }));
    expect(savedCheckpoint.gapStartedAt).toBeNull();
  });

  it('counts every expanded includes.tweets ID against daily reads while passing only quoted post text to PI', async () => {
    const watches = [
      { id: 'acct-3', handle: 'sampleacct', interest: 'Release notes', enabled: true, delivery: 'push' as const },
      { id: 'topic-1', interest: 'release notes outage', enabled: true, delivery: 'inbox' as const },
    ];
    const provider = fakeProvider();
    const expanded: string[][] = [];
    const deliver = vi.fn();
    const log = vi.fn();
    const stream = start({
      getWatchlist: async () => ({ watches }),
      token: async () => 'test',
      fetcher: provider.fetcher,
      deliver,
      log,
      dailyCap: { limit: async () => 10, receivedToday: async () => 0 },
      recordExpandedReads: async (ids) => { expanded.push(ids); },
    });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('connected', expect.objectContaining({ httpStatus: 200 })));
    const rules = provider.remote();
    const personRule = rules.find(rule => rule.value.startsWith('from:'))!;
    const topicRule = rules.find(rule => !rule.value.startsWith('from:'))!;
    const quoteAndReplyLine = JSON.stringify({
      data: {
        id: '401',
        author_id: '77',
        text: 'Worth reading this changelog.',
        created_at: '2026-12-12T10:05:00Z',
        referenced_tweets: [{ type: 'quoted', id: '900401' }],
      },
      includes: {
        tweets: [
          { id: '900401', text: 'Truncated', note_tweet: { text: 'Full expanded release notes body.' } },
        ],
      },
      matching_rules: [{ id: personRule.id }],
    }) + '\n';
    const replyOnlyTopicLine = JSON.stringify({
      data: {
        id: '402',
        author_id: '88',
        text: 'Confirmed release notes outage in eu-north.',
        created_at: '2026-12-12T10:06:00Z',
        referenced_tweets: [{ type: 'replied_to', id: '888402' }],
      },
      includes: {
        tweets: [{ id: '888402', text: 'Parent thread that should not be passed as quoted text.' }],
      },
      matching_rules: [{ id: topicRule.id }],
    }) + '\n';
    provider.feeds.at(-1)!.enqueue(new TextEncoder().encode(quoteAndReplyLine + replyOnlyTopicLine));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ id: '401', watchIds: ['acct-3'] });
    expect(deliver.mock.calls[0]?.[2]).toBe('Worth reading this changelog.');
    expect(deliver.mock.calls[0]?.[3]).toBe('Full expanded release notes body.');
    expect(deliver.mock.calls[1]?.[0]).toMatchObject({ id: '402', watchIds: ['topic-1'] });
    expect(deliver.mock.calls[1]?.[3]).toBeUndefined();
    expect(expanded).toEqual([['900401'], ['888402']]);
    expect(stream.dailyPosts()).toMatchObject({ received: 4, cap: 10 });
  });

  it('keeps a valid post whose included post is malformed, never attributes that quote, and logs content-free counts (#2527)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-13T21:00:00Z'));
    const watch = { id: 'acct-5', handle: 'sampleacct', interest: 'Service status updates', enabled: true, delivery: 'push' as const };
    const provider = fakeProvider();
    const expanded: string[][] = [];
    const deliver = vi.fn();
    const onCandidate = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    const stream = start({
      getWatchlist: async () => ({ watches: [watch] }), token: async () => 'test', fetcher: provider.fetcher, deliver, onCandidate, log,
      dailyCap: { limit: async () => 10, receivedToday: async () => 0 },
      recordExpandedReads: async (ids) => { expanded.push(ids); },
    });
    await vi.advanceTimersByTimeAsync(10);
    const ruleId = provider.remote()[0]!.id;
    const at = '2026-12-13T20:59:00Z';
    const lines = [
      // A valid primary whose quoted post lacks its text: the post is kept, the quote is not passed on.
      { data: { id: '501', author_id: '77', text: 'Primary with a broken quote.', created_at: at, referenced_tweets: [{ type: 'quoted', id: '900501' }] },
        includes: { tweets: [{ id: '900501', note_tweet: { text: 'Broken quote text' } }] }, matching_rules: [{ id: ruleId }] },
      // A valid quote next to an entry with no readable ID: the quote is passed on, the other entry dropped.
      { data: { id: '502', author_id: '77', text: 'Primary with a good quote.', created_at: at, referenced_tweets: [{ type: 'quoted', id: '900502' }] },
        includes: { tweets: [{ id: '900502', text: 'Valid quoted text.' }, { id: 7 }] }, matching_rules: [{ id: ruleId }] },
      // An invalid primary (no author) is never admitted.
      { data: { id: '503', text: 'No author.', created_at: at }, matching_rules: [{ id: ruleId }] },
      // A repost is stored for billing only.
      { data: { id: '504', author_id: '77', text: 'A repost.', created_at: at, referenced_tweets: [{ type: 'retweeted', id: '900504' }] },
        matching_rules: [{ id: ruleId }] },
      { meta: { sent: at } },
    ];
    provider.feeds.at(-1)!.enqueue(new TextEncoder().encode(lines.map(line => JSON.stringify(line) + '\r\n').join('')));
    await vi.advanceTimersByTimeAsync(10);
    expect(deliver.mock.calls.map(([notice, , liveText, quotedText]) => [notice.id, liveText, quotedText])).toEqual([
      ['501', 'Primary with a broken quote.', undefined],
      ['502', 'Primary with a good quote.', 'Valid quoted text.'],
    ]);
    expect(onCandidate.mock.calls.map(([id]) => id)).toEqual(['501', '502', '504']);
    // X billed the malformed included post too.
    expect(expanded).toEqual([['900501'], ['900502']]);
    expect(stream.dailyPosts()).toMatchObject({ received: 5, cap: 10 });
    // Keep-alives every 20 seconds; the counts ride on them once the stream has been open 30 minutes, not on every one.
    for (let beat = 0; beat < 91; beat++) {
      await vi.advanceTimersByTimeAsync(20_000);
      provider.feeds.at(-1)!.enqueue(new TextEncoder().encode('\r\n'));
      await vi.advanceTimersByTimeAsync(10);
    }
    const posts = {
      lines: 5, unreadable: 0, ignored: 1, rejected: 1, unknownRules: 0, unmatched: 0, duplicates: 0, eligible: 2, filtered: 1, dropped: 2,
      noteFallback: 0, rejectedAuthorIdMissing: 1,
    };
    const whileOpen = log.mock.calls.filter(([state]) => state === 'stream_counts');
    expect(whileOpen).toHaveLength(1);
    expect(whileOpen[0]![1]).toEqual({ ...posts, keepalives: expect.any(Number), openMs: expect.any(Number) });
    expect(whileOpen[0]![1].openMs).toBeGreaterThanOrEqual(30 * 60_000);
    await stream.stop();
    const closed = log.mock.calls.filter(([state]) => state === 'closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]![1]).toEqual({ ...posts, keepalives: 91, openMs: expect.any(Number) });
    for (const [, fields] of [...whileOpen, ...closed]) expect(Object.values(fields).every(value => Number.isSafeInteger(value))).toBe(true);
    const logged = JSON.stringify(log.mock.calls);
    for (const text of ['sampleacct', 'Broken quote', 'Valid quoted', 'No author', 'from:']) expect(logged).not.toContain(text);
  });

  it('admits a post in the documented stream shape and counts each rejected post by field and failure, never its content (#2527)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-13T22:00:00Z'));
    const watch = { id: 'acct-7', handle: 'sampleacct', interest: 'Service status updates', enabled: true, delivery: 'push' as const };
    const provider = fakeProvider();
    const deliver = vi.fn();
    const log = vi.fn();
    const stream = start({ getWatchlist: async () => ({ watches: [watch] }), token: async () => 'test', fetcher: provider.fetcher, deliver, log });
    await vi.advanceTimersByTimeAsync(10);
    const { id: ruleId, tag } = provider.remote()[0]!;
    // The shape of X's filtered stream reference: 19-digit string IDs, millisecond UTC times, a tagged rule, a long post's
    // note_tweet with entities, and fields Jarvis does not request or read.
    const documented = {
      data: {
        id: '1869000000000000701', author_id: '1869000000000000077', text: 'Truncated long post…', created_at: '2026-12-13T21:58:12.000Z',
        edit_history_tweet_ids: ['1869000000000000701'], note_tweet: { text: 'Full long post text.', entities: { hashtags: [{ start: 0, end: 4, tag: 'x' }] } },
        referenced_tweets: [{ type: 'quoted', id: '1869000000000000900' }],
      },
      includes: {
        tweets: [{ id: '1869000000000000900', text: 'Quoted text.', author_id: '1869000000000000078', edit_history_tweet_ids: ['1869000000000000900'] }],
        users: [{ id: '1869000000000000078', name: 'Quoted Person', username: 'quotedperson' }],
      },
      matching_rules: [{ id: ruleId, tag }],
    };
    const base = documented.data;
    const lines = [
      documented,
      // A malformed optional long text never costs a valid post: it falls back to the post's own text, and a quoted post's too.
      ...[{}, { text: 42 }, { text: ' ' }, null, 'Private note'].map((note_tweet, index) => ({
        data: { ...base, id: `186900000000000071${index}`, note_tweet }, matching_rules: [{ id: ruleId }],
      })),
      { ...documented, data: { ...base, id: '1869000000000000720' },
        includes: { tweets: [{ id: '1869000000000000900', text: 'Quoted text.', note_tweet: { text: null } }] } },
      // Each rejected line carries text, IDs and an unknown field that must never reach a log. A required field stays strict
      // whatever the long text holds.
      { data: { ...base, id: '1869000000000000730', text: undefined }, matching_rules: [{ id: ruleId }] },
      { data: { ...base, id: '1869000000000000702', created_at: '2026-12-13 21:58:12', private_field: 'Private personal text' }, matching_rules: [{ id: ruleId }] },
      { data: { ...base, id: '1869000000000000703' }, matching_rules: [{ id: Number(ruleId) }] },
      { data: { ...base, id: '1869000000000000704' } },
      { data: { ...base, id: 705, text: undefined, author_id: null }, matching_rules: [{ id: ruleId }] },
      { data: [base], matching_rules: [{ id: ruleId }] },
    ];
    provider.feeds.at(-1)!.enqueue(new TextEncoder().encode(lines.map(line => JSON.stringify(line) + '\r\n').join('')));
    await vi.advanceTimersByTimeAsync(10);
    expect(deliver.mock.calls.map(([notice, , liveText, quotedText]) => [notice.id, liveText, quotedText])).toEqual([
      ['1869000000000000701', 'Full long post text.', 'Quoted text.'],
      ...[0, 1, 2, 3, 4].map(index => [`186900000000000071${index}`, 'Truncated long post…', undefined]),
      ['1869000000000000720', 'Full long post text.', 'Quoted text.'],
    ]);
    await stream.stop();
    const closed = log.mock.calls.filter(([state]) => state === 'closed');
    expect(closed).toEqual([['closed', {
      openMs: expect.any(Number), keepalives: 0, lines: 13, unreadable: 0, ignored: 0, rejected: 6, unknownRules: 0, unmatched: 0, duplicates: 0,
      eligible: 7, filtered: 0, dropped: 0, noteFallback: 6,
      rejectedCreatedAtForm: 1, rejectedMatchingRulesForm: 1, rejectedMatchingRulesMissing: 1,
      rejectedIdType: 1, rejectedTextMissing: 2, rejectedAuthorIdType: 1, rejectedDataType: 1,
    }]]);
    const logged = JSON.stringify(log.mock.calls);
    for (const text of ['Private', 'private_field', '186900000000000', 'sampleacct', 'from:', 'Quoted', 'Truncated']) expect(logged).not.toContain(text);
  });

  it('keeps the valid posts of a catch-up page that also holds a malformed row, a malformed included post and a malformed long text (#2527)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const watch = { id: 'acct-6', handle: 'sampleacct', interest: 'Service status updates', enabled: true, delivery: 'push' as const };
    const provider = fakeProvider();
    const expanded: string[][] = [];
    const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname !== '/2/tweets/search/recent') return provider.fetcher(url, init);
      return Response.json({
        data: [
          { id: '603', author_id: '55', text: 'Missed long post, short form.', created_at: '2026-12-12T11:50:00Z', note_tweet: { entities: {} } },
          { id: '602', author_id: '55', text: 'Valid missed post.', created_at: '2026-12-12T11:40:00Z', referenced_tweets: [{ type: 'quoted', id: '900602' }] },
          { id: '601', text: 'Row without author or date.' },
        ],
        includes: { tweets: [{ id: '900602', text: 42 }] },
      });
    });
    const deliver = vi.fn();
    const log = vi.fn();
    const stream = start({
      getWatchlist: async () => ({ watches: [watch] }), token: async () => 'test', fetcher: fetcher as unknown as typeof fetch, deliver, log,
      dailyCap: { limit: async () => 10, receivedToday: async () => 0 },
      alreadyRead: async () => new Set(),
      recordExpandedReads: async (ids) => { expanded.push(ids); },
      checkpoint: {
        read: async () => ({ lastConnectedAt: '2026-12-12T11:00:00.000Z', gapStartedAt: '2026-12-12T11:00:00.000Z' }),
        write: async () => {},
      },
    });
    await vi.advanceTimersByTimeAsync(11_020);
    expect(deliver.mock.calls.map(([notice, , liveText, quotedText]) => [notice.id, liveText, quotedText])).toEqual([
      ['602', 'Valid missed post.', undefined],
      ['603', 'Missed long post, short form.', undefined],
    ]);
    // Every ID X returned on the page is still billed once, the rejected row and the malformed included post too.
    expect(expanded).toEqual([['601', '900602']]);
    expect(stream.dailyPosts()).toEqual({ utcDay: '2026-12-12', received: 4, cap: 10 });
    expect(log).toHaveBeenCalledWith('catchup_completed', {
      queries: 1, returned: 3, processed: 2, matched: 2, rejected: 1, dropped: 1, noteFallback: 1,
    });
  });
});
