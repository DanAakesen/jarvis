import { replayableNote, replayableText, securityMessage } from '../../core/memory-policy.js';
import { contentOf } from '../../proactive/events/content.js';
import { eventSourceSwitches, type QueuedEvent } from '../../proactive/events/types.js';
import { senderName } from '../../proactive/sources/mail.js';
import { dayKey } from '../../proactive/time.js';
import { sourceIds, type SourceId } from '../../proactive/types.js';
import type { BrainWakeInput } from '../gateway.js';
import type { PiProactiveVote } from '../store.js';

/** Every model round pays for these lines, so they have their own budget. A single line never exceeds it. */
export const MAX_FEEDBACK_BYTES = 2_400;
const MAX_NOTED = 2;
const MAX_RECENT = 2;
/** Words Jarvis writes around mail itself and the commonest English and Danish filler: they say nothing about the subject. */
const FILLER = new Set(['inbox', 'new', 'from', 'subject', 'snippet', 'the', 'and', 'for', 'you', 'your', 'with', 'that', 'this',
  'are', 'was', 'has', 'have', 'com', 'www', 'https', 'der', 'det', 'den', 'din', 'dit', 'til', 'med', 'har', 'som']);
/** Mail summaries read "Inbox new: <subject> — <sender>", calendar ones "Calendar moved: <title> · <start>". */
const summarised = /^(?:Inbox \w+: (.*?)(?: — [^—]*)?|(?:Calendar \w+|Work calendar declined): (.*?)(?: · [^·]*)?)$/u;
/** A scheduled look's listed rows, as the server writes them: mail "from" and "subject", calendar and task "ref" and "text". */
const listedRow = /"from":("(?:[^"\\]|\\.)*"),"subject":("(?:[^"\\]|\\.)*")|"ref":"(?:[^"\\]|\\.)*","text":("(?:[^"\\]|\\.)*")/gu;
/** The producers' stand-in for a subject or title they removed, or never had. */
const removedSubject = /\((?:subject|title) unavailable\)/u;

/** One cited record's subject. Equal keys are the same subject, never the same event. */
interface Subject {
  readonly summary: string;
  readonly content: string | null;
  readonly phrase: string;
  readonly key: string;
  readonly words: Set<string>;
  /** Every word and number of the record, so that the same device or place ranks above another. */
  readonly tokens: Set<string>;
  /** The producer removed its subject, title or sender, so what is left may carry the secret that caused it. */
  readonly partial: boolean;
}

/** One vote, or several identical ones, newest first. */
interface Rated {
  readonly vote: PiProactiveVote;
  readonly subjects: readonly Subject[];
  readonly words: Set<string>;
  /** Sender addresses and names. */
  readonly senders: Set<string>;
  /** Set when its message carries a secret or lost part of a record: none of the message's text is repeated. */
  readonly secured: ReturnType<typeof securityMessage> | 'partial';
  /** Dan's note as this wake may repeat it. */
  readonly note: string | undefined;
  /** All its text, in which a code word masks every number. */
  readonly context: string;
}

interface Query {
  readonly words: Set<string>;
  readonly key: string;
  readonly topicWords: Set<string>;
  readonly tokens: Set<string>;
  readonly sender?: string | undefined;
  /** A scheduled look's source text, in which a vote's whole subject may appear. */
  readonly text?: string;
}

interface Match {
  readonly rated: Rated;
  readonly exact: boolean;
  readonly topicSimilarity: number;
  readonly sender: boolean;
  readonly detail: number;
  readonly similarity: number;
  readonly subject: Subject | undefined;
}

function normalised(parts: readonly (string | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ').normalize('NFKC').toLowerCase();
}

function words(parts: readonly (string | null | undefined)[]): Set<string> {
  return new Set((normalised(parts).match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => !FILLER.has(word) && !/^\p{N}+$/u.test(word)));
}

function tokens(parts: readonly (string | null | undefined)[]): Set<string> {
  return new Set(normalised(parts).match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** The subject's words in order, without filler and numbers, so "sign-in" is not "sign up" and invoice numbers match. */
function subjectKey(phrase: string): string {
  return [...tokens([phrase])].filter(word => !FILLER.has(word) && !/\p{N}/u.test(word)).join(' ');
}

/** The address and name in the mail's stored `From:` part, lower-cased. Summaries leave the address out. */
function sendersOf(content: string | null): string[] {
  const from = content?.split(' | ').find(part => part.startsWith('From: '))?.slice('From: '.length);
  if (!from) return [];
  const address = from.match(/[^\s<>"',;()]+@[^\s<>"',;()]+\.\p{L}{2,}/u)?.[0];
  return [address, senderName(from)].flatMap(sender => sender ? [sender.toLowerCase()] : []);
}

function subjectOf(summary: string, content: string | null): Subject {
  const stated = content?.split(' | ').find(part => /^(?:Subject|Title): /u.test(part))?.replace(/^\w+: /u, '');
  // A mail record states From and Subject before the snippet, so a missing one was removed.
  const mail = content !== null && summary.startsWith('Inbox ');
  const subjectAt = content?.indexOf('Subject: ') ?? -1;
  const snippetAt = content?.indexOf('Snippet: ') ?? -1;
  const untitled = removedSubject.test(summary) || (content !== null && removedSubject.test(content)) ||
    (mail && (subjectAt < 0 || (snippetAt >= 0 && snippetAt < subjectAt)));
  const partial = untitled || (mail && !content.startsWith('From: '));
  const parsed = summarised.exec(summary);
  const phrase = untitled ? '' : (stated ?? parsed?.[1] ?? parsed?.[2] ?? summary).normalize('NFKC').toLowerCase().trim();
  // Without a subject, ratings are counted and grouped by sender.
  const sender = untitled ? sendersOf(content)[0] : undefined;
  return {
    summary, content, phrase, key: sender ? `withheld from ${sender}` : subjectKey(phrase), words: words([phrase]),
    tokens: tokens([summary, content]), partial,
  };
}

/** The subjects a scheduled look lists, so that ratings match them as they match events. */
function listedQueries(context: string): Query[] {
  return [...context.matchAll(listedRow)].map(([, from, subject, text]) => {
    // A calendar or task row adds "| location | attendees" after its title.
    const title = subject ? JSON.parse(subject) as string : (JSON.parse(text!) as string).split(' | ')[0]!;
    const sender = from ? (JSON.parse(from) as string).toLowerCase() : undefined;
    return {
      words: words([title, sender]), key: subjectKey(title.normalize('NFKC').toLowerCase()), topicWords: words([title]),
      tokens: tokens([title, sender]), sender,
    };
  });
}

/** Identical evidence merges, and a note stays with its own. Secured votes render alike, so they merge by subject and sender. */
function group(votes: readonly PiProactiveVote[]): Rated[] {
  const groups = new Map<string, Rated>();
  for (const vote of votes) {
    const subjects = vote.about.map(({ summary, content }) => subjectOf(summary, content));
    const senders = new Set(subjects.flatMap(about => sendersOf(about.content)));
    const texts = [vote.title, vote.text, ...subjects.flatMap(about => [about.summary, about.content])];
    const secured = securityMessage(texts) ?? (subjects.some(subject => subject.partial) ? 'partial' : undefined);
    const key = !subjects.length || (secured && subjects.some(subject => !subject.key)) ? vote.messageId
      : secured ? JSON.stringify([vote.rating, secured, subjects.map(subject => subject.key), [...senders]])
        : JSON.stringify([vote.rating, vote.note, vote.about]);
    if (groups.has(key)) continue;
    const context = [...texts, vote.note].filter(Boolean).join('\n');
    groups.set(key, {
      vote, subjects, senders, secured, context,
      note: vote.note && !secured ? replayableNote(vote.note, context) : undefined,
      words: words([context]),
    });
  }
  return [...groups.values()];
}

/** How many ratings of each kind every subject has, so a repeated correction shows even when one line stands for it. */
function subjectTally(votes: readonly PiProactiveVote[]) {
  const tally = new Map<string, { wrong: number; useful: number }>();
  for (const vote of votes) {
    for (const key of new Set(vote.about.map(({ summary, content }) => subjectOf(summary, content).key))) {
      if (!key) continue;
      const count = tally.get(key) ?? { wrong: 0, useful: 0 };
      count[vote.rating] += 1;
      tally.set(key, count);
    }
  }
  return tally;
}

function overlap(left: Set<string>, right: Set<string>): number {
  const shared = [...left].filter(item => right.has(item)).length;
  return shared ? shared / (left.size + right.size - shared) : 0;
}

function compare(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return right[index]! - left[index]!;
  }
  return 0;
}

function matcher(rated: readonly Rated[]) {
  const counts = new Map<string, number>();
  for (const entry of rated) for (const word of entry.words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const weight = (word: string) => Math.log((rated.length + 1) / (counts.get(word) ?? 1));
  const sum = (list: Iterable<string>) => [...list].reduce((total, word) => total + weight(word), 0);
  return (entry: Rated, query: Query): Match | undefined => {
    let best: { subject: Subject; score: number[] } | undefined;
    for (const own of entry.subjects) {
      const equal = own.key !== '' && (own.key === query.key ||
        (query.text !== undefined && own.words.size > 1 && query.text.includes(own.phrase)));
      const union = sum(new Set([...own.words, ...query.topicWords]));
      const similarity = union ? sum([...own.words].filter(word => query.topicWords.has(word))) / union : 0;
      const score = [Number(equal), similarity, overlap(own.tokens, query.tokens)];
      if (!best || compare(score, best.score) < 0) best = { subject: own, score };
    }
    const [equal = 0, topicSimilarity = 0, detail = 0] = best?.score ?? [];
    const sender = query.sender !== undefined && entry.senders.has(query.sender);
    const similarity = sum([...query.words].filter(word => entry.words.has(word))) / Math.sqrt(entry.words.size || 1);
    if (!equal && !sender && similarity <= 0) return undefined;
    return { rated: entry, exact: equal === 1, topicSimilarity, sender, detail, similarity, subject: best?.subject };
  };
}

const strength = (match: Match) =>
  [Number(match.exact), match.topicSimilarity, Number(match.sender), match.detail, match.similarity];

/** The votes about the wake's subjects, strongest first whichever event or listed row they match. */
function related(rated: readonly Rated[], queries: readonly Query[], tally: ReturnType<typeof subjectTally>): Match[] {
  const match = matcher(rated);
  const best = new Map<Rated, Match>();
  const closest = new Set<Rated>();
  for (const query of queries) {
    let first: Match | undefined;
    for (const entry of rated) {
      const found = match(entry, query);
      if (!found) continue;
      if (!first || compare(strength(found), strength(first)) < 0) first = found;
      const previous = best.get(entry);
      if (!previous || compare(strength(found), strength(previous)) < 0) best.set(entry, found);
    }
    if (first) closest.add(first.rated);
  }
  const repeats = (found: Match) => tally.get(found.subject?.key ?? '')?.[found.rated.vote.rating] ?? 0;
  const order = (found: Match) => [
    Number(found.exact), Number(closest.has(found.rated)),
    ...(found.exact ? [repeats(found), ...strength(found).slice(1)] : [...strength(found).slice(1), repeats(found)]),
    found.rated.vote.at.getTime(),
  ];
  return [...best.values()].sort((left, right) => compare(order(left), order(right)));
}

/**
 * Votes on the same or an overlapping subject or sender, grouped by subject, exact and repeatedly corrected subjects first. Each
 * leads with its commoner rating and then the other one, the exception; further examples and votes sharing only other words
 * come back apart.
 */
function prioritised(ranked: readonly Match[], tally: ReturnType<typeof subjectTally>) {
  const strong = ranked.filter(match => match.exact || match.sender || match.topicSimilarity > 0);
  const subjects = new Map<string, Match[]>();
  for (const match of strong) {
    const key = match.subject?.key || match.rated.vote.messageId;
    const list = subjects.get(key);
    if (list) list.push(match);
    else subjects.set(key, [match]);
  }
  const corrections = (key: string) => {
    const wrong = tally.get(key)?.wrong ?? 0;
    return wrong > 1 ? wrong : 0;
  };
  const lead = [...subjects]
    .map(([key, matches]) => ({ key, matches, order: [Number(matches.some(match => match.exact)), corrections(key)] }))
    .sort((left, right) => compare(left.order, right.order))
    .flatMap(({ key, matches }) => [...new Set(matches.map(match => match.rated.vote.rating))]
      .sort((left, right) => (tally.get(key)?.[right] ?? 0) - (tally.get(key)?.[left] ?? 0))
      .map(rating => {
        const same = matches.filter(match => match.rated.vote.rating === rating);
        const match = same.find(match => match.rated.note && match.exact === same[0]!.exact) ?? same[0]!;
        return { match, corrected: corrections(key) > 0 };
      }));
  const further = strong.filter(match => !lead.some(item => item.match === match))
    .sort((left, right) => Number(Boolean(right.rated.note)) - Number(Boolean(left.rated.note)));
  return { lead, further, weak: ranked.filter(match => !strong.includes(match)) };
}

/** Quoted, on one line and within `maxBytes` of UTF-8 once quoted. */
function quoted(value: string, maxBytes: number): string {
  let characters = Array.from(value.replace(/\s+/gu, ' ').trim());
  let result = JSON.stringify(characters.join(''));
  while (Buffer.byteLength(result) > maxBytes) {
    characters = characters.slice(0, Math.floor(characters.length * 0.9));
    result = JSON.stringify(`${characters.join('')}…`);
  }
  return result;
}

/** One cited record as the model may read it: its summary and what the source said beside sender and subject. */
function cited(subject: Subject, compact: boolean, context: string): string | undefined {
  const summary = replayableText(subject.summary, context);
  const detail = subject.content?.split(' | ').filter(part => !/^(?:From|Subject): /u.test(part)).join(' | ');
  const safe = detail ? replayableText(detail, context) : undefined;
  if (!summary && !safe) return undefined;
  // A compact line keeps the detail too: it tells an exception from the routine.
  return [summary && quoted(summary, compact ? 100 : 160), safe && quoted(safe, compact ? 80 : 140)].filter(Boolean).join(' · ');
}

/** The sender's domain, to tell services apart; labels with digits, which could carry a code, are left out. */
function senderDomain(senders: ReadonlySet<string>): string | undefined {
  const labels = [...senders].find(sender => sender.includes('@'))?.split('@')[1]?.split('.')
    .filter(label => /^[\p{L}-]+$/u.test(label));
  return labels && labels.length > 1 ? labels.join('.') : undefined;
}

/** How much of a vote its line carries: all of it, a short version, or a short version without the note. */
type Detail = 'full' | 'compact' | 'bare';

function voteLine(entry: Rated, match: Match | undefined, tally: ReturnType<typeof subjectTally>, detail: Detail): string {
  const { vote, subjects, secured, note, context } = entry;
  const compact = detail !== 'full';
  const subject = match?.subject ?? subjects[0];
  const count = tally.get(subject?.key ?? '');
  const scope = subject && !subject.phrase ? 'same sender, subject withheld' : 'same subject';
  let line = `Owner feedback: Dan rated message ${vote.messageId} ${vote.rating} on ${dayKey(vote.at)}` +
    (count && count.wrong + count.useful > 1 ? ` (${scope}: ${count.wrong} wrong, ${count.useful} useful)` : '');
  if (vote.note && detail !== 'bare') {
    line += note ? `; Dan’s note (data): ${quoted(note, compact ? 120 : 240)}`
      : '; Dan’s note is withheld (it may carry a code or credential)';
  }
  if (secured) {
    const domain = senderDomain(entry.senders);
    const from = domain ? ` from ${domain}` : '';
    const kind = secured === 'partial' ? `a record${from} whose subject or sender was withheld`
      : `a ${secured === 'sign-in' ? 'sign-in security' : 'security'} message${from}`;
    const relation = match?.exact ? ' (same subject as in this wake)' : match?.sender ? ' (same sender as in this wake)' : '';
    return `${line}; about: ${kind}, its text withheld${relation}.`;
  }
  // The matched record first, then every other one the message cited, while they fit.
  const records = subject ? [subject, ...subjects.filter(other => other !== subject)] : subjects;
  const shown: string[] = [];
  let bytes = 0;
  for (const text of records.flatMap(record => cited(record, compact, context) ?? [])) {
    bytes += Buffer.byteLength(text) + 2;
    if (shown.length && (compact || bytes > 320)) break;
    shown.push(text);
  }
  if (shown.length) {
    const more = records.length - shown.length;
    line += `; about (data): ${shown.join('; ')}${more ? `; +${more} more cited` : ''}`;
  } else {
    const text = replayableText(vote.text, context);
    if (text) line += `; message excerpt (data): ${quoted(text, compact ? 100 : 160)}`;
  }
  return `${line}.`;
}

/**
 * The votes a wake shows PI, from every vote Dan has cast on a message from sources that are on: those about this wake's
 * subjects first, so unrelated votes cannot hide a repeated correction or its exception, then the newest per source, the
 * noted and the newest. They are data; PI judges what is new.
 */
export function ownerFeedback(
  votes: readonly PiProactiveVote[] | null,
  events: readonly QueuedEvent[],
  enabled: Readonly<Record<SourceId, boolean>>,
  /** A scheduled look's source sections, matched after its events. */
  context?: string,
): { lines: string[]; trace: Required<Pick<BrainWakeInput, 'feedbackContext' | 'feedbackSources' | 'feedbackRead' | 'feedbackShown'>> } {
  if (votes === null) {
    return {
      lines: ['Owner feedback: unavailable, Dan’s earlier ratings could not be read.'],
      trace: { feedbackContext: 'unavailable', feedbackSources: '', feedbackRead: 0, feedbackShown: 0 },
    };
  }
  // Filtered before ranking and grouping: a message with any source that is off, or one whose sources cannot all be
  // established while any source is off, is not repeated.
  const allOn = sourceIds.every(source => enabled[source]);
  const allowed = votes.filter(vote => (allOn || !vote.originUnknown) &&
    vote.sources.every(source => !(sourceIds as readonly string[]).includes(source) || enabled[source as SourceId]));
  const sources = [...new Set(events.flatMap(event => eventSourceSwitches(event)))];
  const rated = group(allowed);
  const tally = subjectTally(allowed);
  const queries: Query[] = events.map(event => {
    const content = contentOf(event.detail);
    const subject = subjectOf(event.summary, content);
    return {
      // A removed subject cannot be the same subject; its sender still can.
      words: words([event.summary, content]), key: subject.phrase ? subject.key : '', topicWords: subject.words,
      tokens: subject.tokens, sender: sendersOf(content)[0],
    };
  });
  if (context) {
    queries.push(...listedQueries(context), {
      words: words([context]), key: '', topicWords: new Set(), tokens: new Set(), text: context.normalize('NFKC').toLowerCase(),
    });
  }
  const { lead, further, weak } = prioritised(related(rated, queries, tally), tally);
  const picked = new Map<Rated, Match | undefined>();
  const add = (entry: Rated | undefined, match?: Match) => { if (entry && !picked.has(entry)) picked.set(entry, match); };
  for (const { match } of lead) add(match.rated, match);
  const reserved = picked.size;
  for (const match of further) add(match.rated, match);
  for (const source of sources) add(rated.find(entry => entry.vote.sources.includes(source)));
  for (const entry of rated.filter(entry => entry.note && !picked.has(entry)).slice(0, MAX_NOTED)) add(entry);
  for (const match of weak) add(match.rated, match);
  for (const entry of rated.filter(entry => !picked.has(entry)).slice(0, MAX_RECENT)) add(entry);

  const entries = [...picked].map(([entry, match]) => ({ entry, match, line: undefined as string | undefined }));
  let bytes = 0;
  /** Gives an entry its line at this detail when it fits, newlines included. */
  const fit = (item: (typeof entries)[number], detail: Detail) => {
    const line = voteLine(item.entry, item.match, tally, detail);
    const more = item.line === undefined ? Buffer.byteLength(line) + (bytes ? 1 : 0)
      : Buffer.byteLength(line) - Buffer.byteLength(item.line);
    if (bytes + more > MAX_FEEDBACK_BYTES) return false;
    bytes += more;
    item.line = line;
    return true;
  };
  const corrected = new Set(lead.filter(item => item.corrected).map(item => item.match.rated));
  // Repeated corrections and their exceptions get a line first, then every other matched subject, without its note.
  for (const item of entries.slice(0, reserved)) if (corrected.has(item.entry)) fit(item, 'compact');
  for (const item of entries.slice(0, reserved)) if (!corrected.has(item.entry)) fit(item, 'bare');
  // Then each gets as much detail as fits, in order, and the rest follow.
  for (const item of entries.slice(0, reserved)) if (item.line !== undefined && !fit(item, 'full')) fit(item, 'compact');
  for (const item of entries.slice(reserved)) if (!fit(item, 'full')) fit(item, 'compact');
  const lines = entries.flatMap(item => item.line ?? []);
  const latest = allowed.find(vote => vote.sources.some(source => sources.some(own => own === source))) ?? allowed[0];
  return {
    lines,
    trace: {
      feedbackContext: latest?.rating ?? 'none',
      feedbackSources: sources.filter(source => latest?.sources.includes(source)).join(','),
      feedbackRead: votes.length,
      feedbackShown: lines.length,
    },
  };
}
