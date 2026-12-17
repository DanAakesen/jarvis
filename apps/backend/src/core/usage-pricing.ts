import type { FoundryTokenModalityBreakdown } from './usage.js';

export const DKK_PER_USD = 6.5785;

// MAI-Transcribe-2-Streaming introductory audio-hour pricing through end of 2026 ($0.54 USD / audio hour).
export const MAI_TRANSCRIBE_USD_PER_AUDIO_HOUR = 0.54;
const audioTranscriptionRatesUsdPerHour = new Map<string, number>([
  ['mai-transcribe-2-streaming', MAI_TRANSCRIBE_USD_PER_AUDIO_HOUR],
]);

// GPT-6.1 Terra: USD 1.00 input and 5.00 output per million tokens (Azure OpenAI list price,
// Global short context, 15 November 2026). Cached-input discounts are ignored so the estimate
// never undercounts.
const ratesDkkPerMillionTokens = new Map([
  ['gpt-5.6-luna', { input: 1.3157, output: 7.8941 }],
  ['gpt-6-luna', { input: 0.6579, output: 3.2893 }],
  ['gpt-6.1-terra', { input: 6.5785, output: 32.8925 }],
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

function roundCost(value: number): number {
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
) {
  const normalized = model.trim().toLowerCase();
  const modalityRates = modalityRatesUsdPerMillionTokens.get(normalized);
  if (modalityRates) {
    return modalityTokenCosts(modalityRates, inputTokens, outputTokens, breakdown);
  }
  const rates = ratesDkkPerMillionTokens.get(normalized);
  if (!rates) return null;
  const inputDkk = roundCost(inputTokens * rates.input / 1_000_000);
  const outputDkk = roundCost(outputTokens * rates.output / 1_000_000);
  return {
    inputDkk,
    outputDkk,
    inputUsd: roundCost(inputDkk / DKK_PER_USD),
    outputUsd: roundCost(outputDkk / DKK_PER_USD),
  };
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
