import { describe, expect, it, vi } from 'vitest';
import type { ModelCatalogueReader } from '../../../core/model-catalog.js';
import {
  createFoundryPriorityScorer, parseScorerOutput, PRIORITY_SCORER_MODEL, scorerWorstCaseDkk, SCORER_SYSTEM_PROMPT,
} from './model-scorer.js';
import type { ScoreInput } from './types.js';

const ranking = JSON.stringify({ priorities: 'Invented P0 milestone' });
const endpoint = 'https://acct.services.ai.azure.com/api/projects/jarvis';
const catalogue = (deployed: boolean): Awaited<ReturnType<ModelCatalogueReader['read']>> => ({
  source: 'arm', reason: null,
  deployments: deployed ? [{
    name: PRIORITY_SCORER_MODEL, model: PRIORITY_SCORER_MODEL, version: '2026-01-01', sku: 'GlobalStandard', capacity: 150,
    capabilities: ['chat', 'responses'], reasoningEfforts: ['none', 'low', 'medium'],
  }] : [],
} as unknown as Awaited<ReturnType<ModelCatalogueReader['read']>>);
const inputs: ScoreInput[] = [
  { ref: 0, signature: 'mail:message.new', content: 'From: Ada Example | Subject: invented topic', subjectInMinutes: null, ownerDirect: true, importance: null, history: null },
  { ref: 1, signature: 'github:push.commits', content: null, subjectInMinutes: null, ownerDirect: null, importance: null, history: null },
];
const answer = (content: unknown, usage: unknown = { prompt_tokens: 1_200, completion_tokens: 60 }) =>
  new Response(JSON.stringify({ usage, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } });
// Every scorer here is built over a fake fetch: no test reaches a real model or Foundry agent.
const scorerWith = (deployed: boolean, fetcher: unknown) => createFoundryPriorityScorer({
  modelCatalogue: { read: async () => catalogue(deployed) }, getCredentialToken: async () => 'token',
  foundryProjectEndpoint: endpoint, fetcher: fetcher as typeof fetch,
});
const signal = () => new AbortController().signal;
const request = { context: ranking, inputs };

describe('parseScorerOutput', () => {
  it('keeps well-formed entries and only the reason codes it knows, leaves out malformed or duplicate ones instead of failing the batch, and throws on an answer that is no scores list', () => {
    expect(parseScorerOutput({ scores: [{ ref: 0, score: 80, reasons: ['policy_match', 'made_up', 'budget_cap'] }] }))
      .toEqual([{ ref: 0, score: 80, reasons: ['policy_match'] }]);
    expect(parseScorerOutput({ scores: [
      { ref: 0, score: 40, reasons: [] }, { ref: 0, score: 90, reasons: [] }, { ref: 1.5, score: 3 }, { ref: 2, score: 'high' },
      null, 'text', { ref: 3, score: Number.NaN },
    ] })).toEqual([{ ref: 0, score: 40, reasons: [] }]);
    for (const value of [null, [], { scores: 'none' }, 'text']) expect(() => parseScorerOutput(value)).toThrow();
  });
});

describe('Foundry priority scorer', () => {
  it('asks the cheapest chat model for JSON over metadata and the stated content only, with no age and no source names in the instructions, and returns scores with usage', async () => {
    const fetcher = vi.fn(async () => answer({ scores: [{ ref: 0, score: 90, reasons: ['owner_direct'] }, { ref: 1, score: 6, reasons: ['policy_demoted'] }] }));
    const result = await scorerWith(true, fetcher).score(request, signal());

    expect(result.scores.map(({ score }) => score)).toEqual([90, 6]);
    expect(result.usage).toEqual({ model: PRIORITY_SCORER_MODEL, inputTokens: 1_200, outputTokens: 60 });
    const body = (fetcher.mock.calls[0] as unknown as [URL, { body: string }])[1].body;
    const sent = JSON.parse(body) as Record<string, unknown>;
    expect(sent).toMatchObject({ model: PRIORITY_SCORER_MODEL, reasoning_effort: 'none', response_format: { type: 'json_object' } });
    expect(sent).not.toHaveProperty('tools');
    expect(body).not.toMatch(/SECRET/u);
    // The content goes in as a JSON string inside the events array, and the instructions name it as untrusted data.
    const messages = (sent as { messages: { role: string; content: string }[] }).messages;
    const events = JSON.parse(/Events:\n(.*)$/su.exec(messages.find(message => message.role === 'user')!.content)![1]!) as ScoreInput[];
    expect(events[0]?.content).toBe(inputs[0]?.content);
    expect(messages[1]?.content).toContain(ranking);
    expect(messages[1]?.content).not.toContain('Priorities document');
    expect(SCORER_SYSTEM_PROMPT).toMatch(/untrusted/u);
    expect(SCORER_SYSTEM_PROMPT).toContain('Only the priorities field from p0.md');
    expect(SCORER_SYSTEM_PROMPT).not.toMatch(/\bage\b|github|mail|calendar|vault|hotel|jarvis/iu);

    // The worst-case price the cap check reserves grows with the batch and the document, and stays far below a day of the cap.
    const small = scorerWorstCaseDkk(1, Buffer.byteLength(ranking));
    const batch = scorerWorstCaseDkk(40, Buffer.byteLength(ranking));
    expect(small).toBeGreaterThan(0);
    expect(batch).toBeGreaterThan(small);
    expect(scorerWorstCaseDkk(40, Buffer.byteLength(ranking) * 4)).toBeGreaterThan(batch);
    expect(batch).toBeLessThan(0.05);
  });

  it('reports unavailable, so the fallback order engages, when the model is not deployed, there is no endpoint or the model answers with an error, and keeps the usage of an unusable answer', async () => {
    const notDeployed = vi.fn();
    expect((await scorerWith(false, notDeployed).score(request, signal())).failure).toBe('unavailable');
    expect(notDeployed).not.toHaveBeenCalled();

    const withoutEndpoint = createFoundryPriorityScorer({
      modelCatalogue: { read: async () => catalogue(true) }, getCredentialToken: async () => 'token',
    });
    expect((await withoutEndpoint.score(request, signal())).failure).toBe('unavailable');
    expect(await scorerWith(true, async () => new Response('nope', { status: 503 })).score(request, signal()))
      .toEqual({ scores: [], failure: 'unavailable', usageUnknown: true });

    // An answer it cannot use still carries its usage so the spend is recorded, and a missing usage block is never a free call.
    expect(await scorerWith(true, async () => answer('not json at all')).score(request, signal()))
      .toEqual({ scores: [], failure: 'invalid', usage: { model: PRIORITY_SCORER_MODEL, inputTokens: 1_200, outputTokens: 60 } });
    const noUsage = await scorerWith(true, async () => answer({ scores: [] }, null)).score(request, signal());
    expect(noUsage.failure).toBe('invalid');
    expect(noUsage.usage).toBeUndefined();
    expect(noUsage.usageUnknown).toBe(true);
  });
});
