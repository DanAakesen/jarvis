// Use literal words derived from the owner's description. Raw descriptions are never interpolated as X query syntax.
const ignored = new Set((
  'a an the and for of to in at on as with by from that this their our my me i am is are be has have was will ' +
  'any all anything something every whenever when about interested interesting important interestingly care want would please tell give show get keep ' +
  'watch notify notifications alert alerts mentions mention posts post tweets tweet talking talks says said shares sharing news updates update latest new ' +
  'only related relating regarding concerning including specifically follow following which who you if they he she him her his their them talks discusses discuss discussing note ' +
  'let know love hear interested inform please can could whenever mention mentions says say want looking like updates updated keep relevant ' +
  'jeg mig min mit om fra og med til på når som der er alle alt gerne omkring nyheder opdateringer nyt nye opslag besked'
).split(/\s+/u));
const actions: string[][] = [
  ['release', 'releases', 'released', 'launch', 'launches', 'launched', 'available', 'availability'],
  ['outage', 'outages', 'downtime', 'down'],
  ['reset', 'resets', 'resetting'],
  ['increase', 'increases', 'increased', 'raised'],
  ['price', 'prices', 'pricing'],
  ['model', 'models'],
  ['limit', 'limits', 'quota', 'quotas'],
];
const predicates = new Set(['release', 'outage', 'reset', 'increase']);
const domains = new Set(['ai', 'model', 'product', 'products', 'feature', 'features', 'tool', 'tools', 'limit', 'technology']);
const generic = new Set([...actions.flat(), 'ai', 'product', 'products', 'feature', 'features', 'tool', 'tools', 'announcement', 'announcements', 'topic', 'topics', 'things', 'stuff', 'someone', 'person', 'it', 'technology', 'today']);
const words = (s: string) => s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+(?:[-.][\p{L}\p{N}]+)*/gu) ?? [];
type Term = string[];

function terms(fragment: string): Term[] {
  const found: Term[] = [];
  const add = (alts: Term) => {
    if (alts.length && !found.some(term => term[0] === alts[0])) found.push(alts);
  };
  const rest = fragment.replace(/["“]([^"”]+)["”]/gu, (_, quoted: string) => {
    const phrase = words(quoted).join(' ');
    if (phrase.length && phrase.length <= 72) add([phrase]);
    return ' ';
  });
  for (const word of words(rest)) {
    if (word.length < 2 || word.length > 72 || ignored.has(word)) continue;
    add(actions.find(group => group.includes(word)) ?? [word]);
  }
  return found.some(term => term[0] === 'limit') ? found.filter(term => term[0] !== 'usage') : found;
}

function queryTerm(term: Term): string {
  const quoted = term.map(word => '"' + word + '"');
  return quoted.length === 1 ? quoted[0]! : '(' + quoted.join(' OR ') + ')';
}

const exclusions = /\b(?:but\s+not|(?:do\s+not|don't|never)\s+(?:show|include|send)|not\s+interested\s+in|except(?:\s+for)?|excluding|exclude|ignore|avoid|without|not|undtagen|uden|ikke)\b/iu;

const negativeTerms = (fragments: string[]) =>
  fragments.flatMap(fragment => fragment.split(/\s+(?:or|eller)\s+|,/iu).map(terms)).filter(group => group.length);

function excludedBy(negative: Term[][], text: string): boolean {
  const body = ' ' + words(text).join(' ') + ' ';
  const present = (term: Term) => term.some(word => body.includes(' ' + word + ' '));
  return negative.some(group => group.every(present));
}

/** The owner's explicit exclusions alone ("but not ..."), for a person watch whose provider rule requires no words. */
export function compileXExclusion(interest: string): ((text: string) => boolean) | null {
  const negative = negativeTerms(interest.split(exclusions).slice(1));
  return negative.length ? text => excludedBy(negative, text) : null;
}

export function compileXInterest(interest: string) {
  const [include = '', ...exclude] = interest.split(exclusions);
  const alternatives = include.split(/\s+(?:or|eller)\s+/iu).map(terms);
  if (!alternatives.length || alternatives.length > 4 || alternatives.some(group => !group.length)) return null;
  // "Codex limits reset or increase" shares its subject across both predicates.
  for (let i = 1; i < alternatives.length; i++) {
    if (alternatives[i]!.every(term => predicates.has(term[0]!))) {
      alternatives[i] = [...alternatives[i - 1]!.filter(term => !predicates.has(term[0]!)), ...alternatives[i]!];
    }
  }
  // "OpenAI or Anthropic model releases" also shares the trailing description with the first subject.
  for (let i = alternatives.length - 2; i >= 0; i--) {
    const left = alternatives[i]!;
    const right = alternatives[i + 1]!;
    if (left.every(term => !generic.has(term[0]!)) && right.length > 1 && !generic.has(right[0]![0]!) &&
        right.some(term => predicates.has(term[0]!))) {
      alternatives[i] = [...left, ...right.slice(1)];
    }
  }
  if (alternatives.some(group => !group.some(term => !generic.has(term[0]!)) &&
      !(group.some(term => domains.has(term[0]!)) && group.some(term => predicates.has(term[0]!))))) return null;
  const negative = negativeTerms(exclude);
  // The provider filters on distinctive subjects. Check the rest of each interest against the actual Post locally.
  const candidates = alternatives.map(group =>
    [...group.filter(term => !generic.has(term[0]!)), ...group.filter(term => generic.has(term[0]!))].slice(0, 3));
  function makeQuery() {
    const clauses = [...new Set(candidates.map(terms => terms.map(queryTerm).join(' ')))];
    return clauses.length === 1 ? clauses[0]! : '(' + clauses.map(c => '(' + c + ')').join(' OR ') + ')';
  }
  let query = makeQuery();
  while (Buffer.byteLength(query) > 440) {
    const longest = candidates.filter(group => group.length > 1 && !generic.has(group[0]![0]!))
      .sort((a, b) => b.map(queryTerm).join(' ').length - a.map(queryTerm).join(' ').length)[0];
    if (!longest) return null;
    longest.pop();
    query = makeQuery();
  }
  for (const group of negative) {
    if (group.length !== 1) continue;
    const excluded = group[0]!.map(word => ' -"' + word + '"').join('');
    if (Buffer.byteLength(query + excluded) <= 440) query += excluded;
  }
  const excluded = (text: string) => excludedBy(negative, text);
  return {
    query,
    excluded,
    matches(text: string) {
      const body = ' ' + words(text).join(' ') + ' ';
      const present = (term: Term) => term.some(word => body.includes(' ' + word + ' '));
      return !excluded(text) && alternatives.some(group => group.every(present));
    },
  };
}

// Separate listed interests before applying the within-clause AND/OR logic. Preserve quoted phrases
// and explicit exclusions. A comma introducing "including ..." qualifies the preceding subject.
export function compileWatchInterests(interest: string) {
  const clauses: string[] = [];
  const exclusionAt = interest.search(exclusions);
  const positive = exclusionAt < 0 ? interest : interest.slice(0, exclusionAt);
  const excluded = exclusionAt < 0 ? '' : ' ' + interest.slice(exclusionAt);
  let start = 0;
  for (const delimiter of positive.matchAll(/"[^"]*"|“[^”]*”|[,;\n]+|\.(?=\s+\p{Lu})|\s+(?:and updates? (?:to|on)|formerly known as)\s+/gu)) {
    if (delimiter[0].startsWith('"') || delimiter[0].startsWith('“')) continue;
    const end = delimiter.index + delimiter[0].length;
    if (delimiter[0] === ',' && /^\s*(?:including|such as|for example)\b/iu.test(positive.slice(end))) continue;
    const clause = positive.slice(start, delimiter.index).trim();
    if (clause) clauses.push(clause);
    start = end;
  }
  const last = positive.slice(start).trim();
  if (last) clauses.push(last);
  return clauses.flatMap(clause => {
    const compiled = compileXInterest(clause + excluded);
    return compiled ? [compiled] : [];
  });
}

export const canMatchXInterest = (interest: string): boolean => compileWatchInterests(interest).length > 0;
