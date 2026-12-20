import { createHash } from 'node:crypto';
import { windowsPassageResolutionSchema, type WindowsPassageReference } from '@jarvis/contracts';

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
