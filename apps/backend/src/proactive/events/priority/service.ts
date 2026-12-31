import { randomUUID } from 'node:crypto';
import { canRunWithinBudget, judgmentSpend, releaseUnusedSpend } from '../../budget.js';
import { monthKey } from '../../time.js';
import type { BrainRoute } from '../../../pi/brain/route.js';
import type { ProactiveSpendStore } from '../../store.js';
import type { ProactiveSchedule } from '../../types.js';
import type { EventQueueStore, EventSettlement } from '../event-queue.js';
import type { QueuedEvent } from '../types.js';
import { reviewExhausted } from '../rules.js';
import { dueForRescore, matchesRanking, rankingPrefix, scoreStamp } from './stamp.js';
import { actByDeadline, planQueue, type QueuePlan, type WakeDecision } from './plan.js';
import { defaultPriorityPolicySettings, type PriorityPolicy, type PriorityPolicyStore } from './policy.js';
import { buildScoreInput, clampScore, fallbackScore, signatureOf, type FallbackWeights } from './scoring.js';
import {
  modelReasonCodes, type EventPriority, type PriorityReason, type PriorityScorer, type ScoreInput, type ScorerAnswer,
  type EventSignals, type TrackRecord,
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
const DAY_MS = 24 * 60 * 60_000;
const MAX_REASONS = 3;

type ScreeningQueue = Pick<EventQueueStore, 'peekWindow' | 'sourceReferences' | 'invalidateImportance' | 'recordScores' | 'outcomeStats' | 'settle'>;
type SpendRecord = Parameters<ProactiveSpendStore['record']>[0];

export interface RankingContext {
  readonly text: string;
  readonly fingerprint?: string;
  readonly defer?: boolean;
  readonly receipt?: 'x:chat_saved' | 'x:inbox_only';
  readonly unavailable?: boolean;
  readonly related: (event: QueuedEvent) => number[];
  /** A source turned off after enqueue. The runner settles these rows without sending content to the scorer. */
  readonly sourceEnabled?: (event: QueuedEvent) => boolean;
}

export type SourceInput = {
  readonly fingerprint?: string | undefined;
  /** Current, attributable event detail for both the scorer and the wake. */
  readonly detail?: QueuedEvent['detail'];
  readonly importance?: EventSignals['importance'];
  /** Short-lived evidence used only for the existing scorer call, never put on the event. */
  readonly content?: string | undefined;
  readonly defer?: boolean;
  readonly receipt?: 'x:chat_saved' | 'x:inbox_only';
  readonly unavailable?: 'source disabled' | 'source changed' | 'unread:text_unavailable';
};

/** Project the one verified supplier into PI's ordinary event shape. Live X text stays scorer-only. */
export function projectSource(event: QueuedEvent, input: SourceInput | undefined): QueuedEvent {
  if (!input?.importance) return event;
  const changed = input.importance !== event.signals?.importance ||
    (input.fingerprint !== undefined && input.fingerprint !== event.detail.scoreSource);
  return { ...event, detail: input.detail ?? event.detail, signals: { ...event.signals, importance: input.importance },
    priority: changed ? undefined : event.priority };
}

export interface PriorityServiceOptions {
  /** Read current importance and live evidence without copying transient content onto the queue. */
  readonly sourceInputs?: ((events: readonly Pick<QueuedEvent, 'id' | 'source' | 'kind' | 'detail'>[], metadataOnly?: boolean) => Promise<Map<string, SourceInput>>) | undefined;
  readonly context?: ((signal: AbortSignal) => Promise<RankingContext>) | undefined;
  readonly queue: ScreeningQueue;
  readonly policies: PriorityPolicyStore;
  readonly scorer: PriorityScorer;
  /**
   * PI's own scorer for the background route, on `model()`. Without it direct screening orders by general signals, closes
   * nothing and leaves the judgment to the wake.
   */
  readonly pi?: { readonly model: () => string | undefined; readonly scorer: PriorityScorer } | undefined;
  readonly spend: Pick<ProactiveSpendStore, 'monthTotal' | 'record' | 'reserveSpend' | 'releaseSpend'>;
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
  /** The route being screened for. On `direct` only PI's own scorer runs and only its own below-floor score closes. */
  readonly route?: BrainRoute | undefined;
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
  /** By when each open event that concerns the owner must have had PI's attention, whatever it scored. */
  readonly actBy: ReadonlyMap<string, Date>;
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
  /** Per scorer, so a failing background model never holds back the legacy one after a rollback, or the reverse. */
  const blockedUntil = new Map<PriorityScorer, number>();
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
  async function persist(scores: Parameters<ScreeningQueue['recordScores']>[0], at: Date): Promise<Set<string>> {
    if (scores.length === 0) return new Set();
    try { await queue.recordScores(scores); } catch {
      log('warn', { event: 'pi.priority', reason: 'scores_not_saved', count: scores.length, at: at.toISOString() });
      return new Set(scores.map(({ id }) => id));
    }
    return new Set();
  }

  async function scoreBatch(
    active: PriorityScorer | undefined,
    batch: readonly Pending[],
    policy: PriorityPolicy,
    context: string,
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
    if (!active || now.getTime() < (blockedUntil.get(active) ?? 0)) return fallbackAll('scorer_unavailable');
    // Unrecorded spend means the cap cannot be trusted, so the model is not called until it is stored.
    if (!(await flushSpend())) {
      log('warn', { event: 'pi.priority', reason: 'spend_not_recorded' });
      return fallbackAll('scorer_unavailable');
    }
    const month = monthKey(now);
    let spent: number;
    try { spent = await spend.monthTotal(month); } catch { return fallbackAll('scorer_unavailable'); }
    const request = { context, inputs: batch.map(({ input }) => input) };
    const prepared = active.prepare?.(request);
    const amount = prepared?.amount ?? active.worstCaseDkk(batch.length, context);
    if (!canRunWithinBudget(budgetDkk, spent, amount)) return fallbackAll('budget_cap');
    const runId = newRunId();
    if (spend.reserveSpend) {
      try {
        if (!await spend.reserveSpend({ runId, month, kind: 'scoring', createdAt: now, amount, limit: budgetDkk })) {
          return fallbackAll('budget_cap');
        }
      } catch {
        await releaseUnusedSpend(spend, runId).catch(() => undefined);
        return fallbackAll('scorer_unavailable');
      }
    }

    const timeout = AbortSignal.timeout(Math.max(1, Math.min(SCORER_TIMEOUT_MS, timeoutMs)));
    if (signal.aborted) {
      await releaseUnusedSpend(spend, runId).catch(() => log('warn', { event: 'pi.priority', reason: 'spend_not_recorded' }));
      signal.throwIfAborted();
    }
    let answer: ScorerAnswer;
    try {
      const deadline = AbortSignal.any([signal, timeout]);
      answer = await (prepared ? prepared.score(deadline) : active.score(request, deadline));
    } catch {
      // An implementation throwing without dispatch evidence cannot prove a free call.
      answer = { scores: [], failure: 'unavailable', usageUnknown: true };
    }
    if (answer.usage) {
      unflushed.push({
        runId, month, inputTokens: answer.usage.inputTokens, outputTokens: answer.usage.outputTokens,
        ...(answer.usage.cache ? { cache: answer.usage.cache } : {}),
        ...(answer.usage.estimatedInput ? { estimatedInput: true } : {}),
        ...judgmentSpend(answer.usage),
        createdAt: now, kind: 'scoring',
      });
      // The answer was paid for, so it is used; the next batch waits until the spend is stored.
      if (!(await flushSpend())) log('warn', { event: 'pi.priority', reason: 'spend_not_recorded' });
    } else if (answer.usageUnknown) {
      // Keep the unpriced reservation for reconciliation. It is not reported usage.
      log('warn', { event: 'pi.priority', reason: 'spend_not_recorded' });
    } else {
      await releaseUnusedSpend(spend, runId).catch(() => log('warn', { event: 'pi.priority', reason: 'spend_not_recorded' }));
    }
    signal.throwIfAborted();
    const byRef = new Map(answer.scores.map((entry) => [entry.ref, entry]));
    const answered = batch.map((_, ref) => {
      const entry = byRef.get(ref);
      return entry ? usableAnswer(entry, batch.length) : undefined;
    });
    // A failed call, an empty answer and an answer with nothing usable in it all back off, so no retry loop can drain the cap.
    if (answer.failure || !answered.some(Boolean)) {
      blockedUntil.set(active, now.getTime() + SCORER_BACKOFF_MS);
      log('warn', { event: 'pi.priority', reason: 'scorer_failed',
        failure: answer.failureDetail ?? answer.failure ?? (answer.scores.length === 0 ? 'empty' : 'unusable') });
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
    sources: ReadonlyMap<string, SourceInput>,
    policy: PriorityPolicy,
    picture: RankingContext,
    prefix: string,
    startedAt: number,
    { now, budgetDkk, signal, route }: ScreenInput,
  ) {
    const active = route === 'direct' ? options.pi?.scorer : scorer;
    const current = (p: EventPriority) => matchesRanking(prefix, p);
    const needsScore = window.filter(({ priority }) => !priority || !current(priority) || dueForRescore(priority, now));
    const updated = new Map<string, EventPriority>();
    const pending = needsScore.slice(0, MAX_SCORED_PER_SCREEN);
    let model = 0;
    let ratedHistory = 0;
    let fallback = 0;
    if (pending.length > 0) {
      let history: ReadonlyMap<string, TrackRecord> = new Map();
      try { history = await queue.outcomeStats(new Date(now.getTime() - policy.historyDays * DAY_MS), route); } catch {
        log('warn', { event: 'pi.priority', reason: 'history_unreadable' });
      }
      const inputs: Pending[] = pending.map((event, index) => {
        const input = buildScoreInput(event, index, now, history.get(signatureOf(event)));
        const content = sources.get(event.id)?.content ?? input.content;
        const related = picture.related(event);
        return { event, input: { ...input, content, ...(related?.length ? { related: related.slice(0, 8) } : {}) } };
      });
      for (let start = 0; start < inputs.length; start += SCORE_BATCH_SIZE) {
        signal.throwIfAborted();
        const remaining = maxScreenMs - (clock() - startedAt);
        // Out of time: what is left stays unscored and is picked up first on the next tick.
        if (remaining < MIN_BATCH_WINDOW_MS) break;
        const batch = inputs.slice(start, start + SCORE_BATCH_SIZE)
          .map(({ event, input }, index) => ({ event, input: { ...input, ref: index } }));
        const result = await scoreBatch(active, batch, policy, picture.text, now, budgetDkk, signal, remaining);
        if (route === 'direct') {
          for (const { event, input } of batch) {
            if (input.history && (input.history.useful || input.history.wrong) &&
                result.priorities.get(event.id)?.method === 'model') ratedHistory += 1;
          }
        }
        for (const [id, priority] of result.priorities) {
          updated.set(id, { ...priority, contextHash: scoreStamp(prefix, priority) });
        }
        model += result.model;
        fallback += batch.length - result.model;
      }
    }
    const unsaved = await persist([...updated].map(([id, priority]) => ({ id, priority, importance: sources.get(id)?.importance, fingerprint: sources.get(id)?.fingerprint })), now);
    // Never close on an obsolete picture while a rescore is pending.
    const events = window
      .filter((event) => (event.priority && current(event.priority)) || updated.has(event.id))
      .map((event) => updated.has(event.id) ? { ...event, priority: updated.get(event.id)! } : event);
    return { events, model, fallback, unsaved, ratedHistory };
  }

  return {
    async screen(input: ScreenInput): Promise<ScreenResult> {
      const { now, limit, signal } = input;
      // Screening only reads these rows: another worker may claim one before it is closed, and then it keeps it.
      const closeUnheld = (settlements: readonly EventSettlement[]) =>
        queue.settle(settlements, now, new Map(settlements.map(({ id }) => [id, null])));
      const stored = await readPolicy();
      // Without a readable policy the built-in numbers order the queue and nothing is scored, closed or folded.
      const policy = stored ?? { ...defaultPriorityPolicySettings(), version: 0, updatedAt: now };
      // Never use an old score to choose the window. Only a full window needs a second, context-aware read.
      let due = await queue.peekWindow(now, SCREEN_WINDOW, policy, null);
      const startedAt = clock();
      let picture: RankingContext | undefined;
      if (stored && due.length) {
        try {
          picture = options.context ? await options.context(signal) : { text: '', related: () => [] };
          if (picture.unavailable) picture = undefined;
        } catch { signal.throwIfAborted(); }
        if (!picture) log('warn', { event: 'pi.priority', reason: 'context_unavailable' });
      }
      // The marker excludes both legacy hex stamps and unstamped rows, even with no personal context. Scores from one route and
      // model never stand for another, so a switch or a rollback rescores what is waiting.
      const direct = input.route === 'direct';
      const prefix = picture && rankingPrefix(direct
        ? { text: picture.text, fingerprint: `${picture.fingerprint ?? picture.text}\0direct\0${options.pi?.model() ?? ''}` }
        : picture);
      if (due.length === SCREEN_WINDOW) {
        // Only a full window can hide an edited source. Read references without summaries or evidence,
        // invalidate changed stamps, then let the existing claim order select the bounded batch.
        if (options.sourceInputs) {
          const references = await queue.sourceReferences(now);
          const current = await options.sourceInputs(references, true);
          const changes = references.flatMap(({ id, signals, detail }) => {
            const source = current.get(id);
            const importance = source?.importance;
            const changed = detail.scored && source?.fingerprint && source.fingerprint !== detail.scoreSource;
            return importance && (importance !== signals?.importance || changed) ? [{ id, importance }] : [];
          });
          if (changes.length) await queue.invalidateImportance(changes);
        }
        due = await queue.peekWindow(now, SCREEN_WINDOW, policy, prefix ?? null);
      }
      const sources = (due.length && options.sourceInputs) ? await options.sourceInputs(due) : new Map<string, SourceInput>();
      const unavailable: { id: string; outcome: string }[] = [];
      // Recovery and server-only settlement need no score. Do not pass an old urgency reason to admission.
      const fixed: QueuedEvent[] = [];
      const window: QueuedEvent[] = [];
      const delivered: { id: string; outcome: string }[] = [];
      let deferredReads = 0;
      for (const event of due) {
        const source = sources.get(event.id);
        if (source?.defer) { deferredReads++; continue; }
        if (source?.unavailable && !(source.unavailable === 'unread:text_unavailable' && event.heldOutreach)) {
          unavailable.push({ id: event.id, outcome: source.unavailable });
          continue;
        }
        // SQL reconciliation preserves the original due instant as occurredAt but can omit
        // the in-memory producer's signals. A retry can move notBeforeAt, never the promise.
        const change = direct && event.source === 'followup' && event.kind === 'commitment.due' && !event.signals?.subjectAt
          ? { ...event, signals: { ownerDirect: true, ...event.signals, subjectAt: event.occurredAt } } : event;
        const current = projectSource(change, source);
        if (event.kind === 'action.resume' || reviewExhausted(event, now) || picture?.sourceEnabled?.(current) === false) {
          fixed.push({ ...current, priority: undefined });
        } else if (direct && source?.receipt) {
          // Already delivered, so there is nothing to judge: closed without paying for a score.
          delivered.push({ id: event.id, outcome: source.receipt });
        } else window.push(current);
      }
      if (unavailable.length) {
        await closeUnheld(unavailable);
        log('info', { event: 'pi.priority', reason: 'source_unavailable', count: unavailable.length });
      }
      if (delivered.length) await closeUnheld(delivered);
      if (window.length === 0) {
        return {
          ordered: fixed.slice(0, limit), decisions: new Map(), wake: fixed.length, wait: 0, nextForcedAt: null, actBy: new Map(),
          closed: 0, collapsed: 0, held: 0, deferred: deferredReads, scoredByModel: 0, scoredByFallback: 0, policyVersion: policy.version,
        };
      }
      // An outage cannot make an old score order, delay, fold or close an event. Plan from neutral signals
      // without overwriting audit data or spending on a temporary context.
      const scored = picture && prefix
        ? await withScores(window, sources, policy, picture, prefix, startedAt, input)
        : { events: window.map(event => ({ ...event, priority: undefined })), model: 0, fallback: window.length, ratedHistory: 0, unsaved: new Set<string>() };
      signal.throwIfAborted();
      // Score a direct receipt once for the audit trail. It has already been delivered and needs no turn.
      const receipts: { id: string; outcome: string }[] = [];
      const plannable = scored.events.filter(({ id }) => {
        const outcome = sources.get(id)?.receipt;
        if (outcome) receipts.push({ id, outcome });
        return !outcome;
      });
      if (receipts.length) await closeUnheld(receipts);
      const deferred = deferredReads + window.length - scored.events.length;
      const allowWait = Boolean(picture);
      const allowXWatchPromptWake = input.allowXWatchPromptWake === true;
      let plan: QueuePlan = planQueue(plannable, policy, now, {
        allowClose: Boolean(picture), allowWait, allowXWatchPromptWake, unsaved: scored.unsaved, judgedOnly: direct,
        ...(input.schedule ? { schedule: input.schedule } : {}),
      });
      let held = 0;
      if (stored && plan.closed.length + plan.collapsed.length > 0) {
        let available: boolean;
        try { available = await input.turnsAvailable(); } catch { available = false; }
        if (!available) {
          held = plan.closed.length + plan.collapsed.length;
          plan = planQueue(plannable, policy, now, {
            allowClose: false, allowWait, allowXWatchPromptWake, unsaved: scored.unsaved, judgedOnly: direct,
            ...(input.schedule ? { schedule: input.schedule } : {}),
          });
        }
      }
      const settlements = [
        ...plan.closed.map(({ id, outcome }) => ({ id, outcome, reopenable: !sources.has(id) })),
        ...plan.collapsed.map(({ id, outcome, leadId, weight }) => ({
          id, outcome, collapsedInto: leadId, collapsedCount: weight,
        })),
      ];
      let closed = plan.closed.length;
      let collapsed = plan.collapsed.length;
      if (settlements.length > 0) {
        try { await closeUnheld(settlements); } catch {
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
          ...(direct ? { ratedHistory: scored.ratedHistory } : {}),
        });
      }
      const taken = new Set([...plan.ordered.filter(({ id }) => plan.decisions.get(id)?.decision !== 'wait'), ...waits]
        .slice(0, limit).map(({ id }) => id));
      return {
        ordered: [...fixed, ...plan.ordered.filter(({ id }) => taken.has(id))].slice(0, limit), decisions: plan.decisions, wake, wait: waits.length,
        nextForcedAt: forced.length > 0 ? new Date(Math.min(...forced)) : null,
        actBy: new Map(plan.ordered.flatMap((event): [string, Date][] => {
          const by = actByDeadline(event, policy);
          return by ? [[event.id, by]] : [];
        })),
        closed, collapsed, held, deferred,
        scoredByModel: scored.model, scoredByFallback: scored.fallback, policyVersion: policy.version,
      };
    },
  };
}

export type PriorityService = ReturnType<typeof createPriorityService>;
