import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ToolFailure } from '../../core/tool-registry.js';
import { canonicalJson, copenhagenDate, storedMeal, writeMeal, type MealInput } from './model.js';
import { inlineJsonValueSchema } from './inline-schema.js';
import {
  foodLookupComponentSchema, foodLookupComponents, foodLookupGramsSchema, foodLookupPreparationSchema,
} from './lookup-schema.js';

const label = (max = 256) => z.string().min(1).max(max).refine(value =>
  value.trim() === value && Array.from(value).every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
const macro = z.number().finite().min(0).max(1000).nullable();
const fields = {
  mealName: label(2000), mealType: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'other']).nullable(),
  components: z.array(z.json()).max(25), occurredAt: z.iso.datetime({ offset: true }),
  energyKcal: z.number().finite().min(0).max(10000),
  proteinGrams: macro, carbohydratesGrams: macro, fatGrams: macro, fiberGrams: macro,
};
const target = {
  idempotencyKey: label(),
  expectedRevision: z.string().regex(/^[1-9]\d{0,18}$/u).refine(value => BigInt(value) < 9223372036854775807n),
};
const estimateComponents = z.array(foodLookupComponentSchema.extend({
  grams: foodLookupGramsSchema.unwrap(),
})).min(1).max(25);
const food = z.object({
  ...fields, mealDate: z.iso.date().optional(), energyKcal: fields.energyKcal.optional(), mealType: fields.mealType.default(null),
  components: fields.components.default([]), occurredAt: fields.occurredAt.optional(),
  proteinGrams: macro.default(null), carbohydratesGrams: macro.default(null), fatGrams: macro.default(null),
  fiberGrams: macro.default(null), referenceComponents: estimateComponents.optional(),
}).strict();
const changes = z.object(fields).partial().strict().refine(value => Object.keys(value).length > 0);
export const mealDatesSchema = z.array(z.iso.date()).min(1).max(7).refine(dates => new Set(dates).size === dates.length);
export const foodReviewSchema = z.object({ change: z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('log_estimate'), food, mealDates: mealDatesSchema.optional() }).strict(),
  z.object({ operation: z.literal('confirm_estimate'), mealDates: mealDatesSchema.optional() }).strict(),
  z.object({ operation: z.literal('lookup_components'), components: foodLookupComponents }).strict(),
  z.object({ operation: z.literal('correct'), ...target, changes }).strict(),
  z.object({ operation: z.literal('delete'), ...target }).strict(),
]) }).strict();
// Ajv removes valid branch fields with strict anyOf; the tool enforces the union.
export const foodReviewInputSchema = inlineJsonValueSchema(z.toJSONSchema(z.object({
  change: z.object({
    operation: z.enum(['log_estimate', 'confirm_estimate', 'lookup_components', 'correct', 'delete']), food: food.optional(),
    components: foodLookupComponents.optional(), mealDates: mealDatesSchema.optional(),
    idempotencyKey: target.idempotencyKey.optional(), expectedRevision: target.expectedRevision.optional(), changes: changes.optional(),
  }).strict(),
}).strict(), {
  target: 'draft-7', io: 'input',
  override: ({ zodSchema, jsonSchema }) => {
    const nullable = [macro, foodLookupGramsSchema, foodLookupPreparationSchema].find(schema => schema === zodSchema);
    if (!nullable) return;
    // A single nullable type prevents Ajv coercing unknown nulls into zero.
    const numeric = z.toJSONSchema(nullable.unwrap(), { target: 'draft-7', io: 'input' });
    delete numeric.$schema;
    Object.assign(jsonSchema, numeric, { type: nullable === foodLookupPreparationSchema ? ['string', 'null'] : ['number', 'null'] });
    delete jsonSchema.anyOf;
  },
}));
export type FoodReviewChange = z.infer<typeof foodReviewSchema>['change'];
export interface FoodReviewOrigin {
  sourceMessageId: string; sourceFingerprint: string; operation: string; proposalFingerprint: string;
}
export function foodReviewFingerprint(change: FoodReviewChange, sourceFingerprint: string): string {
  return createHash('sha256').update(canonicalJson({ change, sourceFingerprint })).digest('hex');
}
export function reviewedCorrection(row: Record<string, unknown>, changes: Extract<FoodReviewChange, { operation: 'correct' }>['changes'],
  origin: FoodReviewOrigin, requestTime: string): MealInput {
  const saved = storedMeal(row);
  const nutrients = ['energyKcal', 'proteinGrams', 'carbohydratesGrams', 'fatGrams', 'fiberGrams'] as const;
  const estimated = changes.components !== undefined || nutrients.some(key => Object.hasOwn(changes, key));
  const provenance: Record<string, unknown> = { ...saved.provenance, jarvisReview: origin };
  if (estimated) {
    provenance.source = 'jarvis-reviewed-proposal';
    provenance.independentlyVerified = false;
    for (const key of nutrients) {
      if (changes.components !== undefined || Object.hasOwn(changes, key)) {
        const value = Object.hasOwn(changes, key) ? changes[key] : saved[key];
        provenance[key] = { source: value === null ? 'unknown' : 'estimate', unit: key === 'energyKcal' ? 'kcal' : 'g' };
      }
    }
  }
  const result: MealInput = {
    ...saved,
    ...(changes.mealName !== undefined ? { mealName: changes.mealName } : {}),
    ...(changes.mealType !== undefined ? { mealType: changes.mealType } : {}),
    ...(changes.components !== undefined ? { components: changes.components } : {}),
    ...(changes.energyKcal !== undefined ? { energyKcal: changes.energyKcal } : {}),
    ...(changes.proteinGrams !== undefined ? { proteinGrams: changes.proteinGrams } : {}),
    ...(changes.carbohydratesGrams !== undefined ? { carbohydratesGrams: changes.carbohydratesGrams } : {}),
    ...(changes.fatGrams !== undefined ? { fatGrams: changes.fatGrams } : {}),
    ...(changes.fiberGrams !== undefined ? { fiberGrams: changes.fiberGrams } : {}),
    ...(changes.occurredAt !== undefined ? { occurredAt: changes.occurredAt, mealDate: copenhagenDate(changes.occurredAt) } : {}),
    confidence: estimated ? 'estimate' : saved.confidence, provenance,
  };
  writeMeal(result, requestTime);
  return result;
}
export function shownNutrient(value: number | null): string {
  return value === null ? 'unknown (not zero)' : String(Number(value.toFixed(2)));
}
export function nutritionSummary(input: { energyKcal: number | null; proteinGrams: number | null; carbohydratesGrams: number | null; fatGrams: number | null; fiberGrams: number | null }): string {
  return [
    `Protein: ${shownNutrient(input.proteinGrams)} g`,
    `Calories: ${shownNutrient(input.energyKcal)} kcal`,
    `Fat: ${shownNutrient(input.fatGrams)} g`,
    `Carbohydrates: ${shownNutrient(input.carbohydratesGrams)} g`,
    `Fiber: ${shownNutrient(input.fiberGrams)} g`,
  ].map(line => `- ${line}`).join('\n');
}
export function foodRecordRevision(row: Record<string, unknown>): bigint {
  const value = String(row.revision ?? '');
  if (!/^[1-9]\d{0,18}$/u.test(value) || BigInt(value) > 9223372036854775807n) throw new ToolFailure('The stored intake revision is unavailable.');
  return BigInt(value);
}
export function hasFoodReview(row: Record<string, unknown>, origin: FoodReviewOrigin): boolean {
  const saved = storedMeal(row).provenance.jarvisReview;
  return !!saved && typeof saved === 'object' && !Array.isArray(saved) && canonicalJson(saved) === canonicalJson(origin);
}
