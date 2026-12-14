import { describesEstimate } from '../nutrition/intent.js';
import type { NutritionLabelPhotoFacts, PhotoLabelColumn } from '../nutrition/photo-label.js';

export type MassVolumeUnit = 'g' | 'kg' | 'ml' | 'cl' | 'dl' | 'l';
export type ConsumedUnit = MassVolumeUnit | 'serving' | 'package';

export interface LabelNutrients {
  readonly energyKcal: number;
  readonly proteinGrams?: number | null | undefined;
  readonly carbohydratesGrams?: number | null | undefined;
  readonly fatGrams?: number | null | undefined;
  readonly fiberGrams?: number | null | undefined;
}

export interface LabelBasis {
  readonly kind: 'total' | 'per_100g' | 'per_100ml' | 'per_amount' | 'per_serving';
  readonly basisQuantity?: number | undefined;
  readonly basisUnit?: MassVolumeUnit | 'serving' | undefined;
  readonly energy: number;
  readonly energyUnit: 'kcal' | 'kj';
  readonly proteinGrams?: number | null | undefined;
  readonly carbohydratesGrams?: number | null | undefined;
  readonly fatGrams?: number | null | undefined;
  readonly fiberGrams?: number | null | undefined;
  readonly consumedQuantity?: number | undefined;
  readonly consumedUnit?: ConsumedUnit | undefined;
  readonly itemCount?: number | undefined;
  readonly portionQuote?: string | undefined;
}

type MassDimension = 'g' | 'ml';
type ColumnKey =
  | { readonly kind: 'mass_vol'; readonly dimension: MassDimension; readonly amount: number }
  | { readonly kind: 'serving'; readonly amount: number; readonly noun?: string };

interface EnergyMention {
  readonly value: number;
  readonly unit: 'kcal' | 'kj';
}

interface MassVolEvidence {
  readonly dimension: MassDimension;
  readonly value: number;
  readonly perItem: boolean;
  readonly explicitCount?: number;
  readonly describedPackage?: boolean;
}

type PhotoPortionEvidence =
  | { readonly kind: 'mass_vol'; readonly dimension: MassDimension; readonly total: number; readonly perItemValue?: number; readonly itemCount?: number }
  | { readonly kind: 'serving'; readonly count: number }
  | { readonly kind: 'package'; readonly count: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'conflict' };

export type PhotoLabelMatch = 'matched' | 'missing_portion' | 'mismatch';

const kjPerKcal = 4.184;
const num = String.raw`\d+(?:[.,]\d+)*`;
const massUnit = String.raw`(?:grams?|gram|g|kg|ml|cl|dl|liters?|litres?|l)`;
const energyUnit = String.raw`(?:kcal|calories|cal|kj|kilojoules?)`;
const macroNounLookahead = String.raw`(?!\s+(?:of\s+)?(?:protein|prot|carbohydrates?|carbs?|kulhydrater?|kulhydrat|fat|fedt|fib(?:er|re)s?|kostfibr(?:er|e)|fibrer|sugar|sugars|sukker|salt|sodium|natrium)\b)`;

export const energyTextPattern = new RegExp(`(?<![\\p{L}\\d.,])${num}\\s*${energyUnit}(?![\\p{L}\\d])`, 'iu');

const vaguePortionPattern = /\b(?:a\s+(?:bit|little|splash|dash|handful|pinch|few|couple)|some\s+of|lidt|en\s+smule|et\s+par|noget\s+af)\b/iu;

const danishPluralCountedUnit = /^(?:portioner|stykker|stk|æg|glas|skiver|barer|yoghurter|bøtter|flasker|pakker|kasser|dåser|poser|bægre|kartoner|kiks|styk)$/u;
const articlePhraseBreak = new Set(['of', 'af', 'with', 'med', 'from', 'fra']);

const servingRateWord = String.raw`(?:servings?|portioner|portions?|bars?|barer|cans?|dåser?|bottles?|flasker?|tubs?|bøtter?|packs?|packages?|pakker?|boxes?|kasser?|bags?|poser?|pieces?|stykker?|scoops?|biscuits?|cookies?|gummies?|gummy|yoghurter|yoghurts?|yogurts?|eggs?|æg|slices?|skiver?|cups?|bægre|bæger|units?|stk\.?)`;

// Slash rate matches after whitespace or energy/gram units; excludes numeric fractions ("1/2 bar"), "w/", and "sweet/salty".
const ratePrefix = String.raw`(?:\b(?:per|pr\.?)\s+|(?:\s+|(?<=\b(?:kcal|calories|cal|kj|kilojoules?)|\d\s*g))\/\s*)`;

const rateMassPattern = new RegExp(
  `${ratePrefix}(${num})\\s*(${massUnit})(?![\\p{L}\\d])${macroNounLookahead}`,
  'giu',
);
const leadingRateMassPattern = new RegExp(
  `(?<![\\p{L}\\d.,])(${num})\\s*(${massUnit})\\s+(?:is|has|contains|er|har|indeholder|:|=)\\s+${num}\\s*${energyUnit}(?![\\p{L}\\d])`,
  'giu',
);
const rateServingCountedPattern = new RegExp(
  `${ratePrefix}(${num})\\s*(${servingRateWord})(?![\\p{L}\\d])`,
  'giu',
);
const rateServingSingularPattern = new RegExp(
  `(?:${ratePrefix}(${servingRateWord})|\\b(?:each|apiece|a\\s+piece|hver|pr\\.?\\s*stk\\.?|stykket))(?![\\p{L}\\d])`,
  'giu',
);
// Keep "each"/"hver" intact so per-item weights like "150 g each" stay distinguishable from total mass.
const rateWordToStrip = [
  new RegExp(`${ratePrefix}${num}\\s*${massUnit}(?![\\p{L}\\d])${macroNounLookahead}`, 'giu'),
  new RegExp(`${ratePrefix}${num}\\s*${servingRateWord}(?![\\p{L}\\d])`, 'giu'),
  new RegExp(`${ratePrefix}${servingRateWord}(?![\\p{L}\\d])`, 'giu'),
  new RegExp(`(?<![\\p{L}\\d.,])${num}\\s*${massUnit}(?=\\s+(?:is|has|contains|er|har|indeholder|:|=)\\s+${num}\\s*${energyUnit})`, 'giu'),
];

function macroRegex(names: string): RegExp {
  return new RegExp(
    `(?:(?<![\\p{L}\\d.,])(${num})\\s*(?:g|grams?|gram)\\s*(?:of\\s+)?(?:${names})\\b|\\b(?:${names})\\s*[:=]?\\s*(${num})\\s*(?:g|grams?|gram)?(?![\\p{L}\\d]))`,
    'giu',
  );
}

const macroPatterns: ReadonlyArray<readonly [keyof Omit<LabelNutrients, 'energyKcal'>, RegExp]> = [
  ['proteinGrams', macroRegex('protein|prot')],
  ['carbohydratesGrams', macroRegex('carbohydrates?|carbs?|kulhydrater?|kulhydrat')],
  ['fatGrams', macroRegex('fat|fedt')],
  ['fiberGrams', macroRegex('fib(?:er|re)s?|kostfibr(?:er|e)|fibrer')],
];

const otherNutrientMassPattern = new RegExp(
  `(?<![\\p{L}\\d])${num}\\s*(?:g|grams?|gram|mg|µg|ug|mcg)\\s*(?:of\\s+)?(?:sugar|sugars|sukker|sukkerarter|salt|sodium|natrium|saturated|mættede|iron|jern|calcium|kalcium|vitamin\\s*[a-z0-9]*)\\b|\\b(?:sugar|sugars|sukker|sukkerarter|salt|sodium|natrium|saturated|mættede|iron|jern|calcium|kalcium)\\s*[:=]?\\s*${num}\\s*(?:g|grams?|gram|mg)?(?![\\p{L}\\d])`,
  'giu',
);

const packageNoun = String.raw`(?:tubs?|bøtter?|bøtten|bottles?|flasker?|flasken|packs?|packages?|pakker?|pakken|boxes?|kasser?|kassen|cans?|dåser?|dåsen|bags?|poser?|posen|cartons?|kartoner?|kartonen|jars?|glas|containers?|beholdere?|bægre|bæger(?:et)?)`;
const servingNoun = String.raw`(?:servings?|portioner|portions?)`;
const optionalPackQualifier = String.raw`(?:${num}\s*${massUnit}\s+)?(?:[\p{L}-]+\s+){0,2}`;

const wholePackPattern = new RegExp(
  `(?:\\b(?:the\\s+)?(?:whole|entire|full|hele)\\s+(?:${optionalPackQualifier}${packageNoun}|thing|one|it|this|that|det|den)\\b|\\b(?:en\\s+hel|et\\s+helt)\\s+${optionalPackQualifier}${packageNoun}\\b|\\ball\\s+of\\s+(?:it|this|that|(?:the|this|that)\\s+${optionalPackQualifier}${packageNoun})\\b|\\balt\\s+i\\s+(?:(?:den|det|denne|dette)\\s+)?${optionalPackQualifier}${packageNoun}\\b|\\b(?:finished|tømte)\\s+(?:it|this|that|(?:the|this|that|den|det|denne|dette)\\s+${optionalPackQualifier}${packageNoun}|${optionalPackQualifier}${packageNoun})\\b)`,
  'iu',
);

const cardinalWords: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  tre: 3, fire: 4, fem: 5, seks: 6, syv: 7, otte: 8, ni: 9, ti: 10, elleve: 11, tolv: 12,
};

const spokenCompounds: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(?:one\s+and\s+a\s+half|en\s+og\s+en\s+halv|et\s+og\s+et\s+halvt|halvanden)\b/giu, 1.5],
  [/\b(?:two\s+and\s+a\s+half|to\s+og\s+en\s+halv|to\s+og\s+et\s+halvt)\b/giu, 2.5],
  [/\b(?:three\s+and\s+a\s+half|tre\s+og\s+en\s+halv|tre\s+og\s+et\s+halvt)\b/giu, 3.5],
  [/\b(?:three\s+(?:quarters?|fourths?)|tre\s+kvart(?:er)?)\b/giu, 0.75],
  [/\b(?:two\s+thirds?|to\s+tredjedele)\b/giu, 2 / 3],
  [/\b(?:(?:one|a)\s+third|(?:en|et)\s+tredjedel)\b/giu, 1 / 3],
  [/\b(?:(?:one|a)\s+quarter|quarter(?:\s+of(?:\s+(?:a|an|the|this|that))?)?|(?:en|et)\s+kvart|kvart)\b/giu, 0.25],
  [/\b(?:(?:a|en|et)\s+hal[vf]t?|hal[vf]t?(?:\s+(?:of\s+)?(?:a|an|the|this|that))?|halvdelen(?:\s+af)?)\b/giu, 0.5],
];

const spokenFractionPrefix = String.raw`(?:one\s+and\s+a\s+half|en\s+og\s+en\s+halv|et\s+og\s+et\s+halvt|halvanden|two\s+and\s+a\s+half|to\s+og\s+en\s+halv|to\s+og\s+et\s+halvt|three\s+and\s+a\s+half|tre\s+og\s+en\s+halv|tre\s+og\s+et\s+halvt|three\s+(?:quarters?|fourths?)|tre\s+kvart(?:er)?|two\s+thirds?|to\s+tredjedele|(?:one|a)\s+third|(?:en|et)\s+tredjedel|(?:one|a)\s+quarter|quarter\s+of(?:\s+(?:a|an|the|this|that))?|(?:en|et)\s+kvart|(?:a|en|et)?\s*hal[vf]t?(?:\s+of)?(?:\s+(?:a|an|the|this|that))?|halvdelen\s+af)`;
const cardinalToken = String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|to|tre|fire|fem|seks|syv|otte|ni|ti|elleve|tolv)`;
const numericFractionToken = String.raw`(?:\d+\s+\d+\s*\/\s*\d+|\d+\s*\/\s*\d+|${num})`;

const vagueContainerAfterPattern = /^\s+(bowls?|spoons?|spoonfuls?|tablespoons?|teaspoons?|tbsp|tsp|plates?|mugs?|glasses?|handfuls?|bites?|sips?|skåle?|skefulde?|skeer?)\b/iu;
const genericDemonstrativeAfterPattern = /^\s+(?:of\s+(?:these|those|them)|af\s+dem)\b/iu;

function isVagueCountAfter(after: string, rateStems: ReadonlySet<string>): boolean {
  const container = vagueContainerAfterPattern.exec(after);
  if (container && !rateStems.has(stemNoun(container[1]!))) return true;
  if (genericDemonstrativeAfterPattern.test(after) &&
      (rateStems.has('serving') || rateStems.has('portion'))) return true;
  return false;
}
const nonCountPrefixPattern = /\b(?:at|kl\.?|klokken|meal|måltid|day|dag|item|nr\.?|no\.?|type|vitamin|vit\.?|b|d|k)\s*$/iu;
const nonCountSuffixPattern = /^\s*(?::\d{2}\b|(?:am|pm|o'clock)\b|(?:kcal|calories|cal|kj|kilojoules?|mg|µg|ug|mcg|g|grams?|gram|kg|ml|cl|dl|l|liters?|litres?|%|kr\.?|dkk|eur|usd)\b)/iu;
const packageSizeAfterPattern = new RegExp(`^\\s+(?:[\\p{L}-]+\\s+){0,2}${packageNoun}\\b`, 'iu');

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

function isPluralWord(raw: string): boolean {
  const w = raw.toLowerCase().replace(/\.$/u, '');
  if (w === 'glas' || w === 'kiks' || w === 'æg' || w === 'stk') return false;
  return (w.endsWith('ies') && w.length > 4)
    || (w.endsWith('er') && w.length > 4 && !w.endsWith('liter') && !w.endsWith('bæger') && !w.endsWith('beholder') && !w.endsWith('bær'))
    || (w.endsWith('s') && w.length > 3 && !w.endsWith('ss'));
}

function isCountedDanishItemAfterTo(after: string, rateStems: ReadonlySet<string>): boolean {
  const next = /^\s+([\p{L}]+)\b/u.exec(after)?.[1]?.toLowerCase();
  if (!next) return false;
  if (danishPluralCountedUnit.test(next)) return true;
  return rateStems.has(stemNoun(next)) && next.endsWith('er') && next.length > 4;
}

export function hasUncertainPortion(text: string): boolean {
  return describesEstimate(text) || vaguePortionPattern.test(text);
}

function parseLocaleNumber(raw: string, allowGrouping: boolean): number | null {
  const cleaned = raw.trim();
  if (!/^\d+(?:[.,]\d+)*$/u.test(cleaned)) return null;
  const separators = cleaned.match(/[.,]/gu);
  if (!separators) {
    const value = Number(cleaned);
    return Number.isFinite(value) ? value : null;
  }
  if (separators.length === 1) {
    if (allowGrouping && /^[1-9]\d{0,2}[.,]\d{3}$/u.test(cleaned)) {
      const grouped = Number(cleaned.replace(/[.,]/gu, ''));
      return Number.isFinite(grouped) ? grouped : null;
    }
    const value = Number(cleaned.replace(',', '.'));
    return Number.isFinite(value) ? value : null;
  }
  if (/^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/u.test(cleaned)) {
    const value = Number(cleaned.replace(/\./gu, '').replace(',', '.'));
    return Number.isFinite(value) ? value : null;
  }
  if (/^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/u.test(cleaned)) {
    const value = Number(cleaned.replace(/,/gu, ''));
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

function parseExplicitCountToken(raw: string): number | null {
  const normalized = normalizeWhitespace(raw).toLowerCase();
  if (!normalized) return null;
  for (const [pattern, value] of spokenCompounds) {
    pattern.lastIndex = 0;
    const match = pattern.exec(normalized);
    if (match && match[0] === normalized) return value;
  }
  const mixed = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/u.exec(normalized);
  if (mixed) {
    const denom = Number(mixed[3]);
    return denom > 0 ? Number(mixed[1]) + Number(mixed[2]) / denom : null;
  }
  const frac = /^(\d+)\s*\/\s*(\d+)$/u.exec(normalized);
  if (frac) {
    const denom = Number(frac[2]);
    return denom > 0 ? Number(frac[1]) / denom : null;
  }
  if (normalized === 'to') return null;
  if (Object.hasOwn(cardinalWords, normalized)) return cardinalWords[normalized]!;
  return parseLocaleNumber(normalized, false);
}

function canonicalQuantity(quantity: number, unit: string): { readonly dimension: MassDimension; readonly value: number } | null {
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  switch (unit.toLowerCase()) {
    case 'g': case 'gram': case 'grams': return { dimension: 'g', value: quantity };
    case 'kg': return { dimension: 'g', value: quantity * 1000 };
    case 'ml': return { dimension: 'ml', value: quantity };
    case 'cl': return { dimension: 'ml', value: quantity * 10 };
    case 'dl': return { dimension: 'ml', value: quantity * 100 };
    case 'l': case 'liter': case 'liters': case 'litre': case 'litres': return { dimension: 'ml', value: quantity * 1000 };
    default: return null;
  }
}

function approx(a: number, b: number, tolerance = 0.005): boolean {
  return Math.abs(a - b) <= tolerance;
}

function stemNoun(raw: string): string {
  const lower = raw.toLowerCase().replace(/\.$/u, '');
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('er') && lower.length > 4 && !lower.endsWith('liter')) return lower.slice(0, -2);
  if (lower.endsWith('s') && lower.length > 3) return lower.slice(0, -1);
  return lower;
}

function sameColumnKey(a: ColumnKey, b: ColumnKey): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'mass_vol' && b.kind === 'mass_vol') return a.dimension === b.dimension && approx(a.amount, b.amount, 0.01);
  return approx(a.amount, b.amount, 0.01);
}

function extractColumnKeys(text: string): { readonly key: ColumnKey; readonly start: number; readonly end: number; readonly leading: boolean }[] {
  const found: { readonly key: ColumnKey; readonly start: number; readonly end: number; readonly leading: boolean }[] = [];
  const add = (key: ColumnKey, start: number, end: number, leading: boolean) => {
    if (!found.some(entry => start < entry.end && end > entry.start)) found.push({ key, start, end, leading });
  };
  for (const match of text.matchAll(rateMassPattern)) {
    const qty = parseLocaleNumber(match[1]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, match[2]!);
    if (canon) add({ kind: 'mass_vol', dimension: canon.dimension, amount: canon.value }, match.index!, match.index! + match[0].length, false);
  }
  for (const match of text.matchAll(leadingRateMassPattern)) {
    const qty = parseLocaleNumber(match[1]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, match[2]!);
    if (canon) add({ kind: 'mass_vol', dimension: canon.dimension, amount: canon.value }, match.index!, match.index! + match[0].length, true);
  }
  for (const match of text.matchAll(rateServingCountedPattern)) {
    const qty = parseLocaleNumber(match[1]!, false);
    if (qty !== null && qty > 0) {
      add({ kind: 'serving', amount: qty, noun: match[2]!.toLowerCase() }, match.index!, match.index! + match[0].length, false);
    }
  }
  for (const match of text.matchAll(rateServingSingularPattern)) {
    add({ kind: 'serving', amount: 1, ...(match[1] ? { noun: match[1].toLowerCase() } : {}) }, match.index!, match.index! + match[0].length, false);
  }
  return found.sort((a, b) => a.start - b.start);
}

function splitLabelClauses(text: string): string[] {
  const out: string[] = [];
  const parenPattern = /\(([^()]*)\)/gu;
  let last = 0;
  for (const match of text.matchAll(parenPattern)) {
    const before = text.slice(last, match.index!).trim();
    if (before) out.push(...before.split(/[;|\n]+/u).map(part => part.trim()).filter(Boolean));
    const inside = match[1]!.trim();
    if (inside) out.push(inside);
    last = match.index! + match[0].length;
  }
  const rest = text.slice(last).trim();
  if (rest) out.push(...rest.split(/[;|\n]+/u).map(part => part.trim()).filter(Boolean));
  return out.length ? out : [text];
}

function columnEvidenceText(text: string, target: ColumnKey): string {
  const spans: string[] = [];
  for (const clause of splitLabelClauses(text)) {
    const cols = extractColumnKeys(clause);
    for (let i = 0; i < cols.length; i += 1) {
      const col = cols[i]!;
      if (!sameColumnKey(col.key, target)) continue;
      const span = col.leading
        ? clause.slice(col.start, i + 1 < cols.length ? cols[i + 1]!.start : clause.length)
        : clause.slice(i === 0 ? 0 : cols[i - 1]!.end, col.end);
      if (span.trim()) spans.push(span.trim());
    }
  }
  return spans.length > 0 ? spans.join(' ') : text;
}

function extractEnergies(text: string): EnergyMention[] {
  const pattern = new RegExp(`(?<![\\p{L}\\d.,])(${num})\\s*(${energyUnit})(?![\\p{L}\\d])`, 'giu');
  const out: EnergyMention[] = [];
  for (const match of text.matchAll(pattern)) {
    const rawUnit = match[2]!.toLowerCase();
    const unit: 'kcal' | 'kj' = rawUnit.startsWith('kj') || rawUnit.startsWith('kilojoule') ? 'kj' : 'kcal';
    const value = parseLocaleNumber(match[1]!, true);
    if (value !== null) out.push({ value, unit });
  }
  return out;
}

function extractMacros(text: string): Record<keyof Omit<LabelNutrients, 'energyKcal'>, number[]> {
  const result: Record<keyof Omit<LabelNutrients, 'energyKcal'>, number[]> = {
    proteinGrams: [], carbohydratesGrams: [], fatGrams: [], fiberGrams: [],
  };
  for (const [key, pattern] of macroPatterns) {
    for (const match of text.matchAll(pattern)) {
      const value = parseLocaleNumber(match[1] ?? match[2]!, false);
      if (value !== null) result[key].push(value);
    }
  }
  return result;
}

function stripRateDenominatorsAndMacros(text: string): string {
  let cleaned = text;
  for (const pattern of rateWordToStrip) cleaned = cleaned.replace(pattern, ' ');
  for (const [, pattern] of macroPatterns) cleaned = cleaned.replace(pattern, ' ');
  cleaned = cleaned.replace(otherNutrientMassPattern, ' ');
  return cleaned;
}

function extractPositiveMassVol(nonRateText: string): MassVolEvidence[] {
  const found: MassVolEvidence[] = [];
  const used: Array<readonly [number, number]> = [];
  const overlaps = (start: number, end: number) => used.some(([a, b]) => start < b && end > a);

  const multiplied = new RegExp(`(?<![\\p{L}\\d])(${num})\\s*[x×]\\s*(${num})\\s*(${massUnit})(?![\\p{L}\\d])`, 'giu');
  for (const match of nonRateText.matchAll(multiplied)) {
    const count = parseLocaleNumber(match[1]!, false);
    const qty = parseLocaleNumber(match[2]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, match[3]!);
    if (count !== null && count > 0 && canon) {
      used.push([match.index!, match.index! + match[0].length]);
      found.push({ dimension: canon.dimension, value: canon.value, perItem: true, explicitCount: count });
    }
  }

  const perItem = new RegExp(`(?<![\\p{L}\\d])(${num})\\s*(${massUnit})\\s+(?:each|hver|apiece|a\\s+piece|stk\\.?|stykket)(?![\\p{L}\\d])`, 'giu');
  for (const match of nonRateText.matchAll(perItem)) {
    if (overlaps(match.index!, match.index! + match[0].length)) continue;
    const qty = parseLocaleNumber(match[1]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, match[2]!);
    if (canon) {
      used.push([match.index!, match.index! + match[0].length]);
      found.push({ dimension: canon.dimension, value: canon.value, perItem: true });
    }
  }

  const direct = new RegExp(`(?<![\\p{L}\\d.,])(${num})\\s*(${massUnit})(?![\\p{L}\\d])`, 'giu');
  for (const match of nonRateText.matchAll(direct)) {
    const start = match.index!;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    const before = nonRateText.slice(Math.max(0, start - 16), start);
    const after = nonRateText.slice(end, Math.min(nonRateText.length, end + 36));
    const describedPackage = /\b(?:a|an|the|this|that|en|et|den|det|denne|dette)\s+$/iu.test(before) && packageSizeAfterPattern.test(after);
    const qty = parseLocaleNumber(match[1]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, match[2]!);
    if (canon) {
      used.push([start, end]);
      found.push({ dimension: canon.dimension, value: canon.value, perItem: false, ...(describedPackage ? { describedPackage: true } : {}) });
    }
  }
  return found;
}

function extractPositiveItemCounts(
  nonRateText: string,
  rateNouns: readonly string[] = [],
  singleUnitRateNoun = false,
): number[] {
  const counts: number[] = [];
  const used: Array<readonly [number, number]> = [];
  const overlaps = (start: number, end: number) => used.some(([a, b]) => start < b && end > a);
  const push = (value: number, start: number, end: number) => {
    if (Number.isFinite(value) && value > 0 && !overlaps(start, end)) {
      used.push([start, end]);
      counts.push(value);
    }
  };

  const stems = new Set(rateNouns.map(stemNoun));

  for (const [pattern, value] of spokenCompounds) {
    pattern.lastIndex = 0;
    for (const match of nonRateText.matchAll(pattern)) {
      const after = nonRateText.slice(match.index! + match[0].length, Math.min(nonRateText.length, match.index! + match[0].length + 24));
      if (isVagueCountAfter(after, stems)) continue;
      push(value, match.index!, match.index! + match[0].length);
    }
  }

  const numericPattern = new RegExp(`(?<![\\p{L}\\d.,/-])(${numericFractionToken})(?![\\p{L}\\d.,/-])`, 'gu');
  for (const match of nonRateText.matchAll(numericPattern)) {
    const start = match.index!;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    const before = nonRateText.slice(Math.max(0, start - 20), start);
    const after = nonRateText.slice(end, Math.min(nonRateText.length, end + 24));
    if (/#\s*$/u.test(before) || nonCountPrefixPattern.test(before) || nonCountSuffixPattern.test(after)) continue;
    if (isVagueCountAfter(after, stems)) continue;
    if (/^\s*-\d{2}-\d{2}\b/u.test(after) || /\b\d{4}-\d{2}-$/u.test(before)) continue;
    const value = parseExplicitCountToken(match[1]!);
    if (value !== null) push(value, start, end);
  }

  const cardinalPattern = new RegExp(`\\b(${cardinalToken})\\b`, 'giu');
  for (const match of nonRateText.matchAll(cardinalPattern)) {
    const start = match.index!;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    const after = nonRateText.slice(end, Math.min(nonRateText.length, end + 24));
    if (isVagueCountAfter(after, stems)) continue;
    const raw = match[1]!.toLowerCase();
    const value = raw === 'to'
      ? (isCountedDanishItemAfterTo(after, stems) ? 2 : null)
      : parseExplicitCountToken(raw);
    if (value !== null) push(value, start, end);
  }

  if (counts.length === 0 && rateNouns.length > 0) {
    const articleWindow = /\b(?:a|an|en|et)\s+([\p{L}\d-]+(?:\s+[\p{L}\d-]+){0,3})/giu;
    for (const match of nonRateText.matchAll(articleWindow)) {
      const before = nonRateText.slice(Math.max(0, match.index! - 12), match.index!);
      if (/\b(?:for|as|til|som)\s*$/iu.test(before)) continue;
      const headWords: string[] = [];
      for (const word of match[1]!.split(/\s+/u)) {
        if (articlePhraseBreak.has(word.toLowerCase())) break;
        headWords.push(word);
      }
      if (headWords.some(word => !isPluralWord(word) && stems.has(stemNoun(word)))) {
        push(1, match.index!, match.index! + match[0].length);
      }
    }
    if (counts.length === 0 && singleUnitRateNoun) {
      const sizedSingle = new RegExp(`(?<![\\p{L}\\d.,])${num}\\s*${massUnit}\\s+([\\p{L}]+)\\b`, 'giu');
      for (const match of nonRateText.matchAll(sizedSingle)) {
        if (!isPluralWord(match[1]!) && stems.has(stemNoun(match[1]!))) push(1, match.index!, match.index! + match[0].length);
      }
    }
  }
  return counts;
}

function extractExplicitServingPhrase(text: string): number[] {
  const out: number[] = [];
  const pattern = new RegExp(
    `(?<![\\p{L}\\d])(${spokenFractionPrefix}|${numericFractionToken}|${cardinalToken}|a|an|en|et)\\s+(${servingNoun})\\b`,
    'giu',
  );
  for (const match of text.matchAll(pattern)) {
    const token = normalizeWhitespace(match[1]!).toLowerCase();
    const noun = match[2]!.toLowerCase();
    if (token === 'a' || token === 'an' || token === 'en' || token === 'et') {
      if (!isPluralWord(noun)) out.push(1);
    } else if (token === 'to') {
      if (danishPluralCountedUnit.test(noun)) out.push(2);
    } else {
      const parsed = parseExplicitCountToken(token);
      if (parsed !== null && parsed > 0) out.push(parsed);
    }
  }
  return out;
}

function extractExplicitPackagePhrase(text: string): number[] {
  const out: number[] = [];
  if (wholePackPattern.test(text)) out.push(1);
  // Bare indefinite articles ("a tub", "a bottle", "en bøtte") never prove whole-pack consumption.
  const counted = new RegExp(
    `(?<![\\p{L}\\d])(${spokenFractionPrefix}|${numericFractionToken}|${cardinalToken})\\s+(?:(?:of\\s+)?(?:the|this|that|a|an|en|et)\\s+)?(${packageNoun})\\b`,
    'giu',
  );
  for (const match of text.matchAll(counted)) {
    const token = normalizeWhitespace(match[1]!).toLowerCase();
    const noun = match[2]!.toLowerCase();
    const parsed = token === 'to'
      ? (danishPluralCountedUnit.test(noun) ? 2 : null)
      : parseExplicitCountToken(token);
    if (parsed !== null && parsed > 0 && !out.some(existing => approx(existing, parsed))) out.push(parsed);
  }
  const fractionOfItem = new RegExp(
    `(?<![\\p{L}\\d])(${spokenFractionPrefix}|\\d+\\s*\\/\\s*\\d+)\\s+(?:of\\s+)?(?:it|this|that|det|den)\\b|\\bhalvdelen\\b`,
    'giu',
  );
  for (const match of text.matchAll(fractionOfItem)) {
    const parsed = match[1] ? parseExplicitCountToken(match[1]) : 0.5;
    if (parsed !== null && parsed > 0 && parsed < 1 && !out.some(existing => approx(existing, parsed))) out.push(parsed);
  }
  return out;
}

function extractPhotoPortionEvidence(text: string, allowDescribedPackage = false): PhotoPortionEvidence {
  const nonRate = stripRateDenominatorsAndMacros(text);
  const allMasses = extractPositiveMassVol(nonRate);
  const explicitMasses = allMasses.filter(item => !item.describedPackage);
  const masses = explicitMasses.length > 0
    ? explicitMasses
    : (allowDescribedPackage && !text.includes('?') &&
       !/\b(?:bought|buy|købte|købe|what|hvad|it'?s|this\s+is|that'?s|det\s+er)\b/iu.test(nonRate)
       ? allMasses
       : []);
  if (masses.length > 0) {
    const distinct = masses.filter((item, index) =>
      masses.findIndex(other => other.dimension === item.dimension && approx(other.value, item.value, 0.01) && other.perItem === item.perItem) === index,
    );
    if (distinct.length > 1) return { kind: 'conflict' };
    const entry = distinct[0]!;
    if (entry.perItem) {
      const counts = entry.explicitCount !== undefined
        ? [entry.explicitCount]
        : extractPositiveItemCounts(nonRate.replace(new RegExp(`(?<![\\p{L}\\d])${num}\\s*${massUnit}`, 'giu'), ' '));
      if (counts.length !== 1) return { kind: 'conflict' };
      return { kind: 'mass_vol', dimension: entry.dimension, total: entry.value * counts[0]!, perItemValue: entry.value, itemCount: counts[0]! };
    }
    return { kind: 'mass_vol', dimension: entry.dimension, total: entry.value };
  }
  const servings = extractExplicitServingPhrase(nonRate);
  if (servings.length > 1) return { kind: 'conflict' };
  if (servings.length === 1) return { kind: 'serving', count: servings[0]! };

  const packages = extractExplicitPackagePhrase(nonRate);
  if (packages.length > 1) return { kind: 'conflict' };
  if (packages.length === 1) return { kind: 'package', count: packages[0]! };

  return { kind: 'none' };
}

export function hasExplicitExactPortion(text: string): boolean {
  if (!text.trim() || hasUncertainPortion(text)) return false;
  const evidence = extractPhotoPortionEvidence(text);
  return evidence.kind === 'mass_vol' || evidence.kind === 'serving' || evidence.kind === 'package';
}

function quoteAppearsIn(quote: string, nonRateText: string): boolean {
  const q = normalizeWhitespace(quote).toLowerCase();
  const hay = normalizeWhitespace(nonRateText).toLowerCase();
  if (!q || !hay) return false;
  let index = hay.indexOf(q);
  while (index !== -1) {
    const before = index > 0 ? hay[index - 1]! : ' ';
    const after = index + q.length < hay.length ? hay[index + q.length]! : ' ';
    if (!/[\p{L}\d]/u.test(before) && !/[\p{L}\d]/u.test(after)) return true;
    index = hay.indexOf(q, index + 1);
  }
  return false;
}

function basisColumnKey(basis: LabelBasis): ColumnKey | null {
  if (basis.kind === 'per_100g') return { kind: 'mass_vol', dimension: 'g', amount: 100 };
  if (basis.kind === 'per_100ml') return { kind: 'mass_vol', dimension: 'ml', amount: 100 };
  if (basis.kind === 'per_amount') {
    if (basis.basisQuantity === undefined || !basis.basisUnit || basis.basisUnit === 'serving') return null;
    const canon = canonicalQuantity(basis.basisQuantity, basis.basisUnit);
    return canon ? { kind: 'mass_vol', dimension: canon.dimension, amount: canon.value } : null;
  }
  if (basis.kind === 'per_serving') return { kind: 'serving', amount: basis.basisQuantity ?? 1 };
  return null;
}

function verifyNutrientsAtScale(
  proposed: LabelNutrients,
  column: { readonly energyKcal: number; readonly proteinGrams?: number | null; readonly carbohydratesGrams?: number | null; readonly fatGrams?: number | null; readonly fiberGrams?: number | null },
  scale: number,
  toleranceKcal = 1.5,
): boolean {
  if (!Number.isFinite(scale) || scale <= 0) return false;
  if (Math.abs(proposed.energyKcal - column.energyKcal * scale) > toleranceKcal) return false;
  const fields: ReadonlyArray<keyof Omit<LabelNutrients, 'energyKcal'>> = [
    'proteinGrams', 'carbohydratesGrams', 'fatGrams', 'fiberGrams',
  ];
  for (const field of fields) {
    const proposedValue = proposed[field];
    if (proposedValue == null) continue;
    const columnValue = column[field];
    if (columnValue == null || Math.abs(proposedValue - columnValue * scale) > 0.35) return false;
  }
  return true;
}

function verifyBasisAgainstColumn(
  basis: LabelBasis,
  column: { readonly energyKcal: number; readonly energyKj?: number | null; readonly proteinGrams?: number | null; readonly carbohydratesGrams?: number | null; readonly fatGrams?: number | null; readonly fiberGrams?: number | null },
): boolean {
  if (basis.energyUnit === 'kj') {
    const expectedKj = column.energyKj ?? column.energyKcal * kjPerKcal;
    if (Math.abs(basis.energy - expectedKj) > 5) return false;
  } else if (Math.abs(basis.energy - column.energyKcal) > 0.5) {
    return false;
  }
  const fields: ReadonlyArray<keyof Omit<LabelNutrients, 'energyKcal'>> = [
    'proteinGrams', 'carbohydratesGrams', 'fatGrams', 'fiberGrams',
  ];
  for (const field of fields) {
    const bv = basis[field];
    if (bv == null) continue;
    const cv = column[field];
    if (cv == null || Math.abs(bv - cv) > 0.25) return false;
  }
  return true;
}

export function groundedLabelNutrients(
  sourceText: string,
  nutrients: LabelNutrients,
  basis?: LabelBasis,
): boolean {
  if (!sourceText.trim() || hasUncertainPortion(sourceText)) return false;
  const columns = extractColumnKeys(sourceText);
  const nonRate = stripRateDenominatorsAndMacros(sourceText);

  if (basis?.portionQuote !== undefined && !quoteAppearsIn(basis.portionQuote, nonRate)) return false;

  // Category 1: Exact total stated directly by owner (no rate column in owner text).
  if (columns.length === 0) {
    if (basis && basis.kind !== 'total') return false;
    const energies = extractEnergies(sourceText);
    const macros = extractMacros(sourceText);
    const matchesEnergy = energies.some(entry => {
      const kcal = entry.unit === 'kj' ? entry.value / kjPerKcal : entry.value;
      return Math.abs(nutrients.energyKcal - kcal) <= (entry.unit === 'kj' ? 1.5 : 0.5) &&
        (!basis || (basis.energyUnit === entry.unit && approx(basis.energy, entry.value, 0.5)));
    });
    if (!matchesEnergy) return false;
    for (const [field] of macroPatterns) {
      const proposed = nutrients[field];
      if (proposed == null) continue;
      if (!macros[field].some(v => Math.abs(proposed - v) <= 0.25)) return false;
    }
    return true;
  }

  // Category 2: Rate column present — require verified column + explicit positive consumed portion.
  const targetKey = basis ? basisColumnKey(basis) : columns.length === 1 ? columns[0]!.key : null;
  if (!targetKey) return false;
  const matchedColumns = columns.filter(entry => sameColumnKey(entry.key, targetKey));
  if (matchedColumns.length === 0) return false;

  const evidence = columnEvidenceText(sourceText, targetKey);
  const energies = extractEnergies(evidence);
  const macros = extractMacros(evidence);

  let basisEnergyKcal: number;
  if (basis) {
    const matchedEnergy = energies.find(entry => entry.unit === basis.energyUnit && approx(entry.value, basis.energy, 0.5));
    if (!matchedEnergy) return false;
    basisEnergyKcal = matchedEnergy.unit === 'kj' ? matchedEnergy.value / kjPerKcal : matchedEnergy.value;
    for (const [field] of macroPatterns) {
      const bv = basis[field];
      if (bv != null && !macros[field].some(v => Math.abs(bv - v) <= 0.25)) return false;
    }
  } else {
    if (energies.length !== 1) return false;
    basisEnergyKcal = energies[0]!.unit === 'kj' ? energies[0]!.value / kjPerKcal : energies[0]!.value;
  }

  const columnValues = {
    energyKcal: basisEnergyKcal,
    proteinGrams: basis?.proteinGrams ?? (macros.proteinGrams.length === 1 ? macros.proteinGrams[0]! : null),
    carbohydratesGrams: basis?.carbohydratesGrams ?? (macros.carbohydratesGrams.length === 1 ? macros.carbohydratesGrams[0]! : null),
    fatGrams: basis?.fatGrams ?? (macros.fatGrams.length === 1 ? macros.fatGrams[0]! : null),
    fiberGrams: basis?.fiberGrams ?? (macros.fiberGrams.length === 1 ? macros.fiberGrams[0]! : null),
  };

  if (targetKey.kind === 'mass_vol') {
    const portionEvidence = extractPhotoPortionEvidence(sourceText, true);
    if (portionEvidence.kind !== 'mass_vol' || portionEvidence.dimension !== targetKey.dimension) return false;
    if (basis?.portionQuote !== undefined) {
      const quoted = extractPhotoPortionEvidence(basis.portionQuote, true);
      if (quoted.kind !== 'mass_vol' || quoted.dimension !== targetKey.dimension || !approx(quoted.total, portionEvidence.total, 0.05)) return false;
    }
    if (basis?.consumedQuantity !== undefined) {
      if (!basis.consumedUnit || basis.consumedUnit === 'serving' || basis.consumedUnit === 'package') return false;
      const canon = canonicalQuantity(basis.consumedQuantity, basis.consumedUnit);
      if (!canon || canon.dimension !== targetKey.dimension) return false;
      if (!approx(canon.value * (basis.itemCount ?? 1), portionEvidence.total, 0.05)) return false;
    }
    return verifyNutrientsAtScale(nutrients, columnValues, portionEvidence.total / targetKey.amount);
  }

  const rateNouns = matchedColumns
    .map(entry => (entry.key.kind === 'serving' ? entry.key.noun : undefined))
    .filter((noun): noun is string => Boolean(noun));
  const singleUnitRateNoun = approx(targetKey.amount, 1) && rateNouns.length > 0;
  const counts = extractPositiveItemCounts(nonRate, rateNouns, singleUnitRateNoun);
  if (counts.length !== 1) return false;
  const consumedCount = counts[0]!;
  if (basis?.portionQuote !== undefined) {
    const quotedCounts = extractPositiveItemCounts(basis.portionQuote, rateNouns, singleUnitRateNoun);
    if (quotedCounts.length !== 1 || !approx(quotedCounts[0]!, consumedCount)) return false;
  }
  if (basis?.consumedQuantity !== undefined) {
    if (basis.consumedUnit && basis.consumedUnit !== 'serving' && basis.consumedUnit !== 'package') return false;
    if (!approx(basis.consumedQuantity * (basis.itemCount ?? 1), consumedCount)) return false;
  }
  return verifyNutrientsAtScale(nutrients, columnValues, consumedCount / targetKey.amount);
}

function photoColumnKey(column: PhotoLabelColumn): ColumnKey | null {
  if (column.basisKind === 'per_100g') return { kind: 'mass_vol', dimension: 'g', amount: 100 };
  if (column.basisKind === 'per_100ml') return { kind: 'mass_vol', dimension: 'ml', amount: 100 };
  if (column.basisKind === 'per_amount') {
    if (column.basisQuantity === null || column.basisUnit === 'serving') return null;
    const canon = canonicalQuantity(column.basisQuantity, column.basisUnit);
    return canon ? { kind: 'mass_vol', dimension: canon.dimension, amount: canon.value } : null;
  }
  return { kind: 'serving', amount: 1 };
}

function photoColumnNutrients(column: PhotoLabelColumn) {
  const energyKcal = column.energyUnit === 'kj' ? column.energyValue / kjPerKcal : column.energyValue;
  return {
    energyKcal,
    energyKj: column.energyUnit === 'kj' ? column.energyValue : null,
    proteinGrams: column.proteinGrams,
    carbohydratesGrams: column.carbohydratesGrams,
    fatGrams: column.fatGrams,
    fiberGrams: column.fiberGrams,
  };
}

function photoCanonicalQuantity(quantity: number | null, unit: string | null): { readonly dimension: MassDimension; readonly value: number } | null {
  if (quantity === null || !unit) return null;
  return canonicalQuantity(quantity, unit);
}

function isEvidencedSingleUnit(facts: NutritionLabelPhotoFacts): boolean {
  if (facts.servingsPerPackage !== null) return approx(facts.servingsPerPackage, 1, 0.05);
  const pkg = photoCanonicalQuantity(facts.packageQuantity, facts.packageUnit);
  const srv = photoCanonicalQuantity(facts.servingQuantity, facts.servingUnit);
  return pkg !== null && srv !== null && pkg.dimension === srv.dimension && approx(pkg.value, srv.value, Math.max(1, pkg.value * 0.02));
}

function parseBasisRequestedPortion(
  basis: LabelBasis | undefined,
): { readonly kind: 'mass_vol'; readonly dimension: MassDimension; readonly total: number; readonly itemCount?: number }
  | { readonly kind: 'serving' | 'package'; readonly count: number }
  | null
  | 'invalid' {
  if (!basis || basis.consumedQuantity === undefined) return null;
  const unit = basis.consumedUnit;
  if (!unit) return 'invalid';
  if (unit === 'serving' || unit === 'package') {
    return { kind: unit, count: basis.consumedQuantity * (basis.itemCount ?? 1) };
  }
  const canon = canonicalQuantity(basis.consumedQuantity, unit);
  if (!canon) return 'invalid';
  return {
    kind: 'mass_vol',
    dimension: canon.dimension,
    total: canon.value * (basis.itemCount ?? 1),
    ...(basis.itemCount !== undefined ? { itemCount: basis.itemCount } : {}),
  };
}

function resolvePhotoScale(
  facts: NutritionLabelPhotoFacts,
  columnKey: ColumnKey,
  evidence: PhotoPortionEvidence,
  requested: ReturnType<typeof parseBasisRequestedPortion>,
): { readonly kind: 'scale'; readonly scale: number } | { readonly kind: 'missing_portion' | 'mismatch' } {
  if (requested === 'invalid' || evidence.kind === 'conflict') return { kind: 'mismatch' };
  const pkg = photoCanonicalQuantity(facts.packageQuantity, facts.packageUnit);
  const srv = photoCanonicalQuantity(facts.servingQuantity, facts.servingUnit);
  const singleUnit = isEvidencedSingleUnit(facts);

  if (evidence.kind === 'none') {
    if (!singleUnit) return { kind: 'missing_portion' };
    if (requested) {
      if (requested.kind === 'mass_vol') {
        if (!pkg || pkg.dimension !== requested.dimension || !approx(requested.total, pkg.value, 0.5)) return { kind: 'mismatch' };
      } else if (!approx(requested.count, 1)) {
        return { kind: 'mismatch' };
      }
    }
    if (columnKey.kind === 'serving') return { kind: 'scale', scale: 1 / columnKey.amount };
    if (!pkg || pkg.dimension !== columnKey.dimension) return { kind: 'missing_portion' };
    return { kind: 'scale', scale: pkg.value / columnKey.amount };
  }

  if (evidence.kind === 'mass_vol') {
    if (requested) {
      if (requested.kind === 'mass_vol') {
        if (requested.dimension !== evidence.dimension || !approx(requested.total, evidence.total, 0.5)) return { kind: 'mismatch' };
        if (evidence.itemCount !== undefined && requested.itemCount !== undefined && !approx(requested.itemCount, evidence.itemCount)) return { kind: 'mismatch' };
      } else if (requested.kind === 'serving') {
        if (!srv || srv.dimension !== evidence.dimension || !approx(srv.value * requested.count, evidence.total, 0.5)) return { kind: 'mismatch' };
      } else {
        if (!pkg || pkg.dimension !== evidence.dimension || !approx(pkg.value * requested.count, evidence.total, 0.5)) return { kind: 'mismatch' };
      }
    }
    if (columnKey.kind === 'mass_vol') {
      if (columnKey.dimension !== evidence.dimension) return { kind: 'mismatch' };
      return { kind: 'scale', scale: evidence.total / columnKey.amount };
    }
    if (!srv || srv.dimension !== evidence.dimension) return { kind: 'mismatch' };
    return { kind: 'scale', scale: evidence.total / (srv.value * columnKey.amount) };
  }

  if (evidence.kind === 'serving') {
    const servingTotal = srv ? { dimension: srv.dimension, total: srv.value * evidence.count } : null;
    if (requested) {
      if (requested.kind === 'serving') {
        if (!approx(requested.count, evidence.count)) return { kind: 'mismatch' };
      } else if (requested.kind === 'mass_vol') {
        if (!servingTotal || requested.dimension !== servingTotal.dimension || !approx(requested.total, servingTotal.total, 0.5)) return { kind: 'mismatch' };
      } else {
        return { kind: 'mismatch' };
      }
    }
    if (columnKey.kind === 'serving') return { kind: 'scale', scale: evidence.count / columnKey.amount };
    if (!servingTotal || servingTotal.dimension !== columnKey.dimension) return { kind: 'missing_portion' };
    return { kind: 'scale', scale: servingTotal.total / columnKey.amount };
  }

  const pkgTotal = pkg ? { dimension: pkg.dimension, total: pkg.value * evidence.count } : null;
  const pkgServings = facts.servingsPerPackage !== null ? facts.servingsPerPackage * evidence.count : (singleUnit ? evidence.count : null);
  if (requested) {
    if (requested.kind === 'package') {
      if (!approx(requested.count, evidence.count)) return { kind: 'mismatch' };
    } else if (requested.kind === 'mass_vol') {
      if (!pkgTotal || requested.dimension !== pkgTotal.dimension || !approx(requested.total, pkgTotal.total, 0.5)) return { kind: 'mismatch' };
    } else {
      if (pkgServings === null || !approx(requested.count, pkgServings, 0.05)) return { kind: 'mismatch' };
    }
  }
  if (columnKey.kind === 'mass_vol') {
    if (!pkgTotal || pkgTotal.dimension !== columnKey.dimension) return { kind: 'missing_portion' };
    return { kind: 'scale', scale: pkgTotal.total / columnKey.amount };
  }
  if (pkgServings === null) return { kind: 'missing_portion' };
  return { kind: 'scale', scale: pkgServings / columnKey.amount };
}

export function productMatchesMealName(productName: string | null, mealName: string): boolean {
  if (!productName) return true;
  const words = (text: string) => new Set(
    (text.toLowerCase().match(/[\p{L}\d]{2,}/gu) ?? []).filter(w => !['the', 'and', 'with', 'med', 'den', 'det', 'van', 'natural', 'original'].includes(w)),
  );
  const productWords = words(productName);
  const mealWords = words(mealName);
  if (productWords.size === 0 || mealWords.size === 0) return true;
  for (const word of productWords) {
    if (mealWords.has(word)) return true;
  }
  return false;
}

export function evaluatePhotoLabelNutrients(
  facts: NutritionLabelPhotoFacts,
  effectivePortionText: string,
  mealName: string,
  nutrients: LabelNutrients,
  basis?: LabelBasis,
): PhotoLabelMatch {
  if (facts.columns.length === 0) return 'mismatch';
  if (effectivePortionText.trim() && hasUncertainPortion(effectivePortionText)) return 'mismatch';
  if (!productMatchesMealName(facts.productName, mealName)) return 'mismatch';

  const evidence = effectivePortionText.trim()
    ? extractPhotoPortionEvidence(effectivePortionText)
    : { kind: 'none' as const };
  if (evidence.kind === 'conflict') return 'mismatch';
  if (evidence.kind === 'none' && !isEvidencedSingleUnit(facts)) return 'missing_portion';

  if (basis?.portionQuote !== undefined) {
    const nonRate = stripRateDenominatorsAndMacros(effectivePortionText);
    if (!quoteAppearsIn(basis.portionQuote, nonRate)) return 'mismatch';
    const quoted = extractPhotoPortionEvidence(basis.portionQuote);
    if (quoted.kind !== evidence.kind) return 'mismatch';
    if (quoted.kind === 'mass_vol' && evidence.kind === 'mass_vol' &&
        (quoted.dimension !== evidence.dimension || !approx(quoted.total, evidence.total, 0.05))) return 'mismatch';
    if ((quoted.kind === 'serving' || quoted.kind === 'package') && quoted.kind === evidence.kind &&
        !approx(quoted.count, evidence.count)) return 'mismatch';
  }

  const requested = parseBasisRequestedPortion(basis);
  if (requested === 'invalid') return 'mismatch';
  const targetKey = basis && basis.kind !== 'total' ? basisColumnKey(basis) : null;
  let sawMissingPortion = false;

  for (const column of facts.columns) {
    const colKey = photoColumnKey(column);
    if (!colKey) continue;
    if (targetKey && !sameColumnKey(colKey, targetKey)) continue;
    const colValues = photoColumnNutrients(column);
    if (basis && basis.kind !== 'total' && !verifyBasisAgainstColumn(basis, colValues)) continue;
    const resolved = resolvePhotoScale(facts, colKey, evidence, requested);
    if (resolved.kind === 'missing_portion') {
      sawMissingPortion = true;
      continue;
    }
    if (resolved.kind !== 'scale') continue;
    if (verifyNutrientsAtScale(nutrients, colValues, resolved.scale, 1.5)) return 'matched';
  }
  return sawMissingPortion ? 'missing_portion' : 'mismatch';
}
