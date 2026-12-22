import { createHash } from 'node:crypto';
import { defaultTiboResetWatch, type SourcePriority, type XWatch, type XWatchlist } from '@jarvis/contracts';
import { isResetWatch, watchPriority, strongestPriority } from './source-priority.js';
import { formatTiboResetPost } from './tibo-reset-message.js';
import { compileWatchInterests, compileXExclusion } from './x-watch-interest.js';

const tiboRule = 'from:thsottiaux (reset OR resets OR resetting OR limit OR limits OR quota OR quotas) -is:retweet';
const tiboId = '1953337039510003712';
const tiboTag = 'jarvis-tibo-codex-resets';
const dateFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', dateStyle: 'medium', timeStyle: 'short' });
/**
 * `reset`: the built-in exact alert, delivered at once. `person`: every original post from the handle; PI judges it against the
 * description. `topic`: a watch without a handle; X filters on words from the description and the rest is checked locally.
 */
type WatchMatch = {
  watch: XWatch;
  mode: 'reset' | 'person' | 'topic';
  matches: ((text: string) => boolean) | null;
  excluded: ((text: string) => boolean) | null;
};
export interface WatchRule { value: string; tag: string; criteria: WatchMatch[] }
export const managedTag = (value: string) => value === tiboRule ? tiboTag : 'jarvis-x-watch-' + createHash('sha256').update(value).digest('hex').slice(0, 32);
/** What a person posts: their own posts and quotes, not reposts or replies in other people's conversations. At most 46 bytes. */
export const personRule = (handle: string) => 'from:' + handle + ' -is:retweet -is:reply';

export function desiredWatchRules(settings: XWatchlist): Map<string, WatchRule> {
  const desired = new Map<string, WatchRule>();
  const add = (value: string, match: WatchMatch) => {
    let rule = desired.get(value);
    if (!rule) { rule = { value, tag: managedTag(value), criteria: [] }; desired.set(value, rule); }
    rule.criteria.push(match);
  };
  for (const watch of settings.watches) {
    if (!watch.enabled) continue;
    if (isResetWatch(watch)) {
      // Keep replies on the existing narrow rule. An expanded subscription also gets originals and quotes.
      const expanded = watch.interest.toLowerCase() !== defaultTiboResetWatch.interest.toLowerCase();
      add(expanded ? tiboRule + ' is:reply' : tiboRule, {
        watch, mode: 'reset', matches: null, excluded: compileXExclusion(watch.interest),
      });
      if (!expanded) continue;
    }
    // One rule per person, whatever the description says: the description is judged by PI after delivery.
    if (watch.handle) { add(personRule(watch.handle), { watch, mode: 'person', matches: null, excluded: compileXExclusion(watch.interest) }); continue; }
    const interests = compileWatchInterests(watch.interest);
    if (!interests.length) throw new Error('invalid_interest');
    for (const interest of interests) {
      add(interest.query + ' -is:retweet', { watch, mode: 'topic', matches: interest.matches, excluded: interest.excluded });
    }
  }
  return desired;
}

export interface WatchPost { id: string; authorId: string; text: string; createdAt: string }
export interface WatchNotice {
  id: string; title: string; author?: string; createdAt: string; push: boolean; reset: boolean;
  watchIds?: string[];
  priority?: SourcePriority;
  resetFact?: string;
  watchRevision?: string;
  /** A provider-filtered candidate that needs PI relevance review before any user delivery. */
  semanticReviewCandidate?: boolean;
}

// An opaque revision lets a delayed worker refuse stale authority without saving the interest or post.
function legacyRevision(watches: XWatch[]): string {
  return createHash('sha256').update(JSON.stringify(watches.map(({ id, handle, interest }) =>
    [id, handle, interest]).sort())).digest('hex');
}

// Position follows watchIds. Ten base64url characters per fingerprint keep 50 maximum-length
// IDs and their edit markers within the 4 KiB event detail bound. IDs are checked independently.
function editMarker(watch: XWatch) {
  return Buffer.from(legacyRevision([watch]), 'hex').toString('base64url').slice(0, 10);
}
export function watchRevision(watches: XWatch[]): string {
  return watches.length === 1 ? legacyRevision(watches) : 'v2:' + watches.map(editMarker).join('');
}

export function currentMatches(watches: XWatch[], ids: unknown, revision: unknown): XWatch[] | null {
  const matches = watches.filter(watch => Array.isArray(ids) && ids.includes(watch.id));
  if (typeof revision === 'string' && revision.startsWith('v2:') && Array.isArray(ids)) {
    const current = matches.filter(watch => {
      const start = 3 + ids.indexOf(watch.id) * 10;
      return editMarker(watch) === revision.slice(start, start + 10);
    });
    return current.length ? current.filter(watch => watch.enabled) : null;
  }
  if (revision && revision !== legacyRevision(matches)) return null;
  return matches.filter(watch => watch.enabled);
}

export function matchWatchPost(post: WatchPost, rules: WatchRule[]): WatchNotice | null {
  const watches = new Map<string, XWatch>();
  const reviewCandidates = new Map<string, XWatch>();
  const resets = new Map<string, XWatch>();
  let resetText: string | null = null;
  for (const { criteria } of rules) {
    for (const { watch, mode, matches, excluded } of criteria) {
      if (watch.handle === defaultTiboResetWatch.handle && post.authorId !== tiboId) continue;
      if (excluded?.(post.text)) continue;
      if (isResetWatch(watch)) {
        resetText ??= formatTiboResetPost(post);
        if (resetText) { resets.set(watch.id, watch); continue; }
      }
      if (mode === 'reset') {
        if (/\b(?:reset(?:s|ting)?|limits?|quotas?)\b/iu.test(post.text)) reviewCandidates.set(watch.id, watch);
        continue;
      }
      if (mode === 'person') {
        reviewCandidates.set(watch.id, watch);
        continue;
      }
      if (matches?.(post.text)) watches.set(watch.id, watch);
      else reviewCandidates.set(watch.id, watch);
    }
  }
  // One PI decision covers all eligible subscriptions. Only the verified reset owns a direct alert.
  const semanticReviewCandidate = !resetText && reviewCandidates.size > 0;
  const matched = [...(resetText ? resets : new Map([...watches, ...reviewCandidates])).values()];
  if (!matched.length) return null;
  const author = matched.find(watch => watch.handle)?.handle ?? (post.authorId === tiboId ? defaultTiboResetWatch.handle : null);
  const priority = strongestPriority(matched.map(watchPriority));
  const title = resetText?.split('\n')[0] ?? (semanticReviewCandidate
    ? (author ? 'Post candidate for @' + author : 'X post candidate')
    : author ? 'Post from @' + author : 'X update');
  return { id: post.id, title, ...(author ? { author } : {}), createdAt: post.createdAt,
    push: matched.some(watch => watch.delivery === 'push'), reset: !!resetText && priority === 'critical', priority,
    ...(resetText ? { resetFact: title } : {}), watchRevision: watchRevision(matched), watchIds: matched.map(watch => watch.id),
    ...(semanticReviewCandidate ? { semanticReviewCandidate: true } : {}) };
}

// Build the owner's selected alert from metadata. Older retry payloads can contain quoted provider text.
export function watchAlertText(notice: Pick<WatchNotice, 'id' | 'title' | 'createdAt' | 'author'>): string {
  const author = notice.author ?? notice.title.match(/^Post from @([a-z0-9_]{1,15})$/iu)?.[1];
  const link = 'https://x.com/' + (author ?? 'i/web') + '/status/' + notice.id;
  return [notice.title, dateFormat.format(new Date(notice.createdAt)) + ' Copenhagen time', link].join('\n');
}
