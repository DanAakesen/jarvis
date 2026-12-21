import type { MailContentGap, MailMessage } from '@jarvis/contracts';
import { parts, readMessage, type RawMessage } from './mail-mime.js';
import { digest, type Mailbox } from './mail-session.js';

/**
 * The one place every assistant consumer (Needs reply, selected mail for Chat, Voice and PI, Reply with Jarvis) reads a
 * Gmail message body, and the shared cache of those reads. `readMessage` proves each body part complete and names what
 * it could not prove in `contentGap`; this adds the notices and the plain-text flag the consumers share.
 * `alternative` means the same content is shown whole in another format, so it is a complete message.
 */
export interface ReadableMail {
  mail: MailMessage;
  /** True when the sender's plain-text part was read whole, so quoted HTML text never replaces what the sender wrote. */
  plain: boolean;
}

const notes: Record<MailContentGap['parts'][number]['reason'], string> = {
  too_large: 'Part of the message text is too large to read.',
  unsupported_encoding: 'Part of the message text uses an unsupported character encoding.',
  invalid: 'Part of the message text is damaged.',
  incomplete: 'Part of the message text is incomplete.',
  missing: 'Part of the message text is no longer available.',
};
/** True when the body is not whole: part of it was dropped and no other format of the message covers it. */
export const incomplete = (mail: MailMessage) => !!mail.contentGap && mail.contentGap.status !== 'alternative';
/** Notices in the `contentWarnings` vocabulary of the other mail tools; empty for a whole message. */
export const gapNotes = (mail: MailMessage) =>
  incomplete(mail) ? [...new Set(mail.contentGap!.parts.map(part => notes[part.reason]))] : [];

export async function readableMessage(box: Mailbox, raw: RawMessage): Promise<ReadableMail> {
  const mail = await readMessage(box, raw);
  const plain = !mail.contentGap?.parts.some(part => part.part === 'text') &&
    parts(raw).bodies.some(part => part.mimeType?.toLowerCase() === 'text/plain');
  return { mail, plain };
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
      if (size <= maxChars) {
        if (entries.size >= capacity) entries.delete(entries.keys().next().value!);
        entries.set(key, { value, expires: now() + ttlMs });
      }
      return value;
    },
  };
}
export type MailReads = ReturnType<typeof createMailReads>;
