import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import { mailDetailSchema, mailStatusSchema } from '@jarvis/contracts';
import { createGoogleApiClient, GoogleApiError, type GoogleApiClient, type GoogleApiRequest } from './api-client.js';
import { createGoogleTokenProvider } from './oauth.js';
import { createMailModule } from './mail-routes.js';
import { type Job, type MailStore, type Operation } from './mail-store.js';
import { dispatch, getDraft, saveDraft } from './mail-drafts.js';
import { digest, MiB, openMailbox } from './mail-session.js';
import { bodyState, buildMime, envelope, gmailMessage, inertHtml, messageRevision, readMessage, sameReading, threadRevision } from './mail-mime.js';
import { createQuota } from './mail-throttle.js';
import { actions, changes, matchesView, summarize } from './mail-read.js';
import { gmailMessageContent } from './message-content.js';
import { selectedDraft, sendSelected, verifySelection } from './mail-selection.js';
import type { ReplySuggestionPorts } from './mail-reply-suggestion.js';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import type { ConversationAgent, ConversationAgentInput } from '../core/chat-agent.js';
import { createConversationModule } from '../core/conversation.js';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import { ConversationSubmissionConflictError, ConversationSubmissionReceivedError } from '../core/conversation-store.js';
import { decideSubmission, type SubmissionReceipt } from '../core/conversation-submissions.js';
import { coreModule } from '../core/index.js';
import { windowsOriginForMessage } from '../core/windows-origin.js';
import { WorkspaceCommandBroker } from '../core/workspace-commands.js';
import { createGoogleModule } from './tools.js';

const owner = randomUUID();
const profile = { emailAddress:'owner@example.org',historyId:'1234' };
const account = digest('mail',owner,profile.emailAddress);
const headers = {'x-jarvis-mail-account':account};
const signal = new AbortController().signal;
const encoded = (data: string) => ({data:Buffer.from(data).toString('base64url'),size:Buffer.byteLength(data)});
/** Gmail's format=full view of stored MIME: decoded bodies, and no `data` field for an empty one. */
function gmailPayload(mime: string): Record<string,unknown> {
  const split = mime.indexOf('\r\n\r\n');
  const fields = mime.slice(0,split).replace(/\r\n[ \t]+/gu,' ').split('\r\n')
    .map(line => ({name:line.slice(0,line.indexOf(':')),value:line.slice(line.indexOf(':') + 1).trim()}));
  const field = (name: string) => fields.find(h => h.name.toLowerCase() === name)?.value ?? '';
  const mimeType = field('content-type').split(';')[0]!, body = mime.slice(split + 4);
  const boundary = /boundary="([^"]+)"/u.exec(field('content-type'))?.[1];
  if (boundary) return {mimeType,headers:fields,body:{size:0},
    parts:body.split('--' + boundary).slice(1,-1).map(part => gmailPayload(part.replace(/^\r\n|\r\n$/gu,'')))};
  const data = Buffer.from(body,field('content-transfer-encoding') === 'base64' ? 'base64' : 'utf8');
  const disposition = field('content-disposition');
  const encodedName = /filename\*=UTF-8''(.+)$/u.exec(disposition)?.[1];
  const filename = encodedName ? decodeURIComponent(encodedName) : /filename="([^"]+)"/u.exec(disposition)?.[1];
  return {mimeType,headers:fields,...(filename ? {filename} : {}),
    body:{size:data.length,...(data.length ? {data:data.toString('base64url')} : {})}};
}
interface Stored { mimeType?: string; filename?: string; headers?: {name:string;value:string}[];
  body?: {data?: string}; parts?: Stored[] }
/** The stored MIME behind a fake payload, as Gmail answers format=raw. */
function mimeOf(part: Stored, depth = 0): string {
  const boundary = 'b' + depth;
  const headers = [...(part.headers ?? []).filter(h => !/^content-/iu.test(h.name)).map(h => h.name + ': ' + h.value),
    'Content-Type: ' + part.mimeType + (part.parts ? '; boundary="' + boundary + '"' : '; charset=UTF-8'),
    ...(part.filename ? ['Content-Disposition: attachment; filename="' + part.filename + '"'] : []),
    ...(part.parts ? [] : ['Content-Transfer-Encoding: base64'])];
  const body = part.parts ? part.parts.map(p => '--' + boundary + '\r\n' + mimeOf(p,depth + 1)).join('\r\n') + '\r\n--' + boundary + '--'
    : Buffer.from(part.body?.data ?? '','base64url').toString('base64');
  return headers.join('\r\n') + '\r\n\r\n' + body;
}
/** The MIME of the last draft write. */
function written(call: { mock: { calls: unknown[][] } }) {
  const sent = call.mock.calls.filter(([path,options]) => String(path).startsWith('/drafts') &&
    ['POST','PUT'].includes((options as GoogleApiRequest | undefined)?.method ?? '')).at(-1)![1] as { body: {message:{raw:string}} };
  return Buffer.from(sent.body.message.raw,'base64url').toString();
}
function mail(id = 'm1',draft = false) {
  return {id,threadId:'t1',historyId:'4',labelIds:draft ? ['DRAFT'] : ['INBOX'],internalDate:'1000',snippet:'Dinner?',
    payload:{mimeType:'multipart/mixed', headers:[
      {name:'From',value:draft ? profile.emailAddress : '"Family, Friend" <friend@example.org>'},
      {name:'To',value:draft ? 'friend@example.org' : 'Alias <alias@example.org>, owner@example.org, guest@example.org'},
      {name:'Cc',value:'Guest <guest@example.org>'},{name:'Subject',value:'Plans'},
      {name:'Message-Id',value:'<one@example.org>'}],
    parts:[{mimeType:'text/html',body:encoded(draft ? '<p>Dinner?</p>'
      : '<p onclick="go()">Dinner?</p><img src="https://invalid/track"><script>steal()</script>')},
      {filename:'file.pdf',mimeType:'application/pdf',body:encoded('%PDF-1.0')}]}};
}
function fake(draftId = 'correct') {
  let raw = mail('draft1',true);
  let replacement = 1;
  let to = 'friend@example.org';
  let cc = '';
  let aliasFailure = false;
  const call = vi.fn(async (path: string, options?: GoogleApiRequest): Promise<Record<string,unknown>> => {
    const route = path.split('?')[0];
    if (route === '/profile') return profile;
    if (route === '/settings/sendAs') {
      if (aliasFailure) throw new GoogleApiError('forbidden');
      return {sendAs:[{sendAsEmail:profile.emailAddress,isPrimary:true},{sendAsEmail:'alias@example.org',verificationStatus:'accepted'}]};
    }
    if (route === '/messages/m1') return mail();
    if (route === '/messages/' + raw.id) return raw;
    if (route === '/threads/t1') return {id:'t1',messages:[mail()]};
    if (route === '/threads') return {threads:[{id:'t1'}],nextPageToken:'next'};
    if (route === '/drafts/send') return {id:'sent1'};
    if (route === '/drafts' && !options?.method) return {drafts:[
      {id:'wrong',message:{id:'another',threadId:'t1'}},{id:draftId,message:{id:raw.id,threadId:'t1'}}]};
    if (route === '/drafts' || route === '/drafts/' + encodeURIComponent(draftId)) {
      if (options?.method === 'DELETE') return {};
      if (options?.method) {
        const mime = Buffer.from((options.body as {message:{raw:string}}).message.raw,'base64url').toString().replace(/\r\n /gu,' ');
        to = /^to: (.*)$/imu.exec(mime)?.[1] ?? '';
        cc = /^cc: (.*)$/imu.exec(mime)?.[1] ?? '';
        raw = mail('draft' + ++replacement,true);
        raw.payload.headers = raw.payload.headers.filter(h => !['To','Cc'].includes(h.name));
        raw.payload.headers.push({name:'To',value:to},{name:'Cc',value:cc});
      }
      return {id:draftId,message:path.includes('format=raw') ? {...raw,raw:Buffer.from(mimeOf(raw.payload)).toString('base64url')} : raw};
    }
    throw new GoogleApiError('not-found');
  });
  const google = {openGmailSession:async () => ({call,scopes:['https://www.googleapis.com/auth/gmail.modify']})} as unknown as GoogleApiClient;
  return {google,call,raw:()=>raw,denyAliases:()=>{aliasFailure=true;}};
}

function memory() {
  const ops = new Map<string,Operation>();
  const locks = new Map<string,string>();
  const queue = new Map<string,Job>();
  const sources = new Map();
  const accounts = new Map<string,string>();
  const store: MailStore = {
    async bindAccount(id,account) { accounts.set(account,id); },
    async ownsAccount(id,account) { return accounts.get(account) === id; },
    async reserve(_account,key,fingerprint,resource) {
      if (ops.has(key) || resource && [...locks.values()].includes(resource)) return false;
      if (resource) locks.set(key,resource);
      ops.set(key,{fingerprint});
      return true;
    },
    async find(_,key) { return ops.get(key); },
    async upload() { throw Error('missing'); },
    async complete(_,key,replay) { locks.delete(key); ops.get(key)!.replay = replay!; },
    async unlock(_,key) { locks.delete(key); },
    async release(_,key) { locks.delete(key); ops.delete(key); },
    async source(_,id,value) {
      if (value !== undefined) sources.set(id,value);
      return sources.get(id);
    },
    async enqueue(job) {
      queue.set(job.key,job);
      const receipt = {sendId:job.key,status:'queued' as const,cancelUntil:new Date(Date.now()+10000).toISOString()};
      ops.get(job.key)!.receipt = receipt;
      this.notify?.(job.accountId,receipt);
      return receipt;
    },
    async sends(account,draft) {
      return [...queue.values()].filter(j => j.accountId === account && (draft ? j.draftId === draft.draftId && j.revision === draft.revision :
        ops.get(j.key)?.receipt?.status === 'queued' && Date.parse(ops.get(j.key)!.receipt!.cancelUntil) > Date.now())).map(j => ops.get(j.key)!.receipt!);
    },
    async cancel(account,key) {
      const current = ops.get(key)!.receipt!;
      if (current.status === 'queued' && Date.parse(current.cancelUntil) > Date.now()) {
        current.status = 'cancelled';
        locks.delete(key);
        this.notify?.(account,current);
      }
      return current;
    },
    async claim() {
      for (const job of queue.values()) {
        const current = ops.get(job.key)!.receipt!;
        if (current.status === 'queued' && Date.parse(current.cancelUntil) <= Date.now()) {
          current.status = 'sending';
          return job;
        }
      }
    },
    async settle(job,status,messageId) {
      Object.assign(ops.get(job.key)!.receipt!,{status,messageId});
    },
  };
  return store;
}

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(apps.splice(0).map(app => app.close())); });
async function setup(suggestions?: ReplySuggestionPorts, tuning?: NonNullable<Parameters<typeof createMailModule>[4]>, draftId = 'correct') {
  const service = fake(draftId);
  const store = memory();
  const app = Fastify();
  apps.push(app);
  app.decorate('ownerObjectId',owner);
  const publish = vi.fn();
  app.decorate('nowEventHub',{publish} as never);
  app.addHook('onRequest',async req => { if (!req.headers.anonymous) req.principal = {objectId:req.headers.foreign ? randomUUID() : owner} as never; });
  const module = createMailModule(service.google,store,true,suggestions,tuning);
  module.registerServices!(app);
  app.register(module.registerRoutes);
  await app.ready();
  await app.inject('/mail/status');
  const box = await openMailbox(service.google,owner,signal);
  const draft = (await getDraft(box,store,draftId)).draft;
  const draftUrl = '/mail/drafts/' + encodeURIComponent(draftId);
  const send = (key = randomUUID(),revision = draft.revision) => app.inject({method:'POST',url:draftUrl + '/send',
    headers:{...headers,'idempotency-key':key,'if-match':'"' + revision + '"'}});
  return { app,store,...service,box,draft,draftUrl,send,publish };
}

describe('owner Mail', () => {
  it('reserves 401 for Jarvis authentication across Google refresh, profile, write and replay failures', async () => {
    const { app, google, store } = await setup();
    let failure = 'refresh';
    const tokens = createGoogleTokenProvider({
      getCredentials: async () => ({clientId:'fixture',clientSecret:'fixture',refreshToken:'fixture'}),
      onInvalidGrant: async () => {},
      fetch: async () => failure === 'refresh'
        ? Response.json({error:'invalid_grant'},{status:400})
        : Response.json({access_token:'fixture',expires_in:3600,scope:'https://www.googleapis.com/auth/gmail.modify'}),
    });
    const provider = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith('/profile') && failure !== 'profile') return Response.json(profile);
      return new Response(null,{status:failure === 'permission' ? 403 : 401});
    });
    google.openGmailSession = createGoogleApiClient({tokens,fetch:async url => provider(new URL(String(url)))}).openGmailSession!;
    const url = '/mail/labels';
    expect((await app.inject({url,headers:{...headers,anonymous:'1'}})).statusCode).toBe(401);
    for (failure of ['refresh','profile']) {
      const read = await app.inject({url,headers});
      expect(read.statusCode).toBe(403);
      expect(read.json().error).toBe('reconnect');
      const status = await app.inject('/mail/status');
      expect(status.statusCode).toBe(200);
      expect(status.json().state).toBe('reconnect');
    }
    failure = 'write';
    const key = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      const write = await app.inject({method:'POST',url,headers:{...headers,'idempotency-key':key},payload:{name:'Example'}});
      expect(write.statusCode).toBe(403);
      expect(write.json().error).toBe('reconnect');
      if (attempt === 0) {
        const saved = (await store.find(account,key))!.replay!.error!;
        expect(saved.code).toBe(403);
        saved.code = 401; // Replay the same failure persisted by an older backend.
      }
    }
    expect(provider.mock.calls.filter(([url]) => url.pathname.endsWith('/labels'))).toHaveLength(1);
    failure = 'permission';
    const denied = await app.inject({url,headers});
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('permission');
  });

  it('pins owner and account, uses no-store and serves only inert content and scoped binary downloads',async () => {
    const {app,call} = await setup();
    expect((await app.inject({url:'/mail/status',headers:{anonymous:'yes'}})).statusCode).toBe(401);
    const status = await app.inject('/mail/status');
    expect(status.headers['cache-control']).toContain('no-store');
    expect(mailStatusSchema.parse(status.json())).toMatchObject({accountId:account,undoSeconds:10,state:'ready'});
    expect((await app.inject({url:'/mail/threads',headers:{'x-jarvis-mail-account':'other'}})).statusCode).toBe(409);
    // "Dinner?" alone is not a personal ask, so the quiet Needs reply view stays empty.
    expect((await app.inject({url:'/mail/home',headers})).json().items).toHaveLength(0);
    expect(call.mock.calls.some(([path])=>path.startsWith('/threads?') && path.includes('INBOX'))).toBe(true);
    const detail = mailDetailSchema.parse((await app.inject({url:'/mail/threads/t1?messageId=m1',headers})).json());
    const m = detail.messages[0]!;
    expect(m.html).toBe('<p>Dinner?</p>');
    expect(m.text).toBe('Dinner?');
    expect(m.from.name).toBe('Family, Friend');
    const file = await app.inject({url:'/mail/messages/m1/attachments/' + m.attachments[0]!.id,headers});
    expect(file.body).toBe('%PDF-1.0');
    expect(file.headers['content-disposition']).toContain('attachment');
    expect((await app.inject({url:'/mail/messages/m1/attachments/foreign',headers})).statusCode).toBe(404);
    expect((await app.inject({url:'/mail/threads/t1?messageId=other',headers})).statusCode).toBe(404);
    expect(inertHtml('<svg><script>alert()</script></svg><a href="javascript:x"><b>Safe</b></a><style>url(x)</style>'))
      .toMatchObject({html:'<b>Safe</b>',text:'Safe'});
  });
  it('keeps hidden words out of Chat, reading and forwarding when a message is too complex to format',async () => {
    const {box,store,call,google} = await setup();
    const message = (html: string) => gmailMessage.parse({...mail('m1'),payload:{...mail().payload,
      parts:[{mimeType:'text/html',body:encoded(html)}]}});
    // Past the element limit, so the words are read without a tree.
    const complex = '<br>'.repeat(30_001);
    const long = message('<html><body><span style="display:none">' + 'Preview '.repeat(800) + '</span><p>Visible receipt</p>' +
      complex + '<p>Last line</p></body></html>');
    const chat = async (raw: ReturnType<typeof message>) => (await gmailMessageContent(google,'m1',raw,signal)).body;
    expect(await chat(long)).toBe('Visible receipt Last line');
    expect((await readMessage(box,long)).text).toBe('Visible receipt\nLast line');
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => path.split('?')[0] === '/messages/m1' ? long : original(path,options));
    await saveDraft(box,store,{mode:'forward',messageId:'m1'});
    const sent = call.mock.calls.filter(([path,options]) => path.startsWith('/drafts') && options?.method).at(-1)![1]!.body as {message:{raw:string}};
    const block = /base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/u.exec(Buffer.from(sent.message.raw,'base64url').toString())![1]!;
    const forwarded = Buffer.from(block,'base64').toString();
    expect(forwarded).toContain('Visible receipt\nLast line');
    expect(forwarded).not.toContain('Preview');
    // Both ways of reading agree on where a hidden element ends, so nothing visible is lost.
    for (const [html,expected] of [
      ['<head><title>Title</title><style>p{}</style></head><body><p>a</p>','a'],
      ['<p hidden>x<p>a</p><div style="visibility:hidden"><p>x</div><p>b</p>','a b'],
      ['<table><tr><td><div style="mso-hide:all">x</td><td>a</td></tr><tr style="display:none"><td>x<tr><td>b</table>','a b'],
      ['<ul><li hidden>x<ul><li>x</ul><li>a</ul><img style="display:none"><br hidden><svg hidden/><p>b</p>','a b'],
      ['<template><p>x</p></div></template><p>a</p><div hidden><table><tr><td>x</div>x</td></tr></table></div><p>b</p>','a b'],
    ] as const) {
      expect(await chat(message(html)),html).toBe(expected);
      expect(await chat(message(html + complex)),html).toBe(expected);
    }
  });
  it('uses the same message\'s whole alternative, and otherwise names exactly what is missing',async () => {
    const {box} = await setup();
    const truncated = (value: string) => ({...encoded(value),size:Buffer.byteLength(value) + 5});
    const read = (parts: unknown[],mimeType = 'multipart/alternative') =>
      readMessage(box,gmailMessage.parse({...mail('m9'),payload:{...mail().payload,mimeType,parts}}));
    const whole = {mimeType:'text/html',body:encoded('<p>Hello</p>')};
    const fromHtml = await read([{mimeType:'text/plain',body:truncated('Hello')},whole]);
    expect(fromHtml).toMatchObject({text:'Hello',html:'<p>Hello</p>',contentGap:{status:'alternative',parts:[{part:'text',reason:'incomplete'}]}});
    const piece = await read([{mimeType:'text/plain',body:encoded('First')},{mimeType:'text/html',body:truncated('<p>Second</p>')}],'multipart/mixed');
    expect(piece).toMatchObject({text:'First',contentGap:{status:'partial',parts:[{part:'html',reason:'incomplete'}]}});
    const none = await read([{mimeType:'text/plain',body:truncated('Hello')},{mimeType:'text/html',body:{data:'***',size:3}}]);
    expect(none).toMatchObject({text:'',from:{email:'friend@example.org'},contentGap:{status:'unavailable',
      parts:[{part:'text',reason:'incomplete'},{part:'html',reason:'invalid'}]}});
    expect(none).not.toHaveProperty('html');
    expect(none.attachments).toEqual([]);
    expect([fromHtml,piece,none].map(bodyState)).toEqual(['ready','unavailable','unavailable']);
    // An alternative with no text in it cannot stand in for a damaged part, so it is not presented as the whole message.
    const blank = await read([{mimeType:'text/plain',body:encoded('  ')},{mimeType:'text/html',body:truncated('<p>Hello</p>')}]);
    expect(blank).toMatchObject({contentGap:{status:'unavailable',parts:[{part:'html',reason:'incomplete'}]}});
    expect(blank.text.trim()).toBe('');
    expect(bodyState(blank)).toBe('unavailable');
  });
  it('shows an explicit unknown sender instead of failing, and never builds a reply recipient from it',async () => {
    const {box,store,call} = await setup();
    const sender = (value?: string) => gmailMessage.parse({...mail('m1'),payload:{...mail().payload,
      headers:[...mail().payload.headers.filter(h => h.name !== 'From'),...(value === undefined ? [] : [{name:'From',value}])]}});
    expect(envelope(sender('root@localhost'),box).from).toEqual({email:'',unknown:true});
    expect(envelope(sender(),box).from).toEqual({email:'',unknown:true});
    expect(envelope(sender('Postmaster <root@localhost>'),box).from).toEqual({email:'',unknown:true,name:'Postmaster'});
    expect(await readMessage(box,sender('root@localhost'))).toMatchObject({text:'Dinner?',from:{email:'',unknown:true}});
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => path.split('?')[0] === '/messages/m1' ? sender('Postmaster <root@localhost>') : original(path,options));
    for (const mode of ['reply','reply_all'] as const) {
      const draft = await saveDraft(box,store,{mode,messageId:'m1'});
      expect(draft).toMatchObject({recipientReviewRequired:true,to:[],cc:[]});
    }
    const forward = await saveDraft(box,store,{mode:'forward',messageId:'m1'});
    expect(forward.draftId).toBeTruthy();
    const sent = call.mock.calls.filter(([path,options]) => path.startsWith('/drafts') && options?.method).at(-1)![1]!.body as {message:{raw:string}};
    const block = /base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/u.exec(Buffer.from(sent.message.raw,'base64url').toString())![1]!;
    expect(Buffer.from(block,'base64').toString()).toContain('From: Unknown sender');
    // A Reply-To the sender set is still a verified address.
    call.mockImplementation(async (path,options) => path.split('?')[0] === '/messages/m1'
      ? gmailMessage.parse({...sender('root@localhost'),payload:{...sender('root@localhost').payload,
        headers:[...sender('root@localhost').payload.headers,{name:'Reply-To',value:'desk@example.org'}]}}) : original(path,options));
    expect((await saveDraft(box,store,{mode:'reply',messageId:'m1'})).to.map(a => a.email)).toEqual(['desk@example.org']);
  });
  it('uses the profile cursor before reads and resets expired history without accepting another account',async () => {
    const {box,call} = await setup();
    call.mockResolvedValueOnce({history:[{messagesDeleted:[{message:{threadId:'t1'}},{message:{threadId:'t2'}}]}],historyId:'1235'});
    expect(await changes(box,box.syncCursor)).toMatchObject({changedThreadIds:['t1'],removedThreadIds:['t2'],resetRequired:false});
    expect((await changes(box,box.syncCursor)).resetRequired).toBe(true);
    await expect(changes({...box,accountId:'other'},box.syncCursor)).rejects.toMatchObject({code:409});
    expect(matchesView(box,[{...mail(),labelIds:['SENT']}],'waiting')).toBe(true);
    expect(matchesView(box,[mail()],'waiting')).toBe(false);
  });
  it('excludes self and accepted aliases, preserves explicit recipients and flags unavailable aliases until correction',async () => {
    const {box,store,denyAliases,call} = await setup();
    const create = {mode:'reply_all' as const,messageId:'m1'};
    const reply = await saveDraft(box,store,create);
    expect(reply.to.map(a=>a.email)).toEqual(['friend@example.org']);
    expect(reply.cc.map(a=>a.email)).toEqual(['guest@example.org']);
    expect(call.mock.calls.some(([path])=>path === '/settings/sendAs?fields=sendAs(sendAsEmail,isPrimary,verificationStatus)')).toBe(true);
    denyAliases();
    const flagged = await saveDraft(box,store,create);
    expect(flagged).toMatchObject({recipientReviewRequired:true,to:[],cc:[],messageId:'m1'});
    const saved = await saveDraft(box,store,{text:'Signature'},'correct',flagged.revision);
    expect(saved.recipientReviewRequired).toBe(true);
    const fixed = await saveDraft(box,store,{to:[{email:'chosen@example.org'}]},'correct',saved.revision);
    expect(fixed.recipientReviewRequired).toBeUndefined();
    expect(fixed.to[0]?.email).toBe('chosen@example.org');
    expect(fixed.mailSelection?.messageId).not.toBe(saved.mailSelection?.messageId);
    expect(fixed.revision).not.toBe(fixed.mailSelection?.revision);
    expect((await saveDraft(box,store,{...create,to:[],cc:[]})).recipientReviewRequired).toBeUndefined();
    const mime = Buffer.from(buildMime({...fixed,text:'Message\nSignature',html:'<b>Message</b>Signature'},[],['<source@example.org>'],'nonce'),'base64url').toString();
    expect(mime).toContain('In-Reply-To: <source@example.org>');
    expect(mime).toContain(Buffer.from('Message\nSignature').toString('base64'));
    expect(mime).toContain('multipart/alternative');
  });
  it('never opens, overwrites or sends a stored draft whose body or attachment cannot be read, and leaves it in Gmail untouched',async () => {
    const {app,call,raw,draft,send} = await setup();
    const patch = (payload: object) => app.inject({method:'PATCH',url:'/mail/drafts/correct',
      headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"' + draft.revision + '"'},payload});
    const writes = () => call.mock.calls.filter(([path,options]) => options?.method && path !== '/profile');
    const refused = {error:'incomplete_content',message:'incomplete content',retryable:false};
    const before = writes().length;
    // A retained attachment that fails its size check stops a save, so the edit cannot replace the draft with fewer files.
    raw().payload.parts[1]!.body.size += 3;
    expect((await app.inject({url:'/mail/drafts/correct',headers})).statusCode).toBe(200);
    const edited = await patch({subject:'Changed'});
    expect(edited.statusCode).toBe(422);
    expect(edited.json()).toEqual(refused);
    raw().payload.parts[1]!.body.size -= 3;
    // A body that cannot be read is never returned as an empty or partial draft, and nothing can save or send it.
    raw().payload.parts[0]!.body.size += 7;
    for (const result of [await app.inject({url:'/mail/drafts/correct',headers}),await patch({text:'New text'}),await send()]) {
      expect(result.statusCode).toBe(422);
      expect(result.json()).toEqual(refused);
      expect(result.headers['retry-after']).toBeUndefined();
    }
    expect(writes()).toHaveLength(before);
  });
  it('opens and saves a Jarvis draft after Gmail stored its empty body without data',async () => {
    const {box,store,call} = await setup();
    const original = call.getMockImplementation()!;
    let saved: Record<string,unknown> | undefined, version = 0;
    call.mockImplementation(async (path,options) => {
      const route = path.split('?')[0];
      if (options?.method && (route === '/drafts' || route === '/drafts/made')) {
        const mime = Buffer.from((options.body as {message:{raw:string}}).message.raw,'base64url').toString();
        saved = {id:'made-' + ++version,threadId:'t9',historyId:String(10 + version),labelIds:['DRAFT'],internalDate:'1000',
          snippet:'',payload:gmailPayload(mime)};
        return {id:'made',message:saved};
      }
      if (route === '/drafts/made') return {id:'made',message:saved};
      return original(path,options);
    });
    const created = await saveDraft(box,store,{mode:'compose',subject:'Test'});
    expect(created).toMatchObject({draftId:'made',subject:'Test',text:'',to:[]});
    const rich = await saveDraft(box,store,{text:'',html:'<p><br></p>'},'made',created.revision);
    expect(rich).toMatchObject({text:'',html:'<p><br></p>'});
    const written = await saveDraft(box,store,{to:[{email:'friend@example.org'}],text:'Hello\nthere'},'made',rich.revision);
    const reopened = (await getDraft(box,store,'made',written.revision)).draft;
    expect(reopened).toMatchObject({text:'Hello\nthere',to:[{email:'friend@example.org'}],subject:'Test'});
  });
  it('opens drafts from a phone mail app with an empty body, no recipient or an empty alternative',async () => {
    const {app,raw,call} = await setup();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => path.endsWith('/attachments/none') ? {size:0} : original(path,options));
    const open = () => app.inject({url:'/mail/drafts/correct',headers});
    const stored = (payload: Record<string,unknown>) => { raw().payload = {headers:[{name:'Subject',value:''}],...payload} as never; };
    stored({mimeType:'text/plain',body:{size:0}});
    expect((await open()).json()).toMatchObject({text:'',to:[],subject:'',attachments:[]});
    stored({mimeType:'multipart/alternative',body:{size:0},parts:[{mimeType:'text/plain',body:{size:0}},
      {mimeType:'text/html',body:encoded('<div dir="auto"><b>Signed</b></div>')}]});
    expect((await open()).json()).toMatchObject({text:'Signed',html:'<div><b>Signed</b></div>'});
    stored({mimeType:'multipart/mixed',parts:[{mimeType:'text/plain',body:encoded('\r\n\r\nSent from my iPhone')},
      {filename:'empty.txt',mimeType:'text/plain',body:{size:0,attachmentId:'none'}}]});
    const draft = (await open()).json();
    expect(draft).toMatchObject({text:'\r\n\r\nSent from my iPhone',attachments:[{name:'empty.txt',size:0}]});
    const edited = await app.inject({method:'PATCH',url:'/mail/drafts/correct',payload:{subject:'Kept'},
      headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"' + draft.revision + '"'}});
    expect(edited.statusCode).toBe(200);
    // Data Gmail says exists but did not send is still a damaged draft.
    stored({mimeType:'text/plain',body:{size:4}});
    expect((await open()).statusCode).toBe(422);
  });
  const richMime = ['MIME-Version: 1.0','From: owner@example.org','To: friend@example.org','Subject: Offer',
    'Content-Type: multipart/alternative; boundary="alt"','',
    '--alt','Content-Type: text/plain; charset=UTF-8','','',
    '--alt','Content-Type: multipart/related; boundary="rel"','',
    '--rel','Content-Type: text/html; charset=UTF-8','',
    '<div style="color:red"><a href="https://example.org/offer">Read the offer</a><img src="cid:logo"></div>',
    '--rel','Content-Type: image/png','Content-Disposition: inline; filename="logo.png"','Content-ID: <logo>',
    'Content-Transfer-Encoding: base64','','iVBORw0KGgo=','--rel--','--alt--',''].join('\r\n');
  /** A setup whose stored draft is exactly this MIME, in both of Gmail's formats. */
  async function storedDraft(mime: string) {
    const ctx = await setup();
    const original = ctx.call.getMockImplementation()!;
    ctx.call.mockImplementation(async (path,options) => path.includes('format=raw')
      ? {id:'correct',message:{...ctx.raw(),raw:Buffer.from(mime).toString('base64url')}} : original(path,options));
    // The fake replaces its draft after every save, so the same MIME is stored again before each edit.
    const open = async () => {
      ctx.raw().payload = gmailPayload(mime) as never;
      return (await getDraft(ctx.box,ctx.store,'correct')).draft;
    };
    const puts = () => ctx.call.mock.calls.filter(([,options]) => options?.method === 'PUT').length;
    return {...ctx,open,puts};
  }
  it('keeps refusing missing non-empty content and logs only which format failed and why',async () => {
    const {app,raw} = await setup();
    const warn = vi.spyOn(app.log,'warn');
    const open = () => app.inject({url:'/mail/drafts/correct',headers});
    // An empty plain alternative beside rich text that Gmail cut short, then text that says it exists and did not arrive.
    for (const [payload,logged] of [
      [{mimeType:'multipart/alternative',parts:[{mimeType:'text/plain',body:{size:0}},
        {mimeType:'text/html',body:{...encoded('<b>Hi</b>'),size:40}}]},{gap:'unavailable',parts:['html:incomplete']}],
      [{mimeType:'multipart/alternative',parts:[{mimeType:'text/plain',body:encoded('Hi')},
        {mimeType:'text/html',body:{size:9}}]},{gap:'alternative',parts:['html:invalid']}],
    ] as const) {
      raw().payload = {headers:raw().payload.headers,...payload} as never;
      warn.mockClear();
      expect((await open()).statusCode).toBe(422);
      expect(warn.mock.calls).toEqual([[logged,'mail.draft_unreadable']]);
    }
  });
  const htmlDraft = (html: string, plain?: string) => plain === undefined
    ? ['To: friend@example.org','Content-Type: text/html; charset=UTF-8','',html].join('\r\n')
    : ['To: friend@example.org','Content-Type: multipart/alternative; boundary="a"','','--a','Content-Type: text/plain; charset=UTF-8','',plain,
      '--a','Content-Type: text/html; charset=UTF-8','',html,'--a--',''].join('\r\n');
  it('checks a rewrite against the HTML it already proved whole, never a second read',async () => {
    const {box,store,call,raw} = await setup();
    const original = call.getMockImplementation()!;
    const html = '<p><a href="https://example.org/offer">Read the offer</a></p>';
    let reads = 0;
    // Only the first read of the body is whole.
    call.mockImplementation(async (path,options) => path === '/messages/draft1/attachments/html'
      ? {data:Buffer.from(++reads === 1 ? html : '<p>Read the offer</p>').toString('base64url')} : original(path,options));
    raw().payload = {headers:raw().payload.headers,mimeType:'text/html',body:{size:html.length,attachmentId:'html'}} as never;
    const draft = (await getDraft(box,store,'correct')).draft;
    reads = 0;
    await expect(saveDraft(box,store,{text:'Read the offer Thanks'},'correct',draft.revision))
      .rejects.toMatchObject({code:400,reason:'edit_in_gmail_to_keep_links_and_images'});
    expect(call.mock.calls.some(([,options]) => options?.method === 'PUT')).toBe(false);
  });
  it.each([
    ['another letter case in the path','<a href="https://example.org/Offer/A2">https://example.org/offer/a2</a>'],
    ['another letter case in the query','<a href="https://example.org/?q=A">https://example.org/?q=a</a>'],
    ['a longer address than the link','<a href="https://example.org/order">https://example.org/order/details</a>'],
    ['words joined to the address','<a href="https://example.org/order">https://example.org/order</a>/details'],
    ['words around the address','<a href="https://example.org/a">see https://example.org/a</a>'],
    ['a lost https','<a href="https://example.org/">example.org</a>'],
    ['a lost mail subject','<a href="mailto:dan@example.org?subject=Hi">dan@example.org</a>'],
    ['a relative address','<a href="/offer">/offer</a>'],
  ])('refuses a body change that would leave %s',async (_name,html) => {
    const {box,store,open,puts} = await storedDraft(htmlDraft(html));
    await expect(saveDraft(box,store,{text:'New words'},'correct',(await open()).revision)).rejects.toMatchObject({code:400});
    expect(puts()).toBe(0);
  });
  it.each([
    '<a href="HTTPS://Example.ORG/Path?q=A">https://example.org/Path?q=A</a>',
    '(<a href="https://example.org/a">https://example.org/a</a>).<br>Next',
    '<div><a href="http://example.org/">example.org</a></div><div>Bye</div>',
    '&lt;<a href="mailto:dan@Example.org">dan@example.org</a>&gt; wrote:',
  ])('lets the body change when the words lead to the same place: %s',async html => {
    const {box,store,open,puts} = await storedDraft(htmlDraft(html));
    await saveDraft(box,store,{text:'New words'},'correct',(await open()).revision);
    expect(puts()).toBe(1);
  });
  it.each([
    ['a remote picture','<div><img src="https://example.org/p.png" alt="Price list"></div>',''],
    ['an inline picture with no file behind it','<img src="data:image/png;base64,iVBORw0KGgo=" alt="Price list">',undefined],
    ['a picture beside an object placeholder','<p><img src="cid:gone" alt="Price list"></p>','\ufffc\r\n'],
    ['a drawing','<div><svg><title>Price list</title></svg>&nbsp;</div>',undefined],
  ])('sends a draft that holds only %s to Gmail instead of opening it blank',async (_name,html,plain) => {
    const {app,raw,puts} = await storedDraft(htmlDraft(html,plain));
    raw().payload = gmailPayload(htmlDraft(html,plain)) as never;
    const warn = vi.spyOn(app.log,'warn');
    const answer = await app.inject({url:'/mail/drafts/correct',headers});
    expect(answer.statusCode).toBe(422);
    expect(answer.json()).toEqual({error:'open_in_gmail',retryable:false,
      message:'Open this draft in Gmail. It holds a picture or other content that Jarvis cannot show.'});
    expect(warn.mock.calls).toEqual([[{gap:'unrepresented',parts:[]},'mail.draft_unreadable']]);
    expect(puts()).toBe(0);
  });
  it('keeps empty drafts editable, shows words a blank plain part leaves out and lists a picture as a file',async () => {
    for (const [html,plain] of [['<div><br></div>',''],['<html><head><meta charset="utf-8"></head><body></body></html>',undefined]] as const) {
      const {box,store,open,puts} = await storedDraft(htmlDraft(html,plain));
      const draft = await open();
      expect(draft.text.trim()).toBe('');
      await saveDraft(box,store,{text:'New words'},'correct',draft.revision);
      expect(puts()).toBe(1);
    }
    expect((await (await storedDraft(htmlDraft('<p>Real words</p>','\r\n'))).open()).text).toBe('Real words');
    const picture = ['To: friend@example.org','Content-Type: multipart/related; boundary="r"','','--r','Content-Type: text/html; charset=UTF-8','',
      '<img src="cid:photo">','--r','Content-Type: image/png','Content-Disposition: inline; filename="photo.png"','Content-ID: <photo>',
      'Content-Transfer-Encoding: base64','','iVBORw0KGgo=','--r--',''].join('\r\n');
    expect(await (await storedDraft(picture)).open()).toMatchObject({text:'',attachments:[{name:'photo.png'}]});
  });
  const link = 'https://example.org/Offer/A2';
  const anchor = '<a href="' + link + '">' + link + '</a>';
  /** The plain text of the last draft Jarvis built. */
  const plainWritten = (call: Parameters<typeof written>[0]) =>
    Buffer.from(/base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/u.exec(written(call))![1]!,'base64').toString();
  it.each([anchor + '<p>Order</p>',anchor + '<h2>Order</h2>',anchor + '<section>Order</section>','Order<div>' + anchor + '</div>Now',
    '<table><tr><td>' + anchor + '</td><td>Order</td></tr></table>','<center>' + anchor + '</center><center>Order</center>',
  ])('opens and saves a link apart from the block beside it: %s',async html => {
    const {box,store,call,open} = await storedDraft(htmlDraft(html,''));
    const draft = await open();
    expect(draft.text.split(/\s+/u)).toEqual(expect.arrayContaining([link,'Order']));
    await saveDraft(box,store,{text:draft.text + '\nThanks'},'correct',draft.revision);
    expect(plainWritten(call).split(/\s+/u)).toEqual(expect.arrayContaining([link,'Order','Thanks']));
  });
  it.each([
    ['words joined after a link',anchor + '<span>Order</span>',''],
    ['words joined before a link','Order<b>' + anchor + '</b>',''],
    ['a plain part without the link','<p>' + anchor + '</p>','See the offer'],
    ['a plain part with a longer address','<p>' + anchor + '</p>',link + '/details'],
    ['a plain part with the address in another case','<p>' + anchor + '</p>',link.toLowerCase()],
    ['a plain part with one of two copies','<p>' + anchor + '</p><p>' + anchor + '</p>',link],
    ['a plain part without some words','<p>Hi</p><p>Important</p>','Hi'],
    ['a hidden link','Hi<div style="display:none">' + anchor + '</div>',''],
    ['a background on the body','<body style="background-image:url(https://example.org/p.png)"><p>Hi</p></body>','Hi'],
    ['a list numbered with letters','<ol type="a"><li>Hi</li></ol>','Hi'],
  ])('refuses a body edit over %s and keeps the stored body through a subject edit',async (_name,html,plain) => {
    const mime = htmlDraft(html,plain);
    const {box,store,call,open,puts} = await storedDraft(mime);
    const draft = await open();
    await expect(saveDraft(box,store,{text:draft.text + '\nThanks'},'correct',draft.revision)).rejects.toMatchObject({code:400});
    expect(puts()).toBe(0);
    await saveDraft(box,store,{subject:'Changed'},'correct',(await open()).revision);
    expect(written(call).slice(written(call).indexOf('\r\n\r\n'))).toBe(mime.slice(mime.indexOf('\r\n\r\n')));
  });
  it.each([
    '<body style="background-image:url(https://example.org/p.png)"></body>',
    '<html><body background="https://example.org/p.png"><div><br></div></body></html>',
    '<html style="background:URL(https://example.org/p.png)"><body></body></html>',
    '<html><head><style>body { background: url(https://example.org/p.png) }</style></head><body></body></html>',
    '<table background="https://example.org/p.png"><tr><td></td></tr></table>',
    '<div style="background:image-set(\'p.png\' 1x)"></div>',
    '<x-card src="https://example.org/p.png"></x-card>',
  ])('never opens or rewrites a wordless draft whose document loads something: %s',async html => {
    const {app,raw,puts} = await storedDraft(htmlDraft(html,''));
    raw().payload = gmailPayload(htmlDraft(html,'')) as never;
    const answers = [await app.inject({url:'/mail/drafts/correct',headers}),await app.inject({method:'PATCH',url:'/mail/drafts/correct',
      payload:{text:'Thanks'},headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"seen"'}})];
    for (const answer of answers) {
      expect(answer.statusCode).toBe(422);
      expect(answer.json().error).toBe('open_in_gmail');
    }
    expect(puts()).toBe(0);
  });
  it.each([
    ['','<html><head><meta http-equiv="content-type" content="text/html; charset=us-ascii"></head><body dir="auto" style="overflow-wrap: break-word; line-break: after-white-space;"></body></html>'],
    ['Hello *bold* words','<div>Hello <b>bold</b> words</div>'],
    ['- one\n- two\n\nBest\nDan','<ul><li>one</li><li>two</li></ul><div><br></div><div>Best<br>Dan</div>'],
    ['Hi\r\n> quoted words\r\n','Hi<blockquote type="cite">quoted words</blockquote>'],
    ['Hi\n> said\n>> earlier\n* item','Hi<blockquote>said<blockquote>earlier</blockquote></blockquote><ul><li>item</li></ul>'],
    ['Plan\n1. one\n' + link,'<style>p { color: black }</style><p>Plan</p><ol><li>one</li></ol><p>' + anchor + '</p>'],
  ])('keeps a phone draft editable when its text says all its HTML says: %s',async (plain,html) => {
    const {box,store,open,puts} = await storedDraft(htmlDraft(html,plain));
    await saveDraft(box,store,{text:plain + '\nThanks'},'correct',(await open()).revision);
    expect(puts()).toBe(1);
  });
  // The installed Windows client 3fcd819d0: its format.ts `textToHtml` and `htmlToText`, which make every rich patch.
  const windowsHtml = (text: string) => text.split(/\n/).map(line => '<div>' + (line || '<br>') + '</div>').join('');
  const windowsText = (html: string) => html.replace(/<\s*br\s*\/?>/gi,'\n').replace(/<\/(div|p|li|h[1-6]|blockquote|tr)>/gi,'\n').replace(/<[^>]*>/g,'')
    .replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/\n{3,}/g,'\n\n').trim();
  const windowsPatch = (html: string) => ({html,text:windowsText(html)});
  /** A Gmail that keeps what is written, and a client that reads and saves through the routes. */
  async function gmailKeeping(mime: string) {
    const ctx = await setup();
    const original = ctx.call.getMockImplementation()!;
    let stored = mime, version = 0;
    ctx.call.mockImplementation(async (path,options) => {
      if (path.split('?')[0] !== '/drafts/correct') return original(path,options);
      if (options?.method === 'PUT') { stored = Buffer.from((options.body as {message:{raw:string}}).message.raw,'base64url').toString(); version++; }
      const message = {id:'kept' + version,threadId:'t1',historyId:String(20 + version),labelIds:['DRAFT'],internalDate:'1000',snippet:'',
        payload:gmailPayload(stored)};
      return {id:'correct',message:path.includes('format=raw') ? {...message,raw:Buffer.from(stored).toString('base64url')} : message};
    });
    const read = async () => (await ctx.app.inject({url:'/mail/drafts/correct',headers})).json();
    const save = async (payload: object) => ctx.app.inject({method:'PATCH',url:'/mail/drafts/correct',payload,
      headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"' + (await read()).revision + '"'}});
    /** The stored plain and HTML alternatives, as another mail app reads them. */
    const alternatives = () => {
      const found: Record<string,string> = {};
      const walk = (part: Stored) => {
        if (part.parts) part.parts.forEach(walk);
        else found[part.mimeType!] = Buffer.from(part.body?.data ?? '','base64url').toString();
      };
      walk(gmailPayload(stored) as Stored);
      return found;
    };
    return {...ctx,read,save,alternatives,stored:() => stored,puts:() => version};
  }
  it.each([anchor + '<p>Order</p>',anchor + '<h2>Order</h2>','<table><tr><td>' + anchor + '</td><td>Order</td></tr></table>',
  ])('saves a Windows rich edit with one reading in both alternatives, again after reopening: %s',async html => {
    const gmail = await gmailKeeping(htmlDraft(html,''));
    const words = (text: string) => text.split(/\s+/u).filter(Boolean);
    for (const added of ['Thanks','Again']) {
      const opened = await gmail.read();
      const saved = await gmail.save(windowsPatch(opened.html + '<div>' + added + '</div>'));
      expect(saved.statusCode,saved.body).toBe(200);
      const {'text/plain':plain,'text/html':rich} = gmail.alternatives();
      expect(words(plain!)).toEqual(expect.arrayContaining([link,'Order',added]));
      expect(rich).toContain(link);
      expect((await gmail.read()).text).toBe(plain);
      expect(saved.json().text).toBe(plain);
    }
    expect(words(gmail.alternatives()['text/plain']!)).toEqual([link,'Order','Thanks','Again']);
    expect(gmail.puts()).toBe(2);
  });
  it('saves Windows edits of a plain draft, spacing and a removed link, and refuses plain words the HTML lacks',async () => {
    const gmail = await gmailKeeping(['To: friend@example.org','Content-Type: text/plain; charset=UTF-8','','Hi & <all>\r\n\r\nSee ' + link].join('\r\n'));
    // The editor shows a plain draft as one block a line, and keeps repeated spaces as non-breaking ones.
    const typed = windowsHtml('Hi &amp; &lt;all&gt;\n\nSee ' + link) + '<div>Two&nbsp; spaces</div>';
    expect((await gmail.save(windowsPatch(typed))).statusCode).toBe(200);
    expect(gmail.alternatives()['text/plain']).toBe('Hi & <all>\n\nSee ' + link + '\nTwo  spaces');
    // Deleting the link is Dan's own edit.
    expect((await gmail.save(windowsPatch('<div>Hi</div>'))).statusCode).toBe(200);
    expect(gmail.alternatives()).toEqual({'text/plain':'Hi','text/html':'<div>Hi</div>'});
    const refused = await gmail.save({text:'Hi\nDeadline Friday',html:'<div>Hi</div>'});
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({error:'plain_text_differs_from_formatted_text'});
    expect(gmail.puts()).toBe(2);
  });
  const plainDraft = ['To: friend@example.org','Content-Type: text/plain; charset=UTF-8','','Hi'].join('\r\n');
  const bodyOf = (mime: string) => mime.slice(mime.indexOf('\r\n\r\n'));
  it.each([
    ['a lost minus sign','Balance -500 DKK','Balance 500 DKK'],
    ['another path','See https://example.org/a-b','See https://example.org/a/b'],
    ['another currency','Pay €500','Pay $500'],
    ['another decimal mark','Pay 1,500','Pay 1.500'],
    ['another letter case','Code AbC','Code abc'],
    ['a space inside a number','Pay 1 500','Pay 1500'],
    ['a list mark where there is no list','- 500','500'],
    ['a bullet in place of a minus','• 500 DKK','- 500 DKK'],
    ['a star in place of a minus','* 500 DKK','- 500 DKK'],
  ])('writes nothing when the two readings differ by %s',async (_name,plain,shown) => {
    const sent = await gmailKeeping(plainDraft);
    const refused = await sent.save({text:plain,html:'<div>' + shown + '</div>'});
    expect([refused.statusCode,refused.json().error]).toEqual([400,'plain_text_differs_from_formatted_text']);
    // The same difference between the alternatives already stored, edited from either client.
    const mime = htmlDraft('<div>' + shown + '</div>',plain);
    const kept = await gmailKeeping(mime);
    for (const patch of [{text:plain + '\nThanks'},windowsPatch('<div>' + shown + '</div><div>Thanks</div>')]) {
      expect((await kept.save(patch)).json().error).toBe('edit_in_gmail_to_keep_links_and_images');
    }
    expect(sent.puts() + kept.puts()).toBe(0);
    expect((await kept.save({subject:'Kept'})).statusCode).toBe(200);
    expect(bodyOf(kept.stored())).toBe(bodyOf(mime));
  });
  it('tells a list mark in a list from the same sign elsewhere',async () => {
    const list = await gmailKeeping(htmlDraft('<ul><li>one</li></ul><div>500</div>','- one\n- 500'));
    expect((await list.save({text:'- one\n- 500\nThanks'})).statusCode).toBe(400);
    expect(list.puts()).toBe(0);
    const html = '<ul><li>one</li></ul><div>- 500 DKK</div>';
    const other = await gmailKeeping(htmlDraft(html,'- one\n• 500 DKK'));
    expect((await other.save({text:'- one\n• 500 DKK\nThanks'})).statusCode).toBe(400);
    expect((await (await gmailKeeping(plainDraft)).save({text:'- one\n* 500 DKK',html})).statusCode).toBe(400);
    expect(other.puts()).toBe(0);
    expect((await (await gmailKeeping(htmlDraft(html,'• one\n- 500 DKK'))).save({text:'• one\n- 500 DKK\nThanks'})).statusCode).toBe(200);
  });
  // A reply as the Gmail app stores it: wrapped and blank quoted lines, a quoted list and a quote within the quote.
  const replyHtml = ['<div dir="ltr">Sure, see you Friday.</div><br><div class="gmail_quote">',
    '<div dir="ltr" class="gmail_attr">On Tue, 30 Dec 2026 at 22:00, Friend &lt;<a href="mailto:friend@example.org">friend@example.org</a>&gt; wrote:<br></div>',
    '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">',
    '<div dir="ltr">Hi Dan, the balance is -500 DKK and it is due before the end of the week, so please do not wait.<div><br></div>',
    '<div>Items:</div><ul><li>Rent</li><li>Power &gt; 5 kWh, see <a href="https://example.org/a-b">https://example.org/a-b</a></li></ul>',
    '<ol><li>Pay</li></ol></div><blockquote class="gmail_quote"><div>Earlier: 12 500</div></blockquote></blockquote></div>'].join('');
  const replyPlain = ['Sure, see you Friday.','','On Tue, 30 Dec 2026 at 22:00, Friend <friend@example.org>','wrote:','',
    '> Hi Dan, the balance is -500 DKK and it is due before the end of the','> week, so please do not wait.','>','> Items:',
    '>    - Rent','>    - Power > 5 kWh, see https://example.org/a-b','> 1. Pay','>',
    '>> Earlier: 12 500','>',''].join('\r\n');
  it('edits a quoted Gmail reply from either client and keeps its quote, list, amounts and links on reopening',async () => {
    const phone = await gmailKeeping(htmlDraft(replyHtml,replyPlain));
    const typed = replyPlain.replace('see you Friday','see you Saturday');
    expect((await phone.save({text:typed})).statusCode).toBe(200);
    expect((await phone.read()).text).toBe(typed);
    const desk = await gmailKeeping(htmlDraft(replyHtml,replyPlain));
    const opened = await desk.read();
    const saved = await desk.save(windowsPatch(opened.html.replace('see you Friday','see you Saturday')));
    expect(saved.statusCode,saved.body).toBe(200);
    const written = ['Sure, see you Saturday.','','On Tue, 30 Dec 2026 at 22:00, Friend <friend@example.org> wrote:',
      '> Hi Dan, the balance is -500 DKK and it is due before the end of the week, so please do not wait.','> ','> Items:',
      '> - Rent','> - Power > 5 kWh, see https://example.org/a-b','> 1. Pay','> > Earlier: 12 500'].join('\n');
    expect(desk.alternatives()['text/plain']).toBe(written);
    expect((await desk.read()).text).toBe(written);
    // The saved draft stays editable from both clients.
    expect((await desk.save(windowsPatch((await desk.read()).html + '<div>Bye</div>'))).statusCode).toBe(200);
    expect((await desk.save({text:(await desk.read()).text + '\nDan'})).statusCode).toBe(200);
    expect(desk.alternatives()['text/plain']).toBe(written + '\nBye\nDan');
  });
  const withFile = (html: string, plain: string) => ['To: friend@example.org','Content-Type: multipart/mixed; boundary="m"','',
    '--m','Content-Type: multipart/alternative; boundary="a"','','--a','Content-Type: text/plain; charset=UTF-8','',plain,
    '--a','Content-Type: text/html; charset=UTF-8','',html,'--a--','--m','Content-Type: application/pdf',
    'Content-Disposition: attachment; filename="file.pdf"','','%PDF-1.0','--m--',''].join('\r\n');
  it.each([
    ['a quoted amount before a full stop','<div>Hi</div><blockquote>Pay <b>500 DKK</b>.</blockquote>','Hi\n> Pay *500 DKK*.'],
    ['a name before a comma','<div>Hello <b>Dan</b>,</div>','Hello *Dan*,'],
    ['bold inside a word and in brackets','<div>un<b>believ</b>able (<strong>sure</strong>)!</div>','un*believ*able (*sure*)!'],
    ['adjoining bold elements marked apart','<div><b>Pay</b><b>ment</b> due</div>','*Pay**ment* due'],
    ['adjoining bold elements marked as one','<div><b>Pay</b><b>ment</b> due</div>','*Payment* due'],
    ['nested bold','<div><b><strong>Now</strong></b>, please</div>','*Now*, please'],
    ['a space inside the marks','<div><b>Total: </b>-500 DKK</div>','*Total: *-500 DKK'],
    ['a space outside the marks','<div><b>Total: </b>-500 DKK</div>','*Total:* -500 DKK'],
    ['a space inside the marks at a line end','<div><b>Thanks, </b></div><div>Dan</div>','*Thanks, *\nDan'],
    ['a space inside the marks at a quote end','<div>Hi</div><blockquote><b>Thanks, </b></blockquote>','Hi\n> *Thanks, *'],
    ['bold list items','<ul><li><b>Rent</b>: 500</li><li><b>5 * 3</b></li></ul>','* *Rent*: 500\n* *5 * 3*'],
    ['literal stars beside bold','<div><b>*</b> 2*3 = <b>6</b>*</div>','*** 2*3 = *6**'],
    ['bold left unmarked','<div>Pay <b>500 DKK</b>.</div>','Pay 500 DKK.'],
  ])('keeps a formatted reply with %s editable and whole',async (_name,html,plain) => {
    const phone = await gmailKeeping(withFile(html,plain));
    expect((await phone.save({subject:'Re: Plans'})).statusCode).toBe(200);
    expect(bodyOf(phone.stored())).toBe(bodyOf(withFile(html,plain)));
    const typed = plain + '\nThanks';
    const saved = await phone.save({text:typed});
    expect(saved.statusCode,saved.body).toBe(200);
    expect((await phone.read()).text).toBe(typed);
    expect(phone.alternatives()).toMatchObject({'application/pdf':'%PDF-1.0'});
    const desk = await gmailKeeping(withFile(html,plain));
    for (const added of ['Thanks','Again']) {
      const edited = await desk.save(windowsPatch((await desk.read()).html + '<div>' + added + '</div>'));
      expect(edited.statusCode,edited.body).toBe(200);
      expect((await desk.read()).text).toBe(desk.alternatives()['text/plain']);
    }
    expect(desk.alternatives()['text/html']).toBe(inertHtml(html + '<div>Thanks</div><div>Again</div>').html);
    expect(desk.alternatives()['application/pdf']).toBe('%PDF-1.0');
    const submitted = await (await gmailKeeping(plainDraft)).save({text:plain,html});
    expect(submitted.statusCode,submitted.body).toBe(200);
  });
  it.each([
    ['changed punctuation','<div>Pay <b>500 DKK</b>.</div>','Pay *500 DKK*,'],
    ['a lost amount sign','<div><b>-500</b> DKK</div>','*500* DKK'],
    ['a star only one reading has','<div>2<b>3</b></div>','2*3'],
    ['a lost literal star','<div><b>x</b> 5*</div>','*x* 5'],
    ['an unpaired mark','<div><b>500</b> DKK</div>','*500 DKK'],
    ['marks around other words','<div><b>500</b> DKK</div>','500 *DKK*'],
    ['marks where nothing is bold','<div>500</div>','*500*'],
    ['a bullet for a bold minus','<div><b>- 500</b></div>','*• 500*'],
    ['another number on a bold item','<ol><li><b>Pay</b></li></ol>','2. *Pay*'],
    ['another link case','<div><b>See</b> <a href="https://example.org/a-b">https://example.org/a-b</a></div>','*See* https://example.org/A-b'],
    ['another link path','<div><b>See</b> <a href="https://example.org/a-b">https://example.org/a-b</a></div>','*See* https://example.org/a/b'],
  ])('writes nothing over a formatted reply with %s',async (_name,html,plain) => {
    const gmail = await gmailKeeping(withFile(html,plain));
    for (const patch of [{text:plain + '\nThanks'},windowsPatch(html + '<div>Thanks</div>')]) {
      expect((await gmail.save(patch)).statusCode).toBe(400);
    }
    expect((await (await gmailKeeping(plainDraft)).save({text:plain,html})).statusCode).toBe(400);
    expect(gmail.puts()).toBe(0);
  });
  it('marks the quotes and lists of a draft that has only HTML, so an edit does not unquote them',async () => {
    const gmail = await gmailKeeping(htmlDraft('<div>Yes</div><blockquote><ol start="1"><li>Pay -500</li></ol></blockquote>',''));
    expect((await gmail.read()).text).toBe('Yes\n> 1. Pay -500');
    expect((await gmail.save({text:'Yes please\n> 1. Pay -500'})).statusCode).toBe(200);
    expect((await gmail.read()).text).toBe('Yes please\n> 1. Pay -500');
  });
  it.each([
    '<blockquote><br></blockquote><div>&gt; 500</div>',
    '<blockquote><div>-500</div><br></blockquote><div>&gt; &gt;</div>',
    '<ul><li>\u200b</li><li><b>*b*</b> <br></li></ul>',
    '<ol><li><ul><li>\u200b</li></ul><b>500</b></li></ol>',
  ])('reads back the plain text it writes for %s',(html) => {
    const rich = inertHtml(html);
    expect(sameReading(rich,rich.plain())).toBe(true);
  });
  it.each([
    ['a changed amount',(plain: string) => plain.replace('-500','500')],
    ['a dropped quoted line',(plain: string) => plain.replace('> week, so please do not wait.\r\n','')],
    ['a dropped comparison sign',(plain: string) => plain.replace('Power > 5','Power 5')],
    ['a quote mark on words that are not quoted',(plain: string) => plain.replace('Sure,','> Sure,')],
    ['quoted words written as not quoted',(plain: string) => plain.replace('> week','week')],
    ['a shallower nested quote',(plain: string) => plain.replace('>> Earlier','> Earlier')],
    ['another list number',(plain: string) => plain.replace('> 1. Pay','> 2. Pay')],
    ['another address',(plain: string) => plain.replace('/a-b','/a/b')],
  ])('writes nothing over a quoted reply whose readings differ by %s',async (_name,change) => {
    const gmail = await gmailKeeping(htmlDraft(replyHtml,change(replyPlain)));
    for (const patch of [{text:change(replyPlain) + 'Thanks'},windowsPatch(replyHtml.replace('Friday','Saturday'))]) {
      expect((await gmail.save(patch)).statusCode).toBe(400);
    }
    expect(gmail.puts()).toBe(0);
  });
  it.each([
    ['<div>Balance -500 DKK, 1,5 % &amp; €20 (a/b)</div>','Balance -500 DKK, 1,5 % & €20 (a/b)'],
    ['<div dir="auto" style="color:black">See https://example.org/a-b?x=1&amp;y=2</div>','See https://example.org/a-b?x=1&y=2'],
    ['<div><a href="https://example.org/q" rel="noopener" title="https://example.org/q">https://example.org/q</a></div>','https://example.org/q'],
    ['<div>Mail <a href="mailto:dan@example.org">dan@example.org</a> or <a href="https://example.org/">https://example.org</a></div>',
      'Mail dan@example.org or https://example.org'],
    ['<div><br></div>',''],
  ])('saves exactly what the Windows editor shows and reads it back: %s',async (html,shown) => {
    const gmail = await gmailKeeping(plainDraft);
    expect((await gmail.save(windowsPatch(html))).statusCode).toBe(200);
    expect(gmail.alternatives()['text/plain']).toBe(shown);
    const again = await gmail.read();
    expect(again.text).toBe(shown);
    expect((await gmail.save(windowsPatch(again.html + '<div>More</div>'))).statusCode).toBe(200);
    expect(gmail.alternatives()['text/plain']).toBe(shown ? shown + '\nMore' : 'More');
  });
  it.each([
    ['a link behind words','<div>Our <a href="https://example.org/q" title="https://example.org/q">quote</a></div>','write_the_link_address_in_the_text'],
    ['a link behind another address','<div><a href="https://example.org/a">https://example.org/b</a></div>','write_the_link_address_in_the_text'],
    ['a link joined to words','<div><a href="https://example.org/q">https://example.org/q</a>now</div>','write_the_link_address_in_the_text'],
    ['a hidden link','<div>Hi</div><div hidden><a href="https://example.org/q">q</a></div>','write_the_link_address_in_the_text'],
    ['a pasted picture','<div>Hi<img src="data:image/png;base64,iVBORw0KGgo=" alt="Chart"></div>','remove_pictures_or_custom_list_numbers'],
    ['a list that starts at another number','<ol start="3"><li>Pay</li></ol>','remove_pictures_or_custom_list_numbers'],
  ])('writes nothing when a rich save would drop %s',async (_name,html,error) => {
    for (const mime of [plainDraft,htmlDraft('<div>Hi</div>','Hi')]) {
      const gmail = await gmailKeeping(mime);
      const refused = await gmail.save(windowsPatch(html));
      expect([refused.statusCode,refused.json().error]).toEqual([400,error]);
      expect(gmail.puts()).toBe(0);
      expect((await gmail.read()).text).toBe('Hi');
    }
  });
  it('keeps words that only one alternative has, whichever the editor writes from',async () => {
    for (const [html,plain] of [['<p>Hi 👍</p>','Hi 👍\nDeadline Friday'],['<p>Hi</p><p>👍</p>','Hi']] as const) {
      const gmail = await gmailKeeping(htmlDraft(html,plain));
      expect((await gmail.save(windowsPatch('<p>Hi 👍 all</p>'))).statusCode).toBe(400);
      expect((await gmail.save({text:plain + '\nThanks'})).statusCode).toBe(400);
      expect(gmail.puts()).toBe(0);
    }
  });
  it('separates what the HTML shows as blocks by its styles',async () => {
    const {open} = await storedDraft(htmlDraft('<span style="display:block">Hello</span><span style="display: block">World</span>',''));
    expect(await open()).toMatchObject({text:'Hello\nWorld',html:'<div>Hello</div><div>World</div>'});
  });
  it('keeps links, images and styles byte for byte when only the subject or recipients change',async () => {
    const {box,store,call,open} = await storedDraft(richMime);
    const body = richMime.slice(richMime.indexOf('\r\n\r\n'));
    const draft = await open();
    await saveDraft(box,store,{subject:'Tilbud æøå 🎉'},'correct',draft.revision);
    let sent = written(call);
    expect(sent.slice(sent.indexOf('\r\n\r\n'))).toBe(body);
    expect(sent).toContain('Content-Type: multipart/alternative; boundary="alt"');
    expect(sent).toContain('To: friend@example.org');
    expect(sent).not.toContain('Subject: Offer');
    const subject = /^Subject: ([\s\S]*?)\r\n(?! )/mu.exec(sent)![1]!;
    expect([...subject.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/gu)].map(m => Buffer.from(m[1]!,'base64').toString()).join(''))
      .toBe('Tilbud æøå 🎉');
    // Recipients, and the unchanged body and files a client may send back with its own line endings.
    const again = await open();
    await saveDraft(box,store,{to:[{email:'chosen@example.org'}],text:again.text.replaceAll('\r\n','\n'),
      attachments:again.attachments.map(f => ({attachmentId:f.id}))},'correct',again.revision);
    sent = written(call);
    expect(sent.slice(sent.indexOf('\r\n\r\n'))).toBe(body);
    expect(sent).toContain('To: chosen@example.org');
    expect(sent).not.toContain('friend@example.org');
  });
  it('refuses a body or file change that would strip links or inline images, without writing',async () => {
    const {box,store,open,puts} = await storedDraft(richMime);
    for (const patch of [{text:'New words'},{text:'New words',html:'<p>New words</p>'},{html:null},{attachments:[]}]) {
      await expect(saveDraft(box,store,patch,'correct',(await open()).revision))
        .rejects.toMatchObject({code:400,reason:'edit_in_gmail_to_keep_links_and_images'});
    }
    expect(puts()).toBe(0);
    // Styles and links that already show their address lose nothing that matters, so the text stays editable.
    const plain = await storedDraft(['To: friend@example.org','Content-Type: text/html; charset=UTF-8','',
      '<div dir="auto" style="color:black">See <a href="http://example.org/">example.org</a></div>'].join('\r\n'));
    await saveDraft(plain.box,plain.store,{text:'New words'},'correct',(await plain.open()).revision);
    expect(plain.puts()).toBe(1);
  });
  it('fetches and verifies an external file declared empty before a save can rewrite it',async () => {
    const {app,call,raw,draft} = await setup();
    const original = call.getMockImplementation()!;
    let external: Record<string,unknown> = encoded('%PDF-1.0');
    call.mockImplementation(async (path,options) => path === '/messages/draft1/attachments/ext' ? external : original(path,options));
    raw().payload.parts[1]!.body = {size:0,attachmentId:'ext'} as never;
    const save = () => app.inject({method:'PATCH',url:'/mail/drafts/correct',payload:{subject:'Changed'},
      headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"' + draft.revision + '"'}});
    const refused = await save();
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toBe('incomplete_content');
    expect(call.mock.calls.some(([,options]) => options?.method === 'PUT')).toBe(false);
    external = {size:0};
    expect((await save()).statusCode).toBe(200);
  });
  it('keeps refusing whole-conversation actions in both directions while a binned draft is in it',async () => {
    const {box,call} = await setup();
    const original = call.getMockImplementation()!;
    const messages = [mail(),{...mail('binned',true),labelIds:['DRAFT','TRASH']}];
    call.mockImplementation(async (path,options) => path.split('?')[0] === '/threads/t1' && !options?.method
      ? {id:'t1',messages} : original(path,options));
    for (const action of ['archive','trash','restore','inbox'] as const) {
      expect((await actions(box,{action,items:[{threadId:'t1',expectedRevision:threadRevision(box,'t1',messages)}]})).results,action)
        .toMatchObject([{status:'conflict',error:'draft_present'}]);
    }
    expect(call.mock.calls.some(([,options]) => options?.method === 'POST')).toBe(false);
  });
  it('sends the edited text of a saved draft, not its old HTML, and keeps untouched formatting and attachments',async () => {
    const {box,store,call,raw} = await setup();
    // The fake replaces its draft after every save, so the same multipart draft is stored again before each edit.
    const stored = async () => {
      raw().payload.parts = [{mimeType:'multipart/alternative',parts:[{mimeType:'text/plain',body:encoded('Old text')},
        {mimeType:'text/html',body:encoded('<p><b>Old</b> text</p>')}]},mail().payload.parts[1]!] as never;
      return (await getDraft(box,store,'correct')).draft;
    };
    const saved = () => {
      const sent = call.mock.calls.filter(([path,options]) => path.startsWith('/drafts') && options?.method).at(-1)![1]!.body as {message:{raw:string}};
      const mime = Buffer.from(sent.message.raw,'base64url').toString();
      return [...mime.matchAll(/base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/gu)].map(m => Buffer.from(m[1]!,'base64').toString());
    };
    const current = await stored();
    expect(current).toMatchObject({text:'Old text',html:'<p><b>Old</b> text</p>'});
    // Only the plain text changed, so the HTML alternative would show the old words to the recipient.
    const edited = await saveDraft(box,store,{text:'New text'},'correct',current.revision);
    expect(saved()).toEqual(['New text','%PDF-1.0']);
    expect(edited.attachments.map(f => f.name)).toEqual(['file.pdf']);
    // An edit of another field, or the same text, leaves the formatting alone.
    await saveDraft(box,store,{subject:'Other'},'correct',(await stored()).revision);
    expect(saved()).toEqual(['Old text','<p><b>Old</b> text</p>','%PDF-1.0']);
    await saveDraft(box,store,{text:'Old text'},'correct',(await stored()).revision);
    expect(saved()).toEqual(['Old text','<p><b>Old</b> text</p>','%PDF-1.0']);
    await saveDraft(box,store,{text:'Fresh',html:'<p>Fresh</p>'},'correct',(await stored()).revision);
    expect(saved()).toEqual(['Fresh','<p>Fresh</p>','%PDF-1.0']);
    await saveDraft(box,store,{html:null},'correct',(await stored()).revision);
    expect(saved()).toEqual(['Old text','%PDF-1.0']);
  });
  it('rejects oversize uploads and invalid preconditions before touching Gmail drafts', async () => {
    const {app,call} = await setup();
    const result = await app.inject({method:'POST',url:'/mail/attachments',headers:{...headers,'idempotency-key':randomUUID()},
      payload:{name:'example.pdf',mimeType:'application/pdf',base64:Buffer.alloc(10 * MiB + 1).toString('base64')}});
    expect(result.statusCode).toBe(413);
    expect((await app.inject({method:'DELETE',url:'/mail/drafts/correct',headers:{...headers,'idempotency-key':randomUUID()}})).statusCode).toBe(400);
    expect(call.mock.calls.some(([,opts])=>opts?.method === 'DELETE')).toBe(false);
  });
  it('refuses oversized retained files before a Gmail write and scopes references to this draft',async () => {
    const {box,store,raw,draft,call} = await setup();
    const part = raw().payload.parts[1]!;
    part.body.size = 10 * MiB;
    raw().payload.parts.push({...part,filename:'two.pdf'});
    await expect(saveDraft(box,store,{subject:'Revised'},'correct',draft.revision)).rejects.toMatchObject({code:413});
    await expect(saveDraft(box,store,{attachments:[{attachmentId:'other'}]},'correct',draft.revision))
      .rejects.toMatchObject({code:409});
    expect(call.mock.calls.some(([,opts]) => opts?.method === 'PUT')).toBe(false);
  });

  it('rejects system label edits and reports partial bulk action conflicts without permanent deletion',async () => {
    const {app,box,call} = await setup();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => {
      if (path === '/labels/INBOX') return {id:'INBOX',name:'INBOX',type:'system'};
      if (path === '/messages/m1/trash') return {};
      return original(path,options);
    });
    const deny = await app.inject({method:'DELETE',url:'/mail/labels/INBOX',
      headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"version"'}});
    expect(deny.statusCode).toBe(403);
    const target = {threadId:'t1',messageId:'m1',expectedRevision:envelope(mail(),box).revision};
    const payload = {action:'trash',items:[target,{...target,expectedRevision:'stale'}]};
    const result = await app.inject({method:'POST',url:'/mail/actions',headers:{...headers,'idempotency-key':randomUUID()},payload});
    expect(result.json().results).toMatchObject([{status:'applied'},{status:'conflict'}]);
    expect(call.mock.calls.filter(([p]) => p.endsWith('/trash'))).toHaveLength(1);
    expect(call.mock.calls.some(([,options])=>options?.method === 'DELETE')).toBe(false);
  });

  it('tells the Mail mirror once after each write and never lets its failure change the answer',async () => {
    const afterWrite = vi.fn(async () => { throw new Error('mirror down'); });
    const {app,box,call} = await setup(undefined,{afterWrite});
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => path === '/messages/m1/trash' ? {} : original(path,options));
    const target = {threadId:'t1',messageId:'m1',expectedRevision:envelope(mail(),box).revision};
    const result = await app.inject({method:'POST',url:'/mail/actions',headers:{...headers,'idempotency-key':randomUUID()},payload:{action:'trash',items:[target]}});
    expect(result.statusCode).toBe(200);
    expect(result.json().results).toMatchObject([{status:'applied'}]);
    expect(afterWrite).toHaveBeenCalledTimes(1);
    expect(afterWrite).toHaveBeenCalledWith(account);
  });

  it('saves, sends and discards a draft whose Gmail id holds a colon, encoded in every Gmail path',async () => {
    const id = 's:-1234567890123456789';
    const path = '/drafts/' + encodeURIComponent(id);
    const {app,call,send,store,google,draftUrl,draft} = await setup(undefined,undefined,id);
    const write = (method: 'PATCH' | 'DELETE',revision: string,payload?: object) => app.inject({method,url:draftUrl,
      headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"' + revision + '"'},...(payload ? {payload} : {})});
    const saved = await write('PATCH',draft.revision,{subject:'Changed'});
    expect(saved.statusCode,saved.body).toBe(200);
    const {revision} = saved.json();
    const queued = (await send(randomUUID(),revision)).json();
    expect(queued.status).toBe('queued');
    expect((await app.inject({url:'/mail/sends?draftId=' + encodeURIComponent(id) + '&revision=' + revision,headers})).json())
      .toEqual({receipt:queued});
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(Date.parse(queued.cancelUntil));
    await dispatch(store,google,owner,signal);
    expect(call.mock.calls.find(([p]) => p === '/drafts/send')![1]!.body).toMatchObject({id});
    expect((await store.find(account,queued.sendId))?.receipt?.status).toBe('sent');
    vi.useRealTimers();
    const other = await setup(undefined,undefined,id);
    const deleted = await other.app.inject({method:'DELETE',url:other.draftUrl,
      headers:{...headers,'idempotency-key':randomUUID(),'if-match':'"' + other.draft.revision + '"'}});
    expect(deleted.json()).toEqual({id,deleted:true});
    expect(other.call.mock.calls.filter(([,options]) => options?.method === 'DELETE').map(([p]) => p)).toEqual([path]);
    expect(call.mock.calls.map(([p]) => p.split('?')[0]).filter(p => p!.startsWith('/drafts/s'))).toContain(path);
  });

  it('never dispatches a queued draft changed at Gmail during Undo',async () => {
    const {send,store,google,call,raw} = await setup();
    const receipt = (await send()).json();
    raw().historyId = 'changed';
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(Date.parse(receipt.cancelUntil));
    await dispatch(store,google,owner,signal);
    expect((await store.find(account,receipt.sendId))?.receipt?.status).toBe('failed');
    expect(call.mock.calls.some(([p])=>p.endsWith('/send'))).toBe(false);
  });

  it('recovers queued sends, replays a lost response before draft reads, and cancels durably',async () => {
    const {send,app,store,draft,publish,google,call} = await setup();
    const key = randomUUID();
    const receipt = (await send(key)).json();
    expect(receipt.status).toBe('queued');
    expect(publish).toHaveBeenCalledWith({type:'mail_send_receipt',data:{accountId:account,receipt}});
    call.mockClear();
    expect((await send(key)).json()).toEqual(receipt);
    expect(call).not.toHaveBeenCalled();
    expect((await send(key,'different')).statusCode).toBe(409);
    expect((await send()).statusCode).toBe(409);
    for (const path of ['by-key/' + key,key]) expect((await app.inject({url:'/mail/sends/' + path,headers})).json()).toEqual(receipt);
    expect((await app.inject({url:'/mail/sends?status=queued',headers})).json()).toEqual({receipts:[receipt]});
    for (const rev of [draft.revision,draft.mailSelection!.revision]) {
      expect((await app.inject({url:'/mail/sends?draftId=correct&revision=' + rev,headers})).json())
        .toEqual({receipt:rev === draft.revision ? receipt : null});
    }
    await dispatch(store,google,owner,signal);
    const cancel = await app.inject({method:'POST',url:'/mail/sends/' + key + '/cancel',headers:{...headers,'idempotency-key':randomUUID()}});
    expect(cancel.json().status).toBe('cancelled');
    expect((await send(key)).json().status).toBe('cancelled');
    expect((await app.inject({url:'/mail/sends?status=queued',headers})).json().receipts).toEqual([]);
    expect(call.mock.calls.some(([p])=>p === '/drafts/send')).toBe(false);
  });
  it('keeps recovery and Undo local while Gmail is down, scoped to the verified owner and account',async () => {
    const {app,send,google,store} = await setup();
    const key = randomUUID();
    const queued = (await send(key)).json();
    const unavailable = vi.fn(async () => { throw new GoogleApiError('unavailable'); });
    google.openGmailSession = unavailable;
    const url = '/mail/sends/' + key;
    const cancelHeaders = {...headers,'idempotency-key':randomUUID()};
    for (const bad of [{foreign:'1'},{'x-jarvis-mail-account':'f'.repeat(64)}]) {
      const expected = 'foreign' in bad ? 401 : 409;
      expect((await app.inject({url,headers:{...headers,...bad}})).statusCode).toBe(expected);
      expect((await app.inject({url:url + '/cancel',method:'POST',headers:{...cancelHeaders,...bad}})).statusCode).toBe(expected);
    }
    expect((await app.inject({url:'/mail/sends?status=queued',headers})).json()).toEqual({receipts:[queued]});
    expect((await app.inject({url:'/mail/sends/by-key/' + key,headers})).json()).toEqual(queued);
    const cancel = () => app.inject({url:url + '/cancel',method:'POST',headers:cancelHeaders});
    const cancelled = {...queued,status:'cancelled'};
    expect((await cancel()).json()).toEqual(cancelled);
    expect((await cancel()).json()).toEqual(cancelled);
    expect((await send(key)).json()).toEqual(cancelled);
    expect((await app.inject({url,headers})).json()).toEqual(cancelled);
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(Date.parse(queued.cancelUntil) + 1);
    await dispatch(store,google,owner,signal);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('claims once across workers and never replays an ambiguous dispatch',async () => {
    const {send,store,google,call} = await setup();
    const key = randomUUID();
    const receipt = (await send(key)).json();
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(Date.parse(receipt.cancelUntil));
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => {
      if (path === '/drafts/send') throw new GoogleApiError('uncertain');
      return original(path,options);
    });
    await Promise.all([dispatch(store,google,owner,signal),dispatch(store,google,owner,signal)]);
    await dispatch(store,google,owner,signal);
    expect(call.mock.calls.filter(([p])=>p === '/drafts/send')).toHaveLength(1);
    expect((await store.cancel(account,key)).status).toBe('uncertain');
    expect((await send()).statusCode).toBe(409);
  });
  it('requires an authenticated owner turn, exact draft message, fresh revision and explicit sending intent',async () => {
    const {box,store,google,raw,draft,call} = await setup();
    const msg = {role:'dan',id:'8',sessionId:'s',text:'Summarize this draft'};
    const approvalInterpreter = vi.fn(async () => ({verdict:'neither'}));
    const request = {jarvisPi:'turn',agentPrincipal:{},headers:{'x-jarvis-message-id':'8'},jarvisConversationMessage:msg,
      server:{ownerObjectId:owner,mailService:{google,store},approvalInterpreter},body:{selectedDraft:true}} as unknown as FastifyRequest;
    const bound = {selection:draft.mailSelection!,sessionId:'s',active:()=>true};
    const tool = {name:'mail_send'} as never;
    for (const wrong of [{sessionId:'x'},{active:()=>false},{selection:{...bound.selection,revision:'old'}},
      {selection:{...bound.selection,threadId:'other'}},{selection:{...bound.selection,accountId:'wrong'}}]) {
      await expect(verifySelection(request,{...bound,...wrong},tool,signal)).rejects.toThrow();
    }
    await verifySelection(request,bound,tool,signal);
    expect((await selectedDraft(request.selectedMail!)).draftId).toBe('correct');
    await expect(sendSelected(request,signal)).rejects.toThrow();
    expect(await store.sends(account)).toEqual([]);
    msg.text = 'Send the selected draft now';
    approvalInterpreter.mockResolvedValue({verdict:'approve'});
    const result = await sendSelected(request,signal);
    expect(result.status).toBe('queued');
    expect(await sendSelected(request,signal)).toEqual(result);
    expect(call.mock.calls.some(([p])=>p.includes('wrong') || p.includes('/send'))).toBe(false);
    raw().historyId = 'new';
    expect(envelope(raw(),box).revision).not.toBe(bound.selection.revision);
    await expect(verifySelection(request,bound,tool,signal)).rejects.toThrow();
  });
});

describe('the message open on iPhone', () => {
  const config = loadConfig({STATIC_WEB_APP_ORIGIN:'https://fixture.azurestaticapps.net'});
  const dan = config.auth.ownerObjectId;
  const bearer = (value: string) => `${['Bear','er'].join('')} ${value}`;
  async function phone() {
    const service = fake();
    const original = service.call.getMockImplementation()!;
    let current = mail();
    service.call.mockImplementation(async (path,options) => path.split('?')[0] === '/messages/m1'
      ? structuredClone(current) : original(path,options));
    const box = await openMailbox(service.google,dan,signal);
    const selection = {accountId:digest('mail',dan,profile.emailAddress),threadId:'t1',messageId:'m1',
      revision:envelope(current,box).revision};
    const messages: ConversationMessage[] = [];
    const receipts = new Map<string,SubmissionReceipt>();
    let unseen = false;
    const store = {
      getSession: async (id: string) => ({id,channel:'chat',language:'en',startedAt:new Date(),endedAt:null}),
      readSubmission: async (_owner: string,id: string) => unseen ? null : receipts.get(id) ?? null,
      // Claims the ID in the same step as the message, as the SQL store does in its transaction.
      addMessage: async (input: {sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null;
        submission?: {id: string; kind: SubmissionReceipt['kind']; payloadHash: string; turnId?: string}}) => {
        const {submission} = input;
        if (submission) {
          const decision = decideSubmission(receipts.get(submission.id),submission.payloadHash);
          if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
          if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
        }
        const message = {id:String(messages.length + 41),sessionId:input.sessionId,role:input.role,text:input.text,
          model:input.model,at:new Date()};
        messages.push(message);
        if (submission) receipts.set(submission.id,{kind:submission.kind,payloadHash:submission.payloadHash,
          sessionId:input.sessionId,messageId:message.id,turnId:submission.turnId ?? message.id});
        return message;
      },
      getHistory: async () => ({messages:[...messages],hasMore:false}),
      getDanMessagesAfter: async () => [],
      getDanMessageIdBySourceItemId: async () => null,
      readRecentUserMessages: async () => [],
    } as unknown as ConversationStore;
    let onTurn: (input: ConversationAgentInput, signal: AbortSignal) => Promise<void> = async () => {};
    const agent: ConversationAgent = { stream: async function* (input,_authorization,turnSignal) {
      await onTurn(input,turnSignal);
      yield 'Done.';
    } };
    const auth = createPiAuth(config.auth.tenantId,'A'.repeat(43));
    const record = vi.fn(async () => {});
    const broker = new WorkspaceCommandBroker();
    const app = buildApp(config,undefined,{
      modules:[coreModule,createConversationModule(),createGoogleModule(service.google,{timeZone:'Europe/Copenhagen'}),
        {id:'mail-fixture',tools:[],registerServices:server => { server.decorate('mailService',{google:service.google}); },
          registerRoutes:async () => {}}],
      auth:async token => ({objectId:token === 'stranger.token.fixture' ? randomUUID() : dan,tenantId:config.auth.tenantId,displayName:'Owner'}),
      conversationStore:store,piAgent:agent,workspaceCommands:broker,piAuth:auth,toolCallStore:{record},
    });
    apps.push(app);
    app.addHook('preHandler',async request => {
      const id = request.headers['x-test-session'];
      if (typeof id === 'string') request.ownerSession = {id,prefix:id.slice(0,8)};
    });
    const post = (path: string, payload: object, session: string | null = 'phone-session', token = 'owner.token.fixture',
      extra: Record<string,string> = {}) => app.inject({method:'POST',url:'/conversation/sessions/7/' + path,payload,
      headers:{authorization:bearer(token),...(session ? {'x-test-session':session} : {}),...extra}});
    const read = async (messageId: string, pi = 'turn') => (await app.inject({method:'POST',url:'/tools/mail_search',
      payload:{threadId:'selected'},headers:{authorization:bearer(auth.dispatch.token),'x-jarvis-message-id':messageId,
        'x-jarvis-pi':pi}})).json() as {outcome: string; result: {threadId?: string; messages?: Record<string,unknown>[]}};
    return {box,selection,messages,record,broker,post,read,receipts,ownerWork:app.ownerWork,
      /** Another replica whose lookup ran before the first write was visible. */
      otherReplica:() => { unseen = true; },
      ask:(extra: object = {}) => post('turns',{text:'Summarize this email',mailSurface:'iphone',mailSelection:selection,...extra}),
      onTurn:(work: typeof onTurn) => { onTurn = work; },
      gmail:(next: ReturnType<typeof mail>) => { current = next; }};
  }

  it('is read by the PI turn that carried it and by no wake, other message or later turn',async () => {
    const h = await phone();
    let input!: ConversationAgentInput;
    let during: Awaited<ReturnType<typeof h.read>>[] = [];
    h.onTurn(async current => {
      input = current;
      during = [await h.read(current.messageId),await h.read(current.messageId,'wake'),await h.read('99')];
    });
    expect((await h.ask()).statusCode).toBe(200);
    expect(during[0]).toMatchObject({outcome:'ok',result:{threadId:'t1',messages:[{id:'m1',subject:'Plans',
      body:expect.stringContaining('Dinner?')}]}});
    expect(during.slice(1).map(answer => answer.outcome)).toEqual(['refused','refused']);
    expect(input.mailNote).toContain('mail_search');
    expect(input.windowsSurface).toBeUndefined();
    for (const secret of ['Plans','Dinner',h.selection.revision]) expect(JSON.stringify(input)).not.toContain(secret);
    expect((await h.read(input.messageId)).outcome).toBe('refused');
    let later!: ConversationAgentInput;
    let laterRead!: Awaited<ReturnType<typeof h.read>>;
    h.onTurn(async current => { later = current; laterRead = await h.read(current.messageId); });
    expect((await h.post('turns',{text:'And what did it say?'})).statusCode).toBe(200);
    expect(later.mailNote).toBeUndefined();
    expect(laterRead.outcome).toBe('refused');
    expect(JSON.stringify(h.record.mock.calls.map(call => (call as unknown[])[0]))).not.toMatch(/Plans|Dinner/u);
  });

  it('refuses a thread revision, the one from before mark-read and another conversation or account, and marks a partial read',async () => {
    const h = await phone();
    const answers: Awaited<ReturnType<typeof h.read>>[] = [];
    h.onTurn(async input => { answers.push(await h.read(input.messageId)); });
    const unread = envelope({...mail(),labelIds:['INBOX','UNREAD']},h.box).revision;
    const thread = summarize(h.box,[mail()]).revision;
    for (const wrong of [{revision:unread},{revision:thread},{threadId:'t2'},{accountId:'f'.repeat(64)}]) {
      expect((await h.ask({mailSelection:{...h.selection,...wrong}})).statusCode).toBe(200);
    }
    expect(answers.map(answer => answer.outcome)).toEqual(['refused','refused','refused','refused']);
    expect(JSON.stringify(answers)).not.toContain('Dinner');
    const damaged = mail();
    damaged.payload.parts[0]!.body.size += 7;
    h.gmail(damaged);
    await h.ask();
    expect(answers.at(-1)).toMatchObject({outcome:'ok',result:{messages:[{contentGap:expect.anything(),
      contentWarnings:expect.any(Array)}]}});
  });

  it('ends with a stop and is never carried into a steered follow-up',async () => {
    const h = await phone();
    let original = '';
    let followUp: {read: string; earlier: string; note: string | undefined} | undefined;
    h.onTurn(async input => {
      if (input.steering) {
        followUp = {read:(await h.read(input.messageId)).outcome,earlier:(await h.read(original)).outcome,note:input.mailNote};
        return;
      }
      original = input.messageId;
      const header = {'x-jarvis-turn-id':input.messageId};
      expect((await h.post('steer',{text:'Also the next one',mailSelection:h.selection,mailSurface:'iphone'},
        'phone-session','owner.token.fixture',header)).statusCode).toBe(400);
      expect((await h.post('steer',{text:'Also the next one'},'phone-session','owner.token.fixture',header)).statusCode).toBe(202);
    });
    expect((await h.ask()).statusCode).toBe(200);
    expect(followUp).toEqual({read:'refused',earlier:'refused',note:undefined});
    let stopped: string | undefined;
    let cancel: ReturnType<typeof h.post> | undefined;
    h.onTurn(async (input,turnSignal) => {
      cancel = h.post('turns/' + input.messageId + '/cancel',{});
      void cancel.then(() => {});
      if (!turnSignal.aborted) await new Promise(resolve => turnSignal.addEventListener('abort',resolve,{once:true}));
      stopped = (await h.read(input.messageId)).outcome;
    });
    await h.ask();
    await cancel;
    expect(stopped).toBe('refused');
  });

  it('ends with Dan\'s Stop all, and a retry of the same press runs nothing',async () => {
    const h = await phone();
    let asked = 0;
    let read: string | undefined;
    h.onTurn(async (input,turnSignal) => {
      asked++;
      void h.ownerWork.stopAll(dan);
      if (!turnSignal.aborted) await new Promise(resolve => turnSignal.addEventListener('abort',resolve,{once:true}));
      read = (await h.read(input.messageId)).outcome;
    });
    const submissionId = randomUUID();
    await h.ask({submissionId});
    expect(read).toBe('refused');
    expect((await h.ask({submissionId})).json()).toMatchObject({code:'submission_received'});
    expect([asked,h.messages.length]).toEqual([1,1]);
  });

  it('is bound only for the owner iPhone session, with no Windows origin and a whole selection',async () => {
    const h = await phone();
    const clientId = randomUUID();
    const desktop = h.broker.connect(dan,() => true,false,clientId,undefined,'windows-session');
    h.broker.updateSnapshot(dan,desktop.sessionId,{device:{kind:'desktop'},contextPanelOpen:false,windows:[]},clientId);
    const windowsOrigin = {sessionId:desktop.sessionId,surface:'desktop'};
    for (const refused of [
      h.ask({mailSelection:undefined}),
      h.ask({windowsOrigin}),
      h.post('turns',{text:'x',mailSurface:'iphone',mailSelection:h.selection},null),
      h.post('turns',{text:'x',mailSurface:'iphone',mailSelection:h.selection},'windows-session'),
      h.post('turns',{text:'x',mailSelection:h.selection}),
    ]) {
      const answer = await refused;
      expect([answer.statusCode,answer.json()]).toEqual([409,{error:'Mail selection unavailable',code:'mail_selection_unavailable'}]);
    }
    expect((await h.ask({mailSurface:'windows'})).statusCode).toBe(400);
    expect((await h.post('turns',{text:'x',mailSurface:'iphone',mailSelection:h.selection},'phone-session','stranger.token.fixture'))
      .statusCode).toBeGreaterThanOrEqual(400);
    expect(h.messages).toEqual([]);
  });

  it('clears a Windows selection at a steered follow-up and leaves that message its window',async () => {
    const h = await phone();
    const clientId = randomUUID();
    const connected = h.broker.connect(dan,() => true,false,clientId);
    h.broker.updateSnapshot(dan,connected.sessionId,{device:{kind:'desktop'},contextPanelOpen:true,windows:[]},clientId);
    const press = {submissionId:randomUUID(),mailSurface:undefined,
      windowsOrigin:{sessionId:connected.sessionId,surface:'desktop'}};
    let original = '';
    const seen: unknown[] = [];
    h.onTurn(async input => {
      if (input.steering) {
        const kept = windowsOriginForMessage(dan,original);
        seen.push({read:(await h.read(input.messageId)).outcome,earlier:(await h.read(original)).outcome,
          surface:kept?.surface,clientId:kept?.clientId,mail:kept?.mail});
        return;
      }
      original = input.messageId;
      seen.push((await h.read(original)).outcome);
      expect((await h.post('steer',{text:'Also the next one'},'phone-session','owner.token.fixture',
        {'x-jarvis-turn-id':original})).statusCode).toBe(202);
    });
    expect((await h.ask(press)).statusCode).toBe(200);
    expect(seen).toEqual(['ok',{read:'refused',earlier:'refused',surface:'desktop',clientId,mail:undefined}]);
    expect((await h.ask(press)).json().code).toBe('submission_received');
    expect((await h.ask({...press,mailSelection:{...h.selection,messageId:'m2'}})).json().code).toBe('submission_conflict');
  });

  it('replays a press only for the exact email it asked about',async () => {
    const h = await phone();
    let asked = 0;
    h.onTurn(async () => { asked++; });
    const id = randomUUID();
    expect((await h.ask({submissionId:id})).statusCode).toBe(200);
    const stored = h.messages.length;
    const receipt = [409,expect.objectContaining({code:'submission_received',kind:'turn',messageId:'41',sourceTurnId:'41'})];
    const conflict = [409,{error:expect.any(String),code:'submission_conflict',submissionId:id}];
    const answer = async (extra: object) => {
      const response = await h.ask({submissionId:id,...extra});
      return [response.statusCode,response.json()];
    };
    const reordered = Object.fromEntries(Object.entries(h.selection).reverse());
    for (const exact of [{},{mailSelection:reordered}]) expect(await answer(exact)).toEqual(receipt);
    const others = [{messageId:'m2'},{revision:'after-a-star'},{threadId:'t2'},{accountId:'f'.repeat(64)}]
      .map(change => ({mailSelection:{...h.selection,...change}}));
    for (const other of [...others,{mailSelection:undefined},{mailSelection:undefined,mailSurface:undefined}]) {
      expect(await answer(other)).toEqual(conflict);
    }
    const steer = await h.post('steer',{text:'Summarize this email',submissionId:id});
    expect([steer.statusCode,steer.json()]).toEqual(conflict);
    h.otherReplica();
    expect(await answer(others[0]!)).toEqual(conflict);
    expect(await answer({})).toEqual(receipt);
    expect([asked,h.messages.length,h.receipts.size]).toEqual([1,stored,1]);
    expect(JSON.stringify([...h.receipts.values()])).not.toContain(h.selection.revision);
  });

  it('keeps words-only receipts as they were and refuses a selected replay of one',async () => {
    const h = await phone();
    const id = randomUUID();
    // As stored before selections were part of a press: the words and attachments alone.
    const payloadHash = createHash('sha256')
      .update(JSON.stringify({text:'Summarize this email',attachmentIds:[]})).digest('hex');
    h.receipts.set(id,{kind:'turn',payloadHash,sessionId:'7',messageId:'12',turnId:'12'});
    const plain = await h.post('turns',{text:'Summarize this email',submissionId:id});
    expect(plain.json()).toMatchObject({code:'submission_received',messageId:'12'});
    expect((await h.ask({submissionId:id})).json()).toEqual(
      {error:expect.any(String),code:'submission_conflict',submissionId:id});
    expect(h.messages).toEqual([]);
  });
});

describe('reply suggestion', () => {
  const reply = {text:'Hi Maria,\n\nThanks, I will come back to you tomorrow.'};
  const modelPort = () => vi.fn<ReplySuggestionPorts['model']>(async () => JSON.stringify(reply));
  async function suggestion(model = modelPort(),extra: Partial<ReplySuggestionPorts> = {}) {
    const ctx = await setup({model,...extra});
    const info = vi.spyOn(ctx.app.log,'info');
    const body = {threadId:'t1',messageId:'m1',expectedRevision:envelope(mail(),ctx.box).revision};
    const post = (payload: unknown = body,key: string | undefined = randomUUID(),extraHeaders: Record<string,string> = {}) => ctx.app.inject({
      method:'POST',url:'/mail/reply-suggestion',payload:payload as never,headers:{...headers,...(key ? {'idempotency-key':key} : {}),...extraHeaders}});
    return {...ctx,model,info,body,post};
  }
  const writes = (call: { mock: { calls: unknown[][] } }) => call.mock.calls.filter(([path,options]) =>
    String(path).includes('/modify') || String(path).includes('/send') || (options as GoogleApiRequest | undefined)?.method);

  it('returns only an editable body, treats the email as untrusted and changes nothing in Gmail',async () => {
    const {post,model,call,info,body} = await suggestion();
    call.mockClear();
    const result = await post();
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toContain('no-store');
    expect(result.json()).toEqual(reply);
    expect(model).toHaveBeenCalledTimes(1);
    const prompt = model.mock.calls[0]![0];
    expect(prompt.system).toContain('untrusted');
    expect(prompt.system).toContain('no tools');
    expect(prompt.user).toContain('Dinner?');
    expect(writes(call)).toEqual([]);
    const logged = JSON.stringify(info.mock.calls.filter(([,message]) => message === 'mail.reply_suggestion'));
    expect(logged).toContain('mail.reply_suggestion');
    for (const secret of ['Dinner','friend@example.org','Thanks, I will come back',body.expectedRevision]) expect(logged).not.toContain(secret);
  });

  it('refuses a suggestion or a forward from a body that could not be read, and still allows a plain reply',async () => {
    const {post,model,call,app} = await suggestion();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => {
      if (path.split('?')[0] !== '/messages/m1') return original(path,options);
      const damaged = mail();
      damaged.payload.parts[0]!.body.size += 7;
      return damaged;
    });
    const refused = await post();
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toEqual({error:'incomplete_content',message:'incomplete content',retryable:false});
    expect(model).not.toHaveBeenCalled();
    const draft = (mode: string) => app.inject({method:'POST',url:'/mail/drafts',headers:{...headers,'idempotency-key':randomUUID()},
      payload:{mode,messageId:'m1'}});
    expect((await draft('forward')).statusCode).toBe(422);
    expect((await draft('reply')).statusCode).toBe(200);
  });

  it('fetches a body part once when the same message is suggested twice',async () => {
    const {post,model,call} = await suggestion();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => String(path).includes('/attachments/')
      ? {data:Buffer.from('Dinner on Friday?').toString('base64url')} : String(path).split('?')[0] === '/messages/m1'
        ? {...mail(),payload:{...mail().payload,parts:[{mimeType:'text/plain',body:{attachmentId:'big',size:17}}]}} : original(path,options));
    expect((await post()).statusCode).toBe(200);
    expect((await post(undefined,randomUUID())).statusCode).toBe(200);
    expect(model).toHaveBeenCalledTimes(2);
    expect(call.mock.calls.filter(([path]) => String(path).includes('/attachments/'))).toHaveLength(1);
  });

  it('replays one key without another model turn and rejects a reused key for another request',async () => {
    const {post,model,body} = await suggestion();
    const key = randomUUID();
    expect((await post(body,key)).json()).toEqual(reply);
    expect((await post(body,key)).json()).toEqual(reply);
    expect(model).toHaveBeenCalledTimes(1);
    const reused = await post({...body,messageId:'m2'},key);
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error).toBe('key_reused');
  });

  it('refuses a stale revision, a message of another thread and another account before any model turn',async () => {
    const {post,model,body,raw} = await suggestion();
    const stale = await post({...body,expectedRevision:'old'});
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('stale_selection');
    expect((await post({...body,threadId:'other'})).statusCode).toBe(404);
    expect((await post({...body,messageId:raw().id})).statusCode).toBe(400);
    expect((await post(body,randomUUID(),{'x-jarvis-mail-account':'other'})).statusCode).toBe(409);
    expect((await post(body,randomUUID(),{'x-jarvis-mail-account':digest('mail',randomUUID(),profile.emailAddress)})).statusCode).toBe(409);
    expect(model).not.toHaveBeenCalled();
  });

  it('validates the strict request, the key and the authenticated owner',async () => {
    const {post,model,body,app} = await suggestion();
    const key = (await post(body,'not-a-uuid'));
    expect(key.statusCode).toBe(400);
    for (const bad of [{...body,extra:1},{threadId:'t1',messageId:'m1'},{...body,expectedRevision:''},[]]) {
      const result = await post(bad);
      expect([bad,result.statusCode,result.body]).toEqual([bad,400,expect.anything()]);
    }
    expect((await post(body,'')).statusCode).toBe(400);
    const anonymous = await app.inject({method:'POST',url:'/mail/reply-suggestion',payload:body,headers:{...headers,anonymous:'1','idempotency-key':randomUUID()}});
    expect(anonymous.statusCode).toBe(401);
    expect(model).not.toHaveBeenCalled();
  });

  it('is unavailable without a model and never returns unusable model output',async () => {
    const none = await setup();
    const payload = {threadId:'t1',messageId:'m1',expectedRevision:envelope(mail(),none.box).revision};
    expect((await none.app.inject({method:'POST',url:'/mail/reply-suggestion',payload,headers:{...headers,'idempotency-key':randomUUID()}})).statusCode).toBe(503);
    for (const output of [undefined,'not json','{"text":""}','{"text":"a","extra":1}','{"text":1}','{"text":"bad\\u0007"}',JSON.stringify({text:'x'.repeat(20_001)})]) {
      const {post,call} = await suggestion(vi.fn(async () => output as string));
      call.mockClear();
      const result = await post();
      expect(result.statusCode).toBe(503);
      expect(result.json().error).toBe('unavailable');
      expect(writes(call)).toEqual([]);
    }
    const {post} = await suggestion(vi.fn(async () => { throw new Error('private model failure'); }));
    const failed = await post();
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain('private');
  });

  it('replays a stored failure for the same key and lets a new key try again',async () => {
    const model = vi.fn<ReplySuggestionPorts['model']>().mockResolvedValueOnce('nope').mockResolvedValue(JSON.stringify(reply));
    const {post} = await suggestion(model);
    const key = randomUUID();
    expect((await post(undefined,key)).statusCode).toBe(503);
    expect((await post(undefined,key)).statusCode).toBe(503);
    expect(model).toHaveBeenCalledTimes(1);
    expect((await post()).json()).toEqual(reply);
  });

  it('starts exactly eight model turns for simultaneous distinct requests and lets a throttled key retry',async () => {
    vi.useFakeTimers({toFake:['Date']});
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const model = vi.fn<ReplySuggestionPorts['model']>(async () => { await gate; return JSON.stringify(reply); });
    const {post,call,box,app} = await suggestion(model);
    const read = call.getMockImplementation()!;
    call.mockImplementation(async (path,options) => {
      const id = /^\/messages\/(c\d+)$/u.exec(path.split('?')[0]!)?.[1];
      return id ? mail(id) : read(path,options);
    });
    const requests = Array.from({length:12},(_,i) => {
      const id = 'c' + i;
      const payload = {threadId:'t1',messageId:id,expectedRevision:envelope(mail(id),box).revision};
      return {payload,key:randomUUID()};
    });
    const responses = requests.map(({payload,key}) => post(payload,key));
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(8));
    open();
    const results = await Promise.all(responses);
    expect(model).toHaveBeenCalledTimes(8);
    expect(results.filter(r => r.statusCode === 200)).toHaveLength(8);
    const limited = results.filter(r => r.statusCode === 429);
    expect(limited).toHaveLength(4);
    for (const r of limited) {
      expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
      expect(r.json().retryAfterSeconds).toBe(Number(r.headers['retry-after']));
    }
    // Our own limit is not Gmail's: reads of the mailbox keep working.
    expect((await app.inject({url:'/mail/threads?folder=inbox',headers})).statusCode).not.toBe(429);
    const index = results.findIndex(r => r.statusCode === 429);
    vi.setSystemTime(Date.now() + 61_000);
    const retried = await post(requests[index]!.payload,requests[index]!.key);
    expect(retried.statusCode).toBe(200);
    expect(model).toHaveBeenCalledTimes(9);
  });

  it('limits starts per minute with Retry-After and spends nothing on a throttled mailbox',async () => {
    vi.useFakeTimers({toFake:['Date']});
    const {post,model,call} = await suggestion();
    for (let i = 0; i < 8; i++) expect((await post()).statusCode).toBe(200);
    const limited = await post();
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.json().retryAfterSeconds).toBe(Number(limited.headers['retry-after']));
    expect(model).toHaveBeenCalledTimes(8);
    vi.setSystemTime(Date.now() + 61_000);
    call.mockImplementation(async () => { throw new GoogleApiError('throttled',429,undefined,12); });
    const throttled = await post();
    expect(throttled.statusCode).toBe(429);
    expect(throttled.headers['retry-after']).toBe('12');
    expect(model).toHaveBeenCalledTimes(8);
  });

  it('keeps Gmail read status untouched when opening, listing, following changes, drafting a reply or asking for a suggestion',async () => {
    const {app,call,store,post} = await suggestion();
    call.mockClear();
    await app.inject({url:'/mail/threads/t1?messageId=m1',headers});
    await app.inject({url:'/mail/threads?folder=inbox',headers});
    await app.inject({url:'/mail/home',headers});
    await app.inject({url:'/mail/home?filter=needs_reply',headers});
    await app.inject({url:'/mail/changes?since=1234',headers});
    await app.inject({url:'/mail/messages/m1/attachments/x',headers});
    await app.inject({method:'POST',url:'/mail/drafts',headers:{...headers,'idempotency-key':randomUUID()},payload:{mode:'reply',messageId:'m1'}});
    expect((await post()).statusCode).toBe(200);
    expect(call.mock.calls.filter(([path]) => String(path).includes('/modify'))).toEqual([]);
    expect(call.mock.calls.some(([path]) => String(path).includes('UNREAD'))).toBe(false);
    expect(store).toBeDefined();
  });
});

describe('mail action revisions', () => {
  type Stored = { id: string; threadId: string; historyId: string; labelIds: string[] };
  const minimalThread = '/threads/t1?format=minimal&fields=id,messages(id,threadId,historyId,labelIds)';
  /** A sparse Gmail: a write changes labels and history, and replies with id, threadId and labelIds only. */
  async function mailbox(tuning?: Parameters<typeof setup>[1]) {
    const ctx = await setup(undefined,tuning);
    let history = 100;
    const unread = ['INBOX','UNREAD','CATEGORY_PERSONAL'];
    const messages: Stored[] = [{id:'m1',threadId:'t1',historyId:'4',labelIds:[...unread]},
      {id:'m2',threadId:'t1',historyId:'5',labelIds:[...unread]}];
    const relabel = (m: Stored, add: string[], remove: string[]) => {
      const next = [...new Set([...m.labelIds,...add])].filter(l => !remove.includes(l));
      if (next.length === m.labelIds.length && next.every(l => m.labelIds.includes(l))) return;
      m.labelIds = next;
      m.historyId = String(++history);
    };
    // Gmail leaves out an empty label list.
    const minimal = (m: Stored): Record<string,unknown> | undefined =>
      ({id:m.id,threadId:m.threadId,historyId:m.historyId,...(m.labelIds.length ? {labelIds:[...m.labelIds]} : {})});
    const gmail = {
      writing: () => {}, written: (() => {}) as (threadId: string) => void, minimal,
      held: (() => Promise.resolve()) as (threadId: string) => Promise<void>,
      reply: ({id,threadId,labelIds}: Stored): Record<string,unknown> => ({id,threadId,labelIds:[...labelIds]}),
      arrive: () => { messages.push({id:'m3',threadId:'t1',historyId:String(++history),labelIds:['INBOX','UNREAD']}); },
      star: () => relabel(messages[0]!,['STARRED'],[]),
    };
    const original = ctx.call.getMockImplementation()!;
    ctx.call.mockImplementation(async (path,options) => {
      const [route = '',query = ''] = path.split('?');
      if (route === '/labels/Label_1') return {id:'Label_1',name:'Work',type:'user'};
      const [,kind,id,verb] = /^\/(threads|messages)\/(\w+)(?:\/(modify|trash|untrash))?$/u.exec(route) ?? [];
      if (!kind) return original(path,options);
      const found = () => messages.filter(m => (kind === 'threads' ? m.threadId : m.id) === id);
      if (verb) {
        gmail.writing();
        const change = options!.body as {addLabelIds: string[]; removeLabelIds: string[]};
        for (const m of found()) {
          if (verb === 'modify') relabel(m,change.addLabelIds,change.removeLabelIds);
          else relabel(m,verb === 'trash' ? ['TRASH'] : [],[verb === 'trash' ? 'INBOX' : 'TRASH']);
        }
        const reply = found().map(gmail.reply);
        gmail.written(id!);
        return kind === 'threads' ? {id,messages:reply} : reply[0]!;
      }
      if (query.includes('format=minimal')) await gmail.held(id!);
      const view = query.includes('format=minimal') ? gmail.minimal : (m: Stored) => ({...mail(m.id),...m,labelIds:[...m.labelIds]});
      const list = found().map(view).filter(m => m !== undefined);
      return kind === 'threads' ? {id,messages:list} : list[0]!;
    });
    const detail = async () => (await ctx.app.inject({url:'/mail/threads/t1',headers})).json();
    const revision = async () => (await detail()).thread.revision as string;
    const post = async (action: string, items: object[], key: string = randomUUID(), labelId?: string) => (await ctx.app.inject({method:'POST',
      url:'/mail/actions',headers:{...headers,'idempotency-key':key},payload:{action,items,...(labelId ? {labelId} : {})}})).json().results;
    const act = async (action: string, expectedRevision: string, key?: string) =>
      (await post(action,[{threadId:'t1',expectedRevision}],key))[0];
    const proofs = () => ctx.call.mock.calls.map(([path]) => path).filter(path => path.includes('format=minimal'));
    const writes = () => ctx.call.mock.calls.filter(([,options]) => options?.method);
    const at = (threadId: string) => ({threadId,expectedRevision:threadRevision(ctx.box,threadId,messages.filter(m => m.threadId === threadId))});
    const add = (id: string, threadId: string, labelIds = [...unread]) => { messages.push({id,threadId,historyId:'6',labelIds}); };
    return {...ctx,messages,gmail,detail,revision,post,act,proofs,writes,at,add};
  }

  it('carries Read, Archive and Undo forward without a client read or message bodies',async () => {
    const {revision,act,call,proofs,messages} = await mailbox();
    let current = await revision();
    call.mockClear();
    for (const action of ['read','archive','inbox']) {
      const result = await act(action,current);
      expect(result).toMatchObject({status:'applied',revision:expect.any(String)});
      current = result.revision;
    }
    expect(proofs()).toEqual(Array(3).fill(minimalThread));
    expect(call.mock.calls.some(([path]) => path.includes('format=full'))).toBe(false);
    expect(messages.map(m => m.labelIds)).toEqual(Array(2).fill(['CATEGORY_PERSONAL','INBOX']));
    expect(current).toBe(await revision());
  });

  it('proves Trash and restore against the current conversation',async () => {
    const {revision,act,messages} = await mailbox();
    const trashed = await act('trash',await revision());
    expect(trashed).toMatchObject({status:'applied',revision:await revision()});
    const restored = await act('restore',trashed.revision);
    expect(restored).toMatchObject({status:'applied',revision:await revision()});
    expect(messages.every(m => m.labelIds.includes('INBOX') && !m.labelIds.includes('TRASH'))).toBe(true);
  });

  it('keeps a message action on its own message revision',async () => {
    const {detail,post,proofs,messages} = await mailbox();
    const target = async () => ({threadId:'t1',messageId:'m1',expectedRevision:(await detail()).messages[0].revision});
    const [read] = await post('read',[await target()]);
    const [archived] = await post('archive',[{threadId:'t1',messageId:'m1',expectedRevision:read.revision}]);
    expect(archived).toMatchObject({status:'applied',revision:(await target()).expectedRevision});
    expect(proofs()).toEqual(Array(2).fill('/messages/m1?format=minimal&fields=id,threadId,historyId,labelIds'));
    expect(messages[1]!.labelIds).toContain('INBOX');
  });

  it('uses a write reply that already carries history IDs without another read',async () => {
    const {revision,act,gmail,proofs,store} = await mailbox();
    const unlock = vi.spyOn(store,'unlock');
    gmail.reply = m => ({...m});
    const result = await act('read',await revision());
    expect(proofs()).toEqual([]);
    expect(unlock).not.toHaveBeenCalled();
    expect(result).toMatchObject({status:'applied',revision:await revision()});
  });

  type Gmail = Awaited<ReturnType<typeof mailbox>>['gmail'];
  const change = (patch: Record<string,unknown>) => (gmail: Gmail) => {
    const real = gmail.minimal;
    gmail.minimal = m => ({...real(m),...patch});
  };
  it.each<[string,(gmail: Gmail) => void]>([
    ['no history ID',change({historyId:undefined})],
    ['an old history ID on a changed message',change({historyId:'1'})],
    ['omitted labels',change({labelIds:undefined})],
    ['another thread',change({threadId:'t2'})],
    ['a missing message',gmail => { const real = gmail.minimal; gmail.minimal = m => m.id === 'm2' ? undefined : real(m); }],
    ['a failed read',gmail => { gmail.minimal = () => { throw new GoogleApiError('unavailable'); }; }],
    ['a message arriving before the write',gmail => { gmail.writing = gmail.arrive; }],
    ['a message arriving after the write',gmail => { gmail.written = gmail.arrive; }],
    ['a label changed elsewhere',gmail => { gmail.written = gmail.star; }],
  ])('reports the write as applied without a revision after %s, and replays that answer',async (_name,arrange) => {
    const {revision,act,gmail,writes} = await mailbox();
    const before = await revision();
    arrange(gmail);
    const key = randomUUID();
    const result = await act('archive',before,key);
    expect(result).toEqual({threadId:'t1',status:'applied'});
    expect(await act('archive',before,key)).toEqual(result);
    expect(await act('inbox',before)).toMatchObject({status:'conflict'});
    expect(writes()).toHaveLength(1);
  });

  it('keeps conflicts and uncertain writes free of revisions in mixed bulk and replay',async () => {
    const {detail,revision,post,act,gmail,proofs,writes} = await mailbox();
    const [first,second] = (await detail()).messages;
    const results = await post('read',[{threadId:'t1',messageId:'m1',expectedRevision:first.revision},
      {threadId:'t1',messageId:'m2',expectedRevision:'stale'}]);
    expect(results).toMatchObject([{status:'applied',revision:expect.any(String)},{status:'conflict'}]);
    expect(results[1]).not.toHaveProperty('revision');
    expect(second.revision).not.toBe(results[0].revision);
    const current = await revision();
    gmail.written = () => { throw new GoogleApiError('uncertain'); };
    const key = randomUUID();
    const lost = await act('archive',current,key);
    expect(lost).toEqual({threadId:'t1',status:'uncertain',error:'uncertain'});
    expect(await act('archive',current,key)).toEqual(lost);
    expect(await act('archive',current)).toMatchObject({status:'conflict'});
    expect(writes()).toHaveLength(2);
    expect(proofs()).toHaveLength(1);
  });

  it('writes even when the reader budget has no room to prove the revision',async () => {
    const {box,messages,act,proofs} = await mailbox({quota:createQuota(80)});
    expect(await act('read',threadRevision(box,'t1',messages))).toEqual({threadId:'t1',status:'applied'});
    expect(proofs()).toEqual([]);
  });

  it('never reads a missing label list as no labels',async () => {
    const {revision,act,messages,gmail,proofs} = await mailbox();
    messages.forEach(m => { m.labelIds = ['INBOX','UNREAD']; });
    // History IDs in the reply do not make up for the list Gmail omits once no label is left.
    gmail.reply = ({labelIds,...m}) => labelIds.length ? {...m,labelIds} : m;
    const read = await act('read',await revision());
    expect(read).toMatchObject({status:'applied',revision:await revision()});
    expect(await act('archive',read.revision)).toEqual({threadId:'t1',status:'applied'});
    expect(proofs()).toHaveLength(1);
  });

  // The opposite action each client Undo sends (apps/windows/src/mail/mail-store.ts).
  const inverse: Record<string,string> = {read:'unread',unread:'read',star:'unstar',important:'unimportant',archive:'inbox',
    inbox:'archive',spam:'unspam',unspam:'spam',trash:'restore',restore:'trash',add_label:'remove_label',remove_label:'add_label'};
  it.each<[string,string[],string[],boolean]>([
    ['read',['UNREAD'],['UNREAD'],true], ['read',['UNREAD'],[],false],
    ['unread',[],[],true], ['unread',['UNREAD'],[],false],
    ['star',[],['STARRED'],false], ['important',[],['IMPORTANT'],false],
    ['archive',['INBOX'],['INBOX'],true], ['archive',['INBOX'],['SENT'],false],
    ['inbox',[],[],true], ['inbox',['INBOX'],[],false],
    ['spam',['INBOX'],['INBOX'],true], ['spam',['INBOX'],['SENT'],false],
    ['unspam',['SPAM'],['SPAM'],true], ['unspam',['SPAM'],['INBOX'],false],
    ['trash',['INBOX'],['INBOX'],true], ['trash',[],[],false], ['trash',['INBOX'],[],false],
    ['restore',['TRASH'],['TRASH'],true], ['restore',['TRASH'],['INBOX'],false],
    ['add_label',[],[],true], ['add_label',[],['Label_1'],false],
    ['remove_label',['Label_1'],['Label_1'],true], ['remove_label',['Label_1'],[],false],
  ])('%s on %j and %j carries a revision only if Undo restores both: %s',async (action,first,second,restores) => {
    const {revision,post,messages} = await mailbox();
    [first,second].forEach((labels,index) => { messages[index]!.labelIds = [...labels,'CATEGORY_PERSONAL']; });
    const labels = () => messages.map(m => [...m.labelIds].sort());
    const before = labels();
    const labelId = action.endsWith('_label') ? 'Label_1' : undefined;
    const [result] = await post(action,[{threadId:'t1',expectedRevision:await revision()}],undefined,labelId);
    expect(result.status).toBe('applied');
    expect('revision' in result).toBe(restores);
    await post(inverse[action]!,[{threadId:'t1',expectedRevision:result.revision ?? await revision()}],undefined,labelId);
    expect(isDeepStrictEqual(labels(),before)).toBe(restores);
  });

  it('waits once and briefly for a batch of optional reads, then ignores late answers',async () => {
    const {box,messages,gmail,post,proofs,writes} = await mailbox();
    for (const id of ['m3','m4','m5','m6']) messages.push({...messages[0]!,id,labelIds:[...messages[0]!.labelIds]});
    const items = messages.map(m => ({threadId:'t1',messageId:m.id,expectedRevision:messageRevision(box,m)}));
    let answer = () => {};
    const blocked = new Promise<void>(resolve => { answer = resolve; });
    gmail.held = () => blocked;
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const key = randomUUID();
    const pending = post('read',items,key);
    await vi.waitFor(() => expect(proofs()).toHaveLength(4));
    await vi.advanceTimersByTimeAsync(2000);
    const results = await pending;
    expect(results).toEqual(messages.map(m => ({threadId:'t1',messageId:m.id,status:'applied'})));
    answer();
    await new Promise(resolve => setImmediate(resolve));
    expect(proofs()).toHaveLength(4);
    expect(await post('read',items,key)).toEqual(results);
    expect(writes()).toHaveLength(6);
  });

  // Archive four conversations: two change, one is already archived and one is stale.
  async function bulk() {
    const ctx = await mailbox();
    ctx.add('m3','t2');
    ctx.add('m4','t3',['CATEGORY_PERSONAL']);
    ctx.add('m5','t4');
    const items = () => [ctx.at('t1'),ctx.at('t2'),ctx.at('t3'),{threadId:'t4',expectedRevision:'stale'}];
    const labels = () => ctx.messages.map(m => [...m.labelIds].sort());
    return {...ctx,items,labels};
  }
  // What the installed client does: Undo exactly the applied results that carry a revision.
  const undoItems = (results: {threadId: string; status: string; revision?: string}[]) =>
    results.filter(r => r.status === 'applied' && r.revision).map(r => ({threadId:r.threadId,expectedRevision:r.revision}));

  it('undoes a fully proven bulk action on exactly the changed conversations',async () => {
    const {items,labels,post} = await bulk();
    const before = labels();
    const results = await post('archive',items());
    expect(results.map((r: {status: string}) => r.status)).toEqual(['applied','applied','unchanged','conflict']);
    const undo = undoItems(results);
    expect(undo.map(item => item.threadId)).toEqual(['t1','t2']);
    expect(await post('inbox',undo)).toMatchObject([{status:'applied'},{status:'applied'}]);
    expect(labels()).toEqual(before);
  });

  type Bulk = Awaited<ReturnType<typeof bulk>>;
  const lostFor = (patch: Record<string,unknown>) => ({gmail}: Bulk) => {
    const real = gmail.minimal;
    gmail.minimal = m => ({...real(m),...(m.threadId === 't2' ? patch : {})});
  };
  const unknownWrite = ({gmail}: Bulk) => {
    gmail.written = threadId => { if (threadId === 't2') throw new GoogleApiError('uncertain'); };
  };
  const completeReplies = ({gmail}: Bulk) => { gmail.reply = m => ({...m}); };
  it.each<[string,(ctx: Bulk) => void,string]>([
    ['one lost history ID',lostFor({historyId:undefined}),'applied'],
    ['one lost label list',lostFor({labelIds:undefined}),'applied'],
    ['one failed read',({gmail}) => { const real = gmail.minimal; gmail.minimal = m => {
      if (m.threadId === 't2') throw new GoogleApiError('unavailable');
      return real(m);
    }; },'applied'],
    ['one unknown write',unknownWrite,'uncertain'],
    ['one unknown write after complete replies',ctx => { completeReplies(ctx); unknownWrite(ctx); },'uncertain'],
    ['one conversation with a sent reply',ctx => { ctx.add('m6','t2',['SENT']); },'applied'],
    ['one sent reply after complete replies',ctx => { completeReplies(ctx); ctx.add('m6','t2',['SENT']); },'applied'],
  ])('offers no bulk Undo at all after %s',async (_name,arrange,second) => {
    const ctx = await bulk();
    arrange(ctx);
    const items = ctx.items(), key = randomUUID();
    const results = await ctx.post('archive',items,key);
    expect(results.map((r: {status: string}) => r.status)).toEqual(['applied',second,'unchanged','conflict']);
    expect(undoItems(results)).toEqual([]);
    expect(results[2]).toMatchObject({revision:items[2]!.expectedRevision});
    expect(await ctx.post('archive',items,key)).toEqual(results);
    expect(ctx.writes()).toHaveLength(2);
  });

  it('spends no read once Undo is already ruled out',async () => {
    const {add,items,post,proofs} = await bulk();
    add('m6','t2',['SENT']);
    await post('archive',items());
    expect(proofs()).toEqual([]);
  });

  it('withholds a proven revision when another read in the batch is late',async () => {
    const {gmail,items,post,proofs} = await bulk();
    let answer = () => {};
    const blocked = new Promise<void>(resolve => { answer = resolve; });
    gmail.held = threadId => threadId === 't2' ? blocked : Promise.resolve();
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const request = items(), key = randomUUID();
    const pending = post('archive',request,key);
    await vi.waitFor(() => expect(proofs()).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(2000);
    const results = await pending;
    expect(results.map((r: {status: string}) => r.status)).toEqual(['applied','applied','unchanged','conflict']);
    expect(undoItems(results)).toEqual([]);
    answer();
    await new Promise(resolve => setImmediate(resolve));
    expect(await post('archive',request,key)).toEqual(results);
  });

  it('lets the next action write while the first is still being proved',async () => {
    const {add,at,gmail,post,proofs,writes} = await mailbox();
    add('m3','t2');
    let answer = () => {};
    const blocked = new Promise<void>(resolve => { answer = resolve; });
    gmail.held = threadId => threadId === 't1' ? blocked : Promise.resolve();
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const stale = at('t1');
    const first = post('archive',[at('t1')]);
    await vi.waitFor(() => expect(proofs()).toHaveLength(1));
    expect(await post('archive',[at('t2')])).toMatchObject([{status:'applied',revision:expect.any(String)}]);
    expect(await post('read',[stale])).toMatchObject([{status:'conflict'}]);
    answer();
    expect(await first).toMatchObject([{status:'applied',revision:expect.any(String)}]);
    expect(writes()).toHaveLength(2);
  });
});
