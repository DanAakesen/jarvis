import { isOperationalDocumentPath } from '../database/operational-paths.js';
import type { VaultTreeChange, VaultTreeEntry, VaultTreeRewrite } from './github-client.js';

/**
 * The mirror carries a folder rename or delete to the PC as per-file changes: a few deletes per run, and a guard that blocks the
 * whole sync when the deleted files exceed 10% of those it tracks. A folder is therefore refused above both of these bounds, which
 * are counted on the Markdown files the mirror would carry.
 */
export const maxMirrorableFiles = 25;
export const maxMirrorableShare = 0.05;
const maxPathLength = 180;

/** A refusal with the HTTP status the route answers: 400 unsafe request, 404 missing folder, 409 stale, 422 cannot be done. */
export class FolderChangeError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 422, message: string) {
    super(message);
    this.name = 'FolderChangeError';
  }
}

export interface FolderRules {
  /** A note the notes list shows: an indexed Markdown path. */
  readonly isNote: (path: string) => boolean;
  /** A folder name the notes tree shows (not hidden, not a tool folder). */
  readonly visibleSegment: (segment: string) => boolean;
}

export interface FolderChangeResult {
  /** Every file under the folder with its new path; empty for a delete. */
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  /** The notes under the folder, by path before the change. */
  readonly notePaths: readonly string[];
  readonly noteCount: number;
  readonly fileCount: number;
}

/** Same rule as isWindowsCompatiblePath in apps/vault-mirror/src/engine/normalize.ts; a test keeps the two in step. */
export function isWindowsCompatiblePath(path: string): boolean {
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
  return !/[<>:"\\|?*]/u.test(path) &&
    ![...path].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
    path.split('/').every((segment) => {
      const base = segment.trimEnd().split('.')[0]?.trimEnd() ?? '';
      return !/[. ]$/u.test(segment) && !reserved.test(base);
    });
}

/** A path the mirror carries to the PC: Markdown, shown by Notes and valid on Windows. */
export function isMirrorableMarkdown(path: string, rules: FolderRules): boolean {
  return /\.md$/iu.test(path) && path.split('/').every(rules.visibleSegment) && isWindowsCompatiblePath(path);
}

/** Inbox and PI hold operational documents that Jarvis manages, whatever their depth or capitalisation. */
export function isReservedFolderPath(path: string): boolean {
  const first = path.split('/')[0]!.normalize('NFC').toLowerCase();
  return first === 'inbox' || first === 'pi';
}

const fold = (path: string): string => path.normalize('NFC').toLowerCase();
const within = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** The files under a folder, checked so that nothing outside what Notes shows can be moved or deleted along with it. */
function filesUnder(entries: readonly VaultTreeEntry[], folder: string, rules: FolderRules): VaultTreeEntry[] {
  const under = entries.filter((entry) => entry.path.startsWith(`${folder}/`));
  if (under.length === 0) throw new FolderChangeError(404, 'This folder no longer exists. Refresh before retrying.');
  const files = under.filter((entry) => entry.type !== 'tree');
  for (const file of files) {
    if (file.type !== 'blob' || file.mode !== '100644') {
      throw new FolderChangeError(422, 'This folder holds a link, executable or submodule, so it cannot be changed here.');
    }
    if (isOperationalDocumentPath(file.path)) {
      throw new FolderChangeError(400, 'This folder is managed by Jarvis and cannot be changed here.');
    }
    const directories = file.path.slice(folder.length + 1).split('/').slice(0, -1);
    if (!directories.every(rules.visibleSegment)) {
      throw new FolderChangeError(422, 'This folder holds a hidden or tool folder, so it cannot be changed here.');
    }
  }
  if (files.length === 0) throw new FolderChangeError(404, 'This folder no longer exists. Refresh before retrying.');
  return files;
}

function checkCount(files: readonly VaultTreeEntry[], expected: number, rules: FolderRules): string[] {
  const notePaths = files.filter((file) => rules.isNote(file.path)).map((file) => file.path);
  if (notePaths.length !== expected) {
    throw new FolderChangeError(409, `The folder changed since it was loaded: it now holds ${notePaths.length} ${notePaths.length === 1 ? 'note' : 'notes'}. Refresh before retrying.`);
  }
  return notePaths;
}

/** Refuses a folder the mirror could not carry over safely: more files than it moves in a few runs, or a large share of the vault. */
function checkMirrorSize(files: readonly VaultTreeEntry[], entries: readonly VaultTreeEntry[], rules: FolderRules): void {
  const mirrored = files.filter((file) => isMirrorableMarkdown(file.path, rules)).length;
  const total = entries.filter((entry) => entry.type === 'blob' && isMirrorableMarkdown(entry.path, rules)).length;
  const limit = Math.min(maxMirrorableFiles, Math.floor(total * maxMirrorableShare));
  if (mirrored > limit) {
    throw new FolderChangeError(
      422,
      `This folder is too large to rename or delete in one go: it holds ${mirrored} synced ${mirrored === 1 ? 'note' : 'notes'} and the limit is ${limit} ` +
      `(at most ${maxMirrorableFiles}, and at most ${Math.round(maxMirrorableShare * 100)}% of the ${total} notes in the vault). Change it in smaller folders.`,
    );
  }
}

/** A repeated rename after the commit landed but its answer was lost: the source is gone and the destination holds what was expected. */
function recoverRename(
  entries: readonly VaultTreeEntry[], from: string, to: string, expectedNotes: number, rules: FolderRules,
): VaultTreeRewrite<FolderChangeResult> | undefined {
  if (entries.some((entry) => entry.path === from || entry.path.startsWith(`${from}/`))) return undefined;
  const files = entries.filter((entry) => entry.type !== 'tree' && entry.path.startsWith(`${to}/`));
  if (files.length === 0 || files.some((file) => file.type !== 'blob' || file.mode !== '100644')) return undefined;
  const moves = files.map((file) => ({ from: `${from}${file.path.slice(to.length)}`, to: file.path }));
  const notePaths = moves.filter((move) => rules.isNote(move.to)).map((move) => move.from);
  if (notePaths.length !== expectedNotes) return undefined;
  return { changes: [], result: { moves, notePaths, noteCount: notePaths.length, fileCount: files.length } };
}

/** Plans moving every file under `from` to `to` in one commit. Throws FolderChangeError and writes nothing when anything is off. */
export function planFolderRename(
  entries: readonly VaultTreeEntry[], from: string, to: string, expectedNotes: number, rules: FolderRules,
): VaultTreeRewrite<FolderChangeResult> {
  if (from === to) throw new FolderChangeError(400, 'Choose a different folder name.');
  if (isReservedFolderPath(from) || isReservedFolderPath(to)) {
    throw new FolderChangeError(400, 'This folder is managed by Jarvis and cannot be changed here.');
  }
  if (within(fold(to), fold(from))) {
    throw new FolderChangeError(
      fold(to) === fold(from) ? 422 : 400,
      fold(to) === fold(from)
        ? 'Renaming only the capital letters of a folder is not supported. Choose a different name.'
        : 'A folder cannot be moved into itself.',
    );
  }
  if (to.split('/')[0] !== from.split('/')[0]) {
    throw new FolderChangeError(422, 'A folder can be renamed only inside the top-level folder it is in.');
  }
  if (!isWindowsCompatiblePath(to)) {
    throw new FolderChangeError(422, 'That name cannot be used on the PC: it has a character Windows does not allow, ends in a dot or space, or is a reserved name.');
  }
  const recovered = recoverRename(entries, from, to, expectedNotes, rules);
  if (recovered) return recovered;
  const files = filesUnder(entries, from, rules);
  const notePaths = checkCount(files, expectedNotes, rules);
  checkMirrorSize(files, entries, rules);
  const foldedTo = fold(to);
  const occupied = entries.some((entry) => {
    const path = fold(entry.path);
    return path === foldedTo || path.startsWith(`${foldedTo}/`) || (entry.type === 'blob' && foldedTo.startsWith(`${path}/`));
  });
  if (occupied) throw new FolderChangeError(422, 'A folder or file with that name already exists there.');
  const directories = new Set(entries.flatMap((entry) => {
    const segments = entry.path.split('/');
    return segments.slice(0, entry.type === 'tree' ? segments.length : -1).map((_, index) => segments.slice(0, index + 1).join('/'));
  }));
  const toSegments = to.split('/');
  for (let index = 1; index < toSegments.length; index += 1) {
    const parent = toSegments.slice(0, index).join('/');
    if (!directories.has(parent) && [...directories].some((directory) => fold(directory) === fold(parent))) {
      throw new FolderChangeError(422, 'A folder with that name exists with different capital letters. Use that spelling.');
    }
  }
  if (isOperationalDocumentPath(`${to}/x.md`)) throw new FolderChangeError(400, 'That folder is managed by Jarvis.');
  const moves = files.map((file) => ({ from: file.path, to: `${to}${file.path.slice(from.length)}` }));
  if (moves.some((move) => move.to.length > maxPathLength)) {
    throw new FolderChangeError(422, 'That name would make a path in this folder too long.');
  }
  const changes: VaultTreeChange[] = files.flatMap((file, index) => [
    { path: moves[index]!.to, sha: file.sha }, { path: file.path, sha: null },
  ]);
  return { changes, result: { moves, notePaths, noteCount: notePaths.length, fileCount: files.length } };
}

/** Plans deleting every file under `path` in one commit. The client confirmed both the note count and the count of all files. */
export function planFolderDelete(
  entries: readonly VaultTreeEntry[], path: string, expectedNotes: number, expectedFiles: number, rules: FolderRules,
): VaultTreeRewrite<FolderChangeResult> {
  if (isReservedFolderPath(path)) throw new FolderChangeError(400, 'This folder is managed by Jarvis and cannot be changed here.');
  const files = filesUnder(entries, path, rules);
  const notePaths = checkCount(files, expectedNotes, rules);
  if (files.length !== expectedFiles) {
    throw new FolderChangeError(409, `The folder changed since it was loaded: it now holds ${files.length} ${files.length === 1 ? 'file' : 'files'}, attachments included. Refresh before retrying.`);
  }
  checkMirrorSize(files, entries, rules);
  return {
    changes: files.map((file) => ({ path: file.path, sha: null })),
    result: { moves: [], notePaths, noteCount: notePaths.length, fileCount: files.length },
  };
}
