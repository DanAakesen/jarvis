import { z } from 'zod';
import { mailIdSchema, type MailPage, type MailThread, type MailThreadsQuery } from '@jarvis/contracts';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';
import { gmailMessage, type RawMessage } from './mail-mime.js';
import { matchesView, summarize } from './mail-read.js';
import { bindMailbox, boundedMap, check, cursor, digest, throttleSeconds, MailFault, MiB, resume, type Mailbox } from './mail-session.js';

// Gmail format=metadata omits the MIME tree. Selecting bare parts downloads every nested body.
// Keep size and disposition at every level, with one extra level to detect truncation.
const maxDepth = 32;
let partFields = 'mimeType,filename,headers,body(size),parts(mimeType)';
for (let i = 0; i < maxDepth; i++) partFields = 'mimeType,filename,headers,body(size),parts(' + partFields + ')';
const messageFields = 'id,threadId,historyId,labelIds,internalDate,snippet,payload(' + partFields + ')';
const rowSchema = z.object({ id:mailIdSchema, historyId:z.unknown().optional(),
  message:z.object({ threadId:mailIdSchema, id:mailIdSchema }).optional() });
type Row = z.infer<typeof rowSchema>;
function checkDepth(part: RawMessage['payload'], depth = 0) {
  if (!part.parts?.length) return;
  check(depth < maxDepth,413,'too_large');
  for (const child of part.parts) checkDepth(child,depth + 1);
}

function listPath(box: Mailbox, q: MailThreadsQuery) {
  const scope = digest(box.accountId,q.folder,q.labelId,q.q);
  const drafts = q.folder === 'drafts';
  const label = q.folder === 'label' ? q.labelId : q.folder === 'needs_reply' ? 'INBOX' :
    q.folder === 'waiting' ? 'SENT' : drafts || q.folder === 'archive' ? undefined : q.folder.toUpperCase();
  const params = new URLSearchParams({ maxResults: String(q.limit) });
  if (q.cursor) params.set('pageToken',resume(scope,q.cursor));
  if (label) params.set('labelIds',label);
  if (q.folder === 'spam' || q.folder === 'trash') params.set('includeSpamTrash','true');
  const search = [q.folder === 'archive' ? '-in:inbox -in:trash -in:spam -is:draft -in:sent' : '', q.q].filter(Boolean).join(' ');
  if (search) params.set('q',search);
  params.set('fields',drafts ? 'nextPageToken,drafts(id,message(id,threadId))' : 'nextPageToken,threads(id,historyId)');
  return {scope,path:(drafts ? '/drafts?' : '/threads?') + params};
}

async function hydrate(box: Mailbox, row: Row, folder: MailThreadsQuery['folder']) {
  const options = {maxResponseBytes:32 * MiB};
  if (folder === 'drafts') {
    check(row.message,503,'incomplete_content');
    const entry = gmailMessage.parse(await box.call('/messages/' + row.message.id + '?format=full&fields=' + messageFields,options));
    check(entry.id === row.message.id && entry.threadId === row.message.threadId);
    checkDepth(entry.payload);
    return {item:summarize(box,[entry],row.id)};
  }
  const result = await box.call('/threads/' + row.id + '?format=full&fields=id,historyId,messages(' + messageFields + ')',options);
  const entries = z.array(gmailMessage).min(1).parse(result.messages);
  check(result.id === row.id && entries.every(m => m.threadId === row.id));
  for (const entry of entries) checkDepth(entry.payload);
  return {item:matchesView(box,entries,folder) ? summarize(box,entries) : undefined, historyId:result.historyId};
}

type Stage = 'session' | 'cooldown' | 'profile' | 'list' | 'thread' | 'draft' | 'complete';
export interface MailListMetrics {
  stage:Stage; reason:string; durationMs:number; profileMs:number; listMs:number; rows:number;
  hydrated:number; reused:number; vanished:number;
}
function failureReason(error: unknown) {
  if (error instanceof GoogleApiError) return error.reason ?? error.kind;
  if (error instanceof MailFault) return error.reason;
  return error instanceof z.ZodError ? 'invalid-response' : 'unavailable';
}

// Per route registration. Each caller has its own token check, profile/history baseline and cancellation.
// Only successfully validated summaries survive a request. No MIME, query, draft or write preconditions.
export function createMailList(google: GoogleApiClient | undefined, owner: string) {
  const summaries = new Map<string,{item:MailThread | undefined,expires:number}>();
  const cooldowns = new Map<string,number>();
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
  async function loadPage(box: Mailbox, q: MailThreadsQuery, active: AbortSignal, metrics: MailListMetrics) {
    const {scope,path} = listPath(box,q);
    const drafts = q.folder === 'drafts';
    const view = q.folder === 'needs_reply' || q.folder === 'waiting' ? q.folder : 'all';
    const target = (row: Row) => drafts ? row.message?.id : row.id;
    let missing: string | undefined;

    async function readRow(row: Row) {
      active.throwIfAborted();
      const key = !drafts && box.cacheKey && typeof row.historyId === 'string' && /^[1-9]\d{0,19}$/u.test(row.historyId)
        ? digest(box.cacheKey,box.accountId,row.id,row.historyId,view) : undefined;
      const cached = key ? summaries.get(key) : undefined;
      if (cached && cached.expires > Date.now()) {
        metrics.reused++;
        return cached.item;
      }
      metrics.hydrated++;
      let result;
      try { result = await hydrate(box,row,q.folder); }
      catch (error) {
        if (missing || !(error instanceof GoogleApiError && error.kind === 'not-found')) throw error;
        missing = target(row);
        metrics.vanished++;
        return undefined;
      }
      active.throwIfAborted();
      if (key && result.historyId === row.historyId && (!result.item || Buffer.byteLength(JSON.stringify(result.item)) <= 16_384)) {
        if (summaries.size >= 256) summaries.delete(summaries.keys().next().value!);
        summaries.set(key,{item:result.item,expires:Date.now()+60_000});
        if (!expiry) pruneSummaries();
      }
      return result.item;
    }

    for (let pass = 0; pass < 2; pass++) {
      metrics.stage = 'list';
      const listStart = Date.now();
      const listing = await box.call(path).finally(() => { metrics.listMs += Date.now() - listStart; });
      const rows = z.array(rowSchema).max(q.limit).default([]).parse(listing[drafts ? 'drafts' : 'threads']);
      metrics.rows = rows.length;
      metrics.stage = drafts ? 'draft' : 'thread';
      // A 404 only proves a deletion race when the refreshed page no longer lists that resource.
      check(!missing || !rows.some(row => target(row) === missing),404,'missing');
      // Finish the in-flight reads so a simultaneous permission or quota failure still surfaces.
      const items = await boundedMap(rows,async row => !pass && missing ? undefined : readRow(row));
      if (!pass && missing) continue;
      const page = {items:items.filter((i): i is MailThread => !!i),
        nextCursor:listing.nextPageToken ? cursor(scope,z.string().parse(listing.nextPageToken)) : null,
        syncCursor:box.syncCursor, stale:false, fetchedAt:new Date().toISOString()};
      metrics.stage = 'complete';
      return page;
    }
    throw new MailFault(503,'unavailable');
  }

  return async function listThreads(q: MailThreadsQuery, expected: string, signal: AbortSignal,
    report: (metrics: MailListMetrics) => void): Promise<MailPage> {
    const start = Date.now();
    const metrics: MailListMetrics = {stage:'session',reason:'ok',durationMs:0,profileMs:0,listMs:0,rows:0,hydrated:0,reused:0,vanished:0};
    pruneSummaries();
    const stop = new AbortController();
    const active = AbortSignal.any([signal,stop.signal]);
    let credential: string | undefined;
    try {
      check(google?.openGmailSession,503,'not_connected');
      const session = await google.openGmailSession(active);
      credential = session.cacheKey && digest(owner,session.cacheKey,expected);
      if (credential) {
        const remaining = (cooldowns.get(credential) ?? 0) - Date.now();
        if (remaining > 0) {
          metrics.stage = 'cooldown';
          throw new MailFault(429,'throttled',false,Math.ceil(remaining / 1000));
        }
      }
      metrics.stage = 'profile';
      const profileStart = Date.now();
      const box = await bindMailbox(session,owner,expected).finally(() => { metrics.profileMs = Date.now() - profileStart; });
      return await loadPage(box,q,active,metrics);
    } catch (error) {
      stop.abort();
      metrics.reason = signal.aborted ? 'cancelled' : failureReason(error);
      if (credential && error instanceof GoogleApiError && error.kind === 'throttled') {
        if (cooldowns.size >= 16) cooldowns.delete(cooldowns.keys().next().value!);
        cooldowns.set(credential,Date.now()+throttleSeconds * 1000);
      }
      throw error;
    } finally {
      metrics.durationMs = Date.now() - start;
      report(metrics);
    }
  };
}
