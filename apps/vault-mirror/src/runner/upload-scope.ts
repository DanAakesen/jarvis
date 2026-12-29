import { createHash } from 'node:crypto';
import { normalizePath } from '../engine/normalize.js';
import type { ObsidianClient } from './types.js';
import {
  ensureWorkspaceFolders, pruneEmptyFolders, removeSpelling, restoreWorkspaceFile, snapshotWorkspace,
} from './workspace.js';

const sha256 = (value: Uint8Array): string => createHash('sha256').update(value).digest('hex');

/** The server's entry for each name. The composed spelling wins, as it is the one the CLI keeps. */
export function serverByName(files: ReadonlyMap<string, string>): Map<string, { path: string; hash: string }> {
  return new Map([...files]
    .sort(([a], [b]) => Number(a === normalizePath(a)) - Number(b === normalizePath(b)))
    .map(([path, hash]) => [normalizePath(path), { path, hash }]));
}

/**
 * A bidirectional upload sends every difference between the working copy and the server, including a deletion for
 * each server file or folder missing locally. Only the `planned` notes may change, so every other difference is
 * hidden behind the server's own copy for the upload. Returns what puts the working copy back afterwards.
 *
 * One change cannot be hidden: the CLI deletes a name the server holds decomposed, and re-creates it composed
 * unless the server already holds that spelling too.
 */
export async function holdUnplanned({ workingCopy, obsidian, excluded, planned, beforeWrite }: {
  workingCopy: string;
  obsidian: ObsidianClient;
  excluded: readonly string[];
  /** Note identities this run writes or deletes. */
  planned: ReadonlySet<string>;
  beforeWrite: () => Promise<void>;
}): Promise<() => Promise<void>> {
  // What the pinned CLI syncs with attachments off.
  const synced = (path: string): boolean => !path.split('/').some(segment => segment.startsWith('.')) &&
    !excluded.some(folder => `${path}/`.startsWith(`${folder}/`));
  const note = (path: string): boolean => synced(path) && /\.(?:md|canvas|base)$/iu.test(path);

  const folders = (await obsidian.serverFolders()).filter(synced);
  const server = serverByName(new Map([...await obsidian.serverFiles()].filter(([path]) => note(path))));
  const local = new Map<string, { path: string; bytes: Buffer }[]>();
  for (const [path, bytes] of (await snapshotWorkspace(workingCopy)).bytes) {
    const name = normalizePath(path);
    if (synced(path)) local.set(name, [...local.get(name) ?? [], { path, bytes }]);
  }
  const unplannedNote = (name: string): boolean => note(name) && !planned.has(name);
  // The CLI keys files and folders by composed name and reads only one folder per name, so the upload sees one file per
  // name, at its composed path: the server's copy of an unplanned note, or else the runner's own.
  const views = [...new Set([...server.keys(), ...local.keys()])].map(name => {
    const mine = local.get(name) ?? [];
    const source = unplannedNote(name) ? server.get(name) : undefined;
    const own = unplannedNote(name) ? undefined : mine.find(file => file.path === name) ?? mine[0];
    return { name, mine, source, hash: source?.hash ?? (own && sha256(own.bytes)) };
  }).filter(({ name, mine, hash }) => hash === undefined ? mine.length > 0 :
    mine.length !== 1 || mine[0]!.path !== name || sha256(mine[0]!.bytes) !== hash);
  const missing = views.flatMap(({ source, mine }) =>
    source && !mine.some(file => sha256(file.bytes) === source.hash) ? [source.path] : []);
  const copies = missing.length > 0 ? await obsidian.serverCopies(missing, beforeWrite) : new Map<string, Buffer>();

  const held: { name: string; mine: { path: string; bytes: Buffer }[]; shown: string | undefined }[] = [];
  const putBack = async (): Promise<void> => {
    const now = serverByName(await obsidian.serverFiles());
    for (const { name, mine, shown } of held) {
      // A newer server version wins over a server copy shown, or a note hidden, for the upload.
      if (unplannedNote(name) && now.get(name)?.hash !== shown) continue;
      if (shown) await removeSpelling(workingCopy, name);
      for (const file of mine) await restoreWorkspaceFile(workingCopy, file.path, file.bytes);
    }
  };
  try {
    for (const { name, mine, source, hash } of views) {
      const bytes = hash === undefined ? undefined :
        mine.find(file => sha256(file.bytes) === hash)?.bytes ?? copies.get(source!.path)!;
      held.push({ name, mine, shown: bytes && sha256(bytes) });
      for (const file of mine) await removeSpelling(workingCopy, file.path);
      if (bytes) await restoreWorkspaceFile(workingCopy, name, bytes);
    }
    const kept = new Set(folders.map(normalizePath));
    await pruneEmptyFolders(workingCopy, folder => synced(folder) && !kept.has(folder));
    await ensureWorkspaceFolders(workingCopy, folders);
  } catch (error) {
    await putBack();
    throw error;
  }
  return putBack;
}
