import { describe, expect, it } from 'vitest';
import { exactLabelIntent, favoriteIntent, mealOccurrence } from './intent.js';

function refusal(run: () => unknown): string {
  try { run(); } catch (error) { return (error as Error).message; }
  throw new Error('Expected a refusal');
}

describe('food intent', () => {
  it('still accepts exactly the rigid label command', () => {
    expect(exactLabelIntent('Log banana: 105 kcal, protein 1 g')).toMatchObject({ mealName: 'banana', energyKcal: 105, proteinGrams: 1 });
    expect(exactLabelIntent('Can you please log "Greek yoghurt": 200 kcal, protein 10 g.')).toMatchObject({ mealName: 'Greek yoghurt', energyKcal: 200 });
    expect(favoriteIntent('Log my favourite oatmeal')).toBe('oatmeal');
  });

  it('accepts a greeting, an unquoted name and Danish decimal commas', () => {
    expect(exactLabelIntent('Hey Jarvis, log Greek yoghurt 105 kcal, protein 1,3 g')).toMatchObject({
      mealName: 'Greek yoghurt', energyKcal: 105, proteinGrams: 1.3,
    });
    expect(refusal(() => favoriteIntent('I just had two eggs'))).toContain('health_food_review');
  });

  it('uses the owner’s local day even if a tool supplies the confirmation day', () => {
    const submitted = new Date('2026-11-30T23:15:00Z');
    expect(mealOccurrence('Please log this yesterday at 18:30', submitted, '2026-12-01', '2026-12-01T18:30:00+01:00'))
      .toBe('2026-11-30T17:30:00.000Z');
  });

  it('sends an approximate amount to the review path', () => {
    const text = refusal(() => exactLabelIntent('Log banana: about 105 kcal'));
    expect(text).toContain('exact label');
    expect(text).toContain('health_food_review');
  });

});
