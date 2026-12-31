import { createHash } from 'node:crypto';
import { foldPath, normalizePath } from '../engine/normalize.js';
import type { Action } from '../engine/types.js';
import type { ObsidianClient } from './types.js';
import { pruneEmptyFolders, removeSpelling, restoreWorkspaceFile, snapshotWorkspace } from './workspace.js';

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
const note = (path: string): boolean => /\.(?:md|canvas|base)$/iu.test(path);
const parent = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** The name the pinned CLI keeps a path under: composed letters, plain spaces and single forward slashes. */
export const cliName = (path: string): string =>
  path.replace(/[\\/]+/gu, '/').replace(/^\/|\/$/gu, '').replace(/[\u00a0\u202f]/gu, ' ').normalize('NFC');

/** A note's name as the CLI and Git compare them; two server entries with one name are twins. */
export const noteName = (path: string): string => foldPath(cliName(path));

// An upload renames an entry the CLI keeps under another name, and deletes one below a dot name, which its local
// scan skips. A dot name at the root is filtered out of the sync altogether.
const changedByUpload = (path: string): boolean =>
  cliName(path) !== path || path.split('/').some((segment, depth) => depth > 0 && segment.startsWith('.'));

export const synced = (excluded: readonly string[]) => (path: string): boolean =>
  !path.startsWith('.') && !excluded.some(folder => `${path}/`.startsWith(`${folder}/`));

/** Names an upload would rename or remove, other than by deleting a note this run means to delete. */
export function namesAtRisk({ files, folders, excluded, actions }: {
  files: Iterable<string>;
  folders: Iterable<string>;
  excluded: readonly string[];
  actions: readonly Action[];
}): string[] {
  const inSync = synced(excluded);
  const deletes = new Set(actions.flatMap(action => action.kind === 'deleteOnO' ? [action.path] : []));
  return [...new Set([
    ...[...folders].filter(path => inSync(path) && changedByUpload(path)),
    ...[...files].filter(path => inSync(path) && note(path) && changedByUpload(path) &&
      !(deletes.has(normalizePath(path)) && !changedByUpload(parent(path)))),
    ...actions.flatMap(action =>
      (action.kind === 'createOnO' || action.kind === 'updateOnO') && changedByUpload(action.path) ? [action.path] : []),
  ])];
}

/**
 * A pull by the CLI can merge two server files it keys alike, and misses the rename or deletion of one it spells
 * differently. For names this pull changed, the working copy is made to hold exactly what the server now holds.
 * Names it did not change are left as they are: a copy the server has since dropped may be the only current one.
 * `previous` is the server record before the pull.
 */
export async function followServer({ workingCopy, obsidian, previous, excluded, beforeWrite }: {
  workingCopy: string;
  obsidian: ObsidianClient;
  previous: ReadonlyMap<string, string>;
  excluded: readonly string[];
  beforeWrite: () => Promise<void>;
}): Promise<void> {
  const inSync = synced(excluded);
  const server = await obsidian.serverFiles();
  const local = (await snapshotWorkspace(workingCopy)).bytes;
  const names = new Map<string, { now: [string, string][]; was: [string, string][]; local: string[] }>();
  const entry = (path: string): { now: [string, string][]; was: [string, string][]; local: string[] } => {
    const name = cliName(path);
    const found = names.get(name) ?? { now: [], was: [], local: [] };
    names.set(name, found);
    return found;
  };
  for (const [path, hash] of server) if (inSync(path) && note(path)) entry(path).now.push([path, hash]);
  for (const [path, hash] of previous) if (inSync(path) && note(path)) entry(path).was.push([path, hash]);
  for (const path of local.keys()) if (inSync(path) && note(path)) entry(path).local.push(path);

  const key = (entries: readonly [string, string][]): string => entries.map(item => item.join('\0')).sort().join('\n');
  const removed: string[] = [];
  // One batch per position, so that no download holds two files the CLI would merge.
  const batches: { path: string; bytes: Buffer | undefined }[][] = [];
  for (const [name, { now, was, local: mine }] of names) {
    if (key(now) === key(was)) continue;
    if ([...now.map(([path]) => path), ...was.map(([path]) => path), ...mine].every(path => path === name)) continue;
    removed.push(...mine.filter(path => !now.some(([other]) => other === path)));
    now.forEach(([path, hash], position) => {
      const current = local.get(path);
      if (current && sha256(current) === hash) return;
      const bytes = mine.map(other => local.get(other)!).find(candidate => sha256(candidate) === hash);
      (batches[position] ??= []).push({ path, bytes });
    });
  }

  for (const path of removed) await removeSpelling(workingCopy, path);
  for (const batch of batches.filter(Boolean)) {
    const missing = batch.filter(item => !item.bytes).map(item => item.path);
    const copies = missing.length > 0 ? await obsidian.serverCopies(missing, beforeWrite) : new Map<string, Buffer>();
    for (const { path, bytes } of batch) await restoreWorkspaceFile(workingCopy, path, bytes ?? copies.get(path)!);
  }
  const folders = new Set(await obsidian.serverFolders());
  await pruneEmptyFolders(workingCopy, folder => cliName(folder) !== folder && !folders.has(folder));
}
