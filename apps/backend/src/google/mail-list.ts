import { z } from 'zod';
import { mailDraftIdSchema, mailIdSchema, type MailPage, type MailThread, type MailThreadsQuery } from '@jarvis/contracts';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';
import { matchesView, readThread, summarize, conversationRow, hasDraft, summaryMessage, message, unreadIn, draftsChangedSince } from './mail-read.js';
import { needsReply, type NeedsReplyOptions } from './mail-needs-reply.js';
import { createMailReads, type MailReads } from './mail-readable.js';
import { createCooldown, createLimiter, createQuota, newTally, quotaUnits, type Quota } from './mail-throttle.js';
import { aborted, bindMailbox, boundedMap, check, cursor, digest, fault, MailFault, resume, type Mailbox } from './mail-session.js';

const rowSchema = z.object({ id:mailIdSchema, historyId:z.unknown().optional(),
  message:z.object({ threadId:mailIdSchema, id:mailIdSchema }).optional() });
const draftRowSchema = rowSchema.extend({ id:mailDraftIdSchema });
type Row = z.infer<typeof rowSchema>;

// Gmail's page tokens count positions, so a draft saved, discarded or sent while paging would repeat one draft and drop
// another, on any later page. A drafts cursor therefore also carries the mailbox position the first page was read at and,
// for a removal Gmail's history never reports, which drafts the page before it held.
const draftCursorSchema = z.tuple([z.string(), z.string().regex(/^\d+$/u), z.string(), z.string()]); // page token, first page's history ID, previous page's token and drafts
function draftCursor(value: string) {
  try { return draftCursorSchema.parse(JSON.parse(value)); } catch { throw new MailFault(409,'stale_cursor'); }
}
const identity = (rows: { id: string }[]) => digest(rows.map(r => r.id)).slice(0,32);

function listPath(box: Mailbox, q: MailThreadsQuery) {
  const scope = digest(box.accountId,q.folder,q.labelId,q.q);
  const drafts = q.folder === 'drafts';
  const label = q.folder === 'label' ? q.labelId : q.folder === 'needs_reply' ? 'INBOX' :
    q.folder === 'waiting' ? 'SENT' : drafts || q.folder === 'archive' ? undefined : q.folder.toUpperCase();
  const params = new URLSearchParams({ maxResults: String(q.limit) });
  const resumed = q.cursor ? resume(scope,q.cursor) : undefined;
  const [token,since,priorToken,priorDrafts] = drafts && resumed ? draftCursor(resumed) : [resumed];
  if (token) params.set('pageToken',token);
  if (label) params.set('labelIds',label);
  if (q.folder === 'spam' || q.folder === 'trash') params.set('includeSpamTrash','true');
  // Promotions, social, forum and update tabs never hold a personal request, so Gmail skips them before any thread is read.
  const search = [q.folder === 'archive' ? '-in:inbox -in:trash -in:spam -is:draft -in:sent' : '',
    q.folder === 'needs_reply' ? '-category:promotions -category:social -category:forums -category:updates' : '', q.q].filter(Boolean).join(' ');
  if (search) params.set('q',search);
  params.set('fields',drafts ? 'nextPageToken,drafts(id,message(id,threadId))' : 'nextPageToken,threads(id,historyId)');
  let prior: { path: string; drafts: string } | undefined;
  if (priorDrafts !== undefined) {
    const before = new URLSearchParams(params);
    if (priorToken) before.set('pageToken',priorToken); else before.delete('pageToken');
    prior = {path:'/drafts?' + before, drafts:priorDrafts};
  }
  return {scope,since,token,prior,path:(drafts ? '/drafts?' : '/threads?') + params};
}

/** The labels of each unread message, so one cached row can answer for whichever folder lists it. */
const unreadLabels = (entries: { labelIds: string[] }[]) => entries.filter(m => m.labelIds.includes('UNREAD')).map(m => m.labelIds);
/** Gmail may match `is:unread` on a message outside the listed folder, and such a row is not part of an unread view. */
function unreadView(query = '') {
  const terms = query.replace(/"[^"]*"/gu,' ');
  return !/[({]|(^|\s)OR(\s|$)/u.test(terms) && /(^|\s)is:unread(\s|$)/iu.test(terms);
}
async function hydrate(box: Mailbox, row: Row, folder: MailThreadsQuery['folder'], own: ReadonlySet<string>,
  needs: NeedsReplyOptions = {}) {
  if (folder === 'drafts') {
    check(row.message,503,'incomplete_content');
    const entry = await summaryMessage(box,row.message.id);
    check(entry.threadId === row.message.threadId);
    return {item:summarize(box,[entry],row.id), unread:unreadLabels([entry])};
  }
  const {entries,history} = await readThread(box,row.id,'summary');
  // Only a candidate that passes the header checks costs a full message read.
  const wanted = folder === 'needs_reply'
    ? await needsReply(box,entries,own,async id => { const raw = await message(box,id); check(raw.threadId === row.id); return raw; },needs)
    : matchesView(box,entries,folder);
  // The Bin and Spam show what was thrown there; every other view shows the living conversation.
  const item = !wanted ? undefined : folder === 'trash' || folder === 'spam' ? summarize(box,entries) : conversationRow(box,entries);
  return {item, unread:unreadLabels(entries), historyId:history, drafted:hasDraft(entries)};
}

type Stage = 'session' | 'cooldown' | 'profile' | 'list' | 'thread' | 'draft' | 'complete';
export interface MailListMetrics {
  stage:Stage; reason:string; durationMs:number; profileMs:number; listMs:number; rows:number;
  hydrated:number; reused:number; vanished:number; shared:boolean;
  /** Needs reply candidates whose text could not be read; they are left out, never guessed. Absent when none. */
  unreadable?:number;
  /** Gmail calls this run made and the quota units they cost. `budget` marks a page cut short by our own per-minute budget. */
  calls:number; units:number; budget:boolean;
}
function failureReason(error: unknown) {
  if (error instanceof GoogleApiError) return error.reason ?? error.kind;
  if (error instanceof MailFault) return error.reason;
  return error instanceof z.ZodError ? 'invalid-response' : 'unavailable';
}
const emptyMetrics = (stage: Stage): MailListMetrics => ({stage,reason:'ok',durationMs:0,profileMs:0,listMs:0,rows:0,hydrated:0,reused:0,
  vanished:0,shared:false,...newTally()});

type Run = {promise:Promise<MailPage>,stop:AbortController,metrics:MailListMetrics,callers:number};

// Per route registration. Identical requests share one run, every Gmail read goes through one limiter and the
// per-minute quota budget, and a throttle pauses the mailbox for the wait Google asked for, so navigation cannot multiply
// Gmail calls. Only successfully validated summaries survive a request. No MIME, query, draft or write preconditions.
export function createMailList(google: GoogleApiClient | undefined, owner: string, cooldown = createCooldown(owner), gapMs = 160,
  options: {quota?: Quota, observe?: (account: string, thread: string, history: string) => void, reads?: MailReads} = {}) {
  const quota = options.quota ?? createQuota();
  const reads = options.reads ?? createMailReads();
  const summaries = new Map<string,{item:MailThread | undefined,unread:string[][],expires:number}>();
  const own = new Map<string,{addresses:Set<string>,expires:number}>();
  const running = new Map<string,Run>();
  // A thread read is 40 quota units and a message read 20 to 60, so starts are spaced by units across every request.
  const limit = createLimiter(4,gapMs);

  let expiry: NodeJS.Timeout | undefined;
  function pruneSummaries() {
    const now = Date.now();
    let next = Infinity;
    for (const [key,entry] of summaries) {
      if (entry.expires <= now) summaries.delete(key);
      else next = Math.min(next,entry.expires);
    }
    if (!expiry && Number.isFinite(next)) {
      expiry = setTimeout(() => {
        expiry = undefined;
        pruneSummaries();
      },next - now);
      expiry.unref();
    }
  }
  // The history ID in the key proves the thread is unchanged, so a summary stays valid until Gmail reports a change.
  const summaryTtl = 10 * 60_000;

  /** The owner's own addresses: primary and accepted send-as aliases. A failed lookup falls back to the primary address and is not `complete`, but a throttle stops the page. */
  async function ownAddresses(box: Mailbox, active: AbortSignal) {
    const cached = own.get(box.accountId);
    if (cached && cached.expires > Date.now()) return {addresses:cached.addresses,complete:true};
    const addresses = new Set([box.email]);
    try {
      const result = await box.call('/settings/sendAs?fields=sendAs(sendAsEmail,isPrimary,verificationStatus)');
      for (const alias of z.array(z.object({sendAsEmail:z.email(),isPrimary:z.boolean().optional(),verificationStatus:z.string().optional()})).parse(result.sendAs)) {
        if (alias.isPrimary || alias.verificationStatus === 'accepted') addresses.add(alias.sendAsEmail.toLowerCase());
      }
    } catch (error) {
      active.throwIfAborted();
      if (error instanceof GoogleApiError && error.kind === 'throttled') throw error;
      return {addresses,complete:false};
    }
    if (own.size >= 16) own.delete(own.keys().next().value!);
    own.set(box.accountId,{addresses,expires:Date.now() + summaryTtl});
    return {addresses,complete:true};
  }

  async function loadPage(session: Mailbox, q: MailThreadsQuery, active: AbortSignal, metrics: MailListMetrics) {
    const box: Mailbox = {...session,call:(path,options) => limit(active,() => session.call(path,options),quotaUnits(path,options?.method) / 40)};
    const {scope,since,token,prior,path} = listPath(box,q);
    const drafts = q.folder === 'drafts';
    const view = q.folder === 'needs_reply' || q.folder === 'waiting' ? q.folder : q.folder === 'trash' || q.folder === 'spam' ? 'bin' : 'all';
    const target = (row: Row) => drafts ? row.message?.id : row.id;
    const known = q.folder === 'needs_reply' ? await ownAddresses(box,active) : {addresses:new Set<string>(),complete:true};
    const aliases = known.addresses;
    let missing: string | undefined;
    const inFolder = (item: MailThread | undefined, unread: string[][]) => item && {...item,unread:unreadIn(unread,q.folder,q.labelId)};

    async function readRow(row: Row) {
      active.throwIfAborted();
      const key = !drafts && box.cacheKey && typeof row.historyId === 'string' && /^[1-9]\d{0,19}$/u.test(row.historyId)
        ? digest(box.cacheKey,box.accountId,row.id,row.historyId,view) : undefined;
      const cached = key ? summaries.get(key) : undefined;
      if (cached && cached.expires > Date.now()) {
        metrics.reused++;
        return inFolder(cached.item,cached.unread);
      }
      metrics.hydrated++;
      let result;
      try {
        result = await hydrate(box,row,q.folder,aliases,{read:(b,raw) => reads.read(b,raw),onUnreadable:() => { metrics.unreadable = (metrics.unreadable ?? 0) + 1; }});
      }
      catch (error) {
        if (missing || !(error instanceof GoogleApiError && error.kind === 'not-found')) throw error;
        missing = target(row);
        metrics.vanished++;
        return undefined;
      }
      active.throwIfAborted();
      // A summary decided without the aliases is never kept: the next request asks for the aliases again. Nor is one of a
      // conversation with a draft, which can be discarded without moving the history ID.
      if (key && known.complete && !result.drafted && result.historyId === row.historyId && (!result.item || Buffer.byteLength(JSON.stringify(result.item)) <= 16_384)) {
        if (summaries.size >= 512) summaries.delete(summaries.keys().next().value!);
        summaries.set(key,{item:result.item,unread:result.unread,expires:Date.now()+summaryTtl});
        if (!expiry) pruneSummaries();
      }
      return inFolder(result.item,result.unread);
    }

    for (let pass = 0; pass < 2; pass++) {
      metrics.stage = 'list';
      const listStart = Date.now();
      const listing = await session.call(path).finally(() => { metrics.listMs += Date.now() - listStart; });
      const rows = z.array(drafts ? draftRowSchema : rowSchema).max(q.limit).default([]).parse(listing[drafts ? 'drafts' : 'threads']);
      metrics.rows = rows.length;
      // Checked after this page is read, so any change that shifted it since the first page is seen. Expired history counts.
      if (since) {
        const start = Date.now();
        const changed = await draftsChangedSince(session,since).catch(error => { if (fault(error).code === 404) return true; throw error; })
          .finally(() => { metrics.listMs += Date.now() - start; });
        check(!changed,409,'stale_cursor');
      }
      if (prior) {
        const start = Date.now();
        const before = await session.call(prior.path).finally(() => { metrics.listMs += Date.now() - start; });
        check(identity(z.array(draftRowSchema).max(q.limit).default([]).parse(before.drafts)) === prior.drafts,409,'stale_cursor');
      }
      if (!drafts) for (const row of rows) if (typeof row.historyId === 'string') options.observe?.(box.accountId,row.id,row.historyId);
      metrics.stage = drafts ? 'draft' : 'thread';
      // A 404 only proves a deletion race when the refreshed page no longer lists that resource.
      check(!missing || !rows.some(row => target(row) === missing),404,'missing');
      // Finish the in-flight reads so a simultaneous permission or quota failure still surfaces.
      const items = await boundedMap(rows,async row => !pass && missing ? undefined : readRow(row));
      if (!pass && missing) continue;
      const next = listing.nextPageToken ? z.string().parse(listing.nextPageToken) : undefined;
      const page = {items:items.filter((i): i is MailThread => !!i && (!unreadView(q.q) || i.unread)),
        nextCursor:next ? cursor(scope,drafts ? JSON.stringify([next,since ?? resume(session.accountId,session.syncCursor),token ?? '',identity(rows)]) : next) : null,
        syncCursor:session.syncCursor, stale:false, fetchedAt:new Date().toISOString()};
      metrics.stage = 'complete';
      return page;
    }
    throw new MailFault(503,'unavailable');
  }

  function start(key: string, q: MailThreadsQuery, expected: string): Run {
    const stop = new AbortController();
    const metrics = emptyMetrics('session');
    const entry = {promise:undefined as never as Promise<MailPage>,stop,metrics,callers:0};
    // Registered before the run starts, so a failure that happens at once still removes its own entry.
    running.set(key,entry);
    entry.promise = (async () => {
      try {
        check(google?.openGmailSession,503,'not_connected');
        const session = quota.meter(await google.openGmailSession(stop.signal),'list',metrics);
        metrics.stage = 'profile';
        const profileStart = Date.now();
        const box = await bindMailbox(session,owner,expected).finally(() => { metrics.profileMs = Date.now() - profileStart; });
        return await loadPage(box,q,stop.signal,metrics);
      } catch (error) {
        stop.abort();
        throw cooldown.trip(expected,error);
      } finally {
        if (running.get(key)?.stop === stop) running.delete(key);
      }
    })();
    entry.promise.catch(() => undefined);
    return entry;
  }

  return async function listThreads(q: MailThreadsQuery, expected: string, signal: AbortSignal,
    report: (metrics: MailListMetrics) => void): Promise<MailPage> {
    const begin = Date.now();
    pruneSummaries();
    let run: Run | undefined;
    let shared = false;
    let failure: unknown;
    try {
      cooldown.check(expected);
      const key = digest(expected,q);
      let joined = running.get(key);
      // A run that is stopping must never serve a new request, whatever is still unwinding upstream.
      if (joined?.stop.signal.aborted) { running.delete(key); joined = undefined; }
      shared = !!joined;
      const current = run = joined ?? start(key,q,expected);
      current.callers++;
      try { return await Promise.race([current.promise,aborted(signal)]); }
      finally {
        if (!--current.callers) {
          // The last caller leaves: the run leaves the registry first, then stops, so the next identical request starts fresh.
          if (running.get(key) === current) running.delete(key);
          current.stop.abort();
        }
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const metrics = run?.metrics ?? emptyMetrics('cooldown');
      report({...metrics,shared,durationMs:Date.now() - begin,
        reason:signal.aborted ? 'cancelled' : failure ? failureReason(failure) : metrics.reason});
    }
  };
}
