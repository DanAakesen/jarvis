import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createPiPriorityScorer } from '../../../pi/brain/scorer.js';
import { createFoundryPriorityScorer, PRIORITY_SCORER_MODEL } from './model-scorer.js';
import { readEventRankingContext } from '../../../pi/watch/store.js';
import { P0_PATH_SEARCH_LIMIT } from '../../../pi/vault-context.js';
import { createLogger } from '../../../logging.js';
import { estimateCost } from '../../budget.js';
import { createMemoryProactiveStore, type ProactiveSpendStore } from '../../store.js';
import { monthKey } from '../../time.js';
import type { EventQueueStore } from '../event-queue.js';
import { holdingClaims } from '../lease-guard.js';
import {
  createPriorityService, MAX_SCORED_PER_SCREEN, SCORE_BATCH_SIZE, SCREEN_WINDOW, type PriorityServiceOptions,
} from './service.js';
import type { PriorityPolicyStore } from './policy.js';
import {
  arrive, createFakeScorer, eventInput, memoryQueue, minutesAfter, minutesBefore, NOW, readRankingContext, sampleRanking, type FakeScorer,
} from './priority.testkit.js';
import type { PriorityScorer, ScorerAnswer } from './types.js';

type Log = { level: string; fields: Record<string, string | number> };

function setup(options: {
  scorer?: PriorityScorer;
  queue?: EventQueueStore;
  policies?: PriorityPolicyStore;
  spend?: Pick<ProactiveSpendStore, 'monthTotal' | 'record'>;
  clock?: () => number;
  maxScreenMs?: number;
  turns?: () => Promise<boolean>;
  pi?: PriorityServiceOptions['pi'];
  sourceInputs?: PriorityServiceOptions['sourceInputs'];
} = {}) {
  const queue = options.queue ?? memoryQueue();
  const store = createMemoryProactiveStore();
  const scorer = options.scorer ?? createFakeScorer();
  const logs: Log[] = [];
  const service = createPriorityService({
    queue, context: sampleRanking, policies: options.policies ?? store.priorities, scorer, spend: options.spend ?? store.spend,
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.maxScreenMs ? { maxScreenMs: options.maxScreenMs } : {}),
    ...(options.pi ? { pi: options.pi } : {}),
    ...(options.sourceInputs ? { sourceInputs: options.sourceInputs } : {}),
    log: (level, fields) => logs.push({ level, fields: { ...fields } }),
  });
  const turns = options.turns ?? (async () => true);
  const screen = (now: Date = NOW, budgetDkk = 100, limit = 30, route?: 'legacy' | 'direct') => service.screen({
    now, limit, budgetDkk, signal: new AbortController().signal, turnsAvailable: turns, ...(route ? { route } : {}),
  });
  const explain = async () => new Map((await queue.explain({ limit: 500 })).map((record) => [record.id, record]));
  return { queue, store, scorer, service, screen, explain, logs };
}

const asFake = (scorer: PriorityScorer) => scorer as FakeScorer;
const ownerMail = { ownerDirect: true };

describe('scoring at screening', () => {
  it('restores a reconciled commitment deadline on direct before scoring and deciding whether to wait', async () => {
    const scorer = createFakeScorer({ answer: () => ({
      scores: [{ ref: 0, score: 25, reasons: ['low_signal'] }],
      usage: { model: 'gpt-6-luna', inputTokens: 10, outputTokens: 20 },
    }) });
    const { queue, screen } = setup({ pi: { scorer, model: () => 'pi' } });
    const { id } = await queue.enqueue({ ...eventInput('followup', 'commitment.due'), occurredAt: NOW,
      notBeforeAt: NOW, detail: { dueAt: NOW.toISOString() } }, minutesBefore(5));
    const result = await screen(NOW, 100, 30, 'direct');
    expect(scorer.calls[0]!.inputs[0]).toMatchObject({ ownerDirect: true, subjectInMinutes: 0 });
    expect(result.decisions.get(id)?.decision).toBe('wake');
  });

  it('uses only the cited class history in direct scoring and preserves a time-critical commitment on fallback', async () => {
    const measure = async (useful: number, wrong: number, model = false) => {
      const history = { sent: 4, quiet: 8, useful, wrong };
      const queue = memoryQueue();
      const read = vi.spyOn(queue, 'outcomeStats').mockResolvedValue(new Map([['mail:message.new', history]]));
      const scorer = createFakeScorer();
      const t = setup({ queue, ...(model ? { pi: { scorer, model: () => 'pi' } } : {}) });
      const mail = await arrive(queue, minutesBefore(1), 'mail', 'message.new');
      const urgent = await arrive(queue, minutesBefore(1), 'mail', 'message.new', { importance: 'critical', subjectAt: minutesAfter(20) });
      await arrive(queue, minutesBefore(1), 'calendar', 'event.created');
      const result = await t.screen(NOW, 100, 2, 'direct');
      expect(read).toHaveBeenCalledWith(expect.any(Date), 'direct');
      expect(result.ordered.some(event => event.id === urgent)).toBe(true);
      if (model) {
        expect(scorer.calls[0]!.inputs.find(input => input.signature === 'mail:message.new')?.history).toEqual(history);
        expect(scorer.calls[0]!.inputs.find(input => input.signature === 'calendar:event.created')?.history).toBeNull();
        expect(t.logs.some(({ fields }) => fields.model === 3 && fields.ratedHistory === 2)).toBe(true);
      }
      expect(result.closed).toBe(0);
      return [(await t.explain()).get(mail)?.priority?.score, ...result.ordered.map(event => event.id === urgent ? 'urgent' : event.source)];
    };
    expect(await measure(0, 0)).toEqual([23, 'urgent', 'mail']);
    expect(await measure(0, 2)).toEqual([23, 'urgent', 'mail']);
    expect(await measure(0, 3)).toEqual([19, 'urgent', 'calendar']);
    expect(await measure(3, 0)).toEqual([34, 'urgent', 'mail']);
    await measure(0, 1, true);
  });

  it.each(['direct', 'legacy'] as const)('settles %s cancellation according to whether fetch started', async route => {
    for (const dispatched of [false, true]) {
      const controller = new AbortController();
      const reason = new Error('caller cancelled');
      const cancel = () => { controller.abort(reason); return new Promise<never>(() => {}); };
      const token = async () => dispatched ? 'synthetic' : cancel();
      const fetcher = vi.fn(cancel);
      const endpoint = 'https://fixture.services.ai.azure.com/api/projects/test';
      const scorer = route === 'direct' ? createPiPriorityScorer({
        projectEndpoint: endpoint, getToken: token, fetcher,
        selection: () => ({ model: 'pi', underlyingModel: 'gpt-6.1-terra', effort: 'low' }),
      }) : createFoundryPriorityScorer({
        foundryProjectEndpoint: endpoint, getCredentialToken: token, fetcher,
        modelCatalogue: { read: async () => ({ source: 'arm', reason: null, deployments: [{
          name: PRIORITY_SCORER_MODEL, model: PRIORITY_SCORER_MODEL, version: '1', sku: 'GlobalStandard', capacity: 1,
          capabilities: ['chat'], reasoningEfforts: ['none'],
        }] }) },
      });
      const { queue, service, store } = setup({ scorer, pi: { scorer, model: () => 'pi' } });
      await arrive(queue, minutesBefore(1), 'calendar', 'event.created');
      await expect(service.screen({ route, now: NOW, limit: 10, budgetDkk: 10, signal: controller.signal,
        turnsAvailable: async () => true })).rejects.toBe(reason);
      expect(fetcher).toHaveBeenCalledTimes(dispatched ? 1 : 0);
      expect((await store.spend.monthTotal(monthKey(NOW))) > 0).toBe(dispatched);
    }
  });

  it('scores waiting events once, stores score, reasons and policy version, orders by score, applies the wait only at claim time, and records the spend apart from turns', async () => {
    const { queue, screen, scorer, explain, store } = setup();
    await store.spend.record({
      runId: 'turn', month: monthKey(NOW), inputTokens: 10, outputTokens: 10, estimatedDkk: 0.25, createdAt: NOW,
    });
    const mail = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    const todo = await arrive(queue, minutesBefore(20), 'todos', 'observation.changed');
    const push = await arrive(queue, minutesBefore(5), 'github', 'push.commits');

    const result = await screen();

    expect(result.ordered.map(({ id }) => id)).toEqual([mail, todo]);
    expect(result).toMatchObject({ closed: 1, collapsed: 0, held: 0, deferred: 0, scoredByModel: 3, scoredByFallback: 0, policyVersion: 1 });
    const records = await explain();
    expect(records.get(mail)?.priority).toMatchObject({ score: 90, method: 'model', policyVersion: 1, reasons: ['policy_match', 'owner_direct'] });
    expect(records.get(push)).toMatchObject({ outcome: 'below priority floor', priority: { score: 6, method: 'model', policyVersion: 1 } });

    const cost = estimateCost('gpt-6-luna', 900 + 3 * 70, 3 * 25).estimatedDkk;
    expect(await store.spend.monthTotalOfKind(monthKey(NOW), 'scoring')).toBeCloseTo(cost, 8);
    expect(await store.spend.monthTotal(monthKey(NOW))).toBeCloseTo(0.25 + cost, 8);

    // 25 halved twice is 6.25, below the floor of 10: the todo closes on its stored score without another model call.
    const later = await screen(minutesAfter(120 + 2 * 360));
    expect(later).toMatchObject({ closed: 1, ordered: [expect.objectContaining({ id: mail })] });
    expect(asFake(scorer).calls).toHaveLength(1);
    expect((await explain()).get(todo)).toMatchObject({ outcome: 'below priority floor', priority: { score: 25, policyVersion: 1, method: 'model' } });
  });

  it('starts no new batch once the wall-time bound is used up, and leaves the rest for the next tick', async () => {
    let clock = 0;
    const scorer = createFakeScorer({
      answer: (request) => {
        clock += 30_000;
        return {
          scores: request.inputs.map((input) => ({ ref: input.ref, ...readRankingContext(request.context, input) })),
          usage: { model: 'gpt-6-luna', inputTokens: 1_000, outputTokens: 100 },
        };
      },
    });
    const { queue, screen } = setup({ scorer, clock: () => clock, maxScreenMs: 60_000 });
    for (let index = 0; index < 4 * SCORE_BATCH_SIZE; index += 1) await arrive(queue, minutesBefore(10), 'todos', 'observation.changed');
    const result = await screen(NOW, 100, 200);
    expect(scorer.calls).toHaveLength(2);
    expect(result).toMatchObject({ scoredByModel: 2 * SCORE_BATCH_SIZE, deferred: 2 * SCORE_BATCH_SIZE });
    expect(result.ordered).toHaveLength(2 * SCORE_BATCH_SIZE);
  });
});

describe('closing and collapsing', () => {
  it('closes below the floor with a reopenable outcome and folds a burst into one lead that each member points to', async () => {
    const { queue, screen, explain } = setup();
    const push = await arrive(queue, minutesBefore(30), 'github', 'push.commits');
    const todos: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      todos.push(await arrive(queue, minutesBefore(60 - index), 'todos', 'observation.changed', { group: 'list-1' }));
    }

    const result = await screen();

    expect(result).toMatchObject({ closed: 1, collapsed: 7 });
    expect(result.ordered).toHaveLength(1);
    const lead = result.ordered[0]!;
    expect(lead.collapsedCount).toBe(7);
    const records = await explain();
    expect(records.get(push)?.outcome).toBe('below priority floor');
    for (const id of todos.filter((candidate) => candidate !== lead.id)) {
      expect(records.get(id)).toMatchObject({ outcome: `collapsed into ${lead.id}`, collapsedInto: lead.id });
    }
    expect(records.get(lead.id)).toMatchObject({ processedAt: null, collapsedCount: 7, collapsedInto: null });
  });

  it('keeps a summary the policy would close until it has been presented once, then lets it follow the floor', async () => {
    const { queue, screen, explain } = setup();
    const group = { group: 'list-1' };
    for (let index = 0; index < 6; index += 1) await arrive(queue, minutesBefore(5), 'todos', 'observation.changed', group);
    const lead = (await screen()).ordered[0]!;

    // The lead has waited long enough to decay below the floor, but nothing has shown it yet.
    const late = minutesAfter(120 + 4 * 360);
    expect(await screen(late)).toMatchObject({ closed: 0, ordered: [expect.objectContaining({ id: lead.id })] });
    expect((await explain()).get(lead.id)?.processedAt).toBeNull();

    const claims = holdingClaims(queue);
    await claims.claimIds(late, [lead.id], 60_000);
    await claims.retryLater([lead.id], new Date(late.getTime() + 60_000));
    expect(await screen(minutesAfter(120 + 4 * 360 + 2))).toMatchObject({ closed: 1 });
    expect((await explain()).get(lead.id)?.outcome).toBe('below priority floor');
  });

  it('closes and folds nothing when it cannot be sure what is left can be answered for: the turn check fails, a score is not stored, a closure is not saved, or the event is past the scoring limit', async () => {
    const burstOf = async (queue: EventQueueStore) => {
      await arrive(queue, minutesBefore(30), 'github', 'push.commits');
      for (let index = 0; index < 7; index += 1) await arrive(queue, minutesBefore(50 - index), 'todos', 'observation.changed', { group: 'list-1' });
    };

    const noTurn = setup({ turns: async () => { throw new Error('database down'); } });
    await burstOf(noTurn.queue);
    expect(await noTurn.screen()).toMatchObject({ closed: 0, collapsed: 0, held: 7 });
    expect([...(await noTurn.explain()).values()].every(({ outcome }) => outcome === null)).toBe(true);

    const base = memoryQueue();
    const unsaved = setup({ queue: { ...base, recordScores: async () => { throw new Error('database down'); } } });
    await burstOf(base);
    expect(await unsaved.screen()).toMatchObject({ closed: 0, collapsed: 0 });
    expect(unsaved.logs.map(({ fields }) => fields.reason)).toContain('scores_not_saved');

    const settled = memoryQueue();
    const unsettled = setup({ queue: { ...settled, settle: async () => { throw new Error('database down'); } } });
    await burstOf(settled);
    expect(await unsettled.screen()).toMatchObject({ closed: 0, collapsed: 0 });
    expect(unsettled.logs.map(({ fields }) => fields.reason)).toContain('closures_not_saved');

    // Events past the scoring limit of one tick stay open until they have a stored score.
    const limited = setup();
    for (let index = 0; index < MAX_SCORED_PER_SCREEN + 10; index += 1) {
      await arrive(limited.queue, minutesBefore(30), 'github', 'push.commits', { group: 'repo-a' });
    }
    await limited.screen();
    expect([...(await limited.explain()).values()].filter(({ outcome }) => outcome === null)).toHaveLength(10);
  });
});

describe('when the scorer fails', () => {
  const down = (): { scorer: FakeScorer; setDown: (value: boolean) => void } => {
    let isDown = true;
    const scorer = createFakeScorer({
      answer: (request): ScorerAnswer => isDown
        ? { scores: [], failure: 'unavailable' }
        : {
          scores: request.inputs.map((input) => ({ ref: input.ref, ...readRankingContext(request.context, input) })),
          usage: { model: 'gpt-6-luna', inputTokens: 1_000, outputTokens: 100 },
        },
    });
    return { scorer, setDown: (value) => { isDown = value; } };
  };

  it('falls back to the deterministic order, never closes on it however high the floor is set, and tries the model again later', async () => {
    const { scorer, setDown } = down();
    const { queue, screen, explain, store } = setup({ scorer });
    const previous = await store.priorities.current();
    store.priorities.current = async () => ({ ...previous, floorScore: 90, version: 2 });
    const mail = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    const todo = await arrive(queue, minutesBefore(20), 'todos', 'observation.changed');
    const push = await arrive(queue, minutesBefore(5), 'github', 'push.commits');

    const first = await screen(minutesAfter(120 + 6 * 360));
    expect(first.ordered[0]!.id).toBe(mail);
    expect(first.ordered.map(({ id }) => id).sort()).toEqual([mail, todo, push].sort());
    expect(first).toMatchObject({ scoredByModel: 0, scoredByFallback: 3, closed: 0, collapsed: 0 });
    const records = await explain();
    expect(records.get(mail)?.priority).toMatchObject({ method: 'fallback', reasons: ['scorer_unavailable', 'owner_direct'], score: 50 });
    expect([...records.values()].every(({ outcome }) => outcome === null)).toBe(true);

    await screen(minutesAfter(120 + 6 * 360 + 1));
    expect(scorer.calls).toHaveLength(1);

    setDown(false);
    const recovered = await screen(minutesAfter(120 + 6 * 360 + 6));
    expect(scorer.calls).toHaveLength(2);
    expect(recovered).toMatchObject({ scoredByModel: 3 });
    expect((await explain()).get(mail)?.priority).toMatchObject({ method: 'model', score: 90 });
  });

  it('falls back for the events a usable answer leaves out or scores outside 0 to 100, refuses reason codes the model must not set, and backs off when no entry is usable', async () => {
    const { queue, screen, explain } = setup({
      scorer: createFakeScorer({
        answer: ({ inputs }) => ({
          scores: inputs.flatMap(({ ref, signature }): ScorerAnswer['scores'][number][] => {
            if (signature === 'todos:observation.changed') return [{ ref, score: 77, reasons: ['policy_match' as const] }];
            if (signature === 'todos:other.kind') return [{ ref, score: 140, reasons: ['policy_match' as const] }];
            if (signature === 'todos:third.kind') return [{ ref, score: 60, reasons: ['budget_cap' as const, 'scorer_unavailable' as const] }];
            return [];
          }),
          usage: { model: 'gpt-6-luna', inputTokens: 100, outputTokens: 10 },
        }),
      }),
    });
    const kept = await arrive(queue, minutesBefore(10), 'todos', 'observation.changed');
    const tooHigh = await arrive(queue, minutesBefore(9), 'todos', 'other.kind');
    const fakeCause = await arrive(queue, minutesBefore(8), 'todos', 'third.kind');
    const leftOut = await arrive(queue, minutesBefore(7), 'mail', 'message.new', ownerMail);
    await screen();
    const records = await explain();
    expect(records.get(kept)?.priority).toMatchObject({ method: 'model', score: 77 });
    expect(records.get(tooHigh)?.priority).toMatchObject({ method: 'fallback' });
    expect(records.get(fakeCause)?.priority).toMatchObject({ method: 'model', score: 60, reasons: ['policy_match'] });
    expect(records.get(leftOut)?.priority).toMatchObject({ method: 'fallback', reasons: ['scorer_unavailable', 'owner_direct'] });

    // An answer with no usable entry is a failure too, so it backs off instead of paying for the same batch again.
    const unusable = setup({
      scorer: createFakeScorer({
        answer: ({ inputs }) => ({
          scores: inputs.map(({ ref }) => ({ ref: ref + 100, score: 50, reasons: ['policy_match' as const] })),
          usage: { model: 'gpt-6-luna', inputTokens: 100, outputTokens: 10 },
        }),
      }),
    });
    await arrive(unusable.queue, minutesBefore(10), 'todos', 'observation.changed');
    await unusable.screen();
    await arrive(unusable.queue, minutesBefore(9), 'todos', 'observation.changed');
    expect(await unusable.screen(minutesAfter(1))).toMatchObject({ scoredByModel: 0, scoredByFallback: 1 });
    expect(asFake(unusable.scorer).calls).toHaveLength(1);
  });

  it('orders by the built-in numbers without calling the model, and closes nothing, when the policy cannot be read', async () => {
    const { queue, screen, scorer, explain } = setup({
      policies: {
        current: async () => { throw new Error('database down'); },
      },
    });
    const mail = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    // A stored score far below the floor must not close anything on built-in defaults either.
    const low = await arrive(queue, minutesBefore(120 + 6 * 360), 'github', 'push.commits');
    await queue.recordScores([{ id: low, priority: { score: 2, reasons: ['policy_demoted'], policyVersion: 1, method: 'model', scoredAt: NOW } }]);
    const result = await screen();
    expect(result.ordered.map(({ id }) => id)).toEqual(expect.arrayContaining([mail, low]));
    expect(result).toMatchObject({ closed: 0, collapsed: 0, policyVersion: 0 });
    expect(asFake(scorer).calls).toHaveLength(0);
    expect((await explain()).get(low)?.outcome).toBeNull();
  });

  it('logs counts and codes only, never event content, even when the scorer throws', async () => {
    const { queue, screen, logs } = setup({ scorer: createFakeScorer({ answer: () => { throw new Error('SECRET-SUMMARY leaked'); } }) });
    const mail = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    expect((await screen()).ordered.map(({ id }) => id)).toEqual([mail]);
    expect(JSON.stringify(logs)).not.toMatch(/SECRET/u);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('gives the scorer what each event says, so two events of one class can score apart, and keeps that text out of the logs', async () => {
    const scorer = createFakeScorer({
      answer: ({ inputs }) => ({
        scores: inputs.map(input => ({ ref: input.ref, score: input.content?.includes('kiln') ? 80 : 20, reasons: ['policy_match' as const] })),
        usage: { model: 'gpt-6-luna', inputTokens: 100, outputTokens: 20 },
      }),
    });
    const { queue, screen, logs, explain } = setup({ scorer });
    const withContent = async (content: string) => (await queue.enqueue({
      ...eventInput('mail', 'message.new', ownerMail), detail: { content },
    }, minutesBefore(10))).id;
    const urgent = await withContent('From: Ada Example | Subject: The kiln is leaking | Snippet: please call back today');
    const routine = await withContent('From: Shop Example | Subject: Sample sale this weekend');

    await screen();

    const sent = asFake(scorer).calls.flatMap(call => call.inputs.map(input => input.content));
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size).toBe(2);
    const records = await explain();
    expect(records.get(urgent)?.priority?.score).toBe(80);
    expect(records.get(routine)?.priority?.score).toBe(20);
    expect(JSON.stringify(logs)).not.toMatch(/kiln|Ada Example|Sample sale/u);
    expect(logs.length).toBeGreaterThan(0);
  });
});

describe('the monthly cap', () => {
  it('does not call the model when the cap leaves no room, and falls back with that reason', async () => {
    const { queue, screen, scorer, store, explain } = setup();
    await store.spend.record({
      runId: 'earlier', month: monthKey(NOW), inputTokens: 1, outputTokens: 1, estimatedDkk: 99.995, createdAt: NOW,
    });
    const mail = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    const push = await arrive(queue, minutesBefore(10), 'github', 'push.commits');

    const result = await screen(NOW, 100);

    expect(asFake(scorer).calls).toHaveLength(0);
    expect(result.ordered.map(({ id }) => id)).toEqual([mail, push]);
    expect(result).toMatchObject({ closed: 0 });
    expect((await explain()).get(mail)?.priority).toMatchObject({ method: 'fallback', reasons: ['budget_cap', 'owner_direct'] });
  });

  it('reserves the scorer before inference and replaces the same hold once, outside turn accounting', async () => {
    const { spend } = createMemoryProactiveStore();
    const month = monthKey(NOW);
    const scorer = createFakeScorer({ worstCaseDkk: 0.02 });
    const answer = scorer.score.bind(scorer);
    let held = 0;
    let reported = 0;
    scorer.score = async (...args) => {
      held = await spend.monthTotal(month);
      reported = await spend.monthTotal(month, 'reported');
      return answer(...args);
    };
    const { queue, screen } = setup({ spend, scorer });
    await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    await screen();
    expect(held).toBe(0.02);
    expect(reported).toBe(0);
    expect(await spend.monthTotal(month)).toBe(await spend.monthTotalOfKind(month, 'scoring'));
    expect(await spend.monthTotal(month)).toBeGreaterThan(0);
    expect(await spend.monthTotalOfKind(month, 'turn')).toBe(0);
  });

  it('retains the cap hold without reporting a cost when a scorer cannot confirm usage', async () => {
    const scorer = createFakeScorer({ worstCaseDkk: 0.02, answer: () => ({ scores: [], failure: 'invalid', usageUnknown: true }) });
    const { queue, screen, store } = setup({ scorer });
    await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    await screen();
    expect(await store.spend.monthTotal(monthKey(NOW))).toBe(0.02);
    expect(await store.spend.monthTotal(monthKey(NOW), 'reported')).toBe(0);
  });

  it('starts no scoring when the reservation cannot be confirmed', async () => {
    const { spend } = createMemoryProactiveStore();
    const scorer = createFakeScorer();
    const reserve = spend.reserveSpend!;
    spend.reserveSpend = async input => { await reserve(input); throw new Error('ack lost'); };
    const { queue, screen } = setup({ spend, scorer });
    await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    await screen();
    expect(scorer.calls).toHaveLength(0);
    expect(await spend.monthTotal(monthKey(NOW))).toBe(0);
  });

  it('fails closed when a spend record cannot be stored: no further model call until it is, and nothing is lost', async () => {
    const store = createMemoryProactiveStore();
    let failing = true;
    const spend: Pick<ProactiveSpendStore, 'monthTotal' | 'record'> = {
      monthTotal: (month) => store.spend.monthTotal(month),
      record: async (input) => {
        if (failing) throw new Error('database down');
        return store.spend.record(input);
      },
    };
    const scorer = createFakeScorer();
    const { queue, screen, logs } = setup({ scorer, spend });
    for (let index = 0; index < 2 * SCORE_BATCH_SIZE; index += 1) await arrive(queue, minutesBefore(10), 'todos', 'observation.changed');

    const first = await screen();
    // The first answer was paid for and is used. The second batch must not be called while that spend is unrecorded.
    expect(scorer.calls).toHaveLength(1);
    expect(first).toMatchObject({ scoredByModel: SCORE_BATCH_SIZE, scoredByFallback: SCORE_BATCH_SIZE, closed: 0 });
    expect(logs.map(({ fields }) => fields.reason)).toContain('spend_not_recorded');

    failing = false;
    await screen(minutesAfter(6));
    expect(scorer.calls).toHaveLength(2);
    const each = estimateCost('gpt-6-luna', 900 + SCORE_BATCH_SIZE * 70, SCORE_BATCH_SIZE * 25).estimatedDkk;
    expect(await store.spend.monthTotalOfKind(monthKey(NOW), 'scoring')).toBeCloseTo(2 * each, 8);
  });
});

describe('policy versions', () => {
  it('keeps the original score and audit version when only numeric controls change', async () => {
    const { queue, screen, scorer, store, explain } = setup();
    const push = await arrive(queue, minutesBefore(10), 'github', 'push.commits');
    const mail = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    const todo = await arrive(queue, minutesBefore(10), 'todos', 'observation.changed');
    await screen();
    expect((await explain()).get(todo)?.priority).toMatchObject({ policyVersion: 1, score: 25 });
    expect(asFake(scorer).calls).toHaveLength(1);

    const previous = await store.priorities.current();
    store.priorities.current = async () => ({ ...previous, floorScore: 20, version: 2 });
    await screen();
    expect(asFake(scorer).calls).toHaveLength(1);
    expect((await explain()).get(todo)).toMatchObject({ priority: { policyVersion: 1, score: 25 } });
    expect((await explain()).get(push)).toMatchObject({ outcome: 'below priority floor', priority: { policyVersion: 1, score: 6 } });

    expect((await explain()).get(mail)?.priority?.policyVersion).toBe(1);
  });
});

describe('the first look at screening', () => {
  const byClass = (scores: Record<string, number>) => createFakeScorer({
    answer: ({ inputs }) => ({
      scores: inputs.map((input) => ({ ref: input.ref, score: scores[input.signature.split(':')[0]!] ?? 25, reasons: ['policy_match'] })),
      usage: { model: 'gpt-6-luna', inputTokens: 1_000, outputTokens: 100 },
    }),
  });

  it('says what wakes PI and what waits, takes what wakes PI first within the limit, names the earliest forced wake and logs counts only', async () => {
    const { queue, screen, logs } = setup({ scorer: byClass({ mail: 25, todos: 30 }) });
    // A mail that has waited past the target less its margin wakes PI by itself, although waiting todos outrank it.
    const overdue = await arrive(queue, minutesBefore(100), 'mail', 'message.new', ownerMail);
    const fresh = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);
    const todo = await arrive(queue, minutesBefore(6), 'todos', 'observation.changed');
    await arrive(queue, minutesBefore(5), 'todos', 'observation.changed');

    const result = await screen(NOW, 100, 2);

    expect(result).toMatchObject({ wake: 1, wait: 3, nextForcedAt: minutesAfter(80) });
    expect(result.ordered.map(({ id }) => id)).toEqual([todo, overdue]);
    expect(result.decisions.get(fresh)).toEqual({ decision: 'wait', forcedAt: minutesAfter(80) });
    expect(logs.find(({ fields }) => fields.event === 'pi.priority')?.fields).toMatchObject({ wake: 1, wait: 3, closed: 0 });
  });
});

it('scores transient evidence in memory against the current picture, rescoring only when that picture changes', async () => {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const scorer = createFakeScorer();
  let text = 'Waiting for revised capacity';
  const service = createPriorityService({ queue, policies: store.priorities, scorer, spend: store.spend,
    context: async () => { if (!text) throw new Error('unavailable'); return { text, related: () => [0] }; },
    sourceInputs: async events => new Map(events.map(event => [event.id, { content: 'Transient observation' }])) });
  await arrive(queue, NOW, 'x', 'watch.matched', { group: 'same' });
  const screen = () => service.screen({ now: NOW, limit: 10, signal: new AbortController().signal,
    budgetDkk: 100, turnsAvailable: async () => true });
  await screen();
  const unchanged = await screen();
  expect(scorer.calls).toHaveLength(1);
  expect(scorer.calls[0]?.inputs[0]).toMatchObject({ content: 'Transient observation', related: [0] });
  expect(JSON.stringify(unchanged.ordered)).not.toContain('Transient observation');
  text = '';
  const degraded = await screen();
  expect(degraded.ordered).toHaveLength(1);
  expect(degraded).toMatchObject({ closed: 0, wake: 1, wait: 0 });
  expect(scorer.calls).toHaveLength(1);
  text = 'Decision made';
  await screen();
  expect(scorer.calls).toHaveLength(2);
  expect(scorer.calls[1]?.context).toContain(text);
});

it('ignores conflicting stored rules and pre-cutover scores through outages, P0 edits and Notes toggles without watches', async () => {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const legacy = { ...await store.priorities.current(), text: 'LEGACY_ONLY GitHub scores low.' };
  const id = await arrive(queue, NOW, 'github', 'push.commits');
  const old = { score: 1, method: 'model' as const, reasons: ['policy_demoted' as const], policyVersion: 1, scoredAt: NOW };
  await queue.recordScores([{ id, priority: old }]);
  let enabled = true;
  let mode = 'partial';
  let visible = 'GitHub matters most. ';
  let tail = 'first';
  const searchByPath = vi.fn(async (_path: string, _limit: number, _signal: AbortSignal, offset?: number) => {
    if (offset) throw new Error('incomplete page');
    const hit = { path: 'p0.md', heading: 'Projects', content: visible + 'Context '.repeat(400) + tail };
    if (mode === 'partial') return Array.from({ length: P0_PATH_SEARCH_LIMIT }, () => hit);
    if (mode === 'missing') return [];
    return [hit];
  });
  const scorer = createFakeScorer();
  const service = createPriorityService({
    queue, scorer, policies: { current: async () => legacy }, spend: store.spend,
    context: signal => readEventRankingContext(enabled, { searchByPath }, undefined, signal),
  });
  const screen = () => service.screen({ now: NOW, limit: 10, signal: new AbortController().signal,
    budgetDkk: 100, turnsAvailable: async () => true });
  for (mode of ['partial', 'missing']) {
    expect(await screen()).toMatchObject({ wake: 1, wait: 0, closed: 0, collapsed: 0, scoredByFallback: 1 });
  }
  expect(scorer.calls).toHaveLength(0);
  expect((await queue.explain({ limit: 1 }))[0]?.priority).toEqual(old);
  mode = 'ready';
  expect(await screen()).toMatchObject({ wake: 1, closed: 0, scoredByModel: 1 });
  expect(scorer.calls[0]?.context).toContain('GitHub matters most');
  expect(await screen()).toMatchObject({ scoredByModel: 0 });
  tail = 'second';
  expect(await screen()).toMatchObject({ scoredByModel: 0 });
  expect(scorer.calls).toHaveLength(1);
  visible = 'Calendar first. ';
  expect(await screen()).toMatchObject({ scoredByModel: 1 });
  expect(scorer.calls[1]?.context).toContain('Calendar first');
  enabled = false;
  const queued = await queue.enqueue({ ...eventInput('notes', 'vault.priority_changed'),
    detail: { content: 'PRIVATE_QUEUED_P0' } }, NOW);
  searchByPath.mockClear();
  expect(await screen()).toMatchObject({ scoredByModel: 1 });
  expect(scorer.calls[2]?.context).toBe('');
  expect(searchByPath).not.toHaveBeenCalled();
  expect(JSON.stringify(scorer.calls)).not.toContain('PRIVATE_QUEUED_P0');
  await queue.settle([{ id: queued.id, outcome: 'source disabled' }], NOW);
  enabled = true;
  expect(await screen()).toMatchObject({ wake: 0, wait: 1, scoredByModel: 1 });
  expect(scorer.calls).toHaveLength(4);
  expect(JSON.stringify(scorer.calls)).not.toContain('LEGACY_ONLY');
});

it('treats obsolete scores as unscored before limiting a backlog, including while rescoring is deferred', async () => {
  const { queue, screen } = setup();
  const ids = [];
  for (let i = 0; i <= SCREEN_WINDOW; i++) ids.push(await arrive(queue, minutesBefore(SCREEN_WINDOW - i), 'todos', 'item.changed'));
  await queue.recordScores(ids.map((id, i) => ({ id, priority: {
    score: i === 0 ? 1 : 100, reasons: ['policy_match'], policyVersion: 1, method: 'model', scoredAt: NOW, contextHash: 'a'.repeat(64),
  } })));
  const result = await screen(NOW, 100, SCREEN_WINDOW);
  expect(result).toMatchObject({ deferred: SCREEN_WINDOW - MAX_SCORED_PER_SCREEN, closed: 0, scoredByModel: MAX_SCORED_PER_SCREEN });
  expect(result.ordered.map(e => e.id)).toContain(ids[0]);
  expect(result.ordered.every(e => e.priority?.contextHash?.startsWith('p0:'))).toBe(true);
});

it('rescans a low score from an older writer before cutting a 501-row window, even with a current prefix', async () => {
  const { queue, screen } = setup();
  const id = await arrive(queue, NOW, 'todos', 'item.changed');
  const original = (await screen()).ordered[0]!.priority!;
  // Older binaries update the score columns without touching priority_context.
  await queue.recordScores([{ id, priority: { ...original, score: 1 } }]);
  for (let i = 0; i < SCREEN_WINDOW; i++) {
    const other = await arrive(queue, minutesBefore(i + 1), 'todos', 'item.changed');
    await queue.recordScores([{ id: other, priority: original }]);
  }
  const result = await screen(NOW, 100, SCREEN_WINDOW);
  expect(result.scoredByModel).toBe(1);
  expect(result.ordered.find(row => row.id === id)?.priority?.score).toBe(original.score);
});

describe('on the background route', () => {
  const model = () => 'gpt-6.1-terra';
  const background = () => createFakeScorer({
    answer: ({ context, inputs }) => ({
      scores: inputs.map((input) => ({ ref: input.ref, ...readRankingContext(context, input) })),
      usage: { model: 'gpt-6.1-terra', inputTokens: 500, outputTokens: 50 },
    }),
  });

  it('screens only with PI\'s scorer, and rescores whenever the route or the background model changes', async () => {
    const pi = background();
    let selected = 'gpt-6.1-terra';
    const { queue, screen, scorer, store } = setup({ pi: { model: () => selected, scorer: pi } });
    const mail = await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);

    await screen(NOW, 100, 30, 'direct');
    await screen(NOW, 100, 30, 'direct');
    expect(pi.calls).toHaveLength(1);
    expect(asFake(scorer).calls).toHaveLength(0);
    expect(await store.spend.monthTotalOfKind(monthKey(NOW), 'scoring'))
      .toBeCloseTo(estimateCost('gpt-6.1-terra', 500, 50).estimatedDkk, 8);

    selected = 'gpt-6.1-sol';
    await screen(NOW, 100, 30, 'direct');
    expect(pi.calls).toHaveLength(2);
    await screen();
    expect(asFake(scorer).calls).toHaveLength(1);
    await screen(NOW, 100, 30, 'direct');
    expect(pi.calls).toHaveLength(3);
    expect((await queue.explain({ limit: 1 }))[0]).toMatchObject({ id: mail, processedAt: null });
  });

  it('counts another model\'s scoring tokens at the highest verified rate, never at that model\'s own lower one', async () => {
    const usage = { model: 'gpt-6-luna', inputTokens: 500, outputTokens: 50, pricingUnverified: true as const };
    const pi = createFakeScorer({ answer: () => ({ scores: [], failure: 'invalid', usage }) });
    const { queue, screen, store } = setup({ pi: { model, scorer: pi } });
    await arrive(queue, minutesBefore(10), 'mail', 'message.new', ownerMail);

    await screen(NOW, 100, 30, 'direct');

    expect(await store.spend.monthTotal(monthKey(NOW), 'reported')).toBe(0);
    expect(await store.spend.monthTotal(monthKey(NOW)))
      .toBeCloseTo(estimateCost('unknown', 500, 50).estimatedDkk, 8);
  });

  it('never asks the legacy scorer, wakes rather than closes when PI\'s cannot be used, and backs each off on its own', async () => {
    const failing = createFakeScorer({ answer: () => ({ scores: [], failure: 'unavailable' }) });
    for (const pi of [undefined, { model, scorer: failing }]) {
      const { queue, screen, scorer } = setup(pi ? { pi } : {});
      await arrive(queue, minutesBefore(10), 'github', 'push.commits');
      const result = await screen(NOW, 100, 30, 'direct');
      expect(result).toMatchObject({ closed: 0, collapsed: 0, wake: 1, wait: 0, scoredByFallback: 1 });
      await screen(NOW, 100, 30, 'direct');
      expect(asFake(scorer).calls).toHaveLength(0);
      await screen();
      expect(asFake(scorer).calls).toHaveLength(1);
    }
    expect(failing.calls).toHaveLength(1);
  });

  it('scores rated history on PI’s model, and never closes an event on a refused or unusable answer', async () => {
    const rated = new Map([
      ['mail:message.new', { sent: 4, quiet: 0, useful: 3, wrong: 0 }],
      ['github:push.commits', { sent: 4, quiet: 0, useful: 0, wrong: 3 }],
    ]);
    for (const answer of ['scores', 'prose', 'incomplete', 'refused_request'] as const) {
      // Stands in for the endpoint that accepts what the wake sends, and ranks what the request says the owner rated.
      const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { text?: unknown; input: { role: string; content: { text: string }[] }[] };
        if (answer === 'refused_request' || body.text || body.input.some(item => item.role !== 'user')) {
          return Response.json({ error: { param: 'input', code: 'invalid_payload' } }, { status: 400 });
        }
        const prompt = body.input[0]!.content[0]!.text;
        const events = JSON.parse(prompt.slice(prompt.indexOf('Events:\n') + 8)) as
          { ref: number; history: { useful: number; wrong: number } }[];
        const ranking = JSON.stringify({ scores: events.map(({ ref, history }) => (
          { ref, score: history.useful > history.wrong ? 90 : 1, reasons: ['policy_match'] })) });
        return Response.json({ status: answer === 'incomplete' ? 'incomplete' : 'completed', model: 'gpt-6-luna',
          usage: { input_tokens: 900, output_tokens: 60 },
          output: [{ type: 'message', content: [{ type: 'output_text', text: answer === 'prose' ? `Scores: ${ranking}` : ranking }] }] });
      });
      const queue = memoryQueue();
      vi.spyOn(queue, 'outcomeStats').mockResolvedValue(rated);
      const scorer = createPiPriorityScorer({
        projectEndpoint: 'https://fixture.services.ai.azure.com/api/projects/test', getToken: async () => 'synthetic', fetcher,
        selection: () => ({ model: 'gpt-6-luna', underlyingModel: 'gpt-6-luna', effort: 'medium' }),
      });
      const t = setup({ queue, pi: { scorer, model: () => 'gpt-6-luna' } });
      const useful = await arrive(queue, minutesBefore(1), 'mail', 'message.new');
      const unwanted = await arrive(queue, minutesBefore(1), 'github', 'push.commits');

      const result = await t.screen(NOW, 100, 30, 'direct');
      const stored = await t.explain();
      expect(fetcher).toHaveBeenCalledTimes(1);
      if (answer === 'scores') {
        expect(result).toMatchObject({ scoredByModel: 2, scoredByFallback: 0, closed: 1 });
        expect(result.ordered.map(event => event.id)).toEqual([useful]);
        expect(stored.get(useful)!.priority!.score).toBeGreaterThan(stored.get(unwanted)!.priority!.score);
        expect(t.logs.some(({ fields }) => fields.ratedHistory === 2)).toBe(true);
        continue;
      }
      expect(result).toMatchObject({ scoredByModel: 0, scoredByFallback: 2, closed: 0 });
      expect([useful, unwanted].map(id => stored.get(id)?.priority?.method)).toEqual(['fallback', 'fallback']);
      // What the backend's own logger lets through to telemetry.
      const records: string[] = [];
      createLogger({ logLevel: 'info' }, undefined, new Writable({ write(chunk: Buffer, _encoding, done) {
        records.push(chunk.toString()); done();
      } })).warn(t.logs.find(({ fields }) => fields.reason === 'scorer_failed')!.fields, 'pi.priority');
      expect(JSON.parse(records[0]!)).toMatchObject({ failure: {
        prose: 'invalid_scores', incomplete: 'incomplete_response', refused_request: 'http_400.invalid_payload.input',
      }[answer] });
    }
  });

  it('closes an already delivered event without paying for a score, and never closes one by age', async () => {
    const pi = background();
    let delivered = '';
    const { queue, screen, explain } = setup({
      pi: { model, scorer: pi },
      sourceInputs: async (events) => new Map(events.filter(({ id }) => id === delivered)
        .map(({ id }) => [id, { receipt: 'x:inbox_only' as const }])),
    });
    delivered = await arrive(queue, minutesBefore(10), 'x', 'watch.matched');
    const todo = await arrive(queue, minutesBefore(20), 'todos', 'observation.changed');

    await screen(NOW, 100, 30, 'direct');
    expect(pi.calls[0]!.inputs.map(({ signature }) => signature)).toEqual(['todos:observation.changed']);
    expect((await explain()).get(delivered)?.outcome).toBe('x:inbox_only');

    const later = await screen(minutesAfter(120 + 2 * 360), 100, 30, 'direct');
    expect(later).toMatchObject({ closed: 0, ordered: [expect.objectContaining({ id: todo })] });
  });
});

