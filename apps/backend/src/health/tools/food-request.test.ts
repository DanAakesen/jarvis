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

interface PiMessage {
  id: string;
  sessionId: string;
  role: 'dan' | 'jarvis';
  text: string;
  at: Date;
  attachments?: { id: string; name: string; contentType: string; size: number }[];
}

function piTurn(
  channel: 'chat' | 'voice' | 'phone',
  text: string,
  options: {
    jarvisPi?: 'turn' | 'wake';
    attachments?: PiMessage['attachments'];
    endedAt?: string | null;
    healthConnector?: boolean;
    principalObjectId?: string;
    useAgentPrincipal?: boolean;
    approvalModel?: ApprovalModelPort;
    offerModel?: ApprovalModelPort;
    attachmentDescriptions?: Readonly<Record<string, { status: 'uploaded' | 'ready' | 'failed'; content: string }>>;
  } = {},
) {
  let submitted = new Date('2026-12-01T22:58:00Z');
  const messages: PiMessage[] = [{
    id: '1', sessionId: '4', role: 'dan', text, at: submitted,
    ...(options.attachments ? { attachments: options.attachments } : {}),
  }];
  const publish = vi.fn();
  const nutrition = new FakeNutrition({ owner } as never, { publish } as never, () => submitted.toISOString());
  nutrition.seedFavorite({
    id: 'fav-oatmeal',
    name: 'Oatmeal with berries',
    aliases: ['oatmeal', 'havregrød'],
    meal: 'Oatmeal with berries',
    type: 'breakfast',
    energyKcal: 420,
    proteinGrams: 16,
  });
  const throwingModel = vi.fn(async () => { throw new Error('second model must not be called'); });
  const approvalModel = options.approvalModel ?? throwingModel;
  const offerModel = options.offerModel ?? throwingModel;
  const requestFor = (id: string, override: { jarvisPi?: 'turn' | 'wake' } = {}) => ({
    ...(options.useAgentPrincipal === false ? {} : { agentPrincipal: { kind: 'jarvis-agent' } }),
    ...(options.principalObjectId ? { principal: { objectId: options.principalObjectId } } : {}),
    ...(options.healthConnector ? { healthConnectorPrincipal: { ownerObjectId: owner, clientId: 'ext' } } : {}),
    jarvisPi: override.jarvisPi ?? options.jarvisPi ?? 'turn',
    headers: { 'x-jarvis-message-id': id },
    server: {
      ownerObjectId: owner,
      approvalInterpreter: createApprovalInterpreter({ model: approvalModel }),
      conversationStore: {
        getHistory: async ({ before }: { before: string }) => ({ messages: messages.filter(m => +m.id < +before) }),
        getSession: async () => ({ id: '4', channel, endedAt: options.endedAt ?? null }),
        getDanMessagesAfter: async () => [],
      },
      ...(options.attachmentDescriptions ? {
        conversationAttachments: {
          read: async (requestedOwner: string, attachmentId: string) => {
            if (requestedOwner !== owner) return null;
            const entry = options.attachmentDescriptions?.[attachmentId];
            if (!entry) return null;
            return {
              id: attachmentId, name: 'photo.jpg', contentType: 'image/jpeg', size: 1200,
              status: entry.status, content: entry.content, offset: 0, nextOffset: null,
            };
          },
        },
      } : {}),
    },
  } as unknown as FastifyRequest);
  const next = (words: string, role: 'dan' | 'jarvis' = 'dan', stepMinutes = 4, attachments?: PiMessage['attachments']) => {
    submitted = new Date(submitted.getTime() + stepMinutes * 60_000);
    const id = String(messages.length + 1);
    messages.push({ id, sessionId: '4', role, text: words, at: submitted, ...(attachments ? { attachments } : {}) });
    return requestFor(id);
  };
  return {
    request: requestFor('1'),
    requestFor,
    next,
    approvalModel,
    offerModel,
    publish,
    nutrition,
    direct: healthFoodTool(() => nutrition, () => submitted.getTime()),
    review: healthFoodReviewTool(() => nutrition, () => submitted.getTime(), undefined, offerModel),
  };
}

describe('interactive owner PI ordinary food actions without second-model re-interpretation', () => {
  it.each([
    { channel: 'chat' as const, text: 'I had my usual morning oatmeal today', favoriteName: 'oatmeal' },
    { channel: 'voice' as const, text: 'Jeg fik min sædvanlige havregrød i morges', favoriteName: 'havregrød' },
  ])('logs a verified favourite in %s without calling a second model and replays duplicates once', async ({ channel, text, favoriteName }) => {
    const { request, approvalModel, offerModel, publish, direct } = piTurn(channel, text);
    const first = await direct.execute({ operation: 'log_favorite', favoriteName, mealDate: '2026-12-01' }, request, signal);
    const replay = await direct.execute({ operation: 'log_favorite', favoriteName, mealDate: '2026-12-01' }, request, signal);
    expect(first).toMatchObject({ status: 'committed', record: { meal_name: 'Oatmeal with berries', energy_kcal: 420, meal_date: '2026-12-01' } });
    expect(replay).toMatchObject({ status: 'committed', record: { id: (first as { record: { id: string } }).record.id } });
    expect(approvalModel).not.toHaveBeenCalled();
    expect(offerModel).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('refuses unknown favourites and keeps non-accurate favourites behind estimate confirmation', async () => {
    const { request, next, approvalModel, publish, direct, nutrition } = piTurn('chat', 'Put my mystery shake in the diary');
    expect(await direct.execute({ operation: 'log_favorite', favoriteName: 'mystery shake' }, request, signal))
      .toMatchObject({ status: 'needs_label_or_estimate', intakeLogged: false });

    await nutrition.favorite({
      id: '33333333-3333-4333-8333-333333333331',
      name: 'Cafe sandwich',
      aliases: [],
      expectedRevision: 0n,
      definition: {
        mealName: 'Cafe sandwich', mealType: 'lunch', components: [],
        energyKcal: 540, proteinGrams: 24, carbohydratesGrams: null, fatGrams: null, fiberGrams: null,
        confidence: 'estimate', provenance: { energyKcal: { source: 'model-estimate', unit: 'kcal' } },
      },
    }, { intent: 'save-favorite', explicit: true, estimateAccepted: true }, signal);
    publish.mockClear();

    const estTurn = next('Had my cafe sandwich for lunch');
    expect(await direct.execute({ operation: 'log_favorite', favoriteName: 'Cafe sandwich' }, estTurn, signal))
      .toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false, mealName: 'Cafe sandwich' });
    expect(approvalModel).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('logs genuine exact labels from a current photo, evidence-bound preceding photo follow-ups, and verbatim Danish/English text without a second model', async () => {
    const photo = [{ id: '33333333-3333-4333-8333-333333333332', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1200 }];
    const photoSession = piTurn('chat', 'Put this skyr in for breakfast', { attachments: photo });
    expect(await photoSession.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, photoSession.request, signal)).toMatchObject({
      status: 'committed',
      record: { meal_name: 'Skyr', energy_kcal: 130, protein_grams: 18, capture_method: 'photo' },
    });
    expect(photoSession.approvalModel).not.toHaveBeenCalled();

    const followUp = piTurn('chat', 'What is in this?', { attachments: photo });
    followUp.next('That skyr has 130 kcal and 18 g protein.', 'jarvis', 1);
    const daFollowUp = followUp.next('Fint, skriv den ind til morgenmad', 'dan', 2);
    expect(await followUp.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, daFollowUp, signal)).toMatchObject({
      status: 'committed',
      record: { meal_name: 'Skyr', energy_kcal: 130, protein_grams: 18, capture_method: 'photo' },
    });
    expect(followUp.approvalModel).not.toHaveBeenCalled();

    // Preserves bare "Log that" referencing a fresh photo even without cached attachment text or a Jarvis reply.
    const bareDeictic = piTurn('chat', 'What is in this?', { attachments: photo });
    expect(await bareDeictic.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, bareDeictic.next('Log that', 'dan', 2), signal)).toMatchObject({
      status: 'committed',
      record: { meal_name: 'Skyr', energy_kcal: 130, protein_grams: 18, capture_method: 'photo' },
    });
    expect(bareDeictic.approvalModel).not.toHaveBeenCalled();

    // Binds cached attachment vision description for per-100g scaling on a follow-up specifying consumed weight.
    const visionPhoto = piTurn('chat', 'Check this label', {
      attachments: photo,
      attachmentDescriptions: {
        [photo[0]!.id]: { status: 'ready', content: 'Arla Skyr. Per 100 g: 65 kcal, 11 g protein.' },
      },
    });
    expect(await visionPhoto.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 22 },
    }, visionPhoto.next('I ate 200 g of that', 'dan', 2), signal)).toMatchObject({
      status: 'committed',
      record: { meal_name: 'Skyr', energy_kcal: 130, protein_grams: 22, capture_method: 'photo' },
    });
    expect(visionPhoto.approvalModel).not.toHaveBeenCalled();

    const voiceText = piTurn('voice', 'Jeg fik en skyr til morgenmad, 130 kcal, 18 g protein og 0,5 g fedt');
    expect(await voiceText.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18, fatGrams: 0.5 },
    }, voiceText.request, signal)).toMatchObject({
      status: 'committed',
      record: { meal_name: 'Skyr', energy_kcal: 130, protein_grams: 18, fat_grams: 0.5, capture_method: 'voice' },
    });
    expect(voiceText.approvalModel).not.toHaveBeenCalled();
  });

  it('rejects ambiguous unrelated recent photos and stale preceding photos to estimates without a second intent call', async () => {
    const skyrPhoto = [{ id: '33333333-3333-4333-8333-333333333334', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1200 }];
    const receiptPhoto = [{ id: '33333333-3333-4333-8333-333333333335', name: 'receipt.jpg', contentType: 'image/jpeg', size: 1200 }];

    // Unrelated follow-up < 10 min after a food photo must not silently inherit the photo as exact evidence.
    const unrelatedAfterFood = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentDescriptions: {
        [skyrPhoto[0]!.id]: { status: 'ready', content: 'Arla Skyr: 130 kcal, 18 g protein.' },
      },
    });
    unrelatedAfterFood.next('That skyr has 130 kcal and 18 g protein.', 'jarvis', 1);
    expect(await unrelatedAfterFood.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Chicken sandwich', energyKcal: 650, proteinGrams: 35 },
    }, unrelatedAfterFood.next('I had a chicken sandwich for lunch', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(unrelatedAfterFood.approvalModel).not.toHaveBeenCalled();
    expect(unrelatedAfterFood.publish).not.toHaveBeenCalled();

    // Coincidental calorie match on a different named food must not bind the preceding Skyr photo.
    const coincidental = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentDescriptions: {
        [skyrPhoto[0]!.id]: { status: 'ready', content: 'Arla Skyr: 130 kcal, 18 g protein.' },
      },
    });
    coincidental.next('That skyr has 130 kcal and 18 g protein.', 'jarvis', 1);
    expect(await coincidental.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Banana', energyKcal: 130 },
    }, coincidental.next('I had a banana for a snack', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(coincidental.approvalModel).not.toHaveBeenCalled();

    // Unrelated non-food photo (receipt) cannot substantiate "Log that" with food numbers.
    const nonFood = piTurn('chat', 'Save this receipt', {
      attachments: receiptPhoto,
      attachmentDescriptions: {
        [receiptPhoto[0]!.id]: { status: 'ready', content: 'Netto grocery receipt total 87.50 DKK.' },
      },
    });
    expect(await nonFood.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Sandwich', energyKcal: 500 },
    }, nonFood.next('Log that', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(nonFood.approvalModel).not.toHaveBeenCalled();

    // Unrelated follow-up < 10 min after a photo with no stored description or Jarvis reply also fails closed.
    const noEvidenceUnrelated = piTurn('chat', 'Look at this', { attachments: skyrPhoto });
    expect(await noEvidenceUnrelated.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Chicken sandwich', energyKcal: 650 },
    }, noEvidenceUnrelated.next('I had a chicken sandwich for lunch', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(noEvidenceUnrelated.approvalModel).not.toHaveBeenCalled();

    // Stale preceding photo (> 10 min) routes to estimate without calling ownerRequestedFood.
    const stale = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentDescriptions: {
        [skyrPhoto[0]!.id]: { status: 'ready', content: 'Arla Skyr: 130 kcal, 18 g protein.' },
      },
    });
    stale.next('That skyr has 130 kcal and 18 g protein.', 'jarvis', 1);
    expect(await stale.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, stale.next('Log that', 'dan', 11), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(stale.approvalModel).not.toHaveBeenCalled();
    expect(stale.publish).not.toHaveBeenCalled();
  });

  it('deterministically validates per-serving multiplication, per-100g/ml scaling, and kJ conversion without a second intent call', async () => {
    const perServingDa = piTurn(
      'voice',
      'Jeg fik to yoghurter på 150 kcal og 10 g protein hver. De skal med i min maddagbog under sidste fredag klokken otte.',
    );
    expect(await perServingDa.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Yoghurts', energyKcal: 300, proteinGrams: 20 },
    }, perServingDa.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 300, protein_grams: 20, capture_method: 'voice' },
    });
    expect(perServingDa.approvalModel).not.toHaveBeenCalled();

    const perServingEn = piTurn('chat', 'Add 2 bars of 210 kcal and 20 g protein each to my diary');
    expect(await perServingEn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Protein bars', energyKcal: 420, proteinGrams: 40 },
    }, perServingEn.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 420, protein_grams: 40 },
    });
    expect(perServingEn.approvalModel).not.toHaveBeenCalled();

    const per100g = piTurn('chat', 'Jeg spiste 250 g skyr med 65 kcal og 11 g protein pr. 100 g');
    expect(await per100g.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 163, proteinGrams: 27.5 },
    }, per100g.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 163, protein_grams: 27.5 },
    });
    expect(per100g.approvalModel).not.toHaveBeenCalled();

    const per100ml = piTurn('chat', 'Drank a 500 ml bottle, 81 kcal and 9.6 g protein per 100 ml');
    expect(await per100ml.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Protein shake', energyKcal: 405, proteinGrams: 48 },
    }, per100ml.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 405, protein_grams: 48 },
    });
    expect(per100ml.approvalModel).not.toHaveBeenCalled();

    const kjDirect = piTurn('chat', 'My snack label says 840 kJ and 12 g protein');
    expect(await kjDirect.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Snack bar', energyKcal: 201, proteinGrams: 12 },
    }, kjDirect.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 201, protein_grams: 12 },
    });
    expect(kjDirect.approvalModel).not.toHaveBeenCalled();

    const kjPer100g = piTurn('voice', 'Jeg fik 250 g skyr, 272 kJ og 11 g protein pr. 100 g');
    expect(await kjPer100g.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 163, proteinGrams: 27.5 },
    }, kjPer100g.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 163, protein_grams: 27.5 },
    });
    expect(kjPer100g.approvalModel).not.toHaveBeenCalled();
  });

  it('blocks guessed figures, wrong arithmetic, unmentioned macros, and uncertain portions to estimates without a second model', async () => {
    const cases: readonly { text: string; label: { mealName: string; energyKcal: number; proteinGrams?: number }; attachments?: PiMessage['attachments'] }[] = [
      { text: 'I had a big burger for lunch', label: { mealName: 'Burger', energyKcal: 850 } },
      { text: 'I had a 200 kcal yoghurt', label: { mealName: 'Yoghurt', energyKcal: 200, proteinGrams: 15 } },
      { text: 'Jeg fik to yoghurter på 150 kcal og 10 g protein hver.', label: { mealName: 'Yoghurts', energyKcal: 450, proteinGrams: 20 } },
      { text: 'I had 2 bars of 150 kcal and 10 g protein each', label: { mealName: 'Bars', energyKcal: 300, proteinGrams: 10 } },
      { text: '250 g skyr, 65 kcal per 100 g', label: { mealName: 'Skyr', energyKcal: 260 } },
      { text: 'This yoghurt is 80 kcal per 100 g', label: { mealName: 'Yoghurt', energyKcal: 200 } },
      { text: 'Log 150 kcal per bar to my diary', label: { mealName: 'Bar', energyKcal: 300 } },
      { text: 'Label says 840 kJ', label: { mealName: 'Snack', energyKcal: 300 } },
      { text: 'I had about 250 g skyr, 65 kcal per 100 g', label: { mealName: 'Skyr', energyKcal: 163 } },
      {
        text: 'I drank roughly half of this bottle',
        label: { mealName: 'Shake', energyKcal: 210 },
        attachments: [{ id: '33333333-3333-4333-8333-333333333333', name: 'shake.jpg', contentType: 'image/jpeg', size: 900 }],
      },
    ];
    for (const item of cases) {
      const turn = piTurn('chat', item.text, item.attachments ? { attachments: item.attachments } : {});
      expect(await turn.direct.execute({ operation: 'log_exact', label: item.label }, turn.request, signal))
        .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(turn.approvalModel).not.toHaveBeenCalled();
      expect(turn.publish).not.toHaveBeenCalled();
    }
  });

  it('prepares non-committing estimates without a second model and still requires owner confirmation to save them', async () => {
    const confirmOffer = vi.fn(async () => JSON.stringify({
      status: 'approved', offerMessageId: '3', food: null, mealType: 'dinner', mealDate: null, localTime: null,
    }));
    const { request, next, approvalModel, publish, nutrition, review } = piTurn(
      'voice',
      'Jeg fik en skål suppe i går aftes',
      { offerModel: confirmOffer },
    );

    const staged = await review.execute({
      change: { operation: 'log_estimate', food: { mealName: 'Suppe', energyKcal: 320, occurredAt: '2026-12-01T19:30:00+01:00' } },
    }, request, signal);
    expect(staged).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false, mealName: 'Suppe' });
    expect(approvalModel).not.toHaveBeenCalled();
    expect(confirmOffer).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    // Even after a Jarvis reply exists, staging a revised estimate does not invoke offerModel or commit.
    next('Jeg estimerer 320 kcal for suppen. Skal jeg logge den?', 'jarvis', 1);
    const revisedTurn = next('Lad os sige halv portion i stedet', 'dan', 5);
    const revised = await review.execute({
      change: { operation: 'log_estimate', food: { mealName: 'Suppe', energyKcal: 160 } },
    }, revisedTurn, signal);
    expect(revised).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false, mealName: 'Suppe' });
    expect((await nutrition.pendingEstimate('4', '3', signal))?.meal)
      .toMatchObject({ energyKcal: 160, mealDate: '2026-12-01', occurredAt: '2026-12-01T18:30:00.000Z' });
    expect(approvalModel).not.toHaveBeenCalled();
    expect(confirmOffer).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    // Saving the estimate still requires explicit confirmation verified against the actual proposal.
    next('Halv portion er cirka 160 kcal. Skal jeg gemme den?', 'jarvis', 1);
    const confirmTurn = next('Ja, gem den til aftensmad', 'dan', 2);
    const saved = await review.execute({ change: { operation: 'confirm_estimate' } }, confirmTurn, signal);
    expect(saved).toMatchObject({ status: 'committed', record: { meal_name: 'Suppe', energy_kcal: 160, meal_type: 'dinner' } });
    expect(confirmOffer).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('refuses background wakes, external connectors, phone sessions, ended sessions, and unauthorized callers', async () => {
    const wake = piTurn('chat', 'Log my oatmeal', { jarvisPi: 'wake' });
    await expect(wake.direct.execute({ operation: 'log_favorite', favoriteName: 'oatmeal' }, wake.request, signal)).rejects.toThrow(/background wake/u);
    await expect(wake.review.execute({ change: { operation: 'log_estimate', food: { mealName: 'Oatmeal', energyKcal: 400 } } }, wake.request, signal)).rejects.toThrow(/background wake/u);

    const connector = piTurn('chat', 'Log my oatmeal', { healthConnector: true });
    await expect(connector.direct.execute({ operation: 'log_favorite', favoriteName: 'oatmeal' }, connector.request, signal)).rejects.toThrow(/connector|Authentication denied/u);

    const phone = piTurn('phone', 'Log my oatmeal');
    await expect(phone.direct.execute({ operation: 'log_favorite', favoriteName: 'oatmeal' }, phone.request, signal)).rejects.toThrow(/chat or voice/u);

    const ended = piTurn('chat', 'Log my oatmeal', { endedAt: '2026-12-01T22:59:00Z' });
    await expect(ended.direct.execute({ operation: 'log_favorite', favoriteName: 'oatmeal' }, ended.request, signal)).rejects.toThrow(/active/u);

    const otherUser = piTurn('chat', 'Log my oatmeal', { useAgentPrincipal: false, principalObjectId: '22222222-2222-4222-8222-222222222222' });
    await expect(otherUser.direct.execute({ operation: 'log_favorite', favoriteName: 'oatmeal' }, otherUser.request, signal)).rejects.toThrow(/Authentication denied|owner/u);
  });
});
