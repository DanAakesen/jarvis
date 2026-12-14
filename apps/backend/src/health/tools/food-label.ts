import { describesEstimate } from '../nutrition/intent.js';

export interface LabelNutrients {
  readonly energyKcal: number;
  readonly proteinGrams?: number | null | undefined;
  readonly carbohydratesGrams?: number | null | undefined;
  readonly fatGrams?: number | null | undefined;
  readonly fiberGrams?: number | null | undefined;
}

export interface LabelBasis {
  readonly kind: 'total' | 'per_100g' | 'per_100ml' | 'per_serving';
  readonly energy: number;
  readonly energyUnit: 'kcal' | 'kj';
  readonly proteinGrams?: number | null | undefined;
  readonly carbohydratesGrams?: number | null | undefined;
  readonly fatGrams?: number | null | undefined;
  readonly fiberGrams?: number | null | undefined;
  readonly consumedQuantity?: number | undefined;
  readonly consumedUnit?: 'g' | 'kg' | 'ml' | 'cl' | 'dl' | 'l' | 'serving' | undefined;
}

export const energyTextPattern = /\d\s*(?:kcal|calories?|cal|kalorier?|kj|kilojoules?)\b/iu;

const kjPerKcal = 4.184;
const num = '(?<![\\d.,-])(\\d+(?:[.,]\\d+)*)(?![\\d.,])';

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

const per100gSource = '(?:\\b(?:per|pr\\.?)\\s+|\\/\\s*)100\\s*(?:g|grams?|gram)\\b';
const per100mlSource = '(?:\\b(?:per|pr\\.?)\\s+|\\/\\s*)100\\s*(?:ml|milliliters?|millilitres?)\\b';
const perServingSource = '(?:(?:\\b(?:per|pr\\.?)\\s+|\\/\\s*)(?!100\\s*(?:g|grams?|gram|ml|milliliters?|millilitres?)\\b)(?:\\d+(?:[.,]\\d+)*\\s*(?:g|grams?|gram|ml)\\s+)?[\\p{L}]+|\\b(?:each|hver|stk\\.?)\\b)';

const per100gMarker = new RegExp(per100gSource, 'iu');
const per100mlMarker = new RegExp(per100mlSource, 'iu');
const perServingMarker = new RegExp(perServingSource, 'iu');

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

interface EnergyMention {
  readonly value: number;
  readonly unit: 'kcal' | 'kj';
}

function extractEnergies(text: string): EnergyMention[] {
  const results: EnergyMention[] = [];
  const pattern = new RegExp(`${num}\\s*(kcal|calories?|cal|kalorier?|kj|kilojoules?)\\b`, 'giu');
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
  const rateDenominator = /(?:(?:\b(?:per|pr\.?)\s+|\/\s*)\d+(?:[.,]\d+)*\s*(?:g|grams?|gram|kg|kilograms?|ml|milliliters?|millilitres?|cl|dl|l|liters?|litres?)\b)/giu;
  const macroNamed = new RegExp(`(?:^|[^\\p{L}])(?:${allMacroNames})\\s*[:=]?\\s*\\d+(?:[.,]\\d+)*\\s*(?:g|grams?|gram)(?=$|[^\\p{L}])`, 'giu');
  const macroMeasured = new RegExp(`(?<![\\d.,-])\\d+(?:[.,]\\d+)*\\s*(?:g|grams?|gram)\\s+(?:of\\s+)?(?:${allMacroNames})(?=$|[^\\p{L}])`, 'giu');
  return text.replace(rateDenominator, ' ').replace(macroNamed, ' ').replace(macroMeasured, ' ');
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

function extractConsumedQuantities(text: string): { dimension: 'g' | 'ml'; value: number }[] {
  const cleaned = stripRateDenominatorsAndMacros(text);
  const pattern = new RegExp(`${num}\\s*(g|grams?|gram|kg|kilograms?|ml|milliliters?|millilitres?|cl|dl|l|liters?|litres?)(?=$|[^\\p{L}])`, 'giu');
  const results: { dimension: 'g' | 'ml'; value: number }[] = [];
  for (const match of cleaned.matchAll(pattern)) {
    const unit = match[2]!.toLowerCase();
    const allowThousands = unit === 'g' || unit === 'gram' || unit === 'grams' || unit === 'ml' || unit.startsWith('millilit');
    const parsed = parseLocaleNumber(match[1]!, allowThousands);
    if (parsed === null || parsed <= 0) continue;
    const canonical = canonicalQuantity(parsed, unit);
    if (canonical) results.push(canonical);
  }
  return results;
}

function extractServingCounts(text: string): number[] {
  const cleaned = stripRateDenominatorsAndMacros(text)
    .replace(/\b\d{4}-\d{2}-\d{2}\b/gu, ' ')
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/gu, ' ')
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[ap]\.?m\.?)?\b/giu, ' ')
    .replace(/\bkl\.?\s*(?:[01]?\d|2[0-3])(?:[:.][0-5]\d)?\b/giu, ' ')
    .replace(/\b(?:1[0-2]|0?[1-9])\s*[ap]\.?m\.?\b/giu, ' ')
    .replace(new RegExp(`${num}\\s*(?:kcal|calories?|cal|kalorier?|kj|kilojoules?)\\b`, 'giu'), ' ')
    .replace(new RegExp(`${num}\\s*(?:g|grams?|gram|kg|kilograms?|ml|milliliters?|millilitres?|cl|dl|l|liters?|litres?|%)(?=$|[^\\p{L}])`, 'giu'), ' ')
    .replace(/(?:#\s*\d+|\b(?:meal|måltid|day|dag|item|nr\.?|no\.?|step|option|part|del)\s+\d+)\b/giu, ' ');
  const values: number[] = [];
  const withoutFractions = cleaned.replace(/(?<![\d.,/-])(\d+)\s*\/\s*(\d+)(?![\d.,/-])/gu, (_, a: string, b: string) => {
    const den = Number(b);
    if (den > 0) values.push(Number(a) / den);
    return ' ';
  });
  for (const match of withoutFractions.matchAll(/(?<![\d.,/-])(\d+(?:[.,]\d+)*)(?:\s*[x×])?(?![\d.,/-])/giu)) {
    const value = parseLocaleNumber(match[1]!, false);
    if (value !== null && value > 0) values.push(value);
  }
  return values;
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
  const tolerance = unit === 'kcal' && scale === 1 ? 0.05 : Math.max(1, Math.abs(expected) * 0.005);
  return Math.abs(suppliedKcal - expected) <= tolerance;
}

function matchesMacro(suppliedGrams: number, baseGrams: number, scale: number): boolean {
  const expected = baseGrams * scale;
  const tolerance = scale === 1 ? 0.05 : Math.max(0.15, Math.abs(expected) * 0.005);
  return Math.abs(suppliedGrams - expected) <= tolerance;
}

function rateMarkerFor(kind: 'per_100g' | 'per_100ml' | 'per_serving'): RegExp {
  return kind === 'per_100g' ? per100gMarker : kind === 'per_100ml' ? per100mlMarker : perServingMarker;
}

function rateKindsIn(text: string): number {
  return [per100gMarker.test(text), per100mlMarker.test(text), perServingMarker.test(text)].filter(Boolean).length;
}

function basisEvidenceText(text: string, basis: LabelBasis): string | null {
  if (basis.kind === 'total' || rateKindsIn(text) <= 1) return text;
  const target = rateMarkerFor(basis.kind);
  const chunks = text.split(/[,;\r\n]+/u).flatMap(chunk =>
    rateKindsIn(chunk) > 1 ? chunk.split(/\s+(?:and|og)\s+/iu) : [chunk]);
  const matching = chunks.filter(chunk => target.test(chunk) && rateKindsIn(chunk) === 1);
  return matching.length > 0 ? matching.join('\n') : null;
}

function hasBasisEnergy(evidence: string, basis: LabelBasis): boolean {
  return extractEnergies(evidence).some(entry =>
    entry.unit === basis.energyUnit && Math.abs(entry.value - basis.energy) <= 0.05);
}

/**
 * Deterministically verify that supplied label totals match explicit owner-stated values
 * under a single consistent basis, dimension and scale factor.
 */
export function groundedLabelNutrients(text: string, nutrients: LabelNutrients, basis?: LabelBasis): boolean {
  if (!text.trim() || describesEstimate(text)) return false;
  const anyRate = per100gMarker.test(text) || per100mlMarker.test(text) || perServingMarker.test(text);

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

  let scale: number;
  if (basis.kind === 'total') {
    if (basis.consumedQuantity !== undefined || basis.consumedUnit !== undefined || anyRate) return false;
    scale = 1;
  } else if (basis.kind === 'per_100g' || basis.kind === 'per_100ml') {
    const expectedDimension = basis.kind === 'per_100g' ? 'g' : 'ml';
    const marker = basis.kind === 'per_100g' ? per100gMarker : per100mlMarker;
    if (!marker.test(text) || basis.consumedQuantity === undefined || !basis.consumedUnit) return false;
    const requested = canonicalQuantity(basis.consumedQuantity, basis.consumedUnit);
    if (!requested || requested.dimension !== expectedDimension) return false;
    const consumed = extractConsumedQuantities(text).filter(item => item.dimension === expectedDimension);
    const distinct = uniqueWithin(consumed.map(item => item.value), 0.05);
    if (distinct.length !== 1 || Math.abs(distinct[0]! - requested.value) > 0.05) return false;
    scale = requested.value / 100;
  } else {
    if (!perServingMarker.test(text) || basis.consumedQuantity === undefined || basis.consumedUnit !== 'serving') return false;
    if (extractConsumedQuantities(text).length > 0) return false;
    const counts = uniqueWithin(extractServingCounts(text), 0.001);
    if (counts.length !== 1 || Math.abs(counts[0]! - basis.consumedQuantity) > 0.001) return false;
    scale = basis.consumedQuantity;
  }

  const evidence = basisEvidenceText(text, basis);
  if (!evidence) return false;
  if (!hasBasisEnergy(evidence, basis)) return false;
  if (!matchesEnergy(nutrients.energyKcal, basis.energy, basis.energyUnit, scale)) return false;

  for (const field of Object.keys(macroKeywords) as MacroField[]) {
    const supplied = nutrients[field];
    if (supplied == null) continue;
    const baseValue = basis[field];
    if (baseValue == null) return false;
    const mentioned = extractMacros(evidence, field);
    if (!mentioned.some(value => Math.abs(value - baseValue) <= 0.05)) return false;
    if (!matchesMacro(supplied, baseValue, scale)) return false;
  }
  return true;
}
