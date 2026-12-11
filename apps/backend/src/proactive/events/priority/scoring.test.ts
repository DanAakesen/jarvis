import { describe, expect, it } from 'vitest';
import { defaultPriorityPolicySettings } from './policy.js';
import { MINUTE, minutesAfter, minutesBefore, NOW, queuedEvent } from './priority.testkit.js';
import {
  buildScoreInput, decayFactor, effectiveScore, fallbackScore, historyAdjustment, MAX_HALF_LIVES, pastForMinutes,
} from './scoring.js';
import type { ScoreInput, TrackRecord } from './types.js';

const policy = defaultPriorityPolicySettings();
const input = (partial: Partial<ScoreInput> = {}): ScoreInput => ({
  ref: 0, signature: 'x:y', content: null, subjectInMinutes: null, ownerDirect: null, importance: null, history: null, ...partial,
});
const record = (partial: Partial<TrackRecord>): TrackRecord => ({ sent: 0, quiet: 0, useful: 0, wrong: 0, ...partial });

describe('what the scorer sees', () => {
  it('is metadata and the stated content only, with no age because decay applies the wait once at claim time, and unknown facts stay unknown', () => {
    const event = queuedEvent({
      receivedAt: minutesBefore(30), summary: 'SECRET-SUMMARY', detail: { body: 'SECRET-DETAIL', content: 'Subject: invented topic' },
      signals: { ownerDirect: true, subjectAt: minutesBefore(45), importance: 'high', group: 'thread-1' },
    });
    const scored = buildScoreInput(event, 3, NOW, record({ sent: 2 }));
    expect(Object.keys(scored).sort()).toEqual(['content', 'history', 'importance', 'ownerDirect', 'ref', 'signature', 'subjectInMinutes']);
    expect(scored.content).toBe('Subject: invented topic');
    expect(JSON.stringify(scored)).not.toMatch(/SECRET|thread-1/u);
    expect(JSON.stringify(scored)).not.toContain(event.id);
    expect(scored).toMatchObject({ ref: 3, signature: 'github:push.commits', subjectInMinutes: -45, ownerDirect: true, importance: 'high' });

    const waited = (minutes: number) => buildScoreInput(queuedEvent({ receivedAt: minutesBefore(minutes) }), 0, NOW, undefined);
    expect(waited(5)).toEqual(waited(5_000));
    expect(waited(5)).toMatchObject({ content: null, ownerDirect: null, importance: null, subjectInMinutes: null, history: null });
  });
});

describe('the track record', () => {
  it('moves a class only with enough samples and never past the setting', () => {
    const max = policy.fallbackHistory;
    expect(historyAdjustment(null, max)).toBe(0);
    expect(historyAdjustment(record({ sent: 4 }), max)).toBe(0);
    expect(historyAdjustment(record({ sent: 12 }), max)).toBe(15);
    expect(historyAdjustment(record({ quiet: 12 }), max)).toBeLessThan(0);
    expect(historyAdjustment(record({ quiet: 12 }), max)).toBeGreaterThanOrEqual(-15);
    expect(historyAdjustment(record({ sent: 12 }), 5)).toBe(5);
    expect(historyAdjustment(record({ quiet: 12 }), 0)).toBe(0);
  });
});

describe('the fallback order', () => {
  it('ranks owner-direct, time-critical and important events above general activity, whatever the class, from weights in the policy', () => {
    const general = fallbackScore(input(), policy).score;
    const direct = fallbackScore(input({ ownerDirect: true }), policy).score;
    const soon = fallbackScore(input({ ownerDirect: true, subjectInMinutes: 60 }), policy).score;
    expect(general).toBeLessThan(direct);
    expect(direct).toBeLessThan(soon);
    expect(fallbackScore(input({ importance: 'critical' }), policy).score).toBeGreaterThan(general);
    expect(fallbackScore(input({ importance: 'low' }), policy).score).toBeLessThan(general);
    expect(fallbackScore(input({ subjectInMinutes: -30 }), policy)).toEqual({ score: 20, reasons: ['past_subject'] });
    expect(fallbackScore(input({ signature: 'a:b', ownerDirect: true }), policy))
      .toEqual(fallbackScore(input({ signature: 'something:else', ownerDirect: true }), policy));

    // Every weight and the soon window come from the policy.
    expect(fallbackScore(input(), { ...policy, fallbackBase: 33 }).score).toBe(33);
    expect(fallbackScore(input({ ownerDirect: true }), { ...policy, fallbackOwnerDirect: 7 }).score).toBe(27);
    expect(fallbackScore(input({ importance: 'critical' }), { ...policy, fallbackCritical: 11 }).score).toBe(31);
    expect(fallbackScore(input({ importance: 'high' }), { ...policy, fallbackHigh: 12 }).score).toBe(32);
    expect(fallbackScore(input({ importance: 'low' }), { ...policy, fallbackLow: -3 }).score).toBe(17);
    expect(fallbackScore(input({ history: record({ sent: 12 }) }), { ...policy, fallbackHistory: 4 }).score).toBe(24);
    expect(fallbackScore(input({ subjectInMinutes: 60 }), { ...policy, fallbackSoon: 9 }).score).toBe(29);
    expect(fallbackScore(input({ subjectInMinutes: 600 }), { ...policy, fallbackToday: 6 }).score).toBe(26);
    // 60 minutes is soon at the default window of 120 and only "today" when the window is 30.
    expect(fallbackScore(input({ subjectInMinutes: 60 }), { ...policy, soonMinutes: 30 }).score).toBe(35);
  });
});

describe('decay', () => {
  const target = policy.targetMinutes;
  const halfLife = policy.halfLifeMinutes;

  it('loses nothing inside the target, halves every half-life after it, counts a past subject from when it passed, and stays finite like the SQL claim order', () => {
    const received = (minutes: number, edited = policy) =>
      decayFactor(queuedEvent({ receivedAt: minutesBefore(minutes) }), NOW, edited);
    expect(received(target)).toBe(1);
    expect(received(target + halfLife)).toBeCloseTo(0.5, 10);
    expect(received(target + 2 * halfLife)).toBeCloseTo(0.25, 10);
    expect(received(target + halfLife, { ...policy, halfLifeMinutes: halfLife * 2 })).toBeCloseTo(0.5 ** 0.5, 10);
    expect(received(60 * 24 * 365 * 5)).toBe(0.5 ** MAX_HALF_LIVES);

    const justArrived = queuedEvent({ receivedAt: minutesBefore(5), signals: { subjectAt: minutesBefore(target + halfLife) } });
    expect(decayFactor(justArrived, NOW, policy)).toBeCloseTo(0.5, 10);
    expect(pastForMinutes(justArrived, NOW)).toBe(target + halfLife);
    expect(decayFactor(queuedEvent({ receivedAt: minutesBefore(5), signals: { subjectAt: minutesAfter(5_000) } }), NOW, policy)).toBe(1);

    const scoredEvent = queuedEvent({
      receivedAt: new Date(NOW.getTime() - (target + halfLife) * MINUTE),
      priority: { score: 80, reasons: ['policy_match'], policyVersion: 1, method: 'model', scoredAt: NOW },
    });
    expect(effectiveScore(scoredEvent as typeof scoredEvent & { priority: NonNullable<typeof scoredEvent.priority> }, NOW, policy)).toBeCloseTo(40, 10);
  });
});
