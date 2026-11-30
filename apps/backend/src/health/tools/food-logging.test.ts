import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { FakeNutrition } from '../../pi/conformance/groups/health-nutrition.testkit.js';
import { healthFoodTool } from './food.js';
import { healthFoodReviewTool } from './food-review.js';

const label = { mealName: 'Nutramino XL chocolate shake', energyKcal: 404, proteinGrams: 48, carbohydratesGrams: 48, fatGrams: 1.4 };
const photo = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'label.jpg', contentType: 'image/jpeg', size: 4321 };
const signal = new AbortController().signal;
const owner = '11111111-1111-4111-8111-111111111111';

function setup(channel: 'chat' | 'voice' = 'chat') {
  let clock = Date.parse('2026-11-30T12:00:00Z');
  const changes = { publish: vi.fn() };
  const nutrition = new FakeNutrition({ owner } as never, changes as never, () => new Date(clock).toISOString());
  const messages: { id: string; at: Date; role: 'dan'; text: string; sessionId: string; attachments: typeof photo[] }[] = [];
  function turn(text: string, attachments: typeof photo[] = [], sessionId = '7') {
    clock += 1000;
    const message = { id: String(messages.length + 1), sessionId, text, role: 'dan' as const, at: new Date(clock), attachments };
    messages.push(message);
    return { headers: { 'x-jarvis-message-id': message.id }, agentPrincipal: { kind: 'jarvis-agent' }, server: { ownerObjectId: owner,
      conversationStore: {
        getHistory: async ({ before, sessionId }: { before: string; sessionId?: string }) => ({
          messages: messages.filter(m => +m.id < +before && (!sessionId || m.sessionId === sessionId)),
        }),
        getSession: async (id: string) => ({ id, channel, endedAt: null }),
        getDanMessagesAfter: async ({ sessionId, after, limit }: { sessionId: string; after: string; limit: number }) =>
          messages.filter(m => m.sessionId === sessionId && +m.id > +after).slice(0, limit),
      },
    } } as unknown as FastifyRequest;
  }
  const exact = healthFoodTool(() => nutrition, () => clock);
  const review = healthFoodReviewTool(() => nutrition, () => clock);
  const estimate = (request: FastifyRequest, energyKcal = 330) => review.execute({
    change: { operation: 'log_estimate', food: { mealName: 'Pasta', energyKcal } },
  }, request, signal);
  const confirm = (request: FastifyRequest) => review.execute({ change: { operation: 'confirm_estimate' } }, request, signal);
  return { turn, exact, estimate, confirm, changes, advance: (ms: number) => { clock += ms; } };
}

describe('owner food logging', () => {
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

  it('asks before saving a guessed serving even with a clear label', async () => {
    const { turn, exact, estimate, changes } = setup();
    const req = turn('Log roughly half this bottle', [photo]);
    await expect(exact.execute({ operation: 'log_exact', label }, req, signal)).rejects.toThrow('estimated portion');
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
    const { turn, estimate, confirm, changes } = setup();
    await estimate(turn('Log my pasta'), 600);
    const correction = turn('No');
    expect(await confirm(correction)).toMatchObject({ status: 'declined', intakeLogged: false });
    await expect(confirm(turn('OK'))).rejects.toThrow();
    await estimate(turn('Actually I ate half'), 300);
    expect(changes.publish).not.toHaveBeenCalled();
    expect(await confirm(turn('ja'))).toMatchObject({ record: { energy_kcal: 300 } });
    expect(changes.publish).toHaveBeenCalledTimes(1);
  });
});
