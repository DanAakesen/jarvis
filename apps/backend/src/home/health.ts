import { z } from 'zod';
import { hasCredentialMarker } from '../core/memory-policy.js';
import { findingAllowed, proactiveEvidenceSourcesAllowed } from '../proactive/policy.js';
import { localTimeLabel } from '../proactive/time.js';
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
  burn?: (BurnedKcal & { asOf?: string | null }) | null;
  steps?: { count: number; target?: number | null } | null;
  /** The last night, dated by the Europe/Copenhagen day it ended. The target is only ever the one Dan set. */
  sleep?: { date: string; minutes: number; targetMinutes?: number | null } | null;
  workouts?: readonly { name: string; muscles?: readonly string[]; caloriesBurned?: number | null }[] | null;
  /**
   * Changes the Health service judged meaningful, each one short sentence with a stable key. Empty when the weekly
   * comparison found none; null when it was not read or could not be.
   */
  changes?: readonly { key: string; source: 'health' | 'nutrition'; text: string }[] | null;
  /**
   * What each goal-dependent figure the data can support rests on apart from its goal, whether or not the goal could be
   * read. A part missing here has no figure either way.
   */
  cores?: Partial<Record<HomeHealthComponent, string>> | null;
  /** Figures whose goal could not be read while their data could still support them; they are not known to be gone. */
  unavailable?: readonly HomeHealthComponent[] | null;
};

type BurnedKcal = { restingKcal: number | null; activeKcal: number | null; totalKcal: number | null };

export type HomeHealthFact = {
  key: string;
  refId: string;
  source: 'health' | 'nutrition';
  label: string;
  text: string;
  /** What has to differ before a stored item about this figure is retired. Coarser than the exact `text`. */
  material: string;
  /** Identities of source refs that report exactly the same thing for the same day. */
  covers: readonly string[];
};

export const homeHealthRefPrefix = 'home-health:';

// The weekly protein comparison rests on logged meals; every other one on Apple Health.
const changeSource = (key: string) => key === 'protein' ? 'nutrition' : 'health';

// The parts a Health read settles one by one, and the sources each rests on.
const componentSources = {
  calories: ['nutrition', 'health'], protein: ['nutrition'], burn: ['health'], steps: ['health'], sleep: ['health'],
  workouts: ['health'], 'week:health': ['health'], 'week:nutrition': ['nutrition'],
} as const;
export type HomeHealthComponent = keyof typeof componentSources;
export const homeHealthComponents = Object.keys(componentSources) as HomeHealthComponent[];

export const homeHealthComponent = (refId: string) => {
  const key = refId.slice(refId.lastIndexOf(':') + 1);
  return (key.startsWith('change-') ? `week:${changeSource(key.slice(7))}` : key) as HomeHealthComponent;
};

/** Whether the settings let a part of a Health answer be used, so it may be kept or remembered. */
export const homeHealthPermitted = (settings: ProactiveSettings, component: HomeHealthComponent) =>
  settings.suggestionScope !== 'work' && findingAllowed(settings, 'status', 'personal', []) &&
  proactiveEvidenceSourcesAllowed(settings, componentSources[component] ?? ['health', 'nutrition']);

/** The part of the Health service's `HealthProgress` day read that Home uses. */
export type HomeHealthProgress = {
  today: string;
  days: readonly { date: string; mealsLogged: number; steps: number | null; sleepHours: number | null }[];
  todayBudget: {
    kcal: { remainingKcal: number | null; reasons?: readonly string[]; activeKcal?: number | null; eatenKcal?: number | null };
    protein: {
      state: string; remainingGrams: number | null; reasons?: readonly string[];
      eatenKnownGrams?: number | null; unknownProteinMeals?: number;
    };
  };
  todayBurn: BurnedKcal & { restingAsOf: string | null; activeAsOf: string | null };
  targets: { steps: number | null; sleepHours: number | null };
  training: { current: { sessions: readonly {
    date: string; name: string; muscleGroups: readonly string[]; activeKcal: number | null;
  }[] } };
};

export function homeHealthFromProgress(
  { today, days, todayBudget, todayBurn, targets, training }: HomeHealthProgress,
): HomeHealth {
  const day = days.find(item => item.date === today);
  // A burned figure is only as current as its oldest known part.
  const readings = [
    todayBurn.restingKcal === null ? null : todayBurn.restingAsOf,
    todayBurn.activeKcal === null ? null : todayBurn.activeAsOf,
  ].flatMap(at => at ? [Date.parse(at)] : []).filter(Number.isFinite);
  return {
    date: today,
    mealsLogged: day?.mealsLogged ?? null,
    caloriesLeft: todayBudget.kcal.remainingKcal,
    proteinLeftGrams: todayBudget.protein.remainingGrams,
    proteinPartial: todayBudget.protein.state === 'partial',
    burn: {
      restingKcal: todayBurn.restingKcal, activeKcal: todayBurn.activeKcal, totalKcal: todayBurn.totalKcal,
      asOf: readings.length ? new Date(Math.min(...readings)).toISOString() : null,
    },
    steps: day?.steps != null ? { count: day.steps, target: targets.steps } : null,
    sleep: day?.sleepHours ? {
      date: today, minutes: day.sleepHours * 60,
      targetMinutes: targets.sleepHours === null ? null : targets.sleepHours * 60,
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
    .map(({ key, text }) => ({ key: key.toLowerCase(), source: changeSource(key), text }));
}

export type HomeHealthReader = {
  read(query: { period: 'day' }, signal: AbortSignal,
    onUnavailableGoal?: (unavailable: { readonly goal: 'nutrition' | 'training' | 'sleep' }) => void): Promise<HomeHealthProgress>;
  weeklyAssessment(signal: AbortSignal): Promise<HomeHealthWeek>;
};

const nearest = (value: number, step: number) => Math.round(value / step) * step + 0;
const floor = (value: number, step: number) => Math.floor(value / step) * step;
const whole = (value: number | null | undefined) => Math.max(0, Math.round(value ?? 0));
// Steps are worth a line from here.
const stepsShownFrom = 2_000;

// What each goal-dependent figure rests on apart from its goal, only where the data would give a figure with its goal set.
function homeHealthCores({ todayBudget: { kcal, protein } }: HomeHealthProgress, figures: HomeHealth) {
  const meals = figures.mealsLogged ?? 0;
  const onlyGoals = (reasons: readonly string[] = [], goals: readonly string[]) => reasons.every(r => goals.includes(r));
  const steps = whole(figures.steps?.count);
  return {
    ...(meals > 0 && onlyGoals(kcal.reasons, ['resting_target_not_set', 'deficit_target_not_set'])
      ? { calories: `${meals}|${nearest((kcal.activeKcal ?? 0) - (kcal.eatenKcal ?? 0), 50)}` } : {}),
    ...(meals > 0 && onlyGoals(protein.reasons, ['protein_target_not_set'])
      ? { protein: `${meals}|${nearest(protein.eatenKnownGrams ?? 0, 5)}|${(protein.unknownProteinMeals ?? 0) > 0}` } : {}),
    ...(steps >= stepsShownFrom ? { steps: String(floor(steps, stepsShownFrom)) } : {}),
    ...(figures.sleep ? { sleep: String(Math.round(figures.sleep.minutes)) } : {}),
  } satisfies HomeHealth['cores'];
}

/**
 * Home's health port over the Health service. Today's figures do not wait for, or fail with, the weekly read, which only
 * runs when a weekly change is needed.
 */
export function homeHealthSource(reader: HomeHealthReader) {
  return async (signal: AbortSignal, needs?: { readonly changes: boolean }): Promise<HomeHealth> => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    const late = new Promise<null>(resolve => bounded.addEventListener('abort', () => resolve(null), { once: true }));
    const failed: ('nutrition' | 'training' | 'sleep')[] = [];
    const [day, week] = await Promise.all([
      reader.read({ period: 'day' }, signal, ({ goal }) => failed.push(goal)),
      needs?.changes === false ? null : Promise.race([reader.weeklyAssessment(bounded), late]).catch(() => null),
    ]);
    const figures = homeHealthFromProgress(day);
    const cores: NonNullable<HomeHealth['cores']> = homeHealthCores(day, figures);
    const goalParts = { nutrition: ['calories', 'protein'], training: ['steps'], sleep: ['sleep'] } as const;
    const unavailable = failed.flatMap(goal => goalParts[goal]).filter(part => cores[part] !== undefined);
    return {
      ...figures, changes: week ? changesFromWeek(week) : null, ...(Object.keys(cores).length ? { cores } : {}),
      ...(unavailable.length ? { unavailable } : {}),
    };
  };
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
  burn: z.object({
    restingKcal: amount, activeKcal: amount, totalKcal: amount,
    asOf: z.iso.datetime({ offset: true }).nullish().catch(null),
  }).nullish().catch(null),
  steps: z.object({ count: z.number().finite().min(0).max(200_000), target: amount }).nullish().catch(null),
  sleep: z.object({ date: z.iso.date(), minutes: z.number().finite().min(1).max(1_440), targetMinutes: amount })
    .nullish().catch(null),
  workouts: z.array(workout).max(12).nullish().catch(null),
  changes: z.array(change).max(12).nullish().catch(null),
});

// Display is exact. Only the `material` of a figure is rounded, so a slow drift does not retire the item about it.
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
    material = text) => {
    if (hasCredentialMarker(text) || !proactiveEvidenceSourcesAllowed(settings, needs)) return;
    facts.push({ key, refId: `${homeHealthRefPrefix}${today}:${key}`, source, label: `today · ${key.replace('-', ' ')}`, text,
      material, covers });
  };
  const meals = data.mealsLogged ?? 0;
  const logged = `${count(meals)} logged ${meals === 1 ? 'meal' : 'meals'}`;
  const mealRefs = ['nutrition:today', `nutrition:day:${today}`];
  if (meals > 0 && data.caloriesLeft != null) {
    const left = Math.round(data.caloriesLeft);
    add('calories', 'nutrition', ['nutrition', 'health'], mealRefs, left > 0
      ? `${count(left)} calories left today after the planned deficit, from ${logged}.`
      : left < 0 ? `${count(-left)} calories over today's budget after the planned deficit, from ${logged}.`
        : `Today's calorie budget after the planned deficit is used up, from ${logged}.`,
    `${nearest(data.caloriesLeft, 50)}|${meals}`);
  }
  if (meals > 0 && data.proteinLeftGrams != null) {
    const left = count(Math.max(1, Math.round(data.proteinLeftGrams)));
    add('protein', 'nutrition', ['nutrition'], mealRefs, data.proteinLeftGrams <= 0 ? 'Protein target reached today.'
      : data.proteinPartial ? `At most ${left} g protein still missing today; some logged meals have no protein value.`
        : `${left} g protein still missing today, from ${logged}.`,
    data.proteinLeftGrams <= 0 ? 'reached' : `${nearest(data.proteinLeftGrams, 5)}|${meals}|${data.proteinPartial === true}`);
  }
  // Burned energy and steps climb all day, so their material is floored: only a large step forward retires an item.
  const total = whole(data.burn?.totalKcal);
  const active = whole(data.burn?.activeKcal);
  const resting = whole(data.burn?.restingKcal);
  const asOf = data.burn?.asOf ? ` (as of ${localTimeLabel(new Date(data.burn.asOf))})` : '';
  if (total > 0) {
    add('burn', 'health', ['health'], [], `${count(total)} calories burned so far today${asOf}, workouts included.`,
      String(floor(total, 100)));
  } else if (data.burn?.totalKcal == null && (active > 0 || resting > 0)) {
    // One part is unknown, so no total is named.
    add('burn', 'health', ['health'], [], `${[
      active > 0 ? `${count(active)} active calories` : '', resting > 0 ? `${count(resting)} resting calories` : '',
    ].filter(Boolean).join(' and ')} burned so far today${asOf}; the total is not known.`,
    `${floor(active, 100)}|${floor(resting, 100)}`);
  }
  const steps = whole(data.steps?.count);
  if (steps >= stepsShownFrom) {
    const target = data.steps!.target;
    add('steps', 'health', ['health'], [],
      `${count(steps)} steps recorded so far today${target != null && target > 0 ? `, target ${count(target)}` : ''}.`,
      `${floor(steps, stepsShownFrom)}|${target}`);
  }
  if (data.sleep && data.sleep.date === today) {
    const hours = (minutes: number) => `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    const target = Math.round(data.sleep.targetMinutes ?? 0);
    add('sleep', 'health', ['health'], [`sleep:${today}`],
      `Slept ${hours(Math.round(data.sleep.minutes))} last night${target > 0 ? `, target ${hours(target)}` : ''}.`);
  }
  if (data.workouts?.length) {
    const workoutCount = data.workouts.length;
    const sessions = (kcal: (value: number) => number) => {
      const list = data.workouts!.slice(0, 5).map(({ name, muscles, caloriesBurned }) => {
        const detail = [muscles?.join(', '),
          caloriesBurned != null && caloriesBurned > 0 ? `${count(kcal(caloriesBurned))} active calories` : '']
          .filter(Boolean).join('; ');
        return detail ? `${name} (${detail})` : name;
      });
      return `${workoutCount} ${workoutCount === 1 ? 'workout' : 'workouts'} today: ${list.join('; ')}.`;
    };
    add('workouts', 'health', ['health'], [`training:workouts:${today}`], sessions(Math.round),
      sessions(value => nearest(value, 10)));
  }
  const seen = new Set<string>();
  for (const item of data.changes ?? []) {
    if (seen.has(item.key) || seen.size >= 3) continue;
    seen.add(item.key);
    add(`change-${item.key}`, item.source, [item.source], [], item.text);
  }
  return facts;
}
