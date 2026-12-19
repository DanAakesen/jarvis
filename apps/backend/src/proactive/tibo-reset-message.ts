const pacific = 'America/Los_Angeles';
const danishTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Copenhagen', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const pacificDate = new Intl.DateTimeFormat('en-US', {
  timeZone: pacific, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23',
});

// Parse the whole announcement clause. A word that can introduce a schedule can also modify an
// unrelated noun, so it only counts with a complete time expression or a completed status.
const event = /^(?:(?:the|a|another|next|our|global|codex|usage|weekly|daily|rate[- ]limit) )*resets?\b\s*[:,—–-]?\s*/iu;
const auxiliary = /^(?:is|are|has been|have been|was|will be|will) /iu;
const scheduled = /^(?:scheduled|planned|set|coming|arriving|landing|lands?|rolling out|rolls? out|happening|starting|starts?|arrives?)\b(?: for)?\s*[:,—–-]?\s*/iu;
const completed = /^(?:done|completed?|live|confirmed|finished|rolled out|here)(?: now)?$/iu;
const allowance = String.raw`(?:(?:all|the|your|our|everyone['’]s|codex|usage|weekly|daily|rate) )*(?:limits?|quotas?|codex usage)`;
const restored = new RegExp(String.raw`^${allowance} (?:have |are |were |will |been |being |be )*(?:reset|restored|refreshed|back to 100%|back at 100%)(?= |$)`, 'iu');
const resetting = new RegExp(String.raw`^(?:(?:today|tomorrow|tonight)[, :—-]+)?we(?:['’]ve|['’]ll| are| will| have| just)? reset(?:ting)? (?:${allowance}|again)(?= |$)`, 'iu');
const day = /^(?:today|tomorrow|tonight|now|by end of day|on (?:mon|tues|wednes|thurs|fri|satur|sun)day)$/iu;
const clock = /^(?:(today|tomorrow)\s*[,—–-]?\s*)?(?:(at|around|about|by|before)\s+)?(\d{1,2})(?::([0-5]\d))?\s*([ap]\.?m\.?)?\s*(PST|PDT|PT|Pacific(?: time)?)(?:\s+(today|tomorrow))?$/iu;
const uncertain = /\b(?:no|not|never|cancelled|canceled|delayed|postponed|retracted|might|maybe|if|could|would|hope|rumou?rs?)\b|n['’]t\b|\?/iu;
const resetReference = /\b(?:reset(?:s|ting)?|limits?|quotas?|codex usage)\b/iu;

function contradicts(sentence: string): boolean {
  if (resetReference.test(sentence)) {
    return /\b(?:no|not|never|cancelled|canceled|delayed|postponed|retracted|correction|retraction)\b|n['’]t\b/iu.test(sentence);
  }
  // A retraction can refer back to the event without repeating its name.
  return /^(?:(?:correction|update|actually)[,: ]+)?(?:(?:it|that|this)(?:['’]s| is| was| has been) )?(?:cancelled|canceled|delayed|postponed|retracted|not (?:happening|today|tomorrow|tonight)|never mind)\b/iu.test(sentence);
}

// Return only the attached clock, if any. Unrelated dates in a following clause cannot supply it.
function announcement(sentence: string): RegExpExecArray | true | undefined {
  if (uncertain.test(sentence)) return;
  const clause = sentence.replace(/^(?:@\w+\s+)+/u, '').split(/\s+and\s+/iu, 1)[0]!.replace(/[.!;,]+$/u, '');
  const action = restored.exec(clause) ?? resetting.exec(clause);
  let when: string;
  if (action) {
    when = clause.slice(action[0].length).trim();
    if (!when || /^for (?:everyone|all(?: users)?)$/iu.test(when)) return true;
  } else {
    const subject = event.exec(clause);
    if (!subject) return;
    const predicate = clause.slice(subject[0].length).replace(auxiliary, '');
    if (completed.test(predicate)) return true;
    when = predicate.replace(scheduled, '');
  }
  return day.test(when) || clock.exec(when) || undefined;
}

// Resolve a Pacific wall clock on the author's day. PT must map to exactly one instant across DST.
// An explicit PST/PDT disambiguates the repeated hour. Never invent a time for a gap or an unrelated clause.
function announcedTime(match: RegExpExecArray, posted: Date): string | undefined {
  const [, before, relation, hour, minutes, meridiem, zone, after] = match;
  const day = before ?? after;
  if (!day || (before && after)) return;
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
  const sentences = text.split(/(?<=[.!?;])\s+/u);
  if (sentences.some(contradicts)) return null;
  const updates = sentences.map(announcement).filter(value => value !== undefined);
  if (!updates.length) return null;
  const clocks = updates.filter(value => value !== true);
  if (clocks.length > 1) return null;
  const localTime = clocks[0] && announcedTime(clocks[0], posted);
  const headline = localTime ? `Codex reset · ${localTime} Copenhagen time` : 'Codex reset update';
  const source = `Tibo on X · ${danishTime.format(posted)} Copenhagen time\nhttps://x.com/thsottiaux/status/${post.id}`;
  return [headline, source].join('\n');
}
