import { describe, expect, it } from 'vitest';
import { foundryTokenCosts, highestFoundryTokenCosts } from '../core/usage-pricing.js';
import {
  PROACTIVE_HARD_CAP_DKK, budgetState, canRunWithinBudget, effectiveProactiveBudget, estimateCost, judgmentCache,
} from './budget.js';

describe('proactive budget meter', () => {
  it('keeps reflection cache counters complete across every judgment', () => {
    const zero = { cache: { cachedTokens: 0, cacheWriteTokens: 0 } };
    const counted = { cache: { cachedTokens: 600, cacheWriteTokens: 100 } };
    const partial = { cache: { cachedTokens: 200 } };
    expect(judgmentCache([zero])).toEqual(zero);
    expect(judgmentCache([zero, counted])).toEqual(counted);
    expect(judgmentCache([counted, partial])).toEqual({ cache: { cachedTokens: 800 } });
    expect(judgmentCache([partial, counted])).toEqual({ cache: { cachedTokens: 800 } });
    expect(judgmentCache([{}, counted])).toEqual({});
    expect(judgmentCache([])).toEqual({});
  });

  it('converts Terra meter estimates to USD at the shared exchange rate', () => {
    const cost = estimateCost('gpt-6.1-terra', 1_000_000, 1_000_000);
    expect(cost.estimated).toBe(false);
    expect(cost.estimatedDkk).toBeCloseTo(6.7 + 33.5, 4);
    const known = foundryTokenCosts('gpt-6.1-terra', 1_000_000, 1_000_000)!;
    expect(known.inputUsd).toBeCloseTo(6.7 / 6.5785, 6);
    expect(known.outputUsd).toBeCloseTo(33.5 / 6.5785, 6);
  });

  it('no longer prices Terra at the Luna rate', () => {
    const terra = estimateCost('gpt-6.1-terra', 100_000, 10_000).estimatedDkk;
    const luna = estimateCost('gpt-5.6-luna', 100_000, 10_000).estimatedDkk;
    expect(terra).toBeGreaterThan(luna * 4);
  });

  it('still prices an unlisted model at the highest known rate and marks it estimated', () => {
    const unknown = estimateCost('some-future-model', 1_000_000, 1_000_000);
    const highest = highestFoundryTokenCosts(1_000_000, 1_000_000);
    expect(unknown.estimated).toBe(true);
    expect(unknown.estimatedDkk).toBeCloseTo(highest.inputDkk + highest.outputDkk, 6);
    expect(unknown.estimatedDkk).toBeGreaterThanOrEqual(estimateCost('gpt-6.1-terra', 1_000_000, 1_000_000).estimatedDkk);
  });

  it('keeps the hard monthly stop at 1000 DKK while honoring budgets in 0..1000', () => {
    expect(PROACTIVE_HARD_CAP_DKK).toBe(1000);
    expect(effectiveProactiveBudget(1500)).toBe(1000);
    expect(effectiveProactiveBudget(500)).toBe(500);
    expect(effectiveProactiveBudget(-5)).toBe(0);
    expect(effectiveProactiveBudget(100)).toBe(100);
    expect(canRunWithinBudget(100, 99.5, 0.4)).toBe(true);
    expect(canRunWithinBudget(100, 99.5, 0.6)).toBe(false);
    expect(canRunWithinBudget(500, 499.5, 0.4)).toBe(true);
    expect(canRunWithinBudget(500, 499.5, 0.6)).toBe(false);
    expect(canRunWithinBudget(0, 0, 0.01)).toBe(false);
    expect(budgetState(100, 100)).toBe('exhausted');
    expect(budgetState(100, 80)).toBe('warn');
    expect(budgetState(100, 79.99)).toBe('ok');
  });
});
