/** What Dan is told from a finished food, workout or target read when the model wrote no answer. See `JarvisTool.readout`. */
import { listReadout, readoutText, spokenDay, type ReadoutLanguage } from '../../core/list-readout.js';
import type { JarvisTool } from '../../core/tool-registry.js';
import { appleName } from '../progress/model.js';

type Readout = NonNullable<JarvisTool['readout']>;
type Row = Record<string, unknown>;

const isRecord = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const number = (value: number, language: ReadoutLanguage, digits = 0) =>
  new Intl.NumberFormat(language === 'da' ? 'da-DK' : 'en-GB', { maximumFractionDigits: digits }).format(value);

const words = {
  en: { atLeast: 'at least', energy: 'energy unknown', protein: 'protein unknown', meal: 'meal', meals: 'meals', notSet: 'not set' },
  da: { atLeast: 'mindst', energy: 'energi ukendt', protein: 'protein ukendt', meal: 'måltid', meals: 'måltider', notSet: 'ikke sat' },
} as const;

/** A missing value is said as unknown and a partial day total as a lower bound, never as zero or as the whole total. */
function nutrients(row: Row, language: ReadoutLanguage): string[] {
  const partial = Array.isArray(row.partial_nutrients) ? row.partial_nutrients : [];
  const say = (field: 'energy_kcal' | 'protein_grams', unit: string, unknown: string) => {
    const value = row[field];
    if (!finite(value)) return unknown;
    if (partial.includes(field)) {
      const exact = new Intl.NumberFormat(language === 'da' ? 'da-DK' : 'en-GB', { maximumSignificantDigits: 17 }).format(value);
      return `${words[language].atLeast} ${exact} ${unit}`;
    }
    return `${number(value, language)} ${unit}`;
  };
  return [say('energy_kcal', 'kcal', words[language].energy), say('protein_grams', 'g protein', words[language].protein)];
}

const nutritionDays = listReadout({
  items: 'items',
  noun: { en: { one: 'day with logged meals', many: 'days with logged meals' }, da: { one: 'dag med registrerede måltider', many: 'dage med registrerede måltider' } },
  describe: (row, language) => [
    spokenDay(row.meal_date, language),
    finite(row.meal_count) ? `${row.meal_count} ${row.meal_count === 1 ? words[language].meal : words[language].meals}` : undefined,
    ...nutrients(row, language),
  ],
});

const meals = (dated: boolean) => listReadout({
  items: 'items',
  noun: { en: { one: 'logged meal', many: 'logged meals' }, da: { one: 'registreret måltid', many: 'registrerede måltider' } },
  describe: (row, language) => [row.meal_name, dated ? spokenDay(row.meal_date, language) : undefined, ...nutrients(row, language)],
});

const danishActivities = new Map([
  ['Traditional strength training', 'Traditionel styrketræning'], ['Functional strength training', 'Funktionel styrketræning'],
  ['Running', 'Løb'], ['Walking', 'Gang'], ['Cycling', 'Cykling'], ['Swimming', 'Svømning'], ['Hiking', 'Vandring'],
  ['Rowing', 'Roning'], ['Core training', 'Coretræning'], ['High intensity interval training', 'Intensiv intervaltræning'],
  ['Elliptical', 'Crosstrainer'], ['Workout', 'Træning'], ['Cross training', 'Krydstræning'], ['Stair climbing', 'Trappetræning'],
  ['Mixed cardio', 'Blandet konditionstræning'], ['Soccer', 'Fodbold'], ['Cooldown', 'Nedkøling'],
  ['Flexibility', 'Smidighedstræning'], ['Mind and body', 'Krop og sind'],
  // Yoga, Pilates, tennis, badminton and basketball have the same names in Danish.
]);
const activityName = (name: unknown, language: ReadoutLanguage) =>
  language === 'da' && typeof name === 'string' ? danishActivities.get(name) ?? name : name;

// Jarvis's own gym log is not in these rows, so the noun says where they come from.
const workouts = (dated: boolean) => listReadout({
  items: 'items',
  noun: { en: { one: 'Apple Health workout', many: 'Apple Health workouts' }, da: { one: 'træningspas fra Apple Health', many: 'træningspas fra Apple Health' } },
  describe: (row, language) => [
    // Rows carry a code such as `traditional_strength_training`; say the name the Health screen shows.
    activityName(appleName(row as Parameters<typeof appleName>[0]), language),
    dated ? spokenDay(row.workout_date, language) : undefined,
    finite(row.duration_seconds) ? `${number(row.duration_seconds / 60, language)} min` : undefined,
  ],
});

const isOneDay = (period: unknown) => isRecord(period) && period.startDate === period.endDate;

/** One day is said as that day's totals, not as a list of one day. */
function dayTotals(period: unknown, rows: readonly unknown[], language: ReadoutLanguage): string | undefined {
  const day = isRecord(period) ? spokenDay(period.startDate, language) : undefined;
  if (!day || rows.length > 1) return undefined;
  const da = language === 'da';
  const row = rows[0];
  if (row === undefined) return da ? `Jeg fandt ingen registrerede måltider ${day}.` : `I found no logged meals for ${day}.`;
  if (!isRecord(row) || !finite(row.meal_count)) return undefined;
  const said = [`${row.meal_count} ${row.meal_count === 1 ? words[language].meal : words[language].meals}`, ...nutrients(row, language)].join(', ');
  return da ? `Registreret ${day}: ${said}.` : `Logged for ${day}: ${said}.`;
}

/** The days the read covered, so an empty or short list is not heard as "ever". */
function periodLead(period: unknown, language: ReadoutLanguage): string | undefined {
  if (!isRecord(period)) return undefined;
  const from = spokenDay(period.startDate, language);
  const to = spokenDay(period.endDate, language);
  if (!from || !to) return undefined;
  if (isOneDay(period)) return `For ${from}:`;
  return language === 'da' ? `Fra ${from} til ${to}:` : `From ${from} to ${to}:`;
}

function withPeriod(list: Readout, result: Row, items: unknown, hasMore: boolean, language: ReadoutLanguage): string | undefined {
  const lead = periodLead(result.period, language);
  const told = list({ items, truncated: hasMore }, {}, language);
  return lead && told ? `${lead} ${told}` : undefined;
}

const mealRows = (rows: unknown) => Array.isArray(rows) ? rows.filter(row => !isRecord(row) || (row.deleted_at ?? null) === null) : rows;

function targetWords(language: ReadoutLanguage, lead: string, parts: readonly (readonly [unknown, (value: string) => string, string])[]) {
  const said = parts.map(([value, known, name]) => finite(value) ? known(number(value, language)) : `${name} ${words[language].notSet}`);
  return `${lead}: ${said.join(', ')}.`;
}

function trainingTargetsReadout(result: unknown, language: ReadoutLanguage): string | undefined {
  const targets = isRecord(result) && isRecord(result.targets) ? result.targets : undefined;
  if (!targets) return undefined;
  const da = language === 'da';
  return targetWords(language, da ? 'Dine træningsmål' : 'Your training targets', [
    [targets.gymSessionsPerWeek, v => da ? `${v} styrketræninger om ugen` : `${v} gym sessions a week`, da ? 'styrketræning' : 'gym sessions'],
    [targets.runSessionsPerWeek, v => da ? `${v} løbeture om ugen` : `${v} runs a week`, da ? 'løb' : 'runs'],
    [targets.dailySteps, v => da ? `${v} skridt om dagen` : `${v} steps a day`, da ? 'skridt' : 'steps'],
  ]);
}

/** One saved food looked up by its exact name or alias. A value not saved is said as unknown, and an estimate is marked. */
export const savedFoodReadout: Readout = (result, _input, language = 'en') => {
  if (!isRecord(result)) return undefined;
  const da = language === 'da';
  if (result.status === 'empty') return da ? 'Jeg fandt ingen gemt mad med det navn.' : 'I found no saved food by that name.';
  const row = result.status === 'available' && isRecord(result.record) ? result.record : undefined;
  const name = readoutText(row?.favorite_name ?? row?.plan_name ?? row?.meal_name);
  if (!row || !name) return undefined;
  const estimate = row.confidence === 'estimate' ? (da ? ' (estimat)' : ' (estimate)') : '';
  return `${da ? 'Gemt mad' : 'Saved food'} ${name}: ${nutrients(row, language).join(', ')}${estimate}.`;
};

export const nutritionTargetsReadout: Readout = (result, input, language = 'en') => {
  const targets = isRecord(result) && isRecord(result.targets) ? result.targets : undefined;
  if (!targets || !isRecord(input) || input.operation !== 'read') return undefined;
  const da = language === 'da';
  return targetWords(language, da ? 'Dine ernæringsmål' : 'Your nutrition targets', [
    [targets.restingKcal, v => `${da ? 'hvileforbrænding' : 'resting burn'} ${v} kcal`, da ? 'hvileforbrænding' : 'resting burn'],
    [targets.deficitKcal, v => `${da ? 'dagligt underskud' : 'daily deficit'} ${v} kcal`, da ? 'dagligt underskud' : 'daily deficit'],
    [targets.proteinGrams, v => `protein ${v} g`, 'protein'],
  ]);
};

/** `health_query` sources that hold Dan's food and training. A later page is not the whole list, so it gives nothing. */
export const healthQueryReadout: Readout = (result, input, language = 'en') => {
  if (!isRecord(result) || !Array.isArray(result.items) || (isRecord(input) && input.cursor !== undefined)) return undefined;
  const hasMore = isRecord(result.coverage) && result.coverage.hasMore === true;
  const dated = !isOneDay(result.period);
  switch (result.source) {
    case 'daily.nutrition.days': return dated || hasMore
      ? withPeriod(nutritionDays, result, result.items, hasMore, language)
      : dayTotals(result.period, result.items, language);
    case 'daily.nutrition.meals': return withPeriod(meals(dated), result, mealRows(result.items), hasMore, language);
    case 'daily.health.workouts': return withPeriod(workouts(dated), result, result.items, hasMore, language);
    case 'daily.health.training-targets': return trainingTargetsReadout(result.items[0], language);
    default: return undefined;
  }
};

export const nutritionHistoryReadout: Readout = (result, input, language = 'en') => {
  if (!isRecord(result) || !isRecord(input) || input.operation !== 'get_nutrition_history' || input.continuation !== undefined) return undefined;
  const { period, requestedPeriod, coverage } = result;
  const morePages = result.hasMore === true;
  const told = withPeriod(meals(!isOneDay(period)), result, mealRows(result.meals), morePages, language);
  if (!told) return undefined;
  // A page can end inside a window, and a complete window need not cover the requested dates.
  const narrower = isRecord(period) && isRecord(requestedPeriod) &&
    (period.startDate !== requestedPeriod.startDate || period.endDate !== requestedPeriod.endDate);
  if (!narrower && (morePages || !isRecord(coverage) || coverage.hasMore !== true)) return told;
  return language === 'da' ? `${told} Jeg har ikke undersøgt resten af den ønskede periode.`
    : `${told} I haven't checked the rest of the requested period.`;
};

const sessions = listReadout({
  items: 'items',
  noun: { en: { one: 'training session', many: 'training sessions' }, da: { one: 'træningspas', many: 'træningspas' } },
  describe: (session, language) => [
    // A matched session can carry Dan's own title, even when it happens to be an English activity name.
    session.source === 'apple_health' || session.generatedActivityName === true ? activityName(session.name, language) : session.name,
    spokenDay(session.date, language),
    finite(session.durationMinutes) ? `${number(session.durationMinutes, language)} min` : undefined,
  ],
});

/** Only this week's sessions: the summary holds much more, so this is told as part of the answer. */
export const healthSummaryReadout: Readout = (result, input, language = 'en') => {
  if (!isRecord(result) || !isRecord(input) || input.operation !== 'get_health_summary' || !isRecord(result.thisWeek)) return undefined;
  const { startDate, sessions: items } = result.thisWeek;
  const from = spokenDay(startDate, language);
  const told = Array.isArray(items) ? sessions({ items }, {}, language) : undefined;
  if (!from || !told) return undefined;
  const { gymSessions, runs } = result.thisWeek;
  const counts = !finite(gymSessions) || !finite(runs) ? '' : language === 'da'
    ? ` Til ugemålene tæller ${gymSessions} styrketræningspas og ${runs} ${runs === 1 ? 'løbetur' : 'løbeture'}.`
    : ` Towards your weekly goals: ${gymSessions} gym ${gymSessions === 1 ? 'session' : 'sessions'} and ${runs} ${runs === 1 ? 'run' : 'runs'}.`;
  return `${language === 'da' ? `Denne uge, fra ${from} til i dag:` : `This week, from ${from} to today:`} ${told}${counts}`;
};
