import { foundryReservationDkk, foundryTokenCosts, hasVerifiedFoundryTokenRate, highestFoundryTokenCosts } from '../core/usage-pricing.js';
import { PI_MODEL } from './definition.js';

export interface PiUsage {
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens?: number;
  readonly partialCacheWriteTokens?: number;
  /** Provider returned input usage without a usable hit count. */
  readonly cacheUnknown?: boolean;
  /** Failed in-flight requests retain the existing conservative cap estimate. */
  readonly estimatedInput?: boolean;
  readonly outputTokens: number;
}

export function piUsageDetails(usage: PiUsage) {
  return {
    ...(usage.cacheUnknown || usage.estimatedInput ? {} : { cache: {
      cachedTokens: usage.cachedTokens,
      ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    } }),
    ...(usage.estimatedInput ? { estimatedInput: true } : {}),
  };
}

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
  usage: PiUsage,
  model: string | null | undefined = PI_MODEL,
): number | null {
  if (typeof model !== 'string') return null;
  const normalized = model.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === PI_MODEL && usage.inputTokens > 0 && usage.cacheUnknown) return null;
  const known = foundryTokenCosts(normalized, usage.inputTokens, usage.outputTokens, undefined, usage);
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
 * Cap charge when pricing could not be verified. No cache discount is assumed.
 * A direct request must be able to cover this fallback even if the selected model is cheaper.
 */
export function conservativeUnverifiedPiCapDkk(
  usage: Pick<PiUsage, 'inputTokens' | 'outputTokens'>,
): number {
  if (usage.inputTokens <= 0 && usage.outputTokens <= 0) return 0;
  const highest = highestFoundryTokenCosts(usage.inputTokens, usage.outputTokens);
  return Number((highest.inputDkk + highest.outputDkk).toFixed(6));
}

/** Only the upcoming direct request can still land on another model or lose cache details. */
export function directRequestBoundDkk(model: string, bound: Pick<PiUsage, 'inputTokens' | 'outputTokens'>) {
  return Math.max(
    foundryReservationDkk(model, bound.inputTokens, bound.outputTokens),
    conservativeUnverifiedPiCapDkk(bound),
  );
}

export function verifiedPiWakePreflightDkk(model: string | null | undefined = PI_MODEL): number | null {
  if (!model || !hasVerifiedPiPricing(model)) return null;
  return foundryReservationDkk(model, PI_WAKE_PREFLIGHT_USAGE.inputTokens, PI_WAKE_PREFLIGHT_USAGE.outputTokens);
}

/** Default proactive wake reservation for `gpt-6.1-terra`. */
export const PI_WAKE_PREFLIGHT_DKK = verifiedPiWakePreflightDkk(PI_MODEL)!;
