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
  /** Energy Apple Health recorded as burned so far that day. The total is null unless both parts are known. */
  burn?: BurnedKcal | null;
  steps?: { count: number; target?: number | null } | null;
  /** The last night, dated by the Europe/Copenhagen day it ended. The target is only ever the one Dan set. */
  sleep?: { date: string; minutes: number; targetMinutes?: number | null } | null;
  workouts?: readonly { name: string; muscles?: readonly string[]; caloriesBurned?: number | null }[] | null;
  /** Changes the Health service judged meaningful, each one short sentence with a stable key. */
  changes?: readonly { key: string; source: 'health' | 'nutrition'; text: string }[] | null;
};

type BurnedKcal = { restingKcal: number | null; activeKcal: number | null; totalKcal: number | null };

export type HomeHealthFact = {
  key: string;
  refId: string;
  source: 'health' | 'nutrition';
  label: string;
  text: string;
  /** Identities of source refs that report exactly the same thing for the same day. */
  covers: readonly string[];
  /** Offered to the model, but not worth a line of its own without one. */
  modelOnly?: boolean;
};

export const homeHealthRefPrefix = 'home-health:';

/** The part of the Health service's `HealthProgress` day read that Home uses. */
export type HomeHealthProgress = {
  today: string;
  days: readonly { date: string; mealsLogged: number; steps: number | null; sleepHours: number | null }[];
  todayBudget: {
    kcal: { remainingKcal: number | null };
    protein: { state: string; remainingGrams: number | null };
  };
  todayBurn: BurnedKcal;
  targets: { steps: number | null; sleepHours: number | null };
  training: { current: { sessions: readonly {
    date: string; name: string; muscleGroups: readonly string[]; activeKcal: number | null;
  }[] } };
};

export function homeHealthFromProgress(
  { today, days, todayBudget, todayBurn, targets, training }: HomeHealthProgress,
): HomeHealth {
  const day = days.find(item => item.date === today);
  return {
    date: today,
    mealsLogged: day?.mealsLogged ?? null,
    caloriesLeft: todayBudget.kcal.remainingKcal,
    proteinLeftGrams: todayBudget.protein.remainingGrams,
    proteinPartial: todayBudget.protein.state === 'partial',
    burn: { restingKcal: todayBurn.restingKcal, activeKcal: todayBurn.activeKcal, totalKcal: todayBurn.totalKcal },
    steps: day?.steps != null ? { count: day.steps, target: targets.steps } : null,
    sleep: day?.sleepHours ? {
      date: today, minutes: day.sleepHours * 60,
      targetMinutes: targets.sleepHours ? targets.sleepHours * 60 : null,
    } : null,
    workouts: training.current.sessions.filter(session => session.date === today).slice(0, 12)
      .map(({ name, muscleGroups, activeKcal }) => ({
        name: name.slice(0, 60).trim() || 'Workout',
        // A log without a title is already named after its muscles.
        muscles: name === muscleGroups.join(', ') ? [] : muscleGroups.slice(0, 8),
        caloriesBurned: activeKcal,
      })),
  };
}

/** The part of the Health service's weekly assessment that Home uses. */
export type HomeHealthWeek = {
  facts: readonly {
    key: string;
    text: string;
    change: number | null;
    comparison: 'up' | 'down' | 'unchanged' | 'mixed' | 'no_previous' | 'not_comparable';
    current: number | null;
    previous: number | null;
    /** Days or measurements behind each average; null where coverage is unknown. */
    currentDays: number | null;
    previousDays: number | null;
  }[];
};

// The smallest week-on-week change worth a line on Home, and the days or measurements each week needs behind it.
// The full comparison is on the Health page.
const notable: Record<string, { change: number; days: number }> = {
  fatMass: { change: 0.5, days: 2 }, leanBodyMass: { change: 0.5, days: 2 }, muscleMass: { change: 0.5, days: 2 },
  weight: { change: 0.5, days: 2 }, activeKcal: { change: 100, days: 3 }, protein: { change: 15, days: 3 },
  steps: { change: 1_000, days: 3 }, sleep: { change: 0.5, days: 3 },
  gymSessions: { change: 1, days: 0 }, runs: { change: 1, days: 0 },
};

function changesFromWeek({ facts }: HomeHealthWeek): NonNullable<HomeHealth['changes']> {
  return facts
    .filter(({ key, change, comparison, current, previous, currentDays, previousDays }) => {
      const least = notable[key];
      // A missing or zero side may only mean nothing was recorded, so it is never compared with.
      return !!least && (comparison === 'up' || comparison === 'down') && !!current && !!previous &&
        change !== null && Math.abs(change) >= least.change &&
        (currentDays ?? 0) >= least.days && (previousDays ?? 0) >= least.days;
    })
    .slice(0, 2)
    .map(({ key, text }) => ({ key: key.toLowerCase(), source: key === 'protein' ? 'nutrition' : 'health', text }));
}

export type HomeHealthReader = {
  read(query: { period: 'day' }, signal: AbortSignal): Promise<HomeHealthProgress>;
  weeklyAssessment(signal: AbortSignal): Promise<HomeHealthWeek>;
};

/** Home's health port over the Health service. Today's figures do not wait for, or fail with, the weekly read. */
export function homeHealthSource(reader: HomeHealthReader) {
  return async (signal: AbortSignal): Promise<HomeHealth> => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    const late = new Promise<null>(resolve => bounded.addEventListener('abort', () => resolve(null), { once: true }));
    const [day, week] = await Promise.all([
      reader.read({ period: 'day' }, signal),
      Promise.race([reader.weeklyAssessment(bounded), late]).catch(() => null),
    ]);
    return { ...homeHealthFromProgress(day), changes: week ? changesFromWeek(week) : null };
  };
}

// The first one present leads. Headlines and highlights carry no numbers, because a Lock Screen shows them.
const leads = [
  ['calories', "Today's calorie budget", 'calorie budget'],
  ['protein', 'Protein today', 'Protein'],
  ['burn', 'Calories burned today', 'calories burned'],
  ['workouts', "Today's training", 'training'],
  ['sleep', "Last night's sleep", 'sleep'],
  ['steps', 'Steps so far today', 'Steps'],
  ['change', 'A health change to note', 'health change'],
] as const;

/** The wording of the card Home builds itself, without a model, from today's facts. */
export function homeHealthSummary(facts: readonly HomeHealthFact[]) {
  let lead: (typeof leads)[number] | undefined;
  let body = '';
  for (const candidate of leads) {
    for (const fact of facts) {
      if (fact.modelOnly || fact.key.split('-')[0] !== candidate[0]) continue;
      // Say once how many meals the food figures rest on.
      const text = fact.key === 'protein' && lead?.[0] === 'calories'
        ? fact.text.replace(/, from [\d,]+ logged meals?\./u, '.') : fact.text;
      const next = body ? `${body} ${text}` : text;
      if (next.length > 400) continue;
      body = next;
      lead ??= candidate;
    }
  }
  return lead ? { headline: lead[1], body, highlights: [lead[2]] } : undefined;
}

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
  burn: z.object({ restingKcal: amount, activeKcal: amount, totalKcal: amount }).nullish().catch(null),
  steps: z.object({ count: z.number().finite().min(0).max(200_000), target: amount }).nullish().catch(null),
  sleep: z.object({ date: z.iso.date(), minutes: z.number().finite().min(1).max(1_440), targetMinutes: amount })
    .nullish().catch(null),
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
  const add = (key: string, source: HomeHealthFact['source'], needs: HomeHealthFact['source'][], covers: string[], text: string,
    modelOnly = false) => {
    if (hasCredentialMarker(text) || !proactiveEvidenceSourcesAllowed(settings, needs)) return;
    facts.push({ key, refId: `${homeHealthRefPrefix}${today}:${key}`, source, label: `today · ${key.replace('-', ' ')}`, text, covers,
      ...(modelOnly ? { modelOnly } : {}) });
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
  // Burned energy and steps climb all day, so they are floored: only a large step forward retires an item.
  const floor = (value: number | null | undefined, step: number) => Math.max(0, Math.floor((value ?? 0) / step) * step);
  const total = floor(data.burn?.totalKcal, 100);
  const active = floor(data.burn?.activeKcal, 100);
  const resting = floor(data.burn?.restingKcal, 100);
  if (total > 0) {
    add('burn', 'health', ['health'], [], `At least ${count(total)} calories burned so far today, workouts included.`);
  } else if (data.burn?.totalKcal == null && (active > 0 || resting > 0)) {
    // One part is unknown, so no total is named. Resting energy alone is not worth a line of its own.
    add('burn', 'health', ['health'], [], `At least ${[
      active > 0 ? `${count(active)} active calories` : '', resting > 0 ? `${count(resting)} resting calories` : '',
    ].filter(Boolean).join(' and ')} burned so far today; the total is not known.`, active === 0);
  }
  const steps = floor(data.steps?.count, 2_000);
  if (steps > 0) {
    const target = data.steps!.target;
    add('steps', 'health', ['health'], [],
      `At least ${count(steps)} steps so far today${target != null && target > 0 ? `, target ${count(target)}` : ''}.`,
      !(target != null && target > 0));
  }
  if (data.sleep && data.sleep.date === today) {
    const hours = (minutes: number) => `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    const target = Math.round(data.sleep.targetMinutes ?? 0);
    add('sleep', 'health', ['health'], [`sleep:${today}`],
      `Slept ${hours(Math.round(data.sleep.minutes))} last night${target > 0 ? `, target ${hours(target)}` : ''}.`);
  }
  if (data.workouts?.length) {
    const sessions = data.workouts.slice(0, 5).map(({ name, muscles, caloriesBurned }) => {
      const detail = [muscles?.join(', '),
        caloriesBurned != null && caloriesBurned > 0 ? `about ${count(nearest(caloriesBurned, 10))} active calories` : '']
        .filter(Boolean).join('; ');
      return detail ? `${name} (${detail})` : name;
    });
    const workoutCount = data.workouts.length;
    add('workouts', 'health', ['health'], [`training:workouts:${today}`],
      `${workoutCount} ${workoutCount === 1 ? 'workout' : 'workouts'} today: ${sessions.join('; ')}.`);
  }
  const seen = new Set<string>();
  for (const item of data.changes ?? []) {
    if (seen.has(item.key) || seen.size >= 3) continue;
    seen.add(item.key);
    add(`change-${item.key}`, item.source, [item.source], [], item.text);
  }
  return facts;
}
