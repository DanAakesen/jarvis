import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { mailDraftIdSchema, mailHomeQuerySchema, mailIdSchema, mailSyncChangesQuerySchema, mailSyncNotificationSchema, mailSyncRefreshSchema,
  mailThreadsQuerySchema, type MailDetail, type MailSyncChanges, type MailSyncDetail, type MailSyncLabels, type MailSyncPage, type MailThread } from '@jarvis/contracts';
import type { BackendModule } from '../modules.js';
import type { GoogleApiClient } from './api-client.js';
import { bindMailbox, check, cursor, digest, fault, MailFault, MiB, resume } from './mail-session.js';
import { message, unreadIn, withoutBinnedDrafts } from './mail-read.js';
import { bytes, parts } from './mail-mime.js';
import type { createCooldown, Quota } from './mail-throttle.js';
import type { MailStore } from './mail-store.js';
import { createMailSync, attachmentLimit, draftsRead, maxDrafts, maxSkipped, readSyncCursor, syncCursor, type MailSync, type MailSyncOptions } from './mail-sync-engine.js';
import { folderQuery } from './mail-sync-query.js';
import type { MailSyncPort } from './mail-sync-port.js';
import { createActiveMailbox, type ActiveMailboxResolver } from './mail-active.js';
import type { MailSyncStore, MirrorThread, ThreadPage } from './mail-sync-types.js';

const fileLimit = 25 * MiB;
const notifyPath = '/mail/sync/notifications';

export interface MailSyncModuleOptions {
  google: GoogleApiClient | undefined;
  /** Mirror persistence and account ownership. Without both there is no mirror. */
  store: MailSyncStore;
  accounts: MailStore;
  quota: Quota;
  cooldown: ReturnType<typeof createCooldown>;
  engine?: Partial<Omit<MailSyncOptions, 'owner' | 'google' | 'store' | 'quota' | 'cooldown'>>;
  /**
   * Accepts a Pub/Sub push for the mirror. Nothing registers a Gmail watch or a push endpoint unless a caller supplies this,
   * and production wiring does not yet.
   */
  verifyNotification?: (request: FastifyRequest) => boolean | Promise<boolean>;
  /** Replaces the engine, for tests. */
  engineFactory?: (options: MailSyncOptions) => MailSync;
}

function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  check(result.success, 400, 'invalid_request');
  return result.data;
}

const pageScope = (account: string, scope: unknown) => account + ':sync-page:' + digest(scope).slice(0, 16);
/** The stored row without binned drafts. The revision still covers every message, which is what actions compare. */
function conversationSummary({ summary, messages }: MirrorThread): MailThread {
  const shown = withoutBinnedDrafts(messages);
  if (shown.length === messages.length) return summary;
  const last = shown.at(-1)!.message;
  const labelIds = [...new Set(shown.flatMap(m => m.labelIds))];
  return { ...summary, messageId: last.messageId, at: last.at, subject: last.subject, from: last.from, labelIds,
    snippet: last.text.replace(/\s+/gu, ' ').trim().slice(0, 200), count: shown.length,
    unread: labelIds.includes('UNREAD'), important: labelIds.includes('IMPORTANT'), starred: labelIds.includes('STARRED'),
    hasAttachments: shown.some(m => m.message.attachments.length > 0 || (m.state === 'unavailable' && summary.hasAttachments)) };
}
interface Snapshot { generation: number; seq: number }
/** The page cursor carries the change position read before the first page, so every page of one listing reports the same list snapshot. */
const encodePage = (account: string, scope: unknown, snapshot: Snapshot, next: NonNullable<ThreadPage['next']>) =>
  cursor(pageScope(account, scope), `${snapshot.generation}.${snapshot.seq}.${next.at}.${next.id}`);
function decodePage(account: string, scope: unknown, value: string | undefined, idSchema: z.ZodType<string>) {
  if (!value) return undefined;
  const [generation, seq, at, ...rest] = resume(pageScope(account, scope), value).split('.');
  const id = rest.join('.');
  const numbers = [generation, seq, at].map(Number);
  check(rest.length > 0 && numbers.every(Number.isSafeInteger) && idSchema.safeParse(id).success, 409, 'stale_cursor');
  return { snapshot: { generation: numbers[0]!, seq: numbers[1]! }, at: numbers[2]!, id };
}

export function createMailSyncModule(options: MailSyncModuleOptions): { module: BackendModule; afterWrite: (account: string) => Promise<void> } {
  const { google, store, accounts } = options;
  let engine: MailSync | undefined;
  const readState = async (sync: MailSync, account: string) => {
    await sync.ensure(account);
    return sync.describe(account);
  };
  const readPage = async (sync: MailSync, account: string, q: z.infer<typeof mailThreadsQuerySchema>, scope: unknown): Promise<MailSyncPage> => {
    const current = await readState(sync, account);
    // Drafts are listed by draft id; a search over them reads the mirrored threads that carry a DRAFT label.
    const byDraft = q.folder === 'drafts' && !q.q?.trim();
    // The change position is read before the page. A change committed meanwhile is then in the page and again in `changes`, never missed.
    const stored = await store.state(account);
    // The mirrored draft list is read whole, and its cursors belong to exactly those drafts: a changed list refuses them.
    const drafts = byDraft ? (await store.drafts(account, maxDrafts)).items : undefined;
    const pageKey = drafts ? [scope, digest(drafts.map(t => [t.draftId, t.messageId]))] : scope;
    const paged = decodePage(account, pageKey, q.cursor, byDraft ? mailDraftIdSchema : mailIdSchema);
    const at = paged && { at: paged.at, id: paged.id };
    check(stored && (!paged || paged.snapshot.generation === stored.generation), 409, 'stale_cursor');
    const snapshot = paged?.snapshot ?? { generation: stored.generation, seq: stored.seq };
    const stale = !current.recentReady || ['recovering', 'paused', 'error', 'reconnect'].includes(current.phase);
    let page: ThreadPage;
    let unsupported: string[] = [];
    let unreadOnly = false;
    // Exhaustive only when the mirror is whole and current, every term was applied and the mirror can answer each term.
    // Free text reads a bounded set of body words per thread, and an attachment filter needs the bodies, so neither is proof of "no more".
    let answerable: boolean;
    let behind = false;
    if (drafts) {
      const from = paged ? drafts.findIndex(t => t.draftId === paged.id) + 1 : 0;
      const items = drafts.slice(from, from + q.limit);
      const last = items.at(-1);
      page = { items, next: last && from + items.length < drafts.length ? { at: Date.parse(last.at), id: last.draftId! } : null };
      // Whole only when the list was read from Gmail after every change asked for up to this read.
      const after = (await store.state(account))!;
      behind = !draftsRead(stored) || !draftsRead(after) || after.draftsRequested !== stored.draftsRequested;
      answerable = !stored.streams.drafts.partial && !after.streams.drafts.partial;
    } else {
      const parsed = folderQuery(q, at);
      unsupported = parsed.unsupported;
      const { terms, hasAttachment, labels } = parsed.query;
      unreadOnly = labels.includes('UNREAD');
      answerable = !terms.some(t => t.kind === 'x');
      if (answerable && (hasAttachment !== undefined || terms.some(t => t.kind === 'a'))) answerable = (await store.counts(account)).bodiesUnavailable === 0;
      page = await store.threads(account, parsed.query);
      // The stored row covers every message, so one with a binned draft is corrected here, except in the Bin and Spam.
      if (q.folder !== 'trash' && q.folder !== 'spam') {
        for (const [i, row] of page.items.entries()) {
          if (!row.labelIds.includes('DRAFT') || !row.labelIds.includes('TRASH')) continue;
          const stored = await store.thread(account, row.threadId);
          if (stored) page.items[i] = conversationSummary(stored);
        }
      }
    }
    // A row is unread only for a message in this folder; an unread view drops the rows that have none.
    const unread = await store.unreadLabels(account, page.items.filter(t => t.unread).map(t => t.threadId));
    const items = page.items.map(t => t.unread ? { ...t, unread: unreadIn(unread.get(t.threadId) ?? [], q.folder, q.labelId) } : t)
      .filter(t => !unreadOnly || t.unread);
    return { items, nextCursor: page.next ? encodePage(account, pageKey, snapshot, page.next) : null,
      syncCursor: syncCursor(account, snapshot.generation, snapshot.seq), stale: stale || behind, fetchedAt: current.lastSyncedAt ?? new Date().toISOString(),
      source: 'mirror', complete: current.historyComplete && !stale && !behind && !unsupported.length && answerable && !stored.skipped.length && !stored.pending.length, unsupported };
  };
  const readDetail = async (sync: MailSync, account: string, id: string, focus?: string): Promise<MailSyncDetail> => {
    await sync.ensure(account);
    const thread = await store.thread(account, id);
    if (!thread) {
      // Not mirrored is not the same as gone. "missing" is final only when the mirror is whole and current and holds no reason to lack this thread:
      // a thread Gmail has but the mirror could not read (skipped) or has not re-read yet (pending) is answered "not_synced", so the client reads Gmail,
      // which reports the real damage. A full skipped list can no longer vouch for anything absent.
      const current = await sync.describe(account);
      const stored = await store.state(account);
      const proven = current.historyComplete && current.recentReady && current.phase === 'idle' && !!stored
        && stored.skipped.length < maxSkipped && !stored.skipped.includes(id) && !stored.pending.includes(id);
      throw new MailFault(404, proven ? 'missing' : 'not_synced');
    }
    check(!focus || thread.messages.some(m => m.messageId === focus), 404, 'missing');
    const shown = withoutBinnedDrafts(thread.messages, m => m.messageId === focus);
    const detail: MailDetail = { thread: conversationSummary(thread), messages: shown.map(m => m.message) };
    return { ...detail, source: 'mirror', fetchedAt: (await sync.describe(account)).lastSyncedAt ?? new Date().toISOString(),
      bodyStates: shown.map(m => ({ messageId: m.messageId, state: m.state })) };
  };
  /** The in-process read port. It repeats the routes' checks, because a consumer is not a client holding the account header. */
  const port = (sync: MailSync, owner: string, active: ActiveMailboxResolver): MailSyncPort => {
    // The linked mailbox, never the newest mirror: a mirror that synced a minute ago is wrong after an account switch.
    const linked = async (signal?: AbortSignal) => {
      const found = await active.resolve(signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000));
      check(found.state !== 'disconnected', 403, 'reconnect');
      const account = found.state === 'active' ? found.account : found.last;
      check(account, 503, 'unavailable');
      return account;
    };
    const own = async (account: string, signal?: AbortSignal) => {
      input(mailIdSchema, account);
      check(await accounts.ownsAccount(owner, account), 409, 'account_changed');
      check(account === await linked(signal), 409, 'account_changed');
    };
    return {
      async state(signal) {
        signal?.throwIfAborted();
        const account = await linked(signal);
        check(await accounts.ownsAccount(owner, account), 404, 'not_synced');
        await sync.ensure(account);
        const current = await sync.describe(account);
        check(current.recentReady && current.lastSyncedAt, 404, 'not_synced');
        return current;
      },
      async threads(account, query, signal) {
        signal?.throwIfAborted();
        await own(account, signal);
        const q = input(mailThreadsQuerySchema, query);
        return readPage(sync, account, q, [q.folder, q.labelId ?? '', q.q ?? '', q.limit]);
      },
      async thread(account, id, signal) {
        signal?.throwIfAborted();
        await own(account, signal);
        return readDetail(sync, account, input(mailIdSchema, id));
      },
    };
  };
  let active: ActiveMailboxResolver | undefined;
  const module: BackendModule = {
    id: 'mail-sync',
    tools: [],
    registerServices: app => {
      const owner = app.ownerObjectId;
      const make = options.engineFactory ?? createMailSync;
      const resolver = active = createActiveMailbox({ google, owner, quota: options.quota });
      const sync = engine = make({
        owner, google, store, quota: options.quota, cooldown: options.cooldown, ...options.engine,
        onBound: resolver.learn,
        onSkip: (_account, _thread, code) => app.log.warn({ code }, 'mail.sync_skip'),
        onError: (_account, code) => app.log.warn({ code }, 'mail.sync_error'),
      });
      // A sent receipt means Gmail has a new message in Sent: read the history soon instead of waiting for the next poll.
      const previous = accounts.notify;
      accounts.notify = (accountId, receipt) => {
        previous?.(accountId, receipt);
        if (receipt.status === 'sent') sync.notify(accountId);
      };
      app.decorate('mailSync', port(sync, owner, resolver));
      app.addHook('onReady', async () => { await sync.resume().catch(() => app.log.warn('mail.sync_resume_failed')); });
      app.addHook('onClose', async () => { sync.stop(); });
    },
    registerRoutes: async app => {
      const owner = app.ownerObjectId;
      const sync = engine!;
      const receiver = !!options.verifyNotification;
      app.addHook('onRequest', async (req, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        if (receiver && req.routeOptions.url === notifyPath) return;
        check(req.principal && req.principal.objectId.toLowerCase() === owner.toLowerCase() && !req.agentPrincipal, 401, 'unauthorized');
      });
      app.setErrorHandler((e, _req, reply) => {
        const status = (e as { statusCode?: number }).statusCode;
        const err = status === 413 ? new MailFault(413, 'too_large') : status === 400 ? new MailFault(400, 'invalid_request') : fault(e);
        if (err.code === 429) reply.header('Retry-After', String(err.retryAfterSeconds));
        reply.code(err.code).send({ error: err.reason, message: err.reason.replaceAll('_', ' '),
          ...(err.code === 429 ? { retryAfterSeconds: err.retryAfterSeconds } : {}) });
      });

      // A mailbox the owner has not bound, or that is no longer the linked one, answers 409 account_changed, exactly like the Gmail-backed routes.
      // Offline the link cannot be checked: only the mailbox this process last saw confirmed is served stale. With none (a cold restart offline)
      // the answer is 503 unavailable, like the port: an old owner binding or account header is not proof that this mailbox is the linked one.
      const owned = async (req: FastifyRequest) => {
        const account = input(mailIdSchema, req.headers['x-jarvis-mail-account']);
        check(await accounts.ownsAccount(owner, account), 409, 'account_changed');
        const found = await active!.resolve(AbortSignal.any([req.signal, AbortSignal.timeout(20_000)]));
        check(found.state !== 'disconnected', 403, 'reconnect');
        const linked = found.state === 'active' ? found.account : found.last;
        check(linked, 503, 'unavailable');
        check(linked === account, 409, 'account_changed');
        return account;
      };
      const state = (account: string) => readState(sync, account);

      app.get('/mail/sync/state', async req => state(await owned(req)));

      app.post('/mail/sync/refresh', async req => {
        const account = await owned(req);
        const { scope, threadId } = input(mailSyncRefreshSchema, req.body ?? {});
        if (threadId) {
          // Targets the open thread of the authorized account and says what happened in `bodies`, whatever the HTTP status.
          const bodies = await sync.refreshBodies(account, threadId);
          return { state: await sync.describe(account), bodies };
        }
        await sync.refresh(account, scope);
        return { state: await sync.describe(account) };
      });

      const list = (account: string, q: z.infer<typeof mailThreadsQuerySchema>, scope: unknown) => readPage(sync, account, q, scope);
      app.get('/mail/sync/threads', async req => {
        const account = await owned(req);
        const q = input(mailThreadsQuerySchema, req.query);
        return list(account, q, [q.folder, q.labelId ?? '', q.q ?? '', q.limit]);
      });
      app.get('/mail/sync/home', async req => {
        const account = await owned(req);
        const { filter, ...q } = input(mailHomeQuerySchema, req.query);
        const folder = filter === 'all' || filter === 'unread' ? 'inbox' : filter;
        return list(account, { ...q, folder, ...(filter === 'unread' ? { q: 'is:unread' } : {}) }, ['home', filter, q.limit]);
      });

      app.get('/mail/sync/threads/:id', async req => {
        const account = await owned(req);
        const id = input(z.object({ id: mailIdSchema }), req.params).id;
        const focus = input(z.strictObject({ messageId: mailIdSchema.optional() }), req.query).messageId;
        return readDetail(sync, account, id, focus);
      });

      app.get('/mail/sync/labels', async (req): Promise<MailSyncLabels> => {
        const account = await owned(req);
        const current = await state(account);
        return { labels: await store.labels(account), fetchedAt: current.lastSyncedAt ?? new Date().toISOString() };
      });

      app.get('/mail/sync/changes', async (req): Promise<MailSyncChanges> => {
        const account = await owned(req);
        const q = input(mailSyncChangesQuerySchema, req.query);
        const { generation, seq } = readSyncCursor(account, q.cursor);
        const current = await state(account);
        const read = await store.changes(account, generation, seq, q.limit);
        return { changedThreadIds: read.changed, removedThreadIds: read.removed, syncCursor: syncCursor(account, read.generation, read.seq),
          resetRequired: read.reset, hasMore: read.more, phase: current.phase };
      });

      // The first open reads the attachment from Gmail once and keeps it. Later opens, on every device, never call Gmail.
      app.get('/mail/sync/messages/:messageId/attachments/:id', async (req, reply: FastifyReply) => {
        const account = await owned(req);
        const { messageId, id } = input(z.object({ messageId: mailIdSchema, id: mailIdSchema }), req.params);
        await sync.ensure(account);
        const threadId = await store.threadOfMessage(account, messageId);
        check(threadId, 404, 'missing');
        const known = await store.thread(account, threadId);
        const attachment = known?.messages.find(m => m.messageId === messageId)?.message.attachments.find(a => a.id === id);
        check(attachment, 404, 'missing');
        let data = (await store.file(account, messageId, id))?.data;
        if (!data) {
          check(google?.openGmailSession, 503, 'not_connected');
          options.cooldown.check(account);
          try {
            const signal = AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]);
            const box = await bindMailbox(options.quota.meter(await google.openGmailSession(signal), 'read'), owner, account);
            const raw = await message(box, messageId);
            const file = parts(raw).files.find(f => f.attachment.id === id);
            check(file, 404, 'missing');
            data = await bytes(box, raw, file.part, fileLimit);
          } catch (error) { throw options.cooldown.trip(account, error); }
          // A file the store cannot keep is still the answer to this request.
          await store.putFile(account, messageId, id, data, attachmentLimit).catch(() => app.log.warn('mail.sync_file_not_kept'));
        }
        return reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(attachment.name))
          .header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox")
          .type('application/octet-stream').send(data);
      });
      if (receiver) {
        app.post(notifyPath, async req => {
          check(await options.verifyNotification!(req), 401, 'unauthorized');
          const { emailAddress } = input(mailSyncNotificationSchema, req.body);
          const account = digest('mail', owner.toLowerCase(), emailAddress.toLowerCase());
          // An unknown address is acknowledged like a known one, so the endpoint says nothing about which mailboxes exist.
          if (await accounts.ownsAccount(owner, account)) sync.notify(account);
          return { ok: true };
        });
      }
    },
  };
  return { module, afterWrite: async account => { await engine?.afterWrite(account); } };
}
