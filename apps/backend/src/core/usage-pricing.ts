import type { FoundryTokenModalityBreakdown } from './usage.js';

export const DKK_PER_USD = 6.5785;

// Azure Retail Prices API, Sweden Central, meters "gpt-live-12 Gl Unit" and "gpt-live-12 standby Gl Unit", USD per
// hour of session, checked 26 December 2026. A new price gets a new row; a call is priced by the row in force when it began.
export const LIVE_VOICE_RATES = [{ effectiveFrom: '2026-12-01', activeUsdPerHour: 3, standbyUsdPerHour: 1.2 }] as const;
// A new WebRTC session is billed for at least this long, and so is each reconnect.
export const LIVE_VOICE_MINIMUM_SECONDS = 15;

// MAI-Transcribe-2-Streaming introductory audio-hour pricing through end of 2026 ($0.54 USD / audio hour).
export const MAI_TRANSCRIBE_USD_PER_AUDIO_HOUR = 0.54;
const audioTranscriptionRatesUsdPerHour = new Map<string, number>([
  ['mai-transcribe-2-streaming', MAI_TRANSCRIBE_USD_PER_AUDIO_HOUR],
]);

// Azure GPT-6.1 Terra meters, DKK per million tokens (November 2026).
export const terraRates = { cacheRead: 0.34, cacheWrite: 8.39, input: 6.7, output: 33.5 } as const;
export interface InputCache {
  cachedTokens: number;
  cacheWriteTokens?: number;
  /** A known subtotal for pricing only. Never present it as a complete write count. */
  partialCacheWriteTokens?: number;
}

// Responses and Chat Completions report inclusive input. Missing cache information is distinct from zero hits.
export function inputCache(details: unknown, input: number): { cache?: InputCache } {
  if (!details || typeof details !== 'object') return {};
  const { cached_tokens: reads, cache_write_tokens: writes } = details as Record<string, unknown>;
  if (typeof reads !== 'number' || validCount(reads) === null ||
      (writes !== undefined && (typeof writes !== 'number' || validCount(writes) === null)) ||
      reads + (writes ?? 0) > input) return {};
  return { cache: { cachedTokens: reads, ...(writes === undefined ? {} : { cacheWriteTokens: writes }) } };
}

const ratesDkkPerMillionTokens = new Map<string, { input: number; output: number }>([
  ['gpt-5.6-luna', { input: 1.3157, output: 7.8941 }],
  ['gpt-6-luna', { input: 0.6579, output: 3.2893 }],
  ['gpt-6.1-terra', terraRates],
]);

// Verified via Azure Retail Prices API (Sweden Central Global, USD per 1M tokens).
interface ModalityUsdRates {
  readonly textInput: number;
  readonly cachedTextInput?: number;
  readonly audioInput: number;
  readonly cachedAudioInput?: number;
  readonly imageInput?: number;
  readonly cachedImageInput?: number;
  readonly textOutput: number;
  readonly audioOutput?: number;
}

const modalityRatesUsdPerMillionTokens = new Map<string, ModalityUsdRates>([
  ['gpt-realtime-2.1', {
    textInput: 4,
    cachedTextInput: 0.40,
    audioInput: 32,
    cachedAudioInput: 0.40,
    imageInput: 5,
    cachedImageInput: 0.50,
    textOutput: 24,
    audioOutput: 64,
  }],
]);

export function roundCost(value: number): number {
  return Number(value.toFixed(8));
}

function validCount(value: number | undefined): number | null {
  if (value === undefined) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function modalityTokenCosts(
  rates: ModalityUsdRates,
  inputTokens: number,
  outputTokens: number,
  breakdown: FoundryTokenModalityBreakdown | undefined,
) {
  if (!breakdown || breakdown.incomplete) return null;
  const textIn = validCount(breakdown.textInputTokens);
  const cachedTextIn = validCount(breakdown.cachedTextInputTokens);
  const audioIn = validCount(breakdown.audioInputTokens);
  const cachedAudioIn = validCount(breakdown.cachedAudioInputTokens);
  const imageIn = validCount(breakdown.imageInputTokens);
  const cachedImageIn = validCount(breakdown.cachedImageInputTokens);
  const textOut = validCount(breakdown.textOutputTokens);
  const audioOut = validCount(breakdown.audioOutputTokens);
  if (textIn === null || cachedTextIn === null || audioIn === null || cachedAudioIn === null ||
      imageIn === null || cachedImageIn === null || textOut === null || audioOut === null) {
    return null;
  }
  if (textIn + cachedTextIn + audioIn + cachedAudioIn + imageIn + cachedImageIn !== inputTokens) return null;
  if (textOut + audioOut !== outputTokens) return null;
  if ((cachedTextIn > 0 && rates.cachedTextInput === undefined) ||
      (cachedAudioIn > 0 && rates.cachedAudioInput === undefined) ||
      (imageIn > 0 && rates.imageInput === undefined) ||
      (cachedImageIn > 0 && rates.cachedImageInput === undefined) ||
      (audioOut > 0 && rates.audioOutput === undefined)) {
    return null;
  }
  const inputUsd = roundCost((
    textIn * rates.textInput +
    cachedTextIn * (rates.cachedTextInput ?? 0) +
    audioIn * rates.audioInput +
    cachedAudioIn * (rates.cachedAudioInput ?? 0) +
    imageIn * (rates.imageInput ?? 0) +
    cachedImageIn * (rates.cachedImageInput ?? 0)
  ) / 1_000_000);
  const outputUsd = roundCost((
    textOut * rates.textOutput +
    audioOut * (rates.audioOutput ?? 0)
  ) / 1_000_000);
  return {
    inputUsd,
    outputUsd,
    inputDkk: roundCost(inputUsd * DKK_PER_USD),
    outputDkk: roundCost(outputUsd * DKK_PER_USD),
  };
}

export function hasVerifiedFoundryTokenRate(model: string): boolean {
  return ratesDkkPerMillionTokens.has(model.trim().toLowerCase());
}

export function foundryTokenCosts(
  model: string,
  inputTokens: number,
  outputTokens: number,
  breakdown?: FoundryTokenModalityBreakdown,
  cache?: InputCache,
) {
  const normalized = model.trim().toLowerCase();
  const modalityRates = modalityRatesUsdPerMillionTokens.get(normalized);
  if (modalityRates) {
    return modalityTokenCosts(modalityRates, inputTokens, outputTokens, breakdown);
  }
  const rates = ratesDkkPerMillionTokens.get(normalized);
  if (!rates) return null;
  if (validCount(inputTokens) === null || validCount(outputTokens) === null) return null;
  let input = inputTokens * rates.input;
  if (rates === terraRates && cache) {
    const reads = validCount(cache.cachedTokens);
    const writes = validCount(cache.cacheWriteTokens ?? cache.partialCacheWriteTokens);
    if (reads === null || writes === null || reads + writes > inputTokens) return null;
    // Both are subsets of total input. No premium for writes unless the provider reported them.
    input = (inputTokens - reads - writes) * rates.input + reads * terraRates.cacheRead + writes * terraRates.cacheWrite;
  }
  const inputDkk = roundCost(input / 1_000_000);
  const outputDkk = roundCost(outputTokens * rates.output / 1_000_000);
  return {
    inputDkk,
    outputDkk,
    inputUsd: roundCost(inputDkk / DKK_PER_USD),
    outputUsd: roundCost(outputDkk / DKK_PER_USD),
  };
}

// Reservations use the full input rate. Recorded usage needs an observed split for Terra.
export function recordedTokenCosts(model: string, input: number, output: number, cache?: InputCache,
  breakdown?: FoundryTokenModalityBreakdown) {
  if (model.trim().toLowerCase() === 'gpt-6.1-terra' && input > 0 && !cache) return null;
  return foundryTokenCosts(model, input, output, breakdown, cache);
}

/** The name to record a reply under when another model than the requested one served it, so its tokens are not priced as that one's. */
export function servedModelName(served: unknown, requested: string): string {
  return typeof served === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(served) ? served : requested;
}

/** Reservation only. A cache miss can be billed as a write. Never manufacture a cache report. */
export function foundryReservationDkk(model: string, input: number, output: number): number {
  if (![input, output].every(n => Number.isSafeInteger(n) && n >= 0)) throw new RangeError('Invalid token bound');
  const rate = ratesDkkPerMillionTokens.get(model.trim().toLowerCase());
  const candidates = rate ? [rate] : [...ratesDkkPerMillionTokens.values()];
  const inputRate = Math.max(...candidates.map(r => r === terraRates ? Math.max(r.input, terraRates.cacheWrite) : r.input));
  const outputRate = Math.max(...candidates.map(r => r.output));
  return roundCost((input * inputRate + output * outputRate) / 1_000_000);
}

/** A rejected reply can still be billed at the highest verified full rates. */
export function directRequestBoundDkk(model: string, bound: { inputTokens: number; outputTokens: number }) {
  const { inputTokens, outputTokens } = bound;
  const fallback = highestFoundryTokenCosts(inputTokens, outputTokens);
  return Math.max(foundryReservationDkk(model, inputTokens, outputTokens), roundCost(fallback.inputDkk + fallback.outputDkk));
}

/** Two text messages, framing and an optional response schema. Use the complete
 * UTF-8 envelope as a byte bound plus the scorer's framing allowance. */
export function jsonReservationDkk(model: string, body: string, limit: number, coverMismatch = false): number {
  const inputTokens = Buffer.byteLength(body, 'utf8') + 256;
  return coverMismatch ? directRequestBoundDkk(model, { inputTokens, outputTokens: limit })
    : foundryReservationDkk(model, inputTokens, limit);
}

/** SQL settlement and Home holds use decimal(9,4). Keep exact fits exact. */
export function settlementCeiling(amount: number): number {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('Invalid cost bound');
  return ceilingUnits(amount, 10_000);
}

/** Standalone spend uses decimal(12,6). Multiplication can move an exact amount
 * just above an integer, so compare against the original decimal instead. */
export function spendCeiling(amount: number): number {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('Invalid cost bound');
  return ceilingUnits(amount, 1_000_000);
}

function ceilingUnits(amount: number, scale: number) {
  const units = Math.round(amount * scale);
  return (units / scale >= amount ? units : units + 1) / scale;
}

export function highestFoundryTokenCosts(inputTokens: number, outputTokens: number) {
  const costs = [...ratesDkkPerMillionTokens.keys()].map((model) => foundryTokenCosts(model, inputTokens, outputTokens)!);
  return {
    inputDkk: Math.max(...costs.map(({ inputDkk }) => inputDkk)),
    outputDkk: Math.max(...costs.map(({ outputDkk }) => outputDkk)),
  };
}

/**
 * Estimates streamed audio transcription cost from actual PCM audio seconds sent to the model.
 * MAI-Transcribe-2-Streaming uses the $0.54/audio hour introductory rate through end of 2026.
 */
export function audioTranscriptionCosts(model: string, audioSeconds: number) {
  if (!Number.isFinite(audioSeconds) || audioSeconds <= 0) return null;
  const usdPerHour = audioTranscriptionRatesUsdPerHour.get(model.toLowerCase());
  if (usdPerHour === undefined) return null;
  const audioMinutes = Number((audioSeconds / 60).toFixed(6));
  const costUsd = roundCost((audioSeconds / 3600) * usdPerHour);
  const costDkk = roundCost(costUsd * DKK_PER_USD);
  return { audioMinutes, costUsd, costDkk };
}
