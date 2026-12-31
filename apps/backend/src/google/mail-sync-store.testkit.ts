import { describe, expect, it } from 'vitest';
import type { MailMessage, MailThread } from '@jarvis/contracts';
import { freshState } from './mail-sync-engine.js';
import { tokensFor } from './mail-sync-query.js';
import type { MailSyncStore, MirrorThread, ThreadQuery } from './mail-sync-types.js';

/** A thread as the engine stores it, with only what a test needs to vary. */
export function mirrorThread(id: string, at: number, extra: { labels?: string[]; subject?: string; text?: string; from?: string; needsReply?: boolean;
  attachment?: string; historyId?: string; state?: 'ready' | 'unavailable'; gap?: 'incomplete' | 'invalid' | 'unsupported_encoding' | 'too_large' } = {}): MirrorThread {
  const labelIds = extra.labels ?? ['INBOX'];
  const from = { name: '', email: extra.from ?? 'friend@example.org' };
  const base = { threadId: id, revision: `r-${id}-${extra.historyId ?? '1'}`, subject: extra.subject ?? `Subject ${id}`, from, at: new Date(at).toISOString(), labelIds };
  const message: MailMessage = { ...base, messageId: `${id}-m1`, to: [], cc: [], replyTo: [], text: extra.text ?? `Body ${id}`,
    attachments: extra.attachment ? [{ id: `${id}-a1`, name: extra.attachment, mimeType: 'application/pdf', size: 4 }] : [],
    ...(extra.gap ? { contentGap: { status: 'unavailable' as const, parts: [{ part: 'text' as const, reason: extra.gap }] } } : {}) };
  const summary: MailThread = { ...base, messageId: message.messageId, snippet: message.text, unread: labelIds.includes('UNREAD'), starred: false, important: false,
    hasAttachments: message.attachments.length > 0, count: 1 };
  return { threadId: id, historyId: extra.historyId ?? '1', summary, at, needsReply: extra.needsReply ?? false, waiting: false, askMessageId: null, asks: false,
    messages: [{ messageId: message.messageId, historyId: extra.historyId ?? '1', at, labelIds, message, state: extra.state ?? 'ready' }],
    tokens: tokensFor(summary, [message]) };
}

const query = (over: Partial<ThreadQuery> = {}): ThreadQuery => ({ labels: [], notLabels: [], terms: [], limit: 50, ...over });

/** What every `MailSyncStore` must do, run against the in-memory store and against SQL. */
export function describeMailSyncStoreContract(name: string, open: () => Promise<{ store: MailSyncStore; account: () => string }>) {
  describe(`${name} mirror store contract`, () => {
    async function ready() {
      const { store, account } = await open();
      const a = account();
      await store.init(a, freshState());
      return { store, a, account };
    }

    it('keeps one state per account and never lets a patch move the change sequence', async () => {
      const { store, a } = await ready();
      expect((await store.init(a, { ...freshState(), generation: 9 })).generation).toBe(1);
      await store.put(a, mirrorThread('t1', 1000), 1);
      const patched = await store.patch(a, { historyId: '42', pending: ['t9'], streams: { ...freshState().streams, all: { pageToken: 'p', done: false, count: 3 } } });
      expect(patched).toMatchObject({ historyId: '42', pending: ['t9'], seq: 1, streams: { all: { pageToken: 'p', count: 3 } } });
      expect(await store.state(a)).toMatchObject({ historyId: '42', seq: 1 });
    });

    it('counts draft invalidations and keeps the count across other state writes', async () => {
      const { store, a } = await ready();
      expect((await store.state(a))!.draftsRequested).toBe(0);
      await Promise.all([store.invalidateDrafts(a), store.invalidateDrafts(a)]);
      const streams = { ...freshState().streams, drafts: { pageToken: null, done: true, count: 0, partial: false, listed: 2 } };
      expect(await store.patch(a, { streams, historyId: '7' })).toMatchObject({ draftsRequested: 2, streams: { drafts: { listed: 2 } } });
      await store.invalidateDrafts(a);
      expect((await store.state(a))!.draftsRequested).toBe(3);
    });

    it('stores a label change that kept every history position', async () => {
      const { store, a } = await ready();
      const thread = mirrorThread('t1', 1000);
      await store.put(a, thread, 1);
      const [stored] = thread.messages;
      stored!.labelIds = stored!.message.labelIds = ['TRASH'];
      stored!.message.revision = 'changed';
      await store.put(a, thread, 1);
      expect((await store.thread(a, 't1'))!.messages[0]!.message.labelIds).toEqual(['TRASH']);
      expect((await store.known(a, ['t1'])).get('t1')!.messages.get('t1-m1')!.revision).toBe('changed');
    });

    it('finds only unlisted drafts outside the Bin, by the drafts a thread holds rather than by its labels', async () => {
      const { store, a } = await ready();
      // A received message and a draft reply in one conversation.
      const mixed = mirrorThread('mixed', 1000, { labels: ['INBOX', 'DRAFT'] });
      const received = mixed.messages[0]!;
      received.labelIds = received.message.labelIds = ['INBOX'];
      const reply = structuredClone(received);
      reply.messageId = reply.message.messageId = 'mixed-m2';
      reply.labelIds = reply.message.labelIds = ['DRAFT'];
      reply.message.revision = 'saved';
      reply.draft = { ...mixed.summary, messageId: 'mixed-m2' };
      mixed.messages.push(reply);
      await store.put(a, mixed, 1);
      // A thread labelled as holding a draft, with no draft details left.
      await store.put(a, mirrorThread('labelled', 1000, { labels: ['DRAFT'] }), 1);
      expect(await store.unlistedDrafts(a, 10)).toEqual(['mixed']);
      await store.replaceDrafts(a, [{ draftId: 'd1', messageId: 'mixed-m2', threadId: 'mixed' }]);
      expect(await store.unlistedDrafts(a, 10)).toEqual([]);
      await store.replaceDrafts(a, []);
      // Binned without any history position moving.
      reply.labelIds = reply.message.labelIds = ['DRAFT', 'TRASH'];
      reply.message.revision = 'binned';
      await store.put(a, mixed, 1);
      expect(await store.unlistedDrafts(a, 10)).toEqual([]);
      expect((await store.thread(a, 'mixed'))!.messages[1]!.message.labelIds).toEqual(['DRAFT', 'TRASH']);
    });

    it('stores draft details added to a message without a new revision', async () => {
      const { store, a } = await ready();
      const thread = mirrorThread('t1', 1000);
      await store.put(a, thread, 1);
      await store.replaceDrafts(a, [{ draftId: 's:-1', messageId: 't1-m1', threadId: 't1' }]);
      expect((await store.drafts(a, 10)).items).toEqual([]);
      thread.messages[0]!.draft = { ...thread.summary, draftId: undefined } as MailThread;
      await store.put(a, thread, 1);
      expect((await store.drafts(a, 10)).items.map(d => d.draftId)).toEqual(['s:-1']);
      expect(await store.unlistedDrafts(a, 10)).toEqual([]);
      await store.replaceDrafts(a, []);
      expect(await store.unlistedDrafts(a, 10)).toEqual(['t1']);
      // The thread has no DRAFT label, and the index mark that found it does not act as one.
      expect((await store.threads(a, query({ labels: ['DRAFT'] }))).items).toEqual([]);
      // A binned draft is expected to be missing from Gmail's list.
      thread.messages[0]!.message.labelIds = thread.messages[0]!.labelIds = ['DRAFT', 'TRASH'];
      thread.messages[0]!.historyId = '99';
      await store.put(a, thread, 1);
      expect(await store.unlistedDrafts(a, 10)).toEqual([]);
    });

    it('lists newest first with a stable cursor across equal times, and filters by label, text and attachment', async () => {
      const { store, a } = await ready();
      for (let i = 0; i < 7; i++) await store.put(a, mirrorThread(`t${i}`, i < 4 ? 5000 : 1000 * i, { labels: i % 2 ? ['INBOX', 'UNREAD'] : ['INBOX'], subject: i === 6 ? 'Invoice for March' : `Note ${i}`,
        ...(i === 5 ? { attachment: 'contract.pdf', text: 'Please sign' } : {}) }), 1);
      const seen: string[] = [];
      let cursor: ThreadQuery['cursor'];
      for (let guard = 0; guard < 10; guard++) {
        const page = await store.threads(a, query({ limit: 3, ...(cursor ? { cursor } : {}) }));
        seen.push(...page.items.map(t => t.threadId));
        if (!page.next) break;
        cursor = page.next;
      }
      expect(seen).toEqual(['t6', 't5', 't3', 't2', 't1', 't0', 't4']);
      expect((await store.threads(a, query({ labels: ['UNREAD'], notLabels: ['SENT'] }))).items.map(t => t.threadId)).toEqual(['t5', 't3', 't1']);
      expect((await store.threads(a, query({ terms: [{ kind: 's', token: 'invo', exact: false, not: false }] }))).items.map(t => t.threadId)).toEqual(['t6']);
      expect((await store.threads(a, query({ terms: [{ kind: 'a', token: 'contract', exact: false, not: false }], hasAttachment: true }))).items.map(t => t.threadId)).toEqual(['t5']);
      expect((await store.threads(a, query({ terms: [{ kind: 'f', token: 'friend@example.org', exact: true, not: false }], limit: 2 }))).items).toHaveLength(2);
      expect((await store.threads(a, query({ terms: [{ kind: 's', token: 'note', exact: false, not: true }] }))).items.map(t => t.threadId)).toEqual(['t6']);
    });

    it('replaces a thread in place, drops its old search words and reports the change once', async () => {
      const { store, a } = await ready();
      await store.put(a, mirrorThread('t1', 1000, { subject: 'Old planning' }), 1);
      await store.put(a, mirrorThread('t1', 2000, { subject: 'New budget', historyId: '2' }), 1);
      expect((await store.threads(a, query({ terms: [{ kind: 's', token: 'planning', exact: false, not: false }] }))).items).toHaveLength(0);
      expect((await store.threads(a, query({ terms: [{ kind: 's', token: 'budget', exact: false, not: false }] }))).items).toHaveLength(1);
      expect((await store.known(a, ['t1', 'nope'])).get('t1')).toMatchObject({ historyId: '2' });
      const read = await store.changes(a, 1, 0, 10);
      expect(read).toMatchObject({ changed: ['t1'], removed: [], reset: false, more: false });
    });

    it('reports removals, pages the log and asks for a reset when the cursor cannot be trusted', async () => {
      const { store, a } = await ready();
      for (let i = 0; i < 5; i++) await store.put(a, mirrorThread(`t${i}`, 1000 + i), 1);
      expect(await store.remove(a, 't2')).toBe(true);
      expect(await store.remove(a, 't2')).toBe(false);
      const first = await store.changes(a, 1, 0, 4);
      expect(first).toMatchObject({ more: true, reset: false, seq: 4 });
      const rest = await store.changes(a, 1, first.seq, 4);
      expect(rest).toMatchObject({ more: false, reset: false, seq: 6 });
      expect(rest.removed).toEqual(['t2']);
      expect((await store.changes(a, 2, 0, 10)).reset).toBe(true);
      expect((await store.changes(a, 1, 99, 10)).reset).toBe(true);
      await store.compact(a, 2);
      expect((await store.changes(a, 1, 0, 10)).reset).toBe(true);
      expect((await store.changes(a, 1, 4, 10)).reset).toBe(false);
    });

    it('prunes only what no complete listing confirmed, and stamps without rewriting', async () => {
      const { store, a } = await ready();
      for (const id of ['keep', 'stamped', 'gone']) await store.put(a, mirrorThread(id, 1000), 1);
      await store.patch(a, { sweep: 2 });
      await store.put(a, mirrorThread('fresh', 3000), 2);
      await store.stamp(a, ['stamped'], 2);
      await store.put(a, mirrorThread('keep', 1000, { historyId: '2' }), 2);
      expect((await store.prune(a, 2)).sort()).toEqual(['gone']);
      expect((await store.threads(a, query())).items.map(t => t.threadId).sort()).toEqual(['fresh', 'keep', 'stamped']);
      expect((await store.changes(a, 1, 0, 50)).removed).toEqual(['gone']);
    });

    it('gives one worker the lease until it is released or has expired', async () => {
      const { store, a } = await ready();
      expect(await store.claim(a, '11111111-1111-4111-8111-111111111111', 60_000)).toBe(true);
      expect(await store.claim(a, '22222222-2222-4222-8222-222222222222', 60_000)).toBe(false);
      expect(await store.claim(a, '11111111-1111-4111-8111-111111111111', 60_000)).toBe(true);
      await store.release(a, '22222222-2222-4222-8222-222222222222');
      expect(await store.claim(a, '22222222-2222-4222-8222-222222222222', 60_000)).toBe(false);
      await store.release(a, '11111111-1111-4111-8111-111111111111');
      expect(await store.claim(a, '22222222-2222-4222-8222-222222222222', 1)).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(await store.claim(a, '11111111-1111-4111-8111-111111111111', 60_000)).toBe(true);
    });

    it('never shows one account another account\'s mail, files, drafts or changes', async () => {
      const { store, a, account } = await ready();
      const b = account();
      await store.init(b, freshState());
      await store.put(a, mirrorThread('shared', 1000, { attachment: 'a.pdf', subject: 'Secret' }), 1);
      await store.putFile(a, 'shared-m1', 'shared-a1', Buffer.from('data'), 1024);
      await store.replaceDrafts(a, [{ draftId: 'd1', messageId: 'shared-m1', threadId: 'shared' }]);
      expect((await store.threads(b, query())).items).toHaveLength(0);
      expect(await store.thread(b, 'shared')).toBeUndefined();
      expect(await store.threadOfMessage(b, 'shared-m1')).toBeUndefined();
      expect(await store.file(b, 'shared-m1', 'shared-a1')).toBeUndefined();
      expect((await store.known(b, ['shared'])).size).toBe(0);
      expect((await store.changes(b, 1, 0, 10)).changed).toEqual([]);
      expect(await store.remove(b, 'shared')).toBe(false);
      expect(await store.counts(b)).toMatchObject({ threads: 0, messages: 0, files: 0 });
      expect(await store.counts(a)).toMatchObject({ threads: 1, messages: 1, files: 1 });
    });

    it('lists only threads with a truncated body for revalidation, newest first, after a cursor, per account', async () => {
      const { store, a, account } = await ready();
      const b = account();
      await store.init(b, freshState());
      await store.put(a, mirrorThread('t1', 1000, { state: 'unavailable', gap: 'incomplete' }), 1);
      await store.put(a, mirrorThread('t2', 3000, { state: 'unavailable', gap: 'incomplete' }), 1);
      await store.put(a, mirrorThread('t3', 2000, { state: 'unavailable', gap: 'unsupported_encoding' }), 1);
      await store.put(a, mirrorThread('t4', 4000), 1);
      await store.put(a, mirrorThread('t5', 500, { state: 'unavailable', gap: 'incomplete' }), 1);
      await store.put(b, mirrorThread('t6', 9000, { state: 'unavailable', gap: 'incomplete' }), 1);
      expect((await store.recoverable(a, 10)).map(r => r.id)).toEqual(['t2', 't1', 't5']);
      expect((await store.recoverable(a, 1)).map(r => r.id)).toEqual(['t2']);
      expect((await store.recoverable(a, 10, { at: 3000, id: 't2' })).map(r => r.id)).toEqual(['t1', 't5']);
      expect((await store.recoverable(b, 10)).map(r => r.id)).toEqual(['t6']);
    });

    it('lists a thread when any of its messages carries none of the excluded labels', async () => {
      const { store, a } = await ready();
      const mixed = mirrorThread('mixed', 3000, { labels: ['INBOX', 'SENT'] });
      mixed.messages.push({ ...mixed.messages[0]!, messageId: 'mixed-m2', labelIds: ['CATEGORY_PERSONAL'],
        message: { ...mixed.messages[0]!.message, messageId: 'mixed-m2', labelIds: ['CATEGORY_PERSONAL'] } });
      mixed.summary.labelIds = ['INBOX', 'SENT', 'CATEGORY_PERSONAL'];
      await store.put(a, mixed, 1);
      await store.put(a, mirrorThread('inbox', 2000), 1);
      await store.put(a, mirrorThread('unlabelled', 1000, { labels: [] }), 1);
      expect((await store.threads(a, query({ anyMessageWithout: ['INBOX', 'SENT'] }))).items.map(t => t.threadId)).toEqual(['mixed', 'unlabelled']);
    });

    it('returns the labels of each unread message per thread, within one account', async () => {
      const { store, a, account } = await ready();
      const b = account();
      await store.init(b, freshState());
      await store.put(a, mirrorThread('t1', 1000, { labels: ['INBOX', 'UNREAD'] }), 1);
      await store.put(a, mirrorThread('t2', 900), 1);
      expect([...await store.unreadLabels(a, ['t1', 't2', 'nope'])]).toEqual([['t1', [['INBOX', 'UNREAD']]]]);
      expect((await store.unreadLabels(b, ['t1'])).size).toBe(0);
      expect((await store.unreadLabels(a, [])).size).toBe(0);
    });

    it('stores full bodies and unavailable markers, files with a size budget, and labels', async () => {
      const { store, a } = await ready();
      await store.put(a, mirrorThread('t1', 1000, { text: 'x'.repeat(200_000), attachment: 'big.pdf' }), 1);
      await store.put(a, mirrorThread('t2', 900, { state: 'unavailable', text: '' }), 1);
      expect((await store.thread(a, 't1'))!.messages[0]!.message.text).toHaveLength(200_000);
      expect((await store.thread(a, 't2'))!.messages[0]!.state).toBe('unavailable');
      expect(await store.counts(a)).toMatchObject({ bodiesUnavailable: 1 });
      expect(await store.threadOfMessage(a, 't1-m1')).toBe('t1');
      await store.putFile(a, 'm', 'one', Buffer.alloc(600), 1000);
      await store.putFile(a, 'm', 'two', Buffer.alloc(600), 1000);
      expect(await store.file(a, 'm', 'one')).toBeUndefined();
      expect((await store.file(a, 'm', 'two'))!.data).toHaveLength(600);
      await store.replaceLabels(a, [{ id: 'Label_1', name: 'Receipts', type: 'user', unread: null, revision: 'x' }]);
      expect((await store.labels(a)).map(l => l.id)).toEqual(['Label_1']);
      await store.replaceLabels(a, []);
      expect(await store.labels(a)).toEqual([]);
    });

    it('evicts attachment files least recently used first with no clock ties, always keeping the newest and each account\'s own', async () => {
      const { store, a, account } = await ready();
      const b = account();
      await store.init(b, freshState());
      await store.putFile(b, 'm', 'one', Buffer.alloc(600), 1000);
      // Consecutive writes land in the same millisecond; the newest must still win, however the ids sort.
      for (let round = 0; round < 25; round++) {
        await store.putFile(a, 'm', 'one', Buffer.alloc(600), 1000);
        await store.putFile(a, 'm', 'two', Buffer.alloc(600), 1000);
        expect(await store.file(a, 'm', 'one')).toBeUndefined();
        expect((await store.file(a, 'm', 'two'))!.data).toHaveLength(600);
        await store.putFile(a, 'm', 'two', Buffer.alloc(600), 1000);
        await store.putFile(a, 'm', 'one', Buffer.alloc(600), 1000);
        expect(await store.file(a, 'm', 'two')).toBeUndefined();
        expect((await store.file(a, 'm', 'one'))!.data).toHaveLength(600);
      }
      expect((await store.file(b, 'm', 'one'))!.data).toHaveLength(600);
      // A read counts as use, so the file just read survives and the untouched one goes.
      await store.putFile(a, 'm', 'a', Buffer.alloc(400), 1000);
      await store.putFile(a, 'm', 'b', Buffer.alloc(400), 1000);
      await store.file(a, 'm', 'a');
      await store.putFile(a, 'm', 'c', Buffer.alloc(400), 1000);
      expect(await store.file(a, 'm', 'b')).toBeUndefined();
      expect((await store.file(a, 'm', 'a'))!.data).toHaveLength(400);
      expect((await store.file(a, 'm', 'c'))!.data).toHaveLength(400);
    });

    it('lists drafts from the draft mapping and forgets them with their thread', async () => {
      const { store, a } = await ready();
      const t = mirrorThread('t1', 1000, { labels: ['DRAFT'] });
      t.messages[0]!.draft = { ...t.summary, draftId: undefined } as MailThread;
      await store.put(a, t, 1);
      await store.replaceDrafts(a, [{ draftId: 'd1', messageId: 't1-m1', threadId: 't1' }]);
      expect((await store.drafts(a, 10)).items.map(d => d.draftId)).toEqual(['d1']);
      await store.remove(a, 't1');
      expect((await store.drafts(a, 10)).items).toEqual([]);
    });
  });
}
