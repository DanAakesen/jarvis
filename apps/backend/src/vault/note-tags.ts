/**
 * Tags per note, read from the text the vault index already holds (no new store). A tag is an Obsidian `#tag` in the body
 * (letters, digits, `_`, `-` and `/` for nesting; at least one character that is not a digit; outside code) or an entry of
 * the `tags` (or `tag`) frontmatter property. Tags compare without regard to capital letters. The index keeps headings apart
 * from body text, so a tag written only in a heading line is not counted. YAML comments in the frontmatter hold no tags.
 *
 * Code detection is this module's own (link extraction is not involved) and works on the index's chunk text. That text trims
 * the indentation at the start of each section and splits long sections, so code that opens a section right below a heading,
 * or a code block split across two chunks, can still yield a tag: a known limit.
 */

const fencePattern = /^ {0,3}(`{3,}|~{3,})/u;
const listItemPattern = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/u;
const quotePattern = /^(?: {0,3}>)+ ?/u;
const inlineTagPattern = /(?<=^|[\s(,;])#([\p{L}\p{N}_/-]+)/gu;
const maxTagLength = 100;

function cleanTag(value: string): string | undefined {
  const tag = value.trim().replace(/^#/u, '').replace(/\/+$/u, '').replace(/^\/+/u, '');
  if (!tag || tag.length > maxTagLength || !/^[\p{L}\p{N}_/-]+$/u.test(tag) || /^[\p{N}/]+$/u.test(tag)) return undefined;
  return tag;
}

/** A YAML value without its comment (a `#` at the start or after a space). */
const withoutComment = (value: string): string => value.replace(/(?:^|\s)#.*$/u, '').trim();

const blot = (value: string): string => value.replace(/[^\r\n]/g, ' ');
const isBlank = (line: string): boolean => line.trim() === '';
const isIndented = (line: string): boolean => /^(?: {4}| {0,3}\t)/u.test(line) && !isBlank(line);

/** Blanks fenced code, indented code and inline code spans (which may run over several lines of one paragraph). */
function maskMarkdownCode(content: string): string {
  let out = '';
  let fence: string | undefined;
  let indentedCode = false;
  let previousBlank = true;
  let listContext = false;
  for (const line of content.split(/(?<=\n)/u)) {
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
    // An indented line after a blank line is code, except inside a list, where it is read as list text.
    if (isIndented(view) && (indentedCode || (previousBlank && !listContext))) {
      indentedCode = true;
      out += blot(line);
      previousBlank = false;
      continue;
    }
    indentedCode = false;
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
  return maskInlineCode(out);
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

/** The tag entries of a leading YAML frontmatter block, and the line where the body starts. */
function frontmatter(lines: readonly string[]): { tags: string[]; bodyStart: number } {
  if (lines[0]?.trim() !== '---') return { tags: [], bodyStart: 0 };
  const end = lines.findIndex((line, index) => index > 0 && (line.trim() === '---' || line.trim() === '...'));
  if (end < 0) return { tags: [], bodyStart: 0 };
  const tags: string[] = [];
  for (let index = 1; index < end; index += 1) {
    const match = /^(tags?)\s*:\s*(.*)$/iu.exec(lines[index]!);
    if (!match) continue;
    const value = withoutComment(match[2]!);
    if (value) {
      tags.push(...value.replace(/^\[|\]$/gu, '').split(/[,\s]+/u).map((entry) => entry.replace(/^["']|["']$/gu, '')));
      continue;
    }
    for (index += 1; index < end && /^\s*(?:-\s|#|$)/u.test(lines[index]!); index += 1) {
      const entry = withoutComment(lines[index]!.replace(/^\s*-\s+/u, ''));
      if (entry) tags.push(entry.replace(/^["']|["']$/gu, ''));
    }
    index -= 1;
  }
  return { tags, bodyStart: end + 1 };
}

/** The distinct tags of one note's text, in the spelling first seen. */
export function noteTags(text: string): string[] {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  const { tags: found, bodyStart } = frontmatter(lines);
  // Fenced, indented, block-quoted and inline code hold no tags.
  const body = maskMarkdownCode(lines.slice(bodyStart).join('\n'));
  for (const match of body.matchAll(inlineTagPattern)) found.push(match[1]!);
  const tags = new Map<string, string>();
  for (const value of found) {
    const tag = cleanTag(value);
    if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  return [...tags.values()];
}

/** Whether a note with these tags matches a requested tag: the tag itself or one nested below it. */
export function hasTag(tags: readonly string[], wanted: string): boolean {
  const key = wanted.replace(/^#/u, '').toLowerCase();
  return tags.some((tag) => {
    const lower = tag.toLowerCase();
    return lower === key || lower.startsWith(`${key}/`);
  });
}

export interface TagIndexSource {
  /** The indexed notes and the blob each was indexed at. */
  files(signal: AbortSignal): Promise<readonly { readonly path: string; readonly blobSha: string }[]>;
  /** The indexed text of the given notes, chunk by chunk in order. */
  texts(paths: readonly string[], signal: AbortSignal): Promise<readonly { readonly path: string; readonly content: string }[]>;
}

/** Tags per indexed note. Only notes whose indexed blob changed since the last call are read again. */
export function createTagIndex(source: TagIndexSource) {
  const cache = new Map<string, { readonly blobSha: string; readonly tags: readonly string[] }>();
  let pending: Promise<ReadonlyMap<string, readonly string[]>> | undefined;

  async function refresh(signal: AbortSignal): Promise<ReadonlyMap<string, readonly string[]>> {
    const files = await source.files(signal);
    const current = new Set(files.map(({ path }) => path));
    for (const path of cache.keys()) if (!current.has(path)) cache.delete(path);
    const stale = files.filter(({ path, blobSha }) => cache.get(path)?.blobSha !== blobSha);
    for (let index = 0; index < stale.length; index += 200) {
      const batch = stale.slice(index, index + 200);
      const texts = new Map<string, string[]>();
      for (const { path, content } of await source.texts(batch.map(({ path }) => path), signal)) {
        texts.set(path, [...(texts.get(path) ?? []), content]);
      }
      for (const { path, blobSha } of batch) cache.set(path, { blobSha, tags: noteTags((texts.get(path) ?? []).join('\n')) });
    }
    return new Map([...cache].map(([path, { tags }]) => [path, tags]));
  }

  return {
    /** Tags by note path. Concurrent callers share one refresh. */
    async tagsByNote(signal: AbortSignal): Promise<ReadonlyMap<string, readonly string[]>> {
      pending ??= refresh(signal).finally(() => { pending = undefined; });
      return pending;
    },
  };
}

/** Note counts per tag, the most used first; the spelling shown is the one most notes use. */
export function tagCounts(tagsByNote: ReadonlyMap<string, readonly string[]>): { name: string; count: number }[] {
  const counts = new Map<string, { count: number; spellings: Map<string, number> }>();
  for (const tags of tagsByNote.values()) {
    for (const tag of tags) {
      const entry = counts.get(tag.toLowerCase()) ?? { count: 0, spellings: new Map<string, number>() };
      entry.count += 1;
      entry.spellings.set(tag, (entry.spellings.get(tag) ?? 0) + 1);
      counts.set(tag.toLowerCase(), entry);
    }
  }
  return [...counts.values()].map(({ count, spellings }) => ({
    name: [...spellings].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0]![0],
    count,
  })).sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));
}
