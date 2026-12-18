import { defaultTreeAdapter as tree, parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import { z } from 'zod';
import { mailAddressSchema, mailAttachmentSchema, mailIdSchema, type MailAddress, type MailAttachment,
  type MailDraft, type MailMessage } from '@jarvis/contracts';
import { check, digest, MailFault, MiB, opaque, type Mailbox } from './mail-session.js';

const tags = new Set('p br div span b strong i em u s del sub sup pre code blockquote hr h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tfoot tr td th'.split(' '));
const skip = new Set('head title script style template noscript svg math object embed iframe audio video canvas input textarea select button'.split(' '));
const escapeText = (s: string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

/** Rebuild from text and fixed tag names only. Never serialize attributes, CSS, references or foreign content. */
export function inertHtml(input: string) {
  check(input.length <= 2 * MiB, 413, 'too_large');
  const html: string[] = [];
  const text: string[] = [];
  function walk(node: DefaultTreeAdapterMap['node'], depth: number) {
    check(depth < 128, 413, 'too_large');
    if (tree.isTextNode(node)) {
      text.push(node.value);
      html.push(escapeText(node.value));
      return;
    }
    const element = tree.isElementNode(node) ? node : undefined;
    const tag = element?.tagName ?? '';
    if (skip.has(tag) || element?.attrs.some(a => a.name === 'hidden' ||
        (a.name === 'style' && /display\s*:\s*none|visibility\s*:\s*hidden/iu.test(a.value)))) return;
    if (tags.has(tag)) html.push('<' + tag + '>');
    if ('childNodes' in node) for (const child of node.childNodes) walk(child, depth + 1);
    if (tags.has(tag) && tag !== 'br' && tag !== 'hr') html.push('</' + tag + '>');
    if (['br','p','li','tr','div','hr','blockquote'].includes(tag)) text.push('\n');
  }
  walk(parseFragment(input), 0);
  return { html: html.join(''), text: text.join('').trim() };
}

interface Part {
  mimeType?: string; filename?: string; headers?: {name: string; value: string}[];
  body?: {size?: number; attachmentId?: string; data?: string}; parts?: Part[];
}
const partSchema: z.ZodType<Part> = z.lazy(() => z.object({
  mimeType: z.string().optional(), filename: z.string().optional(),
  headers: z.array(z.object({name:z.string(),value:z.string()})).optional(),
  body: z.object({size: z.int().nonnegative().optional(), attachmentId: z.string().optional(), data: z.string().optional()}).optional(),
  parts: z.array(partSchema).optional(),
}) as z.ZodType<Part>);
export const gmailMessage = z.object({
  id: mailIdSchema, threadId: mailIdSchema, internalDate: z.string().regex(/^\d+$/u),
  historyId: mailIdSchema, labelIds: z.array(mailIdSchema).default([]),
  snippet: z.string().default(''), payload: partSchema,
});
export type RawMessage = z.infer<typeof gmailMessage>;
export function header(part: Part, name: string) {
  return (part.headers ?? []).filter(h => h.name.toLowerCase() === name)
    .map(h => h.value.replace(/[\p{Cc}]+/gu, ' ').trim()).join(', ');
}
function decodeWords(value: string) {
  return value.replace(/\?=\s+=\?/gu, '?==?').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/giu,
    (match, charset, kind, encoded: string) => {
      try {
        const bytes = kind.toLowerCase() === 'b' ? Buffer.from(encoded, 'base64')
          : Buffer.from(encoded.replaceAll('_',' ').replace(/=([\da-f]{2})/giu, (_, hex) => String.fromCharCode(parseInt(hex,16))), 'latin1');
        return new TextDecoder(charset).decode(bytes).replace(/\p{Cc}/gu, ' ');
      } catch { return match; }
    });
}
export function addresses(value: string) {
  const result: MailAddress[] = [];
  let quoted = false, escaped = false, start = 0;
  for (let i = 0; i <= value.length; i++) {
    if (escaped) { escaped = false; continue; }
    if (quoted && value[i] === '\\') { escaped = true; continue; }
    if (value[i] === '"') quoted = !quoted;
    if (i !== value.length && (quoted || value[i] !== ',')) continue;
    const entry = value.slice(start,i).trim();
    start = i + 1;
    const match = /^([^<>]*)<([^<>]+)>$/u.exec(entry);
    const name = decodeWords(match?.[1]?.trim().replace(/^"|"$/gu,'') ?? '').slice(0,255);
    const address = mailAddressSchema.safeParse({ email: match?.[2]?.trim() ?? entry, ...(name ? { name } : {}) });
    if (address.success) result.push(address.data);
    else if (entry) return [];
  }
  return result;
}
export function envelope(raw: RawMessage, box: Mailbox) {
  const field = (name: string) => header(raw.payload, name);
  const from = addresses(field('from'))[0] ?? (raw.labelIds.includes('DRAFT') ? { email: box.email } : undefined);
  check(from, 503, 'invalid_sender');
  return { messageId: raw.id, threadId: raw.threadId, labelIds: raw.labelIds,
    revision: digest(box.accountId, raw.threadId, raw.id, raw.historyId, [...raw.labelIds].sort()),
    at: new Date(Number(raw.internalDate)).toISOString(), subject: decodeWords(field('subject')), from,
    to: addresses(field('to')), cc: addresses(field('cc')), replyTo: addresses(field('reply-to')) };
}

export function parts(raw: RawMessage) {
  const files: { attachment: MailAttachment; part: Part }[] = [];
  const bodies: Part[] = [];
  const stack = [raw.payload];
  let count = 0;
  while (stack.length) {
    check(++count <= 500, 413, 'too_large');
    const part = stack.pop()!;
    const mime = part.mimeType?.toLowerCase() ?? '';
    if (!part.filename && !/^attachment/iu.test(header(part,'content-disposition'))) {
      if (part.parts && mime.startsWith('multipart/')) { stack.push(...[...part.parts].reverse()); continue; }
      if (mime === 'text/plain' || mime === 'text/html') { bodies.push(part); continue; }
    }
    if (!part.body) continue;
    const name = decodeWords(part.filename ?? '').replace(/[\p{Cc}/\\]/gu, '_').trim().slice(0,255) || 'attachment';
    const attachment = mailAttachmentSchema.parse({ id: digest(raw.id, count), name,
      mimeType: /^[\w.+-]+\/[\w.+-]+$/u.test(mime) ? mime : 'application/octet-stream', size: part.body.size });
    files.push({ attachment, part });
  }
  return { files, bodies };
}
export async function bytes(box: Mailbox, raw: RawMessage, part: Part, max: number) {
  const body = part.body;
  check(body && body.size !== undefined && body.size <= max, 413, 'too_large');
  const data = body.attachmentId
    ? (await box.call(`/messages/${raw.id}/attachments/${opaque(body.attachmentId)}`, { maxResponseBytes: 2 * max + 1024 })).data
    : body.data;
  check(typeof data === 'string' && /^[\w-]*={0,2}$/u.test(data), 503, 'invalid_content');
  const buffer = Buffer.from(data,'base64url');
  check(buffer.length === body.size, 503, 'incomplete_content');
  return buffer;
}
export async function readMessage(box: Mailbox, raw: RawMessage): Promise<MailMessage> {
  const { files, bodies } = parts(raw);
  const plain: string[] = [], html: string[] = [];
  let remaining = 2 * MiB;
  check(bodies.length <= 64, 413, 'too_large');
  for (const part of bodies) {
    const data = await bytes(box, raw, part, remaining);
    remaining -= data.length;
    const charset = /charset\s*=\s*["']?([^\s;"']+)/iu.exec(header(part,'content-type'))?.[1];
    let decoded: string;
    try { decoded = new TextDecoder(charset ?? 'utf-8',{fatal:true}).decode(data); }
    catch { throw new MailFault(503, 'unsupported_encoding'); }
    (part.mimeType?.toLowerCase() === 'text/html' ? html : plain).push(decoded);
  }
  const rich = html.length ? inertHtml(html.join('\n')) : undefined;
  return { ...envelope(raw, box), text: plain.join('\n') || rich?.text || '',
    ...(rich?.html ? { html: rich.html } : {}), attachments: files.map(f => f.attachment) };
}

function encoded(value: string) {
  const chunks = value.match(/.{1,10}/gu) ?? [];
  return chunks.map(chunk => '=?UTF-8?B?' + Buffer.from(chunk).toString('base64') + '?=').join('\r\n ');
}
function addressList(list: MailAddress[]) {
  return list.map(a => a.name ? encoded(a.name) + ' <' + a.email + '>' : a.email).join(',\r\n ');
}
export interface DraftFile { attachment: MailAttachment; data: Buffer }
export function buildMime(draft: MailDraft, files: DraftFile[], refs: string[], nonce: string) {
  const mixed = 'mixed_' + nonce, alt = 'alt_' + nonce;
  const lines = ['MIME-Version: 1.0', 'Subject: ' + encoded(draft.subject)];
  for (const key of ['to','cc','bcc'] as const) if (draft[key].length) lines.push(key + ': ' + addressList(draft[key]));
  if (refs.length) lines.push('In-Reply-To: ' + refs.at(-1), 'References: ' + refs.join('\r\n '));
  const data = (b: Buffer) => b.toString('base64').match(/.{1,76}/gu)?.join('\r\n') ?? '';
  const body = (mime: string, text: string) => lines.push('Content-Type: ' + mime + '; charset=UTF-8',
    'Content-Transfer-Encoding: base64', '', data(Buffer.from(text)));
  if (files.length) lines.push('Content-Type: multipart/mixed; boundary="' + mixed + '"', '', '--' + mixed);
  if (draft.html) lines.push('Content-Type: multipart/alternative; boundary="' + alt + '"', '', '--' + alt);
  body('text/plain', draft.text);
  if (draft.html) {
    lines.push('--' + alt);
    body('text/html', draft.html);
    lines.push('--' + alt + '--');
  }
  for (const file of files) {
    const filename = encodeURIComponent(file.attachment.name).replaceAll("'",'%27');
    lines.push('--' + mixed, 'Content-Type: ' + file.attachment.mimeType,
      "Content-Disposition: attachment; filename*=UTF-8''" + filename, 'Content-Transfer-Encoding: base64','',data(file.data));
  }
  if (files.length) lines.push('--' + mixed + '--');
  return Buffer.from(lines.join('\r\n') + '\r\n').toString('base64url');
}
