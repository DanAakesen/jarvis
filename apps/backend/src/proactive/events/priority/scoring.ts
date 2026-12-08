import { contentOf } from '../content.js';
import type { PriorityPolicySettings } from './policy.js';
import type {
  EventImportance, EventPriority, EventSignals, PriorityReason, ScoreInput, TrackRecord,
} from './types.js';

const MINUTE_MS = 60_000;

export const SCORE_MIN = 0;
export const SCORE_MAX = 100;

export function clampScore(value: number): number {
  return Math.min(SCORE_MAX, Math.max(SCORE_MIN, Math.round(value)));
}

/** The event class as opaque data. Code never branches on its parts; the policy text and the track record do the work. */
export function signatureOf(event: { readonly source: string; readonly kind: string }): string {
  return `${event.source}:${event.kind}`;
}

export interface ScorableEvent {
  readonly source: string;
  readonly kind: string;
  readonly receivedAt: Date;
  readonly signals?: EventSignals | undefined;
  readonly detail?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Metadata and the bounded `content` a producer states about its event. The rest of the summary and detail never leave the
 * queue, and age is left out: decay applies it once, at claim time.
 */
export function buildScoreInput(
  event: ScorableEvent,
  ref: number,
  now: Date,
  history: TrackRecord | undefined,
): ScoreInput {
  const subjectAt = event.signals?.subjectAt;
  return {
    ref,
    signature: signatureOf(event),
    content: contentOf(event.detail),
    subjectInMinutes: subjectAt ? Math.round((subjectAt.getTime() - now.getTime()) / MINUTE_MS) : null,
    ownerDirect: event.signals?.ownerDirect ?? null,
    importance: event.signals?.importance ?? null,
    history: history ?? null,
  };
}

const MIN_HISTORY_SAMPLES = 5;
const MIN_FEEDBACK_SAMPLES = 3;
/** Typical share of events that lead to a message; history only moves a score when a class is clearly above or below it. */
const NEUTRAL_OUTREACH_RATE = 0.3;

export type FallbackWeights = Pick<PriorityPolicySettings,
  'soonMinutes' | 'fallbackBase' | 'fallbackOwnerDirect' | 'fallbackCritical' | 'fallbackHigh' | 'fallbackLow' |
  'fallbackSoon' | 'fallbackToday' | 'fallbackHistory'>;

/** From -max to +max: outreach versus silence, blended with thumbs when there are enough of them. Zero without enough data. */
export function historyAdjustment(history: TrackRecord | null, max: number): number {
  if (!history) return 0;
  const samples = history.sent + history.quiet;
  if (samples < MIN_HISTORY_SAMPLES) return 0;
  const outreachRate = (history.sent + 1) / (samples + 2);
  const rated = history.useful + history.wrong;
  const rate = rated >= MIN_FEEDBACK_SAMPLES
    ? (outreachRate + (history.useful + 1) / (rated + 2)) / 2
    : outreachRate;
  const adjustment = Math.round((rate - NEUTRAL_OUTREACH_RATE) * 50);
  return Math.max(-max, Math.min(max, adjustment)) || 0;
}

/** "Today" is a definition, not a setting. */
const TODAY_MINUTES = 24 * 60;

/** The SQL claim order caps the exponent at the same value so the power stays finite; both give a factor of effectively zero. */
export const MAX_HALF_LIVES = 64;

/**
 * The deterministic order used when the model cannot be asked: owner-direct and time-critical events first, then the
 * importance marker the source carries, then what the track record shows. It reads only general signals and the policy's numbers,
 * and it only ever orders: a fallback score never closes or folds an event.
 */
export function fallbackScore(input: ScoreInput, weights: FallbackWeights): { score: number; reasons: PriorityReason[] } {
  const importanceAdjustment: Record<EventImportance, number> = {
    critical: weights.fallbackCritical, high: weights.fallbackHigh, normal: 0, low: weights.fallbackLow,
  };
  let score = weights.fallbackBase;
  const reasons: PriorityReason[] = [];
  if (input.ownerDirect === true) {
    score += weights.fallbackOwnerDirect;
    reasons.push('owner_direct');
  }
  if (input.importance !== null && input.importance !== 'normal') {
    score += importanceAdjustment[input.importance];
    reasons.push(input.importance === 'low' ? 'low_importance' : 'high_importance');
  }
  if (input.subjectInMinutes !== null) {
    if (input.subjectInMinutes < 0) reasons.push('past_subject');
    else if (input.subjectInMinutes <= weights.soonMinutes) {
      score += weights.fallbackSoon;
      reasons.push('time_critical');
    } else if (input.subjectInMinutes <= TODAY_MINUTES) {
      score += weights.fallbackToday;
      reasons.push('time_critical');
    }
  }
  const history = historyAdjustment(input.history, weights.fallbackHistory);
  if (history !== 0) {
    score += history;
    reasons.push(history > 0 ? 'useful_history' : 'quiet_history');
  }
  if (reasons.length === 0) reasons.push('low_signal');
  return { score: clampScore(score), reasons: reasons.slice(0, 3) };
}

/** Minutes since the subject passed, or 0 when it has not passed or is unknown. */
export function pastForMinutes(event: ScorableEvent, now: Date): number {
  const subjectAt = event.signals?.subjectAt;
  return subjectAt ? Math.max(0, (now.getTime() - subjectAt.getTime()) / MINUTE_MS) : 0;
}

/**
 * How much of its score an event still has. Nothing is lost inside the target. After it the score halves every half-life,
 * counted from when the event arrived or, if the subject is already past, from when the subject passed, whichever is longer ago.
 * The SQL claim order computes the same number, so the order the database claims in is the order planned here.
 */
export function decayFactor(
  event: ScorableEvent,
  now: Date,
  policy: Pick<PriorityPolicySettings, 'targetMinutes' | 'halfLifeMinutes'>,
): number {
  const waited = Math.max(0, (now.getTime() - event.receivedAt.getTime()) / MINUTE_MS);
  const over = Math.max(0, Math.max(waited, pastForMinutes(event, now)) - policy.targetMinutes);
  return 0.5 ** (Math.min(over / policy.halfLifeMinutes, MAX_HALF_LIVES));
}


export function effectiveScore(
  event: ScorableEvent & { readonly priority: Pick<EventPriority, 'score'> },
  now: Date,
  policy: Pick<PriorityPolicySettings, 'targetMinutes' | 'halfLifeMinutes'>,
): number {
  return event.priority.score * decayFactor(event, now, policy);
}
