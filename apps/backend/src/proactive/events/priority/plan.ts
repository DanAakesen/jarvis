import { LIVE_X_TEXT_LIFETIME_MS } from '../../x-live-context.js';
import { MIN_WAKE_GAP_MS, outsideMorningGuard } from '../../../pi/activation-slots.js';
import { MAX_EVENT_ATTEMPTS } from '../rules.js';
import { nextSlotAfter } from '../../time.js';
import type { ProactiveSchedule } from '../../types.js';
import { compareEventsForClaim, isOwnerEvent, isPromptXWatchEvent, type QueuedEvent } from '../types.js';
import type { PriorityPolicySettings } from './policy.js';
import { buildScoreInput, effectiveScore, fallbackScore, pastForMinutes, signatureOf } from './scoring.js';
import { collapsedOutcome, PRIORITY_FLOOR_OUTCOME } from './types.js';

export type PlanPolicy = Omit<PriorityPolicySettings, 'historyDays'>;

const MINUTE_MS = 60_000;
/**
 * How long before the target a waiting event that concerns the owner forces a wake, so PI has acted, not just started, within
 * the target: the margin covers the spacing between wakes and the model run. Not a policy number; the target itself still sets decay.
 */
export const FORCED_WAKE_MARGIN_MINUTES = 30;

export interface QueueClosure {
  readonly id: string;
  readonly outcome: string;
}

export interface QueueCollapse extends QueueClosure {
  readonly leadId: string;
  /** Events this one stands for: itself and anything already folded into it. */
  readonly weight: number;
}

export interface QueuePlan {
  /** Events worth a turn, best first: decayed score, then the oldest. Burst leads carry their collapsed count. */
  readonly ordered: QueuedEvent[];
  readonly closed: QueueClosure[];
  readonly collapsed: QueueCollapse[];
  /** Decayed score each event had when the plan was made, for explaining the order. */
  readonly effective: ReadonlyMap<string, number>;
  /** For every ordered event: whether it wakes PI now or waits to go along with the next full wake or scheduled look. */
  readonly decisions: ReadonlyMap<string, WakeDecision>;
}

/** The first look's answer for one event that is still open. */
export interface WakeDecision {
  readonly decision: 'wake' | 'wait';
  /** When a waiting event wakes PI by itself. Absent: it waits for the next full wake or scheduled look, however long. */
  readonly forcedAt?: Date | undefined;
}

export interface PlanOptions {
  /** False while turns are unavailable or the policy could not be read: everything is ordered and nothing is closed or folded. */
  readonly allowClose?: boolean | undefined;
  /** Events whose score could not be stored. They are ordered by it and never closed or folded because of it. */
  readonly unsaved?: ReadonlySet<string> | undefined;
  /** False when the policy could not be read: every event wakes PI, as before the first look. */
  readonly allowWait?: boolean | undefined;
  /** True while the bounded daily X-forced prompt wake allowance and daily turn reserve allow waking PI for a live X watch post. */
  readonly allowXWatchPromptWake?: boolean | undefined;
  /** Owner's proactive schedule for computing the first scheduled look deadline. */
  readonly schedule?: ProactiveSchedule | undefined;
  /** The background route: only the model's own score closes an event, so age alone never does and bursts never fold. */
  readonly judgedOnly?: boolean | undefined;
}

/** Decayed score first. Equal scores, and events with no signals at the fallback base, keep the claim order: owner class, then arrival. */
function byClaimOrder(effective: ReadonlyMap<string, number>) {
  return (left: QueuedEvent, right: QueuedEvent): number =>
    (effective.get(right.id)! - effective.get(left.id)!) ||
    compareEventsForClaim(left, right) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

/** An event may be closed, folded or made to wait on its score only when a model scored it, the score is stored and it was not already waiting before scoring began. */
function restsOnStoredModelScore(event: Pick<QueuedEvent, 'id' | 'priority' | 'priorityProtected'>, unsaved: ReadonlySet<string>): boolean {
  return event.priority?.method === 'model' && !unsaved.has(event.id) && event.priorityProtected !== true;
}

/** A summary item stays until it has been presented once. */
function awaitsFirstPresentation(event: Pick<QueuedEvent, 'collapsedCount' | 'attempts'>): boolean {
  return (event.collapsedCount ?? 0) > 0 && event.attempts === 0;
}

/** Why an event below the floor stays pending instead of being closed. Each is explained to the owner, never silent. */
export type CloseBlock =
  | 'no_model_score' | 'protected' | 'awaiting_presentation' | 'recent_past' | 'owner_or_important' | 'awaiting_look';

export type CloseCandidate = Pick<QueuedEvent,
  'id' | 'source' | 'kind' | 'receivedAt' | 'signals' | 'priority' | 'priorityProtected' | 'attempts' | 'collapsedCount'> &
  Partial<Pick<QueuedEvent, 'detail' | 'occurredAt'>>;

/** It concerns the owner directly, belongs to the owner class or its source marked it critical or high. */
function concernsOwner(event: CloseCandidate): boolean {
  const important = event.signals?.importance === 'critical' || event.signals?.importance === 'high';
  return event.signals?.ownerDirect === true || important || isOwnerEvent(event);
}

/**
 * Until when an event that waits is safe from losing its place to decay alone: the first scheduled look after it arrived, and
 * the target's length after that. Its own score below the floor still closes it at once.
 */
function lookDeadline(event: CloseCandidate, policy: Pick<PlanPolicy, 'targetMinutes'>, schedule?: ProactiveSchedule): Date {
  return new Date(nextSlotAfter(event.receivedAt, schedule).at.getTime() + policy.targetMinutes * MINUTE_MS);
}

/**
 * What stops the floor from closing an event whose decayed score is below it, or undefined when nothing does. A score that is
 * missing, came from the fallback or is not stored only orders; a pre-existing row and a summary not yet presented are kept;
 * an event whose subject only just passed is ranked low; a score never closes one that concerns the owner, belongs to the
 * owner class or that its source marked critical or high: it keeps its place in the order and waits for a turn; and an event
 * whose own score is at or above the floor is not closed by waiting before the first scheduled look after it arrived has had it.
 */
export function closeBlock(
  event: CloseCandidate,
  policy: Pick<PlanPolicy, 'floorScore' | 'pastCloseMinutes' | 'targetMinutes'>,
  now: Date,
  unsaved: ReadonlySet<string> = new Set(),
  schedule?: ProactiveSchedule,
): CloseBlock | undefined {
  if (event.priorityProtected === true || (isPromptXWatchEvent(event) && event.signals?.importance !== 'normal') || (event.kind === 'watch.changed' && event.attempts > 0)) return 'protected';
  if (event.priority?.method !== 'model' || unsaved.has(event.id)) return 'no_model_score';
  if (awaitsFirstPresentation(event)) return 'awaiting_presentation';
  const subjectAt = event.signals?.subjectAt;
  if (subjectAt && subjectAt.getTime() <= now.getTime() && pastForMinutes(event, now) < policy.pastCloseMinutes) return 'recent_past';
  if (concernsOwner(event)) return 'owner_or_important';
  return event.priority.score >= policy.floorScore && now.getTime() < lookDeadline(event, policy, schedule).getTime()
    ? 'awaiting_look' : undefined;
}

/** When an event that concerns the owner must have had PI's attention: the forced wake of a waiting one. */
export function actByDeadline(
  event: CloseCandidate,
  policy: Pick<PlanPolicy, 'targetMinutes' | 'soonMinutes'>,
): Date | undefined {
  if (!concernsOwner(event)) return undefined;
  let actBy = event.receivedAt.getTime() + Math.max(0, policy.targetMinutes - FORCED_WAKE_MARGIN_MINUTES) * MINUTE_MS;
  const subjectAt = event.signals?.subjectAt?.getTime();
  if (subjectAt !== undefined && subjectAt > event.receivedAt.getTime()) {
    actBy = Math.min(actBy, subjectAt - policy.soonMinutes * MINUTE_MS);
  }
  return new Date(actBy);
}

/**
 * The first look. An event the model scored at or above `wakeScore` wakes PI now. One scored from the floor up to it waits and
 * goes along with the next full wake or scheduled look; if it concerns the owner, belongs to the owner class or its source
 * marked it critical or high, it wakes PI by itself once it has waited `targetMinutes` less `FORCED_WAKE_MARGIN_MINUTES`, or
 * `soonMinutes` before its subject happens when that is sooner. The stored score decides, not the decayed one, so waiting never turns a wake into a wait. A
 * score that is missing, came from the fallback, is not stored or belongs to a row that waited before scoring began never
 * makes an event wait: it wakes PI as before. Waiting never closes an event.
 */
export function wakeDecision(
  event: CloseCandidate,
  policy: Pick<PlanPolicy, 'wakeScore' | 'targetMinutes' | 'soonMinutes'>,
  now: Date,
  unsaved: ReadonlySet<string> = new Set(),
  allowXWatchPromptWake = false,
  allowWait = true,
  schedule?: ProactiveSchedule,
): WakeDecision {
  // A delivery receipt is context only, however important the original event was.
  if (event.detail?.delivery === 'already_notified' || event.detail?.delivery === 'inbox_only') return { decision: 'wait' };
  if (event.kind === 'watch.changed' && event.attempts >= MAX_EVENT_ATTEMPTS) return { decision: 'wait' };
  if (!allowWait || !restsOnStoredModelScore(event, unsaved) || event.priority!.score >= policy.wakeScore) return { decision: 'wake' };
  if (allowXWatchPromptWake && isPromptXWatchEvent(event)) {
    // Let routine matches share one permitted prompt check. The first arrival owns the deadline, so later
    // posts never extend it. A more important change can take the whole batch sooner.
    if (event.signals?.importance === 'normal' && event.attempts === 0) {
      const forcedAt = new Date(event.receivedAt.getTime() + MIN_WAKE_GAP_MS);
      // A delayed enqueue has less live time left. Posting time is a conservative lower bound on
      // receipt by the stream. Take this opportunity if waiting would hit expiry or the morning guard.
      const earliest = Math.min(event.receivedAt.getTime(), event.occurredAt?.getTime() ?? Infinity);
      if (forcedAt > now && forcedAt.getTime() < earliest + LIVE_X_TEXT_LIFETIME_MS &&
          outsideMorningGuard(forcedAt, schedule)) return { decision: 'wait', forcedAt };
    }
    return { decision: 'wake' };
  }
  const forcedAt = actByDeadline(event, policy);
  if (!forcedAt) return { decision: 'wait' };
  return { decision: forcedAt <= now ? 'wake' : 'wait', forcedAt };
}

function shouldClose(
  event: QueuedEvent,
  effective: number,
  policy: PlanPolicy,
  now: Date,
  unsaved: ReadonlySet<string>,
  schedule?: ProactiveSchedule,
): boolean {
  // An event given back with a held message (#2263) waits for its next try; neither the floor nor decay closes it in between.
  return effective < policy.floorScore && !event.heldOutreach && event.kind !== 'action.resume' && closeBlock(event, policy, now, unsaved, schedule) === undefined;
}

/**
 * Decides, with no side effects, what the next wake sees: what is closed for scoring below the floor, which bursts of similar
 * low-score events fold into one lead, the order of what is left, and which of those wake PI now or wait for a look. A score that is missing, came from the fallback or is not
 * stored only orders an event: it is never closed or folded on that. Nothing is closed or folded when `allowClose` is false.
 */
export function planQueue(events: readonly QueuedEvent[], policy: PlanPolicy, now: Date, options: PlanOptions = {}): QueuePlan {
  const allowClose = options.allowClose ?? true;
  const allowWait = options.allowWait ?? true;
  const unsaved = options.unsaved ?? new Set<string>();
  const effective = new Map<string, number>();
  const scored = events.map((event): QueuedEvent => {
    if (event.priority) return event;
    const { score, reasons } = fallbackScore(buildScoreInput(event, 0, now, undefined), policy);
    return { ...event, priority: { score, reasons, policyVersion: 0, method: 'fallback', scoredAt: now } };
  });
  for (const event of scored) effective.set(event.id, effectiveScore(event as QueuedEvent & { priority: NonNullable<QueuedEvent['priority']> }, now, policy));

  const judged = options.judgedOnly === true;
  const closed: QueueClosure[] = [];
  const survivors: QueuedEvent[] = [];
  for (const event of scored) {
    // The model's own score decides on the background route, so waiting in line never closes what it kept.
    const closing = judged ? event.priority!.score : effective.get(event.id)!;
    if (allowClose && shouldClose(event, closing, policy, now, unsaved, options.schedule)) closed.push({ id: event.id, outcome: PRIORITY_FLOOR_OUTCOME });
    else survivors.push(event);
  }

  const groups = new Map<string, QueuedEvent[]>();
  if (allowClose && !judged) {
    for (const event of survivors) {
      const group = event.signals?.group;
      if (isPromptXWatchEvent(event) || !group || effective.get(event.id)! >= policy.burstCeilingScore) continue;
      const key = `${signatureOf(event)}\u0000${group}`;
      groups.set(key, [...(groups.get(key) ?? []), event]);
    }
  }
  const collapsed: QueueCollapse[] = [];
  const folded = new Set<string>();
  const leads = new Map<string, QueuedEvent>();
  const order = byClaimOrder(effective);
  for (const members of groups.values()) {
    if (members.length < policy.burstMinCount) continue;
    // An existing lead keeps its place when scores tie, so a growing burst keeps one summary item.
    const [lead, ...rest] = [...members].sort((left, right) =>
      (effective.get(right.id)! - effective.get(left.id)!) ||
      ((right.collapsedCount ?? 0) - (left.collapsedCount ?? 0)) || order(left, right));
    let count = lead!.collapsedCount ?? 0;
    let folding = 0;
    for (const member of rest) {
      if (!restsOnStoredModelScore(member, unsaved) || member.heldOutreach || member.kind === 'action.resume') continue;
      const weight = 1 + (member.collapsedCount ?? 0);
      count += weight;
      folding += 1;
      folded.add(member.id);
      collapsed.push({ id: member.id, leadId: lead!.id, outcome: collapsedOutcome(lead!.id), weight });
    }
    if (folding > 0) leads.set(lead!.id, { ...lead!, collapsedCount: count });
  }

  const ordered = survivors.filter(({ id }) => !folded.has(id)).map((event) => leads.get(event.id) ?? event).sort(order);
  const allowXWatchPromptWake = options.allowXWatchPromptWake ?? false;
  const decisions = new Map(ordered.map((event): [string, WakeDecision] =>
    [event.id, wakeDecision(event, policy, now, unsaved, allowXWatchPromptWake, allowWait, options.schedule)]));
  return { ordered, closed, collapsed, effective, decisions };
}
