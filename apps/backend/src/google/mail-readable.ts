import { ZodError } from 'zod';
import type { MailMessage } from '@jarvis/contracts';
import { GoogleApiError } from './api-client.js';
import { bytes, envelope, header, inertHtml, parts, type RawMessage } from './mail-mime.js';
import { digest, MailFault, MiB, type Mailbox } from './mail-session.js';

/**
 * The one place every assistant consumer (Needs reply, selected mail for Chat, Voice and PI, Reply with Jarvis) reads a
 * Gmail message body. A part that can never be read is reported as a gap and the healthy parts still count, so one
 * damaged part no longer hides the rest of a message. Transient, throttle, permission and account failures still throw.
 * When the durable mail store supplies its own gap fields, this is the only function that has to map them.
 */
export type GapKind = 'too_large' | 'unsupported_encoding' | 'damaged' | 'missing';
export interface BodyGap { part: 'text/plain' | 'text/html'; kind: GapKind }
export interface ReadableMail {
  mail: MailMessage;
  gaps: BodyGap[];
  /** True when every plain-text part was read, so quoted HTML text never replaces what the sender wrote. */
  plain: boolean;
}

function classify(error: unknown): GapKind | undefined {
  if (error instanceof ZodError) return 'damaged';
  if (error instanceof MailFault) {
    if (error.code === 413) return 'too_large';
    if (error.reason === 'unsupported_encoding') return 'unsupported_encoding';
    if (error.reason === 'invalid_content' || error.reason === 'incomplete_content') return 'damaged';
    return undefined;
  }
  if (error instanceof GoogleApiError) {
    if (error.reason === 'too-large' || error.statusCode === 413) return 'too_large';
    if (error.kind === 'not-found') return 'missing';
  }
  return undefined;
}

const notes: Record<GapKind, string> = {
  too_large: 'Part of the message text is too large to read.',
  unsupported_encoding: 'Part of the message text uses an unsupported character encoding.',
  damaged: 'Part of the message text is damaged or incomplete.',
  missing: 'Part of the message text is no longer available.',
};
/** Warnings in the `contentWarnings` vocabulary of the other mail tools. */
export const gapNotes = (gaps: readonly BodyGap[]) => [...new Set(gaps.map(gap => notes[gap.kind]))];

/** True when no readable text remains although the message has body parts, so there is nothing to reason from. */
export const unreadable = (read: ReadableMail) => !!read.gaps.length && !read.mail.text;

export async function readableMessage(box: Mailbox, raw: RawMessage): Promise<ReadableMail> {
  const { files, bodies } = parts(raw);
  const plain: string[] = [], html: string[] = [];
  const gaps: BodyGap[] = [];
  let remaining = 2 * MiB;
  for (const [index, part] of bodies.entries()) {
    const mime = part.mimeType?.toLowerCase() === 'text/html' ? 'text/html' : 'text/plain';
    if (index >= 64) { gaps.push({ part: mime, kind: 'too_large' }); continue; }
    try {
      const data = await bytes(box, raw, part, remaining);
      remaining -= data.length;
      const charset = /charset\s*=\s*["']?([^\s;"']+)/iu.exec(header(part, 'content-type'))?.[1];
      let decoded: string;
      try { decoded = new TextDecoder(charset ?? 'utf-8', { fatal: true }).decode(data); }
      catch { throw new MailFault(503, 'unsupported_encoding'); }
      (mime === 'text/html' ? html : plain).push(decoded);
    } catch (error) {
      const kind = classify(error);
      if (!kind) throw error;
      gaps.push({ part: mime, kind });
    }
  }
  let rich: ReturnType<typeof inertHtml> | undefined;
  if (html.length) {
    try { rich = inertHtml(html.join('\n')); }
    catch (error) {
      if (classify(error) !== 'too_large') throw error;
      gaps.push({ part: 'text/html', kind: 'too_large' });
    }
  }
  const mail: MailMessage = { ...envelope(raw, box), text: plain.join('\n') || rich?.text || '',
    ...(rich?.html ? { html: rich.html } : {}), attachments: files.map(f => f.attachment) };
  return { mail, gaps, plain: plain.length > 0 && !gaps.some(gap => gap.part === 'text/plain') };
}

interface Entry { value: ReadableMail; expires: number }
const ttlMs = 2 * 60_000;
const capacity = 16;
const maxChars = 256 * 1024;

/**
 * Decoded bodies for the few messages the owner is working on, shared by every consumer of one mail module. A Gmail
 * message id and history id name one immutable payload, so a changed message is a different key and is read again.
 * Callers still read the message itself fresh to verify its revision; only the body and attachment fetches are saved.
 */
export function createMailReads(now: () => number = Date.now) {
  const entries = new Map<string, Entry>();
  return {
    async read(box: Mailbox, raw: RawMessage): Promise<ReadableMail> {
      const key = digest(box.cacheKey ?? '', box.accountId, raw.threadId, raw.id, raw.historyId);
      const hit = entries.get(key);
      if (hit && hit.expires > now()) {
        entries.delete(key);
        entries.set(key, hit);
        return hit.value;
      }
      entries.delete(key);
      const value = await readableMessage(box, raw);
      const size = value.mail.text.length + (value.mail.html?.length ?? 0);
      if (size <= maxChars && !value.gaps.some(gap => gap.kind === 'missing')) {
        if (entries.size >= capacity) entries.delete(entries.keys().next().value!);
        entries.set(key, { value, expires: now() + ttlMs });
      }
      return value;
    },
  };
}
export type MailReads = ReturnType<typeof createMailReads>;
