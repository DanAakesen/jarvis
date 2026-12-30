import { defaultTreeAdapter as tree, type DefaultTreeAdapterMap } from 'parse5';
import { z } from 'zod';
import { mailAddressSchema, mailAttachmentSchema, mailIdSchema, type MailAddress, type MailAttachment,
  type MailDraft, type MailMessage, type MailSender, type MailUnknownSender } from '@jarvis/contracts';
import { linearText, parseMailFragment } from './mail-html.js';
import { check, DamagedContent, digest, fault, MiB, opaque, type Mailbox } from './mail-session.js';

const tags = new Set('p br div span b strong i em u s del sub sup pre code blockquote hr h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tfoot tr td th'.split(' '));
const skip = new Set('head title script style template noscript svg math object embed iframe audio video canvas input textarea select button'.split(' '));
/** An element whose content the sender does not show as text. */
const unshown = (element: { tagName: string; attrs: { name: string; value: string }[] }) => skip.has(element.tagName) ||
  element.attrs.some(a => a.name === 'hidden' || (a.name === 'style' && /display\s*:\s*none|visibility\s*:\s*hidden/iu.test(a.value)));
const escapeText = (s: string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

/** Rebuild from text and fixed tag names only. Never serialize attributes, CSS, references or foreign content. */
export function inertHtml(input: string) {
  check(input.length <= 2 * MiB, 413, 'too_large');
  const root = parseMailFragment(input);
  check(root, 413, 'too_large');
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
    if (element && unshown(element)) return;
    if (tags.has(tag)) html.push('<' + tag + '>');
    if ('childNodes' in node) for (const child of node.childNodes) walk(child, depth + 1);
    if (tags.has(tag) && tag !== 'br' && tag !== 'hr') html.push('</' + tag + '>');
    if (['br','p','li','tr','div','hr','blockquote'].includes(tag)) text.push('\n');
  }
  walk(root, 0);
  return { html: html.join(''), text: text.join('').trim() };
}

export interface Part {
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
// The display text of a From header that holds no verified address. It is never turned into one, and `email` stays empty so older clients that read it as a string keep working.
function unknownSender(value: string): MailUnknownSender {
  const text = decodeWords(value.replace(/<[^<>]*>?/gu, '').trim().replace(/^"|"$/gu, '')).replace(/\p{Cc}/gu, ' ').trim().slice(0, 255);
  return { email: '', unknown: true, ...(text && !text.includes('@') ? { name: text } : {}) };
}
/** Whether a sender is a verified address that a reply may be sent to. */
export const verified = (from: MailSender): from is MailAddress => !('unknown' in from);
type Versioned = Pick<RawMessage, 'id' | 'threadId' | 'historyId' | 'labelIds'>;
export const messageRevision = (box: Mailbox, m: Versioned) =>
  digest(box.accountId, m.threadId, m.id, m.historyId, [...m.labelIds].sort());
export const threadRevision = (box: Mailbox, threadId: string, entries: Versioned[]) =>
  digest(box.accountId, threadId, entries.map(m => [m.id, m.historyId, [...m.labelIds].sort()]));
export function envelope(raw: RawMessage, box: Mailbox) {
  const field = (name: string) => header(raw.payload, name);
  const from: MailSender = addresses(field('from'))[0] ?? (raw.labelIds.includes('DRAFT') ? { email: box.email } : unknownSender(field('from')));
  return { messageId: raw.id, threadId: raw.threadId, labelIds: raw.labelIds,
    revision: messageRevision(box, raw),
    at: new Date(Number(raw.internalDate)).toISOString(), subject: decodeWords(field('subject')), from,
    to: addresses(field('to')), cc: addresses(field('cc')), replyTo: addresses(field('reply-to')) };
}

export function parts(raw: RawMessage) {
  const files: { attachment: MailAttachment; part: Part }[] = [];
  const bodies: Part[] = [];
  // The multipart/alternative a body part belongs to: the parts that carry the same content in another format.
  const alternatives = new Map<Part, Part>();
  const stack: { part: Part; alternative?: Part }[] = [{ part: raw.payload }];
  let count = 0;
  while (stack.length) {
    check(++count <= 500, 413, 'too_large');
    const { part, alternative } = stack.pop()!;
    const mime = part.mimeType?.toLowerCase() ?? '';
    if (!part.filename && !/^attachment/iu.test(header(part,'content-disposition'))) {
      if (part.parts && mime.startsWith('multipart/')) {
        const inner = mime === 'multipart/alternative' ? part : alternative;
        stack.push(...[...part.parts].reverse().map(child => ({ part: child, ...(inner ? { alternative: inner } : {}) })));
        continue;
      }
      if (mime === 'text/plain' || mime === 'text/html') {
        bodies.push(part);
        if (alternative) alternatives.set(part, alternative);
        continue;
      }
    }
    if (!part.body) continue;
    const name = decodeWords(part.filename ?? '').replace(/[\p{Cc}/\\]/gu, '_').trim().slice(0,255) || 'attachment';
    const attachment = mailAttachmentSchema.parse({ id: digest(raw.id, count), name,
      mimeType: /^[\w.+-]+\/[\w.+-]+$/u.test(mime) ? mime : 'application/octet-stream', size: part.body.size });
    files.push({ attachment, part });
  }
  return { files, bodies, alternatives };
}
export async function bytes(box: Mailbox, raw: RawMessage, part: Part, max: number) {
  const body = part.body;
  if (!body || body.size === undefined) throw new DamagedContent('invalid_content');
  check(body.size <= max, 413, 'too_large');
  // Gmail leaves out the data of an empty part, such as the body of a draft saved without text. Bytes Gmail keeps
  // apart are fetched and checked whatever size it declares.
  if (body.size === 0 && !body.data && !body.attachmentId) return Buffer.alloc(0);
  const external = body.attachmentId
    ? await box.call(`/messages/${raw.id}/attachments/${opaque(body.attachmentId)}`, { maxResponseBytes: 2 * max + 1024 })
    : undefined;
  const data = external ? external.data ?? (external.size === 0 ? '' : undefined) : body.data;
  if (typeof data !== 'string' || !/^[\w-]*={0,2}$/u.test(data)) throw new DamagedContent('invalid_content');
  const buffer = Buffer.from(data,'base64url');
  if (buffer.length !== body.size) throw new DamagedContent('incomplete_content');
  return buffer;
}

type GapReason = 'incomplete' | 'invalid' | 'unsupported_encoding' | 'too_large' | 'missing';
const gapReasons: Record<string, GapReason> = { incomplete_content: 'incomplete', invalid_content: 'invalid',
  unsupported_encoding: 'unsupported_encoding', too_large: 'too_large' };
/** The gap reason for damage that a retry cannot change. Anything else (a throttle, Gmail down) is not damage and must propagate. */
export function damage(error: unknown) {
  const failure = fault(error);
  return failure.code === 422 || (failure.code === 413 && failure.reason === 'too_large') ? gapReasons[failure.reason] : undefined;
}
export const kindOf = (part: Part) => part.mimeType?.toLowerCase() === 'text/html' ? 'html' : 'text';
/** Decodes each body part on its own within 2 MiB. Damaged parts are returned; a throttle or an unavailable Gmail rejects. */
export async function decodeBodies(box: Mailbox, raw: RawMessage, bodies: Part[]) {
  const decoded = new Map<Part, string>();
  const failed: { part: Part; kind: 'text' | 'html'; reason: GapReason }[] = [];
  let remaining = 2 * MiB;
  let exists: Promise<unknown> | undefined;
  for (const part of bodies) {
    try {
      const data = await bytes(box, raw, part, remaining);
      remaining -= data.length;
      const charset = /charset\s*=\s*["']?([^\s;"']+)/iu.exec(header(part,'content-type'))?.[1];
      try { decoded.set(part, new TextDecoder(charset ?? 'utf-8',{fatal:true}).decode(data)); }
      catch { throw new DamagedContent('unsupported_encoding'); }
    } catch (error) {
      let reason = damage(error);
      // A body stored as an attachment that Gmail no longer has is a gap, but only while the message itself still exists:
      // a message that is gone, or any throttle or permission failure, keeps propagating.
      if (!reason && fault(error).code === 404 && part.body?.attachmentId) {
        exists ??= box.call(`/messages/${opaque(raw.id)}?format=minimal&fields=id`);
        await exists;
        reason = 'missing';
      }
      if (!reason) throw error;
      failed.push({ part, kind: kindOf(part), reason });
    }
  }
  return { decoded, failed };
}
/**
 * One message, with every body part proven complete before it is shown. A part that fails is never passed on as text:
 * the same message's other format is used when it is whole (multipart/alternative), and what cannot be recovered is
 * named in `contentGap`. Sender, recipients, subject, date and attachments always survive. Only damage becomes a gap;
 * a throttle or an unavailable Gmail still rejects so the caller can wait or retry. `verifiedHtml` receives the source of
 * the HTML parts proven whole, so a caller never has to read them a second time.
 */
export async function readMessage(box: Mailbox, raw: RawMessage, verifiedHtml?: string[]): Promise<MailMessage> {
  const head = envelope(raw, box);
  const unreadable = (reason: GapReason): MailMessage => ({ ...head, text: '', attachments: [],
    contentGap: { status: 'unavailable', parts: [{ part: 'text', reason }] } });
  let layout: ReturnType<typeof parts>;
  try {
    layout = parts(raw);
    check(layout.bodies.length <= 64, 413, 'too_large');
  } catch (error) {
    const reason = damage(error);
    if (!reason) throw error;
    return unreadable(reason);
  }
  const { files, bodies, alternatives } = layout;
  const { decoded, failed } = await decodeBodies(box, raw, bodies);
  const whole = (kind: 'text' | 'html') => !failed.some(f => f.kind === kind);
  const content = (kind: 'text' | 'html') => whole(kind) ? bodies.filter(p => kindOf(p) === kind).map(p => decoded.get(p)!) : [];
  const html = content('html');
  verifiedHtml?.push(...html);
  let rich: ReturnType<typeof inertHtml> | undefined;
  // HTML too complex to rebuild still has its words, read in one pass without its layout.
  let unformatted = '';
  try { rich = html.length ? inertHtml(html.join('\n')) : undefined; }
  catch (error) {
    const reason = damage(error);
    if (!reason) throw error;
    unformatted = linearText(html.join('\n'), unshown);
    for (const part of bodies.filter(p => kindOf(p) === 'html')) failed.push({ part, kind: 'html', reason });
  }
  const plain = content('text').join('\n');
  const text = plain || rich?.text || unformatted;
  // A failed part is covered when the same alternative holds a verified part of the other format, that format is shown whole
  // and it actually carries content: an empty alternative proves nothing about what the damaged part said. HTML that is
  // only too complex to format is also covered when its own words are the text shown.
  const substance = (kind: 'text' | 'html') => (kind === 'text' ? plain : rich?.text ?? '').trim() !== '';
  const covered = (f: (typeof failed)[number]) => {
    if (f.kind === 'html' && !plain && unformatted) return true;
    const group = alternatives.get(f.part);
    const other = f.kind === 'html' ? 'text' : 'html';
    return !!group && whole(other) && substance(other) && bodies.some(p => kindOf(p) === other && alternatives.get(p) === group);
  };
  const gap = failed.length === 0 ? undefined : {
    status: failed.every(covered) ? 'alternative' as const : text.trim() || rich?.html ? 'partial' as const : 'unavailable' as const,
    parts: [...new Map(failed.map(f => [f.kind + f.reason, { part: f.kind, reason: f.reason }])).values()],
  };
  return { ...head, text, ...(rich?.html ? { html: rich.html } : {}), attachments: files.map(f => f.attachment),
    ...(gap ? { contentGap: gap } : {}) };
}

// What a mirror stores for a body it has read. Damage is final for the Gmail revision, so it is `unavailable`, never `pending`
// (which a worker retries); a throttle or a 5xx while reading is not a body state and leaves the body `pending`.
export const bodyState = (message: Pick<MailMessage,'contentGap'>): 'ready' | 'unavailable' =>
  message.contentGap && message.contentGap.status !== 'alternative' ? 'unavailable' : 'ready';

function encoded(value: string) {
  const chunks = value.match(/.{1,10}/gu) ?? [];
  return chunks.map(chunk => '=?UTF-8?B?' + Buffer.from(chunk).toString('base64') + '?=').join('\r\n ');
}
function addressList(list: MailAddress[]) {
  return list.map(a => a.name ? encoded(a.name) + ' <' + a.email + '>' : a.email).join(',\r\n ');
}
export interface DraftFile { attachment: MailAttachment; data: Buffer }
/** The stored MIME with only these headers replaced: every body byte, part and encoding stays as Gmail holds it. */
export function withHeaders(stored: string, changed: { subject?: string; to?: MailAddress[]; cc?: MailAddress[]; bcc?: MailAddress[] }) {
  const mime = Buffer.from(stored,'base64url').toString('latin1');
  const end = /\r?\n\r?\n/u.exec(mime);
  check(end,503,'unavailable');
  const newline = mime.includes('\r\n') ? '\r\n' : '\n';
  const replaced = new Set(Object.keys(changed));
  // A folded line starts with space or tab and stays with its field.
  const fields = mime.slice(0,end.index).split(/\r?\n(?![ \t])/u)
    .filter(field => !replaced.has(field.slice(0,field.indexOf(':')).trim().toLowerCase()));
  if (changed.subject !== undefined) fields.push('Subject: ' + encoded(changed.subject));
  for (const [key,name] of [['to','To'],['cc','Cc'],['bcc','Bcc']] as const) {
    if (changed[key]?.length) fields.push(name + ': ' + addressList(changed[key]));
  }
  return Buffer.from(fields.join(newline) + mime.slice(end.index),'latin1').toString('base64url');
}

// Elements that show something plain formatting cannot carry.
const embedded = new Set(['img','svg','math','video','audio','object','embed','iframe','canvas','input','textarea','select','button']);
type Element = DefaultTreeAdapterMap['element'];
const embeds = (element: Element) => embedded.has(element.tagName) ||
  element.attrs.some(a => a.name === 'background' || (a.name === 'style' && /url\s*\(/iu.test(a.value)));
// The kept elements that set their text apart from its surroundings.
const separates = new Set('p br div hr blockquote pre h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tfoot tr td th'.split(' '));
function someElement(node: DefaultTreeAdapterMap['node'], test: (element: Element) => boolean): boolean {
  return (tree.isElementNode(node) && test(node)) || ('childNodes' in node && node.childNodes.some(child => someElement(child,test)));
}

/** Whether writing `shown` as plain text leads exactly where `href` leads. */
function sameDestination(href: string, shown: string) {
  // A link reader stops at a space and leaves closing punctuation out.
  if (/\s/u.test(shown) || /[.,;:!?'"]$/u.test(shown)) return false;
  const mail = /^mailto:([^?#@]+)@([^?#@]+)$/iu.exec(href);
  if (mail) {
    const at = shown.lastIndexOf('@');
    return at > 0 && shown.slice(0,at) === mail[1] && shown.slice(at + 1).toLowerCase() === mail[2]!.toLowerCase();
  }
  // An address written without a scheme is read as http.
  const written = /^https?:\/\//iu.test(shown) ? shown
    : /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?=[/?#]|$)/u.test(shown) ? 'http://' + shown : undefined;
  if (!written || !/^https?:\/\//iu.test(href)) return false;
  // URL parsing folds only what never matters: the case of scheme and host, a default port and an empty path.
  try { return new URL(written).href === new URL(href).href; } catch { return false; }
}

/** Whether only the words of this HTML would lose an embedded element or where a link leads. */
function losesContent(root: DefaultTreeAdapterMap['node']) {
  if (someElement(root,embeds)) return true;
  let text = '';
  const links: { href: string; start: number; end: number }[] = [];
  (function walk(node: DefaultTreeAdapterMap['node'], shown: boolean) {
    if (tree.isTextNode(node)) { if (shown) text += node.value; return; }
    const element = tree.isElementNode(node) ? node : undefined;
    const separator = element && separates.has(element.tagName) ? '\n' : '';
    text += separator;
    const start = text.length;
    if ('childNodes' in node) for (const child of node.childNodes) walk(child,shown && !(element && unshown(element)));
    const href = element?.tagName === 'a' ? element.attrs.find(a => a.name === 'href')?.value.trim() : undefined;
    if (href && !href.startsWith('#')) links.push({ href, start, end: text.length });
    text += separator;
  })(root,true);
  return links.some(({ href, start, end }) => {
    const inner = text.slice(start,end);
    const shown = inner.trim();
    const from = start + inner.length - inner.trimStart().length;
    // The address must stand alone, or the words next to it would become part of it.
    return !shown || !/(?:^|\s)[(<[{"']*$/u.test(text.slice(Math.max(0,from - 32),from)) ||
      !/^[)>\]}"'.,;:!?]*(?:\s|$)/u.test(text.slice(from + shown.length)) || !sameDestination(href,shown);
  });
}
/**
 * Whether writing this draft again from Jarvis's plain formatting and files would lose a link, an image or where an image
 * sits in the text. Fonts and colours are not counted. `html` is the source `readMessage` proved whole.
 */
export function rebuildLoses(raw: RawMessage, html: string[]) {
  const inline = parts(raw).files.some(f => f.attachment.mimeType.startsWith('image/') && /^inline/iu.test(header(f.part,'content-disposition')));
  return inline || html.some(source => {
    const root = parseMailFragment(source);
    return !root || losesContent(root);
  });
}
/** Whether the HTML holds something that neither its words nor the file list show, such as a remote picture. */
export function holdsUnlistedContent(raw: RawMessage, html: string[]) {
  const listed = new Set(parts(raw).files.map(f => header(f.part,'content-id').replace(/^<|>$/gu,'')).filter(Boolean));
  const unlisted = (element: Element) => {
    const source = element.tagName === 'img' ? element.attrs.find(a => a.name === 'src')?.value ?? '' : '';
    return embeds(element) && !(/^cid:/iu.test(source) && listed.has(source.slice(4)));
  };
  return html.some(source => {
    const root = parseMailFragment(source);
    return !root || someElement(root,unlisted);
  });
}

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
