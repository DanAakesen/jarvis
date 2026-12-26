import { expect, vi } from 'vitest';
import { createFoundryJsonCompletion, type FoundryJsonCompletionFailureReason } from '../core/approval-interpreter-foundry.js';
import { routineModel } from '../core/model-catalog.js';
import { ownerResponseSchema, readOwnerResponse, type OwnerAction, type OwnerResponse } from './owner-plan.js';

export const step = (kind: OwnerAction['kind'], target: string, source = target, count = 1, occurrence = 1): OwnerAction =>
  ({ kind, target, source, occurrence, count, whenVisible: null, proposedShortcut: null });
export const requested = (actions: OwnerAction[], excluded: string[] = []): OwnerResponse => ({
  mode: actions.length ? 'actions' : 'none', actions, excluded: excluded.map(source => ({ source, occurrence: 1 })),
});

// Offline only. Keep the answer independent of both the submitted request and the controls on screen.
export function offlineOwner(answer: unknown, finish = 'stop') {
  const bodies: unknown[] = [];
  const rawReply = typeof answer === 'string' ? answer : JSON.stringify(answer);
  let failure: FoundryJsonCompletionFailureReason | null = null;
  const completion = createFoundryJsonCompletion({
    endpoint: new URL('https://owner.invalid'), scope: 'test',
    getToken: async () => 'test', responseSchema: ownerResponseSchema,
    selectModel: async () => ({ model: routineModel, reasoningEffort: 'none', maxCompletionTokens: 3072 }),
    maxContentBytes: 16 * 1024, recordUsage: async () => {},
    onFailure: event => { failure = event.reason; },
    fetcher: async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [{ finish_reason: finish, message: { content: rawReply } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      });
    },
  });
  const complete = async (user: string, signal: AbortSignal) => {
    failure = null;
    const content = await completion({ system: 'Classify the requested intent.', user }, signal);
    return { content, failure, rawReply };
  };
  const readOwner = vi.fn(async (user: string, signal: AbortSignal) =>
    readOwnerResponse(user, (await complete(user, signal)).content));
  const check = (user: string) => {
    expect(bodies).toEqual([{
      model: routineModel, reasoning_effort: 'none', max_completion_tokens: 3072,
      response_format: { type: 'json_schema', json_schema: { ...ownerResponseSchema, strict: true } },
      messages: [{ role: 'system', content: 'Classify the requested intent.' }, { role: 'user', content: user }],
    }]);
  };
  return { readOwner, complete, check };
}
