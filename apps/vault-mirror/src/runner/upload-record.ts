import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { contentHash, contentSize, foldPath, normalizeContent, normalizePath } from '../engine/normalize.js';
import { cliName } from './names.js';
import type { MirrorState, PendingWrite, StoredFile } from './state.js';
import type { GitHubSnapshot } from './types.js';

/**
 * A change meant for Obsidian, sent or still waiting: the server's copy of the note when it was first planned, by
 * revision and exact spelling (`null` when the server had none), and the content hash the change writes, `null` for
 * a delete.
 */
export interface UploadRecord {
  readonly revision: number;
  readonly name: string | null;
  readonly sent: string | null;
}

export interface ServerRevision {
  readonly revision: number;
  readonly name: string;
}

// Beside the CLI state, not in mirror.json, which older releases reject if it gains a field.
const file = 'jarvis-uploads.json';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
export const sentContent = (pending: PendingWrite): string | null =>
  pending.kind === 'write' ? pending.file.hash : null;

export async function readUploads(configHome: string): Promise<Map<string, UploadRecord>> {
  let text: string;
  try { text = await readFile(resolve(configHome, file), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  const entries = Object.entries(JSON.parse(text) as Record<string, UploadRecord>);
  if (entries.some(([, upload]) => !Number.isSafeInteger(upload?.revision) ||
    upload.name !== null && typeof upload.name !== 'string' ||
    upload.sent !== null && typeof upload.sent !== 'string')) throw new TypeError('Corrupt upload record');
  return new Map(entries);
}

/** Keeps the records of pending uploads and of the notes still waiting; all of them when that is not yet known. */
export async function writeUploads(
  configHome: string,
  uploads: ReadonlyMap<string, UploadRecord>,
  pending: Readonly<Record<string, PendingWrite>>,
  waiting?: ReadonlySet<string>,
): Promise<void> {
  const current = [...uploads].filter(([path]) => !waiting || waiting.has(path) || Object.hasOwn(pending, path));
  await writeFile(resolve(configHome, file), JSON.stringify(Object.fromEntries(current)), { mode: 0o600 });
}

/** A note's name as the CLI and Git compare them. */
const nameOf = (path: string): string => foldPath(cliName(path));

/** The server's copy of each note it holds under one name only: twin names show nothing about either. */
export function revisionsByName(
  files: ReadonlyMap<string, string>,
  revisions: ReadonlyMap<string, number>,
): Map<string, ServerRevision> {
  const held = new Map<string, number>();
  for (const path of files.keys()) held.set(nameOf(path), (held.get(nameOf(path)) ?? 0) + 1);
  return new Map([...revisions].flatMap(([name, revision]) =>
    held.get(nameOf(name)) === 1 ? [[normalizePath(name), { revision, name }] as const] : []));
}

/**
 * An earlier release saved pending changes without a record. The copy its last run saw stands in for one; a note the
 * server did not have then counts as saved since.
 */
export function recordEarlierPending(
  state: MirrorState,
  uploads: Map<string, UploadRecord>,
  files: ReadonlyMap<string, string>,
  revisions: ReadonlyMap<string, number>,
): void {
  const known = revisionsByName(files, revisions);
  const listed = new Set([...files.keys()].map(nameOf));
  for (const [path, pending] of Object.entries(state.pendingWriteBack)) {
    const seen = known.get(path) ?? (listed.has(nameOf(path)) ? undefined : { revision: 0, name: null });
    if (!uploads.has(path) && seen) uploads.set(path, { ...seen, sent: sentContent(pending) });
  }
}

/** Git's copy of a note: undefined when Git holds none, null when it cannot be told. */
export function gitCopy(git: GitHubSnapshot, path: string): StoredFile | undefined | null {
  const spellings = git.paths.filter(other => normalizePath(other) === path);
  if (spellings.length === 0) return undefined;
  const file = spellings.length === 1 ? git.files.get(spellings[0]!) : undefined;
  if (file?.text === undefined || file.mode !== '100644') return null;
  const text = normalizeContent(file.text);
  return { hash: contentHash(text), size: contentSize(text), mode: '100644', text };
}

/**
 * Notes Obsidian saved again, with the old text, while a change to them was unconfirmed or waiting. Without a record,
 * a newer revision under the same spelling or the old text there is no such evidence. Maps each to the change the
 * save overrides.
 */
export function savedAgain(
  state: MirrorState,
  uploads: ReadonlyMap<string, UploadRecord>,
  revisions: ReadonlyMap<string, ServerRevision>,
  server: ReadonlyMap<string, string>,
  git: GitHubSnapshot,
): Map<string, StoredFile | undefined> {
  const saved = new Map<string, StoredFile | undefined>();
  for (const [path, upload] of uploads) {
    const base = state.base[path];
    const now = revisions.get(path);
    // Another spelling is a rename, such as the one that lifts an upload pause, not a save.
    if (base === undefined || now === undefined || now.revision <= upload.revision ||
      upload.name !== null && upload.name !== now.name ||
      ![base.text, base.text.replaceAll('\n', '\r\n')].some(text => sha256(text) === server.get(path))) continue;
    const pending = state.pendingWriteBack[path];
    const change = pending ? pending.kind === 'write' ? pending.file : undefined : gitCopy(git, path);
    if (change !== null && upload.sent === (change?.hash ?? null)) saved.set(path, change);
  }
  return saved;
}

/** The later save wins: the change it overrides becomes the base, so Obsidian's text is the newer one. */
export function preferSaved(state: MirrorState, saved: ReadonlyMap<string, StoredFile | undefined>): void {
  for (const [path, change] of saved) {
    if (change) state.base[path] = change;
    else delete state.base[path];
    delete state.pendingWriteBack[path];
  }
}
