import { afterAll, describe, expect, it } from 'vitest';
import type { ApprovalModelPort } from '../../../core/approval-interpreter.js';
import type { ConversationMessage } from '../../../core/conversation-store.js';
import { buildConformanceWorld } from '../world.testkit.js';
import { coreGroup } from './core.testkit.js';
import { shiftDay, today } from './health-data.testkit.js';
import { healthGroupWith } from './health.testkit.js';

/**
 * A stored estimate and Dan's two-day Danish reply through the PI MCP door, the real tool route and the production food tool.
 * Only the stores and the reply interpreter are stubbed.
 */
const meal = 'Cornflakes med mælk';
const reading: ApprovalModelPort = async () => JSON.stringify({
  status: 'approved', offerMessageId: '41', mealType: 'breakfast', mealDate: null, mealDates: [today(), shiftDay(today(), -1)],
  localTime: null, food: { mealName: meal, energyKcal: { value: 410, quote: '410 kcal' },
    proteinGrams: { value: 14, quote: '14 g protein' }, carbohydratesGrams: null, fatGrams: null, fiberGrams: null },
});
const world = await buildConformanceWorld({ groups: [coreGroup, healthGroupWith(reading)] });
afterAll(async () => { await world.close(); });

const message = (id: string, role: ConversationMessage['role'], text: string): ConversationMessage =>
  ({ id, sessionId: world.context.ownerMessage.sessionId, role, text, model: null, at: new Date(Date.now() - 60_000) });

describe('saving a shown estimate on two days through PI', () => {
  it('writes only the exact requested days, once, and never adds a day on a retry', async () => {
    const day = today();
    const yesterday = shiftDay(day, -1);
    (world.app.conversationStore as unknown as { messages: ConversationMessage[] }).messages.push(
      message('40', 'dan', 'Hvor mange kalorier er der i det her? Cornflakes med mælk.'),
      message('41', 'jarvis', `${meal}: ca. 410 kcal, 14 g protein. Skal jeg gemme det?`),
    );
    world.context.ownerMessage.text = 'Det er rigtigt, log det for i dag og for i går til morgenmad.';

    const turn = world.client.openTurn();
    await world.client.find(turn, 'health food review confirm estimate');
    await world.client.find(turn, 'health nutrition history');
    const confirm = async (mealDates: string[]) => {
      const answer = await world.client.call(turn, 'health_food_review', { change: { operation: 'confirm_estimate', mealDates } });
      expect(world.thrown).toEqual([]);
      expect(answer, answer.raw).toMatchObject({ outcome: 'ok' });
      return answer.result as { status: string; records?: { meal_date: string; meal_name: string; energy_kcal: number }[]; notSaved?: string[] };
    };
    const saved = async () => {
      const history = await world.client.call(turn, 'health_nutrition_history',
        { operation: 'get_nutrition_history', startDate: shiftDay(day, -2), endDate: day });
      return (history.result as { meals: { meal_name: string; meal_date: string; energy_kcal: number }[] }).meals
        .filter(row => row.meal_name === meal).map(row => [row.meal_date, row.energy_kcal]).sort();
    };

    for (const wrong of [[day], [day, yesterday, shiftDay(day, -2)]]) {
      expect((await confirm(wrong)).status).toBe('needs_clarification');
    }
    expect(await saved()).toEqual([]);

    const first = await confirm([day, yesterday]);
    expect(first.status).toBe('committed');
    expect(first.records!.map(record => record.meal_date).sort()).toEqual([yesterday, day]);
    expect(await saved()).toEqual([[yesterday, 410], [day, 410]]);

    const retried = await confirm([day, yesterday, shiftDay(day, -2)]);
    expect(retried.records!.map(record => record.meal_date).sort()).toEqual([yesterday, day]);
    expect(retried.notSaved).toEqual([shiftDay(day, -2)]);
    expect(await saved()).toEqual([[yesterday, 410], [day, 410]]);
    turn.close();
  });
});
