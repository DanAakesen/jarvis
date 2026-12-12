import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { decodeFrame, SCREEN_FRAME_BODY_LIMIT } from '../../vision/screen.js';
import { prepareMeal, resolveNutrients, type MealInput } from '../nutrition/model.js';
import { mealTypes, type EstimateMealPhoto } from '../nutrition/photo-estimate.js';
import { resolveHealthBrowserOwner } from '../owner.js';
import type { NutritionStore } from '../nutrition/store.js';

const operationId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const fields = ['idempotencyKey', 'occurredAt', 'energyKcal', 'proteinGrams', 'name', 'mealType', 'carbsGrams', 'fatGrams',
  'fiberGrams', 'captureMethod', 'confidence'];
const grams = ['proteinGrams', 'carbsGrams', 'fatGrams', 'fiberGrams'] as const;
// Wire capture methods and the stored ones: a confirmed photo estimate is stored as a photo meal with estimated confidence.
const storedCapture = { manual: 'text', photo_estimate: 'photo' } as const;
const confidences = ['accurate', 'approximate', 'estimate'] as const;
const ESTIMATE_TIMEOUT_MS = 45_000;

type MealBody = Partial<Record<typeof fields[number], unknown>>;

async function ownerOnly(request: FastifyRequest, reply: FastifyReply) {
  resolveHealthBrowserOwner(request);
  reply.header('Cache-Control', 'no-store');
  if (Object.keys(request.query as object).length) return reply.code(400).send({ error: 'Invalid meal request' });
}

/** Undefined when the body is not a valid meal; the nutrient checks and Copenhagen date come from prepareMeal. */
function mealFromBody(body: MealBody): MealInput | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key)) ||
      typeof body.idempotencyKey !== 'string' || !operationId.test(body.idempotencyKey) || typeof body.occurredAt !== 'string' ||
      typeof body.energyKcal !== 'number' || !Number.isFinite(body.energyKcal) || body.energyKcal <= 0 ||
      grams.some(key => body[key] !== undefined && typeof body[key] !== 'number')) return undefined;
  const name = body.name === undefined ? undefined : typeof body.name === 'string' ? body.name.trim() : '';
  if (name !== undefined && (!name || Array.from(name).length > 200 || /[\p{Cc}\p{Cf}]/u.test(name))) return undefined;
  if (body.mealType !== undefined && body.mealType !== null && !(mealTypes as readonly unknown[]).includes(body.mealType)) return undefined;
  const capture = body.captureMethod ?? 'manual';
  if (capture !== 'manual' && capture !== 'photo_estimate') return undefined;
  const confidence = body.confidence ?? (capture === 'photo_estimate' ? 'estimate' : 'accurate');
  // A photo estimate stays an estimate after correction; only a manual entry can be exact.
  if (!(confidences as readonly unknown[]).includes(confidence) || capture === 'photo_estimate' && confidence === 'accurate') return undefined;
  const id = 'manual:' + body.idempotencyKey.toLowerCase();
  const supplied = {
    energyKcal: body.energyKcal,
    ...(body.proteinGrams === undefined ? {} : { proteinGrams: body.proteinGrams as number }),
    ...(body.carbsGrams === undefined ? {} : { carbohydratesGrams: body.carbsGrams as number }),
    ...(body.fatGrams === undefined ? {} : { fatGrams: body.fatGrams as number }),
    ...(body.fiberGrams === undefined ? {} : { fiberGrams: body.fiberGrams as number }),
  };
  // Owner-confirmed estimates keep estimate provenance; exact entries keep user-exact provenance, as before.
  const resolved = confidence === 'accurate' ? resolveNutrients(supplied, null)
    : resolveNutrients({}, { proteinGrams: null, carbohydratesGrams: null, fatGrams: null, fiberGrams: null, ...supplied });
  return prepareMeal({ id, idempotencyKey: id, mealName: name ?? (body.proteinGrams === undefined ? 'Manual kcal' : 'Manual meal'),
    mealType: (body.mealType ?? null) as string | null, captureMethod: storedCapture[capture], components: [], occurredAt: body.occurredAt,
    confidence: confidence as MealInput['confidence'], provenance: resolved.provenance, ...resolved.values }, new Date().toISOString());
}

export function manualMealRoutes(access: (request: FastifyRequest) => Pick<NutritionStore, 'log'>, estimate?: EstimateMealPhoto): FastifyPluginAsync {
  return async app => {
    app.post<{ Body: MealBody }>('/health/meals', { bodyLimit: 4_096, onRequest: ownerOnly }, async (request, reply) => {
      let meal: MealInput | undefined;
      try {
        meal = mealFromBody(request.body);
      } catch (error) {
        if (error instanceof TypeError) return reply.code(400).send({ error: 'Invalid meal time or nutrient quantity' });
        throw error;
      }
      if (!meal) return reply.code(400).send({ error: 'Invalid meal request' });
      try {
        // This request is the owner's confirmation: an estimate is accepted by saving it.
        await access(request).log(meal, { intent: 'log-intake', explicit: true, proposalRequired: false,
          estimateAccepted: meal.confidence !== 'accurate' }, AbortSignal.timeout(30_000));
      } catch (error) {
        if (error instanceof ToolRefusal) return reply.code(409).send({ error: 'Meal submission conflicts with the saved entry' });
        if (error instanceof ToolFailure) return reply.code(503).send({ error: 'Meal save could not be confirmed' });
        throw error;
      }
      return { idempotencyKey: request.body.idempotencyKey, name: meal.mealName, mealType: meal.mealType,
        energyKcal: meal.energyKcal, proteinGrams: meal.proteinGrams, carbsGrams: meal.carbohydratesGrams, fatGrams: meal.fatGrams,
        fiberGrams: meal.fiberGrams, captureMethod: request.body.captureMethod ?? 'manual', confidence: meal.confidence,
        mealDate: meal.mealDate };
    });

    if (!estimate) return;
    // One estimate at a time: a stuck or repeating client cannot stack paid model calls.
    let running = false;
    app.post<{ Body: { image?: unknown } }>('/health/meals/estimate', { bodyLimit: SCREEN_FRAME_BODY_LIMIT, onRequest: ownerOnly },
      async (request, reply) => {
        const body: unknown = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'image')) {
          return reply.code(400).send({ error: 'Invalid meal estimate request' });
        }
        let image: Buffer;
        try {
          image = decodeFrame((body as { image?: unknown }).image);
        } catch {
          return reply.code(400).send({ error: 'A JPEG of at most 1,000,000 bytes is required' });
        } finally {
          (body as { image?: unknown }).image = undefined;
        }
        if (running) {
          image.fill(0);
          return reply.code(429).send({ error: 'A meal estimate is already running', code: 'estimate_in_progress' });
        }
        running = true;
        const controller = new AbortController();
        const abort = () => { if (!reply.raw.writableEnded) controller.abort(); };
        reply.raw.once('close', abort);
        try {
          const result = await estimate(image, AbortSignal.any([controller.signal, AbortSignal.timeout(ESTIMATE_TIMEOUT_MS)]));
          // Outcome, model and token counts only: never the image, the model's text or the estimated values.
          request.log.info({ outcome: result.estimate ? 'estimated' : 'could_not_estimate', model: result.model,
            inputTokens: result.inputTokens, outputTokens: result.outputTokens }, 'health.meal_estimate');
          return result.estimate ? { status: 'estimated', estimate: result.estimate } : { status: 'could_not_estimate' };
        } catch {
          request.log.warn({ outcome: 'unavailable' }, 'health.meal_estimate');
          return reply.code(503).send({ error: 'Meal estimate is unavailable' });
        } finally {
          running = false;
          image.fill(0);
          reply.raw.removeListener('close', abort);
        }
      });
  };
}
