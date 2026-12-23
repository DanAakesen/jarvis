import { describesEstimate } from '../nutrition/intent.js';
import type { NutritionLabelPhotoFacts } from '../nutrition/photo-label.js';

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
  readonly packageQuantity?: number | undefined;
  readonly packageUnit?: MassVolumeUnit | undefined;
  readonly itemCount?: number | undefined;
  readonly portionQuote?: string | undefined;
}

type MassDimension = 'g' | 'ml';
type ColumnKey =
  | { readonly kind: 'mass_vol'; readonly dimension: MassDimension; readonly amount: number }
  | { readonly kind: 'serving'; readonly amount: number; readonly noun?: string };

interface ColumnValues {
  readonly energyKcal: number;
  readonly energyKj?: number | null;
  readonly proteinGrams?: number | null;
  readonly carbohydratesGrams?: number | null;
  readonly fatGrams?: number | null;
  readonly fiberGrams?: number | null;
}

type PortionEvidence =
  | { readonly kind: 'mass_vol'; readonly dimension: MassDimension; readonly total: number; readonly itemCount?: number; readonly packageFraction?: number }
  | { readonly kind: 'serving'; readonly count: number }
  | { readonly kind: 'package'; readonly count: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'conflict' };

type RequestedPortion =
  | { readonly kind: 'mass_vol'; readonly dimension: MassDimension; readonly total: number; readonly itemCount?: number }
  | { readonly kind: 'serving' | 'package'; readonly count: number; readonly packageTotal?: { readonly dimension: MassDimension; readonly value: number } };

export type PhotoLabelMatch = 'matched' | 'missing_portion' | 'mismatch';

const kjPerKcal = 4.184;
const num = String.raw`\d+(?:[.,]\d+)*`;
const massUnit = String.raw`(?:grams?|gram|g|kg|ml|cl|dl|liters?|litres?|l)`;
const energyUnit = String.raw`(?:kcal|calories|cal|kj|kilojoules?)`;
const macroLookahead = String.raw`(?!\s+(?:of\s+)?(?:protein|prot|carbohydrates?|carbs?|kulhydrater?|kulhydrat|fat|fedt|fib(?:er|re)s?|kostfibr(?:er|e)|fibrer|sugar|sugars|sukker|salt|sodium|natrium)\b)`;
const macroFields = ['proteinGrams', 'carbohydratesGrams', 'fatGrams', 'fiberGrams'] as const;

export const energyTextPattern = new RegExp(`(?<![\\p{L}\\d.,])${num}\\s*${energyUnit}(?![\\p{L}\\d])`, 'iu');

const vaguePortionPattern = /\b(?:a\s+(?:bit|little|splash|dash|handful|pinch|few|couple)|some\s+of|lidt|en\s+smule|et\s+par|noget\s+af)\b/iu;
const danishClausePattern = /\b(?:jeg|vi|fik|spiste|drak|havde|gem|tilføj|registrer|pr\.?|hver|på|stk\.?|stykket|og|med|til|fra|en|et|den|det|denne|dette|min|mit|mine|halv|halvt|halvanden|halvdelen|hel|hele|skiver?|portioner?)\b/iu;
const englishToTarget = /^\s+(?:lunch|dinner|breakfast|snack|diary|morgenmad|frokost|aftensmad|dagbog|my|the|this|that|today|yesterday|go|eat|drink|log|add|save|have|be|make|take|it|me)\b/iu;
const englishToPrefix = /\b(?:ready|easy|good|able|want|need|going|trying)\s*$/iu;
const englishToClausePrefix = /\b(?:i|we|you|my|the|this|that|add|save|had|have|has|ate|drank|want|need|going|trying|ready|easy|good|able|can|could|would|should|will|please)\b/iu;
const danishNumericToPrefix = /(?:^|[.!?;,\n]\s*|\b(?:log|logge|gem|tilføj|registrer|spiste|drak|fik|havde|også|og|med|plus|kun|okay|ok|ja|undskyld|mente|faktisk|jeg|vi)\s+)$/iu;
const danishPluralUnitWord = /^(?:portioner|bøtter|flasker|pakker|kasser|dåser|poser|kartoner|glas|beholdere|bægre|skiver|barer|stykker|stk\.?)$/iu;

const servingRateWord = String.raw`(?:servings?|portioner|portions?|bars?|barer|cans?|dåser?|bottles?|flasker?|tubs?|bøtter?|packs?|packages?|pakker?|boxes?|kasser?|bags?|poser?|pieces?|stykker?|scoops?|biscuits?|cookies?|gummies?|gummy|yoghurter|yoghurts?|yogurts?|eggs?|æg|slices?|skiver?|cups?|bægre|bæger|units?|stk\.?)`;
const ratePrefix = String.raw`(?:\b(?:per|pr\.?)\s+|(?:\s+|(?<=\b(?:kcal|calories|cal|kj|kilojoules?)|\d\s*g))\/\s*)`;
const rateMassPattern = new RegExp(`${ratePrefix}(${num})\\s*(${massUnit})(?![\\p{L}\\d])${macroLookahead}`, 'giu');
const leadingRateMassPattern = new RegExp(`(?<![\\p{L}\\d.,])(${num})\\s*(${massUnit})\\s+(?:is|has|contains|er|har|indeholder|:|=)\\s+${num}\\s*${energyUnit}(?![\\p{L}\\d])`, 'giu');
const rateServingCountedPattern = new RegExp(`${ratePrefix}(${num})\\s*(${servingRateWord})(?![\\p{L}\\d])`, 'giu');
const rateServingSingularPattern = new RegExp(`(?:${ratePrefix}(${servingRateWord})|\\b(?:each|apiece|a\\s+piece|hver|pr\\.?\\s*stk\\.?|stykket))(?![\\p{L}\\d])`, 'giu');
const rateWordToStrip = [
  new RegExp(`${ratePrefix}${num}\\s*${massUnit}(?![\\p{L}\\d])${macroLookahead}`, 'giu'),
  new RegExp(`${ratePrefix}${num}\\s*${servingRateWord}(?![\\p{L}\\d])`, 'giu'),
  new RegExp(`${ratePrefix}${servingRateWord}(?![\\p{L}\\d])`, 'giu'),
  new RegExp(`(?<![\\p{L}\\d.,])${num}\\s*${massUnit}(?=\\s+(?:is|has|contains|er|har|indeholder|:|=)\\s+${num}\\s*${energyUnit})`, 'giu'),
];

const macroNames = {
  proteinGrams: 'protein|prot',
  carbohydratesGrams: 'carbohydrates?|carbs?|kulhydrater?|kulhydrat',
  fatGrams: 'fat|fedt',
  fiberGrams: 'fib(?:er|re)s?|kostfibr(?:er|e)|fibrer',
} as const;

const macroPatterns: ReadonlyArray<readonly [(typeof macroFields)[number], RegExp]> = macroFields.map(field => [
  field,
  new RegExp(`(?:(?<![\\p{L}\\d.,])(${num})\\s*(?:g|grams?|gram)\\s*(?:of\\s+)?(?:${macroNames[field]})\\b|\\b(?:${macroNames[field]})\\s*[:=]?\\s*(${num})\\s*(?:g|grams?|gram)?(?![\\p{L}\\d]))`, 'giu'),
]);

const otherNutrientNames = 'sugar|sugars|sukker|sukkerarter|salt|sodium|natrium|saturated|mættede|iron|jern|calcium|kalcium';
const otherNutrientMassPattern = new RegExp(
  `(?<![\\p{L}\\d])${num}\\s*(?:g|grams?|gram|mg|µg|ug|mcg)\\s*(?:of\\s+)?(?:${otherNutrientNames}|vitamin\\s*[a-z0-9]*)\\b|\\b(?:${otherNutrientNames})\\s*[:=]?\\s*${num}\\s*(?:g|grams?|gram|mg)?(?![\\p{L}\\d])`,
  'giu',
);

// Also inflected and compound names: "proteiner", "Proteinindhold", "valleprotein".
const nutrientNamePattern = new RegExp(`(?<![\\p{L}])(?:\\p{L}*?(?:${
  macroFields.map(field => `(${macroNames[field]})`).join('|')
})|(${otherNutrientNames}))(?:erne|er|en|et|s|indhold(?:et)?)?(?![\\p{L}])`, 'giu');
// A figure after a nutrient name, past any hedge; one stated in another unit is not that nutrient's amount.
const hedge = String.raw`(?:(?:ca\.?|cirka|omkring|about|around|approx\.?|på|er|is|of)\s*|[~≈(]\s*)*`;
const namedFigure = (lead: string) => new RegExp(
  `^${lead}\\s*${hedge}(${num})(?![\\d.,]*\\s*(?:kcal|calories?|cal|kalorier?|kal|kj|kilojoules?|kg|ml|cl|dl|liters?|litres?|l)(?![\\p{L}]))`, 'diu');
const labelledFigure = namedFigure(String.raw`\s*[:=|]`);
const looselyLabelledFigure = namedFigure(String.raw`(?:[^\d.;,\n]{0,12}?(?:[:=|]|(?<=\s)[–—-](?=\s)))?`);
const figureBeforeName = new RegExp(`(?<![\\d.,])(${num})\\s*(?:(?:g|grams?|gram|mg)\\s*)?(?:(?:of|af)\\s+)?$`, 'diu');

/** Which nutrient the words beside each figure name, keyed by where the figure starts. */
export function nutrientFigures(text: string): Map<number, (typeof macroFields)[number] | 'other'> {
  const words = text.replace(/[*_]/gu, ' ');
  const figures = new Map<number, (typeof macroFields)[number] | 'other'>();
  for (const match of words.matchAll(nutrientNamePattern)) {
    const end = match.index + match[0].length;
    const after = words.slice(end);
    const before = figureBeforeName.exec(words.slice(0, match.index));
    const tight = labelledFigure.exec(after);
    const loose = looselyLabelledFigure.exec(after);
    // "Protein: 24 g" names what follows; otherwise "24 g protein" names what precedes, unless that figure is taken.
    const at = tight ? end + tight.indices![1]![0]
      : before && !figures.has(before.indices![1]![0]) ? before.indices![1]![0]
        : loose ? end + loose.indices![1]![0] : undefined;
    if (at !== undefined) figures.set(at, macroFields[match.slice(1).findIndex(Boolean)] ?? 'other');
  }
  return figures;
}

const packageNoun = String.raw`(?:tubs?|bøtter?|bøtten|bottles?|flasker?|flasken|packs?|packages?|pakker?|pakken|boxes?|kasser?|kassen|cans?|dåser?|dåsen|bags?|poser?|posen|cartons?|kartoner?|kartonen|jars?|glas|containers?|beholdere?|bægre|bæger(?:et)?)`;
const servingNoun = String.raw`(?:servings?|portioner|portions?)`;
const optPackQual = String.raw`(?:(?:den|det|denne|dette|the|this|that)\s+)?(?:${num}\s*${massUnit}\s+)?(?:[\p{L}-]+\s+){0,2}`;
const wholePackPattern = new RegExp(
  `(?:\\b(?:the\\s+)?(?:whole|entire|full|hele)\\s+(?:${optPackQual}${packageNoun}|thing|one|it|this|that|det|den)\\b|\\b(?:en\\s+hel|et\\s+helt)\\s+${optPackQual}${packageNoun}\\b|\\ball\\s+of\\s+(?:it|this|that|(?:the|this|that)\\s+${optPackQual}${packageNoun})\\b|\\balt\\s+i\\s+(?:(?:den|det|denne|dette)\\s+)?${optPackQual}${packageNoun}\\b|\\b(?:finished|tømte)\\s+(?:it|this|that|(?:the|this|that|den|det|denne|dette)\\s+${optPackQual}${packageNoun}|${optPackQual}${packageNoun})\\b)`,
  'iu',
);

const cardinalWords: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  tre: 3, fire: 4, fem: 5, seks: 6, syv: 7, otte: 8, ni: 9, ti: 10, elleve: 11, tolv: 12,
};

const spokenFractions: ReadonlyArray<readonly [string, number]> = [
  [String.raw`one\s+and\s+a\s+half|en\s+og\s+en\s+halv|et\s+og\s+et\s+halvt|halvanden`, 1.5],
  [String.raw`two\s+and\s+a\s+half|to\s+og\s+en\s+halv|to\s+og\s+et\s+halvt`, 2.5],
  [String.raw`three\s+and\s+a\s+half|tre\s+og\s+en\s+halv|tre\s+og\s+et\s+halvt`, 3.5],
  [String.raw`three\s+(?:quarters?|fourths?)|tre\s+kvart(?:er)?`, 0.75],
  [String.raw`two\s+thirds?|to\s+tredjedele`, 2 / 3],
  [String.raw`(?:one|a)\s+third|(?:en|et)\s+tredjedel`, 1 / 3],
  [String.raw`(?:one|a)\s+quarter|quarter|(?:en|et)\s+kvart|kvart`, 0.25],
  [String.raw`(?:a|en|et)\s+hal[vf]t?|hal[vf]t?|halvdelen`, 0.5],
];
const spokenFractionPattern = `(?:${spokenFractions.map(([src]) => src).join('|')})`;
const subUnitFractionPattern = `(?:${spokenFractions.slice(3).map(([src]) => src).join('|')}|\\d+\\s*\\/\\s*\\d+)`;
const cardinalToken = `(?:${Object.keys(cardinalWords).join('|')}|to)`;
const numericFractionToken = String.raw`(?:\d+\s+\d+\s*\/\s*\d+|\d+\s*\/\s*\d+|${num})`;

const det = String.raw`(?:(?:of|af)\s+)?(?:(?:a|an|the|this|that|my|our|your|his|her|their|en|et|den|det|denne|dette|min|mit|mine|vor|vores|din|dit|dine)\s+)?`;
const optQual = String.raw`(?:[\p{L}-]+\s+){0,2}`;
const vagueContainerAfter = /^\s+(bowls?|spoons?|spoonfuls?|tablespoons?|teaspoons?|tbsp|tsp|plates?|mugs?|glasses?|handfuls?|bites?|sips?|skåle?|skefulde?|skeer?)\b/iu;
const nonCountPrefix = /\b(?:at|kl\.?|klokken|meal|måltid|day|dag|item|nr\.?|no\.?|type|vitamin|vit\.?|b|d|k)\s*$/iu;
const nonCountSuffix = /^\s*(?::\d{2}\b|(?:am|pm|o'clock)\b|(?:kcal|calories|cal|kj|kilojoules?|mg|µg|ug|mcg|g|grams?|gram|kg|ml|cl|dl|l|liters?|litres?|%|kr\.?|dkk|eur|usd)\b)/iu;
const packageSizeAfter = new RegExp(`^\\s+(?:[\\p{L}-]+\\s+){0,1}${packageNoun}\\b`, 'iu');
const consumptionVerb = /\b(?:ate|drank|had|finished|consumed|eaten|spiste|drak|fik|tømte)\b/iu;
const requestOrConsumptionVerb = /\b(?:log|logge|save|add|gem|tilføj|registrer|ate|drank|had|finished|consumed|eaten|spiste|drak|fik|tømte)\b/iu;
const inquiryPattern = /\b(?:what(?:['’]s|\s+is)?|hvad|how\s+(?:many|much)|hvor\s+(?:mange|meget))\b|^\s*(?:is|are|was|were|does|do|has|have|er|var|har)\b/iu;
const purchasePattern = /\b(?:bought|buy|purchased|købte|købe)\b/iu;
const ownerPortionSubjectPattern = /\b(?:my|our|min|mit)\s+(?:portion|serving|amount|mængde)\s*(?:(?:is|was|er|var)\s+|[:=]\s*)$/iu;
const labelDefinitionSubjectPattern = /(?:(?:\b(?:a|an|the|one|each|per|en|et|den|hver|\d+)\s+(?:serving|portion(?:en)?)\b|\b(?:serving|portion)\s+size\b|\bportionsstørrelse(?:n)?\b|(?:^|[.!?;,\n]\s*)(?:serving|portion(?:en)?)\b)\s*(?:(?:is|was|are|er|var)\s+|[:=]\s*))$/iu;
const definitionPredicateAfter = /^\s*(?:[:=]\s*\d|\b(?:size\b|størrelse\b|(?:is|was|are|er|var|has|have|contains|har|indeholder)\b))/iu;
const packageSubjectPattern = new RegExp(`\\b${packageNoun}\\s*(?:(?:is|was|are|er|var)\\s+(?:(?:a|an|en|et)\\s+)?|[:=]\\s*)$`, 'iu');
const indefinitePredicatePattern = /\b(?:it['’]s|it\s+is|this\s+is|that['’]s|that\s+is|det\s+er|is|er)\s+(?:a|an|en|et)\s+$/iu;
const barePredicatePattern = /\b(?:it['’]s|it\s+is|this\s+is|that['’]s|that\s+is|det\s+er)\s*$/iu;
const parentheticalPackageBefore = new RegExp(`\\b(?:${packageNoun}|it|this|that|det|den)\\s*\\(\\s*$`, 'iu');
const partitiveCapacity = /\b(?:of|af|from|fra)\s+(?:(?:a|an|the|this|that|my|our|your|his|her|their|en|et|den|det|denne|dette|min|mit|mine|vor|vores|din|dit|dine)\s+)?$/iu;

const articleBreak = new Set(['of', 'af', 'with', 'med', 'from', 'fra']);
const phraseStop = new Set([
  'from', 'fra', 'for', 'to', 'til', 'as', 'som', 'at', 'on', 'på', 'in', 'i', 'by', 'and', 'og', 'with', 'med',
  'or', 'eller', 'but', 'men', 'please', 'thanks', 'thank', 'tak', 'cheers', 'today', 'yesterday', 'earlier', 'now', 'nu',
  'this', 'that', 'these', 'those', 'denne', 'dette', 'breakfast', 'lunch', 'dinner', 'snack', 'morgenmad', 'frokost', 'aftensmad',
  'log', 'logge', 'save', 'add', 'gem', 'tilføj', 'registrer', 'also', 'også', 'per', 'pr', 'kcal', 'kj', 'each', 'hver', 'stk',
]);
const nonFoodWords = new Set([
  ...phraseStop,
  'of', 'af', 'the', 'a', 'an', 'en', 'et', 'den', 'det', 'my', 'our', 'your', 'his', 'her', 'their',
  'min', 'mit', 'mine', 'vor', 'vores', 'din', 'dit', 'dine', 'it', 'them', 'dem', 'one', 'thing', 'all', 'alt',
  'jeg', 'vi', 'you', 'du', 'me', 'mig', 'can', 'could', 'will', 'would', 'kan', 'vil',
  'had', 'ate', 'drank', 'finished', 'consumed', 'eaten', 'bought', 'buy', 'purchased', 'have', 'got', 'meant',
  'spiste', 'drak', 'fik', 'tømte', 'købte', 'købe', 'havde', 'mente', 'is', 'was', 'are', 'er', 'var', 'be', 'go', 'eat', 'drink',
  'sorry', 'undskyld', 'okay', 'ok', 'yes', 'ja', 'no', 'nej', 'well', 'sure', 'honestly', 'actually', 'faktisk',
  'only', 'kun', 'just', 'lige', 'really', 'about', 'around', 'roughly', 'cirka', 'guess', 'maybe', 'probably',
  'morning', 'afternoon', 'evening', 'night', 'ago', 'morgen', 'eftermiddag', 'aften', 'nat', 'dag', 'går', 'tidligere', 'siden',
  'what', 'hvad', 'how', 'hvor', 'many', 'much', 'mange', 'meget', 'there', 'here', 'der', 'her', 'out', 'off', 'ud',
  'left', 'more', 'total', 'whole', 'entire', 'full', 'hele', 'hel', 'helt', 'half', 'halv', 'halvt', 'halvdelen', 'halvanden',
  'quarter', 'kvart', 'third', 'tredjedel', 'same', 'samme', 'rest', 'resten', 'apiece', 'stykket',
  'big', 'small', 'large', 'cold', 'warm', 'hot', 'fresh', 'natural', 'original', 'store', 'stor', 'lille', 'kold', 'varm', 'frisk', 'van', 'ready', 'easy', 'good',
  'bottle', 'bottles', 'tub', 'tubs', 'pack', 'packs', 'package', 'packages', 'box', 'boxes', 'can', 'cans', 'bag', 'bags',
  'jar', 'jars', 'carton', 'cartons', 'container', 'containers', 'bowl', 'bowls', 'cup', 'cups', 'glass', 'glasses',
  'serving', 'servings', 'portion', 'portions', 'portioner', 'portionen', 'amount', 'mængde', 'mængden', 'piece', 'pieces', 'stykke', 'stykker',
  'flaske', 'flasken', 'flasker', 'bøtte', 'bøtten', 'bøtter', 'pakke', 'pakken', 'pakker', 'dåse', 'dåsen', 'dåser',
  'pose', 'posen', 'poser', 'kasse', 'kassen', 'kasser', 'bæger', 'bægre', 'skål', 'skåle', 'glas',
]);
const twoLetterFunc = new Set(['of', 'af', 'to', 'in', 'on', 'at', 'is', 'er', 'en', 'et', 'my', 'it', 'we', 'vi', 'på', 'og', 'or', 'as', 'so', 'no', 'ok', 'ja', 'nu', 'da', 'de', 'du', 'os', 'om', 'by', 'ud']);
const productFilterStop = new Set([...nonFoodWords, 'bar', 'bars', 'barer']);

const normWs = (text: string) => text.trim().replace(/\s+/gu, ' ');
const approx = (a: number, b: number, tol = 0.005) => Math.abs(a - b) <= tol;

function stemNoun(raw: string): string {
  const lower = raw.toLowerCase().replace(/\.$/u, '');
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('er') && lower.length > 4 && !lower.endsWith('liter')) return lower.slice(0, -2);
  if (lower.endsWith('s') && lower.length > 3) return lower.slice(0, -1);
  if (lower.endsWith('e') && lower.length > 3) return lower.slice(0, -1);
  return lower;
}

function isPluralWord(raw: string): boolean {
  const w = raw.toLowerCase().replace(/\.$/u, '');
  if (w === 'glas' || w === 'kiks' || w === 'æg' || w === 'stk') return false;
  return (w.endsWith('ies') && w.length > 4)
    || (w.endsWith('er') && w.length > 4 && !w.endsWith('liter') && !w.endsWith('bæger') && !w.endsWith('beholder') && !w.endsWith('bær'))
    || (w.endsWith('s') && w.length > 3 && !w.endsWith('ss'));
}

function matchesRateStem(word: string, rateStems: ReadonlySet<string>): boolean {
  if (rateStems.size === 0) return false;
  const lower = word.toLowerCase().replace(/\.$/u, '');
  const stem = stemNoun(lower);
  if (rateStems.has(lower) || rateStems.has(stem)) return true;
  for (const rs of rateStems) {
    if (rs.length >= 2 && (stem.endsWith(rs) || lower.endsWith(rs))) return true;
  }
  return false;
}

function isDanishNumericTo(
  before: string,
  after: string,
  danishClause: boolean,
  rateStems: ReadonlySet<string> = new Set(),
): boolean {
  if (englishToPrefix.test(before) || englishToTarget.test(after)) return false;
  const clauseBefore = before.slice(Math.max(0, before.search(/[^.!?;,\n]*$/u)));
  if (englishToClausePrefix.test(clauseBefore)) return false;
  const wordMatch = /^\s+([\p{L}-]+)/u.exec(after);
  if (!wordMatch) return false;
  if (!danishNumericToPrefix.test(before)) return false;
  const nextWord = wordMatch[1]!.toLowerCase();
  if (danishPluralUnitWord.test(nextWord)) return true;
  if (danishClause) return true;
  return (isPluralWord(nextWord) && matchesRateStem(nextWord, rateStems)) || /[æøå]/u.test(nextWord);
}

function isVagueCountAfter(after: string, rateStems: ReadonlySet<string>): boolean {
  const container = vagueContainerAfter.exec(after);
  if (container && !rateStems.has(stemNoun(container[1]!))) return true;
  return /^\s+(?:of\s+(?:these|those|them)|af\s+dem)\b/iu.test(after) && (rateStems.has('serving') || rateStems.has('portion'));
}

export function buildTargetMealHints(...parts: ReadonlyArray<string | null | undefined>): ReadonlySet<string> {
  const hints = new Set<string>();
  for (const part of parts) {
    for (const raw of (part ?? '').toLowerCase().match(/[\p{L}]{2,}/gu) ?? []) {
      if (nonFoodWords.has(raw) || twoLetterFunc.has(raw)) continue;
      hints.add(raw);
      hints.add(stemNoun(raw));
    }
  }
  return hints;
}

function isFoodCandidate(word: string): boolean {
  return word.length >= 2 && !nonFoodWords.has(word) && !twoLetterFunc.has(word);
}

function matchesTargetOrRate(word: string, targetHints: ReadonlySet<string>, rateStems?: ReadonlySet<string>): boolean {
  const stem = stemNoun(word);
  if (targetHints.has(word) || targetHints.has(stem)) return true;
  return rateStems ? matchesRateStem(word, rateStems) : false;
}

function scanFoodWordsAfter(after: string): string[] {
  const head = (after.split(/[.,!?;:\n\d()]/u, 1)[0] ?? '').trim();
  const partitive = /^(?:of|af)\s+(?:(?:a|an|the|this|that|my|our|your|his|her|their|en|et|den|det|denne|dette|min|mit|mine)\s+)?(.*)$/iu.exec(head);
  const scan = partitive ? partitive[1]! : head;
  const words = scan.toLowerCase().match(/[\p{L}-]+/gu) ?? [];
  const foodWords: string[] = [];
  for (const word of words) {
    if (phraseStop.has(word)) break;
    if (!isFoodCandidate(word)) continue;
    foodWords.push(word);
    if (foodWords.length >= 2) break;
  }
  return foodWords;
}

function scanFoodWordsBefore(before: string): string[] {
  const tail = before.replace(/[\s,(:=-]+$/u, '');
  const seg = tail.split(/[.!?;:\n\d]/u).pop() ?? '';
  const words = seg.toLowerCase().match(/[\p{L}-]+/gu) ?? [];
  const foodWords: string[] = [];
  for (let i = words.length - 1; i >= 0; i -= 1) {
    const word = words[i]!;
    if (word.length < 2) continue;
    if (nonFoodWords.has(word) || twoLetterFunc.has(word)) break;
    foodWords.push(word);
    if (foodWords.length >= 2) break;
  }
  return foodWords;
}

function governsForeignFood(
  before: string,
  after: string,
  targetHints?: ReadonlySet<string>,
  rateStems?: ReadonlySet<string>,
): boolean {
  if (!targetHints || targetHints.size === 0) return false;
  const afterWords = scanFoodWordsAfter(after);
  if (afterWords.length > 0) return !afterWords.some(w => matchesTargetOrRate(w, targetHints, rateStems));
  const beforeWords = scanFoodWordsBefore(before);
  return beforeWords.length > 0 && !beforeWords.some(w => matchesTargetOrRate(w, targetHints, rateStems));
}

function splitMealClauses(text: string): string[] {
  const rough = text.split(/[.!?;\n]+/u);
  const out: string[] = [];
  const boundary = /(?:,\s*)?(?:\b(?:(?:and|og)\s+)?(?:also|også)\b|\b(?:and|og)\s+(?=(?:log|logge|add|save|gem|tilføj|registrer|i\s+(?:had|ate|drank)|jeg\s+(?:fik|spiste|drak))\b))|,\s*(?=(?:log|logge|add|save|gem|tilføj|registrer|please\s+(?:log|add|save)|can\s+you|could\s+you|kan\s+du|i\s+(?:had|ate|drank)|jeg\s+(?:fik|spiste|drak))\b)/iu;
  for (const part of rough) {
    for (const s of part.split(boundary)) {
      const trimmed = s.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function isolateTargetClauses(nonRate: string, targetHints?: ReadonlySet<string>, rateStems?: ReadonlySet<string>): string {
  if (!targetHints || targetHints.size === 0) return nonRate;
  const clauses = splitMealClauses(nonRate);
  if (clauses.length <= 1) return nonRate;
  const analyzed = clauses.map(clause => {
    const words = clause.toLowerCase().match(/[\p{L}-]+/gu) ?? [];
    const foodWords = words.filter(isFoodCandidate);
    const matchesTarget = foodWords.some(w => matchesTargetOrRate(w, targetHints, rateStems));
    const hasForeign = !matchesTarget && foodWords.length > 0;
    return { clause, matchesTarget, hasForeign };
  });
  if (!analyzed.some(c => c.matchesTarget) || !analyzed.some(c => c.hasForeign)) return nonRate;
  return analyzed.filter(c => !c.hasForeign).map(c => c.clause).join('\n');
}

function sentenceAround(text: string, start: number, end: number): { readonly sentence: string; readonly clauseBefore: string } {
  const clauseStart = Math.max(0, text.slice(0, start).search(/[^.!?;,\n]*$/u));
  const sentenceStart = Math.max(0, text.slice(0, start).search(/[^.!?\n]*$/u));
  const nextEnd = text.slice(end).search(/[.!?\n]/u);
  return {
    sentence: text.slice(sentenceStart, nextEnd === -1 ? text.length : end + nextEnd + 1),
    clauseBefore: text.slice(clauseStart, start),
  };
}

function isNonConsumptionSentence(sentence: string, clauseBefore: string): boolean {
  if (inquiryPattern.test(sentence)) return true;
  if (sentence.includes('?') && !requestOrConsumptionVerb.test(sentence)) return true;
  if (purchasePattern.test(clauseBefore) && !consumptionVerb.test(clauseBefore)) return true;
  return false;
}

function isPackageCapacity(nonRate: string, start: number, end: number, allowPredicatePortion = false): boolean {
  const { sentence, clauseBefore } = sentenceAround(nonRate, start, end);
  if (isNonConsumptionSentence(sentence, clauseBefore)) return true;
  if (ownerPortionSubjectPattern.test(clauseBefore)) return false;
  if (labelDefinitionSubjectPattern.test(clauseBefore)) return true;
  if (packageSubjectPattern.test(clauseBefore) || indefinitePredicatePattern.test(clauseBefore)) return true;
  if (wholePackPattern.test(sentence)) return false;
  if (parentheticalPackageBefore.test(clauseBefore) || partitiveCapacity.test(clauseBefore)) return true;
  if (!allowPredicatePortion && barePredicatePattern.test(clauseBefore)) return true;
  return packageSizeAfter.test(nonRate.slice(end, end + 40)) && !consumptionVerb.test(clauseBefore);
}

export function hasUncertainPortion(text: string): boolean {
  return describesEstimate(text) || vaguePortionPattern.test(text);
}

function parseLocaleNumber(raw: string, allowGrouping: boolean): number | null {
  const cleaned = raw.trim();
  if (!/^\d+(?:[.,]\d+)*$/u.test(cleaned)) return null;
  const seps = cleaned.match(/[.,]/gu);
  if (!seps) return Number.isFinite(Number(cleaned)) ? Number(cleaned) : null;
  if (seps.length === 1) {
    if (allowGrouping && /^[1-9]\d{0,2}[.,]\d{3}$/u.test(cleaned)) return Number(cleaned.replace(/[.,]/gu, ''));
    return Number(cleaned.replace(',', '.'));
  }
  if (/^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/u.test(cleaned)) return Number(cleaned.replace(/\./gu, '').replace(',', '.'));
  if (/^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/u.test(cleaned)) return Number(cleaned.replace(/,/gu, ''));
  return null;
}

function parseCountToken(raw: string): number | null {
  const norm = normWs(raw).toLowerCase();
  if (!norm || norm === 'to') return null;
  for (const [src, value] of spokenFractions) {
    if (new RegExp(`^(?:${src})$`, 'iu').test(norm)) return value;
  }
  const mixed = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/u.exec(norm);
  if (mixed) return Number(mixed[3]) > 0 ? Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]) : null;
  const frac = /^(\d+)\s*\/\s*(\d+)$/u.exec(norm);
  if (frac) return Number(frac[2]) > 0 ? Number(frac[1]) / Number(frac[2]) : null;
  return Object.hasOwn(cardinalWords, norm) ? cardinalWords[norm]! : parseLocaleNumber(norm, false);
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

function sameColumnKey(a: ColumnKey, b: ColumnKey): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'mass_vol' && b.kind === 'mass_vol'
    ? a.dimension === b.dimension && approx(a.amount, b.amount, 0.01)
    : approx(a.amount, b.amount, 0.01);
}

function extractColumnKeys(text: string): { readonly key: ColumnKey; readonly start: number; readonly end: number; readonly leading: boolean }[] {
  const found: { readonly key: ColumnKey; readonly start: number; readonly end: number; readonly leading: boolean }[] = [];
  const add = (key: ColumnKey, start: number, end: number, leading: boolean) => {
    if (!found.some(e => start < e.end && end > e.start)) found.push({ key, start, end, leading });
  };
  for (const [pattern, leading] of [[rateMassPattern, false], [leadingRateMassPattern, true]] as const) {
    for (const m of text.matchAll(pattern)) {
      const qty = parseLocaleNumber(m[1]!, false);
      const canon = qty === null ? null : canonicalQuantity(qty, m[2]!);
      if (canon) add({ kind: 'mass_vol', dimension: canon.dimension, amount: canon.value }, m.index!, m.index! + m[0].length, leading);
    }
  }
  for (const m of text.matchAll(rateServingCountedPattern)) {
    const qty = parseLocaleNumber(m[1]!, false);
    if (qty !== null && qty > 0) add({ kind: 'serving', amount: qty, noun: m[2]!.toLowerCase() }, m.index!, m.index! + m[0].length, false);
  }
  for (const m of text.matchAll(rateServingSingularPattern)) {
    add({ kind: 'serving', amount: 1, ...(m[1] ? { noun: m[1].toLowerCase() } : {}) }, m.index!, m.index! + m[0].length, false);
  }
  return found.sort((a, b) => a.start - b.start);
}

function columnEvidenceText(text: string, target: ColumnKey): string {
  const clauses: string[] = [];
  let last = 0;
  for (const m of text.matchAll(/\(([^()]*)\)/gu)) {
    const before = text.slice(last, m.index!).trim();
    if (before) clauses.push(...before.split(/[;|\n]+/u).map(s => s.trim()).filter(Boolean));
    if (m[1]!.trim()) clauses.push(m[1]!.trim());
    last = m.index! + m[0].length;
  }
  const rest = text.slice(last).trim();
  if (rest) clauses.push(...rest.split(/[;|\n]+/u).map(s => s.trim()).filter(Boolean));
  const spans: string[] = [];
  for (const clause of clauses.length ? clauses : [text]) {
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

function extractEnergies(text: string): { readonly value: number; readonly unit: 'kcal' | 'kj' }[] {
  const out: { readonly value: number; readonly unit: 'kcal' | 'kj' }[] = [];
  for (const m of text.matchAll(new RegExp(`(?<![\\p{L}\\d.,])(${num})\\s*(${energyUnit})(?![\\p{L}\\d])`, 'giu'))) {
    const u = m[2]!.toLowerCase();
    const value = parseLocaleNumber(m[1]!, true);
    if (value !== null) out.push({ value, unit: u.startsWith('kj') || u.startsWith('kilojoule') ? 'kj' : 'kcal' });
  }
  return out;
}

function extractMacros(text: string): Record<(typeof macroFields)[number], number[]> {
  const result: Record<(typeof macroFields)[number], number[]> = {
    proteinGrams: [], carbohydratesGrams: [], fatGrams: [], fiberGrams: [],
  };
  for (const [key, pattern] of macroPatterns) {
    for (const m of text.matchAll(pattern)) {
      const value = parseLocaleNumber(m[1] ?? m[2]!, false);
      if (value !== null) result[key].push(value);
    }
  }
  return result;
}

function stripRatesAndMacros(text: string): string {
  let cleaned = text;
  for (const p of rateWordToStrip) cleaned = cleaned.replace(p, ' ');
  for (const [, p] of macroPatterns) cleaned = cleaned.replace(p, ' ');
  return cleaned.replace(otherNutrientMassPattern, ' ');
}

function extractItemCounts(
  nonRate: string,
  rateNouns: readonly string[],
  singleUnitRate: boolean,
  danishClause: boolean,
  targetHints?: ReadonlySet<string>,
): number[] {
  const counts: number[] = [];
  const used: Array<readonly [number, number]> = [];
  const stems = new Set(rateNouns.map(stemNoun));
  const scoped = isolateTargetClauses(nonRate, targetHints, stems);
  const overlaps = (s: number, e: number) => used.some(([a, b]) => s < b && e > a);
  const push = (v: number | null, s: number, e: number) => {
    if (v !== null && Number.isFinite(v) && v > 0 && !overlaps(s, e)) {
      used.push([s, e]);
      counts.push(v);
    }
  };

  const countDefinitionAfter = (after: string) =>
    /^(?:\s+[\p{L}-]+)?\s*(?:[:=]\s*\d|\b(?:is|was|are|er|var|has|have|contains|har|indeholder)\b\s+\d)/iu.test(after);
  const skipCount = (s: number, e: number, after: string) => {
    const { sentence, clauseBefore } = sentenceAround(scoped, s, e);
    return isNonConsumptionSentence(sentence, clauseBefore) || countDefinitionAfter(after);
  };

  for (const m of scoped.matchAll(new RegExp(`\\b(${spokenFractionPattern})\\b`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    const before = scoped.slice(0, s);
    const after = scoped.slice(e);
    if (!skipCount(s, e, after) && !isVagueCountAfter(after.slice(0, 24), stems) && !governsForeignFood(before, after, targetHints, stems)) {
      push(parseCountToken(m[1]!), s, e);
    }
  }
  for (const m of scoped.matchAll(new RegExp(`(?<![\\p{L}\\d.,/-])(${numericFractionToken})(?![\\p{L}\\d.,/-])`, 'gu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlaps(s, e)) continue;
    const before = scoped.slice(Math.max(0, s - 20), s);
    const after = scoped.slice(e, e + 24);
    if (/#\s*$/u.test(before) || nonCountPrefix.test(before) || nonCountSuffix.test(after)) continue;
    if (isVagueCountAfter(after, stems) || /^\s*-\d{2}-\d{2}\b/u.test(after) || /\b\d{4}-\d{2}-$/u.test(before)) continue;
    if (skipCount(s, e, scoped.slice(e)) || governsForeignFood(scoped.slice(0, s), scoped.slice(e), targetHints, stems)) continue;
    push(parseCountToken(m[1]!), s, e);
  }
  for (const m of scoped.matchAll(new RegExp(`\\b(${cardinalToken})\\b`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlaps(s, e)) continue;
    const before = scoped.slice(Math.max(0, s - 24), s);
    const after = scoped.slice(e, e + 28);
    if (isVagueCountAfter(after, stems)) continue;
    if (skipCount(s, e, scoped.slice(e)) || governsForeignFood(scoped.slice(0, s), scoped.slice(e), targetHints, stems)) continue;
    const raw = m[1]!.toLowerCase();
    push(raw === 'to' ? (isDanishNumericTo(before, after, danishClause, stems) ? 2 : null) : parseCountToken(raw), s, e);
  }

  if (counts.length === 0 && rateNouns.length > 0) {
    for (const m of scoped.matchAll(/\b(?:a|an|en|et)\s+([\p{L}\d-]+(?:\s+[\p{L}\d-]+){0,3})/giu)) {
      const s = m.index!;
      const e = s + m[0].length;
      if (/\b(?:for|as|til|som)\s*$/iu.test(scoped.slice(Math.max(0, s - 12), s))) continue;
      if (skipCount(s, e, scoped.slice(e))) continue;
      const head: string[] = [];
      for (const word of m[1]!.split(/\s+/u)) {
        if (articleBreak.has(word.toLowerCase())) break;
        head.push(word);
      }
      if (head.some(w => !isPluralWord(w) && matchesRateStem(w, stems))) push(1, s, e);
    }
    if (counts.length === 0 && singleUnitRate) {
      for (const m of scoped.matchAll(new RegExp(`(?<![\\p{L}\\d.,])${num}\\s*${massUnit}\\s+([\\p{L}]+)\\b`, 'giu'))) {
        const s = m.index!;
        const e = s + m[0].length;
        if (!skipCount(s, e, scoped.slice(e)) && !isPluralWord(m[1]!) && matchesRateStem(m[1]!, stems)) push(1, s, e);
      }
    }
  }
  return counts;
}

export interface ExtractPortionOptions {
  readonly targetHints?: ReadonlySet<string> | undefined;
  readonly danishClause?: boolean | undefined;
  readonly allowPredicatePortion?: boolean | undefined;
}

const unconsumedFractionPattern = new RegExp(`(?<![\\p{L}\\d])(?:${subUnitFractionPattern}|halvdelen)(?![\\p{L}\\d])`, 'giu');

function hasUnconsumedFraction(
  text: string,
  accounted: ReadonlyArray<readonly [number, number]>,
  fullText = text,
  offset = 0,
): boolean {
  for (const m of text.matchAll(unconsumedFractionPattern)) {
    const s = offset + m.index!;
    const e = s + m[0].length;
    if (accounted.some(([a, b]) => s < b && e > a)) continue;
    const { sentence, clauseBefore } = sentenceAround(fullText, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore)) continue;
    return true;
  }
  return false;
}

export function extractPortionEvidence(text: string, options: ExtractPortionOptions = {}): PortionEvidence {
  const { targetHints, allowPredicatePortion = false } = options;
  const danishClause = options.danishClause ?? danishClausePattern.test(text);
  const nonRate = isolateTargetClauses(stripRatesAndMacros(text), targetHints);
  const masses: { dimension: MassDimension; value: number; perItem: boolean; explicitCount?: number; packageFraction?: number }[] = [];
  const used: Array<readonly [number, number]> = [];
  const ignored: Array<readonly [number, number]> = [];
  const rejected: Array<readonly [number, number]> = [];
  const overlapsAny = (s: number, e: number) =>
    used.some(([a, b]) => s < b && e > a)
    || ignored.some(([a, b]) => s < b && e > a)
    || rejected.some(([a, b]) => s < b && e > a);

  // 1a. Fractional package before size ("half of my 500ml bottle", "halvdelen af min 500ml flaske", "en halv 500ml flaske").
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d])(${subUnitFractionPattern})\\s+${det}(${optQual})(${num})\\s*(${massUnit})(?![\\p{L}\\d])`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || definitionPredicateAfter.test(nonRate.slice(e))) {
      ignored.push([s, e]);
      continue;
    }
    const fraction = parseCountToken(m[1]!);
    const qual = m[2] ?? '';
    const qty = parseLocaleNumber(m[3]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, m[4]!);
    if (fraction === null || fraction <= 0 || fraction >= 1 || !canon) continue;
    if (governsForeignFood(nonRate.slice(0, s), `${qual} ${nonRate.slice(e)}`, targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    used.push([s, e]);
    masses.push({ dimension: canon.dimension, value: canon.value * fraction, perItem: false, packageFraction: fraction });
  }
  // 1b. Fractional package with parenthetical size ("half a bottle (500ml)", "halvdelen af flasken (500ml)", "half of this (500ml)").
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d])(${subUnitFractionPattern})\\s+${det}(${optQual})(?:${packageNoun}|it|this|that|det|den)\\s*\\(\\s*(${num})\\s*(${massUnit})\\s*\\)`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || definitionPredicateAfter.test(nonRate.slice(e))) {
      ignored.push([s, e]);
      continue;
    }
    const fraction = parseCountToken(m[1]!);
    const qual = m[2] ?? '';
    const qty = parseLocaleNumber(m[3]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, m[4]!);
    if (fraction === null || fraction <= 0 || fraction >= 1 || !canon) continue;
    if (governsForeignFood(nonRate.slice(0, s), `${qual} ${nonRate.slice(e)}`, targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    used.push([s, e]);
    masses.push({ dimension: canon.dimension, value: canon.value * fraction, perItem: false, packageFraction: fraction });
  }
  // 2. Multiplied / per-item mass ("2 x 150 g", "80 g hver").
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d])(${num})\\s*[x×]\\s*(${num})\\s*(${massUnit})(?![\\p{L}\\d])`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || labelDefinitionSubjectPattern.test(clauseBefore) || definitionPredicateAfter.test(nonRate.slice(e))) {
      ignored.push([s, e]);
      continue;
    }
    const count = parseLocaleNumber(m[1]!, false);
    const qty = parseLocaleNumber(m[2]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, m[3]!);
    if (count === null || count <= 0 || !canon) continue;
    if (governsForeignFood(nonRate.slice(0, s), nonRate.slice(e), targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    used.push([s, e]);
    masses.push({ dimension: canon.dimension, value: canon.value, perItem: true, explicitCount: count });
  }
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d])(${num})\\s*(${massUnit})\\s+(?:each|hver|apiece|a\\s+piece|stk\\.?|stykket)(?![\\p{L}\\d])`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || labelDefinitionSubjectPattern.test(clauseBefore) || definitionPredicateAfter.test(nonRate.slice(e))) {
      ignored.push([s, e]);
      continue;
    }
    const qty = parseLocaleNumber(m[1]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, m[2]!);
    if (!canon) continue;
    if (governsForeignFood(nonRate.slice(0, s), nonRate.slice(e), targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    used.push([s, e]);
    masses.push({ dimension: canon.dimension, value: canon.value, perItem: true });
  }
  // 3. Direct mass/volume (excluding foreign foods, package capacity descriptions, and unconsumed fractions in the same sentence).
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d.,])(${num})\\s*(${massUnit})(?![\\p{L}\\d])`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    if (isPackageCapacity(nonRate, s, e, allowPredicatePortion)) {
      ignored.push([s, e]);
      continue;
    }
    if (governsForeignFood(nonRate.slice(0, s), nonRate.slice(e), targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    const sentStart = Math.max(0, nonRate.slice(0, s).search(/[^.!?\n]*$/u));
    if (hasUnconsumedFraction(nonRate.slice(sentStart, s), [...used, ...ignored], nonRate, sentStart)) return { kind: 'conflict' };
    const qty = parseLocaleNumber(m[1]!, false);
    const canon = qty === null ? null : canonicalQuantity(qty, m[2]!);
    if (canon) {
      used.push([s, e]);
      const whole = wholePackPattern.test(sentenceAround(nonRate, s, e).sentence);
      masses.push({ dimension: canon.dimension, value: canon.value, perItem: false, ...(whole ? { packageFraction: 1 } : {}) });
    }
  }

  if (masses.length > 0) {
    const distinct = masses.filter((x, i) => masses.findIndex(y => y.dimension === x.dimension && approx(y.value, x.value, 0.01) && y.perItem === x.perItem) === i);
    if (distinct.length > 1) return { kind: 'conflict' };
    const entry = distinct[0]!;
    if (entry.perItem) {
      const counts = entry.explicitCount !== undefined
        ? [entry.explicitCount]
        : extractItemCounts(nonRate.replace(new RegExp(`(?<![\\p{L}\\d])${num}\\s*${massUnit}`, 'giu'), ' '), [], false, danishClause, targetHints);
      return counts.length === 1
        ? { kind: 'mass_vol', dimension: entry.dimension, total: entry.value * counts[0]!, itemCount: counts[0]! }
        : { kind: 'conflict' };
    }
    return { kind: 'mass_vol', dimension: entry.dimension, total: entry.value, ...(entry.packageFraction !== undefined ? { packageFraction: entry.packageFraction } : {}) };
  }

  // 4. Explicit serving counts ("two servings", "halvanden portion").
  const servings: number[] = [];
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d])(${spokenFractionPattern}|${numericFractionToken}|${cardinalToken}|a|an|en|et)\\s+(${servingNoun})\\b`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || definitionPredicateAfter.test(nonRate.slice(e))) {
      ignored.push([s, e]);
      continue;
    }
    if (governsForeignFood(nonRate.slice(0, s), nonRate.slice(e), targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    const tok = normWs(m[1]!).toLowerCase();
    const noun = m[2]!.toLowerCase();
    const before = nonRate.slice(Math.max(0, s - 24), s);
    const parsed = /^(?:a|an|en|et)$/u.test(tok) ? (!isPluralWord(noun) ? 1 : null)
      : tok === 'to' ? (isDanishNumericTo(before, ` ${noun}`, danishClause) ? 2 : null)
      : parseCountToken(tok);
    if (parsed !== null && parsed > 0) {
      used.push([s, e]);
      servings.push(parsed);
    }
  }
  if (servings.length > 1) return { kind: 'conflict' };
  if (servings.length === 1) return { kind: 'serving', count: servings[0]! };

  // 5. Explicit package counts/fractions ("all of it", "en hel bøtte", "half of it", "To bøtter").
  const packages: number[] = [];
  const addPkg = (v: number | null, s: number, e: number) => {
    if (v !== null && v > 0) {
      used.push([s, e]);
      if (!packages.some(p => approx(p, v))) packages.push(v);
    }
  };
  for (const m of nonRate.matchAll(new RegExp(wholePackPattern.source, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || definitionPredicateAfter.test(nonRate.slice(e))) {
      ignored.push([s, e]);
      continue;
    }
    if (governsForeignFood(nonRate.slice(0, s), nonRate.slice(e), targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    addPkg(1, s, e);
  }
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d])(${spokenFractionPattern}|${numericFractionToken}|${cardinalToken})\\s+${det}(${optQual})(${packageNoun})\\b`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || definitionPredicateAfter.test(nonRate.slice(e))) {
      ignored.push([s, e]);
      continue;
    }
    const tok = normWs(m[1]!).toLowerCase();
    const qual = m[2] ?? '';
    const pkgWord = m[3]!;
    const before = nonRate.slice(Math.max(0, s - 24), s);
    if (governsForeignFood(nonRate.slice(0, s), `${qual} ${nonRate.slice(e)}`, targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    addPkg(tok === 'to' ? (isDanishNumericTo(before, ` ${pkgWord}`, danishClause) ? 2 : null) : parseCountToken(tok), s, e);
  }
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d])(${subUnitFractionPattern})\\s+(?:(?:of|af)\\s+)?(?:it|this|that|det|den|denne|dette)\\b|\\bhalvdelen\\b(?!\\s+af\\b)`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    if (overlapsAny(s, e)) continue;
    const { sentence, clauseBefore } = sentenceAround(nonRate, s, e);
    const after = nonRate.slice(e);
    if (isNonConsumptionSentence(sentence, clauseBefore) || definitionPredicateAfter.test(after)) {
      ignored.push([s, e]);
      continue;
    }
    const determinerFollowedByAmount = /\b(?:this|that|det|den|denne|dette)$/iu.test(m[0]) && /^\s*(?:\d|\()/u.test(after);
    if (determinerFollowedByAmount || governsForeignFood(nonRate.slice(0, s), after, targetHints)) {
      rejected.push([s, e]);
      continue;
    }
    const v = m[1] ? parseCountToken(m[1]) : 0.5;
    if (v !== null && v < 1) addPkg(v, s, e);
  }
  if (packages.length > 1) return { kind: 'conflict' };
  if (packages.length === 1) return { kind: 'package', count: packages[0]! };
  // Core invariant: an unconsumed sub-unit fraction must never degrade into "none" (which defaults single-unit photos to 100%).
  if (hasUnconsumedFraction(nonRate, [...used, ...ignored], nonRate)) return { kind: 'conflict' };
  return { kind: 'none' };
}

export function hasExplicitExactPortion(text: string, targetHints?: ReadonlySet<string>, allowPredicatePortion = false): boolean {
  if (!text.trim() || hasUncertainPortion(text)) return false;
  const ev = extractPortionEvidence(text, { targetHints, allowPredicatePortion });
  return ev.kind === 'mass_vol' || ev.kind === 'serving' || ev.kind === 'package';
}

export function hasForeignFoodQuantity(text: string, targetHints: ReadonlySet<string>): boolean {
  if (!text.trim() || targetHints.size === 0) return false;
  const nonRate = stripRatesAndMacros(text);
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d.,])(${num})\\s*(${massUnit})(?![\\p{L}\\d])`, 'giu'))) {
    if (governsForeignFood(nonRate.slice(0, m.index!), nonRate.slice(m.index! + m[0].length), targetHints)) return true;
  }
  for (const m of nonRate.matchAll(new RegExp(`(?<![\\p{L}\\d.,/-])(${numericFractionToken}|${cardinalToken})(?![\\p{L}\\d.,/-])`, 'giu'))) {
    const s = m.index!;
    const e = s + m[0].length;
    const before = nonRate.slice(Math.max(0, s - 20), s);
    const after = nonRate.slice(e, e + 24);
    if (/#\s*$/u.test(before) || nonCountPrefix.test(before) || nonCountSuffix.test(after)) continue;
    const raw = m[1]!.toLowerCase();
    if (raw === 'to' && !isDanishNumericTo(before, after, danishClausePattern.test(nonRate))) continue;
    if (governsForeignFood(nonRate.slice(0, s), nonRate.slice(e), targetHints)) return true;
  }
  return false;
}

function quoteAppearsIn(quote: string, nonRate: string): boolean {
  const q = normWs(quote).toLowerCase();
  const hay = normWs(nonRate).toLowerCase();
  if (!q || !hay) return false;
  for (let i = hay.indexOf(q); i !== -1; i = hay.indexOf(q, i + 1)) {
    const before = i > 0 ? hay[i - 1]! : ' ';
    const after = i + q.length < hay.length ? hay[i + q.length]! : ' ';
    if (!/[\p{L}\d]/u.test(before) && !/[\p{L}\d]/u.test(after)) return true;
  }
  return false;
}

function columnKeyFor(kind: LabelBasis['kind'], quantity?: number | null, unit?: string | null): ColumnKey | null {
  if (kind === 'per_100g') return { kind: 'mass_vol', dimension: 'g', amount: 100 };
  if (kind === 'per_100ml') return { kind: 'mass_vol', dimension: 'ml', amount: 100 };
  if (kind === 'per_amount') {
    if (quantity == null || !unit || unit === 'serving') return null;
    const canon = canonicalQuantity(quantity, unit);
    return canon ? { kind: 'mass_vol', dimension: canon.dimension, amount: canon.value } : null;
  }
  return kind === 'per_serving' ? { kind: 'serving', amount: quantity ?? 1 } : null;
}

function verifyNutrientsAtScale(proposed: LabelNutrients, column: ColumnValues, scale: number, tolKcal = 1.5): boolean {
  if (!Number.isFinite(scale) || scale <= 0 || Math.abs(proposed.energyKcal - column.energyKcal * scale) > tolKcal) return false;
  return macroFields.every(f => proposed[f] == null || (column[f] != null && Math.abs(proposed[f]! - column[f]! * scale) <= 0.35));
}

function verifyBasisAgainstColumn(basis: LabelBasis, column: ColumnValues): boolean {
  const energyOk = basis.energyUnit === 'kj'
    ? Math.abs(basis.energy - (column.energyKj ?? column.energyKcal * kjPerKcal)) <= 5
    : Math.abs(basis.energy - column.energyKcal) <= 0.5;
  return energyOk && macroFields.every(f => basis[f] == null || (column[f] != null && Math.abs(basis[f]! - column[f]!) <= 0.25));
}

function parseBasisPortion(basis: LabelBasis | undefined): RequestedPortion | null | 'invalid' {
  if (!basis) return null;
  if ((basis.consumedQuantity === undefined) !== (basis.consumedUnit === undefined)) return 'invalid';
  if ((basis.packageQuantity === undefined) !== (basis.packageUnit === undefined)) return 'invalid';
  if (basis.consumedQuantity === undefined) return null;
  const unit = basis.consumedUnit!;
  if (unit === 'serving' || unit === 'package') {
    const pkg = basis.packageQuantity !== undefined && basis.packageUnit ? canonicalQuantity(basis.packageQuantity, basis.packageUnit) : null;
    if (basis.packageQuantity !== undefined && !pkg) return 'invalid';
    return { kind: unit, count: basis.consumedQuantity * (basis.itemCount ?? 1), ...(pkg ? { packageTotal: pkg } : {}) };
  }
  const canon = canonicalQuantity(basis.consumedQuantity, unit);
  return canon
    ? { kind: 'mass_vol', dimension: canon.dimension, total: canon.value * (basis.itemCount ?? 1), ...(basis.itemCount !== undefined ? { itemCount: basis.itemCount } : {}) }
    : 'invalid';
}

export const bareMassOrVolPattern = new RegExp(`(?<![\\p{L}\\d.,])${num}\\s*${massUnit}(?![\\p{L}\\d])`, 'iu');

function quoteMatchesEvidence(quoted: PortionEvidence, evidence: PortionEvidence, quoteText: string): boolean {
  if (quoted.kind === 'none' && evidence.kind === 'none') {
    return !bareMassOrVolPattern.test(quoteText) && !hasUncertainPortion(quoteText);
  }
  if (quoted.kind === 'mass_vol' && evidence.kind === 'mass_vol') {
    return quoted.dimension === evidence.dimension && approx(quoted.total, evidence.total, 0.05);
  }
  if ((quoted.kind === 'serving' || quoted.kind === 'package') && quoted.kind === evidence.kind) {
    return approx(quoted.count, evidence.count);
  }
  return quoted.kind === 'package' && evidence.kind === 'mass_vol' && evidence.packageFraction !== undefined && approx(quoted.count, evidence.packageFraction);
}

function textMentionsTarget(text: string, targetHints: ReadonlySet<string>, rateStems?: ReadonlySet<string>): boolean {
  if (targetHints.size === 0 && (!rateStems || rateStems.size === 0)) return false;
  for (const word of text.toLowerCase().match(/[\p{L}-]+/gu) ?? []) {
    if (isFoodCandidate(word) && matchesTargetOrRate(word, targetHints, rateStems)) return true;
  }
  return false;
}

export function groundedLabelNutrients(sourceText: string, nutrients: LabelNutrients, basis?: LabelBasis, mealName?: string): boolean {
  if (!sourceText.trim() || hasUncertainPortion(sourceText)) return false;
  const requested = parseBasisPortion(basis);
  if (requested === 'invalid') return false;
  const columns = extractColumnKeys(sourceText);
  const rawNonRate = stripRatesAndMacros(sourceText);
  const candidateHints = mealName ? buildTargetMealHints(mealName) : new Set<string>();
  const targetHints = textMentionsTarget(rawNonRate, candidateHints) ? candidateHints : undefined;
  const danishClause = danishClausePattern.test(sourceText);

  if (columns.length === 0) {
    if (basis?.portionQuote !== undefined && !quoteAppearsIn(basis.portionQuote, rawNonRate)) return false;
    if (basis && basis.kind !== 'total') return false;
    const energies = extractEnergies(sourceText);
    const macros = extractMacros(sourceText);
    const energyOk = energies.some(e => {
      const kcal = e.unit === 'kj' ? e.value / kjPerKcal : e.value;
      return Math.abs(nutrients.energyKcal - kcal) <= (e.unit === 'kj' ? 1.5 : 0.5) &&
        (!basis || (basis.energyUnit === e.unit && approx(basis.energy, e.value, 0.5)));
    });
    return energyOk && macroFields.every(f => nutrients[f] == null || macros[f].some(v => Math.abs(nutrients[f]! - v) <= 0.25));
  }

  const targetKey = basis ? columnKeyFor(basis.kind, basis.basisQuantity, basis.basisUnit) : columns.length === 1 ? columns[0]!.key : null;
  if (!targetKey) return false;
  const matched = columns.filter(e => sameColumnKey(e.key, targetKey));
  if (matched.length === 0) return false;

  const colText = columnEvidenceText(sourceText, targetKey);
  const energies = extractEnergies(colText);
  const macros = extractMacros(colText);
  const pickedEnergy = basis
    ? energies.find(e => e.unit === basis.energyUnit && approx(e.value, basis.energy, 0.5))
    : energies.length === 1 ? energies[0] : undefined;
  if (!pickedEnergy) return false;
  if (basis && !macroFields.every(f => basis[f] == null || macros[f].some(v => Math.abs(basis[f]! - v) <= 0.25))) return false;

  const colValues: ColumnValues = {
    energyKcal: pickedEnergy.unit === 'kj' ? pickedEnergy.value / kjPerKcal : pickedEnergy.value,
    proteinGrams: basis?.proteinGrams ?? (macros.proteinGrams.length === 1 ? macros.proteinGrams[0]! : null),
    carbohydratesGrams: basis?.carbohydratesGrams ?? (macros.carbohydratesGrams.length === 1 ? macros.carbohydratesGrams[0]! : null),
    fatGrams: basis?.fatGrams ?? (macros.fatGrams.length === 1 ? macros.fatGrams[0]! : null),
    fiberGrams: basis?.fiberGrams ?? (macros.fiberGrams.length === 1 ? macros.fiberGrams[0]! : null),
  };

  if (targetKey.kind === 'mass_vol') {
    const scopedNonRate = isolateTargetClauses(rawNonRate, targetHints);
    if (basis?.portionQuote !== undefined && !quoteAppearsIn(basis.portionQuote, scopedNonRate)) return false;
    const ev = extractPortionEvidence(sourceText, { targetHints, danishClause });
    if (ev.kind !== 'mass_vol' || ev.dimension !== targetKey.dimension) return false;
    if (basis?.portionQuote !== undefined && !quoteMatchesEvidence(extractPortionEvidence(basis.portionQuote, { targetHints, danishClause }), ev, basis.portionQuote)) return false;
    if (requested) {
      if (requested.kind === 'mass_vol') {
        if (requested.dimension !== targetKey.dimension || !approx(requested.total, ev.total, 0.05)) return false;
      } else if (requested.kind === 'package' && ev.packageFraction !== undefined) {
        if (!approx(requested.count, ev.packageFraction)) return false;
        if (requested.packageTotal && (requested.packageTotal.dimension !== targetKey.dimension || !approx(requested.packageTotal.value * requested.count, ev.total, 0.05))) return false;
      } else {
        return false;
      }
    }
    return verifyNutrientsAtScale(nutrients, colValues, ev.total / targetKey.amount);
  }

  const rateNouns = matched.map(e => (e.key.kind === 'serving' ? e.key.noun : undefined)).filter((n): n is string => Boolean(n));
  const rateStems = new Set(rateNouns.map(stemNoun));
  const nonGenericRateStems = new Set([...rateStems].filter(s => !nonFoodWords.has(s)));
  const servingHints = textMentionsTarget(rawNonRate, candidateHints, nonGenericRateStems)
    ? new Set([...candidateHints, ...nonGenericRateStems])
    : undefined;
  const scopedNonRate = isolateTargetClauses(rawNonRate, servingHints, nonGenericRateStems);
  if (basis?.portionQuote !== undefined && !quoteAppearsIn(basis.portionQuote, scopedNonRate)) return false;
  const singleRate = approx(targetKey.amount, 1) && rateNouns.length > 0;
  const counts = extractItemCounts(scopedNonRate, rateNouns, singleRate, danishClause, servingHints);
  if (counts.length !== 1) return false;
  const count = counts[0]!;
  if (basis?.portionQuote !== undefined) {
    const qCounts = extractItemCounts(basis.portionQuote, rateNouns, singleRate, danishClause, servingHints);
    if (qCounts.length !== 1 || !approx(qCounts[0]!, count)) return false;
  }
  if (requested && ((requested.kind !== 'serving' && requested.kind !== 'package') || !approx(requested.count, count))) return false;
  return verifyNutrientsAtScale(nutrients, colValues, count / targetKey.amount);
}

function isEvidencedSingleUnit(facts: NutritionLabelPhotoFacts): boolean {
  if (facts.servingsPerPackage !== null) return approx(facts.servingsPerPackage, 1, 0.05);
  const pkg = facts.packageQuantity !== null && facts.packageUnit ? canonicalQuantity(facts.packageQuantity, facts.packageUnit) : null;
  const srv = facts.servingQuantity !== null && facts.servingUnit ? canonicalQuantity(facts.servingQuantity, facts.servingUnit) : null;
  return pkg !== null && srv !== null && pkg.dimension === srv.dimension && approx(pkg.value, srv.value, Math.max(1, pkg.value * 0.02));
}

function resolvePhotoScale(
  facts: NutritionLabelPhotoFacts,
  columnKey: ColumnKey,
  ev: PortionEvidence,
  requested: RequestedPortion | null | 'invalid',
): { readonly kind: 'scale'; readonly scale: number } | { readonly kind: 'missing_portion' | 'mismatch' } {
  if (requested === 'invalid' || ev.kind === 'conflict') return { kind: 'mismatch' };
  const pkg = facts.packageQuantity !== null && facts.packageUnit ? canonicalQuantity(facts.packageQuantity, facts.packageUnit) : null;
  const srv = facts.servingQuantity !== null && facts.servingUnit ? canonicalQuantity(facts.servingQuantity, facts.servingUnit) : null;
  const singleUnit = isEvidencedSingleUnit(facts);

  // Express the evidenced consumption in mass/volume and/or serving count where known.
  let evMass: { readonly dimension: MassDimension; readonly total: number } | null;
  let evServings: number | null;
  let evPackages: number | null = null;
  if (ev.kind === 'none') {
    if (!singleUnit) return { kind: 'missing_portion' };
    evMass = pkg ? { dimension: pkg.dimension, total: pkg.value } : null;
    evServings = 1;
    evPackages = 1;
  } else if (ev.kind === 'mass_vol') {
    evMass = { dimension: ev.dimension, total: ev.total };
    evServings = srv && srv.dimension === ev.dimension ? ev.total / srv.value : null;
    evPackages = ev.packageFraction ?? (pkg && pkg.dimension === ev.dimension ? ev.total / pkg.value : null);
  } else if (ev.kind === 'serving') {
    evServings = ev.count;
    evMass = srv ? { dimension: srv.dimension, total: srv.value * ev.count } : null;
  } else {
    evPackages = ev.count;
    evMass = pkg ? { dimension: pkg.dimension, total: pkg.value * ev.count } : null;
    evServings = facts.servingsPerPackage !== null ? facts.servingsPerPackage * ev.count : (singleUnit ? ev.count : null);
  }

  if (requested) {
    if (requested.kind === 'mass_vol') {
      if (!evMass || evMass.dimension !== requested.dimension || !approx(requested.total, evMass.total, 0.5)) return { kind: 'mismatch' };
      if (ev.kind === 'mass_vol' && ev.itemCount !== undefined && requested.itemCount !== undefined && !approx(requested.itemCount, ev.itemCount)) return { kind: 'mismatch' };
    } else if (requested.kind === 'serving') {
      if (evServings === null || !approx(requested.count, evServings, 0.05)) return { kind: 'mismatch' };
    } else if (evPackages === null || !approx(requested.count, evPackages, 0.05)) {
      return { kind: 'mismatch' };
    } else if (requested.packageTotal && pkg && (requested.packageTotal.dimension !== pkg.dimension || !approx(requested.packageTotal.value, pkg.value, 1))) {
      return { kind: 'mismatch' };
    }
  }

  if (columnKey.kind === 'mass_vol') {
    if (!evMass) return { kind: 'missing_portion' };
    return evMass.dimension === columnKey.dimension ? { kind: 'scale', scale: evMass.total / columnKey.amount } : { kind: 'mismatch' };
  }
  return evServings !== null ? { kind: 'scale', scale: evServings / columnKey.amount } : { kind: 'missing_portion' };
}

export function productMatchesMealName(productName: string | null, mealName: string): boolean {
  if (!productName) return true;
  const words = (text: string) => new Set(
    (text.toLowerCase().match(/[\p{L}\d]{2,}/gu) ?? []).filter(w => !productFilterStop.has(w)),
  );
  const pWords = words(productName);
  const mWords = words(mealName);
  return pWords.size === 0 || mWords.size === 0 || [...pWords].some(w => mWords.has(w));
}

export function evaluatePhotoLabelNutrients(
  facts: NutritionLabelPhotoFacts,
  effectivePortionText: string,
  mealName: string,
  nutrients: LabelNutrients,
  basis?: LabelBasis,
  targetHints?: ReadonlySet<string>,
  allowPredicatePortion = false,
): PhotoLabelMatch {
  if (facts.columns.length === 0) return 'mismatch';
  if (effectivePortionText.trim() && hasUncertainPortion(effectivePortionText)) return 'mismatch';
  if (!productMatchesMealName(facts.productName, mealName)) return 'mismatch';

  const hints = targetHints ?? buildTargetMealHints(mealName, facts.productName);
  const danishClause = danishClausePattern.test(effectivePortionText);
  const ev = effectivePortionText.trim()
    ? extractPortionEvidence(effectivePortionText, { targetHints: hints, danishClause, allowPredicatePortion })
    : { kind: 'none' as const };
  if (ev.kind === 'conflict') return 'mismatch';
  if (ev.kind === 'none' && !isEvidencedSingleUnit(facts)) return 'missing_portion';

  if (basis?.portionQuote !== undefined) {
    if (hasUncertainPortion(basis.portionQuote)) return 'mismatch';
    const scopedNonRate = isolateTargetClauses(stripRatesAndMacros(effectivePortionText), hints);
    if (!quoteAppearsIn(basis.portionQuote, scopedNonRate)) return 'mismatch';
    const quoted = extractPortionEvidence(basis.portionQuote, { targetHints: hints, danishClause, allowPredicatePortion });
    if (!quoteMatchesEvidence(quoted, ev, basis.portionQuote)) return 'mismatch';
  }

  const requested = parseBasisPortion(basis);
  if (requested === 'invalid') return 'mismatch';
  const targetKey = basis && basis.kind !== 'total' ? columnKeyFor(basis.kind, basis.basisQuantity, basis.basisUnit) : null;
  let sawMissing = false;

  for (const col of facts.columns) {
    const colKey = columnKeyFor(col.basisKind, col.basisKind === 'per_serving' ? 1 : col.basisQuantity, col.basisUnit);
    if (!colKey || (targetKey && !sameColumnKey(colKey, targetKey))) continue;
    const colValues: ColumnValues = {
      energyKcal: col.energyUnit === 'kj' ? col.energyValue / kjPerKcal : col.energyValue,
      energyKj: col.energyUnit === 'kj' ? col.energyValue : null,
      proteinGrams: col.proteinGrams,
      carbohydratesGrams: col.carbohydratesGrams,
      fatGrams: col.fatGrams,
      fiberGrams: col.fiberGrams,
    };
    if (basis && basis.kind !== 'total' && !verifyBasisAgainstColumn(basis, colValues)) continue;
    const resolved = resolvePhotoScale(facts, colKey, ev, requested);
    if (resolved.kind === 'missing_portion') { sawMissing = true; continue; }
    if (resolved.kind === 'scale' && verifyNutrientsAtScale(nutrients, colValues, resolved.scale, 1.5)) return 'matched';
  }
  return sawMissing ? 'missing_portion' : 'mismatch';
}
