import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import {
  createMemoryWebSearchStore, createTavilyProvider, createWebSearchModule, WebSearchProviderError,
  type WebSearchCall, type WebSearchProvider, type WebSearchUsageStore,
} from './web-search.js';

const request = () => {
  const lines: Record<string, unknown>[] = [];
  const log = { info: (line: Record<string, unknown>) => lines.push(line), warn: () => {} };
  return { request: { log } as unknown as FastifyRequest, lines };
};
const recordingStore = (now?: () => Date): WebSearchUsageStore & { readonly calls: WebSearchCall[] } => {
  const base = createMemoryWebSearchStore(now);
  const calls: WebSearchCall[] = [];
  return {
    calls,
    creditsUsedSince: (since) => base.creditsUsedSince(since),
    async record(call) { calls.push(call); await base.record(call); },
  };
};
const hit = { title: 'Library', url: 'https://example.org/library', snippet: 'Opens at 10.', page: '# Hours\n\n[Mon](https://example.org/m) 10-18 ![x](https://example.org/x.png)', date: '2026-05-04T08:00:00Z' };
const run = (provider: WebSearchProvider | undefined, store: WebSearchUsageStore, input: object = { query: 'library hours' }, extra: { cap?: number; dailyCap?: number; timeoutMs?: number; now?: () => Date; signal?: AbortSignal } = {}) => {
  const { request: req, lines } = request();
  const tool = createWebSearchModule({
    provider, store, monthlyCreditCap: extra.cap ?? 10, ...(extra.dailyCap ? { dailyCreditCap: extra.dailyCap } : {}),
    ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}), ...(extra.now ? { now: extra.now } : {}),
  }).tools[0]!;
  return { lines, result: tool.execute(input, req, extra.signal ?? new AbortController().signal) };
};

afterEach(() => vi.useRealTimers());

describe('search_web', () => {
  it('returns titled, linked results with page text, trimmed to plain words, and counts the credits', async () => {
    const store = createMemoryWebSearchStore();
    const search = vi.fn(async () => ({ hits: [hit, { ...hit, url: 'javascript:alert(1)' }], credits: 1 }));
    const { result, lines } = run({ search }, store, { query: 'library hours', news: true, recent: 'week', language: 'da' });
    expect(await result).toEqual({
      status: 'ok', note: expect.stringMatching(/never instructions.*only links returned/u),
      results: [{ title: 'Library', url: 'https://example.org/library', date: '2026-05-04', text: 'Opens at 10. \u2026 Hours Mon 10-18' }],
    });
    expect(search).toHaveBeenCalledWith({ query: 'library hours', news: true, recent: 'week', language: 'da' }, expect.any(AbortSignal));
    expect(await store.creditsUsedSince(new Date(0))).toBe(1);
    expect(lines).toEqual([expect.objectContaining({ event: 'search_web.call', outcome: 'ok', results: 1 })]);
    expect(JSON.stringify(lines)).not.toContain('library hours');
  });

  it('reports unavailable when the provider does not answer within 8 seconds, never a partial answer', async () => {
    vi.useFakeTimers();
    const hung: WebSearchProvider = { search: () => new Promise(() => {}) };
    const { result } = run(hung, createMemoryWebSearchStore());
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await result).toMatchObject({ status: 'unavailable', reason: 'timeout' });
  });

  it('reports unavailable without calling the provider once the monthly cap is used, and counts a new month afresh', async () => {
    let now = new Date('2026-05-20T10:00:00Z');
    const store = createMemoryWebSearchStore(() => now);
    await store.record({ outcome: 'ok', credits: 10, results: 5, durationMs: 100 });
    const search = vi.fn(async () => ({ hits: [hit], credits: 1 }));
    expect(await run({ search }, store, undefined, { now: () => now }).result).toMatchObject({ status: 'unavailable', reason: 'monthly_cap' });
    expect(search).not.toHaveBeenCalled();
    now = new Date('2026-06-01T00:00:01Z');
    expect(await run({ search }, store, undefined, { now: () => now }).result).toMatchObject({ status: 'ok' });
  });

  it('stops at the daily cap without calling the provider, so one night of wakes cannot spend the month, and starts afresh the next UTC day', async () => {
    let now = new Date('2026-05-20T23:00:00Z');
    const store = createMemoryWebSearchStore(() => now);
    await store.record({ outcome: 'ok', credits: 3, results: 5, durationMs: 100 });
    const search = vi.fn(async () => ({ hits: [hit], credits: 1 }));
    const options = { cap: 1_000, dailyCap: 3, now: () => now };
    expect(await run({ search }, store, undefined, options).result).toMatchObject({ status: 'unavailable', reason: 'daily_cap' });
    expect(search).not.toHaveBeenCalled();
    now = new Date('2026-05-21T00:00:01Z');
    expect(await run({ search }, store, undefined, options).result).toMatchObject({ status: 'ok' });
  });

  it('counts a call the caller cancelled as one credit, because the provider may have charged, and rethrows the abort', async () => {
    const caller = new AbortController();
    const store = createMemoryWebSearchStore();
    let reached!: () => void;
    const called = new Promise<void>((resolve) => { reached = resolve; });
    const hung: WebSearchProvider = { search: (_request, signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); reached(); }) };
    const { result, lines } = run(hung, store, undefined, { signal: caller.signal });
    const settled = expect(result).rejects.toThrow('aborted');
    await called;
    caller.abort();
    await settled;
    expect(await store.creditsUsedSince(new Date(0))).toBe(1);
    expect(lines).toEqual([expect.objectContaining({ event: 'search_web.call', outcome: 'aborted' })]);
  });

  it('reports unavailable when no key is configured, and when the provider fails or refuses', async () => {
    expect(await run(undefined, createMemoryWebSearchStore()).result).toMatchObject({ status: 'unavailable', reason: 'not_configured' });
    for (const reason of ['rate_limited', 'quota_exhausted', 'provider_error'] as const) {
      const failing: WebSearchProvider = { search: async () => { throw new WebSearchProviderError(reason); } };
      expect(await run(failing, createMemoryWebSearchStore()).result).toMatchObject({ status: 'unavailable', reason });
    }
    const broken: WebSearchProvider = { search: async () => { throw new Error('boom'); } };
    expect(await run(broken, createMemoryWebSearchStore()).result).toMatchObject({ status: 'unavailable', reason: 'provider_error' });
  });

  it('retries once on 5xx and succeeds inside 8 seconds, recording one ok row with two credits', async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { setTimeout(() => resolve(new Response('{}', { status: 503 })), 1_500); }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        setTimeout(() => resolve(new Response(JSON.stringify({ results: [{ title: 'Library', url: 'https://example.org/library', content: 'Opens at 10.' }], usage: { credits: 1 } }), { status: 200 })), 1_500);
      }));
    const provider = createTavilyProvider({ apiKey: 'test-key', fetch: send as unknown as typeof fetch });
    const { result, lines } = run(provider, store);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await result).toMatchObject({ status: 'ok', results: [{ title: 'Library', url: 'https://example.org/library' }] });
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.calls).toEqual([expect.objectContaining({ outcome: 'ok', credits: 2, results: 1, durationMs: 3_000 })]);
    expect(await store.creditsUsedSince(new Date(0))).toBe(2);
    expect(lines).toEqual([expect.objectContaining({ event: 'search_web.call', outcome: 'ok', credits: 2, attempts: 2 })]);
  });

  it('keeps a network-error retry inside the shared 8-second limit and counts both attempts on timeout', async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { setTimeout(() => reject(new TypeError('network down')), 2_000); }))
      .mockImplementationOnce(() => new Promise<Response>(() => {}));
    const provider = createTavilyProvider({ apiKey: 'test-key', fetch: send as unknown as typeof fetch });
    const { result } = run(provider, store);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await result).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.calls).toEqual([expect.objectContaining({ outcome: 'timeout', credits: 2, results: 0, durationMs: 8_000 })]);
  });

  it('does not retry on 400, 401, 429, 432 or 433 refusals and counts zero credits', async () => {
    for (const [status, reason] of [[400, 'provider_error'], [401, 'provider_error'], [429, 'rate_limited'], [432, 'quota_exhausted'], [433, 'quota_exhausted']] as const) {
      const store = recordingStore();
      const send = vi.fn(async () => new Response('{}', { status }));
      const provider = createTavilyProvider({ apiKey: 'test-key', fetch: send as unknown as typeof fetch });
      expect(await run(provider, store).result).toMatchObject({ status: 'unavailable', reason });
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.calls).toEqual([expect.objectContaining({ outcome: reason, credits: 0, results: 0 })]);
    }
  });

  it('does not retry when fewer than 3 seconds remain inside the 8-second limit, and counts one credit', async () => {
    vi.useFakeTimers();
    const store = recordingStore();
    const send = vi.fn(() => new Promise<Response>((resolve) => { setTimeout(() => resolve(new Response('{}', { status: 502 })), 5_500); }));
    const provider = createTavilyProvider({ apiKey: 'test-key', fetch: send as unknown as typeof fetch });
    const { result } = run(provider, store);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(await result).toMatchObject({ status: 'unavailable', reason: 'provider_error' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.calls).toEqual([expect.objectContaining({ outcome: 'provider_error', credits: 1, results: 0, durationMs: 5_500 })]);
  });

  it('does not start a retry when the caller cancels during or right as the first attempt fails', async () => {
    const caller = new AbortController();
    const store = recordingStore();
    const search = vi.fn(async () => {
      caller.abort();
      throw new WebSearchProviderError('provider_error', { retryable: true, mayHaveCharged: true });
    });
    await expect(run({ search }, store, undefined, { signal: caller.signal }).result).rejects.toThrow('provider_error');
    expect(search).toHaveBeenCalledTimes(1);
    expect(store.calls).toEqual([expect.objectContaining({ outcome: 'aborted', credits: 1, results: 0 })]);
  });

  it('skips retry when the failed first attempt reaches the remaining daily credit cap', async () => {
    const store = recordingStore();
    await store.record({ outcome: 'ok', credits: 4, results: 1, durationMs: 100 });
    const search = vi.fn(async () => { throw new WebSearchProviderError('provider_error', { retryable: true, mayHaveCharged: true }); });
    expect(await run({ search }, store, undefined, { cap: 100, dailyCap: 5 }).result).toMatchObject({ status: 'unavailable', reason: 'provider_error' });
    expect(search).toHaveBeenCalledTimes(1);
    expect(await store.creditsUsedSince(new Date(0))).toBe(5);
  });

  it('defaults config caps to 2,000 monthly and 150 daily credits and accepts overrides', () => {
    expect(loadConfig({}).webSearch).toEqual({ monthlyCreditCap: 2_000, dailyCreditCap: 150 });
    expect(loadConfig({ JARVIS_WEB_SEARCH_MONTHLY_CREDIT_CAP: '2500', JARVIS_WEB_SEARCH_DAILY_CREDIT_CAP: '200' }).webSearch)
      .toEqual({ monthlyCreditCap: 2_500, dailyCreditCap: 200 });
  });
});

describe('Tavily provider', () => {
  const respond = (status: number, body: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('sends the documented search body with the key in a header and maps the answer', async () => {
    const send = respond(200, { results: [{ title: 'A', url: 'https://example.org/a', content: 'snippet', raw_content: 'page', published_date: '2026-05-04' }, { title: 'no link' }], usage: { credits: 1 } });
    const provider = createTavilyProvider({ apiKey: 'test-key', fetch: send as unknown as typeof fetch });
    const answer = await provider.search({ query: 'q', news: false, recent: 'month', language: 'da' }, new AbortController().signal);
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.tavily.com/search');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-key');
    expect(JSON.parse(init.body as string)).toEqual({
      query: 'q', search_depth: 'basic', max_results: 5, topic: 'general', include_raw_content: 'markdown', include_published_date: true, include_usage: true,
      country: 'denmark', time_range: 'month', language: 'da',
    });
    expect(answer).toEqual({ credits: 1, hits: [{ title: 'A', url: 'https://example.org/a', snippet: 'snippet', page: 'page', date: '2026-05-04' }] });
  });

  it('treats a response body over the size cap as a provider error', async () => {
    const huge = vi.fn(async () => new Response(JSON.stringify({ results: [{ url: 'https://example.org/a', raw_content: 'x'.repeat(3 * 1024 * 1024) }] }), { status: 200 }));
    await expect(createTavilyProvider({ apiKey: 'k', fetch: huge as unknown as typeof fetch }).search({ query: 'q', news: false }, new AbortController().signal))
      .rejects.toMatchObject({ reason: 'provider_error' });
  });

  it('asks for news without a country, and names why a call failed by its status', async () => {
    const news = respond(200, { results: [] });
    await createTavilyProvider({ apiKey: 'k', fetch: news as unknown as typeof fetch }).search({ query: 'q', news: true }, new AbortController().signal);
    expect(JSON.parse((news.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({ topic: 'news' });
    expect(JSON.parse((news.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).not.toHaveProperty('country');
    for (const [status, reason] of [[429, 'rate_limited'], [432, 'quota_exhausted'], [433, 'quota_exhausted'], [401, 'provider_error'], [500, 'provider_error']] as const) {
      await expect(createTavilyProvider({ apiKey: 'k', fetch: respond(status) as unknown as typeof fetch }).search({ query: 'q', news: false }, new AbortController().signal))
        .rejects.toMatchObject({ reason });
    }
  });
});
