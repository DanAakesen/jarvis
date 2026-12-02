import { describe, expect, it } from 'vitest';
import { exactLabelIntent, favoriteIntent, mealOccurrence } from './intent.js';

function refusal(run: () => unknown): string {
  try { run(); } catch (error) { return (error as Error).message; }
  throw new Error('Expected a refusal');
}

describe('food intent', () => {
  it('reads an explicitly named product and its label values', () => {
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

  it('uses the meal date selected from natural language even if another date is mentioned', () => {
    const at = new Date('2026-12-01T22:00:00Z');
    expect(mealOccurrence("I am catching up today. Put the shake under last Friday's breakfast.", at, '2026-11-27', '2026-11-27T08:30:00+01:00'))
      .toBe('2026-11-27T07:30:00.000Z');
    expect(mealOccurrence('Today I bought next Monday’s lunch; put it on that day.', at, '2026-12-07'))
      .toBe('2026-12-07T11:00:00.000Z');
    expect(mealOccurrence('Log the sandwich I bought today for last Friday', at, '2026-11-27', '2026-11-27T12:00:00Z'))
      .toBe('2026-11-27T12:00:00.000Z');
    expect(mealOccurrence('Log my lunch for last Friday, the one I bought yesterday', at, '2026-11-27', '2026-11-27T12:00:00Z'))
      .toBe('2026-11-27T12:00:00.000Z');
    expect(mealOccurrence('Log dinner tomorrow at 7:30 pm', at)).toBe('2026-12-02T18:30:00.000Z');
    expect(mealOccurrence('Log lunch at 12 pm', at)).toBe('2026-12-01T11:00:00.000Z');
    expect(mealOccurrence('Log det i går kl. 16', at)).toBe('2026-11-30T15:00:00.000Z');
    expect(mealOccurrence('Lunch on my birthday', at, '2030-07-14')).toBe('2030-07-14T10:00:00.000Z');
  });

  it.each([
    ['Log banana: 105 kcal yesterday', undefined, '2026-12-01T12:00:00Z', '2026-11-30T12:00:00.000Z'],
    ['Log my favourite oatmeal yesterday', '2026-12-01', undefined, '2026-11-30T11:00:00.000Z'],
    ['Log this yesterday at 09:00', '2026-11-30', '2026-11-30T12:00:00Z', '2026-11-30T08:00:00.000Z'],
    ['Log lunch at 12 pm', undefined, '2026-12-01T12:00:00Z', '2026-12-01T11:00:00.000Z'],
  ] as const)('uses the explicit timing of %s over the proposed occurrence', (message, mealDate, occurredAt, expected) => {
    expect(mealOccurrence(message, new Date('2026-12-01T22:00:00Z'), mealDate, occurredAt)).toBe(expected);
  });

  it('keeps the original occurrence through a revision and honors a new local day or time', () => {
    const at = new Date('2026-12-01T22:00:00Z');
    const original = '2026-07-14T17:15:00.000Z';
    expect(mealOccurrence('I ate half of that', at, undefined, undefined, original)).toBe(original);
    expect(mealOccurrence('Move it to next Wednesday', at, '2026-12-09', undefined, original)).toBe('2026-12-09T18:15:00.000Z');
    expect(mealOccurrence('Actually at 20:30', at, undefined, undefined, original)).toBe('2026-07-14T18:30:00.000Z');
    expect(() => mealOccurrence('For dinner', at, '2026-07-14', '2026-07-14T23:59:00Z')).toThrow('same Copenhagen day');
  });

  it('sends an approximate amount to the review path', () => {
    const text = refusal(() => exactLabelIntent('Log banana: about 105 kcal'));
    expect(text).toContain('exact label');
    expect(text).toContain('health_food_review');
  });

});
