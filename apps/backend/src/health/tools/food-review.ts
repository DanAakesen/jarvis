import { ToolFailure, ToolRefusal, type JarvisTool } from '../../core/tool-registry.js';
import { activeHealthSession } from './context.js';
import { approvalDeciderFor } from '../../core/approval-interpreter.js';
import { prepareMeal, storedMeal, type MealInput } from '../nutrition/model.js';
import { exactLabelIntent, favoriteIntent, mealOccurrence } from '../nutrition/intent.js';
import { foodRecordRevision, foodReviewFingerprint, foodReviewInputSchema, foodReviewSchema, foodReviewSummary, nutritionSummary, hasFoodReview, reviewedCorrection } from '../nutrition/review.js';
import type { FridaLookup } from '../nutrition/frida.js';
import { healthResultByteLimit, type HealthFoodLookup } from '../query.js';
import { resolveHealthOwner } from '../owner.js';
import { projectNutritionRecord } from '../records.js';
import { activeFoodSession, foodMessageIdentity, foodReceipt, foodSourceMessage, proposeFoodEstimate, type InternalNutrition } from './food.js';

function optionalIntent<T>(parse: (text: string) => T, text: string): T | null {
  try { return parse(text); }
  catch (error) { if (error instanceof ToolRefusal) return null; throw error; }
}

function lookupReply(result: FridaLookup, status?: 'needs_details') {
  const presentation = `Estimated nutrition (Frida; not measured):\n${nutritionSummary(result.totals)}`;
  const response = status ? { status, lookup: result, intakeLogged: false, presentation } : { ...result, intakeLogged: false, presentation };
  if (Buffer.byteLength(JSON.stringify(response)) > healthResultByteLimit) {
    throw new ToolRefusal('Food reference result exceeds the shared Health response limit. Request fewer components; no complete result is claimed.');
  }
  return response;
}

function reviewComponents(result: FridaLookup) {
  return result.components.map(({ input, match, unknowns }) => ({
    name: input.name, grams: input.grams, preparationMethod: input.preparationMethod,
    reference: match ? { foodId: match.foodId, name: match.name, values: match.values,
      provenance: match.provenance, retrievedAt: match.retrievedAt } : null,
    unknowns,
  }));
}

function needsFoodDetails(result: FridaLookup): boolean {
  return result.components.some(({ input, match }) => input.grams === null || !match) || result.totals.energyKcal === null;
}

export function healthFoodReviewTool(nutrition: InternalNutrition, now: () => number = Date.now, lookup?: HealthFoodLookup): JarvisTool {
  const pending = new Set<string>();
  return {
    name: 'health_food_review',
    description: 'For unclear food quantities or portions from text, voice or photos, use log_estimate with mealName and estimated calories/macros or referenceComponents. Use food.mealDate for any requested Copenhagen day and food.occurredAt for an explicit time. A database lookup is optional. Give your best estimate and state the assumed portion. Show the returned estimate, ask if Dan wants to save it, and wait. On his later OK call confirm_estimate without supplying any numbers. If Dan adjusts a portion, propose the revised estimate first. For nutrition questions only, present results without logging. Never report saved before a committed receipt. For clear product labels or saved favourites use health_food immediately.',
    inputSchema: foodReviewInputSchema,
    bodyLimit: 96 * 1024,
    sensitive: true,
    denyOnPhone: true,
    execute: async (raw, request, signal) => {
      signal = AbortSignal.any([signal, AbortSignal.timeout(3 * 60_000)]);
      const owner = resolveHealthOwner(request);
      if (request.healthConnectorPrincipal) throw new ToolRefusal('Use the separate nutrition connector boundary for external clients.');
      signal.throwIfAborted();
      const parsed = foodReviewSchema.safeParse(raw);
      if (!parsed.success) throw new ToolRefusal('Send change with operation log_estimate (food: mealName plus energyKcal or referenceComponents), lookup_components (components), confirm_estimate (no fields), correct (idempotencyKey, expectedRevision, changes) or delete (idempotencyKey, expectedRevision), and no other field.');
      const change = structuredClone(parsed.data.change);
      const source = structuredClone(await foodSourceMessage(request, signal));
      const identity = foodMessageIdentity(owner, source);
      if (change.operation === 'lookup_components') {
        if (!lookup) throw new ToolFailure('Food reference lookup is unavailable. No proposal or intake was created.');
        await activeFoodSession(request, source, signal, now());
        const result = lookupReply(await lookup(structuredClone(change.components), request, signal));
        request.server.nowEventHub?.publish({ type: 'food_estimate_result', sessionId: source.sessionId,
          sourceMessageId: source.id, summary: result.presentation });
        return result;
      }
      if (change.operation === 'confirm_estimate') {
        await activeFoodSession(request, source, signal, now());
        const store = nutrition(request);
        const draft = await store.pendingEstimate(source.sessionId, signal);
        if (!draft || source.at < draft.proposedAt) throw new ToolRefusal('No food estimate was pending when this reply was sent.');
        const replies = await request.server.conversationStore?.getDanMessagesAfter({ sessionId: source.sessionId, after: draft.messageId, limit: 1 });
        if (replies?.[0]?.id !== source.id) throw new ToolRefusal('This reply does not follow the pending food estimate. Show the current estimate before saving.');
        const meal = draft.meal;
        const verdict = await approvalDeciderFor(request)({ family: 'food', reply: source.text, sessionId: source.sessionId,
          messageId: source.id, actionKey: meal.idempotencyKey, summary: meal.mealName + '\n' + nutritionSummary(meal) }, signal);
        if (verdict !== 'approve') return { status: verdict === 'decline' ? 'declined' : 'needs_clarification', intakeLogged: false };
        const origin = meal.provenance.jarvisIntake as { sourceFingerprint: string; operation: string; proposalFingerprint?: string };
        const existing = await store.intake(meal.idempotencyKey, signal);
        const row = existing ?? await store.log(meal, { intent: 'log-intake', explicit: true, proposalRequired: true, estimateAccepted: true }, signal);
        return foodReceipt(row, meal.idempotencyKey, origin.sourceFingerprint, origin.operation, origin.proposalFingerprint);
      }
      const origin = { sourceMessageId: source.id, sourceFingerprint: identity.sourceFingerprint,
        operation: change.operation, proposalFingerprint: foodReviewFingerprint(change, identity.sourceFingerprint) };
      const key = change.operation === 'log_estimate' ? identity.key : change.idempotencyKey;
      const store = nutrition(request);
      const selected = await store.intake(key, signal);
      const before = selected ? structuredClone(selected) : null;
      if (change.operation === 'log_estimate' && before) return foodReceipt(before, key, identity.sourceFingerprint, change.operation, origin.proposalFingerprint);
      const expected = change.operation === 'log_estimate' ? null : BigInt(change.expectedRevision);
      const replayedChange = (row: Record<string, unknown> | null) => {
        if (!row || change.operation === 'log_estimate') return null;
        if (row.idempotency_key !== key) throw new ToolFailure('The stored intake does not match the reviewed exact key.');
        const revision = foodRecordRevision(row);
        if (change.operation === 'correct' && row.deleted_at === null && revision === expected! + 1n && hasFoodReview(row, origin)) {
          return { status: 'committed', operation: change.operation, record: projectNutritionRecord(row, 'history') };
        }
        if (change.operation === 'delete' && row.deleted_at !== null && revision === expected! + 1n) {
          return { status: 'already-deleted', operation: change.operation, record: projectNutritionRecord(row, 'history') };
        }
        return null;
      };
      if (change.operation !== 'log_estimate') {
        if (!before) throw new ToolRefusal('The exact owned intake was not found.');
        const replay = replayedChange(before);
        if (replay) return replay;
        const revision = foodRecordRevision(before);
        if (before.deleted_at !== null || revision !== expected) throw new ToolRefusal('The intake changed. Read its current revision before reviewing a change.');
      }
      const session = await activeHealthSession(request, source, signal, now(), change.operation === 'log_estimate');
      const captureMethod = identity.hasPhoto
        ? session.channel === 'voice' ? 'mixed' : 'photo'
        : session.channel === 'voice' ? 'voice' : 'text';
      if (change.operation === 'log_estimate') {
        if (optionalIntent(exactLabelIntent, source.text)) throw new ToolRefusal('Use health_food log_exact for this explicit exact label; no extra approval is needed.');
        const name = optionalIntent(favoriteIntent, source.text);
        if (name && (await store.lookupSaved(name, signal))?.source === 'favorite') {
          throw new ToolRefusal('Use health_food log_favorite to read the saved portion and log it or show its estimate.');
        }
      }
      const operationSignal = signal;
      const requestTime = new Date(now()).toISOString();
      let after: MealInput | null;
      if (change.operation === 'log_estimate') {
        const { referenceComponents, mealDate, ...food } = change.food;
        const occurredAt = mealOccurrence(source.text, source.at, mealDate, food.occurredAt);
        if (referenceComponents) {
          const fallback = { status: 'needs_estimate', intakeLogged: false,
            next: 'Use the available description and photos to estimate totals for the portion. Retry log_estimate with those numbers and ask Dan to confirm.' };
          if (!lookup) return fallback;
          if (food.energyKcal !== undefined || food.proteinGrams !== null || food.carbohydratesGrams !== null ||
              food.fatGrams !== null || food.fiberGrams !== null || food.components.length > 0) {
            throw new ToolRefusal('Supply food identity, portion and preparation only; Frida totals and component provenance are server-derived.');
          }
          let reference: FridaLookup;
          try { reference = await lookup(structuredClone(referenceComponents), request, operationSignal); }
          catch (error) {
            operationSignal.throwIfAborted();
            if (!(error instanceof ToolFailure)) throw error;
            return fallback;
          }
          if (needsFoodDetails(reference)) {
            const result = lookupReply(reference, 'needs_details');
            request.server.nowEventHub?.publish({ type: 'food_estimate_result', sessionId: source.sessionId,
              sourceMessageId: source.id, summary: result.presentation });
            return { ...result, next: 'Use log_estimate with estimated totals and the assumed portion, then ask Dan to confirm.' };
          }
          const totals = reference.totals;
          after = prepareMeal({
            ...food, components: reviewComponents(reference), energyKcal: totals.energyKcal!,
            proteinGrams: totals.proteinGrams, carbohydratesGrams: totals.carbohydratesGrams,
            fatGrams: totals.fatGrams, fiberGrams: totals.fiberGrams,
            occurredAt,
            id: identity.id, idempotencyKey: key, confidence: 'estimate', captureMethod,
            provenance: { source: 'frida-estimate', independentlyVerified: false, reference: reference.reference,
              matchedSubtotals: reference.matchedSubtotals, unknowns: reference.unknowns, jarvisIntake: origin },
          }, requestTime);
        } else {
          const energyKcal = food.energyKcal;
          if (typeof energyKcal !== 'number') throw new ToolRefusal('A calorie quantity or Frida-backed estimate is required.');
          after = prepareMeal({ ...food, occurredAt,
            energyKcal, id: identity.id, idempotencyKey: key, confidence: 'estimate', captureMethod,
            provenance: { source: 'jarvis-proposed', independentlyVerified: false, jarvisIntake: origin } }, requestTime);
        }

        return proposeFoodEstimate(store, source, after, signal);
      }
      after = change.operation === 'correct' ? reviewedCorrection(before!, change.changes, origin, requestTime) : null;
      const service = request.server.ownerInteractions;
      const lock = `${owner.toLowerCase()}:${key}`;
      if (pending.has(lock)) throw new ToolRefusal('This food entry is already awaiting review. Resolve that proposal first.');
      if (pending.size >= 10) throw new ToolRefusal('There are too many pending food proposals. Resolve one first.');
      if (!service) throw new ToolRefusal('Action execution is unavailable. No food was changed.');
      const summary = foodReviewSummary(change.operation, before ? storedMeal(before) : null, after, change.expectedRevision);
      pending.add(lock);
      try {
        return await service.runRequested(change.operation === 'delete' ? 'delete' : 'other', summary, async () => {
          operationSignal.throwIfAborted();
          const current = await store.intake(key, operationSignal);
          const replay = replayedChange(current);
          if (replay) return replay;
          if (!current || current.deleted_at !== null || foodRecordRevision(current) !== expected) {
            throw new ToolRefusal('The reviewed intake changed while approval was pending. Review the latest revision; nothing was changed by this call.');
          }
          let row: Record<string, unknown>;
          try {
            row = change.operation === 'correct' ? await store.correct(after!, expected!, operationSignal)
                : await store.remove(key, expected!, operationSignal);
          } catch (error) {
            if (operationSignal.aborted || !(error instanceof ToolRefusal || error instanceof ToolFailure)) throw error;
            const recovered = await store.intake(key, operationSignal);
            if (!recovered) throw error;
            if (foodRecordRevision(recovered) !== expected! + 1n ||
                (change.operation === 'delete' ? recovered.deleted_at === null : recovered.deleted_at !== null || !hasFoodReview(recovered, origin))) throw error;
            row = recovered;
          }
          if (row.idempotency_key !== key || foodRecordRevision(row) !== expected! + 1n ||
              (change.operation === 'delete' ? row.deleted_at === null : row.deleted_at !== null || !hasFoodReview(row, origin))) {
            throw new ToolFailure('The food change may have committed, but its receipt is unavailable. Read this exact intake before retrying.', { outcomeUnknown: true });
          }
          return { status: 'committed', operation: change.operation, record: projectNutritionRecord(row, 'history') };
        }, operationSignal, { channel: 'browser', lifetimeSeconds: 120 });
      } finally { pending.delete(lock); }
    },
  };
}
