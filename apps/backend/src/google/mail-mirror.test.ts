import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { mailDetailSchema, mailPageSchema, mailSyncDetailSchema, mailSyncPageSchema } from '@jarvis/contracts';
import type { MailSyncDetail, MailSyncPage, MailSyncState, MailThread } from '@jarvis/contracts';
import { createGoogleModule } from './tools.js';
import type { MailSyncPort } from './mail-mirror.js';

const now = new Date('2026-12-07T12:00:00Z');
const stamp = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const thread = (id: string, messageId: string, minutes: number, count = 1): MailThread => ({
  threadId: id, messageId, revision: `r-${messageId}`, subject: `Subject ${id}`, from: { email: 'anna@example.com', name: 'Anna' },
  at: stamp(minutes), labelIds: ['INBOX'], unread: true, starred: false, important: false, snippet: 'snip', hasAttachments: false, count,
});
const message = (id: string, threadId: string, text: string, minutes: number) => ({
  threadId, messageId: id, revision: `r-${id}`, subject: `Subject ${threadId}`, from: { email: 'anna@example.com', name: 'Anna' },
  at: stamp(minutes), labelIds: ['INBOX'], to: [], cc: [], replyTo: [], text, attachments: [],
});
const state = (over: Partial<MailSyncState> = {}): MailSyncState => ({
  accountId: 'acct', phase: 'idle', recentReady: true, historyComplete: true,
  counts: { threads: 2, messages: 3, bodiesPending: 0, bodiesUnavailable: 0, files: 0 }, syncCursor: 'c1',
  lastSyncedAt: stamp(1), nextAttemptAt: null, notifications: { state: 'watching', expiresAt: null }, error: null, ...over,
});
const page = (items: MailThread[], over: Partial<MailSyncPage> = {}): MailSyncPage => ({
  source: 'mirror', items, nextCursor: null, syncCursor: 'c1', stale: false, fetchedAt: stamp(1), complete: true, unsupported: [], ...over,
});

// One thread "t" holds a healthy, a pending and an unreadable message; thread "u" is a single healthy message.
const detail = (threadId: string): MailSyncDetail => threadId === 'u'
  ? { source: 'mirror', fetchedAt: stamp(1), thread: thread('u', 'm4', 10), messages: [message('m4', 'u', 'Healthy mail', 10)], bodyStates: [{ messageId: 'm4', state: 'ready' }] }
  : { source: 'mirror', fetchedAt: stamp(1), thread: thread('t', 'm3', 5, 3), bodyStates: [
    { messageId: 'm1', state: 'ready' }, { messageId: 'm2', state: 'pending' }, { messageId: 'm3', state: 'unavailable' }],
  messages: [message('m1', 't', 'Kan du svare?', 30), message('m2', 't', '', 20), message('m3', 't', '', 5)] };

function port(over: Partial<{ state: () => unknown; threads: (folder: string) => MailSyncPage }> = {}) {
  const threads = vi.fn(async (_account: string, query: { folder: string }) =>
    (over.threads ?? ((folder) => page(folder === 'inbox' ? [thread('t', 'm3', 5, 3), thread('u', 'm4', 10)] : [])))(query.folder));
  const thr = vi.fn(async (_account: string, id: string) => detail(id));
  const value: MailSyncPort = { state: vi.fn(async () => (over.state ?? (() => state()))()), threads, thread: thr };
  return { value, threads, thr };
}

async function run(mirror: MailSyncPort | undefined, args: Record<string, unknown>) {
  const requested: string[] = [];
  const google = { request: vi.fn(async (_api: string, path: string) => {
    requested.push(path);
    if (path.startsWith('/users/me/threads/')) return { id: 't', messages: [{ id: 'g1' }] };
    if (path.startsWith('/users/me/messages?')) return { messages: [{ id: 'g1' }] };
    return { threadId: 't', internalDate: '1750000000000', snippet: 'gmail', payload: { headers: [], mimeType: 'text/plain',
      body: { data: Buffer.from('From Gmail').toString('base64url') } } };
  }) };
  const tools = createGoogleModule(google as never, { timeZone: 'Europe/Copenhagen' }).tools;
  const request = { server: { mailSync: mirror } } as unknown as FastifyRequest;
  const result = await tools.find(tool => tool.name === 'mail_search')!.execute(args, request, new AbortController().signal);
  return { result: result as { messages: Record<string, unknown>[] } & Record<string, unknown>, requested };
}

describe('mail_search over the durable mirror', () => {
  beforeEach(() => { vi.useFakeTimers({ now, toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('needs the sync schemas: the plain mail schemas reject the mirror-only fields', () => {
    expect(mailPageSchema.safeParse(page([])).success).toBe(false);
    expect(mailSyncPageSchema.safeParse(page([])).success).toBe(true);
    expect(mailDetailSchema.safeParse(detail('u')).success).toBe(false);
    expect(mailSyncDetailSchema.safeParse(detail('u')).success).toBe(true);
  });

  it('reads a thread from the mirror: the unreadable message stays unreadable and only the pending one goes to Gmail', async () => {
    const { result, requested } = await run(port().value, { threadId: 't', maxResults: 3 });
    expect(result.messages).toMatchObject([
      { id: 'm1', body: 'Kan du svare?', source: 'mirror', receivedDateTime: stamp(30) },
      { id: 'm2', body: 'From Gmail' },
      { id: 'm3', body: '', bodySource: 'unavailable' },
    ]);
    expect(result.messages[2]).not.toHaveProperty('receivedDateTime');
    expect(requested).toEqual(['/users/me/messages/m2?format=full']);
    expect(result).toMatchObject({ truncated: false, nextOffset: null, mirror: { source: 'mirror' } });
  });

  it('pages a long mirrored body and the thread messages exactly like the Gmail read', async () => {
    const mirror = port();
    mirror.thr.mockResolvedValue({ ...detail('u'), messages: [message('m4', 'u', 'x'.repeat(2600) + 'end', 10)] });
    const first = await run(mirror.value, { threadId: 'u' });
    expect(first.result.messages[0]).toMatchObject({ bodyTruncated: true, nextBodyOffset: 2500 });
    const paged = await run(mirror.value, { threadId: 'u', bodyOffset: 2500 });
    expect(paged.result.messages[0]).toMatchObject({ body: 'x'.repeat(100) + 'end', nextBodyOffset: null });
    expect(first.requested).toEqual([]);
  });

  it('answers a complete search from the mirror without any Gmail read, beside an unreadable message', async () => {
    const mirror = port();
    const { result, requested } = await run(mirror.value, { query: 'from:anna', maxResults: 5 });
    expect(requested).toEqual([]);
    expect(result.messages).toMatchObject([
      { id: 'm3', bodySource: 'unavailable' },
      { id: 'm4', body: 'Healthy mail', from: { name: 'Anna', address: 'anna@example.com' }, receivedDateTime: stamp(10) },
    ]);
    expect(result).toMatchObject({ truncated: false, mirror: { source: 'mirror', complete: true, stale: false, unsupported: [] } });
    expect(mirror.threads).toHaveBeenCalledWith('acct', expect.objectContaining({ folder: 'sent', q: 'from:anna' }), expect.anything());
  });

  it('does not take a search from the mirror unless it can vouch for every match, and then asks Gmail', async () => {
    const failing = port();
    failing.value.threads = async () => { throw new Error('down'); };
    const cases: [string, ReturnType<typeof port>][] = [
      ['incomplete', port({ threads: folder => page([thread('u', 'm4', 10)], { complete: folder !== 'sent' }) })],
      ['stale', port({ threads: () => page([], { stale: true }) })],
      ['unsupported', port({ threads: () => page([], { unsupported: ['has:nouserlabels'] }) })],
      ['still filling', port({ state: () => state({ recentReady: false, phase: 'recent' }) })],
      ['paused', port({ state: () => state({ phase: 'paused' }) })],
      ['behind', port({ state: () => state({ lastSyncedAt: stamp(60) }) })],
      ['invalid', port({ state: () => ({ phase: 'idle' }) })],
      ['failing', failing],
    ];
    for (const [name, mirror] of cases) {
      const { result, requested } = await run(mirror.value, { query: 'invoice' });
      expect(requested, name).toEqual(['/users/me/messages?q=invoice&maxResults=5', '/users/me/messages/g1?format=full']);
      expect(result.messages[0], name).toMatchObject({ id: 'g1' });
      expect(result, name).not.toHaveProperty('mirror');
    }
  });

  it('asks Gmail for a thread the mirror has not fully mirrored, and when there is no mirror at all', async () => {
    const partial = port();
    partial.thr.mockResolvedValue({ ...detail('t'), messages: detail('t').messages.slice(0, 2) });
    expect((await run(partial.value, { threadId: 't' })).requested).toContain('/users/me/threads/t?format=minimal&fields=id,messages(id)');
    expect((await run(undefined, { threadId: 't' })).requested).toContain('/users/me/threads/t?format=minimal&fields=id,messages(id)');
  });

  it('reads around a damaged part: alternative is whole, partial shows its verified text with a notice, none of them is retried', async () => {
    const mirror = port();
    const gap = (status: 'alternative' | 'partial' | 'unavailable') => ({ contentGap: { status, parts: [{ part: 'html' as const, reason: 'invalid' as const }] } });
    const damaged = {
      ...detail('t'),
      bodyStates: [{ messageId: 'm1', state: 'ready' as const }, { messageId: 'm2', state: 'unavailable' as const },
        { messageId: 'm3', state: 'unavailable' as const }],
      messages: [{ ...message('m1', 't', 'Whole text', 30), ...gap('alternative') }, { ...message('m2', 't', 'Verified part', 20), ...gap('partial') },
        { ...message('m3', 't', '', 5), ...gap('unavailable') }],
    };
    expect(mailSyncDetailSchema.safeParse(damaged).success).toBe(true);
    mirror.thr.mockResolvedValue(damaged);
    const { result, requested } = await run(mirror.value, { threadId: 't', maxResults: 3 });
    expect(requested).toEqual([]);
    expect(result.messages[0]).toMatchObject({ id: 'm1', body: 'Whole text', contentWarnings: [] });
    expect(result.messages[1]).toMatchObject({ id: 'm2', body: 'Verified part', bodySource: 'mirror-text', receivedDateTime: stamp(20),
      contentGap: { status: 'partial' }, contentWarnings: ['Part of the message text is damaged.'] });
    expect(result.messages[2]).toMatchObject({ id: 'm3', body: '', bodySource: 'unavailable', contentGap: { status: 'unavailable' },
      contentWarnings: ['Part of the message text is damaged.'] });
    expect(result.messages[2]).not.toHaveProperty('receivedDateTime');
  });

  it('keeps an unknown sender readable beside healthy messages: no address, the name as text, no Gmail read', async () => {
    const mirror = port();
    const unknown = { email: '', unknown: true as const, name: 'Root Daemon' };
    const mixed = { ...detail('t'),
      bodyStates: [{ messageId: 'm1', state: 'ready' as const }, { messageId: 'm2', state: 'ready' as const }, { messageId: 'm3', state: 'unavailable' as const }],
      messages: [message('m1', 't', 'Healthy', 30), { ...message('m2', 't', 'From nobody', 20), from: unknown },
        { ...message('m3', 't', 'Half', 5), from: { email: '', unknown: true as const }, contentGap: { status: 'partial' as const, parts: [{ part: 'html' as const, reason: 'missing' as const }] } }] };
    expect(mailSyncDetailSchema.safeParse(mixed).success).toBe(true);
    mirror.thr.mockResolvedValue(mixed);
    const { result, requested } = await run(mirror.value, { threadId: 't', maxResults: 3 });
    expect(requested).toEqual([]);
    expect(result.messages[0]).toMatchObject({ from: { address: 'anna@example.com' } });
    expect(result.messages[1]).toMatchObject({ id: 'm2', body: 'From nobody', from: { name: 'Root Daemon', address: '', unknown: true } });
    expect(result.messages[2]).toMatchObject({ from: { name: '', address: '', unknown: true }, contentGap: { status: 'partial' },
      contentWarnings: ['Part of the message text is no longer available.'] });
  });

  it('refuses a mirrored thread whose body states contradict the message and reads Gmail instead', async () => {
    const mirror = port();
    const base = detail('t');
    const contradictory = { ...base, bodyStates: [{ messageId: 'm1', state: 'pending' as const }, { messageId: 'm2', state: 'pending' as const },
      { messageId: 'm3', state: 'unavailable' as const }] };
    expect(mailSyncDetailSchema.safeParse(contradictory).success).toBe(false);
    mirror.thr.mockResolvedValue(contradictory);
    expect((await run(mirror.value, { threadId: 't' })).requested).toContain('/users/me/threads/t?format=minimal&fields=id,messages(id)');
  });

  it('reads a pending row of a mirrored search from Gmail rather than inventing its text', async () => {
    const mirror = port({ threads: folder => page(folder === 'inbox' ? [thread('t', 'm2', 20, 3)] : []) });
    const { result, requested } = await run(mirror.value, { query: 'invoice' });
    expect(requested).toEqual(['/users/me/messages/m2?format=full']);
    expect(result.messages).toMatchObject([{ id: 'm2', body: 'From Gmail' }]);
    expect(result).toMatchObject({ mirror: { source: 'mirror' } });
  });
});

