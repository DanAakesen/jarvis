import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { LogController } from 'fastify';
import { mailDetailSchema, mailPageSchema } from '@jarvis/contracts';
import { createGoogleApiClient } from './api-client.js';
import { createMailModule } from './mail-routes.js';
import { createDetailCache } from './mail-detail.js';
import { createQuota, quotaUnits, type Quota } from './mail-throttle.js';
import { digest } from './mail-session.js';

// Synthetic mailbox only: no network, no real address, no model.
const owner = 'synthetic-owner';
const email = 'fixture@example.org';
const account = digest('mail',owner,email);
const headers = {'x-jarvis-mail-account':account};
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(apps.splice(0).map(app => app.close())); });

type Msg = ReturnType<typeof mail>;
const text = (data: string) => ({mimeType:'text/plain',body:{data:Buffer.from(data).toString('base64url'),size:data.length}});
function mail(thread: string, from: string, subject: string, body: string, labels = ['INBOX'], to = email, id = 'm' + thread) {
  return {id,threadId:thread,historyId:'1',internalDate:'1000',snippet:'',labelIds:labels,
    payload:{...text(body),headers:[{name:'From',value:from},{name:'To',value:to},{name:'Subject',value:subject}]}};
}
const gmailPath = (url: URL) => url.pathname.split('/users/me')[1]!;
const unitsOf = (url: URL) => quotaUnits(gmailPath(url) + url.search);

async function fixture(count = 30, quota?: Quota) {
  const calls: URL[] = [];
  const state = {
    rows: Array.from({length:count},(_,i) => ({id:'t' + i,historyId:'1'})),
    threads: {} as Record<string,Msg[]>,
    intercept: (async () => undefined) as (path: string, signal: AbortSignal) => Promise<Response | undefined>,
  };
  const messages = (id: string) => state.threads[id] ?? [mail(id,'Friend <friend@firma.example>','FYI private subject','Just an update, nothing needed.')];
  const google = createGoogleApiClient({
    tokens:{getToken:async () => 'synthetic',scopesFor:() => ['https://www.googleapis.com/auth/gmail.modify']},
    fetch:async (input,init) => {
      const url = new URL(String(input));
      calls.push(url);
      const path = url.pathname.split('/users/me')[1]!;
      const custom = await state.intercept(path,init!.signal!);
      if (custom) return custom;
      if (path === '/profile') return Response.json({emailAddress:email,historyId:'1000'});
      if (path === '/settings/sendAs') return Response.json({sendAs:[{sendAsEmail:email,isPrimary:true}]});
      if (path === '/threads') return Response.json({threads:state.rows});
      const thread = /^\/threads\/(t\d+)$/u.exec(path)?.[1];
      if (thread) {
        const row = state.rows.find(r => r.id === thread);
        // Gmail's metadata format has no bodies.
        const metadata = url.searchParams.get('format') === 'metadata';
        return Response.json({id:thread,historyId:row?.historyId ?? '1',
          messages:messages(thread).map(m => metadata ? {...m,payload:{mimeType:m.payload.mimeType,headers:m.payload.headers}} : m)});
      }
      const single = /^\/messages\/m(t\d+)$/u.exec(path)?.[1];
      if (single) return Response.json(messages(single)[0]);
      return new Response(null,{status:404});
    },
  });
  const app = Fastify({logController:new LogController({disableRequestLogging:true})});
  const info = vi.spyOn(app.log,'info');
  apps.push(app);
  app.decorate('ownerObjectId',owner);
  app.addHook('onRequest',async req => { req.principal = {objectId:owner} as never; });
  app.register(createMailModule(google,undefined,false,undefined,{readGapMs:0,...(quota ? {quota} : {})}).registerRoutes);
  await app.ready();
  const get = (url: string) => app.inject({url,headers});
  const spent = () => calls.reduce((sum,url) => sum + unitsOf(url),0);
  const sources = () => info.mock.calls.filter(c => c[1] === 'mail.detail').map(c => (c[0] as {source:string}).source);
  return {app,calls,state,get,info,spent,sources};
}

describe('Gmail quota units', () => {
  it('prices calls from the documented table, where format=full costs three times metadata', () => {
    expect(quotaUnits('/threads?maxResults=30')).toBe(10);
    expect(quotaUnits('/threads/t1?format=metadata&fields=id')).toBe(40);
    expect(quotaUnits('/threads/t1?format=full&fields=id')).toBe(120);
    expect(quotaUnits('/threads/t1')).toBe(120);
    expect(quotaUnits('/messages/m1?format=metadata')).toBe(20);
    expect(quotaUnits('/messages/m1?format=full')).toBe(60);
    expect(quotaUnits('/history?startHistoryId=1')).toBe(2);
    expect(quotaUnits('/profile?fields=emailAddress')).toBe(1);
    expect(quotaUnits('/messages/send','POST')).toBe(100);
    expect(quotaUnits('/messages/m1/modify','POST')).toBe(5);
  });

  it('refuses a lane at its cap with the seconds until room, charges nothing for a refusal and never refuses a write',() => {
    vi.useFakeTimers({toFake:['Date']});
    const quota = createQuota(1000,600);
    expect(quota.take('list',500)).toBe(0);
    expect(quota.take('list',100)).toBe(0);
    vi.setSystemTime(Date.now() + 20_000);
    expect(quota.take('list',10)).toBe(40);
    // The reader keeps the remaining 400 units.
    expect(quota.take('read',400)).toBe(0);
    expect(quota.take('read',1)).toBeGreaterThan(0);
    expect(quota.take('write',100)).toBe(0);
    vi.setSystemTime(Date.now() + 62_000);
    // The refused calls cost nothing. The 1,100 spent units have all left the window, so the lane is empty again.
    expect(quota.take('list',600)).toBe(0);
  });
});

describe('Mail reader under Gmail quota', () => {
  it('costs one cold page 1,211 units, not 3,610, and keeps Home, Mail and thread navigation far below the minute quota',async () => {
    const {get,spent,sources} = await fixture(30);
    const cold = await get('/mail/threads');
    expect(mailPageSchema.parse(cold.json()).items).toHaveLength(30);
    // profile 1 + list 10 + 30 metadata thread reads at 40 each.
    expect(spent()).toBe(1211);
    for (const url of ['/mail/home?filter=all','/mail/home?filter=unread','/mail/threads']) expect((await get(url)).statusCode).toBe(200);
    for (const id of ['t0','t1','t2']) expect((await get('/mail/threads/' + id)).statusCode).toBe(200);
    for (const id of ['t0','t1']) expect((await get('/mail/threads/' + id)).statusCode).toBe(200);
    expect((await get('/mail/threads')).statusCode).toBe(200);
    expect(sources()).toEqual(['miss','miss','miss','hit','hit']);
    // 1,211 cold + four repeat pages at 11 + three details at 121.
    expect(spent()).toBe(1211 + 4 * 11 + 3 * 121);
    expect(spent()).toBeLessThan(6000 * 0.4);
  });

  it('stops a cold page at its own budget with Retry-After, keeps the reader working and converges on retry without pausing Mail',async () => {
    vi.useFakeTimers({toFake:['Date']});
    const {get,calls,spent} = await fixture(30,createQuota(2000,1000));
    const first = await get('/mail/threads');
    expect(first.statusCode).toBe(429);
    expect(Number(first.headers['retry-after'])).toBeGreaterThan(0);
    expect(first.json()).toMatchObject({error:'throttled',retryAfterSeconds:Number(first.headers['retry-after'])});
    const afterFirst = calls.length;
    expect(spent()).toBeLessThanOrEqual(1000);
    // The list lane is full but the reader is not, and our own refusal is not a Gmail throttle, so nothing is paused.
    expect((await get('/mail/threads/t0')).statusCode).toBe(200);
    const readerCalls = calls.length - afterFirst;
    const again = await get('/mail/threads');
    expect(again.statusCode).toBe(429);
    expect(calls.length - afterFirst).toBe(readerCalls);
    vi.setSystemTime(Date.now() + 61_000);
    const done = await get('/mail/threads');
    expect(done.statusCode).toBe(200);
    expect(mailPageSchema.parse(done.json()).items).toHaveLength(30);
    // Whatever the first attempt had hydrated is not read again.
    expect(calls.filter(url => gmailPath(url) === '/threads/t0' && url.searchParams.get('format') === 'metadata')).toHaveLength(1);
  });

  it('honours a Gmail Retry-After for the reader and starts no retry storm while paused',async () => {
    const {get,calls,state,info} = await fixture(2);
    state.intercept = async () => new Response(null,{status:429,headers:{'retry-after':'9'}});
    const first = await get('/mail/threads/t0');
    expect(first.statusCode).toBe(429);
    expect(first.headers['retry-after']).toBe('9');
    const seen = calls.length;
    state.intercept = async () => undefined;
    for (const url of ['/mail/threads/t0','/mail/threads','/mail/home?filter=all','/mail/labels']) {
      const paused = await get(url);
      expect(paused.statusCode).toBe(429);
      expect(Number(paused.headers['retry-after'])).toBeLessThanOrEqual(9);
    }
    expect(calls).toHaveLength(seen);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({reason:'throttled',budget:false}),'mail.detail');
  });

  describe('production incident shape: list of 30, list of 25 five seconds later, then the reader', () => {
    const at = (start: number, seconds: number) => vi.setSystemTime(start + seconds * 1000);
    const secondPage = (state: Awaited<ReturnType<typeof fixture>>['state']) => {
      state.rows = Array.from({length:25},(_,i) => ({id:'t' + (100 + i),historyId:'1'}));
    };
    // The old reader spent 10 + 120 per thread, so these two pages alone were 6,620 units against 6,000 a minute.
    const oldUnits = (10 + 30 * 120) + (10 + 25 * 120);

    it('costs 2,222 units with no Gmail throttle at all and leaves the reader its reserve',async () => {
      vi.useFakeTimers({toFake:['Date']});
      const start = Date.now();
      const {get,spent,calls,state} = await fixture(30,createQuota());
      expect((await get('/mail/threads')).statusCode).toBe(200);
      expect(spent()).toBe(1 + 10 + 30 * 40);
      at(start,5);
      secondPage(state);
      const second = await get('/mail/threads');
      expect(second.statusCode).toBe(200);
      expect(mailPageSchema.parse(second.json()).items).toHaveLength(25);
      expect(spent()).toBe(1211 + 1 + 10 + 25 * 40);
      expect(spent()).toBeLessThan(oldUnits / 2.5);
      for (const [seconds,id] of [[8,'t0'],[9,'t100']] as const) {
        at(start,seconds);
        expect((await get('/mail/threads/' + id)).statusCode).toBe(200);
      }
      // Two pages, two opens at 121 units each. The reader still has at least its 1,800-unit reserve of the 4,800 budget.
      expect(spent()).toBe(2222 + 2 * 121);
      expect(4800 - spent()).toBeGreaterThanOrEqual(1800);
      expect(calls.some(url => url.searchParams.get('format') === 'full' && gmailPath(url).startsWith('/threads/t')))
        .toBe(true);
    });

    it('answers a Google throttle at the thread stage with no Gmail call for the list at +1s and both opens at +3s and +4s, then reads again',async () => {
      vi.useFakeTimers({toFake:['Date']});
      const start = Date.now();
      const {get,spent,calls,state,info} = await fixture(30,createQuota());
      expect((await get('/mail/threads')).statusCode).toBe(200);
      at(start,5);
      secondPage(state);
      let threadReads = 0;
      // Something outside this replica has used the user's minute, so Google refuses the eleventh thread read.
      state.intercept = async path => /^\/threads\/t1\d\d$/u.test(path) && ++threadReads > 10
        ? new Response(null,{status:429,headers:{'retry-after':'12'}}) : undefined;
      const limited = await get('/mail/threads');
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBe('12');
      expect(info).toHaveBeenCalledWith(expect.objectContaining({reason:'throttled',budget:false}),'mail.list');
      state.intercept = async () => undefined;
      const frozen = calls.length;
      const unitsAtThrottle = spent();
      // Local cooldown one second later, then the reader at +3s and +4s: all answered here, none reaching Gmail.
      for (const [seconds,url,wait] of [[6,'/mail/threads','11'],[8,'/mail/threads/t0','9'],[9,'/mail/threads/t0','8']] as const) {
        at(start,seconds);
        const paused = await get(url);
        expect(paused.statusCode).toBe(429);
        expect(paused.headers['retry-after']).toBe(wait);
        expect(paused.json()).toMatchObject({error:'throttled',retryAfterSeconds:Number(wait)});
      }
      expect(calls).toHaveLength(frozen);
      expect(spent()).toBe(unitsAtThrottle);
      // Neither pause is our own budget, and the budget still holds more than the reader's reserve.
      expect(4800 - spent()).toBeGreaterThanOrEqual(1800);
      at(start,18);
      expect((await get('/mail/threads/t0')).statusCode).toBe(200);
      expect(spent()).toBe(unitsAtThrottle + 121);
    });
  });

  it('serves a thread from one Gmail read for identical concurrent opens and a short while after, and never past a change',async () => {
    const {get,calls,state,sources,info} = await fixture(3);
    const gate = Promise.withResolvers<void>();
    state.intercept = async path => { if (path === '/threads/t0') await gate.promise; return undefined; };
    const opens = [get('/mail/threads/t0'),get('/mail/threads/t0'),get('/mail/threads/t0')];
    await vi.waitFor(() => expect(calls.some(url => gmailPath(url) === '/threads/t0')).toBe(true));
    gate.resolve();
    const results = await Promise.all(opens);
    expect(results.map(r => r.statusCode)).toEqual([200,200,200]);
    expect(results[1]!.json()).toEqual(results[0]!.json());
    const full = () => calls.filter(url => gmailPath(url) === '/threads/t0' && url.searchParams.get('format') === 'full');
    expect(full()).toHaveLength(1);
    expect([...sources()].sort()).toEqual(['miss','shared','shared']);
    expect((await get('/mail/threads/t0')).statusCode).toBe(200);
    expect(full()).toHaveLength(1);
    // A different focused message is a different read.
    expect((await get('/mail/threads/t0?messageId=mt0')).statusCode).toBe(200);
    expect(full()).toHaveLength(2);
    // A listing that reports a newer Gmail history for the thread evicts the cached detail.
    state.rows[0]!.historyId = '2';
    expect((await get('/mail/threads')).statusCode).toBe(200);
    expect((await get('/mail/threads/t0')).statusCode).toBe(200);
    expect(full()).toHaveLength(3);
    const detail = info.mock.calls.filter(c => c[1] === 'mail.detail').map(c => c[0]);
    expect(detail.at(-1)).toEqual({reason:'ok',source:'miss',durationMs:expect.any(Number),calls:2,units:121,budget:false});
    expect(JSON.stringify(detail)).not.toMatch(/private|synthetic|fixture|friend|t0/u);
  });

  it('keeps Needs reply to the same threads with metadata-only rows and reads a body only for a candidate',async () => {
    const {get,calls,state} = await fixture(7);
    const ask = (id: string,from: string,subject: string,body: string,labels = ['INBOX'],to = email,mid = 'm' + id) => mail(id,from,subject,body,labels,to,mid);
    state.threads = {
      t0:[ask('t0','Maria <maria@firma.example>','Contract','Hi Dan,\nCan you send me the signed contract before Friday?')],
      t1:[ask('t1','Kasper <kasper@firma.example>','Tilbud','Hej Dan,\nHvad synes du om tilbuddet?')],
      t2:[ask('t2','Shop <orders@shop.example>','Your receipt','Thanks for your order. Order number 44. Questions? Reply to this email.')],
      t3:[ask('t3','News <news@paper.example>','Weekly','Can you believe these prices? Unsubscribe here.')],
      t4:[ask('t4','Maria <maria@firma.example>','Plan','Can you send the plan?'),ask('t4',email,'Re: Plan','Sent.',['SENT'],'maria@firma.example','mt4b')],
      t5:[ask('t5','Maria <maria@firma.example>','Re: Plan','Thanks!\n\nOn Mon, Dan wrote:\n> Can you send the plan?')],
      t6:[ask('t6','Maria <maria@firma.example>','Note','Dinner?')],
    };
    for (const url of ['/mail/threads?folder=needs_reply','/mail/home?filter=needs_reply']) {
      const result = await get(url);
      expect([url,result.statusCode]).toEqual([url,200]);
      expect(mailPageSchema.parse(result.json()).items.map(item => item.threadId)).toEqual(['t0','t1']);
    }
    expect(calls.filter(url => /^\/threads\/t\d$/u.test(gmailPath(url))).every(url => url.searchParams.get('format') === 'metadata')).toBe(true);
    // Only threads that pass the header checks cost a message read. The newsletter and the answered thread never do.
    const bodies = calls.filter(url => gmailPath(url).startsWith('/messages/')).map(url => gmailPath(url).split('/').at(-1));
    expect(bodies).not.toContain('mt3');
    expect(bodies).not.toContain('mt4');
    expect(bodies).not.toContain('mt4b');
    expect(bodies.length).toBeLessThan(7);
  });
});

describe('damaged Gmail MIME parts', () => {
  const data = (value: string, size = Buffer.byteLength(value)) => ({data:Buffer.from(value).toString('base64url'),size});
  // Gmail declares the full size but returns fewer bytes.
  const truncated = (value: string) => data(value.slice(0,-3),Buffer.byteLength(value));
  const rich = (thread: string, id: string, parts: unknown[], mimeType = 'multipart/alternative', from = 'Friend <friend@firma.example>') =>
    ({id,threadId:thread,historyId:'1',internalDate:'1000',snippet:'',labelIds:['INBOX'],
      payload:{mimeType,headers:[{name:'From',value:from},{name:'To',value:email},{name:'Subject',value:'Plans'}],parts}}) as unknown as Msg;
  const fullReads = (calls: URL[]) => calls.filter(url => /^\/threads\/t\d$/u.test(gmailPath(url)) && url.searchParams.get('format') === 'full');

  it('browses four threads and reopens them when a body part, a whole message or an attachment is damaged, with no retry storm',async () => {
    const {get,calls,state,sources} = await fixture(4);
    state.threads = {
      t0:[rich('t0','mt0',[{mimeType:'text/plain',body:data('Plain body')},{mimeType:'text/html',body:truncated('<p>Rich body</p>')}])],
      t1:[mail('t1','Friend <friend@firma.example>','Hello','Fine message',['INBOX'],email,'mt1a'),
        rich('t1','mt1b',[{mimeType:'text/plain',body:truncated('Lost body')}],'multipart/mixed','Maria <maria@firma.example>')],
      t2:[rich('t2','mt2',[{mimeType:'text/plain',body:data('See attached')},
        {filename:'plan.pdf',mimeType:'application/pdf',body:{size:8,attachmentId:'a1'}}],'multipart/mixed')],
    };
    state.intercept = async path => path === '/messages/mt2/attachments/a1' ? Response.json(data('%PDF')) : undefined;
    const open = async () => {
      const details = [];
      for (const id of ['t0','t1','t2','t3']) {
        const result = await get('/mail/threads/' + id);
        expect([id,result.statusCode]).toEqual([id,200]);
        details.push(mailDetailSchema.parse(result.json()));
      }
      return details;
    };
    const [alternative,mixed,attached,fine] = await open();
    // The whole HTML part is unusable, so the same message's plain text is shown and the gap is named.
    expect(alternative!.messages[0]).toMatchObject({text:'Plain body',contentGap:{status:'alternative',parts:[{part:'html',reason:'incomplete'}]}});
    expect(alternative!.messages[0]).not.toHaveProperty('html');
    // One damaged message never takes the thread with it, and it keeps its sender.
    expect(mixed!.thread.count).toBe(2);
    expect(mixed!.messages[0]).toMatchObject({text:'Fine message'});
    expect(mixed!.messages[0]).not.toHaveProperty('contentGap');
    expect(mixed!.messages[1]).toMatchObject({text:'',from:{email:'maria@firma.example',name:'Maria'},
      contentGap:{status:'unavailable',parts:[{part:'text',reason:'incomplete'}]}});
    expect(attached!.messages[0]!.attachments).toHaveLength(1);
    expect(attached!.messages[0]).not.toHaveProperty('contentGap');
    expect(fine!.messages[0]).not.toHaveProperty('contentGap');
    // A damaged attachment is its own definitive, non-retryable answer and does not pause the mailbox.
    const download = await get('/mail/messages/mt2/attachments/' + attached!.messages[0]!.attachments[0]!.id);
    expect(download.statusCode).toBe(422);
    expect(download.json()).toEqual({error:'incomplete_content',message:'incomplete content',retryable:false});
    expect(download.headers['retry-after']).toBeUndefined();
    expect(await open()).toEqual([alternative,mixed,attached,fine]);
    expect(fullReads(calls)).toHaveLength(4);
    expect(sources().slice(-4)).toEqual(['hit','hit','hit','hit']);
  });

  it('keeps threads openable when a sender is unusable, an empty alternative hides damage or a body attachment is gone, and keeps a vanished message and a throttle apart',async () => {
    const {get,calls,state,sources} = await fixture(4);
    state.threads = {
      t0:[mail('t0','Friend <friend@firma.example>','Hello','Fine message',['INBOX'],email,'mt0a'),
        rich('t0','mt0b',[{mimeType:'text/plain',body:data('Sent from a robot')}],'multipart/alternative','root@localhost')],
      t1:[rich('t1','mt1',[{mimeType:'text/plain',body:data('  ')},{mimeType:'text/html',body:truncated('<p>Rich body</p>')}])],
      t2:[rich('t2','mt2',[{mimeType:'text/plain',body:data('Hello')},{mimeType:'text/html',body:{size:20,attachmentId:'gone'}}])],
    };
    state.intercept = async path => path === '/messages/mt2/attachments/gone' ? new Response(null,{status:404}) : undefined;
    const page = mailPageSchema.parse((await get('/mail/threads')).json());
    expect(page.items).toHaveLength(4);
    expect(page.items[0]!.from).toEqual({email:'',unknown:true});
    const open = async () => {
      const details = [];
      for (const id of ['t0','t1','t2','t3']) {
        const result = await get('/mail/threads/' + id);
        expect([id,result.statusCode]).toEqual([id,200]);
        details.push(mailDetailSchema.parse(result.json()));
      }
      return details;
    };
    const [unknown,empty,missing,fine] = await open();
    // No sender is invented: the unusable header becomes an explicit unknown sender and the healthy message is untouched.
    expect(unknown!.messages[0]).toMatchObject({text:'Fine message',from:{email:'friend@firma.example'}});
    expect(unknown!.messages[1]).toMatchObject({text:'Sent from a robot',from:{email:'',unknown:true}});
    expect(unknown!.messages[1]!.from).toEqual({email:'',unknown:true});
    expect(unknown!.messages[1]).not.toHaveProperty('contentGap');
    // A blank plain text cannot stand in for the damaged HTML, so nothing is presented as the message.
    expect(empty!.messages[0]).toMatchObject({contentGap:{status:'unavailable',parts:[{part:'html',reason:'incomplete'}]}});
    expect(empty!.messages[0]!.html).toBeUndefined();
    // A body Gmail no longer has is a gap while the message exists; the verified plain text stays viewable.
    expect(missing!.messages[0]).toMatchObject({text:'Hello',contentGap:{status:'alternative',parts:[{part:'html',reason:'missing'}]}});
    expect(fine!.messages[0]).not.toHaveProperty('contentGap');
    expect(await open()).toEqual([unknown,empty,missing,fine]);
    expect(fullReads(calls)).toHaveLength(4);
    expect(sources().slice(-4)).toEqual(['hit','hit','hit','hit']);

    // When the message itself is gone, or Gmail throttles the check, the failure is not a gap.
    state.threads = {t0:[rich('t0','mt0',[{mimeType:'text/html',body:{size:20,attachmentId:'gone'}}],'multipart/mixed')]};
    state.intercept = async path => path === '/messages/mt0/attachments/gone' ? new Response(null,{status:404})
      : path === '/messages/mt0' ? new Response(null,{status:404}) : undefined;
    expect((await get('/mail/threads/t0?messageId=mt0')).statusCode).toBe(404);
    state.intercept = async path => path === '/messages/mt0/attachments/gone' ? new Response(null,{status:404})
      : path === '/messages/mt0' ? new Response(null,{status:429,headers:{'retry-after':'7'}}) : undefined;
    expect((await get('/mail/threads/t0?messageId=mt0')).statusCode).toBe(429);
  });

  it('keeps a true Gmail throttle apart from damage: it pauses the mailbox and is never shown as a gap',async () => {
    const {get,calls,state} = await fixture(1);
    state.threads = {t0:[rich('t0','mt0',[{mimeType:'text/plain',body:{size:5,attachmentId:'big'}}],'multipart/mixed')]};
    state.intercept = async path => path === '/messages/mt0/attachments/big'
      ? new Response(null,{status:429,headers:{'retry-after':'9'}}) : undefined;
    const throttled = await get('/mail/threads/t0');
    expect(throttled.statusCode).toBe(429);
    expect(throttled.headers['retry-after']).toBe('9');
    expect(throttled.json()).toEqual({error:'throttled',message:'throttled',retryAfterSeconds:9});
    const seen = calls.length;
    expect((await get('/mail/threads/t0')).statusCode).toBe(429);
    expect(calls).toHaveLength(seen);
  });
});

describe('thread detail cache', () => {
  const read = (value: string) => async () => ({value,history: '1' as string | undefined});

  it('shares one read between callers, stops it only when the last caller leaves and never keeps a failure',async () => {
    const cache = createDetailCache<string>();
    const never = new AbortController();
    let stop: AbortSignal | undefined;
    const slow = (_: AbortSignal) => new Promise<{value:string,history:string}>((_resolve,reject) => { stop = _; _.addEventListener('abort',() => reject(_.reason),{once:true}); });
    const [a,b] = [new AbortController(),new AbortController()];
    const first = cache.load('k','a','t',a.signal,slow);
    const second = cache.load('k','a','t',b.signal,slow);
    first.catch(() => undefined);
    second.catch(() => undefined);
    a.abort();
    await expect(first).rejects.toBeDefined();
    expect(stop!.aborted).toBe(false);
    b.abort();
    await expect(second).rejects.toBeDefined();
    expect(stop!.aborted).toBe(true);
    expect(cache.size).toBe(0);
    await expect(cache.load('k','a','t',never.signal,async () => { throw new Error('gmail'); })).rejects.toThrow('gmail');
    expect(cache.size).toBe(0);
    expect((await cache.load('k','a','t',never.signal,read('ok'))).source).toBe('miss');
  });

  it('expires after its short lifetime, evicts on a different history and keeps nothing without one',async () => {
    vi.useFakeTimers({toFake:['Date']});
    const cache = createDetailCache<string>(1000);
    const signal = new AbortController().signal;
    await cache.load('k','a','t',signal,read('v1'));
    expect((await cache.load('k','a','t',signal,read('v2'))).value).toBe('v1');
    cache.observe('a','t','1');
    expect((await cache.load('k','a','t',signal,read('v2'))).source).toBe('hit');
    cache.observe('b','t','9');
    cache.observe('a','other','9');
    expect((await cache.load('k','a','t',signal,read('v2'))).source).toBe('hit');
    cache.observe('a','t','2');
    expect(await cache.load('k','a','t',signal,read('v2'))).toEqual({value:'v2',source:'miss'});
    vi.setSystemTime(Date.now() + 1001);
    expect((await cache.load('k','a','t',signal,read('v3'))).value).toBe('v3');
    expect(await cache.load('n','a','n',signal,async () => ({value:'x',history:undefined}))).toEqual({value:'x',source:'miss'});
    expect(cache.size).toBe(1);
  });

  it('never lets a stopping read serve the next open or lets its unwinding evict the replacement',async () => {
    const cache = createDetailCache<string>();
    const never = new AbortController().signal;
    const unwind = Promise.withResolvers<void>();
    const leaving = new AbortController();
    // Gmail is slow to notice the abort: the old read is still running when the next open arrives.
    const old = cache.load('k','a','t',leaving.signal,async () => { await unwind.promise; throw new Error('aborted upstream'); });
    old.catch(() => undefined);
    leaving.abort();
    await expect(old).rejects.toBeDefined();
    const next = cache.load('k','a','t',never,read('fresh'));
    expect(await next).toEqual({value:'fresh',source:'miss'});
    unwind.resolve();
    await new Promise(resolve => setImmediate(resolve));
    expect(await cache.load('k','a','t',never,read('other'))).toEqual({value:'fresh',source:'hit'});
  });

  it('never caches or joins a read that started before a write cleared it',async () => {
    const cache = createDetailCache<string>();
    const signal = new AbortController().signal;
    const gate = Promise.withResolvers<void>();
    const before = cache.load('k','a','t',signal,async () => { await gate.promise; return {value:'old',history:'1'}; });
    cache.clear();
    const after = cache.load('k','a','t',signal,read('new'));
    gate.resolve();
    expect((await before).value).toBe('old');
    expect(await after).toEqual({value:'new',source:'miss'});
    expect((await cache.load('k','a','t',signal,read('newer'))).value).toBe('new');
    cache.clear();
    expect(cache.size).toBe(0);
  });
});
