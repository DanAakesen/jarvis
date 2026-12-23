import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { FakeNutrition } from '../../pi/conformance/groups/health-nutrition.testkit.js';
import { healthFoodTool } from './food.js';
import { healthFoodReviewTool } from './food-review.js';
import { createApprovalInterpreter, type ApprovalModelPort } from '../../core/approval-interpreter.js';

const label = { mealName: 'Nutramino XL chocolate shake', energyKcal: 404, proteinGrams: 48, carbohydratesGrams: 48, fatGrams: 1.4 };
const photo = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'label.jpg', contentType: 'image/jpeg', size: 4321 };
const signal = new AbortController().signal;
const owner = '11111111-1111-4111-8111-111111111111';

function setup(channel: 'chat' | 'voice' = 'chat', model?: ApprovalModelPort, offerModel?: ApprovalModelPort,
  conversationAttachments?: object) {
  let clock = Date.parse('2026-11-30T12:00:00Z');
  const changes = { publish: vi.fn() };
  const nutrition = new FakeNutrition({ owner } as never, changes as never, () => new Date(clock).toISOString());
  const approvalInterpreter = createApprovalInterpreter(model ? { model } : {});
  const messages: { id: string; at: Date; role: 'dan' | 'jarvis'; text: string; sessionId: string; attachments: typeof photo[];
    metadata?: { visualContext: object }; replyToTurnId?: string | undefined }[] = [];
  function assistant(text: string) {
    messages.push({ id: String(messages.length + 1), sessionId: '7', role: 'jarvis', text, at: new Date(++clock), attachments: [],
      replyToTurnId: messages.filter(message => message.role === 'dan').at(-1)?.id });
  }
  function turn(text: string, attachments: typeof photo[] = [], sessionId = '7') {
    clock += 1000;
    const message = { id: String(messages.length + 1), sessionId, text, role: 'dan' as const, at: new Date(clock), attachments };
    messages.push(message);
    return { headers: { 'x-jarvis-message-id': message.id }, agentPrincipal: { kind: 'jarvis-agent' }, server: { ownerObjectId: owner, approvalInterpreter,
      conversationAttachments,
      conversationStore: {
        getHistory: async ({ before, sessionId }: { before: string; sessionId?: string }) => ({
          messages: messages.filter(m => +m.id < +before && (!sessionId || m.sessionId === sessionId)),
        }),
        getSession: async (id: string) => ({ id, channel, endedAt: null }),
        getDanMessagesAfter: async ({ sessionId, after, limit }: { sessionId: string; after: string; limit: number }) =>
          messages.filter(m => m.role === 'dan' && m.sessionId === sessionId && +m.id > +after).slice(0, limit),
      },
    } } as unknown as FastifyRequest;
  }
  const exact = healthFoodTool(() => nutrition, () => clock);
  const review = healthFoodReviewTool(() => nutrition, () => clock, undefined, offerModel);
  function look(request: FastifyRequest, description: string) {
    messages.find(message => message.id === request.headers['x-jarvis-message-id'])!.metadata = { visualContext: {
      source: 'camera', capturedAt: new Date(clock).toISOString(), description, visualPath: 'caption' } };
  }
  const estimate = (request: FastifyRequest, energyKcal = 330) => review.execute({
    change: { operation: 'log_estimate', food: { mealName: 'Pasta', energyKcal } },
  }, request, signal);
  const confirm = (request: FastifyRequest) => review.execute({ change: { operation: 'confirm_estimate' } }, request, signal);
  return { turn, assistant, look, review, exact, estimate, confirm, changes, nutrition, advance: (ms: number) => { clock += ms; } };
}

describe('logging a photo estimate already shown in Chat', () => {
  const shown = 'For 220 ml anslår jeg: Protein: 24 g Kalorier: ca. 101 kcal Fedt: 0 g';
  const operations = ['confirm_estimate', 'log_estimate'] as const;
  // The interpreter copies the name from the picture description when it has one, and otherwise makes one up.
  const approve: ApprovalModelPort = async prompt => {
    const history = JSON.parse(prompt.user).history as { id: string; photo?: string }[];
    return JSON.stringify({ status: 'approved', offerMessageId: history.at(-1)!.id, mealType: null, mealDate: null, localTime: null,
      food: { mealName: history.some(entry => entry.photo?.includes('proteindrik')) ? 'proteindrik' : 'skyr',
        energyKcal: { value: 101, quote: 'ca. 101 kcal' }, proteinGrams: { value: 24, quote: '24 g' },
        carbohydratesGrams: null, fatGrams: { value: 0, quote: '0 g' }, fiberGrams: null } });
  };
  function scenario(picture: 'camera' | 'upload', description: string, model: ApprovalModelPort = approve) {
    const world = setup('chat', undefined, model, { read: async () => ({ status: 'ready', content: description }) });
    const asked = world.turn('', picture === 'upload' ? [photo] : []);
    if (picture === 'camera') world.look(asked, description);
    world.assistant(shown);
    const request = world.turn('Log den');
    Object.assign(request, { jarvisPi: 'turn' });
    const log = (operation: typeof operations[number], proteinGrams = 24) => world.review.execute({ change:
      operation === 'confirm_estimate' ? { operation }
        : { operation, food: { mealName: 'Chokoladeshake', energyKcal: 101, proteinGrams, fatGrams: 0 } } }, request, signal);
    return { ...world, log };
  }
  const cases = (['camera', 'upload'] as const).flatMap(picture => operations.map(operation => [picture, operation] as const));

  it.each(cases)('saves a %s picture’s food once through %s', async (picture, operation) => {
    const { log, changes } = scenario(picture, 'En flaske proteindrik.');
    for (let retry = 0; retry < 2; retry++) {
      expect(await log(operation)).toMatchObject({ status: 'committed',
        record: { meal_name: 'proteindrik', energy_kcal: 101, protein_grams: 24, fat_grams: 0 } });
    }
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it.each(cases)('saves a %s picture nothing names without inventing a name, through %s', async (picture, operation) => {
    const { log, changes } = scenario(picture, 'A bottle.');
    for (let retry = 0; retry < 2; retry++) {
      expect(await log(operation)).toMatchObject({ status: 'committed', record: { meal_name: 'Photo meal', energy_kcal: 101 } });
    }
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it.each(operations)('never saves a picture its own turn already logged, through %s', async operation => {
    const world = setup('chat', undefined, approve, { read: async () => ({ status: 'ready', content: 'A label.' }) });
    const asked = world.turn('Log this', [photo]);
    expect(await world.exact.execute({ operation: 'log_exact',
      label: { mealName: 'proteindrik', energyKcal: 101, proteinGrams: 24, carbohydratesGrams: 0, fatGrams: 0 } }, asked, signal))
      .toMatchObject({ status: 'committed' });
    world.assistant(shown);
    const request = world.turn('Log den');
    Object.assign(request, { jarvisPi: 'turn' });
    expect(await world.review.execute({ change: operation === 'confirm_estimate' ? { operation }
      : { operation, food: { mealName: 'Chokoladeshake', energyKcal: 101, proteinGrams: 24, fatGrams: 0 } } }, request, signal))
      .not.toMatchObject({ status: 'committed' });
    expect(world.changes.publish).toHaveBeenCalledTimes(1);
  });

  it('asks again when the numbers to save differ from the ones shown', async () => {
    const { log, changes } = scenario('upload', 'En flaske proteindrik.');
    expect(await log('log_estimate', 40)).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false });
    expect(changes.publish).not.toHaveBeenCalled();
  });

  it.each(operations)('never saves a daily total as the pictured meal through %s', async operation => {
    const totalApproved: ApprovalModelPort = async prompt => JSON.stringify({ status: 'approved',
      offerMessageId: (JSON.parse(prompt.user).history as { id: string }[]).at(-1)!.id, mealType: null, mealDate: null, localTime: null,
      food: { mealName: 'proteindrik', energyKcal: { value: 1800, quote: '1800 kcal' }, proteinGrams: null,
        carbohydratesGrams: null, fatGrams: null, fiberGrams: null } });
    const { turn, assistant, review, changes } = setup('chat', undefined, totalApproved);
    turn('', [photo]);
    assistant('I dag har du spist 1800 kcal.');
    const request = turn('Log den');
    Object.assign(request, { jarvisPi: 'turn' });
    const change = operation === 'confirm_estimate' ? { operation } : { operation, food: { mealName: 'Dag', energyKcal: 1800 } };
    expect(await review.execute({ change }, request, signal)).not.toMatchObject({ status: 'committed' });
    expect(changes.publish).not.toHaveBeenCalled();
  });

  it('saves nothing when the reply is a question', async () => {
    const { log, changes } = scenario('camera', 'A bottle.', async () => '{"status":"unanswered"}');
    expect(await log('confirm_estimate')).toMatchObject({ status: 'needs_clarification', intakeLogged: false });
    expect(changes.publish).not.toHaveBeenCalled();
  });
});

describe('owner food logging', () => {
  it.each(['chat', 'voice'] as const)('uses the meaning of a free-form later approval in %s, including after a clarification', async channel => {
    const reply = 'That portion and the numbers we discussed match what I ate. '.repeat(5) + 'Put that in my diary 👍';
    const model = vi.fn<ApprovalModelPort>().mockResolvedValue('{"verdict":"approve","confidence":0.99}');
    const { turn, assistant, estimate, confirm, changes } = setup(channel, model);
    await estimate(turn('Log my pasta yesterday'));
    turn('Was that for one bowl?');
    assistant('Yes, the estimate covers one bowl.');
    expect(changes.publish).not.toHaveBeenCalled();
    const request = turn(reply);
    expect(await confirm(request)).toMatchObject({ status: 'committed', record: { meal_date: '2026-11-29', energy_kcal: 330 } });
    const prompt = model.mock.lastCall?.[0].user;
    expect(prompt).toContain(reply);
    expect(prompt).toContain('330 kcal');
    expect(prompt).toContain('Was that for one bowl?');
    expect(await confirm(request)).toMatchObject({ status: 'committed' });
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it('leaves the estimate pending when a bare yes refers to an unrelated question', async () => {
    const model = vi.fn<ApprovalModelPort>().mockResolvedValue('{"verdict":"neither","confidence":0.99}');
    const { turn, assistant, estimate, confirm, changes } = setup('chat', model);
    await estimate(turn('Log my pasta'));
    turn('What about the weather?');
    assistant('Would you like tomorrow’s forecast?');
    expect(await confirm(turn('yes'))).toMatchObject({ status: 'needs_clarification', intakeLogged: false });
    expect(model.mock.lastCall?.[0].user).toContain('Would you like tomorrow’s forecast?');
    expect(changes.publish).not.toHaveBeenCalled();
  });

  it('can retry a natural reply after the interpreter was unavailable without saving during the outage', async () => {
    const model = vi.fn<ApprovalModelPort>()
      .mockRejectedValueOnce(new Error('interpreter unavailable'))
      .mockResolvedValue('{"verdict":"approve","confidence":0.99}');
    const { turn, estimate, confirm, changes } = setup('voice', model);
    await estimate(turn('Log my pasta'));
    expect(await confirm(turn('Før den bare ind i min maddagbog.'))).toMatchObject({
      status: 'needs_clarification', intakeLogged: false,
    });
    expect(changes.publish).not.toHaveBeenCalled();
    expect(await confirm(turn('Det er præcis den portion jeg spiste, skriv den ind.'))).toMatchObject({ status: 'committed' });
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });
  it('logs a three-photo product once with the package totals and exact decimal fat', async () => {
    const { turn, exact, changes } = setup();
    const req = turn('Log this protein shake', [photo, { ...photo, id: photo.id.replace(/^a/u, 'b') }, { ...photo, id: photo.id.replace(/^a/u, 'c') }]);
    for (let retry = 0; retry < 2; retry++) {
      const result = await exact.execute({ operation: 'log_exact', label }, req, signal);
      expect(result).toMatchObject({ status: 'committed', record: { capture_method: 'photo', confidence: 'accurate',
        energy_kcal: 404, protein_grams: 48, carbohydrates_grams: 48, fat_grams: 1.4, fiber_grams: null },
        presentation: expect.stringContaining('Fat: 1.4 g') });
    }
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it.each(['chat', 'voice'] as const)('saves yesterday’s photographed label directly in %s across a month boundary', async channel => {
    const { turn, exact, advance, changes } = setup(channel);
    advance(12 * 60 * 60_000);
    const request = turn('Please log this yesterday', [photo]);
    for (let retry = 0; retry < 2; retry++) {
      expect(await exact.execute({ operation: 'log_exact', label, mealDate: retry ? '2026-12-01' : undefined }, request, signal)).toMatchObject({
        status: 'committed', record: { meal_date: '2026-11-30', energy_kcal: 404, fat_grams: 1.4 },
      });
    }
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Log det i går kl. 18.30', undefined, '2026-11-29', '2026-11-29T17:30:00.000Z'],
    ['Log this for my birthday in July', '2020-07-14', '2020-07-14', '2020-07-14T10:00:00.000Z'],
    ['Log this for 2027-01-03', undefined, '2027-01-03', '2027-01-03T11:00:00.000Z'],
  ])('honours the requested day for %s', async (message, mealDate, day, instant) => {
    const { turn, exact } = setup();
    expect(await exact.execute({ operation: 'log_exact', label, mealDate }, turn(message!, [photo]), signal))
      .toMatchObject({ status: 'committed', record: { meal_date: day, occurred_at: instant } });
  });

  it('keeps the original meal date when an estimate is approved the following day', async () => {
    const { turn, estimate, advance, confirm, changes } = setup();
    expect(await estimate(turn('Log my pasta yesterday'))).toMatchObject({
      status: 'awaiting_confirmation', presentation: expect.stringContaining('2026-11-29'),
    });
    expect(changes.publish).not.toHaveBeenCalled();
    advance(12 * 60 * 60_000);
    expect(await confirm(turn('OK'))).toMatchObject({ status: 'committed', record: { meal_date: '2026-11-29' } });
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it('asks before saving a guessed serving even with a clear label', async () => {
    const { turn, exact, estimate, changes } = setup();
    const req = turn('Log roughly half this bottle', [photo]);
    expect(await exact.execute({ operation: 'log_exact', label }, req, signal)).toMatchObject({ status: 'needs_estimate', intakeLogged: false });
    expect(await estimate(req, 202)).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false });
    expect(changes.publish).not.toHaveBeenCalled();
  });

  it('accepts a delayed current request and catches an older superseded request', async () => {
    const { turn, exact, advance } = setup();
    const earlier = turn('Log my shake', [photo]);
    const current = turn('Log this protein shake', [photo]);
    advance(11 * 60_000);
    await expect(exact.execute({ operation: 'log_exact', label }, earlier, signal)).rejects.toThrow();
    expect(await exact.execute({ operation: 'log_exact', label }, current, signal)).toMatchObject({ status: 'committed' });
  });

  it('can log the preceding photo when the owner follows up with log it', async () => {
    const { turn, exact } = setup();
    const question = turn('What is in this bottle?', [photo]);
    await expect(exact.execute({ operation: 'log_exact', label }, question, signal)).rejects.toThrow();
    expect(await exact.execute({ operation: 'log_exact', label }, turn('Log it'), signal))
      .toMatchObject({ status: 'committed', record: { energy_kcal: 404, capture_method: 'photo' } });
  });

  it.each(['chat', 'voice'] as const)('waits for OK in %s and saves the displayed estimate once', async channel => {
    const { turn, estimate, confirm, changes } = setup(channel);
    const initial = turn('Log this plate of pasta', [photo]);
    expect(await estimate(initial)).toMatchObject({ status: 'awaiting_confirmation', intakeLogged: false, presentation: expect.stringContaining('330 kcal') });
    expect(await estimate(initial, 800)).toMatchObject({ presentation: expect.stringContaining('330 kcal') });
    await expect(confirm(initial)).rejects.toThrow();
    await expect(confirm(turn('OK', [], '8'))).rejects.toThrow();
    expect(changes.publish).not.toHaveBeenCalled();
    const ok = turn('OK');
    for (let retry = 0; retry < 2; retry++) {
      expect(await confirm(ok)).toMatchObject({ status: 'committed', record: { energy_kcal: 330, confidence: 'estimate' } });
    }
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it('saves only the revised portion after approval and leaves a declined one unlogged', async () => {
    const model = vi.fn<ApprovalModelPort>().mockResolvedValue('{"verdict":"approve","confidence":0.99}');
    const { turn, estimate, confirm, changes } = setup('chat', model);
    await estimate(turn('Log my pasta'), 600);
    const correction = turn('No');
    expect(await confirm(correction)).toMatchObject({
      status: 'declined',
      intakeLogged: false,
      presentation: 'Meal not logged. The estimate was declined.',
    });
    await expect(confirm(turn('OK'))).rejects.toThrow();
    await estimate(turn('Actually I ate half'), 300);
    expect(changes.publish).not.toHaveBeenCalled();
    expect(await confirm(turn('ja'))).toMatchObject({ record: { energy_kcal: 300 } });
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });

  it('reports stale instead of declined when an approved estimate is no longer pending', async () => {
    const model = vi.fn<ApprovalModelPort>().mockResolvedValue('{"verdict":"approve","confidence":0.99}');
    const { turn, estimate, confirm, nutrition } = setup('chat', model);
    await estimate(turn('Log my pasta'), 600);
    const originalResolve = nutrition.resolveEstimate.bind(nutrition);
    nutrition.resolveEstimate = async () => null;
    expect(await confirm(turn('OK'))).toMatchObject({
      status: 'stale',
      intakeLogged: false,
      reason: 'The food estimate is no longer pending.',
      presentation: 'Meal not logged. That food estimate is no longer pending.',
    });
    nutrition.resolveEstimate = originalResolve;
  });
});
