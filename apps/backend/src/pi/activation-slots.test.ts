import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createMemoryEventQueueStore } from '../proactive/events/event-queue.js';
import { createMemoryProactiveStore, defaultProactiveSettings } from '../proactive/store.js';
import { createPiBackgroundSlotService, evaluateUrgentSpacingBypass, MIN_WAKE_GAP_MS } from './activation-slots.js';
import type { QueuedEvent } from '../proactive/events/event-queue.js';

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

  it('frees a reservation nothing was sent for, and keeps a settled one counted', async () => {
    const now = new Date('2026-11-19T09:00:00.000Z');
    const proactive = createMemoryProactiveStore(owner);
    const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });
    const reserve = (runId: string) => slots.reserve({ runId, eventCount: 1, activationType: 'event' });
    expect(await reserve('never-started')).toMatchObject({ allowed: true, status: { used: 1 } });
    await slots.release('never-started');
    // Its turn and its spacing are free again.
    expect(await reserve('sent')).toMatchObject({ allowed: true, status: { used: 1 } });
    await slots.reconcile('sent');
    await slots.release('sent');
    expect((await slots.status()).used).toBe(1);
  });

  it('shares event and scheduled reservations, survives restart, and enforces spacing and the owner allowance', async () => {
    let now = new Date('2026-11-19T09:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 2 });
    const first = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    expect(await first.reserve({
      runId: '00000000-0000-4000-8000-000000000001', eventCount: 3,
      activationType: 'event', allowQuiet: true,
    })).toMatchObject({ allowed: true });
    expect(await first.reserve({
      runId: '00000000-0000-4000-8000-000000000002', eventCount: 0,
      activationType: 'scheduled',
    })).toMatchObject({ allowed: false, reason: 'spaced' });

    const restarted = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    expect((await restarted.status()).used).toBe(1);
    expect(await restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000003', eventCount: 0,
      activationType: 'scheduled',
    })).toMatchObject({ allowed: false, reason: 'spaced' });

    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000004', eventCount: 0,
      activationType: 'scheduled',
    })).resolves.toMatchObject({ allowed: true });
    await expect(restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000005', eventCount: 1,
      activationType: 'event', allowQuiet: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(restarted.reserve({
      runId: '00000000-0000-4000-8000-000000000006', eventCount: 1,
      activationType: 'event', allowQuiet: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
  });

  it('admits both overnight scheduled and event wakes with quiet=false while enforcing daily caps', async () => {
    const now = new Date('2026-11-19T00:30:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 1 });
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    await expect(slots.status()).resolves.toMatchObject({ quiet: false, nextAllowedAt: null });
    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000007', eventCount: 0,
      activationType: 'scheduled',
    })).resolves.toMatchObject({ allowed: true });
    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000008', eventCount: 1,
      activationType: 'event', allowQuiet: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
    await expect(slots.status()).resolves.toMatchObject({ used: 1, allowed: 1, remaining: 0, quiet: false });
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
      allowQuiet: true,
    });
    now = new Date('2026-11-19T23:01:00.000Z');
    const afterRestart = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    await expect(afterRestart.reserve({
      runId: '00000000-0000-4000-8000-000000000010',
      eventCount: 1,
      activationType: 'event',
      allowQuiet: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'spaced' });
  });

  it('opens paced work over the Copenhagen day (here a 23-hour one) while urgent work only meets the cap', async () => {
    let now = new Date('2026-03-28T23:30:00Z'); // 00:30 on 29 March
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 30 });
    // A new service per call: the count lives in the queue, so a restart changes nothing.
    const reserve = (paced: boolean) => createPiBackgroundSlotService({ queue, proactive, now: () => now })
      .reserve({ runId: randomUUID(), eventCount: 1, activationType: 'event', ...(paced ? { paced } : {}) });
    await expect(reserve(true)).resolves.toMatchObject({ allowed: false, reason: 'paced' });
    await expect(reserve(false)).resolves.toMatchObject({ allowed: true });
    now = new Date('2026-03-29T05:00:00Z'); // 07:00: a tenth is open, three turns in all.
    await expect(reserve(true)).resolves.toMatchObject({ allowed: true, status: { used: 2 } });
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    const race = await Promise.all([reserve(true), reserve(true)]);
    expect(race.filter(result => result.allowed)).toHaveLength(1);
    expect(race.find(result => !result.allowed)).toMatchObject({ reason: 'paced' });
    now = new Date('2026-03-29T21:59:00Z'); // 23:59: the whole cap is open again.
    await expect(reserve(true)).resolves.toMatchObject({ allowed: true, status: { used: 4 } });
  });

  it('leaves a one-turn day to urgent work or a scheduled look until paced work opens in the afternoon', async () => {
    let now = new Date('2026-11-19T07:00:00Z'); // 08:00
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 1 });
    const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });
    const paced = () => slots.reserve({ runId: randomUUID(), eventCount: 1, activationType: 'event', paced: true });
    await expect(paced()).resolves.toMatchObject({ allowed: false, reason: 'paced' });
    now = new Date('2026-11-19T14:00:00Z'); // 15:00
    await expect(paced()).resolves.toMatchObject({ allowed: true });
    await expect(slots.reserve({ runId: randomUUID(), eventCount: 1, activationType: 'event' }))
      .resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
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

  it('samples time after the reservation lock is acquired', async () => {
    let now = new Date('2026-11-19T09:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const reserve = queue.reserveBatch.bind(queue);
    const seen: Date[] = [];
    queue.reserveBatch = async (input) => {
      if (seen.length === 1) now = new Date('2026-11-19T09:05:00.000Z');
      const result = await reserve({
        ...input,
        sampleTime: () => {
          const sampled = input.sampleTime();
          seen.push(sampled.at);
          return sampled;
        },
      });
      return result;
    };
    const proactive = createMemoryProactiveStore(owner);
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000013',
      eventCount: 0,
      activationType: 'scheduled',
    })).resolves.toMatchObject({ allowed: true });
    await expect(slots.reserve({
      runId: '00000000-0000-4000-8000-000000000014',
      eventCount: 0,
      activationType: 'scheduled',
    })).resolves.toMatchObject({ allowed: false, reason: 'spaced' });
    expect(seen.map((at) => at.toISOString())).toEqual([
      '2026-11-19T09:00:00.000Z',
      '2026-11-19T09:05:00.000Z',
    ]);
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

  it('holds background-only wakes to the share of the cap left for today, and lets owner wakes and scheduled looks through', async () => {
    // 2026-11-21 in Copenhagen: ten days are left in November, today included. 31 - 11 spent before today = 2 DKK a day.
    let now = new Date('2026-11-21T10:00:00.000Z');
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ monthlyBudgetDkk: 31, backgroundTurnsPerDay: 30 });
    const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });
    const spend = (runId: string, estimatedDkk: number, createdAt: string, kind?: 'scoring' | 'rehearsal') => proactive.spend.record({
      runId, month: '2026-11', inputTokens: 1, outputTokens: 1, estimatedDkk, createdAt: new Date(createdAt), ...(kind ? { kind } : {}),
    });
    await spend(randomUUID(), 11, '2026-11-05T10:00:00.000Z');
    await spend(randomUUID(), 0.5, '2026-11-21T08:00:00.000Z');
    await spend(randomUUID(), 0.3, '2026-11-21T08:30:00.000Z', 'scoring');
    // A rehearsal counts toward the month, never toward today's allowance.
    await spend(randomUUID(), 5, '2026-11-21T09:00:00.000Z', 'rehearsal');
    expect(await slots.status()).toMatchObject({ day: { todayDkk: 0.8, dailyAllowanceDkk: 2, spent: false } });

    const reserve = (activationType: 'event' | 'scheduled', backgroundOnly = false, runId = randomUUID()) => slots.reserve({
      runId, eventCount: 1, activationType, allowQuiet: true, worstCaseDkk: 0.8, ...(backgroundOnly ? { backgroundOnly } : {}),
    });
    // Below the allowance a background wake runs, whatever it may cost; once today reaches 2 DKK the next one is refused.
    const wake = randomUUID();
    await expect(reserve('event', true, wake)).resolves.toMatchObject({ allowed: true });
    await spend(wake, 1.2, '2026-11-21T10:05:00.000Z');
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(reserve('event', true)).resolves.toMatchObject({ allowed: false, reason: 'daily_budget' });
    await expect(reserve('event')).resolves.toMatchObject({ allowed: true });
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(reserve('scheduled')).resolves.toMatchObject({ allowed: true });
  });

  it('enforces independent dailyXWatchChecksLimit (0..24) without affecting ordinary wakes', async () => {
    let now = new Date('2026-11-19T09:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });
    expect(await slots.status()).toMatchObject({ xWatchPromptAllowed: 6, xWatchPromptUsed: 0 });

    // Setting dailyXWatchChecksLimit=0 disables X-triggered prompt wakes only.
    await proactive.settings.patch({ dailyXWatchChecksLimit: 0, backgroundTurnsPerDay: 20 });
    expect(await slots.status()).toMatchObject({ xWatchPromptAllowed: 0 });
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event', xWatchPromptWake: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_budget' });
    // Ordinary non-X event wake still succeeds.
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
    })).resolves.toMatchObject({ allowed: true });

    // Raising dailyXWatchChecksLimit to 2 allows 2 X-triggered prompt wakes and refuses the 3rd.
    await proactive.settings.patch({ dailyXWatchChecksLimit: 2 });
    for (let i = 0; i < 2; i += 1) {
      now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
      const runId = randomUUID();
      await expect(slots.reserve({
        runId, eventCount: 1, activationType: 'event', xWatchPromptWake: true,
      })).resolves.toMatchObject({ allowed: true });
      const { id } = await queue.enqueue({
        source: 'x',
        kind: 'watch.matched',
        dedupeKey: `x:watch:${i}`,
        summary: 'Matched X watch post',
        detail: { handle: 'example', postId: `${i}` },
        occurredAt: now,
      }, now);
      await queue.settle([{ id, outcome: 'background_outreach:sent', batchId: runId }], now);
    }
    expect(await slots.status()).toMatchObject({ xWatchPromptUsed: 2, xWatchPromptAllowed: 2 });
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event', xWatchPromptWake: true,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_budget' });
  });

  it('allows an atomic once-per-key urgent spacing bypass inside the 10m window while still enforcing pause, daily_cap, and budget', async () => {
    let now = new Date('2026-11-19T09:00:00.000Z');
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 3 });
    const slots = createPiBackgroundSlotService({ queue: createMemoryEventQueueStore(), proactive, now: () => now });

    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
    })).resolves.toMatchObject({ allowed: true });

    // 2 minutes later: ordinary event is spaced.
    now = new Date(now.getTime() + 2 * 60_000);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
    })).resolves.toMatchObject({ allowed: false, reason: 'spaced' });

    // Verified urgent development bypasses spacing once and records lastUrgentSpacingBypass.
    const urgentKey = 'urgent:' + 'a'.repeat(48);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
      urgentSpacingBypass: { key: urgentKey, reason: 'imminent_owner_event' },
    })).resolves.toMatchObject({ allowed: true, urgentSpacingBypassed: 'imminent_owner_event' });
    expect(await slots.status()).toMatchObject({
      lastUrgentSpacingBypass: { at: now.toISOString(), reason: 'imminent_owner_event' },
    });

    // Reusing the same urgent key inside the 10m window is refused (spaced) so retries cannot hot-loop.
    now = new Date(now.getTime() + 60_000);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
      urgentSpacingBypass: { key: urgentKey, reason: 'imminent_owner_event' },
    })).resolves.toMatchObject({ allowed: false, reason: 'spaced' });

    // Paused setting still blocks even a brand-new urgent bypass key.
    await proactive.settings.patch({ paused: true });
    const secondUrgentKey = 'urgent:' + 'b'.repeat(48);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
      urgentSpacingBypass: { key: secondUrgentKey, reason: 'critical_time_sensitive_development' },
    })).resolves.toMatchObject({ allowed: false, reason: 'paused' });

    // Unpause, consume the 3rd (last) daily slot, then verify daily_cap still blocks a brand-new urgent bypass key.
    await proactive.settings.patch({ paused: false });
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
      urgentSpacingBypass: { key: secondUrgentKey, reason: 'critical_time_sensitive_development' },
    })).resolves.toMatchObject({ allowed: true, urgentSpacingBypassed: 'critical_time_sensitive_development' });
    const thirdUrgentKey = 'urgent:' + 'c'.repeat(48);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event',
      urgentSpacingBypass: { key: thirdUrgentKey, reason: 'imminent_owner_event' },
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_cap' });
  });

  it('deduplicates concurrent urgent bypasses, enforces reservation-time X-watch caps, and honours monthly spend caps atomically in memory', async () => {
    let now = new Date('2026-11-19T09:00:00.000Z');
    const queue = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ backgroundTurnsPerDay: 20, dailyXWatchChecksLimit: 2, monthlyBudgetDkk: 2 });
    const slots = createPiBackgroundSlotService({ queue, proactive, now: () => now });

    // Initial baseline wake so subsequent calls land inside the 10-minute spacing window.
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event', worstCaseDkk: 0.2,
    })).resolves.toMatchObject({ allowed: true });

    // 3 concurrent calls for the exact same urgent bypass key inside the 10m window -> exactly 1 allowed, 2 spaced.
    now = new Date(now.getTime() + 2 * 60_000);
    const sharedKey = 'urgent:' + 'd'.repeat(48);
    const concurrentUrgent = await Promise.all([
      slots.reserve({
        runId: randomUUID(), eventCount: 1, activationType: 'event', worstCaseDkk: 0.2,
        urgentSpacingBypass: { key: sharedKey, reason: 'imminent_owner_event' },
      }),
      slots.reserve({
        runId: randomUUID(), eventCount: 1, activationType: 'event', worstCaseDkk: 0.2,
        urgentSpacingBypass: { key: sharedKey, reason: 'imminent_owner_event' },
      }),
      slots.reserve({
        runId: randomUUID(), eventCount: 1, activationType: 'event', worstCaseDkk: 0.2,
        urgentSpacingBypass: { key: sharedKey, reason: 'imminent_owner_event' },
      }),
    ]);
    expect(concurrentUrgent.filter((r) => r.allowed)).toHaveLength(1);
    expect(concurrentUrgent.filter((r) => r.urgentSpacingBypassed === 'imminent_owner_event')).toHaveLength(1);
    expect(concurrentUrgent.filter((r) => !r.allowed && r.reason === 'spaced')).toHaveLength(2);

    // Reservation-time X-watch accounting: 2 back-to-back X-watch wakes without event settlement exhaust limit=2.
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event', xWatchPromptWake: true, worstCaseDkk: 0.2,
    })).resolves.toMatchObject({ allowed: true });
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event', xWatchPromptWake: true, worstCaseDkk: 0.2,
    })).resolves.toMatchObject({ allowed: true });
    expect(await slots.status()).toMatchObject({ xWatchPromptUsed: 2, xWatchPromptAllowed: 2 });
    now = new Date(now.getTime() + MIN_WAKE_GAP_MS);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event', xWatchPromptWake: true, worstCaseDkk: 0.2,
    })).resolves.toMatchObject({ allowed: false, reason: 'daily_budget' });

    // Monthly spend cap blocks even a fresh verified urgent bypass key in memory.
    await proactive.spend.record({
      runId: randomUUID(), month: '2026-11', inputTokens: 1, outputTokens: 1, estimatedDkk: 1.9, createdAt: now,
    });
    now = new Date(now.getTime() + 2 * 60_000);
    await expect(slots.reserve({
      runId: randomUUID(), eventCount: 1, activationType: 'event', worstCaseDkk: 0.5,
      urgentSpacingBypass: { key: 'urgent:' + 'e'.repeat(48), reason: 'critical_time_sensitive_development' },
    })).resolves.toMatchObject({ allowed: false, reason: 'budget_exhausted' });
  });

  it('evaluateUrgentSpacingBypass requires verified urgency signals, consolidates related events, and honours pause, source switches, and snoozes', () => {
    const now = new Date('2026-11-19T10:00:00.000Z');
    const settings = defaultProactiveSettings();
    const makeEvent = (overrides: Partial<QueuedEvent>): QueuedEvent => ({
      id: randomUUID(),
      source: 'mail',
      kind: 'mail.arrived',
      dedupeKey: 'mail:1',
      identity: 'mail:flight-sk123',
      materialHash: 'a'.repeat(64),
      summary: 'Update',
      detail: {},
      occurredAt: new Date(now.getTime() - 2 * 60_000),
      receivedAt: now,
      notBeforeAt: null,
      attempts: 0,
      ...overrides,
    });

    // Arbitrary "URGENT ASAP" text with no verified urgency signals NEVER triggers bypass.
    expect(evaluateUrgentSpacingBypass([
      makeEvent({ summary: 'URGENT ASAP CRITICAL BREAKING ACT NOW!!!' }),
    ], now, settings)).toBeNull();

    // Verified imminent owner event (within 60m) qualifies.
    const verified = makeEvent({
      signals: {
        ownerDirect: true,
        subjectAt: new Date(now.getTime() + 25 * 60_000),
        importance: 'high',
        group: 'flight:sk123',
      },
    });
    const decision = evaluateUrgentSpacingBypass([verified], now, settings);
    expect(decision).toMatchObject({
      reason: 'imminent_owner_event',
      consolidatedEventIds: [verified.id],
    });

    // Related events sharing signals.group consolidate onto ONE shared bypass key.
    const followUp = makeEvent({
      id: randomUUID(),
      source: 'calendar',
      kind: 'calendar.changed',
      identity: 'cal:flight-sk123',
      signals: {
        ownerDirect: true,
        subjectAt: new Date(now.getTime() + 20 * 60_000),
        importance: 'critical',
        group: 'flight:sk123',
      },
    });
    const consolidated = evaluateUrgentSpacingBypass([verified, followUp], now, settings);
    expect(consolidated).not.toBeNull();
    expect(consolidated!.key).toBe(decision!.key);
    expect(consolidated!.consolidatedEventIds).toEqual(expect.arrayContaining([verified.id, followUp.id]));

    // Honours paused setting, disabled source switch, snoozes, and far-future subjectAt.
    expect(evaluateUrgentSpacingBypass([verified], now, { ...settings, paused: true })).toBeNull();
    expect(evaluateUrgentSpacingBypass([verified], now, {
      ...settings,
      sources: { ...settings.sources, mail: false },
    })).toBeNull();
    expect(evaluateUrgentSpacingBypass([
      makeEvent({ ...verified, notBeforeAt: new Date(now.getTime() + 10 * 60_000) }),
    ], now, settings)).toBeNull();
    expect(evaluateUrgentSpacingBypass([
      makeEvent({ ...verified, detail: { snoozed: true } }),
    ], now, settings)).toBeNull();
    expect(evaluateUrgentSpacingBypass([
      makeEvent({ ...verified, detail: { snoozeUntil: new Date(now.getTime() + 30 * 60_000).toISOString() } }),
    ], now, settings)).toBeNull();
    expect(evaluateUrgentSpacingBypass([verified], now, settings, {
      snoozedIdentities: new Set(['mail:flight-sk123']),
    })).toBeNull();
    expect(evaluateUrgentSpacingBypass([
      makeEvent({
        ...verified,
        signals: { ...verified.signals!, subjectAt: new Date(now.getTime() + 180 * 60_000) },
      }),
    ], now, settings)).toBeNull();
  });

  it('bypasses spacing only when waiting would lose a dated subject, and treats a material change as a new bypass', () => {
    const now = new Date('2026-11-19T10:00:00.000Z');
    const settings = defaultProactiveSettings();
    const nextPermissibleAt = new Date(now.getTime() + 8 * 60_000);
    const make = (subjectInMinutes: number | null, materialHash = 'a'.repeat(64)): QueuedEvent => ({
      id: randomUUID(), source: 'calendar', kind: 'calendar.changed', dedupeKey: 'cal:1', identity: 'cal:dentist',
      materialHash, summary: 'Update', detail: {}, occurredAt: new Date(now.getTime() - 60_000), receivedAt: now,
      notBeforeAt: null, attempts: 0,
      signals: {
        ownerDirect: true, importance: 'high',
        ...(subjectInMinutes === null ? {} : { subjectAt: new Date(now.getTime() + subjectInMinutes * 60_000) }),
      },
    });
    // Starts 5 minutes from now, before the spacing ends in 8: waiting would lose it.
    expect(evaluateUrgentSpacingBypass([make(5)], now, settings, { nextPermissibleAt })).not.toBeNull();
    // Starts 12 minutes from now, 4 minutes after the next wake could run: waiting loses nothing.
    expect(evaluateUrgentSpacingBypass([make(12)], now, settings, { nextPermissibleAt })).toBeNull();
    // Starts exactly when the next wake can run, and one that began 5 minutes ago cannot be recovered by a bypass.
    expect(evaluateUrgentSpacingBypass([make(8)], now, settings, { nextPermissibleAt })).toBeNull();
    expect(evaluateUrgentSpacingBypass([make(-5)], now, settings, { nextPermissibleAt })).toBeNull();
    // Starts 45 minutes from now; waiting costs nothing.
    expect(evaluateUrgentSpacingBypass([make(45)], now, settings, { nextPermissibleAt })).toBeNull();
    // Undated items never bypass once the spacing end is known.
    expect(evaluateUrgentSpacingBypass([make(null)], now, settings, { nextPermissibleAt })).toBeNull();
    // A snoozed identity never lifts the spacing, even for a lost opportunity.
    expect(evaluateUrgentSpacingBypass([make(5)], now, settings, {
      nextPermissibleAt, snoozedIdentities: new Set(['cal:dentist']),
    })).toBeNull();
    // The same time keeps its key; a development that moved to a new time gets a new one.
    const first = evaluateUrgentSpacingBypass([make(5)], now, settings, { nextPermissibleAt });
    expect(evaluateUrgentSpacingBypass([make(5, 'b'.repeat(64))], now, settings, { nextPermissibleAt })!.key).toBe(first!.key);
    expect(evaluateUrgentSpacingBypass([make(6)], now, settings, { nextPermissibleAt })!.key).not.toBe(first!.key);
  });
});
