import { foundryTokenCosts, highestFoundryTokenCosts } from '../core/usage-pricing.js';

export type BudgetState = 'ok' | 'warn' | 'exhausted';
export const PROACTIVE_HARD_CAP_DKK = 100;

export function effectiveProactiveBudget(monthlyLimitDkk: number): number {
  return Math.min(PROACTIVE_HARD_CAP_DKK, monthlyLimitDkk);
}

export function estimateCost(model: string, inputTokens: number, outputTokens: number): {
  estimatedDkk: number;
  estimated: boolean;
} {
  if (![inputTokens, outputTokens].every((count) => Number.isSafeInteger(count) && count >= 0)) {
    throw new RangeError('Token counts must be nonnegative safe integers');
  }
  const known = foundryTokenCosts(model, inputTokens, outputTokens);
  if (known) return { estimatedDkk: known.inputDkk + known.outputDkk, estimated: false };
  const conservative = highestFoundryTokenCosts(inputTokens, outputTokens);
  return {
    estimatedDkk: conservative.inputDkk + conservative.outputDkk,
    estimated: true,
  };
}

export function budgetState(monthlyLimitDkk: number, estimatedSpendDkk: number): BudgetState {
  if (!Number.isFinite(monthlyLimitDkk) || monthlyLimitDkk < 0 ||
      !Number.isFinite(estimatedSpendDkk) || estimatedSpendDkk < 0) {
    throw new RangeError('Budget amounts must be nonnegative finite numbers');
  }
  if (monthlyLimitDkk === 0 || estimatedSpendDkk >= monthlyLimitDkk) return 'exhausted';
  return estimatedSpendDkk >= monthlyLimitDkk * 0.8 ? 'warn' : 'ok';
}

export function canRunWithinBudget(monthlyLimitDkk: number, estimatedSpendDkk: number, worstCaseDkk: number): boolean {
  if (![monthlyLimitDkk, estimatedSpendDkk, worstCaseDkk].every((amount) => Number.isFinite(amount) && amount >= 0)) {
    throw new RangeError('Budget amounts must be nonnegative finite numbers');
  }
  // Round binary subtraction to pricing precision so an exact reservation is not rejected.
  return worstCaseDkk <= Math.max(0, Number((monthlyLimitDkk - estimatedSpendDkk).toFixed(8)));
}

/**
 * What background wakes may spend today: what is left of the monthly cap at the start of the day, shared evenly over the days
 * left in the month, today included. An under-spent day raises the days after it, with no state of its own.
 */
export function dailyAllowanceDkk(monthlyLimitDkk: number, spentBeforeTodayDkk: number, daysLeft: number): number {
  if (![monthlyLimitDkk, spentBeforeTodayDkk].every((amount) => Number.isFinite(amount) && amount >= 0) ||
      !Number.isSafeInteger(daysLeft) || daysLeft < 1) {
    throw new RangeError('Daily allowance inputs must be nonnegative amounts and at least one day');
  }
  return Math.max(0, Number(((monthlyLimitDkk - spentBeforeTodayDkk) / daysLeft).toFixed(4)));
}
