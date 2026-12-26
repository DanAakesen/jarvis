import { servedModelName } from '../../core/usage-pricing.js';
import { FOUNDRY_AGENT_SCOPE } from '../../core/chat-agent.js';
import { readFoundryObject } from '../../core/managed-target-reader.js';
import {
  buildScorerPrompt, parseScorerOutput, SCORER_SYSTEM_PROMPT, scorerAnswerTokens, scorerWorstCaseDkk,
} from '../../proactive/events/priority/model-scorer.js';
import type { PriorityScorer, ScorerAnswer, ScorerUsage } from '../../proactive/events/priority/types.js';
import { cancellable, InvalidModelOutput } from '../../proactive/model.js';
import { normalizeFoundryProjectEndpoint } from '../../voice/realtime-protocol.js';
import type { PiBrainSelection } from '../gateway.js';
import { hasVerifiedPiPricing, piUsageDetails, type PiUsage } from '../pricing.js';
import { finalText, mayHaveBeenSent, refused, responseUsage, servedSelectedModel } from './direct.js';

/**
 * The background route's priority call: direct Responses on PI's own model, so a score that can close or hold an event is
 * PI's judgment. It never borrows the legacy scoring model or Chat's: without PI's priced model it reports unavailable.
 */
export interface PiPriorityScorerOptions {
  readonly projectEndpoint: string;
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  readonly selection: () => PiBrainSelection | undefined;
  readonly fetcher?: typeof fetch;
}

export interface PiPriorityScorer extends PriorityScorer {
  /** Calls without a single usable score since the last one with. In memory: a restart starts at zero. */
  consecutiveFailures(): number;
}

// Reasoning is billed as output and counts against the same limit, so deeper efforts get more room than the answer alone.
const reasoningRoom: Record<string, number> = { none: 0, minimal: 512, low: 2_048, medium: 8_192 };
const outputLimit = (count: number, effort: string) => scorerAnswerTokens(count) + (reasoningRoom[effort] ?? 16_384);

export function createPiPriorityScorer(options: PiPriorityScorerOptions): PiPriorityScorer {
  const url = `${normalizeFoundryProjectEndpoint(options.projectEndpoint).replace(/\/+$/u, '')}/openai/v1/responses`;
  const fetcher = options.fetcher ?? fetch;
  let failures = 0;
  const priced = () => {
    const selection = options.selection();
    const underlying = selection?.underlyingModel;
    return selection && underlying && hasVerifiedPiPricing(underlying) ? { ...selection, underlying } : undefined;
  };
  return {
    consecutiveFailures: () => failures,
    worstCaseDkk(count, context) {
      const chosen = priced();
      return chosen
        ? scorerWorstCaseDkk(count, Buffer.byteLength(context), chosen.underlying, outputLimit(count, chosen.effort))
        : 0;
    },
    async score({ context, inputs }, signal) {
      signal.throwIfAborted();
      const chosen = priced();
      if (!chosen) return { scores: [], failure: 'unavailable' };
      let usage: ScorerUsage | undefined;
      const record = (tokens: PiUsage) => {
        usage = { model: chosen.underlying, ...piUsageDetails(tokens), inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens };
      };
      const work = async (): Promise<ScorerAnswer> => {
        const body = JSON.stringify({
          model: chosen.model,
          input: [
            { role: 'system', content: [{ type: 'input_text', text: SCORER_SYSTEM_PROMPT }] },
            { role: 'user', content: [{ type: 'input_text', text: buildScorerPrompt(context, inputs) }] },
          ],
          text: { format: { type: 'json_object' } },
          reasoning: { effort: chosen.effort },
          max_output_tokens: outputLimit(inputs.length, chosen.effort),
          store: false,
        });
        const token = await options.getToken(FOUNDRY_AGENT_SCOPE, signal);
        signal.throwIfAborted();
        if (typeof token !== 'string' || !token.trim() || /[\r\n]/u.test(token)) throw new Error('Token unavailable');
        // Unknown usage is never zero: from here on the request is charged unless the failure shows it was not billed.
        const estimate = (replyCharacters = 0) => ({
          inputTokens: Math.ceil(Buffer.byteLength(body) / 3), cachedTokens: 0, estimatedInput: true,
          outputTokens: Math.max(scorerAnswerTokens(inputs.length), Math.ceil(replyCharacters / 3)),
        });
        record(estimate());
        let response: Response;
        try {
          response = await fetcher(url, {
            method: 'POST', redirect: 'error', signal, body,
            headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
          });
        } catch (error) {
          if (!mayHaveBeenSent(error)) usage = undefined;
          throw error;
        }
        if (!response.ok || response.redirected) {
          void response.body?.cancel().catch(() => undefined);
          if (response.status !== 408 && response.status < 500) usage = undefined;
          throw new Error('Model unavailable');
        }
        const reply = await readFoundryObject(response, signal).catch(() => { throw new InvalidModelOutput(); });
        const output: readonly unknown[] = Array.isArray(reply.output) ? reply.output : [];
        record(responseUsage(reply.usage) ?? estimate(JSON.stringify(output).length));
        const served = servedSelectedModel(chosen, reply.model);
        if (!served && (typeof reply.model === 'string' || reply.status === 'completed')) {
          usage = { ...usage!, model: servedModelName(reply.model, chosen.model), pricingUnverified: true };
        }
        if (reply.status !== 'completed' || !served || refused(output)) throw new InvalidModelOutput();
        let decoded: unknown;
        try { decoded = JSON.parse(finalText(output)); } catch { throw new InvalidModelOutput(); }
        return { scores: parseScorerOutput(decoded), usage: usage! };
      };
      try {
        const answer = await cancellable(work(), signal);
        failures = answer.scores.length ? 0 : failures + 1;
        return answer;
      } catch (error) {
        // The estimate is installed immediately before fetch. A cancelled token wait
        // cannot reach fetch, even if the token resolves after cancellation.
        failures += 1;
        return {
          scores: [], failure: error instanceof InvalidModelOutput ? 'invalid' : 'unavailable',
          ...(usage ? { usage } : {}),
        };
      }
    },
  };
}
