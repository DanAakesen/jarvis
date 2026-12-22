import { describe, expect, it } from 'vitest';
import { backgroundOutreachReceipt } from '../event-queue.js';
import { scoreStamp } from './stamp.js';
import { PRIORITY_FLOOR_OUTCOME, type EventPriority } from './types.js';
import { arrive, memoryQueue, minutesAfter, minutesBefore, NOW } from './priority.testkit.js';

const priority = (score: number): EventPriority => {
  const entry: EventPriority = { score, reasons: ['policy_match'], policyVersion: 1, method: 'model', scoredAt: NOW };
  return { ...entry, contextHash: scoreStamp('p0:test', entry) };
};
const decay = { targetMinutes: 120, halfLifeMinutes: 360 };

describe('the queue window the scorer and the claim read', () => {
  it('lists unscored events first, then by decayed score so an old row with a high raw score cannot crowd out newer ones, skips closed events, and breaks a tie by arrival', async () => {
    const queue = memoryQueue();
    const stale = await arrive(queue, minutesBefore(120 + 3 * 360), 'a', 'k');
    const newer = await arrive(queue, minutesBefore(5), 'a', 'k');
    const closed = await arrive(queue, minutesBefore(50), 'a', 'k');
    const unscored = await arrive(queue, minutesBefore(1), 'a', 'k');
    await queue.recordScores([{ id: stale, priority: priority(80) }, { id: newer, priority: priority(30) }, { id: closed, priority: priority(20) }]);
    await queue.settle([{ id: closed, outcome: 'closed' }], NOW);
    // 80 halved three times is 10, below the 30 of the newer row.
    expect((await queue.peekWindow(NOW, 10, decay, 'p0:test')).map(({ id }) => id)).toEqual([unscored, newer, stale]);
    expect((await queue.peekWindow(NOW, 2, decay, 'p0:test')).map(({ id }) => id)).toEqual([unscored, newer]);

    // A tie in score goes to the owner-class-first, arrival order of the plain claim.
    const tied = memoryQueue();
    const early = await arrive(tied, minutesBefore(30), 'github', 'push.commits');
    const mail = await arrive(tied, minutesBefore(5), 'mail', 'message.new');
    const late = await arrive(tied, minutesBefore(10), 'github', 'push.commits');
    await tied.recordScores([{ id: early, priority: priority(50) }, { id: mail, priority: priority(50) }, { id: late, priority: priority(50) }]);
    expect((await tied.peekWindow(NOW, 10, decay, 'p0:test')).map(({ id }) => id)).toEqual([mail, early, late]);
  });
});

describe('claiming the chosen events', () => {
  it('leases exactly the ids it is given, in that order, and skips one that is unknown, already leased or already closed', async () => {
    const queue = memoryQueue();
    const first = await arrive(queue, minutesBefore(30), 'a', 'k');
    const second = await arrive(queue, minutesBefore(20), 'a', 'k');
    const third = await arrive(queue, minutesBefore(10), 'a', 'k');
    const closed = await arrive(queue, minutesBefore(9), 'a', 'k');
    await queue.settle([{ id: closed, outcome: 'done' }], NOW);
    const claimed = await queue.claimIds(NOW, [third, 'missing', closed, first], 6 * 60_000);
    expect(claimed.map(({ id }) => id)).toEqual([third, first]);
    expect(claimed.map(({ attempts }) => attempts)).toEqual([1, 1]);
    expect((await queue.peekDue(NOW, 10)).map(({ id }) => id)).toEqual([second]);
    expect((await queue.claimIds(NOW, [third], 60_000))).toEqual([]);
    expect((await queue.peekDue(minutesAfter(7), 10)).map(({ id }) => id)).toEqual([first, second, third]);
  });
});

describe('collapsing bursts in the queue', () => {
  it('keeps the link from each folded event to its summary in its own field, counts a member once, carries the count of a folded lead, and never folds a closed event', async () => {
    const queue = memoryQueue();
    const lead = await arrive(queue, minutesBefore(30), 'a', 'k');
    const member = await arrive(queue, minutesBefore(20), 'a', 'k');
    const previousLead = await arrive(queue, minutesBefore(15), 'a', 'k');
    const done = await arrive(queue, minutesBefore(10), 'a', 'k');
    await queue.settle([{ id: done, outcome: 'handled' }], NOW);
    const fold = (id: string, collapsedCount?: number) =>
      ({ id, outcome: 'collapsed into a similar event', collapsedInto: lead, ...(collapsedCount ? { collapsedCount } : {}) });
    await queue.settle([fold(member), fold(member), fold(done), fold(previousLead, 4)], NOW);

    const [summary] = await queue.explain({ eventId: lead, limit: 1 });
    const [folded] = await queue.explain({ eventId: member, limit: 1 });
    expect(summary).toMatchObject({ collapsedInto: null, collapsedCount: 5, processedAt: null });
    expect(folded).toMatchObject({ collapsedInto: lead, processedAt: NOW });
    expect((await queue.explain({ eventId: done, limit: 1 }))[0]!.outcome).toBe('handled');
  });
});

describe('the track record', () => {
  it('counts messages sent and silence per source and kind, but not a closure the policy made as the owner choosing silence', async () => {
    const queue = memoryQueue();
    const [sent, digestSent, quiet, other, closedByPolicy] = await Promise.all([
      arrive(queue, minutesBefore(60), 'mail', 'message.new'),
      arrive(queue, minutesBefore(50), 'mail', 'message.new'),
      arrive(queue, minutesBefore(40), 'mail', 'message.new'),
      arrive(queue, minutesBefore(30), 'github', 'push.commits'),
      arrive(queue, minutesBefore(20), 'github', 'issue.opened'),
    ]);
    await queue.settle([
      { id: sent, outcome: backgroundOutreachReceipt('sent') },
      { id: digestSent, outcome: 'digest sent outreach' },
      { id: quiet, outcome: backgroundOutreachReceipt('quiet') },
      { id: other, outcome: 'digest chose silence' },
      { id: closedByPolicy, outcome: PRIORITY_FLOOR_OUTCOME },
    ], NOW);
    const stats = await queue.outcomeStats(minutesBefore(24 * 60 * 30));
    expect(stats.get('mail:message.new')).toEqual({ sent: 2, quiet: 1, useful: 0, wrong: 0 });
    expect(stats.get('github:push.commits')).toEqual({ sent: 0, quiet: 1, useful: 0, wrong: 0 });
    expect(stats.has('github:issue.opened')).toBe(false);
  });
});
