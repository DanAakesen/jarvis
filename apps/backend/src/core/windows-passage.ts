import { createHash } from 'node:crypto';
import {
  WINDOWS_PASSAGE_TEXT_LIMIT,
  windowsPassageResolutionSchema,
  windowsSourcePassageSchema,
  type WindowsPassageReference,
} from '@jarvis/contracts';

export type StoppedPassageText = { status: 'resolved'; text: string } | { status: 'unavailable' };
/** A read that gave no answer because the tab is busy with something else: nothing was asked of the app and nothing changed. */
export type PassageRead = StoppedPassageText | { status: 'in_progress' };

const unavailable: StoppedPassageText = { status: 'unavailable' };

/** The normalisation the passage contract names before a passage is hashed: whitespace collapsed, trimmed, cut at the limit. */
export function normalizePassageText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, WINDOWS_PASSAGE_TEXT_LIMIT);
}

/**
 * The text a Windows session returned for a passage reference, or `unavailable`. The session itself rechecks its record, the
 * share grant, the tab, the load, the anchor and the digest against the live page; this is the server's own gate on what comes
 * back, so a wrong, malformed or reasoned answer never becomes content. Text is kept only when it hashes to the digest the stop
 * receipt named, the same way the app hashes it (SHA-256 of the normalised text, first 32 hex characters).
 */
export function acceptResolvedPassage(reference: Pick<WindowsPassageReference, 'digest'>, answer: unknown): StoppedPassageText {
  const parsed = windowsPassageResolutionSchema.safeParse(answer);
  if (!parsed.success || parsed.data.status !== 'resolved') return unavailable;
  const digest = createHash('sha256').update(parsed.data.text).digest('hex').slice(0, 32);
  return digest === reference.digest ? { status: 'resolved', text: parsed.data.text } : unavailable;
}

/**
 * The text a document source returned after the share ended, or `unavailable`. It counts only when the reference carries an
 * authoritative source and the answer names that exact document, revision and anchor. A reference without a source has no
 * revision to match, so the page address, the digest, the load token and any offset can never answer for one.
 */
export function acceptSourcePassage(reference: Pick<WindowsPassageReference, 'anchor' | 'source'>, answer: unknown): StoppedPassageText {
  const parsed = windowsSourcePassageSchema.safeParse(answer);
  const { source } = reference;
  if (!source || !parsed.success) return unavailable;
  const { data } = parsed;
  const exact = data.source.documentId === source.documentId && data.source.revision === source.revision && data.anchor.id === reference.anchor.id;
  return exact ? { status: 'resolved', text: data.text } : unavailable;
}

/** What `handOffWindowsPassage` needs from the Windows channel: whether a share ended, and one read through the original session. */
export interface PassageChannel {
  isRevoked(grant: string): boolean;
  readPassage(owner: string, grant: string, reference: WindowsPassageReference, signal: AbortSignal): Promise<PassageRead>;
}

export interface PassageHandoff {
  owner: string;
  /** The share the stop was made under, from the stop's own record. A later share of the same tab is another grant. */
  grant: string;
  /** What the stop receipt said, with the document source when the server has one. Never the address or the text. */
  reference: WindowsPassageReference;
  signal: AbortSignal;
  channel: PassageChannel;
  /**
   * Hands the verified text to the conversation or draft that is open and authorized, once or not at all. `permitted()` is
   * checked as the last step before the text leaves; when it is false nothing is handed over and `false` is returned.
   */
  deliver(text: string, permitted: () => boolean): Promise<boolean>;
  /** Text of this passage the authorized conversation already holds, if the caller can find it. Checked against the digest. */
  conversationText?(reference: WindowsPassageReference): string | undefined | Promise<string | undefined>;
  /** A document source's answer for the exact document, revision and anchor, authorized on its own. Never the old share. */
  sourcePassage?(reference: WindowsPassageReference, signal: AbortSignal): unknown;
}

export type PassageHandoffResult =
  | { status: 'delivered'; from: 'windows' | 'conversation' | 'source' }
  /** No verified text: keep the draft and its recipient, mark the passage unavailable and offer to share the tab again. */
  | { status: 'unavailable'; offerReshare: true }
  /**
   * The tab is busy with another operation, so the passage was not asked for and no other source had it. The share still
   * stands and nothing changed: ask again shortly, and do not offer a new share.
   */
  | { status: 'in_progress' }
  /** The text was verified but the draft or conversation could not take it. The passage is not lost and nothing was changed. */
  | { status: 'not_delivered' };

/**
 * Carries one stopped passage out of Windows because the owner asked, never because a stop happened, and caches nothing.
 * While the share is live the original session reads it; the share is checked before the read and again after it, the moment
 * before delivery, so a revocation is never delayed and whatever a read returned after one is thrown away. Once the share has
 * ended, or the read gives nothing the digest vouches for (a reload, another passage, an app that does not know the request),
 * the old share is not read again: the text the authorized conversation already holds comes first, then a document source
 * that answers for the exact document, revision and anchor (only when the reference has one), else the passage is unavailable.
 */
export async function handOffWindowsPassage(handoff: PassageHandoff): Promise<PassageHandoffResult> {
  const { owner, grant, reference, signal, channel, deliver } = handoff;
  const live = () => !channel.isRevoked(grant);
  const always = () => true;
  const attempts: Array<{ from: 'windows' | 'conversation' | 'source'; permitted: () => boolean; read: () => Promise<PassageRead> }> = [
    { from: 'windows', permitted: live, read: async () => (live() ? channel.readPassage(owner, grant, reference, signal) : unavailable) },
    {
      from: 'conversation',
      permitted: always,
      read: async () => {
        const text = await handoff.conversationText?.(reference);
        return typeof text === 'string' ? acceptResolvedPassage(reference, { status: 'resolved', text: normalizePassageText(text) }) : unavailable;
      },
    },
    {
      from: 'source',
      permitted: always,
      read: async () => (reference.source && handoff.sourcePassage ? acceptSourcePassage(reference, await handoff.sourcePassage(reference, signal)) : unavailable),
    },
  ];
  let inProgress = false;
  for (const { from, permitted, read } of attempts) {
    const found = await read();
    signal.throwIfAborted();
    if (found.status === 'in_progress') inProgress = true;
    if (found.status !== 'resolved' || !permitted()) continue;
    if (await deliver(found.text, permitted)) return { status: 'delivered', from };
    if (permitted()) return { status: 'not_delivered' };
  }
  // A share that has ended since is not "in progress": it is gone, and a new one is what the owner needs.
  return inProgress && live() ? { status: 'in_progress' } : { status: 'unavailable', offerReshare: true };
}

/** What a transfer by stop id needs from the Windows channel: the stop the owner named, as the receipt consumer recorded it. */
export interface StoppedPassageChannel extends PassageChannel {
  stoppedPassage(owner: string, stopId: string): { grant: string; reference: WindowsPassageReference } | undefined;
}

export type StoppedPassageHandoff = Omit<PassageHandoff, 'grant' | 'reference' | 'channel'> & {
  /** The stop the owner chose, as `latestStoppedPassage` named it when the stop was made. */
  stopId: string;
  channel: StoppedPassageChannel;
};

/**
 * `handOffWindowsPassage` for the stop the owner named: the grant and the reference are the ones the stop's own receipt
 * recorded, never ones the caller supplies, so a transfer cannot be pointed at another share, tab, session or passage. A stop
 * the server holds no record of (never confirmed, another owner's, a stop that named no passage, or forgotten) has no digest to
 * check text against, so it keeps the draft and offers a new share without asking anyone.
 */
export async function handOffStoppedWindowsPassage({ stopId, channel, ...handoff }: StoppedPassageHandoff): Promise<PassageHandoffResult> {
  const stop = channel.stoppedPassage(handoff.owner, stopId);
  if (!stop) return { status: 'unavailable', offerReshare: true };
  return handOffWindowsPassage({ ...handoff, channel, grant: stop.grant, reference: stop.reference });
}
