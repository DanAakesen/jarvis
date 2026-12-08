import { describe, expect, it } from 'vitest';
import { createMemoryEventQueueStore } from '../proactive/events/event-queue.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import {
  backgroundPace, backgroundTurnBudget, ownerTurnReserve, pacedBackgroundTurns, scheduledTurnsAhead,
} from '../proactive/time.js';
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

  describe('background-only wakes are paced through the day', () => {
    // Six turns a day. The Copenhagen day of 2026-11-19 starts at 23:00Z on the 18th, so 05:00Z is 06:00 local.
    const dayStart = Date.parse('2026-11-18T23:00:00.000Z');
    let runs = 0;
    const runId = () => `00000000-0000-4000-8000-${String(runs += 1).padStart(12, '0')}`;
    const at = (time: string) => new Date(`2026-11-19T${time}:00.000Z`);

    const sixTurnDay = (start: Date) => turnDay(start, 6);

    async function turnDay(start: Date, turnsPerDay: number) {
      let now = start;
      const proactive = createMemoryProactiveStore(owner);
      await proactive.settings.patch({ backgroundTurnsPerDay: turnsPerDay });
      const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });
      return {
        slots,
        goTo(time: Date) { now = time; },
        now: () => now,
        background: () => slots.reserve({
          runId: runId(), eventCount: 1, activationType: 'event', allowQuiet: true, backgroundOnly: true,
        }),
        owner: () => slots.reserve({ runId: runId(), eventCount: 1, activationType: 'event', allowQuiet: true }),
      };
    }

    it('leaves no background turn right after the daily reset, while an owner-class event still has one', async () => {
      const day = await sixTurnDay(new Date(dayStart));
      await expect(day.background()).resolves.toMatchObject({ allowed: false, reason: 'daily_cap', status: { used: 0 } });
      day.goTo(new Date(dayStart + 5 * 60_000));
      await expect(day.owner()).resolves.toMatchObject({ allowed: true, status: { used: 1 } });
    });

    it('opens background turns evenly: floor((allowed - scheduled runs ahead - owner reserve) x share of the day elapsed)', async () => {
      const day = await sixTurnDay(new Date(dayStart));
      const attempt = async (time: string) => {
        day.goTo(at(time));
        return (await day.background()).allowed;
      };
      // Six turns leave an owner reserve of one. Before 07:00 local the budget is 2 and floor(2 x 6.5/24) is 0; from 07:00 it is 3,
      // and floor(3 x 7/24) is still 0 until 08:00 local.
      expect(await attempt('05:30')).toBe(false);
      expect(await attempt('06:00')).toBe(false);
      expect(await attempt('06:50')).toBe(false);
      expect(await attempt('07:00')).toBe(true);
      expect(await attempt('07:10')).toBe(false);
      expect(await attempt('14:50')).toBe(false);
      expect(await attempt('15:00')).toBe(true);
      expect(await attempt('16:50')).toBe(false);
      // An owner-class event is never held to the pace.
      day.goTo(at('16:50'));
      await expect(day.owner()).resolves.toMatchObject({ allowed: true, status: { used: 3 } });
    });

    it('never takes the allowance below the scheduled runs ahead plus the owner reserve', async () => {
      const day = await sixTurnDay(new Date(dayStart));
      const granted: string[] = [];
      // No scheduled run has used a turn, which is the most the pace can hand to background-only wakes.
      for (let step = 0; step < 144; step += 1) {
        const now = new Date(dayStart + step * 10 * 60_000);
        day.goTo(now);
        if (!(await day.background()).allowed) continue;
        granted.push(now.toISOString());
        const { used, allowed } = await day.slots.status();
        expect(allowed - used).toBeGreaterThanOrEqual(scheduledTurnsAhead(now) + ownerTurnReserve(allowed));
      }
      expect(granted).toEqual(['2026-11-19T07:00:00.000Z', '2026-11-19T15:00:00.000Z', '2026-11-19T17:00:00.000Z', '2026-11-19T20:00:00.000Z']);
      // Owner-class events still find their turns after the background-only wakes took everything the pace allowed.
      day.goTo(at('22:30'));
      await expect(day.owner()).resolves.toMatchObject({ allowed: true, status: { used: 5 } });
      day.goTo(at('22:45'));
      await expect(day.owner()).resolves.toMatchObject({ allowed: true, status: { used: 6 } });
    });

    it('applies the lower of the pacing share and the owner reserve, so the default twelve turns hold two back for owner mail', async () => {
      const day = await turnDay(new Date(dayStart), 12);
      const allowed = 12;
      const granted: string[] = [];
      for (let step = 0; step < 144; step += 1) {
        const now = new Date(dayStart + step * 10 * 60_000);
        day.goTo(now);
        const { used } = await day.slots.status();
        const pace = backgroundPace(now);
        const share = pacedBackgroundTurns(allowed, pace);
        const budget = backgroundTurnBudget(allowed, pace.scheduledSlotsAhead);
        const outcome = await day.background();
        expect(outcome.allowed).toBe(used < Math.min(share, budget));
        if (outcome.allowed) granted.push(now.toISOString().slice(11, 16));
      }
      // The pace binds first: with seven turns in the early budget the first opens at 03:26 local, so 03:30 on the ten-minute
      // sweep. The budget then steps up as 07:00, 18:00 and 21:00 pass, and the ninth turn is the last of the day (UTC times).
      expect(granted).toEqual(['02:30', '06:00', '08:00', '11:00', '14:00', '17:00', '17:40', '20:00', '20:40']);
      // At 21:50 local a pace that ignored the owner reserve would still open a tenth turn; the reserve is what refuses it.
      const lateAt = new Date(dayStart + (21 * 60 + 50) * 60_000);
      expect(Math.floor((allowed * (lateAt.getTime() - dayStart)) / (24 * 60 * 60_000))).toBe(10);
      day.goTo(lateAt);
      await expect(day.background()).resolves.toMatchObject({ allowed: false, reason: 'daily_cap', status: { used: 9, allowed } });
      // The three turns left are the owner reserve of two plus the one the strict share keeps back; owner-class events take them.
      for (const used of [10, 11, 12]) {
        await expect(day.owner()).resolves.toMatchObject({ allowed: true, status: { used, allowed } });
        day.goTo(new Date(day.now().getTime() + MIN_WAKE_GAP_MS));
      }
    });

    it('still gives every scheduled run its turn at the end of a busy day', async () => {
      const day = await sixTurnDay(new Date(dayStart));
      const scheduled: Record<string, Parameters<typeof day.slots.reserve>[0]> = {
        '06:00': { runId: runId(), eventCount: 0, activationType: 'scheduled', satisfiedSlot: '2026-11-19T07:00' },
        '17:00': { runId: runId(), eventCount: 0, activationType: 'scheduled', satisfiedSlot: '2026-11-19T18:00' },
        '20:00': { runId: runId(), eventCount: 0, activationType: 'scheduled', digestWindow: '2026-11-19T21:00' },
      };
      const backgroundTurns: string[] = [];
      for (let step = 0; step < 144; step += 1) {
        const now = new Date(dayStart + step * 10 * 60_000);
        day.goTo(now);
        const time = now.toISOString().slice(11, 16);
        if (scheduled[time]) {
          await expect(day.slots.reserve(scheduled[time]!)).resolves.toMatchObject({ allowed: true });
        } else if ((await day.background()).allowed) {
          backgroundTurns.push(now.toISOString());
        }
      }
      // Background-only wakes tried every ten minutes all day and were paced to one turn, so the 21:00 turn stayed free.
      expect(backgroundTurns).toEqual(['2026-11-19T15:00:00.000Z']);
      expect(await day.slots.status()).toMatchObject({ used: 4, allowed: 6 });
    });
  });
});
