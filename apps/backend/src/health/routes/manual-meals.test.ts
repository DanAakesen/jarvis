import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import type { MealInput } from '../nutrition/model.js';
import { createMealPhotoEstimator } from '../nutrition/photo-estimate.js';
import type { ImageJsonModel } from '../../vision/foundry-model.js';
import { manualMealRoutes } from './manual-meals.js';

const body = { idempotencyKey: 'de4657e7-bf7e-4bb0-8fbe-4c0c44ac0287', occurredAt: '2025-12-09T23:30:00Z', energyKcal: 275.5 };

describe('direct manual meal', () => {
  const app = Fastify();
  const log = vi.fn(async (meal: MealInput): Promise<Record<string, unknown>> => ({ id: meal.id }));
  const imageJson = vi.fn<ImageJsonModel['imageJson']>(async () => ({ content: null, inputTokens: 900, outputTokens: 120 }));
  const recordUsage = vi.fn(async () => undefined);
  const estimate = createMealPhotoEstimator({ model: { imageJson }, recordUsage,
    selectModel: async () => ({ model: 'gpt-6-luna', reasoningEffort: 'low' }) });
  beforeAll(async () => {
    app.decorate('ownerObjectId', 'owner');
    app.addHook('onRequest', async request => {
      if (request.headers.authorization === 'owner') Object.assign(request, { principal: { objectId: 'owner' } });
    });
    await app.register(manualMealRoutes(() => ({ log }), estimate));
  });
  afterAll(() => app.close());
  const save = (payload: typeof body & Record<string, unknown>, authorization = 'owner') => app.inject({
    method: 'POST', url: '/health/meals', payload, headers: { authorization },
  });

  it('builds the identical meal on retry, using exact kcal, unknown macros and the original Copenhagen date', async () => {
    const first = await save(body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ idempotencyKey: body.idempotencyKey, name: 'Manual kcal', mealType: null, energyKcal: 275.5,
      proteinGrams: null, carbsGrams: null, fatGrams: null, fiberGrams: null, captureMethod: 'manual', confidence: 'accurate', mealDate: '2025-12-10' });
    expect((await save(body)).statusCode).toBe(200);
    const [original, retry] = log.mock.calls.map(([meal]) => meal);
    expect(retry).toEqual(original);
    expect(original).toMatchObject({ idempotencyKey: 'manual:' + body.idempotencyKey, energyKcal: 275.5, proteinGrams: null,
      carbohydratesGrams: null, fatGrams: null, fiberGrams: null, confidence: 'accurate',
      provenance: { energyKcal: { source: 'user-exact' }, proteinGrams: { source: 'unknown' } } });
    await save({ ...body, idempotencyKey: 'cc4bd868-3e88-4395-863e-eea427350ad4' });
    expect(log.mock.lastCall?.[0].idempotencyKey).not.toBe(original?.idempotencyKey);
  });

  it.each([0, 24.5, 1000])('stores %s g as exact protein on the same meal and confirms it', async proteinGrams => {
    const response = await save({ ...body, proteinGrams });
    expect(response.statusCode).toBe(200);
    expect(response.json().proteinGrams).toBe(proteinGrams);
    expect(log.mock.lastCall?.[0]).toMatchObject({ energyKcal: body.energyKcal, proteinGrams,
      carbohydratesGrams: null, provenance: { proteinGrams: { source: 'user-exact', unit: 'g' } } });
  });

  it('rejects non-owner, invalid and extra fields before storage', async () => {
    expect((await save(body, 'anonymous')).statusCode).toBe(403);
    for (const change of [{ energyKcal: 0 }, { energyKcal: 10001 }, { proteinGrams: -1 }, { proteinGrams: 1001 }, { proteinGrams: '25' }, { fatGrams: 1001 }, { mealType: 'brunch' }, { name: ' ' }, { captureMethod: 'photo' },
      { captureMethod: 'photo_estimate', confidence: 'accurate' }, { extra: 1 }, { occurredAt: 'tomorrow' }, { idempotencyKey: 'abc' }]) {
      expect((await save({ ...body, ...change })).statusCode).toBe(400);
    }
    expect(log).not.toHaveBeenCalled();
  });

  it('keeps an uncertain save retryable and reports a conflicting replay', async () => {
    log.mockRejectedValueOnce(new ToolFailure('store unavailable'));
    expect((await save(body)).statusCode).toBe(503);
    log.mockRejectedValueOnce(new ToolRefusal('conflicting intake'));
    expect((await save(body)).statusCode).toBe(409);
  });

  it('saves a confirmed photo estimate with every field, marked estimated, and echoes it', async () => {
    const photo = { ...body, name: 'Pasta with tomato sauce', mealType: 'dinner', energyKcal: 640, proteinGrams: 22,
      carbsGrams: 95, fatGrams: 18, fiberGrams: 7.5, captureMethod: 'photo_estimate' };
    const response = await save(photo);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ idempotencyKey: body.idempotencyKey, name: 'Pasta with tomato sauce', mealType: 'dinner',
      energyKcal: 640, proteinGrams: 22, carbsGrams: 95, fatGrams: 18, fiberGrams: 7.5, captureMethod: 'photo_estimate',
      confidence: 'estimate', mealDate: '2025-12-10' });
    expect(log.mock.lastCall?.[0]).toMatchObject({ mealName: 'Pasta with tomato sauce', mealType: 'dinner', captureMethod: 'photo',
      confidence: 'estimate', carbohydratesGrams: 95, fiberGrams: 7.5, provenance: { energyKcal: { source: 'estimate' } } });
    expect(log.mock.lastCall?.[1]).toMatchObject({ estimateAccepted: true });
  });

  describe('photo estimate', () => {
    const jpeg = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(bytes - 4), Buffer.from([0xff, 0xd9])]).toString('base64');
    const ask = (image: unknown, authorization = 'owner') => app.inject({
      method: 'POST', url: '/health/meals/estimate', payload: { image }, headers: { authorization } });

    it('returns a valid answer as an unsaved estimate and records the spend as vision', async () => {
      imageJson.mockResolvedValueOnce({ inputTokens: 900, outputTokens: 120, content: JSON.stringify({ isMeal: true,
        name: 'Oatmeal with berries', mealType: 'breakfast', energyKcal: 351.4, proteinGrams: 11.24, carbsGrams: 58, fatGrams: 7, fiberGrams: 8 }) });
      const response = await ask(jpeg(64));
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'estimated', estimate: { name: 'Oatmeal with berries', mealType: 'breakfast',
        energyKcal: 351, proteinGrams: 11.2, carbsGrams: 58, fatGrams: 7, fiberGrams: 8, confidence: 'estimate', captureMethod: 'photo_estimate' } });
      expect(recordUsage).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'vision', model: 'gpt-6-luna', inputTokens: 900, outputTokens: 120 }));
      expect(log).not.toHaveBeenCalled();
    });

    it.each([
      ['not JSON', 'about 500 kcal'],
      ['an extra key', JSON.stringify({ isMeal: true, name: 'Soup', mealType: null, energyKcal: 300, proteinGrams: 10, carbsGrams: 30, fatGrams: 10, fiberGrams: 3, note: 'x' })],
      ['an out-of-range value', JSON.stringify({ isMeal: true, name: 'Soup', mealType: null, energyKcal: 90000, proteinGrams: 10, carbsGrams: 30, fatGrams: 10, fiberGrams: 3 })],
      ['macros above the energy', JSON.stringify({ isMeal: true, name: 'Soup', mealType: null, energyKcal: 100, proteinGrams: 100, carbsGrams: 100, fatGrams: 50, fiberGrams: 3 })],
      ['no meal', JSON.stringify({ isMeal: false, name: null, mealType: null, energyKcal: null, proteinGrams: null, carbsGrams: null, fatGrams: null, fiberGrams: null })],
      ['no content', null],
    ])('turns %s into could not estimate, still counting the spend', async (_case, content) => {
      imageJson.mockResolvedValueOnce({ content, inputTokens: 900, outputTokens: 120 });
      recordUsage.mockClear();
      const response = await ask(jpeg(64));
      expect(response.json()).toEqual({ status: 'could_not_estimate' });
      expect(recordUsage).toHaveBeenCalledTimes(1);
    });

    it('refuses a non-owner, a non-JPEG and a JPEG over 1,000,000 bytes before any model call', async () => {
      imageJson.mockClear();
      expect((await ask(jpeg(64), 'anonymous')).statusCode).toBe(403);
      expect((await ask(Buffer.from('not a jpeg').toString('base64'))).statusCode).toBe(400);
      expect((await ask(jpeg(1_000_001))).statusCode).toBe(400);
      expect((await ask('A'.repeat(1_400_000))).statusCode).toBe(413);
      expect(imageJson).not.toHaveBeenCalled();
    });

    it('reports a failed model call as unavailable, not as an estimate', async () => {
      imageJson.mockRejectedValueOnce(new Error('Foundry image model failed'));
      const response = await ask(jpeg(64));
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'Meal estimate is unavailable' });
    });
  });
});
