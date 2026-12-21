import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { GoogleApiError } from './api-client.js';
import { asksReader, needsReply, ownText, replyCandidate } from './mail-needs-reply.js';
import type { RawMessage } from './mail-mime.js';
import type { Mailbox } from './mail-session.js';

const box = { email:'owner@example.org', accountId:'a' } as unknown as Mailbox;
const own = new Set(['alias@example.org']);

function raw(id: string, over: { labels?: string[]; from?: string; to?: string; subject?: string; body?: string; headers?: Record<string,string> } = {}): RawMessage {
  const headers = { From:over.from ?? 'Maria <maria@company.example>', To:over.to ?? 'owner@example.org', Subject:over.subject ?? 'Quick one',
    'Message-Id':`<${id}@example>`, ...over.headers };
  return { id, threadId:'t1', historyId:'4', labelIds:over.labels ?? ['INBOX'], internalDate:String(Date.now()), snippet:'',
    payload:{ mimeType:'text/plain', headers:Object.entries(headers).map(([name,value]) => ({name,value})),
      body:{ data:Buffer.from(over.body ?? '').toString('base64url'), size:(over.body ?? '').length } } } as unknown as RawMessage;
}
const needs = (message: RawMessage, entries = [message]) => needsReply(box, entries, own, async () => message);

describe('asks the owner for something', () => {
  it.each([
    ['English question to the owner', 'Hi Dan,\nCan you send me the signed contract before Friday?'],
    ['English decision', 'Hi Dan, we need your decision on the vendor. What do you think?'],
    ['English approval', 'I need your approval on the budget today.'],
    ['English action request', 'Please confirm the delivery address by tomorrow.'],
    ['English chasing', 'Still waiting for your reply on the proposal.'],
    ['company request to the owner', 'Hello Dan, could you please upload the missing tax documents so we can finish the case?'],
    ['Danish question', 'Hej Dan,\nKan du sende mig kontrakten inden fredag?'],
    ['Danish opinion', 'Hej Dan, hvad synes du om tilbuddet?'],
    ['Danish action', 'Hej Dan, giv mig besked om mødet på torsdag.'],
    ['Danish company request', 'Kære Dan, du bedes bekræfte din adresse, så vi kan afslutte sagen.'],
    ['Danish availability', 'Har du mulighed for at ringe til mig i morgen?'],
    ['Danish time', 'Hvornår kan du aflevere tallene?'],
    ['English formal request', 'Dear Dan, we kindly ask you to submit the signed agreement by Friday.'],
    ['English direct need', 'Hello Dan, we need you to confirm the booking before noon.'],
    ['Danish formal request', 'Kære Dan, vi beder dig indsende det underskrevne bilag inden fredag.'],
    ['Danish duty', 'Hej Dan, du skal bekræfte tidspunktet i dag.'],
    ['Danish proposal opinion', 'Hej Dan, her er vores forslag. Hvad siger du til forslaget?'],
    ['Danish ordinary sentence with a quote word', 'Den nye kontrakt, som Peter skrev i går, ligger vedlagt. Kan du bekræfte den?'],
  ])('%s', (_name, body) => {
    expect(asksReader('Quick one', body)).toBe(true);
  });

  it.each([
    ['English marketing question', 'Do you want to save more? Our new plan is here.'],
    ['Danish marketing question', 'Har du hørt om vores nye app? Download den i dag.'],
    ['order notice with a rating ask', 'Din ordre er afsendt. Kan du bedømme os?'],
    ['standard payment request', 'We kindly ask you to pay the invoice within 14 days.'],
    ['Danish payment request', 'Vi beder dig betale fakturaen inden fristen.'],
  ])('ignores %s without a marketing header', (_name, body) => {
    expect(asksReader('Update', body)).toBe(false);
  });

  it.each([
    ['newsletter', 'Our May newsletter is here. Read more about what is new. Unsubscribe any time.'],
    ['receipt', 'Thanks for your purchase. Your receipt is attached. Order number 4411.'],
    ['standard invoice', 'Invoice 2041 is attached. Payment is due in 14 days. Please pay by bank transfer.'],
    ['order and shipping', 'Your order has shipped. Please allow 3 days. Tracking number 123.'],
    ['terms and conditions', 'We have updated our terms and conditions. Please review them. Questions? Visit our help page.'],
    ['subscription change', 'Your subscription renews on 1 June. Please manage your plan in settings.'],
    ['survey', 'How did we do? Would you rate us? Please take our short survey.'],
    ['marketing rhetorical question', 'Ready for summer? Can you believe these prices? Do you want 20% off?'],
    ['automated FYI', 'FYI: the nightly job finished. Nothing to do.'],
    ['bare question mark', 'Dinner?'],
    ['group greeting', 'Hi all, can you make sure the meeting room is tidy when you leave?'],
    ['support boilerplate', 'Thanks for the update. If you have any questions, feel free to reply to this email.'],
    ['Danish newsletter', 'Nyhedsbrev for maj. Læs mere. Afmeld dig her.'],
    ['Danish order', 'Din ordre er afsendt. Ordrenummer 4411. Pakken leveres på torsdag.'],
    ['Danish terms', 'Vi har opdateret vores vilkår og betingelser. Du er velkommen til at læse dem.'],
    ['Danish survey', 'Hvordan var din oplevelse? Deltag i vores spørgeskema.'],
    ['Danish rhetorical', 'Kan du lide sommer? Se vores tilbud og få 20% rabat.'],
    ['thanks only', 'Thanks, that works for me. Have a great weekend.'],
    ['important only', 'IMPORTANT'],
  ])('ignores %s', (_name, body) => {
    expect(asksReader('Update', body)).toBe(false);
  });

  it('ignores a request that only appears in quoted or forwarded text', () => {
    expect(asksReader('Re: Plan', 'Thanks, done.\n\nOn Mon, 3 Jun 2024 at 10:00, Maria <m@x.example> wrote:\n> Can you send me the contract?')).toBe(false);
    expect(asksReader('Re: Plan', 'Tak, det er klaret.\n\nDen 3. jun. 2024 kl. 10.00 skrev Maria:\n> Kan du sende kontrakten?')).toBe(false);
    expect(asksReader('Fwd: Plan', 'FYI\n\n---------- Forwarded message ---------\nCan you send me the contract?')).toBe(false);
    expect(ownText('Thanks\n> Can you help?\n> please reply')).toBe('Thanks');
    expect(ownText('Den nye kontrakt, som Peter skrev i går, ligger vedlagt.')).toContain('ligger vedlagt');
  });

  it('holds standard notices to a direct ask but accepts one', () => {
    expect(asksReader('Invoice 7', 'Please pay by bank transfer.', true)).toBe(false);
    expect(asksReader('Invoice 7', 'Can you confirm that the purchase order number is correct?', true)).toBe(true);
  });
});

describe('thread candidates', () => {
  const ask = { body:'Can you send me the contract before Friday?' };

  it('accepts a personal ask in the latest incoming message', async () => {
    expect(await needs(raw('m1', ask))).toBe(true);
    expect(await needs(raw('m1', { ...ask, from:'Kasper <kasper@firma.example>', subject:'Kontrakt', body:'Kan du sende kontrakten inden fredag?' }))).toBe(true);
  });

  it.each([
    ['sent by the owner', { from:'owner@example.org', to:'maria@company.example' }],
    ['sent from an alias', { from:'alias@example.org' }],
    ['owner only on Cc', { to:'someone@example.org', headers:{ Cc:'owner@example.org' } }],
    ['announcement list', { to:'a@x.example, b@x.example, c@x.example, d@x.example, e@x.example, owner@example.org, f@x.example' }],
    ['no-reply sender', { from:'No Reply <noreply@company.example>' }],
    ['notification sender', { from:'notifications@company.example' }],
    ['bulk mail', { headers:{ 'List-Unsubscribe':'<mailto:u@x.example>' } }],
    ['auto submitted', { headers:{ 'Auto-Submitted':'auto-generated' } }],
    ['promotions category', { labels:['INBOX','CATEGORY_PROMOTIONS'] }],
    ['updates category', { labels:['INBOX','CATEGORY_UPDATES'] }],
    ['spam', { labels:['SPAM'] }],
    ['archived', { labels:[] }],
  ])('rejects %s', async (_name, over) => {
    expect(await needs(raw('m1', { ...ask, ...over }))).toBe(false);
  });

  it('is already answered once the owner replied last', async () => {
    const asked = raw('m1', ask);
    const answered = raw('m2', { labels:['SENT'], from:'owner@example.org', to:'maria@company.example', body:'Sent.' });
    expect(replyCandidate(box, [asked, answered], own)).toBeUndefined();
    expect(await needs(asked, [asked, answered])).toBe(false);
  });

  it('judges the latest message, not an earlier request', async () => {
    const earlier = raw('m1', ask);
    const latest = raw('m2', { body:'Thanks for sending it.\n\nOn Mon, Maria wrote:\n> Can you send me the contract before Friday?' });
    expect(await needs(latest, [earlier, latest])).toBe(false);
  });

  it('treats a sender seen in the thread as the owner', async () => {
    const sent = raw('m1', { labels:['SENT'], from:'Dan <dan.work@example.org>', to:'maria@company.example' });
    const loop = raw('m2', { from:'dan.work@example.org', body:ask.body });
    expect(await needs(loop, [sent, loop])).toBe(false);
  });

  it('reads at most one message and only for candidates', async () => {
    const load = vi.fn(async () => raw('m1', ask));
    await needsReply(box, [raw('m1', { labels:['SPAM'] })], own, load);
    expect(load).not.toHaveBeenCalled();
    expect(await needsReply(box, [raw('m1', ask)], own, load)).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  describe('with an unreadable part', () => {
    const inline = (text: string, size = Buffer.byteLength(text)) => ({ data:Buffer.from(text).toString('base64url'), size });
    const parts = (...p: [string, ReturnType<typeof inline>][]) => {
      const message = raw('m1');
      return { ...message, payload:{ ...message.payload, mimeType:'multipart/alternative',
        parts:p.map(([mimeType, body]) => ({ mimeType, body })) } } as unknown as RawMessage;
    };
    const bad = { data:'***', size:3 };
    const html = (text: string) => inline(`<p>${text}</p>`);

    it('still sees the ask in the readable part and never counts the damaged one as evidence', async () => {
      const unreadable = vi.fn();
      expect(await needsReply(box, [raw('m1')], own, async () => parts(['text/plain', inline(ask.body)], ['text/html', bad]), { onUnreadable:unreadable })).toBe(true);
      expect(await needs(parts(['text/plain', bad], ['text/html', html(ask.body)]), [raw('m1')])).toBe(true);
      expect(unreadable).not.toHaveBeenCalled();
    });

    it('does not let quoted HTML text replace a readable plain part', async () => {
      const quoted = html('Thanks, done.<blockquote>Can you send me the contract before Friday?</blockquote>');
      expect(await needs(parts(['text/plain', inline('Thanks, done.\n\n> Can you send me the contract before Friday?')], ['text/html', quoted]), [raw('m1')])).toBe(false);
    });

    it('reports a message with nothing readable and keeps the rest of the page alive', async () => {
      const unreadable = vi.fn();
      const options = { onUnreadable:unreadable };
      expect(await needsReply(box, [raw('m1')], own, async () => parts(['text/plain', bad], ['text/html', inline('x', 9)]), options)).toBe(false);
      expect(await needsReply(box, [raw('m1')], own, async () => { throw new ZodError([]); }, options)).toBe(false);
      expect(unreadable).toHaveBeenCalledTimes(2);
    });

    it('still fails the page for a throttle, so the owner is not told nothing needs a reply', async () => {
      await expect(needsReply(box, [raw('m1')], own, async () => { throw new GoogleApiError('throttled', 429); })).rejects.toMatchObject({ kind:'throttled' });
    });
  });
});
