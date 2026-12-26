import type { JarvisQuietReason } from '@jarvis/contracts';
import { classifyEventExplainQuietDiagnostic } from '../../quiet-diagnostics.js';
import { nextSlotAfter } from '../../time.js';
import type { ProactiveSchedule } from '../../types.js';
import { eventMaxAgeMs } from '../types.js';
import { closeBlock, wakeDecision, type CloseBlock, type CloseCandidate } from './plan.js';
import type { PriorityPolicy, PriorityPolicyStore } from './policy.js';
import type { PriorityServiceOptions } from './service.js';
import { dueForRescore, matchesRanking, rankingPrefix } from './stamp.js';
import { effectiveScore } from './scoring.js';
import {
  COLLAPSED_OUTCOME_PREFIX, PRIORITY_FLOOR_OUTCOME, priorityReasonLabels,
  type EventExplainQuery, type EventPriorityRecord, type PriorityReason, type ScoreMethod,
} from './types.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type DecisionState = 'waiting' | 'handled' | 'closed_below_floor' | 'collapsed' | 'closed_other';

/** What the next screening does with a waiting event: close it below the floor, let it wait for a look, or wake PI for it. */
export type NextStep = 'close' | 'wait' | 'wake';

/** Why one event was late, dropped or folded. It carries no summary and no detail of the event. */
export interface DecisionExplanation {
  readonly id: string;
  readonly source: string;
  readonly kind: string;
  readonly receivedAt: string;
  readonly state: DecisionState;
  readonly outcome: string | null;
  readonly score: number | null;
  readonly importance: EventPriorityRecord['importance'];
  /** The score after waiting: what the claim order and the floor use now. */
  readonly effectiveScore: number | null;
  readonly reasons: readonly PriorityReason[];
  /** The policy version that scored the event, which stays with it after later edits. */
  readonly policyVersion: number | null;
  readonly currentPolicyVersion: number | null;
  readonly method: ScoreMethod | null;
  readonly waitedMinutes: number;
  /** Minutes past the target in force now when it was handled or dropped, or until now while it waits; negative when in time. */
  readonly lateMinutes: number | null;
  readonly collapsedCount: number;
  /** The summary item this event was folded into. */
  readonly collapsedInto: string | null;
  /** The wake score of the policy in force now: a waiting event the model scored below it waits for a look. */
  readonly wakeScore: number | null;
  /** For a scored, waiting event: what the next screening does with it under the policy in force now. */
  readonly nextStep: NextStep | null;
  /** For an event that waits: the latest moment a full wake or scheduled look takes it, by its own deadline or the next look. */
  readonly waitUntil: string | null;
  readonly why: string;
  readonly quietReason: JarvisQuietReason | null;
  readonly deliveryConfirmed: boolean;
}

function stateOf(record: EventPriorityRecord): DecisionState {
  if (record.processedAt === null) return 'waiting';
  if (record.outcome === PRIORITY_FLOOR_OUTCOME) return 'closed_below_floor';
  if (record.collapsedInto !== null || record.outcome?.startsWith(COLLAPSED_OUTCOME_PREFIX)) return 'collapsed';
  if (record.outcome === 'x:chat_saved' || record.outcome === 'x:inbox_only') return 'handled';
  return ['background_outreach:', 'digest ', 'quiet_after_hold:', 'held_notice_sent:'].some(prefix => record.outcome?.startsWith(prefix))
    ? 'handled' : 'closed_other';
}

const blockSentences: Record<CloseBlock, string> = {
  protected: 'It was already waiting before scoring began, so the floor does not close it.',
  no_model_score: 'Its place in the order comes from the general signals, which only order events and never close one.',
  awaiting_presentation: 'It stands for similar events folded into it and stays until it has been presented once.',
  awaiting_look: 'Only waiting put it below the floor, so it is kept until the first scheduled look after it arrived has had it.',
  recent_past: 'The thing it describes only just passed, so it is ranked low and not closed yet.',
  owner_or_important: 'It concerns the owner or its source marked it important, so its score only orders it and never closes it.',
};

function nextStepSentence(step: NextStep | null, waitUntil: Date | null, forced: boolean): string {
  if (step === 'wait') {
    const until = waitUntil ? ` at the latest ${waitUntil.toISOString()}` : '';
    return forced
      ? ` Its score is below the wake score, so it waits to go along with the next full wake or scheduled look, and wakes PI by itself${until}.`
      : ` Its score is below the wake score, so it waits to go along with the next full wake or scheduled look,${until}.`;
  }
  if (step === 'wake') return forced
    ? ' It has waited as long as it may, so it wakes PI as soon as a wake is admitted.'
    : ' It wakes PI as soon as a wake is admitted.';
  return '';
}

function sentence(
  state: DecisionState,
  record: EventPriorityRecord,
  context: {
    readonly effective: number | null; readonly block: CloseBlock | undefined; readonly below: boolean;
    readonly step: NextStep | null; readonly waitUntil: Date | null; readonly forced: boolean;
  },
): string {
  const reasons = record.priority?.reasons.map((code) => priorityReasonLabels[code]).join('; ');
  const scored = record.priority ? `Scored ${record.priority.score} of 100 because ${reasons}.` : 'It was not scored.';
  const next = nextStepSentence(context.step, context.waitUntil, context.forced);
  switch (state) {
    case 'waiting':
      if (context.step === null) return `${scored} It is awaiting screening.`;
      if (context.below && context.block) return `${scored} It is still waiting. ${blockSentences[context.block]}${next}`;
      if (context.below) return `${scored} It is still waiting; its score is now below the floor, so it is closed on the next screening if a turn is available.`;
      return `${scored} It is still waiting.${next}`;
    case 'closed_below_floor': return `${scored} Its score fell below the floor, so it was closed without a turn.`;
    case 'collapsed': return `${scored} It was folded into a similar event instead of getting a turn of its own.`;
    case 'handled':
      if (record.outcome === 'x:chat_saved') return 'The alert was saved to Inbox and Chat. Device delivery is unconfirmed.';
      if (record.outcome === 'x:inbox_only') return 'The alert was saved to Inbox only.';
      return `${scored} It was part of a turn.`;
    case 'closed_other':
      if (record.outcome === 'legacy effect needs reconciliation') {
        return 'An earlier action may already have changed this source. Automatic retries stopped. Check the original record and the receipt in Chat. If work is missing, request only that change in Chat.';
      }
      if (record.outcome === 'stale') return `${scored} ${staleSentence(record)}`;
      if (record.outcome === 'baseline') return 'It was already there when its source was first read, so it was recorded without a review.';
      return `${scored} It was closed with: ${record.outcome ?? 'no outcome'}.`;
  }
}

/**
 * A stale event was found after its age window closed; the age is measured from when it happened to when it was found.
 * The window named here is today's, so it is only claimed when the age exceeds it: a row closed under an earlier,
 * shorter rule (news at 30 hours, before the 48-hour window) says what was recorded and nothing more.
 */
function staleSentence(record: EventPriorityRecord): string {
  const windowHours = Math.round(eventMaxAgeMs(record) / HOUR_MS);
  if (!record.occurredAt) return `It was found after its ${windowHours}-hour window, so it was not reviewed.`;
  const ageMs = record.receivedAt.getTime() - record.occurredAt.getTime();
  const ageHours = Math.round(ageMs / HOUR_MS);
  return ageMs > windowHours * HOUR_MS
    ? `It was found ${ageHours} hours after it happened, past its ${windowHours}-hour window, so it was not reviewed.`
    : `It was found ${ageHours} hours after it happened and was closed as too old when it was found, so it was not reviewed.`;
}

async function readCurrent(policies: Pick<PriorityPolicyStore, 'current'>): Promise<PriorityPolicy | undefined> {
  try { return await policies.current(); } catch { return undefined; }
}

/** Reads the stored decision, the version that scored it and the policy in force now. A read-only answer, never a change. */
export async function explainEvents(
  queue: { explain(query: EventExplainQuery): Promise<EventPriorityRecord[]> },
  policies: Pick<PriorityPolicyStore, 'current'>,
  query: EventExplainQuery,
  now: Date,
  schedule?: ProactiveSchedule,
  context?: PriorityServiceOptions['context'],
  promptAvailable?: () => Promise<boolean>,
): Promise<DecisionExplanation[]> {
  const records = await queue.explain(query);
  const current = records.length > 0 ? await readCurrent(policies) : undefined;
  // The SQL row is audit evidence. Only project a pending decision if the scorer could reuse it now.
  let prefix: string | undefined;
  if (current && context && records.some(record => !record.processedAt && record.priority?.contextHash?.startsWith('p0:'))) {
    const picture = await context(AbortSignal.timeout(5_000)).catch(() => undefined);
    if (picture && !picture.unavailable) prefix = rankingPrefix(picture);
  }
  const allowPrompt = promptAvailable && records.some(record => !record.processedAt && record.source === 'x' && record.kind === 'watch.matched')
    ? await promptAvailable().catch(() => false) : false;
  const explanations: DecisionExplanation[] = [];
  for (const record of records) {
    const state = stateOf(record);
    const waitedMinutes = Math.max(0, Math.round(((record.processedAt ?? now).getTime() - record.receivedAt.getTime()) / MINUTE_MS));
    const applicable = state !== 'waiting' || (record.priority && matchesRanking(prefix, record.priority) && !dueForRescore(record.priority, now));
    const effective = applicable && record.priority && current
      ? effectiveScore({ source: record.source, kind: record.kind, receivedAt: record.receivedAt,
        signals: { ...(record.subjectAt ? { subjectAt: record.subjectAt } : {}) }, priority: record.priority }, now, current)
      : null;
    const below = state === 'waiting' && effective !== null && current !== undefined && effective < current.floorScore;
    const candidate: CloseCandidate | undefined = applicable && record.priority ? {
      id: record.id, source: record.source, kind: record.kind, receivedAt: record.receivedAt,
      ...(record.occurredAt ? { occurredAt: record.occurredAt } : {}),
      signals: {
        ...(record.subjectAt ? { subjectAt: record.subjectAt } : {}),
        ...(record.ownerDirect === null ? {} : { ownerDirect: record.ownerDirect }),
        ...(record.importance ? { importance: record.importance } : {}),
      },
      priority: record.priority, ...(record.protected ? { priorityProtected: true } : {}),
      attempts: record.attempts, collapsedCount: record.collapsedCount,
    } : undefined;
    const block = below && current && candidate ? closeBlock(candidate, current, now, undefined, schedule) : undefined;
    const decision = state === 'waiting' && current && candidate && !(below && !block)
      ? wakeDecision(candidate, current, now, undefined, allowPrompt, true, schedule) : undefined;
    const step: NextStep | null = state !== 'waiting' || !current || !candidate ? null
      : below && !block ? 'close' : decision!.decision;
    const waitUntil = step !== 'wait' ? null : decision?.forcedAt ?? nextSlotAfter(now, schedule).at;
    const why = sentence(state, record, { effective, block, below, step, waitUntil, forced: decision?.forcedAt !== undefined });
    const diagnostic = classifyEventExplainQuietDiagnostic({ state, outcome: record.outcome, nextStep: step, why });
    explanations.push({
      id: record.id, source: record.source, kind: record.kind, receivedAt: record.receivedAt.toISOString(),
      state, outcome: record.outcome,
      score: record.priority?.score ?? null, importance: record.importance,
      effectiveScore: effective === null ? null : Math.round(effective),
      reasons: record.priority?.reasons ?? [],
      policyVersion: record.priority?.policyVersion ?? null,
      currentPolicyVersion: current?.version ?? null,
      method: record.priority?.method ?? null,
      waitedMinutes,
      lateMinutes: current && record.priority ? waitedMinutes - current.targetMinutes : null,
      collapsedCount: record.collapsedCount,
      collapsedInto: record.collapsedInto,
      wakeScore: current?.wakeScore ?? null,
      nextStep: step,
      waitUntil: waitUntil?.toISOString() ?? null,
      why,
      quietReason: diagnostic.quietReason,
      deliveryConfirmed: diagnostic.deliveryConfirmed,
    });
  }
  return explanations;
}

