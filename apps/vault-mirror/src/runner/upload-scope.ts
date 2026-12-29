import { createHash } from 'node:crypto';
import { normalizePath } from '../engine/normalize.js';
import type { ObsidianClient } from './types.js';
import {
  deleteWorkspaceFile, ensureWorkspaceFolders, pruneEmptyFolders, restoreWorkspaceFile, snapshotWorkspace,
} from './workspace.js';

const sha256 = (value: Uint8Array): string => createHash('sha256').update(value).digest('hex');

/**
 * A bidirectional upload sends every difference between the working copy and the server, including a deletion for
 * each server file or folder missing locally. Only the `planned` notes may change, so every other difference is
 * hidden behind the server's own copy for the upload. Returns what puts the working copy back afterwards.
 *
 * One change cannot be hidden: the CLI re-creates a name the server holds decomposed as composed.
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
  await ensureWorkspaceFolders(workingCopy, folders);
  const server = await obsidian.serverFiles();
  const local = new Map([...(await snapshotWorkspace(workingCopy)).bytes]
    .filter(([path]) => note(path)).map(([path, bytes]) => [normalizePath(path), { path, bytes }]));
  const onServer = new Set([...server.keys()].map(normalizePath));
  const differing = [...server].filter(([path, hash]) => {
    const identity = normalizePath(path);
    const mine = local.get(identity);
    return note(path) && !planned.has(identity) && (path === identity || !server.has(identity)) &&
      (!mine || sha256(mine.bytes) !== hash);
  }).map(([path]) => path);
  const localOnly = [...local].filter(([identity]) => !planned.has(identity) && !onServer.has(identity));
  const copies = differing.length > 0 ? await obsidian.serverCopies(differing, beforeWrite) : new Map<string, Buffer>();

  const held = new Map<string, { prior: { path: string; bytes: Buffer } | undefined; shown: string | undefined }>();
  const putBack = async (): Promise<void> => {
    const now = new Map([...await obsidian.serverFiles()].map(([path, hash]) => [normalizePath(path), hash]));
    for (const [identity, { prior, shown }] of held) {
      // A newer server version wins over what was held back.
      if (now.get(identity) !== shown) continue;
      if (prior) await restoreWorkspaceFile(workingCopy, prior.path, prior.bytes);
      else await deleteWorkspaceFile(workingCopy, identity);
    }
  };
  try {
    for (const [path, bytes] of copies) {
      const identity = normalizePath(path);
      const prior = local.get(identity);
      held.set(identity, { prior, shown: sha256(bytes) });
      await restoreWorkspaceFile(workingCopy, prior?.path ?? identity, bytes);
    }
    for (const [identity, prior] of localOnly) {
      held.set(identity, { prior, shown: undefined });
      await deleteWorkspaceFile(workingCopy, prior.path);
    }
    const kept = new Set(folders.map(normalizePath));
    await pruneEmptyFolders(workingCopy, folder => synced(folder) && !kept.has(normalizePath(folder)));
  } catch (error) {
    await putBack();
    throw error;
  }
  return putBack;
}
