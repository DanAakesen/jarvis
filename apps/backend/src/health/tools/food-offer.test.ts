import { describe, expect, it, vi } from 'vitest';
import type { ApprovalModelPrompt } from '../../core/approval-interpreter.js';
import type { ConversationMessage } from '../../core/conversation-store.js';
import { prepareMeal } from '../nutrition/model.js';
import { resolveFoodOffer } from './food-offer.js';

const signal = new AbortController().signal;
function message(id: string, role: ConversationMessage['role'], text: string, at: string): ConversationMessage {
  return { id, role, text, at: new Date(at), sessionId: '4', model: null };
}
const original = message('1', 'dan', 'What would a double smash burger without fries or mayo come to?', '2026-11-30T22:52:00Z');
const offer = message('2', 'jarvis', 'About 850 kcal, 45 g protein and 55 g fat for the double smash burger.', '2026-11-30T22:52:02Z');
const reply = message('3', 'dan', 'Sounds good, log it for lunch today', '2026-11-30T23:15:00Z');
const food = { mealName: 'double smash burger', energyKcal: { value: 850, quote: '850 kcal' },
  proteinGrams: { value: 45, quote: '45 g protein' }, carbohydratesGrams: null,
  fatGrams: { value: 55, quote: '55 g fat' }, fiberGrams: null };
const accepted = { status: 'approved', offerMessageId: offer.id, food, mealType: 'lunch', mealDate: '2026-12-01', localTime: null };
const input = { source: reply, history: [original, offer] };

describe('conversational food offers', () => {
  it('binds the owner’s approval and lunch date to the exact earlier offer and its displayed totals', async () => {
    const model = vi.fn(async (p: ApprovalModelPrompt) => {
      expect(JSON.parse(p.user)).toMatchObject({ reply: { id: '3', text: reply.text, date: '2026-12-01' },
        history: [{ id: '1', date: '2026-11-30' }, { id: '2', text: offer.text }] });
      return JSON.stringify(accepted);
    });
    expect(await resolveFoodOffer({ ...input, model }, signal)).toEqual({ status: 'approved', origin: 'conversation', offerMessageId: '2',
      requestedDates: ['2026-12-01'], food: { mealName: 'double smash burger', mealType: 'lunch', occurredAt: '2026-12-01T22:52:00.000Z',
        energyKcal: 850, proteinGrams: 45, carbohydratesGrams: null, fatGrams: 55, fiberGrams: null } });
  });

  it('returns every day the reply asks for without moving the estimate to one of them', async () => {
    const result = await resolveFoodOffer({ ...input,
      model: async () => JSON.stringify({ ...accepted, mealDate: null, mealDates: ['2026-12-01', '2026-11-30'] }) }, signal);
    expect(result).toMatchObject({ status: 'approved', requestedDates: ['2026-12-01', '2026-11-30'],
      food: { occurredAt: original.at.toISOString() } });
  });

  it('preserves the original Copenhagen day through a later confirmation when no scheduling change was requested', async () => {
    const result = await resolveFoodOffer({ ...input, source: { ...reply, text: 'Det må du gerne 🫶' },
      model: async () => JSON.stringify({ ...accepted, mealType: null, mealDate: null }) }, signal);
    expect(result).toMatchObject({ status: 'approved', food: { mealType: null, occurredAt: original.at.toISOString() } });
  });

  it('uses the saved draft as the sole source of nutrition while allowing a different day and meal', async () => {
    const meal = prepareMeal({ id: 'burger', idempotencyKey: 'entry-burger', mealName: 'double smash burger', mealType: 'dinner',
      captureMethod: 'text', confidence: 'estimate', components: [], energyKcal: 851, fatGrams: 54,
      occurredAt: original.at.toISOString(), provenance: {} }, original.at.toISOString());
    const draft = { messageId: original.id, meal };
    const model = async () => JSON.stringify({ ...accepted, offerMessageId: draft.messageId, food: null, localTime: '12:30' });
    expect(await resolveFoodOffer({ ...input, model, draft }, signal)).toMatchObject({
      status: 'approved', origin: 'draft', offerMessageId: '1', food: {
        mealType: 'lunch', energyKcal: 851, fatGrams: 54, proteinGrams: null, occurredAt: '2026-12-01T11:30:00.000Z',
      },
    });
  });

  it.each([
    ['new', 'Could you also log my shake?'], ['revised', 'I had two patties more than that.'],
    ['declined', 'Leave that one out.'], ['unanswered', 'How much protein is that per patty?'],
  ])('propagates %s without returning a writable meal', async (status, text) => {
    const result = await resolveFoodOffer({ ...input, source: { ...reply, text }, model: async () => JSON.stringify({ status }) }, signal);
    expect(result).toEqual({ status });
  });

  it.each([
    { ...accepted, offerMessageId: original.id },
    { ...accepted, food: { ...food, proteinGrams: { value: 66, quote: '45 g protein' } } },
    { ...accepted, food: { ...food, energyKcal: { value: 50, quote: '50 kcal' } } },
    { ...accepted, food: { ...food, carbohydratesGrams: { value: 110, quote: '110 g carbs' } } },
    { ...accepted, food: { ...food, mealName: 'four portions' } },
    { ...accepted, mealDate: '2026-02-31' },
    { ...accepted, mealDate: null, mealDates: ['2026-11-30', '2026-11-30'] },
    { ...accepted, mealDates: ['2026-11-30', '2026-11-29'] },
  ])('rejects unsupported evidence or an invalid date', async output => {
    const result = await resolveFoodOffer({ ...input, model: async () => JSON.stringify(output) }, signal);
    expect(result).toEqual({ status: 'unanswered' });
  });

  it('accepts either message that shows the pending draft, but not a stale or unrelated one', async () => {
    const meal = prepareMeal({ id: 'burger', idempotencyKey: 'entry-burger', mealName: 'double smash burger', mealType: 'lunch',
      captureMethod: 'text', confidence: 'estimate', components: [], energyKcal: 850, proteinGrams: 45, fatGrams: 55,
      occurredAt: original.at.toISOString(), provenance: {} }, original.at.toISOString());
    const draft = { messageId: '3', meal };
    const shown = message('4', 'jarvis', 'Double smash burger: 850 kcal. Save this estimate?', '2026-11-30T23:15:02Z');
    const yes = message('5', 'dan', 'Yes', '2026-11-30T23:16:00Z');
    const resolve = async (output: object, history = [original, offer, reply, shown]) => resolveFoodOffer({ source: yes, history, draft,
      model: async () => JSON.stringify({ ...accepted, mealType: null, mealDate: null, ...output }) }, signal);
    const approvedDraft = { status: 'approved', origin: 'draft', offerMessageId: '3', food: { energyKcal: 850, proteinGrams: 45 } };
    expect(await resolve({ offerMessageId: '2' })).toMatchObject(approvedDraft);
    expect(await resolve({ offerMessageId: '4', food: null })).toMatchObject(approvedDraft);
    const changed = { ...offer, text: 'About 900 kcal for the double smash burger.' };
    expect(await resolve({ offerMessageId: '2', food: { ...food, energyKcal: { value: 900, quote: '900 kcal' },
      proteinGrams: null, fatGrams: null } }, [original, changed, reply, shown])).toEqual({ status: 'unanswered' });
    expect(await resolve({ offerMessageId: '2', food: null })).toEqual({ status: 'unanswered' });
    // Without quantities, only the question Dan is directly answering counts.
    const recipe = message('41', 'jarvis', 'Want a recipe?', '2026-11-30T23:15:30Z');
    expect(await resolveFoodOffer({ source: { ...yes, id: '50' }, history: [original, offer, reply, shown, recipe], draft,
      model: async () => JSON.stringify({ ...accepted, offerMessageId: '4', food: null }) }, signal)).toEqual({ status: 'unanswered' });
  });

  it('reads quantities written with chat emphasis', async () => {
    const bold = { ...offer, text: 'About **850** kcal, **45** g protein and **55** g fat for the double smash burger.' };
    expect(await resolveFoodOffer({ source: reply, history: [original, bold], model: async () => JSON.stringify(accepted) }, signal))
      .toMatchObject({ status: 'approved', food: { energyKcal: 850, proteinGrams: 45, fatGrams: 55 } });
  });

  it('excludes foreign and later turns and avoids an extraction call when there was no prior offer', async () => {
    const model = vi.fn(async () => JSON.stringify(accepted));
    const result = await resolveFoodOffer({ ...input, model, history: [original, { ...offer, sessionId: '5' }, { ...offer, id: '4' }] }, signal);
    expect(result).toEqual({ status: 'no_offer' });
    expect(model).not.toHaveBeenCalled();
  });

  it('distinguishes a provider outage from an owner who has not answered', async () => {
    expect(await resolveFoodOffer({ ...input, model: async () => undefined }, signal)).toEqual({ status: 'unavailable' });
  });
});
