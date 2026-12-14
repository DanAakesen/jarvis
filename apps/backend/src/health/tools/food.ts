import { inlineJsonValueSchema } from '../nutrition/inline-schema.js';
import { nutritionSummary } from '../nutrition/review.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { ConversationAttachmentReference, ConversationMessage } from '../../core/conversation-store.js';
import { approvalDeciderFor } from '../../core/approval-interpreter.js';
import { isPiCall, isPiWake } from '../../core/pi-authority.js';
import { dayKey } from '../../proactive/time.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from '../../core/tool-registry.js';
import { describesEstimate, exactLabelIntent, explicitFoodCommand, favoriteIntent, mealOccurrence, optionalIntent } from '../nutrition/intent.js';
import { canonicalJson, prepareMeal, resolveNutrients, type FoodDefinition, type MealInput } from '../nutrition/model.js';
import type { NutritionLabelPhotoFacts, PhotoLabelContentType, ReadNutritionLabelPhoto } from '../nutrition/photo-label.js';
import type { NutritionStore } from '../nutrition/store.js';
import { resolveHealthOwner } from '../owner.js';
import { favoriteFingerprint, projectNutritionRecord } from '../records.js';
import { activeHealthSession, currentHealthMessage } from './context.js';
import { energyTextPattern, evaluatePhotoLabelNutrients, groundedLabelNutrients, hasExplicitExactPortion, hasUncertainPortion, productMatchesMealName } from './food-label.js';
import { readOwnerMessageById } from '../../core/owner-message.js';
export function activeFoodSession(request: FastifyRequest, source: ConversationMessage, signal: AbortSignal, clock: number) {
  return activeHealthSession(request, source, signal, clock, true);
}

type DirectNutrition = (request: FastifyRequest) => Pick<NutritionStore, 'intake' | 'lookupSaved' | 'log' | 'stageEstimate'>;
export type InternalNutrition = (request: FastifyRequest) => Pick<NutritionStore, 'intake' | 'lookupSaved' | 'log' | 'correct' | 'remove' | 'stageEstimate' | 'pendingEstimate' | 'resolveEstimate'>;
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

/** Interpret only the verified owner's words. Supplied food details describe the candidate, never its authority. */
export function ownerRequestedFood(request: FastifyRequest, source: ConversationMessage, candidate: object, signal: AbortSignal) {
  return approvalDeciderFor(request)({
    family: 'food', intent: 'food_request', reply: source.text, sessionId: source.sessionId, messageId: source.id,
    summary: JSON.stringify({ ownerMessageDay: dayKey(source.at), ownerMessageTime: source.at.toISOString(), ...candidate }),
  }, signal).then(verdict => verdict === 'approve');
}

export function foodRequestRefusal(): ToolRefusal {
  return new ToolRefusal('The owner message does not establish a request to log this food. Answer nutrition questions without creating an intake or estimate.');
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
  return { status: 'awaiting_confirmation', intakeLogged: false, mealName: draft.mealName,
    mealDate: draft.mealDate, occurredAt: draft.occurredAt, components: draft.components,
    presentation: `Estimated ${draft.mealName} · ${draft.mealDate}\n${nutritionSummary(draft)}\nSave this estimate?` };
}

const grams = z.number().min(0).max(1000).nullable().optional();
const basisSchema = z.object({
  kind: z.enum(['total', 'per_100g', 'per_100ml', 'per_amount', 'per_serving']),
  basisQuantity: z.number().gt(0).max(10000).optional(),
  basisUnit: z.enum(['g', 'kg', 'ml', 'cl', 'dl', 'l', 'serving']).optional(),
  energy: z.number().min(0).max(50000),
  energyUnit: z.enum(['kcal', 'kj']).default('kcal'),
  proteinGrams: grams, carbohydratesGrams: grams, fatGrams: grams, fiberGrams: grams,
  consumedQuantity: z.number().gt(0).max(10000).optional(),
  consumedUnit: z.enum(['g', 'kg', 'ml', 'cl', 'dl', 'l', 'serving', 'package']).optional(),
  itemCount: z.number().gt(0).max(100).optional(),
  portionQuote: z.string().trim().min(1).max(120).optional(),
}).strict();
const labelSchema = z.object({
  mealName: z.string().trim().min(1).max(2000), energyKcal: z.number().min(0).max(10000),
  proteinGrams: grams, carbohydratesGrams: grams, fatGrams: grams, fiberGrams: grams,
  basis: basisSchema.optional(),
  attachmentId: z.string().uuid().optional(),
}).strict();
const directFood = z.object({
  operation: z.enum(['log_exact', 'log_favorite']), label: labelSchema.optional(),
  mealDate: z.iso.date().optional(), occurredAt: z.iso.datetime({ offset: true }).optional(),
  favoriteName: z.string().trim().min(1).max(256).optional(),
}).strict();

const maxPhotoLabelCacheEntries = 64;
const photoLabelCacheTtlMs = 15 * 60_000;
const precedingPhotoWindowMs = 10 * 60_000;
const eligibleLabelImageTypes = new Set<PhotoLabelContentType>(['image/jpeg', 'image/png', 'image/webp']);

interface PhotoTarget {
  readonly source: FoodSourceMessage;
  readonly attachment: { readonly id: string; readonly contentType: PhotoLabelContentType };
  readonly isPreceding: boolean;
  readonly ownerTurns: readonly FoodSourceMessage[];
}

interface PendingPhotoPortion {
  readonly source: FoodSourceMessage;
  readonly requestId: string;
  readonly attachment: { readonly id: string; readonly contentType: PhotoLabelContentType };
  readonly productName: string | null;
  readonly mealName: string;
}

interface PhotoTargetResolution {
  readonly target: PhotoTarget | 'ambiguous' | undefined;
  readonly invalidatePending?: boolean;
}

function eligibleImages(source: FoodSourceMessage): { readonly id: string; readonly contentType: PhotoLabelContentType }[] {
  const { fingerprint } = sourceAttachments(source);
  return fingerprint
    .filter((entry): entry is { id: string; contentType: PhotoLabelContentType; size: number } =>
      eligibleLabelImageTypes.has(entry.contentType as PhotoLabelContentType))
    .map(({ id, contentType }) => ({ id, contentType }));
}

const directPhotoPronounPattern = /\b(?:it|den|det|same|samme)\b/iu;
const bareDemonstrativePattern = /\b(?:this|that|these|those|denne|dette)(?:\s*(?:$|[.,!?;:]|(?:for|to|as|at|in|on|til|som|på|please|tak)\b)|\s+(?:one|whole|entire|full|bottle|tub|pack|package|box|can|bag|bar|container|serving|servings|portion|portioner|flaske(?:n)?|bøtte(?:n)?|pakke(?:n)?|dåse(?:n)?|pose(?:n)?)\b)/iu;
const ofDemonstrativePattern = /\b(?:of|af)\s+(?:this|that|these|those|it|denne|dette|den|det)\b/iu;
const explicitContainerPattern = /\b(?:the\s+(?:whole|entire|full)\s+(?:bottle|tub|pack|package|box|can|bag|bar|thing|one)|whole\s+(?:bottle|tub|pack|package|box|can|bag)|hele\s+(?:flasken|bøtten|pakken|dåsen|posen))\b/iu;
const referenceStopwords = new Set([
  'the', 'and', 'for', 'with', 'from', 'have', 'had', 'ate', 'drank', 'log', 'save', 'add', 'please',
  'what', 'yes', 'breakfast', 'lunch', 'dinner', 'snack', 'today', 'yesterday', 'actually', 'only', 'just',
  'this', 'that', 'these', 'those', 'here', 'there', 'about', 'some', 'like', 'look', 'see', 'into', 'onto',
  'jeg', 'fik', 'spiste', 'drak', 'gem', 'tilføj', 'tak', 'hvad', 'morgenmad', 'frokost', 'aftensmad', 'faktisk',
  'denne', 'dette', 'disse', 'her', 'der', 'noget', 'lidt', 'med', 'fra', 'over', 'ikke', 'den', 'det', 'dem',
]);

const mealContinuationWords = new Set([
  'bottle', 'bottles', 'tub', 'tubs', 'pack', 'packs', 'package', 'packages', 'box', 'boxes',
  'can', 'cans', 'bag', 'bags', 'bar', 'bars', 'jar', 'jars', 'carton', 'cartons', 'container', 'containers',
  'bowl', 'bowls', 'spoon', 'spoons', 'spoonful', 'spoonfuls', 'serving', 'servings', 'portion', 'portions',
  'portioner', 'flaske', 'flasken', 'flasker', 'bøtte', 'bøtten', 'bøtter', 'pakke', 'pakken', 'pakker',
  'dåse', 'dåsen', 'dåser', 'pose', 'posen', 'poser', 'kasse', 'kassen', 'kasser', 'bæger', 'bægre', 'skål', 'skefuld',
  'whole', 'entire', 'full', 'hele', 'half', 'halv', 'halvt', 'halve', 'halvdelen', 'quarter', 'kvart', 'third', 'tredjedel',
  'finished', 'tømte', 'eaten', 'consumed', 'thing', 'one', 'same', 'samme', 'grams', 'gram', 'liters', 'litres',
  'kcal', 'calories', 'kalorier', 'protein', 'carbs', 'fat', 'fiber', 'diary', 'record', 'registrer',
  'bit', 'little', 'splash', 'dash', 'handful', 'couple', 'few', 'smule', 'par', 'around', 'roughly',
  'approx', 'approximately', 'maybe', 'probably', 'cirka', 'omtrent', 'måske', 'vist', 'bought', 'købte',
]);

function contentWords(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}]{3,}/gu) ?? []).filter(word => !referenceStopwords.has(word)),
  );
}

function mealSpecificWords(photoSourceText: string, mealName: string, productName?: string | null): Set<string> {
  const words = new Set<string>();
  for (const part of [photoSourceText, mealName, productName ?? '']) {
    for (const word of contentWords(part)) words.add(word);
  }
  return words;
}

function allowedMealWords(photoSourceText: string, mealName: string, productName?: string | null): Set<string> {
  const allowed = mealSpecificWords(photoSourceText, mealName, productName);
  for (const word of mealContinuationWords) allowed.add(word);
  return allowed;
}

function hasForeignContentWords(text: string, allowed: ReadonlySet<string>): boolean {
  for (const word of contentWords(text)) {
    if (!allowed.has(word)) return true;
  }
  return false;
}

function filterBoundInterveningTurns(
  interveningNewestFirst: readonly FoodSourceMessage[],
  photoSourceText: string,
  mealName: string,
  productName?: string | null,
): FoodSourceMessage[] {
  if (interveningNewestFirst.length === 0) return [];
  const specific = mealSpecificWords(photoSourceText, mealName, productName);
  const allowed = allowedMealWords(photoSourceText, mealName, productName);
  const bound: FoodSourceMessage[] = [];
  let topicBroken = false;
  for (let i = interveningNewestFirst.length - 1; i >= 0; i -= 1) {
    const turn = interveningNewestFirst[i]!;
    if (hasForeignContentWords(turn.text, allowed)) {
      topicBroken = true;
      continue;
    }
    const namesMeal = [...contentWords(turn.text)].some(word => specific.has(word) && !mealContinuationWords.has(word));
    if (topicBroken) {
      if (!namesMeal) continue;
      topicBroken = false;
      bound.push(turn);
      continue;
    }
    if (precedingPhotoReferenced(turn.text, photoSourceText) || hasUncertainPortion(turn.text) || hasExplicitExactPortion(turn.text) || namesMeal) {
      bound.push(turn);
    }
  }
  return bound.reverse();
}

function isPurePortionFollowUp(text: string): boolean {
  if (!hasExplicitExactPortion(text)) return false;
  const stripped = text
    .replace(/\b(?:log|save|add|record|yes|yeah|ok|okay|please|actually|only|just|the|whole|entire|full|for|as|to|my|diary|breakfast|lunch|dinner|snack|today|yesterday|servings?|portions?|portioner|tub|bottle|pack|package|box|can|bag|bøtte(?:n)?|flaske(?:n)?|pakke(?:n)?|hele|ja|gem|tilføj|registrer|tak|faktisk|kun|til|som|morgenmad|frokost|aftensmad|mellemmåltid|idag|igår)\b/giu, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:g|grams?|gram|kg|ml|cl|dl|l|liters?|litres?|x|×)?\b/giu, ' ')
    .replace(/[\p{P}\p{S}\s]+/gu, '');
  return stripped.length === 0;
}

function precedingPhotoReferenced(sourceText: string, photoSourceText: string): boolean {
  if (!sourceText.trim()) return true;
  if (directPhotoPronounPattern.test(sourceText)) return true;
  if (bareDemonstrativePattern.test(sourceText)) return true;
  if (ofDemonstrativePattern.test(sourceText)) return true;
  if (explicitContainerPattern.test(sourceText)) return true;
  if (isPurePortionFollowUp(sourceText)) return true;
  const photoWords = contentWords(photoSourceText);
  if (photoWords.size > 0) {
    for (const word of contentWords(sourceText)) {
      if (photoWords.has(word)) return true;
    }
  }
  return false;
}

function resolveEffectivePhotoPortion(
  ownerTurns: readonly FoodSourceMessage[],
): { readonly kind: 'uncertain' } | { readonly kind: 'exact'; readonly text: string } | { readonly kind: 'none'; readonly text: '' } {
  for (const turn of ownerTurns) {
    if (hasUncertainPortion(turn.text)) return { kind: 'uncertain' };
    if (hasExplicitExactPortion(turn.text)) return { kind: 'exact', text: turn.text };
  }
  return { kind: 'none', text: '' };
}

async function resolveInteractivePhotoTarget(
  request: FastifyRequest,
  source: FoodSourceMessage,
  attachmentId: string | undefined,
  mealName: string,
  pending: PendingPhotoPortion | undefined,
  clock: number,
  signal: AbortSignal,
): Promise<PhotoTargetResolution> {
  const currentImages = eligibleImages(source);
  if (attachmentId) {
    const match = currentImages.find(entry => entry.id.toLowerCase() === attachmentId.toLowerCase());
    if (match) return { target: { source, attachment: match, isPreceding: false, ownerTurns: [source] } };
  } else if (currentImages.length === 1) {
    return { target: { source, attachment: currentImages[0]!, isPreceding: false, ownerTurns: [source] } };
  } else if (currentImages.length > 1) {
    return { target: 'ambiguous' };
  }

  if (!request.server.conversationStore) {
    return { target: undefined, invalidatePending: Boolean(pending) };
  }
  let historyMessages: readonly ConversationMessage[];
  try {
    const history = await request.server.conversationStore.getHistory({ sessionId: source.sessionId, before: source.id, limit: 20 });
    historyMessages = history?.messages ?? [];
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    return { target: undefined, invalidatePending: Boolean(pending) };
  }
  const prior = historyMessages
    .filter(m => m.sessionId === source.sessionId && /^[1-9]\d{0,18}$/u.test(m.id) && BigInt(m.id) < BigInt(source.id))
    .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? 1 : -1);

  const isFresh = (m: ConversationMessage): boolean =>
    m.at instanceof Date && Number.isFinite(m.at.getTime()) &&
    m.at.getTime() <= source.at.getTime() && m.at.getTime() <= clock &&
    source.at.getTime() - m.at.getTime() <= precedingPhotoWindowMs &&
    clock - m.at.getTime() <= precedingPhotoWindowMs;

  // Explicit attachmentId selects the image only; intervening turns are included only when bound to this meal.
  if (attachmentId) {
    const intervening: FoodSourceMessage[] = [];
    for (const candidate of prior) {
      if (candidate.role !== 'dan' || !isFresh(candidate)) continue;
      let images: { readonly id: string; readonly contentType: PhotoLabelContentType }[];
      try { images = eligibleImages(candidate as FoodSourceMessage); } catch { continue; }
      const match = images.find(entry => entry.id.toLowerCase() === attachmentId.toLowerCase());
      if (match) {
        const bound = filterBoundInterveningTurns(intervening, candidate.text, mealName);
        return {
          target: {
            source: candidate as FoodSourceMessage,
            attachment: match,
            isPreceding: true,
            ownerTurns: [source, ...bound, candidate as FoodSourceMessage],
          },
        };
      }
      intervening.push(candidate as FoodSourceMessage);
    }
    return { target: undefined, invalidatePending: Boolean(pending) };
  }

  // Scoped continuation after needs_portion: requires both the originating photo and request to remain
  // visible in bounded history, with no intervening owner turn, newer photo, or unrelated food topic.
  let invalidatePending = false;
  if (pending) {
    const photoInHistory = prior.some(m => m.role === 'dan' && m.id === pending.source.id);
    const requestInHistory = prior.some(m => m.role === 'dan' && m.id === pending.requestId);
    const allowed = allowedMealWords(pending.source.text, mealName, pending.productName);
    const mealMatches = productMatchesMealName(pending.productName, mealName) || productMatchesMealName(pending.mealName, mealName);
    const hasInterveningOwnerTurnAfterRequest = prior.some(
      m => m.role === 'dan' && BigInt(m.id) > BigInt(pending.requestId),
    );
    const interveningBeforeRequest: FoodSourceMessage[] = [];
    let supersededByNewPhoto = false;
    for (const candidate of prior) {
      if (candidate.role !== 'dan') continue;
      if (BigInt(candidate.id) <= BigInt(pending.source.id)) break;
      try {
        if (eligibleImages(candidate as FoodSourceMessage).length > 0) {
          supersededByNewPhoto = true;
          break;
        }
      } catch {
        supersededByNewPhoto = true;
        break;
      }
      if (BigInt(candidate.id) <= BigInt(pending.requestId)) {
        interveningBeforeRequest.push(candidate as FoodSourceMessage);
      }
    }
    if (photoInHistory && requestInHistory && isFresh(pending.source) &&
        BigInt(pending.source.id) < BigInt(source.id) && mealMatches &&
        !hasInterveningOwnerTurnAfterRequest && !supersededByNewPhoto &&
        !hasForeignContentWords(source.text, allowed)) {
      const bound = filterBoundInterveningTurns(interveningBeforeRequest, pending.source.text, mealName, pending.productName);
      return {
        target: {
          source: pending.source,
          attachment: pending.attachment,
          isPreceding: true,
          ownerTurns: [source, ...bound, pending.source],
        },
      };
    }
    invalidatePending = true;
  }

  // Without an explicit attachmentId or valid pending portion prompt, bind to the latest fresh owner photo
  // only when the current turn and every intervening owner turn stay on that meal without unrelated food topics.
  const interveningOwnerTurns: FoodSourceMessage[] = [];
  let latestIndex = -1;
  let latestImages: { readonly id: string; readonly contentType: PhotoLabelContentType }[] = [];
  for (let i = 0; i < prior.length; i += 1) {
    const candidate = prior[i]!;
    if (candidate.role !== 'dan') continue;
    if (!isFresh(candidate)) break;
    let images: { readonly id: string; readonly contentType: PhotoLabelContentType }[];
    try { images = eligibleImages(candidate as FoodSourceMessage); } catch { break; }
    if (images.length > 0) {
      latestIndex = i;
      latestImages = images;
      break;
    }
    interveningOwnerTurns.push(candidate as FoodSourceMessage);
  }
  if (latestIndex === -1) return { target: undefined, invalidatePending };
  const latestOwner = prior[latestIndex]! as FoodSourceMessage;
  if (latestImages.length > 1) return { target: 'ambiguous', invalidatePending };

  for (let i = latestIndex + 1; i < prior.length; i += 1) {
    const older = prior[i]!;
    if (older.role !== 'dan') continue;
    if (!isFresh(older)) break;
    try {
      if (eligibleImages(older as FoodSourceMessage).length > 0) return { target: 'ambiguous', invalidatePending };
    } catch { break; }
  }

  const allowed = allowedMealWords(latestOwner.text, mealName);
  if (hasForeignContentWords(source.text, allowed) || !precedingPhotoReferenced(source.text, latestOwner.text)) {
    return { target: undefined, invalidatePending };
  }
  if (interveningOwnerTurns.some(turn => hasForeignContentWords(turn.text, allowed) || !precedingPhotoReferenced(turn.text, latestOwner.text))) {
    return { target: undefined, invalidatePending };
  }

  return {
    target: {
      source: latestOwner,
      attachment: latestImages[0]!,
      isPreceding: true,
      ownerTurns: [source, ...interveningOwnerTurns, latestOwner],
    },
    invalidatePending,
  };
}

export function isInteractivePiTurn(request: FastifyRequest): boolean {
  return isPiCall(request) && request.jarvisPi === 'turn';
}

export function healthFoodTool(
  nutrition: DirectNutrition,
  now: () => number = Date.now,
  readPhotoLabel?: ReadNutritionLabelPhoto,
): JarvisTool {
  const photoLabelCache = new Map<string, { readonly expiresAt: number; readonly label: NutritionLabelPhotoFacts | null }>();
  const pendingPhotoPortions = new Map<string, PendingPhotoPortion>();

  async function readVerifiedPhotoLabel(
    request: FastifyRequest,
    owner: string,
    attachment: { readonly id: string; readonly contentType: PhotoLabelContentType },
    signal: AbortSignal,
    clock: number,
  ): Promise<NutritionLabelPhotoFacts | null> {
    signal.throwIfAborted();
    if (!readPhotoLabel || !request.server.conversationAttachments) return null;
    const cacheKey = `${owner.toLowerCase()}:${attachment.id.toLowerCase()}`;
    const cached = photoLabelCache.get(cacheKey);
    if (cached && cached.expiresAt > clock) return cached.label;
    if (cached) photoLabelCache.delete(cacheKey);

    let bytes: Buffer | null;
    try {
      bytes = await request.server.conversationAttachments.readImageBytes(owner, attachment.id, signal);
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      return null;
    }
    if (!bytes || bytes.length === 0) return null;

    try {
      signal.throwIfAborted();
      const { label } = await readPhotoLabel(bytes, attachment.contentType, signal);
      if (photoLabelCache.size >= maxPhotoLabelCacheEntries) {
        const oldest = photoLabelCache.keys().next().value;
        if (oldest !== undefined) photoLabelCache.delete(oldest);
      }
      photoLabelCache.set(cacheKey, { expiresAt: clock + photoLabelCacheTtlMs, label });
      return label;
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      return null;
    } finally {
      bytes.fill(0);
    }
  }

  return {
    name: 'health_food',
    description: 'Log food immediately when Dan requests it and the nutrition and consumed portion are clear. Pass mealDate for the requested Copenhagen calendar day (YYYY-MM-DD) and occurredAt with an offset for a stated time. Resolve relative dates from his original request. For log_exact, pass label with the product name and totals for the portion eaten; when scaling from per-100g, per-100ml, per-amount (basisQuantity + basisUnit), per-serving (with basisQuantity when the label states per N units) or kJ figures from Dan or a printed product-label photo, also pass label.basis with the single source column values, consumedQuantity, consumedUnit (g/kg/ml/cl/dl/l/serving/package, itemCount when multiple equal items are weighed, and portionQuote quoting the consumed portion phrase from Dan’s message). Pass label.attachmentId from [Attachment id=...] to bind a specific photo. Omit unlisted nutrients. For a simple verbatim list, log_exact without label also works. For log_favorite, pass the saved favoriteName without date words. If the portion, photo or a required value needs estimating, use health_food_review log_estimate and wait for Dan to agree. A nutrition question alone calls for an answer.',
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
      if (isPiWake(request)) throw new ToolRefusal('Food logging requires a current owner chat or voice turn, not a background wake.');
      signal.throwIfAborted();
      const parsed = directFood.safeParse(raw);
      if (!parsed.success) throw new ToolRefusal('Use log_exact with a product label or log_favorite with the saved name in the request.');
      const input = parsed.data;
      const interactivePi = isInteractivePiTurn(request);
      const source = await foodSourceMessage(request, signal);
      const { id: digest, key, sourceFingerprint, hasPhoto } = foodMessageIdentity(owner, source);
      const store = nutrition(request);
      const existing = await store.intake(key, signal);
      if (existing) return foodReceipt(existing, key, sourceFingerprint, input.operation);
      const clock = now();
      const session = await activeFoodSession(request, source, signal, clock);
      if (interactivePi && !source.text.trim() && !hasPhoto) throw foodRequestRefusal();
      const commandFood = explicitFoodCommand(source.text);
      const occurredAt = mealOccurrence(source.text, source.at, input.mealDate, input.occurredAt);
      const candidate = { operation: input.operation, mealDate: dayKey(new Date(occurredAt)), occurredAt };
      let name: string | null = null;
      if (input.operation === 'log_favorite') {
        const named = optionalIntent(favoriteIntent, source.text);
        name = input.favoriteName ?? named;
        if (!name) {
          if (!interactivePi && !await ownerRequestedFood(request, source, candidate, signal)) throw foodRequestRefusal();
          return {
            status: 'needs_favorite_name',
            intakeLogged: false,
            presentation: 'Meal not logged. Say which saved favourite to log.',
            next: 'Use log_favorite with the saved name from the owner’s request.',
          };
        }
        if (!interactivePi && named?.toLowerCase() !== name.toLowerCase() &&
            !await ownerRequestedFood(request, source, { ...candidate, favoriteName: name }, signal)) throw foodRequestRefusal();
      }
      let exact: FoodDefinition | undefined;
      let photoSource = !interactivePi && hasPhoto ? source : undefined;
      let photoAttachmentId: string | undefined;
      if (input.label) {
        if (input.operation !== 'log_exact') throw new ToolRefusal('Use log_exact for a product label.');
        const { mealName, basis, attachmentId, ...nutrients } = input.label;
        const needsEstimate = {
          status: 'needs_estimate',
          intakeLogged: false,
          presentation: 'Meal not logged. Estimate the portion and nutrients first, then ask to confirm.',
          next: 'Estimate the requested portion with health_food_review log_estimate for the requested meal date, then ask Dan to confirm.',
        };
        let previousLabelVerified = false;
        if (!interactivePi) {
          let previousPhoto: FoodSourceMessage | undefined;
          if (!photoSource && !energyTextPattern.test(source.text)) {
            const history = await request.server.conversationStore?.getHistory({ sessionId: source.sessionId, before: source.id, limit: 20 });
            const previous = (history?.messages ?? [])
              .filter(m => m.role === 'dan' && m.sessionId === source.sessionId && /^[1-9]\d{0,18}$/u.test(m.id) && BigInt(m.id) < BigInt(source.id))
              .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? 1 : -1)[0];
            if (previous && sourceAttachments(previous).hasPhoto) previousPhoto = previous;
          }
          if (previousPhoto) {
            const pointsToPhoto = Boolean(commandFood && /^(?:this|that|it|det|den)(?:\s+(?:please|tak))?$/iu.test(commandFood));
            previousLabelVerified = !pointsToPhoto && await ownerRequestedFood(request, source, {
              ...candidate, label: input.label, previousOwnerPhoto: { caption: previousPhoto.text.slice(0, 2000), messageId: previousPhoto.id },
              verify: 'The owner asks to log the known portion of the product in this preceding photo.',
            }, signal);
            if (pointsToPhoto || previousLabelVerified) photoSource = previousPhoto;
          }
        }
        const stated = !photoSource && !basis && !attachmentId && commandFood ? optionalIntent(exactLabelIntent, source.text) : null;
        const verifiedLabel = stated !== null && stated.mealName.toLowerCase() === mealName.toLowerCase() &&
          Object.entries(nutrients).every(([key, value]) => value == null || stated[key as keyof typeof nutrients] === value);
        if (interactivePi) {
          signal.throwIfAborted();
          const pendingKey = `${owner.toLowerCase()}:${source.sessionId}`;
          if (hasUncertainPortion(source.text)) {
            pendingPhotoPortions.delete(pendingKey);
            return needsEstimate;
          }
          const textGrounded = verifiedLabel || (!attachmentId && groundedLabelNutrients(source.text, nutrients, basis));
          if (!textGrounded) {
            const pending = pendingPhotoPortions.get(pendingKey);
            if (pending && clock - pending.source.at.getTime() > precedingPhotoWindowMs) {
              pendingPhotoPortions.delete(pendingKey);
            }
            const resolution = await resolveInteractivePhotoTarget(
              request, source, attachmentId, mealName, pendingPhotoPortions.get(pendingKey), clock, signal,
            );
            if (resolution.invalidatePending) pendingPhotoPortions.delete(pendingKey);
            const photoTarget = resolution.target;
            if (!photoTarget || photoTarget === 'ambiguous') return needsEstimate;
            const portion = resolveEffectivePhotoPortion(photoTarget.ownerTurns);
            if (portion.kind === 'uncertain') {
              pendingPhotoPortions.delete(pendingKey);
              return needsEstimate;
            }
            const facts = await readVerifiedPhotoLabel(request, owner, photoTarget.attachment, signal, clock);
            if (!facts) return needsEstimate;
            const photoStatus = evaluatePhotoLabelNutrients(
              facts, portion.text, mealName, nutrients, basis,
            );
            if (photoStatus === 'missing_portion') {
              if (pendingPhotoPortions.size >= maxPhotoLabelCacheEntries) {
                const oldest = pendingPhotoPortions.keys().next().value;
                if (oldest !== undefined) pendingPhotoPortions.delete(oldest);
              }
              pendingPhotoPortions.set(pendingKey, {
                source: photoTarget.source,
                requestId: source.id,
                attachment: photoTarget.attachment,
                productName: facts.productName,
                mealName,
              });
              return {
                status: 'needs_portion',
                intakeLogged: false,
                mealName,
                presentation: `Meal not logged. How much of ${mealName} did you have?`,
                next: 'Ask Dan only how much he had (grams, ml, servings, or the whole pack), then call health_food log_exact with the consumed amount.',
              };
            }
            if (photoStatus !== 'matched') return needsEstimate;
            pendingPhotoPortions.delete(pendingKey);
            photoSource = photoTarget.source;
            photoAttachmentId = photoTarget.attachment.id;
          } else {
            pendingPhotoPortions.delete(pendingKey);
          }
        } else if (!previousLabelVerified && (!commandFood || describesEstimate(source.text) || !photoSource && !verifiedLabel)) {
          const allowed = await ownerRequestedFood(request, source, {
            ...candidate, label: input.label, evidence: photoSource ? 'owner product photo' : 'owner text',
            verify: photoSource ? 'The owner asks to log the known consumed portion. A guessed serving needs an estimate.' :
              'Verify exact text-label totals for the portion eaten, including any arithmetic.',
          }, signal);
          if (!allowed) {
            if (commandFood || await ownerRequestedFood(request, source, {
              ...candidate, operation: 'log_estimate', mealName,
              verify: 'The owner wants this meal in the diary even though the portion or nutrients need an estimate.',
            }, signal)) return needsEstimate;
            throw foodRequestRefusal();
          }
        }
        if (stated && verifiedLabel && !photoSource) exact = stated;
        else {
          const { values, confidence, provenance } = resolveNutrients(nutrients, null, photoSource ? 'photo-label' : 'user-exact');
          exact = { mealName, mealType: null, components: [], ...values, confidence, provenance };
        }
      } else if (input.operation === 'log_exact') {
        if (!interactivePi && !commandFood && !await ownerRequestedFood(request, source, candidate, signal)) throw foodRequestRefusal();
        try { exact = exactLabelIntent(source.text); }
        catch (error) {
          if (!(error instanceof ToolRefusal)) throw error;
          return {
            status: 'needs_label_or_estimate',
            intakeLogged: false,
            presentation: 'Meal not logged. Supply exact product label values or propose an estimate to confirm.',
            next: 'Use log_exact with the clear supplied label values, or propose the portion and nutrients with health_food_review log_estimate.',
          };
        }
      }
      let definition: FoodDefinition;
      let favorite: { id: string; fingerprint: string } | undefined;
      if (exact) definition = exact;
      else {
        const match = await store.lookupSaved(name!, signal);
        if (!match || match.source !== 'favorite') return {
          status: 'needs_label_or_estimate',
          intakeLogged: false,
          presentation: 'Meal not logged. No matching saved favourite was found; supply label values or propose an estimate.',
          next: 'No matching favourite. Use the supplied product label or propose your best estimate with health_food_review log_estimate.',
        };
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
        occurredAt,
        captureMethod: photoSource ? session.channel === 'voice' ? 'mixed' : 'photo' : session.channel === 'voice' ? 'voice' : 'text',
        provenance: { ...definition.provenance, jarvisIntake: { sourceMessageId: source.id, sourceFingerprint, operation: input.operation, ...(photoSource ? { labelSourceMessageId: photoSource.id } : {}), ...(photoAttachmentId ? { labelAttachmentId: photoAttachmentId } : {}), ...(favorite ? { favoriteId: favorite.id } : {}) } },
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
