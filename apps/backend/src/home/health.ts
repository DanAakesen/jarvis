import { z } from 'zod';
import { hasCredentialMarker } from '../core/memory-policy.js';
import { findingAllowed, proactiveEvidenceSourcesAllowed } from '../proactive/policy.js';
import type { ProactiveSettings } from '../proactive/types.js';

/**
 * Today's health figures as Home takes them from the Health service. The service owns the arithmetic. It leaves out or
 * sends null for anything missing, stale or incomplete, because an unknown value is never zero. Weekly detail belongs to
 * the Health page and is not part of this input.
 */
export type HomeHealth = {
  /** The Europe/Copenhagen day the figures describe. */
  date: string;
  /** Meals logged that day. Calories and protein are only meaningful once at least one is. */
  mealsLogged?: number | null;
  /** Left to eat after the planned deficit; negative means over. */
  caloriesLeft?: number | null;
  proteinLeftGrams?: number | null;
  /** Some logged meals have no protein value, so the remainder is an upper bound. */
  proteinPartial?: boolean;
  steps?: { count: number; target?: number | null } | null;
  /** The last night, dated by the Europe/Copenhagen day it ended. */
  sleep?: { date: string; minutes: number } | null;
  workouts?: readonly { name: string; muscles?: readonly string[]; caloriesBurned?: number | null }[] | null;
  /** Changes the Health service judged meaningful, each one short sentence with a stable key. */
  changes?: readonly { key: string; source: 'health' | 'nutrition'; text: string }[] | null;
};

export type HomeHealthFact = {
  refId: string;
  source: 'health' | 'nutrition';
  label: string;
  text: string;
  /** Identities of source refs that report exactly the same thing for the same day. */
  covers: readonly string[];
};

export const homeHealthRefPrefix = 'home-health:';

// Each field is read on its own, so one bad value drops that fact and leaves the others.
const amount = z.number().finite().min(-20_000).max(200_000).nullish().catch(null);
const workout = z.object({
  name: z.string().trim().min(1).max(60),
  muscles: z.array(z.string().trim().min(1).max(30)).max(8).optional(),
  caloriesBurned: amount,
});
const change = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/u),
  source: z.enum(['health', 'nutrition']),
  text: z.string().trim().min(1).max(160),
});
const input = z.object({
  date: z.iso.date(),
  mealsLogged: amount,
  caloriesLeft: amount,
  proteinLeftGrams: amount,
  proteinPartial: z.boolean().optional().catch(true),
  steps: z.object({ count: z.number().finite().min(0).max(200_000), target: amount }).nullish().catch(null),
  sleep: z.object({ date: z.iso.date(), minutes: z.number().finite().min(1).max(1_440) }).nullish().catch(null),
  workouts: z.array(workout).max(12).nullish().catch(null),
  changes: z.array(change).max(12).nullish().catch(null),
});

// Figures are rounded so a slow drift through the day does not retire the item that mentions them.
const nearest = (value: number, step: number) => Math.round(value / step) * step + 0;
const count = (value: number) => value.toLocaleString('en-GB');

/** The facts Home may offer and cite today, limited to what the source settings allow. */
export function homeHealthFacts(raw: unknown, today: string, settings: ProactiveSettings): HomeHealthFact[] {
  const parsed = input.safeParse(raw);
  // Health is personal context, so a work-only suggestion scope leaves it out.
  if (!parsed.success || parsed.data.date !== today || settings.suggestionScope === 'work' ||
      !findingAllowed(settings, 'status', 'personal', [])) return [];
  const data = parsed.data;
  const facts: HomeHealthFact[] = [];
  const add = (key: string, source: HomeHealthFact['source'], needs: HomeHealthFact['source'][], covers: string[], text: string) => {
    if (hasCredentialMarker(text) || !proactiveEvidenceSourcesAllowed(settings, needs)) return;
    facts.push({ refId: `${homeHealthRefPrefix}${today}:${key}`, source, label: `today · ${key.replace('-', ' ')}`, text, covers });
  };
  const meals = data.mealsLogged ?? 0;
  const logged = `${count(meals)} logged ${meals === 1 ? 'meal' : 'meals'}`;
  const mealRefs = ['nutrition:today', `nutrition:day:${today}`];
  if (meals > 0 && data.caloriesLeft != null) {
    const left = nearest(data.caloriesLeft, 50);
    add('calories', 'nutrition', ['nutrition', 'health'], mealRefs, left > 0
      ? `About ${count(left)} calories left today after the planned deficit, from ${logged}.`
      : left < 0 ? `About ${count(-left)} calories over today's budget after the planned deficit, from ${logged}.`
        : `Today's calorie budget after the planned deficit is used up, from ${logged}.`);
  }
  if (meals > 0 && data.proteinLeftGrams != null) {
    const left = nearest(data.proteinLeftGrams, 5);
    add('protein', 'nutrition', ['nutrition'], mealRefs, data.proteinLeftGrams <= 0 ? 'Protein target reached today.'
      : data.proteinPartial ? `At most about ${count(left)} g protein still missing today; some logged meals have no protein value.`
        : `About ${count(Math.max(5, left))} g protein still missing today, from ${logged}.`);
  }
  // Steps climb all day, so only a large step forward retires the item that quotes them.
  const steps = data.steps ? Math.floor(data.steps.count / 2_000) * 2_000 : 0;
  if (steps > 0) {
    const target = data.steps!.target;
    add('steps', 'health', ['health'], [],
      `At least ${count(steps)} steps so far today${target != null && target > 0 ? `, target ${count(target)}` : ''}.`);
  }
  if (data.sleep && data.sleep.date === today) {
    const minutes = Math.round(data.sleep.minutes);
    add('sleep', 'health', ['health'], [`sleep:${today}`], `Slept ${Math.floor(minutes / 60)} h ${minutes % 60} min last night.`);
  }
  if (data.workouts?.length) {
    const sessions = data.workouts.slice(0, 5).map(({ name, muscles, caloriesBurned }) => {
      const detail = [muscles?.join(', '),
        caloriesBurned != null && caloriesBurned > 0 ? `about ${count(nearest(caloriesBurned, 10))} calories burned` : '']
        .filter(Boolean).join('; ');
      return detail ? `${name} (${detail})` : name;
    });
    const total = data.workouts.length;
    add('workouts', 'health', ['health'], [`training:workouts:${today}`],
      `${total} ${total === 1 ? 'workout' : 'workouts'} today: ${sessions.join('; ')}.`);
  }
  const seen = new Set<string>();
  for (const item of data.changes ?? []) {
    if (seen.has(item.key) || seen.size >= 3) continue;
    seen.add(item.key);
    add(`change-${item.key}`, item.source, [item.source], [], item.text);
  }
  return facts;
}
