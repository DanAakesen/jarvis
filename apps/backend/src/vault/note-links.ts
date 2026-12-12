import { VAULT_BRANCH, VAULT_REPOSITORY } from './github-client.js';

/**
 * The one link scanner for vault notes: the index extracts link targets with it, a rename finds and rewrites links with it,
 * and the tag reader masks code with it. Offsets are UTF-16 positions in the original note, kept exact by masking each code
 * unit (never a whole character) with a space.
 */

const fencePattern = /^ {0,3}(`{3,}|~{3,})/u;
const listItemPattern = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/u;
const quotePattern = /^(?: {0,3}>)+ ?/u;
const schemePattern =/^[a-z][a-z\d+.-]*:/iu;

export interface MaskedNote {
  /** The note with code replaced by spaces: same length, newlines kept. */
  readonly text: string;
  /**
   * Indented lines after a blank line inside a list: Markdown reads them as list text or as code depending on exact indents,
   * so a rename does not guess and refuses to rewrite a link there.
   */
  readonly uncertain: readonly (readonly [number, number])[];
}

const blot = (value: string): string => value.replace(/[^\r\n]/g, ' ');
const isBlank = (line: string): boolean => line.trim() === '';
const isIndented = (line: string): boolean => /^(?: {4}| {0,3}\t)/u.test(line) && !isBlank(line);

/** Blanks fenced code, indented code and inline code spans (which may run over several lines of one paragraph). */
export function maskMarkdownCode(content: string): MaskedNote {
  const uncertain: Array<readonly [number, number]> = [];
  let out = '';
  let offset = 0;
  let fence: string | undefined;
  let indentedCode = false;
  let uncertainBlock = false;
  let previousBlank = true;
  let listContext = false;
  for (const line of content.split(/(?<=\n)/u)) {
    const start = offset;
    offset += line.length;
    // Block quote markers become spaces for reading the line, so code inside a quote is found too.
    const view = line.replace(quotePattern, (marker) => ' '.repeat(marker.length));
    if (fence !== undefined) {
      const delimiter = fencePattern.exec(view)?.[1];
      if (delimiter && delimiter[0] === fence[0] && delimiter.length >= fence.length &&
          view.slice(view.indexOf(delimiter) + delimiter.length).trim() === '') fence = undefined;
      out += blot(line);
      previousBlank = false;
      continue;
    }
    if (isBlank(view)) {
      out += line;
      previousBlank = true;
      continue;
    }
    if (isIndented(view) && (indentedCode || uncertainBlock || previousBlank)) {
      if (!indentedCode && !uncertainBlock) {
        if (listContext) uncertainBlock = true;
        else indentedCode = true;
      }
      if (indentedCode) out += blot(line);
      else {
        out += line;
        uncertain.push([start, offset]);
      }
      previousBlank = false;
      continue;
    }
    indentedCode = false;
    uncertainBlock = false;
    const delimiter = fencePattern.exec(view)?.[1];
    if (delimiter) {
      fence = delimiter;
      out += blot(line);
      previousBlank = false;
      continue;
    }
    if (listItemPattern.test(view)) listContext = true;
    else if (!isIndented(view) && previousBlank) listContext = false;
    out += line;
    previousBlank = false;
  }
  return { text: maskInlineCode(out), uncertain };
}

/** Blanks `code` spans: a run of backticks up to the next run of the same length, never across a blank line. */
function maskInlineCode(text: string): string {
  const parts: string[] = [];
  let copied = 0;
  let index = 0;
  const paragraphEnd = /\n[ \t]*\r?\n/g;
  while (index < text.length) {
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    let run = 1;
    while (text[index + run] === '`') run += 1;
    paragraphEnd.lastIndex = index;
    const limit = paragraphEnd.exec(text)?.index ?? text.length;
    const ticks = '`'.repeat(run);
    let close = -1;
    for (let search = index + run; ;) {
      const found = text.indexOf(ticks, search);
      if (found < 0 || found >= limit) break;
      let length = run;
      while (text[found + length] === '`') length += 1;
      if (length === run) {
        close = found;
        break;
      }
      search = found + length;
    }
    if (close < 0) {
      index += run;
      continue;
    }
    parts.push(text.slice(copied, index), blot(text.slice(index, close + run)));
    copied = close + run;
    index = close + run;
  }
  parts.push(text.slice(copied));
  return parts.join('');
}

export interface LinkSpan {
  /** The replaceable path text: [start, end) in the note. */
  readonly start: number;
  readonly end: number;
  readonly kind: 'wiki' | 'markdown';
  /** A Markdown destination written in <angle brackets>. */
  readonly angle: boolean;
  /** A GitHub blob URL into the vault. */
  readonly url: boolean;
  /** The decoded target, as the index stores it. */
  readonly decoded: string;
  /** Inside an indented block that may be code (see MaskedNote.uncertain). */
  readonly uncertain: boolean;
}

/** A written target as the index stores it, or undefined when it is not a vault link. */
export function decodeLinkTarget(cleaned: string): { readonly decoded: string; readonly url: boolean } | undefined {
  if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('//')) return undefined;
  try {
    if (schemePattern.test(cleaned)) {
      const url = new URL(cleaned);
      const prefix = `/${VAULT_REPOSITORY}/blob/${VAULT_BRANCH}/`;
      if (url.protocol !== 'https:' || url.hostname !== 'github.com' || !url.pathname.startsWith(prefix)) return undefined;
      return { decoded: decodeURIComponent(url.pathname.slice(prefix.length)), url: true };
    }
    return { decoded: decodeURIComponent(cleaned), url: false };
  } catch {
    return undefined;
  }
}

/** The destination of a Markdown link starting at `index` (just after the opening parenthesis), CommonMark-style. */
function markdownDestination(text: string, index: number): { start: number; end: number; angle: boolean } | undefined {
  let position = index;
  while (text[position] === ' ' || text[position] === '\t') position += 1;
  let start: number;
  let end: number;
  let angle = false;
  if (text[position] === '<') {
    angle = true;
    start = position + 1;
    end = start;
    while (end < text.length && text[end] !== '>' && text[end] !== '\n' && text[end] !== '<') end += 1;
    if (text[end] !== '>') return undefined;
    position = end + 1;
  } else {
    start = position;
    let depth = 0;
    while (position < text.length) {
      const character = text[position]!;
      if (character === '\\' && position + 1 < text.length) {
        position += 2;
        continue;
      }
      if (/[\s\p{Cc}]/u.test(character)) break;
      if (character === '(') depth += 1;
      if (character === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
      position += 1;
    }
    end = position;
    if (depth !== 0 || end === start) return undefined;
  }
  while (text[position] === ' ' || text[position] === '\t') position += 1;
  const quote = text[position];
  if (quote === '"' || quote === '\'' || quote === '(') {
    const closing = quote === '(' ? ')' : quote;
    const titleEnd = text.indexOf(closing, position + 1);
    if (titleEnd < 0) return undefined;
    position = titleEnd + 1;
    while (text[position] === ' ' || text[position] === '\t') position += 1;
  }
  return text[position] === ')' ? { start, end, angle } : undefined;
}

/** Every vault link outside code: [[wiki]] links and embeds, Markdown links and images, and GitHub URLs into the vault. */
export function scanNoteLinks(content: string): LinkSpan[] {
  const { text, uncertain } = maskMarkdownCode(content);
  const inUncertain = (position: number) => uncertain.some(([start, end]) => position >= start && position < end);
  const spans: LinkSpan[] = [];
  for (const match of text.matchAll(/\[\[([^\]\n]+)\]\]/gu)) {
    const innerStart = match.index + 2;
    const inner = content.slice(innerStart, innerStart + match[1]!.length);
    const cut = inner.search(/[|#]/u);
    const raw = cut < 0 ? inner : inner.slice(0, cut);
    const lead = raw.length - raw.trimStart().length;
    const target = decodeLinkTarget(inner.trim().replace(/^<|>$/gu, '').split(/[|#]/u, 1)[0]?.trim() ?? '');
    if (!target) continue;
    spans.push({
      start: innerStart + lead, end: innerStart + lead + raw.trim().length, kind: 'wiki', angle: false,
      uncertain: inUncertain(innerStart), ...target,
    });
  }
  for (const match of text.matchAll(/\[[^\]\n]*\]\(/gu)) {
    const destination = markdownDestination(text, match.index + match[0].length);
    if (!destination) continue;
    const raw = content.slice(destination.start, destination.end);
    const target = decodeLinkTarget(raw.trim().split(/[|#]/u, 1)[0]?.trim() ?? '');
    if (!target) continue;
    const cut = raw.search(target.url ? /[#|]/u : /[?#|]/u);
    const pathText = cut < 0 ? raw : raw.slice(0, cut);
    spans.push({
      start: destination.start, end: destination.start + pathText.trimEnd().length, kind: 'markdown', angle: destination.angle,
      uncertain: inUncertain(destination.start), ...target,
    });
  }
  return spans.sort((left, right) => left.start - right.start);
}
