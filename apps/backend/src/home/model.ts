import type { ModelCatalogue } from '@jarvis/contracts';
import {
  chooseApprovalModel, createFoundryJsonCompletion, foundryJsonRequestBody,
  type ApprovalModelSelection, type FoundryJsonCompletionFailure,
} from '../core/approval-interpreter-foundry.js';
import type { FoundryModelUsage } from '../core/usage.js';
import { estimateCost } from '../proactive/budget.js';
import { homeLimits, homeResponseSchema, homeSystemPrompt, type HomeDispatch, type HomeModel, type HomeQuote } from './generation.js';

export type FoundryHomeModelOptions = {
  catalogue: { read(): Promise<ModelCatalogue> };
  configuredModel: string;
  endpoint: URL;
  scope: string;
  getToken(scope: string, signal: AbortSignal): Promise<string>;
  recordUsage(usage: FoundryModelUsage): Promise<void>;
  onFailure?(failure: FoundryJsonCompletionFailure): void;
  fetcher?: typeof fetch;
};

const definitiveRejections = new Set([401, 403, 429]);

/**
 * The Foundry transport for Home. A quote pins the model, the output limit and the measured request, and complete sends
 * exactly that: admission and dispatch cannot disagree about the price. It reports what left the process even when the
 * call fails, so the caller can tell "never sent" (free) from "may have been sent" (held).
 */
export function createFoundryHomeModel(options: FoundryHomeModelOptions): HomeModel {
  const send = options.fetcher ?? fetch;
  const quotes = new WeakMap<HomeQuote, { selection: ApprovalModelSelection; prompt: string }>();
  return {
    async quote(prompt) {
      const chosen = chooseApprovalModel(await options.catalogue.read(), options.configuredModel);
      if (!chosen) return 'unavailable';
      const selection = { ...chosen, maxCompletionTokens: homeLimits.outputTokens };
      const bytes = Buffer.byteLength(foundryJsonRequestBody(selection, { system: homeSystemPrompt, user: prompt }, homeResponseSchema), 'utf8');
      if (bytes > homeLimits.requestBytes) return 'too_large';
      // A token is at least one byte, so the request's byte length bounds the input tokens; reasoning counts inside the output cap.
      const quote: HomeQuote = { worstCaseDkk: estimateCost(selection.model, bytes, homeLimits.outputTokens).estimatedDkk };
      quotes.set(quote, { selection, prompt });
      return quote;
    },
    async complete(prompt, quote, signal) {
      const pinned = quotes.get(quote);
      if (!pinned || pinned.prompt !== prompt) return { dispatch: 'none' };
      const usage: FoundryModelUsage[] = [];
      let dispatch: HomeDispatch = 'none';
      const completion = createFoundryJsonCompletion({
        responseSchema: homeResponseSchema,
        endpoint: options.endpoint, scope: options.scope, maxContentBytes: 16 * 1024,
        getToken: options.getToken,
        selectModel: async () => pinned.selection,
        recordUsage: async item => { usage.push(item); await options.recordUsage(item).catch(() => undefined); },
        ...(options.onFailure ? { onFailure: options.onFailure } : {}),
        fetcher: async (input, init) => {
          // From here the request may have reached the service, whatever happens next.
          dispatch = 'unknown';
          const response = await send(input, init);
          // The service refuses these before running anything, so no usage is billed. Other failures, 5xx included, may have been.
          dispatch = definitiveRejections.has(response.status) ? 'rejected' : 'sent';
          return response;
        },
      });
      let text: string | undefined;
      try {
        text = await completion({ system: homeSystemPrompt, user: prompt }, signal);
      } catch {
        // Token, catalogue, abort or transport failure: `dispatch` already says whether a request was started.
      }
      const inputTokens = usage.reduce((sum, item) => sum + item.inputTokens, 0);
      const outputTokens = usage.reduce((sum, item) => sum + item.outputTokens, 0);
      return {
        dispatch,
        ...(text === undefined ? {} : { text }),
        ...(usage.length ? {
          usage: {
            inputTokens, outputTokens,
            costDkk: usage.reduce((sum, item) => sum + estimateCost(item.model, item.inputTokens, item.outputTokens, item.cache).estimatedDkk, 0),
          },
        } : {}),
      };
    },
  };
}
