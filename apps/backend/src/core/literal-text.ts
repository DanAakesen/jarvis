/**
 * Selects the words Dan gave verbatim from his own message, for Decision to type without PI. Decision only labels
 * tokens of the message and the lines are exact slices of it, so no text is ever generated.
 */

// A word keeps its inner punctuation; any other mark stands alone, so a line's edges are exact.
const tokenPattern = /[\p{L}\p{M}\p{N}]+(?:[^\s\p{L}\p{M}\p{N}]+[\p{L}\p{M}\p{N}]+)*|[^\s\p{L}\p{M}\p{N}]/gu;
const maxTokens = 255;

/** Only a hint to batch the questions. It never picks an app, a route or any of the words. */
export function mayBatchLiteralText(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.some(word => /^(?:open|launch|start|åbn|åbne)$/u.test(word)) &&
    words.some(word => /^(?:write|type|insert|skriv|skrive|indtast|indsæt)$/u.test(word));
}

export interface LiteralTextRequest {
  readonly state: { readonly text: string; readonly tokens: readonly string[] };
  readonly questions: Readonly<Record<string, unknown>>;
  /** Parses Decision's answers into the lines to type; null when any part of them is not clear. */
  readonly parse: (answers: Record<string, unknown>) => string | null;
}

/** `gate`, when given, is one more noul question that must hold before any words are returned. */
export function buildLiteralTextRequest(
  text: string, maxChoices: number, choiceThreshold: number, noulThreshold: number, gate?: string,
): LiteralTextRequest | null {
  const tokens = [...text.matchAll(tokenPattern)];
  if (tokens.length === 0 || tokens.length > maxTokens || maxChoices < 3) return null;
  const counts = Math.min(tokens.length, maxChoices);
  const criteria = {
    none: 'Not part of the words to type.',
    line_start: 'The first token of a line to type.',
    line_next: 'Continues the line the token before it belongs to.',
  };
  const questions: Record<string, unknown> = {
    literal_lines: {
      type: 'choice',
      instructions: 'Looking only at state.text, Dan asks to have words he gives verbatim typed into a new document. On how many lines do those words go?',
      criteria: Object.fromEntries(Array.from({ length: counts }, (_, index) => [`count_${index + 1}`, String(index + 1)])),
    },
    literal_in_order: {
      type: 'noul',
      instructions: 'Looking only at state.text, Dan asks to have words he gives verbatim typed into a new document. Do all those words appear in state.text in the same order as they belong in the document, each line exactly once?',
    },
    ...Object.fromEntries(tokens.map((token, index) => [`literal_at_${index}`, {
      type: 'choice',
      instructions: `Looking only at state.text, Dan asks to have words he gives verbatim typed into a new document. Is state.tokens[${index}] (${JSON.stringify(token[0])}) one of those words or their punctuation? Choose none for the words that ask for it, that name the app or a line, and for punctuation that only separates his request from them.`,
      criteria,
    }])),
    ...(gate ? { literal_only_write: { type: 'noul', instructions: gate } } : {}),
  };
  const parse = (answers: Record<string, unknown>): string | null => {
    const given = (key: string): string | undefined => {
      const value = answers[key] as { type?: unknown; choice?: unknown; confidence?: unknown } | null | undefined;
      return value?.type === 'choice' && typeof value.choice === 'string' && typeof value.confidence === 'number' &&
          value.confidence >= choiceThreshold && value.confidence <= 1
        ? value.choice : undefined;
    };
    const holds = (key: string): boolean => {
      const value = answers[key] as { type?: unknown; noul?: unknown } | null | undefined;
      return value?.type === 'noul' && typeof value.noul === 'number' && value.noul >= noulThreshold && value.noul <= 1;
    };
    if (!holds('literal_in_order') || (gate && !holds('literal_only_write'))) return null;
    const spans: { start: number; end: number }[] = [];
    let open = false;
    for (const [index, token] of tokens.entries()) {
      const label = given(`literal_at_${index}`);
      const end = token.index + token[0].length;
      if (label === 'none') open = false;
      else if (label === 'line_start') {
        spans.push({ start: token.index, end });
        open = true;
      } else if (label === 'line_next' && open) spans.at(-1)!.end = end;
      else return null;
    }
    const lines = spans.map(({ start, end }) => text.slice(start, end));
    if (lines.length === 0 || given('literal_lines') !== `count_${lines.length}` ||
        lines.some((line) => /\p{Cc}/u.test(line))) return null;
    return lines.join('\n');
  };
  return { state: { text, tokens: tokens.map((token) => token[0]) }, questions, parse };
}
