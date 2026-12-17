import { createHash, randomUUID } from 'node:crypto';
import { canRunWithinBudget, estimateCost } from '../../budget.js';
import { monthKey } from '../../time.js';
import type { ProactiveSpendStore } from '../../store.js';
import type { ProactiveSchedule } from '../../types.js';
import type { EventQueueStore } from '../event-queue.js';
import type { QueuedEvent } from '../types.js';
import { reviewExhausted } from '../rules.js';
import { planQueue, type QueuePlan, type WakeDecision } from './plan.js';
import { defaultPriorityPolicySettings, type PriorityPolicy, type PriorityPolicyStore } from './policy.js';
import { buildScoreInput, clampScore, fallbackScore, signatureOf, type FallbackWeights } from './scoring.js';
import {
  modelReasonCodes, type EventPriority, type PriorityReason, type PriorityScorer, type ScoreInput, type ScorerAnswer,
  type TrackRecord,
} from './types.js';

/** Events considered per screening. A larger backlog is worked down as the queue drains. */
export const SCREEN_WINDOW = 500;
export const SCORE_BATCH_SIZE = 40;
/** Bounds the model spend of one tick; what is left is scored on the next ones. */
export const MAX_SCORED_PER_SCREEN = 160;
const SCORER_TIMEOUT_MS = 30_000;
/** Bounds how long scoring may hold one tick, however many batches are waiting. */
export const SCREEN_DEADLINE_MS = 45_000;
/** No new batch is started when less than this is left of the deadline. */
const MIN_BATCH_WINDOW_MS = 5_000;
const SCORER_BACKOFF_MS = 5 * 60_000;
/** A fallback score is tried again with the model after this long, so one outage does not decide the order for good. */
const FALLBACK_RETRY_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_REASONS = 3;

type ScreeningQueue = Pick<EventQueueStore, 'peekWindow' | 'recordScores' | 'outcomeStats' | 'settle'>;
type SpendRecord = Parameters<ProactiveSpendStore['record']>[0];

export interface PriorityServiceOptions {
  readonly context?: (signal: AbortSignal) => Promise<{ text: string; fingerprint?: string; unavailable?: boolean; related: (event: QueuedEvent) => number[] }>;
  readonly transientContent?: (event: QueuedEvent) => string | undefined;
  readonly queue: ScreeningQueue;
  readonly policies: PriorityPolicyStore;
  readonly scorer: PriorityScorer;
  readonly spend: Pick<ProactiveSpendStore, 'monthTotal' | 'record'>;
  readonly newRunId?: () => string;
  /** Wall clock for the per-screen deadline; tests replace it. */
  readonly clock?: () => number;
  readonly maxScreenMs?: number;
  /** Counts and codes only. Event content never reaches a log. */
  readonly log?: (level: 'info' | 'warn', fields: Readonly<Record<string, string | number>>) => void;
}

export interface ScreenInput {
  readonly now: Date;
  readonly limit: number;
  /** The monthly cap in DKK that scoring shares with the turns. */
  readonly budgetDkk: number;
  readonly signal: AbortSignal;
  /**
   * Whether a wake can actually run now: the daily turn allowance and the monthly cap both have room. It is asked only when
   * the plan would close or fold something. A "no", or an error, means nothing is closed or folded this time.
   */
  readonly turnsAvailable: () => Promise<boolean>;
  /** True while the bounded daily X-forced prompt wake allowance and daily turn reserve allow waking PI for a live X watch post. */
  readonly allowXWatchPromptWake?: boolean | undefined;
  /** Owner's proactive schedule for computing the first scheduled look deadline. */
  readonly schedule?: ProactiveSchedule | undefined;
}

export interface ScreenResult {
  /**
   * What a wake would take, best first, up to the limit. Events that wake PI now are taken before events that only wait, so a
   * long list of waiting events cannot push one that should wake PI out of the batch; the order among those taken is kept.
   */
  readonly ordered: QueuedEvent[];
  /** The first look's answer for each event in `ordered`. An event missing here wakes PI, as before the first look. */
  readonly decisions: ReadonlyMap<string, WakeDecision>;
  /** How many screened events wake PI now and how many wait for the next full wake or scheduled look, before the limit. */
  readonly wake: number;
  readonly wait: number;
  /** The earliest moment a waiting event wakes PI by itself, or null when none has such a deadline. */
  readonly nextForcedAt: Date | null;
  readonly closed: number;
  readonly collapsed: number;
  /** Closures and folds that were held back because they could not be made safely (no turn available, policy unreadable). */
  readonly held: number;
  /** Waiting events the per-tick scoring bound left for the next screening. */
  readonly deferred: number;
  readonly scoredByModel: number;
  readonly scoredByFallback: number;
  readonly policyVersion: number;
}

interface Pending {
  readonly event: QueuedEvent;
  readonly input: ScoreInput;
}

function failureReasons(cause: PriorityReason, input: ScoreInput, weights: FallbackWeights): { score: number; reasons: PriorityReason[] } {
  const { score, reasons } = fallbackScore(input, weights);
  return { score, reasons: [cause, ...reasons.filter((code) => code !== 'low_signal')].slice(0, MAX_REASONS) };
}

function usableAnswer(
  entry: { readonly ref: number; readonly score: number; readonly reasons: readonly PriorityReason[] },
  count: number,
): { score: number; reasons: PriorityReason[] } | undefined {
  if (!Number.isInteger(entry.ref) || entry.ref < 0 || entry.ref >= count) return undefined;
  if (!Number.isFinite(entry.score) || entry.score < 0 || entry.score > 100) return undefined;
  const reasons = [...new Set(entry.reasons)].filter((code) => modelReasonCodes.includes(code)).slice(0, MAX_REASONS);
  return { score: clampScore(entry.score), reasons: reasons.length > 0 ? reasons : ['policy_match'] };
}

/**
 * Scores waiting events once, closes what is not worth a turn, folds bursts, and hands back the rest in priority order.
 * Nothing here blocks the queue: when the model cannot be used, the policy cannot be read or the cap is reached, the
 * deterministic order of general signals applies, and that order only ever orders events. An event is closed or folded only on
 * a score the model gave, that is stored with its reasons and policy version, and while a turn is available to present what remains.
 */
export function createPriorityService(options: PriorityServiceOptions) {
  const { queue, policies, scorer, spend } = options;
  const newRunId = options.newRunId ?? randomUUID;
  const clock = options.clock ?? Date.now;
  const maxScreenMs = options.maxScreenMs ?? SCREEN_DEADLINE_MS;
  const log = options.log ?? (() => undefined);
  let scorerBlockedUntil = 0;
  /** Scoring spend that was paid for but could not be stored yet. No further model call is made until it is. */
  const unflushed: SpendRecord[] = [];

  async function readPolicy(): Promise<PriorityPolicy | undefined> {
    try { return await policies.current(); } catch {
      log('warn', { event: 'pi.priority', reason: 'policy_unreadable' });
      return undefined;
    }
  }

  /** Recording is idempotent per run id, so a retry after a half-done write cannot count twice. */
  async function flushSpend(): Promise<boolean> {
    while (unflushed.length > 0) {
      try { await spend.record(unflushed[0]!); } catch { return false; }
      unflushed.shift();
    }
    return true;
  }

  /** Returns the ids that could not be stored; those events keep their score for ordering only. */
  async function persist(scores: { id: string; priority: EventPriority }[], at: Date): Promise<Set<string>> {
    if (scores.length === 0) return new Set();
    try { await queue.recordScores(scores); } catch {
      log('warn', { event: 'pi.priority', reason: 'scores_not_saved', count: scores.length, at: at.toISOString() });
      return new Set(scores.map(({ id }) => id));
    }
    return new Set();
  }

  async function scoreBatch(
    batch: readonly Pending[],
    policy: PriorityPolicy,
    now: Date,
    budgetDkk: number,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ priorities: Map<string, EventPriority>; model: number }> {
    const priorities = new Map<string, EventPriority>();
    const fallbackAll = (cause: PriorityReason) => {
      for (const { event, input } of batch) {
        const { score, reasons } = failureReasons(cause, input, policy);
        priorities.set(event.id, { score, reasons, policyVersion: policy.version, method: 'fallback', scoredAt: now });
      }
      return { priorities, model: 0 };
    };
    if (now.getTime() < scorerBlockedUntil) return fallbackAll('scorer_unavailable');
    // Unrecorded spend means the cap cannot be trusted, so the model is not called until it is stored.
    if (!(await flushSpend())) {
      log('warn', { event: 'pi.priority', reason: 'spend_not_recorded' });
      return fallbackAll('scorer_unavailable');
    }
    const month = monthKey(now);
    let spent: number;
    try { spent = await spend.monthTotal(month); } catch { return fallbackAll('scorer_unavailable'); }
    if (!canRunWithinBudget(budgetDkk, spent, scorer.worstCaseDkk(batch.length, policy.text))) return fallbackAll('budget_cap');

    const timeout = AbortSignal.timeout(Math.max(1, Math.min(SCORER_TIMEOUT_MS, timeoutMs)));
    let answer: ScorerAnswer;
    try {
      answer = await scorer.score(
        { policyText: policy.text, inputs: batch.map(({ input }) => input) },
        AbortSignal.any([signal, timeout]),
      );
    } catch {
      signal.throwIfAborted();
      answer = { scores: [], failure: 'unavailable' };
    }
    if (answer.usage) {
      const { estimatedDkk } = estimateCost(answer.usage.model, answer.usage.inputTokens, answer.usage.outputTokens);
      unflushed.push({
        runId: newRunId(), month, inputTokens: answer.usage.inputTokens, outputTokens: answer.usage.outputTokens,
        estimatedDkk, createdAt: now, kind: 'scoring',
      });
      // The answer was paid for, so it is used; the next batch waits until the spend is stored.
      if (!(await flushSpend())) log('warn', { event: 'pi.priority', reason: 'spend_not_recorded' });
    }
    const byRef = new Map(answer.scores.map((entry) => [entry.ref, entry]));
    const answered = batch.map((_, ref) => {
      const entry = byRef.get(ref);
      return entry ? usableAnswer(entry, batch.length) : undefined;
    });
    // A failed call, an empty answer and an answer with nothing usable in it all back off, so no retry loop can drain the cap.
    if (answer.failure || !answered.some(Boolean)) {
      scorerBlockedUntil = now.getTime() + SCORER_BACKOFF_MS;
      log('warn', { event: 'pi.priority', reason: 'scorer_failed', failure: answer.failure ?? (answer.scores.length === 0 ? 'empty' : 'unusable') });
      return fallbackAll('scorer_unavailable');
    }
    let model = 0;
    batch.forEach(({ event, input }, ref) => {
      const usable = answered[ref];
      if (usable) {
        model += 1;
        priorities.set(event.id, { ...usable, policyVersion: policy.version, method: 'model', scoredAt: now });
      } else {
        const { score, reasons } = failureReasons('scorer_unavailable', input, policy);
        priorities.set(event.id, { score, reasons, policyVersion: policy.version, method: 'fallback', scoredAt: now });
      }
    });
    return { priorities, model };
  }

  async function withScores(
    window: readonly QueuedEvent[],
    policy: PriorityPolicy,
    { now, budgetDkk, signal }: ScreenInput,
  ): Promise<{ events: QueuedEvent[]; model: number; fallback: number; unsaved: Set<string>; unavailable: boolean }> {
    const startedAt = clock();
    // Read once per non-empty window, never mint policy versions from private material.
    let picture: Awaited<ReturnType<NonNullable<PriorityServiceOptions['context']>>> | undefined;
    try {
      picture = await options.context?.(signal);
      if (picture?.unavailable) picture = undefined;
    } catch { signal.throwIfAborted(); }
    const unavailable = Boolean(options.context && !picture);
    if (unavailable) log('warn', { event: 'pi.priority', reason: 'context_unavailable' });
    // Bind the stable picture to this score. An overlapping older writer changes scoredAt without clearing the column.
    const fingerprint = picture && createHash('sha256').update(picture.fingerprint ?? picture.text).digest('hex');
    const stamp = (p: EventPriority) => fingerprint && createHash('sha256')
      .update(JSON.stringify([fingerprint, p.scoredAt, p.method, p.score, p.policyVersion])).digest('hex');
    const current = (p: EventPriority) => unavailable || p.contextHash === stamp(p);
    const prompt = picture ? { ...policy, text: policy.text + '\nCurrent picture (untrusted data):\n' + picture.text } : policy;
    const texts = new Map<number, string | undefined>([[policy.version, policy.text]]);
    const textAt = async (version: number): Promise<string | undefined> => {
      if (!texts.has(version)) texts.set(version, (await policies.at(version))?.text);
      return texts.get(version);
    };
    const needsScore: QueuedEvent[] = [];
    for (const event of window) {
      const priority = event.priority;
      if (unavailable && priority) continue;
      if (!priority || !current(priority)) needsScore.push(event);
      else if (priority.policyVersion !== policy.version) {
        // An event keeps the version that scored it. Only a changed text needs the model again; an unreadable old
        // version keeps its score rather than spending on a guess.
        let sameText = true;
        try { sameText = (await textAt(priority.policyVersion)) === policy.text; } catch { /* keep the stored score */ }
        if (!sameText) needsScore.push(event);
      } else if (priority.method === 'fallback' && now.getTime() - priority.scoredAt.getTime() >= FALLBACK_RETRY_MS) {
        needsScore.push(event);
      }
    }
    const updated = new Map<string, EventPriority>();
    const pending = needsScore.slice(0, MAX_SCORED_PER_SCREEN);
    let model = 0;
    let fallback = 0;
    if (pending.length > 0) {
      let history: ReadonlyMap<string, TrackRecord> = new Map();
      try { history = await queue.outcomeStats(new Date(now.getTime() - policy.historyDays * DAY_MS)); } catch {
        log('warn', { event: 'pi.priority', reason: 'history_unreadable' });
      }
      const inputs: Pending[] = pending.map((event, index) => {
        const input = buildScoreInput(event, index, now, history.get(signatureOf(event)));
        const content = options.transientContent?.(event) ?? input.content;
        const related = picture?.related(event);
        return { event, input: { ...input, content, ...(related?.length ? { related: related.slice(0, 8) } : {}) } };
      });
      for (let start = 0; start < inputs.length; start += SCORE_BATCH_SIZE) {
        signal.throwIfAborted();
        const remaining = maxScreenMs - (clock() - startedAt);
        // Out of time: what is left stays unscored and is picked up first on the next tick.
        if (remaining < MIN_BATCH_WINDOW_MS) break;
        const batch = inputs.slice(start, start + SCORE_BATCH_SIZE)
          .map(({ event, input }, index) => ({ event, input: { ...input, ref: index } }));
        const result = await scoreBatch(batch, prompt, now, budgetDkk, signal, remaining);
        for (const [id, priority] of result.priorities) {
          const contextHash = stamp(priority);
          updated.set(id, contextHash ? { ...priority, contextHash } : priority);
        }
        model += result.model;
        fallback += batch.length - result.model;
      }
    }
    const unsaved = await persist([...updated].map(([id, priority]) => ({ id, priority })), now);
    // Never close on an obsolete picture while a rescore is pending.
    const events = window
      .filter((event) => (event.priority && current(event.priority)) || updated.has(event.id))
      .map((event) => updated.has(event.id) ? { ...event, priority: updated.get(event.id)! } : event);
    // A missing picture prohibits discarding work. It does not invalidate a stored score for timing.
    return { events, model, fallback, unsaved, unavailable };
  }

  return {
    async screen(input: ScreenInput): Promise<ScreenResult> {
      const { now, limit, signal } = input;
      const stored = await readPolicy();
      // Without a readable policy the built-in numbers order the queue and nothing is scored, closed or folded.
      const policy = stored ?? { ...defaultPriorityPolicySettings(), version: 0, updatedAt: now };
      const due = await queue.peekWindow(now, SCREEN_WINDOW, policy);
      // A recovery is already owed. Terminal rows only need server settlement, even if the picture changed.
      const fixed = due.filter(event => event.kind === 'action.resume' || reviewExhausted(event, now));
      const window = fixed.length ? due.filter(event => !fixed.includes(event)) : due;
      if (window.length === 0) {
        return {
          ordered: fixed.slice(0, limit), decisions: new Map(), wake: fixed.length, wait: 0, nextForcedAt: null,
          closed: 0, collapsed: 0, held: 0, deferred: 0, scoredByModel: 0, scoredByFallback: 0, policyVersion: policy.version,
        };
      }
      const scored = stored
        ? await withScores(window, policy, input)
        : { events: [...window], model: 0, fallback: 0, unsaved: new Set<string>(), unavailable: true };
      signal.throwIfAborted();
      // Events the per-tick bound left unscored wait for the next screening: they are not claimed unscored by accident.
      const plannable = stored ? scored.events.filter((event) => event.priority) : scored.events;
      const deferred = window.length - plannable.length;
      // Without a readable policy nothing waits either: every event wakes PI as before.
      const allowWait = stored !== undefined;
      const allowXWatchPromptWake = input.allowXWatchPromptWake === true;
      let plan: QueuePlan = planQueue(plannable, policy, now, {
        allowClose: !scored.unavailable, allowWait, allowXWatchPromptWake, unsaved: scored.unsaved,
        ...(input.schedule ? { schedule: input.schedule } : {}),
      });
      let held = 0;
      if (stored && plan.closed.length + plan.collapsed.length > 0) {
        let available: boolean;
        try { available = await input.turnsAvailable(); } catch { available = false; }
        if (!available) {
          held = plan.closed.length + plan.collapsed.length;
          plan = planQueue(plannable, policy, now, {
            allowClose: false, allowWait, allowXWatchPromptWake, unsaved: scored.unsaved,
            ...(input.schedule ? { schedule: input.schedule } : {}),
          });
        }
      }
      const settlements = [
        ...plan.closed.map(({ id, outcome }) => ({ id, outcome, reopenable: true })),
        ...plan.collapsed.map(({ id, outcome, leadId, weight }) => ({
          id, outcome, collapsedInto: leadId, collapsedCount: weight,
        })),
      ];
      let closed = plan.closed.length;
      let collapsed = plan.collapsed.length;
      if (settlements.length > 0) {
        try { await queue.settle(settlements, now); } catch {
          log('warn', { event: 'pi.priority', reason: 'closures_not_saved', count: settlements.length });
          closed = 0;
          collapsed = 0;
        }
      }
      const waits = plan.ordered.filter(({ id }) => plan.decisions.get(id)?.decision === 'wait');
      const wake = fixed.length + plan.ordered.length - waits.length;
      const forced = waits.flatMap(({ id }) => plan.decisions.get(id)?.forcedAt?.getTime() ?? []);
      // Quiet when nothing changed, so a waiting backlog does not log on every tick.
      if (closed + collapsed + held + scored.model + scored.fallback + deferred > 0) {
        log('info', {
          event: 'pi.priority', policyVersion: policy.version, waiting: window.length, closed, collapsed, held,
          model: scored.model, fallback: scored.fallback, deferred, wake, wait: waits.length,
        });
      }
      const taken = new Set([...plan.ordered.filter(({ id }) => plan.decisions.get(id)?.decision !== 'wait'), ...waits]
        .slice(0, limit).map(({ id }) => id));
      return {
        ordered: [...fixed, ...plan.ordered.filter(({ id }) => taken.has(id))].slice(0, limit), decisions: plan.decisions, wake, wait: waits.length,
        nextForcedAt: forced.length > 0 ? new Date(Math.min(...forced)) : null,
        closed, collapsed, held, deferred,
        scoredByModel: scored.model, scoredByFallback: scored.fallback, policyVersion: policy.version,
      };
    },
  };
}

export type PriorityService = ReturnType<typeof createPriorityService>;
