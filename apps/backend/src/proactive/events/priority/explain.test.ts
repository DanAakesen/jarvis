import { describe, expect, it } from 'vitest';
import { createMemoryProactiveStore } from '../../store.js';
import { explainEvents } from './explain.js';
import { arrive, createFakeScorer, memoryQueue, minutesAfter, minutesBefore, NOW } from './priority.testkit.js';
import { createPriorityService } from './service.js';

async function screened(scorer = createFakeScorer()) {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const policies = store.priorities;
  const service = createPriorityService({ queue, policies, scorer, spend: store.spend });
  const run = (now: Date = NOW) => service.screen({
    now, limit: 30, budgetDkk: 100, signal: new AbortController().signal, turnsAvailable: async () => true,
  });
  return { queue, policies, run, explain: (query: Parameters<typeof explainEvents>[2], now: Date = NOW) => explainEvents(queue, policies, query, now) };
}

describe('explaining a decision', () => {
  it('says why an event is still waiting, with its score, reason codes, policy version and how late it is against the target in force now', async () => {
    const { queue, run, policies, explain } = await screened();
    const mail = await arrive(queue, minutesBefore(150), 'mail', 'message.new', { ownerDirect: true });
    await run(minutesBefore(150));
    const [entry] = await explain({ eventId: mail, limit: 10 });
    expect(entry).toMatchObject({
      id: mail, state: 'waiting', score: 90, effectiveScore: 85, reasons: ['policy_match', 'owner_direct'], policyVersion: 1,
      currentPolicyVersion: 1, method: 'model', waitedMinutes: 150, lateMinutes: 30, source: 'mail', kind: 'message.new',
      wakeScore: 50, nextStep: 'wake', waitUntil: null,
    });
    expect(entry!.why).toBe('Scored 90 of 100 because it matches the priorities document; it concerns the owner directly. It is still waiting. It wakes PI as soon as a wake is admitted.');

    await policies.update({ targetMinutes: 30 }, 1, NOW);
    expect((await explain({ eventId: mail, limit: 1 }))[0]).toMatchObject({ policyVersion: 1, currentPolicyVersion: 2, lateMinutes: 120 });

    // What holds a wake right now is said in plain words.
    const held = async (admission: Parameters<typeof explainEvents>[4]) =>
      (await explainEvents(queue, policies, { eventId: mail, limit: 1 }, NOW, admission))[0]!;
    const background = await held({ heldBy: 'daily_allowance', todayDkk: 1.2, dailyAllowanceDkk: 1.5 });
    expect(background.wakeHeldBy).toBe('daily_allowance');
    expect(background.why).toContain('allowance for background wakes is spent (1.20 of 1.50 DKK)');
    const fuse = await held({ heldBy: 'fuse', todayDkk: 1.2, dailyAllowanceDkk: 1.5 });
    expect(fuse.wakeHeldBy).toBe('fuse');
    expect(fuse.why).toContain('the daily turn fuse has stopped further wakes');
  });

  it('says that an event below the floor was closed without a turn, never carries its content, and says which summary a folded event went into', async () => {
    const { queue, run, explain } = await screened();
    const push = await arrive(queue, minutesBefore(10), 'github', 'push.commits');
    await run();
    const entries = await explain({ limit: 10 });
    expect(entries.find(({ id }) => id === push)).toMatchObject({
      state: 'closed_below_floor', outcome: 'below priority floor', score: 6,
      why: 'Scored 6 of 100 because the priorities document ranks it low. Its score fell below the floor, so it was closed without a turn.',
    });
    expect(JSON.stringify(entries)).not.toMatch(/SECRET/u);

    const burst = await screened();
    for (let index = 0; index < 6; index += 1) await arrive(burst.queue, minutesBefore(30 - index), 'todos', 'observation.changed', { group: 'list-1' });
    const { ordered } = await burst.run();
    const lead = ordered[0]!.id;
    const burstEntries = await burst.explain({ limit: 20 });
    const folded = burstEntries.filter(({ state }) => state === 'collapsed');
    expect(folded).toHaveLength(5);
    expect(folded.every(({ collapsedInto }) => collapsedInto === lead)).toBe(true);
    // The summary scored below the wake score, so it waits for a look; at 14:00 in Copenhagen the next one is 18:00.
    expect(burstEntries.find(({ id }) => id === lead)).toMatchObject({
      state: 'waiting', collapsedCount: 5, collapsedInto: null, nextStep: 'wait', waitUntil: '2026-06-10T16:00:00.000Z',
    });
  });

  it('says why an event below the floor is still waiting: it concerns the owner, its source marked it important, its subject only just passed, or its score only orders', async () => {
    const { queue, run, explain } = await screened();
    const mail = await arrive(queue, minutesBefore(5), 'mail', 'message.new', { ownerDirect: true });
    const marked = await arrive(queue, minutesBefore(5), 'todos', 'observation.changed', { importance: 'critical' });
    const passed = await arrive(queue, minutesBefore(5), 'github', 'push.commits', { subjectAt: minutesBefore(2) });
    await run();
    const late = minutesAfter(120 + 6 * 360);
    const stuck = async (id: string, now: Date) => (await explain({ eventId: id, limit: 1 }, now))[0]!;
    expect((await stuck(mail, late)).why).toContain('concerns the owner or its source marked it important');
    expect((await stuck(marked, late)).why).toContain('concerns the owner or its source marked it important');
    const recent = await stuck(passed, minutesAfter(30));
    expect(recent.state).toBe('waiting');
    expect(recent.why).toContain('only just passed');

    const fallback = await screened(createFakeScorer({ answer: () => ({ scores: [], failure: 'unavailable' }) }));
    const todo = await arrive(fallback.queue, minutesBefore(5), 'todos', 'observation.changed');
    await fallback.run();
    await fallback.policies.update({ floorScore: 90 }, 1, NOW);
    const [entry] = await fallback.explain({ eventId: todo, limit: 1 }, late);
    expect(entry).toMatchObject({ state: 'waiting', method: 'fallback' });
    expect(entry!.why).toContain('only order events and never close one');
  });
});
