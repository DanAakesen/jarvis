import { createMemoryEventQueueStore, type EventQueueStore } from '../event-queue.js';
import type { ProactiveEventInput, QueuedEvent } from '../types.js';
import type { PriorityReason, PriorityScorer, ScoreInput, ScorerAnswer } from './types.js';

/** A fixed clock for every priority test: Wednesday noon UTC. */
export const NOW = new Date('2026-06-10T12:00:00.000Z');
export const MINUTE = 60_000;
export const minutesBefore = (minutes: number, from: Date = NOW): Date => new Date(from.getTime() - minutes * MINUTE);
export const minutesAfter = (minutes: number, from: Date = NOW): Date => new Date(from.getTime() + minutes * MINUTE);

let sequence = 0;

/** An invented event. The summary is deliberately recognisable so a test can prove it never reaches the scorer. */
export function eventInput(
  source: string,
  kind: string,
  signals?: ProactiveEventInput['signals'],
  summary = `SECRET-SUMMARY invented ${source} ${kind}`,
): ProactiveEventInput {
  sequence += 1;
  return {
    source, kind, dedupeKey: `${source}:${kind}:${sequence}`, summary, occurredAt: NOW,
    detail: { note: 'SECRET-DETAIL invented' },
    ...(signals ? { signals } : {}),
  };
}

export async function arrive(
  queue: EventQueueStore,
  receivedAt: Date,
  source: string,
  kind: string,
  signals?: ProactiveEventInput['signals'],
): Promise<string> {
  const { id } = await queue.enqueue(eventInput(source, kind, signals), receivedAt);
  return id;
}

export function memoryQueue(): EventQueueStore {
  return createMemoryEventQueueStore();
}

let queuedSequence = 0;

/** A queue row for pure-function tests, with no store behind it. */
export function queuedEvent(partial: Partial<QueuedEvent> & { receivedAt: Date }): QueuedEvent {
  queuedSequence += 1;
  return {
    id: `e${String(queuedSequence).padStart(4, '0')}`, source: 'github', kind: 'push.commits', dedupeKey: `k${queuedSequence}`,
    summary: 'SECRET-SUMMARY invented', detail: {}, occurredAt: partial.receivedAt, attempts: 0, ...partial,
  };
}

// Synthetic priorities used by the keyword scorer. Never substitute them for an empty context.
export const sampleP0 = 'Mail, calendar and reminders matter most. Directly. Vault notes matter. GitHub scores low. Deployment matters. Importance marker. Past items score low.';
export const sampleRanking = async () => ({ text: sampleP0, related: () => [] });

type Verdict = 'high' | 'low';

/** What the fake knows about event classes, the way a language model would: which words in a document concern which class. */
const topics: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^github:/u, ['github']],
  [/^mail:/u, ['mail']],
  [/^calendar:/u, ['calendar']],
  [/^notes:vault\./u, ['vault', 'p0']],
  [/^alert:deployment/u, ['deployment']],
  [/^todos:/u, ['todo']],
  [/^reminder:/u, ['reminder']],
];

const lowWords = /\b(low|little|rarely|lose|unimportant|never)\b/u;
const highWords = /\b(first|beats|must|same day|exception|most|matters?)\b/u;

function verdictOf(sentence: string): Verdict | undefined {
  if (lowWords.test(sentence)) return 'low';
  return highWords.test(sentence) ? 'high' : undefined;
}

/** Test-only keyword reader for synthetic P0 examples. */
export function readRankingContext(context: string, input: ScoreInput): { score: number; reasons: PriorityReason[] } {
  const text = context.toLowerCase();
  const sentences = text.split(/(?<=[.!?])\s+|\n+/u);
  const words = topics.find(([pattern]) => pattern.test(input.signature))?.[1] ?? [];
  const verdict = sentences.filter((sentence) => words.some((word) => sentence.includes(word)))
    .map(verdictOf).find((value) => value !== undefined);
  if (verdict === undefined) return { score: 25, reasons: ['low_signal'] };
  if (verdict === 'low') return { score: 6, reasons: ['policy_demoted'] };
  let score = 80;
  const reasons: PriorityReason[] = ['policy_match'];
  if (input.ownerDirect === true && text.includes('directly')) {
    score += 10;
    reasons.push('owner_direct');
  }
  if ((input.importance === 'high' || input.importance === 'critical') && text.includes('importance marker')) {
    score += 15;
    reasons.push('high_importance');
  }
  if (input.subjectInMinutes !== null && input.subjectInMinutes >= 0 && input.subjectInMinutes <= 120) reasons.push('time_critical');
  if (input.subjectInMinutes !== null && input.subjectInMinutes < 0 &&
      sentences.some((sentence) => sentence.includes('past') && verdictOf(sentence) === 'low')) {
    score = Math.round(score * 0.2);
    reasons.push('past_subject');
  }
  return { score: Math.min(100, score), reasons: reasons.slice(0, 3) };
}

export interface FakeScorer extends PriorityScorer {
  readonly calls: { context: string; inputs: readonly ScoreInput[] }[];
}

export interface FakeScorerOptions {
  readonly worstCaseDkk?: number;
  readonly answer?: (request: { context: string; inputs: readonly ScoreInput[] }) => ScorerAnswer | Promise<ScorerAnswer>;
}

export function createFakeScorer(options: FakeScorerOptions = {}): FakeScorer {
  const calls: FakeScorer['calls'] = [];
  return {
    calls,
    worstCaseDkk: () => options.worstCaseDkk ?? 0.01,
    async score(request) {
      calls.push({ context: request.context, inputs: request.inputs });
      if (options.answer) return options.answer(request);
      return {
        scores: request.inputs.map((input) => ({ ref: input.ref, ...readRankingContext(request.context, input) })),
        usage: { model: 'gpt-6-luna', inputTokens: 900 + request.inputs.length * 70, outputTokens: request.inputs.length * 25 },
      };
    },
  };
}
