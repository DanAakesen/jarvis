const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const ellipsis = '…';
const trailingJoiners = /[\s\u200d,;:]+$/u;
// Only the start of a long message reaches a notification; the cap also bounds the work done per message.
const maxSourceCharacters = 6_000;
// Private-use markers stand in for text that must survive the Markdown rules unchanged.
const literalPattern = /\uE000(\d+)\uE001/gu;
const barePattern = /(?:https?:\/\/|www\.)[^\s<>*]*/iuy;
const autolinkPattern = /<((?:[a-z][a-z\d+.-]{1,31}:[^\s<>]*)|(?:[^\s<>@]+@[^\s<>@]+))>/iuy;
const escapable = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
const emphasisPatterns: readonly RegExp[] = [
  /~~(?=\S)(.+?)(?<=\S)~~/gu,
  /\*\*(?=\S)(.+?)(?<=\S)\*\*/gu,
  /(?<![\p{L}\p{N}])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}])/gu,
  /(?<![\p{L}\p{N}*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\p{L}\p{N}*])/gu,
  /(?<![\p{L}\p{N}_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/gu,
];

type Keep = (value: string) => string;

/** Fenced code lines are kept as written; the fence lines themselves disappear. */
function protectFences(lines: readonly string[], keep: Keep): string[] {
  const result: string[] = [];
  let fence: { readonly character: string; readonly length: number } | undefined;
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (!fence) {
      if (marker) fence = { character: marker[0]!, length: marker.length };
      else result.push(line);
    } else if (marker && marker[0] === fence.character && marker.length >= fence.length &&
        line.slice(line.indexOf(marker) + marker.length).trim() === '') {
      fence = undefined;
    } else {
      result.push(keep(line));
    }
  }
  return result;
}

/** Bracket and parenthesis depth are balanced so a URL such as `Plan_(draft)%20v2` stays inside its link. */
function parseLink(source: string, open: number): { readonly label: string; readonly end: number } | undefined {
  let depth = 0;
  let close = -1;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '\\') index += 1;
    else if (character === '[') depth += 1;
    else if (character === ']') {
      depth -= 1;
      if (depth === 0) { close = index; break; }
    }
  }
  if (close < 0 || source[close + 1] !== '(') return undefined;
  const label = source.slice(open + 1, close);
  if (/\n[ \t]*\n/u.test(label)) return undefined;
  let index = close + 2;
  while (source[index] === ' ' || source[index] === '\t') index += 1;
  if (source[index] === '<') {
    const angle = source.indexOf('>', index + 1);
    if (angle >= 0 && !source.slice(index, angle).includes('\n')) index = angle + 1;
  }
  let depthOfDestination = 1;
  for (; index < source.length; index += 1) {
    const character = source[index];
    if (character === '\n') return undefined;
    if (character === '\\') index += 1;
    else if (character === '(') depthOfDestination += 1;
    else if (character === ')') {
      depthOfDestination -= 1;
      if (depthOfDestination === 0) return { label, end: index + 1 };
    }
  }
  return undefined;
}

/** Resolves escapes, code spans, links, images and autolinks; everything else is copied as is. */
function scanInline(source: string, keep: Keep): string {
  let output = '';
  let index = 0;
  while (index < source.length) {
    const character = source[index]!;
    if (character === '\\' && index + 1 < source.length && escapable.includes(source[index + 1]!)) {
      output += keep(source[index + 1]!);
      index += 2;
      continue;
    }
    if (character === '`') {
      let length = 1;
      while (source[index + length] === '`') length += 1;
      const run = '`'.repeat(length);
      let search = index + length;
      let found = -1;
      while (found < 0) {
        const next = source.indexOf(run, search);
        if (next < 0) break;
        let runLength = length;
        while (source[next + runLength] === '`') runLength += 1;
        if (runLength === length) found = next;
        else search = next + runLength;
      }
      if (found >= 0) {
        let code = source.slice(index + length, found).replace(/\n/gu, ' ');
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
        output += keep(code);
        index = found + length;
      } else {
        output += run;
        index += length;
      }
      continue;
    }
    if (character === '[' || (character === '!' && source[index + 1] === '[')) {
      const open = character === '[' ? index : index + 1;
      const link = parseLink(source, open);
      if (link) {
        output += scanInline(link.label, keep);
        index = link.end;
        continue;
      }
    }
    if (character === '<') {
      autolinkPattern.lastIndex = index;
      const match = autolinkPattern.exec(source);
      if (match) {
        output += keep(match[1]!);
        index += match[0].length;
        continue;
      }
    }
    if ((character === 'h' || character === 'H' || character === 'w' || character === 'W') &&
        (index === 0 || !/[\p{L}\p{N}]/u.test(source[index - 1]!))) {
      barePattern.lastIndex = index;
      const match = barePattern.exec(source);
      if (match) {
        output += keep(match[0]);
        index += match[0].length;
        continue;
      }
    }
    output += character;
    index += 1;
  }
  return output;
}

function stripEmphasis(line: string): string {
  let current = line;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = emphasisPatterns.reduce((text, pattern) => text.replace(pattern, '$1'), current);
    if (next === current) break;
    current = next;
  }
  return current;
}

/** Removes quote, heading and bullet markers and the emphasis marks of one line. Numbers stay: "12. december" is text. */
function plainLine(line: string): string {
  let text = line.replace(/^[ \t]*(?:>[ \t]?)+/u, '');
  if (/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/u.test(text)) return '';
  const heading = /^[ \t]*#{1,6}(?:[ \t]+|$)/u;
  if (heading.test(text)) text = text.replace(heading, '').replace(/[ \t]+#+[ \t]*$/u, '');
  else text = text.replace(/^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/u, '');
  return stripEmphasis(text).replace(/[^\S\n\u00a0\u202f]+/gu, ' ').trim();
}

/**
 * Reduces Markdown written for Chat to the plain text a notification should show: a link keeps only its
 * label, an image its alt text, and emphasis, code marks, headings, quotes and bullet markers disappear.
 * Text that only looks like Markdown, such as `[room 4]` or `2 * 3 * 4`, is left alone. Runs of spaces
 * collapse to one; line breaks stay, with at most one blank line in a row.
 */
export function markdownToPlainText(markdown: string): string {
  const literals: string[] = [];
  const keep: Keep = (value) => `\uE000${literals.push(value) - 1}\uE001`;
  const source = markdown.slice(0, maxSourceCharacters).replace(/[\uD800-\uDBFF]$/u, '')
    .replace(/\r\n?/gu, '\n').replace(/[\uE000\uE001]/gu, '');
  const inline = scanInline(protectFences(source.split('\n'), keep).join('\n'), keep);
  return inline.split('\n').map(plainLine).join('\n').replace(/\n{3,}/gu, '\n\n')
    .replace(literalPattern, (_match, position: string) => literals[Number(position)] ?? '').trim();
}

/**
 * Shortens `text` until `fits` accepts it, cutting at a word boundary and ending with an ellipsis.
 * A single token longer than half of what fits is cut inside the token instead of dropped.
 */
export function shortenAtWord(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text;
  const parts = Array.from(graphemes.segment(text), ({ segment }) => segment);
  const head = (count: number): string => parts.slice(0, count).join('');
  let low = 0;
  let high = parts.length - 1;
  let count = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(`${head(middle)}${ellipsis}`)) {
      count = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  let cut = count;
  if (count > 0 && !/^[\s,;:.!?)\]}]/u.test(parts[count]!)) {
    let start = count;
    while (start > 0 && !/\s/u.test(parts[start - 1]!)) start -= 1;
    if (start > 0 && start >= count / 2) cut = start;
  }
  return `${head(cut).replace(trailingJoiners, '')}${ellipsis}`;
}
