import { findingCategories, type FindingCategory } from './types.js';

type Language = 'da' | 'en';

const categoryWords: Record<Language, Record<FindingCategory, string>> = {
  en: {
    deadline: 'deadlines', clash: 'calendar clashes', travel: 'travel', todo: 'tasks', prep: 'preparation',
    news: 'news', weather: 'weather', status: 'status', suggestion: 'general suggestions',
  },
  da: {
    deadline: 'deadlines', clash: 'kalenderkonflikter', travel: 'rejser', todo: 'opgaver', prep: 'forberedelse',
    news: 'nyheder', weather: 'vejr', status: 'status', suggestion: 'generelle forslag',
  },
};

const scopeWords: Record<Language, Record<string, string>> = {
  en: { all: 'They cover all personal and work suggestions.', personal: 'They cover personal suggestions only.', work: 'They cover work suggestions only.' },
  da: { all: 'De dækker både personlige forslag og arbejdsforslag.', personal: 'De dækker kun personlige forslag.', work: 'De dækker kun arbejdsforslag.' },
};

const stateWords = {
  en: { paused: 'Automatic suggestions are paused.', on: 'Automatic suggestions are on.', allKinds: 'Every kind of suggestion is on.', off: 'Not suggested' },
  da: { paused: 'Automatiske forslag er sat på pause.', on: 'Automatiske forslag er slået til.', allKinds: 'Alle slags forslag er slået til.', off: 'Foreslås ikke' },
} as const;

const known = new Set<string>(findingCategories);

/**
 * What the owner's proactive preferences are, from the typed fields of a `read` only (pause, scope and which kinds are on). The `preferences`
 * sentences and the help text are never used. Any other shape, such as help or an incomplete category list, gives nothing, so the answer is
 * never a guess about what is switched on.
 */
export function proactivePreferencesReadout(result: unknown, _input: unknown, language: Language = 'en'): string | undefined {
  try {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return undefined;
    const value = result as Record<string, unknown>;
    if (value.operation !== 'read' || typeof value.paused !== 'boolean') return undefined;
    const scope = typeof value.suggestionScope === 'string' && Object.hasOwn(scopeWords.en, value.suggestionScope) ? value.suggestionScope : undefined;
    if (scope === undefined || !Array.isArray(value.categories) || value.categories.length !== findingCategories.length) return undefined;
    const off = new Set<string>();
    const seen = new Set<string>();
    for (const entry of value.categories as unknown[]) {
      if (entry === null || typeof entry !== 'object') return undefined;
      const { id, enabled } = entry as Record<string, unknown>;
      if (typeof id !== 'string' || !known.has(id) || seen.has(id) || typeof enabled !== 'boolean') return undefined;
      seen.add(id);
      if (!enabled) off.add(id);
    }
    const lang: Language = language === 'da' ? 'da' : 'en';
    const words = stateWords[lang];
    const disabled = findingCategories.filter(id => off.has(id)).map(id => categoryWords[lang][id]);
    return [
      value.paused ? words.paused : words.on,
      scopeWords[lang][scope],
      disabled.length === 0 ? words.allKinds : `${words.off}: ${disabled.join(', ')}.`,
    ].join(' ');
  } catch {
    return undefined;
  }
}
