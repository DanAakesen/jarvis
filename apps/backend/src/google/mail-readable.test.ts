import { describe, expect, it, vi } from 'vitest';
import { GoogleApiError } from './api-client.js';
import { gapNotes, createMailReads, readableMessage } from './mail-readable.js';
import { selectedContent } from './mail-selection.js';
import type { RawMessage } from './mail-mime.js';
import type { Mailbox } from './mail-session.js';

type Call = (path: string) => Promise<Record<string, unknown>>;
const box = (call: Call = async () => { throw new Error('no call expected'); }) =>
  ({ email:'owner@example.org', accountId:'a', call } as unknown as Mailbox);
const inline = (text: string | Buffer) => ({ data:Buffer.from(text).toString('base64url'), size:Buffer.byteLength(text) });
const part = (mimeType: string, body: unknown, charset?: string) => ({ mimeType, body,
  ...(charset ? { headers:[{ name:'Content-Type', value:`${mimeType}; charset=${charset}` }] } : {}) });
const damaged = { data:'***', size:3 };
function raw(parts: unknown[], over: { id?: string; historyId?: string } = {}) {
  return { id:over.id ?? 'm1', threadId:'t1', historyId:over.historyId ?? '4', labelIds:['INBOX'], internalDate:'1000', snippet:'',
    payload:{ mimeType:'multipart/alternative', parts, headers:[{ name:'From', value:'Maria <maria@company.example>' },
      { name:'To', value:'owner@example.org' }, { name:'Subject', value:'Quick one' }] } } as unknown as RawMessage;
}
const ask = 'Hej Dan, kan du sende kontrakten inden fredag?';

describe('readable mail with an unreadable part', () => {
  it('keeps the healthy part and names each gap instead of failing the message', async () => {
    const read = await readableMessage(box(), raw([part('text/plain', inline(ask)), part('text/html', damaged)]));
    expect(read.mail.text).toBe(ask);
    expect(read.gaps).toEqual([{ part:'text/html', kind:'damaged' }]);
    expect(read.plain).toBe(true);
    expect(gapNotes(read.gaps)).toEqual(['Part of the message text is damaged or incomplete.']);
  });

  it('falls back to the other body and does not trust quoted HTML as the sender text when plain text is damaged', async () => {
    const read = await readableMessage(box(), raw([part('text/plain', damaged), part('text/html', inline('<p>' + ask + '</p>'))]));
    expect(read.mail.text).toBe(ask);
    expect(read.plain).toBe(false);
    expect(read.gaps).toEqual([{ part:'text/plain', kind:'damaged' }]);
  });

  it('reads legacy Danish charsets and reports only the part with an unknown one', async () => {
    const read = await readableMessage(box(), raw([
      part('text/plain', inline(Buffer.from('Kære Dan, er du klar?', 'latin1')), 'ISO-8859-1'),
      part('text/html', inline('<p>x</p>'), 'x-no-such-charset')]));
    expect(read.mail.text).toBe('Kære Dan, er du klar?');
    expect(read.gaps).toEqual([{ part:'text/html', kind:'unsupported_encoding' }]);
  });

  it('reports an oversize part as a gap but never hides a throttle or a failed account', async () => {
    const big = { attachmentId:'big', size:3 * 1024 * 1024 };
    const read = await readableMessage(box(), raw([part('text/plain', inline(ask)), part('text/html', big)]));
    expect(read.gaps).toEqual([{ part:'text/html', kind:'too_large' }]);
    const throttled = box(async () => { throw new GoogleApiError('throttled', 429); });
    await expect(readableMessage(throttled, raw([part('text/plain', { attachmentId:'x', size:5 })]))).rejects.toMatchObject({ kind:'throttled' });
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

  it('gives Chat, Voice and PI the healthy text with the exact ids and a warning for the damaged part', async () => {
    const message = raw([part('text/plain', inline(ask)), part('text/html', damaged)], { id:'m9' });
    const content = await selectedContent({ box:box(), raw:message, active:() => true }, 0);
    expect(content).toMatchObject({ id:'m9', threadId:'t1', body:ask, nextBodyOffset:null,
      contentWarnings:['Part of the message text is damaged or incomplete.'],
      sourceLink:'https://mail.google.com/mail/u/?authuser=owner%40example.org#all/t1' });
  });
});
