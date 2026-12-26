import { describe, expect, it, vi } from 'vitest';
import { highestFoundryTokenCosts, settlementCeiling } from '../../core/usage-pricing.js';
import { scorerAnswerTokens, scorerWorstCaseDkk } from '../../proactive/events/priority/model-scorer.js';
import type { ScoreInput } from '../../proactive/events/priority/types.js';
import type { PiBrainSelection } from '../gateway.js';
import { createPiPriorityScorer } from './scorer.js';

const project = 'https://fixture.services.ai.azure.com/api/projects/jarvis';
const background: PiBrainSelection = { model: 'pi-background', underlyingModel: 'gpt-6.1-terra', effort: 'low' };
const inputs: ScoreInput[] = [0, 1].map((ref) => ({
  ref, signature: 'mail:message.new', content: 'Invented note', subjectInMinutes: null, ownerDirect: true, importance: null, history: null,
}));
const ranking = JSON.stringify({ scores: inputs.map(({ ref }) => ({ ref, score: 80, reasons: ['policy_match'] })) });
const reply = (text: string, extra: Record<string, unknown> = {}) => Response.json({
  id: 'resp_1', status: 'completed', model: 'gpt-6.1-terra', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 900, output_tokens: 60 }, ...extra,
});

function setup(fetcher: (url: string, init: RequestInit) => Promise<Response>, options: { selection?: PiBrainSelection | undefined } = {}) {
  const selection = 'selection' in options ? options.selection : background;
  const fetch = vi.fn(fetcher);
  const scorer = createPiPriorityScorer({
    projectEndpoint: project, selection: () => selection, getToken: async () => 'token', fetcher: fetch as unknown as typeof globalThis.fetch,
  });
  const score = (signal: AbortSignal = new AbortController().signal) => scorer.score({ context: 'Mail first.', inputs }, signal);
  return { scorer, score, fetch };
}

describe('the background priority call', () => {
  it('pins the deployment, effort and exact serialized request through the reservation', async () => {
    let selection: PiBrainSelection = { model: 'luna', underlyingModel: 'gpt-6-luna', effort: 'low' };
    const fetcher = vi.fn<typeof fetch>(async () => reply(ranking));
    const scorer = createPiPriorityScorer({ projectEndpoint: project, selection: () => selection, getToken: async () => 'token', fetcher });
    const prepared = scorer.prepare!({ context: '字'.repeat(10), inputs });
    selection = { ...background, effort: 'high' };
    const answer = await prepared.score(new AbortController().signal);
    const body = String(fetcher.mock.calls[0]![1]?.body);
    const output = scorerAnswerTokens(2) + 2_048;
    expect(JSON.parse(body)).toMatchObject({ model: 'luna', max_output_tokens: output, reasoning: { effort: 'low' } });
    const fallback = highestFoundryTokenCosts(Buffer.byteLength(body) + 256, output);
    expect(prepared.amount).toBe(settlementCeiling(fallback.inputDkk + fallback.outputDkk));
    expect(answer).toMatchObject({ failure: 'invalid', usage: { pricingUnverified: true } });
  });

  it('ranks on PI\'s own deployment with room for its reasoning, and records usage under the underlying model', async () => {
    const { score, scorer, fetch } = setup(async () => reply(ranking));
    await expect(score()).resolves.toEqual({
      scores: [{ ref: 0, score: 80, reasons: ['policy_match'] }, { ref: 1, score: 80, reasons: ['policy_match'] }],
      usage: { model: 'gpt-6.1-terra', inputTokens: 900, outputTokens: 60 },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`${project}/openai/v1/responses`);
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      model: 'pi-background', reasoning: { effort: 'low' }, text: { format: { type: 'json_object' } }, store: false,
      max_output_tokens: scorerAnswerTokens(2) + 2_048,
    });
    expect(body.input.map((item: { role: string }) => item.role)).toEqual(['system', 'user']);
    expect(scorer.worstCaseDkk(2, 'Mail first.')).toBeGreaterThan(scorerWorstCaseDkk(2, 11, 'gpt-6.1-terra'));
    expect(scorer.consecutiveFailures()).toBe(0);
  });

  it('makes no call without a priced model, never borrowing another one', async () => {
    for (const selection of [undefined, { model: 'custom', effort: 'low' }, { ...background, underlyingModel: 'unpriced-model' }] as const) {
      const { score, scorer, fetch } = setup(async () => reply(ranking), { selection });
      expect(scorer.worstCaseDkk(2, 'context')).toBe(0);
      await expect(score()).resolves.toEqual({ scores: [], failure: 'unavailable', failureDetail: 'unpriced' });
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it('treats an incomplete, refused, unreadable or other-model answer as invalid, records its cost, and counts failures until one is usable', async () => {
    const replies = [
      reply(ranking, { status: 'incomplete' }),
      reply('', { output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] }] }),
      reply('not json'),
      reply(ranking, { model: 'gpt-6.1-sol-2026-06-01' }),
      reply(ranking),
    ];
    const { score, scorer } = setup(async () => replies.shift()!);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(score()).resolves.toMatchObject({ scores: [], failure: 'invalid', usage: { inputTokens: 900, outputTokens: 60 },
        failureDetail: ['incomplete_response', 'refused', 'invalid_scores', 'served_model_mismatch'][attempt - 1] });
      expect(scorer.consecutiveFailures()).toBe(attempt);
    }
    await score();
    expect(scorer.consecutiveFailures()).toBe(0);
  });

  it('records another model\'s answer under its own name, unpriced', async () => {
    await expect(setup(async () => reply(ranking, { model: 'gpt-6-luna' })).score()).resolves.toMatchObject({
      failure: 'invalid', usage: { model: 'gpt-6-luna', pricingUnverified: true, inputTokens: 900, outputTokens: 60 },
    });
  });

  it('charges a request that may have been billed, and not one that never left or was rejected', async () => {
    const unsent = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    await expect(setup(async () => { throw unsent; }).score()).resolves.toEqual({ scores: [], failure: 'unavailable', failureDetail: 'transport' });
    await expect(setup(async () => new Response('', { status: 400 })).score()).resolves.toEqual({ scores: [], failure: 'unavailable', failureDetail: 'http_400' });
    const failed = await setup(async () => new Response('', { status: 500 })).score();
    expect(failed).toMatchObject({ failure: 'unavailable', usage: { model: 'gpt-6.1-terra' } });
    expect(failed.usage!.inputTokens).toBeGreaterThan(0);

    const deadline = new AbortController();
    const hanging = setup(() => { queueMicrotask(() => deadline.abort()); return new Promise<Response>(() => undefined); });
    await expect(hanging.score(deadline.signal)).resolves.toMatchObject({
      failure: 'unavailable', usage: { outputTokens: scorerAnswerTokens(2) },
    });
  });
});
