/*
 * Dan's decision on #2762: a standalone spoken "Stop" cancels all running work of the voice call, unrelated tasks included, as
 * Stop all does. Only "stop" said as a sentence of its own counts, in English or Danish, with an address, a politeness word or
 * "all"/"everything"/"det hele". A targeted stop ("stop the timer", "stop it", "stop det"), a negation, a question, a quote or a
 * mention inside another sentence is not one. Both Voice transports read Dan's own transcript with this and nothing else.
 */

const NEGATION = String.raw`(?<![\p{L}\p{N}])(?:\p{L}+n['’]t|dont|not|never|cannot|without|no need|ikke|aldrig|lad (?:\p{L}+ )?være?|undlad|uden)(?![\p{L}\p{N}])`;
const NEGATIONS = new RegExp(NEGATION, 'giu');
/** Words that stop on the negation, so what it forbids is still to come. */
const ENDS_NEGATED = new RegExp(String.raw`${NEGATION}(?:\s+(?:med|at|to|ever|just|you))*[^\p{L}\p{N}]*$`, 'iu');
/** Words that stop on "to" or "at", so a verb is still to come. */
const ENDS_INFINITIVE = /(?<![\p{L}\p{N}])(?:to|at)[^\p{L}\p{N}]*$/iu;
const WORD = /[\p{L}\p{N}'’]+/gu;
/** Grammar words that can stand around a negation without naming an action or its object. Any other word may be a command. */
const GRAMMAR_WORDS = new Set(('i you we he she they do does did be can could will would shall should must may might please just ever '
  + 'want need have try to at no ok okay wait now so and but well hey um uh jarvis '
  + 'jeg du vi han hun de må skal kan vil bør være venligst lige med nej vent nu så og men hej øh').split(' '));
const onlyGrammar = (text: string) => (text.match(WORD) ?? []).every(word => GRAMMAR_WORDS.has(word.toLowerCase()));
/** Nothing but "not" or "ikke", closed as its own sentence and written as the end of the one before. */
export const LONE_NEGATION = /^[\s,;:–—-]*(?:not|ikke)\s*[.!]+\s*$/u;

/**
 * The first negation of `clause`, if any. `leading`: only grammar words precede it, so no command does. `waiting`: it is clearly a
 * negation still waiting for its verb.
 */
export function readNegation(clause: string): { readonly leading: boolean; readonly waiting: boolean } | undefined {
  const negations = [...clause.matchAll(NEGATIONS)];
  const negation = negations[0];
  if (!negation) return undefined;
  const leading = onlyGrammar(clause.slice(0, negation.index));
  const waiting = leading && negations.length === 1 && onlyGrammar(clause.slice(negation.index + negation[0].length))
    && (ENDS_NEGATED.test(clause) || ENDS_INFINITIVE.test(clause));
  return { leading, waiting };
}

/** Whether `clause` stops on a negation, so what it forbids is still to be said. */
export function leavesNegationOpen(clause: string): boolean {
  const negation = readNegation(clause);
  return !!negation && (negation.waiting || ENDS_NEGATED.test(clause));
}

const STOP_SENTENCE = new RegExp(String.raw`^[\s,;:–—-]*(?:(?:okay|ok|no|nej|wait|vent|hov|hey|hej|jarvis|please|now|nu|lige|så)[\s,;.!–—-]+)*`
  + String.raw`stop(?:[\s,;.!–—-]+(?:stop|all(?:\s+of\s+it)?|all\s+(?:the\s+)?(?:work|tasks)|everything|jarvis|please|now|nu|alt|det\s+hele|lige|så|tak|venligst))*`
  + String.raw`[\s,;.!…–—-]*$`, 'iu');
// A newline is a sentence break a transport found in the timing of unpunctuated words.
const SENTENCE = /[^.!?…\n]*(?:[.!?…]+["'”’»)\]]*|\n|$)/gu;
const CLOSED = /(?<![.…])[.!]["'”’»)\]]*\s*$/u;
const CONTINUES = /^\s*\p{Ll}/u;
const STOP_WORD = /(?<!\p{L})stop(?!\p{L})/giu;
const CLAUSE_END = /[.!?…,;:\n"“”«»()[\]]|['’‘](?!\p{L})/u;

/**
 * Whether Jarvis's words hold a "stop" that could come back as Dan's Stop: one followed, up to the next punctuation, only by a
 * Stop's own words ("say stop.", not "the bus stop is closed"). Only a "stop" starting before `until` counts.
 */
export function mayEchoStop(text: string, until = text.length): boolean {
  return [...text.matchAll(STOP_WORD)].some(match =>
    match.index < until && STOP_SENTENCE.test(text.slice(match.index).split(CLAUSE_END, 1)[0]!));
}

const sentencesOf = (text: string) => {
  const sentences: { from: number; to: number }[] = [];
  for (const match of text.matchAll(SENTENCE)) {
    if (!match[0].trim()) continue;
    const previous = sentences.at(-1);
    // A full stop written before a lower-case word did not end the sentence ("Stop... the timer").
    if (previous && CONTINUES.test(match[0]) && !text.slice(previous.from, previous.to).includes('\n')) {
      previous.to = match.index + match[0].length;
    } else {
      sentences.push({ from: match.index, to: match.index + match[0].length });
    }
  }
  return sentences;
};

const count = (text: string, mark: string) => text.split(mark).length - 1;
const insideQuote = (text: string) => count(text, '"') % 2 === 1 || count(text, '“') > count(text, '”') || count(text, '«') > count(text, '»');

export interface SpokenStopSentence {
  /** The sentence's place in the text. */
  readonly from: number;
  readonly to: number;
  readonly index: number;
  readonly count: number;
  /** Closed with a full stop or an exclamation mark, so nothing more belongs to it. */
  readonly closed: boolean;
}

/** The standalone "Stop" sentences of `text`. `before` is what Dan said just before it, for a negation that runs into it. */
export function spokenStops(text: string, before = ''): readonly SpokenStopSentence[] {
  const sentences = sentencesOf(text);
  const textOf = (index: number) => text.slice(sentences[index]!.from, sentences[index]!.to);
  return sentences.flatMap(({ from, to }, index) => {
    const sentence = text.slice(from, to);
    if (!STOP_SENTENCE.test(sentence.replace(/\n/gu, ' ')) || insideQuote(text.slice(0, from))) return [];
    const previous = index > 0 ? textOf(index - 1) : sentencesOf(before).map(part => before.slice(part.from, part.to)).at(-1) ?? '';
    if (readNegation(previous.replace(/\n/gu, ' '))?.waiting) return [];
    if (index + 1 < sentences.length && LONE_NEGATION.test(textOf(index + 1).toLowerCase())) return [];
    return [{ from, to, index, count: sentences.length, closed: CLOSED.test(sentence) }];
  });
}
