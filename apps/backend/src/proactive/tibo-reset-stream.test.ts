import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTiboResetStream } from './tibo-reset-stream.js';
import { createBrainComms } from '../pi/brain/comms.js';
import { memoryConversations } from '../pi/brain/brain.testkit.js';

const rule = { id: '42', value: 'from:thsottiaux (reset OR resets OR resetting OR limit OR limits OR quota OR quotas) -is:retweet', tag: 'jarvis-tibo-codex-resets' };
const post = {
  data: { id: '102', author_id: '1953337039510003712', text: 'Global reset tomorrow around 4pm PST.', created_at: '2026-12-01T06:13:50Z' },
  matching_rules: [{ id: '42' }],
};
const active: ReturnType<typeof createTiboResetStream>[] = [];
function start(options: Parameters<typeof createTiboResetStream>[0]) {
  const stream = createTiboResetStream(options);
  active.push(stream);
  stream.start();
  return stream;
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
    start({ token, fetcher, deliver: vi.fn(), log: vi.fn() });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1].headers.authorization).toBe('Bearer test');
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
    start({ token: async () => 'x', fetcher, log, deliver: async (id, text, signal) => {
      await comms.send({ text }, { runId: 'tibo-reset:' + id, sent: [], wrote: [], looked: [] }, signal);
    } });
    await vi.waitFor(() => expect(log.mock.calls.filter(([state]) => state === 'received_reset')).toHaveLength(2));
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ add: [{ value: rule.value, tag: rule.tag }] }) });
    expect(fetcher.mock.calls[2]?.[0].pathname).toBe('/2/tweets/search/stream');
    expect(fetcher.mock.calls[2]?.[0].searchParams.toString()).toBe('tweet.fields=author_id%2Ccreated_at%2Creferenced_tweets%2Cnote_tweet');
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
    start({ token: async () => 'x', fetcher, log, deliver });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('mixed_rules'));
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
    expect(log).toHaveBeenCalledWith('delivery_retry');
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(deliver.mock.calls[1]?.[0]).toBe(post.data.id);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[2]?.[1].method).toBeUndefined();
  });

  it('waits for the provider reset header when rate limited and re-reads the secret on reconnect', async () => {
    vi.useFakeTimers();
    const token = vi.fn().mockResolvedValueOnce('old').mockResolvedValue('rotated');
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '600' } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    start({ token, fetcher, deliver: vi.fn(), log: vi.fn() });
    await vi.advanceTimersByTimeAsync(599_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher.mock.calls[1]?.[1].headers.authorization).toBe('Bearer rotated');
  });

  it('distinguishes exhausted credits from denied access and waits before retrying', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [rule] }))
      .mockResolvedValueOnce(new Response(null, { status: 402 }));
    start({ token: async () => 'test', fetcher, deliver: vi.fn(), log });
    await vi.advanceTimersByTimeAsync(899_999);
    expect(log).toHaveBeenCalledWith('credits_required');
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
    expect(log).toHaveBeenCalledWith('rule_error');
    expect(fetcher.mock.calls.every(([, init]) => init.method === undefined)).toBe(true);
  });
});
