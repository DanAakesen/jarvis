import { describe, expect, it } from 'vitest';
import { closeBlock, planQueue } from './plan.js';
import { defaultPriorityPolicySettings } from './policy.js';
import { minutesAfter, minutesBefore, NOW, queuedEvent } from './priority.testkit.js';
import type { QueuedEvent } from '../types.js';

const policy = defaultPriorityPolicySettings();
const scored = (score: number, partial: Partial<QueuedEvent> & { receivedAt: Date }): QueuedEvent => queuedEvent({
  priority: { score, reasons: ['policy_match'], policyVersion: 1, method: 'model', scoredAt: NOW }, ...partial,
});
const ids = (events: readonly QueuedEvent[]) => events.map(({ id }) => id);
const longAgo = minutesBefore(120 + 6 * 360);

describe('queue order', () => {
  it('claims by decayed score, so a long wait outweighs a better score; ties go to the oldest; unscored events are ranked, not left behind', () => {
    const stale = scored(80, { receivedAt: minutesBefore(120 + 2 * 360) });
    const fresh = scored(30, { receivedAt: minutesBefore(5) });
    const plan = planQueue([stale, fresh], policy, NOW);
    expect(ids(plan.ordered)).toEqual([fresh.id, stale.id]);
    expect(plan.effective.get(stale.id)).toBeCloseTo(20, 10);

    const oldTie = scored(50, { receivedAt: minutesBefore(40), id: 'b' });
    const newTie = scored(50, { receivedAt: minutesBefore(20), id: 'a' });
    expect(ids(planQueue([newTie, oldTie], policy, NOW).ordered)).toEqual(['b', 'a']);

    const ownerTie = scored(50, { receivedAt: minutesBefore(5), id: 'c', source: 'followup', kind: 'followup.due' });
    expect(ids(planQueue([oldTie, ownerTie], policy, NOW).ordered)).toEqual(['c', 'b']);

    const unscoredDirect = queuedEvent({ receivedAt: minutesBefore(5), signals: { ownerDirect: true, subjectAt: minutesAfter(30) } });
    const unscoredPlain = queuedEvent({ receivedAt: minutesBefore(5) });
    const ranked = planQueue([unscoredPlain, unscoredDirect], policy, NOW);
    expect(ids(ranked.ordered)).toEqual([unscoredDirect.id, unscoredPlain.id]);
    expect(ranked.ordered[0]!.priority).toMatchObject({ method: 'fallback', policyVersion: 0 });
  });
});

describe('the floor', () => {
  it('closes what a stored model score puts below it, and what decayed below it, and keeps what scores at it', () => {
    const below = scored(9, { receivedAt: minutesBefore(5) });
    const at = scored(10, { receivedAt: minutesBefore(5) });
    const plan = planQueue([below, at], policy, NOW);
    expect(plan.closed).toEqual([{ id: below.id, outcome: 'below priority floor' }]);
    expect(ids(plan.ordered)).toEqual([at.id]);

    const waited = scored(40, { receivedAt: NOW });
    expect(planQueue([waited], policy, minutesAfter(120 + 360)).closed).toHaveLength(0);
    expect(planQueue([waited], policy, minutesAfter(120 + 3 * 360)).closed).toHaveLength(1);
  });

  it('never closes or folds on a score that only orders: a fallback, a score that was not stored, no turn available, an event that waited before scoring began', () => {
    const fallback = queuedEvent({
      receivedAt: longAgo,
      priority: { score: 1, reasons: ['scorer_unavailable'], policyVersion: 1, method: 'fallback', scoredAt: NOW },
    });
    const unscored = queuedEvent({ receivedAt: longAgo, signals: { importance: 'low' } });
    const orderOnly = planQueue([fallback, unscored], policy, NOW);
    expect(orderOnly.closed).toEqual([]);
    expect(orderOnly.ordered).toHaveLength(2);

    const group = Array.from({ length: 6 }, (_, index) =>
      scored(20, { receivedAt: minutesBefore(30 - index), source: 'todos', kind: 'x', signals: { group: 'g' } }));
    const low = scored(3, { receivedAt: minutesBefore(5) });
    const unsaved = planQueue([low, ...group], policy, NOW, { unsaved: new Set([low.id, ...ids(group)]) });
    expect(unsaved.closed).toEqual([]);
    expect(unsaved.collapsed).toEqual([]);

    const noTurn = planQueue([low, ...group], policy, NOW, { allowClose: false });
    expect(noTurn.closed).toEqual([]);
    expect(noTurn.collapsed).toEqual([]);
    expect(noTurn.ordered).toHaveLength(7);

    const waiting = scored(1, { receivedAt: minutesBefore(5), priorityProtected: true });
    expect(closeBlock(waiting, policy, NOW)).toBe('protected');
    expect(planQueue([waiting], policy, NOW).closed).toEqual([]);
  });

  it('never lets a score close an event that concerns the owner, belongs to the owner class, or that its source marked critical or high, and keeps one whose subject only just passed', () => {
    const direct = scored(40, { receivedAt: longAgo, signals: { ownerDirect: true } });
    const marked = scored(40, { receivedAt: longAgo, signals: { importance: 'high' } });
    const plain = scored(40, { receivedAt: longAgo });
    const plan = planQueue([direct, marked, plain], policy, NOW);
    expect(plan.effective.get(direct.id)!).toBeLessThan(policy.floorScore);
    expect(plan.closed).toEqual([{ id: plain.id, outcome: 'below priority floor' }]);
    expect(ids(plan.ordered).sort()).toEqual([direct.id, marked.id].sort());

    const demoted = scored(4, { receivedAt: minutesBefore(5), signals: { ownerDirect: true } });
    const ownerClass = scored(4, { receivedAt: minutesBefore(5), source: 'followup', kind: 'followup.due' });
    const kept = planQueue([demoted, ownerClass], policy, NOW);
    expect(kept.closed).toEqual([]);
    expect(ids(kept.ordered).sort()).toEqual([demoted.id, ownerClass.id].sort());

    const justPast = scored(4, { receivedAt: minutesBefore(1), signals: { subjectAt: minutesBefore(30) } });
    expect(planQueue([justPast], policy, NOW).closed).toEqual([]);
    expect(planQueue([justPast], { ...policy, pastCloseMinutes: 0 }, NOW).closed).toHaveLength(1);
  });
});

describe('burst collapsing', () => {
  const burst = (count: number, score = 25, source = 'todos', kind = 'observation.changed', group: string | null = 'one') =>
    Array.from({ length: count }, (_, index) =>
      scored(score, { receivedAt: minutesBefore(60 - index), source, kind, ...(group ? { signals: { group } } : {}) }));

  it('folds a burst of similar low-score events into the best scored one, which carries the count, and leaves a short run, a high score, another class, another group and events with no group alone', () => {
    const members = burst(8);
    const best = scored(30, { receivedAt: minutesBefore(1), source: 'todos', kind: 'observation.changed', signals: { group: 'one' } });
    const plan = planQueue([...members, best], policy, NOW);
    expect(plan.ordered).toHaveLength(1);
    expect(plan.ordered[0]).toMatchObject({ id: best.id, collapsedCount: 8 });
    expect(plan.collapsed.every(({ leadId, outcome }) => leadId === best.id && outcome === `collapsed into ${leadId}`)).toBe(true);

    expect(planQueue(burst(policy.burstMinCount - 1), policy, NOW).collapsed).toEqual([]);
    expect(planQueue(burst(8, policy.burstCeilingScore), policy, NOW).collapsed).toEqual([]);

    const classes = planQueue([...burst(5), ...burst(5, 25, 'github', 'push.commits')], policy, NOW);
    expect(classes.ordered).toHaveLength(2);

    const groups = planQueue([...burst(5, 25, 'mail', 'message.new', 'thread-a'), ...burst(5, 25, 'mail', 'message.new', 'thread-b')], policy, NOW);
    expect(groups.ordered).toHaveLength(2);
    expect(new Set(groups.collapsed.map(({ leadId }) => leadId)).size).toBe(2);

    const ungrouped = planQueue(burst(12, 25, 'todos', 'observation.changed', null), policy, NOW);
    expect(ungrouped.collapsed).toEqual([]);
    expect(ungrouped.ordered).toHaveLength(12);
  });

  it('keeps the summary item below the floor until it has been presented once, and keeps one summary while the burst grows', () => {
    const lead = (attempts: number) => scored(4, {
      receivedAt: minutesBefore(5), collapsedCount: 6, attempts, source: 'todos', kind: 'observation.changed', signals: { group: 'one' },
    });
    expect(closeBlock(lead(0), policy, NOW)).toBe('awaiting_presentation');
    expect(planQueue([lead(0)], policy, NOW).closed).toEqual([]);
    expect(planQueue([lead(1)], policy, NOW).closed).toHaveLength(1);

    const standing = { ...lead(0), priority: { ...lead(0).priority!, score: 25 } };
    const grown = planQueue([standing, ...burst(2)], { ...policy, burstMinCount: 3 }, NOW);
    expect(grown.ordered).toHaveLength(1);
    expect(grown.ordered[0]).toMatchObject({ id: standing.id, collapsedCount: 8 });
  });
});
