import { describesEstimate } from '../nutrition/intent.js';
import type { NutritionLabelPhotoFacts, PhotoLabelColumn } from '../nutrition/photo-label.js';

export interface LabelNutrients {
  readonly energyKcal: number;
  readonly proteinGrams?: number | null | undefined;
  readonly carbohydratesGrams?: number | null | undefined;
  readonly fatGrams?: number | null | undefined;
  readonly fiberGrams?: number | null | undefined;
}

export type MassVolumeUnit = 'g' | 'kg' | 'ml' | 'cl' | 'dl' | 'l';

export interface LabelBasis {
  readonly kind: 'total' | 'per_100g' | 'per_100ml' | 'per_amount' | 'per_serving';
  readonly basisQuantity?: number | undefined;
  readonly basisUnit?: MassVolumeUnit | undefined;
  readonly energy: number;
  readonly energyUnit: 'kcal' | 'kj';
  readonly proteinGrams?: number | null | undefined;
  readonly carbohydratesGrams?: number | null | undefined;
  readonly fatGrams?: number | null | undefined;
  readonly fiberGrams?: number | null | undefined;
  readonly consumedQuantity?: number | undefined;
  readonly consumedUnit?: MassVolumeUnit | 'serving' | undefined;
  readonly itemCount?: number | undefined;
}

export const energyTextPattern = /\d\s*(?:kcal|calories?|cal|kalorier?|kj|kilojoules?)\b/iu;

const kjPerKcal = 4.184;
const num = '(?<![\\d.,-])(\\d+(?:[.,]\\d+)*)(?![\\d.,])';
const massVolUnitSource = 'g|grams?|gram|kg|kilograms?|ml|milliliters?|millilitres?|cl|dl|l|liters?|litres?';
const perItemSuffixSource = '(?:each|hver|a\\s+piece|apiece|stk\\.?|stykket)';

const macroKeywords = {
  proteinGrams: 'protein',
  carbohydratesGrams: 'carbs|carbohydrates|kulhydrat|kulhydrater',
  fatGrams: 'fat|fedt',
  fiberGrams: 'fiber|fibre|kostfibre',
} as const;
type MacroField = keyof typeof macroKeywords;

const allMacroNames = [
  ...Object.values(macroKeywords),
  'sugars?', 'sukker', 'salt', 'sodium', 'natrium',
  'saturated(?:\\s+fat)?', 'mætte(?:t|de)(?:\\s+fedtsyrer)?',
].join('|');

const energyUnitSource = 'kcal|calories?|cal|kalorier?|kj|kilojoules?';
const massVolRatePattern = new RegExp(
  `(?:(?:\\b(?:per|pr\\.?)\\s+|\\/\\s*)${num}\\s*(${massVolUnitSource})(?=$|[^\\p{L}])|${num}\\s*(${massVolUnitSource})\\s*(?:(?:is|er|has|har|contains|indeholder)\\s+|[:=]\\s*)(?=\\d+(?:[.,]\\d+)*\\s*(?:${energyUnitSource})\\b))`,
  'giu',
);
const perServingRatePattern = new RegExp(
  `(?:(?:\\b(?:per|pr\\.?)\\s+|\\/\\s*)(?!\\d)[\\p{L}]+|\\b(?:a\\s+piece|apiece|each|hver|stk\\.?|stykket)\\b)`,
  'giu',
);
const perItemMassVolPattern = new RegExp(
  `${num}\\s*(${massVolUnitSource})\\s+${perItemSuffixSource}(?=$|[^\\p{L}])`,
  'giu',
);
const multipliedMassVolPattern = new RegExp(
  `(?<![\\d.,-])(\\d+(?:[.,]\\d+)*)\\s*[x×]\\s*${num}\\s*(${massVolUnitSource})(?=$|[^\\p{L}])`,
  'giu',
);

const cardinalWords: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  tre: 3, fire: 4, fem: 5, seks: 6, syv: 7, otte: 8, ni: 9, ti: 10, elleve: 11, tolv: 12,
};

const englishToFollowers = new Set([
  'my', 'the', 'a', 'an', 'this', 'that', 'it', 'me', 'our', 'your',
  'log', 'add', 'save', 'put', 'record', 'track', 'eat', 'drink', 'have', 'be', 'get', 'do', 'make', 'keep',
  'diary', 'journal', 'today', 'yesterday', 'tomorrow', 'breakfast', 'lunch', 'dinner', 'snack', 'snacks',
  'health', 'nutrition', 'intake', 'history', 'food', 'meal',
]);
const englishToPreceders = new Set([
  'want', 'wants', 'wanted', 'need', 'needs', 'like', 'going', 'about', 'try', 'trying',
  'remember', 'forget', 'forgot', 'used', 'have', 'has', 'had', 'up', 'close', 'next',
]);

const genericProductWords = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'these', 'those', 'some', 'one', 'two',
  'bottle', 'pack', 'package', 'tub', 'cup', 'can', 'box', 'bag', 'product', 'label', 'food', 'meal', 'drink',
  'den', 'det', 'med', 'fra', 'til', 'flaske', 'pakke', 'bæger', 'dåse', 'pose', 'produkt', 'mad', 'drik',
]);

type ColumnKey =
  | { readonly kind: 'mass_vol'; readonly dimension: 'g' | 'ml'; readonly amount: number }
  | { readonly kind: 'serving' };

export function parseLocaleNumber(raw: string, allowThousands: boolean): number | null {
  if (!/^\d+(?:[.,]\d+)*$/u.test(raw)) return null;
  const commas = (raw.match(/,/gu) ?? []).length;
  const dots = (raw.match(/\./gu) ?? []).length;
  let value: number;
  if (commas > 0 && dots > 0) {
    if (/^\d{1,3}(?:,\d{3})+\.\d+$/u.test(raw)) value = Number(raw.replace(/,/gu, ''));
    else if (/^\d{1,3}(?:\.\d{3})+,\d+$/u.test(raw)) value = Number(raw.replace(/\./gu, '').replace(',', '.'));
    else return null;
  } else if (commas > 1 || dots > 1) {
    if (allowThousands && (/^\d{1,3}(?:,\d{3})+$/u.test(raw) || /^\d{1,3}(?:\.\d{3})+$/u.test(raw))) {
      value = Number(raw.replace(/[.,]/gu, ''));
    } else return null;
  } else if (commas === 1 || dots === 1) {
    const [intPart, fracPart] = raw.split(/[.,]/u) as [string, string];
    if (allowThousands && fracPart.length === 3 && intPart !== '0' && intPart.length <= 3) {
      value = Number(intPart + fracPart);
    } else {
      value = Number(`${intPart}.${fracPart}`);
    }
  } else {
    value = Number(raw);
  }
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function canonicalQuantity(quantity: number, unit: string): { dimension: 'g' | 'ml'; value: number } | null {
  const lower = unit.toLowerCase();
  if (lower === 'g' || lower === 'gram' || lower === 'grams') return { dimension: 'g', value: quantity };
  if (lower === 'kg' || lower === 'kilogram' || lower === 'kilograms') return { dimension: 'g', value: quantity * 1000 };
  if (lower === 'ml' || lower === 'milliliter' || lower === 'milliliters' || lower === 'millilitre' || lower === 'millilitres') return { dimension: 'ml', value: quantity };
  if (lower === 'cl') return { dimension: 'ml', value: quantity * 10 };
  if (lower === 'dl') return { dimension: 'ml', value: quantity * 100 };
  if (lower === 'l' || lower === 'liter' || lower === 'liters' || lower === 'litre' || lower === 'litres') return { dimension: 'ml', value: quantity * 1000 };
  return null;
}

function sameColumnKey(a: ColumnKey, b: ColumnKey): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'serving') return true;
  return b.kind === 'mass_vol' && a.dimension === b.dimension && Math.abs(a.amount - b.amount) <= 0.05;
}

function uniqueColumnKeys(keys: readonly ColumnKey[]): ColumnKey[] {
  const out: ColumnKey[] = [];
  for (const key of keys) {
    if (!out.some(existing => sameColumnKey(existing, key))) out.push(key);
  }
  return out;
}

function extractColumnKeys(text: string): ColumnKey[] {
  const keys: ColumnKey[] = [];
  // Strip per-item weights like "150 g each" before scanning for per-serving energy rate markers.
  const withoutPerItemWeights = text.replace(perItemMassVolPattern, ' ');
  for (const match of withoutPerItemWeights.matchAll(massVolRatePattern)) {
    const rawNum = match[1] ?? match[3];
    const rawUnit = match[2] ?? match[4];
    if (!rawNum || !rawUnit) continue;
    const allowThousands = /^g(?:ram)?s?$|^ml$|^millilit/iu.test(rawUnit);
    const parsed = parseLocaleNumber(rawNum, allowThousands);
    if (parsed === null || parsed <= 0) continue;
    const canonical = canonicalQuantity(parsed, rawUnit);
    if (canonical) keys.push({ kind: 'mass_vol', dimension: canonical.dimension, amount: canonical.value });
  }
  const withoutMassRates = withoutPerItemWeights.replace(massVolRatePattern, ' ');
  perServingRatePattern.lastIndex = 0;
  if (perServingRatePattern.test(withoutMassRates)) {
    keys.push({ kind: 'serving' });
  }
  perServingRatePattern.lastIndex = 0;
  return uniqueColumnKeys(keys);
}

interface EnergyMention {
  readonly value: number;
  readonly unit: 'kcal' | 'kj';
}

function extractEnergies(text: string): EnergyMention[] {
  const results: EnergyMention[] = [];
  const pattern = new RegExp(`${num}\\s*(${energyUnitSource})\\b`, 'giu');
  for (const match of text.matchAll(pattern)) {
    const value = parseLocaleNumber(match[1]!, true);
    if (value === null) continue;
    const unit = /^kj|kilojoule/iu.test(match[2]!) ? 'kj' : 'kcal';
    results.push({ value, unit });
  }
  return results;
}

function extractMacros(text: string, field: MacroField): number[] {
  const names = macroKeywords[field];
  const values: number[] = [];
  const named = new RegExp(`(?:^|[^\\p{L}])(?:${names})\\s*[:=]?\\s*${num}\\s*(?:g|grams?|gram)(?=$|[^\\p{L}])`, 'giu');
  const measured = new RegExp(`${num}\\s*(?:g|grams?|gram)\\s+(?:of\\s+)?(?:${names})(?=$|[^\\p{L}])`, 'giu');
  for (const match of [...text.matchAll(named), ...text.matchAll(measured)]) {
    const value = parseLocaleNumber(match[1]!, true);
    if (value !== null) values.push(value);
  }
  return values;
}

function stripRateDenominatorsAndMacros(text: string): string {
  const macroNamed = new RegExp(`(?:^|[^\\p{L}])(?:${allMacroNames})\\s*[:=]?\\s*\\d+(?:[.,]\\d+)*\\s*(?:g|grams?|gram)(?=$|[^\\p{L}])`, 'giu');
  const macroMeasured = new RegExp(`(?<![\\d.,-])\\d+(?:[.,]\\d+)*\\s*(?:g|grams?|gram)\\s+(?:of\\s+)?(?:${allMacroNames})(?=$|[^\\p{L}])`, 'giu');
  return text.replace(massVolRatePattern, ' ').replace(macroNamed, ' ').replace(macroMeasured, ' ');
}

interface ConsumedMassVol {
  readonly dimension: 'g' | 'ml';
  readonly value: number;
  readonly perItem: boolean;
  readonly explicitCount?: number | undefined;
}

function extractConsumedQuantities(text: string): ConsumedMassVol[] {
  let cleaned = stripRateDenominatorsAndMacros(text);
  const results: ConsumedMassVol[] = [];

  cleaned = cleaned.replace(multipliedMassVolPattern, (_, rawCount: string, rawQty: string, rawUnit: string) => {
    const count = parseLocaleNumber(rawCount, false);
    const allowThousands = /^g(?:ram)?s?$|^ml$|^millilit/iu.test(rawUnit);
    const qty = parseLocaleNumber(rawQty, allowThousands);
    if (count !== null && count > 0 && qty !== null && qty > 0) {
      const canonical = canonicalQuantity(qty, rawUnit);
      if (canonical) results.push({ ...canonical, perItem: true, explicitCount: count });
    }
    return ' ';
  });

  cleaned = cleaned.replace(perItemMassVolPattern, (_, rawQty: string, rawUnit: string) => {
    const allowThousands = /^g(?:ram)?s?$|^ml$|^millilit/iu.test(rawUnit);
    const qty = parseLocaleNumber(rawQty, allowThousands);
    if (qty !== null && qty > 0) {
      const canonical = canonicalQuantity(qty, rawUnit);
      if (canonical) results.push({ ...canonical, perItem: true });
    }
    return ' ';
  });

  const pattern = new RegExp(`${num}\\s*(${massVolUnitSource})(?=$|[^\\p{L}])`, 'giu');
  for (const match of cleaned.matchAll(pattern)) {
    const unit = match[2]!.toLowerCase();
    const allowThousands = unit === 'g' || unit === 'gram' || unit === 'grams' || unit === 'ml' || unit.startsWith('millilit');
    const parsed = parseLocaleNumber(match[1]!, allowThousands);
    if (parsed === null || parsed <= 0) continue;
    const canonical = canonicalQuantity(parsed, unit);
    if (canonical) results.push({ ...canonical, perItem: false });
  }
  return results;
}

function stripNonCountNoise(text: string): string {
  const unitQuantities = new RegExp(
    `${num}\\s*(?:${energyUnitSource}|${massVolUnitSource}|mg|milligrams?|µg|ug|mcg|micrograms?|iu|ie|mmol|oz|lb|lbs|%|kr\\.?|dkk|usd|eur)(?=$|[^\\p{L}])`,
    'giu',
  );
  return stripRateDenominatorsAndMacros(text)
    .replace(multipliedMassVolPattern, (_, count: string) => ` ${count} `)
    .replace(perItemMassVolPattern, ' ')
    .replace(perServingRatePattern, ' ')
    .replace(/\b(?:for|as|til|som)\s+(?:a|an|en|et)\s+(?:quick\s+|small\s+|little\s+)?(?:snack|meal|breakfast|lunch|dinner|mellemmåltid|måltid)\b/giu, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/gu, ' ')
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/gu, ' ')
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[ap]\.?m\.?)?\b/giu, ' ')
    .replace(/\b(?:1[0-2]|0?[1-9])\s*[ap]\.?m\.?\b/giu, ' ')
    .replace(/\b(?:kl\.?|klokken)\s*(?:(?:[01]?\d|2[0-3])(?:[:.][0-5]\d)?|et|to|tre|fire|fem|seks|syv|otte|ni|ti|elleve|tolv)\b/giu, ' ')
    .replace(/\bat\s+(?:(?:[01]?\d|2[0-3])(?:[:.][0-5]\d)?(?:\s*o['’]?clock)?|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s*o['’]?clock)?)\b/giu, ' ')
    .replace(/\b\d{1,2}\s*o['’]?clock\b/giu, ' ')
    .replace(unitQuantities, ' ')
    .replace(/(?:#\s*\d+|\b(?:meal|måltid|day|dag|item|nr\.?|no\.?|step|option|part|del)\s+\d+)\b/giu, ' ');
}

function extractServingCounts(text: string): number[] {
  let cleaned = stripNonCountNoise(text);
  const explicit: number[] = [];

  const spokenFractions: readonly [RegExp, number][] = [
    [/\b(?:one\s+and\s+a\s+half|en\s+og\s+en\s+halv|et\s+og\s+et\s+halvt|halvanden)\b/giu, 1.5],
    [/\b(?:two\s+and\s+a\s+half|to\s+og\s+en\s+halv)\b/giu, 2.5],
    [/\b(?:three\s+and\s+a\s+half|tre\s+og\s+en\s+halv)\b/giu, 3.5],
    [/\b(?:three|tre)\s+(?:quarters?|fourths?|kvart(?:er)?)(?:\s+of\s+(?:a|an|the))?\b/giu, 0.75],
    [/\b(?:one|a|en|et)\s+(?:quarter|fourth|kvart)(?:\s+of\s+(?:a|an|the))?\b/giu, 0.25],
    [/\b(?:quarter|kvart)\s+(?:of\s+(?:a|an|the)|a|an|en|et)\b/giu, 0.25],
    [/\b(?:quarter|kvart)\b/giu, 0.25],
    [/\b(?:a\s+half|half\s+(?:of\s+)?(?:a|an|the)|en\s+halv|et\s+halvt|half|halv|halvt)\b/giu, 0.5],
    [/\b(?:two|to)\s+thirds?(?:\s+of\s+(?:a|an|the))?\b/giu, 2 / 3],
    [/\b(?:one|a)\s+third(?:\s+of\s+(?:a|an|the))?\b/giu, 1 / 3],
  ];
  for (const [pattern, value] of spokenFractions) {
    cleaned = cleaned.replace(pattern, () => { explicit.push(value); return ' '; });
  }

  // Mixed numbers like "1 1/2" before standalone fractions and integers.
  cleaned = cleaned.replace(/(?<![\d.,/-])(\d+)\s+(\d+)\s*\/\s*(\d+)(?![\d.,/-])/gu, (_, whole: string, a: string, b: string) => {
    const den = Number(b);
    if (den > 0) explicit.push(Number(whole) + Number(a) / den);
    return ' ';
  });
  cleaned = cleaned.replace(/(?<![\d.,/-])(\d+)\s*\/\s*(\d+)(?![\d.,/-])/gu, (_, a: string, b: string) => {
    const den = Number(b);
    if (den > 0) explicit.push(Number(a) / den);
    return ' ';
  });
  cleaned = cleaned.replace(/(?<![\d.,/-])(\d+(?:[.,]\d+)*)(?:\s*[x×])?(?![\d.,/-])/giu, (_, raw: string) => {
    const value = parseLocaleNumber(raw, false);
    if (value !== null && value > 0) explicit.push(value);
    return ' ';
  });

  const words = cleaned.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  let hasSingleArticle = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === 'to') {
      const prev = words[i - 1];
      const next = words[i + 1];
      if ((!prev || !englishToPreceders.has(prev)) && next && !englishToFollowers.has(next)) {
        explicit.push(2);
      }
      continue;
    }
    const cardinal = cardinalWords[word];
    if (cardinal !== undefined) {
      explicit.push(cardinal);
      continue;
    }
    if (word === 'a' || word === 'an' || word === 'en' || word === 'et') {
      hasSingleArticle = true;
    }
  }

  return explicit.length > 0 ? explicit : hasSingleArticle ? [1] : [];
}

function uniqueWithin(values: readonly number[], tolerance: number): number[] {
  const distinct: number[] = [];
  for (const value of values) {
    if (!distinct.some(existing => Math.abs(existing - value) <= tolerance)) distinct.push(value);
  }
  return distinct;
}

function matchesEnergy(suppliedKcal: number, baseEnergy: number, unit: 'kcal' | 'kj', scale: number): boolean {
  const expected = unit === 'kj' ? (baseEnergy * scale) / kjPerKcal : baseEnergy * scale;
  const tolerance = unit === 'kcal' && Math.abs(scale - 1) <= 1e-6 ? 0.05 : Math.max(1, Math.abs(expected) * 0.005);
  return Math.abs(suppliedKcal - expected) <= tolerance;
}

function matchesMacro(suppliedGrams: number, baseGrams: number, scale: number): boolean {
  const expected = baseGrams * scale;
  const tolerance = Math.abs(scale - 1) <= 1e-6 ? 0.05 : Math.max(0.15, Math.abs(expected) * 0.005);
  return Math.abs(suppliedGrams - expected) <= tolerance;
}

function verifyNutrientsAtScale(
  supplied: LabelNutrients,
  source: {
    readonly energy: number;
    readonly energyUnit: 'kcal' | 'kj';
    readonly proteinGrams?: number | null | undefined;
    readonly carbohydratesGrams?: number | null | undefined;
    readonly fatGrams?: number | null | undefined;
    readonly fiberGrams?: number | null | undefined;
  },
  scale: number,
): boolean {
  if (!Number.isFinite(scale) || scale <= 0) return false;
  if (!matchesEnergy(supplied.energyKcal, source.energy, source.energyUnit, scale)) return false;
  for (const field of Object.keys(macroKeywords) as MacroField[]) {
    const val = supplied[field];
    if (val == null) continue;
    const baseVal = source[field];
    if (baseVal == null || !matchesMacro(val, baseVal, scale)) return false;
  }
  return true;
}

function basisColumnKey(basis: LabelBasis): ColumnKey | null {
  if (basis.kind === 'total') return null;
  if (basis.kind === 'per_100g') {
    if (basis.basisQuantity !== undefined || basis.basisUnit !== undefined) return null;
    return { kind: 'mass_vol', dimension: 'g', amount: 100 };
  }
  if (basis.kind === 'per_100ml') {
    if (basis.basisQuantity !== undefined || basis.basisUnit !== undefined) return null;
    return { kind: 'mass_vol', dimension: 'ml', amount: 100 };
  }
  if (basis.kind === 'per_amount') {
    if (basis.basisQuantity === undefined || !basis.basisUnit) return null;
    const canonical = canonicalQuantity(basis.basisQuantity, basis.basisUnit);
    return canonical ? { kind: 'mass_vol', dimension: canonical.dimension, amount: canonical.value } : null;
  }
  if (basis.basisQuantity !== undefined || basis.basisUnit !== undefined) return null;
  return { kind: 'serving' };
}

function splitColumns(text: string): string[] {
  const strong = text.split(/[;\r\n]+|(?<!\bpr)\.\s+/iu);
  const out: string[] = [];
  for (const segment of strong) {
    if (extractColumnKeys(segment).length <= 1) {
      out.push(segment);
      continue;
    }
    for (const piece of segment.split(/,+/u)) {
      if (extractColumnKeys(piece).length <= 1) out.push(piece);
      else out.push(...piece.split(/\s+(?:and|og)\s+/iu));
    }
  }
  return out;
}

function columnEvidenceText(text: string, target: ColumnKey): string | null {
  const allKeys = extractColumnKeys(text);
  if (!allKeys.some(key => sameColumnKey(key, target))) return null;
  if (allKeys.length === 1) return text;
  const matching = splitColumns(text).filter((segment) => {
    const keys = extractColumnKeys(segment);
    return keys.length === 1 && sameColumnKey(keys[0]!, target);
  });
  return matching.length > 0 ? matching.join('\n') : null;
}

function verifyMassVolumeConsumption(
  text: string,
  dimension: 'g' | 'ml',
  consumedQuantity: number,
  consumedUnit: string,
  itemCount?: number,
): number | null {
  const requested = canonicalQuantity(consumedQuantity, consumedUnit);
  if (!requested || requested.dimension !== dimension) return null;
  const items = extractConsumedQuantities(text).filter(item => item.dimension === dimension);
  if (items.length === 0) return null;

  const perItems = items.filter(item => item.perItem);
  const direct = items.filter(item => !item.perItem);

  if (perItems.length > 0 && direct.length === 0) {
    const distinctPerItem = uniqueWithin(perItems.map(item => item.value), 0.05);
    if (distinctPerItem.length !== 1) return null;
    const perItemValue = distinctPerItem[0]!;
    const explicitCounts = perItems.map(item => item.explicitCount).filter((v): v is number => v !== undefined);
    const counts = uniqueWithin(explicitCounts.length > 0 ? explicitCounts : extractServingCounts(text), 0.005);
    if (counts.length !== 1) return null;
    const count = counts[0]!;
    if (itemCount !== undefined) {
      if (Math.abs(itemCount - count) > 0.005 || Math.abs(requested.value - perItemValue) > 0.05) return null;
      return perItemValue * count;
    }
    if (Math.abs(requested.value - perItemValue * count) > 0.05) return null;
    return requested.value;
  }

  if (perItems.length === 0 && itemCount === undefined) {
    const distinct = uniqueWithin(direct.map(item => item.value), 0.05);
    if (distinct.length !== 1 || Math.abs(distinct[0]! - requested.value) > 0.05) return null;
    return requested.value;
  }
  return null;
}

/**
 * Deterministically verify that supplied label totals match explicit owner-stated values
 * bound to a single source column, dimension and scale factor.
 */
export function groundedLabelNutrients(text: string, nutrients: LabelNutrients, basis?: LabelBasis): boolean {
  if (!text.trim() || describesEstimate(text)) return false;
  const columnsInText = extractColumnKeys(text);
  const anyRate = columnsInText.length > 0;

  if (!basis) {
    if (anyRate) return false;
    const energies = extractEnergies(text);
    if (energies.length === 0) return false;
    const kcalEquivalents = uniqueWithin(energies.map(e => e.unit === 'kj' ? e.value / kjPerKcal : e.value), 2);
    if (kcalEquivalents.length !== 1) return false;
    if (!energies.some(e => matchesEnergy(nutrients.energyKcal, e.value, e.unit, 1))) return false;
    for (const field of Object.keys(macroKeywords) as MacroField[]) {
      const supplied = nutrients[field];
      if (supplied == null) continue;
      const mentioned = uniqueWithin(extractMacros(text, field), 0.05);
      if (mentioned.length !== 1 || !matchesMacro(supplied, mentioned[0]!, 1)) return false;
    }
    return true;
  }

  if (basis.kind === 'total') {
    if (basis.consumedQuantity !== undefined || basis.consumedUnit !== undefined ||
        basis.basisQuantity !== undefined || basis.basisUnit !== undefined ||
        basis.itemCount !== undefined || anyRate) return false;
    const energies = extractEnergies(text);
    const kcalEquivalents = uniqueWithin(energies.map(e => e.unit === 'kj' ? e.value / kjPerKcal : e.value), 2);
    if (kcalEquivalents.length !== 1) return false;
    if (!energies.some(entry => entry.unit === basis.energyUnit && Math.abs(entry.value - basis.energy) <= 0.05)) return false;
    for (const field of Object.keys(macroKeywords) as MacroField[]) {
      const supplied = nutrients[field];
      if (supplied == null) continue;
      const baseValue = basis[field];
      if (baseValue == null) return false;
      const mentioned = uniqueWithin(extractMacros(text, field), 0.05);
      if (mentioned.length !== 1 || Math.abs(mentioned[0]! - baseValue) > 0.05) return false;
    }
    return verifyNutrientsAtScale(nutrients, basis, 1);
  }

  const targetKey = basisColumnKey(basis);
  if (!targetKey) return false;

  let scale: number;
  if (targetKey.kind === 'mass_vol') {
    if (basis.consumedQuantity === undefined || !basis.consumedUnit || basis.consumedUnit === 'serving') return false;
    const totalConsumed = verifyMassVolumeConsumption(
      text, targetKey.dimension, basis.consumedQuantity, basis.consumedUnit, basis.itemCount,
    );
    if (totalConsumed === null) return false;
    scale = totalConsumed / targetKey.amount;
  } else {
    if (basis.consumedQuantity === undefined || basis.consumedUnit !== 'serving' || basis.itemCount !== undefined) return false;
    const directMass = extractConsumedQuantities(text).filter(item => !item.perItem);
    if (directMass.length > 0) return false;
    const counts = uniqueWithin(extractServingCounts(text), 0.005);
    if (counts.length !== 1 || Math.abs(counts[0]! - basis.consumedQuantity) > 0.005) return false;
    scale = basis.consumedQuantity;
  }

  const evidence = columnEvidenceText(text, targetKey);
  if (!evidence) return false;
  if (!extractEnergies(evidence).some(entry => entry.unit === basis.energyUnit && Math.abs(entry.value - basis.energy) <= 0.05)) {
    return false;
  }
  for (const field of Object.keys(macroKeywords) as MacroField[]) {
    const supplied = nutrients[field];
    if (supplied == null) continue;
    const baseValue = basis[field];
    if (baseValue == null) return false;
    if (!extractMacros(evidence, field).some(value => Math.abs(value - baseValue) <= 0.05)) return false;
  }
  return verifyNutrientsAtScale(nutrients, basis, scale);
}

function normalizedProductTokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(token => token.length >= 2 && !genericProductWords.has(token));
}

export function productMatchesMealName(productName: string, mealName: string): boolean {
  const productTokens = normalizedProductTokens(productName);
  const mealTokens = normalizedProductTokens(mealName);
  if (productTokens.length > 0 && mealTokens.length > 0) {
    const mealSet = new Set(mealTokens);
    return productTokens.some(token => mealSet.has(token) || mealTokens.some(m => m.length >= 4 && token.length >= 4 && (m.includes(token) || token.includes(m))));
  }
  const p = productName.trim().toLowerCase();
  const m = mealName.trim().toLowerCase();
  return p.length > 0 && m.length > 0 && (m.includes(p) || p.includes(m));
}

function photoColumnKey(column: PhotoLabelColumn): ColumnKey {
  if (column.basisKind === 'per_serving') return { kind: 'serving' };
  const amount = column.basisKind === 'per_100g' || column.basisKind === 'per_100ml' ? 100 : column.basisQuantity!;
  return { kind: 'mass_vol', dimension: column.basisUnit as 'g' | 'ml', amount };
}

function photoColumnToSource(column: PhotoLabelColumn) {
  return {
    energy: column.energyValue,
    energyUnit: column.energyUnit,
    proteinGrams: column.proteinGrams,
    carbohydratesGrams: column.carbohydratesGrams,
    fatGrams: column.fatGrams,
    fiberGrams: column.fiberGrams,
  };
}

function matchesPhotoColumnValues(column: PhotoLabelColumn, basis: LabelBasis, nutrients: LabelNutrients): boolean {
  if (column.energyUnit !== basis.energyUnit || Math.abs(column.energyValue - basis.energy) > 0.05) return false;
  for (const field of Object.keys(macroKeywords) as MacroField[]) {
    if (nutrients[field] == null) continue;
    const baseVal = basis[field];
    const colVal = column[field];
    if (baseVal == null || colVal == null || Math.abs(colVal - baseVal) > 0.05) return false;
  }
  return true;
}

function resolvePhotoPortionScale(
  facts: NutritionLabelPhotoFacts,
  columnKey: ColumnKey,
  sourceText: string,
  requested?: { readonly quantity: number; readonly unit: MassVolumeUnit | 'serving'; readonly itemCount?: number | undefined },
): number | null {
  const massItems = extractConsumedQuantities(sourceText);
  const counts = uniqueWithin(extractServingCounts(sourceText), 0.005);
  const singleServingPackage = facts.servingsPerPackage === null || Math.abs(facts.servingsPerPackage - 1) <= 0.05;

  if (columnKey.kind === 'mass_vol') {
    const dim = columnKey.dimension;
    const matchingMass = massItems.filter(item => item.dimension === dim);
    const otherDimMass = massItems.filter(item => item.dimension !== dim);
    if (otherDimMass.length > 0 && matchingMass.length === 0) return null;

    if (requested) {
      if (requested.unit === 'serving') return null;
      const canonical = canonicalQuantity(requested.quantity, requested.unit);
      if (!canonical || canonical.dimension !== dim) return null;
      const requestedTotal = canonical.value * (requested.itemCount ?? 1);
      if (matchingMass.length > 0) {
        const verified = verifyMassVolumeConsumption(sourceText, dim, requested.quantity, requested.unit, requested.itemCount);
        return verified === null ? null : verified / columnKey.amount;
      }
      if (counts.length > 1) return null;
      if (counts.length === 1) {
        const count = counts[0]!;
        if (facts.packageQuantity !== null && facts.packageUnit === dim && singleServingPackage &&
            Math.abs(requestedTotal - facts.packageQuantity * count) <= 0.05) {
          return requestedTotal / columnKey.amount;
        }
        if (facts.servingQuantity !== null && facts.servingUnit === dim &&
            Math.abs(requestedTotal - facts.servingQuantity * count) <= 0.05) {
          return requestedTotal / columnKey.amount;
        }
        return null;
      }
      if (facts.packageQuantity !== null && facts.packageUnit === dim && singleServingPackage &&
          Math.abs(requestedTotal - facts.packageQuantity) <= 0.05) {
        return requestedTotal / columnKey.amount;
      }
      return null;
    }

    if (matchingMass.length > 0) {
      const direct = matchingMass.filter(item => !item.perItem);
      const perItems = matchingMass.filter(item => item.perItem);
      if (perItems.length > 0 && direct.length === 0) {
        const distinctPer = uniqueWithin(perItems.map(item => item.value), 0.05);
        const expCounts = perItems.map(item => item.explicitCount).filter((v): v is number => v !== undefined);
        const resolvedCounts = uniqueWithin(expCounts.length > 0 ? expCounts : counts, 0.005);
        return distinctPer.length === 1 && resolvedCounts.length === 1 ? (distinctPer[0]! * resolvedCounts[0]!) / columnKey.amount : null;
      }
      if (perItems.length === 0) {
        const distinct = uniqueWithin(direct.map(item => item.value), 0.05);
        return distinct.length === 1 ? distinct[0]! / columnKey.amount : null;
      }
      return null;
    }
    if (counts.length > 1) return null;
    if (counts.length === 1) {
      const count = counts[0]!;
      if (facts.packageQuantity !== null && facts.packageUnit === dim && singleServingPackage) {
        return (facts.packageQuantity * count) / columnKey.amount;
      }
      if (facts.servingQuantity !== null && facts.servingUnit === dim) {
        return (facts.servingQuantity * count) / columnKey.amount;
      }
      return null;
    }
    if (facts.packageQuantity !== null && facts.packageUnit === dim && singleServingPackage) {
      return facts.packageQuantity / columnKey.amount;
    }
    return null;
  }

  // per_serving column
  const directMass = massItems.filter(item => !item.perItem);
  if (requested) {
    if (requested.unit !== 'serving' || requested.itemCount !== undefined) return null;
    if (directMass.length > 0) {
      const distinct = uniqueWithin(directMass.map(item => item.value), 0.05);
      if (distinct.length !== 1 || facts.servingQuantity === null || facts.servingUnit !== directMass[0]!.dimension ||
          Math.abs(facts.servingQuantity * requested.quantity - distinct[0]!) > 0.05) return null;
      return requested.quantity;
    }
    if (counts.length > 1) return null;
    if (counts.length === 1) return Math.abs(counts[0]! - requested.quantity) <= 0.005 ? requested.quantity : null;
    return singleServingPackage && Math.abs(requested.quantity - 1) <= 0.005 ? 1 : null;
  }

  if (directMass.length > 0) {
    const distinct = uniqueWithin(directMass.map(item => item.value), 0.05);
    if (distinct.length !== 1 || facts.servingQuantity === null || facts.servingUnit !== directMass[0]!.dimension) return null;
    return distinct[0]! / facts.servingQuantity;
  }
  if (counts.length > 1) return null;
  if (counts.length === 1) return counts[0]!;
  return singleServingPackage ? 1 : null;
}

/**
 * Deterministically verify that supplied label totals match a single structured column extracted
 * from a verified printed nutrition-label photo and the grounded consumed portion.
 */
export function groundedPhotoLabelNutrients(
  facts: NutritionLabelPhotoFacts,
  sourceText: string,
  mealName: string,
  nutrients: LabelNutrients,
  basis: LabelBasis | undefined,
  requireNameMatch: boolean,
): boolean {
  if (describesEstimate(sourceText)) return false;
  if (requireNameMatch && !productMatchesMealName(facts.productName, mealName)) return false;

  if (basis && basis.kind !== 'total') {
    const targetKey = basisColumnKey(basis);
    if (!targetKey || basis.consumedQuantity === undefined || !basis.consumedUnit) return false;
    const column = facts.columns.find(col => sameColumnKey(photoColumnKey(col), targetKey) && matchesPhotoColumnValues(col, basis, nutrients));
    if (!column) return false;
    const scale = resolvePhotoPortionScale(facts, targetKey, sourceText, {
      quantity: basis.consumedQuantity,
      unit: basis.consumedUnit,
      itemCount: basis.itemCount,
    });
    return scale !== null && verifyNutrientsAtScale(nutrients, photoColumnToSource(column), scale);
  }

  if (basis && basis.kind === 'total') {
    if (basis.consumedQuantity !== undefined || basis.consumedUnit !== undefined ||
        basis.basisQuantity !== undefined || basis.basisUnit !== undefined ||
        basis.itemCount !== undefined || !verifyNutrientsAtScale(nutrients, basis, 1)) {
      return false;
    }
  }

  for (const column of facts.columns) {
    const key = photoColumnKey(column);
    const scale = resolvePhotoPortionScale(facts, key, sourceText);
    if (scale !== null && verifyNutrientsAtScale(nutrients, photoColumnToSource(column), scale)) {
      return true;
    }
  }
  return false;
}
