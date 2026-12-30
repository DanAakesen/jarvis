import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { mailDraftSchema, mailAttachmentSchema, type MailDraft, type MailDraftCreate, type MailDraftPatch,
  type MailAddress, type MailAttachmentRef, type MailContentGap } from '@jarvis/contracts';
import { check, DamagedContent, digest, draftPath, fault, MailFault, MiB, opaque, opaqueDraft, openMailbox, type Mailbox } from './mail-session.js';
import { addresses, buildMime, bytes, envelope, gmailMessage, header, holdsUnlistedContent, holdsUnwritable, inertHtml, losesLink, parts,
  readMessage, rebuildLoses, sameReading, verified, withHeaders, type DraftFile, type RawMessage } from './mail-mime.js';
import { message } from './mail-read.js';
import type { DraftSource, MailStore } from './mail-store.js';
import type { GoogleApiClient } from './api-client.js';

export const fileLimit = 10 * MiB;
const totalLimit = 18 * MiB;
function checkSizes(files: { size:number }[]) {
  check(files.length <= 100 && files.every(f => f.size <= fileLimit) &&
    files.reduce((sum,f) => sum + f.size,0) <= totalLimit,413,'too_large');
}

async function replyRecipients(box: Mailbox, original: RawMessage, input: MailDraftCreate) {
  const explicit = { to:input.to ?? [], cc:input.cc ?? [], bcc:input.bcc ?? [] };
  if (input.mode === 'forward' || (input.to && (input.mode !== 'reply_all' || input.cc))) return explicit;
  const review = { ...explicit, recipientReviewRequired: true as const };
  try {
    const result = await box.call('/settings/sendAs?fields=sendAs(sendAsEmail,isPrimary,verificationStatus)');
    const aliases = z.array(z.object({sendAsEmail:z.email(), isPrimary:z.boolean().optional(),verificationStatus:z.string().optional()})).parse(result.sendAs);
    if (!aliases.some(a => a.isPrimary && a.sendAsEmail.toLowerCase() === box.email)) return review;
    const self = new Set(aliases.filter(a => a.isPrimary || a.verificationStatus === 'accepted').map(a => a.sendAsEmail.toLowerCase()));
    const seen = new Set([...self, ...[...explicit.to,...explicit.cc,...explicit.bcc].map(a => a.email.toLowerCase())]);
    const other = (a: MailAddress) => {
      const key = a.email.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    const source = envelope(original,box);
    if (['reply-to','to','cc'].some(key => header(original.payload,key) && !addresses(header(original.payload,key)).length)) return review;
    // Without a Reply-To or a verified From there is nobody to address; Dan chooses the recipient.
    const sender = source.replyTo.length ? source.replyTo : verified(source.from) ? [source.from] : [];
    if (!sender.length) return review;
    const own = verified(source.from) && self.has(source.from.email.toLowerCase());
    const to = input.to ?? (own ? source.to : sender).filter(other);
    const cc = input.cc ?? (input.mode === 'reply_all' ? [...source.to,...source.cc].filter(other) : []);
    return { to, cc, bcc:explicit.bcc };
  } catch { return review; }
}

function references(raw: RawMessage, reply: boolean) {
  const ids = (s: string) => s.match(/<[^<>\s\p{Cc}]{1,500}>/gu) ?? [];
  const last = ids(header(raw.payload,reply ? 'message-id' : 'in-reply-to')).at(-1);
  if (!last) return [];
  return [...ids(header(raw.payload,'references')).filter(id => id !== last).slice(-20), last];
}
async function filesFor(box: Mailbox, store: MailStore, source: RawMessage | undefined, refs: MailAttachmentRef[]) {
  const retained = source ? parts(source).files : [];
  const files = [];
  for (const ref of refs) {
    if ('uploadId' in ref) {
      const key = z.uuid().parse(ref.uploadId);
      const op = await store.find(box.accountId,key);
      const attachment = mailAttachmentSchema.safeParse(op?.replay?.value);
      check(attachment.success && attachment.data.id === key,404,'upload_expired');
      files.push({ attachment:attachment.data, get:() => store.upload(box.accountId,key) });
    } else {
      const selected = retained.find(f => f.attachment.id === ref.attachmentId);
      check(selected && source,409,'attachment_changed');
      files.push({ attachment:selected.attachment, get:() => bytes(box,source,selected.part,fileLimit) });
    }
  }
  checkSizes(files.map(f => f.attachment));
  const loaded: DraftFile[] = [];
  for (const f of files) {
    const data = await f.get();
    if (data.length !== f.attachment.size) throw new DamagedContent('incomplete_content');
    loaded.push({attachment:f.attachment,data});
  }
  return loaded;
}

/** A stored draft refused because its body cannot be proven whole. `gap` says only which format failed and why. */
export class UnreadableDraft extends DamagedContent {
  constructor(readonly gap: MailContentGap) { super('incomplete_content'); }
}

/** A draft whose content Jarvis cannot show, so that nobody takes it for a blank one. */
export class OpenInGmail extends MailFault {
  constructor() {
    super(422,'open_in_gmail');
    this.explanation = 'Open this draft in Gmail. It holds a picture or other content that Jarvis cannot show.';
  }
}
// Spaces, invisible marks and the placeholder character some editors put where a picture sits.
const blank = (text: string) => !text.replace(/[\s\u00ad\u200b-\u200d\u2060\ufeff\ufffc]/gu,'');

export async function getDraft(box: Mailbox, store: MailStore, draftId: string, expected?: string) {
  const value = await box.call(draftPath(draftId) + '?format=full',{maxResponseBytes:32 * MiB});
  check(value.id === draftId);
  const raw = gmailMessage.parse(value.message);
  // Another mail app discards a draft by moving it to the Bin. It is gone here too, and nothing may save over it or send it.
  check(!raw.labelIds.includes('TRASH'),404,'missing');
  const stored = { html: [] as string[], plain: '' };
  const mail = await readMessage(box,raw,stored);
  // Saving would overwrite the Gmail draft with the part that could be read.
  if (mail.contentGap) throw new UnreadableDraft(mail.contentGap);
  // A plain part can be blank while the HTML beside it has the words. Their quote and list marks must survive an edit.
  const derived = mail.html && blank(stored.plain) ? inertHtml(stored.html.join('\n')).plain() : '';
  const text = blank(derived) ? mail.text : derived;
  if (blank(text) && holdsUnlistedContent(raw,stored.html)) throw new OpenInGmail();
  const revision = digest('draft',draftId,mail.revision);
  check(expected === undefined || revision === expected);
  const source: DraftSource = await store.source(box.accountId,draftId) ?? { mode:'compose', refs:references(raw,false) };
  const { refs, ...meta } = source;
  const bcc = addresses(header(raw.payload,'bcc'));
  const invalid = (['to','cc','bcc'] as const).some(key => header(raw.payload,key) && !(key === 'bcc' ? bcc : mail[key]).length);
  const draft = mailDraftSchema.parse({ ...meta, draftId, revision, to:mail.to, cc:mail.cc,
    mailSelection:{accountId:box.accountId,threadId:mail.threadId,messageId:mail.messageId,revision:mail.revision},
    ...(invalid ? {recipientReviewRequired:true} : {}), bcc, subject:mail.subject, text, html:mail.html, attachments:mail.attachments });
  return { draft, raw, refs, html: stored.html };
}

/** The draft's stored MIME, proven to be the message that was just checked. */
async function storedMime(box: Mailbox, draftId: string, checked: RawMessage) {
  const snapshot = await box.call(draftPath(draftId) + '?format=raw',{maxResponseBytes:40 * MiB});
  const current = z.object({id:z.string(),threadId:z.string(),raw:z.string().min(1)}).parse(snapshot.message);
  check(snapshot.id === draftId && current.id === checked.id && current.threadId === checked.threadId);
  return current;
}
const sameText = (a: string | undefined, b: string | undefined) => a?.replaceAll('\r\n','\n') === b?.replaceAll('\r\n','\n');

export async function saveDraft(box: Mailbox, store: MailStore, patch: MailDraftPatch | MailDraftCreate, draftId?: string, expected?: string) {
  let source: DraftSource, base: MailDraftPatch, raw: RawMessage | undefined;
  /** Set when text, formatting and files stay as stored, so only these header fields are written into the stored MIME. */
  let headersOnly: Parameters<typeof withHeaders>[1] | undefined;
  if ('mode' in patch) {
    const {mode,messageId} = patch;
    source = { mode, refs:[] };
    base = {};
    if (messageId) {
      raw = await message(box,messageId);
      check(!patch.threadId || patch.threadId === raw.threadId);
      const mail = await readMessage(box,raw);
      const forward = mode === 'forward';
      // A forward copies the body, so it must be whole. A reply needs only the header.
      if (forward && mail.contentGap && mail.contentGap.status !== 'alternative') throw new DamagedContent('incomplete_content');
      const recipients = await replyRecipients(box,raw,patch);
      source = { mode, threadId:raw.threadId, messageId, refs:forward ? [] : references(raw,true),
        ...('recipientReviewRequired' in recipients ? {recipientReviewRequired:true} : {}) };
      base = { ...recipients, subject:(forward ? 'Fwd: ' : /^re:/iu.test(mail.subject) ? '' : 'Re: ') + mail.subject,
        ...(forward ? { text:`\n\n---------- Forwarded message ----------\nFrom: ${verified(mail.from) ? mail.from.email : 'Unknown sender'}\nDate: ${mail.at}\nSubject: ${mail.subject}\n\n${mail.text}`,
          attachments:mail.attachments.map(f => ({attachmentId:f.id})) } : {}) };
    }
  } else {
    check(draftId);
    const current = await getDraft(box,store,draftId,expected);
    raw = current.raw;
    const { mode, threadId, messageId, recipientReviewRequired, attachments, ...fields } = current.draft;
    const corrected = patch.to !== undefined || patch.cc !== undefined || patch.bcc !== undefined;
    source = { mode, refs:current.refs, ...(threadId ? {threadId} : {}), ...(messageId ? {messageId} : {}),
      ...(recipientReviewRequired && !corrected ? { recipientReviewRequired:true } : {}) };
    base = { ...fields, attachments:attachments.map(f => ({attachmentId:f.id})) };
    for (const key of ['to','cc','bcc'] as const) {
      check(patch[key] !== undefined || !header(raw.payload,key) || fields[key].length,409,'recipient_review');
    }
    if (sameText(patch.text ?? fields.text,fields.text) &&
      sameText(patch.html === undefined ? fields.html : patch.html ?? undefined,fields.html) &&
      isDeepStrictEqual(patch.attachments ?? base.attachments,base.attachments)) {
      headersOnly = { ...(patch.subject !== undefined && patch.subject !== fields.subject ? {subject:patch.subject} : {}),
        ...(patch.to ? {to:patch.to} : {}), ...(patch.cc ? {cc:patch.cc} : {}), ...(patch.bcc ? {bcc:patch.bcc} : {}) };
    } else check(!rebuildLoses(raw,current.html,fields.text),400,'edit_in_gmail_to_keep_links_and_images');
  }
  const edit = { ...base, ...patch };
  const files = await filesFor(box,store,raw,edit.attachments ?? []);
  const threadId = source.mode === 'forward' ? undefined : source.threadId ?? (source.refs.length ? raw?.threadId : undefined);
  let mime: string;
  if (headersOnly) mime = withHeaders((await storedMime(box,draftId!,raw!)).raw,headersOnly);
  else {
    // New text without new HTML would leave the old HTML alternative, which recipients' clients show first.
    const html = patch.text !== undefined && patch.html === undefined && patch.text !== base.text ? undefined : edit.html;
    const rich = html ? inertHtml(html) : undefined;
    // What a rich editor sends must survive as plain formatting and words, in both alternatives, or nothing is saved.
    if (patch.html) {
      check(!holdsUnwritable(patch.html),400,'remove_pictures_or_custom_list_numbers');
      check(!losesLink([patch.html],rich!),400,'write_the_link_address_in_the_text');
      check(patch.text === undefined || sameReading(rich!,patch.text,true),400,'plain_text_differs_from_formatted_text');
    }
    // Both alternatives then come from the HTML: the client's own reading may join blocks and drop quote and list marks.
    const words = patch.html ? rich!.plain().replaceAll('\u00a0',' ') : patch.text ?? base.text ?? '';
    const draft = mailDraftSchema.parse({ draftId:draftId ?? 'new', revision:'pending', mode:source.mode,
      to:edit.to ?? [], cc:edit.cc ?? [], bcc:edit.bcc ?? [], subject:edit.subject ?? '',
      text:words, html:rich?.html, attachments:files.map(f => f.attachment) });
    mime = buildMime(draft,files,source.refs,randomUUID());
  }
  const result = await box.call(draftId ? draftPath(draftId) : '/drafts',
    { method:draftId ? 'PUT' : 'POST', body:{ message:{raw:mime,...(threadId ? {threadId} : {})} } });
  try {
    const id = opaqueDraft(result.id);
    check(!draftId || draftId === id);
    await store.source(box.accountId,id,source);
    return (await getDraft(box,store,id)).draft;
  } catch { throw new MailFault(503,'uncertain',true); }
}

export function canSend(draft: MailDraft) {
  check(!draft.recipientReviewRequired && draft.to.length + draft.cc.length + draft.bcc.length > 0,409,'recipient_review');
  checkSizes(draft.attachments);
}

/** Claim once before any outbound work. A lost response cannot put this draft back into the queue. */
export async function dispatch(store: MailStore, google: GoogleApiClient, owner: string, signal: AbortSignal) {
  const job = await store.claim();
  if (!job) return;
  let attempted = false;
  let messageId: string;
  try {
    const box = await openMailbox(google,owner,signal,job.accountId);
    check(box.compose);
    const {draft,raw} = await getDraft(box,store,job.draftId,job.revision);
    canSend(draft);
    // Pin the exact MIME bytes even if another Gmail client edits the draft during dispatch.
    const current = await storedMime(box,job.draftId,raw);
    attempted = true;
    const result = await box.call('/drafts/send',{method:'POST',body:{id:job.draftId,
      message:{raw:current.raw,threadId:current.threadId}}});
    messageId = opaque(result.id);
  } catch (e) {
    const error = fault(e);
    return store.settle(job,attempted && (error.unknown || error.code >= 500) ? 'uncertain' : 'failed');
  }
  await store.settle(job,'sent',messageId);
  await store.source(job.accountId,job.draftId,null);
}
