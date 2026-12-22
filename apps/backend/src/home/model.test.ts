import { expect, it, vi } from 'vitest';
import { fallbackModelCatalogue, routineModel } from '../core/model-catalog.js';
import { createFoundryHomeModel } from './model.js';
import { homeLimits, homeSystemPrompt } from './generation.js';
import { homeBriefingInstructionLimit } from './instructions.js';

const catalogue = fallbackModelCatalogue();
const signal = new AbortController().signal;
const usageBody = (content = '{"items":[]}') => ({
  usage: { prompt_tokens: 900, completion_tokens: 40 },
  choices: [{ finish_reason: 'stop', message: { content } }],
});

function build(overrides: { fetcher?: typeof fetch; getToken?: () => Promise<string>; empty?: boolean } = {}) {
  const read = vi.fn(async () => overrides.empty ? { ...catalogue, deployments: [] } : catalogue);
  const fetcher = vi.fn(overrides.fetcher ?? (async () => Response.json(usageBody())));
  const recordUsage = vi.fn(async () => undefined);
  const model = createFoundryHomeModel({
    catalogue: { read }, configuredModel: routineModel, endpoint: new URL('https://foundry.invalid/models/chat/completions'),
    scope: 'fixture-scope', getToken: overrides.getToken ?? (async () => 'fixture-token'), recordUsage,
    fetcher: fetcher as unknown as typeof fetch,
  });
  return { model, read, fetcher, recordUsage };
}

async function quoted(f: ReturnType<typeof build>, prompt = '{"candidates":[]}') {
  const quote = await f.model.quote(prompt, signal);
  if (typeof quote === 'string') throw new Error(`no quote: ${quote}`);
  return quote;
}

it('prices the encoded request in bytes and refuses one over the bound, whatever the script', async () => {
  const f = build();
  const ascii = await quoted(f, 'e'.repeat(5000));
  const wide = await quoted(f, 'é'.repeat(5000));
  const huge = await quoted(f, 'x'.repeat(homeLimits.promptBytes - 2));
  expect(wide.worstCaseDkk).toBeGreaterThan(ascii.worstCaseDkk);
  expect(huge.worstCaseDkk).toBeGreaterThan(wide.worstCaseDkk);
  // One large non-ASCII candidate: few characters, many bytes.
  expect(await f.model.quote('漢'.repeat(homeLimits.requestBytes / 3), signal)).toBe('too_large');
  expect(await f.model.quote('x'.repeat(homeLimits.requestBytes), signal)).toBe('too_large');
  expect(await build({ empty: true }).model.quote('x', signal)).toBe('unavailable');
});

it('reports that nothing was sent when the token, the signal or the quote stops it before the request', async () => {
  const tokenFails = build({ getToken: async () => { throw new Error('identity down'); } });
  expect(await tokenFails.model.complete('p', await quoted(tokenFails, 'p'), signal)).toEqual({ dispatch: 'none' });
  expect(tokenFails.fetcher).not.toHaveBeenCalled();

  const badToken = build({ getToken: async () => 'two\nlines' });
  expect(await badToken.model.complete('p', await quoted(badToken, 'p'), signal)).toEqual({ dispatch: 'none' });
  expect(badToken.fetcher).not.toHaveBeenCalled();

  const aborted = build();
  const controller = new AbortController();
  controller.abort();
  expect(await aborted.model.complete('p', await quoted(aborted, 'p'), controller.signal)).toEqual({ dispatch: 'none' });
  expect(aborted.fetcher).not.toHaveBeenCalled();

  const mismatch = build();
  const quote = await quoted(mismatch, 'p');
  expect(await mismatch.model.complete('another prompt', quote, signal)).toEqual({ dispatch: 'none' });
  expect(await mismatch.model.complete('p', { worstCaseDkk: 0.01 }, signal)).toEqual({ dispatch: 'none' });
  expect(mismatch.fetcher).not.toHaveBeenCalled();
});

it('marks a request as possibly sent once the transport is entered, and keeps usage it observed', async () => {
  const dropped = build({ fetcher: async () => { throw new Error('connection reset'); } });
  expect(await dropped.model.complete('p', await quoted(dropped, 'p'), signal)).toEqual({ dispatch: 'unknown' });

  const refused = build({ fetcher: async () => new Response('{}', { status: 429 }) });
  expect(await refused.model.complete('p', await quoted(refused, 'p'), signal)).toEqual({ dispatch: 'rejected' });

  const garbled = build({ fetcher: async () => new Response('not-json', { status: 200 }) });
  expect(await garbled.model.complete('p', await quoted(garbled, 'p'), signal)).toEqual({ dispatch: 'sent' });

  const ok = build();
  const result = await ok.model.complete('p', await quoted(ok, 'p'), signal);
  expect(result).toMatchObject({ dispatch: 'sent', text: '{"items":[]}', usage: { inputTokens: 900, outputTokens: 40 } });
  expect(result.usage!.costDkk).toBeGreaterThan(0);
  expect(ok.recordUsage).toHaveBeenCalledTimes(1);

  // Usage was recorded and then the answer was unusable: the observed usage is still reported.
  const cut = build({ fetcher: async () => Response.json({ ...usageBody('{}'), choices: [{ finish_reason: 'length', message: { content: '{}' } }] }) });
  expect(await cut.model.complete('p', await quoted(cut, 'p'), signal)).toMatchObject({ dispatch: 'sent', usage: { inputTokens: 900 } });
});

it('treats an outright 401, 403 or 429 as unbilled, and any other failed response as possibly billed', async () => {
  for (const status of [401, 403, 429]) {
    const f = build({ fetcher: async () => new Response('{}', { status }) });
    expect(await f.model.complete('p', await quoted(f, 'p'), signal)).toEqual({ dispatch: 'rejected' });
  }
  for (const status of [400, 408, 500, 502, 503, 504]) {
    const f = build({ fetcher: async () => new Response('{}', { status }) });
    expect(await f.model.complete('p', await quoted(f, 'p'), signal)).toEqual({ dispatch: 'sent' });
  }
  // A timeout or abort while waiting for the response is unknown, not rejected.
  const timedOut = build({ fetcher: async () => { throw new DOMException('timed out', 'TimeoutError'); } });
  expect(await timedOut.model.complete('p', await quoted(timedOut, 'p'), signal)).toEqual({ dispatch: 'unknown' });
});

it('sends the quoted model and output limit even if the catalogue changes afterwards', async () => {
  const f = build();
  const quote = await quoted(f, 'p');
  f.read.mockResolvedValue({ ...catalogue, deployments: [] });
  await f.model.complete('p', quote, signal);
  expect(f.read).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String((f.fetcher.mock.calls[0] as unknown as [unknown, RequestInit])[1].body)) as Record<string, unknown>;
  expect(body.model).toBe(routineModel);
  expect(body.max_completion_tokens).toBe(homeLimits.outputTokens);
});

it('sends the fixed rules as the system message and the saved instruction in the user message, priced from the same request', async () => {
  const f = build();
  const user = JSON.stringify({ now: '2026-07-14T05:30:00Z', instruction: 'Greet me. 漢字', prior: [], summary: '', candidates: [] });
  const quote = await quoted(f, user);
  await f.model.complete(user, quote, signal);
  const body = JSON.parse(String((f.fetcher.mock.calls[0] as unknown as [unknown, RequestInit])[1].body)) as { messages: { role: string; content: string }[] };
  expect(body.messages).toEqual([{ role: 'system', content: homeSystemPrompt }, { role: 'user', content: user }]);
  expect(homeSystemPrompt).not.toMatch(/Do not ask questions|Do not address anyone/);
  expect(JSON.parse(body.messages[1]!.content).instruction).toBe('Greet me. 漢字');
  // The longest allowed instruction in the widest script still fits one request.
  const widest = JSON.stringify({ instruction: '漢'.repeat(homeBriefingInstructionLimit) });
  expect(await f.model.quote(widest, signal)).not.toBe('too_large');
});

it('lets a catalogue failure surface before anything is reserved', async () => {
  const f = build();
  f.read.mockRejectedValue(new Error('catalogue down'));
  await expect(f.model.quote('p', signal)).rejects.toThrow('catalogue down');
});
