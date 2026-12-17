import { describe, expect, it, vi } from 'vitest';
import { buildPiStatusSpending } from './status-spending.js';

const input = { piSpentDkk: 1, piTurns: 1, effectiveCapDkk: 250, defaultCapDkk: 250, piConfigured: true };
const proactive = {
  spend: { monthTotal: async () => 3, monthTotalOfKind: async () => 1 },
} as never;

describe('PI status spending periods and verification', () => {
  it('reads Proactive wakes from the Copenhagen month start and names each ledger period', async () => {
    const spendSince = vi.fn(async () => ({ turns: 2, costDkk: 2, unverifiedTurns: 0 }));
    // 2026-11-30T23:30Z is already 1 December in Copenhagen but still November in UTC.
    const result = await buildPiStatusSpending(
      input,
      { proactive, piStore: { spendSince } as never, now: () => new Date('2026-11-30T23:30:00Z') },
      AbortSignal.timeout(1000),
    );
    expect(result.period).toBe('2026-11');
    expect(result.periods).toEqual({
      pi: { key: '2026-11', timeZone: 'UTC' },
      usage: { key: '2026-11', timeZone: 'UTC' },
      proactive: { key: '2026-12', timeZone: 'Europe/Copenhagen' },
    });
    expect(spendSince.mock.calls[0]![0]).toEqual(new Date('2026-11-30T23:00:00Z'));
  });

  it('never marks the Proactive surface verified when the brain-turn read failed', async () => {
    const result = await buildPiStatusSpending(
      input,
      {
        proactive,
        piStore: { spendSince: async () => { throw new Error('down'); } } as never,
        now: () => new Date('2026-11-16T10:00:00Z'),
      },
      AbortSignal.timeout(1000),
    );
    expect(result.surfaces.proactive).toMatchObject({ verified: false, basis: 'partial_unverified', wakes: null });
  });
});
