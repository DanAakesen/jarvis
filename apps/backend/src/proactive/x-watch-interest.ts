// Use literal words derived from the owner's description. Raw descriptions are never interpolated as X query syntax.
const ignored = new Set((
  'a an the and for of to in at on as with by from that this these those their its our your my me i we am is are be has have had was were been being will ' +
  'do does did might should must shall also just into onto than then because since especially particularly ' +
  'any all anything something every whenever when what how why where whether about interested interesting important interestingly care want would please tell give show get keep ' +
  'watch notify notifications alert alerts mentions mention posts post tweets tweet talking talks says said shares sharing news updates update latest new ' +
  'only related relating regarding concerning including specifically follow following which who whose you if they he she him her his them discusses discuss discussing note ' +
  'let know love hear inform can could looking like updated relevant pertinent applicable applicability ' +
  'jeg mig min mit vores vor dens dets deres det om fra og med til på når som der er alle alt gerne omkring hvad hvordan hvis ' +
  'kan kunne vil ville skal skulle har havde være blev bliver også især særligt nyhed nyheder opdatering opdateringer nyt nye opslag besked ' +
  'fortæl følg følge høre vide interesseret interessant interessante vigtig vigtigt vigtige betydning'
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
const rawTokens = (s: string) => s.normalize('NFKC').match(/[\p{L}\p{N}]+(?:[-.][\p{L}\p{N}]+)*/gu) ?? [];
const words = (s: string) => rawTokens(s).map(token => token.toLowerCase());
type Term = string[];

const quotedSpan = /"[^"]*"|“[^”]*”/gu;
const relevanceNounPattern = '(?:rel[ae]v[ae]?n(?:c[ey]|s+e?|z)|applicability|betydning)';
const relevanceAdjPattern = '(?:rel[ae]v[ae]?nt(?:ly|e)?|pertinent|applicable)';
const relevanceWordPattern = '(?:' + relevanceNounPattern + '|' + relevanceAdjPattern + ')';
const relevanceNounExact = new RegExp('^' + relevanceNounPattern + '$', 'iu');
const relevanceWordExact = new RegExp('^' + relevanceWordPattern + '$', 'iu');
const ownerPossessive = new Set(['my', 'our', 'min', 'mit', 'mine', 'vores', 'vor']);
const ownerPronoun = new Set(['me', 'myself', 'ourselves', 'mig', 'jeg']);
const ownerSubjectVerb = /\b(?:i['’](?:m|ve|d|ll)|we['’](?:re|ve|d|ll)|(?:i|we)\s+(?:am|are|use|using|work|working|build|building|run|running|have|need|want|care|do|doing|plan|planning)|vi\s+(?:bruger|bygger|arbejder|har|laver|kører))\b/iu;
const anaphoricPronoun = /\b(?:it|it['’]s|its|they|this|that|their|det|den|de|dens|dets|deres)\b/iu;
const personalContextNouns = new Set((
  'project projects work workflow workflows setup setups stack team teams app apps assistant ' +
  'codebase repo repository repos backend frontend system systems environment environments ' +
  'use usage case cases usecase usecases need needs goal goals plan plans roadmap daily ' +
  'projekt projekter projektet projekterne arbejde arbejdet arbejdsgang arbejdsgange opsætning opsætningen hold holdet behov brug hverdag hverdagen workflowet'
).split(/\s+/u));
const coreOwnerWorkNouns = new Set((
  'project projects work workflow workflows setup setups stack team teams codebase repo repository repos ' +
  'projekt projekter projektet projekterne arbejde arbejdet arbejdsgang arbejdsgange opsætning opsætningen workflowet'
).split(/\s+/u));
const personalTargetModifiers = new Set((
  'personal own current daily side private main existing active ongoing future new small big ' +
  'egen eget egne nuværende daglige privat lille stor'
).split(/\s+/u));
const rationaleLeadIn = new Set((
  'and og with med including especially particularly især særligt also også ' +
  'if when whenever whether why how hvis når om hvorfor hvordan that which som der ' +
  'the it it\'s its their this these they det den dens dets deres any anything something what hvad ' +
  'is are be could might may would can will er kan kunne vil ville bliver has have har ' +
  'let me know tell show give'
).split(/\s+/u));

const relevanceClause = new RegExp(
  `(?<![\\p{L}\\p{N}-])(${relevanceWordPattern})(?:\\s+(?:for|to|with|on|in|til|på|ved|overfor)\\b([^,.;:\\n)\\0]*))?`,
  'giu',
);
const anaphoricRationaleClause = new RegExp(
  '(?<![\\p{L}\\p{N}-])(?:' +
  '(?:what\\s+(?:it|this|that|they)\\s+means?|hvad\\s+(?:det|den|de)\\s+betyder)\\s+(?:for|to|til)|' +
  'how\\s+(?:it|this|that|they)\\s+(?:(?:could|might|may|will|would)\\s+)?(?:affects?|impacts?)|' +
  'hvordan\\s+(?:det|den|de)\\s+(?:(?:kan|kunne|vil|ville)\\s+)?påvirker' +
  ')\\b([^,.;:\\n)\\0]*)',
  'giu',
);
const ownerRationaleClause = new RegExp(
  '(?<![\\p{L}\\p{N}-])(?:' +
  '(?:impacts?|implications?|effects?|matters?|useful|helpful|important|nyttigt?|vigtigt?)\\s+(?:for|to|on|in|til|på)|' +
  'affects?|impacts?|helps?|påvirker|because|since|fordi' +
  ')\\b([^,.;:\\n)\\0]*)',
  'giu',
);
const barePersonalPurposeClause = /(?<![\p{L}\p{N}-])(?:for|to|til)\s+(my|our|me|us|min|mit|mine|vores|vor|mig)\b([^,.;:\n)\0]*)/giu;

function hasOwnerReference(target: string): boolean {
  if (ownerSubjectVerb.test(target)) return true;
  for (const raw of rawTokens(target)) {
    const lower = raw.toLowerCase();
    if (ownerPossessive.has(lower) || ownerPronoun.has(lower)) return true;
    // Lowercase "us" is first-person plural; uppercase "US" is the United States.
    if (raw === 'us') return true;
  }
  return false;
}

function isGenericPersonalTarget(target: string): boolean {
  const tokens = words(target).filter(word => word.length >= 2 && !ignored.has(word) && !relevanceWordExact.test(word) && word !== 'it');
  if (!tokens.length) return true;
  return tokens.every(word => personalContextNouns.has(word) || personalTargetModifiers.has(word)) &&
    tokens.some(word => personalContextNouns.has(word));
}

function isBarePersonalPurposeTarget(target: string): boolean {
  const tokens = words(target).filter(word => word.length >= 2 && !ignored.has(word) && !ownerPossessive.has(word) && word !== 'it');
  if (!tokens.length) return true;
  if (tokens.every(word => personalContextNouns.has(word) || personalTargetModifiers.has(word))) return true;
  return tokens.length <= 3 && coreOwnerWorkNouns.has(tokens[tokens.length - 1]!);
}

// Keep alternative public subjects ("... relevant to my project or Copilot Studio") while folding owner-only branches ("... for my project or work").
function splitAtExternalOr(target: string): { consumed: string; remainder: string } {
  const orMatch = /\s+(?:or|eller)\s+/iu;
  let offset = 0;
  while (offset < target.length) {
    const match = orMatch.exec(target.slice(offset));
    if (!match) break;
    const splitAt = offset + match.index;
    const after = target.slice(splitAt + match[0].length);
    const nextBranch = after.split(orMatch)[0] ?? '';
    if (!hasOwnerReference(nextBranch) && !isGenericPersonalTarget(nextBranch)) {
      return { consumed: target.slice(0, splitAt), remainder: target.slice(splitAt) };
    }
    offset = splitAt + match[0].length;
  }
  return { consumed: target, remainder: '' };
}

function trimLeadIn(prefix: string): string {
  let end = prefix.length;
  for (;;) {
    const trimmed = prefix.slice(0, end).replace(/[\s,&—–-]+$/u, '');
    end = trimmed.length;
    const match = trimmed.match(/(?:^|[\s,;:\-–—&(])([\p{L}]+(?:['’][\p{L}]+)?)$/u);
    if (!match) break;
    const token = match[1]!.toLowerCase().replace(/’/gu, "'");
    if (!rationaleLeadIn.has(token)) break;
    end = trimmed.length - match[1]!.length;
  }
  return prefix.slice(0, end);
}

function stripMatches(
  text: string,
  pattern: RegExp,
  evaluate: (match: RegExpExecArray, before: string, leadIn: string) => { strip: boolean; remainder: string },
): string {
  let current = text;
  let searchFrom = 0;
  while (searchFrom < current.length) {
    pattern.lastIndex = searchFrom;
    const match = pattern.exec(current);
    if (!match) break;
    const before = trimLeadIn(current.slice(0, match.index));
    const leadIn = current.slice(before.length, match.index);
    const { strip, remainder } = evaluate(match, before, leadIn);
    if (!strip) {
      searchFrom = match.index + Math.max(1, match[0].length - remainder.length);
      continue;
    }
    const after = current.slice(match.index + match[0].length);
    const tail = remainder + after;
    const sep = before && tail && !/[\s(]$/u.test(before) && !/^[\s,.;:)]/u.test(tail) ? ' ' : '';
    current = before + sep + tail;
    searchFrom = before.length;
  }
  return current;
}

function stripInlineRelevance(text: string): string {
  let out = stripMatches(text, relevanceClause, (match, before, leadIn) => {
    if (match[2] === undefined) return { strip: true, remainder: '' };
    const { consumed, remainder } = splitAtExternalOr(match[2]);
    // Explicit separate relevance-noun ("and its relevance for X") or anaphoric ("and if it is relevant to X") clauses
    // explain why the owner cares even for an arbitrary named project, whereas bare "X relevant to Y" constrains Y.
    const separateNounClause = relevanceNounExact.test(match[1]!) && (before.length === 0 || leadIn.trim().length > 0);
    const separateAnaphoricClause = anaphoricPronoun.test(leadIn);
    return {
      strip: separateNounClause || separateAnaphoricClause || hasOwnerReference(consumed) || isGenericPersonalTarget(consumed),
      remainder,
    };
  });
  out = stripMatches(out, anaphoricRationaleClause, match => {
    const { consumed, remainder } = splitAtExternalOr(match[1] ?? '');
    return { strip: consumed.trim().length > 0, remainder };
  });
  out = stripMatches(out, ownerRationaleClause, match => {
    const { consumed, remainder } = splitAtExternalOr(match[1] ?? '');
    return { strip: hasOwnerReference(consumed) || isGenericPersonalTarget(consumed), remainder };
  });
  out = stripMatches(out, barePersonalPurposeClause, match => {
    if (match[1]!.toLowerCase() === 'us' && match[1] !== 'us') return { strip: false, remainder: '' };
    const { consumed, remainder } = splitAtExternalOr(match[1]! + (match[2] ?? ''));
    return { strip: isBarePersonalPurposeTarget(consumed), remainder };
  });
  return out;
}

/** Drop personal relevance/rationale wording from unquoted text so public queries stay on the public subject. */
function stripRelevanceClauses(input: string): string {
  const quotes: string[] = [];
  const protectedText = input.replace(/\0/gu, ' ').replace(quotedSpan, match => {
    const token = '\0Q' + quotes.length + '\0';
    quotes.push(match);
    return token;
  });
  const withoutParentheticals = protectedText.replace(/\(([^()\0]+)\)/gu, (full, inside: string) => {
    const cleaned = stripInlineRelevance(inside);
    const remaining = words(cleaned).filter(w => w.length >= 2 && !ignored.has(w) && !relevanceWordExact.test(w) && w !== 'it');
    if (remaining.length === 0) return ' ';
    return cleaned === inside ? full : '(' + cleaned.trim() + ')';
  });
  const cleaned = stripInlineRelevance(withoutParentheticals);
  return cleaned.replace(/\0Q(\d+)\0/gu, (_, index: string) => quotes[Number(index)] ?? '');
}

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
  for (const raw of rawTokens(rest)) {
    const word = raw.toLowerCase();
    // Drop pronoun "it"/"It" while preserving uppercase acronym "IT".
    if (word.length < 2 || word.length > 72 || (word === 'it' && raw !== 'IT') || ignored.has(word) || relevanceWordExact.test(word)) continue;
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
  const [rawInclude = '', ...exclude] = interest.split(exclusions);
  const include = stripRelevanceClauses(rawInclude);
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
        right.some(term => predicates.has(term[0]!)) && right.slice(1).every(term => generic.has(term[0]!))) {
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
