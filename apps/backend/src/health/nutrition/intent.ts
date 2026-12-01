import { dayKey, localDateTimeInstant, localTimeLabel, shiftDate } from '../../proactive/time.js';
import { ToolRefusal } from '../../core/tool-registry.js';
import { normalizeSearchText, resolveNutrients, text, writeDefinition, type FoodDefinition, type Nutrients } from './model.js';

const command = /^(?:(?:I(?:['’]d like| want) (?:you )?to|please go ahead and|jeg vil gerne)\s+)?(?:(?:can|could|would)\s+you\s+|kan\s+du\s+)?(?:(?:please|venligst)\s+)?(?:logge|log|record|track|save|add|registrere|registrer|registr\u00e9r|gem|tilf\u00f8j)\s+(.+?)[.!?]?\s*$/iu;
const uncertain = /\b(?:approx(?:imate(?:ly)?)?|about|roughly|estimate[ds]?|maybe|guess|omkring|cirka)\b/iu;
export function describesEstimate(food: string): boolean { return uncertain.test(food); }
const conditional = /\b(?:if|unless|hvis)\b|\b(?:never|don['’]t|do not|aldrig|ikke)\s+(?:log|save|record|track|add|gem|registrer)|\b(?:log|gem|registrer)\s+ikke\b/iu;
const calendarDay = /\b(day before yesterday|day after tomorrow|i forgårs|i overmorgen|overmorgen|yesterday|today|tomorrow|i går|i dag|i morgen|igår|imorgen|\d{4}-\d{2}-\d{2})\b/iu;
const clockTime = /\b(?:at|kl\.?)\s+([01]?\d|2[0-3])(?:[:.]([0-5]\d))?(?:\s*([ap])\.?m\.?)?(?=\s|$|[,.!?;])/iu;

const relativeDays: Readonly<Record<string, number>> = {
  'day before yesterday': -2, 'i forgårs': -2,
  yesterday: -1, 'i går': -1, igår: -1,
  today: 0, 'i dag': 0,
  tomorrow: 1, 'i morgen': 1, imorgen: 1,
  'day after tomorrow': 2, 'i overmorgen': 2, overmorgen: 2,
};

/** Interpret relative dates against the owner's Copenhagen day, even when confirmation arrives after midnight. */
export function mealOccurrence(message: string, at: Date, mealDate?: string, occurredAt?: string, previousOccurrence?: string): string {
  const submittedDay = dayKey(at);
  const dates = Array.from(message.matchAll(new RegExp(calendarDay, 'giu')));
  const word = dates.length === 1 ? dates[0]![0].toLowerCase() : undefined;
  const offset = word ? relativeDays[word] : undefined;
  const literalDay = offset === undefined ? word : shiftDate(submittedDay, offset);
  const clocks = Array.from(message.matchAll(new RegExp(clockTime, 'giu')));
  const clock = clocks[0];
  const hour = Number(clock?.[1]);
  const meridiem = clock?.[3]?.toLowerCase();
  if (meridiem && (hour < 1 || hour > 12)) throw new ToolRefusal('Use a valid local meal time.');
  const localHour = meridiem ? hour % 12 + (meridiem === 'p' ? 12 : 0) : hour;
  const literalTime = clock ? String(localHour).padStart(2, '0') + ':' + (clock[2] ?? '00') : undefined;
  // In a direct command a trailing day and clock qualify the log. Elsewhere they may describe another event.
  const timingStart = Math.min(dates[0]?.index ?? message.length, clock?.index ?? message.length);
  const suffix = message.slice(timingStart).replace(calendarDay, '').replace(clockTime, '');
  const target = timingStart < message.length && dates.length <= 1 && clocks.length <= 1 && /^[\s,.!?]*$/u.test(suffix)
    ? explicitFoodCommand(message) : undefined;
  const directTiming = target && !/\b(?:I|we|you|jeg|vi|du|som|which|when|then|instead)\b/iu.test(target)
    && !/[;\r\n]/u.test(message);
  const ownerDay = directTiming ? literalDay : undefined;
  const ownerTime = directTiming ? literalTime : undefined;
  const previous = previousOccurrence ? new Date(previousOccurrence) : undefined;
  if (occurredAt) {
    const instant = new Date(occurredAt);
    const suppliedDay = dayKey(instant);
    if (!ownerDay && mealDate && mealDate !== suppliedDay) throw new ToolRefusal('Use a mealDate and occurredAt that identify the same Copenhagen day.');
    const suppliedTime = localTimeLabel(instant);
    if ((ownerDay && ownerDay !== suppliedDay) || (ownerTime && ownerTime !== suppliedTime)) {
      return localDateTimeInstant(ownerDay ?? suppliedDay, ownerTime ?? suppliedTime).toISOString();
    }
    return instant.toISOString();
  }
  const day = ownerDay ?? mealDate ?? literalDay ?? (previous ? dayKey(previous) : submittedDay);
  if (!literalTime && day === dayKey(previous ?? at)) return (previous ?? at).toISOString();
  const time = literalTime ?? (previous ? localTimeLabel(previous) : day === submittedDay ? localTimeLabel(at) : '12:00');
  return localDateTimeInstant(day, time).toISOString();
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

export function explicitFoodCommand(message: string): string | undefined {
  text(message, 20_000);
  const normalized = message.replace(calendarDay, '').replace(clockTime, '').trim().replace(/[\r\n;]+/gu, ', ').replace(/^(?:(?:hey|hej)\s+)?jarvis[,:\s]+/iu, '').replace(/\s+(?:for|on|til|den)\s*([.!?]?)$/iu, '$1').replace(/\s+/gu, ' ').trim();
  // Multiple clauses, conditions and negation need the meaning of the whole owner turn.
  if (/[.!?]\s+/u.test(normalized) || conditional.test(message) || /\b(?:but|except|however|instead|men|undtagen)\b/iu.test(normalized)) return undefined;
  return command.exec(normalized)?.[1]?.trim();
}

function requestedFood(message: string): string {
  const food = explicitFoodCommand(message);
  if (!food) throw new ToolRefusal('Use health_food for a direct food log or health_food_review for a portion estimate.');
  return food;
}

export function optionalIntent<T>(parse: (text: string) => T, text: string): T | null {
  try { return parse(text); }
  catch (error) { if (error instanceof ToolRefusal) return null; throw error; }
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
