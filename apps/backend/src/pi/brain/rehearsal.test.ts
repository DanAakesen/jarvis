import { describe, expect, it } from 'vitest';
import { createMemoryEventQueueStore } from '../../proactive/events/event-queue.js';
import { createFakeScorer } from '../../proactive/events/priority/priority.testkit.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { monthKey } from '../../proactive/time.js';
import { createPiBackgroundSlotService } from '../activation-slots.js';
import { createMemoryPiStore } from '../store.js';
import { formatRehearsal, rehearse } from './rehearsal.js';

const owner = '00000000-0000-4000-8000-000000000001';
const at = new Date('2026-11-16T10:00:00Z');
const minutes = (count: number) => new Date(at.getTime() + count * 60_000);

describe('PI rehearsal', () => {
  it('runs the real brain tick over copies, leaves the live queue, turns and messages untouched, and reports the would-be message', async () => {
    // The production side: a live queue with two waiting events and one already handled, and a month that is 85 percent spent.
    const live = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    await proactive.spend.record({ runId: 'earlier', month: monthKey(at), inputTokens: 1, outputTokens: 1, estimatedDkk: 85, createdAt: at });
    for (const [index, source, kind] of [[1, 'calendar', 'event.moved'], [2, 'mail', 'message.new'], [3, 'calendar', 'event.created']] as const) {
      await live.enqueue({
        source, kind, dedupeKey: `invented:${index}`, summary: `Invented ${source} change ${index}`, occurredAt: minutes(-30 + index),
        signals: { ownerDirect: true },
      }, minutes(-30 + index));
    }
    const [handled] = await live.claim(at, 1, 60_000);
    await live.settle([{ id: handled!.id, outcome: 'background_outreach:quiet' }], at);
    const waiting = await live.peekDue(at, 10);
    const recorded = [
      { event: handled!, processedAt: at, outcome: 'background_outreach:quiet' },
      ...waiting.map((event) => ({ event, processedAt: null, outcome: null })),
    ];
    const before = await live.explain({ limit: 10 });
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });
    const scorer = createFakeScorer();

    const report = await rehearse({
      recorded, at, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, scorer,
      slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since), wallClock: () => at,
    });

    // The real chain ran: the model scored every copy, the tick claimed them all and stopped at the wake.
    expect(scorer.calls).toHaveLength(1);
    expect(report.screening).toMatchObject({ scoredByModel: 3, closed: 0, collapsed: 0 });
    expect(report).toMatchObject({ loaded: 3, processedInProduction: 1, copied: 3, tick: 'done', claimed: 3 });
    expect(report.wake).toMatchObject({ activationType: 'event', events: 3 });
    expect(report.wake?.body).toContain(`${waiting[0]!.id} | mail:message.new`);
    expect(report.events.map(({ id, production, rehearsal }) => [id, production, rehearsal])).toEqual([
      [handled!.id, 'background_outreach:quiet', expect.stringMatching(/^in the wake/u)],
      [waiting[0]!.id, 'pending', expect.stringMatching(/^in the wake/u)],
      [waiting[1]!.id, 'pending', expect.stringMatching(/^in the wake/u)],
    ]);
    // The budget notice the tick would have sent is reported, not stored or pushed.
    expect(report.messages).toEqual([expect.objectContaining({ pushTitle: 'Proactive budget nearing its limit' })]);
    expect(formatRehearsal(report)).toContain('Would-be message 1:');

    // Production is as it was: the queue, the day's turns, the messages; the only write is the scoring, as rehearsal spend.
    expect(await live.explain({ limit: 10 })).toEqual(before);
    expect(await live.modelBatchesSince(minutes(-24 * 60))).toBe(0);
    expect(piStore.messages).toHaveLength(0);
    expect(piStore.turns).toHaveLength(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'rehearsal')).toBeCloseTo(report.costDkk, 8);
    expect(report.costDkk).toBeGreaterThan(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'scoring')).toBe(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'turn')).toBe(85);
  });
});
