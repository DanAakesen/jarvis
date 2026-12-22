/** Suppress a fallback only when all three server values at display precision already appear as list items. */
export function includesNutritionList(text: string, presentation: string): boolean {
  // Code examples are not rendered nutrition lists. Prefer the server fallback in that case.
  if (/(?:^|\n)\s*(?:```|~~~)/u.test(text)) return false;
  const normalize = (line: string) => {
    const plain = line.replace(/\*\*/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase();
    // Match the whole-number presentation rule without converting unknowns to zero.
    return plain.replace(/^(protein|calories|fat): (\d+(?:\.\d+)?) (g|kcal)$/u,
      (original, nutrient: string, amount: string, unit: string) => Number.isFinite(Number(amount))
        ? `${nutrient}: ${Math.round(Number(amount))} ${unit}` : original);
  };
  const expected = presentation.split('\n').filter(line => /^- (Protein|Calories|Fat):/u.test(line))
    .map(line => normalize(line.slice(2)));
  const items = new Set(text.split('\n').filter(line => /^\s*(?:[-*]|\d+[.)])\s+/u.test(line))
    .map(line => normalize(line.replace(/^\s*(?:[-*]|\d+[.)])\s+/u, ''))));
  return expected.length === 3 && expected.every(line => items.has(line));
}

const statedCalories = /\d\s*(?:kcal|kj|kalorier|calories)\b|\b(?:calories|kalorier|energy|energi)\**\s*:\s*\**\s*(?:(?:ca\.?|about|~|≈)\s*)?\d/iu;

// A figure per 100 g/ml or per dl describes a product, not what was eaten.
const rate = String.raw`(?:\bpr\.?|\bper|\/)\s*(?:100\s*(?:g|gr|grams?|ml|milliliters?)|dl)\b`;
const amount = String.raw`\d+(?:[.,]\d+)?(?:\s*(?:kcal|kj|kalorier|calories))?`;
const amounts = String.raw`${amount}(?:\s*\/\s*${amount})*`;
const rateFigures = new RegExp(String.raw`${amounts}\s*\(?\s*${rate}|${rate}[^\d\n.;,]{0,20}?(?:(?:ca\.?|about|~|≈)\s*)?${amounts}`, 'giu');
const rateHeading = new RegExp(String.raw`${rate}.*:$`, 'iu');

/**
 * Keep one canonical nutrition list while preserving surrounding meal/uncertainty text.
 * A reference lookup may cover only part of a meal, so it never adds a second total to a reply that states its own.
 */
export function presentNutritionList(text: string, presentation: string): string {
  const canonical = presentation.split('\n').filter(line => /^- (Protein|Calories|Fat|Carbohydrates|Fiber):/u.test(line));
  if (!canonical.length) return text;
  const lines = text.split('\n');
  let fenced = false;
  let ownTotal = false;
  let underRateHeading = false;
  const blocks: { start: number; end: number }[] = [];
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/u.test(line)) fenced = !fenced;
    const plain = line.replace(/\*\*/gu, '').trim();
    if (plain && !/^(?:[-*]|\d+[.)])\s+/u.test(plain)) underRateHeading = rateHeading.test(plain);
    ownTotal ||= !fenced && !underRateHeading && statedCalories.test(plain.replace(rateFigures, ''));
    const nutrient = !fenced && /^\s*(?:[-*]|\d+[.)])\s+(?:Protein|Calories|Fat|Carbohydrates|Fiber):/iu.test(line.replace(/\*\*/gu, ''));
    if (nutrient) {
      const previous = blocks.at(-1);
      if (previous?.end === index) previous.end = index + 1;
      else blocks.push({ start: index, end: index + 1 });
    }
  }
  const selected = blocks.find(block => includesNutritionList(lines.slice(block.start, block.end).join('\n'), presentation));
  if (!selected) return ownTotal ? text : `${text}\n\n${presentation}`;
  return [...lines.slice(0, selected.start), ...canonical, ...lines.slice(selected.end)].join('\n');
}
