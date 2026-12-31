import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mailPageSchema, mailSyncChangesQuerySchema, mailSyncChangesSchema, mailSyncDetailSchema, mailSyncPageSchema, mailSyncRefreshedSchema, mailSyncStateSchema } from '@jarvis/contracts';
import { loadConfig } from '../config.js';
import { createMailModule } from './mail-routes.js';
import { createGoogleModule } from './tools.js';
import { createMailSyncModule, type MailSyncModuleOptions } from './mail-sync-routes.js';
import { syncCursor } from './mail-sync-engine.js';
import { createGoogleApiClient, GoogleApiError } from './api-client.js';
import { createGoogleTokenProvider } from './oauth.js';
import { memoryMailSyncStore } from './mail-sync-memory.js';
import { fakeGmail } from './mail-sync-testkit.js';
import { digest } from './mail-session.js';
import { createCooldown, createQuota } from './mail-throttle.js';
import type { MailStore } from './mail-store.js';

const owner = randomUUID();
const email = 'owner@example.org';
const account = digest('mail', owner, email);
const headers = { 'x-jarvis-mail-account': account };

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(apps.splice(0).map(app => app.close())); });

async function setup(over: Partial<MailSyncModuleOptions> = {}, bound = true, live = false) {
  const gmail = fakeGmail(email);
  const store = memoryMailSyncStore();
  const sent: string[] = [];
  const owned = new Set([account]);
  const accounts = { ownsAccount: async (id: string, a: string) => bound && id === owner && owned.has(a),
    source: async () => undefined, claim: async () => undefined } as unknown as MailStore;
  const mirror = createMailSyncModule({ google: gmail.google, store, accounts, quota: createQuota(1e9, 1e9, 1e9), cooldown: createCooldown(owner),
    engine: { autoDrive: false, gapMs: 0, recent: 30 }, ...over });
  const app = Fastify();
  apps.push(app);
  app.decorate('ownerObjectId', owner);
  app.addHook('onRequest', async req => { if (!req.headers.anonymous) req.principal = { objectId: req.headers.foreign ? randomUUID() : owner } as never; });
  mirror.module.registerServices!(app);
  app.register(mirror.module.registerRoutes);
  if (live) app.register(createMailModule(gmail.google, accounts, false, undefined, { readGapMs: 0 }).registerRoutes);
  await app.ready();
  const refresh = () => app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'full' } });
  const settle = async () => {
    for (let i = 0; i < 100; i++) {
      await refresh();
      if (mailSyncStateSchema.parse((await app.inject({ url: '/mail/sync/state', headers })).json()).historyComplete) return;
    }
    throw new Error('did not sync');
  };
  return { app, gmail, store, accounts, owned, mirror, refresh, settle, sent };
}

describe('Mail mirror routes', () => {
  it('serves owner-only, account-scoped reads and refuses everyone else', async () => {
    const { app, gmail } = await setup();
    gmail.fill(3);
    const urls = ['/mail/sync/state', '/mail/sync/threads?folder=inbox&limit=10', '/mail/sync/home?filter=all&limit=10', '/mail/sync/labels', '/mail/sync/changes?cursor=x'];
    for (const url of urls) {
      expect((await app.inject({ url, headers: { ...headers, anonymous: '1' } })).statusCode, url).toBe(401);
      expect((await app.inject({ url, headers: { ...headers, foreign: '1' } })).statusCode, url).toBe(401);
      expect((await app.inject({ url })).statusCode, url).toBe(400);
      expect((await app.inject({ url, headers: { 'x-jarvis-mail-account': digest('mail', owner, 'other@example.org') } })).statusCode, url).toBe(409);
    }
    expect((await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers: { ...headers, foreign: '1' }, payload: {} })).statusCode).toBe(401);
    expect(gmail.count()).toBe(0);
  });

  it('refuses an account the owner has not bound, without reading Gmail', async () => {
    const { app, gmail } = await setup({}, false);
    const reply = await app.inject({ url: '/mail/sync/threads?folder=inbox', headers });
    expect(reply.statusCode).toBe(409);
    expect(reply.json().error).toBe('account_changed');
    expect(gmail.count()).toBe(0);
  });

  it('pages a synchronized mailbox through the same shapes as Gmail, with zero Gmail calls', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(120);
    await settle();
    gmail.reset();
    const state = mailSyncStateSchema.parse((await app.inject({ url: '/mail/sync/state', headers })).json());
    expect(state).toMatchObject({ phase: 'idle', historyComplete: true, counts: { threads: 120 } });
    const seen: string[] = [];
    let next: string | null = null;
    for (let i = 0; i < 10; i++) {
      const reply = await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=50' + (next ? '&cursor=' + encodeURIComponent(next) : ''), headers });
      const page = mailSyncPageSchema.parse(reply.json());
      expect(page).toMatchObject({ source: 'mirror', stale: false, complete: true });
      seen.push(...page.items.map(t => t.threadId));
      next = page.nextCursor;
      if (!next) break;
    }
    expect(new Set(seen).size).toBe(120);
    expect(seen[0]).toBe('t0119');
    const search = mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&q=' + encodeURIComponent('invoice7 is:unread has:attachment OR larger:5M'), headers })).json());
    expect(search.items).toHaveLength(0);
    expect(search.unsupported).toEqual(expect.arrayContaining(['OR', 'larger:5M']));
    const hits = mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&q=' + encodeURIComponent('invoice7 is:unread'), headers })).json());
    expect(hits.items.length).toBe(12);
    expect((await app.inject({ url: '/mail/sync/home?filter=unread&limit=5', headers })).json().items).toHaveLength(5);
    expect(gmail.count()).toBe(0);
  });

  it('refuses a page cursor that belongs to another query', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(10);
    await settle();
    const first = (await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=3', headers })).json();
    const other = await app.inject({ url: '/mail/sync/threads?folder=sent&limit=3&cursor=' + encodeURIComponent(first.nextCursor), headers });
    expect(other.statusCode).toBe(409);
    expect(other.json().error).toBe('stale_cursor');
  });

  it('opens 100 threads with full bodies from the mirror and never calls Gmail', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(100);
    await settle();
    gmail.reset();
    for (let i = 0; i < 100; i++) {
      const reply = await app.inject({ url: `/mail/sync/threads/t${String(i).padStart(4, '0')}`, headers });
      expect(reply.statusCode).toBe(200);
      const detail = mailSyncDetailSchema.parse(reply.json());
      expect(detail.messages[0]!.text).toContain(`Hello number ${i}`);
      expect(detail.bodyStates).toEqual([{ messageId: detail.messages[0]!.messageId, state: 'ready' }]);
    }
    expect(gmail.count()).toBe(0);
  });

  it('tells a thread that is not mirrored yet from one that is gone', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(2);
    await app.inject({ url: '/mail/sync/state', headers });
    const early = await app.inject({ url: '/mail/sync/threads/unknown', headers });
    expect(early.statusCode).toBe(404);
    expect(early.json().error).toBe('not_synced');
    await settle();
    const done = await app.inject({ url: '/mail/sync/threads/unknown', headers });
    expect(done.statusCode).toBe(404);
    expect(done.json().error).toBe('missing');
  });

  it('never calls an unreadable or not yet re-read thread missing, and says the listing is not complete while one is left out', async () => {
    const { app, gmail, store, settle } = await setup();
    gmail.fill(3);
    gmail.send('broken');
    gmail.corrupt('broken');
    await settle();
    gmail.reset();
    const unreadable = await app.inject({ url: '/mail/sync/threads/broken', headers });
    expect(unreadable.statusCode).toBe(404);
    expect(unreadable.json().error).toBe('not_synced');
    expect((await app.inject({ url: '/mail/sync/threads/unknown', headers })).json().error).toBe('missing');
    const page = mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=10', headers })).json());
    expect(page).toMatchObject({ complete: false, stale: false });
    expect(page.items.map(t => t.threadId)).not.toContain('broken');

    // A thread the history named but the mirror has not re-read yet is not final either.
    await store.patch(account, { skipped: [], pending: ['later'] });
    expect((await app.inject({ url: '/mail/sync/threads/later', headers })).json().error).toBe('not_synced');
    expect(mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=10', headers })).json()).complete).toBe(false);

    // Once nothing is left out, "missing" and "complete" hold again.
    await store.patch(account, { pending: [] });
    expect((await app.inject({ url: '/mail/sync/threads/later', headers })).json().error).toBe('missing');
    expect(mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=10', headers })).json()).complete).toBe(true);
    expect(gmail.count()).toBe(0);
  });

  it('lists what changed since a cursor, and asks for a reset when the cursor is stale or foreign', async () => {
    const { app, gmail, settle, mirror } = await setup();
    gmail.fill(5);
    await settle();
    const start = (await app.inject({ url: '/mail/sync/state', headers })).json().syncCursor as string;
    gmail.send('t0001', { text: 'again' });
    gmail.drop('t0004');
    await mirror.afterWrite(account);
    const reply = await app.inject({ url: '/mail/sync/changes?cursor=' + encodeURIComponent(start), headers });
    const feed = mailSyncChangesSchema.parse(reply.json());
    expect(feed).toMatchObject({ changedThreadIds: ['t0001'], removedThreadIds: ['t0004'], resetRequired: false, hasMore: false, phase: 'idle' });
    const again = mailSyncChangesSchema.parse((await app.inject({ url: '/mail/sync/changes?cursor=' + encodeURIComponent(feed.syncCursor), headers })).json());
    expect(again).toMatchObject({ changedThreadIds: [], removedThreadIds: [] });
    const foreign = await app.inject({ url: '/mail/sync/changes?cursor=' + encodeURIComponent(start), headers: { 'x-jarvis-mail-account': digest('mail', owner, 'x@example.org') } });
    expect(foreign.statusCode).toBe(409);
    expect((await app.inject({ url: '/mail/sync/changes?cursor=garbage', headers })).statusCode).toBe(409);
  });

  it('reads an attachment from Gmail once, keeps it, and serves every later open from the store', async () => {
    const { app, gmail, settle } = await setup();
    gmail.send('t1', { file: { name: 'contract.pdf', data: 'PDF-BYTES' } });
    await settle();
    const detail = mailSyncDetailSchema.parse((await app.inject({ url: '/mail/sync/threads/t1', headers })).json());
    const message = detail.messages[0]!;
    const attachment = message.attachments[0]!;
    expect(attachment).toMatchObject({ name: 'contract.pdf' });
    gmail.reset();
    const url = `/mail/sync/messages/${message.messageId}/attachments/${attachment.id}`;
    const first = await app.inject({ url, headers });
    expect(first.statusCode).toBe(200);
    expect(first.body).toBe('PDF-BYTES');
    expect(first.headers['content-disposition']).toContain('contract.pdf');
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    expect(gmail.count()).toBeGreaterThan(0);
    gmail.reset();
    for (let i = 0; i < 5; i++) expect((await app.inject({ url, headers })).body).toBe('PDF-BYTES');
    expect(gmail.count()).toBe(0);
    expect((await app.inject({ url: `/mail/sync/messages/${message.messageId}/attachments/nope`, headers })).statusCode).toBe(404);
    expect((await app.inject({ url, headers: { ...headers, foreign: '1' } })).statusCode).toBe(401);
  });

  it('keeps serving the mirror, marked stale, while Gmail is down', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(10);
    await settle();
    gmail.fail(() => new (class extends Error { kind = 'uncertain'; })());
    await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'changes' } });
    const page = mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=5', headers })).json());
    expect(page.items).toHaveLength(5);
  });

  it('answers a Gmail push only when a verifier is supplied, and says the same for any address', async () => {
    const without = await setup();
    expect((await without.app.inject({ method: 'POST', url: '/mail/sync/notifications', payload: { emailAddress: email, historyId: '1' } })).statusCode).toBe(404);
    const verify = vi.fn(async (req: { headers: Record<string, unknown> }) => req.headers.authorization === 'Bearer ok');
    const { app, gmail, settle } = await setup({ verifyNotification: verify });
    gmail.fill(2);
    await settle();
    const post = (authorization: string, address: string) => app.inject({ method: 'POST', url: '/mail/sync/notifications', headers: { authorization, anonymous: '1' }, payload: { emailAddress: address, historyId: '9' } });
    expect((await post('Bearer no', email)).statusCode).toBe(401);
    const known = await post('Bearer ok', email);
    const unknown = await post('Bearer ok', 'nobody@example.org');
    expect(known.statusCode).toBe(200);
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toEqual(known.json());
  });

  it('exposes the same mirror to in-process consumers through the pinned app.mailSync port, with zero Gmail calls', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(3);
    gmail.send('d1', { text: 'half-written invoice', labels: ['DRAFT'] });
    await settle();
    gmail.reset();
    const port = app.mailSync!;
    const state = mailSyncStateSchema.parse(await port.state());
    expect(state).toMatchObject({ accountId: account, recentReady: true, historyComplete: true });
    const page = mailSyncPageSchema.parse(await port.threads(account, { folder: 'inbox', limit: 10 } as never));
    expect(page).toMatchObject({ source: 'mirror', complete: true, stale: false, unsupported: [] });
    expect(page.items).toHaveLength(3);
    const route = mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=10', headers })).json());
    expect(page).toEqual(route);
    const detail = mailSyncDetailSchema.parse(await port.thread(account, page.items[0]!.threadId));
    expect(detail.bodyStates.every(s => s.state === 'ready')).toBe(true);
    // A search never claims exhaustive free text, and drafts are searched like any other folder instead of being listed whole.
    expect(mailSyncPageSchema.parse(await port.threads(account, { folder: 'inbox', q: 'hello', limit: 10 } as never)).complete).toBe(false);
    const drafts = mailSyncPageSchema.parse(await port.threads(account, { folder: 'drafts', q: 'subject:d1', limit: 10 } as never));
    expect(drafts.items.map(t => t.threadId)).toEqual(['d1']);
    expect(mailSyncPageSchema.parse(await port.threads(account, { folder: 'drafts', q: 'subject:nothing', limit: 10 } as never)).items).toEqual([]);
    expect(gmail.count()).toBe(0);
  });

  it('rejects port reads for an account the owner does not hold, a thread the mirror lacks and a cancelled caller', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(2);
    await settle();
    const port = app.mailSync!;
    const other = digest('mail', owner, 'other@example.org');
    await expect(port.threads(other, { folder: 'inbox', limit: 10 } as never)).rejects.toMatchObject({ reason: 'account_changed' });
    await expect(port.thread(other, 't0000')).rejects.toMatchObject({ reason: 'account_changed' });
    await expect(port.thread(account, 'nope')).rejects.toMatchObject({ code: 404 });
    await expect(port.threads(account, { folder: 'inbox', limit: 99_999 } as never)).rejects.toMatchObject({ reason: 'invalid_request' });
    await expect(port.state(AbortSignal.abort())).rejects.toBeDefined();
    const unbound = await setup({}, false);
    await expect(unbound.app.mailSync!.state()).rejects.toMatchObject({ reason: 'not_synced' });
  });

  it('pins reads to the linked mailbox: an offline switch from A to B never serves the still-fresh mirror of A', async () => {
    const { app, gmail, owned, settle } = await setup();
    gmail.fill(3);
    await settle();
    gmail.reset();
    const port = app.mailSync!;
    expect(mailSyncStateSchema.parse(await port.state())).toMatchObject({ accountId: account, recentReady: true, phase: 'idle' });
    expect(gmail.count()).toBe(0);

    // The owner links another Google account. A's mirror just synced and still looks fresh, and nothing has re-synced it yet.
    const second = 'second@example.org';
    const b = digest('mail', owner, second);
    owned.add(b);
    gmail.link(second);
    await expect(port.state()).rejects.toMatchObject({ reason: 'not_synced' });
    await expect(port.threads(account, { folder: 'inbox', limit: 10 } as never)).rejects.toMatchObject({ reason: 'account_changed' });
    await expect(port.thread(account, 't0000')).rejects.toMatchObject({ reason: 'account_changed' });
    expect((await app.inject({ url: '/mail/sync/threads?folder=inbox', headers })).json()).toMatchObject({ error: 'account_changed' });
    expect((await app.inject({ url: '/mail/sync/threads/t0000', headers })).statusCode).toBe(409);
    // The switch cost one profile call, then B is known without more.
    expect(gmail.count('profile')).toBe(1);
    gmail.reset();
    await expect(port.state()).rejects.toMatchObject({ reason: 'not_synced' });
    expect(gmail.count('profile')).toBe(0);

    // B mirrors its own mailbox, and every reader now sees B only.
    gmail.fill(2, 'b');
    const headersB = { 'x-jarvis-mail-account': b };
    for (let i = 0; i < 100; i++) {
      await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers: headersB, payload: { scope: 'full' } });
      if (mailSyncStateSchema.parse((await app.inject({ url: '/mail/sync/state', headers: headersB })).json()).historyComplete) break;
    }
    expect(mailSyncStateSchema.parse(await port.state())).toMatchObject({ accountId: b, historyComplete: true });
    const page = mailSyncPageSchema.parse(await port.threads(b, { folder: 'inbox', limit: 10 } as never));
    expect(page.items.map(t => t.threadId).sort()).toEqual(['b0000', 'b0001']);
    await expect(port.threads(account, { folder: 'inbox', limit: 10 } as never)).rejects.toMatchObject({ reason: 'account_changed' });
  });

  it('stops serving a mirror when the link is removed, and serves the last linked mailbox stale while Google cannot be reached', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(2);
    await settle();
    const port = app.mailSync!;
    const read = () => app.inject({ url: '/mail/sync/threads?folder=inbox', headers });

    gmail.offline();
    expect(mailSyncStateSchema.parse(await port.state()).accountId).toBe(account);
    expect((await read()).statusCode).toBe(200);

    gmail.disconnect();
    await expect(port.state()).rejects.toMatchObject({ reason: 'reconnect' });
    await expect(port.threads(account, { folder: 'inbox', limit: 10 } as never)).rejects.toMatchObject({ reason: 'reconnect' });
    expect((await read()).json()).toMatchObject({ error: 'reconnect' });

    // Reconnecting the same account over a new grant is confirmed again with one profile call.
    gmail.online();
    gmail.reset();
    gmail.link(email, 'grant-new');
    gmail.fill(2);
    expect(mailSyncStateSchema.parse(await port.state()).accountId).toBe(account);
    expect(gmail.count('profile')).toBe(1);
  });

  it('after a cold restart with Google unreachable answers 503 unavailable instead of trusting the owner binding or an old header', async () => {
    const before = await setup();
    before.gmail.fill(2);
    await before.settle();
    // A new process: the persisted mirror and the owner binding are there, nothing is pinned or confirmed, and Google cannot be reached.
    const { app, gmail } = await setup({ store: before.store });
    gmail.offline();
    gmail.reset();
    const port = app.mailSync!;
    await expect(port.state()).rejects.toMatchObject({ code: 503, reason: 'unavailable' });
    await expect(port.threads(account, { folder: 'inbox', limit: 10 } as never)).rejects.toMatchObject({ code: 503, reason: 'unavailable' });
    await expect(port.thread(account, 't0000')).rejects.toMatchObject({ code: 503, reason: 'unavailable' });
    for (const url of ['/mail/sync/state', '/mail/sync/threads?folder=inbox', '/mail/sync/home?filter=all', '/mail/sync/threads/t0000', '/mail/sync/labels', '/mail/sync/changes?cursor=x']) {
      const reply = await app.inject({ url, headers });
      expect([url, reply.statusCode, reply.json().error]).toEqual([url, 503, 'unavailable']);
    }
    expect((await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'bodies' } })).statusCode).toBe(503);
    expect(gmail.count('threads') + gmail.count('messages')).toBe(0);

    // Once Google answers, the linked mailbox is confirmed and served again.
    gmail.online();
    expect((await app.inject({ url: '/mail/sync/state', headers })).statusCode).toBe(200);
    expect(mailSyncStateSchema.parse(await port.state()).accountId).toBe(account);
  });

  it('with the real token cache, sees a relink or a revoked grant only when the cached access token refreshes', async () => {
    const clock = { now: 1_800_000_000_000 };
    let refreshToken = 'refresh-token-a';
    let network: 'ok' | 'down' | 'invalid_grant' = 'ok';
    let refreshes = 0;
    let revoked = 0;
    const tokens = createGoogleTokenProvider({
      getCredentials: async () => ({ clientId: 'fixture-client', clientSecret: 'fixture-secret', refreshToken }),
      onInvalidGrant: async () => { revoked++; },
      now: () => clock.now,
      fetch: async () => {
        refreshes++;
        if (network === 'down') throw new TypeError('offline');
        if (network === 'invalid_grant') return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return Response.json({ access_token: 'access-' + refreshes, expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.modify' });
      },
    });
    const real = createGoogleApiClient({ tokens, fetch: async () => { throw new Error('Gmail is served by the fake'); } });
    const { app, gmail, owned, settle } = await setup();
    // The session identity (grant and token generation) comes from the real provider; the mailbox it reads is the fake Gmail.
    const fake = gmail.google.openGmailSession!;
    gmail.google.openGmailSession = async signal => {
      const session = await real.openGmailSession!(signal);
      return { ...await fake(signal), grantKey: session.grantKey, cacheKey: session.cacheKey };
    };
    gmail.fill(2);
    await settle();
    const port = app.mailSync!;
    const minutes = (n: number) => { clock.now += n * 60_000; };
    const inbox = { folder: 'inbox', limit: 10 } as never;
    expect(refreshes).toBe(1);

    // Within the hour the cached token answers: a network outage is not noticed, and neither is a relink.
    network = 'down';
    minutes(30);
    const second = 'second@example.org';
    const b = digest('mail', owner, second);
    owned.add(b);
    gmail.link(second);
    refreshToken = 'refresh-token-b';
    gmail.reset();
    expect(mailSyncStateSchema.parse(await port.state()).accountId).toBe(account);
    expect(mailSyncPageSchema.parse(await port.threads(account, inbox)).items).toHaveLength(2);
    expect((await app.inject({ url: '/mail/sync/threads?folder=inbox', headers })).statusCode).toBe(200);
    expect([refreshes, gmail.count('profile')]).toEqual([1, 0]);

    // The cached token ends: the new grant is read, B is confirmed with one profile call and A is no longer served.
    network = 'ok';
    minutes(31);
    await expect(port.state()).rejects.toMatchObject({ reason: 'not_synced' });
    await expect(port.threads(account, inbox)).rejects.toMatchObject({ reason: 'account_changed' });
    expect((await app.inject({ url: '/mail/sync/threads?folder=inbox', headers })).json()).toMatchObject({ error: 'account_changed' });
    expect([refreshes, gmail.count('profile')]).toEqual([2, 1]);

    // Google refuses the stored token on the next refresh: reconnect, the grant is reported once, and no mirror is served.
    network = 'invalid_grant';
    minutes(61);
    await expect(port.state()).rejects.toMatchObject({ reason: 'reconnect' });
    expect((await app.inject({ url: '/mail/sync/threads?folder=inbox', headers: { 'x-jarvis-mail-account': b } })).json()).toMatchObject({ error: 'reconnect' });
    expect(revoked).toBeGreaterThanOrEqual(1);

    // A refresh that cannot reach Google confirms nothing, so after a disconnect nothing is served either.
    network = 'down';
    await expect(port.state()).rejects.toMatchObject({ code: 503, reason: 'unavailable' });
    expect((await app.inject({ url: '/mail/sync/state', headers: { 'x-jarvis-mail-account': b } })).statusCode).toBe(503);

    // Reconnecting reads the new grant and confirms B again.
    network = 'ok';
    expect((await app.inject({ url: '/mail/sync/state', headers: { 'x-jarvis-mail-account': b } })).statusCode).toBe(200);
  });

  it('serves a thread with a damaged body: the readable messages stay, bodyStates agree with contentGap and the mirror says why', async () => {
    const { app, gmail, settle } = await setup();
    gmail.send('t1', { text: 'whole first message' });
    gmail.send('t1', { text: 'cut', damage: 'text' });
    gmail.send('t1', { text: 'plain', html: '<p>rich</p>', damage: 'text' });
    await settle();
    const detail = mailSyncDetailSchema.parse((await app.inject({ url: '/mail/sync/threads/t1', headers })).json());
    expect(detail.bodyStates.map(s => s.state)).toEqual(['ready', 'unavailable', 'ready']);
    expect(detail.messages.map(m => m.contentGap?.status)).toEqual([undefined, 'unavailable', 'alternative']);
    expect(detail.messages[0]!.text).toBe('whole first message');
    expect(detail.messages[1]!.from.email).toBe('friend@example.org');
  });

  it('lets an explicit refresh recover a truncated body and leaves opens to the mirror', async () => {
    const { app, gmail, settle } = await setup();
    gmail.send('t1', { text: 'was cut', damage: 'text' });
    await settle();
    const detail = async () => mailSyncDetailSchema.parse((await app.inject({ url: '/mail/sync/threads/t1', headers })).json());
    expect((await detail()).bodyStates[0]!.state).toBe('unavailable');
    gmail.threads.get('t1')![0]!.damage = undefined;
    gmail.reset();
    for (let i = 0; i < 3; i++) await detail();
    expect(gmail.count()).toBe(0);
    const bad = await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'everything' } });
    expect(bad.statusCode).toBe(400);
    const res = await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'bodies' } });
    expect(res.statusCode).toBe(200);
    const after = await detail();
    expect(after.bodyStates[0]!.state).toBe('ready');
    expect(after.messages[0]!.text).toBe('was cut');
    expect(after.messages[0]!.contentGap).toBeUndefined();
  });

  it('refreshes one named thread in the authorized account and reports the result in the body, not the status', async () => {
    const { app, gmail, settle } = await setup();
    for (let i = 0; i < 22; i++) gmail.send(`t${String(i).padStart(2, '0')}`, { text: `was cut ${i}`, damage: 'text' });
    await settle();
    gmail.threads.get('t00')![0]!.damage = undefined;
    const refresh = (payload: unknown, h: Record<string, string> = headers) => app.inject({ method: 'POST', url: '/mail/sync/refresh', headers: h, payload });
    const other = { 'x-jarvis-mail-account': digest('mail', owner, 'other@example.org') };
    expect((await refresh({ scope: 'bodies', threadId: 't00' }, other)).statusCode).toBe(409);
    expect((await refresh({ scope: 'full', threadId: 't00' })).statusCode).toBe(400);
    expect((await refresh({ scope: 'bodies', threadId: 'nope' })).json()).toMatchObject({ error: 'not_synced' });
    gmail.reset();
    const ok = await refresh({ scope: 'bodies', threadId: 't00' });
    expect(ok.statusCode).toBe(200);
    expect(mailSyncRefreshedSchema.parse(ok.json()).bodies).toEqual({ threadId: 't00', result: 'refreshed' });
    expect(gmail.calls.filter(c => c.startsWith('threads/') && c !== 'threads/t00')).toEqual([]);
    expect(mailSyncDetailSchema.parse((await app.inject({ url: '/mail/sync/threads/t00', headers })).json()).bodyStates[0]!.state).toBe('ready');
    const again = mailSyncRefreshedSchema.parse((await refresh({ scope: 'bodies', threadId: 't01' })).json());
    expect(again.bodies).toEqual({ threadId: 't01', result: 'still_incomplete' });
    const soon = await refresh({ scope: 'bodies', threadId: 't01' });
    expect(soon.statusCode).toBe(200);
    expect(mailSyncRefreshedSchema.parse(soon.json()).bodies).toMatchObject({ result: 'deferred', retryAfterSeconds: expect.any(Number) });
    // Existing callers: no threadId, no `bodies` in the answer.
    expect(Object.keys((await refresh({ scope: 'changes' })).json())).toEqual(['state']);
  });

  it('keeps the mirror cursor opaque and valid for the strict schemas, and reports one list snapshot on every page', async () => {
    const { app, gmail, settle, mirror } = await setup();
    gmail.fill(10);
    await settle();
    const get = async (url: string) => (await app.inject({ url, headers })).json();
    const state = mailSyncStateSchema.parse(await get('/mail/sync/state'));
    expect(mailSyncChangesQuerySchema.parse({ cursor: state.syncCursor, limit: 50 })).toBeTruthy();
    expect(state.syncCursor).toMatch(/^[\w-]+$/);
    const first = mailSyncPageSchema.parse(await get('/mail/sync/threads?folder=inbox&limit=3'));
    expect(first.syncCursor).toBe(state.syncCursor);
    gmail.send('t0001', { text: 'arrives between pages' });
    await mirror.afterWrite(account);
    const second = mailSyncPageSchema.parse(await get('/mail/sync/threads?folder=inbox&limit=3&cursor=' + encodeURIComponent(first.nextCursor!)));
    // The snapshot did not move, so changes since it still include the thread that changed after the first page.
    expect(second.syncCursor).toBe(first.syncCursor);
    expect(mailSyncPageSchema.parse(await get('/mail/sync/threads?folder=inbox&limit=3')).syncCursor).not.toBe(first.syncCursor);
    const feed = mailSyncChangesSchema.parse(await get('/mail/sync/changes?cursor=' + encodeURIComponent(second.syncCursor!)));
    expect(feed.changedThreadIds).toEqual(['t0001']);
  });

  it('asks for a relist when the cursor is ahead of the mirror, and a fresh list gives a usable cursor', async () => {
    const { app, gmail, settle } = await setup();
    gmail.fill(4);
    await settle();
    const ahead = syncCursor(account, 1, 99_999);
    const reply = mailSyncChangesSchema.parse((await app.inject({ url: '/mail/sync/changes?cursor=' + encodeURIComponent(ahead), headers })).json());
    expect(reply).toMatchObject({ resetRequired: true, changedThreadIds: [], removedThreadIds: [] });
    const relist = mailSyncPageSchema.parse((await app.inject({ url: '/mail/sync/threads?folder=inbox&limit=10', headers })).json());
    const feed = mailSyncChangesSchema.parse((await app.inject({ url: '/mail/sync/changes?cursor=' + encodeURIComponent(relist.syncCursor!), headers })).json());
    expect(feed).toMatchObject({ resetRequired: false, changedThreadIds: [], hasMore: false });
    const oldGeneration = syncCursor(account, 7, 0);
    expect(mailSyncChangesSchema.parse((await app.inject({ url: '/mail/sync/changes?cursor=' + encodeURIComponent(oldGeneration), headers })).json()).resetRequired).toBe(true);
  });

  it('never calls a search exhaustive when text is bounded, a term is unsupported, bodies are missing or the mirror is behind', async () => {
    const { app, gmail, settle, store } = await setup();
    gmail.fill(6);
    await settle();
    const complete = async (q: string, folder = 'inbox') =>
      mailSyncPageSchema.parse((await app.inject({ url: `/mail/sync/threads?folder=${folder}&q=${encodeURIComponent(q)}`, headers })).json()).complete;
    expect(await complete('is:unread')).toBe(true);
    expect(await complete('has:attachment')).toBe(true);
    expect(await complete('invoice7')).toBe(false);
    expect(await complete('is:unread larger:5M')).toBe(false);
    const counts = vi.spyOn(store, 'counts');
    counts.mockResolvedValue({ threads: 6, messages: 6, bodiesUnavailable: 2, files: 0 });
    expect(await complete('has:attachment')).toBe(false);
    expect(await complete('is:unread')).toBe(true);
    counts.mockRestore();
  });

  it('follows a Gmail push with one history read and no thread listing', async () => {
    const verify = vi.fn(async () => true);
    const { app, gmail, settle } = await setup({ verifyNotification: verify });
    gmail.fill(3);
    await settle();
    gmail.send('t0000', { text: 'pushed' });
    gmail.reset();
    expect((await app.inject({ method: 'POST', url: '/mail/sync/notifications', headers: { anonymous: '1' }, payload: { emailAddress: email, historyId: '9' } })).statusCode).toBe(200);
    await vi.waitFor(async () => {
      const detail = mailSyncDetailSchema.parse((await app.inject({ url: '/mail/sync/threads/t0000', headers })).json());
      expect(detail.messages.at(-1)!.text).toBe('pushed');
    });
    expect(gmail.count('history')).toBeGreaterThan(0);
    expect(gmail.count('threads')).toBe(1);
  });
});

describe('drafts changed in the provider app', () => {
  // The shape Gmail gives drafts saved by some mail apps.
  const reply = 's:1234567890123456789';
  const solo = 's:-1234567890123456789';
  async function mailbox(over: Partial<MailSyncModuleOptions> = {}) {
    const world = await setup(over, true, true);
    world.gmail.send('t1', { text: 'Question' });
    world.gmail.draft(reply, 't1', { text: 'My answer' });
    world.gmail.draft(solo, 'd2', { text: 'Standalone' });
    await world.settle();
    const get = (url: string) => world.app.inject({ url, headers });
    const live = async () => mailPageSchema.parse((await get('/mail/threads?folder=drafts')).json());
    const mirrored = async () => mailSyncPageSchema.parse((await get('/mail/sync/threads?folder=drafts')).json());
    const change = () => world.app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'changes' } });
    const open = (draftId: string) => get('/mail/drafts/' + encodeURIComponent(draftId));
    return { ...world, get, live, mirrored, change, open };
  }
  const ids = (page: { items: { draftId?: string | undefined }[] }) => page.items.map(t => t.draftId);

  it('lists, pages and opens drafts whose Gmail id holds a colon, for the owner only', async () => {
    const { app, gmail, get, open } = await mailbox();
    for (const path of ['/mail/threads', '/mail/sync/threads']) {
      const first = await get(path + '?folder=drafts&limit=1');
      expect(first.statusCode, path).toBe(200);
      const second = await get(path + '?folder=drafts&limit=1&cursor=' + encodeURIComponent(first.json().nextCursor));
      expect([...ids(first.json()), ...ids(second.json())], path).toEqual([solo, reply]);
    }
    for (const id of [reply, solo]) {
      const opened = await open(id);
      expect(opened.statusCode).toBe(200);
      expect(opened.json().draftId).toBe(id);
    }
    expect(gmail.calls).toContain('drafts/' + encodeURIComponent(solo));
    expect((await get('/mail/drafts/' + solo)).json().draftId).toBe(solo);
    // Only draft ids may hold a colon, and only in Gmail's `s:` shape.
    for (const url of ['/mail/threads/s%3A1', '/mail/sync/threads/s%3A1', '/mail/sync/threads?folder=label&labelId=s%3A1', '/mail/drafts/s%3Aabc', '/mail/drafts/a%2Fb']) {
      expect((await get(url)).statusCode, url).toBe(400);
    }
    gmail.reset();
    for (const url of ['/mail/threads?folder=drafts', '/mail/sync/threads?folder=drafts', '/mail/drafts/' + encodeURIComponent(solo)]) {
      expect((await app.inject({ url, headers: { ...headers, foreign: '1' } })).statusCode, url).toBe(401);
      expect((await app.inject({ url, headers: { 'x-jarvis-mail-account': digest('mail', owner, 'other@example.org') } })).statusCode, url).toBe(409);
    }
    expect(gmail.count('drafts')).toBe(0);
  });

  it('drops a discarded draft on refresh, keeps the survivor and confirms an empty folder after the last one', async () => {
    const { gmail, get, live, mirrored, change, open } = await mailbox();
    gmail.discard(reply);
    await change();
    expect(ids(await live())).toEqual([solo]);
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo }], complete: true, stale: false });
    expect((await open(solo)).statusCode).toBe(200);
    expect((await open(reply)).json()).toMatchObject({ error: 'missing' });
    // The conversation that held the discarded reply stays, without a draft marker.
    const thread = mailSyncDetailSchema.parse((await get('/mail/sync/threads/t1')).json());
    expect(thread.thread).toMatchObject({ count: 1 });
    expect(thread.thread.labelIds).not.toContain('DRAFT');
    gmail.discard(solo);
    await change();
    expect((await live()).items).toEqual([]);
    expect(await mirrored()).toMatchObject({ items: [], complete: true, stale: false });
  });

  it('shows a draft saved again in the provider after one refresh, never a confirmed empty folder', async () => {
    const { gmail, mirrored, change } = await mailbox();
    gmail.discard(reply);
    const saved = gmail.draft(solo, 'd2', { text: 'Edited in Gmail' });
    await change();
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo, messageId: saved.id }], complete: true });
  });

  it('takes a draft another mail app moved to the Bin out of Drafts, its Inbox conversation and reopening', async () => {
    const { gmail, get, live, mirrored, change, open } = await mailbox();
    const draft = gmail.threads.get('t1')!.find(m => m.labels.includes('DRAFT'))!;
    gmail.relabel('t1', ['TRASH'], [], draft.id);
    await change();
    expect(ids(await live())).toEqual([solo]);
    expect(ids(await mirrored())).toEqual([solo]);
    for (const path of ['/mail/threads', '/mail/sync/threads']) {
      const row = (await get(path + '?folder=inbox')).json().items.find((t: { threadId: string }) => t.threadId === 't1');
      expect(row, path).toMatchObject({ count: 1, snippet: 'Question' });
      expect(row.labelIds, path).not.toContain('DRAFT');
      expect(row.labelIds, path).not.toContain('TRASH');
    }
    for (const path of ['/mail/threads/t1', '/mail/sync/threads/t1']) {
      const detail = (await get(path)).json();
      expect(detail.messages.map((m: { text: string }) => m.text), path).toEqual(['Question']);
      expect(detail.thread.count, path).toBe(1);
    }
    expect((await open(reply)).json()).toMatchObject({ error: 'missing' });
    // The Bin still lists both, and a conversation that is only the binned draft stays readable there.
    gmail.relabel('d2', ['TRASH']);
    await change();
    expect((await get('/mail/sync/threads?folder=trash')).json().items.map((t: { threadId: string }) => t.threadId)).toEqual(['d2', 't1']);
    expect((await get('/mail/sync/threads/d2')).json().messages).toHaveLength(1);
    expect((await mirrored()).items).toEqual([]);
  });

  it('drops a discarded reply even when a later read of the conversation keeps its history position', async () => {
    const { gmail, get, change } = await mailbox();
    gmail.relabel('t1', [], ['UNREAD'], gmail.threads.get('t1')![0]!.id);
    await change();
    gmail.discard(reply);
    await change();
    const detail = mailSyncDetailSchema.parse((await get('/mail/sync/threads/t1')).json());
    expect(detail.thread).toMatchObject({ count: 1 });
    expect(detail.thread.labelIds).not.toContain('DRAFT');
  });

  it('drops a mirrored draft Gmail no longer lists, also when its history was already read', async () => {
    const { gmail, get, mirrored, change } = await mailbox();
    gmail.threads.set('t1', gmail.threads.get('t1')!.filter(m => !m.labels.includes('DRAFT')));
    gmail.threads.delete('d2');
    await change();
    expect(await mirrored()).toMatchObject({ items: [], complete: true });
    const thread = mailSyncDetailSchema.parse((await get('/mail/sync/threads/t1')).json());
    expect(thread.thread.labelIds).not.toContain('DRAFT');
    expect((await get('/mail/sync/threads/d2')).statusCode).toBe(404);
  });

  it('serves no cached row or conversation with a draft that was discarded without moving the history position', async () => {
    const { gmail, get } = await mailbox();
    const row = async () => (await get('/mail/threads?folder=inbox')).json().items.find((t: { threadId: string }) => t.threadId === 't1');
    const shown = async () => (await get('/mail/threads/t1')).json().messages.length;
    expect(await row()).toMatchObject({ count: 2 });
    expect(await shown()).toBe(2);
    gmail.discardKeepingHistory(reply);
    expect(await row()).toMatchObject({ count: 1 });
    expect((await row()).labelIds).not.toContain('DRAFT');
    expect(await shown()).toBe(1);
  });

  it('keeps repairing silently removed drafts past one batch before calling the folder whole', async () => {
    const { gmail, store, get, mirrored, change, settle } = await mailbox();
    for (let i = 0; i < 25; i++) { gmail.send(`s${i}`); gmail.draft(`d-${i}`, `s${i}`); }
    await settle();
    expect(await store.drafts(account, 100)).toMatchObject({ items: { length: 27 } });
    for (const [id, messages] of gmail.threads) {
      const left = messages.filter(m => !m.labels.includes('DRAFT'));
      if (left.length) gmail.threads.set(id, left); else gmail.threads.delete(id);
    }
    await change();
    expect(await mirrored()).toMatchObject({ items: [], complete: true, stale: false });
    for (const id of ['t1', 's0', 's24']) expect((await get('/mail/sync/threads/' + id)).json().thread.labelIds, id).not.toContain('DRAFT');
  });

  it('sees a draft binned without any history position moving', async () => {
    const { gmail, get, mirrored, change } = await mailbox();
    gmail.threads.get('t1')!.find(m => m.labels.includes('DRAFT'))!.labels = ['DRAFT', 'TRASH'];
    await change();
    expect(ids(await mirrored())).toEqual([solo]);
    const detail = (await get('/mail/sync/threads/t1')).json();
    expect(detail.thread).toMatchObject({ count: 1 });
    expect(detail.thread.labelIds).not.toContain('DRAFT');
  });

  it('never reports a provider outage as an empty folder, and recovers afterwards', async () => {
    let now = 1_800_000_000_000;
    const { gmail, get, mirrored, change } = await mailbox({ engine: { autoDrive: false, gapMs: 0, recent: 30, now: () => now, random: () => 0.5 } });
    gmail.discard(reply);
    gmail.discard(solo);
    gmail.fail(() => new GoogleApiError('unavailable'));
    await change();
    const direct = await get('/mail/threads?folder=drafts');
    expect(direct.statusCode).toBe(503);
    expect(direct.json().error).toBe('unavailable');
    const stale = await mirrored();
    expect(stale.items).toHaveLength(2);
    expect(stale).toMatchObject({ stale: true, complete: false });
    gmail.fail(undefined);
    now += 60_000;
    await change();
    expect(await mirrored()).toMatchObject({ items: [], stale: false, complete: true });
  });

  /** Runs `before` ahead of every Gmail call and `after` on its answer; returns the undo. */
  function intercept(gmail: ReturnType<typeof fakeGmail>, before: (path: string) => unknown,
    after: (path: string, answer: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>> = (_path, answer) => answer) {
    const original = gmail.call.getMockImplementation()!;
    gmail.call.mockImplementation(async (path, options) => { await before(path); return after(path, await original(path, options)); });
    return () => { gmail.call.mockImplementation(original); };
  }
  const listing = (path: string) => path.startsWith('/drafts?');
  /** Past any backoff, for the engine and the throttle pause alike. */
  const later = () => vi.setSystemTime(Date.now() + 16 * 60_000);

  it.each([
    ['an unrelated thread of the same batch fails', (path: string) => { if (path.startsWith('/threads/t3')) throw new GoogleApiError('unavailable'); }],
    ['the draft list is throttled', (path: string) => { if (listing(path)) throw new GoogleApiError('throttled'); }],
  ])('never claims the folder is whole when %s, and recovers on a refresh after the wait', async (_name, failure) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { gmail, mirrored, change } = await mailbox();
    gmail.discard(reply);
    const saved = gmail.draft(solo, 'd2', { text: 'Saved on another device' });
    gmail.send('t3');
    const restore = intercept(gmail, failure);
    await change();
    expect(await mirrored()).toMatchObject({ complete: false, stale: true });
    restore();
    later();
    await change();
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo, messageId: saved.id }], complete: true, stale: false });
  });

  it('says the folder is not whole while the draft list is being read', async () => {
    const { gmail, mirrored, change } = await mailbox();
    gmail.discard(reply);
    gmail.draft(solo, 'd2', { text: 'Saved on another device' });
    let release!: () => void, started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    intercept(gmail, async path => { if (listing(path)) { started(); await held; } });
    const running = change().then(response => response);
    await reading;
    expect(await mirrored()).toMatchObject({ complete: false, stale: true });
    release();
    await running;
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo }], complete: true, stale: false });
  });

  it('reads a draft saved again while the list was read, and stops after one retry', async () => {
    const { gmail, mirrored, change } = await mailbox();
    gmail.discard(reply);
    gmail.draft(solo, 'd2', { text: 'Saved on another device' });
    let again: { id: string } | undefined;
    let restore = intercept(gmail, path => { if (listing(path)) again ??= gmail.draft(solo, 'd2', { text: 'And once more' }); });
    await change();
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo, messageId: again!.id }], complete: true, stale: false });
    restore();
    // Saved again during every read: two list reads, then the folder stays unconfirmed until the next refresh.
    restore = intercept(gmail, path => { if (listing(path)) gmail.draft(solo, 'd2', { text: 'Still typing' }); });
    gmail.reset();
    await change();
    expect(gmail.calls.filter(call => call === 'drafts')).toHaveLength(2);
    expect(await mirrored()).toMatchObject({ complete: false });
    restore();
    await change();
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo }], complete: true, stale: false });
  });

  it.each([
    ['names a draft without its message', (answer: Record<string, unknown>) => ({ ...answer, drafts: [...answer.drafts as unknown[] ?? [], { id: 's:9' }] })],
    ['has more pages than are read', (answer: Record<string, unknown>) => ({ ...answer, nextPageToken: '999' })],
    // The fake's first message is the received one in t1, which has no draft details to show.
    ['names a message that cannot be shown as a draft', (answer: Record<string, unknown>) => ({ ...answer, drafts: [...answer.drafts as unknown[] ?? [], { id: 's:9', message: { id: 'm1', threadId: 't1' } }] })],
  ])('does not call the folder whole when Gmail\'s list %s', async (_name, cut) => {
    const { gmail, mirrored, change } = await mailbox();
    const restore = intercept(gmail, () => undefined, (path, answer) => listing(path) ? cut(answer) : answer);
    await change();
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo }, { draftId: reply }], complete: false, stale: false });
    restore();
    await change();
    expect(await mirrored()).toMatchObject({ complete: true, stale: false });
  });

  it('reads a listed draft whole when the mirror holds its message without draft details', async () => {
    const { store, mirrored, change } = await mailbox();
    const held = (await store.thread(account, 'd2'))!;
    delete held.messages[0]!.draft;
    await store.put(account, held, (await store.state(account))!.sweep);
    await change();
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo }, { draftId: reply }], complete: true, stale: false });
  });

  it('confirms nothing until the list covers a draft written while it was being read', async () => {
    const { gmail, mirrored, change, mirror } = await mailbox();
    gmail.discard(reply);
    gmail.discard(solo);
    await change();
    let release!: () => void, started!: () => void, first = true;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    // Gmail answered "no drafts" before the save; the answer arrives after it.
    intercept(gmail, () => undefined, async (path, answer) => { if (listing(path) && first) { first = false; started(); await held; } return answer; });
    const running = change().then(response => response);
    await reading;
    gmail.draft(solo, 'd2', { text: 'Written during the read' });
    const written = mirror.afterWrite(account);
    expect(await mirrored()).toMatchObject({ complete: false, stale: true });
    release();
    await Promise.all([running, written]);
    expect(await mirrored()).toMatchObject({ items: [{ draftId: solo }], complete: true, stale: false });
  });

  /** Every page of the mirrored folder, as a client walks it. */
  async function everyDraft(get: Awaited<ReturnType<typeof mailbox>>['get']) {
    const found: (string | undefined)[] = [];
    let cursor = '', complete = true;
    do {
      const page = mailSyncPageSchema.parse((await get('/mail/sync/threads?folder=drafts&limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''))).json());
      found.push(...ids(page));
      complete &&= page.complete && !page.stale;
      cursor = page.nextCursor ?? '';
    } while (cursor);
    return { found: found.sort(), complete };
  }

  it.each([['once', 1], ['on every read', 99]])('does not confirm a draft list that shifted between its pages %s', async (_name, times) => {
    const { gmail, get, change } = await mailbox();
    for (let i = 0; i < 148; i++) gmail.draft(`r${i}`, `n${i}`);
    await change();
    const kept = [reply, solo, ...Array.from({ length: 148 }, (_, i) => `r${i}`)];
    expect(await everyDraft(get)).toEqual({ found: [...kept].sort(), complete: true });
    let cuts = 0;
    // The newest draft is discarded after the first page was read, so an older one slides off the second.
    const restore = intercept(gmail, path => {
      if (!listing(path) || !path.includes('pageToken=') || cuts >= times) return;
      const newest = `r${147 - cuts++}`;
      gmail.discard(newest);
      kept.splice(kept.indexOf(newest), 1);
    });
    await change();
    if (times === 1) expect(await everyDraft(get)).toEqual({ found: [...kept].sort(), complete: true });
    else {
      expect((await everyDraft(get)).complete).toBe(false);
      restore();
      await change();
      expect(await everyDraft(get)).toEqual({ found: [...kept].sort(), complete: true });
    }
  });

  it('refuses a page cursor once the draft list changed, and a fresh list shows every draft', async () => {
    const { gmail, get, change } = await mailbox();
    const first = (await get('/mail/sync/threads?folder=drafts&limit=1')).json();
    const next = () => get('/mail/sync/threads?folder=drafts&limit=1&cursor=' + encodeURIComponent(first.nextCursor));
    await change();
    expect(ids((await next()).json())).toEqual([reply]);
    gmail.draft(reply, 't1', { text: 'Now the newest' });
    await change();
    const stale = await next();
    expect([stale.statusCode, stale.json().error]).toEqual([409, 'stale_cursor']);
    expect(ids((await get('/mail/sync/threads?folder=drafts')).json())).toEqual([reply, solo]);
  });

  it('refuses a live drafts page after a draft vanished from an earlier page without any history', async () => {
    const { gmail, get } = await mailbox();
    gmail.send('t3');
    gmail.draft('d3', 't3');
    const page = async (cursor?: string) => get('/mail/threads?folder=drafts&limit=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    const first = (await page()).json();
    expect(ids(first)).toEqual(['d3']);
    expect(ids((await page(first.nextCursor)).json())).toEqual([solo]);
    gmail.threads.delete('t3');
    const stale = await page(first.nextCursor);
    expect([stale.statusCode, stale.json().error]).toEqual([409, 'stale_cursor']);
    expect(ids((await page()).json())).toEqual([solo]);
  });

  it('reads every listed draft the mirror lacks, past one batch, before calling the folder whole', async () => {
    const { gmail, store, mirrored, change, settle } = await mailbox();
    for (let i = 0; i < 25; i++) { gmail.send(`s${i}`); gmail.draft(`d-${i}`, `s${i}`); }
    await settle();
    for (let i = 0; i < 25; i++) await store.remove(account, `s${i}`);
    await change();
    expect(await store.drafts(account, 100)).toMatchObject({ items: { length: 27 } });
    expect(await mirrored()).toMatchObject({ complete: true, stale: false });
  });

  it('keeps a surviving draft that a full refresh skipped between thread pages', async () => {
    const { gmail, settle, refresh, get } = await setup({}, true, true).then(world =>
      ({ ...world, get: (url: string) => world.app.inject({ url, headers }) }));
    gmail.draft(solo, 'd-old', { text: 'Kept' });
    gmail.fill(99);
    gmail.draft(reply, 'd-new', { text: 'Discarded meanwhile' });
    await settle();
    let cut = false;
    // Discarding the newest thread after the first page shifts the oldest one out of the second.
    intercept(gmail, path => { if (!cut && path.startsWith('/threads?') && path.includes('pageToken=')) { cut = true; gmail.discard(reply); } });
    await refresh();
    expect(cut).toBe(true);
    expect(mailSyncPageSchema.parse((await get('/mail/sync/threads?folder=drafts')).json()))
      .toMatchObject({ items: [{ draftId: solo }], complete: true, stale: false });
  });

  it.each([[30, 61], [1, 3]])('refuses a later live page after the earlier ones shifted (%i per page, %i drafts)', async (limit, count) => {
    const { app, gmail } = await setup({}, true, true);
    const names = Array.from({ length: count }, (_, i) => `r${i}`);
    names.forEach((draftId, i) => gmail.draft(draftId, `n${i}`));
    const get = (query: string) => app.inject({ url: '/mail/threads?folder=drafts&' + query, headers });
    const first = (await get('limit=' + limit)).json();
    const second = (await get(`limit=${limit}&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
    const third = () => get(`limit=${limit}&cursor=${encodeURIComponent(second.nextCursor)}`);
    // Mail that leaves the drafts alone does not stop the paging.
    gmail.send('incoming');
    expect(ids((await third()).json())).toEqual(['r0']);
    // The newest is discarded and the oldest saved again: page two stays the same, but the oldest is now first.
    gmail.discard(names.at(-1)!);
    gmail.draft('r0', 'n0', { text: 'Saved on another device' });
    const moved = await third();
    expect([moved.statusCode, moved.json().error ?? ids(moved.json())]).toEqual([409, 'stale_cursor']);
    expect(ids((await get('limit=1')).json())).toEqual(['r0']);
  });

  it.each([
    ['the first draft was discarded', (gmail: ReturnType<typeof fakeGmail>) => { gmail.discard(solo); }, [reply]],
  ])('refuses a live page cursor once %s, checking only on a following page', async (_name, change, expected) => {
    const { gmail, get } = await mailbox();
    const page = (query: string) => get('/mail/threads?folder=drafts&' + query);
    const lists = () => gmail.calls.filter(call => call === 'drafts').length;
    gmail.reset();
    const first = (await page('limit=1')).json();
    expect(lists()).toBe(1);
    const follow = () => page('limit=1&cursor=' + encodeURIComponent(first.nextCursor));
    expect(ids((await follow()).json())).toEqual([reply]);
    const followed = lists();
    change(gmail);
    const moved = await follow();
    expect([moved.statusCode, moved.json().error ?? ids(moved.json())]).toEqual([409, 'stale_cursor']);
    // A first page reads the list once; a following page reads its own page, the page before it and the history since the first.
    expect([followed, gmail.calls.filter(call => call === 'history').length]).toEqual([3, 2]);
    expect(ids((await page('limit=10')).json())).toEqual(expected);
  });

  it('does not trust a mirror synced before the draft list was reconciled', async () => {
    const { store, mirrored } = await mailbox();
    // What the running service stores: listed, with no record of which changes the list covers.
    const { streams } = (await store.state(account))!;
    await store.patch(account, { streams: { ...streams, drafts: { pageToken: null, done: true, count: 0 } } });
    await store.replaceDrafts(account, []);
    expect(await mirrored()).toMatchObject({ items: [], complete: false, stale: true });
  });
});

describe('unread message counts', () => {
  const inboxUnread = [4, 3, 3, 2, 1];
  /** Five Inbox conversations holding 13 unread messages, and one read conversation. */
  function mailbox(gmail: ReturnType<typeof fakeGmail>) {
    inboxUnread.forEach((count, i) => { for (let m = 0; m < count; m++) gmail.send(`t${i + 1}`); });
    gmail.send('t6', { labels: ['INBOX'] });
  }
  async function direct() {
    const gmail = fakeGmail(email);
    const app = Fastify();
    apps.push(app);
    app.decorate('ownerObjectId', owner);
    app.addHook('onRequest', async req => { req.principal = { objectId: owner } as never; });
    app.register(createMailModule(gmail.google, undefined, false, undefined, { readGapMs: 0 }).registerRoutes);
    await app.ready();
    const get = async (url: string) => (await app.inject({ url, headers })).json();
    const counts = async () => Object.fromEntries((await get('/mail/labels')).labels.map((l: { id: string; unread: number | null }) => [l.id, l.unread]));
    const counted = () => gmail.calls.filter(c => c.startsWith('labels/')).sort();
    return { app, gmail, get, counts, counted };
  }
  const rows = (page: { items: { threadId: string; unread: boolean }[] }) => Object.fromEntries(page.items.map(t => [t.threadId, t.unread]));

  it('counts unread messages, not conversations or loaded rows, and keeps zero apart from unavailable', async () => {
    const { gmail, get, counts } = await direct();
    mailbox(gmail);
    const original = gmail.call.getMockImplementation()!;
    gmail.call.mockImplementation(async (path, options) => {
      if (path.startsWith('/labels/SENT')) throw new GoogleApiError('unavailable');
      return original(path, options);
    });
    expect(await counts()).toEqual({ INBOX: 13, SENT: null, Label_1: 0 });
    const seen: string[] = [];
    let cursor = '';
    do {
      const page = await get('/mail/threads?limit=2' + (cursor ? '&cursor=' + cursor : ''));
      seen.push(...page.items.map((t: { threadId: string }) => t.threadId));
      cursor = page.nextCursor ?? '';
    } while (cursor);
    expect(seen).toHaveLength(6);
  });

  it('reads Inbox and Spam from each label\'s unread message count, never from the list or a conversation count', async () => {
    const { gmail, counts } = await direct();
    gmail.labels.push({ id: 'SPAM', name: 'SPAM', type: 'system' });
    for (const label of gmail.labels) Object.assign(label, { threadsUnread: 98 });
    mailbox(gmail);
    gmail.send('junk', { labels: ['SPAM', 'UNREAD'] });
    gmail.send('junk', { labels: ['SPAM', 'UNREAD'] });
    const original = gmail.call.getMockImplementation()!;
    gmail.call.mockImplementation(async (path, options) => {
      const answer = await original(path, options);
      return path === '/labels' ? { labels: gmail.labels.map(label => ({ ...label, messagesUnread: 99 })) } : answer;
    });
    expect(await counts()).toEqual({ INBOX: 13, SPAM: 2, SENT: 0, Label_1: 0 });
  });

  it('reads folders again on every call but only the labels a change touched, however many labels there are', async () => {
    const { gmail, counts, counted } = await direct();
    gmail.labels.push(...Array.from({ length: 150 }, (_, i) => ({ id: `Label_x${i}`, name: `Label ${i}`, type: 'user' })));
    mailbox(gmail);
    expect(Object.values(await counts()).filter(n => n !== null)).toHaveLength(153);
    gmail.reset();
    expect(await counts()).toMatchObject({ INBOX: 13, Label_x149: 0 });
    expect(counted()).toEqual(['labels/INBOX', 'labels/SENT']);
    expect(gmail.count('history')).toBe(0);

    // Opened on the other device, then archived, then Undone.
    gmail.reset();
    gmail.relabel('t1', [], ['UNREAD']);
    expect(await counts()).toMatchObject({ INBOX: 9, Label_x149: 0 });
    expect(counted()).toEqual(['labels/INBOX', 'labels/SENT']);
    gmail.relabel('t2', [], ['INBOX']);
    expect((await counts()).INBOX).toBe(6);
    gmail.relabel('t2', ['INBOX']);
    expect((await counts()).INBOX).toBe(9);
    gmail.reset();
    gmail.send('t7', { labels: ['INBOX', 'UNREAD', 'Label_x7'] });
    expect(await counts()).toMatchObject({ INBOX: 10, Label_x7: 1 });
    expect(counted()).toEqual(['labels/INBOX', 'labels/Label_x7', 'labels/SENT']);
  });

  it('serves the labels without the counts Gmail throttled, then pauses as it asked', async () => {
    const { app, gmail } = await direct();
    mailbox(gmail);
    const original = gmail.call.getMockImplementation()!;
    gmail.call.mockImplementation(async (path, options) => {
      if (path.startsWith('/labels/')) throw new GoogleApiError('throttled', 429, undefined, 9);
      return original(path, options);
    });
    const first = await app.inject({ url: '/mail/labels', headers });
    expect(first.statusCode).toBe(200);
    expect(first.json().labels.map((l: { unread: unknown }) => l.unread)).toEqual([null, null, null]);
    const paused = await app.inject({ url: '/mail/labels', headers });
    expect(paused.statusCode).toBe(429);
    expect(paused.headers['retry-after']).toBe('9');
  });

  /** An Inbox conversation whose only unread messages are an archived and a trashed sibling. */
  function siblings(gmail: ReturnType<typeof fakeGmail>) {
    gmail.send('mixed', { labels: ['INBOX'] });
    gmail.send('mixed', { labels: ['INBOX'] });
    const newest = gmail.send('mixed', { labels: ['UNREAD', 'Label_1'] });
    gmail.send('binned', { labels: ['INBOX'] });
    gmail.send('binned', { labels: ['UNREAD', 'TRASH'] });
    gmail.send('fresh');
    return newest.id;
  }
  type Row = { threadId: string; unread: boolean; count: number; messageId: string; revision: string };
  /** The folder row says read, yet it still stands for the whole conversation the open view shows. */
  async function expectWholeThread(get: (url: string) => Promise<{ items: Row[] } & { thread: Row; messages: unknown[] }>, root: string, newest: string) {
    const row = (await get(`${root}?folder=inbox`)).items.find(t => t.threadId === 'mixed')!;
    const detail = await get(`${root}/mixed`);
    expect(row).toMatchObject({ unread: false, count: 3, messageId: newest });
    expect(detail.thread).toMatchObject({ unread: true, count: 3, messageId: newest, revision: row.revision });
    expect(detail.messages).toHaveLength(3);
  }

  it('marks a Gmail row unread only for a message in the listed folder, while the thread and its detail stay whole', async () => {
    const { gmail, get, counts } = await direct();
    const newest = siblings(gmail);
    expect((await counts()).INBOX).toBe(1);
    expect(rows(await get('/mail/threads'))).toEqual({ mixed: false, binned: false, fresh: true });
    expect(rows(await get('/mail/threads?q=is%3Aunread'))).toEqual({ fresh: true });
    expect(rows(await get('/mail/home?filter=unread'))).toEqual({ fresh: true });
    await expectWholeThread(get, '/mail/threads', newest);
    expect(rows(await get('/mail/threads?folder=label&labelId=Label_1')).mixed).toBe(true);
  });

  /** Conversations whose Archive or Waiting membership differs between a message and the whole conversation. */
  function mixedFolders(gmail: ReturnType<typeof fakeGmail>) {
    const mine = { from: `Dan <${email}>`, to: 'friend@example.org' };
    const archived = ['CATEGORY_PERSONAL'];
    // Replied to and archived; the friend's later answer is archived and unread.
    gmail.send('replied', { labels: archived });
    gmail.send('replied', { ...mine, labels: ['SENT'] });
    gmail.send('replied', { labels: ['UNREAD'] });
    // The only unread message is in the Inbox, or is Dan's own sent copy: neither is in Archive.
    gmail.send('split', { labels: archived });
    gmail.send('split');
    gmail.send('owncopy', { labels: archived });
    gmail.send('owncopy', { ...mine, labels: ['SENT', 'UNREAD'] });
    // Waiting on the friend: an earlier message is unread, or only a binned one is.
    gmail.send('waiting', { labels: ['UNREAD'] });
    gmail.send('waiting', { ...mine, labels: ['SENT'] });
    gmail.send('waitbin', { labels: ['UNREAD', 'TRASH'] });
    gmail.send('waitbin', { ...mine, labels: ['SENT'] });
  }

  it('scopes a Gmail Archive row to archived messages and a Waiting row to the conversation', async () => {
    const { gmail, get } = await direct();
    mixedFolders(gmail);
    // The fake lists every conversation outside Trash and Spam for Archive; real membership is Gmail's own search.
    expect(rows(await get('/mail/threads?folder=archive'))).toMatchObject({ replied: true, split: false, owncopy: false });
    expect(Object.keys(rows(await get('/mail/threads?folder=archive&q=is%3Aunread')))).not.toEqual(expect.arrayContaining(['owncopy']));
    expect(rows(await get('/mail/threads?folder=waiting'))).toEqual({ waiting: true, waitbin: false, owncopy: true });
    expect(rows(await get('/mail/threads?folder=waiting&q=is%3Aunread'))).toEqual({ waiting: true, owncopy: true });
  });

  it('lists the same Archive and Waiting conversations from the mirror, filtered and unfiltered', async () => {
    const { app, gmail, settle } = await setup();
    mixedFolders(gmail);
    gmail.send('sentonly', { from: `Dan <${email}>`, to: 'friend@example.org', labels: ['SENT'] });
    await settle();
    const get = async (url: string) => (await app.inject({ url, headers })).json();
    // A conversation is in Archive when one of its messages is, whatever its other messages are.
    expect(rows(await get('/mail/sync/threads?folder=archive'))).toEqual({ replied: true, split: false, owncopy: false, waiting: true });
    expect(rows(await get('/mail/sync/threads?folder=archive&q=is%3Aunread'))).toEqual({ replied: true, waiting: true });
    expect(rows(await get('/mail/sync/threads?folder=waiting'))).toEqual({ waiting: true, waitbin: false, owncopy: true, sentonly: false });
    expect(rows(await get('/mail/sync/threads?folder=waiting&q=is%3Aunread'))).toEqual({ waiting: true, owncopy: true });
  });

  it('re-reads the mirror\'s folder totals when they are due, even when history missed the change', async () => {
    const { app, gmail, store, settle } = await setup();
    gmail.send('t1');
    gmail.send('t1', { labels: ['INBOX', 'UNREAD', 'Label_1'] });
    await settle();
    const inbox = async () => (await app.inject({ url: '/mail/sync/labels', headers })).json().labels.find((l: { id: string }) => l.id === 'INBOX').unread;
    const due = async () => {
      await store.patch(account, { labelsAt: new Date(Date.now() - 11 * 60_000).toISOString() });
      gmail.reset();
      await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'changes' } });
      return inbox();
    };
    expect(await inbox()).toBe(2);
    // Gmail changes with no history record, as when a sync misses an update.
    for (const message of [...gmail.threads.values()].flat()) message.labels = message.labels.filter(l => l !== 'UNREAD');
    expect(await due()).toBe(0);
    expect(gmail.count('labels/INBOX') + gmail.count('labels/SENT')).toBe(2);
    expect(gmail.count('labels/Label_1')).toBe(0);
    // A total that cannot be read is unknown, never the old number or zero.
    const original = gmail.call.getMockImplementation()!;
    gmail.call.mockImplementation(async (path, options) => {
      if (path.startsWith('/labels/INBOX')) throw new GoogleApiError('unavailable');
      return original(path, options);
    });
    expect(await due()).toBeNull();
  });

  it('keeps the mirror\'s rows and counts in step through read, archive and Undo, counting before it applies the change', async () => {
    const { app, gmail, settle } = await setup();
    mailbox(gmail);
    const newest = siblings(gmail);
    await settle();
    const get = async (url: string) => (await app.inject({ url, headers })).json();
    const inbox = async () => (await get('/mail/sync/labels')).labels.find((l: { id: string }) => l.id === 'INBOX').unread;
    const change = async () => {
      gmail.reset();
      await app.inject({ method: 'POST', url: '/mail/sync/refresh', headers, payload: { scope: 'changes' } });
      return inbox();
    };
    expect(await inbox()).toBe(14);
    expect(rows(await get('/mail/sync/threads?folder=inbox'))).toMatchObject({ mixed: false, binned: false, fresh: true, t1: true });
    const unread = { t1: true, t2: true, t3: true, t4: true, t5: true, fresh: true };
    expect(rows(await get('/mail/sync/threads?folder=inbox&q=is%3Aunread'))).toEqual(unread);
    expect(rows(await get('/mail/sync/home?filter=unread'))).toEqual(unread);
    await expectWholeThread(get, '/mail/sync/threads', newest);

    gmail.relabel('t1', [], ['UNREAD']);
    expect(await change()).toBe(10);
    expect(gmail.calls.indexOf('labels/INBOX')).toBeLessThan(gmail.calls.indexOf('threads/t1'));
    expect(gmail.count('labels/Label_1')).toBe(0);
    gmail.relabel('t2', [], ['INBOX']);
    expect(await change()).toBe(7);
    gmail.relabel('t2', ['INBOX']);
    expect(await change()).toBe(10);
    // Gmail names no labels for a deleted conversation, so every count is read again.
    gmail.drop('t3');
    expect(await change()).toBe(7);
    expect(gmail.count('labels/Label_1')).toBe(1);
  });
});

describe('Mail mirror deployment switch', () => {
  it('is off unless JARVIS_MAIL_MIRROR_ENABLED is exactly "true", and refuses any other value', () => {
    expect(loadConfig({}).mailMirrorEnabled).toBe(false);
    expect(loadConfig({ JARVIS_MAIL_MIRROR_ENABLED: 'false' }).mailMirrorEnabled).toBe(false);
    expect(loadConfig({ JARVIS_MAIL_MIRROR_ENABLED: 'true' }).mailMirrorEnabled).toBe(true);
    expect(() => loadConfig({ JARVIS_MAIL_MIRROR_ENABLED: '1' })).toThrow('JARVIS_MAIL_MIRROR_ENABLED must be true or false');
  });

  it('mounted with default scheduling, one authenticated state read starts a Gmail import', async () => {
    const { app, gmail } = await setup({ engine: {} });
    gmail.fill(3);
    expect((await app.inject({ url: '/mail/sync/state', headers })).statusCode).toBe(200);
    await vi.waitFor(() => expect(gmail.count('threads')).toBeGreaterThan(0));
  });

  it('unmounted, leaves no mirror route or PI port and no Gmail call, while the ordinary Mail path and PI search keep reading Gmail', async () => {
    const gmail = fakeGmail(email);
    gmail.fill(3);
    const app = Fastify();
    apps.push(app);
    app.decorate('ownerObjectId', owner);
    app.addHook('onRequest', async req => { req.principal = { objectId: owner } as never; });
    const mail = createMailModule(gmail.google, undefined, false, undefined, { readGapMs: 0 });
    app.register(mail.registerRoutes);
    await app.ready();

    expect(app.mailSync).toBeUndefined();
    for (const [method, url] of [['GET', '/mail/sync/state'], ['GET', '/mail/sync/threads?folder=inbox'], ['POST', '/mail/sync/refresh'], ['POST', '/mail/sync/notifications']] as const) {
      expect((await app.inject({ method, url, headers, payload: {} })).statusCode, url).toBe(404);
    }
    expect(gmail.count('threads')).toBe(0);

    const ordinary = await app.inject({ url: '/mail/threads', headers });
    expect(ordinary.statusCode).toBe(200);
    expect(mailPageSchema.parse(ordinary.json()).items).toHaveLength(3);

    const requested: string[] = [];
    const google = { request: vi.fn(async (_api: string, path: string) => {
      requested.push(path);
      return path.startsWith('/users/me/messages?') ? { messages: [] } : {};
    }) };
    const search = createGoogleModule(google as never, { timeZone: 'Europe/Copenhagen' }).tools.find(tool => tool.name === 'mail_search')!;
    const result = await search.execute({ query: 'invoice' }, { server: app } as never, new AbortController().signal);
    expect(requested).toEqual(['/users/me/messages?q=invoice&maxResults=5']);
    expect(result).not.toHaveProperty('mirror');
  });
});
