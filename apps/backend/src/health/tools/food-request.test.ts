import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createApprovalInterpreter, type ApprovalModelPort, type ApprovalModelPrompt } from '../../core/approval-interpreter.js';
import { presentNutritionList } from '../../core/food-presentation.js';
import { FakeNutrition } from '../../pi/conformance/groups/health-nutrition.testkit.js';
import { parseNutritionLabelPhoto, type ReadNutritionLabelPhoto } from '../nutrition/photo-label.js';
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
    attachmentBytes?: Readonly<Record<string, Buffer | null>> | ((attachmentId: string, signal?: AbortSignal) => Promise<Buffer | null>);
    nutritionLabelPhoto?: ReadNutritionLabelPhoto;
    historyLimit?: number;
    historyError?: (args: { sessionId?: string; before: string; limit?: number }) => Error | null;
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
        getHistory: async ({ sessionId, before, limit }: { sessionId?: string; before: string; limit?: number }) => {
          const err = options.historyError?.({ sessionId, before, limit });
          if (err) throw err;
          const eligible = messages.filter(m => +m.id < +before);
          const cap = sessionId ? (options.historyLimit ?? limit) : limit;
          return { messages: cap !== undefined ? eligible.slice(-cap) : eligible };
        },
        getSession: async () => ({ id: '4', channel, endedAt: options.endedAt ?? null }),
        getDanMessagesAfter: async () => [],
      },
      ...(options.attachmentDescriptions || options.attachmentReadError || options.attachmentBytes ? {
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
          readImageBytes: async (requestedOwner: string, attachmentId: string, readSignal?: AbortSignal) => {
            readSignal?.throwIfAborted();
            if (options.attachmentReadError) throw options.attachmentReadError;
            if (requestedOwner !== owner) return null;
            if (typeof options.attachmentBytes === 'function') return options.attachmentBytes(attachmentId, readSignal);
            return options.attachmentBytes?.[attachmentId] ?? null;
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
    direct: healthFoodTool(() => nutrition, () => submitted.getTime(), options.nutritionLabelPhoto),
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

    // Spoken counts, Danish "to", clock times, unrelated mg, per-item weights, spoken fractions, and per_amount in Chat and Voice.
    for (const channel of ['chat', 'voice'] as const) {
      const twoYogurts = piTurn(channel, 'two yogurts 150 kcal each');
      expect(await twoYogurts.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Yogurts', energyKcal: 300,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' },
        },
      }, twoYogurts.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 300 } });

      const danishTwoYogurts = piTurn(channel, 'Jeg fik to yoghurter på 150 kcal og 10 g protein hver');
      expect(await danishTwoYogurts.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Yoghurter', energyKcal: 300, proteinGrams: 20,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', proteinGrams: 10, consumedQuantity: 2, consumedUnit: 'serving' },
        },
      }, danishTwoYogurts.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 300, protein_grams: 20 } });

      const barWithIron = piTurn(channel, 'a bar, 150 kcal per bar, 2 mg iron');
      expect(await barWithIron.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Bar', energyKcal: 150,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
        },
      }, barWithIron.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 150 } });
    }

    // Per-item weights ("2 yogurts with 150 g each, 65 kcal per 100 g") work with itemCount or combined total mass.
    const perItemCount = piTurn('chat', '2 yogurts with 150 g each, 65 kcal per 100 g');
    expect(await perItemCount.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Yogurts', energyKcal: 195,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 150, consumedUnit: 'g', itemCount: 2 },
      },
    }, perItemCount.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 195 } });

    const perItemCombined = piTurn('voice', '2 yogurts with 150 g each, 65 kcal per 100 g');
    expect(await perItemCombined.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Yogurts', energyKcal: 195,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 300, consumedUnit: 'g' },
      },
    }, perItemCombined.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 195 } });

    // Clock time at 8 and unrelated mg do not leak into count; spoken fractions scale accurately.
    const clockAndMg = piTurn('voice', 'At 8 I had a bar, 150 kcal per bar, 2 mg iron');
    expect(await clockAndMg.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Bar', energyKcal: 150,
        basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
      },
    }, clockAndMg.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 150 } });

    const spokenFractionEn = piTurn('chat', 'one and a half yogurts, 150 kcal each');
    expect(await spokenFractionEn.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Yogurt', energyKcal: 225,
        basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 1.5, consumedUnit: 'serving' },
      },
    }, spokenFractionEn.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 225 } });

    const spokenFractionDa = piTurn('voice', 'Jeg fik halvanden bar, 200 kcal pr. bar');
    expect(await spokenFractionDa.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Bar', energyKcal: 300,
        basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 1.5, consumedUnit: 'serving' },
      },
    }, spokenFractionDa.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 300 } });

    // Arbitrary denominator (per_amount) & owner-stated totals ("half a sandwich, 200 kcal", "meal 2: 400 kcal").
    const perAmountDual = piTurn('chat', '250 g skyr, 65 kcal per 100 g, 130 kcal per 200 g');
    expect(await perAmountDual.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Skyr', energyKcal: 163,
        basis: { kind: 'per_amount', basisQuantity: 200, basisUnit: 'g', energy: 130, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, perAmountDual.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 163 } });

    const ownerTotalHalf = piTurn('chat', 'half a sandwich, 200 kcal');
    expect(await ownerTotalHalf.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Half sandwich', energyKcal: 200 },
    }, ownerTotalHalf.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 200 } });

    const ownerTotalMeal2 = piTurn('chat', 'Log meal 2: 400 kcal');
    expect(await ownerTotalMeal2.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Meal 2', energyKcal: 400 },
    }, ownerTotalMeal2.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 400 } });

    const explicitRateIs = piTurn('chat', '250 g skyr, 100 g is 65 kcal');
    expect(await explicitRateIs.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Skyr', energyKcal: 163,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, explicitRateIs.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 163 } });

    // Numeric serving denominators (per 1 bar, / 1 scoop, per 2 biscuits), descriptors (50g bar, 330ml can),
    // non-rate slashes (sweet/salty, w/), English "to" idioms, D3 alphanumeric token, parentheses, and neuter Danish fraction.
    for (const channel of ['chat', 'voice'] as const) {
      const perOneBar = piTurn(channel, '2 bars, 200 kcal per 1 bar');
      expect(await perOneBar.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Bars', energyKcal: 400,
          basis: { kind: 'per_serving', basisQuantity: 1, basisUnit: 'serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' },
        },
      }, perOneBar.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 400 } });

      const perScoop = piTurn(channel, '2 scoops, 120 kcal / 1 scoop');
      expect(await perScoop.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Protein', energyKcal: 240,
          basis: { kind: 'per_serving', basisQuantity: 1, basisUnit: 'serving', energy: 120, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' },
        },
      }, perScoop.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 240 } });

      const perTwoBiscuits = piTurn(channel, '4 biscuits, 120 kcal per 2 biscuits');
      expect(await perTwoBiscuits.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Biscuits', energyKcal: 240,
          basis: { kind: 'per_serving', basisQuantity: 2, basisUnit: 'serving', energy: 120, energyUnit: 'kcal', consumedQuantity: 4, consumedUnit: 'serving' },
        },
      }, perTwoBiscuits.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 240 } });

      const d3Gummy = piTurn(channel, 'D3 gummy 15 kcal');
      expect(await d3Gummy.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'D3 gummy', energyKcal: 15 },
      }, d3Gummy.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 15 } });

      const barToGo = piTurn(channel, 'a bar to go, 200 kcal per bar');
      expect(await barToGo.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Bar', energyKcal: 200,
          basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
        },
      }, barToGo.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 200 } });

      const readyToEat = piTurn(channel, 'a ready to eat bar, 200 kcal per bar');
      expect(await readyToEat.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Bar', energyKcal: 200,
          basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving', portionQuote: 'a ready to eat bar' },
        },
      }, readyToEat.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 200 } });

      const describedBar = piTurn(channel, '50g bar, 200 kcal per bar');
      expect(await describedBar.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Bar', energyKcal: 200,
          basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
        },
      }, describedBar.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 200 } });

      const describedCan = piTurn(channel, '330ml can, 140 kcal per can');
      expect(await describedCan.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Cola', energyKcal: 140,
          basis: { kind: 'per_serving', energy: 140, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
        },
      }, describedCan.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 140 } });

      const sweetSalty = piTurn(channel, 'sweet/salty bar, 200 kcal');
      expect(await sweetSalty.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Sweet/salty bar', energyKcal: 200 },
      }, sweetSalty.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 200 } });

      const danishToYoghurter = piTurn(channel, 'to yoghurter, 150 kcal pr. yoghurt');
      expect(await danishToYoghurter.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Yoghurter', energyKcal: 300,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to yoghurter' },
        },
      }, danishToYoghurter.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 300 } });

      const snackWith = piTurn(channel, 'snack w/ 15g protein, 200 kcal');
      expect(await snackWith.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Snack', energyKcal: 200, proteinGrams: 15 },
      }, snackWith.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 200, protein_grams: 15 } });

      const parenCols = piTurn(channel, '250 g skyr, 65 kcal per 100g (130 kcal per 200g)');
      expect(await parenCols.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Skyr', energyKcal: 163,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g' },
        },
      }, parenCols.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 163 } });

      const danishNeuterFraction = piTurn(channel, 'Jeg fik to og et halvt bæger på 100 kcal hver');
      expect(await danishNeuterFraction.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Bæger', energyKcal: 250,
          basis: { kind: 'per_serving', energy: 100, energyUnit: 'kcal', consumedQuantity: 2.5, consumedUnit: 'serving' },
        },
      }, danishNeuterFraction.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 250 } });
    }
  });

  it('blocks heuristic traps, dual-column misuse, dimension mismatches, wrong math, unscaled rates, and malformed numbers without a second model', async () => {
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
      // Unrelated mg / clock time must NEVER leak into serving count ("a bar, 150 kcal per bar, 2 mg iron" -> never 300)
      {
        text: 'a bar, 150 kcal per bar, 2 mg iron',
        label: {
          mealName: 'Bar', energyKcal: 300,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' },
        },
      },
      {
        text: 'At 8 I had a bar, 150 kcal per bar, 2 mg iron',
        label: {
          mealName: 'Bar', energyKcal: 1200,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 8, consumedUnit: 'serving' },
        },
      },
      // Per-item weight must not be logged unmultiplied
      {
        text: '2 yogurts with 150 g each, 65 kcal per 100 g',
        label: {
          mealName: 'Yogurts', energyKcal: 98,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 150, consumedUnit: 'g' },
        },
      },
      // Dual-column: 250 g eaten must NOT accept 65, 130, wrong column energy (130/100g -> 325), or wrong column macro (22/100g -> 55)
      { text: '250 g skyr, 65 kcal per 100 g, 130 kcal per 200 g', label: { mealName: 'Skyr', energyKcal: 65 } },
      { text: '250 g skyr, 65 kcal per 100 g, 130 kcal per 200 g', label: { mealName: 'Skyr', energyKcal: 130 } },
      {
        text: '250 g skyr, 65 kcal per 100 g, 130 kcal per 200 g',
        label: {
          mealName: 'Skyr', energyKcal: 325,
          basis: { kind: 'per_100g', energy: 130, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g' },
        },
      },
      {
        text: '250 g skyr, 65 kcal per 100 g and 130 kcal per 200 g tub',
        label: {
          mealName: 'Skyr', energyKcal: 130,
          basis: { kind: 'per_serving', energy: 130, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
        },
      },
      {
        text: '250 g skyr, 65 kcal and 11 g protein per 100 g, 130 kcal and 22 g protein per 200 g tub',
        label: {
          mealName: 'Skyr', energyKcal: 163, proteinGrams: 55,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 22, consumedQuantity: 250, consumedUnit: 'g' },
        },
      },
      // Unscaled totals must NEVER commit when a rate basis is present ("a piece", "100 g is 65 kcal", "per 150 g")
      { text: '2 yogurts, 150 kcal a piece', label: { mealName: 'Yogurts', energyKcal: 150 } },
      { text: '2 yogurts, 150 kcal a piece', label: { mealName: 'Yogurts', energyKcal: 150, basis: { kind: 'total', energy: 150, energyUnit: 'kcal' } } },
      { text: '250 g skyr, 100 g is 65 kcal', label: { mealName: 'Skyr', energyKcal: 65 } },
      { text: '250 g skyr, 100 g is 65 kcal', label: { mealName: 'Skyr', energyKcal: 65, basis: { kind: 'total', energy: 65, energyUnit: 'kcal' } } },
      { text: '2 yogurts, 150 kcal per 150 g', label: { mealName: 'Yogurts', energyKcal: 150 } },
      { text: '2 yogurts, 150 kcal per 150 g', label: { mealName: 'Yogurts', energyKcal: 150, basis: { kind: 'total', energy: 150, energyUnit: 'kcal' } } },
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
      // Wrong arithmetic, English "to" preposition not treated as count 2, malformed locale number, uncertain portion
      {
        text: 'I had 2 bars of 150 kcal and 10 g protein each',
        label: {
          mealName: 'Bars', energyKcal: 300, proteinGrams: 10,
          basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', proteinGrams: 10, consumedQuantity: 2, consumedUnit: 'serving' },
        },
      },
      {
        text: 'Jeg fik to yoghurter på 150 kcal og 10 g protein hver',
        label: {
          mealName: 'Yoghurter', energyKcal: 150, proteinGrams: 10,
        },
      },
      { text: 'Log 150 kcal per bar to my diary', label: { mealName: 'Bar', energyKcal: 300 } },
      { text: 'Log 150 kcal per bar to diary', label: { mealName: 'Bar', energyKcal: 300 } },
      { text: 'Log 150 kcal per bar to diary', label: { mealName: 'Bar', energyKcal: 300, basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to' } } },
      { text: 'Add 200 kcal per bar to lunch', label: { mealName: 'Bar', energyKcal: 400 } },
      { text: 'Add 200 kcal per bar to lunch', label: { mealName: 'Bar', energyKcal: 400, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } } },
      { text: 'a bar to go, 200 kcal per bar', label: { mealName: 'Bar', energyKcal: 400, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } } },
      { text: 'ready to eat bar, 200 kcal per bar', label: { mealName: 'Bar', energyKcal: 400, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } } },
      { text: 'ready to eat bar, 200 kcal per bar', label: { mealName: 'Bar', energyKcal: 200, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' } } },
      { text: 'Log biscuits, 120 kcal per 2 biscuits', label: { mealName: 'Biscuits', energyKcal: 60 } },
      { text: 'Log biscuits, 120 kcal per 2 biscuits', label: { mealName: 'Biscuits', energyKcal: 60, basis: { kind: 'per_serving', basisQuantity: 2, basisUnit: 'serving', energy: 120, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving', portionQuote: 'biscuits' } } },
      { text: 'Log biscuits, 120 kcal per 2 biscuits', label: { mealName: 'Biscuits', energyKcal: 120, basis: { kind: 'per_serving', basisQuantity: 2, basisUnit: 'serving', energy: 120, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: '2 biscuits' } } },
      { text: '2 bowls of this, 190 kcal per serving', label: { mealName: 'Oats', energyKcal: 380, basis: { kind: 'per_serving', energy: 190, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } } },
      { text: '2 of these, 190 kcal per serving', label: { mealName: 'Oats', energyKcal: 380, basis: { kind: 'per_serving', energy: 190, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } } },
      { text: 'Log 1 portion to diary, 200 kcal per portion', label: { mealName: 'Meal', energyKcal: 400, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } } },
      // Wrong or fabricated portionQuote must be rejected even when owner text otherwise has a valid portion
      { text: '2 bars, 200 kcal per 1 bar', label: { mealName: 'Bars', energyKcal: 400, basis: { kind: 'per_serving', basisQuantity: 1, basisUnit: 'serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'per 1 bar' } } },
      { text: '250 g skyr, 65 kcal per 100 g', label: { mealName: 'Skyr', energyKcal: 163, basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g', portionQuote: '100 g' } } },
      { text: 'I had about 250 g skyr, 65 kcal per 100 g', label: { mealName: 'Skyr', energyKcal: 163, basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250 g' } } },
      { text: 'D3 gummy 15 kcal', label: { mealName: 'D3 gummy', energyKcal: 45, basis: { kind: 'per_serving', energy: 15, energyUnit: 'kcal', consumedQuantity: 3, consumedUnit: 'serving' } } },
      // Numeric serving denominators must never commit unscaled even when basis is omitted or claims total
      { text: '2 bars, 200 kcal per 1 bar', label: { mealName: 'Bars', energyKcal: 200 } },
      { text: '2 bars, 200 kcal per 1 bar', label: { mealName: 'Bars', energyKcal: 200, basis: { kind: 'total', energy: 200, energyUnit: 'kcal' } } },
      { text: '2 scoops, 120 kcal / 1 scoop', label: { mealName: 'Protein', energyKcal: 120 } },
      { text: '4 biscuits, 120 kcal per 2 biscuits', label: { mealName: 'Biscuits', energyKcal: 120 } },
      { text: '4 biscuits, 120 kcal per 2 biscuits', label: { mealName: 'Biscuits', energyKcal: 480, basis: { kind: 'per_serving', energy: 120, energyUnit: 'kcal', consumedQuantity: 4, consumedUnit: 'serving' } } },
      // Parenthesized dual column must never merge or pick wrong column
      { text: '250 g skyr, 65 kcal per 100g (130 kcal per 200g)', label: { mealName: 'Skyr', energyKcal: 325, basis: { kind: 'per_100g', energy: 130, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g' } } },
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

  it('logs current and fresh preceding readable product-label photos directly with honest provenance, caching, buffer zeroing, retry and abort safety', async () => {
    // Strict parser checks (valid label vs non-label plate, extra keys, impossible macro-energy mismatch)
    expect(parseNutritionLabelPhoto(JSON.stringify({
      isNutritionLabel: true,
      productName: 'Arla Protein Shake',
      packageQuantity: 500,
      packageUnit: 'ml',
      servingQuantity: null,
      servingUnit: null,
      servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml', basisQuantity: 100, basisUnit: 'ml', energyValue: 81, energyUnit: 'kcal', proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    }))).toMatchObject({ productName: 'Arla Protein Shake', packageQuantity: 500, packageUnit: 'ml' });
    expect(parseNutritionLabelPhoto(JSON.stringify({ isNutritionLabel: false, productName: null, packageQuantity: null, packageUnit: null, servingQuantity: null, servingUnit: null, servingsPerPackage: null, columns: [] }))).toBeNull();
    expect(parseNutritionLabelPhoto(JSON.stringify({ isNutritionLabel: true, extra: 1, productName: 'X', packageQuantity: null, packageUnit: null, servingQuantity: null, servingUnit: null, servingsPerPackage: null, columns: [] }))).toBeNull();
    expect(parseNutritionLabelPhoto(JSON.stringify({
      isNutritionLabel: true, productName: 'Bad', packageQuantity: null, packageUnit: null, servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [{ basisKind: 'per_100g', basisQuantity: 100, basisUnit: 'g', energyValue: 50, energyUnit: 'kcal', proteinGrams: 40, carbohydratesGrams: null, fatGrams: null, fiberGrams: null }],
    }))).toBeNull();

    const bottlePhoto = [{ id: '44444444-4444-4444-8444-444444444401', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '44444444-4444-4444-8444-444444444402', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1200 }];
    const platePhoto = [{ id: '44444444-4444-4444-8444-444444444403', name: 'plate.jpg', contentType: 'image/jpeg', size: 1200 }];
    const secondBottle = { id: '44444444-4444-4444-8444-444444444404', name: 'bottle2.jpg', contentType: 'image/jpeg', size: 1200 };

    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500,
      packageUnit: 'ml' as const,
      servingQuantity: null,
      servingUnit: null,
      servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrDualLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 450,
      packageUnit: 'g' as const,
      servingQuantity: 200,
      servingUnit: 'g' as const,
      servingsPerPackage: 2.25,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
        { basisKind: 'per_amount' as const, basisQuantity: 200, basisUnit: 'g' as const, energyValue: 130, energyUnit: 'kcal' as const, proteinGrams: 22, carbohydratesGrams: 8, fatGrams: 0.4, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrDualLabel | null) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 100, outputTokens: 50,
    });

    // 1. Fresh preceding photo: "What is in this bottle?" -> Jarvis replies -> "Log it" commits directly with photo-label provenance & zeroes image bytes.
    const bottleBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const labelReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const precedingBottle = piTurn('chat', 'What is in this bottle?', {
      attachments: bottlePhoto,
      attachmentBytes: { [bottlePhoto[0]!.id]: bottleBytes },
      nutritionLabelPhoto: labelReader,
    });
    precedingBottle.next('That bottle is Arla Protein Shake, 405 kcal and 48 g protein.', 'jarvis', 1);
    const loggedBottle = await precedingBottle.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
    }, precedingBottle.next('Log it', 'dan', 2), signal);
    expect(loggedBottle).toMatchObject({
      status: 'committed',
      record: {
        meal_name: 'Arla Protein Shake',
        energy_kcal: 405,
        protein_grams: 48,
        capture_method: 'photo',
        nutrient_provenance_json: {
          energyKcal: { source: 'photo-label', unit: 'kcal' },
          proteinGrams: { source: 'photo-label', unit: 'g' },
        },
      },
    });
    expect(labelReader).toHaveBeenCalledOnce();
    expect(bottleBytes.every((b) => b === 0)).toBe(true);
    expect(precedingBottle.approvalModel).not.toHaveBeenCalled();

    // 2. Current photo + text keeps photo (chat) / mixed (voice) captureMethod and photo-label provenance, enforces column binding, and uses cache on repeat.
    const skyrReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrDualLabel));
    const skyrBytes = Buffer.from([9, 8, 7, 6]);
    const currentPhotoText = piTurn('chat', 'Log 250 g of this skyr', {
      attachments: skyrPhoto,
      attachmentBytes: { [skyrPhoto[0]!.id]: skyrBytes },
      nutritionLabelPhoto: skyrReader,
    });
    expect(await currentPhotoText.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, currentPhotoText.request, signal)).toMatchObject({
      status: 'committed',
      record: {
        energy_kcal: 163,
        protein_grams: 27.5,
        capture_method: 'photo',
        nutrient_provenance_json: {
          energyKcal: { source: 'photo-label', unit: 'kcal' },
          proteinGrams: { source: 'photo-label', unit: 'g' },
        },
      },
    });
    expect(skyrReader).toHaveBeenCalledOnce();

    const voicePhotoTurn = piTurn('voice', 'Log 250 g of this skyr', {
      attachments: skyrPhoto,
      attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2, 3]) },
      nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrDualLabel)),
    });
    expect(await voicePhotoTurn.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, voicePhotoTurn.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 163, capture_method: 'mixed' },
    });
    // Same photo referenced on a follow-up turn hits the structured cache without invoking the vision reader again, and wrong-column 325 kcal is rejected.
    expect(await currentPhotoText.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Arla Skyr', energyKcal: 325,
        basis: { kind: 'per_100g', energy: 130, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g' },
      },
    }, currentPhotoText.next('Actually 250 g of that skyr', 'dan', 1), signal)).toMatchObject({
      status: 'needs_estimate', intakeLogged: false,
    });
    expect(skyrReader).toHaveBeenCalledOnce();

    // Multi-serving package photo without stated portion returns needs_portion (asks only for portion, never silently logs 100 g or 1 serving).
    const multiServingNoPortion = piTurn('chat', 'Log this skyr', {
      attachments: skyrPhoto,
      attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrDualLabel)),
    });
    expect(await multiServingNoPortion.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22 },
    }, multiServingNoPortion.request, signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });

    // HIGH 1: missing servingsPerPackage is unknown (never assumed 1). 1 kg tub 65 kcal/100g + "log it" returns needs_portion; explicit "whole tub" commits 650 kcal.
    const tubPhoto = [{ id: '44444444-4444-4444-8444-444444444405', name: 'tub.jpg', contentType: 'image/jpeg', size: 1200 }];
    const unknownServingsTub = {
      productName: 'Natural Skyr',
      packageQuantity: 1000,
      packageUnit: 'g' as const,
      servingQuantity: null,
      servingUnit: null,
      servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const tubTurn = piTurn('chat', 'What is in this tub?', {
      attachments: tubPhoto,
      attachmentBytes: { [tubPhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(unknownServingsTub)),
    });
    tubTurn.next('It is 1 kg Natural Skyr, 65 kcal per 100 g.', 'jarvis', 1);
    expect(await tubTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Natural Skyr', energyKcal: 650, proteinGrams: 110 },
    }, tubTurn.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
    expect(await tubTurn.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Natural Skyr', energyKcal: 650, proteinGrams: 110,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1, consumedUnit: 'package' },
      },
    }, tubTurn.next('Log the whole tub', 'dan', 3), signal)).toMatchObject({
      status: 'committed', record: { energy_kcal: 650, protein_grams: 110, capture_method: 'photo' },
    });

    // HIGH 1: 500 g box with 50 g serving + "2 servings" uses 100 g (380 kcal), NEVER 1000 g (3800 kcal).
    const boxPhoto = [{ id: '44444444-4444-4444-8444-444444444406', name: 'oats.jpg', contentType: 'image/jpeg', size: 1200 }];
    const oatsBoxLabel = {
      productName: 'Rolled Oats',
      packageQuantity: 500,
      packageUnit: 'g' as const,
      servingQuantity: 50,
      servingUnit: 'g' as const,
      servingsPerPackage: 10,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 380, energyUnit: 'kcal' as const, proteinGrams: 13, carbohydratesGrams: 60, fatGrams: 7, fiberGrams: 10 },
      ],
    };
    for (const channel of ['chat', 'voice'] as const) {
      const boxTurn = piTurn(channel, 'Log 2 servings of this', {
        attachments: boxPhoto,
        attachmentBytes: { [boxPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(oatsBoxLabel)),
      });
      expect(await boxTurn.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Rolled Oats', energyKcal: 3800 },
      }, boxTurn.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(await boxTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Rolled Oats', energyKcal: 380, proteinGrams: 13,
          basis: { kind: 'per_100g', energy: 380, energyUnit: 'kcal', proteinGrams: 13, consumedQuantity: 2, consumedUnit: 'serving' },
        },
      }, boxTurn.request, signal)).toMatchObject({
        status: 'committed', record: { energy_kcal: 380, protein_grams: 13, capture_method: channel === 'voice' ? 'mixed' : 'photo' },
      });
    }

    // HIGH 3: carry owner photo-turn exact amount AND uncertainty into "Log it", respect genuine follow-up corrections, never trust Jarvis replies.
    const halfBottleReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const halfBottleTurn = piTurn('chat', 'I drank about half of this bottle', {
      attachments: bottlePhoto,
      attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: halfBottleReader,
    });
    halfBottleTurn.next('That bottle is 405 kcal total, so half is around 203 kcal.', 'jarvis', 1);
    expect(await halfBottleTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
    }, halfBottleTurn.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(halfBottleReader).not.toHaveBeenCalled();

    // Genuine follow-up correction overrides earlier uncertainty ("Actually I finished the whole bottle, log it").
    const correctedBottleTurn = piTurn('chat', 'I drank about half of this bottle', {
      attachments: bottlePhoto,
      attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel)),
    });
    correctedBottleTurn.next('Around 203 kcal for half.', 'jarvis', 1);
    expect(await correctedBottleTurn.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
        basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 1, consumedUnit: 'package' },
      },
    }, correctedBottleTurn.next('Actually I finished the whole bottle, log it', 'dan', 2), signal))
      .toMatchObject({ status: 'committed', record: { energy_kcal: 405, protein_grams: 48, capture_method: 'photo' } });

    // Owner photo-turn exact amount ("I ate 250g of this skyr") carries into "Log it" in Chat & Voice, and follow-up correction ("Actually 150g") wins.
    for (const channel of ['chat', 'voice'] as const) {
      const carryPortionTurn = piTurn(channel, 'I ate 250g of this skyr', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrDualLabel)),
      });
      carryPortionTurn.next('That is 163 kcal and 27.5 g protein.', 'jarvis', 1);
      expect(await carryPortionTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g' },
        },
      }, carryPortionTurn.next('Log it', 'dan', 2), signal)).toMatchObject({
        status: 'committed', record: { energy_kcal: 163, protein_grams: 27.5, capture_method: channel === 'voice' ? 'mixed' : 'photo' },
      });

      const correctedPortionTurn = piTurn(channel, 'I ate 250g of this skyr', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrDualLabel)),
      });
      correctedPortionTurn.next('That is 163 kcal.', 'jarvis', 1);
      expect(await correctedPortionTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 98, proteinGrams: 16.5,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 150, consumedUnit: 'g' },
        },
      }, correctedPortionTurn.next('Actually 150g', 'dan', 2), signal)).toMatchObject({
        status: 'committed', record: { energy_kcal: 98, protein_grams: 16.5, capture_method: channel === 'voice' ? 'mixed' : 'photo' },
      });
    }

    // HIGH 3 / MEDIUM 6: ZERO unnecessary downloads or vision calls on unrelated screenshots, text-grounded turns, or ambiguous photos.
    const screenshotPhoto = [{ id: '44444444-4444-4444-8444-444444444407', name: 'calendar.png', contentType: 'image/png', size: 1200 }];
    const screenshotBytes = vi.fn(async () => Buffer.from([1, 2, 3]));
    const screenshotReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const unrelatedScreenshot = piTurn('chat', 'Look at this calendar bug', {
      attachments: screenshotPhoto,
      attachmentBytes: screenshotBytes,
      nutritionLabelPhoto: screenshotReader,
    });
    unrelatedScreenshot.next('I see the overlapping event.', 'jarvis', 1);
    expect(await unrelatedScreenshot.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Chicken salad', energyKcal: 420 },
    }, unrelatedScreenshot.next('Log chicken salad', 'dan', 2), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(screenshotBytes).not.toHaveBeenCalled();
    expect(screenshotReader).not.toHaveBeenCalled();

    const textGroundedWithPhotoReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const textGroundedWithPhotoBytes = vi.fn(async () => Buffer.from([1, 2, 3]));
    const textGroundedWithPhoto = piTurn('chat', 'I had a 200 kcal yoghurt', {
      attachments: screenshotPhoto,
      attachmentBytes: textGroundedWithPhotoBytes,
      nutritionLabelPhoto: textGroundedWithPhotoReader,
    });
    expect(await textGroundedWithPhoto.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Yoghurt', energyKcal: 200 },
    }, textGroundedWithPhoto.request, signal)).toMatchObject({
      status: 'committed',
      record: { energy_kcal: 200, capture_method: 'text', nutrient_provenance_json: { energyKcal: { source: 'user-exact', unit: 'kcal' } } },
    });
    expect(textGroundedWithPhotoBytes).not.toHaveBeenCalled();
    expect(textGroundedWithPhotoReader).not.toHaveBeenCalled();

    // Unrelated food name on a preceding bottle label photo makes ZERO vision calls and fails closed.
    const unrelatedFoodReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const unrelatedFood = piTurn('chat', 'What is in this?', {
      attachments: bottlePhoto,
      attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: unrelatedFoodReader,
    });
    expect(await unrelatedFood.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Banana', energyKcal: 405 },
    }, unrelatedFood.next('I had a banana', 'dan', 2), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(unrelatedFoodReader).not.toHaveBeenCalled();

    // Plate photo where reader returns null + Jarvis "around 520 kcal" + "Log it" fails closed to needs_estimate.
    const plateReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(null));
    const plateTurn = piTurn('chat', 'What is on my plate?', {
      attachments: platePhoto,
      attachmentBytes: { [platePhoto[0]!.id]: Buffer.from([1, 2, 3]) },
      nutritionLabelPhoto: plateReader,
    });
    plateTurn.next('Looks like around 520 kcal.', 'jarvis', 1);
    expect(await plateTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Pasta plate', energyKcal: 520 },
    }, plateTurn.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(plateReader).toHaveBeenCalledOnce();

    // Ambiguous multi-photo message makes ZERO vision calls until explicit attachmentId is supplied; supplying attachmentId commits the chosen bottle.
    const multiPhotoReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const multiPhoto = piTurn('chat', 'Log one of these bottles', {
      attachments: [bottlePhoto[0]!, secondBottle],
      attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1]), [secondBottle.id]: Buffer.from([2]) },
      nutritionLabelPhoto: multiPhotoReader,
    });
    expect(await multiPhoto.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405 },
    }, multiPhoto.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(multiPhotoReader).not.toHaveBeenCalled();
    expect(await multiPhoto.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405, attachmentId: secondBottle.id },
    }, multiPhoto.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 405, capture_method: 'photo' } });
    expect(multiPhotoReader).toHaveBeenCalledOnce();

    // Transient reader error fails closed without caching, so a retry succeeds; aborted read rethrows.
    let attempts = 0;
    const flakyReader = vi.fn<ReadNutritionLabelPhoto>(async (_bytes, _ct, readSignal) => {
      readSignal.throwIfAborted();
      attempts += 1;
      if (attempts === 1) throw new Error('temporary vision error');
      return readResult(bottleLabel);
    });
    const retryTurn = piTurn('chat', 'Log this bottle', {
      attachments: bottlePhoto,
      attachmentBytes: async () => Buffer.from([4, 5, 6]),
      nutritionLabelPhoto: flakyReader,
    });
    expect(await retryTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405 },
    }, retryTurn.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(await retryTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405 },
    }, retryTurn.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 405, capture_method: 'photo' } });
    expect(flakyReader).toHaveBeenCalledTimes(2);

    const abortController = new AbortController();
    const abortingTurn = piTurn('chat', 'Log this bottle', {
      attachments: bottlePhoto,
      attachmentBytes: async (_id, readSignal) => {
        abortController.abort(new Error('client disconnected'));
        readSignal?.throwIfAborted();
        return Buffer.from([1]);
      },
      nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel)),
    });
    await expect(abortingTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405 },
    }, abortingTurn.request, abortController.signal)).rejects.toThrow(/client disconnected/u);
  });

  it('enforces positive portion evidence across multi-serving photos, intervening turns, scoped needs_portion follow-ups, and unrelated screenshots on Chat and Voice', async () => {
    const oatsPhoto = [{ id: '66666666-6666-4666-8666-666666666661', name: 'oats.jpg', contentType: 'image/jpeg', size: 1400 }];
    const skyrPhoto = [{ id: '66666666-6666-4666-8666-666666666662', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottlePhoto = [{ id: '66666666-6666-4666-8666-666666666663', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const screenshotPhoto = [{ id: '66666666-6666-4666-8666-666666666664', name: 'screen.png', contentType: 'image/png', size: 3200 }];

    const oatsBoxLabel = {
      productName: 'Rolled Oats',
      packageQuantity: 500,
      packageUnit: 'g' as const,
      servingQuantity: 50,
      servingUnit: 'g' as const,
      servingsPerPackage: 10,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 380, energyUnit: 'kcal' as const, proteinGrams: 13, carbohydratesGrams: 60, fatGrams: 7, fiberGrams: 10 },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000,
      packageUnit: 'g' as const,
      servingQuantity: null,
      servingUnit: null,
      servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500,
      packageUnit: 'ml' as const,
      servingQuantity: null,
      servingUnit: null,
      servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof oatsBoxLabel | typeof skyrTubLabel | typeof bottleLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';
      // Finding 1: 500g oats box (50g serving x10, 380/100g) — vague containers & "2 of these" never prove labeled servings.
      for (const vague of [
        { text: 'I had a bowl of this', energyKcal: 190, consumedQuantity: 1 },
        { text: 'I had a spoonful', energyKcal: 190, consumedQuantity: 1 },
        { text: 'I had 2 of these', energyKcal: 380, consumedQuantity: 2 },
      ]) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(oatsBoxLabel));
        const turn = piTurn(channel, vague.text, {
          attachments: oatsPhoto,
          attachmentBytes: { [oatsPhoto[0]!.id]: Buffer.from([1, 2, 3]) },
          nutritionLabelPhoto: reader,
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Rolled Oats',
            energyKcal: vague.energyKcal,
            basis: { kind: 'per_100g', energy: 380, energyUnit: 'kcal', consumedQuantity: vague.consumedQuantity, consumedUnit: 'serving' },
          },
        }, turn.request, signal), `${channel}: ${vague.text}`).toMatchObject({ status: 'needs_portion', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      // Explicit "2 servings" on 500g oats box -> 100g = 380 kcal (and valid portionQuote accepted, wrong quote rejected).
      const explicitServingsReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(oatsBoxLabel));
      const explicitServings = piTurn(channel, 'I ate 2 servings of this', {
        attachments: oatsPhoto,
        attachmentBytes: { [oatsPhoto[0]!.id]: Buffer.from([1, 2, 3]) },
        nutritionLabelPhoto: explicitServingsReader,
      });
      expect(await explicitServings.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Rolled Oats', energyKcal: 380, proteinGrams: 13,
          basis: { kind: 'per_100g', energy: 380, energyUnit: 'kcal', proteinGrams: 13, consumedQuantity: 2, consumedUnit: 'serving', portionQuote: '3 servings' },
        },
      }, explicitServings.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(await explicitServings.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Rolled Oats', energyKcal: 380, proteinGrams: 13,
          basis: { kind: 'per_100g', energy: 380, energyUnit: 'kcal', proteinGrams: 13, consumedQuantity: 2, consumedUnit: 'serving', portionQuote: '2 servings' },
        },
      }, explicitServings.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 380, protein_grams: 13, capture_method: expectedCapture } });

      // Finding 2: English "to" in follow-up ("Log it to lunch", "Add a bit to today") never erases uncertainty or logs 2 bottles, with ZERO vision calls.
      for (const followUp of ['Log it to lunch', 'Add a bit to today']) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
        const bytesSpy = vi.fn(async () => Buffer.from([1, 2]));
        const turn = piTurn(channel, 'I drank about half of this bottle', {
          attachments: bottlePhoto,
          attachmentBytes: bytesSpy,
          nutritionLabelPhoto: reader,
        });
        turn.next('That bottle is Arla Protein Shake, 405 kcal.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Protein Shake', energyKcal: 810, proteinGrams: 96 },
        }, turn.next(followUp, 'dan', 2), signal), `${channel}: ${followUp}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(bytesSpy).not.toHaveBeenCalled();
        expect(reader).not.toHaveBeenCalled();
      }

      // Finding 3: "I bought a tub of skyr" / "What's in a tub like this?" + "Log it" never commits 1kg whole pack (650 kcal); explicit whole pack still works.
      for (const prompt of ['I bought a tub of skyr', 'What’s in a tub like this?', 'I bought a 1kg tub of skyr']) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
        const turn = piTurn(channel, prompt, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2, 3]) },
          nutritionLabelPhoto: reader,
        });
        turn.next('That is Arla Skyr, 65 kcal and 11 g protein per 100 g.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
        }, turn.next('Log it', 'dan', 2), signal), `${channel}: ${prompt}`).toMatchObject({ status: 'needs_portion', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();
      }
      const wholePack = piTurn(channel, 'I bought a tub of skyr', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2, 3]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      wholePack.next('Arla Skyr, 65 kcal per 100 g.', 'jarvis', 1);
      expect(await wholePack.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110, basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1, consumedUnit: 'package', portionQuote: 'the whole tub' } },
      }, wholePack.next('I ate the whole tub', 'dan', 2), signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 650, protein_grams: 110, capture_method: expectedCapture } });

      // Finding 4a: Intervening owner turns tied to the selected photo — uncertainty blocks 405 kcal with ZERO vision calls; exact 250g logs 163 kcal.
      const interveningUncertainReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const interveningUncertainBytes = vi.fn(async () => Buffer.from([1, 2]));
      const bottleChain = piTurn(channel, 'What is in this bottle?', {
        attachments: bottlePhoto,
        attachmentBytes: interveningUncertainBytes,
        nutritionLabelPhoto: interveningUncertainReader,
      });
      bottleChain.next('Arla Protein Shake, 405 kcal and 48 g protein.', 'jarvis', 1);
      bottleChain.next('I drank about half of it', 'dan', 2);
      bottleChain.next('Want me to estimate and log that?', 'jarvis', 3);
      expect(await bottleChain.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
      }, bottleChain.next('Log it', 'dan', 4), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(interveningUncertainBytes).not.toHaveBeenCalled();
      expect(interveningUncertainReader).not.toHaveBeenCalled();

      const skyrChainReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
      const skyrChain = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2, 3]) },
        nutritionLabelPhoto: skyrChainReader,
      });
      skyrChain.next('Arla Skyr, 65 kcal and 11 g protein per 100 g.', 'jarvis', 1);
      skyrChain.next('I ate 250g of it', 'dan', 2);
      skyrChain.next('Got it, should I log 250 g?', 'jarvis', 3);
      expect(await skyrChain.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        },
      }, skyrChain.next('Log it', 'dan', 4), signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 163, protein_grams: 27.5, capture_method: expectedCapture } });
      expect(skyrChainReader).toHaveBeenCalledOnce();

      // Finding 4b: After needs_portion, natural replies ("I had 250g", "Jeg fik 250g", "Jeg spiste 250g") commit without owner specifying an ID.
      for (const reply of ['I had 250g', 'Jeg fik 250g', 'Jeg spiste 250g']) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
        const turn = piTurn(channel, 'What is in this?', {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2, 3]) },
          nutritionLabelPhoto: reader,
        });
        turn.next('Arla Skyr, 65 kcal and 11 g protein per 100 g.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
        }, turn.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
        turn.next('How much of Arla Skyr did you have?', 'jarvis', 3);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g' },
          },
        }, turn.next(reply, 'dan', 4), signal), `${channel}: ${reply}`).toMatchObject({
          status: 'committed',
          record: { energy_kcal: 163, protein_grams: 27.5, capture_method: expectedCapture },
        });
        expect(reader).toHaveBeenCalledOnce();
      }

      // Finding 4c: "Log this chicken salad" after an unrelated screenshot avoids image download and vision completely.
      const screenshotBytes = vi.fn(async () => Buffer.from([9, 8, 7]));
      const screenshotReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const unrelatedScreenshot = piTurn(channel, 'Look at this calendar screenshot', {
        attachments: screenshotPhoto,
        attachmentBytes: screenshotBytes,
        nutritionLabelPhoto: screenshotReader,
      });
      unrelatedScreenshot.next('I see your calendar.', 'jarvis', 1);
      expect(await unrelatedScreenshot.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Chicken salad', energyKcal: 450 },
      }, unrelatedScreenshot.next('Log this chicken salad', 'dan', 2), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(screenshotBytes).not.toHaveBeenCalled();
      expect(screenshotReader).not.toHaveBeenCalled();
    }

    // Pending needs_portion respects uncertainty, expiry (> 10 min), and unrelated meal isolation.
    const pendingUncertainReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
    const pendingUncertain = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: pendingUncertainReader,
    });
    pendingUncertain.next('Arla Skyr, 65 kcal per 100 g.', 'jarvis', 1);
    expect(await pendingUncertain.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 650 },
    }, pendingUncertain.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_portion' });
    pendingUncertain.next('How much did you have?', 'jarvis', 3);
    expect(await pendingUncertain.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 163 },
    }, pendingUncertain.next('About 250g', 'dan', 4), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });

    const pendingExpiredReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
    const pendingExpired = piTurn('chat', 'What is in this?', {
      attachments: skyrPhoto,
      attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: pendingExpiredReader,
    });
    pendingExpired.next('Arla Skyr, 65 kcal per 100 g.', 'jarvis', 1);
    expect(await pendingExpired.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 650 },
    }, pendingExpired.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_portion' });
    pendingExpired.next('How much did you have?', 'jarvis', 3);
    expect(await pendingExpired.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 163 },
    }, pendingExpired.next('I had 250g', 'dan', 12), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });

    // Intervening correction overrides earlier portion, and unrelated meal after needs_portion never reuses the pending photo.
    const correctedChain = piTurn('chat', 'What is in this skyr?', {
      attachments: skyrPhoto,
      attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
    });
    correctedChain.next('Arla Skyr, 65 kcal per 100 g.', 'jarvis', 1);
    correctedChain.next('I ate 250g of it', 'dan', 2);
    correctedChain.next('Okay, 250 g.', 'jarvis', 3);
    expect(await correctedChain.direct.execute({
      operation: 'log_exact',
      label: {
        mealName: 'Arla Skyr', energyKcal: 195, proteinGrams: 33,
        basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 300, consumedUnit: 'g', portionQuote: '300g' },
      },
    }, correctedChain.next('Actually 300g, log it', 'dan', 4), signal)).toMatchObject({
      status: 'committed', record: { energy_kcal: 195, protein_grams: 33, capture_method: 'photo' },
    });

    const unrelatedAfterPendingReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
    const unrelatedAfterPending = piTurn('chat', 'What is in this skyr?', {
      attachments: skyrPhoto,
      attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
      nutritionLabelPhoto: unrelatedAfterPendingReader,
    });
    unrelatedAfterPending.next('Arla Skyr, 65 kcal per 100 g.', 'jarvis', 1);
    expect(await unrelatedAfterPending.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 650 },
    }, unrelatedAfterPending.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_portion' });
    unrelatedAfterPending.next('How much of Arla Skyr did you have?', 'jarvis', 3);
    expect(await unrelatedAfterPending.direct.execute({
      operation: 'log_exact', label: { mealName: 'Chicken salad', energyKcal: 450 },
    }, unrelatedAfterPending.next('Never mind, log this chicken salad', 'dan', 4), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(unrelatedAfterPendingReader).toHaveBeenCalledOnce();

    // Two fresh preceding photos separated by a Jarvis reply stay ambiguous without attachmentId (ZERO vision calls).
    const twoPrecedingReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const twoPreceding = piTurn('chat', 'First bottle', {
      attachments: bottlePhoto,
      attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1]), [skyrPhoto[0]!.id]: Buffer.from([2]) },
      nutritionLabelPhoto: twoPrecedingReader,
    });
    twoPreceding.next('That is Arla Protein Shake.', 'jarvis', 1);
    twoPreceding.next('Second photo', 'dan', 2, skyrPhoto);
    twoPreceding.next('That is Arla Skyr.', 'jarvis', 3);
    expect(await twoPreceding.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 163 },
    }, twoPreceding.next('Log 250g of it', 'dan', 4), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(twoPrecedingReader).not.toHaveBeenCalled();
  });

  it('blocker 1: package-size descriptions never override uncertainty or imply whole-pack consumption on Chat and Voice', async () => {
    const bottlePhoto = [{ id: '77777777-7777-4777-8777-777777777701', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '77777777-7777-4777-8777-777777777702', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';
      // Single-unit 500ml shake: "I drank about half of this" -> "It's a 500ml bottle, log it" MUST preserve uncertainty with ZERO vision/write calls.
      const shakeBytes = vi.fn(async () => Buffer.from([1, 2]));
      const shakeReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const shakeTurn = piTurn(channel, 'I drank about half of this', {
        attachments: bottlePhoto,
        attachmentBytes: shakeBytes,
        nutritionLabelPhoto: shakeReader,
      });
      shakeTurn.next('Arla Protein Shake is 81 kcal per 100 ml.', 'jarvis', 1);
      expect(await shakeTurn.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
      }, shakeTurn.next("It's a 500ml bottle, log it", 'dan', 2), signal), `${channel}: 500ml description`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(shakeTurn.publish).not.toHaveBeenCalled();
      expect(shakeBytes).not.toHaveBeenCalled();
      expect(shakeReader).not.toHaveBeenCalled();

      // 1kg multi-serving skyr: package-size questions/descriptions + "Log it" MUST return needs_portion (never 650 kcal / 1000g).
      for (const prompt of [
        "What's in this 1kg tub?",
        "What's in the 1kg tub?",
        'Hvad er der i denne 1kg bøtte?',
        'I bought a 1kg skyr tub',
      ]) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
        const turn = piTurn(channel, prompt, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: reader,
        });
        turn.next('Arla Skyr, 65 kcal and 11 g protein per 100 g.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
        }, turn.next('Log it', 'dan', 2), signal), `${channel}: ${prompt}`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      // Positive contrasts: actual measured amount from a described 1kg tub, and explicit whole-package consumption.
      const measured = piTurn(channel, 'I ate 250g of this 1kg tub', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      expect(await measured.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        },
      }, measured.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 163, capture_method: expectedCapture } });

      const wholePack = piTurn(channel, 'I ate the whole 1kg tub', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      expect(await wholePack.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1, consumedUnit: 'package' },
        },
      }, wholePack.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 650, capture_method: expectedCapture } });
    }
  });

  it('blocker 2: isolates meal-bound portions, invalidates pending continuation on unrelated turns/truncation/errors, and keeps attachmentId image-only on Chat and Voice', async () => {
    const bottlePhoto = [{ id: '77777777-7777-4777-8777-777777777711', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '77777777-7777-4777-8777-777777777712', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      // Pending skyr needs_portion -> unrelated "Actually I had 200g chicken for lunch" -> "Actually log the skyr" must NEVER log 200g skyr.
      const skyrReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
      const pendingTurn = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: skyrReader,
      });
      pendingTurn.next('Arla Skyr, 65 kcal and 11 g protein per 100 g.', 'jarvis', 1);
      expect(await pendingTurn.direct.execute({
        operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 650 },
      }, pendingTurn.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
      pendingTurn.next('How much of Arla Skyr did you have?', 'jarvis', 1);
      pendingTurn.next('Actually I had 200g chicken for lunch', 'dan', 1);
      pendingTurn.next('Got it, noted.', 'jarvis', 1);
      const afterChicken = await pendingTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g' },
        },
      }, pendingTurn.next('Actually log the skyr', 'dan', 1), signal);
      expect(afterChicken, `${channel}: skyr after chicken`).toMatchObject({ intakeLogged: false });
      expect(afterChicken.status).not.toBe('committed');
      expect(pendingTurn.publish).not.toHaveBeenCalled();

      // Even if PI explicitly supplies attachmentId on "Actually log the skyr", the unrelated 200g chicken turn is excluded so it asks for portion (never 200g skyr).
      expect(await pendingTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
          attachmentId: skyrPhoto[0]!.id,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g' },
        },
      }, pendingTurn.next('Actually log the skyr', 'dan', 1), signal), `${channel}: skyr after chicken with attachmentId`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(pendingTurn.publish).not.toHaveBeenCalled();

      // Explicit attachmentId A for shake ("about half") -> unrelated "I drank 500ml water" -> "Log the protein shake" MUST stay uncertain with ZERO vision calls.
      const shakeBytes = vi.fn(async () => Buffer.from([1, 2]));
      const shakeReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const shakeTurn = piTurn(channel, 'I drank about half', {
        attachments: bottlePhoto,
        attachmentBytes: shakeBytes,
        nutritionLabelPhoto: shakeReader,
      });
      shakeTurn.next('Arla Protein Shake is 405 kcal for the bottle.', 'jarvis', 1);
      shakeTurn.next('I drank 500ml water', 'dan', 1);
      shakeTurn.next('Good to stay hydrated.', 'jarvis', 1);
      expect(await shakeTurn.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48, attachmentId: bottlePhoto[0]!.id },
      }, shakeTurn.next('Log the protein shake', 'dan', 1), signal), `${channel}: shake after water`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(shakeTurn.publish).not.toHaveBeenCalled();
      expect(shakeBytes).not.toHaveBeenCalled();
      expect(shakeReader).not.toHaveBeenCalled();

      // Intervening uncertainty on a separate turn also survives an unrelated "I drank 500ml water" turn under explicit attachmentId.
      const midUncertainBytes = vi.fn(async () => Buffer.from([1, 2]));
      const midUncertainReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const midUncertainTurn = piTurn(channel, 'What is in this bottle?', {
        attachments: bottlePhoto,
        attachmentBytes: midUncertainBytes,
        nutritionLabelPhoto: midUncertainReader,
      });
      midUncertainTurn.next('Arla Protein Shake is 405 kcal.', 'jarvis', 1);
      midUncertainTurn.next('I drank about half', 'dan', 1);
      midUncertainTurn.next('Got it.', 'jarvis', 1);
      midUncertainTurn.next('I drank 500ml water', 'dan', 1);
      midUncertainTurn.next('Noted.', 'jarvis', 1);
      expect(await midUncertainTurn.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48, attachmentId: bottlePhoto[0]!.id },
      }, midUncertainTurn.next('Log the protein shake', 'dan', 1), signal), `${channel}: intervening uncertainty after water`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(midUncertainTurn.publish).not.toHaveBeenCalled();
      expect(midUncertainBytes).not.toHaveBeenCalled();
      expect(midUncertainReader).not.toHaveBeenCalled();
    }

    // Truncated history invalidates pending continuation (no gap bypass, zero vision/writes).
    const truncBytes = vi.fn(async () => Buffer.from([1, 2]));
    const truncReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
    const truncTurn = piTurn('chat', 'What is in this skyr?', {
      attachments: skyrPhoto,
      attachmentBytes: truncBytes,
      nutritionLabelPhoto: truncReader,
      historyLimit: 20,
    });
    truncTurn.next('Arla Skyr, 65 kcal per 100 g.', 'jarvis', 1);
    expect(await truncTurn.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 650 },
    }, truncTurn.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion' });
    for (let i = 0; i < 22; i += 1) truncTurn.next(`chatter ${i}`, 'jarvis', 0);
    truncBytes.mockClear();
    truncReader.mockClear();
    expect(await truncTurn.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 163 },
    }, truncTurn.next('I had 250g', 'dan', 1), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(truncTurn.publish).not.toHaveBeenCalled();
    expect(truncBytes).not.toHaveBeenCalled();
    expect(truncReader).not.toHaveBeenCalled();

    // Unreadable history fails closed and invalidates pending continuation (zero vision/writes).
    let failHistory = false;
    const errBytes = vi.fn(async () => Buffer.from([1, 2]));
    const errReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
    const errTurn = piTurn('chat', 'What is in this skyr?', {
      attachments: skyrPhoto,
      attachmentBytes: errBytes,
      nutritionLabelPhoto: errReader,
      historyError: ({ sessionId }) => (failHistory && sessionId ? new Error('history store unavailable') : null),
    });
    errTurn.next('Arla Skyr, 65 kcal per 100 g.', 'jarvis', 1);
    expect(await errTurn.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 650 },
    }, errTurn.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion' });
    failHistory = true;
    errBytes.mockClear();
    errReader.mockClear();
    expect(await errTurn.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 163 },
    }, errTurn.next('I had 250g', 'dan', 1), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(errTurn.publish).not.toHaveBeenCalled();
    expect(errBytes).not.toHaveBeenCalled();
    expect(errReader).not.toHaveBeenCalled();
    failHistory = false;
    // Pending continuation was invalidated by the history error and must not resurface.
    expect(await errTurn.direct.execute({
      operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 163 },
    }, errTurn.next('I had 250g', 'dan', 1), signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(errTurn.publish).not.toHaveBeenCalled();
    expect(errReader).not.toHaveBeenCalled();

    // Missing/truncated explicit attachmentId and attachment bytes read failure fail closed with zero vision/writes.
    const missingIdBytes = vi.fn(async () => Buffer.from([1, 2]));
    const missingIdReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const missingIdTurn = piTurn('chat', 'Log this bottle', {
      attachments: bottlePhoto,
      attachmentBytes: missingIdBytes,
      nutritionLabelPhoto: missingIdReader,
    });
    expect(await missingIdTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405, attachmentId: '99999999-9999-4999-8999-999999999999' },
    }, missingIdTurn.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(missingIdTurn.publish).not.toHaveBeenCalled();
    expect(missingIdBytes).not.toHaveBeenCalled();
    expect(missingIdReader).not.toHaveBeenCalled();

    const failedReadReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
    const failedReadTurn = piTurn('chat', 'Log this bottle', {
      attachments: bottlePhoto,
      attachmentReadError: new Error('blob read failed'),
      nutritionLabelPhoto: failedReadReader,
    });
    expect(await failedReadTurn.direct.execute({
      operation: 'log_exact',
      label: { mealName: 'Arla Protein Shake', energyKcal: 405, attachmentId: bottlePhoto[0]!.id },
    }, failedReadTurn.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(failedReadTurn.publish).not.toHaveBeenCalled();
    expect(failedReadReader).not.toHaveBeenCalled();
  });

  it('blocker 3: Danish glyphs in food names never turn English "to" into 2 on Chat and Voice', async () => {
    for (const channel of ['chat', 'voice'] as const) {
      // "Add rugbrød to lunch, 100 kcal per slice" must NEVER authorize 2 slices (200 kcal).
      const rugbrodNoCount = piTurn(channel, 'Add rugbrød to lunch, 100 kcal per slice');
      expect(await rugbrodNoCount.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Rugbrød', energyKcal: 200, basis: { kind: 'per_serving', energy: 100, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } },
      }, rugbrodNoCount.request, signal), `${channel}: rugbrød 2`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(rugbrodNoCount.publish).not.toHaveBeenCalled();

      // "Log a blåbær bar to lunch, 200 kcal per bar" yields 1 (200 kcal), NEVER 2 (400 kcal).
      const blabaerWrong = piTurn(channel, 'Log a blåbær bar to lunch, 200 kcal per bar');
      expect(await blabaerWrong.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Blåbær bar', energyKcal: 400, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving' } },
      }, blabaerWrong.request, signal), `${channel}: blåbær 2`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(blabaerWrong.publish).not.toHaveBeenCalled();

      const blabaerRight = piTurn(channel, 'Log a blåbær bar to lunch, 200 kcal per bar');
      expect(await blabaerRight.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Blåbær bar', energyKcal: 200, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving', portionQuote: 'a blåbær bar' } },
      }, blabaerRight.request, signal), `${channel}: blåbær 1`).toMatchObject({ status: 'committed', record: { energy_kcal: 200 } });

      // "Log 1 rugbrød to lunch, 100 kcal per slice" is 1 slice (not a contradictory count).
      const oneRugbrod = piTurn(channel, 'Log 1 rugbrød to lunch, 100 kcal per slice');
      expect(await oneRugbrod.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Rugbrød', energyKcal: 100, basis: { kind: 'per_serving', energy: 100, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving', portionQuote: '1 rugbrød' } },
      }, oneRugbrod.request, signal), `${channel}: 1 rugbrød`).toMatchObject({ status: 'committed', record: { energy_kcal: 100 } });

      // Keep Danish "to yoghurter".
      const toYoghurter = piTurn(channel, 'Jeg fik to yoghurter, 150 kcal pr. yoghurt');
      expect(await toYoghurter.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Yoghurter', energyKcal: 300, basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to yoghurter' } },
      }, toYoghurter.request, signal), `${channel}: to yoghurter`).toMatchObject({ status: 'committed', record: { energy_kcal: 300 } });
    }
  });

  it('blocker 4: container articles ("a bowl/pack/box of ...") never count contents on Chat and Voice', async () => {
    for (const channel of ['chat', 'voice'] as const) {
      for (const bad of [
        { text: 'I had a bowl of biscuits, 120 kcal per 2 biscuits', mealName: 'Biscuits', energyKcal: 60, basisQty: 2 },
        { text: 'I had a pack of biscuits, 120 kcal per 2 biscuits', mealName: 'Biscuits', energyKcal: 60, basisQty: 2 },
        { text: 'I had a bowl of cookies, 120 kcal per 2 cookies', mealName: 'Cookies', energyKcal: 60, basisQty: 2 },
        { text: 'I had a box of bars, 200 kcal per bar', mealName: 'Bars', energyKcal: 200, basisQty: 1 },
      ]) {
        const turn = piTurn(channel, bad.text);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: bad.mealName,
            energyKcal: bad.energyKcal,
            basis: { kind: 'per_serving', basisQuantity: bad.basisQty, basisUnit: 'serving', energy: bad.basisQty * bad.energyKcal, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving' },
          },
        }, turn.request, signal), `${channel}: ${bad.text}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      // Preserve clear singular item and explicit quantities.
      const oneBar = piTurn(channel, 'I had a bar, 200 kcal per bar');
      expect(await oneBar.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Bar', energyKcal: 200, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving', portionQuote: 'a bar' } },
      }, oneBar.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 200 } });

      const oneBiscuit = piTurn(channel, 'I had a biscuit, 120 kcal per 2 biscuits');
      expect(await oneBiscuit.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Biscuit', energyKcal: 60, basis: { kind: 'per_serving', basisQuantity: 2, basisUnit: 'serving', energy: 120, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'serving', portionQuote: 'a biscuit' } },
      }, oneBiscuit.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 60 } });
    }
  });

  it('review group 1: capacity descriptions never override uncertainty or imply consumption on photo or text in Chat and Voice', async () => {
    const bottlePhoto = [{ id: '88888888-8888-4888-8888-888888888801', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '88888888-8888-4888-8888-888888888802', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';
      for (const followUp of [
        'The bottle is 500ml, log it',
        'It’s 500ml, log it',
        '500ml bottle, log it',
        'It’s a 500ml shake, log it',
      ]) {
        const bytesSpy = vi.fn(async () => Buffer.from([1, 2]));
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
        const turn = piTurn(channel, 'I drank about half of this', {
          attachments: bottlePhoto,
          attachmentBytes: bytesSpy,
          nutritionLabelPhoto: reader,
        });
        turn.next('Arla Protein Shake is 81 kcal per 100 ml.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 500, consumedUnit: 'ml', portionQuote: '500ml' },
          },
        }, turn.next(followUp, 'dan', 2), signal), `${channel}: ${followUp}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();
        expect(bytesSpy).not.toHaveBeenCalled();
        expect(reader).not.toHaveBeenCalled();
      }

      for (const prompt of [
        'What’s in this 1kg skyr?',
        'This tub is 1kg, what’s in it?',
        'I bought 1kg skyr',
      ]) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
        const turn = piTurn(channel, prompt, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: reader,
        });
        turn.next('Arla Skyr is 65 kcal and 11 g protein per 100 g.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
        }, turn.next('Log it', 'dan', 2), signal), `${channel}: ${prompt}`).toMatchObject({ status: 'needs_portion', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      const textBought = piTurn(channel, 'I bought 1kg skyr, 65 kcal per 100g');
      expect(await textBought.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Skyr', energyKcal: 650,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 1, consumedUnit: 'kg', portionQuote: '1kg' },
        },
      }, textBought.request, signal), `${channel}: text bought 1kg`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(textBought.publish).not.toHaveBeenCalled();

      // Positive contrasts: measured amount and Danish explicit whole-package consumption still commit.
      const wholeDa = piTurn(channel, 'Jeg spiste hele den 1kg bøtte', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      expect(await wholeDa.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1, consumedUnit: 'package', portionQuote: 'hele den 1kg bøtte' },
        },
      }, wholeDa.request, signal)).toMatchObject({ status: 'committed', record: { energy_kcal: 650, capture_method: expectedCapture } });
    }
  });

  it('review group 2: fractional package phrases scale to the fraction and reject wrong-full proposals in Chat and Voice', async () => {
    const bottlePhoto = [{ id: '88888888-8888-4888-8888-888888888811', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '88888888-8888-4888-8888-888888888812', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';
      for (const phrase of [
        'I drank half of the 500ml bottle',
        'half a 500ml bottle',
        'en halv 500ml flaske',
      ]) {
        const turn = piTurn(channel, phrase, {
          attachments: bottlePhoto,
          attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel)),
        });
        // Wrong full-bottle proposal (405 kcal) must be rejected.
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
        }, turn.request, signal), `${channel}: full rejected for ${phrase}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();

        // Valid half-bottle proposal (250 ml = 203 kcal, 24 g protein) commits.
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: phrase.replace(/^I drank /u, '') },
          },
        }, turn.request, signal), `${channel}: half commits for ${phrase}`).toMatchObject({
          status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
        });
      }

      // Photo: half of the 1kg tub -> 500g = 325 kcal (reject 650).
      const halfTubPhoto = piTurn(channel, 'I ate half of the 1kg tub', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      expect(await halfTubPhoto.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
      }, halfTubPhoto.request, signal), `${channel}: full 1kg rejected`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(await halfTubPhoto.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 325, proteinGrams: 55,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 0.5, consumedUnit: 'package', portionQuote: 'half of the 1kg tub' },
        },
      }, halfTubPhoto.request, signal), `${channel}: half 1kg photo commits`).toMatchObject({
        status: 'committed', record: { energy_kcal: 325, protein_grams: 55, capture_method: expectedCapture },
      });

      // Text-only: half of the 1kg tub, 65 kcal per 100g -> 500g = 325 kcal (reject 650).
      const halfTubText = piTurn(channel, 'I had half of the 1kg tub, 65 kcal per 100g');
      expect(await halfTubText.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Skyr', energyKcal: 650,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 1000, consumedUnit: 'g' },
        },
      }, halfTubText.request, signal), `${channel}: text full 1kg rejected`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(await halfTubText.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Skyr', energyKcal: 325,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 500, consumedUnit: 'g', portionQuote: 'half of the 1kg tub' },
        },
      }, halfTubText.request, signal), `${channel}: text half 1kg commits`).toMatchObject({
        status: 'committed', record: { energy_kcal: 325 },
      });
    }
  });

  it('review group 3: explicit attachmentId isolates current-turn foreign weights and intervening photos in Chat and Voice', async () => {
    const skyrPhoto = [{ id: '88888888-8888-4888-8888-888888888821', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const shakePhoto = [{ id: '88888888-8888-4888-8888-888888888822', name: 'shake.jpg', contentType: 'image/jpeg', size: 1200 }];
    const otherPhoto = [{ id: '88888888-8888-4888-8888-888888888823', name: 'oats.jpg', contentType: 'image/jpeg', size: 1400 }];
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      // Current-turn foreign weight ("200g chicken") must not supply weight to skyr A even with explicit attachmentId A.
      const foreignCurrentSkyr = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      foreignCurrentSkyr.next('Arla Skyr is 65 kcal per 100 g.', 'jarvis', 1);
      expect(await foreignCurrentSkyr.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
          attachmentId: skyrPhoto[0]!.id,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g', portionQuote: '200g' },
        },
      }, foreignCurrentSkyr.next('I had 200g chicken for lunch, also log the skyr', 'dan', 2), signal), `${channel}: current foreign 200g chicken`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(foreignCurrentSkyr.publish).not.toHaveBeenCalled();

      // Current-turn foreign weight ("500ml water") must not override earlier uncertain shake A with explicit attachmentId A.
      const foreignWaterBytes = vi.fn(async () => Buffer.from([1, 2]));
      const foreignWaterReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const foreignCurrentShake = piTurn(channel, 'I drank about half', {
        attachments: shakePhoto,
        attachmentBytes: foreignWaterBytes,
        nutritionLabelPhoto: foreignWaterReader,
      });
      foreignCurrentShake.next('Arla Protein Shake is 405 kcal.', 'jarvis', 1);
      expect(await foreignCurrentShake.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
          attachmentId: shakePhoto[0]!.id,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 500, consumedUnit: 'ml', portionQuote: '500ml' },
        },
      }, foreignCurrentShake.next('I drank 500ml water, log the protein shake', 'dan', 2), signal), `${channel}: current foreign 500ml water`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(foreignCurrentShake.publish).not.toHaveBeenCalled();
      expect(foreignWaterBytes).not.toHaveBeenCalled();
      expect(foreignWaterReader).not.toHaveBeenCalled();

      // Intervening photo B with "I had 200g of this" must never supply weight to older photo A, even with A's attachmentId.
      const photoBInline = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]), [otherPhoto[0]!.id]: Buffer.from([3, 4]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      photoBInline.next('Arla Skyr is 65 kcal per 100 g.', 'jarvis', 1);
      photoBInline.next('I had 200g of this', 'dan', 1, otherPhoto);
      photoBInline.next('Noted.', 'jarvis', 1);
      expect(await photoBInline.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
          attachmentId: skyrPhoto[0]!.id,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g', portionQuote: '200g' },
        },
      }, photoBInline.next('Log the skyr', 'dan', 1), signal), `${channel}: photo B inline 200g`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(photoBInline.publish).not.toHaveBeenCalled();

      // Intervening photo B followed by separate turn "I had 200g" must never supply weight to older photo A, even with A's attachmentId.
      const photoBSeparate = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]), [otherPhoto[0]!.id]: Buffer.from([3, 4]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      photoBSeparate.next('Arla Skyr is 65 kcal per 100 g.', 'jarvis', 1);
      photoBSeparate.next('What is in this?', 'dan', 1, otherPhoto);
      photoBSeparate.next('That is oats.', 'jarvis', 1);
      photoBSeparate.next('I had 200g', 'dan', 1);
      photoBSeparate.next('Got it.', 'jarvis', 1);
      expect(await photoBSeparate.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
          attachmentId: skyrPhoto[0]!.id,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g' },
        },
      }, photoBSeparate.next('Log the skyr', 'dan', 1), signal), `${channel}: photo B then 200g`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(photoBSeparate.publish).not.toHaveBeenCalled();
    }
  });

  it('review group 4: unknown filler words preserve uncertainty and allow natural needs_portion replies in Chat and Voice', async () => {
    const shakePhoto = [{ id: '88888888-8888-4888-8888-888888888831', name: 'shake.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '88888888-8888-4888-8888-888888888832', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const oatsPhoto = [{ id: '88888888-8888-4888-8888-888888888833', name: 'oats.jpg', contentType: 'image/jpeg', size: 1400 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const oatsBoxLabel = {
      productName: 'Rolled Oats',
      packageQuantity: 500, packageUnit: 'g' as const,
      servingQuantity: 50, servingUnit: 'g' as const, servingsPerPackage: 10,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 380, energyUnit: 'kcal' as const, proteinGrams: 13, carbohydratesGrams: 60, fatGrams: 7, fiberGrams: 10 },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel | typeof oatsBoxLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';

      // "I guess I drank about half" -> "Log the protein shake" with attachmentId MUST preserve uncertainty (ZERO vision calls).
      const guessBytes = vi.fn(async () => Buffer.from([1, 2]));
      const guessReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const guessTurn = piTurn(channel, 'What is in this bottle?', {
        attachments: shakePhoto,
        attachmentBytes: guessBytes,
        nutritionLabelPhoto: guessReader,
      });
      guessTurn.next('Arla Protein Shake is 405 kcal.', 'jarvis', 1);
      guessTurn.next('I guess I drank about half', 'dan', 1);
      guessTurn.next('Got it.', 'jarvis', 1);
      expect(await guessTurn.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48, attachmentId: shakePhoto[0]!.id },
      }, guessTurn.next('Log the protein shake', 'dan', 1), signal), `${channel}: guess about half`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(guessTurn.publish).not.toHaveBeenCalled();
      expect(guessBytes).not.toHaveBeenCalled();
      expect(guessReader).not.toHaveBeenCalled();

      // Natural direct needs_portion replies with ordinary fillers.
      const servingReplies: readonly { reply: string; energyKcal: number; proteinGrams: number; consumedQuantity: number; portionQuote: string }[] = [
        { reply: 'I had two servings', energyKcal: 380, proteinGrams: 13, consumedQuantity: 2, portionQuote: 'two servings' },
        { reply: 'Jeg fik halvanden portion', energyKcal: 285, proteinGrams: 9.75, consumedQuantity: 1.5, portionQuote: 'halvanden portion' },
      ];
      for (const item of servingReplies) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(oatsBoxLabel));
        const turn = piTurn(channel, 'What is in this?', {
          attachments: oatsPhoto,
          attachmentBytes: { [oatsPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: reader,
        });
        turn.next('Rolled Oats, 380 kcal per 100 g, 50 g serving.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact', label: { mealName: 'Rolled Oats', energyKcal: 190 },
        }, turn.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion' });
        turn.next('How much of Rolled Oats did you have?', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Rolled Oats', energyKcal: item.energyKcal, proteinGrams: item.proteinGrams,
            basis: { kind: 'per_100g', energy: 380, energyUnit: 'kcal', proteinGrams: 13, consumedQuantity: item.consumedQuantity, consumedUnit: 'serving', portionQuote: item.portionQuote },
          },
        }, turn.next(item.reply, 'dan', 1), signal), `${channel}: ${item.reply}`).toMatchObject({
          status: 'committed', record: { energy_kcal: item.energyKcal, capture_method: expectedCapture },
        });
        expect(reader).toHaveBeenCalledOnce();
      }

      const skyrReplies: readonly { reply: string; energyKcal: number; proteinGrams: number; consumedQuantity: number; consumedUnit: 'g' | 'package'; portionQuote: string }[] = [
        { reply: 'Sorry, I meant 150g', energyKcal: 98, proteinGrams: 16.5, consumedQuantity: 150, consumedUnit: 'g', portionQuote: '150g' },
        { reply: 'Okay, 250g', energyKcal: 163, proteinGrams: 27.5, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        { reply: 'Honestly, 250g', energyKcal: 163, proteinGrams: 27.5, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        { reply: 'Jeg fik kun 250g', energyKcal: 163, proteinGrams: 27.5, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        { reply: 'I ate all of it', energyKcal: 650, proteinGrams: 110, consumedQuantity: 1, consumedUnit: 'package', portionQuote: 'all of it' },
        { reply: 'Jeg spiste en hel bøtte', energyKcal: 650, proteinGrams: 110, consumedQuantity: 1, consumedUnit: 'package', portionQuote: 'en hel bøtte' },
      ];
      for (const item of skyrReplies) {
        const reader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel));
        const turn = piTurn(channel, 'What is in this?', {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: reader,
        });
        turn.next('Arla Skyr, 65 kcal and 11 g protein per 100 g.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact', label: { mealName: 'Arla Skyr', energyKcal: 650 },
        }, turn.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion' });
        turn.next('How much of Arla Skyr did you have?', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: item.energyKcal, proteinGrams: item.proteinGrams,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: item.consumedQuantity, consumedUnit: item.consumedUnit, portionQuote: item.portionQuote },
          },
        }, turn.next(item.reply, 'dan', 1), signal), `${channel}: ${item.reply}`).toMatchObject({
          status: 'committed', record: { energy_kcal: item.energyKcal, capture_method: expectedCapture },
        });
        expect(reader).toHaveBeenCalledOnce();
      }
    }
  });

  it('review group 5: Danish numeric "to" works without a closed noun list while keeping English "to" separate in Chat and Voice', async () => {
    for (const channel of ['chat', 'voice'] as const) {
      const positiveCases: readonly { text: string; label: Record<string, unknown>; expectedKcal: number }[] = [
        {
          text: 'Jeg fik to proteinbarer, 200 kcal pr. bar',
          label: { mealName: 'Proteinbarer', energyKcal: 400, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to proteinbarer' } },
          expectedKcal: 400,
        },
        {
          text: 'Jeg fik to store skiver rugbrød, 100 kcal pr. skive',
          label: { mealName: 'Rugbrød', energyKcal: 200, basis: { kind: 'per_serving', energy: 100, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to store skiver rugbrød' } },
          expectedKcal: 200,
        },
        {
          text: 'Jeg fik to bananer på 100 kcal hver',
          label: { mealName: 'Bananer', energyKcal: 200, basis: { kind: 'per_serving', energy: 100, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to bananer' } },
          expectedKcal: 200,
        },
        {
          text: 'Jeg fik to boller, 150 kcal pr. stk.',
          label: { mealName: 'Boller', energyKcal: 300, basis: { kind: 'per_serving', energy: 150, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to boller' } },
          expectedKcal: 300,
        },
        {
          text: 'Jeg fik to boller på 80 g hver, 250 kcal pr. 100 g',
          label: { mealName: 'Boller', energyKcal: 400, basis: { kind: 'per_100g', energy: 250, energyUnit: 'kcal', consumedQuantity: 80, consumedUnit: 'g', itemCount: 2, portionQuote: 'to boller på 80 g hver' } },
          expectedKcal: 400,
        },
        {
          text: 'Jeg fik to boller på 80 g hver, 250 kcal pr. 100 g',
          label: { mealName: 'Boller', energyKcal: 400, basis: { kind: 'per_100g', energy: 250, energyUnit: 'kcal', consumedQuantity: 160, consumedUnit: 'g', portionQuote: 'to boller på 80 g hver' } },
          expectedKcal: 400,
        },
      ];
      for (const item of positiveCases) {
        const turn = piTurn(channel, item.text);
        expect(await turn.direct.execute({ operation: 'log_exact', label: item.label }, turn.request, signal), `${channel}: ${item.text}`)
          .toMatchObject({ status: 'committed', record: { energy_kcal: item.expectedKcal } });
      }

      // Wrong unmultiplied proposal on Danish per-item weight is still rejected.
      const unmultiplied = piTurn(channel, 'Jeg fik to boller på 80 g hver, 250 kcal pr. 100 g');
      expect(await unmultiplied.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Boller', energyKcal: 200, basis: { kind: 'per_100g', energy: 250, energyUnit: 'kcal', consumedQuantity: 80, consumedUnit: 'g' } },
      }, unmultiplied.request, signal), `${channel}: unmultiplied 80g`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(unmultiplied.publish).not.toHaveBeenCalled();
    }
  });

  it('rejects omitted, mismatched, and wrong-source structured consumption evidence on Chat and Voice', async () => {
    const skyrPhoto = [{ id: '88888888-8888-4888-8888-888888888841', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };

    for (const channel of ['chat', 'voice'] as const) {
      // Omitted consumedUnit when consumedQuantity is supplied.
      const missingUnit = piTurn(channel, '250 g skyr, 65 kcal per 100 g');
      expect(await missingUnit.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Skyr', energyKcal: 163, basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250 } },
      }, missingUnit.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(missingUnit.publish).not.toHaveBeenCalled();

      // Mismatched portionQuote value vs consumedQuantity.
      const mismatchedQuote = piTurn(channel, 'I ate 250 g skyr, 65 kcal per 100 g');
      expect(await mismatchedQuote.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Skyr', energyKcal: 195, basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 300, consumedUnit: 'g', portionQuote: '250 g' } },
      }, mismatchedQuote.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(mismatchedQuote.publish).not.toHaveBeenCalled();

      // Wrong-source evidence: portionQuote taken from Jarvis's reply rather than an owner turn.
      const jarvisQuote = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
          label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
        })),
      });
      jarvisQuote.next('A typical bowl is 250g, which is 163 kcal.', 'jarvis', 1);
      expect(await jarvisQuote.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        },
      }, jarvisQuote.next('Log it', 'dan', 2), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
      expect(jarvisQuote.publish).not.toHaveBeenCalled();

      // Mismatched packageQuantity vs verified photo package capacity.
      const wrongPkg = piTurn(channel, 'I ate half of this tub', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
          label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
        })),
      });
      expect(await wrongPkg.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 325,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 0.5, consumedUnit: 'package', packageQuantity: 500, packageUnit: 'g', portionQuote: 'half of this tub' },
        },
      }, wrongPkg.request, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(wrongPkg.publish).not.toHaveBeenCalled();
    }

    // Real health_food JSON Schema exposes the structured consumption-evidence fields cleanly.
    const schema = piTurn('chat', 'hi').direct.inputSchema as {
      properties?: { label?: { properties?: { attachmentId?: unknown; basis?: { properties?: Record<string, unknown> } } } };
    };
    const basisProps = schema.properties?.label?.properties?.basis?.properties ?? {};
    expect(schema.properties?.label?.properties?.attachmentId).toBeDefined();
    expect(Object.keys(basisProps)).toEqual(expect.arrayContaining([
      'kind', 'basisQuantity', 'basisUnit', 'energy', 'energyUnit',
      'consumedQuantity', 'consumedUnit', 'packageQuantity', 'packageUnit', 'itemCount', 'portionQuote',
    ]));
  });

  it('recheck blocker 1: fractions govern capacity with possessives, qualifiers, and parentheses on Chat and Voice', async () => {
    const bottlePhoto = [{ id: '99999999-9999-4999-8999-999999999901', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '99999999-9999-4999-8999-999999999902', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';
      for (const item of [
        { text: 'I drank half of my 500ml bottle', quote: 'half of my 500ml bottle' },
        { text: 'Jeg drak halvdelen af min 500ml flaske', quote: 'halvdelen af min 500ml flaske' },
        { text: 'I drank half a bottle (500ml)', quote: 'half a bottle (500ml)' },
        { text: 'I drank half of my cold 500ml bottle', quote: 'half of my cold 500ml bottle' },
      ]) {
        const turn = piTurn(channel, item.text, {
          attachments: bottlePhoto,
          attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel)),
        });
        // Adversarial full-bottle proposal (405 kcal) must be rejected with zero writes.
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 500, consumedUnit: 'ml', portionQuote: '500ml' },
          },
        }, turn.request, signal), `${channel}: reject full 405 for ${item.text}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();

        // Expected half-bottle proposal (250 ml = 203 kcal, 24 g protein) commits.
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: item.quote },
          },
        }, turn.request, signal), `${channel}: accept 250ml for ${item.text}`).toMatchObject({
          status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
        });
      }

      // Core invariant: an unconsumed sub-unit fraction never silently falls back to a full 500ml unit.
      const brokenFraction = piTurn(channel, 'I drank half — from this 500ml bottle', {
        attachments: bottlePhoto,
        attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel)),
      });
      expect(await brokenFraction.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
      }, brokenFraction.request, signal), `${channel}: reject full 405 when fraction is unconsumed`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(brokenFraction.publish).not.toHaveBeenCalled();

      // Half of my 1kg tub -> 500g / 325 kcal, never 650 kcal.
      const halfMyTub = piTurn(channel, 'I ate half of my 1kg tub', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      expect(await halfMyTub.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1000, consumedUnit: 'g', portionQuote: '1kg' },
        },
      }, halfMyTub.request, signal), `${channel}: reject 650 for half of my 1kg tub`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(halfMyTub.publish).not.toHaveBeenCalled();
      expect(await halfMyTub.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 325, proteinGrams: 55,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 0.5, consumedUnit: 'package', packageQuantity: 1, packageUnit: 'kg', portionQuote: 'half of my 1kg tub' },
        },
      }, halfMyTub.request, signal), `${channel}: accept 325 for half of my 1kg tub`).toMatchObject({
        status: 'committed', record: { energy_kcal: 325, protein_grams: 55, capture_method: expectedCapture },
      });
    }
  });

  it('recheck blocker 2: polite question requests and predicate portion replies save the requested portion without weakening capacity/purchase/inquiry guards on Chat and Voice', async () => {
    const bottlePhoto = [{ id: '99999999-9999-4999-8999-999999999911', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '99999999-9999-4999-8999-999999999912', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';

      for (const question of [
        'Can you log 250ml of this?',
        'Kan du logge 250ml af denne?',
      ]) {
        const turn = piTurn(channel, question, {
          attachments: bottlePhoto,
          attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel)),
        });
        // Adversarial full-bottle proposal (500 ml / 405 kcal) must NEVER commit.
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
        }, turn.request, signal), `${channel}: reject 500ml for ${question}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();

        // Exact 250 ml / 203 kcal commits cleanly.
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: '250ml' },
          },
        }, turn.request, signal), `${channel}: commit 250ml for ${question}`).toMatchObject({
          status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
        });
      }

      // Text-only polite question: "Can you log 250g skyr, 65 kcal per 100g?"
      const textQuestion = piTurn(channel, 'Can you log 250g skyr, 65 kcal per 100g?');
      expect(await textQuestion.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Skyr', energyKcal: 163,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        },
      }, textQuestion.request, signal), `${channel}: text question`).toMatchObject({
        status: 'committed', record: { energy_kcal: 163 },
      });

      // Pending needs_portion replies: "That's 250g", "Det er 250g", "My portion is 250g".
      for (const reply of ['That’s 250g', 'Det er 250g', 'My portion is 250g']) {
        const turn = piTurn(channel, 'What is in this skyr?', {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
        });
        turn.next('Arla Skyr is 65 kcal per 100 g.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
        }, turn.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
        turn.next('How much of Arla Skyr did you have?', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
          },
        }, turn.next(reply, 'dan', 1), signal), `${channel}: pending reply ${reply}`).toMatchObject({
          status: 'committed', record: { energy_kcal: 163, protein_grams: 27.5, capture_method: expectedCapture },
        });
      }

      // Pending reply describing tub capacity ("The tub is 1kg") still asks for portion (zero writes).
      const pendingCapacity = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      pendingCapacity.next('Arla Skyr is 65 kcal per 100 g.', 'jarvis', 1);
      expect(await pendingCapacity.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
      }, pendingCapacity.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
      pendingCapacity.next('How much of Arla Skyr did you have?', 'jarvis', 1);
      expect(await pendingCapacity.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1000, consumedUnit: 'g', portionQuote: '1kg' },
        },
      }, pendingCapacity.next('The tub is 1kg', 'dan', 1), signal), `${channel}: pending capacity stays needs_portion`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(pendingCapacity.publish).not.toHaveBeenCalled();
    }
  });

  it('recheck blocker 3: preserves natural prepositions/time/polite tails and isolates foreign weights and counts in both orders across photo, pending, explicit ID, and text paths on Chat and Voice', async () => {
    const bottlePhoto = [{ id: '99999999-9999-4999-8999-999999999921', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const skyrPhoto = [{ id: '99999999-9999-4999-8999-999999999922', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const readResult = (label: typeof bottleLabel | typeof skyrTubLabel) => ({
      label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
    });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';

      // Positive: "I drank 250ml this morning, log it" must save 250ml (203 kcal), NEVER whole 500ml (405 kcal).
      const morningTurn = piTurn(channel, 'I drank 250ml this morning, log it', {
        attachments: bottlePhoto,
        attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel)),
      });
      expect(await morningTurn.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
      }, morningTurn.request, signal), `${channel}: reject whole 405 on 250ml this morning`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(morningTurn.publish).not.toHaveBeenCalled();
      expect(await morningTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: '250ml' },
        },
      }, morningTurn.request, signal), `${channel}: commit 250ml this morning`).toMatchObject({
        status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
      });

      // Positive: "250g thanks", "I had 250g from the tub", "Jeg fik 250g fra bøtten" (both direct photo & pending).
      for (const phrase of ['I had 250g from the tub', 'Jeg fik 250g fra bøtten']) {
        const directTurn = piTurn(channel, phrase, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
        });
        expect(await directTurn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
          },
        }, directTurn.request, signal), `${channel}: direct ${phrase}`).toMatchObject({
          status: 'committed', record: { energy_kcal: 163, protein_grams: 27.5, capture_method: expectedCapture },
        });
      }

      const thanksPending = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      thanksPending.next('Arla Skyr is 65 kcal per 100 g.', 'jarvis', 1);
      expect(await thanksPending.direct.execute({
        operation: 'log_exact',
        label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
      }, thanksPending.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
      thanksPending.next('How much of Arla Skyr did you have?', 'jarvis', 1);
      expect(await thanksPending.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        },
      }, thanksPending.next('250g thanks', 'dan', 1), signal), `${channel}: pending 250g thanks`).toMatchObject({
        status: 'committed', record: { energy_kcal: 163, protein_grams: 27.5, capture_method: expectedCapture },
      });

      // Adversarial: current attached skyr photo with foreign weight (both orders) must NEVER borrow 200g chicken!
      for (const caption of [
        'I had 200g chicken, also log this skyr',
        'chicken 200g, also log the skyr',
        'Log this skyr, I also had 200g chicken',
      ]) {
        const attachedForeign = piTurn(channel, caption, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
        });
        expect(await attachedForeign.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g', portionQuote: '200g' },
          },
        }, attachedForeign.request, signal), `${channel}: attached foreign ${caption}`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(attachedForeign.publish).not.toHaveBeenCalled();
      }

      // Adversarial: explicit attachmentId with reverse-order "chicken 200g, also log the skyr" and "water (500ml), log the shake".
      const explicitReverse = piTurn(channel, 'What is in this skyr?', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult(skyrTubLabel)),
      });
      explicitReverse.next('Arla Skyr is 65 kcal per 100 g.', 'jarvis', 1);
      expect(await explicitReverse.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
          attachmentId: skyrPhoto[0]!.id,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g', portionQuote: '200g' },
        },
      }, explicitReverse.next('chicken 200g, also log the skyr', 'dan', 2), signal), `${channel}: explicit reverse chicken 200g`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(explicitReverse.publish).not.toHaveBeenCalled();

      const waterParenBytes = vi.fn(async () => Buffer.from([1, 2]));
      const waterParenReader = vi.fn<ReadNutritionLabelPhoto>(async () => readResult(bottleLabel));
      const explicitWaterParen = piTurn(channel, 'I drank about half', {
        attachments: bottlePhoto,
        attachmentBytes: waterParenBytes,
        nutritionLabelPhoto: waterParenReader,
      });
      explicitWaterParen.next('Arla Protein Shake is 405 kcal.', 'jarvis', 1);
      expect(await explicitWaterParen.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
          attachmentId: bottlePhoto[0]!.id,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 500, consumedUnit: 'ml', portionQuote: '500ml' },
        },
      }, explicitWaterParen.next('I drank water (500ml), log the shake', 'dan', 2), signal), `${channel}: explicit water (500ml)`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(explicitWaterParen.publish).not.toHaveBeenCalled();
      expect(waterParenBytes).not.toHaveBeenCalled();
      expect(waterParenReader).not.toHaveBeenCalled();

      // Adversarial text-only: foreign weight AND foreign count (both orders) must NEVER borrow.
      for (const badText of [
        {
          text: 'I had 200g chicken, also log skyr 65 kcal per 100g',
          label: { mealName: 'Skyr', energyKcal: 130, basis: { kind: 'per_100g' as const, energy: 65, energyUnit: 'kcal' as const, consumedQuantity: 200, consumedUnit: 'g' as const, portionQuote: '200g' } },
        },
        {
          text: 'chicken 200g, also log skyr 65 kcal per 100g',
          label: { mealName: 'Skyr', energyKcal: 130, basis: { kind: 'per_100g' as const, energy: 65, energyUnit: 'kcal' as const, consumedQuantity: 200, consumedUnit: 'g' as const, portionQuote: '200g' } },
        },
        {
          text: 'Log skyr 65 kcal per 100g, I also had 200g chicken',
          label: { mealName: 'Skyr', energyKcal: 130, basis: { kind: 'per_100g' as const, energy: 65, energyUnit: 'kcal' as const, consumedQuantity: 200, consumedUnit: 'g' as const, portionQuote: '200g' } },
        },
        {
          text: 'I had 2 eggs, also log protein bar 200 kcal per bar',
          label: { mealName: 'Protein Bar', energyKcal: 400, basis: { kind: 'per_serving' as const, energy: 200, energyUnit: 'kcal' as const, consumedQuantity: 2, consumedUnit: 'serving' as const, portionQuote: '2' } },
        },
        {
          text: 'Log protein bar 200 kcal per bar, I also had 2 eggs',
          label: { mealName: 'Protein Bar', energyKcal: 400, basis: { kind: 'per_serving' as const, energy: 200, energyUnit: 'kcal' as const, consumedQuantity: 2, consumedUnit: 'serving' as const, portionQuote: '2' } },
        },
      ]) {
        const turn = piTurn(channel, badText.text);
        expect(await turn.direct.execute({ operation: 'log_exact', label: badText.label }, turn.request, signal), `${channel}: text foreign ${badText.text}`).toMatchObject({
          status: 'needs_estimate', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }
    }
  });

  it('recheck blocker 4: prompt-compliant portionQuote on genuine single-unit photos validates verbatim against retained owner text on Chat and Voice', async () => {
    const bottlePhoto = [{ id: '99999999-9999-4999-8999-999999999931', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const bottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const readResult = () => ({ label: bottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40 });

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';

      // Direct single-unit photo with portionQuote "this bottle".
      const directSingle = piTurn(channel, 'Log this bottle', {
        attachments: bottlePhoto,
        attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult()),
      });
      // Fabricated portionQuote still fails closed.
      expect(await directSingle.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 1, consumedUnit: 'package', portionQuote: 'fabricated quote' },
        },
      }, directSingle.request, signal), `${channel}: reject fabricated single-unit quote`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
      expect(directSingle.publish).not.toHaveBeenCalled();

      // Verbatim "this bottle" commits cleanly.
      expect(await directSingle.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 1, consumedUnit: 'package', portionQuote: 'this bottle' },
        },
      }, directSingle.request, signal), `${channel}: accept verbatim this bottle`).toMatchObject({
        status: 'committed', record: { energy_kcal: 405, protein_grams: 48, capture_method: expectedCapture },
      });

      // Follow-up single-unit "Log it" with portionQuote "Log it".
      const followSingle = piTurn(channel, 'What is in this bottle?', {
        attachments: bottlePhoto,
        attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => readResult()),
      });
      followSingle.next('Arla Protein Shake is 405 kcal.', 'jarvis', 1);
      expect(await followSingle.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 1, consumedUnit: 'package', portionQuote: 'Log it' },
        },
      }, followSingle.next('Log it', 'dan', 1), signal), `${channel}: accept verbatim Log it`).toMatchObject({
        status: 'committed', record: { energy_kcal: 405, protein_grams: 48, capture_method: expectedCapture },
      });
    }
  });

  it('recheck blocker 5: mixed/short Danish "to" counts work without a closed noun list or English "to lunch" regressions on Chat and Voice', async () => {
    const skyrPhoto = [{ id: '99999999-9999-4999-8999-999999999941', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const bottlePhoto = [{ id: '99999999-9999-4999-8999-999999999942', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const canPhoto = [{ id: '99999999-9999-4999-8999-999999999943', name: 'can.jpg', contentType: 'image/jpeg', size: 1100 }];
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };
    const bottleMultiLabel = {
      productName: 'Protein Milk',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: 250, servingUnit: 'ml' as const, servingsPerPackage: 2,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 60, energyUnit: 'kcal' as const, proteinGrams: 6, carbohydratesGrams: 5, fatGrams: 1.5, fiberGrams: null },
      ],
    };
    const canMultiLabel = {
      productName: 'Sparkling Drink',
      packageQuantity: 330, packageUnit: 'ml' as const,
      servingQuantity: 165, servingUnit: 'ml' as const, servingsPerPackage: 2,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 40, energyUnit: 'kcal' as const, proteinGrams: 0, carbohydratesGrams: 10, fatGrams: 0, fiberGrams: null },
      ],
    };

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';

      for (const item of [
        {
          text: 'Log to proteinbarer, 200 kcal per bar',
          label: { mealName: 'Proteinbarer', energyKcal: 400, basis: { kind: 'per_serving' as const, energy: 200, energyUnit: 'kcal' as const, consumedQuantity: 2, consumedUnit: 'serving' as const, portionQuote: 'to proteinbarer' } },
          wrongLabel: { mealName: 'Proteinbarer', energyKcal: 200, basis: { kind: 'per_serving' as const, energy: 200, energyUnit: 'kcal' as const, consumedQuantity: 1, consumedUnit: 'serving' as const, portionQuote: 'proteinbarer' } },
        },
        {
          text: 'To proteinbarer, 200 kcal per bar',
          label: { mealName: 'Proteinbarer', energyKcal: 400, basis: { kind: 'per_serving' as const, energy: 200, energyUnit: 'kcal' as const, consumedQuantity: 2, consumedUnit: 'serving' as const, portionQuote: 'To proteinbarer' } },
          wrongLabel: { mealName: 'Proteinbarer', energyKcal: 200, basis: { kind: 'per_serving' as const, energy: 200, energyUnit: 'kcal' as const, consumedQuantity: 1, consumedUnit: 'serving' as const, portionQuote: 'proteinbarer' } },
        },
        {
          text: 'Log to æg, 70 kcal per æg',
          label: { mealName: 'Æg', energyKcal: 140, basis: { kind: 'per_serving' as const, energy: 70, energyUnit: 'kcal' as const, consumedQuantity: 2, consumedUnit: 'serving' as const, portionQuote: 'to æg' } },
          wrongLabel: { mealName: 'Æg', energyKcal: 70, basis: { kind: 'per_serving' as const, energy: 70, energyUnit: 'kcal' as const, consumedQuantity: 1, consumedUnit: 'serving' as const, portionQuote: 'æg' } },
        },
      ]) {
        const turn = piTurn(channel, item.text);
        expect(await turn.direct.execute({ operation: 'log_exact', label: item.wrongLabel }, turn.request, signal), `${channel}: reject wrong 1x for ${item.text}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(turn.publish).not.toHaveBeenCalled();
        expect(await turn.direct.execute({ operation: 'log_exact', label: item.label }, turn.request, signal), `${channel}: commit 2x for ${item.text}`).toMatchObject({
          status: 'committed', record: { energy_kcal: item.label.energyKcal },
        });
      }

      // Short Danish package replies after needs_portion: "To bøtter", "To flasker", "To dåser".
      for (const item of [
        { photo: skyrPhoto, label: skyrTubLabel, reply: 'To bøtter', energyKcal: 1300, basisKind: 'per_100g' as const, basisEnergy: 65 },
        { photo: bottlePhoto, label: bottleMultiLabel, reply: 'To flasker', energyKcal: 600, basisKind: 'per_100ml' as const, basisEnergy: 60 },
        { photo: canPhoto, label: canMultiLabel, reply: 'To dåser', energyKcal: 264, basisKind: 'per_100ml' as const, basisEnergy: 40 },
      ]) {
        const turn = piTurn(channel, 'What is in this?', {
          attachments: item.photo,
          attachmentBytes: { [item.photo[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: item.label, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        turn.next(`${item.label.productName} label read.`, 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: item.label.productName, energyKcal: item.energyKcal / 2 },
        }, turn.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
        turn.next(`How much of ${item.label.productName} did you have?`, 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: item.label.productName, energyKcal: item.energyKcal,
            basis: { kind: item.basisKind, energy: item.basisEnergy, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'package', portionQuote: item.reply },
          },
        }, turn.next(item.reply, 'dan', 1), signal), `${channel}: pending ${item.reply}`).toMatchObject({
          status: 'committed', record: { energy_kcal: item.energyKcal, capture_method: expectedCapture },
        });
      }

      // Regression guards: English "to lunch" and "Add to favorites" never count as 2.
      for (const englishTo of [
        'Add rugbrød to lunch, 100 kcal per slice',
        'Add to favorites, 200 kcal per bar',
      ]) {
        const toTurn = piTurn(channel, englishTo);
        expect(await toTurn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Protein Bar', energyKcal: 400, basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: 'to' } },
        }, toTurn.request, signal), `${channel}: reject ${englishTo}`).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
        expect(toTurn.publish).not.toHaveBeenCalled();
      }
    }
  });

  it('review round 4 finding 1: English infinitive/preposition "to" never substantiates Danish two across photo and text paths on Chat and Voice', async () => {
    const skyrPhoto = [{ id: '99999999-9999-4999-8999-999999999911', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };

    for (const channel of ['chat', 'voice'] as const) {
      for (const text of ['I had to pack, log this', 'Add to pack']) {
        const turn = piTurn(channel, text, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 1300, proteinGrams: 220,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'package', portionQuote: 'to pack' },
          },
        }, turn.request, signal), `${channel}: reject 2 packages for "${text}"`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      for (const item of [
        { text: 'Add to tracker, 200 kcal per bar', quote: 'to', mealName: 'Protein Bar' },
        { text: 'I had to enter this, 200 kcal per bar', quote: 'to', mealName: 'Protein Bar' },
        { text: 'Add to tracker, 200 kcal per bar', quote: 'to tracker', mealName: 'Protein Bar' },
        { text: 'I had to enter this, 200 kcal per bar', quote: 'to enter', mealName: 'Protein Bar' },
        { text: 'Log to pack, 200 kcal per pack', quote: 'to pack', mealName: 'Snack Pack' },
      ]) {
        const turn = piTurn(channel, item.text);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: item.mealName, energyKcal: 400,
            basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: item.quote },
          },
        }, turn.request, signal), `${channel}: reject 400 for "${item.text}" (${item.quote})`).toMatchObject({
          status: 'needs_estimate', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }
    }
  });

  it('review round 4 finding 2: rejected/unbound fractions never mark used or fall back to full single unit, while product metadata resolves brand/flavor qualifiers on Chat and Voice', async () => {
    const bottlePhoto = [{ id: '99999999-9999-4999-8999-999999999912', name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
    const plainBottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 5.5, fatGrams: 1.8, fiberGrams: null },
      ],
    };
    const vanillaBottleLabel = {
      ...plainBottleLabel,
      productName: 'Arla Protein Vanilla Shake',
    };

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';

      // Unbound qualifiers on plain label must conflict and NEVER fall back to 405 kcal (missing quote or quote 'bottle').
      for (const text of [
        'I drank half of my vanilla 500ml bottle',
        'I drank half a vanilla bottle (500ml)',
        'I drank half of my opened 500ml bottle',
        'Jeg drak halvdelen af min vanilje 500ml flaske',
      ]) {
        for (const quote of [undefined, 'bottle']) {
          const turn = piTurn(channel, text, {
            attachments: bottlePhoto,
            attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
            nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
              label: plainBottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
            })),
          });
          expect(await turn.direct.execute({
            operation: 'log_exact',
            label: {
              mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48,
              ...(quote ? { basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, portionQuote: quote } } : {}),
            },
          }, turn.request, signal), `${channel}: reject full 405 for "${text}" (quote=${String(quote)})`).toMatchObject({
            status: 'needs_estimate', intakeLogged: false,
          });
          expect(turn.publish).not.toHaveBeenCalled();
        }
      }

      // Verified product metadata resolves brand/flavor qualifiers ("vanilla", "Arla") even when mealName omits them.
      for (const item of [
        { text: 'I drank half of my vanilla 500ml bottle', quote: 'half of my vanilla 500ml bottle' },
        { text: 'I drank half a vanilla bottle (500ml)', quote: 'half a vanilla bottle (500ml)' },
        { text: 'I drank half of my Arla 500ml bottle', quote: 'half of my Arla 500ml bottle' },
      ]) {
        const turn = piTurn(channel, item.text, {
          attachments: bottlePhoto,
          attachmentBytes: { [bottlePhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: vanillaBottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Protein Shake', energyKcal: 405, proteinGrams: 48 },
        }, turn.request, signal), `${channel}: reject full 405 for metadata-matched "${item.text}"`).toMatchObject({
          status: 'needs_estimate', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();

        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Protein Shake', energyKcal: 203, proteinGrams: 24,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: item.quote },
          },
        }, turn.request, signal), `${channel}: accept 250ml for metadata-matched "${item.text}"`).toMatchObject({
          status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
        });
      }

      // Paired positive control: real attachmentBytes + nutritionLabelPhoto spies fire and verified metadata commits 250 ml.
      const positivePhoto = [{ id: `99999999-9999-4999-8999-${channel === 'chat' ? '999999999921' : '999999999922'}`, name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
      const positiveBytes = vi.fn(async () => Buffer.from([1, 2]));
      const positiveReader = vi.fn<ReadNutritionLabelPhoto>(async () => ({
        label: vanillaBottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
      }));
      const positiveTurn = piTurn(channel, 'What is in this?', {
        attachments: positivePhoto,
        attachmentBytes: positiveBytes,
        nutritionLabelPhoto: positiveReader,
      });
      positiveTurn.next('Arla Protein Vanilla Shake, 81 kcal per 100 ml.', 'jarvis', 1);
      expect(await positiveTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24, attachmentId: positivePhoto[0]!.id,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: 'half of my vanilla 500ml bottle' },
        },
      }, positiveTurn.next('I drank half of my vanilla 500ml bottle', 'dan', 1), signal), `${channel}: positive control reads bytes and commits`).toMatchObject({
        status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
      });
      expect(positiveBytes).toHaveBeenCalledTimes(1);
      expect(positiveReader).toHaveBeenCalledTimes(1);

      // Zero download/vision/write via hasBoundUncertainty when an earlier bound turn was uncertain AND the current turn triggers initial conflict (unhinted is exact 250ml, hinted with mealName is conflict on "vanilla").
      const uncertainPhoto = [{ id: `99999999-9999-4999-8999-${channel === 'chat' ? '999999999923' : '999999999924'}`, name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];
      const uncertainBytes = vi.fn(async () => Buffer.from([1, 2]));
      const uncertainReader = vi.fn<ReadNutritionLabelPhoto>(async () => ({
        label: vanillaBottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
      }));
      const uncertainTurn = piTurn(channel, 'I drank about half of this', {
        attachments: uncertainPhoto,
        attachmentBytes: uncertainBytes,
        nutritionLabelPhoto: uncertainReader,
      });
      uncertainTurn.next('Got it.', 'jarvis', 1);
      expect(await uncertainTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24, attachmentId: uncertainPhoto[0]!.id,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: 'half of my vanilla 500ml bottle' },
        },
      }, uncertainTurn.next('I drank half of my vanilla 500ml bottle', 'dan', 1), signal), `${channel}: hasBoundUncertainty blocks vision on earlier uncertainty + initial conflict`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(uncertainTurn.publish).not.toHaveBeenCalled();
      expect(uncertainBytes).not.toHaveBeenCalled();
      expect(uncertainReader).not.toHaveBeenCalled();
    }
  });

  it('review round 4 finding 3: yes/no capacity questions and serving-size definitions never substantiate consumed amounts on Chat and Voice', async () => {
    const skyrPhoto = [{ id: '99999999-9999-4999-8999-999999999913', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: 250, servingUnit: 'g' as const, servingsPerPackage: 4,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };

    for (const channel of ['chat', 'voice'] as const) {
      for (const question of ['Is this 1kg?', 'Is the tub 1kg?', 'Er bøtten 1kg?']) {
        const turn = piTurn(channel, question, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        turn.next('Yes, it is a 1kg tub.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1000, consumedUnit: 'g', portionQuote: '1kg' },
          },
        }, turn.next('Log it', 'dan', 1), signal), `${channel}: ask portion after "${question}"`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      // Label serving-size definitions ("A serving is 250g", "En portion er 250g") must NOT be treated as consumed 250g.
      for (const def of ['A serving is 250g', 'One serving is 250g', 'En portion er 250g', 'Serving size is 250g']) {
        const turn = piTurn(channel, def, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        turn.next('Noted.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
          },
        }, turn.next('Log it', 'dan', 1), signal), `${channel}: reject label definition "${def}"`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();

        // Also ensure "A serving is 250g" cannot substantiate 1 consumed serving.
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1, consumedUnit: 'serving' },
          },
        }, turn.request, signal), `${channel}: reject 1 serving from "${def}"`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      // Package definition ("One tub is 1kg") also never substantiates 1 consumed package.
      const tubDef = piTurn(channel, 'One tub is 1kg', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
          label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
        })),
      });
      tubDef.next('Noted.', 'jarvis', 1);
      expect(await tubDef.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1, consumedUnit: 'package' },
        },
      }, tubDef.next('Log it', 'dan', 1), signal), `${channel}: reject 1 package from "One tub is 1kg"`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(tubDef.publish).not.toHaveBeenCalled();
    }
  });

  it('review round 4 finding 4: comma-delimited foreign weights and mixed item counts never detach onto the target meal, while target comma amounts work on Chat and Voice', async () => {
    const skyrPhoto = [{ id: '99999999-9999-4999-8999-999999999914', name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: null,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';

      // Photo: detached comma weight owned by chicken must NOT commit 130 kcal to skyr.
      const photoDetached = piTurn(channel, 'I had chicken, 200g, also log this skyr', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
          label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
        })),
      });
      expect(await photoDetached.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 130, proteinGrams: 22,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 200, consumedUnit: 'g', portionQuote: '200g' },
        },
      }, photoDetached.request, signal), `${channel}: reject detached 200g on skyr photo`).toMatchObject({
        status: 'needs_portion', intakeLogged: false,
      });
      expect(photoDetached.publish).not.toHaveBeenCalled();

      // Text: detached comma weight owned by chicken must NOT commit 130 kcal to skyr.
      const textDetached = piTurn(channel, 'I had chicken, 200g, also log skyr 65 kcal per 100g');
      expect(await textDetached.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Skyr', energyKcal: 130,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 200, consumedUnit: 'g', portionQuote: '200g' },
        },
      }, textDetached.request, signal), `${channel}: reject detached 200g on skyr text`).toMatchObject({
        status: 'needs_estimate', intakeLogged: false,
      });
      expect(textDetached.publish).not.toHaveBeenCalled();

      // Positive: legitimate target comma amounts still commit on both photo and text paths.
      const photoComma = piTurn(channel, 'I had skyr, 250g, log it', {
        attachments: skyrPhoto,
        attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
          label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
        })),
      });
      expect(await photoComma.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        },
      }, photoComma.request, signal), `${channel}: accept target comma 250g on skyr photo`).toMatchObject({
        status: 'committed', record: { energy_kcal: 163, protein_grams: 27.5, capture_method: expectedCapture },
      });

      const textComma = piTurn(channel, 'I had skyr, 250g, 65 kcal per 100g');
      expect(await textComma.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Skyr', energyKcal: 163,
          basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
        },
      }, textComma.request, signal), `${channel}: accept target comma 250g on skyr text`).toMatchObject({
        status: 'committed', record: { energy_kcal: 163, capture_method: channel === 'voice' ? 'voice' : 'text' },
      });

      // Mixed counts: foreign "2 eggs" (or "eggs, 2") must never supply count 2 to "proteinbarer 200 kcal per bar".
      for (const mixedCountText of [
        'I had 2 eggs, also log proteinbarer 200 kcal per bar',
        'I had eggs, 2, also log proteinbarer 200 kcal per bar',
      ]) {
        const mixedCount = piTurn(channel, mixedCountText);
        expect(await mixedCount.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Protein Bar', energyKcal: 400,
            basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 2, consumedUnit: 'serving', portionQuote: '2' },
          },
        }, mixedCount.request, signal), `${channel}: reject foreign count for "${mixedCountText}"`).toMatchObject({
          status: 'needs_estimate', intakeLogged: false,
        });
        expect(mixedCount.publish).not.toHaveBeenCalled();
      }

      // Positive mixed count: explicit target count still commits when foreign count is present.
      const positiveMixed = piTurn(channel, 'I had 2 eggs, also log 3 proteinbarer 200 kcal per bar');
      expect(await positiveMixed.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Protein Bar', energyKcal: 600,
          basis: { kind: 'per_serving', energy: 200, energyUnit: 'kcal', consumedQuantity: 3, consumedUnit: 'serving', portionQuote: '3 proteinbarer' },
        },
      }, positiveMixed.request, signal), `${channel}: accept target count 3 alongside 2 eggs`).toMatchObject({
        status: 'committed', record: { energy_kcal: 600, capture_method: channel === 'voice' ? 'voice' : 'text' },
      });
    }
  });

  it('review round 5 finding 2: rejected determiner fraction phrases never retry as standalone "half of this" or default to full bottle on Chat and Voice', async () => {
    const plainBottleLabel = {
      productName: 'Arla Protein Shake',
      packageQuantity: 500, packageUnit: 'ml' as const,
      servingQuantity: null, servingUnit: null, servingsPerPackage: 1,
      columns: [
        { basisKind: 'per_100ml' as const, basisQuantity: 100, basisUnit: 'ml' as const, energyValue: 81, energyUnit: 'kcal' as const, proteinGrams: 9.6, carbohydratesGrams: 4.5, fatGrams: 1.5, fiberGrams: null },
      ],
    };
    const vanillaBottleLabel = { ...plainBottleLabel, productName: 'Arla Protein Vanilla Shake' };

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';
      const plainPhoto = [{ id: `99999999-9999-4999-8999-${channel === 'chat' ? '999999999931' : '999999999932'}`, name: 'bottle.jpg', contentType: 'image/jpeg', size: 1200 }];

      for (const item of [
        { text: 'I drank half of this vanilla 500ml bottle', prefixQuote: 'half of this' },
        { text: 'I drank half of this water bottle', prefixQuote: 'half of this' },
        { text: 'I drank half of this banana', prefixQuote: 'half of this' },
        { text: 'Jeg drak halvdelen af denne vanilje 500ml flaske', prefixQuote: 'halvdelen af denne' },
      ]) {
        const turn = piTurn(channel, item.text, {
          attachments: plainPhoto,
          attachmentBytes: { [plainPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: plainBottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: item.prefixQuote },
          },
        }, turn.request, signal), `${channel}: reject quoted prefix "${item.prefixQuote}" for "${item.text}"`).toMatchObject({
          status: 'needs_estimate', intakeLogged: false,
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml' },
          },
        }, turn.request, signal), `${channel}: reject unquoted 250ml for "${item.text}"`).toMatchObject({
          status: 'needs_estimate', intakeLogged: false,
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Protein Shake', energyKcal: 405, proteinGrams: 48 },
        }, turn.request, signal), `${channel}: reject full-bottle fallback for "${item.text}"`).toMatchObject({
          status: 'needs_estimate', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      // Positive controls: genuinely standalone fractions still commit 203/24.
      for (const item of [
        { text: 'I drank half of this', quote: 'half of this' },
        { text: 'Jeg drak halvdelen af denne', quote: 'halvdelen af denne' },
      ]) {
        const turn = piTurn(channel, item.text, {
          attachments: plainPhoto,
          attachmentBytes: { [plainPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: plainBottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Protein Shake', energyKcal: 203, proteinGrams: 24,
            basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: item.quote },
          },
        }, turn.request, signal), `${channel}: standalone "${item.text}" commits`).toMatchObject({
          status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
        });
      }

      // Positive control: verified product metadata containing "Vanilla" resolves "half of this vanilla 500ml bottle".
      const vanillaPhoto = [{ id: `99999999-9999-4999-8999-${channel === 'chat' ? '999999999933' : '999999999934'}`, name: 'vanilla.jpg', contentType: 'image/jpeg', size: 1200 }];
      const vanillaTurn = piTurn(channel, 'I drank half of this vanilla 500ml bottle', {
        attachments: vanillaPhoto,
        attachmentBytes: { [vanillaPhoto[0]!.id]: Buffer.from([1, 2]) },
        nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
          label: vanillaBottleLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
        })),
      });
      expect(await vanillaTurn.direct.execute({
        operation: 'log_exact',
        label: {
          mealName: 'Protein Shake', energyKcal: 203, proteinGrams: 24,
          basis: { kind: 'per_100ml', energy: 81, energyUnit: 'kcal', proteinGrams: 9.6, consumedQuantity: 250, consumedUnit: 'ml', portionQuote: 'half of this vanilla 500ml bottle' },
        },
      }, vanillaTurn.request, signal), `${channel}: verified vanilla metadata commits 203/24`).toMatchObject({
        status: 'committed', record: { energy_kcal: 203, protein_grams: 24, capture_method: expectedCapture },
      });
    }
  });

  it('review round 5 finding 3: non-consumption inquiries and serving/package definitions never substantiate counts or masses across Chat and Voice', async () => {
    const skyrTubLabel = {
      productName: 'Arla Skyr',
      packageQuantity: 1000, packageUnit: 'g' as const,
      servingQuantity: 250, servingUnit: 'g' as const, servingsPerPackage: 4,
      columns: [
        { basisKind: 'per_100g' as const, basisQuantity: 100, basisUnit: 'g' as const, energyValue: 65, energyUnit: 'kcal' as const, proteinGrams: 11, carbohydratesGrams: 4, fatGrams: 0.2, fiberGrams: null },
      ],
    };

    for (const channel of ['chat', 'voice'] as const) {
      const expectedCapture = channel === 'voice' ? 'mixed' : 'photo';
      const skyrPhoto = [{ id: `99999999-9999-4999-8999-${channel === 'chat' ? '999999999935' : '999999999936'}`, name: 'skyr.jpg', contentType: 'image/jpeg', size: 1500 }];

      const inquiryCases: ReadonlyArray<{
        readonly question: string;
        readonly kcal: number;
        readonly protein: number;
        readonly consumedQuantity: number;
        readonly consumedUnit: 'g' | 'serving' | 'package';
        readonly quote?: string;
      }> = [
        { question: 'Is a serving 250g?', kcal: 163, protein: 27.5, consumedQuantity: 1, consumedUnit: 'serving' },
        { question: 'Is a serving 250g?', kcal: 163, protein: 27.5, consumedQuantity: 250, consumedUnit: 'g', quote: '250g' },
        { question: 'Er en portion 250g?', kcal: 163, protein: 27.5, consumedQuantity: 1, consumedUnit: 'serving' },
        { question: 'Is this 2 servings?', kcal: 325, protein: 55, consumedQuantity: 2, consumedUnit: 'serving' },
        { question: 'Er dette 2 portioner?', kcal: 325, protein: 55, consumedQuantity: 2, consumedUnit: 'serving' },
        { question: 'Is one tub 1kg?', kcal: 650, protein: 110, consumedQuantity: 1, consumedUnit: 'package' },
        { question: 'Is this 1 tub?', kcal: 650, protein: 110, consumedQuantity: 1, consumedUnit: 'package' },
        { question: 'Er dette 1 bøtte?', kcal: 650, protein: 110, consumedQuantity: 1, consumedUnit: 'package' },
        { question: 'Is half a tub 500g?', kcal: 325, protein: 55, consumedQuantity: 0.5, consumedUnit: 'package' },
        { question: 'Er halvdelen af bøtten 500g?', kcal: 325, protein: 55, consumedQuantity: 0.5, consumedUnit: 'package' },
        { question: 'Is this the whole tub?', kcal: 650, protein: 110, consumedQuantity: 1, consumedUnit: 'package' },
      ];
      for (const c of inquiryCases) {
        const turn = piTurn(channel, c.question, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        turn.next('Yes, per the label.', 'jarvis', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: c.kcal, proteinGrams: c.protein,
            basis: {
              kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11,
              consumedQuantity: c.consumedQuantity, consumedUnit: c.consumedUnit,
              ...(c.quote ? { portionQuote: c.quote } : {}),
            },
          },
        }, turn.next('Log it', 'dan', 1), signal), `${channel}: inquiry "${c.question}" -> Log it (${c.consumedUnit})`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      for (const def of [
        '1 serving is 250g',
        'The serving is 250g',
        'Serving size: 250g',
        '1 serving = 250g',
        '1 portion er 250g',
        'Portionen er 250g',
        'Portionsstørrelse: 250g',
        '1 portion = 250g',
      ]) {
        const turn = piTurn(channel, def, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        turn.next('Noted.', 'jarvis', 1);
        const logReq = turn.next('Log it', 'dan', 1);
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 250, consumedUnit: 'g', portionQuote: '250g' },
          },
        }, logReq, signal), `${channel}: definition "${def}" rejects 250g`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 163, proteinGrams: 27.5,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 1, consumedUnit: 'serving' },
          },
        }, logReq, signal), `${channel}: definition "${def}" rejects 1 serving`).toMatchObject({
          status: 'needs_portion', intakeLogged: false,
        });
        expect(turn.publish).not.toHaveBeenCalled();
      }

      // Positive controls: measured polite requests, actual consumption, and pending replies still commit.
      for (const item of [
        { text: 'Can you log 2 servings of this?', qty: 2, unit: 'serving' as const, kcal: 325, protein: 55 },
        { text: 'Kan du logge 2 portioner af denne?', qty: 2, unit: 'serving' as const, kcal: 325, protein: 55 },
        { text: 'I had 1 serving of this', qty: 1, unit: 'serving' as const, kcal: 163, protein: 27.5 },
        { text: 'Jeg fik 1 portion af denne', qty: 1, unit: 'serving' as const, kcal: 163, protein: 27.5 },
      ]) {
        const turn = piTurn(channel, item.text, {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        expect(await turn.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: item.kcal, proteinGrams: item.protein,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: item.qty, consumedUnit: item.unit },
          },
        }, turn.request, signal), `${channel}: positive "${item.text}" commits`).toMatchObject({
          status: 'committed', record: { energy_kcal: item.kcal, protein_grams: item.protein, capture_method: expectedCapture },
        });
      }

      // Pending reply after inquiry -> needs_portion -> "2 servings" / "To portioner".
      for (const reply of ['2 servings', 'To portioner']) {
        const pending = piTurn(channel, 'Is a serving 250g?', {
          attachments: skyrPhoto,
          attachmentBytes: { [skyrPhoto[0]!.id]: Buffer.from([1, 2]) },
          nutritionLabelPhoto: vi.fn<ReadNutritionLabelPhoto>(async () => ({
            label: skyrTubLabel, model: 'gpt-4.1-mini', inputTokens: 80, outputTokens: 40,
          })),
        });
        pending.next('Yes, 250g per serving.', 'jarvis', 1);
        expect(await pending.direct.execute({
          operation: 'log_exact',
          label: { mealName: 'Arla Skyr', energyKcal: 650, proteinGrams: 110 },
        }, pending.next('Log it', 'dan', 1), signal)).toMatchObject({ status: 'needs_portion', intakeLogged: false });
        pending.next('How much did you eat?', 'jarvis', 1);
        expect(await pending.direct.execute({
          operation: 'log_exact',
          label: {
            mealName: 'Arla Skyr', energyKcal: 325, proteinGrams: 55,
            basis: { kind: 'per_100g', energy: 65, energyUnit: 'kcal', proteinGrams: 11, consumedQuantity: 2, consumedUnit: 'serving', portionQuote: reply },
          },
        }, pending.next(reply, 'dan', 1), signal), `${channel}: pending reply "${reply}" commits 325/55`).toMatchObject({
          status: 'committed', record: { energy_kcal: 325, protein_grams: 55, capture_method: expectedCapture },
        });
      }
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

describe('saving one approved estimate on several days', () => {
  const sandwich = { mealName: 'kyllingesandwich', mealType: 'lunch' as const, energyKcal: 520, proteinGrams: 32, fatGrams: 18 };
  const sandwichEstimate = 'Kyllingesandwich: cirka 520 kcal, 32 g protein og 18 g fedt. Antaget ca. 250 g. Den er ikke logget.';
  const sandwichEvidence = { mealName: 'kyllingesandwich', energyKcal: { value: 520, quote: '520 kcal' },
    proteinGrams: { value: 32, quote: '32 g protein' }, fatGrams: { value: 18, quote: '18 g fedt' },
    carbohydratesGrams: null, fiberGrams: null };
  const estimate = 'Morgenmaden (cereal og mælk) er cirka 320 kcal: 12 g protein og 6 g fedt.';
  const save = 'Det er rigtigt, log det for i dag og for i går til morgenmad.';
  const days = ['2026-12-02', '2026-12-01'];
  const approved = (mealDates: string[] | null = days, mealDate: string | null = null) => JSON.stringify({ status: 'approved',
    offerMessageId: '2', mealType: 'breakfast', mealDate, mealDates, localTime: null,
    food: { mealName: 'cereal og mælk', energyKcal: { value: 320, quote: '320 kcal' },
      proteinGrams: { value: 12, quote: '12 g protein' }, fatGrams: { value: 6, quote: '6 g fedt' }, carbohydratesGrams: null, fiberGrams: null } });
  const withMilkSubtotal = `${estimate}\n\nEstimated nutrition (Frida; not measured):\n- Protein: 7 g\n- Calories: 90 kcal\n- Fat: 1 g`;
  const photo = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'bowl.jpg', contentType: 'image/jpeg', size: 1200 }];
  const saved = async (nutrition: FakeNutrition) => (await nutrition.history({ limit: 10 }, signal)).rows
    .map(row => ({ date: new Date(row.meal_date as Date).toISOString().slice(0, 10), type: row.meal_type,
      energy: row.energy_kcal, protein: row.protein_grams }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const bothDays = ['2026-12-01', '2026-12-02'].map(date => ({ date, type: 'breakfast', energy: 320, protein: 12 }));

  it.each(['chat', 'voice'] as const)('saves the complete estimate once per requested day from one Danish reply in %s', async channel => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(approved());
    const { next, review, nutrition } = piTurn(channel, 'Estimér min morgenmad på billedet', { offerModel, attachments: photo });
    next(withMilkSubtotal, 'jarvis');
    const reply = next(save);
    for (const change of [{ operation: 'confirm_estimate', mealDates: days }, { operation: 'confirm_estimate' }]) {
      const result = await review.execute({ change }, reply, signal);
      expect(result).toMatchObject({ status: 'committed', records: [{ meal_date: '2026-12-01' }, { meal_date: '2026-12-02' }] });
      expect((result as { presentation: string }).presentation).toContain('Logged nutrition (2026-12-02)');
      expect((result as { presentation: string }).presentation).toContain('Logged nutrition (2026-12-01)');
    }
    expect(await saved(nutrition)).toEqual(bothDays);
    expect(offerModel).toHaveBeenCalledOnce();
  });

  it('never adds a day on retry, even when the new set contains the approved day', async () => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(JSON.stringify({
      status: 'approved', offerMessageId: '1', food: null, mealType: 'breakfast', mealDate: null, localTime: null,
    }));
    const { request, next, review, nutrition } = piTurn('chat', 'Estimér cereal med mælk', { offerModel });
    await review.execute({ change: { operation: 'log_estimate', food: { mealName: 'cereal og mælk', energyKcal: 320, proteinGrams: 12 } } }, request, signal);
    expect(await saved(nutrition)).toEqual([]);
    next(estimate, 'jarvis');
    const reply = next('Ja, log det til morgenmad');
    expect(await review.execute({ change: { operation: 'confirm_estimate' } }, reply, signal))
      .toMatchObject({ status: 'committed', record: { meal_date: '2026-12-01' } });
    for (let retry = 0; retry < 2; retry++) {
      const result = await review.execute({ change: { operation: 'confirm_estimate', mealDates: days } }, reply, signal);
      expect(result).toMatchObject({ status: 'committed', record: { meal_date: '2026-12-01' }, notSaved: ['2026-12-02'] });
      expect((result as { presentation: string }).presentation).toContain('Not logged: 2026-12-02.');
    }
    expect(await saved(nutrition)).toEqual([bothDays[0]]);
  });

  it.each([
    ['an extra day', ['2026-12-02', '2026-12-01', '2026-11-30']],
    ['a missing day', ['2026-12-02']],
    ['another day', ['2026-12-02', '2026-11-30']],
  ])('writes nothing on the first save when PI passes %s, then saves the exact days', async (_label, mealDates) => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(approved());
    const { next, review, nutrition } = piTurn('chat', 'Estimér min morgenmad', { offerModel });
    next(withMilkSubtotal, 'jarvis');
    const reply = next(save);
    expect(await review.execute({ change: { operation: 'confirm_estimate', mealDates } }, reply, signal))
      .toMatchObject({ status: 'needs_clarification', presentation: 'Meal not logged. Clarify which day to log it on.' });
    expect(await saved(nutrition)).toEqual([]);
    expect(await review.execute({ change: { operation: 'confirm_estimate', mealDates: days } }, reply, signal))
      .toMatchObject({ status: 'committed' });
    expect(await saved(nutrition)).toEqual(bothDays);
  });

  it.each([
    ['PI adds a day to the one Dan named', '2026-12-02', days],
    ['PI adds a day when Dan named none', null, days],
    ['PI picks a day when Dan named none', null, ['2026-12-02']],
    ['PI picks another day than Dan named', '2026-12-02', ['2026-12-01']],
  ])('writes nothing when %s', async (_label, named, mealDates) => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(approved(null, named));
    const { next, review, nutrition } = piTurn('voice', 'Estimér min morgenmad', { offerModel });
    next(estimate, 'jarvis');
    expect(await review.execute({ change: { operation: 'confirm_estimate', mealDates } }, next('Ja, log det'), signal))
      .toMatchObject({ status: 'needs_clarification', presentation: 'Meal not logged. Clarify which day to log it on.' });
    expect(await saved(nutrition)).toEqual([]);
  });

  it('saves nothing on an unclear reply, then saves both days on a later “Ja”', async () => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValueOnce(JSON.stringify({ status: 'unanswered' })).mockResolvedValue(approved());
    const { next, review, nutrition } = piTurn('chat', 'Estimér min morgenmad', { offerModel });
    next(estimate, 'jarvis');
    expect(await review.execute({ change: { operation: 'confirm_estimate', mealDates: days } }, next(save), signal))
      .toMatchObject({ status: 'needs_clarification', intakeLogged: false });
    expect(await saved(nutrition)).toEqual([]);
    next('Skal jeg gemme det for begge dage?', 'jarvis');
    expect(await review.execute({ change: { operation: 'confirm_estimate', mealDates: days } }, next('Ja'), signal))
      .toMatchObject({ status: 'committed' });
    expect(await saved(nutrition)).toEqual(bothDays);
  });

  it('refuses a set of days from a caller that is not the current chat or voice turn', async () => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(approved());
    const { next, review, nutrition } = turn('chat', 'Estimér min morgenmad', false, offerModel);
    next(estimate, 'jarvis');
    await expect(review.execute({ change: { operation: 'confirm_estimate', mealDates: days } }, next(save), signal))
      .rejects.toThrow(/current chat or voice turn/u);
    expect(await saved(nutrition)).toEqual([]);
    expect(offerModel).not.toHaveBeenCalled();
  });

  it('saves only the estimate’s own day when no reply reading can verify other days', async () => {
    const approvalModel = vi.fn<ApprovalModelPort>().mockResolvedValue('{"verdict":"approve","confidence":0.99}');
    const { request, next, review, nutrition } = piTurn('chat', 'Estimér cereal med mælk', { approvalModel });
    await review.execute({ change: { operation: 'log_estimate', food: { mealName: 'cereal og mælk', mealType: 'breakfast', energyKcal: 320, proteinGrams: 12 } } }, request, signal);
    const fallback = healthFoodReviewTool(() => nutrition, () => Date.parse('2026-12-01T23:30:00Z'));
    expect(await fallback.execute({ change: { operation: 'confirm_estimate', mealDates: days } }, next(save), signal))
      .toMatchObject({ status: 'needs_clarification', intakeLogged: false });
    expect(await saved(nutrition)).toEqual([]);
    expect(await fallback.execute({ change: { operation: 'confirm_estimate', mealDates: ['2026-12-01'] } }, next('Ja'), signal))
      .toMatchObject({ status: 'committed', record: { meal_date: '2026-12-01' } });
  });

  it.each(['chat', 'voice'] as const)('saves the estimate just shown on the first instruction when PI calls log_estimate in %s', async channel => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(JSON.stringify({ status: 'approved', offerMessageId: '2',
      mealType: 'lunch', mealDate: '2026-12-02', localTime: null, food: sandwichEvidence }));
    const { next, review, nutrition } = piTurn(channel, 'Hvad er der i en kyllingesandwich?', { offerModel });
    next(sandwichEstimate, 'jarvis');
    const reply = next('Log den til frokost i dag');
    for (let retry = 0; retry < 2; retry++) {
      expect(await review.execute({ change: { operation: 'log_estimate', food: { ...sandwich, mealDate: '2026-12-02' } } }, reply, signal))
        .toMatchObject({ status: 'committed', record: { meal_date: '2026-12-02', meal_type: 'lunch' } });
    }
    next('Gemt.', 'jarvis');
    await expect(review.execute({ change: { operation: 'confirm_estimate' } }, next('Ja'), signal)).rejects.toThrow(/Nothing new was saved/u);
    expect(await saved(nutrition)).toEqual([{ date: '2026-12-02', type: 'lunch', energy: 520, protein: 32 }]);
  });

  it.each([
    ['the original estimate', { offerMessageId: '2', food: sandwichEvidence }],
    ['the question that showed the draft', { offerMessageId: '4', food: null }],
  ])('saves once on a later “Ja” when the reply reading picks %s', async (_label, picked) => {
    const offerModel = vi.fn<ApprovalModelPort>(async ({ user }) => JSON.stringify(JSON.parse(user).reply.text === 'Ja'
      ? { status: 'approved', mealType: 'lunch', mealDate: null, localTime: null, ...picked } : { status: 'new' }));
    const { next, review, nutrition } = piTurn('chat', 'Hvad er der i en kyllingesandwich?', { offerModel });
    next(sandwichEstimate, 'jarvis');
    expect(await review.execute({ change: { operation: 'log_estimate', food: sandwich } }, next('Log den til frokost i dag'), signal))
      .toMatchObject({ status: 'awaiting_confirmation' });
    next('Estimeret kyllingesandwich: 520 kcal, 32 g protein, 18 g fedt. Skal jeg gemme den?', 'jarvis');
    const yes = next('Ja');
    for (let retry = 0; retry < 2; retry++) {
      expect(await review.execute({ change: { operation: 'confirm_estimate' } }, yes, signal))
        .toMatchObject({ status: 'committed', record: { meal_date: '2026-12-02' } });
    }
    expect(await saved(nutrition)).toEqual([{ date: '2026-12-02', type: 'lunch', energy: 520, protein: 32 }]);
  });

  const otherMacros = { status: 'approved', offerMessageId: '2', mealType: null, mealDate: null, localTime: null, food: sandwichEvidence };

  it.each([
    ['Dan only asks a question', { status: 'unanswered' }, sandwich, 1],
    ['the reply reading is unavailable', undefined, sandwich, 1],
    ['PI restates other macros', otherMacros, { ...sandwich, proteinGrams: 12 }, 1],
    ['PI corrects to numbers Jarvis never showed', otherMacros, { ...sandwich, energyKcal: 260 }, 0],
  ])('still only proposes the estimate when %s', async (_label, verdict, food, readings) => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(verdict && JSON.stringify(verdict));
    const approvalModel = vi.fn<ApprovalModelPort>();
    const { request, next, review, nutrition } = piTurn('chat', 'Hvad er der i en kyllingesandwich?', { offerModel, approvalModel });
    expect(await review.execute({ change: { operation: 'log_estimate', food: sandwich } }, request, signal))
      .toMatchObject({ status: 'awaiting_confirmation' });
    expect(offerModel).not.toHaveBeenCalled();
    next(sandwichEstimate, 'jarvis');
    expect(await review.execute({ change: { operation: 'log_estimate', food } }, next('Hvor meget protein er der?'), signal))
      .toMatchObject({ status: 'awaiting_confirmation' });
    expect(await saved(nutrition)).toEqual([]);
    expect(offerModel).toHaveBeenCalledTimes(readings);
    expect(approvalModel).not.toHaveBeenCalled();
  });

  const sandwichOnDays = () => vi.fn<ApprovalModelPort>().mockResolvedValue(JSON.stringify({ status: 'approved', offerMessageId: '2',
    mealType: 'breakfast', mealDate: null, mealDates: days, localTime: null, food: sandwichEvidence }));

  it.each(['chat', 'voice'] as const)('saves each requested day once from one log_estimate call in %s', async channel => {
    const offerModel = sandwichOnDays();
    const approvalModel = vi.fn<ApprovalModelPort>();
    const { next, review, nutrition } = piTurn(channel, 'Hvad er der i en kyllingesandwich?', { offerModel, approvalModel });
    next(sandwichEstimate, 'jarvis');
    const reply = next('Log den til morgenmad i dag og i går');
    for (let retry = 0; retry < 2; retry++) {
      expect(await review.execute({ change: { operation: 'log_estimate', food: sandwich, mealDates: days } }, reply, signal))
        .toMatchObject({ status: 'committed', records: [{ meal_date: '2026-12-01' }, { meal_date: '2026-12-02' }] });
    }
    expect((await saved(nutrition)).map(meal => meal.date)).toEqual(['2026-12-01', '2026-12-02']);
    expect(offerModel).toHaveBeenCalledOnce();
    expect(approvalModel).not.toHaveBeenCalled();
  });

  it.each([
    ['another day', { food: sandwich, mealDates: ['2026-12-02', '2026-11-30'] }],
    ['only one of the days', { food: sandwich, mealDates: ['2026-12-02'] }],
    ['a food date Dan did not ask for', { food: { ...sandwich, mealDate: '2026-11-30' } }],
    ['a food date outside the days', { food: { ...sandwich, mealDate: '2026-11-30' }, mealDates: days }],
  ])('writes nothing from log_estimate when PI names %s', async (_label, change) => {
    const approvalModel = vi.fn<ApprovalModelPort>();
    const { next, review, nutrition } = piTurn('chat', 'Hvad er der i en kyllingesandwich?', { offerModel: sandwichOnDays(), approvalModel });
    next(sandwichEstimate, 'jarvis');
    expect(await review.execute({ change: { operation: 'log_estimate', ...change } }, next('Log den til morgenmad i dag og i går'), signal))
      .toEqual({ status: 'needs_clarification', intakeLogged: false, presentation: 'Meal not logged. Clarify which day to log it on.' });
    expect(await saved(nutrition)).toEqual([]);
    expect(approvalModel).not.toHaveBeenCalled();
  });

  const lunch = (date: string) => ({ date, type: 'lunch', energy: 520, protein: 32 });

  it.each([
    ['confirm_estimate without fields', { operation: 'confirm_estimate' }],
    ['log_estimate without mealDates', { operation: 'log_estimate', food: sandwich }],
    ['log_estimate naming one of the days', { operation: 'log_estimate', food: { ...sandwich, mealDate: '2026-12-02' } }],
  ])('saves lunch on both days Dan named from %s', async (_label, change) => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(JSON.stringify({ status: 'approved', offerMessageId: '2',
      mealType: 'lunch', mealDate: null, mealDates: days, localTime: null, food: sandwichEvidence }));
    const { next, review, nutrition } = piTurn('chat', 'Hvad er der i en kyllingesandwich?', { offerModel });
    next(sandwichEstimate, 'jarvis');
    const reply = next('Log den til frokost i dag og i går');
    for (const retry of [change, change, { operation: 'confirm_estimate' }, { operation: 'log_estimate', food: sandwich }]) {
      expect(await review.execute({ change: retry }, reply, signal))
        .toMatchObject({ status: 'committed', records: [{ meal_date: '2026-12-01' }, { meal_date: '2026-12-02' }] });
    }
    expect(await saved(nutrition)).toEqual([lunch('2026-12-01'), lunch('2026-12-02')]);
    expect(offerModel).toHaveBeenCalledOnce();
  });

  // The estimate Dan was shown, either only as chat text or also as a pending draft.
  const lunchToday = async (pending: boolean) => {
    const offerModel = vi.fn<ApprovalModelPort>().mockResolvedValue(JSON.stringify({ status: 'approved', offerMessageId: '2',
      mealType: 'lunch', mealDate: '2026-12-02', localTime: null, food: sandwichEvidence }));
    const { request, next, review, nutrition } = piTurn('chat', 'Hvad er der i en kyllingesandwich?', { offerModel });
    if (pending) await review.execute({ change: { operation: 'log_estimate', food: sandwich } }, request, signal);
    next(sandwichEstimate, 'jarvis');
    const reply = next('Log den til frokost i dag');
    const log = (energyKcal: number) => review.execute({ change: { operation: 'log_estimate', food: { ...sandwich, energyKcal } } }, reply, signal);
    const confirm = () => review.execute({ change: { operation: 'confirm_estimate' } }, reply, signal);
    return { offerModel, nutrition, log, confirm };
  };

  it.each([['chat text', false], ['pending draft', true]])('keeps one unchanged row when a retry restates the %s with other numbers', async (_label, pending) => {
    const { offerModel, nutrition, log, confirm } = await lunchToday(pending);
    const committed = { status: 'committed', record: { energy_kcal: 520, meal_date: '2026-12-02', meal_type: 'lunch' } };
    expect(await log(520)).toMatchObject(committed);
    await expect(log(560)).rejects.toThrow(/one message logs one intake/u);
    expect(await log(520)).toMatchObject(committed);
    expect(await confirm()).toMatchObject(committed);
    expect(await saved(nutrition)).toEqual([lunch('2026-12-02')]);
    expect(offerModel).toHaveBeenCalledOnce();
  });

  it.each([['chat text', false], ['pending draft', true]])('never saves numbers that were not shown, with the %s', async (_label, pending) => {
    const { offerModel, nutrition, log, confirm } = await lunchToday(pending);
    expect(await log(320)).toMatchObject({ status: 'awaiting_confirmation' });
    expect(await confirm()).toMatchObject({ status: 'awaiting_confirmation' });
    expect(await saved(nutrition)).toEqual([]);
    expect(offerModel).not.toHaveBeenCalled();
  });

  it('keeps the reply’s own complete estimate instead of appending a partial reference subtotal', () => {
    const subtotal = 'Estimated nutrition (Frida; not measured):\n- Protein: 7 g\n- Calories: 90 kcal\n- Fat: 1 g';
    expect(presentNutritionList(estimate, subtotal)).toBe(estimate);
    expect(presentNutritionList('Cereal og mælk:\n- Kalorier: ca. 320', subtotal)).toBe('Cereal og mælk:\n- Kalorier: ca. 320');
    expect(presentNutritionList('Jeg har slået mælken op.', subtotal)).toBe(`Jeg har slået mælken op.\n\n${subtotal}`);
    expect(presentNutritionList('```\n320 kcal\n```', subtotal)).toBe(`\`\`\`\n320 kcal\n\`\`\`\n\n${subtotal}`);
  });

  it.each([
    'Letmælk har 46 kcal pr. 100 ml.',
    'Mælk (pr. 100 ml): ca. 46 kcal',
    'Cereal: 1500 kJ / 359 kcal per 100 g',
    'Mælk: 46 kcal/100 ml',
    '**Pr. 100 ml:**\n\n- Kalorier: 46\n- Protein: 3,5 g',
  ])('adds the reference totals to a reply that only quotes a per-100 figure: %s', reply => {
    const subtotal = 'Estimated nutrition (Frida; not measured):\n- Protein: 7 g\n- Calories: 90 kcal\n- Fat: 1 g';
    expect(presentNutritionList(reply, subtotal)).toBe(`${reply}\n\n${subtotal}`);
  });

  it.each([
    'Mælk har 46 kcal pr. 100 ml, så morgenmaden er ca. 320 kcal.',
    'Pr. 100 ml: 46 kcal. I alt ca. 320 kcal.',
    'Pr. 100 ml:\n- Kalorier: 46\nI alt: 320 kcal',
  ])('keeps a stated meal total beside a per-100 figure: %s', reply => {
    const subtotal = 'Estimated nutrition (Frida; not measured):\n- Protein: 7 g\n- Calories: 90 kcal\n- Fat: 1 g';
    expect(presentNutritionList(reply, subtotal)).toBe(reply);
  });
});
