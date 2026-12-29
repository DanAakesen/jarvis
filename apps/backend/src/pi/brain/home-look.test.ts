import { expect, it, vi } from 'vitest';
import { BriefingEvidence } from '../../home/briefing-evidence.js';
import type { BriefingAssessment } from '../../home/briefing.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import type { BrainWakeInput, PiGateway } from '../gateway.js';
import { createPiHomeModel } from './home-look.js';

it('holds parallel lookups one at a time and keeps an unanswered one at its worst case', async () => {
  const signal = new AbortController().signal;
  const proactive = createMemoryProactiveStore('owner');
  type Hold = NonNullable<BrainWakeInput['home']>['hold'];
  let hold!: Hold;
  let open: Awaited<ReturnType<Hold>>;
  const gateway = {
    activePricingModel: () => 'gpt-6.1-terra',
    runBrain: vi.fn<PiGateway['runBrain']>(async input => {
      hold = input.home!.hold;
      const [first, second] = await Promise.all([hold(0.3), hold(0.3)]);
      expect([Boolean(first), Boolean(second)]).toEqual([true, false]);
      // The look is cancelled after the request left and before it answered.
      first!.sent();
      open = first;
      return { outcome: 'cancelled', usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 10 }, capAccountedDkk: 0.1 } as
        Awaited<ReturnType<PiGateway['runBrain']>>;
    }),
  };
  const model = createPiHomeModel({
    gateway, busy: () => false, now: () => new Date('2026-11-16T10:00:00Z'), timeZone: 'Europe/Copenhagen', readers: {},
    settings: () => proactive.settings.read(), route: { claimable: async () => ({ pin: { route: 'legacy', epoch: 0 } }), holds: async () => true },
  });
  const quote = await model.quote(signal);
  if (quote === 'unavailable') throw new Error(quote);
  const result = await model.look({
    runId: 'run', trigger: 'scheduled', quote, holdsLease: async () => true,
    // Room for one lookup above the model's own reservation.
    authorize: async totalDkk => totalDkk <= quote.worstCaseDkk + 0.4,
    assessment: { evidence: new BriefingEvidence(), found: () => undefined } as unknown as BriefingAssessment,
  }, signal);
  expect(result.usage?.costDkk).toBeCloseTo(0.4, 6);
  // Nothing moves after the look: no late release, and no new request may be sent.
  open!.charged(0);
  open!.finished();
  expect(await hold(0.01)).toBeUndefined();
});
