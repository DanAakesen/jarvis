import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createApprovalInterpreter, type ApprovalModelPort, type ApprovalModelPrompt } from '../../core/approval-interpreter.js';
import { FakeNutrition } from '../../pi/conformance/groups/health-nutrition.testkit.js';
import { healthFoodTool } from './food.js';
import { healthFoodReviewTool } from './food-review.js';

const owner = '11111111-1111-4111-8111-111111111111';
const signal = new AbortController().signal;

function turn(channel: 'chat' | 'voice', text: string, approve: boolean | ((prompt: ApprovalModelPrompt) => boolean), offerModel?: ApprovalModelPort) {
  let submitted = new Date('2026-12-01T22:58:00Z');
  const messages = [{ id: '1', sessionId: '4', role: 'dan', text, at: submitted }];
  const publish = vi.fn();
  const nutrition = new FakeNutrition({ owner } as never, { publish } as never, () => submitted.toISOString());
  const model = vi.fn(async (prompt: ApprovalModelPrompt) => {
    const allowed = typeof approve === 'function' ? approve(prompt) : approve;
    return JSON.stringify({ verdict: allowed ? 'approve' : 'neither', confidence: 1 });
  });
  const requestFor = (id: string) => ({ agentPrincipal: { kind: 'jarvis-agent' }, headers: { 'x-jarvis-message-id': id },
    server: { ownerObjectId: owner, approvalInterpreter: createApprovalInterpreter({ model }), conversationStore: {
      getHistory: async ({ before }: { before: string }) => ({ messages: messages.filter(m => +m.id < +before) }), getSession: async () => ({ id: '4', channel, endedAt: null }),
      getDanMessagesAfter: async () => [],
    } } } as unknown as FastifyRequest);
  const next = (words: string, role = 'dan') => {
    submitted = new Date(submitted.getTime() + 4 * 60_000);
    const id = String(messages.length + 1);
    messages.push({ id, sessionId: '4', role, text: words, at: submitted });
    return requestFor(id);
  };
  return { request: requestFor('1'), next, model, publish, nutrition, direct: healthFoodTool(() => nutrition, () => submitted.getTime()),
    review: healthFoodReviewTool(() => nutrition, () => submitted.getTime(), undefined, offerModel) };
}

describe('food diary request meaning', () => {
  it.each(['log_estimate', 'confirm_estimate'])('commits an estimate already shown in chat from %s on the first natural acceptance', async operation => {
    const offerModel = vi.fn(async () => JSON.stringify({ status: 'approved', offerMessageId: '2', mealType: 'lunch',
      mealDate: '2026-12-02', localTime: null, food: { mealName: 'double smash burger',
        energyKcal: { value: 850, quote: '850 kcal' }, proteinGrams: { value: 45, quote: '45 g protein' },
        fatGrams: { value: 55, quote: '55 g fat' }, carbohydratesGrams: null, fiberGrams: null } }));
    const { next, review, publish } = turn('chat', 'What about the double smash burger without fries or mayo?', false, offerModel);
    next('I estimate 850 kcal, 45 g protein and 55 g fat for the double smash burger.', 'jarvis');
    const request = next('Sounds good, log it for lunch today');
    const change = operation === 'log_estimate' ? { operation, food: { mealName: 'burger', energyKcal: 900 } } : { operation };
    for (let retry = 0; retry < 2; retry++) {
      expect(await review.execute({ change }, request, signal)).toMatchObject({ status: 'committed',
        record: { meal_name: 'double smash burger', energy_kcal: 850, protein_grams: 45, fat_grams: 55,
          carbohydrates_grams: null, meal_type: 'lunch', meal_date: '2026-12-02' } });
    }
    expect(offerModel).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('saves the newer plain-chat burger offer on first acceptance when an older salad draft is unanswered', async () => {
    const model = vi.fn(async () => JSON.stringify({ status: 'approved', offerMessageId: '4', mealType: 'lunch',
      mealDate: null, localTime: null, food: { mealName: 'burger', energyKcal: { value: 850, quote: '850 kcal' },
        proteinGrams: null, fatGrams: null, carbohydratesGrams: null, fiberGrams: null } }));
    const { request, next, review, publish } = turn('chat', 'Log the salad', false, model);
    expect(await review.execute({ change: { operation: 'log_estimate', food: { mealName: 'Salad', energyKcal: 300 } } }, request, signal))
      .toMatchObject({ status: 'awaiting_confirmation' });
    next('I estimate 300 kcal for the salad.', 'jarvis');
    next('What about my burger?');
    next('I estimate 850 kcal for the burger.', 'jarvis');
    const reply = next('Sounds good, lunch works.');
    for (let retry = 0; retry < 2; retry++) {
      expect(await review.execute({ change: { operation: 'confirm_estimate' } }, reply, signal)).toMatchObject({
        status: 'committed', record: { meal_name: 'burger', energy_kcal: 850, meal_type: 'lunch' },
      });
    }
    expect(model).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('updates the approved schedule while committing the original draft once even if the second call supplies different numbers', async () => {
    const offerModel = vi.fn(async () => JSON.stringify({ status: 'approved', offerMessageId: '1', food: null,
      mealType: 'lunch', mealDate: '2026-12-01', localTime: null }));
    const { next, request, review, publish } = turn('voice', 'Log the soup', false, offerModel);
    const change = { operation: 'log_estimate', food: { mealName: 'Soup', energyKcal: 400 } };
    expect(await review.execute({ change }, request, signal)).toMatchObject({ status: 'awaiting_confirmation' });
    next('Soup is about 400 kcal; shall I log it?', 'jarvis');
    const acceptance = next('Yesterday for lunch, please, that works for me');
    expect(await review.execute({ change: { ...change, food: { ...change.food, energyKcal: 450 } } }, acceptance, signal))
      .toMatchObject({ status: 'committed', record: { energy_kcal: 400, meal_type: 'lunch', meal_date: '2026-12-01' } });
    expect(await review.execute({ change: { operation: 'confirm_estimate' } }, acceptance, signal)).toMatchObject({ status: 'committed' });
    expect(offerModel).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('keeps new food requests separate from old pending dates, then stops on a natural refusal', async () => {
    const model = vi.fn().mockResolvedValueOnce('{"status":"new"}').mockResolvedValueOnce('{"status":"declined"}');
    const { next, request, review, publish, nutrition } = turn('voice', 'Log the soup yesterday', false, model);
    const soup = { operation: 'log_estimate', food: { mealName: 'Soup', energyKcal: 400 } };
    expect(await review.execute({ change: soup }, request, signal)).toMatchObject({ status: 'awaiting_confirmation' });
    next('I estimate 400 kcal for the soup.', 'jarvis');
    const other = { operation: 'log_estimate', food: { mealName: 'Salad', energyKcal: 200 } };
    expect(await review.execute({ change: other }, next('Actually I would like to enter my salad.'), signal)).toMatchObject({ status: 'awaiting_confirmation' });
    expect((await nutrition.pendingEstimate('4', '3', signal))?.meal).toMatchObject({ mealName: 'Salad', mealDate: '2026-12-02' });
    expect(await review.execute({ change: { operation: 'confirm_estimate' } }, next('On second thought leave it out.'), signal))
      .toMatchObject({ status: 'declined', intakeLogged: false });
    expect(publish).not.toHaveBeenCalled();
  });
  it.each(['chat', 'voice'] as const)('uses verified natural phrasing and per-portion arithmetic in %s', async channel => {
    const source = 'Jeg fik to yoghurter på 150 kcal og 10 g protein hver. De skal med i min maddagbog under sidste fredag klokken otte.';
    const { request, model, publish, direct } = turn(channel, source, true);
    for (let retry = 0; retry < 2; retry++) {
      const result = await direct.execute({ operation: 'log_exact',
        label: { mealName: 'Yoghurts', energyKcal: 300, proteinGrams: 20 },
        mealDate: '2026-11-27', occurredAt: '2026-11-27T08:00:00+01:00' }, request, signal);
      expect(result).toMatchObject({ status: 'committed', record: { meal_date: '2026-11-27', energy_kcal: 300, protein_grams: 20 } });
    }
    expect(model).toHaveBeenCalledOnce();
    expect(model.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ user: expect.stringContaining(source) })]));
    expect(publish).toHaveBeenCalledOnce();
  });

  it.each(['log_exact', 'log_estimate'])('keeps informational requests out of both the ledger and drafts for %s', async operation => {
    const { request, model, publish, nutrition, direct, review } = turn('chat', 'What would be in a yoghurt like this? Just tell me.', false);
    const food = { mealName: 'Yoghurt', energyKcal: 120 };
    const call = operation === 'log_exact' ? direct.execute({ operation, label: food }, request, signal) :
      review.execute({ change: { operation, food } }, request, signal);
    await expect(call).rejects.toThrow();
    expect(model).toHaveBeenCalledTimes(operation === 'log_exact' ? 2 : 1);
    expect(await nutrition.pendingEstimate('4', '1', signal)).toBeNull();
    expect(publish).not.toHaveBeenCalled();
  });

  it('routes a natural diary request with an uncertain portion to an estimate', async () => {
    const { request, direct, review, publish } = turn('chat', 'That shake belongs in my diary too; I had maybe half.',
      prompt => prompt.user.includes('"operation":"log_estimate"'));
    const food = { mealName: 'Shake', energyKcal: 202 };
    expect(await direct.execute({ operation: 'log_exact', label: food }, request, signal)).toMatchObject({ status: 'needs_estimate' });
    expect(await review.execute({ change: { operation: 'log_estimate', food } }, request, signal))
      .toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false });
    expect(publish).not.toHaveBeenCalled();
  });

  it('retains the original dinner time and date when a portion is revised after Copenhagen midnight', async () => {
    const { request, next, model, nutrition, review, publish } = turn('voice', 'Log my soup', true);
    const stage = (source: FastifyRequest, energyKcal: number, when: { mealDate?: string; occurredAt?: string } = {}) =>
      review.execute({ change: { operation: 'log_estimate', food: { mealName: 'Soup', energyKcal, ...when } } }, source, signal);
    await stage(request, 300, { occurredAt: '2026-12-01T19:45:00+01:00' });
    await stage(next('A half portion would be closer'), 150);
    expect((await nutrition.pendingEstimate('4', '3', signal))?.meal)
      .toMatchObject({ energyKcal: 150, mealDate: '2026-12-01', occurredAt: '2026-12-01T18:45:00.000Z' });
    await stage(next('Put that dinner under last Sunday instead'), 150, { mealDate: '2026-11-29' });
    expect((await nutrition.pendingEstimate('4', '4', signal))?.meal)
      .toMatchObject({ energyKcal: 150, mealDate: '2026-11-29', occurredAt: '2026-11-29T18:45:00.000Z' });
    expect(model).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
  });

  it('stages an uncertain future meal requested without an imperative and preserves its selected day', async () => {
    const { request, model, publish, nutrition, review } = turn('voice', 'Those tacos belong in next Saturday’s diary; the serving was a guess.', true);
    const result = await review.execute({ change: { operation: 'log_estimate',
      food: { mealName: 'Tacos', mealDate: '2026-12-05', occurredAt: '2026-12-05T19:00:00+01:00', energyKcal: 460 } } }, request, signal);
    expect(result).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false });
    expect((await nutrition.pendingEstimate('4', '2', signal))?.meal).toMatchObject({ mealDate: '2026-12-05', occurredAt: '2026-12-05T18:00:00.000Z' });
    expect(model).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  });
});
