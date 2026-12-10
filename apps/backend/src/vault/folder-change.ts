import { isOperationalDocumentPath } from '../database/operational-paths.js';
import type { VaultTreeChange, VaultTreeEntry, VaultTreeRewrite } from './github-client.js';

/** The most files one folder rename or delete may touch. A larger folder is refused whole rather than half done. */
export const maxFolderChangeFiles = 500;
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
  if (files.length > maxFolderChangeFiles) {
    throw new FolderChangeError(422, `This folder holds more than ${maxFolderChangeFiles} files. Change it in smaller folders.`);
  }
  return files;
}

function checkCount(files: readonly VaultTreeEntry[], expected: number, rules: FolderRules): string[] {
  const notePaths = files.filter((file) => rules.isNote(file.path)).map((file) => file.path);
  if (notePaths.length !== expected) {
    throw new FolderChangeError(409, `The folder changed since it was loaded: it now holds ${notePaths.length} ${notePaths.length === 1 ? 'note' : 'notes'}. Refresh before retrying.`);
  }
  return notePaths;
}

/** Plans moving every file under `from` to `to` in one commit. Throws FolderChangeError and writes nothing when anything is off. */
export function planFolderRename(
  entries: readonly VaultTreeEntry[], from: string, to: string, expectedNotes: number, rules: FolderRules,
): VaultTreeRewrite<FolderChangeResult> {
  if (from === to) throw new FolderChangeError(400, 'Choose a different folder name.');
  if (within(fold(to), fold(from))) {
    throw new FolderChangeError(
      fold(to) === fold(from) ? 422 : 400,
      fold(to) === fold(from)
        ? 'Renaming only the capital letters of a folder is not supported. Choose a different name.'
        : 'A folder cannot be moved into itself.',
    );
  }
  const files = filesUnder(entries, from, rules);
  const notePaths = checkCount(files, expectedNotes, rules);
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

/** Plans deleting every file under `path` in one commit. */
export function planFolderDelete(
  entries: readonly VaultTreeEntry[], path: string, expectedNotes: number, rules: FolderRules,
): VaultTreeRewrite<FolderChangeResult> {
  const files = filesUnder(entries, path, rules);
  const notePaths = checkCount(files, expectedNotes, rules);
  return {
    changes: files.map((file) => ({ path: file.path, sha: null })),
    result: { moves: [], notePaths, noteCount: notePaths.length, fileCount: files.length },
  };
}
