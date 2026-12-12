import { posix } from 'node:path';
import { isOperationalDocumentPath } from '../database/operational-paths.js';
import { isReservedFolderPath, isWindowsCompatiblePath } from './folder-change.js';
import { VAULT_BRANCH, VAULT_REPOSITORY, type VaultTreeChange, type VaultTreeEntry, type VaultTreeFile, type VaultTreeRewrite } from './github-client.js';
import { isVaultTaskListPath } from './task-paths.js';

/**
 * Renames (and may move) one note and rewrites the links that point at it, as one vault commit.
 *
 * A link is resolved with one rule before and after the rename: the exact vault path, then the path relative to the linking
 * note, then the only file whose path ends with what was written (Obsidian's shortest-path form: `[[name]]` or
 * `[[folder/name]]`), notes first and then any file, so embeds of attachments count too. Every link
 * whose answer would change is rewritten so it resolves to the same file as before (the renamed note at its new path), keeping
 * its alias, heading, embed mark and style where it still resolves. The rewritten text is checked by resolving every link again;
 * if one would point elsewhere, the rename is refused and nothing is written.
 */

/** At most this many notes besides the renamed one are rewritten in one rename; the request reads and writes each of them. */
export const maxRenameRewrittenNotes = 200;
/** Notes the index has not caught up with are read from Git; above this many the rename waits for the index. */
export const maxRenameUnindexedNotes = 200;
/** The index keeps at most this many links per note; a note at the cap is read from Git so no link is missed. */
const maxIndexedLinksPerNote = 512;
const maxPathLength = 180;

/** A refusal with the status the route answers. `retry` marks a vault head that moved while the rename was prepared. */
export class NoteRenameError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 422 | 503, message: string, readonly retry = false) {
    super(message);
    this.name = 'NoteRenameError';
  }
}

export interface VaultFileSet {
  readonly paths: ReadonlySet<string>;
  /** Paths by lower-case file name. */
  readonly byName: ReadonlyMap<string, readonly string[]>;
}

/** The files a link can point at: every file outside dot-prefixed folders (Obsidian ignores those too). */
export function vaultFileSet(paths: Iterable<string>): VaultFileSet {
  const kept = [...paths].filter((path) => !path.split('/').some((segment) => segment.startsWith('.')));
  const byName = new Map<string, string[]>();
  for (const path of kept) {
    const key = posix.basename(path).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), path]);
  }
  return { paths: new Set(kept), byName };
}

const schemePattern = /^[a-z][a-z\d+.-]*:/iu;

export interface LinkResolution {
  readonly path?: string;
  /** Two or more files share the linked file name and neither the vault path nor the relative path decides. */
  readonly ambiguous?: readonly string[];
}

/** Resolves a decoded link target (what extractLinkTargets stores) from a source note. */
export function resolveVaultLink(source: string, rawTarget: string, files: VaultFileSet): LinkResolution {
  const target = rawTarget.replace(/[?#].*$/u, '').replace(/^\/+/u, '');
  if (!target || target.startsWith('//') || schemePattern.test(target) || target.includes('\\')) return {};
  const forms = target.toLowerCase().endsWith('.md') ? [target] : [`${target}.md`, target];
  for (const form of forms) {
    const candidates = [form, posix.normalize(posix.join(posix.dirname(source), form))]
      .filter((candidate) => candidate !== '.' && !candidate.startsWith('../') && !candidate.startsWith('/'));
    for (const candidate of candidates) if (files.paths.has(candidate)) return { path: candidate };
  }
  // Obsidian's shortest-path form: a bare name, or the last folders and the name, that only one file ends with.
  for (const form of forms) {
    const lower = form.toLowerCase();
    const matches = (files.byName.get(posix.basename(lower)) ?? []).filter((path) => {
      const folded = path.toLowerCase();
      return folded === lower || folded.endsWith(`/${lower}`);
    });
    if (matches.length === 1) return { path: matches[0]! };
    if (matches.length > 1) return { ambiguous: matches };
  }
  return {};
}

interface LinkSpan {
  /** The replaceable path text: [start, end) in the note. */
  readonly start: number;
  readonly end: number;
  readonly kind: 'wiki' | 'markdown';
  readonly angle: boolean;
  readonly url: boolean;
  /** The decoded target, as the index stores it. */
  readonly decoded: string;
}

const fencePattern = /^ {0,3}(`{3,}|~{3,})/u;

/** The note with fenced code blocks and inline code spans blanked, so links shown as code are neither read nor rewritten. */
function maskCode(content: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of content.split(/(?<=\n)/u)) {
    const delimiter = fencePattern.exec(line)?.[1];
    if (delimiter || fence) {
      if (delimiter && !fence) fence = delimiter;
      else if (delimiter && fence && delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      out.push(line.replace(/[^\n]/gu, ' '));
      continue;
    }
    let masked = line;
    for (let index = 0; index < masked.length;) {
      if (masked[index] !== '`') { index += 1; continue; }
      let run = 1;
      while (masked[index + run] === '`') run += 1;
      const ticks = '`'.repeat(run);
      let close = masked.indexOf(ticks, index + run);
      while (close >= 0 && masked[close + run] === '`') close = masked.indexOf(ticks, close + run + 1);
      if (close < 0) { index += run; continue; }
      masked = masked.slice(0, index) + ' '.repeat(close + run - index) + masked.slice(close + run);
      index = close + run;
    }
    out.push(masked);
  }
  return out.join('');
}

/** Same reading as extractLinkTargets' `add`; undefined when the text is not a vault link. */
function decodeTarget(cleaned: string): { decoded: string; url: boolean } | undefined {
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

/** Every vault link outside code: [[wiki]] links and embeds, and Markdown links and images. */
function scanLinks(content: string): LinkSpan[] {
  const masked = maskCode(content);
  const spans: LinkSpan[] = [];
  for (const match of masked.matchAll(/\[\[([^\]]+)\]\]/gu)) {
    const innerStart = match.index + 2;
    const inner = content.slice(innerStart, innerStart + match[1]!.length);
    const cut = inner.search(/[|#]/u);
    const raw = cut < 0 ? inner : inner.slice(0, cut);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    const target = decodeTarget(inner.trim().replace(/^<|>$/gu, '').split(/[|#]/u, 1)[0]?.trim() ?? '');
    if (!target) continue;
    spans.push({ start: innerStart + lead, end: innerStart + lead + text.length, kind: 'wiki', angle: false, ...target });
  }
  for (const match of masked.matchAll(/\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\)/dgu)) {
    const angle = match[1] !== undefined;
    const [groupStart, groupEnd] = match.indices![angle ? 1 : 2]!;
    const raw = content.slice(groupStart, groupEnd);
    const target = decodeTarget(raw.trim().replace(/^<|>$/gu, '').split(/[|#]/u, 1)[0]?.trim() ?? '');
    if (!target) continue;
    const cut = raw.search(target.url ? /[#|]/u : /[?#|]/u);
    const pathText = cut < 0 ? raw : raw.slice(0, cut);
    const lead = pathText.length - pathText.trimStart().length;
    spans.push({
      start: groupStart + lead, end: groupStart + pathText.trimEnd().length, kind: 'markdown', angle, ...target,
    });
  }
  return spans.sort((left, right) => left.start - right.start);
}

/** Percent-encodes only what ends or breaks a Markdown link target; letters in any script stay readable. */
function encodeMarkdownPath(path: string): string {
  return path.replace(/[\s()<>[\]%]/gu, (character) => encodeURIComponent(character).replace(/\(/gu, '%28').replace(/\)/gu, '%29'));
}

function githubUrl(path: string): string {
  return `https://github.com/${VAULT_REPOSITORY}/blob/${VAULT_BRANCH}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/** New target texts for a link that must now resolve to `want`, the closest to how it was written first. */
function targetCandidates(span: LinkSpan, written: string, want: string, newSource: string): string[] {
  if (span.url) return [githubUrl(want)];
  const withoutQuery = span.decoded.replace(/[?#].*$/u, '');
  const dropExtension = want.toLowerCase().endsWith('.md') && !withoutQuery.toLowerCase().endsWith('.md');
  const name = (path: string) => dropExtension ? path.slice(0, -3) : path;
  const directory = posix.dirname(newSource) === '.' ? '' : posix.dirname(newSource);
  const relative = posix.relative(`/${directory}`, `/${name(want)}`);
  const dotted = withoutQuery.startsWith('./') ? `./${relative}` : relative;
  const bare = name(posix.basename(want));
  const root = name(want);
  // The same number of trailing segments as written, so a shortest-path link stays one.
  const suffix = root.split('/').slice(-withoutQuery.split('/').length).join('/');
  const shapes = withoutQuery.startsWith('/')
    ? [`/${root}`, root]
    : withoutQuery.startsWith('./') || withoutQuery.startsWith('../')
      ? [dotted, root]
      : withoutQuery.includes('/')
        ? [suffix, root, dotted]
        : span.kind === 'wiki' ? [bare, root, dotted] : [bare, dotted, root];
  if (span.kind === 'wiki') return shapes;
  const encode = !span.angle || /%[\da-f]{2}/iu.test(written);
  return shapes.map((shape) => encode ? encodeMarkdownPath(shape) : shape);
}

export interface NoteLinkRewrite {
  readonly content: string;
  readonly changedLinks: number;
  /** Links that could mean the renamed note but also another file of the same name; left as written. */
  readonly ambiguousLinks: number;
}

/** Rewrites the links in one note (which may itself be the renamed note) and checks every link afterwards. */
export function rewriteNoteLinks(
  content: string, source: string, from: string, to: string, before: VaultFileSet, after: VaultFileSet,
): NoteLinkRewrite {
  const moved = (path: string) => path === from ? to : path;
  const newSource = moved(source);
  const spans = scanLinks(content);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const expected: Array<string | undefined> = [];
  let ambiguousLinks = 0;
  for (const span of spans) {
    const was = resolveVaultLink(source, span.decoded, before);
    if (was.ambiguous?.includes(from)) ambiguousLinks += 1;
    if (!was.path) {
      expected.push(undefined);
      continue;
    }
    const want = moved(was.path);
    expected.push(want);
    if (resolveVaultLink(newSource, span.decoded, after).path === want) continue;
    const written = content.slice(span.start, span.end);
    const text = targetCandidates(span, written, want, newSource).find((candidate) => {
      const decoded = decodeTarget(candidate);
      return decoded !== undefined && resolveVaultLink(newSource, decoded.decoded, after).path === want;
    });
    if (text === undefined || (span.kind === 'wiki' && /[[\]|#^]/u.test(text))) {
      throw new NoteRenameError(422, 'A link to this note could not be updated safely, so nothing was renamed.');
    }
    edits.push({ start: span.start, end: span.end, text });
  }
  let next = content;
  for (const edit of [...edits].reverse()) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  // Every link that resolved before resolves to the same file now, and nothing else moved.
  const check = scanLinks(next);
  if (check.length !== spans.length || check.some((span, index) =>
    expected[index] !== undefined && resolveVaultLink(newSource, span.decoded, after).path !== expected[index])) {
    throw new NoteRenameError(422, 'A link to this note could not be updated safely, so nothing was renamed.');
  }
  return { content: next, changedLinks: edits.length, ambiguousLinks };
}

/** Whether a stored link (from the index) would answer differently after the rename, or could mean the renamed note. */
function linkNeedsReading(source: string, target: string, from: string, to: string, before: VaultFileSet, after: VaultFileSet): boolean {
  const was = resolveVaultLink(source, target, before);
  if (was.ambiguous?.includes(from)) return true;
  if (!was.path) return false;
  const want = was.path === from ? to : was.path;
  return resolveVaultLink(source === from ? to : source, target, after).path !== want;
}

const fold = (path: string): string => path.normalize('NFC').toLowerCase();

/**
 * Checks a rename against the vault tree. `from` and `to` are already safe vault note paths; this adds what a rename needs:
 * a different name, no Jarvis-managed path, a name valid on Windows and inside a wiki link, and a free destination.
 */
export function checkRenameTarget(from: string, to: string, treePaths: readonly string[]): void {
  if (from === to) throw new NoteRenameError(400, 'Choose a different name or folder.');
  if (isOperationalDocumentPath(from) || isOperationalDocumentPath(to) || isReservedFolderPath(from) || isReservedFolderPath(to)) {
    throw new NoteRenameError(400, 'This note is managed by Jarvis and cannot be renamed here.');
  }
  if (isVaultTaskListPath(from) || isVaultTaskListPath(to)) {
    throw new NoteRenameError(400, 'The task list notes keep their names so Tasks can find them.');
  }
  if (fold(from) === fold(to)) {
    throw new NoteRenameError(422, 'Changing only the capital letters of a note name is not supported. Choose a different name.');
  }
  if (!isWindowsCompatiblePath(to)) {
    throw new NoteRenameError(422, 'That name cannot be used on the PC: it has a character Windows does not allow, ends in a dot or space, or is a reserved name.');
  }
  if (/[[\]|#^]/u.test(posix.basename(to))) {
    throw new NoteRenameError(422, 'A note name cannot contain [ ] | # or ^, because links could not point at it.');
  }
  if (to.length > maxPathLength) throw new NoteRenameError(422, 'That path is too long.');
  const foldedTo = fold(to);
  if (treePaths.some((path) => fold(path) === foldedTo || fold(path).startsWith(`${foldedTo}/`) || foldedTo.startsWith(`${fold(path)}/`))) {
    throw new NoteRenameError(422, 'A note or file with that name already exists there.');
  }
  const directories = new Set(treePaths.flatMap((path) => {
    const segments = path.split('/').slice(0, -1);
    return segments.map((_, index) => segments.slice(0, index + 1).join('/'));
  }));
  const segments = to.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    const parent = segments.slice(0, index).join('/');
    if (!directories.has(parent) && [...directories].some((directory) => fold(directory) === fold(parent))) {
      throw new NoteRenameError(422, 'A folder with that name exists with different capital letters. Use that spelling.');
    }
  }
}

export interface PreparedNoteRename {
  readonly from: string;
  readonly to: string;
  /** The renamed note at the snapshot. */
  readonly source: { readonly sha: string; readonly content: string };
  /** The renamed note's content at its new path, links rewritten. */
  readonly movedContent: string;
  /** Other notes whose links changed, with the sha they had when read. */
  readonly rewritten: readonly { readonly path: string; readonly sha: string; readonly content: string }[];
  readonly changedLinks: number;
  /** Notes holding a link that could mean the renamed note or another file with the same name; left as written. */
  readonly ambiguousNotes: readonly string[];
  /** Notes Jarvis could not read to check (too large or not text); their links were not checked. */
  readonly uncheckedNotes: readonly string[];
  /** Markdown blob sha by path at the snapshot; the commit is refused when any of them differs at the branch head. */
  readonly markdownShas: ReadonlyMap<string, string>;
}

export interface NoteRenameSources {
  /** The vault tree at the branch head (regular files). */
  readonly tree: readonly VaultTreeFile[];
  /** The note paths the index holds, with the blob it indexed. */
  readonly indexed: readonly { readonly path: string; readonly blobSha: string }[];
  /** Every stored link (decoded target) by source note. */
  readonly links: readonly { readonly sourcePath: string; readonly targetPath: string }[];
  /** A note whose links Jarvis may rewrite: an indexed Markdown note outside Inbox, PI and hidden folders. */
  readonly rewritable: (path: string) => boolean;
  /** Reads a note's text at the branch head; null when absent, 'unreadable' when it is too large or not text. */
  readonly read: (path: string) => Promise<{ readonly sha: string; readonly content: string } | null | 'unreadable'>;
}

/** Finds and rewrites every link the rename affects, reading from Git only the notes that can hold one. Writes nothing. */
export async function prepareNoteRename(
  from: string, to: string, expectedSha: string, sources: NoteRenameSources,
): Promise<PreparedNoteRename> {
  const treeSha = new Map(sources.tree.map(({ path, sha }) => [path, sha]));
  const sourceSha = treeSha.get(from);
  if (!sourceSha) throw new NoteRenameError(404, 'Vault note not found');
  if (sourceSha !== expectedSha) throw new NoteRenameError(409, 'The note changed since it was loaded');
  checkRenameTarget(from, to, sources.tree.map(({ path }) => path));
  const before = vaultFileSet(treeSha.keys());
  const after = vaultFileSet([...treeSha.keys()].filter((path) => path !== from).concat(to));

  const markdown = sources.tree.filter(({ path }) => sources.rewritable(path));
  const indexedSha = new Map(sources.indexed.map(({ path, blobSha }) => [path, blobSha]));
  const unindexed = markdown.filter(({ path, sha }) => indexedSha.get(path) !== sha).map(({ path }) => path);
  if (unindexed.length > maxRenameUnindexedNotes) {
    throw new NoteRenameError(503, 'The notes index is still catching up with the vault. Try the rename again in a minute.');
  }
  const unindexedSet = new Set(unindexed);
  const toRead = new Set<string>([from, ...unindexed]);
  const linkCounts = new Map<string, number>();
  for (const { sourcePath, targetPath } of sources.links) {
    if (unindexedSet.has(sourcePath) || !treeSha.has(sourcePath) || !sources.rewritable(sourcePath)) continue;
    linkCounts.set(sourcePath, (linkCounts.get(sourcePath) ?? 0) + 1);
    if (!toRead.has(sourcePath) && linkNeedsReading(sourcePath, targetPath, from, to, before, after)) toRead.add(sourcePath);
  }
  for (const [path, count] of linkCounts) if (count >= maxIndexedLinksPerNote) toRead.add(path);

  const paths = [...toRead].sort();
  const results = new Map<string, Awaited<ReturnType<NoteRenameSources['read']>>>();
  for (let index = 0; index < paths.length; index += 8) {
    const batch = paths.slice(index, index + 8);
    const read = await Promise.all(batch.map((path) => sources.read(path)));
    batch.forEach((path, offset) => results.set(path, read[offset]!));
  }

  const source = results.get(from);
  if (source === null || source === undefined) throw new NoteRenameError(404, 'Vault note not found');
  if (source === 'unreadable') throw new NoteRenameError(422, 'This note is too large to rename here.');
  if (source.sha !== expectedSha) throw new NoteRenameError(409, 'The note changed since it was loaded');
  const moved = rewriteNoteLinks(source.content, from, from, to, before, after);
  const rewritten: Array<{ path: string; sha: string; content: string }> = [];
  const ambiguousNotes: string[] = moved.ambiguousLinks > 0 ? [to] : [];
  const uncheckedNotes: string[] = [];
  let changedLinks = moved.changedLinks;
  for (const path of paths) {
    if (path === from) continue;
    const note = results.get(path);
    if (note === 'unreadable') {
      uncheckedNotes.push(path);
      continue;
    }
    if (note === null || note === undefined || note.sha !== treeSha.get(path)) {
      throw new NoteRenameError(409, 'The vault changed while the rename was prepared. Refresh before retrying.', true);
    }
    const result = rewriteNoteLinks(note.content, path, from, to, before, after);
    if (result.ambiguousLinks > 0) ambiguousNotes.push(path);
    if (result.changedLinks === 0) continue;
    changedLinks += result.changedLinks;
    rewritten.push({ path, sha: note.sha, content: result.content });
  }
  if (rewritten.length > maxRenameRewrittenNotes) {
    throw new NoteRenameError(
      422,
      `${rewritten.length} notes link to this note and the limit for one rename is ${maxRenameRewrittenNotes}. Nothing was renamed.`,
    );
  }
  return {
    from, to, source, movedContent: moved.content, rewritten, changedLinks, ambiguousNotes, uncheckedNotes,
    markdownShas: new Map(markdown.map(({ path, sha }) => [path, sha])),
  };
}

/**
 * The commit for a prepared rename, planned on the tree at the branch head. Refuses (nothing is written) when the source, the
 * destination or any note changed since the rename was prepared, so no link added meanwhile can be missed.
 */
export function planNoteRename(
  entries: readonly VaultTreeEntry[],
  prepared: PreparedNoteRename,
  blobs: { readonly moved: string; readonly rewritten: ReadonlyMap<string, string> },
  rewritable: (path: string) => boolean,
): VaultTreeRewrite<null> {
  const head = new Map(entries.filter((entry) => entry.type === 'blob' && entry.mode === '100644' && rewritable(entry.path))
    .map((entry) => [entry.path, entry.sha]));
  const changed = head.size !== prepared.markdownShas.size ||
    [...prepared.markdownShas].some(([path, sha]) => head.get(path) !== sha);
  if (changed || head.get(prepared.from) !== prepared.source.sha) {
    throw new NoteRenameError(409, 'The vault changed while the rename was prepared. Refresh before retrying.', true);
  }
  const foldedTo = fold(prepared.to);
  if (entries.some((entry) => fold(entry.path) === foldedTo)) {
    throw new NoteRenameError(422, 'A note or file with that name already exists there.');
  }
  const changes: VaultTreeChange[] = [
    { path: prepared.to, sha: blobs.moved },
    { path: prepared.from, sha: null },
    ...prepared.rewritten.map(({ path }) => ({ path, sha: blobs.rewritten.get(path)! })),
  ];
  return { changes, result: null };
}
