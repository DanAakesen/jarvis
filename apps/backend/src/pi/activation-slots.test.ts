import { describe, expect, it } from 'vitest';
import { createMemoryEventQueueStore } from '../proactive/events/event-queue.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { createPiBackgroundSlotService, MIN_WAKE_GAP_MS } from './activation-slots.js';

const owner = '11111111-1111-4111-8111-111111111111';

describe('combined PI background slots', () => {
  it('reserves up to 30 turns after the owner raises the daily allowance', async () => {
    let now = new Date('2026-11-19T07:00:00Z');
    const proactive = createMemoryProactiveStore(owner);
    const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });
    expect(await slots.status()).toMatchObject({ allowed: 12, remaining: 12 });
    await proactive.settings.patch({ backgroundTurnsPerDay: 30 });
    for (let turn = 1; turn <= 30; turn += 1) {
      await expect(slots.reserve({ runId: `turn-${turn}`, eventCount: 1, activationType: 'event' }))
        .resolves.toMatchObject({ allowed: true, status: { used: turn, remaining: 30 - turn } });
      now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    }
    await expect(slots.reserve({ runId: 'excess-turn', eventCount: 1, activationType: 'event' }))
      .resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
  });

  it('shares event and scheduled reservations, survives restart, and enforces spacing and the owner allowance', async () => {
    let now = new Date('2026-11-19T09:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 2 });
    const first = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    expect(await first.reserve({
      runId: '00000000-0000-4000-8000-000000000001', eventCount: 3,
      activationType: 'event', satisfiedSlot: '2026-11-19T18:00', allowQuiet: true,
    })).toMatchObject({ allowed: true });
    expect(await first.reserve({
      runId: '00000000-0000-4000-8000-000000000002', eventCount: 0,
      activationType: 'scheduled', satisfiedSlot: '2026-11-19T18:00',
    })).toMatchObject({ allowed: false, reason: 'spaced' });

    const restarted = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    expect((await restarted.status()).used).toBe(1);
    expect(await restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000003', eventCount: 0,
      activationType: 'scheduled', satisfiedSlot: '2026-11-19T18:00',
    })).toMatchObject({ allowed: false, reason: 'spaced' });

    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000004', eventCount: 0,
      activationType: 'scheduled', satisfiedSlot: '2026-11-19T18:00',
    })).resolves.toMatchObject({ allowed: true });
    await expect(restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000005', eventCount: 1,
      activationType: 'event', satisfiedSlot: '2026-11-19T18:00', allowQuiet: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000006', eventCount: 1,
      activationType: 'event', satisfiedSlot: '2026-11-19T18:00', allowQuiet: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
  });

  it('allows overnight events without marking the morning check-in as fulfilled', async () => {
    const now = new Date('2026-11-19T00:30:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 1 });
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000007', eventCount: 0,
      activationType: 'scheduled', satisfiedSlot: '2026-11-19T07:00',
    })).resolves.toMatchObject({ allowed: false, reason: 'quiet_hours' });
    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000008', eventCount: 1,
      activationType: 'event', satisfiedSlot: '2026-11-19T07:00', allowQuiet: true,
    })).resolves.toMatchObject({ allowed: true });
    await expect(slots.status()).resolves.toMatchObject({ used: 1, allowed: 1, remaining: 0, lastSatisfiedSlot: null });
  });

  it('keeps persisted spacing across Copenhagen midnight after restart', async () => {
    let now = new Date('2026-11-19T22:55:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const before = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    await before.reserve({
      runId: '00000000-0000-4000-8000-000000000009',
      eventCount: 1,
      activationType: 'event',
      satisfiedSlot: '2026-11-20T07:00',
      allowQuiet: true,
    });
    now = new Date('2026-11-19T23:01:00.000Z');
    const afterRestart = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    await expect(afterRestart.reserve({
      runId: '00000000-0000-4000-8000-000000000010',
      eventCount: 1,
      activationType: 'event',
      satisfiedSlot: '2026-11-20T07:00',
      allowQuiet: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'spaced' });
  });

  it('gives two simultaneous activations only one final owner slot', async () => {
    const now = new Date('2026-11-19T09:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 1 });
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    const results = await Promise.all([
      slots.reserve({
        runId: '00000000-0000-4000-8000-000000000011', eventCount: 1,
        activationType: 'event', allowQuiet: true,
      }),
      slots.reserve({
        runId: '00000000-0000-4000-8000-000000000012', eventCount: 1,
        activationType: 'event', allowQuiet: true,
      }),
    ]);
    expect(results.filter(({ allowed }) => allowed)).toHaveLength(1);
    expect(results.find(({ allowed }) => !allowed)).toMatchObject({ reason: 'daily_cap' });
    expect(await slots.status()).toMatchObject({ used: 1, remaining: 0 });
  });

  it('samples time and quiet hours after the reservation lock is acquired', async () => {
    let now = new Date('2026-11-19T09:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const reserve = queue.reserveBatch.bind(queue);
    queue.reserveBatch = async (input) => {
      now = new Date('2026-11-19T00:30:00.000Z');
      return reserve(input);
    };
    const proactive = createMemoryProactiveStore(owner);
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000013',
      eventCount: 0,
      activationType: 'scheduled',
      satisfiedSlot: '2026-11-19T07:00',
    })).resolves.toMatchObject({ allowed: false, reason: 'quiet_hours' });
  });

  it('tops up the same reserved batch to the observed cumulative cost plus one response and keeps one daily turn', async () => {
    const now = new Date('2026-11-19T10:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ monthlyBudgetDkk: 1, backgroundTurnsPerDay: 1 });
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    const runId = '00000000-0000-4000-8000-000000000014';

    await expect(slots.reserve({
      runId, eventCount: 1, activationType: 'event', allowQuiet: true, worstCaseDkk: 0.6,
    })).resolves.toMatchObject({ allowed: true, status: { used: 1 } });

    // Exactly fits: observed 0.4 DKK plus one 0.6 DKK request reserve.
    await expect(slots.reserve({
      runId, eventCount: 1, activationType: 'event', allowQuiet: true, worstCaseDkk: 0.6,
      continuationObservedDkk: 0.4,
    })).resolves.toMatchObject({ allowed: true, status: { used: 1 } });

    // The next response would require 1.1 DKK total, so it is stopped before calling the provider.
    await expect(slots.reserve({
      runId, eventCount: 1, activationType: 'event', allowQuiet: true, worstCaseDkk: 0.6,
      continuationObservedDkk: 0.5,
    })).resolves.toMatchObject({ allowed: false, reason: 'budget_exhausted', status: { used: 1 } });
    expect(await slots.status()).toMatchObject({ used: 1, allowed: 1, remaining: 0 });

    await proactive.spend.record({
      runId, month: '2026-11', inputTokens: 1, outputTokens: 1, estimatedDkk: 0.4, createdAt: now,
    });
    await slots.reconcile(runId);
    await expect(slots.reserve({
      runId, eventCount: 1, activationType: 'event', allowQuiet: true, worstCaseDkk: 0.6,
      continuationObservedDkk: 0.4,
    })).resolves.toMatchObject({ allowed: false, reason: 'budget_exhausted', status: { used: 1 } });

    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000016', eventCount: 1,
      activationType: 'event', allowQuiet: true, worstCaseDkk: 0.6, continuationObservedDkk: 0.1,
    })).resolves.toMatchObject({ allowed: false, reason: 'budget_exhausted', status: { used: 1 } });
    expect(await slots.status()).toMatchObject({ used: 1, allowed: 1 });
  });

  it('does not continue a batch across the Copenhagen monthly budget boundary', async () => {
    let now = new Date('2026-11-30T22:59:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ monthlyBudgetDkk: 1, backgroundTurnsPerDay: 1 });
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    const runId = '00000000-0000-4000-8000-000000000015';
    await expect(slots.reserve({
      runId, eventCount: 1, activationType: 'event', allowQuiet: true, worstCaseDkk: 0.6,
    })).resolves.toMatchObject({ allowed: true });

    now = new Date('2026-11-30T23:01:00.000Z');
    await expect(slots.reserve({
      runId, eventCount: 1, activationType: 'event', allowQuiet: true, worstCaseDkk: 0.6,
      continuationObservedDkk: 0.2,
    })).resolves.toMatchObject({ allowed: false, reason: 'budget_exhausted', status: { used: 0 } });
    expect(await slots.status()).toMatchObject({ used: 0, allowed: 1 });
  });

  describe('background-only wakes leave the scheduled runs their turns', () => {
    const ownerEvent = (runId: string) => ({ runId, eventCount: 1, activationType: 'event' as const, allowQuiet: true });

    // Six turns a day with three used, at 05:00 Copenhagen: exactly the 07:00, 18:00 and 21:00 turns are left.
    async function atFiveWithThreeLeft() {
      let now = new Date('2026-11-19T03:30:00.000Z');
      const proactive = createMemoryProactiveStore(owner);
      await proactive.settings.patch({ backgroundTurnsPerDay: 6 });
      const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });
      for (let turn = 1; turn <= 3; turn += 1) {
        await expect(slots.reserve(ownerEvent(`00000000-0000-4000-8000-00000000010${turn}`))).resolves.toMatchObject({ allowed: true });
        now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
      }
      expect(now.toISOString()).toBe('2026-11-19T04:00:00.000Z');
      expect(await slots.status()).toMatchObject({ used: 3, allowed: 6, remaining: 3 });
      return slots;
    }

    it('refuses a background-only reserve when only the scheduled turns remain', async () => {
      const slots = await atFiveWithThreeLeft();
      await expect(slots.reserve({ ...ownerEvent('00000000-0000-4000-8000-000000000201'), backgroundOnly: true }))
        .resolves.toMatchObject({ allowed: false, reason: 'daily_cap', status: { used: 3 } });
    });

    it('still gives the 07:00 scheduled run and an owner-class event a turn', async () => {
      const scheduled = await atFiveWithThreeLeft();
      await expect(scheduled.reserve({
        runId: '00000000-0000-4000-8000-000000000202', eventCount: 0,
        activationType: 'scheduled', satisfiedSlot: '2026-11-19T07:00', allowQuiet: true,
      })).resolves.toMatchObject({ allowed: true, status: { used: 4 } });
      const owned = await atFiveWithThreeLeft();
      await expect(owned.reserve(ownerEvent('00000000-0000-4000-8000-000000000203')))
        .resolves.toMatchObject({ allowed: true, status: { used: 4 } });
    });

    it('lets background-only wakes use every turn except those of the scheduled runs still ahead today', async () => {
      // 11:00: the 18:00 and 21:00 runs are ahead, so two of the six turns are held back.
      let now = new Date('2026-11-19T10:00:00.000Z');
      const proactive = createMemoryProactiveStore(owner);
      await proactive.settings.patch({ backgroundTurnsPerDay: 6 });
      const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });
      for (let turn = 1; turn <= 4; turn += 1) {
        await expect(slots.reserve({ ...ownerEvent(`00000000-0000-4000-8000-00000000030${turn}`), backgroundOnly: true }))
          .resolves.toMatchObject({ allowed: true, status: { used: turn } });
        now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
      }
      await expect(slots.reserve({ ...ownerEvent('00000000-0000-4000-8000-000000000305'), backgroundOnly: true }))
        .resolves.toMatchObject({ allowed: false, reason: 'daily_cap', status: { used: 4 } });
      await expect(slots.reserve(ownerEvent('00000000-0000-4000-8000-000000000306')))
        .resolves.toMatchObject({ allowed: true, status: { used: 5 } });
    });
  });
});
