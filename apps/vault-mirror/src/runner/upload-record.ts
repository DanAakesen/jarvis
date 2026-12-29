import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { MirrorState, PendingWrite } from './state.js';

/** The server revision an upload was planned against and the content hash it sent; `null` for a delete. */
export interface UploadRecord {
  readonly revision: number;
  readonly sent: string | null;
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
    upload.sent !== null && typeof upload.sent !== 'string')) throw new TypeError('Corrupt upload record');
  return new Map(entries);
}

/** Keeps only the records of uploads that are still pending. */
export async function writeUploads(
  configHome: string,
  uploads: ReadonlyMap<string, UploadRecord>,
  pending: Readonly<Record<string, PendingWrite>>,
): Promise<void> {
  const current = [...uploads].filter(([path, upload]) =>
    Object.hasOwn(pending, path) && sentContent(pending[path]!) === upload.sent);
  await writeFile(resolve(configHome, file), JSON.stringify(Object.fromEntries(current)), { mode: 0o600 });
}

/**
 * Notes Obsidian saved again, with the old text, after an upload of them that was never confirmed. Without a record,
 * a newer revision or the old text there is no such evidence, and the pending entry is retried as before.
 */
export function savedAgain(
  state: MirrorState,
  uploads: ReadonlyMap<string, UploadRecord>,
  revisions: ReadonlyMap<string, number>,
  server: ReadonlyMap<string, string>,
): string[] {
  return Object.entries(state.pendingWriteBack).filter(([path, pending]) => {
    const upload = uploads.get(path);
    const base = state.base[path];
    const revision = revisions.get(path);
    return upload !== undefined && upload.sent === sentContent(pending) && base !== undefined &&
      revision !== undefined && revision > upload.revision &&
      [base.text, base.text.replaceAll('\n', '\r\n')].some(text => sha256(text) === server.get(path));
  }).map(([path]) => path);
}

/** The later save wins: the unconfirmed upload becomes the base, so Obsidian's text is the newer change. */
export function preferSaved(state: MirrorState, paths: readonly string[]): void {
  for (const path of paths) {
    const pending = state.pendingWriteBack[path]!;
    if (pending.kind === 'write') state.base[path] = pending.file;
    else delete state.base[path];
    delete state.pendingWriteBack[path];
  }
}
