import { createHash } from 'node:crypto';
import { defaultTiboResetWatch, type XWatch, type XWatchlist } from '@jarvis/contracts';
import { hasCredentialMarker } from '../core/memory-policy.js';
import { formatTiboResetPost } from './tibo-reset-message.js';
import { compileWatchInterests } from './x-watch-interest.js';

const tiboRule = 'from:thsottiaux (reset OR resets OR resetting OR limit OR limits OR quota OR quotas) -is:retweet';
const tiboId = '1953337039510003712';
const tiboTag = 'jarvis-tibo-codex-resets';
const dateFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', dateStyle: 'medium', timeStyle: 'short' });
type WatchMatch = { watch: XWatch; matches: ((text: string) => boolean) | null };
export interface WatchRule { value: string; tag: string; criteria: WatchMatch[] }
export const managedTag = (value: string) => value === tiboRule ? tiboTag : 'jarvis-x-watch-' + createHash('sha256').update(value).digest('hex').slice(0, 32);

export function desiredWatchRules(settings: XWatchlist): Map<string, WatchRule> {
  const desired = new Map<string, WatchRule>();
  for (const watch of settings.watches) {
    if (!watch.enabled) continue;
    const tibo = watch.handle === defaultTiboResetWatch.handle && watch.interest.toLowerCase() === defaultTiboResetWatch.interest.toLowerCase();
    const interests = tibo ? [null] : compileWatchInterests(watch.interest);
    if (!interests.length) throw new Error('invalid_interest');
    for (const interest of interests) {
      const value = interest ? [watch.handle && 'from:' + watch.handle, interest.query, '-is:retweet'].filter(Boolean).join(' ') : tiboRule;
      let rule = desired.get(value);
      if (!rule) { rule = { value, tag: managedTag(value), criteria: [] }; desired.set(value, rule); }
      rule.criteria.push({ watch, matches: interest?.matches ?? null });
    }
  }
  return desired;
}

export interface WatchPost { id: string; authorId: string; text: string; createdAt: string }
export interface WatchNotice {
  id: string; title: string; text: string; createdAt: string; push: boolean; reset: boolean;
  watchIds?: string[];
  sourceText?: string;
}

export function matchWatchPost(post: WatchPost, rules: WatchRule[]): WatchNotice | null {
  const watches = new Map<string, XWatch>();
  let resetText: string | null = null;
  for (const { criteria } of rules) {
    for (const { watch, matches } of criteria) {
      if (watch.handle === defaultTiboResetWatch.handle && post.authorId !== tiboId) continue;
      if (matches) {
        if (!matches(post.text)) continue;
      } else {
        resetText = formatTiboResetPost(post);
        if (!resetText) continue;
      }
      watches.set(watch.id, watch);
    }
  }
  if (!watches.size) return null;
  const matched = [...watches.values()];
  const author = matched.find(watch => watch.handle)?.handle ?? (post.authorId === tiboId ? defaultTiboResetWatch.handle : null);
  const title = resetText?.split('\n')[0] ?? (author ? 'Post from @' + author : 'X update');
  const link = 'https://x.com/' + (author || 'i/web') + '/status/' + post.id;
  const excerpt = Array.from(post.text.trim().replace(/\s+/gu, ' ')).slice(0, 750).join('');
  const text = resetText ?? [title, hasCredentialMarker(post.text) ? '' : excerpt, dateFormat.format(new Date(post.createdAt)) + ' Copenhagen time', link].filter(Boolean).join('\n');
  return { id: post.id, title, text, createdAt: post.createdAt, push: matched.some(watch => watch.delivery === 'push'),
    reset: !!resetText, watchIds: matched.map(watch => watch.id),
    ...(!hasCredentialMarker(post.text) ? { sourceText: post.text } : {}) };
}
