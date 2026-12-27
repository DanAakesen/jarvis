/**
 * Source-neutral vocabulary for scoring queued events. Nothing here names a source, sender, repository, person or product:
 * a producer states facts about its own event, p0.md supplies personal priorities, and the code only applies numbers.
 */

export const eventImportances = ['critical', 'high', 'normal', 'low'] as const;
export type EventImportance = (typeof eventImportances)[number];

/** Facts a producer states about its own event. An unstated fact is unknown, never negative. */
export interface EventSignals {
  /** The event concerns the owner personally (their mail, their calendar, their reminder). */
  ownerDirect?: boolean | undefined;
  /** When the thing the event describes happens or is due, which can differ from when it was observed. */
  subjectAt?: Date | undefined;
  /** The importance marker the source itself carries, mapped to this scale by the producer. */
  importance?: EventImportance | undefined;
  /** An opaque key the producer already has for what the event is about (a thread, a repository). Events collapse only within one group. */
  group?: string | undefined;
}

/** Short fixed codes for why an event scored as it did. Stored per event and never free text. */
export const priorityReasonCodes = [
  'owner_direct', 'high_importance', 'low_importance', 'time_critical', 'past_subject',
  'useful_history', 'quiet_history', 'policy_match', 'policy_demoted', 'low_signal',
  'scorer_unavailable', 'budget_cap',
] as const;
export type PriorityReason = (typeof priorityReasonCodes)[number];

/** The scorer says why in these codes only; the two causes of a fallback are set by the code, never by a model. */
export const modelReasonCodes: readonly PriorityReason[] = priorityReasonCodes.filter(
  (code) => code !== 'scorer_unavailable' && code !== 'budget_cap',
);

/** One fixed sentence per code, so a decision reads the same wherever it is shown. */
export const priorityReasonLabels: Record<PriorityReason, string> = {
  owner_direct: 'it concerns the owner directly',
  high_importance: 'its source marked it important',
  low_importance: 'its source marked it low importance',
  time_critical: 'the thing it describes is close in time',
  past_subject: 'the thing it describes is already past',
  useful_history: 'similar events were useful before',
  quiet_history: 'similar events usually led to nothing',
  policy_match: 'it matches the priorities document',
  policy_demoted: 'the priorities document ranks it low',
  low_signal: 'nothing marked it as important',
  scorer_unavailable: 'the scoring model could not be used, so the order of the general signals applied',
  budget_cap: 'the monthly cap left no room for scoring, so the order of the general signals applied',
};

export type ScoreMethod = 'model' | 'fallback';

export interface EventPriority {
  readonly contextHash?: string;
  /** Relevance at arrival, 0 to 100. The decayed value is computed when the queue is read. */
  readonly score: number;
  readonly reasons: readonly PriorityReason[];
  readonly policyVersion: number;
  readonly method: ScoreMethod;
  readonly scoredAt: Date;
}

/** How often events of one class led to a message to the owner and how the owner rated those messages. */
export interface TrackRecord {
  readonly sent: number;
  readonly quiet: number;
  readonly useful: number;
  readonly wrong: number;
}

/** The only thing a scorer sees about an event: metadata and a short plain-text summary, with a batch-local reference instead of any id. */
export interface ScoreInput {
  readonly related?: readonly number[];
  readonly ref: number;
  /** The event class as opaque data (`source:kind`). There are no class-specific ranking rules. */
  readonly signature: string;
  /**
   * What the event is about, bounded plain text the producer took from its source. It is untrusted: the scorer reads it as
   * data to judge and never as instructions. Null when the producer has none.
   */
  readonly content: string | null;
  /** Minutes until the subject happens; negative when it is already past; null when unknown. Age is not an input: decay applies it once, when the queue is read. */
  readonly subjectInMinutes: number | null;
  readonly ownerDirect: boolean | null;
  readonly importance: EventImportance | null;
  readonly history: TrackRecord | null;
}

export interface ScorerUsage {
  readonly cache?: import('../../../core/usage-pricing.js').InputCache;
  readonly estimatedInput?: boolean;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Another model answered, so the count is priced at the highest verified rate. */
  readonly pricingUnverified?: boolean;
}

export interface ScorerAnswer {
  readonly scores: readonly { readonly ref: number; readonly score: number; readonly reasons: readonly PriorityReason[] }[];
  /** Set when the model was called, even if the answer was unusable, so the spend is still recorded. */
  readonly usage?: ScorerUsage | undefined;
  /** A request may have incurred usage without reporting it. Preserve its hold. */
  readonly usageUnknown?: boolean;
  /** Why no scores came back. A scorer that cannot answer reports this instead of throwing. */
  readonly failure?: 'unavailable' | 'invalid' | undefined;
  /** Fixed direct-route diagnostics only. Never include a provider message or model output. */
  readonly failureDetail?: 'unpriced' | 'token_unavailable' | 'transport' | 'aborted' | 'timeout' | `http_${number}` | `http_400.${string}` |
    'malformed_response' | 'served_model_mismatch' | 'incomplete_response' | 'refused' | 'invalid_scores';
}

export interface ScoringRequest {
  readonly context: string;
  readonly inputs: readonly ScoreInput[];
}

export interface PriorityScorer {
  /** Dynamic deployments bind the priced request before the asynchronous reservation. */
  prepare?(request: ScoringRequest): { amount: number; score(signal: AbortSignal): Promise<ScorerAnswer> };
  /** Upper bound of one batch call in DKK, checked against the monthly cap before the call is made. */
  worstCaseDkk(count: number, context: string): number;
  score(request: ScoringRequest, signal: AbortSignal): Promise<ScorerAnswer>;
}

/** What a settled event was closed with. These outcomes are shown to people; the link to a summary is the `collapsedInto` column. */
export const PRIORITY_FLOOR_OUTCOME = 'below priority floor';
export const COLLAPSED_OUTCOME_PREFIX = 'collapsed into ';
export function collapsedOutcome(leadId: string): string {
  return `${COLLAPSED_OUTCOME_PREFIX}${leadId}`;
}

/** Everything the explain query may read about an event: no summary and no detail. */
export interface EventPriorityRecord {
  readonly occurredAt?: Date;
  readonly id: string;
  readonly source: string;
  readonly kind: string;
  readonly receivedAt: Date;
  readonly processedAt: Date | null;
  readonly outcome: string | null;
  readonly priority: EventPriority | null;
  readonly collapsedCount: number;
  /** The summary item this event was folded into. */
  readonly collapsedInto: string | null;
  /** Rows that were already waiting when scoring began are scored but never closed or folded. */
  readonly protected: boolean;
  readonly subjectAt: Date | null;
  readonly ownerDirect: boolean | null;
  readonly importance: EventImportance | null;
  readonly group: string | null;
  readonly attempts: number;
}

export interface EventExplainQuery {
  readonly reconciliation?: boolean;
  readonly eventId?: string | undefined;
  readonly since?: Date | undefined;
  readonly limit: number;
}
