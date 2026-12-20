import { createHash } from 'node:crypto';
import { windowsPassageResolutionSchema, windowsSourcePassageSchema, type WindowsPassageReference } from '@jarvis/contracts';

export type StoppedPassageText = { status: 'resolved'; text: string } | { status: 'unavailable' };

const unavailable: StoppedPassageText = { status: 'unavailable' };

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
