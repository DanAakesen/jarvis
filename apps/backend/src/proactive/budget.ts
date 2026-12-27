import { type InputCache, foundryTokenCosts, highestFoundryTokenCosts } from '../core/usage-pricing.js';
import { daysLeftInMonth } from './time.js';

/** Only use when a new reservation never reached inference or was explicitly rejected.
 * The SQL delete is conditional on the hold still being unsettled. Never retry dispatch. */
export async function releaseUnusedSpend(store: { releaseSpend?(runId: string): Promise<void> }, runId: string) {
  if (!store.releaseSpend) return;
  const release = () => store.releaseSpend!(runId);
  await release().catch(release);
}

export type BudgetState = 'ok' | 'warn' | 'exhausted';
export const PROACTIVE_HARD_CAP_DKK = 1000;

export function effectiveProactiveBudget(monthlyLimitDkk: number): number {
  return Math.max(0, Math.min(PROACTIVE_HARD_CAP_DKK, monthlyLimitDkk));
}

export function estimateCost(model: string, inputTokens: number, outputTokens: number, cache?: InputCache): {
  estimatedDkk: number;
  estimated: boolean;
} {
  if (![inputTokens, outputTokens].every((count) => Number.isSafeInteger(count) && count >= 0)) {
    throw new RangeError('Token counts must be nonnegative safe integers');
  }
  const known = foundryTokenCosts(model, inputTokens, outputTokens, undefined, cache);
  if (known) return { estimatedDkk: known.inputDkk + known.outputDkk, estimated: false };
  const conservative = highestFoundryTokenCosts(inputTokens, outputTokens);
  return {
    estimatedDkk: conservative.inputDkk + conservative.outputDkk,
    estimated: true,
  };
}

/** Usage whose price cannot be trusted, such as another model's answer, counts at the highest verified rate. */
export function estimateUsageCost(usage: {
  readonly model: string; readonly inputTokens: number; readonly outputTokens: number;
  readonly cache?: InputCache; readonly pricingUnverified?: boolean;
}): ReturnType<typeof estimateCost> {
  return estimateCost(usage.pricingUnverified ? 'unknown' : usage.model, usage.inputTokens, usage.outputTokens, usage.cache);
}

/** A mismatched deployment consumes the cap without becoming a reported price. */
export function judgmentSpend(usage: Parameters<typeof estimateUsageCost>[0]) {
  const { estimatedDkk } = estimateUsageCost(usage);
  return { estimatedDkk: usage.pricingUnverified ? 0 : estimatedDkk, capAccountedDkk: estimatedDkk };
}

// Per-call prices include known cache activity. Totals describe only counters present on every call.
export function judgmentCache(usage: readonly { readonly cache?: InputCache }[]) {
  if (!usage.length || usage.some(item => !item.cache)) return {};
  const cachedTokens = usage.reduce((sum, item) => sum + item.cache!.cachedTokens, 0);
  const complete = usage.every(item => item.cache!.cacheWriteTokens !== undefined);
  const writes = usage.reduce((sum, item) => sum + (item.cache!.cacheWriteTokens ?? 0), 0);
  return { cache: { cachedTokens, ...(complete ? { cacheWriteTokens: writes } : {}) } };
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
 * Today's wake and scoring spend against the allowance for background wakes: what was left of the monthly cap when the day
 * began, shared over the days left in the month, today included, so an under-spent day raises the days after it. `spent` is the
 * one comparison every admission path uses; a background-only wake is refused once today reaches the allowance, so the last
 * one admitted may overshoot it by one wake.
 */
export function dayBudget(monthlyLimitDkk: number, totals: { readonly beforeDay: number; readonly day: number; readonly reportedDay?: number }, at: Date) {
  const todayDkk = Number((totals.reportedDay ?? totals.day).toFixed(4));
  const dailyAllowanceDkk = Math.max(0, Number(((monthlyLimitDkk - totals.beforeDay) / daysLeftInMonth(at)).toFixed(4)));
  return { todayDkk, dailyAllowanceDkk, spent: Number(totals.day.toFixed(4)) >= dailyAllowanceDkk };
}
