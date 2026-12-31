import { hasSecretValue } from '../../core/memory-policy.js';
import { contentOf } from '../../proactive/events/content.js';
import { eventSourceSwitches, type QueuedEvent } from '../../proactive/events/types.js';
import { dayKey } from '../../proactive/time.js';
import type { BrainWakeInput } from '../gateway.js';
import type { PiProactiveVote } from '../store.js';
import { oneLine } from './wake.js';

const MAX_RELATED = 6;
const MAX_NOTED = 2;
const MAX_RECENT = 2;
/** Every model round pays for these lines, so they have their own budget. The first line always fits. */
export const MAX_FEEDBACK_BYTES = 2_400;
/** Words Jarvis writes around mail itself and the commonest English and Danish filler: they say nothing about the subject. */
const FILLER = new Set(['inbox', 'new', 'from', 'subject', 'snippet', 'the', 'and', 'for', 'you', 'your', 'with', 'that', 'this',
  'are', 'was', 'has', 'have', 'com', 'www', 'https', 'der', 'det', 'den', 'din', 'dit', 'til', 'med', 'har', 'som']);

/** Votes on the same subject with the same rating, newest first. */
interface Rated {
  readonly vote: PiProactiveVote;
  earlier: number;
  note: string | null;
  readonly words: Set<string>;
  readonly senders: Set<string>;
  readonly sources: Set<string>;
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

/** One entry per rating and subject, so a repeated correction keeps its count without crowding out other votes. */
function bySubject(votes: readonly PiProactiveVote[]): Rated[] {
  const groups = new Map<string, Rated>();
  for (const vote of votes) {
    const subject = [...new Set(vote.about.map(({ summary }) => summary))].sort().join('\n') || vote.messageId;
    const key = `${vote.rating}\n${subject}`;
    let rated = groups.get(key);
    if (rated) rated.earlier += 1;
    else {
      rated = {
        vote, earlier: 0, note: null, senders: new Set(), sources: new Set(),
        words: words([vote.title, vote.text, ...vote.about.flatMap(about => [about.summary, about.content])]),
      };
      groups.set(key, rated);
    }
    if (!rated.note && vote.note) {
      rated.note = vote.note;
      for (const word of words([vote.note])) rated.words.add(word);
    }
    for (const about of vote.about) {
      const sender = senderAddress(about.content);
      if (sender) rated.senders.add(sender);
    }
    for (const source of vote.sources) rated.sources.add(source);
  }
  return [...groups.values()];
}

/** Same sender first, then the rarest shared words, then the newest. Votes sharing neither are left out. */
function related(rated: readonly Rated[], query: { words: Set<string>; sender?: string | undefined },
  rarity: ReadonlyMap<string, number>): Rated[] {
  const ranked = rated.map(entry => {
    let shared = 0;
    for (const word of query.words) if (entry.words.has(word)) shared += rarity.get(word)!;
    const same = query.sender !== undefined && entry.senders.has(query.sender);
    return { entry, same, score: shared / Math.sqrt(entry.words.size || 1) };
  }).filter(hit => hit.same || hit.score > 0)
    .sort((a, b) => Number(b.same) - Number(a.same) || b.score - a.score)
    .map(hit => hit.entry);
  // The closest vote of the other rating comes second, so what Dan did find useful is never crowded out.
  const other = ranked.findIndex(entry => entry.vote.rating !== ranked[0]!.vote.rating);
  if (other > 1) ranked.splice(1, 0, ...ranked.splice(other, 1));
  return ranked;
}

function voteLine({ vote, earlier, note }: Rated): string {
  const data = (label: string, value: string | null | undefined, max: number) =>
    value && !hasSecretValue(value) ? `; ${label} (data): ${JSON.stringify(oneLine(value, max))}` : '';
  return `Owner feedback: Dan rated message ${vote.messageId} ${vote.rating} on ${dayKey(vote.at)}` +
    (earlier ? ` (and ${earlier} earlier about the same)` : '') +
    `${data('Dan’s note', note, 400)}${data('about', vote.about[0]?.summary, 160)}${data('message excerpt', vote.text, 120)}.`;
}

/**
 * The votes a wake shows PI, from every vote Dan has cast: those about this wake's subjects first, so unrelated votes cannot
 * hide a repeated correction, then the newest per source, the noted and the newest. They are data; PI judges what is new.
 */
export function ownerFeedback(
  votes: readonly PiProactiveVote[] | null,
  events: readonly QueuedEvent[],
  /** A scheduled look's source sections, matched after its events. */
  context?: string,
): { lines: string[]; trace: Required<Pick<BrainWakeInput, 'feedbackContext' | 'feedbackSources' | 'feedbackRead' | 'feedbackShown'>> } {
  if (votes === null) {
    return {
      lines: ['Owner feedback: unavailable, Dan’s earlier ratings could not be read.'],
      trace: { feedbackContext: 'unavailable', feedbackSources: '', feedbackRead: 0, feedbackShown: 0 },
    };
  }
  const sources = [...new Set(events.flatMap(event => eventSourceSwitches(event)))];
  const rated = bySubject(votes);
  const counts = new Map<string, number>();
  for (const entry of rated) for (const word of entry.words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const rarity = new Map([...counts].map(([word, count]) => [word, Math.log(rated.length / count)]));
  const queues = [
    ...events.map(event => {
      const content = contentOf(event.detail);
      return { words: words([event.summary, content]), sender: senderAddress(content) };
    }),
    ...(context ? [{ words: words([context]) }] : []),
  ].map(query => related(rated, query, rarity));
  const picked = new Set<Rated>();
  // In turn across events, so one noisy event cannot take every place.
  for (let added = true; added && picked.size < MAX_RELATED;) {
    added = false;
    for (const queue of queues) {
      const next = queue.find(entry => !picked.has(entry));
      if (next && picked.size < MAX_RELATED) {
        picked.add(next);
        added = true;
      }
    }
  }
  for (const source of sources) {
    const newest = rated.find(entry => entry.sources.has(source));
    if (newest) picked.add(newest);
  }
  for (const entry of rated.filter(entry => entry.note && !picked.has(entry)).slice(0, MAX_NOTED)) picked.add(entry);
  for (const entry of rated.filter(entry => !picked.has(entry)).slice(0, MAX_RECENT)) picked.add(entry);

  const lines: string[] = [];
  let bytes = 0;
  for (const entry of picked) {
    const line = voteLine(entry);
    bytes += Buffer.byteLength(line) + 1;
    if (lines.length && bytes > MAX_FEEDBACK_BYTES) break;
    lines.push(line);
  }
  const latest = votes.find(vote => vote.sources.some(source => sources.some(own => own === source))) ?? votes[0];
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
