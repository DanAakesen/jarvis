import { describe, expect, it } from 'vitest';
import { createMemoryProactiveStore } from '../../store.js';
import { explainEvents } from './explain.js';
import { arrive, createFakeScorer, memoryQueue, minutesAfter, minutesBefore, NOW, sampleRanking } from './priority.testkit.js';
import { createPriorityService } from './service.js';

async function screened(scorer = createFakeScorer()) {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const policies = store.priorities;
  const service = createPriorityService({ queue, policies, scorer, context: sampleRanking, spend: store.spend });
  const run = (now: Date = NOW) => service.screen({
    now, limit: 30, budgetDkk: 100, signal: new AbortController().signal, turnsAvailable: async () => true,
  });
  return { queue, policies, run, explain: (query: Parameters<typeof explainEvents>[2], now: Date = NOW) => explainEvents(queue, policies, query, now, undefined, sampleRanking) };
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

    const previous = await policies.current();
    policies.current = async () => ({ ...previous, targetMinutes: 30, version: 2 });
    expect((await explain({ eventId: mail, limit: 1 }))[0]).toMatchObject({ policyVersion: 1, currentPolicyVersion: 2, lateMinutes: 120 });
  });

  it('says plainly why a late article or a first-read item was never reviewed, with a filtered reason and no stale-source label', async () => {
    const { queue, explain } = await screened();
    const hoursBefore = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
    const news = (key: string, baseline = false) => ({
      source: 'news', kind: 'observation.changed', dedupeKey: `news:article:${key}`, summary: 'News article', occurredAt: hoursBefore(52), baseline,
    });
    const late = await queue.enqueue(news('late'), NOW);
    await queue.settle([{ id: late.id, outcome: 'stale', reopenable: true }], NOW);
    const first = await queue.enqueue(news('first', true), NOW);
    const calendar = await queue.enqueue({ ...news('calendar'), source: 'calendar', kind: 'event.created', occurredAt: hoursBefore(30) }, NOW);
    await queue.settle([{ id: calendar.id, outcome: 'stale', reopenable: true }], NOW);
    // Closed under the earlier 24-hour rule: today's 48-hour window must not be claimed as exceeded.
    const historical = await queue.enqueue({ ...news('historical'), occurredAt: hoursBefore(30) }, NOW);
    await queue.settle([{ id: historical.id, outcome: 'stale', reopenable: true }], NOW);

    const entries = await explain({ limit: 10 });
    const byId = (id: string) => entries.find(entry => entry.id === id);
    expect(byId(late.id)).toMatchObject({ state: 'closed_other' });
    expect(byId(late.id)!.why).toContain('found 52 hours after it happened, past its 48-hour window');
    expect(byId(calendar.id)!.why).toContain('found 30 hours after it happened, past its 24-hour window');
    expect(byId(historical.id)!.why).toContain('found 30 hours after it happened and was closed as too old when it was found');
    expect(byId(historical.id)!.why).not.toContain('48-hour');
    expect(byId(first.id)).toMatchObject({ state: 'closed_other', outcome: 'baseline' });
    expect(byId(first.id)!.why).toBe('It was already there when its source was first read, so it was recorded without a review.');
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
    const previous = await fallback.policies.current();
    fallback.policies.current = async () => ({ ...previous, floorScore: 90, version: 2 });
    const [entry] = await fallback.explain({ eventId: todo, limit: 1 }, late);
    expect(entry).toMatchObject({ state: 'waiting', method: 'fallback' });
    expect(entry!.why).toContain('awaiting screening');
    expect(entry!.nextStep).toBeNull();
    expect((await fallback.explain({ eventId: todo, limit: 1 }))[0]!.why).toContain('only order events and never close one');
  });
});

it('keeps an obsolete score as history without predicting a close when the screen wakes during a P0 outage', async () => {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const id = await arrive(queue, NOW, 'github', 'push.commits');
  await queue.recordScores([{ id, priority: { score: 1, method: 'model', reasons: ['policy_demoted'], scoredAt: NOW, policyVersion: 1 } }]);
  const scorer = createFakeScorer();
  const service = createPriorityService({ queue, policies: store.priorities, spend: store.spend, scorer,
    context: async () => { throw new Error('Vault unavailable'); } });
  expect(await service.screen({ now: NOW, limit: 30, budgetDkk: 100, signal: new AbortController().signal,
    turnsAvailable: async () => true })).toMatchObject({ wake: 1, closed: 0 });
  const [entry] = await explainEvents(queue, store.priorities, { eventId: id, limit: 1 }, NOW);
  expect(entry).toMatchObject({ score: 1, reasons: ['policy_demoted'], nextStep: null, waitUntil: null, effectiveScore: null });
  expect(entry!.why).toContain('awaiting screening');
  expect(scorer.calls).toHaveLength(0);
});

it('projects only a verified current score and keeps its history across changes, failures and mixed writers', async () => {
  const { queue, policies, run } = await screened();
  const id = await arrive(queue, NOW, 'todos', 'item.changed');
  const priority = (await run()).ordered[0]!.priority!;
  const explain = async (context?: Parameters<typeof explainEvents>[5]) =>
    (await explainEvents(queue, policies, { eventId: id, limit: 1 }, NOW, undefined, context))[0]!;
  expect(await explain(sampleRanking)).toMatchObject({ nextStep: 'wait', score: 25 });
  for (const context of [undefined, async () => ({ text: 'Changed', related: () => [] }),
    async () => ({ ...await sampleRanking(), unavailable: true }), async () => { throw new Error('unreadable'); }]) {
    expect(await explain(context)).toMatchObject({ nextStep: null, waitUntil: null, effectiveScore: null, score: 25 });
  }
  await queue.recordScores([{ id, priority: { ...priority, score: 1 } }]);
  expect(await explain(sampleRanking)).toMatchObject({ nextStep: null, effectiveScore: null, score: 1 });
});
