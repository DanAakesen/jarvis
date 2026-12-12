import { posix } from 'node:path';
import { parseTodosWithContext } from '../proactive/todo-file.js';
import { isMirrorableMarkdown, isReservedFolderPath } from './folder-change.js';
import {
  gitBlobSha, MAX_VAULT_FILE_BYTES, VaultFileTooLargeError,
  type createGitHubVaultClient, type VaultCommit, type VaultTreeFile,
} from './github-client.js';
import { foldVaultPath, resolveVaultLink, vaultFileSet, type VaultFileSet } from './note-attachments.js';
import { noteLinks, vaultUrl, type NoteLink } from './note-links.js';
import type { RenameJournal } from './notes-preferences.js';
import { VAULT_TASK_LIST_RENAMES } from './task-paths.js';

type Client = ReturnType<typeof createGitHubVaultClient>;
type Rules = { writable(path: string): boolean; checkIndex(text: string): void };
export class RenameError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 422 | 503, message: string) { super(message); }
}

const moved = () => new RenameError(409, 'The vault changed during rename. Refresh and try again.');
const maxNotes = 1_000;
const maxBytes = 16 * 1024 * 1024;
const maxRewrites = 100;
export const historyLimit = 100;
const renameMessage = 'jarvis: rename note\n\n';

// GitHub history is path-based. Carry the original date in the same commit, scoped to the destination
// (all rewritten backlinks share this commit). The source path records the history chain in Git.
export function noteCreatedAt(path: string, history: readonly VaultCommit[] | undefined): string | null {
  if (!history?.length) return null;
  for (const { message } of history) {
    if (!message.startsWith(renameMessage)) continue;
    try {
      const record = JSON.parse(message.slice(renameMessage.length)) as { to: string; createdAt: string | null };
      if (record.to === path) return record.createdAt ? new Date(record.createdAt).toISOString() : null;
    } catch { return null; }
  }
  return history.length < historyLimit ? history.at(-1)!.updatedAt.toISOString() : null;
}

function protectedPath(path: string, rules: Rules): boolean {
  const key = foldVaultPath(path);
  return !rules.writable(path) || !isMirrorableMarkdown(path) || isReservedFolderPath(path) ||
    /^(?:p0|agents|tasks?)\.md$/u.test(key) || key.startsWith('personal/health/gym log/') ||
    VAULT_TASK_LIST_RENAMES.some(({ from, to }) => [from, to].some(name => foldVaultPath(name) === key));
}

function checkNames(from: string, to: string, tree: readonly VaultTreeFile[], rules: Rules) {
  if (protectedPath(from, rules) || protectedPath(to, rules)) {
    throw new RenameError(400, 'Choose an editable note outside protected folders and task lists.');
  }
  if (posix.dirname(from) !== posix.dirname(to)) throw new RenameError(400, 'Rename within the same folder to keep attachments together.');
  const key = (name: string) => foldVaultPath(posix.basename(name)).toUpperCase();
  if (key(from) === key(to)) throw new RenameError(422, 'Choose a different name, beyond letter case.');
  if ([from, to].some(path => /[[\]|^\x60]/u.test(path) || /\.md\.md$/iu.test(path)) ||
      !posix.basename(to).slice(0, -3).trim() ||
      Buffer.byteLength(posix.basename(to)) > 255 || Buffer.from(to).toString() !== to) {
    throw new RenameError(422, 'Choose a shorter file name that can be used in a wiki link.');
  }
  // The graph, Windows and Obsidian differ on path precedence. Require unique names even
  // across folders and extensionless embeds, so no precedence rule can pick another file.
  const names = new Set([key(from), key(to), key(from).slice(0, -3), key(to).slice(0, -3)]);
  for (const file of tree) {
    if (file.path === from) continue;
    if (names.has(key(file.path)) || key(file.path) === key(to) + '.MD' || key(file.path) === key(from) + '.MD' ||
        foldVaultPath(file.path).startsWith(foldVaultPath(to) + '/')) {
      throw new RenameError(422, 'A file or folder already uses the old or new name, possibly with different case or accents.');
    }
  }
}

function destination(link: NoteLink, source: string, to: string): string {
  const path = link.kind === 'github' ? to : link.target.startsWith('/') ? '/' + to
    : !link.target.includes('/') ? posix.basename(to)
    : link.target.startsWith('.') ? posix.relative(posix.dirname(source), to) : to;
  const target = link.kind !== 'github' && !/\.md$/iu.test(link.target) ? path.slice(0, -3) : path;
  const relative = link.target.startsWith('./') && !target.startsWith('.') ? './' + target : target;
  if (link.kind === 'wiki') return relative;
  const encoded = relative.split('/').map(segment => encodeURIComponent(segment).replaceAll('(', '%28').replaceAll(')', '%29')).join('/');
  return link.kind === 'github' ? vaultUrl + encoded : encoded;
}

interface RenameFiles {
  from: string;
  to: string;
  before: VaultFileSet;
  after: VaultFileSet;
}

function rewrite(text: string, path: string, files: RenameFiles, rules: Rules) {
  const { from, to, before, after } = files;
  const nextPath = path === from ? to : path;
  const links = noteLinks(text);
  let count = 0;
  let cursor = 0;
  const parts: string[] = [];
  const expected = links.map(link => {
    const current = resolveVaultLink(path, link.target, before);
    if (current.ambiguous?.includes(from)) throw new RenameError(422, 'An ambiguous link could refer to this note.');
    if (current.path !== from) return current.path;
    if (protectedPath(path, rules)) throw new RenameError(422, 'A protected note links here. Its links cannot be edited.');
    if (link.unsafe) throw new RenameError(422, 'A link in ' + link.unsafe + ' cannot be safely rewritten.');
    if (link.start < cursor) throw new RenameError(422, 'Two link destinations overlap.');
    parts.push(text.slice(cursor, link.start), destination(link, path, to));
    cursor = link.end;
    count++;
    return to;
  });
  const result = count ? parts.join('') + text.slice(cursor) : text;
  if (Buffer.byteLength(result) > MAX_VAULT_FILE_BYTES) throw new RenameError(422, 'A note would exceed 256 KiB after rewriting links.');
  const checked = count ? noteLinks(result) : links;
  if ((count || path === from) && new Set(checked.map(link => link.target)).size > 512) {
    throw new RenameError(422, 'A changed note has more than 512 distinct link targets.');
  }
  if (checked.length !== expected.length || checked.some((link, index) => {
    const resolved = resolveVaultLink(nextPath, link.target, after);
    return resolved.path !== expected[index] || resolved.ambiguous?.includes(to) ||
      (expected[index] === to && (link.unsafe || link.kind !== links[index]!.kind || link.target.length > 180));
  })) throw new RenameError(422, 'A link would change meaning, disappear or become ambiguous.');
  if (count || path === from) {
    if (text.includes('<!-- jarvis-dictate ')) throw new RenameError(422, 'A dictated note has a saved capture receipt.');
    if (JSON.stringify(parseTodosWithContext(text, path)) !== JSON.stringify(parseTodosWithContext(result, nextPath))) {
      throw new RenameError(422, 'This would change a task, its pin or its reminder. Remove the task link or move the task first.');
    }
    try { rules.checkIndex(result); }
    catch { throw new RenameError(422, 'A note would exceed the search index limits.'); }
  }
  return { text: result, count };
}

export async function recoverRename(client: Client, journal: RenameJournal, signal: AbortSignal) {
  const pending = await journal.pending();
  if (!pending) return;
  if (!client.recoverRename) throw new Error('Vault rename recovery unavailable');
  const published = await client.recoverRename(pending.commit, pending.parent, signal);
  await journal.finish(pending.commit, published);
}

export async function renameNote(
  client: Client, journal: RenameJournal, rules: Rules, from: string, to: string, sha: string, signal: AbortSignal,
) {
  if (!client.createBlob || !client.readFileBytes || !client.recoverRename) throw new RenameError(503, 'Rename is unavailable.');
  if (await journal.pending()) throw new RenameError(409, 'Another rename is finishing. Refresh before retrying.');
  const tree = await client.tree(signal);
  const snapshot = new Map(tree.map(file => [file.path, file.sha]));
  if (!snapshot.has(from)) throw new RenameError(404, 'Vault note not found.');
  if (snapshot.get(from) !== sha) throw moved();
  checkNames(from, to, tree, rules);
  const files = {
    from, to, before: vaultFileSet(snapshot.keys(), 'notes'),
    after: vaultFileSet(tree.map(f => f.path === from ? to : f.path), 'notes'),
  };
  const notes = tree.filter(f => /\.md$/iu.test(f.path));
  if (notes.length > maxNotes || notes.reduce((n, file) => n + (file.size ?? 0), 0) > maxBytes) {
    throw new RenameError(422, 'Checking every link would exceed 1,000 notes or 16 MiB.');
  }
  let bytes = 0;
  let changedLinks = 0;
  const writes: Array<{ path: string; sha: string; content?: Buffer }> = [];
  const read = client.readFileBytes;
  const check = async (file: VaultTreeFile) => {
    const blob = await read(file.path, MAX_VAULT_FILE_BYTES, signal).catch((error: unknown) => {
      if (error instanceof VaultFileTooLargeError) throw new RenameError(422, 'A note exceeds 256 KiB and cannot be checked for links.');
      throw error;
    });
    if (!blob || blob.sha !== file.sha || gitBlobSha(blob.bytes) !== file.sha) throw moved();
    bytes += blob.bytes.length;
    if (bytes > maxBytes) throw new RenameError(422, 'Checking every link would exceed 16 MiB.');
    const text = blob.bytes.toString('utf8');
    if (!Buffer.from(text).equals(blob.bytes) || text.includes('\0')) throw new RenameError(422, 'A note is not valid UTF-8 text.');
    const result = rewrite(text, file.path, files, rules);
    if (!result.count && file.path !== from) return;
    if (writes.length >= maxRewrites) throw new RenameError(422, 'More than 100 files would need to change.');
    changedLinks += result.count;
    const content = Buffer.from(result.text);
    writes.push({ path: file.path === from ? to : file.path, sha: gitBlobSha(content), ...(result.count ? { content } : {}) });
  };
  for (let i = 0; i < notes.length; i += 6) await Promise.all(notes.slice(i, i + 6).map(check));
  const renamed = writes.find(write => write.path === to);
  if (!renamed) throw new RenameError(422, 'The source note cannot be checked.');
  const createdAt = noteCreatedAt(from, await client.history(from, historyLimit, signal));
  for (const write of writes) {
    if (write.content && await client.createBlob(write.content, signal) !== write.sha) throw new Error('Unverified rename blob');
  }
  const { commit } = await client.rewriteTree(entries => {
    const blobs = entries.filter(entry => entry.type !== 'tree');
    if (blobs.some(entry => entry.type !== 'blob' || entry.mode !== '100644')) {
      throw new RenameError(422, 'A symlink, executable or submodule prevents a complete link check.');
    }
    if (blobs.length !== snapshot.size || blobs.some(entry => snapshot.get(entry.path) !== entry.sha)) throw moved();
    if (entries.some(e => foldVaultPath(e.path) === foldVaultPath(to))) throw new RenameError(422, 'The destination already exists.');
    return {
      changes: [{ path: from, sha: null }, ...writes.map(({ path, sha }) => ({ path, sha }))],
      result: null,
      async beforePublish(commit: string, parent: string) {
        if (!await journal.prepare({ commit, parent, from, to })) throw new RenameError(409, 'Another rename is finishing.');
      },
      rejected: (commit: string) => journal.finish(commit, false),
    };
  }, renameMessage + JSON.stringify({ from, to, createdAt }), signal);
  // A lost SQL reply can never turn a published commit into an invitation to repeat the write.
  const preferencesPending = await journal.finish(commit, true).then(() => false, () => true);
  return {
    path: to, sha: renamed.sha, commit, changedLinks, preferencesPending,
    rewrittenNotes: writes.filter(write => write.path !== to).map(({ path, sha }) => ({ path, sha })),
  };
}
