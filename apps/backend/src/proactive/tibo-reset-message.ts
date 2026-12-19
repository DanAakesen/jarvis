const pacific = 'America/Los_Angeles';
const danishTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Copenhagen', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const pacificDate = new Intl.DateTimeFormat('en-US', {
  timeZone: pacific, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23',
});

// The announcement must be about the account allowance, or a standalone reset event.
// Questions, speculation and unrelated objects stay with PI. Only affirmative announcements can take the direct path.
const uncertain = /\b(?:no|not|never|cancelled|canceled|delayed|postponed|might|maybe|if|could|would|hope|rumou?rs?)\b|n['’]t\b|\?/iu;
// Distinguish an announced event (subject + timing/status) from an object of a request or tutorial.
// The same event verbs qualify an attached clock below. Only an allowance can be the object of a reset.
const timing = String.raw`(?:scheduled|planned|set|coming|arriving|landing|lands?|rolling out|rolls? out|happening|starting|starts?|arrives?)`;
const eventSubject = String.raw`(?:(?:the|a|another|next|our|global|codex|usage|weekly|daily|rate[- ]limit) )*resets?\b`;
const status = String.raw`(?:(?:is|will|are|has|was|have) )?(?:(?:be|been) )?(?:today|tomorrow|tonight|at|by|on|done|completed?|live|confirmed|${timing})\b`;
const announcement = new RegExp('^' + eventSubject + '(?:[.!,:—–-]|$| ' + status + ')', 'iu');
const timeLead = new RegExp(String.raw`\b(?:reset(?:s|ting)?|limits?|quotas?)\s*[:,—–-]?\s*(?:(?:is|are|will|will be|to|to be)\s+)?(?:${timing}\s+)?(?:for\s*)?[:,—–-]?\s*$`, 'iu');
const restored = /^(?:(?:all|the|your|our|everyone['’]s|codex|usage|weekly|daily|rate) )*(?:limits?|quotas?|codex usage)\s+(?:(?:have|are|were|will|been|being|be)\s+)*(?:reset(?=$|[.!,:—–-]|\s+(?:today|tomorrow|tonight|for|by|at|and|now)\b)|restored|refreshed|back to 100%|back at 100%)(?!\w)/iu;
const resetting = /^(?:(?:today|tomorrow|tonight)[, :—-]+)?(?:we(?:['’]ve|['’]ll| are| will| have| just)?\s+)?reset(?:ting)?\s+(?:(?:all|your|our|everyone['’]s|the|codex|usage|weekly|daily|rate) )*(?:limits?|quotas?|codex usage|again)\b/iu;

function confirmed(sentence: string): boolean {
  if (uncertain.test(sentence)) return false;
  const statement = sentence.replace(/^(?:@\w+\s+)+/u, '');
  return announcement.test(statement) || resetting.test(statement) || restored.test(statement);
}

// Resolve a Pacific wall clock on the author's day. PT must map to exactly one instant across DST.
// An explicit PST/PDT disambiguates the repeated hour. Never invent a time for a gap or an unrelated clause.
function announcedTime(text: string, posted: Date): string | undefined {
  if (uncertain.test(text)) return;
  const match = /\b(?:(today|tomorrow)\s*[,—–-]?\s*)?(?:(at|around|about|by|before)\s+)?(\d{1,2})(?::([0-5]\d))?\s*([ap]\.?m\.?)?\s*(PST|PDT|PT|Pacific(?: time)?)\b(?:\s+(today|tomorrow))?/iu.exec(text);
  if (!match) return;
  const [, before, relation, hour, minutes, meridiem, zone, after] = match;
  const day = before ?? after;
  if (!day || (before && after)) return;
  const lead = text.slice(0, match.index);
  if (!timeLead.test(lead)) return;
  if (meridiem ? Number(hour) < 1 || Number(hour) > 12 : !minutes || Number(hour) > 23) return;
  const parts = Object.fromEntries(pacificDate.formatToParts(posted).map(p => [p.type, p.value]));
  const hour24 = meridiem ? Number(hour) % 12 + (/^p/iu.test(meridiem) ? 12 : 0) : Number(hour);
  const wallClock = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day! + Number(day.toLowerCase() === 'tomorrow'), hour24, Number(minutes ?? 0));
  const offsets = /^PST$/iu.test(zone!) ? [8] : /^PDT$/iu.test(zone!) ? [7] : [7, 8];
  const valid = offsets.map(offset => new Date(wallClock + offset * 3_600_000)).filter(date =>
    Number(pacificDate.formatToParts(date).find(p => p.type === 'hour')?.value) === hour24);
  if (valid.length !== 1) return;
  const qualifier = /^(around|about)$/iu.test(relation ?? '') ? 'around ' : /^(by|before)$/iu.test(relation ?? '') ? 'by ' : '';
  return qualifier + danishTime.format(valid[0]!);
}

export function formatTiboResetPost(post: { id: string; text: string; createdAt: string }): string | null {
  const text = post.text.trim().replace(/\s+/gu, ' ');
  const posted = new Date(post.createdAt);
  if (!Number.isFinite(posted.getTime()) || !/^\d+$/.test(post.id)) return null;
  const updates = text.split(/(?<=[.!?;])\s+/u).filter(confirmed);
  if (!updates.length) return null;
  const localTime = updates.map(sentence => announcedTime(sentence, posted)).find(Boolean);
  const headline = localTime ? `Codex reset · ${localTime} Copenhagen time` : 'Codex reset update';
  const source = `Tibo on X · ${danishTime.format(posted)} Copenhagen time\nhttps://x.com/thsottiaux/status/${post.id}`;
  return [headline, source].join('\n');
}
