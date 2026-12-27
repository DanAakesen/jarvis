import { inputCache, jsonReservationDkk, servedModelName, settlementCeiling } from './usage-pricing.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ModelCatalogue } from '@jarvis/contracts';
import type { ApprovalModelPort, ApprovalModelPrompt } from './approval-interpreter.js';
import { isRoleModelSupported } from './model-catalog.js';
import type { FoundryModelUsage } from './usage.js';

export const MAX_APPROVAL_REQUEST_BYTES = 40 * 1024;
const MAX_APPROVAL_MODEL_NAME_CHARS = 256;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_CONTENT_BYTES = 2 * 1024;
const LOW_EFFORTS = ['none', 'minimal', 'low'] as const;

/** Conservative full-request measurement used before exposing a private Vault proposal to the model. */
export function approvalRequestFits(prompt: ApprovalModelPrompt): boolean {
  const body = JSON.stringify({
    model: 'x'.repeat(MAX_APPROVAL_MODEL_NAME_CHARS),
    reasoning_effort: 'minimal',
    response_format: { type: 'json_object' },
    max_completion_tokens: 1_024,
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ],
  });
  return Buffer.byteLength(body, 'utf8') <= MAX_APPROVAL_REQUEST_BYTES;
}

export interface ApprovalModelSelection {
  readonly model: string;
  readonly reasoningEffort: string;
  readonly maxCompletionTokens: number;
  /** The priced model behind `model`, recorded with the usage so a deployment name never loses its price. */
  readonly pricingModel?: string;
  /** Whether a reply came from the chosen model. A reply from another model is billed, recorded and never used. */
  readonly servedBy?: (model: unknown) => boolean;
}

export const foundryJsonCompletionFailureReasons = [
  'model_unavailable',
  'invalid_model_selection',
  'request_too_large',
  'invalid_token',
  'http_error',
  'redirected',
  'invalid_response',
  'missing_usage',
  'served_model_mismatch',
  'invalid_choice',
] as const;

export type FoundryJsonCompletionFailureReason = typeof foundryJsonCompletionFailureReasons[number];

export interface FoundryJsonCompletionFailure {
  readonly reason: FoundryJsonCompletionFailureReason;
  readonly statusCode?: number;
  readonly model?: string;
}

export interface FoundryApprovalModelOptions {
  readonly endpoint: URL;
  readonly scope: string;
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  /** Undefined means no usable model is configured: the interpreter then fails closed. */
  readonly selectModel: (signal: AbortSignal) => Promise<ApprovalModelSelection | undefined>;
  readonly recordUsage: (usage: FoundryModelUsage) => Promise<void>;
  readonly onFailure?: (failure: FoundryJsonCompletionFailure) => void;
  readonly fetcher?: typeof fetch;
  readonly maxContentBytes?: number;
  readonly responseSchema?: { readonly name: string; readonly schema: Record<string, unknown> };
}

/**
 * The selected model at its lowest supported reasoning effort. A model that is not deployed for chat, or has no
 * low-effort setting, is unavailable rather than guessed. Pricing is not required: the usage store records an unpriced
 * model as 'unverified', which the Usage view already shows honestly.
 */
export function chooseApprovalModel(catalogue: ModelCatalogue, configuredModel: string): ApprovalModelSelection | undefined {
  const deployed = catalogue.deployments.some((deployment) =>
    deployment.name === configuredModel && deployment.capabilities.includes('chat'));
  const reasoningEffort = LOW_EFFORTS.find((effort) => isRoleModelSupported(catalogue, 'chat', configuredModel, effort));
  if (!deployed || !reasoningEffort) return undefined;
  return { model: configuredModel, reasoningEffort, maxCompletionTokens: reasoningEffort === 'none' ? 200 : 1_024 };
}

/** The exact request body a completion sends, so a caller can measure it before committing to the call. */
export function foundryJsonRequestBody(
  selected: ApprovalModelSelection, prompt: ApprovalModelPrompt, responseSchema?: FoundryApprovalModelOptions['responseSchema'],
): string {
  return JSON.stringify({
    model: selected.model,
    reasoning_effort: selected.reasoningEffort,
    response_format: responseSchema
      ? { type: 'json_schema', json_schema: { ...responseSchema, strict: true } }
      : { type: 'json_object' },
    max_completion_tokens: selected.maxCompletionTokens,
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ],
  });
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Approval model returned an unexpected shape');
  return value as Record<string, unknown>;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Approval model response is missing or too large');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('Approval model response is too large');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function safeStatusCode(value: number): number | undefined {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** A scoped background caller can reserve each billable request. Other JSON callers share no state with it. */
export const jsonCallAdmission = new AsyncLocalStorage<(eventId: string, amount: number) => Promise<{
  release(): Promise<void>;
  settle(usage: FoundryModelUsage): Promise<void>;
} | undefined>>();

/**
 * One tool-free, bounded chat completion. It returns the model's text only: the interpreter validates the verdict, so a
 * model that ignores its instructions, refuses, is cut off or is filtered, or a reply from a model other than the chosen
 * one, can only ever produce 'neither'. Usage is recorded under the chat role before the output is judged, so a billed but
 * rejected call is still accounted for. No message text, proposal text or token reaches a log or an error.
 */
export function createFoundryJsonCompletion(options: FoundryApprovalModelOptions): ApprovalModelPort {
  const fetcher = options.fetcher ?? fetch;
  const maxContentBytes = options.maxContentBytes ?? MAX_CONTENT_BYTES;
  if (!Number.isInteger(maxContentBytes) || maxContentBytes < 1 || maxContentBytes > 16 * 1024) throw new RangeError('Invalid JSON completion content limit');
  const reportFailure = (
    reason: FoundryJsonCompletionFailureReason,
    details?: { readonly statusCode?: number; readonly model?: string },
  ) => {
    const statusCode = details?.statusCode === undefined ? undefined : safeStatusCode(details.statusCode);
    const model = details?.model !== undefined && details.model.length <= MAX_APPROVAL_MODEL_NAME_CHARS ? details.model : undefined;
    try {
      options.onFailure?.({
        reason,
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(model !== undefined ? { model } : {}),
      });
    } catch {
      // Never let a diagnostic callback change fail-closed behaviour.
    }
  };
  return async (prompt, signal) => {
    signal.throwIfAborted();
    const selection = await options.selectModel(signal);
    if (!selection) {
      reportFailure('model_unavailable');
      return undefined;
    }
    signal.throwIfAborted();
    const admit = jsonCallAdmission.getStore();
    // Legacy Inbox selections can omit the limit. Pin the same explicit limit
    // as the current Inbox composition before serializing or pricing anything.
    const selected = admit && selection.maxCompletionTokens === undefined
      ? { ...selection, maxCompletionTokens: 4096 } : selection;
    if (selected.model.length > MAX_APPROVAL_MODEL_NAME_CHARS || selected.reasoningEffort.length > 16 ||
        (admit && (!Number.isSafeInteger(selected.maxCompletionTokens) || selected.maxCompletionTokens <= 0))) {
      reportFailure('invalid_model_selection');
      return undefined;
    }
    const body = foundryJsonRequestBody(selected, prompt, options.responseSchema);
    if (Buffer.byteLength(body, 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
      reportFailure('request_too_large', { model: selected.model });
      return undefined;
    }
    const token = await options.getToken(options.scope, signal);
    signal.throwIfAborted();
    if (typeof token !== 'string' || token.trim().length === 0 || /[\r\n]/u.test(token)) {
      reportFailure('invalid_token', { model: selected.model });
      return undefined;
    }

    // Reserve at the actual transport boundary, including every call within a review.
    const eventId = randomUUID();
    const hold = admit && await admit(eventId,
      settlementCeiling(jsonReservationDkk(selected.pricingModel ?? selected.model, body, selected.maxCompletionTokens, !!selected.servedBy)));
    if (admit && !hold) return undefined;
    if (signal.aborted) {
      await hold?.release();
      signal.throwIfAborted();
    }
    // A lost response or missing usage cannot prove the request was free.
    const response = await fetcher(options.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body,
    });
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 400 && response.status < 500 && response.status !== 408) await hold?.release();
      reportFailure(response.redirected ? 'redirected' : 'http_error', {
        statusCode: response.status,
        model: selected.model,
      });
      return undefined;
    }

    let result: Record<string, unknown>;
    let tokens: Record<string, unknown>;
    try {
      result = record(await boundedJson(response));
      tokens = record(result.usage);
    } catch (error) {
      if (!signal.aborted) reportFailure('invalid_response', { model: selected.model });
      throw error;
    }
    if (!count(tokens.prompt_tokens) || !count(tokens.completion_tokens)) {
      reportFailure('missing_usage', { model: selected.model });
      return undefined;
    }
    const otherModelAnswered = selected.servedBy ? !selected.servedBy(result.model) : false;
    const usage: FoundryModelUsage = {
      role: 'chat',
      ...(otherModelAnswered ? { model: servedModelName(result.model, selected.model), pricingUnverified: true }
        : { model: selected.pricingModel ?? selected.model }),
      ...inputCache(tokens.prompt_tokens_details, tokens.prompt_tokens),
      inputTokens: tokens.prompt_tokens,
      outputTokens: tokens.completion_tokens,
      eventId,
    };
    await hold?.settle(usage);
    await options.recordUsage(usage);
    signal.throwIfAborted();

    if (otherModelAnswered) {
      reportFailure('served_model_mismatch', { model: selected.model });
      return undefined;
    }
    if (!Array.isArray(result.choices) || result.choices.length !== 1) {
      reportFailure('invalid_choice', { model: selected.model });
      return undefined;
    }
    let choice: Record<string, unknown>;
    let message: Record<string, unknown>;
    try {
      choice = record(result.choices[0]);
      message = record(choice.message);
    } catch (error) {
      reportFailure('invalid_choice', { model: selected.model });
      throw error;
    }
    const toolCalls = message.tool_calls;
    if (choice.finish_reason !== 'stop' || message.refusal ||
        (toolCalls != null && (!Array.isArray(toolCalls) || toolCalls.length > 0)) || message.function_call ||
        typeof message.content !== 'string' || Buffer.byteLength(message.content, 'utf8') > maxContentBytes) {
      reportFailure('invalid_choice', { model: selected.model });
      return undefined;
    }
    return message.content;
  };
}

// Backwards-compatible name for the approval interpreter; Home reuses the same bounded transport.
export const createFoundryApprovalModel = createFoundryJsonCompletion;
