import { describe, expect, it, vi } from 'vitest';
import { createMemoryProactiveStore } from '../store.js';
import type { ProactiveSource } from '../types.js';
import { createNowCardChannel, createPushChannel } from './channels.js';
import { createMemoryEventQueueStore, type EventQueueStore } from './event-queue.js';
import { claimsHeld, holdingClaims } from './lease-guard.js';
import { createMemoryOutreachStore } from './outreach-store.js';
import { createEventPath } from './wiring.js';
import { createEventPipeline, MAX_MODEL_BATCHES_PER_DAY, MAX_PUSHES_PER_DAY } from './pipeline.js';
import type { EventReasoner, ReasonerResult } from './reasoner.js';
import type { OutreachChannel, ProactiveEventInput } from './types.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-11-15T10:00:00.000Z');
const signal = new AbortController().signal;

function event(partial: Partial<ProactiveEventInput> = {}): ProactiveEventInput {
  return {
    source: 'worker', kind: 'task.needs_attention', dedupeKey: `k-${Math.random()}`,
    summary: 'Worker needs attention', occurredAt: new Date(NOW.getTime() - 60_000), ...partial,
  };
}

function setup(reasonerResult: (ids: string[]) => Partial<ReasonerResult> = () => ({ decisions: [], quiet: [] })) {
  let clock = NOW;
  const queue = createMemoryEventQueueStore();
  const outreach = createMemoryOutreachStore();
  const store = createMemoryProactiveStore(OWNER);
  const readProfile = vi.fn(async () => ({ 'profile.about_me': JSON.stringify('I work outdoors.') }));
  const reason = vi.fn(async (input: { events: { id: string }[] }): Promise<ReasonerResult> => ({
    decisions: [], quiet: [], usage: { model: 'gpt-6.1-terra', inputTokens: 5_000, outputTokens: 500 },
    ...reasonerResult(input.events.map(({ id }) => id)),
  }));
  const reasoner: EventReasoner = { worstCaseDkk: () => 0.35, reason: reason as unknown as EventReasoner['reason'] };
  const record = vi.fn(async () => true);
  const send = vi.fn(async () => ({ status: 'sent' as const, reason: null, attempted: 1, accepted: 1, statusCode: 201 }));
  const channels: OutreachChannel[] = [createNowCardChannel({ record }), createPushChannel(send)];
  const contextSource: ProactiveSource = {
    id: 'todos', label: 'Todos',
    async read() { return { source: 'todos', state: 'ok', reason: null, observedAt: NOW.toISOString(), facts: [] }; },
  };
  const pipeline = createEventPipeline({
    queue, outreach, store, reasoner, contextSources: [contextSource], channels, now: () => clock,
    settingsStore: { read: readProfile, write: async () => {} },
  });
  const enqueue = async (input: ProactiveEventInput) => {
    const result = await queue.enqueue(input, clock);
    pipeline.wake();
    return result.id;
  };
  return { queue, outreach, store, reason, readProfile, record, send, pipeline, enqueue, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

describe('event pipeline', () => {
  it('stays idle and reads nothing while nothing is queued', async () => {
    const { pipeline, queue, readProfile } = setup();
    const hasWork = vi.spyOn(queue, 'hasWork');
    const claim = vi.spyOn(queue, 'claim');
    expect((await pipeline.tick(signal)).outcome).toBe('idle');
    expect(hasWork).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(readProfile).not.toHaveBeenCalled();
  });

  it('sends GitHub events to the reasoner while filtering a duplicate deployment alert', async () => {
    const { pipeline, enqueue, reason, queue } = setup();
    await enqueue(event({ source: 'github', kind: 'workflow_run.success' }));
    await enqueue(event({ source: 'alert', kind: 'deployment_failure' }));
    const result = await pipeline.tick(signal);
    expect(result).toMatchObject({ outcome: 'done', claimed: 2, dropped: 1 });
    expect(reason).toHaveBeenCalledTimes(1);
    expect(reason).toHaveBeenCalledWith(expect.objectContaining({ aboutMe: 'I work outdoors.' }), expect.anything());
    expect(await queue.hasWork(NOW)).toBe(false);
  });

  it('sends a low-tier decision to the Now feed only', async () => {
    const { pipeline, enqueue, record, send, outreach } = setup((ids) => ({
      decisions: [{ eventIds: ids, tier: 'low', title: 'Deploy failed', body: 'Main is red again.', why: 'blocks work', category: 'status' }],
    }));
    await enqueue(event());
    const result = await pipeline.tick(signal);
    expect(result).toMatchObject({ outcome: 'done', outreach: 1 });
    expect(record).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    const [row] = await outreach.recent(5, new Date(0));
    expect(row).toMatchObject({ tier: 'low', rating: null });
    expect(row?.delivery).toEqual([{ channel: 'now_card', status: 'sent', reason: null }]);
  });

  it.each(['medium', 'high'] as const)('pushes a %s-tier decision and does not add a Now card', async (tier) => {
    const { pipeline, enqueue, record, send, outreach } = setup((ids) => ({
      decisions: [{ eventIds: ids, tier, title: 'Prod down', body: 'Deploy failed.', why: 'urgent', category: 'status' }],
    }));
    await enqueue(event());
    await pipeline.tick(signal);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ kind: 'insight', bypassQuietHours: true, count: 1 });
    expect(record).not.toHaveBeenCalled();
    const [row] = await outreach.recent(5, new Date(0));
    expect(row?.pushedAt).not.toBeNull();
  });

  it('downgrades pushes to a card once the daily push budget is used', async () => {
    const { pipeline, enqueue, send, record, advance } = setup((ids) => ({
      decisions: ids.map((id) => ({ eventIds: [id], tier: 'medium' as const, title: 'Note', body: 'Body', why: 'why', category: 'status' as const })),
    }));
    for (let index = 0; index < MAX_PUSHES_PER_DAY + 1; index += 1) {
      await enqueue(event({ source: index % 2 === 0 ? 'worker' : 'mail' }));
      advance(1_000);
      await pipeline.tick(signal);
    }
    expect(send).toHaveBeenCalledTimes(MAX_PUSHES_PER_DAY);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('records quiet and uncovered events with the model\'s reason and never delivers', async () => {
    const { pipeline, enqueue, send, record, queue } = setup((ids) => ({
      quiet: [{ eventId: ids[0]!, why: 'routine' }],
    }));
    await enqueue(event());
    await enqueue(event());
    const result = await pipeline.tick(signal);
    expect(result).toMatchObject({ outcome: 'done', claimed: 2, outreach: 0 });
    expect(await queue.hasWork(new Date(NOW.getTime() + 3_600_000))).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('keeps events and retries later when the model is unavailable, but still records billed tokens', async () => {
    const { pipeline, enqueue, store, advance, reason } = setup();
    reason.mockResolvedValueOnce({ decisions: [], quiet: [], reason: 'invalid_model_output', usage: { model: 'gpt-6.1-terra', inputTokens: 1_000_000, outputTokens: 0 } });
    await enqueue(event());
    expect((await pipeline.tick(signal)).outcome).toBe('invalid_model_output');
    expect(await store.spend.monthTotal('2026-11')).toBeCloseTo(6.7, 3);
    expect((await pipeline.tick(signal)).outcome).toBe('idle');
    advance(6 * 60_000);
    expect((await pipeline.tick(signal)).outcome).toBe('done');
  });

  it('stops at the hard monthly budget without calling the model', async () => {
    const { pipeline, enqueue, store, reason } = setup();
    await store.settings.patch({ monthlyBudgetDkk: 100 });
    await store.spend.record({ runId: 'r', month: '2026-11', inputTokens: 0, outputTokens: 0, estimatedDkk: 99.9, createdAt: NOW });
    await enqueue(event());
    expect((await pipeline.tick(signal)).outcome).toBe('budget_exhausted');
    expect(reason).not.toHaveBeenCalled();
  });

  it('stops after the daily model-call cap', async () => {
    const { pipeline, enqueue, reason, advance } = setup();
    for (let index = 0; index < MAX_MODEL_BATCHES_PER_DAY; index += 1) {
      await enqueue(event({ source: index % 2 === 0 ? 'worker' : 'mail' }));
      advance(1_000);
      await pipeline.tick(signal);
    }
    await enqueue(event());
    expect((await pipeline.tick(signal)).outcome).toBe('daily_cap');
    expect(reason).toHaveBeenCalledTimes(MAX_MODEL_BATCHES_PER_DAY);
  });

  it('keeps a deferred retry when a newer event wakes the pipeline first', async () => {
    const { pipeline, enqueue, reason, advance } = setup();
    reason.mockResolvedValueOnce({ decisions: [], quiet: [], reason: 'invalid_model_output' });
    await enqueue(event({ summary: 'first' }));
    expect((await pipeline.tick(signal)).outcome).toBe('invalid_model_output');
    advance(60_000);
    await enqueue(event({ summary: 'second' }));
    expect((await pipeline.tick(signal)).outcome).toBe('done');
    expect(reason).toHaveBeenCalledTimes(2);
    // Nothing else wakes the pipeline: the first event must come back on its own once its retry is due.
    expect((await pipeline.tick(signal)).outcome).toBe('idle');
    advance(6 * 60_000);
    expect((await pipeline.tick(signal)).outcome).toBe('done');
    expect(reason).toHaveBeenCalledTimes(3);
  });

  it('counts failed model calls toward the daily limit so a broken model cannot loop', async () => {
    const { pipeline, enqueue, reason, advance } = setup();
    reason.mockResolvedValue({ decisions: [], quiet: [], reason: 'invalid_model_output', usage: { model: 'gpt-6.1-terra', inputTokens: 1_000, outputTokens: 100 } });
    for (let index = 0; index < MAX_MODEL_BATCHES_PER_DAY; index += 1) {
      await enqueue(event({ source: index % 2 === 0 ? 'worker' : 'mail' }));
      advance(1_000);
      expect((await pipeline.tick(signal)).outcome).toBe('invalid_model_output');
    }
    await enqueue(event());
    expect((await pipeline.tick(signal)).outcome).toBe('daily_cap');
    expect(reason).toHaveBeenCalledTimes(MAX_MODEL_BATCHES_PER_DAY);
  });

  it('does nothing while the owner has paused proactive work', async () => {
    const { pipeline, enqueue, store, reason } = setup();
    await store.settings.patch({ paused: true });
    await enqueue(event());
    expect((await pipeline.tick(signal)).outcome).toBe('paused');
    expect(reason).not.toHaveBeenCalled();
  });
});

describe('queue', () => {
  const at = NOW;
  const check = async (queue: EventQueueStore) => {
    const first = await queue.enqueue(event({ dedupeKey: 'same' }), at);
    const second = await queue.enqueue(event({ dedupeKey: 'same' }), at);
    expect(first.inserted).toBe(true);
    expect(second).toEqual({ id: first.id, inserted: false });
  };
  it('ignores a duplicate dedupe key', async () => { await check(createMemoryEventQueueStore()); });
  it('records baseline events as already seen', async () => {
    const queue = createMemoryEventQueueStore();
    await queue.enqueue(event({ baseline: true }), at);
    expect(await queue.hasWork(at)).toBe(false);
    expect(await queue.hasSource('worker')).toBe(true);
  });
  it('leases claimed events so a second claim finds nothing', async () => {
    const queue = createMemoryEventQueueStore();
    await queue.enqueue(event(), at);
    expect(await queue.claim(at, 10, 60_000)).toHaveLength(1);
    expect(await queue.claim(at, 10, 60_000)).toHaveLength(0);
    expect(await queue.claim(new Date(at.getTime() + 61_000), 10, 60_000)).toMatchObject([{ attempts: 2 }]);
  });
  it('lets a worker whose claim ran out change nothing of the claim its successor took', async () => {
    const queue = createMemoryEventQueueStore();
    await queue.enqueue(event(), at);
    const stale = holdingClaims(queue);
    const successor = holdingClaims(queue);
    const [first] = await stale.claim(at, 10, 60_000);
    const later = new Date(at.getTime() + 61_000);
    const [second] = await successor.claim(later, 10, 60_000);
    expect([claimsHeld([first!], later), claimsHeld([second!], later)]).toEqual([false, true]);
    // Neither a late settle nor a late release frees or closes the successor's claim.
    await stale.settle([{ id: first!.id, outcome: 'quiet' }], later);
    await stale.retryLater([first!.id], later);
    expect(await queue.claim(later, 10, 60_000)).toEqual([]);
    await successor.retryLater([second!.id], later);
    expect(await queue.claim(later, 10, 60_000)).toMatchObject([{ id: first!.id }]);
  });
  it('lets a caller that only read a row close it only while no claim holds it', async () => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    await queue.claim(at, 10, 60_000);
    const screen = (when: Date) => queue.settle([{ id, outcome: 'rule: screened' }], when, new Map([[id, null]]));
    await screen(at);
    expect(await queue.claim(new Date(at.getTime() + 61_000), 10, 60_000)).toHaveLength(1);
    await screen(new Date(at.getTime() + 122_000));
    expect(await queue.claim(new Date(at.getTime() + 200_000), 10, 60_000)).toEqual([]);
  });
  it('changes a claimed row only for a caller that names its claim', async () => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    const reader = holdingClaims(queue);
    await reader.peekDue(at, 10);
    const [claimed] = await queue.claim(at, 10, 60_000);
    // Neither a run that only read the row nor a caller that names nothing closes or releases it.
    await reader.settle([{ id, outcome: 'source changed' }], at);
    await reader.retryLater([id], at);
    await queue.settle([{ id, outcome: 'late' }], at);
    await queue.retryLater([id], at);
    expect(await queue.explain({ limit: 1 })).toMatchObject([{ processedAt: null }]);
    expect(await queue.claim(at, 10, 60_000)).toEqual([]);
    await queue.settle([{ id, outcome: 'quiet' }], at, new Map([[id, claimed!.claimId!]]));
    expect(await queue.explain({ limit: 1 })).toMatchObject([{ outcome: 'quiet' }]);
  });
  it('lets a reader of a row whose claim ran out still put it off', async () => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    await queue.claim(at, 10, 60_000);
    const later = new Date(at.getTime() + 61_000);
    const reader = holdingClaims(queue);
    await reader.peekDue(later, 10);
    const retryAt = new Date(later.getTime() + 300_000);
    await reader.retryLater([id], retryAt);
    expect(await queue.claim(later, 10, 60_000)).toEqual([]);
    expect(await queue.claim(new Date(retryAt.getTime() + 1), 10, 60_000)).toHaveLength(1);
  });
  it('lets writes from a peek taken before another worker’s claim neither release nor close that claim', async () => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    await queue.peekDue(at, 10);
    const successor = holdingClaims(queue);
    await successor.claim(at, 10, 60_000);
    const unheld = new Map([[id, null]]);
    const later = new Date(at.getTime() + 1_000);
    await queue.retryLater([id], new Date(at.getTime() + 300_000), undefined, undefined, undefined, unheld, later);
    await queue.settle([{ id, outcome: 'source changed' }], later, unheld);
    expect(await queue.explain({ limit: 1 })).toMatchObject([{ processedAt: null }]);
    expect(await queue.claim(later, 10, 60_000)).toEqual([]);
    // Once that claim has run out, the same write lands.
    const expired = new Date(at.getTime() + 61_000);
    await queue.retryLater([id], new Date(expired.getTime() + 300_000), undefined, undefined, undefined, unheld, expired);
    expect(await queue.claim(expired, 10, 60_000)).toEqual([]);
    expect(await queue.claim(new Date(expired.getTime() + 300_000), 10, 60_000)).toHaveLength(1);
  });
  it.each([['every claim', 2], ['the first claim', 1]] as const)(
    'still closes and releases its claims after a renewal that committed %s lost its answer', async (_name, committed) => {
      const queue = createMemoryEventQueueStore();
      await queue.enqueue(event(), at);
      await queue.enqueue(event(), at);
      let failing = true;
      const flaky = Object.assign(Object.create(queue) as EventQueueStore, {
        renewClaims: async (now: Date, leaseMs: number, held: ReadonlyMap<string, string>) => {
          if (!failing) return queue.renewClaims(now, leaseMs, held);
          failing = false;
          await queue.renewClaims(now, leaseMs, new Map([...held].slice(0, committed)));
          throw new Error('connection lost');
        },
      });
      const claims = holdingClaims(flaky);
      const taken = await claims.claim(at, 10, 60_000);
      const soon = new Date(at.getTime() + 30_000);
      await expect(claims.renew(soon, 60_000)).rejects.toThrow('connection lost');
      await claims.settle([{ id: taken[0]!.id, outcome: 'quiet' }], soon);
      const later = new Date(at.getTime() + 31_000);
      await claims.renew(later, 60_000);
      expect(claims.held(taken, new Date(later.getTime() + 20_000))).toBe(true);
      await claims.retryLater([taken[1]!.id], later);
      expect(await queue.claim(later, 10, 60_000)).toMatchObject([{ id: taken[1]!.id }]);
      expect(await queue.explain({ eventId: taken[0]!.id, limit: 1 })).toMatchObject([{ outcome: 'quiet' }]);
    });
  it.each([0, 1])('fences a stale claim when the successor starts %i ms after the unanswered renewal', async offset => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    const a = holdingClaims(queue);
    const b = holdingClaims(queue);
    const [first] = await a.claim(at, 1, 60_000);
    const expired = new Date(at.getTime() + 60_050);
    vi.spyOn(queue, 'renewClaims').mockRejectedValueOnce(new Error('before commit'));
    await expect(a.renew(expired, 60_000)).rejects.toThrow('before commit');
    const next = new Date(expired.getTime() + offset);
    const [second] = await b.claimIds(next, [id], 60_000);
    expect(second!.claimId).not.toEqual(first!.claimId);
    await a.renew(next, 60_000);
    expect(a.held([first!], next)).toBe(false);
    await a.retryLater([id], next, 'deferred');
    await a.settle([{ id, outcome: 'stale' }], next);
    await b.renew(next, 60_000);
    expect(b.held([second!], next)).toBe(true);
    await b.settle([{ id, outcome: 'successor' }], next);
    expect(await queue.explain({ eventId: id, limit: 1 })).toMatchObject([{ outcome: 'successor' }]);
  });
  it.each(['cancel', 'replace', 'foreign', 'source', 'own'] as const)('checks who closed a claim and when (%s)', async kind => {
    const queue = createMemoryEventQueueStore();
    const input = event();
    const { id } = await queue.enqueue(input, at);
    const claims = holdingClaims(queue);
    const taken = await claims.claim(at, 1, 60_000);
    const later = new Date(at.getTime() + 60_050);
    if (kind === 'cancel') await queue.cancel(input.dedupeKey, at, 'cancelled');
    if (kind === 'replace') await queue.enqueue({ ...input, summary: 'Changed material' }, at);
    if (kind === 'source') await queue.closePending(input.source, at, 'disabled');
    if (kind === 'foreign') await queue.settle([{ id, outcome: 'closed' }], later);
    if (kind === 'own') await claims.settle([{ id, outcome: 'done' }], at);
    await claims.renew(kind === 'foreign' ? later : at, 60_000);
    expect(claims.held(taken, at)).toBe(kind === 'own');
    expect(claims.held(taken, later)).toBe(false);
  });
  it('a stale peek cannot change a renewed claim, and reacquisition cannot revive a previous caller', async () => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    const holder = holdingClaims(queue);
    const first = await holder.claim(at, 1, 60_000);
    const reader = holdingClaims(queue);
    const later = new Date(at.getTime() + 60_001);
    await reader.peekDue(later, 1);
    await holder.renew(new Date(at.getTime() + 59_999), 60_000);
    await reader.retryLater([id], later);
    await reader.settle([{ id, outcome: 'stale' }], later);
    await holder.renew(later, 60_000);
    expect(holder.held(first, later)).toBe(true);
    const expired = new Date(later.getTime() + 60_001);
    await holder.renew(expired, 60_000);
    const second = await holder.claimIds(expired, [id], 60_000);
    expect(second).toHaveLength(1);
    expect(holder.held(first, expired)).toBe(false);
    expect(holder.held(second, expired)).toBe(true);
  });
  it('recovers a committed renewal after the old deadline without guessing the new one', async () => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    const claims = holdingClaims(queue);
    const events = await claims.claim(at, 1, 60_000);
    const renew = queue.renewClaims.bind(queue);
    vi.spyOn(queue, 'renewClaims').mockImplementationOnce(async (...args) => {
      await renew(...args);
      throw new Error('reply lost');
    });
    await expect(claims.renew(new Date(at.getTime() + 59_000), 60_000)).rejects.toThrow('reply lost');
    const later = new Date(at.getTime() + 61_000);
    expect(await queue.claim(later, 1, 60_000)).toEqual([]);
    await claims.renew(later, 60_000);
    expect(claims.held(events, later)).toBe(true);
    await claims.settle([{ id, outcome: 'owner' }], later);
    expect(await queue.explain({ eventId: id, limit: 1 })).toMatchObject([{ outcome: 'owner' }]);
  });
  it('renews only a claim that still holds, so a run-out one stays lost', async () => {
    const queue = createMemoryEventQueueStore();
    const { id } = await queue.enqueue(event(), at);
    const [claimed] = await queue.claim(at, 10, 60_000);
    const held = new Map([[id, claimed!.claimId!]]);
    const soon = new Date(at.getTime() + 59_000);
    expect(await queue.renewClaims(soon, 60_000, held)).toEqual(new Map([[id, new Date(soon.getTime() + 60_000)]]));
    // A lost reply can be recovered by the same owner, but expiry is final.
    const renewed = held;
    expect(await queue.renewClaims(soon, 60_000, held)).toHaveProperty('size', 1);
    expect(await queue.renewClaims(new Date(soon.getTime() + 60_000), 60_000, renewed)).toEqual(new Map());
    await queue.settle([{ id, outcome: 'quiet' }], soon, renewed);
    expect(await queue.renewClaims(soon, 60_000, renewed)).toEqual(new Map([[id, null]]));
  });
  it('rejects a malformed source or an empty summary', async () => {
    const queue = createMemoryEventQueueStore();
    await expect(queue.enqueue(event({ source: 'Bad Source' }), at)).rejects.toThrow('source');
    await expect(queue.enqueue(event({ summary: '  ' }), at)).rejects.toThrow('summary');
  });
});

describe('switch', () => {
  it('builds nothing unless the owner enabled the event path, and nothing without a model', () => {
    const base = { ownerObjectId: OWNER, store: createMemoryProactiveStore(OWNER), sources: [], now: () => NOW };
    expect(createEventPath({ ...base, enabled: false })).toBeUndefined();
    expect(createEventPath({ ...base, enabled: true })).toBeUndefined();
  });

  it('attaches situation observations/outbox reconciliation to the actual event consumer', async () => {
    const store = createMemoryProactiveStore(OWNER);
    const wake = vi.fn();
    const start = vi.fn(async () => {});
    const synchronize = vi.fn(async () => ({ changed: false, pending: false }));
    let attachedQueue: EventQueueStore | undefined;
    let outboxWake: (() => void) | undefined;
    const situation = {
      attachEvents(queue: EventQueueStore, wakeConsumer?: () => void) {
        attachedQueue = queue;
        outboxWake = wakeConsumer;
      },
      synchronizeFollowUps: synchronize,
    } as never;
    const path = createEventPath({
      ownerObjectId: OWNER,
      store,
      sources: [],
      now: () => NOW,
      enabled: false,
      situation,
      brain: () => ({
        wake,
        start,
        tick: async () => ({ outcome: 'idle' }),
      }),
    })!;
    expect(attachedQueue).toBeDefined();
    expect(outboxWake).toBeTypeOf('function');
    outboxWake!();
    expect(wake).toHaveBeenCalledTimes(1);
    await path.start();
    expect(synchronize).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    await path.tick(new AbortController().signal);
    expect(synchronize).toHaveBeenCalledTimes(1);
    await path.stop();
  });
});
