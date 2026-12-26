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

describe('the background route', () => {
  it('closes only on the model\'s own score, so waiting never closes what it kept, and never folds a burst', () => {
    const waited = scored(40, { receivedAt: longAgo });
    const low = scored(9, { receivedAt: minutesBefore(5) });
    const burst = Array.from({ length: 8 }, (_, index) =>
      scored(25, { receivedAt: minutesBefore(30 - index), source: 'todos', kind: 'observation.changed', signals: { group: 'g' } }));
    const plan = planQueue([waited, low, ...burst], policy, NOW, { judgedOnly: true });
    expect(plan.closed).toEqual([{ id: low.id, outcome: 'below priority floor' }]);
    expect(plan.collapsed).toEqual([]);
    expect(plan.ordered).toHaveLength(9);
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

  it('neither closes nor folds an event given back with a held message while it waits for its next try', () => {
    const heldOutreach = 'background_outreach:held:missing_evidence:no_match';
    const held = scored(9, { receivedAt: minutesBefore(5), heldOutreach });
    expect(planQueue([held], policy, NOW).closed).toEqual([]);
    const members = burst(6).map((member, index) => index === 3 ? { ...member, heldOutreach } : member);
    const plan = planQueue(members, policy, NOW);
    expect(plan.collapsed.map(({ id }) => id)).not.toContain(members[3]!.id);
    expect(ids(plan.ordered)).toContain(members[3]!.id);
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

describe('the first look', () => {
  const decisionOf = (plan: ReturnType<typeof planQueue>, id: string) => plan.decisions.get(id)?.decision;

  it('closes below the floor, lets a score from the floor up to the wake score wait for a look, and wakes PI at or above it', () => {
    const below = scored(9, { receivedAt: minutesBefore(5) });
    const atFloor = scored(10, { receivedAt: minutesBefore(5) });
    const middling = scored(49, { receivedAt: minutesBefore(5) });
    const atWake = scored(50, { receivedAt: minutesBefore(5) });
    const plan = planQueue([below, atFloor, middling, atWake], policy, NOW);
    expect(plan.closed).toEqual([{ id: below.id, outcome: 'below priority floor' }]);
    expect([atFloor, middling, atWake].map(({ id }) => decisionOf(plan, id))).toEqual(['wait', 'wait', 'wake']);
    // A background event has no deadline of its own: it goes along with the next full wake or scheduled look.
    expect(plan.decisions.get(middling.id)?.forcedAt).toBeUndefined();
    expect(decisionOf(planQueue([middling], { ...policy, wakeScore: 0 }, NOW), middling.id)).toBe('wake');
  });

  it('never closes a waiting event by decay before the first scheduled look after it arrived has had it', () => {
    // 18:30 in Copenhagen, after the evening look: the next look is 07:00, 12.5 hours later, when decay alone would have closed it.
    const evening = new Date('2026-06-10T16:30:00Z');
    const waiting = scored(20, { receivedAt: evening });
    const beforeLook = new Date('2026-06-11T04:59:00Z');
    const plan = planQueue([waiting], policy, beforeLook);
    expect(plan.effective.get(waiting.id)!).toBeLessThan(policy.floorScore);
    expect(plan.closed).toEqual([]);
    expect(decisionOf(plan, waiting.id)).toBe('wait');
    expect(closeBlock(waiting, policy, beforeLook)).toBe('awaiting_look');
    // Once the look and a target's length after it have passed, what no wake took decays away as before.
    expect(planQueue([waiting], policy, new Date('2026-06-11T07:01:00Z')).closed).toHaveLength(1);
  });

  it('wakes PI for a waiting event that concerns the owner 30 minutes before the target, so PI has acted by then, or soon minutes before its subject', () => {
    const mail = scored(35, { receivedAt: NOW, source: 'mail', kind: 'message.new' });
    expect(planQueue([mail], policy, minutesAfter(89)).decisions.get(mail.id)).toEqual({ decision: 'wait', forcedAt: minutesAfter(90) });
    expect(decisionOf(planQueue([mail], policy, minutesAfter(90)), mail.id)).toBe('wake');

    const meeting = scored(35, { receivedAt: NOW, signals: { ownerDirect: true, subjectAt: minutesAfter(150) } });
    expect(planQueue([meeting], policy, NOW).decisions.get(meeting.id)).toEqual({ decision: 'wait', forcedAt: minutesAfter(30) });
    const imminent = scored(35, { receivedAt: NOW, signals: { importance: 'high', subjectAt: minutesAfter(60) } });
    expect(decisionOf(planQueue([imminent], policy, NOW), imminent.id)).toBe('wake');
  });

  it('never lets a fallback, an unsaved score or a row that waited before scoring make an event wait, nor anything without a readable policy', () => {
    const fallback = queuedEvent({
      receivedAt: minutesBefore(5),
      priority: { score: 20, reasons: ['scorer_unavailable'], policyVersion: 1, method: 'fallback', scoredAt: NOW },
    });
    const unscored = queuedEvent({ receivedAt: minutesBefore(5) });
    const unsaved = scored(20, { receivedAt: minutesBefore(5) });
    const protectedRow = scored(20, { receivedAt: minutesBefore(5), priorityProtected: true });
    const plain = scored(20, { receivedAt: minutesBefore(5) });
    const plan = planQueue([fallback, unscored, unsaved, protectedRow, plain], policy, NOW, { unsaved: new Set([unsaved.id]) });
    expect([fallback, unscored, unsaved, protectedRow, plain].map(({ id }) => decisionOf(plan, id)))
      .toEqual(['wake', 'wake', 'wake', 'wake', 'wait']);
    expect(decisionOf(planQueue([plain], policy, NOW, { allowWait: false }), plain.id)).toBe('wake');
  });

  it('coalesces routine posts into the first permitted check and lets urgent ones wake sooner', () => {
    const post = (importance: 'high' | 'normal', score: number, age: number) => scored(score, {
      source: 'x', kind: 'watch.matched', receivedAt: minutesBefore(age), detail: { delivery: 'inbox' }, signals: { importance },
    });
    const first = post('normal', 25, 9);
    const second = post('normal', 25, 2);
    const strong = post('high', 25, 1);
    const urgent = post('normal', 80, 1);
    const noise = post('normal', 1, 0);
    const events = [first, second, strong, urgent, noise];
    const plan = planQueue(events, policy, NOW, { allowXWatchPromptWake: true });
    expect(plan.closed.map(entry => entry.id)).toEqual([noise.id]);
    expect(plan.decisions.get(first.id)).toEqual({ decision: 'wait', forcedAt: minutesAfter(1) });
    expect(decisionOf(plan, second.id)).toBe('wait');
    expect(decisionOf(plan, strong.id)).toBe('wake');
    expect(decisionOf(plan, urgent.id)).toBe('wake');
    expect(decisionOf(planQueue(events, policy, minutesAfter(1), { allowXWatchPromptWake: true }), first.id)).toBe('wake');
    expect(decisionOf(planQueue(events, policy, minutesAfter(1)), first.id)).toBe('wait');
  });

  it('wakes PI immediately for a matched X watch candidate only when the X prompt allowance permits it, and never for reset echoes', () => {
    const xCandidate = scored(20, {
      source: 'x', kind: 'watch.matched', receivedAt: minutesBefore(1),
      detail: { postId: 'post-1', delivery: 'push', semanticReviewCandidate: true },
    });
    const xAlreadyNotified = scored(20, {
      source: 'x', kind: 'watch.matched', receivedAt: minutesBefore(1),
      detail: { postId: 'post-2', delivery: 'already_notified' },
    });
    const xInboxOnly = scored(20, {
      source: 'x', kind: 'watch.matched', receivedAt: minutesBefore(1),
      detail: { postId: 'post-3', delivery: 'inbox_only' },
    });
    const allowed = planQueue([xCandidate, xAlreadyNotified, xInboxOnly], policy, NOW, { allowXWatchPromptWake: true });
    expect([xCandidate, xAlreadyNotified, xInboxOnly].map(({ id }) => decisionOf(allowed, id)))
      .toEqual(['wake', 'wait', 'wait']);
    const exhausted = planQueue([xCandidate, xAlreadyNotified, xInboxOnly], policy, NOW, { allowXWatchPromptWake: false });
    expect([xCandidate, xAlreadyNotified, xInboxOnly].map(({ id }) => decisionOf(exhausted, id)))
      .toEqual(['wait', 'wait', 'wait']);
  });
});
