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
  // Only promote an affirmative time attached to the reset itself.
  if (/\b(?:no|not|never|cancelled|canceled|delayed|postponed|might|maybe|if)\b|n['’]t\b|\?/i.test(text)) return;
  const match = /\b(today|tomorrow)\s*(?:(?:at|around|about|by)\s+)?(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\.?\s*(PST|PDT|PT)\b/i.exec(text);
  if (!match) return;
  if (!/\b(?:reset(?:s|ting)?|limits?|quotas?)\s*(?:(?:is|are|will be)\s+)?(?:(?:scheduled|planned|set)\s+)?(?:for\s*)?[:,—–-]?\s*$/i.test(text.slice(0, match.index))) return;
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

function mentionsReset(sentence: string): boolean {
  const namesReset = /\b(?:global|codex|usage) resets?\b|\breset (?:is |was |has been )?(?:done|complete[d]?|live)\b/i.test(sentence);
  const limits = /\b(?:quota|quotas|codex usage|(?:usage|rate|codex|weekly|daily|everyone['’]s|your|our|the|all) limits?)\b/i.test(sentence);
  const followUp = /\b(?:today|tomorrow|tonight)\b[, :—-]*(?:we(?:['’]ll| will)?\s+)?reset again\b/i.test(sentence);
  const isReset = /\breset(?:s|ting)?\b/i.test(sentence);
  const isRestored = /\blimits? (?:are |have been )?(?:restored|refreshed|back (?:to|at) 100%)/i.test(sentence);
  return (isReset && (namesReset || limits || followUp)) || (limits && isRestored);
}

export function formatTiboResetPost(post: { id: string; text: string; createdAt: string }): string | null {
  const text = post.text.trim().replace(/\s+/gu, ' ');
  const posted = new Date(post.createdAt);
  if (!Number.isFinite(posted.getTime()) || !/^\d+$/.test(post.id)) return null;
  const updates = text.split(/(?<=[.!?;])\s+/u).filter(mentionsReset);
  if (!updates.length) return null;
  const localTime = updates.map(sentence => announcedTime(sentence, posted)).find(Boolean);
  const headline = localTime ? `Codex reset · ${localTime} Copenhagen time` : 'Codex reset update';
  const excerpt = text.length > 750 ? text.slice(0, 748).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…' : text;
  const source = `Tibo on X · ${danishTime.format(posted)} Copenhagen time\nhttps://x.com/thsottiaux/status/${post.id}`;
  return (hasCredentialMarker(text) ? [headline, source] : [headline, excerpt, source]).join('\n');
}
