import { foundryTokenCosts, hasVerifiedFoundryTokenRate, highestFoundryTokenCosts } from '../core/usage-pricing.js';
import { PI_MODEL } from './definition.js';

export interface PiUsage {
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
}

// Azure GPT-6.1 Terra meters, in DKK per million tokens (November 2026).
const piAzureRates = { cacheRead: 0.34, cacheWrite: 8.39, input: 6.7, output: 33.5 };

/** One harness call measured about 18,008 input tokens. Use this estimate when a started call reports no usage. */
export const ESTIMATED_PROMPT_TOKENS = 18_000;

/** The existing proactive reservation: a long prompt (no cache hits) and a long answer. */
export const PI_WAKE_PREFLIGHT_USAGE: PiUsage = { inputTokens: 90_000, cachedTokens: 0, outputTokens: 6_000 };

export function hasVerifiedPiPricing(model: string | null | undefined): boolean {
  if (typeof model !== 'string') return false;
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  return normalized === PI_MODEL || hasVerifiedFoundryTokenRate(normalized);
}

/**
 * Returns verified DKK cost for an underlying ARM model, or `null` when the model has no verified
 * pricing rate. Never falls back to Terra or guesses a rate for unknown models or deployment aliases.
 */
export function verifiedPiCostDkk(
  { inputTokens, cachedTokens, outputTokens }: PiUsage,
  model: string | null | undefined = PI_MODEL,
): number | null {
  if (typeof model !== 'string') return null;
  const normalized = model.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === PI_MODEL) {
    const cacheReads = Math.min(inputTokens, cachedTokens);
    // Foundry reports cache reads but not writes. Estimate all remaining input at the uncached rate;
    // do not assume it all incurred the cache-write meter.
    const uncached = inputTokens - cacheReads;
    return Number(((cacheReads * piAzureRates.cacheRead + uncached * piAzureRates.input +
      outputTokens * piAzureRates.output) / 1_000_000).toFixed(6));
  }
  const known = foundryTokenCosts(normalized, inputTokens, outputTokens);
  if (!known) return null;
  return Number((known.inputDkk + known.outputDkk).toFixed(6));
}

export function piCostDkk(usage: PiUsage, model: string = PI_MODEL): number {
  const verified = verifiedPiCostDkk(usage, model);
  if (verified === null) {
    throw new Error(`No verified PI pricing rate for model: ${model}`);
  }
  return verified;
}

/**
 * Conservative cap-accounting reserve for interactive turns whose pricing could not be verified.
 * Uses the highest verified token rate without cache discounts solely to protect the monthly cap;
 * never reported as verified spend or used to admit autonomous wakes.
 */
export function conservativeUnverifiedPiCapDkk(
  usage: Pick<PiUsage, 'inputTokens' | 'outputTokens'>,
): number {
  if (usage.inputTokens <= 0 && usage.outputTokens <= 0) return 0;
  const highest = highestFoundryTokenCosts(usage.inputTokens, usage.outputTokens);
  return Number((highest.inputDkk + highest.outputDkk).toFixed(6));
}

export function verifiedPiWakePreflightDkk(model: string | null | undefined = PI_MODEL): number | null {
  return verifiedPiCostDkk(PI_WAKE_PREFLIGHT_USAGE, model);
}

/** Default proactive wake reservation for `gpt-6.1-terra`. */
export const PI_WAKE_PREFLIGHT_DKK = piCostDkk(PI_WAKE_PREFLIGHT_USAGE, PI_MODEL);
