import { ToolFailure, ToolRefusal, type JarvisTool } from '../../core/tool-registry.js';
import type { ConversationMessage } from '../../core/conversation-store.js';
import { isPiWake } from '../../core/pi-authority.js';
import { dayKey } from '../../proactive/time.js';
import { approvalDeciderFor, type ApprovalModelPort } from '../../core/approval-interpreter.js';
import { resolveFoodOffer, sameEstimate, showsEnergy, type FoodOfferResolution } from './food-offer.js';
import type { EstimateResolutionEvidence } from '../nutrition/store.js';
import { mealCopyKey, mealOnDate, prepareMeal, type MealInput } from '../nutrition/model.js';
import { exactLabelIntent, explicitFoodCommand, favoriteIntent, mealOccurrence, optionalIntent } from '../nutrition/intent.js';
import { foodRecordRevision, foodReviewFingerprint, foodReviewInputSchema, foodReviewSchema, nutritionSummary, hasFoodReview, reviewedCorrection } from '../nutrition/review.js';
import type { FridaLookup } from '../nutrition/frida.js';
import { healthResultByteLimit, type HealthFoodLookup } from '../query.js';
import { resolveHealthOwner } from '../owner.js';
import { projectNutritionRecord } from '../records.js';
import { activeFoodSession, foodRequestRefusal, isInteractivePiTurn, ownerRequestedFood, foodMessageIdentity, foodReceipt, foodSourceMessage, oneIntakePerMessage, proposeFoodEstimate, type InternalNutrition } from './food.js';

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

const unconfirmedDays = () => ({ status: 'needs_clarification', intakeLogged: false, presentation: 'Meal not logged. Clarify which day to log it on.' });
// Both sides are sets: the schemas refuse a repeated day.
const sameDays = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(day => b.includes(day));

export function healthFoodReviewTool(nutrition: InternalNutrition, now: () => number = Date.now, lookup?: HealthFoodLookup,
  offerModel?: ApprovalModelPort): JarvisTool {
  return {
    name: 'health_food_review',
    description: 'Estimate food from text, voice or photos with log_estimate, confirm a pending estimate, or edit and delete logged meals. For edits or deletions, find the row using health_nutrition_history get_nutrition_history or its recent receipt. Supply mealName plus estimated calories/macros or referenceComponents. Use food.mealDate for any requested Copenhagen day and food.occurredAt for a stated time. When revising a pending estimate, carry forward its food.mealDate or food.occurredAt unless Dan changes the day or time. Show the assumed portion, nutrients and date, ask whether to save, and wait. When Dan agrees in his own words to an estimate already shown, even in plain chat, call confirm_estimate immediately. He can set the meal, day or time in the same reply. If Dan asks to save on several days, call confirm_estimate once with mealDates listing exactly those days. Use confirm_estimate for a decline too. If he changes the portion, show a revised estimate and wait again. Report a save only on a committed receipt. For nutrition questions, answer without logging. Clear labels and saved favourites go directly through health_food. To correct or remove a logged meal, use the matching non-deleted row idempotency_key and revision as idempotencyKey and expectedRevision. For correct pass only requested changes. If several meals match, ask which one.',
    inputSchema: foodReviewInputSchema,
    bodyLimit: 96 * 1024,
    sensitive: true,
    denyOnPhone: true,
    execute: async (raw, request, signal) => {
      signal = AbortSignal.any([signal, AbortSignal.timeout(3 * 60_000)]);
      const owner = resolveHealthOwner(request);
      if (request.healthConnectorPrincipal) throw new ToolRefusal('Use the separate nutrition connector boundary for external clients.');
      if (isPiWake(request)) throw new ToolRefusal('Food review requires a current owner chat or voice turn, not a background wake.');
      signal.throwIfAborted();
      const parsed = foodReviewSchema.safeParse(raw);
      if (!parsed.success) throw new ToolRefusal('Send change with operation log_estimate (food: mealName plus energyKcal or referenceComponents), lookup_components (components), confirm_estimate (optional mealDates), correct (idempotencyKey, expectedRevision, changes) or delete (idempotencyKey, expectedRevision), and no other field.');
      const change = structuredClone(parsed.data.change);
      const interactivePi = isInteractivePiTurn(request);
      const mealDates = 'mealDates' in change ? change.mealDates : undefined;
      if (mealDates && !interactivePi) {
        throw new ToolRefusal('Only the current chat or voice turn can choose the days. Nothing was saved.');
      }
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
      let revisedOccurrence: string | undefined;
      let foodRequest: 'new' | 'revised' | undefined;
      const onRequestedDay = (meal: MealInput, days: readonly string[] | undefined) =>
        !days || days.includes(meal.mealDate) ? meal : mealOnDate(meal, days[0]!);
      // `saved` are the days just written. A replay reads them back, so a retry reports them all without naming them again.
      const approvedReceipt = async (store: ReturnType<InternalNutrition>, meal: MealInput, row: Record<string, unknown>,
        saved?: readonly string[]) => {
        let days = saved;
        if (!days) {
          const { rows } = await store.history({ limit: 100, after: { createdAt: String(row.created_at), id: '0' } }, signal);
          const copies = rows.flatMap(entry => {
            const day = String(projectNutritionRecord(entry, 'history').meal_date);
            return entry.idempotency_key === mealCopyKey(meal.idempotencyKey, day) ? [day] : [];
          }).sort();
          days = [...new Set([...copies, ...mealDates ?? []])];
        }
        const origin = meal.provenance.jarvisIntake as { sourceFingerprint: string; operation: string; proposalFingerprint?: string };
        const receipt = (saved: Record<string, unknown>, key: string) =>
          foodReceipt(saved, key, origin.sourceFingerprint, origin.operation, origin.proposalFingerprint);
        const first = receipt(row, meal.idempotencyKey);
        const receipts = [first];
        const notSaved: string[] = [];
        for (const day of [...days].sort()) {
          if (day === first.record.meal_date) continue;
          const idempotencyKey = mealCopyKey(meal.idempotencyKey, day);
          const copy = await store.intake(idempotencyKey, signal);
          if (copy) receipts.push(receipt(copy, idempotencyKey));
          else notSaved.push(day);
        }
        if (receipts.length === 1 && !notSaved.length) return first;
        return { ...first, ...(receipts.length > 1 ? { records: receipts.map(entry => entry.record) } : {}),
          ...(notSaved.length ? { notSaved } : {}),
          presentation: [...receipts.map(entry => entry.presentation),
            ...(notSaved.length ? [`Not logged: ${notSaved.join(', ')}.`] : [])].join('\n\n') };
      };
      const readReply = async (draft: Awaited<ReturnType<ReturnType<InternalNutrition>['pendingEstimate']>>, energyKcal?: number) => {
        const conversation = request.server.conversationStore!;
        const [later, history] = await Promise.all([
          conversation.getDanMessagesAfter({ sessionId: source.sessionId, after: source.id, limit: 1 }),
          conversation.getHistory({ sessionId: source.sessionId, before: source.id, limit: 16, omitBlocks: true }),
        ]);
        if (later.length) throw new ToolRefusal('A newer owner message superseded this food reply.');
        if (energyKcal !== undefined && !showsEnergy(history.messages, energyKcal)) return null;
        const describePhoto = async (attachmentId: string) => {
          try {
            const file = await request.server.conversationAttachments?.read(owner, attachmentId);
            return file?.status === 'ready' ? file.content : null;
          } catch {
            signal.throwIfAborted();
            return null;
          }
        };
        const turnLogged = async (turn: ConversationMessage) =>
          !!await nutrition(request).intake(foodMessageIdentity(owner, turn).key, signal);
        const answer = await resolveFoodOffer({ source, history: history.messages, draft, model: offerModel, describePhoto, turnLogged }, signal);
        return { history: history.messages, answer };
      };
      const saveApproved = async (store: ReturnType<InternalNutrition>, channel: string,
        draft: Awaited<ReturnType<typeof store.pendingEstimate>>, history: NonNullable<Awaited<ReturnType<typeof readReply>>>['history'],
        answer: Extract<FoodOfferResolution, { status: 'approved' }>, days: readonly string[]) => {
        const offer = history.find(message => message.role === 'jarvis' && message.id === answer.offerMessageId);
        let evidence: EstimateResolutionEvidence;
        if (draft && answer.origin === 'draft') {
          evidence = { expectedMeal: draft.meal, scheduledMeal: onRequestedDay({ ...draft.meal, mealType: answer.food.mealType,
            occurredAt: answer.food.occurredAt, mealDate: dayKey(new Date(answer.food.occurredAt)) }, days) };
        } else if (offer && answer.origin === 'conversation') {
          const identity = foodMessageIdentity(owner, offer);
          const recovered = prepareMeal({ ...answer.food, id: identity.id, idempotencyKey: identity.key,
            captureMethod: channel === 'voice' ? 'voice' : 'text', confidence: 'estimate', components: [],
            provenance: { source: 'conversation-estimate', jarvisIntake: { sourceMessageId: offer.id,
              sourceFingerprint: identity.sourceFingerprint, operation: 'log_estimate' } } }, new Date(now()).toISOString());
          evidence = { expectedMeal: recovered, scheduledMeal: onRequestedDay(recovered, days), conversationOffer: offer,
            ...(draft ? { supersededDraftId: draft.messageId } : {}) };
        } else throw new ToolRefusal('The previously shown food estimate is unavailable.');
        const row = await store.resolveEstimate(source.sessionId, answer.offerMessageId, source.id, 'approve', signal, evidence, days);
        if (!row) throw new ToolFailure('The approved food log receipt is unavailable.');
        return approvedReceipt(store, evidence.expectedMeal, row, days);
      };
      // Dan already saw this estimate and is asking to log it, so save it instead of asking him to approve it again.
      // Null means there is nothing shown and approved to save, so PI's estimate is only proposed.
      const saveShownEstimate = async (store: ReturnType<InternalNutrition>, channel: string, meal: MealInput,
        draft: Awaited<ReturnType<typeof store.pendingEstimate>>, namedDay: string | undefined) => {
        if (draft?.decision || draft?.messageId === source.id) return null;
        try {
          // The reply is read only when PI restates numbers Jarvis showed, so a new estimate costs no model call.
          const reading = await readReply(draft, meal.energyKcal);
          if (!reading) return null;
          const { history, answer } = reading;
          if (answer.status !== 'approved' || !sameEstimate(meal, answer.food)) return null;
          const estimateDay = dayKey(new Date(answer.food.occurredAt));
          const requested = answer.requestedDates.length ? answer.requestedDates : [estimateDay];
          // PI may leave the days out, but any it passes must agree with what the reading found in Dan's words.
          if (mealDates && !sameDays(mealDates, requested) || namedDay && !requested.includes(namedDay)) return unconfirmedDays();
          return await saveApproved(store, channel, draft, history,
            { ...answer, food: { ...answer.food, mealType: answer.food.mealType ?? meal.mealType ?? null } }, mealDates ?? requested);
        } catch (error) {
          if (error instanceof ToolRefusal) return null;
          throw error;
        }
      };
      if (offerModel && (change.operation === 'confirm_estimate' || (!interactivePi && change.operation === 'log_estimate'))) {
        const session = await activeFoodSession(request, source, signal, now());
        const store = nutrition(request);
        const draft = await store.pendingEstimate(source.sessionId, source.id, signal);
        if (draft?.decision) {
          // A replay returns what this reply already saved; it never adds days.
          const row = await store.resolveEstimate(source.sessionId, draft.messageId, source.id, draft.decision, signal);
          if (!row) {
            return draft.decision === 'approve'
              ? {
                status: 'stale',
                intakeLogged: false,
                reason: 'The food estimate is no longer pending.',
                presentation: 'Meal not logged. That food estimate is no longer pending.',
              }
              : { status: 'declined', intakeLogged: false, presentation: 'Meal not logged. The estimate was declined.' };
          }
          return approvedReceipt(store, draft.meal, row);
        }
        if (draft?.messageId !== source.id) {
          const { history, answer } = (await readReply(draft))!;
          if (answer.status === 'unavailable') throw new ToolFailure('Food estimate interpretation is temporarily unavailable. Retry with this same owner reply.');
          if (answer.status === 'revised' || answer.status === 'new') foodRequest = answer.status;
          if (answer.status === 'declined') {
            if (draft) await store.resolveEstimate(source.sessionId, draft.messageId, source.id, 'decline', signal);
            return { status: 'declined', intakeLogged: false, presentation: 'Meal not logged. The estimate was declined.' };
          }
          if (answer.status === 'approved') {
            // The days are the ones the reply reading found in Dan's words. Days PI passes must be exactly those.
            const requested = answer.requestedDates.length ? answer.requestedDates : [dayKey(new Date(answer.food.occurredAt))];
            if (mealDates && !sameDays(mealDates, requested)) return unconfirmedDays();
            return saveApproved(store, session.channel, draft, history, answer, mealDates ?? requested);
          }
          if (answer.status === 'revised') {
            revisedOccurrence = draft?.meal.occurredAt;
            if (change.operation === 'confirm_estimate') return {
              status: 'needs_revised_estimate',
              intakeLogged: false,
              presentation: 'Meal not logged. Propose a revised estimate and ask to confirm.',
              next: 'Use log_estimate with the requested new portion or food, then show the revised quantities.',
            };
          }
          if (answer.status === 'unanswered') return {
            status: 'needs_clarification',
            intakeLogged: false,
            presentation: 'Meal not logged. Clarify the estimate before logging.',
            next: 'Answer the owner’s question or clarify the estimate in context.',
          };
          if (change.operation === 'confirm_estimate') return {
            status: 'needs_estimate',
            intakeLogged: false,
            presentation: 'Meal not logged. Propose a new estimate and ask to confirm.',
            next: 'Use log_estimate for a new food estimate and show the quantities.',
          };
        } else if (change.operation === 'confirm_estimate') {
          return { status: 'awaiting_confirmation', intakeLogged: false, presentation: `Estimated ${draft.meal.mealName}\n${nutritionSummary(draft.meal)}\nSave this estimate?` };
        }
      } else if (change.operation === 'confirm_estimate') {
        await activeFoodSession(request, source, signal, now());
        const store = nutrition(request);
        const draft = await store.pendingEstimate(source.sessionId, source.id, signal);
        if (!draft || BigInt(source.id) <= BigInt(draft.messageId) || source.at < draft.proposedAt) {
          throw new ToolRefusal('No food estimate was pending when this reply was sent.');
        }
        const meal = draft.meal;
        let verdict = draft.decision;
        if (!verdict) {
          // This decider only answers yes or no, so it cannot verify any day but the estimate's own.
          if (mealDates && (mealDates.length !== 1 || mealDates[0] !== meal.mealDate)) return unconfirmedDays();
          const conversation = request.server.conversationStore!;
          const [later, history] = await Promise.all([
            conversation.getDanMessagesAfter({ sessionId: source.sessionId, after: source.id, limit: 1 }),
            conversation.getHistory({ sessionId: source.sessionId, before: source.id, limit: 16, omitBlocks: true }),
          ]);
          if (later.length) throw new ToolRefusal('A newer owner message superseded this food approval.');
          const between = history.messages.filter(message => message.sessionId === source.sessionId &&
            BigInt(message.id) > BigInt(draft.messageId) && BigInt(message.id) < BigInt(source.id));
          const excerpts = between.slice(-16).map(message => {
            const text = message.text.length <= 500 ? message.text : message.text.slice(0, 200) + ' ... ' + message.text.slice(-295);
            return message.role + ': ' + text;
          });
          if (history.nextCursor && BigInt(history.nextCursor) > BigInt(draft.messageId)) {
            excerpts.unshift('Earlier messages since the proposal were omitted.');
          }
          const conversationContext = excerpts.join('\n');
          const answer = await approvalDeciderFor(request)({ family: 'food', reply: source.text, sessionId: source.sessionId,
            messageId: source.id, actionKey: meal.idempotencyKey,
            summary: `${meal.mealName} · ${meal.mealDate}\n${nutritionSummary(meal)}`,
            ...(conversationContext ? { conversationContext } : {}),
          }, signal);
          if (answer !== 'approve' && answer !== 'decline') {
            return { status: 'needs_clarification', intakeLogged: false, presentation: 'Meal not logged. Clarify whether to save the estimate.' };
          }
          verdict = answer;
        }
        const row = await store.resolveEstimate(source.sessionId, draft.messageId, source.id, verdict, signal);
        if (row === null) {
          return verdict === 'approve'
            ? {
              status: 'stale',
              intakeLogged: false,
              reason: 'The food estimate is no longer pending.',
              presentation: 'Meal not logged. That food estimate is no longer pending.',
            }
            : { status: 'declined', intakeLogged: false, presentation: 'Meal not logged. The estimate was declined.' };
        }
        return approvedReceipt(store, meal, row);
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
      const session = await activeFoodSession(request, source, signal, now());
      const captureMethod = identity.hasPhoto
        ? session.channel === 'voice' ? 'mixed' : 'photo'
        : session.channel === 'voice' ? 'voice' : 'text';
      let previousOccurrence = revisedOccurrence;
      if (change.operation === 'log_estimate') {
        if (interactivePi && !source.text.trim() && !identity.hasPhoto) throw foodRequestRefusal();
        if (!interactivePi) {
          const command = explicitFoodCommand(source.text);
          const prior = await store.pendingEstimate(source.sessionId, source.id, signal, true);
          const candidate = (previous?: string) => {
            const occurredAt = mealOccurrence(source.text, source.at, change.food.mealDate, change.food.occurredAt, previous);
            return { operation: 'log_estimate', mealName: change.food.mealName, mealDate: dayKey(new Date(occurredAt)),
              occurredAt, ownerPhoto: identity.hasPhoto };
          };
          if (foodRequest !== 'new' && !previousOccurrence && prior && prior.decision !== 'approve' && BigInt(prior.messageId) < BigInt(source.id)) {
            const revision = await ownerRequestedFood(request, source, { ...candidate(prior.meal.occurredAt),
              verify: 'Only approve a request to revise this pending estimate. A new meal is a separate request.',
              pendingEstimate: { mealName: prior.meal.mealName, mealDate: prior.meal.mealDate, occurredAt: prior.meal.occurredAt },
            }, signal);
            if (revision) previousOccurrence = prior.meal.occurredAt;
          }
          if (!foodRequest && !command && !previousOccurrence && !await ownerRequestedFood(request, source, candidate(), signal)) throw foodRequestRefusal();
        }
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
        const occurredAt = mealOccurrence(source.text, source.at, mealDate, food.occurredAt, previousOccurrence);
        if (referenceComponents) {
          const fallback = {
            status: 'needs_estimate',
            intakeLogged: false,
            presentation: 'Meal not logged. Estimate the totals from the description and photos, then ask to confirm.',
            next: 'Use the available description and photos to estimate totals for the portion. Retry log_estimate with those numbers and ask Dan to confirm.',
          };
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

        // A day or time of his own that PI passed with the food.
        const namedDay = (mealDate ?? food.occurredAt) ? after.mealDate : undefined;
        after = onRequestedDay(after, mealDates);
        const draft = await store.pendingEstimate(source.sessionId, source.id, signal);
        if (draft?.decision === 'approve') {
          // This message already saved an estimate. A retry reports it and never writes other or changed food.
          if (!sameEstimate(after, draft.meal)) throw new ToolRefusal(oneIntakePerMessage);
          const row = await store.resolveEstimate(source.sessionId, draft.messageId, source.id, 'approve', signal);
          if (!row) throw new ToolFailure('The approved food log receipt is unavailable.');
          return approvedReceipt(store, draft.meal, row);
        }
        if (interactivePi && offerModel) {
          const saved = await saveShownEstimate(store, session.channel, after, draft, namedDay);
          if (saved) return saved;
        }
        return proposeFoodEstimate(store, source, after, signal);
      }
      after = change.operation === 'correct' ? reviewedCorrection(before!, change.changes, origin, requestTime) : null;
      const service = request.server.ownerInteractions;
      if (!service) throw new ToolRefusal('Action execution is unavailable. No food was changed.');
      const summary = `${change.operation === 'delete' ? 'Delete' : 'Edit'} logged meal "${before!.meal_name}" (${before!.meal_date}).`;
      return service.runRequested(change.operation === 'delete' ? 'delete' : 'other', summary, async () => {
        operationSignal.throwIfAborted();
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
    },
  };
}
