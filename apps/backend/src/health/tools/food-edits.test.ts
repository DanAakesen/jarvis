import type { FastifyRequest } from 'fastify';
import { expect, it, vi } from 'vitest';
import { shortenToolDescription } from '../../pi/tool-search.js';
import { FakeNutrition } from '../../pi/conformance/groups/health-nutrition.testkit.js';
import type { HealthData } from '../query.js';
import { healthFoodReviewTool } from './food-review.js';
import { healthSourceTools } from './source-tools.js';

it.each(['chat', 'voice'])('finds, edits and removes the intended logged meal in %s, including retries', async channel => {
  const owner = '11111111-1111-4111-8111-111111111111';
  const date = '2026-11-29';
  const now = () => Date.parse('2026-12-01T10:27:00Z');
  const changes = { publish: vi.fn() };
  const nutrition = new FakeNutrition({ owner } as never, changes as never, () => new Date(now()).toISOString());
  for (const [type, time] of [['lunch', '12:00'], ['dinner', '18:00']]) {
    nutrition.seedMeal({ key: 'test:' + type, name: 'Burger', type, occurredAt: date + 'T' + time + ':00Z',
      energyKcal: 850, proteinGrams: 45, components: [{ description: 'Ingredient details '.repeat(250) }] });
  }
  const historyTool = healthSourceTools({} as HealthData, () => nutrition as never, (() => ({})) as never, now)
    .find(tool => tool.name === 'health_nutrition_history')!;
  const review = healthFoodReviewTool(() => nutrition, now);
  expect(shortenToolDescription(review.description)).toContain('edit and delete logged meals');
  const runRequested = vi.fn(async (_kind, _summary, run) => run());
  function turn(id: string, text: string) {
    const source = { id, role: 'dan', sessionId: '4', text, at: new Date(now() - 15 * 60_000) };
    return {
      headers: { 'x-jarvis-message-id': id }, agentPrincipal: { kind: 'jarvis-agent' },
      server: { ownerObjectId: owner, ownerInteractions: { runRequested }, conversationStore: {
        getHistory: async () => ({ messages: [source] }), getSession: async () => ({ id: '4', channel, endedAt: null }),
        getDanMessagesAfter: async () => [],
      } },
    } as unknown as FastifyRequest;
  }
  const signal = new AbortController().signal;
  const edit = turn('72', 'The burger at lunch on Sunday was 710 kcal, can you fix that?');
  const { meals } = await historyTool.execute({ operation: 'get_nutrition_history', startDate: date, endDate: date }, edit, signal) as {
    meals: { meal_type: string; idempotency_key: string; revision: string }[];
  };
  expect(meals).toHaveLength(2);
  const lunch = meals.find(meal => meal.meal_type === 'lunch')!;
  const correction = { change: { operation: 'correct', idempotencyKey: lunch.idempotency_key,
    expectedRevision: lunch.revision, changes: { energyKcal: 710 } } };
  const corrected = await review.execute(correction, edit, signal);
  expect(corrected).toMatchObject({ status: 'committed', record: { meal_type: 'lunch', energy_kcal: 710, protein_grams: 45, revision: '2' } });
  expect(await review.execute(correction, edit, signal)).toEqual(corrected);

  const remove = turn('73', 'Actually take that lunch burger out of my log.');
  const deletion = { operation: 'delete', idempotencyKey: lunch.idempotency_key, expectedRevision: '2' };
  await expect(review.execute({ change: { ...deletion, expectedRevision: lunch.revision } }, remove, signal)).rejects.toThrow('changed');
  expect(await review.execute({ change: deletion }, remove, signal)).toMatchObject({ status: 'committed', record: { revision: '3' } });
  expect(await review.execute({ change: deletion }, remove, signal)).toMatchObject({ status: 'already-deleted' });
  expect(await nutrition.intake('test:dinner', signal)).toMatchObject({ deleted_at: null, energy_kcal: 850, revision: '1' });
  expect(changes.publish).toHaveBeenCalledTimes(2);
  expect(runRequested.mock.calls.map(([kind]) => kind)).toEqual(['other', 'delete']);
});
