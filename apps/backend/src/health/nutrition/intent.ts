import { dayKey, localDateTimeInstant, shiftDate } from '../../proactive/time.js';
import { ToolRefusal } from '../../core/tool-registry.js';
import { normalizeSearchText, resolveNutrients, text, writeDefinition, type FoodDefinition, type Nutrients } from './model.js';

const command = /^(?:(?:I(?:['’]d like| want) (?:you )?to|please go ahead and|jeg vil gerne)\s+)?(?:(?:can|could|would)\s+you\s+|kan\s+du\s+)?(?:(?:please|venligst)\s+)?(?:logge|log|record|track|save|add|registrere|registrer|registr\u00e9r|gem|tilf\u00f8j)\s+(.+?)[.!?]?\s*$/iu;
const uncertain = /\b(?:approx(?:imate(?:ly)?)?|about|roughly|estimate[ds]?|maybe|guess|omkring|cirka)\b/iu;
export function describesEstimate(food: string): boolean { return uncertain.test(food); }
const conditional = /\b(?:if|unless|hvis)\b|\b(?:never|don['’]t|do not|aldrig|ikke)\s+(?:log|save|record|track|add|gem|registrer)|\b(?:log|gem|registrer)\s+ikke\b/iu;
const calendarDay = /\b(day before yesterday|day after tomorrow|i forgårs|i overmorgen|overmorgen|yesterday|today|tomorrow|i går|i dag|i morgen|igår|imorgen|\d{4}-\d{2}-\d{2})\b/iu;
const clockTime = /\b(?:at|kl\.?)\s+([01]?\d|2[0-3])[:.]([0-5]\d)\b/iu;

const relativeDays: Readonly<Record<string, number>> = {
  'day before yesterday': -2, 'i forgårs': -2,
  yesterday: -1, 'i går': -1, igår: -1,
  today: 0, 'i dag': 0,
  tomorrow: 1, 'i morgen': 1, imorgen: 1,
  'day after tomorrow': 2, 'i overmorgen': 2, overmorgen: 2,
};

/** Interpret relative dates against the owner's Copenhagen day, even when confirmation arrives after midnight. */
export function mealOccurrence(message: string, at: Date, mealDate?: string, occurredAt?: string): string {
  const localDay = dayKey(at);
  const dates = Array.from(message.matchAll(new RegExp(calendarDay, 'giu')), match => match[0].toLowerCase());
  const word = dates.at(-1);
  const offset = word ? relativeDays[word] : undefined;
  const parsedDay = offset === undefined ? word : shiftDate(localDay, offset);
  // When several dates are mentioned, the tool can identify which one refers to the meal.
  const day = dates.length === 1 ? parsedDay : mealDate ?? parsedDay;
  const time = clockTime.exec(message);
  if (time) return localDateTimeInstant(day ?? localDay, time[1]!.padStart(2, '0') + ':' + time[2]).toISOString();
  if (occurredAt && (!day || dayKey(new Date(occurredAt)) === day)) return occurredAt;
  if (!day || day === localDay) return at.toISOString();
  return localDateTimeInstant(day, '12:00').toISOString();
}

const quantity = '(\\d{1,5}(?:\\.\\d{1,2})?)';
const macroNames: Readonly<Record<string, Exclude<keyof Nutrients, 'energyKcal'>>> = {
  protein: 'proteinGrams', carbs: 'carbohydratesGrams', carbohydrates: 'carbohydratesGrams',
  kulhydrat: 'carbohydratesGrams', kulhydrater: 'carbohydratesGrams', fat: 'fatGrams', fedt: 'fatGrams',
  fiber: 'fiberGrams', fibre: 'fiberGrams', kostfibre: 'fiberGrams',
};
const macroPattern = Object.keys(macroNames).join('|');
const namedMacro = new RegExp(`^(${macroPattern})\\s*:?\\s*${quantity}\\s*(?:g|grams?)$`, 'iu');
const measuredMacro = new RegExp(`^${quantity}\\s*(?:g|grams?)\\s+(?:of\\s+)?(${macroPattern})$`, 'iu');

export function requestedFood(message: string): string {
  text(message, 20_000);
  const normalized = message.replace(calendarDay, '').replace(clockTime, '').trim().replace(/[\r\n;]+/gu, ', ').replace(/^(?:(?:hey|hej)\s+)?jarvis[,:\s]+/iu, '').replace(/\s+(?:for|on|til|den)\s*([.!?]?)$/iu, '$1').replace(/\s+/gu, ' ').trim();
  // A request may follow the food description, e.g. “This was lunch. Please log it.”
  const clauses = normalized.split(/[.!?]\\s+/u);
  const food = clauses.map(clause => command.exec(clause)?.[1]?.trim()).find(Boolean);
  if (!food || conditional.test(message.replace(/\b(?:if you can|if possible|hvis du kan)\b/giu, ''))) {
    throw new ToolRefusal('Use health_food when Dan asks to log food. For a described meal with uncertain amounts use health_food_review to propose an estimate.');
  }
  return food;
}

export function favoriteIntent(message: string): string {
  const food = requestedFood(message);
  const withoutPossessive = food.replace(/^(?:my|the|min|mit)\s+/iu, '');
  const name = withoutPossessive.replace(/^(?:(?:saved\s+)?(?:favourite|favorite)|favorit)\s+/iu, '');
  if (!name || name.length > 256) throw new ToolRefusal('Use a label or estimated meal for this description.');
  normalizeSearchText(name);
  return name;
}

/** Values come from the human message, never the tool's proposed nutrients. */
export function exactLabelIntent(message: string): FoodDefinition {
  const food = requestedFood(message).replace(/(\d),(?=\d)/gu, '$1.');
  if (describesEstimate(food)) {
    throw new ToolRefusal('This message has a word such as about, roughly or estimate, so it is not an exact label and no intake was logged. health_food logs exact label values only; propose uncertain amounts with health_food_review.');
  }
  const match = new RegExp('^("[^"]+"|[\\p{L}\\p{N}][\\p{L}\\p{N}\\s’\\x27_-]*?)(?:\\s*[:,]\\s*|\\s+)' + quantity + '\\s*(?:kcal|calories|kalorier)(.*)$', 'iu').exec(food);
  if (!match) throw new ToolRefusal('Use a clear product label from the attachment or propose the meal with health_food_review when quantities are uncertain.');
  const exact: Partial<Nutrients> = { energyKcal: Number(match[2]) };
  const rest = match[3]!.trim();
  if (rest && !rest.startsWith(',')) throw new ToolRefusal('All label quantities must be explicit named values. No intake was logged.');
  const fields = rest ? rest.slice(1).split(',').map(field => field.trim()) : [];
  if (fields.length > 4) throw new ToolRefusal('The label has too many nutrient fields. No intake was logged.');
  for (const field of fields) {
    const named = namedMacro.exec(field);
    const measured = named ? null : measuredMacro.exec(field);
    const key = macroNames[(named?.[1] ?? measured?.[2] ?? '').toLowerCase()];
    const value = named?.[2] ?? measured?.[1];
    if (!key || value === undefined || Object.hasOwn(exact, key)) throw new ToolRefusal('Every label nutrient must be a unique explicit gram quantity. No intake was logged.');
    exact[key] = Number(value);
  }
  const resolved = resolveNutrients(exact, null);
  const result: FoodDefinition = {
    mealName: match[1]!.replace(/^"|"$/gu, ''), mealType: null, components: [], ...resolved.values,
    confidence: resolved.confidence, provenance: resolved.provenance,
  };
  writeDefinition(result);
  return result;
}
