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
    attachmentReadError?: Error;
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
      ...(options.attachmentDescriptions || options.attachmentReadError ? {
        conversationAttachments: {
          read: async (requestedOwner: string, attachmentId: string) => {
            if (options.attachmentReadError) throw options.attachmentReadError;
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

  it('fails closed on unverified current or preceding photos, Jarvis replies, generic vision prose, and attachment errors, while keeping owner-stated exact numbers working', async () => {
    const skyrPhoto = [{ id: '33333333-3333-4333-8333-333333333332', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1200 }];
    const platePhoto = [{ id: '33333333-3333-4333-8333-333333333334', name: 'plate.jpg', contentType: 'image/jpeg', size: 1200 }];
    const receiptPhoto = [{ id: '33333333-3333-4333-8333-333333333335', name: 'receipt.jpg', contentType: 'image/jpeg', size: 1200 }];

    // Current photo alone (no owner-stated exact numbers) cannot bypass exact validation.
    const currentPhotoOnly = piTurn('chat', 'Put this skyr in for breakfast', { attachments: skyrPhoto });
    expect(await currentPhotoOnly.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, currentPhotoOnly.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(currentPhotoOnly.approvalModel).not.toHaveBeenCalled();
    expect(currentPhotoOnly.publish).not.toHaveBeenCalled();

    // Jarvis reply ("around 520 kcal") on a plate photo followed by "Log it" is NEVER ground truth.
    const jarvisEstimateReply = piTurn('chat', 'What is on my plate?', { attachments: platePhoto });
    jarvisEstimateReply.next('That looks like around 520 kcal and 32 g protein.', 'jarvis', 1);
    expect(await jarvisEstimateReply.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Pasta plate', energyKcal: 520, proteinGrams: 32 },
    }, jarvisEstimateReply.next('Log it', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(jarvisEstimateReply.approvalModel).not.toHaveBeenCalled();

    // Generic screen-summary attachment prose is not verified structured label extraction.
    const genericProse = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentDescriptions: {
        [skyrPhoto[0]!.id]: { status: 'ready', content: 'Arla Skyr: 130 kcal, 18 g protein.' },
      },
    });
    genericProse.next('That skyr has 130 kcal and 18 g protein.', 'jarvis', 1);
    expect(await genericProse.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, genericProse.next('Fint, skriv den ind til morgenmad', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(genericProse.approvalModel).not.toHaveBeenCalled();

    // Missing attachment store + "Log that" escape is removed.
    const bareDeictic = piTurn('chat', 'What is in this?', { attachments: skyrPhoto });
    expect(await bareDeictic.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, bareDeictic.next('Log that', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(bareDeictic.approvalModel).not.toHaveBeenCalled();

    // Receipt photo, unrelated food with coincidental calories, and stale/future photos all fail closed.
    const receipt = piTurn('chat', 'Save this receipt', {
      attachments: receiptPhoto,
      attachmentDescriptions: { [receiptPhoto[0]!.id]: { status: 'ready', content: 'Netto receipt 87.50 DKK.' } },
    });
    expect(await receipt.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Sandwich', energyKcal: 500 },
    }, receipt.next('Log that', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });

    const coincidental = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentDescriptions: { [skyrPhoto[0]!.id]: { status: 'ready', content: 'Arla Skyr: 130 kcal, 18 g protein.' } },
    });
    expect(await coincidental.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Banana', energyKcal: 130 },
    }, coincidental.next('I had a banana for a snack', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });

    const stale = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentDescriptions: { [skyrPhoto[0]!.id]: { status: 'ready', content: 'Arla Skyr: 130 kcal, 18 g protein.' } },
    });
    expect(await stale.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, stale.next('Log that', 'dan', 11), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });

    // Throwing attachment store and future-timestamped prior photo both fail closed cleanly.
    const throwingStore = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentReadError: new Error('blob store unavailable'),
    });
    expect(await throwingStore.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130 },
    }, throwingStore.next('Log that', 'dan', 2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });

    const futurePhoto = piTurn('chat', 'What is in this?', { attachments: skyrPhoto });
    expect(await futurePhoto.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130 },
    }, futurePhoto.next('Log that', 'dan', -2), signal))
      .toMatchObject({ status: 'needs_estimate', intakeLogged: false });

    // Pre-aborted signal is respected and never commits.
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled'));
    await expect(currentPhotoOnly.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130 },
    }, currentPhotoOnly.request, aborted.signal)).rejects.toThrow(/cancelled/u);

    // Owner-stated exact numbers stand on their own (with or without a photo) and commit as user-exact.
    const ownerNumbersWithPhoto = piTurn('chat', 'Log this skyr: 130 kcal, 18 g protein', { attachments: skyrPhoto });
    expect(await ownerNumbersWithPhoto.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18 },
    }, ownerNumbersWithPhoto.request, signal)).toMatchObject({
      status: 'committed',
      record: { meal_name: 'Skyr', energy_kcal: 130, protein_grams: 18, capture_method: 'text' },
    });
    expect(ownerNumbersWithPhoto.approvalModel).not.toHaveBeenCalled();

    const voiceText = piTurn('voice', 'Jeg fik en skyr til morgenmad, 130 kcal, 18 g protein og 0,5 g fedt');
    expect(await voiceText.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Skyr', energyKcal: 130, proteinGrams: 18, fatGrams: 0.5 },
    }, voiceText.request, signal)).toMatchObject({
      status: 'committed',
      record: { meal_name: 'Skyr', energy_kcal: 130, protein_grams: 18, fat_grams: 0.5, capture_method: 'voice' },
    });
    expect(voiceText.approvalModel).not.toHaveBeenCalled();

    // Unclear natural PI text on log_exact without label returns structured needs_label_or_estimate (not command-language refusal).
    const unclearNoLabel = piTurn('chat', 'I had something light for lunch');
    expect(await unclearNoLabel.direct.execute({ operation: 'log_exact' }, unclearNoLabel.request, signal))
      .toMatchObject({ status: 'needs_label_or_estimate', intakeLogged: false });
    expect(unclearNoLabel.approvalModel).not.toHaveBeenCalled();
  });

  it('deterministically validates structured basis for per-serving, per-100g/ml, kJ conversion, dual-column, and locale numbers without a second intent call', async () => {
    const perServingEn = piTurn('chat', 'Add 2 bars of 210 kcal and 20 g protein each to my diary');
    expect(await perServingEn.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Protein bars', energyKcal: 420, proteinGrams: 40,
        basis: { kind: 'per_serving', energy: 210, energyUnit: 'kcal', proteinGrams: 20, consumedQuantity: 2, consumedUnit: 'serving' },
      },
    }, perServingEn.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 420, protein_grams: 40 },
    });
    expect(perServingEn.approvalModel).not.toHaveBeenCalled();

    const perServingFraction = piTurn('chat', 'Ate 1/2 bar, 400 kcal per bar');
    expect(await perServingFraction.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Bar', energyKcal: 200,
        basis: { kind: 'per_serving', energy: 400, energyUnit: 'kcal', consumedQuantity: 0.5, consumedUnit: 'serving' },
      },
    }, perServingFraction.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 200 },
    });

    const per100g = piTurn('chat', 'Jeg spiste 250 g skyr med 65 kcal og 11 g protein pr. 100 g');
    expect(await per100g.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Skyr', energyKcal: 163, proteinGrams: 27.5,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, per100g.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 163, protein_grams: 27.5 },
    });
    expect(per100g.approvalModel).not.toHaveBeenCalled();

    const per100gKg = piTurn('chat', 'Log 0.250 kg skyr, 65 kcal per 100 g');
    expect(await per100gKg.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Skyr', energyKcal: 163,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 0.25, consumedUnit: 'kg' },
      },
    }, per100gKg.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 163 } });

    const per100ml = piTurn('chat', 'Drank a 500 ml bottle, 81 kcal and 9.6 g protein per 100 ml');
    expect(await per100ml.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Protein shake', energyKcal: 405, proteinGrams: 48,
        basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 500, consumedUnit: 'ml' },
      },
    }, per100ml.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 405, protein_grams: 48 },
    });

    const per100mlLitres = piTurn('chat', 'Drak 0,5 l juice, 42 kcal pr. 100 ml');
    expect(await per100mlLitres.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Juice', energyKcal: 210,
        basis: { kind: 'per_100ml', energy: 42, energyUnit: 'kcal', consumedQuantity: 0.5, consumedUnit: 'l' },
      },
    }, per100mlLitres.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 210 } });

    const kjDirect = piTurn('chat', 'My snack label says 840 kJ and 12 g protein');
    expect(await kjDirect.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Snack bar', energyKcal: 201, proteinGrams: 12 },
    }, kjDirect.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 201, protein_grams: 12 },
    });

    const kjPer100g = piTurn('voice', 'Jeg fik 250 g skyr, 272 kJ og 11 g protein pr. 100 g');
    expect(await kjPer100g.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Skyr', energyKcal: 163, proteinGrams: 27.5,
        basis: { kind: 'per_100g', energy: 272, energyUnit: 'kj', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, kjPer100g.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 163, protein_grams: 27.5, capture_method: 'voice' },
    });

    // Dual-column label with explicit 250 g eaten accepts only the consistent per-100g calculation.
    const dualColumn = piTurn('chat', '250 g skyr, 65 kcal and 11 g protein per 100 g, 130 kcal and 22 g protein per 200 g tub');
    expect(await dualColumn.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Skyr', energyKcal: 163, proteinGrams: 27.5,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, dualColumn.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 163, protein_grams: 27.5 },
    });

    // Locale thousands & decimal separators (1,200 kcal / 1.200 kcal / 1.200,5 kcal).
    const thousandsEn = piTurn('chat', 'Dinner box label: 1,200 kcal and 45 g protein');
    expect(await thousandsEn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Dinner box', energyKcal: 1200, proteinGrams: 45 },
    }, thousandsEn.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 1200, protein_grams: 45 } });

    const thousandsDa = piTurn('chat', 'Aftensmad: 1.200,5 kcal');
    expect(await thousandsDa.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Aftensmad', energyKcal: 1200.5 },
    }, thousandsDa.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 1200.5 } });
  });

  it('blocks heuristic traps, dual-column misuse, dimension mismatches, wrong math, and malformed numbers to estimates without a second model', async () => {
    const cases: readonly { text: string; label: Record<string, unknown> }[] = [
      // Guessed figures and unmentioned macros
      { text: 'I had a big burger for lunch', label: { mealName: 'Burger', energyKcal: 850 } },
      { text: 'I had a 200 kcal yoghurt', label: { mealName: 'Yoghurt', energyKcal: 200, proteinGrams: 15 } },
      // "meal 2" must never multiply 400 kcal -> 800 kcal
      { text: 'Log meal 2: 400 kcal', label: { mealName: 'Meal 2', energyKcal: 800 } },
      {
        text: 'Log meal 2: 400 kcal each',
        label: {
          mealName: 'Meal 2', energyKcal: 800,
          basis: { kind: 'per_serving', energy: 400, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' },
        },
      },
      // "half a sandwich, 200 kcal" must never double-halve to 100 kcal
      { text: 'half a sandwich, 200 kcal', label: { mealName: 'Half sandwich', energyKcal: 100 } },
      {
        text: 'half a sandwich, 200 kcal',
        label: {
          mealName: 'Half sandwich', energyKcal: 100,
          basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 0.5, consumedUnit: 'serving' },
        },
      },
      // Dual-column: 250 g eaten must NOT accept 65, 130, wrong column energy (130/100g -> 325), or wrong column macro (22/100g -> 55)
      { text: '250 g skyr, 65 kcal per 100 g and 130 kcal per 200 g tub', label: { mealName: 'Skyr', energyKcal: 65 } },
      { text: '250 g skyr, 65 kcal per 100 g and 130 kcal per 200 g tub', label: { mealName: 'Skyr', energyKcal: 130 } },
      {
        text: '250 g skyr, 65 kcal per 100 g and 130 kcal per 200 g tub',
        label: {
          mealName: 'Skyr', energyKcal: 130,
          basis: { kind: 'per_serving', energy: 130, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
        },
      },
      {
        text: '250 g skyr, 65 kcal per 100 g and 130 kcal per 200 g tub',
        label: {
          mealName: 'Skyr', energyKcal: 325,
          basis: { kind: 'per_100g', energy: 130, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g' },
        },
      },
      {
        text: '250 g skyr, 65 kcal and 11 g protein per 100 g, 130 kcal and 22 g protein per 200 g tub',
        label: {
          mealName: 'Skyr', energyKcal: 163, proteinGrams: 55,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 22, consumedQuantity: 250, consumedUnit: 'g' },
        },
      },
      // Explicit quantity cannot be ignored
      { text: '250 g skyr, 65 kcal per 100 g', label: { mealName: 'Skyr', energyKcal: 65 } },
      { text: '2 bars of 150 kcal each', label: { mealName: 'Bars', energyKcal: 150 } },
      // Dimension & unit mismatches
      {
        text: '250 ml milk, 65 kcal per 100 g',
        label: {
          mealName: 'Milk', energyKcal: 163,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'ml' },
        },
      },
      {
        text: 'Label says 840 kJ',
        label: {
          mealName: 'Snack', energyKcal: 840,
          basis: { kind: 'total', energy: 840, energyUnit: 'kcal' },
        },
      },
      // Wrong arithmetic, missing count, spelled-out word count without digits, malformed locale number, uncertain portion
      {
        text: 'I had 2 bars of 150 kcal and 10 g protein each',
        label: {
          mealName: 'Bars', energyKcal: 300, proteinGrams: 10,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', proteinGrams: 10, consumedQuantity: 2, consumedUnit: 'serving' },
        },
      },
      { text: 'Log 150 kcal per bar to my diary', label: { mealName: 'Bar', energyKcal: 300 } },
      {
        text: 'Jeg fik to yoghurter på 150 kcal og 10 g protein hver.',
        label: {
          mealName: 'Yoghurts', energyKcal: 300, proteinGrams: 20,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', proteinGrams: 10, consumedQuantity: 2, consumedUnit: 'serving' },
        },
      },
      { text: 'Snack label: 1.2.3 kcal', label: { mealName: 'Snack', energyKcal: 123 } },
      { text: 'I had about 250 g skyr, 65 kcal per 100 g', label: { mealName: 'Skyr', energyKcal: 163 } },
    ];
    for (const item of cases) {
      const turn = piTurn('chat', item.text);
      expect(await turn.direct.execute({ operation: 'log_exact', label: item.label }, turn.request, signal), item.text)
        .toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(turn.approvalModel).not.toHaveBeenCalled();
      expect(turn.publish).not.toHaveBeenCalled();
    }
  });

  it('prepares non-committing estimates without a second model, keeps midnight date via explicit mealDate/occurredAt across renames without misdating repeated meals, and still requires owner confirmation to save', async () => {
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
    }, request, signal) as { status: string; intakeLogged: boolean; mealName: string; mealDate: string; occurredAt: string };
    expect(staged).toMatchObject({
      status: 'awaiting_confirmation', intakeLogged: false, mealName: 'Suppe',
      mealDate: '2026-12-01', occurredAt: '2026-12-01T18:30:00.000Z',
    });
    expect(approvalModel).not.toHaveBeenCalled();
    expect(confirmOffer).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    // After midnight, revising AND renaming the estimate carries forward the original date via explicit occurredAt.
    next('Jeg estimerer 320 kcal for suppen. Skal jeg logge den?', 'jarvis', 1);
    const revisedTurn = next('Det var faktisk tomatsuppe, lad os sige halv portion', 'dan', 65);
    const revised = await review.execute({
      change: { operation: 'log_estimate', food: { mealName: 'Tomatsuppe', energyKcal: 160, occurredAt: staged.occurredAt } },
    }, revisedTurn, signal);
    expect(revised).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false, mealName: 'Tomatsuppe', mealDate: '2026-12-01' });
    expect((await nutrition.pendingEstimate('4', '3', signal))?.meal)
      .toMatchObject({ mealName: 'Tomatsuppe', energyKcal: 160, mealDate: '2026-12-01', occurredAt: '2026-12-01T18:30:00.000Z' });
    expect(approvalModel).not.toHaveBeenCalled();
    expect(confirmOffer).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    // Saving the estimate still requires explicit confirmation verified against the actual proposal.
    next('Halv portion tomatsuppe er cirka 160 kcal. Skal jeg gemme den?', 'jarvis', 1);
    const confirmTurn = next('Ja, gem den til aftensmad', 'dan', 2);
    const saved = await review.execute({ change: { operation: 'confirm_estimate' } }, confirmTurn, signal);
    expect(saved).toMatchObject({ status: 'committed', record: { meal_name: 'Tomatsuppe', energy_kcal: 160, meal_type: 'dinner', meal_date: '2026-12-01' } });
    expect(confirmOffer).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();

    // A repeated meal with the same mealName on a new day is NOT dragged back to the prior day's pending draft.
    const repeat = piTurn('chat', 'Had soup late tonight', { offerModel: confirmOffer });
    await repeat.review.execute({
      change: { operation: 'log_estimate', food: { mealName: 'Suppe', energyKcal: 320, occurredAt: '2026-12-01T23:50:00+01:00' } },
    }, repeat.request, signal);
    const nextDayTurn = repeat.next('I had soup again today', 'dan', 70);
    const freshEstimate = await repeat.review.execute({
      change: { operation: 'log_estimate', food: { mealName: 'Suppe', energyKcal: 300 } },
    }, nextDayTurn, signal);
    expect(freshEstimate).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false, mealName: 'Suppe', mealDate: '2026-12-02' });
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
