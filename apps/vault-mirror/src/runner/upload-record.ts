import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { contentHash, contentSize, normalizeContent, normalizePath, spellingsByIdentity } from '../engine/normalize.js';
import { latestChanges, type LateSave } from './late-saves.js';
import { noteName } from './names.js';
import type { MirrorState } from './state.js';
import type { GitHubSnapshot, ServerChange } from './types.js';
import type { WorkspaceSnapshot } from './workspace.js';

/**
 * A change meant for Obsidian, sent or still waiting: the server's copy of the note when it was decided, by revision,
 * exact spelling (`null` when the server had none), byte hash and line-ending-neutral hash, and the text Git held
 * once it was decided, `null` for a delete.
 */
export interface UploadRecord {
  readonly revision: number;
  readonly name: string | null;
  readonly heldBytes: string | null;
  readonly heldText: string | null;
  readonly change: string | null;
}

export type ServerCopy = Pick<UploadRecord, 'revision' | 'name' | 'heldBytes' | 'heldText'>;

// Beside the CLI state, not in mirror.json, which older releases reject if it gains a field.
const file = 'jarvis-uploads.json';

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
// The exact mirror.json the records were saved with.
const checkpoint = (state: MirrorState): string => sha256(JSON.stringify(state));
const hashOrNull = (value: unknown): boolean => value === null || typeof value === 'string';

const validSave = (save: ServerChange | undefined): boolean => save === undefined ||
  typeof save.path === 'string' && Number.isSafeInteger(save.uid) && typeof save.hash === 'string' &&
  typeof save.deleted === 'boolean' && typeof save.device === 'string' && typeof save.record === 'string';

export interface Uploads {
  readonly records: Map<string, UploadRecord>;
  readonly late: Map<string, LateSave>;
}

export async function readUploads(configHome: string, state: MirrorState): Promise<Uploads> {
  const none = (): Uploads => ({ records: new Map(), late: new Map() });
  let text: string;
  try { text = await readFile(resolve(configHome, file), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return none();
    throw error;
  }
  const saved = JSON.parse(text) as {
    checkpoint?: unknown; records?: Record<string, UploadRecord>; late?: Record<string, LateSave>;
  };
  // A released run after a rollback saves new state and carries this file through; nothing in it still holds.
  if (saved.checkpoint !== checkpoint(state)) return none();
  const records = Object.entries(saved.records ?? {});
  const late = Object.entries(saved.late ?? {});
  if (records.some(([, record]) => !Number.isSafeInteger(record?.revision) || !hashOrNull(record.name) ||
    !hashOrNull(record.heldBytes) || !hashOrNull(record.heldText) || !hashOrNull(record.change)) ||
    late.some(([, entry]) => !hashOrNull(entry?.sent) || !hashOrNull(entry.held) || !validSave(entry.save) ||
      entry.deletedSince !== undefined && typeof entry.deletedSince !== 'boolean')) {
    throw new TypeError('Corrupt upload record');
  }
  return { records: new Map(records), late: new Map(late) };
}

/**
 * Keeps every late save still listed, and the records of pending uploads and of the notes still waiting; all of
 * them when that is not yet known.
 */
export async function writeUploads(
  configHome: string,
  state: MirrorState,
  { records, late }: Uploads,
  waiting?: ReadonlySet<string>,
): Promise<void> {
  const current = [...records].filter(([path]) =>
    !waiting || waiting.has(path) || Object.hasOwn(state.pendingWriteBack, path));
  await writeFile(resolve(configHome, file), JSON.stringify({
    checkpoint: checkpoint(state), records: Object.fromEntries(current), late: Object.fromEntries(late),
  }), { mode: 0o600 });
}

/** The server's copy of each note it holds under one name only: twin names show nothing about either. */
export function serverCopies(
  files: ReadonlyMap<string, string>,
  revisions: ReadonlyMap<string, number>,
  local: WorkspaceSnapshot,
): Map<string, ServerCopy> {
  const held = new Map<string, number>();
  for (const path of files.keys()) held.set(noteName(path), (held.get(noteName(path)) ?? 0) + 1);
  const spellings = spellingsByIdentity(local.bytes.keys());
  return new Map([...revisions].flatMap(([name, revision]) => {
    if (held.get(noteName(name)) !== 1) return [];
    const heldBytes = files.get(name) ?? null;
    const bytes = spellings.get(normalizePath(name))?.map(spelled => local.bytes.get(spelled)!)
      .find(copy => sha256(copy) === heldBytes);
    const heldText = bytes ? contentHash(bytes.toString('utf8')) : null;
    return [[normalizePath(name), { revision, name, heldBytes, heldText }] as const];
  }));
}

/**
 * An earlier release saved pending changes without a record. The copy its last run saw stands in for one; a note the
 * server did not have then counts as saved since that note's last deletion.
 */
export function recordEarlierPending(
  state: MirrorState,
  uploads: Map<string, UploadRecord>,
  files: ReadonlyMap<string, string>,
  revisions: ReadonlyMap<string, number>,
  local: WorkspaceSnapshot,
  changes: readonly ServerChange[],
): void {
  const known = serverCopies(files, revisions, local);
  const listed = new Set([...files.keys()].map(noteName));
  const deletions = latestChanges(changes.filter(change => change.deleted));
  for (const [path, pending] of Object.entries(state.pendingWriteBack)) {
    const seen = known.get(path) ?? (listed.has(noteName(path)) ? undefined :
      { revision: deletions.get(path)?.uid ?? 0, name: null, heldBytes: null, heldText: null });
    if (!uploads.has(path) && seen) {
      uploads.set(path, { ...seen, change: pending.kind === 'write' ? pending.file.text : null });
    }
  }
}

/** Git's text of a note: undefined when Git holds none, null when it cannot be told. */
export function gitText(git: GitHubSnapshot, path: string): string | undefined | null {
  const spellings = git.paths.filter(other => normalizePath(other) === path);
  if (spellings.length === 0) return undefined;
  const file = spellings.length === 1 ? git.files.get(spellings[0]!) : undefined;
  return file?.text === undefined || file.mode !== '100644' ? null : normalizeContent(file.text);
}

/**
 * Notes Obsidian saved again, as it held them before a change that was unconfirmed or waiting, or as both sides had
 * them. Without a record, a newer revision under the same spelling or that text there is no such evidence.
 */
export function savedAgain(
  state: MirrorState,
  uploads: ReadonlyMap<string, UploadRecord>,
  copies: ReadonlyMap<string, ServerCopy>,
): Map<string, UploadRecord> {
  return new Map([...uploads].filter(([path, record]) => {
    const base = state.base[path];
    const now = copies.get(path);
    // Another spelling is a rename, such as the one that lifts an upload pause, not a save.
    if (base === undefined || now === undefined || now.revision <= record.revision ||
      record.name !== null && record.name !== now.name) return false;
    return now.heldBytes === record.heldBytes ||
      now.heldText !== null && (now.heldText === record.heldText || now.heldText === base.hash);
  }));
}

/** The later save wins: the change it overrides becomes the base, so Obsidian's text is the newer one. */
export function preferSaved(
  state: MirrorState,
  saved: Iterable<readonly [string, Pick<UploadRecord, 'change'>]>,
): void {
  for (const [path, { change }] of saved) {
    if (change === null) delete state.base[path];
    else state.base[path] = { hash: contentHash(change), size: contentSize(change), mode: '100644', text: change };
    delete state.pendingWriteBack[path];
  }
}
