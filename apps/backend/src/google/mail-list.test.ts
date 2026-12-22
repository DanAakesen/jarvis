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
async function fixture(count = 30, readGapMs = 0) {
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
  app.register(createMailModule(google,undefined,false,undefined,{readGapMs}).registerRoutes);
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
  expect(info).toHaveBeenLastCalledWith({stage:'complete',reason:'ok',rows:30,hydrated:0,reused:30,vanished:0,shared:false,
    durationMs:200,profileMs:100,listMs:100,calls:2,units:11,budget:false},'mail.list');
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
  // The pause belongs to the mailbox, not the token, so a fresh credential cannot start a retry storm.
  state.token = 'new-token';
  expect((await page()).statusCode).toBe(429);
  expect(calls).toHaveLength(7);
  state.token = 'synthetic';
  vi.setSystemTime(Date.now()+19_000);
  expect((await page()).statusCode).toBe(200);
  expect(calls).toHaveLength(39);
});

it('waits out the Retry-After Google sent, in the body, the header and for every list route',async () => {
  const {state,calls,page} = await fixture(2);
  vi.useFakeTimers({toFake:['Date']});
  state.intercept = async path => path === '/threads' ? new Response(null,{status:429,headers:{'retry-after':'7'}}) : undefined;
  const first = await page();
  expect(first.statusCode).toBe(429);
  expect(first.headers['retry-after']).toBe('7');
  expect(first.json()).toEqual({error:'throttled',message:'throttled',retryAfterSeconds:7});
  state.intercept = async () => undefined;
  const paused = await page('/mail/home?filter=needs_reply');
  expect(paused.statusCode).toBe(429);
  expect(paused.headers['retry-after']).toBe('7');
  expect(calls).toHaveLength(2);
  vi.setSystemTime(Date.now()+7_000);
  expect((await page()).statusCode).toBe(200);
});

it('lets one running page serve identical callers and stops upstream work when all of them leave',async () => {
  const {google,state,calls} = await fixture(2);
  const list = createMailList(google,owner,undefined,0);
  const gate = Promise.withResolvers<void>();
  let upstream: AbortSignal | undefined;
  state.intercept = async (path,signal) => {
    if (!path.startsWith('/threads/')) return undefined;
    upstream = signal;
    await gate.promise;
    return undefined;
  };
  const report = vi.fn();
  const read = (signal = new AbortController().signal) => list({folder:'inbox',limit:30},account(),signal,report);
  const [one,two] = [read(),read()];
  await vi.waitFor(() => expect(upstream).toBeDefined());
  gate.resolve();
  expect((await one).items).toHaveLength(2);
  expect((await two).items).toHaveLength(2);
  // One profile, one listing and two thread reads for both callers.
  expect(calls).toHaveLength(4);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({shared:true}));

  calls.length = 0;
  upstream = undefined;
  const hold = Promise.withResolvers<void>();
  state.rows[0]!.historyId = '90';
  state.rows[1]!.historyId = '91';
  state.intercept = async (path,signal) => {
    if (!path.startsWith('/threads/')) return undefined;
    upstream = signal;
    await Promise.race([hold.promise,new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason),{once:true}))]);
    return undefined;
  };
  const [a,b] = [new AbortController(),new AbortController()];
  const pending = [read(a.signal),read(b.signal)].map(p => p.catch(() => 'cancelled'));
  await vi.waitFor(() => expect(upstream).toBeDefined());
  a.abort();
  expect(upstream!.aborted).toBe(false);
  b.abort();
  expect(await Promise.all(pending)).toEqual(['cancelled','cancelled']);
  await vi.waitFor(() => expect(upstream!.aborted).toBe(true));
});

it('starts a fresh page for the next identical request while the abandoned run is still unwinding upstream',async () => {
  const {google,state,calls} = await fixture(2);
  const list = createMailList(google,owner,undefined,0);
  const slow = Promise.withResolvers<void>();
  let held = 0;
  // Upstream ignores the abort until released, like a request that is slow to notice cancellation.
  state.intercept = async path => {
    if (!path.startsWith('/threads/') || held++ > 1) return undefined;
    await slow.promise;
    return new Response(null,{status:503});
  };
  const report = vi.fn();
  const read = (signal: AbortSignal) => list({folder:'inbox',limit:30},account(),signal,report);
  const leaving = new AbortController();
  const abandoned = read(leaving.signal).catch(() => 'cancelled');
  await vi.waitFor(() => expect(held).toBe(2));
  leaving.abort();
  expect(await abandoned).toBe('cancelled');
  const next = await read(new AbortController().signal);
  expect(next.items).toHaveLength(2);
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({shared:false,reason:'ok'}));
  // Two profile and listing calls plus the abandoned and the fresh thread reads.
  expect(calls.filter(url => url.pathname.endsWith('/profile'))).toHaveLength(2);
  slow.resolve();
  await new Promise(resolve => setImmediate(resolve));
  // The old run's unwinding does not disturb a request that starts afterwards.
  expect((await read(new AbortController().signal)).items).toHaveLength(2);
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
  // The reader honours the pause too, without calling Gmail.
  state.intercept = async path => path === '/threads/t0' ? new Response(null,{status:404}) : undefined;
  const reader = await app.inject({url:'/mail/threads/t0',headers});
  expect(reader.statusCode).toBe(429);
  expect(Number(reader.headers['retry-after'])).toBeGreaterThan(0);
  expect(calls).toHaveLength(2);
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
  vi.setSystemTime(Date.now()+600_000);
  expect((await page()).statusCode).toBe(200);
  expect(calls).toHaveLength(5);
});

it('keeps caller cancellation independent while identical callers share one page',async () => {
  const {google,state,calls} = await fixture(1);
  const list = createMailList(google,owner,undefined,0);
  const first = new AbortController(), second = new AbortController();
  const started = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  state.intercept = async (path,signal) => {
    if (!path.startsWith('/threads/')) return undefined;
    started.resolve();
    await Promise.race([complete.promise,new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason),{once:true}))]);
    return undefined;
  };
  const report = vi.fn();
  const read = (signal:AbortSignal) => list({folder:'inbox',limit:30},account(),signal,report);
  const cancelled = read(first.signal), survivor = read(second.signal);
  await started.promise;
  first.abort();
  await expect(cancelled).rejects.toThrow();
  expect(report).toHaveBeenCalledWith(expect.objectContaining({reason:'cancelled'}));
  complete.resolve();
  expect((await survivor).items).toHaveLength(1);
  expect(calls.splice(0)).toHaveLength(3);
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
  const list = createMailList(google,owner,undefined,0);
  await list({folder:'inbox',limit:30},account(),new AbortController().signal,() => {});
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(vi.getTimerCount()).toBe(0);
});

it('spaces thread reads across the mailbox so a cold page cannot burst through the Gmail quota',async () => {
  const {state,calls,page} = await fixture(10,50);
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  const starts: number[] = [];
  state.intercept = async path => { if (path.startsWith('/threads/')) starts.push(Date.now()); return undefined; };
  const result = page();
  await vi.advanceTimersByTimeAsync(2000);
  expect((await result).statusCode).toBe(200);
  expect(calls).toHaveLength(12);
  expect(starts).toHaveLength(10);
  expect(starts.slice(1).every((at,i) => at - starts[i]! >= 50)).toBe(true);
});

it('does not keep a Needs reply decision made without the send-as aliases',async () => {
  const {state,page} = await fixture(1);
  const alias = 'dan.alias@firma.example';
  const thread = {id:'t0',historyId:'2',messages:[{id:'mt0',threadId:'t0',historyId:'2',internalDate:'1000',snippet:'',labelIds:['INBOX'],
    payload:{mimeType:'text/plain',body:{data:Buffer.from('Can you send me the signed contract before Friday?').toString('base64url'),size:50},
      headers:[{name:'From',value:alias},{name:'To',value:email},{name:'Subject',value:'Contract'}]}}]};
  let aliases: Response | undefined = new Response(null,{status:500});
  state.rows[0]!.historyId = '2';
  state.intercept = async path => {
    if (path === '/threads/t0') return Response.json(thread);
    if (path === '/messages/mt0') return Response.json(thread.messages[0]);
    if (path === '/settings/sendAs') {
      const answer = aliases;
      aliases = undefined;
      return answer ?? Response.json({sendAs:[{sendAsEmail:email,isPrimary:true},{sendAsEmail:alias,verificationStatus:'accepted'}]});
    }
    return undefined;
  };
  const ids = async () => mailPageSchema.parse((await page('/mail/threads?folder=needs_reply')).json()).items.map(item => item.threadId);
  // The alias is unknown while the lookup fails, so the thread shows. That answer must not outlive the request.
  expect(await ids()).toEqual(['t0']);
  expect(await ids()).toEqual([]);
});

it('lists only threads whose latest incoming mail personally asks the owner, in English and Danish, for Mail and Home alike',async () => {
  const {state,calls,page} = await fixture(7);
  const text = (data: string) => ({mimeType:'text/plain',body:{data:Buffer.from(data).toString('base64url'),size:data.length}});
  const mail = (id: string,from: string,subject: string,body: string,labels = ['INBOX'],to = email) => ({id:'m' + id,threadId:id.slice(0,2),historyId:'1',
    internalDate:'1000',snippet:'',labelIds:labels,payload:{...text(body),headers:[{name:'From',value:from},{name:'To',value:to},{name:'Subject',value:subject}]}});
  const threads: Record<string,ReturnType<typeof mail>[]> = {
    t0:[mail('t0','Maria <maria@firma.example>','Contract','Hi Dan,\nCan you send me the signed contract before Friday?')],
    t1:[mail('t1','Kasper <kasper@firma.example>','Tilbud','Hej Dan,\nHvad synes du om tilbuddet?')],
    t2:[mail('t2','Shop <orders@shop.example>','Your receipt','Thanks for your order. Order number 44. Questions? Reply to this email.')],
    t3:[mail('t3','News <news@paper.example>','Weekly','Can you believe these prices? Unsubscribe here.')],
    t4:[mail('t4','Maria <maria@firma.example>','Plan','Can you send the plan?'),mail('t4b',email,'Re: Plan','Sent.',['SENT'],'maria@firma.example')],
    t5:[mail('t5','Maria <maria@firma.example>','Re: Plan','Thanks!\n\nOn Mon, Dan wrote:\n> Can you send the plan?')],
    t6:[mail('t6','Maria <maria@firma.example>','Note','Dinner?')],
  };
  state.intercept = async path => {
    const id = /^\/threads\/(t\d)$/u.exec(path)?.[1];
    if (id) return Response.json({id,historyId:'2',messages:threads[id]});
    const single = /^\/messages\/m(t\d)(b?)$/u.exec(path);
    if (single) return Response.json(threads[single[1]!]!.find(m => m.id === 'm' + single[1] + single[2]) ?? threads[single[1]!]![0]);
    if (path === '/settings/sendAs') return Response.json({sendAs:[{sendAsEmail:email,isPrimary:true}]});
    return undefined;
  };
  for (const url of ['/mail/threads?folder=needs_reply','/mail/home?filter=needs_reply']) {
    const result = await page(url);
    expect([url,result.statusCode,result.statusCode === 200 ? '' : result.body]).toEqual([url,200,'']);
    expect(mailPageSchema.parse(result.json()).items.map(item => item.threadId)).toEqual(['t0','t1']);
  }
  const query = calls.map(url => url.searchParams.get('q')).find(Boolean)!;
  expect(query).toContain('-category:promotions');
  expect(calls.some(url => url.pathname.includes('/modify'))).toBe(false);
});

it('keeps the Needs reply page alive when one thread has an unreadable message and still lists the readable asks beside it',async () => {
  const {state,page,info} = await fixture(3);
  const data = (text: string) => ({data:Buffer.from(text).toString('base64url'),size:Buffer.byteLength(text)});
  const bad = {data:'***',size:3};
  const ask = 'Hi Dan,\nCan you send me the signed contract before Friday?';
  const mail = (id: string,parts: unknown[]) => ({id:'m' + id,threadId:id,historyId:'1',internalDate:'1000',snippet:'',labelIds:['INBOX'],
    payload:{mimeType:'multipart/alternative',parts,headers:[{name:'From',value:'Maria <maria@firma.example>'},{name:'To',value:email},{name:'Subject',value:'Contract'}]}});
  const threads: Record<string,ReturnType<typeof mail>> = {
    t0:mail('t0',[{mimeType:'text/plain',body:data(ask)},{mimeType:'text/html',body:bad}]),
    t1:mail('t1',[{mimeType:'text/plain',body:bad},{mimeType:'text/html',body:bad}]),
    t2:mail('t2',[{mimeType:'text/plain',body:data(ask)}]),
  };
  state.intercept = async path => {
    const id = /^\/threads\/(t\d)$/u.exec(path)?.[1];
    if (id) return Response.json({id,historyId:'2',messages:[threads[id]]});
    const single = /^\/messages\/m(t\d)$/u.exec(path);
    if (single) return Response.json(threads[single[1]!]);
    if (path === '/settings/sendAs') return Response.json({sendAs:[{sendAsEmail:email,isPrimary:true}]});
    return undefined;
  };
  const result = await page('/mail/threads?folder=needs_reply');
  expect(result.statusCode).toBe(200);
  expect(mailPageSchema.parse(result.json()).items.map(item => item.threadId)).toEqual(['t0','t2']);
  expect(info).toHaveBeenLastCalledWith(expect.objectContaining({unreadable:1,reason:'ok'}),'mail.list');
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

it('requests metadata-format reads without MIME parts or bodies on threads and drafts',async () => {
  const {state,calls,page} = await fixture(1);
  expect((await page()).json().items[0].hasAttachments).toBe(true);
  state.intercept = async path => {
    if (path === '/drafts') return Response.json({drafts:[{id:'d',message:{id:'mt0',threadId:'t0'}}]});
    if (path === '/messages/mt0') return Response.json(row('t0','1').messages[0]);
    return undefined;
  };
  expect((await page('/mail/threads?folder=drafts')).json().items[0]).toMatchObject({draftId:'d',hasAttachments:true});
  for (const index of [2,5]) {
    expect(calls[index]!.searchParams.get('format')).toBe('metadata');
    const fields = calls[index]!.searchParams.get('fields')!;
    expect(fields).toContain('payload(mimeType,headers)');
    expect(fields).not.toMatch(/data|attachmentId|\bparts\b|\bbody\b/u);
    expect(calls[index]!.searchParams.getAll('metadataHeaders')).toContain('Subject');
  }
});

it('estimates list attachments from the top-level type of a metadata row and keeps ordinary mail clean',async () => {
  const {state,page} = await fixture(1);
  let type = 'text/plain';
  state.intercept = async path => {
    if (path !== '/threads/t0') return undefined;
    const result = row('t0');
    const message = result.messages[0]!;
    return Response.json({...result,messages:[{...message,payload:{mimeType:type,headers:message.payload.headers}}]});
  };
  expect((await page()).json().items[0].hasAttachments).toBe(false);
  type = 'multipart/alternative';
  state.rows[0]!.historyId = '2';
  expect((await page()).json().items[0].hasAttachments).toBe(false);
  type = 'multipart/mixed';
  state.rows[0]!.historyId = '3';
  expect((await page()).json().items[0].hasAttachments).toBe(true);
});
