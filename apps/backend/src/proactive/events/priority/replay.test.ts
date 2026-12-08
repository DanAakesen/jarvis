import { describe, expect, it } from 'vitest';
import { MAX_WAKE_EVENTS } from '../../../pi/brain/wake.js';
import { createMemoryProactiveStore } from '../../store.js';
import { monthKey } from '../../time.js';
import { backgroundOutreachReceipt, type EventQueueStore } from '../event-queue.js';
import { explainEvents, type DecisionState } from './explain.js';
import { DEFAULT_PRIORITY_POLICY_TEXT } from './policy.js';
import { arrive, createFakeScorer, memoryQueue, minutesAfter, minutesBefore, NOW } from './priority.testkit.js';
import { createPriorityService } from './service.js';

/**
 * Replays one invented morning through the real queue, scoring service, planner and claim path, with a keyword reader standing
 * in for the language model. It proves the pipeline and that the policy text drives the order and what is closed. It cannot
 * show how well a real model reads a policy.
 */

const LEASE_MS = 6 * 60_000;
const signal = () => new AbortController().signal;
const turnsAvailable = async () => true;
const screenInput = (limit: number) => ({ now: NOW, limit, budgetDkk: 100, signal: signal(), turnsAvailable });

const EDITED_POLICY_TEXT = [
  'What matters to the owner, most important first.',
  '1. GitHub activity matters most. Pushes, workflow runs and issues must reach the owner first.',
  '2. Mail and calendar changes rarely matter.',
  '3. Vault notes matter.',
  'Everything else scores low.',
].join('\n');

async function morning() {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const scorer = createFakeScorer();
  const service = createPriorityService({ queue, policies: store.priorities, scorer, spend: store.spend });
  const ids = {
    github: [] as string[], alert: '', mails: [] as string[], calendar: '', note: '', past: [] as string[], todos: [] as string[],
  };
  const githubKinds = [...Array<string>(62).fill('push.commits'), ...Array<string>(20).fill('workflow_run.success'), ...Array<string>(8).fill('issue.opened')];
  for (const [index, kind] of githubKinds.entries()) {
    ids.github.push(await arrive(queue, minutesBefore(10 + Math.floor(index * 3.5)), 'github', kind, { group: index % 3 === 0 ? 'repo-b' : 'repo-a' }));
  }
  for (let index = 0; index < 12; index += 1) {
    ids.todos.push(await arrive(queue, minutesBefore(120 - index * 5), 'todos', 'observation.changed', { group: 'list-1' }));
  }
  for (const hoursAgo of [2, 6, 13, 30]) {
    ids.past.push(await arrive(queue, minutesBefore(90), 'calendar', 'event.updated', { ownerDirect: hoursAgo < 12, subjectAt: minutesBefore(hoursAgo * 60) }));
  }
  ids.alert = await arrive(queue, minutesBefore(20), 'alert', 'deployment_failure', { importance: 'high' });
  for (const minutes of [40, 25, 10]) ids.mails.push(await arrive(queue, minutesBefore(minutes), 'mail', 'message.new', { ownerDirect: true }));
  ids.calendar = await arrive(queue, minutesBefore(5), 'calendar', 'event.moved', { ownerDirect: true, subjectAt: minutesAfter(90) });
  ids.note = await arrive(queue, minutesBefore(2), 'notes', 'vault.priority_changed', { ownerDirect: true, importance: 'high' });
  return { queue, store, scorer, service, ids };
}

type World = Awaited<ReturnType<typeof morning>>;

/** What the brain does per wake: screen, claim what screening returned, settle it as a quiet turn, repeat until nothing is left. */
async function wakeUntilEmpty({ queue, service }: World): Promise<string[][]> {
  const turns: string[][] = [];
  for (let guard = 0; guard < 20; guard += 1) {
    const { ordered } = await service.screen(screenInput(MAX_WAKE_EVENTS));
    if (ordered.length === 0) break;
    const claimed = await queue.claimIds(NOW, ordered.map(({ id }) => id), LEASE_MS);
    await queue.settle(claimed.map(({ id }) => ({ id, outcome: backgroundOutreachReceipt('quiet') })), NOW);
    turns.push(claimed.map(({ id }) => id));
  }
  return turns;
}

async function arrivalOrderTurns(queue: EventQueueStore): Promise<string[][]> {
  const turns: string[][] = [];
  for (let guard = 0; guard < 20; guard += 1) {
    const claimed = await queue.claim(NOW, MAX_WAKE_EVENTS, LEASE_MS);
    if (claimed.length === 0) break;
    await queue.settle(claimed.map(({ id }) => ({ id, outcome: backgroundOutreachReceipt('quiet') })), NOW);
    turns.push(claimed.map(({ id }) => id));
  }
  return turns;
}

async function states(world: World): Promise<Record<DecisionState, number>> {
  const counts: Record<DecisionState, number> = { waiting: 0, handled: 0, closed_below_floor: 0, collapsed: 0, closed_other: 0 };
  for (const entry of await explainEvents(world.queue, world.store.priorities, { limit: 500 }, NOW)) counts[entry.state] += 1;
  return counts;
}

describe('replay of an invented morning', () => {
  it('serves the morning in one turn under the default policy, and reorders, closes and takes more turns once the policy is edited', async () => {
    const world = await morning();
    const { ids, scorer } = world;

    const turns = await wakeUntilEmpty(world);

    expect(turns).toHaveLength(1);
    expect(turns[0]).toEqual([ids.note, ids.alert, ...ids.mails, ids.calendar, ids.todos[0], ids.past[0], ids.past[1]]);

    const records = new Map((await world.queue.explain({ limit: 500 })).map((record) => [record.id, record]));
    for (const id of ids.github) expect(records.get(id)?.outcome).toBe('below priority floor');
    for (const id of ids.past.slice(2)) expect(records.get(id)?.outcome).toBe('below priority floor');
    for (const id of ids.todos.slice(1)) expect(records.get(id)?.outcome).toBe(`collapsed into ${ids.todos[0]}`);
    expect(records.get(ids.todos[0]!)?.collapsedCount).toBe(11);

    expect(await states(world)).toEqual({ waiting: 0, handled: 9, closed_below_floor: 92, collapsed: 11, closed_other: 0 });
    expect(scorer.calls.map(({ inputs }) => inputs.length)).toEqual([40, 40, 32]);

    const scoring = await world.store.spend.monthTotalOfKind(monthKey(NOW), 'scoring');
    expect(scoring).toBeGreaterThan(0);
    expect(scoring).toBeLessThan(0.05);
    expect(await world.store.spend.monthTotalOfKind(monthKey(NOW), 'turn')).toBe(0);

    // The owner-first claim order of #2231 serves the same queue in four turns.
    expect(await arrivalOrderTurns((await morning()).queue)).toHaveLength(4);

    // The same morning after the owner rewrites the document: another order, other closures, more turns.
    const edited = await morning();
    expect((await edited.store.priorities.current()).text).toBe(DEFAULT_PRIORITY_POLICY_TEXT);
    await edited.store.priorities.update({ text: EDITED_POLICY_TEXT }, 1, NOW);

    const editedTurns = await wakeUntilEmpty(edited);

    expect(edited.ids.github).toContain(editedTurns[0]![0]);
    expect(editedTurns[0]!.includes(edited.ids.note)).toBe(false);
    expect(editedTurns.findIndex((turn) => turn.includes(edited.ids.note))).toBe(1);
    expect(editedTurns).toHaveLength(4);

    const editedRecords = new Map((await edited.queue.explain({ limit: 500 })).map((record) => [record.id, record]));
    for (const id of [...edited.ids.mails, edited.ids.calendar, ...edited.ids.past.slice(2)]) {
      expect(editedRecords.get(id)).toMatchObject({ outcome: 'below priority floor', priority: { policyVersion: 2 } });
    }
    // Ranked low, but the subject only just passed, so they are not closed yet.
    for (const id of [...edited.ids.past.slice(0, 2), ...edited.ids.github]) {
      expect(editedRecords.get(id)?.outcome).toBe(backgroundOutreachReceipt('quiet'));
    }
    expect(await states(edited)).toEqual({ waiting: 0, handled: 95, closed_below_floor: 6, collapsed: 11, closed_other: 0 });
  });
});
