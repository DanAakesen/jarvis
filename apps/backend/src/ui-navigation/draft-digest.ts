import { createHash } from 'node:crypto';

/** Line endings and outer whitespace never make two copies of the same reviewed text different. */
export function normalizeDraftContent(text: string): string {
  return text.replace(/\r\n?/gu, '\n').trim();
}

export function draftContentDigest(normalizedText: string): string {
  return createHash('sha256').update(normalizedText).digest('hex');
}
