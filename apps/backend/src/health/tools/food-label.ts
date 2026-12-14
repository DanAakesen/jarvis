import { describesEstimate } from '../nutrition/intent.js';

export interface LabelNutrients {
  readonly energyKcal: number;
  readonly proteinGrams?: number | null | undefined;
  readonly carbohydratesGrams?: number | null | undefined;
  readonly fatGrams?: number | null | undefined;
  readonly fiberGrams?: number | null | undefined;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

interface EnergyMeasurement extends Span {
  readonly value: number;
  readonly unit: 'kcal' | 'kJ';
}

interface MacroMeasurement extends Span {
  readonly value: number;
}

interface QuantityBasis extends Span {
  readonly dimension: 'g' | 'ml';
  readonly value: number;
}

export const energyTextPattern = /\d\s*(?:kcal|calories|kalorier|kJ)\b/iu;

const macroKeywords = {
  proteinGrams: 'protein',
  carbohydratesGrams: 'carbs|carbohydrates|kulhydrat|kulhydrater',
  fatGrams: 'fat|fedt',
  fiberGrams: 'fiber|fibre|kostfibre',
} as const;

const allMacroNames = [
  ...Object.values(macroKeywords),
  'sugars?', 'sukker', 'salt', 'sodium', 'natrium',
  'saturated(?:\\s+fat)?', 'mætte(?:t|de)(?:\\s+fedtsyrer)?',
].join('|');

const rateQualifierPattern = /\b(?:per|pr\.?|each|hver|stk\.?)\b/iu;
const perItemQualifierPattern = /\b(?:each|hver|stk\.?)\b/iu;
const danishCuePattern = /[æøå]|\b(?:jeg|fik|spiste|drak|til|på|og|pr\.?|hver|stk|halv(?:anden|delen)?|kvart|kalorier|kulhydrat(?:er)?|fedt|kostfibre|maddagbog|morgenmad|frokost|aftensmad)\b/iu;

const fractionWords: Readonly<Record<string, number>> = {
  '½': 0.5, '¼': 0.25, '¾': 0.75,
  half: 0.5, halv: 0.5, halvdelen: 0.5,
  quarter: 0.25, kvart: 0.25,
  halvanden: 1.5,
};

const commonCountWords: Readonly<Record<string, number>> = {
  ...fractionWords,
  one: 1, én: 1, ét: 1,
  two: 2,
  three: 3, tre: 3,
  four: 4,
  five: 5, fem: 5,
  six: 6, seks: 6,
  seven: 7, syv: 7,
  eight: 8, otte: 8,
  nine: 9, ni: 9,
  ten: 10, ti: 10,
};

// "to" and "fire" collide with English words, so only interpret them as Danish cardinals in Danish text.
const danishOnlyCountWords: Readonly<Record<string, number>> = { to: 2, fire: 4 };

const kjPerKcal = 4.184;

function normalizeNumericText(text: string): string {
  return text
    .replace(/(?<!\d)(\d{1,2})[.,](\d{3})(?=\s*(?:kcal|calories|kalorier|kJ)\b)/giu, '$1$2')
    .replace(/(\d),(?=\d{1,2}(?!\d))/gu, '$1.');
}

function maskSpans(text: string, spans: readonly Span[]): string {
  if (spans.length === 0) return text;
  const chars = Array.from(text);
  for (const { start, end } of spans) {
    for (let i = Math.max(0, start); i < Math.min(chars.length, end); i++) chars[i] = ' ';
  }
  return chars.join('');
}

function collectSpans(text: string, pattern: RegExp): Span[] {
  return Array.from(text.matchAll(pattern))
    .map(match => ({ start: match.index!, end: match.index! + match[0].length }));
}

function maskDatesAndTimes(text: string): string {
  const spans = [
    ...collectSpans(text, /\b\d{4}-\d{2}-\d{2}\b/gu),
    ...collectSpans(text, /\b\d{1,2}\.\s*(?:jan|feb|mar|apr|maj|may|jun|jul|aug|sep|okt|oct|nov|dec)\p{L}*/giu),
    ...collectSpans(text, /\b(?:at|kl\.?|klokken)\s+(?:[01]?\d|2[0-3])(?:[:.](?:[0-5]\d))?(?:\s*[ap]\.?m\.?)?(?=$|[^\p{L}\d])/giu),
    ...collectSpans(text, /\b(?:at|kl\.?|klokken)\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|en|et|én|ét|to|tre|fire|fem|seks|syv|otte|ni|ti|elleve|tolv)(?=$|[^\p{L}])/giu),
    ...collectSpans(text, /\b(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[ap]\.?m\.?)?(?=$|[^\p{L}\d])/giu),
  ];
  return maskSpans(text, spans);
}

function toCanonicalQuantity(value: number, unit: string): { dimension: 'g' | 'ml'; value: number } {
  const lower = unit.toLowerCase();
  if (lower === 'kg') return { dimension: 'g', value: value * 1000 };
  if (lower === 'g' || lower === 'gram' || lower === 'grams') return { dimension: 'g', value };
  if (lower === 'cl') return { dimension: 'ml', value: value * 10 };
  if (lower === 'dl') return { dimension: 'ml', value: value * 100 };
  if (lower === 'l' || lower === 'liter' || lower === 'liters' || lower === 'litre' || lower === 'litres') {
    return { dimension: 'ml', value: value * 1000 };
  }
  return { dimension: 'ml', value };
}

function extractEnergies(normalized: string): { energies: EnergyMeasurement[]; spans: Span[] } {
  const kcalMatches: EnergyMeasurement[] = Array.from(
    normalized.matchAll(/(?<![\d.])(\d{1,5}(?:\.\d{1,2})?)\s*(?:kcal|calories|kalorier)\b/giu),
  ).map(match => ({
    value: Number(match[1]), unit: 'kcal', start: match.index!, end: match.index! + match[0].length,
  }));
  const kjMatches: EnergyMeasurement[] = Array.from(
    normalized.matchAll(/(?<![\d.])(\d{1,6}(?:\.\d{1,2})?)\s*kJ\b/giu),
  ).map(match => ({
    value: Number(match[1]), unit: 'kJ', start: match.index!, end: match.index! + match[0].length,
  }));
  const spans = [...kcalMatches, ...kjMatches];
  if (kcalMatches.length > 0 && kjMatches.length === kcalMatches.length &&
      kcalMatches.every((kcal, i) => Math.abs(kjMatches[i]!.value / kjPerKcal - kcal.value) <= Math.max(2, kcal.value * 0.02))) {
    return { energies: kcalMatches, spans };
  }
  return {
    energies: [...kcalMatches, ...kjMatches].sort((a, b) => a.start - b.start),
    spans,
  };
}

function extractMacroValues(normalized: string, names: string): MacroMeasurement[] {
  const named = Array.from(normalized.matchAll(
    new RegExp(`(?:^|[^\\p{L}])(?:${names})\\s*[:=]?\\s*(\\d{1,5}(?:\\.\\d{1,2})?)\\s*(?:g|grams?)(?=$|[^\\p{L}])`, 'giu'),
  )).map(match => ({ value: Number(match[1]), start: match.index!, end: match.index! + match[0].length }));
  const measured = Array.from(normalized.matchAll(
    new RegExp(`(?<![\\d.])(\\d{1,5}(?:\\.\\d{1,2})?)\\s*(?:g|grams?)\\s+(?:of\\s+)?(?:${names})(?=$|[^\\p{L}])`, 'giu'),
  )).map(match => ({ value: Number(match[1]), start: match.index!, end: match.index! + match[0].length }));
  return [...named, ...measured].sort((a, b) => a.start - b.start);
}

function allMacroSpans(normalized: string): Span[] {
  return [
    ...collectSpans(normalized, new RegExp(`(?:^|[^\\p{L}])(?:${allMacroNames})\\s*[:=]?\\s*\\d{1,5}(?:\\.\\d{1,2})?\\s*(?:g|grams?)(?=$|[^\\p{L}])`, 'giu')),
    ...collectSpans(normalized, new RegExp(`(?<![\\d.])\\d{1,5}(?:\\.\\d{1,2})?\\s*(?:g|grams?)\\s+(?:of\\s+)?(?:${allMacroNames})(?=$|[^\\p{L}])`, 'giu')),
  ];
}

function extractBases(normalized: string): { bases: QuantityBasis[]; spans: Span[] } {
  const raw: QuantityBasis[] = Array.from(
    normalized.matchAll(/(?:\b(?:per|pr\.?)\s+|\/\s*)(\d{1,4}(?:\.\d{1,2})?)\s*(g|grams?|kg|ml|dl|cl|l|liters?|litres?)(?=$|[^\p{L}])/giu),
  ).map(match => {
    const canonical = toCanonicalQuantity(Number(match[1]), match[2]!);
    return { ...canonical, start: match.index!, end: match.index! + match[0].length };
  });
  const unique = new Map<string, QuantityBasis>();
  for (const basis of raw) {
    if (basis.value > 0) unique.set(`${basis.dimension}:${basis.value}`, basis);
  }
  return { bases: Array.from(unique.values()), spans: raw };
}

function extractStandaloneQuantities(masked: string, dimension: 'g' | 'ml'): number[] {
  return Array.from(
    masked.matchAll(/(?<![\d.])(\d{1,5}(?:\.\d{1,2})?)\s*(g|grams?|kg|ml|dl|cl|l|liters?|litres?)(?=$|[^\p{L}])/giu),
  )
    .map(match => toCanonicalQuantity(Number(match[1]), match[2]!))
    .filter(item => item.dimension === dimension && item.value > 0)
    .map(item => item.value);
}

function extractExplicitMultipliers(masked: string): number[] {
  return Array.from(masked.matchAll(/(?<![\d.])(\d{1,3}(?:\.\d{1,2})?)\s*[x×](?=\s|\d|$)/giu))
    .map(match => Number(match[1]))
    .filter(value => value > 0);
}

function extractFractions(masked: string): number[] {
  const results: number[] = [];
  for (const match of masked.matchAll(/[½¼¾]|(?:^|[^\p{L}])(half|halv|halvdelen|quarter|kvart|halvanden)(?=$|[^\p{L}])/giu)) {
    const token = (match[1] ?? match[0]).toLowerCase();
    const value = fractionWords[token];
    if (value !== undefined) results.push(value);
  }
  return results;
}

function extractCounts(masked: string, fullText: string): number[] {
  const withoutUnits = maskSpans(
    masked,
    collectSpans(masked, /(?<![\d.])\d{1,5}(?:\.\d{1,2})?\s*(?:g|grams?|kg|ml|dl|cl|l|liters?|litres?|%)(?=$|[^\p{L}])/giu),
  );
  const digits = Array.from(withoutUnits.matchAll(/(?<![\d.])(\d{1,2}(?:\.\d{1,2})?)(?![\d.%])(?!\s*(?:st|nd|rd|th)\b)/giu))
    .map(match => Number(match[1]))
    .filter(value => value > 0);
  const wordMap = danishCuePattern.test(fullText)
    ? { ...commonCountWords, ...danishOnlyCountWords }
    : commonCountWords;
  const words = Array.from(withoutUnits.matchAll(/[½¼¾]|(?<=^|[^\p{L}])(\p{L}+)(?=$|[^\p{L}])/gu))
    .map(match => wordMap[(match[1] ?? match[0]).toLowerCase()])
    .filter((value): value is number => value !== undefined);
  return [...digits, ...words];
}

function resolveScaleFactor(
  maskedEvidence: string,
  fullEvidence: string,
  bases: readonly QuantityBasis[],
  portionText?: string,
  allowSingleUnitRate = false,
): number | null {
  const normalizedPortion = portionText ? maskDatesAndTimes(normalizeNumericText(portionText)) : undefined;
  const maskedPortion = normalizedPortion ? maskSpans(normalizedPortion, allMacroSpans(normalizedPortion)) : undefined;

  if (bases.length > 1) return null;
  if (bases.length === 1) {
    const basis = bases[0]!;
    const portionMasses = maskedPortion ? extractStandaloneQuantities(maskedPortion, basis.dimension) : [];
    const masses = portionMasses.length > 0
      ? portionMasses
      : extractStandaloneQuantities(maskedEvidence, basis.dimension);
    if (masses.length !== 1) return null;
    const activeText = portionMasses.length > 0 && maskedPortion ? maskedPortion : maskedEvidence;
    const activeFull = portionMasses.length > 0 && portionText ? portionText : fullEvidence;
    const multipliers = extractExplicitMultipliers(activeText);
    if (multipliers.length > 1) return null;
    if (multipliers.length === 1) return (multipliers[0]! * masses[0]!) / basis.value;
    if (perItemQualifierPattern.test(activeText)) {
      const counts = extractCounts(activeText, activeFull);
      if (counts.length !== 1) return null;
      return (counts[0]! * masses[0]!) / basis.value;
    }
    return masses[0]! / basis.value;
  }

  const portionMultipliers = maskedPortion ? extractExplicitMultipliers(maskedPortion) : [];
  if (portionMultipliers.length === 1) return portionMultipliers[0]!;
  const evidenceMultipliers = extractExplicitMultipliers(maskedEvidence);
  if (evidenceMultipliers.length === 1) return evidenceMultipliers[0]!;
  if (portionMultipliers.length > 1 || evidenceMultipliers.length > 1) return null;

  if (rateQualifierPattern.test(maskedEvidence)) {
    const portionCounts = maskedPortion && portionText ? extractCounts(maskedPortion, portionText) : [];
    if (portionCounts.length === 1) return portionCounts[0]!;
    if (portionCounts.length > 1) return null;
    const counts = extractCounts(maskedEvidence, fullEvidence);
    if (counts.length === 1) return counts[0]!;
    if (counts.length === 0 && allowSingleUnitRate) return 1;
    return null;
  }

  const portionFractions = maskedPortion ? extractFractions(maskedPortion) : [];
  if (portionFractions.length === 1) return portionFractions[0]!;
  if (portionFractions.length > 1) return null;
  const evidenceFractions = extractFractions(maskedEvidence);
  if (evidenceFractions.length === 1) return evidenceFractions[0]!;
  if (evidenceFractions.length > 1) return null;

  if (maskedPortion && portionText) {
    const portionCounts = extractCounts(maskedPortion, portionText);
    if (portionCounts.length === 1) return portionCounts[0]!;
    if (portionCounts.length > 1) return null;
  }

  return 1;
}

function matchesScaledEnergy(supplied: number, base: EnergyMeasurement, scale: number): boolean {
  const exact = base.unit === 'kJ' ? (base.value * scale) / kjPerKcal : base.value * scale;
  if (base.unit === 'kcal' && scale === 1) return Math.abs(supplied - exact) <= 1e-6;
  const tolerance = base.unit === 'kJ'
    ? Math.max(1, Math.abs(exact) * 0.01)
    : Math.max(0.5, Math.abs(exact) * 0.005);
  return Math.abs(supplied - exact) <= tolerance;
}

function matchesScaledMacro(supplied: number, baseGrams: number, scale: number): boolean {
  const exact = baseGrams * scale;
  if (scale === 1) return Math.abs(supplied - exact) <= 1e-6;
  return Math.abs(supplied - exact) <= Math.max(0.15, Math.abs(exact) * 0.005);
}

/**
 * Deterministically verify that supplied label nutrients match explicit quantities in evidenceText,
 * supporting verbatim totals, kJ->kcal conversion, per-serving multiplication, and per-100g/ml scaling
 * under one consistent scale factor. Never infers intent or accepts guessed values.
 */
export function groundedLabelNutrients(
  evidenceText: string,
  nutrients: LabelNutrients,
  portionText?: string,
  allowSingleUnitRate = false,
): boolean {
  if (describesEstimate(evidenceText) || (portionText && describesEstimate(portionText))) return false;
  const normalized = normalizeNumericText(evidenceText);
  const { energies, spans: energySpans } = extractEnergies(normalized);
  if (energies.length !== 1) return false;

  const macroMap = new Map<keyof typeof macroKeywords, number>();
  for (const [field, names] of Object.entries(macroKeywords) as [keyof typeof macroKeywords, string][]) {
    if (nutrients[field] == null) continue;
    const matches = extractMacroValues(normalized, names);
    if (matches.length !== 1) return false;
    macroMap.set(field, matches[0]!.value);
  }

  const { bases, spans: basisSpans } = extractBases(normalized);
  const masked = maskDatesAndTimes(maskSpans(normalized, [...energySpans, ...allMacroSpans(normalized), ...basisSpans]));
  const scale = resolveScaleFactor(masked, evidenceText, bases, portionText, allowSingleUnitRate);
  if (scale === null || !Number.isFinite(scale) || scale <= 0) return false;

  if (!matchesScaledEnergy(nutrients.energyKcal, energies[0]!, scale)) return false;
  for (const [field, baseGrams] of macroMap) {
    if (!matchesScaledMacro(nutrients[field]!, baseGrams, scale)) return false;
  }
  return true;
}

/**
 * Verify a two-column nutrition label or summary (e.g. per-100g + per-serving totals on one photo)
 * by checking clause-level grounding or aligned column entries without mixing columns.
 */
function groundedPhotoClauseOrColumn(
  evidenceText: string,
  nutrients: LabelNutrients,
  portionText?: string,
): boolean {
  if (groundedLabelNutrients(evidenceText, nutrients, portionText, true)) return true;
  // Split multi-sentence / multi-clause photo readouts (e.g. "65 kcal per 100 g, so the 200 g tub is 130 kcal").
  const clauses = evidenceText.split(/(?:[.!?\r\n;]+|,\s+(?:so|så)\b)/iu).map(part => part.trim()).filter(Boolean);
  if (clauses.some(clause => groundedLabelNutrients(clause, nutrients, portionText, true))) return true;

  // Tabular dual-column labels (e.g. "Energy: 65 kcal / 130 kcal\nProtein: 11 g / 22 g"): require aligned column index.
  if (describesEstimate(evidenceText) || (portionText && describesEstimate(portionText))) return false;
  const normalized = normalizeNumericText(evidenceText);
  const { energies } = extractEnergies(normalized);
  if (energies.length < 2) return false;
  const scale = portionText ? resolvePortionAdjustment(portionText) : 1;
  if (scale === null) return false;

  const macroLists = new Map<keyof typeof macroKeywords, MacroMeasurement[]>();
  for (const [field, names] of Object.entries(macroKeywords) as [keyof typeof macroKeywords, string][]) {
    if (nutrients[field] == null) continue;
    const values = extractMacroValues(normalized, names);
    if (values.length !== energies.length) return false;
    macroLists.set(field, values);
  }
  return energies.some((energy, index) =>
    matchesScaledEnergy(nutrients.energyKcal, energy, scale) &&
    Array.from(macroLists.entries()).every(([field, list]) =>
      matchesScaledMacro(nutrients[field]!, list[index]!.value, scale)),
  );
}

function resolvePortionAdjustment(portionText: string): number | null {
  const masked = maskDatesAndTimes(normalizeNumericText(portionText));
  const multipliers = extractExplicitMultipliers(masked);
  if (multipliers.length === 1) return multipliers[0]!;
  if (multipliers.length > 1) return null;
  const fractions = extractFractions(masked);
  if (fractions.length === 1) return fractions[0]!;
  if (fractions.length > 1) return null;
  const counts = extractCounts(masked, portionText);
  if (counts.length === 1) return counts[0]!;
  if (counts.length > 1) return null;
  return 1;
}

const nameStopWords = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'meal', 'food', 'item', 'pack', 'bottle', 'tub',
  'med', 'til', 'fra', 'den', 'det', 'mad', 'pakke', 'flaske',
]);

function significantWords(text: string): string[] {
  return Array.from(text.toLowerCase().matchAll(/\p{L}{3,}/gu))
    .map(match => match[0])
    .filter(word => !nameStopWords.has(word));
}

/**
 * Verify that server-side evidence for a preceding owner photo substantiates the proposed label
 * and that the follow-up message does not name a different food absent from the photo evidence.
 */
export function photoEvidenceSubstantiatesLabel(input: {
  readonly mealName: string;
  readonly nutrients: LabelNutrients;
  readonly sourceText: string;
  readonly photoCaption: string;
  readonly attachmentNames: readonly string[];
  readonly attachmentDescriptions: readonly string[];
  readonly jarvisReplies: readonly string[];
}): boolean {
  const candidates = [
    ...input.attachmentDescriptions,
    ...(input.attachmentDescriptions.length > 1 ? [input.attachmentDescriptions.join('\n')] : []),
    ...input.jarvisReplies,
    ...(input.jarvisReplies.length > 1 ? [input.jarvisReplies.join('\n')] : []),
    ...(input.attachmentDescriptions.length > 0 && input.photoCaption
      ? [[...input.attachmentDescriptions, input.photoCaption].join('\n')]
      : []),
  ].filter(Boolean);
  if (candidates.length === 0) return false;
  if (!candidates.some(text => groundedPhotoClauseOrColumn(text, input.nutrients, input.sourceText))) return false;

  const mealWords = significantWords(input.mealName);
  if (mealWords.length === 0) return true;
  const sourceWords = new Set(significantWords(input.sourceText));
  const followUpNamesMeal = mealWords.some(word => sourceWords.has(word));
  if (!followUpNamesMeal) return true;
  const identityWords = new Set(significantWords([
    ...input.attachmentDescriptions,
    ...input.jarvisReplies,
    input.photoCaption,
    ...input.attachmentNames.map(name => name.replace(/\.[^.]+$/u, '')),
  ].join(' ')));
  return mealWords.some(word => identityWords.has(word));
}
