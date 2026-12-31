import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { mailActionsSchema, mailDraftCreateSchema, mailDraftIdSchema, mailDraftPatchSchema, mailHomeQuerySchema, mailIdSchema,
  mailLabelInputSchema, mailReplySuggestionRequestSchema, mailThreadsQuerySchema, mailUploadSchema,
  type MailReplySuggestion } from '@jarvis/contracts';
import type { BackendModule } from '../modules.js';
import type { GoogleApiClient } from './api-client.js';
import { check, digest, draftPath, fault, mailStatus, MailFault, MiB, openMailbox, bindMailbox, type Mailbox } from './mail-session.js';
import { actions, changes, createLabelCounts, detailRead, label, message, userLabel } from './mail-read.js';
import { createMailList, type MailListMetrics } from './mail-list.js';
import { createCooldown, createQuota, newTally, type Lane, type Quota, type Tally } from './mail-throttle.js';
import { createDetailCache, type DetailSource } from './mail-detail.js';
import { createReplySuggester, type ReplySuggestionPorts } from './mail-reply-suggestion.js';
import { createMailReads } from './mail-readable.js';
import { bytes, parts } from './mail-mime.js';
import { presentationHtml } from './mail-presentation.js';
import { canSend, dispatch, fileLimit, getDraft, OpenInGmail, saveDraft, UnreadableDraft } from './mail-drafts.js';
import { replay, type MailStore, type Operation } from './mail-store.js';

const keySchema = z.uuid().transform(v => v.toLowerCase());
function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  check(result.success,400,'invalid_request');
  return result.data;
}
function expected(request: FastifyRequest) {
  return input(z.string().regex(/^"[\w-]{1,1024}"$/u),request.headers['if-match']).slice(1,-1);
}
const lookup = (req: FastifyRequest) => input(z.object({id:mailIdSchema}),req.params).id;
const lookupDraft = (req: FastifyRequest) => input(z.object({id:mailDraftIdSchema}),req.params).id;
const keyParam = (req: FastifyRequest) => input(keySchema,lookup(req));
async function read(box: Mailbox, path: string, req: FastifyRequest, reply: FastifyReply, store?: MailStore) {
  switch (path) {
    case '/changes': return changes(box,input(z.strictObject({cursor:mailIdSchema}),req.query).cursor);
    case '/messages/:messageId/attachments/:id': {
      const {messageId,id} = input(z.object({messageId:mailIdSchema,id:mailIdSchema}),req.params);
      const raw = await message(box,messageId);
      const file = parts(raw).files.find(f => f.attachment.id === id);
      check(file,404,'missing');
      const buffer = await bytes(box,raw,file.part,25 * MiB);
      return reply.header('Content-Disposition',"attachment; filename*=UTF-8''" + encodeURIComponent(file.attachment.name))
        .header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'none'; sandbox")
        .type('application/octet-stream').send(buffer);
    }
    case '/drafts/:id': check(store,503,'unavailable'); return (await getDraft(box,store,lookupDraft(req))).draft;
    default: throw new MailFault(404,'missing');
  }
}
// This binding can only be created from a Gmail profile verified with the owner's pinned credential.
// Undo and receipt recovery must not spend any of the ten-second window waiting for Google.
async function localQueue(req: FastifyRequest, store?: MailStore) {
  check(store,503,'unavailable');
  const account = input(mailIdSchema,req.headers['x-jarvis-mail-account']);
  check(await store.ownsAccount(req.server.ownerObjectId,account),409,'account_changed');
  return {account,store};
}

// A suggestion is never a send receipt. An unfinished duplicate is busy, not an unknown outcome.
function cachedSuggestion(op: Operation, fingerprint: string) {
  check(op.fingerprint === fingerprint,409,'key_reused');
  check(op.replay,409,'busy');
  if (op.replay.error) throw new MailFault(op.replay.error.code,op.replay.error.reason,false);
  return op.replay.value;
}

async function mutate(box: Mailbox | undefined, account: string, path: string, req: FastifyRequest, store: MailStore,
  confirm?: Mailbox['call']) {
  const key = input(keySchema,req.headers['idempotency-key']);
  const fingerprint = digest(req.method,path,req.params,req.headers['if-match'],req.body);
  const existing = await store.find(account,key);
  if (existing) return replay(existing,fingerprint);
  const draftId = path.startsWith('/drafts/:id') ? lookupDraft(req) : undefined;
  const lock = draftId ? digest('draft',draftId) : path.startsWith('/labels') ? digest('labels') :
    path === '/actions' ? digest('actions') : undefined;
  if (!await store.reserve(account,key,fingerprint,lock)) {
    const raced = await store.find(account,key);
    check(raced,409,'busy');
    return replay(raced,fingerprint);
  }
  let value: unknown;
  let upload: Buffer | undefined;
  try {
    if (path === '/sends/:id/cancel') {
      input(z.strictObject({}).optional(),req.body);
      value = await store.cancel(account,keyParam(req));
    } else if (!box || box.accountId !== account) throw new MailFault(409,'account_changed');
    else if (path === '/attachments') {
      const {name,mimeType,base64} = input(mailUploadSchema,req.body);
      upload = Buffer.from(base64,'base64');
      check(upload.length <= fileLimit,413,'too_large');
      value = {id:key,name,mimeType,size:upload.length};
    } else if (path === '/actions') value = await actions(box,input(mailActionsSchema,req.body),confirm,() => store.unlock(account,key));
    else if (path.startsWith('/labels')) {
      const id = path === '/labels' ? undefined : lookup(req);
      if (id) check((await userLabel(box,id)).revision === expected(req));
      const target = id ? '/labels/' + id : '/labels';
      if (req.method === 'DELETE') {
        await box.call(target,{method:'DELETE'});
        value = {id,deleted:true};
      } else {
        const result = await box.call(target,{method:id ? 'PATCH' : 'POST',body:input(mailLabelInputSchema,req.body)});
        try { value = label(box,result); } catch { throw new MailFault(503,'uncertain',true); }
      }
    } else if (!draftId) value = await saveDraft(box,store,input(mailDraftCreateSchema,req.body));
    else {
      const revision = expected(req);
      if (req.method === 'PATCH') value = await saveDraft(box,store,input(mailDraftPatchSchema,req.body),draftId,revision);
      else {
        const {draft} = await getDraft(box,store,draftId,revision);
        if (req.method === 'DELETE') {
          await box.call(draftPath(draftId),{method:'DELETE'});
          await store.source(account,draftId,null).catch(() => undefined);
          value = {id:draftId,deleted:true};
        } else {
          input(z.strictObject({}).optional(),req.body);
          canSend(draft);
          // Do not finalize or release the reservation if the SQL commit acknowledgement is lost.
          return store.enqueue({accountId:account,key,draftId,revision}).catch(() => { throw new MailFault(503,'uncertain',true); });
        }
      }
    }
  } catch (e) {
    const error = fault(e);
    await store.complete(account,key,{value:null,error:{code:error.code,reason:error.reason,unknown:error.unknown}});
    throw error;
  }
  try { await store.complete(account,key,{value},upload); }
  catch { throw new MailFault(503,'uncertain',true); }
  return value;
}

export function createMailModule(google: GoogleApiClient | undefined, store: MailStore | undefined, assist: boolean,
  suggestions?: ReplySuggestionPorts, tuning: { readonly readGapMs?: number; readonly quota?: Quota; readonly cooldown?: ReturnType<typeof createCooldown>;
    /** Called after every write, even a failed one, so the durable mirror can read what changed. Never awaited longer than the caller chooses. */
    readonly afterWrite?: (account: string) => Promise<void> } = {}): BackendModule {
  const reads = createMailReads();
  const suggester = suggestions && createReplySuggester(suggestions,Date.now,reads);
  return {id:'mail', tools:[],
    registerServices:app => {
      if (store) store.notify = (accountId,receipt) => {
        try { app.nowEventHub.publish({type:'mail_send_receipt',data:{accountId,receipt}}); }
        catch { app.log.warn('mail.receipt_event_unavailable'); }
      };
      if (assist && google) app.decorate('mailService',{google,reads,...(store ? {store} : {})});
    },
    registerRoutes:async app => {
    const owner = app.ownerObjectId;
    app.addHook('onRequest',async (req,reply) => {
      reply.header('Cache-Control','private, no-store');
      check(req.principal && req.principal.objectId.toLowerCase() === owner.toLowerCase() && !req.agentPrincipal,401,'unauthorized');
    });
    app.setErrorHandler((e,req,reply) => {
      const status = (e as {statusCode?:number}).statusCode;
      const err = status === 413 ? new MailFault(413,'too_large') : status === 400 ? new MailFault(400,'invalid_request') : fault(e);
      // Closed words only, so a refused draft can be told apart without its id, addresses or content.
      const refused = err instanceof UnreadableDraft ? {gap:err.gap.status,parts:err.gap.parts.map(p => p.part + ':' + p.reason)}
        : err instanceof OpenInGmail ? {gap:'unrepresented',parts:[]} : undefined;
      if (refused) req.log.warn(refused,'mail.draft_unreadable');
      if (err.code === 429) reply.header('Retry-After',String(err.retryAfterSeconds));
      reply.code(err.code).send({error:err.reason,message:err.unknown ? 'Outcome unknown. Check Gmail before trying again.' :
        err.explanation ?? err.reason.replaceAll('_',' '),...(err.unknown ? {outcomeUnknown:true} : {}),...(err.code === 429 ? {retryAfterSeconds:err.retryAfterSeconds} : {}),
        ...(err.code === 422 ? {retryable:false} : {})});
    });
    app.get('/mail/status',async () => {
      if (!google) return mailStatus(undefined,false,false,'not_connected');
      try {
        const box = await openMailbox(google,owner,AbortSignal.timeout(20_000));
        if (store) await store.bindAccount(owner,box.accountId);
        return mailStatus(box,!!store,assist,'ready');
      }
      catch (e) { return mailStatus(undefined,false,false,[401,403].includes(fault(e).code) ? 'reconnect' : 'unavailable'); }
    });
    app.get('/mail/sends',async req => {
      const {account,store:queue} = await localQueue(req,store);
      const q = input(z.union([z.strictObject({status:z.literal('queued')}),
        z.strictObject({draftId:mailDraftIdSchema,revision:mailIdSchema})]),req.query);
      return 'status' in q ? {receipts:await queue.sends(account)} : {receipt:(await queue.sends(account,q))[0] ?? null};
    });
    for (const path of ['/sends/:id','/sends/by-key/:id']) app.get('/mail' + path,async req => {
      const {account,store:queue} = await localQueue(req,store);
      const result = (await queue.find(account,keyParam(req)))?.receipt;
      check(result,404,'missing');
      return result;
    });
    app.post('/mail/sends/:id/cancel',async req => {
      const {account,store:queue} = await localQueue(req,store);
      return mutate(undefined,account,'/sends/:id/cancel',req,queue);
    });
    const cooldown = tuning.cooldown ?? createCooldown(owner);
    // One Gmail quota budget and one detail cache per registration, shared by every route below. Presentations can carry
    // inline pictures, so only a few are kept.
    const quota = tuning.quota ?? createQuota();
    const details = createDetailCache<unknown>();
    const presentations = createDetailCache<unknown>(15_000,4);
    const labelCounts = createLabelCounts();
    // The mailbox with every Gmail call charged to `lane`. Status and writes use the `write` lane, which is never refused.
    const open = async (signal: AbortSignal, account: string | undefined, lane: Lane, tally?: Tally) => {
      check(google?.openGmailSession,503,'not_connected');
      return bindMailbox(quota.meter(await google.openGmailSession(signal),lane,tally),owner,account);
    };
    // A throttled mailbox stays paused for the wait Google asked for. No read, list or reader, calls Gmail until then.
    const guarded = async <T>(account: string, work: () => Promise<T>) => {
      cooldown.check(account);
      try { return await work(); } catch (error) { throw cooldown.trip(account,error); }
    };
    const listThreads = createMailList(google,owner,cooldown,tuning.readGapMs,{quota,reads,observe:(account,thread,history) => details.observe(account,thread,history)});
    // One opened conversation or message: cooldown, a shared short-lived cached read and a content-free log line.
    const sharedRead = async (req: FastifyRequest, event: 'mail.detail' | 'mail.presentation', cache: typeof details,
      account: string, thread: string, key: string[], work: (box: Mailbox) => Promise<{ value: unknown; history: string | undefined }>) => {
      const signal = AbortSignal.any([req.signal,AbortSignal.timeout(90_000)]);
      cooldown.check(account);
      const begin = Date.now();
      const tally = newTally();
      let source: DetailSource = 'miss';
      let outcome = 'ok';
      try {
        check(google?.openGmailSession,503,'not_connected');
        const probe = await google.openGmailSession(signal);
        const run = async (stop: AbortSignal) => work(await open(AbortSignal.any([stop,AbortSignal.timeout(90_000)]),account,'read',tally));
        if (!probe.cacheKey) return (await run(signal)).value;
        const result = await cache.load(digest(event,probe.cacheKey,account,...key),account,thread,signal,run);
        source = result.source;
        return result.value;
      } catch (error) {
        outcome = fault(error).reason;
        throw cooldown.trip(account,error);
      } finally {
        // Counts and timings only. Never the thread, message, account, subject or address.
        req.log.info({reason:outcome,source,durationMs:Date.now() - begin,...tally},event);
      }
    };
    for (const path of ['/threads','/home']) app.get('/mail' + path,async req => {
      const account = input(mailIdSchema,req.headers['x-jarvis-mail-account']);
      const signal = AbortSignal.any([req.signal,AbortSignal.timeout(90_000)]);
      const report = (metrics: MailListMetrics) => req.log.info(metrics,'mail.list');
      if (path === '/threads') return listThreads(input(mailThreadsQuerySchema,req.query),account,signal,report);
      const {filter,...q} = input(mailHomeQuerySchema,req.query);
      return listThreads({...q,folder:filter === 'all' || filter === 'unread' ? 'inbox' : filter,
        ...(filter === 'unread' ? {q:'is:unread'} : {})},account,signal,report);
    });
    app.get('/mail/threads/:id',async req => {
      const account = input(mailIdSchema,req.headers['x-jarvis-mail-account']);
      const id = lookup(req);
      const focus = input(z.strictObject({messageId:mailIdSchema.optional()}),req.query).messageId;
      return sharedRead(req,'mail.detail',details,account,id,[id,focus ?? ''],async box => {
        const {history,body} = await detailRead(box,id,focus);
        return {value:body,history};
      });
    });
    // The display-only HTML of one opened message. Only that message is read, and no remote picture is ever fetched.
    app.get('/mail/messages/:messageId/presentation',async req => {
      const account = input(mailIdSchema,req.headers['x-jarvis-mail-account']);
      const {messageId} = input(z.object({messageId:mailIdSchema}),req.params);
      const {threadId} = input(z.strictObject({threadId:mailIdSchema}),req.query);
      return sharedRead(req,'mail.presentation',presentations,account,threadId,[messageId,threadId],async box => {
        const raw = await message(box,messageId);
        check(raw.threadId === threadId,404,'missing');
        return {value:{messageId,threadId,html:await presentationHtml(box,raw)},history:raw.historyId};
      });
    });
    for (const path of ['/labels','/changes','/messages/:messageId/attachments/:id','/drafts/:id']) {
      app.get('/mail' + path,async (req,reply) => {
        const account = input(mailIdSchema,req.headers['x-jarvis-mail-account']);
        return guarded(account,async () => {
          const box = await open(AbortSignal.any([req.signal,AbortSignal.timeout(90_000)]),account,'read');
          return path === '/labels' ? labelCounts(box,error => cooldown.trip(account,error)) : read(box,path,req,reply,store);
        });
      });
    }
    app.post('/mail/reply-suggestion',async req => {
      check(store && suggester,503,'unavailable');
      const account = input(mailIdSchema,req.headers['x-jarvis-mail-account']);
      const key = input(keySchema,req.headers['idempotency-key']);
      const body = input(mailReplySuggestionRequestSchema,req.body);
      const fingerprint = digest(req.method,'/reply-suggestion',body);
      check(await store.ownsAccount(owner,account),409,'account_changed');
      const existing = await store.find(account,key);
      if (existing) return cachedSuggestion(existing,fingerprint);
      suggester.admit();
      const started = Date.now();
      const signal = AbortSignal.any([req.signal,AbortSignal.timeout(60_000)]);
      let outcome = 'ok';
      try {
        return await guarded(account,async () => {
          const box = await open(signal,account,'read');
          if (!await store.reserve(account,key,fingerprint,digest('reply-suggestion',body.messageId))) {
            const raced = await store.find(account,key);
            check(raced,409,'busy');
            return cachedSuggestion(raced,fingerprint);
          }
          let value: MailReplySuggestion;
          try { value = await suggester.suggest(box,body,signal); }
          catch (e) {
            const error = fault(e);
            // A throttle did no work. Dropping the reservation lets the same key try again after Retry-After.
            if (error.code === 429) await store.release(account,key).catch(() => undefined);
            else await store.complete(account,key,{value:null,error:{code:error.code,reason:error.reason,unknown:false}}).catch(() => undefined);
            throw e;
          }
          // A suggestion that cannot be stored is still the answer to this request. The key then simply has no replay.
          await store.complete(account,key,{value}).catch(() => undefined);
          return value;
        });
      } catch (error) {
        outcome = fault(error).reason;
        throw error;
      } finally {
        req.log.info({reason:outcome,durationMs:Date.now() - started},'mail.reply_suggestion');
      }
    });
    for (const [method,paths] of [
      ['POST',['/labels','/actions','/drafts','/attachments','/drafts/:id/send']],
      ['PATCH',['/labels/:id','/drafts/:id']],['DELETE',['/labels/:id','/drafts/:id']],
    ] as const) for (const path of paths) {
      app.route({method,url:'/mail' + path,bodyLimit:(path === '/attachments' ? 15 : 4) * MiB,handler:async req => {
        check(store,503,'unavailable');
        if (path === '/drafts/:id/send') {
          const {account} = await localQueue(req,store);
          const key = input(keySchema,req.headers['idempotency-key']);
          const prior = await store.find(account,key);
          if (prior) return replay(prior,digest(req.method,path,req.params,req.headers['if-match'],req.body));
        }
        const account = input(mailIdSchema,req.headers['x-jarvis-mail-account']);
        check(google?.openGmailSession,503,'not_connected');
        const session = await google.openGmailSession(AbortSignal.timeout(120_000));
        const box = await bindMailbox(quota.meter(session,'write'),owner,account);
        if (path === '/actions' || path.startsWith('/labels')) check(box.modify,403,'permission');
        else check(box.compose,403,'permission');
        // Proving an action's new revision is optional, so unlike the write it stays inside the reader's budget and pause.
        const reader = quota.meter(session,'read');
        const confirm: Mailbox['call'] = target => guarded(box.accountId,() => reader.call(target));
        // A write, even one that fails halfway, may have changed any open thread. Nothing cached before it is served after it.
        try { return await mutate(box,box.accountId,path,req,store,confirm); }
        finally {
          details.clear();
          presentations.clear();
          await tuning.afterWrite?.(box.accountId).catch(() => undefined);
        }
      }});
    }
    if (google && store) {
      const stop = new AbortController();
      let running: Promise<void> | undefined;
      const timer = setInterval(() => {
        if (!running) running = dispatch(store,google,owner,AbortSignal.any([stop.signal,AbortSignal.timeout(120_000)]))
          .catch(() => app.log.warn('mail.queue_unavailable')).finally(() => { running = undefined; });
      },1000);
      timer.unref();
      app.addHook('onClose',async () => { clearInterval(timer); stop.abort(); await running; });
    }
  }};
}
