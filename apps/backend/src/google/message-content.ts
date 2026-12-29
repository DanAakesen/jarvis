import { defaultTreeAdapter, type DefaultTreeAdapterMap } from 'parse5';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';
import { linearText, parseMailDocument } from './mail-html.js';

const maxBodyCharacters = 6000;
const maxEncodedCharacters = 1_000_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function cleanText(text: string): string {
  // Email preheaders often pad the body with invisible characters before booking details.
  return text.replace(/(?:\u00ad|\u034f|\u200b|\u2060|\ufeff)/gu, '').replace(/\s+/gu, ' ').trim();
}

function hiddenElement(node: Pick<DefaultTreeAdapterMap['element'], 'attrs'>): boolean {
  return node.attrs.some(({ name, value }) => name === 'hidden' ||
    name === 'style' && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all)\s*(?:!important\s*)?(?:;|$)/iu.test(value));
}

/** An element whose content the sender does not show as text. */
const unshown = (node: Pick<DefaultTreeAdapterMap['element'], 'tagName' | 'attrs'>) =>
  ['head', 'script', 'style', 'template', 'noscript'].includes(node.tagName) || hiddenElement(node);

/** Static text only: no script execution, browser, links, images or remote resources. */
function htmlText(html: string): string {
  const document = parseMailDocument(html);
  if (!document) return cleanText(linearText(html, unshown));
  const stack: DefaultTreeAdapterMap['node'][] = [document];
  const text: string[] = [];
  while (stack.length) {
    const node = stack.pop()!;
    if (defaultTreeAdapter.isElementNode(node) && unshown(node)) continue;
    if (defaultTreeAdapter.isTextNode(node)) text.push(node.value);
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
  }
  return cleanText(text.join(' '));
}

export async function gmailMessageContent(
  google: GoogleApiClient,
  messageId: string,
  message: Record<string, unknown>,
  signal: AbortSignal,
  bodyOffset?: number,
) {
  const warnings = new Set<string>();
  const plain: string[] = [];
  const html: string[] = [];
  const stack: { value: unknown; depth: number }[] = [{ value: message.payload, depth: 0 }];
  let inspected = 0;
  let fetched = 0;
  while (stack.length) {
    signal.throwIfAborted();
    const entry = stack.pop()!;
    if (++inspected > 100 || entry.depth > 20) {
      warnings.add('MIME content exceeds the supported part or nesting limit.');
      break;
    }
    const part = object(entry.value);
    if (!part) { warnings.add('Message content is missing or malformed.'); continue; }
    if (typeof part.filename === 'string' && part.filename) {
      warnings.add('File attachments are not read; they may contain additional details.');
      continue;
    }
    if (Array.isArray(part.parts)) {
      if (part.parts.length > 100) warnings.add('MIME content exceeds the supported part limit.');
      stack.push(...part.parts.slice(0, 100).reverse().map((value) => ({ value, depth: entry.depth + 1 })));
    }
    if (typeof part.mimeType === 'string' && part.mimeType.startsWith('multipart/')) continue;
    if (part.mimeType !== 'text/plain' && part.mimeType !== 'text/html') {
      warnings.add('Non-text content (including images and encrypted content) is unsupported.');
      continue;
    }
    const headers = Array.isArray(part.headers) ? part.headers.map(object) : [];
    const contentType = headers.find((header) => typeof header?.name === 'string' && header.name.toLowerCase() === 'content-type')?.value;
    const charset = typeof contentType === 'string' ? /charset\s*=\s*["']?([^\s;"']+)/iu.exec(contentType)?.[1] : undefined;
    let body = object(part.body);
    if (body?.data === undefined && typeof body?.attachmentId === 'string' && body.attachmentId) {
      if (++fetched > 4 || typeof body.size === 'number' && body.size > 750_000) {
        warnings.add('Text-body retrieval exceeds the supported size or request limit.');
        continue;
      }
      try {
        body = await google.request('gmail',
          `/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(body.attachmentId)}`,
          { signal });
      } catch (error) {
        // A part that can never be fetched is a gap in this message, not a failure of the whole read.
        if (!(error instanceof GoogleApiError && (error.reason === 'too-large' || error.statusCode === 413 || error.kind === 'not-found'))) throw error;
        warnings.add('Text-body retrieval exceeds the supported size or request limit.');
        continue;
      }
    }
    const data = body?.data;
    if (typeof data !== 'string' || data.length > maxEncodedCharacters ||
        !/^[A-Za-z0-9_-]*={0,2}$/u.test(data) || data.replace(/=+$/u, '').length % 4 === 1) {
      warnings.add('Text-body data is missing, malformed or exceeds the supported size.');
      continue;
    }
    let decoded: string;
    // Any charset the platform knows decodes, so legacy Danish mail (ISO-8859-1, Windows-1252) reads like it does in Mail.
    try { decoded = new TextDecoder(charset ?? 'utf-8', { fatal: true }).decode(Buffer.from(data, 'base64url')); }
    catch { warnings.add('Text-body encoding is unsupported or damaged.'); continue; }
    (part.mimeType === 'text/plain' ? plain : html).push(decoded);
  }
  const plainBody = plain.map((text) => text.replace(/(?:\u00ad|\u034f|\u200b|\u2060|\ufeff)/gu, '')).join('\n').trim();
  const htmlBody = html.length ? htmlText(html.join('\n')) : '';
  const source = plainBody ? 'plain-text' : htmlBody ? 'html-text' :
    plain.length ? 'plain-text' : html.length ? 'html-text' :
      typeof message.snippet === 'string' && message.snippet ? 'snippet' : 'unavailable';
  const preview = typeof message.snippet === 'string' ? message.snippet : '';
  const text = plainBody || htmlBody || (source === 'snippet' ? preview : '');
  if (source === 'snippet' || source === 'unavailable') {
    warnings.add('Full message text is unavailable; a preview cannot establish missing reservation details.');
  }
  if (bodyOffset === undefined && text.length > maxBodyCharacters) warnings.add('Message text is truncated at 6000 characters.');
  const alternate = plainBody && htmlBody && plainBody.replace(/\s+/gu, ' ') !== htmlBody ? htmlBody : '';
  if (bodyOffset === undefined && alternate.length > maxBodyCharacters) warnings.add('Alternate HTML text is truncated at 6000 characters.');
  const start = bodyOffset ?? 0;
  const end = start + (bodyOffset === undefined ? maxBodyCharacters : 2500);
  return {
    ...(!text && preview && source !== 'snippet' ? {
      preview: preview.slice(0, maxBodyCharacters), previewTruncated: preview.length > maxBodyCharacters,
    } : {}),
    ...(alternate ? { alternateBody: alternate.slice(start, end), alternateBodyTruncated: alternate.length > end } : {}),
    body: text.slice(start, end),
    bodySource: source,
    bodyTruncated: text.length > end,
    ...(bodyOffset !== undefined ? { nextBodyOffset: Math.max(text.length, alternate.length) > end ? end : null } : {}),
    contentWarnings: [...warnings],
  };
}
