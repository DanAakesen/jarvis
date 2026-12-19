import { afterEach, expect, it, vi } from 'vitest';
import Fastify, { LogController } from 'fastify';
import { mailPageSchema } from '@jarvis/contracts';
import { createGoogleApiClient } from './api-client.js';
import { createMailModule } from './mail-routes.js';
import { createMailList } from './mail-list.js';
import { digest, openMailbox } from './mail-session.js';
import { actions } from './mail-read.js';

const owner = 'synthetic-owner';
const email = 'fixture@example.org';
const account = (address = email) => digest('mail',owner,address);
const headers = {'x-jarvis-mail-account':account()};
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(apps.splice(0).map(app => app.close())); });

function row(id: string, historyId?: string) {
  return {id, historyId, messages:[{id:'m' + id, threadId:id, historyId:historyId ?? '1',
    internalDate:'1000', snippet:'private snippet?', labelIds:['INBOX'],
    payload:{mimeType:'multipart/mixed', headers:[{name:'From',value:'friend@example.org'},{name:'Subject',value:'private subject'}],
      parts:[{mimeType:'multipart/related',parts:[{mimeType:'text/html',body:{size:42}},
        {mimeType:'application/pdf',filename:'private.pdf',body:{size:512}}]}]}}]};
}
async function fixture(count = 30) {
  const calls: URL[] = [];
  const state = {
    email, token:'synthetic', historyId:'1000',
    rows:Array.from({length:count},(_,i) => ({id:'t' + i, historyId:String(i + 1) as string | undefined})),
    intercept:(async () => undefined) as (path:string,signal:AbortSignal) => Promise<Response | undefined>,
  };
  const google = createGoogleApiClient({
    tokens:{getToken:async () => state.token, scopesFor:() => ['https://www.googleapis.com/auth/gmail.modify']},
    fetch:async (input,init) => {
      const url = new URL(String(input));
      calls.push(url);
      const path = url.pathname.split('/users/me')[1]!;
      const custom = await state.intercept(path,init!.signal!);
      if (custom) return custom;
      if (path === '/profile') return Response.json({emailAddress:state.email,historyId:state.historyId});
      if (path === '/threads') return Response.json({threads:state.rows});
      const item = state.rows.find(r => path === '/threads/' + r.id);
      if (item) return Response.json(row(item.id,item.historyId));
      return new Response(null,{status:404});
    },
  });
  const app = Fastify({logController:new LogController({disableRequestLogging:true})});
  const info = vi.spyOn(app.log,'info');
  apps.push(app);
  app.decorate('ownerObjectId',owner);
  app.addHook('onRequest',async req => { req.principal = {objectId:owner} as never; });
  app.register(createMailModule(google,undefined,false).registerRoutes);
  await app.ready();
  const page = (url = '/mail/threads', address = email) => app.inject({url,headers:{'x-jarvis-mail-account':account(address)}});
  return {app,google,calls,state,page,info};
}

it('measures repeated default pages including profile verification and listing',async () => {
  const {state,calls,page,info} = await fixture();
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  state.intercept = async () => { await new Promise(resolve => setTimeout(resolve,100)); return undefined; };
  async function measure() {
    calls.length = 0;
    const start = Date.now();
    const result = page().then(res => ({data:mailPageSchema.parse(res.json()),elapsed:Date.now()-start,calls:calls.length}));
    await vi.advanceTimersByTimeAsync(1500);
    const {data,...stats} = await result;
    expect(data.items).toHaveLength(30);
    expect(data.items.every(item => item.hasAttachments)).toBe(true);
    return stats;
  }
  expect(await measure()).toEqual({calls:32,elapsed:1000});
  expect(await measure()).toEqual({calls:2,elapsed:200});
  expect(info).toHaveBeenLastCalledWith({stage:'complete',reason:'ok',rows:30,hydrated:0,reused:30,vanished:0,
    durationMs:200,profileMs:100,listMs:100},'mail.list');
  state.rows[0]!.historyId = '401';
  expect(await measure()).toEqual({calls:3,elapsed:300});
});

const refusal = (...reasons: string[]) => Response.json({error:{message:'private', errors:reasons.map(reason => ({reason}))}},{status:403});

it.each([
  ['rateLimitExceeded','rate-limit'],['userRateLimitExceeded','rate-limit'],['dailyLimitExceeded','quota'],['quotaExceeded','quota'],
  ['RATE_LIMIT_EXCEEDED','rate-limit'],['QUOTA_EXCEEDED','quota'],
])('maps explicit Gmail %s to 429 and reports only the safe reason',async (reason,category) => {
  const {state,page,info,calls} = await fixture();
  state.intercept = async path => path !== '/threads' ? undefined : reason.includes('_')
    ? Response.json({error:{details:[{reason,metadata:{message:'private'}}]}},{status:403}) : refusal(reason);
  const response = await page('/mail/threads?q=private');
  expect(response.statusCode).toBe(429);
  expect(response.json()).toEqual({error:'throttled',message:'throttled',retryAfterSeconds:30});
  expect(calls).toHaveLength(2);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({stage:'list',reason:category,hydrated:0}),'mail.list');
  expect(JSON.stringify(info.mock.calls)).not.toContain('private');
  expect(JSON.stringify(info.mock.calls)).not.toContain(account());
});

it('does not infer throttling from permission, prose, mixed reasons or malformed or oversized envelopes',async () => {
  const {state,page,info} = await fixture(1);
  for (const response of [
    refusal('domainPolicy'),refusal('forbidden','quotaExceeded'),refusal('insufficientPermissions','rateLimitExceeded'),
    Response.json({error:{message:'rateLimitExceeded',status:'PERMISSION_DENIED'}},{status:403}),
    new Response('{"error":{"errors":[{"reason":"quotaExceeded"}]',{status:403}),
    Response.json({error:{errors:[{reason:'quotaExceeded'}],message:'x'.repeat(16_384)}},{status:403}),
    new Response(null,{status:403}),new Response(null,{status:403,headers:{'www-authenticate':'Bearer error="insufficient_scope"'}}),
  ]) {
    state.intercept = async () => response;
    const result = await page();
    expect(result.statusCode).toBe(403);
    expect(result.json()).toEqual({error:'permission',message:'permission'});
  }
  expect(info).toHaveBeenCalledWith(expect.objectContaining({stage:'profile',reason:'insufficient-scope'}),'mail.list');
  state.intercept = async () => new Response(null,{status:401});
  expect((await page()).json().error).toBe('reconnect');
  state.intercept = async () => undefined;
  expect((await page()).statusCode).toBe(200);
});

it('does not retry or report an ambiguous Gmail write as a confirmed quota rejection or affect other APIs',async () => {
  const {state,google,calls} = await fixture();
  const options = {signal:new AbortController().signal,method:'POST' as const};
  state.intercept = async () => refusal('rateLimitExceeded');
  await expect(google.request('gmail','/users/me/drafts/send',options)).rejects.toMatchObject({kind:'throttled',statusCode:403});
  for (const api of ['calendar','drive'] as const) {
    await expect(google.request(api,'/fixture',options)).rejects.toMatchObject({kind:'forbidden',statusCode:403});
  }
  state.intercept = async () => new Response(null,{status:503});
  await expect(google.request('gmail','/users/me/drafts/send',options)).rejects.toMatchObject({kind:'uncertain'});
  expect(calls).toHaveLength(4);
});

it('stops issuing row work on terminal error, aborts peers, and cools down only that account and credential',async () => {
  const {state,calls,page,info} = await fixture();
  vi.useFakeTimers({toFake:['Date']});
  let aborted = 0;
  state.intercept = async (path,signal) => {
    if (!path.startsWith('/threads/')) return undefined;
    if (path === '/threads/t0') return refusal('userRateLimitExceeded');
    return new Promise((_,reject) => signal.addEventListener('abort',() => { aborted++; reject(signal.reason); },{once:true}));
  };
  expect((await page()).statusCode).toBe(429);
  expect(calls).toHaveLength(6);
  expect(aborted).toBe(3);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({stage:'thread',reason:'rate-limit',rows:30,hydrated:4}),'mail.list');
  vi.setSystemTime(Date.now()+11_000);
  state.intercept = async () => undefined;
  const cooled = await page('/mail/home');
  expect(cooled.statusCode).toBe(429);
  expect(cooled.json().retryAfterSeconds).toBe(19);
  expect(calls).toHaveLength(6);
  expect((await page('/mail/threads','other@example.org')).statusCode).toBe(409);
  expect(calls).toHaveLength(7);
  state.token = 'new-token';
  expect((await page()).statusCode).toBe(200);
  state.token = 'synthetic';
  vi.setSystemTime(Date.now()+19_000);
  expect((await page()).statusCode).toBe(200);
  expect(calls).toHaveLength(71);
});

it('backs off on profile 429 and keeps status and unrelated detail reads independent',async () => {
  const {app,state,calls,page,info} = await fixture(1);
  state.intercept = async () => new Response(null,{status:429});
  expect((await page()).statusCode).toBe(429);
  expect((await page()).statusCode).toBe(429);
  expect(calls).toHaveLength(1);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({stage:'profile',reason:'throttled'}),'mail.list');
  expect(info).toHaveBeenCalledWith(expect.objectContaining({stage:'cooldown',reason:'throttled'}),'mail.list');
  expect((await app.inject('/mail/status')).json().state).toBe('unavailable');
  state.intercept = async path => path === '/threads/t0' ? new Response(null,{status:404}) : undefined;
  expect((await app.inject({url:'/mail/threads/t0',headers})).statusCode).toBe(404);
});

it('validates every account, listing, revision and expiry before reuse, including filtered views',async () => {
  const {state,calls,page} = await fixture(3);
  vi.useFakeTimers({toFake:['Date']});
  const first = (await page()).json();
  expect(calls.splice(0)).toHaveLength(5);
  state.rows[1]!.historyId = '401';
  state.historyId = '2000';
  const refreshed = (await page()).json();
  expect(calls.splice(0)).toHaveLength(3);
  expect(refreshed.syncCursor).not.toEqual(first.syncCursor);
  expect(refreshed.items[1].revision).not.toEqual(first.items[1].revision);
  expect(refreshed.items[0]).toEqual(first.items[0]);
  expect((await page('/mail/threads?folder=waiting')).json().items).toEqual([]);
  expect(calls.splice(0)).toHaveLength(5);
  state.email = 'other@example.org';
  expect((await page()).statusCode).toBe(409);
  expect(calls.splice(0)).toHaveLength(1);
  const other = (await page('/mail/threads',state.email)).json();
  expect(calls.splice(0)).toHaveLength(5);
  expect(other.items[0].revision).not.toEqual(first.items[0].revision);
  state.email = email;
  state.rows[0]!.historyId = undefined;
  state.rows[1]!.historyId = '402';
  state.intercept = async path => path === '/threads/t1' ? Response.json(row('t1','403')) : undefined;
  for (let i=0;i<2;i++) {
    expect((await page()).statusCode).toBe(200);
    expect(calls.splice(0)).toHaveLength(4);
  }
  vi.setSystemTime(Date.now()+60_000);
  expect((await page()).statusCode).toBe(200);
  expect(calls).toHaveLength(5);
});

it('keeps caller cancellation independent, including concurrent reads of identical pages',async () => {
  const {google,state,calls} = await fixture(1);
  const list = createMailList(google,owner);
  const first = new AbortController(), second = new AbortController();
  const bothStarted = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  let started = 0;
  state.intercept = async (path,signal) => {
    if (!path.startsWith('/threads/')) return undefined;
    if (++started === 2) bothStarted.resolve();
    await Promise.race([complete.promise,new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason),{once:true}))]);
    return undefined;
  };
  const report = vi.fn();
  const read = (signal:AbortSignal) => list({folder:'inbox',limit:30},account(),signal,report);
  const cancelled = read(first.signal), survivor = read(second.signal);
  await bothStarted.promise;
  first.abort();
  await expect(cancelled).rejects.toThrow();
  expect(report).toHaveBeenCalledWith(expect.objectContaining({stage:'thread',reason:'cancelled'}));
  complete.resolve();
  expect((await survivor).items).toHaveLength(1);
  expect(calls.splice(0)).toHaveLength(6);
  expect((await read(second.signal)).items).toHaveLength(1);
  expect(calls).toHaveLength(2);
});

it('cannot use a cached summary to authorize a stale action',async () => {
  const {state,page,calls,google} = await fixture(1);
  const item = (await page()).json().items[0];
  calls.length = 0;
  state.rows[0]!.historyId = '2000';
  const box = await openMailbox(google,owner,new AbortController().signal,account());
  const result = await actions(box,{action:'archive',items:[{threadId:item.threadId,expectedRevision:item.revision}]});
  expect(result.results[0]!.status).toBe('conflict');
  expect(calls.map(url => url.pathname.split('/users/me')[1])).toEqual(['/profile','/threads/t0']);
});

it('expires an idle page with one cleanup timer and releases the timer',async () => {
  const {google} = await fixture();
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  const list = createMailList(google,owner);
  await list({folder:'inbox',limit:30},account(),new AbortController().signal,() => {});
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(vi.getTimerCount()).toBe(0);
});

it('stops starting detail reads when a thread disappears even without history IDs',async () => {
  const {state,calls,page} = await fixture(30);
  for (const item of state.rows) item.historyId = undefined;
  state.intercept = async path => {
    if (path === '/threads/t0') {
      state.rows.shift();
      return new Response(null,{status:404});
    }
    return undefined;
  };
  const result = await page();
  expect(result.statusCode).toBe(200);
  expect(result.json().items.map((item:{threadId:string}) => item.threadId)).toEqual(state.rows.map(r => r.id));
  // Profile, two listings, at most four initial details, then 29 fresh details.
  expect(calls.length).toBeLessThanOrEqual(36);
});

it('reconciles one vanished row against a fresh listing and never masks persistent or systemic failures',async () => {
  const {state,calls,page,info} = await fixture(3);
  state.intercept = async path => {
    if (path === '/threads/t1') {
      state.rows.splice(1,1);
      return new Response(null,{status:404});
    }
    return undefined;
  };
  expect((await page()).json().items.map((item:{threadId:string}) => item.threadId)).toEqual(['t0','t2']);
  expect(calls.splice(0)).toHaveLength(6);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({stage:'complete',vanished:1,reused:2}),'mail.list');
  for (const status of [404,403,503]) {
    state.rows[0]!.historyId = String(status);
    state.intercept = async path => path === '/threads/t0' ? new Response(null,{status}) : undefined;
    const result = await page();
    expect(result.statusCode).toBe(status);
    expect(result.json()).not.toHaveProperty('items');
    expect(calls.splice(0)).toHaveLength(status === 404 ? 4 : 3);
  }
  state.intercept = async path => path === '/threads' ? new Response(null,{status:404}) : undefined;
  expect((await page()).statusCode).toBe(404);
  expect(calls).toHaveLength(2);
});

it('requests nested attachment metadata without body bytes on threads and drafts',async () => {
  const {state,calls,page} = await fixture(1);
  expect((await page()).json().items[0].hasAttachments).toBe(true);
  state.intercept = async path => {
    if (path === '/drafts') return Response.json({drafts:[{id:'d',message:{id:'mt0',threadId:'t0'}}]});
    if (path === '/messages/mt0') return Response.json(row('t0','1').messages[0]);
    return undefined;
  };
  expect((await page('/mail/threads?folder=drafts')).json().items[0]).toMatchObject({draftId:'d',hasAttachments:true});
  for (const index of [2,5]) {
    const fields = calls[index]!.searchParams.get('fields')!;
    expect(fields).toContain('body(size),parts(mimeType,filename,headers,body(size),parts(');
    expect(fields).not.toMatch(/data|attachmentId|\bparts(?!\()|\bbody(?!\(size\))/u);
  }
});

it('detects disposition-only attachments, excludes ordinary text, and refuses truncated trees',async () => {
  const {state,page} = await fixture(1);
  let part:unknown = {mimeType:'text/plain',body:{size:2}};
  state.intercept = async path => {
    if (path !== '/threads/t0') return undefined;
    const result = row('t0');
    return Response.json({...result,messages:[{...result.messages[0],payload:{...result.messages[0]!.payload,parts:[part]}}]});
  };
  expect((await page()).json().items[0].hasAttachments).toBe(false);
  part = {mimeType:'text/plain',headers:[{name:'Content-Disposition',value:'attachment'}],body:{size:0}};
  expect((await page()).json().items[0].hasAttachments).toBe(true);
  for (let i=0;i<32;i++) part = {mimeType:'multipart/mixed',parts:[part]};
  expect((await page()).statusCode).toBe(413);
});
