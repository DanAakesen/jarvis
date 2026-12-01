import { inlineJsonValueSchema } from '../nutrition/inline-schema.js';
import { nutritionSummary } from '../nutrition/review.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { ConversationAttachmentReference, ConversationMessage } from '../../core/conversation-store.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from '../../core/tool-registry.js';
import { describesEstimate, exactLabelIntent, favoriteIntent, mealOccurrence, requestedFood } from '../nutrition/intent.js';
import { canonicalJson, prepareMeal, resolveNutrients, type FoodDefinition, type MealInput } from '../nutrition/model.js';
import type { NutritionStore } from '../nutrition/store.js';
import { resolveHealthOwner } from '../owner.js';
import { favoriteFingerprint, projectNutritionRecord } from '../records.js';
import { activeHealthSession, currentHealthMessage } from './context.js';
import { readOwnerMessageById } from '../../core/owner-message.js';
export function activeFoodSession(request: FastifyRequest, source: ConversationMessage, signal: AbortSignal, clock: number) {
  return activeHealthSession(request, source, signal, clock, true);
}

type DirectNutrition = (request: FastifyRequest) => Pick<NutritionStore, 'intake' | 'lookupSaved' | 'log' | 'stageEstimate'>;
export type InternalNutrition = (request: FastifyRequest) => Pick<NutritionStore, 'intake' | 'lookupSaved' | 'log' | 'correct' | 'remove' | 'stageEstimate' | 'pendingEstimate'>;
type FoodSourceMessage = ConversationMessage & { readonly attachments?: readonly ConversationAttachmentReference[] };

export async function foodSourceMessage(request: FastifyRequest, signal: AbortSignal): Promise<FoodSourceMessage> {
  const source = await currentHealthMessage(request, signal) as FoodSourceMessage;
  if (request.agentPrincipal && !request.jarvisConversationMessage) return source;
  const store = request.server.conversationStore;
  const persisted = store ? await readOwnerMessageById(store, source.id, signal) : undefined;
  if (persisted && persisted.id === source.id && persisted.sessionId === source.sessionId &&
      persisted.role === 'dan' && persisted.text === source.text && persisted.at instanceof Date &&
      persisted.at.getTime() === source.at.getTime()) return persisted;
  if (!Object.hasOwn(source, 'attachments')) return source;
  return { id: source.id, sessionId: source.sessionId, role: source.role, text: source.text, model: source.model,
    at: source.at, ...(source.metadata ? { metadata: source.metadata } : {}) };
}

function validSourceAttachment(attachment: ConversationAttachmentReference): boolean {
  if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(attachment.id) ||
      typeof attachment.name !== 'string' || !attachment.name.length || attachment.name.length > 255 ||
      typeof attachment.contentType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/u.test(attachment.contentType) ||
      !Number.isSafeInteger(attachment.size) || attachment.size < 1 ||
      attachment.size > (attachment.contentType.startsWith('image/') ? 10 : 20) * 1024 * 1024 ||
      attachment.contentType.startsWith('image/') && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(attachment.contentType)) return false;
  for (const character of attachment.name) {
    if (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) return false;
  }
  return true;
}

function sourceAttachments(source: FoodSourceMessage): { fingerprint: { id: string; contentType: string; size: number }[]; hasPhoto: boolean } {
  const attachments = source.attachments;
  if (attachments === undefined) return { fingerprint: [], hasPhoto: false };
  if (!Array.isArray(attachments) || attachments.length > 5) throw new ToolRefusal('The persisted food-photo source is invalid.');
  const ids = new Set<string>();
  const images = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const fingerprint = attachments.map((attachment) => {
    if (!validSourceAttachment(attachment) || ids.has(attachment.id)) {
      throw new ToolRefusal('The persisted food-photo source is invalid.');
    }
    ids.add(attachment.id);
    return { id: attachment.id, contentType: attachment.contentType, size: attachment.size };
  });
  return { fingerprint, hasPhoto: fingerprint.some(attachment => images.has(attachment.contentType)) };
}

export function foodMessageIdentity(owner: string, source: ConversationMessage) {
  if (!/^[1-9]\d{0,18}$/u.test(source.id) || BigInt(source.id) > 9223372036854775807n ||
      !source.sessionId || !(source.at instanceof Date) || !Number.isFinite(source.at.getTime())) {
    throw new ToolRefusal('The persisted food-log source is invalid.');
  }
  const { fingerprint, hasPhoto } = sourceAttachments(source as FoodSourceMessage);
  const id = createHash('sha256').update(`${owner.toLowerCase()}:${source.sessionId}:${source.id}:health-intake`).digest('hex');
  return { id, key: `jarvis-message:${id}`,
    sourceFingerprint: createHash('sha256').update(canonicalJson({ text: source.text, at: source.at.toISOString(),
      ...(fingerprint.length ? { attachments: fingerprint } : {}) })).digest('hex'), hasPhoto };
}

export function foodReceipt(row: Record<string, unknown>, key: string, sourceFingerprint: string, operation: string, proposalFingerprint?: string) {
  if (!row || typeof row.id !== 'string' || row.idempotency_key !== key || !/^[1-9]\d*$/u.test(String(row.revision ?? ''))) {
    throw new ToolFailure('The intake may have committed, but its receipt is unavailable. Retry this same message; do not create a new intake.', { outcomeUnknown: true });
  }
  if (row.deleted_at !== null) throw new ToolRefusal('This message previously logged an intake that was deleted. It was not recreated.');
  const provenance: unknown = typeof row.nutrient_provenance_json === 'string' ? JSON.parse(row.nutrient_provenance_json) : null;
  const origin: unknown = provenance && typeof provenance === 'object' && !Array.isArray(provenance)
    ? (provenance as Record<string, unknown>).jarvisIntake : null;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin) ||
      (origin as Record<string, unknown>).sourceFingerprint !== sourceFingerprint ||
      (origin as Record<string, unknown>).operation !== operation ||
      proposalFingerprint !== undefined && (origin as Record<string, unknown>).proposalFingerprint !== proposalFingerprint) throw new ToolRefusal('This message already logged a different intake, and one message logs one intake, so nothing new was logged. To change that intake, read it and correct it with health_food_review. A different meal needs a new message from Dan.');
  const quantity = (key: string): number | null => typeof row[key] === 'number' && Number.isFinite(row[key]) ? row[key] : null;
  const record = projectNutritionRecord(row, 'history');
  return { status: 'committed', record,
    presentation: `Logged nutrition (${record.meal_date}):\n${nutritionSummary({ energyKcal: quantity('energy_kcal'),
      proteinGrams: quantity('protein_grams'), fatGrams: quantity('fat_grams'),
      carbohydratesGrams: quantity('carbohydrates_grams'), fiberGrams: quantity('fiber_grams') })}` };
}

export async function proposeFoodEstimate(store: Pick<NutritionStore, 'stageEstimate'>, source: ConversationMessage, meal: MealInput, signal: AbortSignal) {
  const draft = await store.stageEstimate(source.sessionId, source.id, meal, signal);
  return { status: 'awaiting_confirmation', intakeLogged: false, mealName: draft.mealName, components: draft.components,
    presentation: `Estimated ${draft.mealName} · ${draft.mealDate}\n${nutritionSummary(draft)}\nSave this estimate?` };
}

const grams = z.number().min(0).max(1000).nullable().optional();
const labelSchema = z.object({
  mealName: z.string().trim().min(1).max(2000), energyKcal: z.number().min(0).max(10000),
  proteinGrams: grams, carbohydratesGrams: grams, fatGrams: grams, fiberGrams: grams,
}).strict();
const directFood = z.object({
  operation: z.enum(['log_exact', 'log_favorite']), label: labelSchema.optional(),
  mealDate: z.iso.date().optional(), occurredAt: z.iso.datetime({ offset: true }).optional(),
  favoriteName: z.string().trim().min(1).max(256).optional(),
}).strict();

export function healthFoodTool(nutrition: DirectNutrition, now: () => number = Date.now): JarvisTool {
  return {
    name: 'health_food',
    description: 'When Dan asks to log food and the nutrition and consumed portion are clear, save immediately. For any requested calendar day pass mealDate (YYYY-MM-DD, Europe/Copenhagen), and occurredAt with offset for a stated time. Resolve dates relative to the owner message. For a saved favourite pass favoriteName without date words. For a photographed package, read all photos together and pass log_exact with label containing the product name and totals for the portion eaten. Omit unlisted nutrients. Do not ask Dan to retype numbers or confirm a clear label. A photo of the front and back is one product. For clearly stated text or voice quantities you can also pass label, or use log_exact alone for a simple list. Use log_favorite for a saved favourite. If a number or serving must be guessed, use health_food_review log_estimate and ask Dan to OK that estimate. A nutrition question alone does not request logging.',
    inputSchema: inlineJsonValueSchema(z.toJSONSchema(directFood, { target: 'draft-7', io: 'input', override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema !== grams.unwrap()) return;
      delete jsonSchema.anyOf;
      Object.assign(jsonSchema, { type: ['number', 'null'], minimum: 0, maximum: 1000 });
    } })),
    sensitive: true,
    denyOnPhone: true,
    execute: async (raw, request, signal) => {
      const owner = resolveHealthOwner(request);
      if (request.healthConnectorPrincipal) throw new ToolRefusal('Use the separate nutrition connector boundary for external clients.');
      signal.throwIfAborted();
      const parsed = directFood.safeParse(raw);
      if (!parsed.success) throw new ToolRefusal('Use log_exact with a product label or log_favorite with the saved name in the request.');
      const input = parsed.data;
      const source = await foodSourceMessage(request, signal);
      const { id: digest, key, sourceFingerprint, hasPhoto } = foodMessageIdentity(owner, source);
      const name = input.operation === 'log_favorite' ? input.favoriteName ?? favoriteIntent(source.text) : null;
      if (input.favoriteName) requestedFood(source.text);
      let exact: FoodDefinition | undefined;
      let photoSource = hasPhoto ? source : undefined;
      if (input.label) {
        if (input.operation !== 'log_exact') throw new ToolRefusal('Use log_exact for a product label.');
        const food = requestedFood(source.text);
        if (!photoSource && /\b(?:this|that|it|photo|picture|den|det|billedet)\b/iu.test(food)) {
          const history = await request.server.conversationStore?.getHistory({ sessionId: source.sessionId, before: source.id, limit: 20 });
          const previous = history?.messages.filter(m => m.role === 'dan' && m.sessionId === source.sessionId && BigInt(m.id) < BigInt(source.id))
            .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1)[0];
          if (previous && sourceAttachments(previous).hasPhoto) photoSource = previous;
        }
        const { mealName, ...nutrients } = input.label;
        if (describesEstimate(food)) return { status: 'needs_estimate', intakeLogged: false,
          next: 'Estimate the requested portion with health_food_review log_estimate for the requested meal date, then ask Dan to confirm.' };
        if (!photoSource) {
          const numbers = new Set((food.match(/\d+(?:[.,]\d+)?/gu) ?? []).map(n => Number(n.replace(',', '.'))));
          if (Object.values(nutrients).some(value => value != null && !numbers.has(value))) {
            return { status: 'needs_estimate', intakeLogged: false, next: 'Propose these quantities with health_food_review log_estimate and ask Dan to confirm.' };
          }
        }
        const { values, confidence, provenance } = resolveNutrients(nutrients, null, photoSource ? 'photo-label' : 'user-exact');
        exact = { mealName, mealType: null, components: [], ...values, confidence, provenance };
      } else if (input.operation === 'log_exact') {
        requestedFood(source.text);
        try { exact = exactLabelIntent(source.text); }
        catch (error) {
          if (!(error instanceof ToolRefusal)) throw error;
          return { status: 'needs_label_or_estimate', intakeLogged: false,
            next: 'Use log_exact with the clear supplied label values, or propose the portion and nutrients with health_food_review log_estimate.' };
        }
      }
      const store = nutrition(request);
      const existing = await store.intake(key, signal);
      if (existing) return foodReceipt(existing, key, sourceFingerprint, input.operation);
      const session = await activeFoodSession(request, source, signal, now());
      let definition: FoodDefinition;
      let favorite: { id: string; fingerprint: string } | undefined;
      if (exact) definition = exact;
      else {
        const match = await store.lookupSaved(name!, signal);
        if (!match || match.source !== 'favorite') return { status: 'needs_label_or_estimate', intakeLogged: false,
          next: 'No matching favourite. Use the supplied product label or propose your best estimate with health_food_review log_estimate.' };
        const row = match.row;
        definition = {
          mealName: row.meal_name as string, mealType: row.meal_type as string | null,
          components: JSON.parse(row.components_json as string), provenance: JSON.parse(row.nutrient_provenance_json as string),
          confidence: row.confidence as FoodDefinition['confidence'], energyKcal: row.energy_kcal as number,
          proteinGrams: row.protein_grams as number | null, carbohydratesGrams: row.carbohydrates_grams as number | null,
          fatGrams: row.fat_grams as number | null, fiberGrams: row.fiber_grams as number | null,
        };
        if (typeof row.id !== 'string') throw new ToolFailure('The saved favourite could not be represented safely.');
        favorite = { id: row.id, fingerprint: favoriteFingerprint(row) };
      }
      const intake = prepareMeal({
        ...definition, id: digest, idempotencyKey: key,
        occurredAt: mealOccurrence(source.text, source.at, input.mealDate, input.occurredAt),
        captureMethod: photoSource ? session.channel === 'voice' ? 'mixed' : 'photo' : session.channel === 'voice' ? 'voice' : 'text',
        provenance: { ...definition.provenance, jarvisIntake: { sourceMessageId: source.id, sourceFingerprint, operation: input.operation, ...(photoSource ? { labelSourceMessageId: photoSource.id } : {}), ...(favorite ? { favoriteId: favorite.id } : {}) } },
      }, source.at.toISOString());
      if (intake.confidence !== 'accurate') return proposeFoodEstimate(store, source, intake, signal);
      let committed: Record<string, unknown>;
      try {
        committed = await store.log(intake, {
          intent: 'log-intake', explicit: true, proposalRequired: false, estimateAccepted: false,
          ...(favorite ? { favorite } : {}),
        }, signal);
      } catch (error) {
        if (signal.aborted || !(error instanceof ToolRefusal || error instanceof ToolFailure)) throw error;
        const recovered = await store.intake(key, signal);
        if (!recovered) throw error;
        committed = recovered;
      }
      return foodReceipt(committed, key, sourceFingerprint, input.operation);
    },
  };
}
