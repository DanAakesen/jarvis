import { replayableText } from '../../core/memory-policy.js';
import { contentOf } from '../../proactive/events/content.js';
import { eventSourceSwitches, type QueuedEvent } from '../../proactive/events/types.js';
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

/** One cited record's subject. Equal subjects rank first, but never make two records the same event. */
interface Subject {
  readonly summary: string;
  readonly content: string | null;
  /** The stated or summarised subject, lower-cased, and its words as a key. */
  readonly phrase: string;
  readonly topic: string;
  readonly words: Set<string>;
}

/** One vote, or several with the same rating, note and evidence apart from numbers, newest first. */
interface Rated {
  readonly vote: PiProactiveVote;
  readonly subjects: readonly Subject[];
  readonly words: Set<string>;
  readonly senders: Set<string>;
}

interface Query {
  readonly words: Set<string>;
  readonly topic: string;
  readonly topicWords: Set<string>;
  readonly sender?: string | undefined;
  /** A scheduled look's source text, in which a vote's whole subject may appear. */
  readonly text?: string;
}

interface Match {
  readonly rated: Rated;
  readonly exact: boolean;
  readonly topicSimilarity: number;
  readonly sender: boolean;
  readonly similarity: number;
  readonly subject: Subject | undefined;
}

function words(parts: readonly (string | null | undefined)[]): Set<string> {
  const text = parts.filter(Boolean).join(' ').normalize('NFKC').toLowerCase();
  return new Set((text.match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => !FILLER.has(word) && !/^\p{N}+$/u.test(word)));
}

/** The address in the mail's stored `From:` part. Summaries leave addresses out. */
function senderAddress(content: string | null): string | undefined {
  const from = content?.split(' | ').find(part => part.startsWith('From: '));
  return from?.match(/[^\s<>"',;()]+@[^\s<>"',;()]+\.\p{L}{2,}/u)?.[0].toLowerCase();
}

function subjectOf(summary: string, content: string | null): Subject {
  const stated = content?.split(' | ').find(part => part.startsWith('Subject: '))?.slice('Subject: '.length);
  // A mail summary is "Inbox new: <subject> — <sender>".
  const phrase = (stated ?? /^Inbox \w+: (.*?)(?: — [^—]*)?$/u.exec(summary)?.[1] ?? summary)
    .normalize('NFKC').toLowerCase().trim();
  const own = words([phrase]);
  return { summary, content, phrase, topic: [...own].sort().join(' '), words: own };
}

/** Only evidence that differs in nothing but numbers (times, dates, references) merges, and a note stays with its own. */
function group(votes: readonly PiProactiveVote[]): Rated[] {
  const groups = new Map<string, Rated>();
  for (const vote of votes) {
    const subjects = vote.about.map(({ summary, content }) => subjectOf(summary, content));
    const key = subjects.length
      ? JSON.stringify([vote.rating, vote.note]) + JSON.stringify(vote.about).replace(/\p{Nd}+/gu, '0')
      : vote.messageId;
    if (groups.has(key)) continue;
    groups.set(key, {
      vote, subjects,
      words: words([vote.title, vote.text, vote.note, ...subjects.flatMap(about => [about.summary, about.content])]),
      senders: new Set(subjects.flatMap(about => senderAddress(about.content) ?? [])),
    });
  }
  return [...groups.values()];
}

/** How many ratings of each kind every subject has, so a repeated correction shows even when one line stands for it. */
function subjectTally(votes: readonly PiProactiveVote[]) {
  const tally = new Map<string, { wrong: number; useful: number }>();
  for (const vote of votes) {
    for (const topic of new Set(vote.about.map(({ summary, content }) => subjectOf(summary, content).topic))) {
      if (!topic) continue;
      const count = tally.get(topic) ?? { wrong: 0, useful: 0 };
      count[vote.rating] += 1;
      tally.set(topic, count);
    }
  }
  return tally;
}

function matcher(rated: readonly Rated[]) {
  const counts = new Map<string, number>();
  for (const entry of rated) for (const word of entry.words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const weight = (word: string) => Math.log((rated.length + 1) / (counts.get(word) ?? 1));
  const sum = (list: Iterable<string>) => [...list].reduce((total, word) => total + weight(word), 0);
  return (entry: Rated, query: Query): Match | undefined => {
    let exact = false;
    let topicSimilarity = 0;
    let subject: Subject | undefined;
    for (const own of entry.subjects) {
      const equal = own.topic !== '' && (own.topic === query.topic ||
        (query.text !== undefined && own.topic.includes(' ') && query.text.includes(own.phrase)));
      const union = sum(new Set([...own.words, ...query.topicWords]));
      const similarity = union ? sum([...own.words].filter(word => query.topicWords.has(word))) / union : 0;
      if (!subject || (equal && !exact) || (equal === exact && similarity > topicSimilarity)) subject = own;
      exact ||= equal;
      topicSimilarity = Math.max(topicSimilarity, similarity);
    }
    const sender = query.sender !== undefined && entry.senders.has(query.sender);
    const similarity = sum([...query.words].filter(word => entry.words.has(word))) / Math.sqrt(entry.words.size || 1);
    if (!exact && !sender && similarity <= 0) return undefined;
    return { rated: entry, exact, topicSimilarity, sender, similarity, subject };
  };
}

function compare(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return right[index]! - left[index]!;
  }
  return 0;
}

const strength = (match: Match) =>
  [Number(match.exact), match.topicSimilarity, Number(match.sender), match.similarity];

/**
 * The votes about the wake's subjects, strongest first whichever event they match. Each event's closest vote and each noted
 * vote leads its subject and rating, so a contrasting rating and other events come before more of the same.
 */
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
  const repeats = (found: Match) => tally.get(found.subject?.topic ?? '')?.[found.rated.vote.rating] ?? 0;
  const order = (found: Match) => [
    Number(found.exact), Number(closest.has(found.rated)),
    ...(found.exact ? [repeats(found), ...strength(found).slice(1)] : [...strength(found).slice(1), repeats(found)]),
    found.rated.vote.at.getTime(),
  ];
  const ranked = [...best.values()].sort((left, right) => compare(order(left), order(right)));
  const seen = new Set<string>();
  const lead: Match[] = [];
  const rest: Match[] = [];
  for (const found of ranked) {
    const key = `${found.rated.vote.rating}\n${found.subject?.topic ?? found.rated.vote.messageId}`;
    (found.rated.vote.note || !seen.has(key) ? lead : rest).push(found);
    seen.add(key);
  }
  return [...lead, ...rest];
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
function cited(subject: Subject): string | undefined {
  const summary = replayableText(subject.summary);
  const detail = subject.content?.split(' | ').filter(part => !/^(?:From|Subject): /u.test(part)).join(' | ');
  const safe = detail ? replayableText(detail) : undefined;
  if (!summary && !safe) return undefined;
  return [summary && quoted(summary, 160), safe && quoted(safe, 140)].filter(Boolean).join(' · ');
}

function voteLine(entry: Rated, matched: Subject | undefined, tally: ReturnType<typeof subjectTally>): string {
  const { vote, subjects } = entry;
  const count = tally.get((matched ?? subjects[0])?.topic ?? '');
  let line = `Owner feedback: Dan rated message ${vote.messageId} ${vote.rating} on ${dayKey(vote.at)}` +
    (count && count.wrong + count.useful > 1 ? ` (same subject: ${count.wrong} wrong, ${count.useful} useful)` : '');
  if (vote.note) {
    const note = replayableText(vote.note);
    line += note ? `; Dan’s note (data): ${quoted(note, 400)}` : '; Dan’s note is withheld (it names a credential)';
  }
  // The matched record first, then every other one the message cited, while they fit.
  const records = matched ? [matched, ...subjects.filter(subject => subject !== matched)] : subjects;
  const shown: string[] = [];
  let bytes = 0;
  for (const text of records.flatMap(subject => cited(subject) ?? [])) {
    bytes += Buffer.byteLength(text) + 2;
    if (shown.length && bytes > 700) break;
    shown.push(text);
  }
  if (shown.length) {
    const more = records.length - shown.length;
    line += `; about (data): ${shown.join('; ')}${more ? `; +${more} more cited` : ''}`;
  } else {
    const text = replayableText(vote.text);
    if (text) line += `; message excerpt (data): ${quoted(text, 160)}`;
  }
  return `${line}.`;
}

/**
 * The votes a wake shows PI, from every vote Dan has cast on a message from sources that are on: those about this wake's
 * subjects first, so unrelated votes cannot hide a repeated correction, then the newest per source, the noted and the newest.
 * They are data; PI judges what is new.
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
    return { words: words([event.summary, content]), topic: subject.topic, topicWords: subject.words, sender: senderAddress(content) };
  });
  if (context) {
    queries.push({ words: words([context]), topic: '', topicWords: new Set(), text: context.normalize('NFKC').toLowerCase() });
  }
  const found = related(rated, queries, tally);
  const picked = new Map<Rated, Subject | undefined>();
  const add = (entry: Rated | undefined, subject?: Subject) => { if (entry && !picked.has(entry)) picked.set(entry, subject); };
  // Same subject, overlapping subject or same sender first; votes sharing only other words follow the fillers.
  for (const match of found.filter(match => match.exact || match.sender || match.topicSimilarity > 0)) add(match.rated, match.subject);
  for (const source of sources) add(rated.find(entry => entry.vote.sources.includes(source)));
  for (const entry of rated.filter(entry => entry.vote.note && !picked.has(entry)).slice(0, MAX_NOTED)) add(entry);
  for (const match of found) add(match.rated, match.subject);
  for (const entry of rated.filter(entry => !picked.has(entry)).slice(0, MAX_RECENT)) add(entry);

  const lines: string[] = [];
  let bytes = 0;
  for (const [entry, subject] of picked) {
    const line = voteLine(entry, subject, tally);
    const size = Buffer.byteLength(line) + (lines.length ? 1 : 0);
    if (bytes + size > MAX_FEEDBACK_BYTES) continue;
    bytes += size;
    lines.push(line);
  }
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
