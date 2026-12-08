import { compareEventsForClaim, isOwnerEvent, type QueuedEvent } from '../types.js';
import type { PriorityPolicySettings } from './policy.js';
import { buildScoreInput, effectiveScore, fallbackScore, pastForMinutes, signatureOf } from './scoring.js';
import { collapsedOutcome, PRIORITY_FLOOR_OUTCOME } from './types.js';

export type PlanPolicy = Omit<PriorityPolicySettings, 'text' | 'historyDays'>;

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
}

export interface PlanOptions {
  /** False while turns are unavailable or the policy could not be read: everything is ordered and nothing is closed or folded. */
  readonly allowClose?: boolean | undefined;
  /** Events whose score could not be stored. They are ordered by it and never closed or folded because of it. */
  readonly unsaved?: ReadonlySet<string> | undefined;
}

/** Decayed score first. Equal scores, and events with no signals at the fallback base, keep the claim order: owner class, then arrival. */
function byClaimOrder(effective: ReadonlyMap<string, number>) {
  return (left: QueuedEvent, right: QueuedEvent): number =>
    (effective.get(right.id)! - effective.get(left.id)!) ||
    compareEventsForClaim(left, right) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

/** An event may be closed or folded on its score only when a model scored it, the score is stored and it was not already waiting before scoring began. */
function restsOnStoredModelScore(event: QueuedEvent, unsaved: ReadonlySet<string>): boolean {
  return event.priority?.method === 'model' && !unsaved.has(event.id) && event.priorityProtected !== true;
}

/** A summary item stays until it has been presented once. */
function awaitsFirstPresentation(event: Pick<QueuedEvent, 'collapsedCount' | 'attempts'>): boolean {
  return (event.collapsedCount ?? 0) > 0 && event.attempts === 0;
}

/** Why an event below the floor stays pending instead of being closed. Each is explained to the owner, never silent. */
export type CloseBlock =
  | 'no_model_score' | 'protected' | 'awaiting_presentation' | 'recent_past' | 'owner_or_important';

export type CloseCandidate = Pick<QueuedEvent,
  'id' | 'source' | 'kind' | 'receivedAt' | 'signals' | 'priority' | 'priorityProtected' | 'attempts' | 'collapsedCount'> &
  Partial<Pick<QueuedEvent, 'detail'>>;

/**
 * What stops the floor from closing an event whose decayed score is below it, or undefined when nothing does. A score that is
 * missing, came from the fallback or is not stored only orders; a pre-existing row and a summary not yet presented are kept;
 * an event whose subject only just passed is ranked low; and a score never closes one that concerns the owner, belongs to the
 * owner class or that its source marked critical or high: it keeps its place in the order and waits for a turn.
 */
export function closeBlock(
  event: CloseCandidate,
  policy: Pick<PlanPolicy, 'floorScore' | 'pastCloseMinutes'>,
  now: Date,
  unsaved: ReadonlySet<string> = new Set(),
): CloseBlock | undefined {
  if (event.priorityProtected === true) return 'protected';
  if (event.priority?.method !== 'model' || unsaved.has(event.id)) return 'no_model_score';
  if (awaitsFirstPresentation(event)) return 'awaiting_presentation';
  const subjectAt = event.signals?.subjectAt;
  if (subjectAt && subjectAt.getTime() <= now.getTime() && pastForMinutes(event, now) < policy.pastCloseMinutes) return 'recent_past';
  const important = event.signals?.importance === 'critical' || event.signals?.importance === 'high';
  return event.signals?.ownerDirect === true || important || isOwnerEvent(event) ? 'owner_or_important' : undefined;
}

function shouldClose(
  event: QueuedEvent,
  effective: number,
  policy: PlanPolicy,
  now: Date,
  unsaved: ReadonlySet<string>,
): boolean {
  return effective < policy.floorScore && closeBlock(event, policy, now, unsaved) === undefined;
}

/**
 * Decides, with no side effects, what the next wake sees: what is closed for scoring below the floor, which bursts of similar
 * low-score events fold into one lead, and the order of what is left. A score that is missing, came from the fallback or is not
 * stored only orders an event: it is never closed or folded on that. Nothing is closed or folded when `allowClose` is false.
 */
export function planQueue(events: readonly QueuedEvent[], policy: PlanPolicy, now: Date, options: PlanOptions = {}): QueuePlan {
  const allowClose = options.allowClose ?? true;
  const unsaved = options.unsaved ?? new Set<string>();
  const effective = new Map<string, number>();
  const scored = events.map((event): QueuedEvent => {
    if (event.priority) return event;
    const { score, reasons } = fallbackScore(buildScoreInput(event, 0, now, undefined), policy);
    return { ...event, priority: { score, reasons, policyVersion: 0, method: 'fallback', scoredAt: now } };
  });
  for (const event of scored) effective.set(event.id, effectiveScore(event as QueuedEvent & { priority: NonNullable<QueuedEvent['priority']> }, now, policy));

  const closed: QueueClosure[] = [];
  const survivors: QueuedEvent[] = [];
  for (const event of scored) {
    if (allowClose && shouldClose(event, effective.get(event.id)!, policy, now, unsaved)) closed.push({ id: event.id, outcome: PRIORITY_FLOOR_OUTCOME });
    else survivors.push(event);
  }

  const groups = new Map<string, QueuedEvent[]>();
  if (allowClose) {
    for (const event of survivors) {
      const group = event.signals?.group;
      if (!group || effective.get(event.id)! >= policy.burstCeilingScore) continue;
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
      if (!restsOnStoredModelScore(member, unsaved)) continue;
      const weight = 1 + (member.collapsedCount ?? 0);
      count += weight;
      folding += 1;
      folded.add(member.id);
      collapsed.push({ id: member.id, leadId: lead!.id, outcome: collapsedOutcome(lead!.id), weight });
    }
    if (folding > 0) leads.set(lead!.id, { ...lead!, collapsedCount: count });
  }

  const ordered = survivors.filter(({ id }) => !folded.has(id)).map((event) => leads.get(event.id) ?? event).sort(order);
  return { ordered, closed, collapsed, effective };
}
