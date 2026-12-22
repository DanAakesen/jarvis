import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { GoogleApiError } from './api-client.js';
import { createGoogleModule } from './tools.js';
import { gapNotes, createMailReads, incomplete, readableMessage } from './mail-readable.js';
import { selectedContent } from './mail-selection.js';
import { needsReply, replyCandidate } from './mail-needs-reply.js';
import type { RawMessage } from './mail-mime.js';
import type { Mailbox } from './mail-session.js';

type Call = (path: string) => Promise<Record<string, unknown>>;
const box = (call: Call = async () => { throw new Error('no call expected'); }) =>
  ({ email:'owner@example.org', accountId:'a', call } as unknown as Mailbox);
const inline = (text: string | Buffer) => ({ data:Buffer.from(text).toString('base64url'), size:Buffer.byteLength(text) });
const part = (mimeType: string, body: unknown, charset?: string) => ({ mimeType, body,
  ...(charset ? { headers:[{ name:'Content-Type', value:`${mimeType}; charset=${charset}` }] } : {}) });
const damaged = { data:'***', size:3 };
function raw(parts: unknown[], over: { id?: string; historyId?: string; mimeType?: string } = {}) {
  return { id:over.id ?? 'm1', threadId:'t1', historyId:over.historyId ?? '4', labelIds:['INBOX'], internalDate:'1000', snippet:'',
    payload:{ mimeType:over.mimeType ?? 'multipart/alternative', parts, headers:[{ name:'From', value:'Maria <maria@company.example>' },
      { name:'To', value:'owner@example.org' }, { name:'Subject', value:'Quick one' }] } } as unknown as RawMessage;
}
const ask = 'Hej Dan, kan du sende kontrakten inden fredag?';
const mixed = { mimeType:'multipart/mixed' };

describe('readable mail with an unreadable part', () => {
  it('counts a message whole when the other format of the same alternative is verified', async () => {
    const read = await readableMessage(box(), raw([part('text/plain', inline(ask)), part('text/html', damaged)]));
    expect(read.mail.text).toBe(ask);
    expect(read.mail.contentGap).toEqual({ status:'alternative', parts:[{ part:'html', reason:'invalid' }] });
    expect(incomplete(read.mail)).toBe(false);
    expect(read.plain).toBe(true);
    expect(gapNotes(read.mail)).toEqual([]);
  });

  it('falls back to the other body and does not trust quoted HTML as the sender text when plain text is damaged', async () => {
    const read = await readableMessage(box(), raw([part('text/plain', damaged), part('text/html', inline('<p>' + ask + '</p>'))]));
    expect(read.mail.text).toBe(ask);
    expect(read.plain).toBe(false);
    expect(read.mail.contentGap?.status).toBe('alternative');
  });

  it('shows the verified text of a partly damaged message with a notice and marks it incomplete', async () => {
    const read = await readableMessage(box(), raw([part('text/plain', inline(ask)), part('text/html', damaged)], mixed));
    expect(read.mail.text).toBe(ask);
    expect(read.mail.contentGap).toEqual({ status:'partial', parts:[{ part:'html', reason:'invalid' }] });
    expect(incomplete(read.mail)).toBe(true);
    expect(gapNotes(read.mail)).toEqual(['Part of the message text is damaged.']);
  });

  it('reads legacy Danish charsets and reports only the part with an unknown one', async () => {
    const read = await readableMessage(box(), raw([
      part('text/plain', inline(Buffer.from('Kære Dan, er du klar?', 'latin1')), 'ISO-8859-1'),
      part('text/html', inline('<p>x</p>'), 'x-no-such-charset')]));
    expect(read.mail.text).toBe('Kære Dan, er du klar?');
    expect(read.mail.contentGap).toEqual({ status:'alternative', parts:[{ part:'html', reason:'unsupported_encoding' }] });
  });

  it('reports an oversize part as a gap but never hides a throttle or a failed account', async () => {
    const big = { attachmentId:'big', size:3 * 1024 * 1024 };
    const read = await readableMessage(box(), raw([part('text/plain', inline(ask)), part('text/html', big)], mixed));
    expect(read.mail.contentGap).toEqual({ status:'partial', parts:[{ part:'html', reason:'too_large' }] });
    const throttled = box(async () => { throw new GoogleApiError('throttled', 429); });
    await expect(readableMessage(throttled, raw([part('text/plain', { attachmentId:'x', size:5 })]))).rejects.toMatchObject({ kind:'throttled' });
  });

  it('reports a body attachment Gmail no longer has as a missing gap, while the message still exists', async () => {
    const gone = box(async path => {
      if (path.includes('/attachments/')) throw new GoogleApiError('not-found', 404);
      return { id:'m1' };
    });
    const read = await readableMessage(gone, raw([part('text/plain', inline(ask)), part('text/html', { attachmentId:'x', size:9 })], mixed));
    expect(read.mail.contentGap).toEqual({ status:'partial', parts:[{ part:'html', reason:'missing' }] });
    expect(gapNotes(read.mail)).toEqual(['Part of the message text is no longer available.']);
  });

  it('opens a message from an unparseable sender, shows no address and never makes it a reply candidate', async () => {
    const message = raw([part('text/plain', inline(ask))], { mimeType:'multipart/mixed' });
    const headers = message.payload.headers!;
    headers[0] = { name:'From', value:'"Root Daemon" <root@localhost>' };
    const read = await readableMessage(box(), message);
    expect(read.mail.from).toEqual({ email:'', unknown:true, name:'Root Daemon' });
    expect(replyCandidate(box(), [message])).toBeUndefined();
    expect(await needsReply(box(), [message], new Set(), async () => message)).toBe(false);
    const content = await selectedContent({ box:box(), raw:message, active:() => true }, 0);
    expect(content).toMatchObject({ from:{ email:'', unknown:true, name:'Root Daemon' } });
  });
});

describe('shared body reads', () => {
  const stored = raw([part('text/plain', { attachmentId:'x', size:Buffer.byteLength(ask) })]);
  const call = vi.fn<Call>(async () => ({ data:Buffer.from(ask).toString('base64url') }));

  it('fetches a body once for every consumer and again after the message changes or the entry expires', async () => {
    let clock = 0;
    const reads = createMailReads(() => clock);
    const mailbox = box(call);
    expect((await reads.read(mailbox, stored)).mail.text).toBe(ask);
    expect((await reads.read(mailbox, stored)).mail.text).toBe(ask);
    expect(call).toHaveBeenCalledTimes(1);
    const edited = raw(stored.payload.parts as unknown[], { historyId:'5' });
    await reads.read(mailbox, edited);
    expect(call).toHaveBeenCalledTimes(2);
    clock += 3 * 60_000;
    await reads.read(mailbox, stored);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it('gives Chat, Voice and PI the verified text with the exact ids, the gap and a notice for the damaged part', async () => {
    const message = raw([part('text/plain', inline(ask)), part('text/html', damaged)], { id:'m9', ...mixed });
    const content = await selectedContent({ box:box(), raw:message, active:() => true }, 0);
    expect(content).toMatchObject({ id:'m9', threadId:'t1', body:ask, nextBodyOffset:null,
      contentGap:{ status:'partial', parts:[{ part:'html', reason:'invalid' }] },
      contentWarnings:['Part of the message text is damaged.'],
      sourceLink:'https://mail.google.com/mail/u/?authuser=owner%40example.org#all/t1' });
    const whole = await selectedContent({ box:box(), raw:raw([part('text/plain', inline(ask)), part('text/html', damaged)]), active:() => true }, 0);
    expect(whole).not.toHaveProperty('contentWarnings');
  });

  it('keeps the selected message, its verified partial text and its gap through mail_search threadId selected, without any Gmail or mirror read', async () => {
    const message = raw([part('text/plain', inline(ask)), part('text/html', damaged)], { id:'m9', ...mixed });
    const google = { request: vi.fn(async () => { throw new Error('no Gmail read expected'); }) };
    const mirror = { state: vi.fn(), threads: vi.fn(), thread: vi.fn() };
    const request = { server:{ mailSync:mirror }, selectedMail:{ box:box(), raw:message, active:() => true } } as unknown as FastifyRequest;
    const tool = createGoogleModule(google as never, { timeZone:'Europe/Copenhagen' }).tools.find(entry => entry.name === 'mail_search')!;
    const result = await tool.execute({ threadId:'selected' }, request, new AbortController().signal) as
      { messages: Record<string, unknown>[]; threadId: string; truncated: boolean };
    expect(result.messages).toHaveLength(1);
    expect(result).toMatchObject({ threadId:'t1', truncated:false });
    expect(result.messages[0]).toMatchObject({ id:'m9', body:ask, bodyTruncated:false,
      contentGap:{ status:'partial', parts:[{ part:'html', reason:'invalid' }] },
      contentWarnings:['Part of the message text is damaged.'],
      sourceLink:'https://mail.google.com/mail/u/?authuser=owner%40example.org#all/t1' });
    expect(google.request).not.toHaveBeenCalled();
    expect(mirror.state).not.toHaveBeenCalled();
  });
});
