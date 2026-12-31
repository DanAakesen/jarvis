import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { contentHash, contentSize, isSafePath, normalizeContent, normalizePath, placeInFolders, spellingsByIdentity } from '../engine/normalize.js';
import type { FileRecord } from '../engine/types.js';

export interface WorkspaceFile {
  readonly record: FileRecord;
  readonly text?: string;
}

export interface WorkspaceSnapshot {
  readonly files: ReadonlyMap<string, WorkspaceFile>;
  /** Folders as spelled on disk, including empty ones. */
  readonly folders: ReadonlySet<string>;
  readonly bytes: ReadonlyMap<string, Buffer>;
}

async function walk(root: string, directory = root, folders?: Set<string>): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isSymbolicLink()) throw new TypeError('Unsafe working-copy entry');
    if (entry.isDirectory()) {
      folders?.add(relative(root, path).split(sep).join('/'));
      files.push(...await walk(root, path, folders));
    } else if (entry.isFile()) files.push(relative(root, path).split(sep).join('/'));
  }
  return files;
}

function safePath(path: string): string {
  const normalized = normalizePath(path);
  if (!isSafePath(normalized)) throw new TypeError('Unsafe vault path');
  return normalized;
}

function safePosixPath(path: string): boolean {
  return path.length > 0 && !path.includes('\\') &&
    ![...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
    path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

async function ensureParent(
  root: string,
  path: string,
  preserveSpelling = false,
  allowWindowsInvalid = false,
): Promise<string> {
  if (!(allowWindowsInvalid ? safePosixPath(normalizePath(path)) : isSafePath(normalizePath(path)))) {
    throw new TypeError('Unsafe vault path');
  }
  const safe = preserveSpelling ? path : safePath(path);
  const target = resolve(root, ...safe.split('/'));
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw new TypeError('Unsafe vault path');
  let current = root;
  for (const segment of safe.split('/').slice(0, -1)) {
    current = resolve(current, segment);
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new TypeError('Unsafe vault path');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
  try {
    const existing = await lstat(target);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new TypeError('Unsafe vault path');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return target;
}

async function existingFile(root: string, path: string): Promise<string> {
  const target = resolve(root, ...path.split('/'));
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw new TypeError('Unsafe working-copy entry');
  let current = root;
  for (const segment of path.split('/').slice(0, -1)) {
    current = resolve(current, segment);
    const parent = await lstat(current);
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new TypeError('Unsafe working-copy entry');
  }
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink()) throw new TypeError('Unsafe working-copy entry');
  return target;
}

export async function snapshotWorkspace(root: string): Promise<WorkspaceSnapshot> {
  const files = new Map<string, WorkspaceFile>();
  const bytes = new Map<string, Buffer>();
  const folders = new Set<string>();
  for (const path of await walk(root, root, folders)) {
    const target = await existingFile(root, path);
    const value = await readFile(target);
    const info = await stat(target);
    let text: string | undefined;
    try {
      if (value.includes(0)) throw new TypeError('Binary vault entry');
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
    }
    catch { /* Invalid UTF-8 remains an unreadable record and cannot be written back. */ }
    bytes.set(path, value);
    files.set(path, {
      record: {
        hash: text === undefined ? createHash('sha256').update(value).digest('hex') : contentHash(text),
        size: value.byteLength,
        mode: (info.mode & 0o111) === 0 ? '100644' : '100755',
      },
      ...(text === undefined ? {} : { text }),
    });
  }
  return { files, folders, bytes };
}

/**
 * Recreates folders the server holds, which the files-only state archive cannot keep, under any spelling the
 * working copy already has.
 */
export async function ensureWorkspaceFolders(root: string, paths: readonly string[]): Promise<void> {
  const folders = new Set<string>();
  await walk(root, root, folders);
  for (const path of [...paths].sort((a, b) => a.length - b.length)) {
    const spellings = spellingsByIdentity(folders);
    if (spellings.has(normalizePath(path))) continue;
    const spelled = placeInFolders(path, spellings);
    if (spelled === undefined) continue;
    await ensureParent(root, `${spelled}/${randomUUID()}`, true, true);
    folders.add(spelled);
  }
}

/** Removes exactly this spelling; `deleteWorkspaceFile` refuses a name the copy holds twice. */
export async function removeSpelling(root: string, path: string): Promise<void> {
  await rm(await ensureParent(root, path, true, true), { force: true });
}

/** Removes the empty folders `removable` accepts, deepest first; an upload would create them on the server. */
export async function pruneEmptyFolders(root: string, removable: (path: string) => boolean): Promise<void> {
  const folders = new Set<string>();
  await walk(root, root, folders);
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    const target = resolve(root, ...folder.split('/'));
    if (removable(folder) && (await readdir(target)).length === 0) await rmdir(target);
  }
}

export async function writeWorkspaceFile(root: string, path: string, text: string): Promise<void> {
  const folders = new Set<string>();
  const aliases = (await walk(root, root, folders)).filter(candidate => normalizePath(candidate) === normalizePath(path));
  if (aliases.length > 1) throw new TypeError('Ambiguous vault path');
  const spelled = aliases[0] ?? placeInFolders(path, spellingsByIdentity(folders));
  if (spelled === undefined) throw new TypeError('Ambiguous vault folder');
  const target = await ensureParent(root, spelled, true);
  const temporary = resolve(dirname(target), `.jarvis-mirror-${randomUUID()}`);
  try {
    await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function deleteWorkspaceFile(root: string, path: string): Promise<void> {
  const aliases = (await walk(root)).filter(candidate => normalizePath(candidate) === normalizePath(path));
  if (aliases.length > 1) throw new TypeError('Ambiguous vault path');
  const target = await ensureParent(root, aliases[0] ?? path, true);
  await rm(target, { force: true });
}

/** Writes bytes at exactly this path's spelling, replacing any file there. */
export async function restoreWorkspaceFile(root: string, path: string, value: Uint8Array): Promise<void> {
  const target = await ensureParent(root, path, true, true);
  const temporary = resolve(dirname(target), `.jarvis-mirror-${randomUUID()}`);
  try {
    await writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function restoreWorkspace(root: string, snapshot: WorkspaceSnapshot): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const currentPaths = await walk(root);
  const saved = new Set(snapshot.bytes.keys());
  for (const path of currentPaths) {
    if (!saved.has(path)) await rm(await existingFile(root, path));
  }
  for (const [path, value] of snapshot.bytes) await restoreWorkspaceFile(root, path, value);
}

export function workspaceDiff(before: WorkspaceSnapshot, after: WorkspaceSnapshot): Set<string> {
  const normalize = (files: ReadonlyMap<string, WorkspaceFile>): Map<string, WorkspaceFile> =>
    new Map([...files].map(([path, file]) => [normalizePath(path), file]));
  const oldFiles = normalize(before.files);
  const newFiles = normalize(after.files);
  const paths = new Set([...oldFiles.keys(), ...newFiles.keys()]);
  return new Set([...paths].filter(path =>
    oldFiles.get(path)?.record.hash !== newFiles.get(path)?.record.hash ||
    oldFiles.get(path)?.record.mode !== newFiles.get(path)?.record.mode));
}

export function samePaths(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every(path => right.has(path));
}

export function fileRecord(text: string): FileRecord {
  const normalized = normalizeContent(text);
  return { hash: contentHash(normalized), size: contentSize(normalized), mode: '100644' };
}
