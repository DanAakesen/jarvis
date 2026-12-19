import { contentOf, eventContent } from './content.js';
import { EVENT_DETAIL_MAX_BYTES } from './types.js';
import { groupKey } from './priority/signals.js';

export type FeedEvidence = { key: string; content: string };

/** A single legacy supplier is unambiguous. Never guess which of several supplied a shared headline. */
export function newsEvidence(detail: Record<string, unknown>): FeedEvidence[] {
  const { feedKeys, feedEvidence, feedVersions } = detail;
  if (!Array.isArray(feedKeys)) return [];
  return feedKeys.flatMap((key, index) => {
    if (typeof key !== 'string' || key.length > 32) return [];
    if (!Array.isArray(feedEvidence)) {
      const content = feedKeys.length === 1 && contentOf(detail);
      return content ? [{ key, content }] : [];
    }
    const value = feedEvidence[index];
    const content = typeof value === 'string' && eventContent(value);
    return content && Array.isArray(feedVersions) && feedVersions[index] === groupKey(key, content) ? [{ key, content }] : [];
  });
}

/** Fit all ten sources, JSON escaping and the eventual score fingerprint in one queue detail.
 * Keep the full bounded excerpt for ordinary stories and share the space for widespread syndication. */
export function newsDetail(entries: FeedEvidence[]) {
  const feedKeys = entries.map(({ key }) => key);
  const digest = '0'.repeat(32);
  const metadata = { feedKeys, feedEvidence: [], feedVersions: feedKeys.map(() => digest), scoreSource: digest };
  // Allow one comma per JSON string as well as the surrounding arrays.
  const bytes = Math.floor((EVENT_DETAIL_MAX_BYTES - Buffer.byteLength(JSON.stringify(metadata))) / entries.length) - 1;
  const feedEvidence = entries.map(({ content }) => {
    if (Buffer.byteLength(JSON.stringify(content)) <= bytes) return content;
    let clipped = '';
    for (const char of content) {
      if (Buffer.byteLength(JSON.stringify(clipped + char + '…')) > bytes) break;
      clipped += char;
    }
    return clipped.trimEnd() + '…';
  });
  const feedVersions = feedEvidence.map((content, i) => groupKey(feedKeys[i], content));
  return { feedKeys, feedEvidence, feedVersions };
}

/** A recovered feed may add support. A corrected headline replaces only its own previous evidence. */
export function mergeNewsEvidence(previous: Record<string, unknown>, incoming: Record<string, unknown>) {
  const fresh = newsEvidence(incoming);
  if (!fresh.length) return;
  const prior = newsEvidence(previous);
  const keys = new Set(fresh.map(item => item.key));
  const merged = newsDetail([...fresh, ...prior.filter(item => !keys.has(item.key))].slice(0, 10));
  const { feedVersions, scoreSource } = previous;
  if (Array.isArray(feedVersions) && merged.feedVersions.length === prior.length &&
    merged.feedVersions.every(version => feedVersions.includes(version))) return;
  // A change to an unselected supplier need not spend another scoring call. Selection
  // and importance are checked again against current settings before windowing.
  return typeof scoreSource === 'string' && merged.feedVersions.includes(scoreSource) ? { ...merged, scoreSource } : merged;
}
