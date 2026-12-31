import { describe, expect, it } from 'vitest';
import { GoogleApiError } from './api-client.js';
import { createMailSync, draftsRead, freshState, type MailSyncOptions } from './mail-sync-engine.js';
import { memoryMailSyncStore } from './mail-sync-memory.js';
import { fakeGmail } from './mail-sync-testkit.js';
import { digest } from './mail-session.js';
import { createCooldown, createQuota } from './mail-throttle.js';

const owner = '11111111-1111-4111-8111-111111111111';
const account = digest('mail', owner, 'owner@example.org');

function setup(over: Partial<MailSyncOptions> = {}, gmail = fakeGmail()) {
  const store = memoryMailSyncStore();
  const clock = { now: 1_800_000_000_000 };
  const build = (extra: Partial<MailSyncOptions> = {}) => createMailSync({ owner, google: gmail.google, store, quota: createQuota(1e9, 1e9, 1e9), cooldown: createCooldown(owner),
    autoDrive: false, gapMs: 0, recent: 50, pageSize: 100, now: () => clock.now, random: () => 0.5, ...over, ...extra });
  const sync = build();
  /** Works until the engine has nothing left to do; a wait outcome stops the loop. */
  async function settle(engine = sync, options: { force?: boolean } = {}) {
    for (let i = 0; i < 400; i++) {
      const outcome = await engine.run(account, { force: options.force ?? false });
      if (outcome !== 'more') return outcome;
    }
    throw new Error('did not settle');
  }
  return { gmail, store, sync, build, clock, settle };
}

describe('mail sync engine', () => {
  it('reads recent threads first, then the whole history, with full bodies, labels, drafts and sent', async () => {
    const { gmail, store, sync, settle, clock } = setup();
    gmail.fill(120);
    gmail.send('sent1', { labels: ['SENT'], text: 'Outgoing words' });
    gmail.send('spam1', { labels: ['SPAM'] });
    gmail.send('trash1', { labels: ['TRASH'] });
    await sync.ensure(account);
    expect(await sync.run(account, { only: true })).toBe('more');
    expect((await sync.describe(account)).phase).toBe('recent');
    expect(await settle()).toBe('idle');
    clock.now += 11_000;
    const state = await sync.describe(account);
    expect(state).toMatchObject({ phase: 'idle', recentReady: true, historyComplete: true, counts: { threads: 123, bodiesPending: 0, bodiesUnavailable: 0 }, error: null });
    expect((await store.thread(account, 'sent1'))!.messages[0]!.message.text).toBe('Outgoing words');
    expect((await store.labels(account)).map(l => l.id)).toContain('Label_1');
    expect((await store.thread(account, 't0000'))!.messages[0]!.message.text).toContain('Hello number 0');
  });

  it('serves 1000 synchronized threads, 100 opens, a list and a search with zero Gmail calls', async () => {
    const { gmail, store, sync, settle } = setup();
    gmail.fill(1000);
    await sync.ensure(account);
    await settle();
    expect((await sync.describe(account)).counts.threads).toBe(1000);
    gmail.reset();
    const opened = await Promise.all(Array.from({ length: 100 }, (_, i) => store.thread(account, `t${String(i * 10).padStart(4, '0')}`)));
    expect(opened.every(t => t && t.messages[0]!.state === 'ready')).toBe(true);
    const page = await store.threads(account, { labels: ['INBOX'], notLabels: ['SPAM', 'TRASH'], terms: [], limit: 50 });
    expect(page.items).toHaveLength(50);
    const hits = await store.threads(account, { labels: [], notLabels: [], limit: 50, terms: [{ kind: 'x', token: 'invoice3', exact: false, not: false }] });
    expect(hits.items.length).toBeGreaterThan(0);
    expect(await sync.describe(account)).toMatchObject({ phase: 'idle' });
    expect(gmail.count()).toBe(0);
  });

  it('keeps the same revision Gmail-backed reads produce', async () => {
    const { gmail, store, sync, settle } = setup();
    gmail.send('t1', { text: 'Hello' });
    gmail.send('t1', { text: 'Second', labels: ['INBOX'] });
    await sync.ensure(account);
    await settle();
    const stored = (await store.thread(account, 't1'))!;
    const expected = digest(account, 't1', gmail.threads.get('t1')!.map(m => [m.id, String(m.historyId), [...m.labels].sort()]));
    expect(stored.summary.revision).toBe(expected);
    expect(stored.summary.count).toBe(2);
    gmail.relabel('t1', [], ['UNREAD']);
    const before = stored.summary.revision;
    await settle(sync, { force: true });
    const after = (await store.thread(account, 't1'))!;
    expect(after.summary.revision).not.toBe(before);
    expect(after.summary.unread).toBe(false);
  });

  it('follows Gmail through history: label change, new mail, delete, and reports each once in the change feed', async () => {
    const { gmail, store, sync, settle } = setup();
    gmail.fill(5);
    await sync.ensure(account);
    await settle();
    const start = await store.state(account);
    gmail.relabel('t0001', ['STARRED'], []);
    gmail.send('t0002', { text: 'A reply' });
    gmail.send('brandnew', { subject: 'Hello new' });
    gmail.drop('t0003');
    expect(await settle(sync, { force: true })).toBe('idle');
    expect((await store.thread(account, 't0001'))!.summary.labelIds).toContain('STARRED');
    expect((await store.thread(account, 't0002'))!.summary.count).toBe(2);
    expect(await store.thread(account, 'brandnew')).toBeDefined();
    expect(await store.thread(account, 't0003')).toBeUndefined();
    const feed = await store.changes(account, start!.generation, start!.seq, 100);
    expect(feed.reset).toBe(false);
    expect([...feed.changed].sort()).toEqual(['brandnew', 't0001', 't0002']);
    expect(feed.removed).toEqual(['t0003']);
  });

  it('still re-reads the draft list by polling after a batch that failed once a draft was stored', async () => {
    const { gmail, store, sync, settle, clock } = setup();
    gmail.draft('s:-1234567890123456789', 'd1');
    await sync.ensure(account);
    await settle();
    const saved = gmail.draft('s:-1234567890123456789', 'd1', { text: 'Saved on another device' });
    gmail.send('t2');
    const original = gmail.call.getMockImplementation()!;
    gmail.call.mockImplementation(async (path, options) => {
      if (path.startsWith('/threads/t2')) throw new GoogleApiError('unavailable');
      return original(path, options);
    });
    clock.now += 6000;
    expect(await sync.run(account)).toBe('wait');
    expect(draftsRead((await store.state(account))!)).toBe(false);
    gmail.call.mockImplementation(original);
    clock.now += 60_000;
    await settle();
    expect((await store.drafts(account, 10)).items).toMatchObject([{ messageId: saved.id }]);
  });

  it('reads the drafts again after a full refresh pruned mail Gmail still has, also when a restart interrupted it', async () => {
    const { gmail, store, sync, build, settle, clock } = setup();
    gmail.draft('s:-1234567890123456789', 'd-old');
    gmail.fill(99);
    gmail.draft('s:1234567890123456789', 'd-new');
    await sync.ensure(account);
    await settle();
    let cut = false;
    const original = gmail.call.getMockImplementation()!;
    gmail.call.mockImplementation(async (path, options) => {
      if (!cut && path.startsWith('/threads?') && path.includes('pageToken=')) { cut = true; gmail.discard('s:1234567890123456789'); }
      // Only the repair after pruning reads the skipped thread again, and it fails here.
      if (cut && path.startsWith('/threads/d-old')) throw new GoogleApiError('unavailable');
      return original(path, options);
    });
    expect(await sync.run(account, { scope: 'full', force: true })).toBe('wait');
    expect(await store.thread(account, 'd-old')).toBeUndefined();
    expect(draftsRead((await store.state(account))!)).toBe(false);
    gmail.call.mockImplementation(original);
    sync.stop();
    clock.now += 60_000;
    await settle(build());
    expect((await store.drafts(account, 10)).items.map(t => t.draftId)).toEqual(['s:-1234567890123456789']);
    expect(await store.state(account)).toMatchObject({ recovering: false, historyComplete: true });
    expect(draftsRead((await store.state(account))!)).toBe(true);
  });

  it('reads the draft list again for a mirror synced before drafts were reconciled, by polling after a restart', async () => {
    const { gmail, store, sync, build, settle, clock } = setup();
    gmail.draft('d1', 't1');
    gmail.draft('s:-1234567890123456789', 't2');
    await sync.ensure(account);
    await settle();
    const { streams } = (await store.state(account))!;
    await store.patch(account, { streams: { ...streams, drafts: { pageToken: null, done: true, count: 0 } } });
    await store.replaceDrafts(account, []);
    sync.stop();
    clock.now += 60_000;
    await settle(build());
    expect((await store.drafts(account, 10)).items).toHaveLength(2);
  });

  it('answers a read with one history call and no thread reads when nothing changed', async () => {
    const { gmail, sync, settle } = setup();
    gmail.fill(10);
    await sync.ensure(account);
    await settle();
    gmail.reset();
    await sync.run(account, { force: true, only: true });
    expect(gmail.count('threads')).toBe(0);
    expect(gmail.count('history')).toBe(1);
  });

  it('recovers from an expired history id by re-listing, and prunes what Gmail no longer has', async () => {
    const { gmail, store, sync, settle } = setup();
    gmail.fill(8);
    await sync.ensure(account);
    await settle();
    const start = (await store.state(account))!;
    gmail.drop('t0002');
    gmail.send('after', { text: 'new while expired' });
    gmail.skip(5);
    gmail.expireHistory(true);
    await sync.run(account, { force: true, only: true });
    expect((await sync.describe(account)).phase).toBe('recovering');
    gmail.expireHistory(false);
    expect(await settle(sync, { force: true })).toBe('idle');
    expect(await sync.describe(account)).toMatchObject({ phase: 'idle', historyComplete: true, counts: { threads: 8 } });
    expect(await store.thread(account, 't0002')).toBeUndefined();
    expect(await store.thread(account, 'after')).toBeDefined();
    const feed = await store.changes(account, start.generation, start.seq, 100);
    expect(feed.reset).toBe(false);
    expect(feed.removed).toContain('t0002');
  });

  it('survives a restart and keeps serving the mirror while Gmail is unreachable', async () => {
    const { gmail, store, build } = setup();
    gmail.fill(30);
    const first = build();
    await first.ensure(account);
    for (let i = 0; i < 50 && (await first.run(account)) === 'more'; i++);
    first.stop();
    gmail.fail(() => new GoogleApiError('uncertain'));
    gmail.reset();
    const second = build();
    await second.resume();
    expect(await second.describe(account)).toMatchObject({ phase: 'idle', counts: { threads: 30 }, historyComplete: true });
    expect((await store.thread(account, 't0001'))!.messages[0]!.state).toBe('ready');
    expect(await second.run(account, { force: true })).toBe('wait');
    expect(await second.describe(account)).toMatchObject({ phase: 'error', error: 'unavailable', counts: { threads: 30 } });
    expect(await store.threads(account, { labels: [], notLabels: [], terms: [], limit: 10 })).toMatchObject({ items: expect.any(Array) });
  });

  it('does not storm Gmail: failures back off, a refresh inside the wait costs nothing, and a 429 honours Retry-After', async () => {
    const { gmail, store, sync, clock } = setup();
    gmail.fill(5);
    await sync.ensure(account);
    gmail.fail(() => new GoogleApiError('uncertain'));
    gmail.reset();
    expect(await sync.run(account)).toBe('wait');
    const firstCalls = gmail.count();
    expect(firstCalls).toBeLessThanOrEqual(2);
    for (let i = 0; i < 20; i++) expect(await sync.run(account, { force: true })).toBe('wait');
    expect(gmail.count()).toBe(firstCalls);
    const one = await store.state(account);
    expect(one!.failures).toBe(1);
    clock.now += 6000;
    await sync.run(account);
    expect((await store.state(account))!.failures).toBe(2);
    const wait = Date.parse((await store.state(account))!.nextAttemptAt!) - clock.now;
    expect(wait).toBeGreaterThanOrEqual(9000);
    const error = new GoogleApiError('throttled');
    Object.assign(error, { retryAfterSeconds: 120 });
    gmail.fail(() => error);
    clock.now += 60_000;
    await sync.run(account);
    expect(Date.parse((await store.state(account))!.nextAttemptAt!) - clock.now).toBeGreaterThanOrEqual(60_000);
  });

  it('runs one worker per account, even for concurrent triggers', async () => {
    const { gmail, sync } = setup();
    gmail.fill(20);
    await sync.ensure(account);
    await Promise.all(Array.from({ length: 10 }, () => sync.run(account, { only: true })));
    expect(gmail.count('profile')).toBeLessThanOrEqual(2);
  });

  it('stays inside its own quota lane and reports a pause instead of calling Gmail past it', async () => {
    const { gmail, sync } = setup({ quota: createQuota(100, 100, 100) });
    gmail.fill(30);
    await sync.ensure(account);
    for (let i = 0; i < 20; i++) await sync.run(account, { force: true });
    expect(gmail.count()).toBeLessThan(40);
    expect((await sync.describe(account)).phase).toBe('paused');
  });

  it('mirrors a thread whose sender cannot be parsed as an unknown sender and keeps syncing the rest', async () => {
    const skipped: string[] = [];
    const { gmail, store, sync, settle } = setup({ onSkip: (_a, id, code) => skipped.push(`${id}:${code}`) });
    gmail.fill(4);
    gmail.send('weird', { from: 'not an address at all', to: 'owner@example.org' });
    await sync.ensure(account);
    expect(await settle()).toBe('idle');
    expect(skipped).toEqual([]);
    expect((await sync.describe(account)).counts.threads).toBe(5);
    const opened = (await store.thread(account, 'weird'))!;
    expect(opened.summary.from).toEqual({ email: '', unknown: true, name: 'not an address at all' });
    expect(opened.messages[0]!.message.from).toEqual({ email: '', unknown: true, name: 'not an address at all' });
    expect(opened.messages[0]!.message.text).toContain('Body of');
    expect(opened.needsReply).toBe(false);
  });

  it('remembers a thread it could not read, reads it again only when Gmail reports a change, and forgets it once it reads', async () => {
    const skipped: string[] = [];
    const { gmail, store, sync, settle } = setup({ onSkip: (_a, id, code) => skipped.push(`${id}:${code}`) });
    gmail.fill(3);
    gmail.send('broken');
    gmail.corrupt('broken');
    await sync.ensure(account);
    expect(await settle()).toBe('idle');
    expect(skipped).toHaveLength(1);
    expect((await store.state(account))!.skipped).toEqual(['broken']);
    expect(await store.thread(account, 'broken')).toBeUndefined();

    // Later polls and a Refresh of recent mail do not read it again.
    gmail.reset();
    await sync.refresh(account, 'recent');
    await settle(sync, { force: true });
    expect(gmail.calls).not.toContain('threads/broken');
    expect(skipped).toHaveLength(1);

    // A change Gmail reports for it is one read; still unreadable stays remembered, readable clears it.
    gmail.relabel('broken', ['Label_1']);
    await sync.refresh(account, 'changes');
    await settle(sync, { force: true });
    expect(gmail.calls.filter(c => c === 'threads/broken')).toHaveLength(1);
    expect((await store.state(account))!.skipped).toEqual(['broken']);
    gmail.mend('broken');
    gmail.relabel('broken', [], ['Label_1']);
    await sync.refresh(account, 'changes');
    await settle(sync, { force: true });
    expect((await store.state(account))!.skipped).toEqual([]);
    expect((await store.thread(account, 'broken'))!.messages).toHaveLength(1);
  });

  it('keeps accounts apart: a mirror for another mailbox is rejected and nothing is read for it', async () => {
    const { gmail, store, sync } = setup();
    const foreign = digest('mail', owner, 'someone-else@example.org');
    gmail.fill(3);
    await store.init(foreign, freshState());
    expect(await sync.run(foreign)).toBe('wait');
    expect(await sync.describe(foreign)).toMatchObject({ error: 'account_changed', counts: { threads: 0 } });
  });

  it('keeps every readable message when one body is damaged, marks only lossy damage unavailable and never retries it', async () => {
    const skipped: string[] = [];
    const { gmail, store, sync, build, settle } = setup({ onSkip: (_a, id, code) => skipped.push(`${id}:${code}`) });
    gmail.fill(3);
    gmail.send('alt', { text: 'cut plain', html: '<p>whole html</p>', damage: 'text' });
    gmail.send('lost', { damage: 'both', html: '<p>cut</p>' });
    gmail.send('part', { text: 'first half', damage: 'second' });
    gmail.send('mixed', { text: 'fine' });
    gmail.send('mixed', { text: 'cut', damage: 'text' });
    await sync.ensure(account);
    expect(await settle()).toBe('idle');
    expect(skipped).toEqual([]);
    const read = async (id: string) => (await store.thread(account, id))!.messages;
    const [alt] = await read('alt');
    expect(alt).toMatchObject({ state: 'ready', message: { contentGap: { status: 'alternative' } } });
    expect(alt!.message.text).toContain('whole html');
    const [lost] = await read('lost');
    expect(lost).toMatchObject({ state: 'unavailable', message: { text: '', contentGap: { status: 'unavailable' } } });
    expect(lost!.message.from.email).toBe('friend@example.org');
    const [part] = await read('part');
    expect(part).toMatchObject({ state: 'unavailable', message: { text: 'first half', contentGap: { status: 'partial' } } });
    expect((await read('mixed')).map(m => m.state)).toEqual(['ready', 'unavailable']);
    expect((await sync.describe(account)).counts).toMatchObject({ threads: 7, bodiesUnavailable: 3 });

    // The same Gmail revision is never read again: not by later sweeps, not by a restart, not while other threads change.
    sync.stop();
    gmail.fill(1, 'new');
    gmail.reset();
    const restarted = build();
    await restarted.resume();
    for (let i = 0; i < 5; i++) {
      await restarted.run(account, { force: true });
      gmail.relabel(`t000${i % 3}`, ['STARRED']);
      await settle(restarted, { force: true });
    }
    for (const id of ['lost', 'part', 'mixed', 'alt']) expect(gmail.calls.filter(c => c === `threads/${id}` || c.startsWith('messages')), id).toEqual([]);
    expect((await sync.describe(account)).counts.bodiesUnavailable).toBe(3);
    restarted.stop();

    // A new revision of the message is read once, and a fixed body becomes ready.
    gmail.threads.get('lost')![0]!.damage = undefined;
    gmail.relabel('lost', ['STARRED']);
    gmail.reset();
    const again = build();
    await again.resume();
    await settle(again, { force: true });
    expect(gmail.calls.filter(c => c.startsWith('messages') || c === 'threads/lost').length).toBeGreaterThan(0);
    expect((await read('lost'))[0]!.state).toBe('ready');
  });

  it('does not store a body as unavailable when Gmail fails while reading it, so a later sweep reads it', async () => {
    const { gmail, store, sync, clock } = setup();
    gmail.send('t1', { text: 'later' });
    await sync.ensure(account);
    gmail.fail(() => new GoogleApiError('uncertain'));
    expect(await sync.run(account, { force: true })).toBe('wait');
    expect(await store.thread(account, 't1')).toBeUndefined();
    gmail.fail(undefined);
    clock.now += 10 * 60_000;
    for (let i = 0; i < 20 && (await sync.run(account)) === 'more'; i++);
    expect((await store.thread(account, 't1'))!.messages[0]).toMatchObject({ state: 'ready' });
  });

  it('revalidates a truncated body only on an explicit refresh, in bounded steps, never on poll or open', async () => {
    const { gmail, store, sync, clock, settle } = setup();
    gmail.send('cut', { text: 'transient', damage: 'text' });
    gmail.send('ok', { text: 'fine' });
    await sync.ensure(account);
    await settle();
    const body = async () => (await store.thread(account, 'cut'))!.messages[0]!;
    expect(await body()).toMatchObject({ state: 'unavailable' });

    // Gmail now serves the whole part at the same revision. Polls, opens and plain forced refreshes do not look again.
    gmail.threads.get('cut')![0]!.damage = undefined;
    gmail.reset();
    for (let i = 0; i < 3; i++) { clock.now += 6 * 60_000; await settle(sync, { force: true }); await store.thread(account, 'cut'); }
    expect(gmail.calls.filter(c => c.includes('cut') || c.startsWith('messages'))).toEqual([]);
    expect(await body()).toMatchObject({ state: 'unavailable' });

    // One explicit refresh reads the thread and the one message again, and the body becomes ready.
    gmail.reset();
    await sync.run(account, { scope: 'bodies', force: true, only: true });
    expect(gmail.count('threads/cut')).toBe(1);
    expect(gmail.calls.filter(c => c.startsWith('messages')).length).toBe(1);
    expect(gmail.count('threads/ok')).toBe(0);
    expect(await body()).toMatchObject({ state: 'ready' });
    expect((await body()).message.text).toBe('transient');
    expect((await body()).message.contentGap).toBeUndefined();
    const state = (await store.state(account))!;
    expect((await store.changes(account, state.generation, 0, 50)).changed).toContain('cut');

    // Nothing left to recover: a later refresh makes no Gmail read for bodies.
    gmail.reset();
    clock.now += 2 * 60_000;
    await sync.run(account, { scope: 'bodies', force: true, only: true });
    expect(gmail.count('threads/cut') + gmail.count('messages')).toBe(0);
  });

  it('does not turn Refresh into a retry loop when the part stays cut or Gmail fails', async () => {
    const { gmail, store, sync, clock, settle } = setup();
    gmail.send('cut', { text: 'still cut', damage: 'text' });
    await sync.ensure(account);
    await settle();
    const reads = () => gmail.calls.filter(c => c === 'threads/cut' || c.startsWith('messages')).length;

    gmail.reset();
    await sync.run(account, { scope: 'bodies', force: true, only: true });
    expect(reads()).toBe(2);
    expect((await store.thread(account, 'cut'))!.messages[0]).toMatchObject({ state: 'unavailable' });

    // Repeated taps inside the minimum interval cost nothing.
    gmail.reset();
    for (let i = 0; i < 5; i++) { clock.now += 5_000; await sync.run(account, { scope: 'bodies', force: true, only: true }); }
    expect(reads()).toBe(0);

    // After the interval it looks once more and still keeps the damage visible, without being skipped or stored as ready.
    clock.now += 60_000;
    await sync.run(account, { scope: 'bodies', force: true, only: true });
    expect(reads()).toBe(2);
    expect((await store.thread(account, 'cut'))!.messages[0]).toMatchObject({ state: 'unavailable' });

    // A Gmail failure while revalidating leaves the stored body untouched and backs off.
    clock.now += 60_000;
    gmail.fail(() => new GoogleApiError('uncertain'));
    expect(await sync.run(account, { scope: 'bodies', force: true, only: true })).toBe('wait');
    gmail.fail(undefined);
    expect((await store.thread(account, 'cut'))!.messages[0]).toMatchObject({ state: 'unavailable' });
    expect((await sync.describe(account)).nextAttemptAt).not.toBeNull();
  });

  it('refreshes the open thread on request, even one outside the newest 20, and says whether it was refreshed, still incomplete or deferred', async () => {
    const { gmail, store, sync, clock, settle } = setup();
    for (let i = 0; i < 25; i++) gmail.send(`t${String(i).padStart(2, '0')}`, { text: `body ${i}`, damage: 'text' });
    gmail.send('whole', { text: 'fine' });
    await sync.ensure(account);
    await settle();
    const reads = (id: string) => gmail.calls.filter(c => c === `threads/${id}` || c.startsWith('messages')).length;
    const cut = async (id: string) => (await store.thread(account, id))!.messages.every(m => m.state === 'unavailable');

    // The batch refresh reaches only the newest 20, so the oldest thread is out of its reach.
    expect((await store.recoverable(account, 20)).map(r => r.id)).not.toContain('t00');
    gmail.threads.get('t00')![0]!.damage = undefined;
    gmail.reset();
    expect(await sync.refreshBodies(account, 't00')).toEqual({ threadId: 't00', result: 'refreshed' });
    expect(gmail.calls.filter(c => c.startsWith('threads/') && c !== 'threads/t00')).toEqual([]);
    expect(reads('t00')).toBe(2);
    expect((await store.thread(account, 't00'))!.messages[0]).toMatchObject({ state: 'ready' });
    expect(await cut('t01')).toBe(true);

    // Nothing cut short: no Gmail read. A thread the mirror lacks is not synced, never guessed.
    gmail.reset();
    expect(await sync.refreshBodies(account, 'whole')).toEqual({ threadId: 'whole', result: 'complete' });
    await expect(sync.refreshBodies(account, 'nope')).rejects.toMatchObject({ code: 404, reason: 'not_synced' });
    expect(gmail.count()).toBe(0);

    // Gmail still serves it cut short: reported, kept visible, and not read again inside the minute (any tap, any thread already read).
    gmail.reset();
    expect(await sync.refreshBodies(account, 't01')).toEqual({ threadId: 't01', result: 'still_incomplete' });
    expect(reads('t01')).toBe(2);
    gmail.reset();
    for (let i = 0; i < 4; i++) {
      clock.now += 5_000;
      expect(await sync.refreshBodies(account, 't01')).toMatchObject({ threadId: 't01', result: 'deferred', retryAfterSeconds: expect.any(Number) });
    }
    expect(gmail.count()).toBe(0);
    expect(await cut('t01')).toBe(true);

    // Account backoff after a Gmail failure is kept: deferred, with the wait, and no further read until it ends.
    clock.now += 60_000;
    gmail.fail(() => new GoogleApiError('uncertain'));
    expect(await sync.refreshBodies(account, 't02')).toMatchObject({ result: 'deferred' });
    gmail.fail(undefined);
    gmail.reset();
    const backoff = await sync.refreshBodies(account, 't03');
    expect(backoff).toMatchObject({ result: 'deferred' });
    expect(backoff.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(gmail.count()).toBe(0);
    expect(await cut('t02')).toBe(true);
    clock.now += 20 * 60_000;
    expect(await sync.refreshBodies(account, 't03')).toEqual({ threadId: 't03', result: 'still_incomplete' });
  });
});
