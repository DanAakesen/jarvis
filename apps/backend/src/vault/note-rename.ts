import { posix } from 'node:path';
import { isOperationalDocumentPath } from '../database/operational-paths.js';
import { taskLineVersion } from '../proactive/todo-file.js';
import { isReservedFolderPath, isWindowsCompatiblePath } from './folder-change.js';
import {
  MAX_VAULT_FILE_BYTES, VAULT_BRANCH, VAULT_REPOSITORY,
  type VaultTreeChange, type VaultTreeEntry, type VaultTreeFile, type VaultTreeRewrite,
} from './github-client.js';
import { decodeLinkTarget, scanNoteLinks, type LinkSpan } from './note-links.js';
import { isVaultTaskListPath } from './task-paths.js';

/**
 * Renames (and may move) one note and rewrites the links that point at it, as one vault commit.
 *
 * Three readers resolve a link, and a rename must not change what any of them finds:
 * - this module (Obsidian's rule): the exact vault path, the path relative to the linking note, then the only file whose path
 *   ends with what was written (`[[name]]`, `[[folder/name]]`), notes first and then any file, so attachment embeds count;
 * - the backend graph and the iPhone (`resolveLinkTarget` in index.ts, `JarvisNoteLinks.resolve`): vault path, relative path,
 *   then a unique file name for a bare name; notes only;
 * - Windows (`resolveNoteLink` in apps/windows/shared/markdown-links.mjs): relative path first, then the vault path (capital
 *   letters ignored), then a unique file name for a bare name; notes only.
 * A link is rewritten when its file would change for this module, or for a reader that agreed with it before. The new text must
 * resolve to the same file for all three, keeping the alias, heading, embed mark and style where it can. Every link is checked
 * again afterwards; when one would point elsewhere, or a rewrite is unsafe (an open task line without a 🆔 marker, a link in a
 * block that may be code, a note pushed over the size limit), the rename is refused and nothing is written.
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

const fold = (path: string): string => path.normalize('NFC').toLowerCase();
const isNote = (path: string): boolean => path.toLowerCase().endsWith('.md');
const schemePattern = /^[a-z][a-z\d+.-]*:/iu;

export interface VaultFileSet {
  readonly paths: ReadonlySet<string>;
  /** Paths by lower-case file name. */
  readonly byName: ReadonlyMap<string, readonly string[]>;
  /** Notes by folded path, first one kept (Windows reads the first match). */
  readonly notesByFold: ReadonlyMap<string, string>;
}

/** The files a link can point at: every file outside dot-prefixed folders (Obsidian ignores those too). */
export function vaultFileSet(paths: Iterable<string>): VaultFileSet {
  const kept = [...paths].filter((path) => !path.split('/').some((segment) => segment.startsWith('.'))).sort();
  const byName = new Map<string, string[]>();
  const notesByFold = new Map<string, string>();
  for (const path of kept) {
    const key = posix.basename(path).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), path]);
    if (isNote(path) && !notesByFold.has(fold(path))) notesByFold.set(fold(path), path);
  }
  return { paths: new Set(kept), byName, notesByFold };
}

export interface LinkResolution {
  readonly path?: string;
  /** Two or more files share the linked name and neither the vault path nor the relative path decides. */
  readonly ambiguous?: readonly string[];
}

/** This module's (Obsidian's) rule for a decoded link target, as extractLinkTargets stores it. */
export function resolveVaultLink(source: string, rawTarget: string, files: VaultFileSet): LinkResolution {
  const target = rawTarget.replace(/[?#].*$/u, '').replace(/^\/+/u, '');
  if (!target || target.startsWith('//') || schemePattern.test(target) || target.includes('\\')) return {};
  const forms = isNote(target) ? [target] : [`${target}.md`, target];
  for (const form of forms) {
    const candidates = [form, posix.normalize(posix.join(posix.dirname(source), form))]
      .filter((candidate) => candidate !== '.' && !candidate.startsWith('../') && !candidate.startsWith('/'));
    for (const candidate of candidates) if (files.paths.has(candidate)) return { path: candidate };
  }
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

/** The graph's and the iPhone's rule (resolveLinkTarget in index.ts), over the same files. Notes only. */
export function resolveLikeGraph(source: string, rawTarget: string, files: VaultFileSet): string | undefined {
  let target = rawTarget.replace(/[?#].*$/u, '').replace(/^\/+/u, '');
  if (!target || target.startsWith('//') || schemePattern.test(target) || target.includes('\\')) return undefined;
  if (!isNote(target)) target += '.md';
  const candidates = [target, posix.normalize(posix.join(posix.dirname(source), target))]
    .filter((candidate) => candidate !== '.' && !candidate.startsWith('../') && !candidate.startsWith('/'));
  for (const candidate of candidates) if (files.paths.has(candidate)) return candidate;
  if (target.includes('/')) return undefined;
  const matches = (files.byName.get(target.toLowerCase()) ?? []).filter(isNote);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Windows' rule (resolveNoteLink in apps/windows/shared/markdown-links.mjs) for a decoded target. Notes only. */
export function resolveLikeWindows(source: string, rawTarget: string, files: VaultFileSet): string | undefined {
  let path = rawTarget.split(/[|#?]/u)[0]!.trim();
  if (!path || path.startsWith('//') || path.includes('\\') || schemePattern.test(path)) return undefined;
  const fromRoot = path.startsWith('/');
  path = path.replace(/^\/+/u, '');
  const withExtension = isNote(path) ? path : `${path}.md`;
  const parts: string[] = [];
  for (const part of [...source.split('/').slice(0, -1), ...withExtension.split('/')]) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  for (const candidate of fromRoot ? [withExtension] : [parts.join('/'), withExtension]) {
    const match = files.notesByFold.get(fold(candidate));
    if (match) return match;
  }
  if (fromRoot || path.includes('/')) return undefined;
  const matches = (files.byName.get(withExtension.toLowerCase()) ?? []).filter(isNote);
  return matches.length === 1 ? matches[0] : undefined;
}

interface RenameWorld {
  readonly from: string;
  readonly to: string;
  readonly before: VaultFileSet;
  readonly after: VaultFileSet;
}

const movedPath = (world: RenameWorld, path: string): string => path === world.from ? world.to : path;

type LinkVerdict =
  | { readonly kind: 'unresolved' }
  | { readonly kind: 'ambiguous'; readonly mentionsRenamed: boolean }
  | { readonly kind: 'resolved'; readonly was: string; readonly want: string };

function judgeLink(source: string, decoded: string, world: RenameWorld): LinkVerdict {
  const was = resolveVaultLink(source, decoded, world.before);
  if (was.path) return { kind: 'resolved', was: was.path, want: movedPath(world, was.path) };
  return was.ambiguous ? { kind: 'ambiguous', mentionsRenamed: was.ambiguous.includes(world.from) } : { kind: 'unresolved' };
}

/** Whether `after` (from the note's new path) still finds the file `before` found, for this module and every reader that agreed. */
function linkHolds(source: string, before: string, after: string, verdict: { was: string; want: string }, world: RenameWorld): boolean {
  const newSource = movedPath(world, source);
  if (resolveVaultLink(newSource, after, world.after).path !== verdict.want) return false;
  if (!isNote(verdict.want)) return true;
  return [resolveLikeGraph, resolveLikeWindows].every((resolve) =>
    resolve(source, before, world.before) !== verdict.was || resolve(newSource, after, world.after) === verdict.want);
}

/** A target text every reader resolves to `want` from `newSource`. */
function resolvesEverywhere(newSource: string, decoded: string, want: string, world: RenameWorld): boolean {
  return resolveVaultLink(newSource, decoded, world.after).path === want &&
    (!isNote(want) || (resolveLikeGraph(newSource, decoded, world.after) === want &&
      resolveLikeWindows(newSource, decoded, world.after) === want));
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
  const dropExtension = isNote(want) && !isNote(withoutQuery);
  const name = (path: string) => dropExtension ? path.slice(0, -3) : path;
  const directory = posix.dirname(newSource) === '.' ? '' : posix.dirname(newSource);
  const relative = posix.relative(`/${directory}`, `/${name(want)}`);
  const dotted = withoutQuery.startsWith('./') ? `./${relative}` : relative;
  const bare = name(posix.basename(want));
  const root = name(want);
  // A short path (`[[folder/name]]`) only resolves here, not in the graph, iPhone or Windows, so it is never written.
  const shapes = withoutQuery.startsWith('/')
    ? [`/${root}`, root, dotted]
    : withoutQuery.startsWith('./') || withoutQuery.startsWith('../')
      ? [dotted, root]
      : withoutQuery.includes('/')
        ? [root, dotted]
        : span.kind === 'wiki' ? [bare, root, dotted] : [bare, dotted, root];
  if (span.kind === 'wiki') return shapes;
  const encode = !span.angle || /%[\da-f]{2}/iu.test(written);
  return shapes.map((shape) => encode ? encodeMarkdownPath(shape) : shape);
}

const taskLinePattern = /^\s*[-*]\s+\[([ xX])\]\s*(.*)$/u;
const fencePattern = /^ {0,3}(`{3,}|~{3,})/u;

/**
 * Task lines whose text changes, as pin moves (`path#version`), the way the Tasks reader (parseTodosWithContext) sees them.
 * An open task without a 🆔 marker is refused: its identity comes from its text, so a scheduled reminder would be dropped.
 */
function changedTaskLines(before: string, after: string, path: string): { from: string; to: string }[] {
  const oldLines = before.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  const newLines = after.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  if (oldLines.length !== newLines.length) throw new NoteRenameError(422, 'A link could not be updated safely, so nothing was renamed.');
  const changes: { from: string; to: string }[] = [];
  let fence: string | undefined;
  oldLines.forEach((line, index) => {
    const delimiter = fencePattern.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      return;
    }
    const next = newLines[index]!;
    if (fence || line === next) return;
    const task = taskLinePattern.exec(line);
    if (!task) return;
    if (task[1] === ' ' && !/🆔\s*[a-z\d-]{1,80}/iu.test(line)) {
      throw new NoteRenameError(422,
        `An open task in "${posix.basename(path, '.md')}" links to this note. Renaming would change that task and could cancel its reminder, ` +
        'so nothing was renamed. Change the link in that task first, then rename.');
    }
    changes.push({ from: `${path}#${taskLineVersion(line)}`, to: `${path}#${taskLineVersion(next)}` });
  });
  return changes;
}

export interface NoteLinkRewrite {
  readonly content: string;
  readonly changedLinks: number;
  /** Links that could mean the renamed note but also another file of the same name; left as written. */
  readonly ambiguousLinks: number;
}

/** Rewrites the links in one note (which may itself be the renamed note) and checks every link afterwards. */
function rewriteNoteLinks(content: string, source: string, world: RenameWorld): NoteLinkRewrite {
  const newSource = movedPath(world, source);
  const spans = scanNoteLinks(content);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const verdicts = spans.map((span) => judgeLink(source, span.decoded, world));
  let ambiguousLinks = 0;
  spans.forEach((span, index) => {
    const verdict = verdicts[index]!;
    if (verdict.kind === 'ambiguous' && verdict.mentionsRenamed) ambiguousLinks += 1;
    if (verdict.kind !== 'resolved' || linkHolds(source, span.decoded, span.decoded, verdict, world)) return;
    if (span.uncertain) {
      throw new NoteRenameError(422,
        `A link to this note in "${posix.basename(source, '.md')}" sits in an indented block that Markdown may read as code. ` +
        'Nothing was renamed. Change that link by hand first, then rename.');
    }
    const written = content.slice(span.start, span.end);
    const text = targetCandidates(span, written, verdict.want, newSource).find((candidate) => {
      if (span.kind === 'wiki' && /[[\]|#^\n]/u.test(candidate)) return false;
      const decoded = decodeLinkTarget(candidate);
      return decoded !== undefined && resolvesEverywhere(newSource, decoded.decoded, verdict.want, world);
    });
    if (text === undefined) {
      throw new NoteRenameError(422, `A link in "${posix.basename(source, '.md')}" could not be updated safely, so nothing was renamed.`);
    }
    edits.push({ start: span.start, end: span.end, text });
  });
  let next = content;
  for (const edit of [...edits].reverse()) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  // Every link that resolved before still reaches the same file, for every reader that agreed, and no link appeared or vanished.
  const check = scanNoteLinks(next);
  if (check.length !== spans.length || check.some((span, index) => {
    const verdict = verdicts[index]!;
    return verdict.kind === 'resolved' && !linkHolds(source, spans[index]!.decoded, span.decoded, verdict, world);
  })) {
    throw new NoteRenameError(422, `A link in "${posix.basename(source, '.md')}" could not be updated safely, so nothing was renamed.`);
  }
  return { content: next, changedLinks: edits.length, ambiguousLinks };
}

/** Whether a stored link (from the index) needs its note read: its file would change, or it could mean the renamed note. */
function linkNeedsReading(source: string, target: string, world: RenameWorld): boolean {
  const verdict = judgeLink(source, target, world);
  if (verdict.kind === 'ambiguous') return verdict.mentionsRenamed;
  return verdict.kind === 'resolved' && !linkHolds(source, target, target, verdict, world);
}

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
  /** Pinned task IDs to move because a task line's text changed (paths as after the rename). */
  readonly taskMoves: readonly { readonly from: string; readonly to: string }[];
  /** Notes holding a link that could mean the renamed note or another file with the same name; left as written. */
  readonly ambiguousNotes: readonly string[];
  /** Notes Jarvis could not read to check (too large or not text); their links were not checked. */
  readonly uncheckedNotes: readonly string[];
  /** Indexed Inbox or PI notes whose links to the renamed note were left as they are (Jarvis manages those files). */
  readonly skippedNotes: readonly string[];
  /** Every resolvable file path at the snapshot, and the rewritable Markdown blobs: the commit is refused when either differs. */
  readonly filePaths: readonly string[];
  readonly markdownShas: ReadonlyMap<string, string>;
}

export interface NoteRenameSources {
  /** The vault tree at the branch head (regular files). */
  readonly tree: readonly VaultTreeFile[];
  /** One consistent index snapshot: every indexed note with its blob, and every stored link (decoded target) by source. */
  readonly index: {
    readonly notes: readonly { readonly path: string; readonly blobSha: string }[];
    readonly links: readonly { readonly sourcePath: string; readonly targetPath: string }[];
  };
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
  const world: RenameWorld = { from, to, before, after };

  const markdown = sources.tree.filter(({ path }) => sources.rewritable(path));
  const indexedSha = new Map(sources.index.notes.map(({ path, blobSha }) => [path, blobSha]));
  const unindexed = markdown.filter(({ path, sha }) => indexedSha.get(path) !== sha).map(({ path }) => path);
  if (unindexed.length > maxRenameUnindexedNotes) {
    throw new NoteRenameError(503, 'The notes index is still catching up with the vault. Try the rename again in a minute.');
  }
  const unindexedSet = new Set(unindexed);
  const toRead = new Set<string>([from, ...unindexed]);
  const skipped = new Set<string>();
  const linkCounts = new Map<string, number>();
  for (const { sourcePath, targetPath } of sources.index.links) {
    if (unindexedSet.has(sourcePath) || !treeSha.has(sourcePath) || toRead.has(sourcePath)) continue;
    if (!sources.rewritable(sourcePath)) {
      if (isReservedFolderPath(sourcePath) && !skipped.has(sourcePath) && linkNeedsReading(sourcePath, targetPath, world)) skipped.add(sourcePath);
      continue;
    }
    linkCounts.set(sourcePath, (linkCounts.get(sourcePath) ?? 0) + 1);
    if (linkNeedsReading(sourcePath, targetPath, world)) toRead.add(sourcePath);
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
  const tooLarge = (path: string, content: string) => {
    if (Buffer.byteLength(content, 'utf8') > MAX_VAULT_FILE_BYTES) {
      throw new NoteRenameError(422,
        `Updating the links would make "${posix.basename(path, '.md')}" larger than ${MAX_VAULT_FILE_BYTES / 1024} KB, so nothing was renamed.`);
    }
  };
  const moved = rewriteNoteLinks(source.content, from, world);
  tooLarge(to, moved.content);
  const taskMoves = changedTaskLines(source.content, moved.content, to);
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
    const result = rewriteNoteLinks(note.content, path, world);
    if (result.ambiguousLinks > 0) ambiguousNotes.push(path);
    if (result.changedLinks === 0) continue;
    tooLarge(path, result.content);
    taskMoves.push(...changedTaskLines(note.content, result.content, path));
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
    from, to, source, movedContent: moved.content, rewritten, changedLinks, taskMoves, ambiguousNotes, uncheckedNotes,
    skippedNotes: [...skipped].sort(),
    filePaths: [...before.paths],
    markdownShas: new Map(markdown.map(({ path, sha }) => [path, sha])),
  };
}

/**
 * The commit for a prepared rename, planned on the tree at the branch head. Refuses (nothing is written) when any file a link
 * can resolve to was added or removed, or any rewritable note changed, since the rename was prepared, so no link added meanwhile
 * is missed and no embed can switch to a file that appeared meanwhile.
 */
export function planNoteRename(
  entries: readonly VaultTreeEntry[],
  prepared: PreparedNoteRename,
  blobs: { readonly moved: string; readonly rewritten: ReadonlyMap<string, string> },
  rewritable: (path: string) => boolean,
): VaultTreeRewrite<null> {
  const files = entries.filter((entry) => entry.type === 'blob' && entry.mode === '100644');
  const headPaths = [...vaultFileSet(files.map(({ path }) => path)).paths];
  const head = new Map(files.filter((entry) => rewritable(entry.path)).map((entry) => [entry.path, entry.sha]));
  const changed = headPaths.length !== prepared.filePaths.length || headPaths.some((path, index) => path !== prepared.filePaths[index]) ||
    head.size !== prepared.markdownShas.size || [...prepared.markdownShas].some(([path, sha]) => head.get(path) !== sha);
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
