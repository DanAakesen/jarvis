import { hasCredentialMarker } from '../core/memory-policy.js';

const pacific = 'America/Los_Angeles';
const danishTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Copenhagen', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const pacificDate = new Intl.DateTimeFormat('en-US', {
  timeZone: pacific, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23',
});

// Anchor "tomorrow" to the author's date in California, even if Denmark has already crossed midnight.
function announcedTime(text: string, posted: Date): string | undefined {
  const match = /\b(today|tomorrow)\s*(?:(?:at|around|about|by)\s+)?(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\.?\s*(PST|PDT|PT)\b/i.exec(text);
  if (!match) return;
  const [, day, hour, minutes, meridiem, zone] = match;
  if (Number(hour) < 1 || Number(hour) > 12) return;
  const parts = Object.fromEntries(pacificDate.formatToParts(posted).map(p => [p.type, p.value]));
  const hour24 = Number(hour) % 12 + (meridiem!.toLowerCase() === 'p' ? 12 : 0);
  const wallClock = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day! + Number(day!.toLowerCase() === 'tomorrow'), hour24, Number(minutes ?? 0));
  const offsets = zone!.toUpperCase() === 'PT' ? [7, 8] : [zone!.toUpperCase() === 'PST' ? 8 : 7];
  const possible = offsets.map(offset => new Date(wallClock + offset * 3_600_000));
  const valid = possible.filter(date => possible.length === 1 ||
    Number(pacificDate.formatToParts(date).find(p => p.type === 'hour')?.value) === hour24);
  if (valid.length !== 1) return;
  const qualifier = /\b(?:around|about)\b/i.test(match[0]) ? 'around ' : /\bby\b/i.test(match[0]) ? 'by ' : '';
  return qualifier + danishTime.format(valid[0]!);
}

export function formatTiboResetPost(post: { id: string; text: string; createdAt: string }): string | null {
  const text = post.text.trim().replace(/\s+/gu, ' ');
  const posted = new Date(post.createdAt);
  if (!Number.isFinite(posted.getTime()) || !/^\d+$/.test(post.id)) return null;
  const isAboutLimits = /\b(?:global resets?|usage limits?|usage resets?|rate limits?|quotas?|codex limits?|codex reset|reset (?:is |was |has been )?(?:done|complete[d]?|live)|reset(?:ting)? (?:all |your |the )?(?:codex|limits))\b/i;
  const followUp = /\b(?:today|tomorrow|tonight)\b[, :—-]*(?:we(?:'ll| will)?\s+)?reset again\b/i.test(text);
  const isReset = /\breset(?:s|ting)?\b/i.test(text) && (isAboutLimits.test(text) || followUp);
  const isRestored = /\b(?:usage|rate|codex) limits? (?:are |have been )?(?:restored|refreshed|back (?:to|at) 100%)/i.test(text);
  if (!isReset && !isRestored) return null;
  const localTime = announcedTime(text, posted);
  const headline = localTime ? `Codex reset · ${localTime} Copenhagen time` : 'Codex reset update';
  const excerpt = text.length > 750 ? text.slice(0, 748).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…' : text;
  const source = `Tibo on X · ${danishTime.format(posted)} Copenhagen time\nhttps://x.com/thsottiaux/status/${post.id}`;
  return (hasCredentialMarker(text) ? [headline, source] : [headline, excerpt, source]).join('\n');
}
