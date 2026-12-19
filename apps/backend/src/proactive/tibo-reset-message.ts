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
const resetting = new RegExp(String.raw`^(?:(?:today|tomorrow|tonight)[, :—-]+)?we(?:['’]ve|['’]ll|['’]re| are| will| have)?(?: just)? reset(?:ting)? (?:${allowance}|again)(?= |$)`, 'iu');
const day = /^(?:today|tomorrow|tonight|now|by end of day|on (?:mon|tues|wednes|thurs|fri|satur|sun)day)$/iu;
const clock = /^(?:(today|tomorrow)\s*[,—–-]?\s*)?(?:(at|around|about|by|before)\s+)?(\d{1,2})(?::([0-5]\d))?\s*([ap]\.?m\.?)?\s*(PST|PDT|PT|Pacific(?: time)?)(?:\s+(today|tomorrow))?$/iu;
const uncertain = /\b(?:no|not|never|cancelled|canceled|delayed|postponed|retracted|might|maybe|if|could|would|hope|rumou?rs?)\b|n['’]t\b|\?/iu;
const resetReference = /\b(?:reset(?:s|ting)?|limits?|quotas?|codex usage)\b/iu;

// After an announcement the subject is implicit until a separate topic is clear. A fragment,
// edit, second schedule or reference back to the announcement needs PI to resolve its meaning.
function independentFollowUp(sentence: string): boolean {
  if (/\b(?:it|this|that|date|time|deadline|schedule|plan|announcement|correction|retraction|instead|actually)\b/iu.test(sentence)) return false;
  if (sentence.endsWith('?')) {
    // A question addressed to readers can discuss another object, including resetting their own settings.
    return /^(?:(?:what|how|where|why) )?(?:did|do|does|are|have|has|can|will) (?:you|anyone|anybody|everyone|people|folks) [\p{L} '’-]+\?$/iu.test(sentence) &&
      !/\b(?:the reset|limits?|quotas?|today|tomorrow|tonight)\b/iu.test(sentence);
  }
  if (resetReference.test(sentence) || uncertain.test(sentence)) return false;
  // Another subject's schedule, a pointer to more information or a greeting can stand on its own.
  const clause = sentence.replace(/[.!]+$/u, '');
  const other = /^(?:our|your|the) [\p{L}-]+ (?:is|are|starts?|begins?) (.+)$/iu.exec(clause)?.[1];
  if (other) return day.test(other) || clock.test(other) ||
    /^(?:(?:tomorrow|today|tonight) )?at \d{1,2}(?::[0-5]\d)?[ap]m$/iu.test(other);
  return /^(?:more |further )?(?:details|information|context)(?: to follow| coming soon)?$/iu.test(clause) ||
    /^(?:happy|merry|welcome|congratulations|enjoy) [\p{L}\d.-]+(?: [\p{L}\d.-]+)?$/iu.test(clause);
}

// Return only the attached clock, if any. Unrelated dates in a following clause cannot supply it.
function announcement(sentence: string): RegExpExecArray | true | undefined {
  if (uncertain.test(sentence)) return;
  const clause = sentence.replace(/^(?:@\w+\s+)+/u, '').replace(/[.!;,]+$/u, '');
  const action = restored.exec(clause) ?? resetting.exec(clause);
  let when: string;
  if (action) {
    when = clause.slice(action[0].length).trim().replace(/^for (?:everyone|all(?: users)?)(?: |$)/iu, '');
    if (!when) return true;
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
  const sentences = text.split(/(?<=[.!?])\s+/u);
  let update: RegExpExecArray | true | undefined;
  for (const sentence of sentences) {
    // A coordinated verb still belongs to the opening subject or instruction. Only a
    // sentence's leading clause can announce a reset. Check every continuation in full.
    const [lead, ...rest] = sentence.split(/\s+and\s+|;\s+/iu);
    if (update) {
      if (!independentFollowUp(lead!)) return null;
    } else {
      update = announcement(lead!);
      if (!update && resetReference.test(sentence)) return null;
    }
    if (update && !rest.every(independentFollowUp)) return null;
  }
  if (!update) return null;
  const localTime = update === true ? undefined : announcedTime(update, posted);
  const headline = localTime ? `Codex reset · ${localTime} Copenhagen time` : 'Codex reset update';
  const source = `Tibo on X · ${danishTime.format(posted)} Copenhagen time\nhttps://x.com/thsottiaux/status/${post.id}`;
  return [headline, source].join('\n');
}
