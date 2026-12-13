import { posix } from 'node:path';
import { unescape as decodePercent } from 'node:querystring';
import { decodeString } from 'micromark-util-decode-string';
import { inScope as inTaskScope, isTaskInstructionFile } from '../proactive/todo-discovery.js';
import { parseTodosWithContext } from '../proactive/todo-file.js';
import { reminderKey } from '../proactive/reminders.js';
import {
  isManagedMapDestination, MANAGED_VAULT_MAP_MAX_CHARACTERS, MANAGED_VAULT_MAP_PATH, parseManagedVaultMap,
} from '../pi/managed-vault-map.js';
import { hasCredentialMarker } from '../core/memory-policy.js';
import { isMirrorableMarkdown, isReservedFolderPath } from './folder-change.js';
import {
  gitBlobSha, MAX_VAULT_FILE_BYTES, VaultFileTooLargeError,
  type createGitHubVaultClient, type VaultCommit, type VaultTreeFile,
} from './github-client.js';
import { foldVaultPath, resolveVaultLink, vaultFileSet, type VaultFileSet } from './note-attachments.js';
import { noteLinks, type NoteLink } from './note-links.js';
import { canResumeRename, type RenameJournal, type TaskVersionChange } from './notes-preferences.js';
import { VAULT_TASK_LIST_RENAMES } from './task-paths.js';

type Client = ReturnType<typeof createGitHubVaultClient>;
type Rules = { writable(path: string): boolean; checkIndex(text: string): void };
export class RenameError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 422 | 503, message: string) { super(message); }
}

const moved = () => new RenameError(409, 'The vault changed during rename. Refresh and try again.');
const maxReads = 1_000;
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
    isTaskInstructionFile(path) || /^(?:p0|tasks?)\.md$/u.test(key) || key.startsWith('personal/health/gym log/') ||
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

// Rename stays in one folder. Preserve the exact written directory (including ./, ../,
// URL prefixes and encoded segments) and the style of the original file component.
function destination(link: NoteLink, text: string, to: string): string {
  const raw = text.slice(link.start, link.end);
  const slash = raw.lastIndexOf('/') + 1;
  const name = raw.slice(slash);
  if (/%2f|&(?:sol|#0*47|#x0*2f);/iu.test(name)) {
    throw new RenameError(422, 'An encoded directory separator prevents an exact rename.');
  }
  const file = posix.basename(to);
  const next = /\.md$/iu.test(link.target) ? file : file.slice(0, -3);
  const prefix = raw.slice(0, slash);
  if (link.kind === 'wiki') return prefix + next;
  const escaped = /\\[()]/u.test(name);
  const literalParens = !escaped && /[()]/u.test(name);
  const angle = text[link.start - 1] === '<' && link.kind !== 'github';
  const literalSpaces = angle && !/%20/iu.test(name);
  const literalUnicode = /\P{ASCII}/u.test(name) || literalSpaces;
  const encoded = Array.from(next, char => {
    if (char === '(' || char === ')') {
      if (escaped) return '\\' + char;
      if (literalParens || literalSpaces) return char;
      return char === '(' ? '%28' : '%29';
    }
    if ((literalSpaces && char === ' ') || (literalUnicode && char.codePointAt(0)! > 127)) return char;
    return encodeURIComponent(char);
  }).join('');
  return prefix + encoded;
}

interface RenameFiles {
  from: string;
  to: string;
  before: VaultFileSet;
  after: VaultFileSet;
  versions: TaskVersionChange[];
  openIdentities: Set<string>;
  completedChanges: Map<string, string>;
}

function canvasName(path: string) {
  return hasCredentialMarker(path) ? 'a protected canvas' : 'canvas "' + posix.basename(path) + '"';
}

/** Canvas stores file cards as JSON paths, alongside Markdown text cards. Never reserialize it. */
function checkCanvas(text: string, path: string, files: RenameFiles) {
  // A damaged canvas may not have a parseable node list. Check the original bytes as
  // text and plausible JSON/Markdown/URL spellings, including extensionless wiki names.
  const checkDamaged = () => {
    const stems = [files.from, files.to].map(name => foldVaultPath(posix.basename(name).slice(0, -3)));
    // A one-letter stem inside an unrelated word is not a filename.
    const possibleName = (value: string, stem: string) => {
      for (let i = value.indexOf(stem); i !== -1; i = value.indexOf(stem, i + 1)) {
        if (!/[\p{L}\p{N}]/u.test(value.charAt(i - 1)) && !/[\p{L}\p{N}]/u.test(value.charAt(i + stem.length))) return true;
      }
      return false;
    };
    const unquoted = text.replace(/\\(?:u[\da-fA-F]{4}|["\\/bfnrt])/gu, escape => JSON.parse('"' + escape + '"') as string);
    const decoded = decodeString(unquoted);
    for (const candidate of [text, unquoted, decoded, decodePercent(decoded)]) {
      const folded = foldVaultPath(candidate);
      if (stems.some(stem => possibleName(folded, stem))) {
        throw new RenameError(422, 'A possible reference in damaged ' + canvasName(path) + ' needs review.');
      }
    }
  };
  let canvas: { nodes?: unknown[] };
  try { canvas = JSON.parse(text.replace(/^\uFEFF/u, '')) as typeof canvas; }
  catch { return checkDamaged(); }
  if (!canvas || !Array.isArray(canvas.nodes)) return checkDamaged();
  for (const node of canvas.nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return checkDamaged();
    const targets: string[] = [];
    for (const [field, value] of Object.entries(node)) {
      if (!['file', 'background', 'text', 'url'].includes(field)) continue;
      if (typeof value !== 'string') return checkDamaged();
      if (field === 'file' || field === 'background') targets.push(value);
      else targets.push(...noteLinks(value).map(link => link.target));
    }
    if (targets.some(target => resolveVaultLink(path, target, files.before).path === files.from ||
        resolveVaultLink(path, target, files.after).path === files.to)) {
      throw new RenameError(422, 'A reference in ' + canvasName(path) + ' would break or change. Update that canvas first.');
    }
  }
}

// Owner reminders match taskIdentity. Automatic reminders match the normalized title and due time.
// Neither depends on the note path. Pins and finding evidence do depend on the path and raw line SHA.
function checkTasks(text: string, result: string, path: string, files: RenameFiles) {
  const tracked = inTaskScope(path);
  if (!tracked && text === result) return;
  const before = parseTodosWithContext(text, path);
  if (tracked) for (const task of before) if (!task.done) files.openIdentities.add(task.taskIdentity);
  if (text === result) return;
  const after = parseTodosWithContext(result, path);
  const location = (line: number) => path + ', line ' + line + '. ';
  if (before.length !== after.length) {
    const longer = before.length > after.length ? before : after;
    const first = longer.find((_, i) => before[i]?.line !== after[i]?.line)!;
    throw new RenameError(422, location(first.line) + 'The edit would add or remove a task.');
  }
  const forward = new Map<string, string>();
  const reverse = new Map<string, string>();
  for (const [index, task] of before.entries()) {
    const next = after[index]!;
    const where = location(task.line);
    if (task.line !== next.line || task.done !== next.done) {
      throw new RenameError(422, where + 'Editing this link would change task status or position.');
    }
    // Even outside reminder scope, keep the raw line references used by task pins and evidence.
    // Repeated identical lines can move together only when their versions still map one to one.
    if ((forward.has(task.version) && forward.get(task.version) !== next.version) ||
        (reverse.has(next.version) && reverse.get(next.version) !== task.version)) {
      throw new RenameError(422, where + 'This change would split or combine task pins.');
    }
    if (task.version !== next.version && !forward.has(task.version)) {
      files.versions.push({ path, before: task.version, after: next.version });
    }
    forward.set(task.version, next.version);
    reverse.set(next.version, task.version);
    if (!tracked) continue;
    if (task.done) {
      // The owner reminder reader matches by identity before checking completion.
      if (task.taskIdentity !== next.taskIdentity) files.completedChanges.set(next.taskIdentity, where);
      continue;
    }
    if (task.taskIdentity !== next.taskIdentity) {
      throw new RenameError(422, where + 'Editing this open task would change its identity and could cancel its reminder.');
    }
    if (JSON.stringify({ ...task, heading: next.heading, text: next.text, version: next.version }) !== JSON.stringify(next)) {
      throw new RenameError(422, where + 'Editing this link would change task metadata or scheduling.');
    }
    if (task.version === next.version) continue;
    if (task.highPriority && task.dueHasTime && task.dueAt && reminderKey(task.text, task.dueAt, task.remindAtDue) !==
        reminderKey(next.text, task.dueAt, next.remindAtDue)) {
      throw new RenameError(422, where + 'Editing this timed task would change its automatic reminder key.');
    }
  }
}

// A plain ASCII name can erase the distinction between e.g. literal and percent-encoded
// letters. On an immediate reversal use Git's parent only as a spelling hint. Accept it
// only if splicing the old final components into today's text reproduces every old byte.
function reverseParent(latest: VaultCommit | undefined, from: string, to: string) {
  if (!latest?.parent || !latest.message.startsWith(renameMessage)) return undefined;
  try {
    const record = JSON.parse(latest.message.slice(renameMessage.length)) as { from: string; to: string };
    return record.from === to && record.to === from ? latest.parent : undefined;
  } catch { return undefined; }
}

function rewrite(text: string, path: string, files: RenameFiles, rules: Rules, links: NoteLink[], prior?: string) {
  const { from, to, before, after } = files;
  const nextPath = path === from ? to : path;
  const original = prior ? noteLinks(prior) : [];
  const restored: string[] = [];
  let count = 0;
  let cursor = 0;
  const parts: string[] = [];
  const expected = links.map((link, index) => {
    const current = resolveVaultLink(path, link.target, before);
    if (current.ambiguous?.includes(from)) throw new RenameError(422, 'An ambiguous link could refer to this note.');
    if (current.path !== from) return current.path;
    const managed = path === MANAGED_VAULT_MAP_PATH && link.kind === 'markdown' &&
      isManagedMapDestination(text, link.start, link.end, from);
    if (!managed && protectedPath(path, rules)) throw new RenameError(422, 'A protected note links here. Its links cannot be edited.');
    if (link.unsafe) throw new RenameError(422, 'A link in ' + link.unsafe + ' cannot be safely rewritten.');
    if (link.start < cursor) throw new RenameError(422, 'Two link destinations overlap.');
    const unchanged = text.slice(cursor, link.start);
    parts.push(unchanged, destination(link, text, to));
    const old = original[index];
    if (prior && old && !old.unsafe && old.kind === link.kind && resolveVaultLink(nextPath, old.target, after).path === to) {
      const currentPath = text.slice(link.start, link.end);
      const oldPath = prior.slice(old.start, old.end);
      restored.push(unchanged, currentPath.slice(0, currentPath.lastIndexOf('/') + 1) + posix.basename(oldPath));
    }
    cursor = link.end;
    count++;
    return to;
  });
  const edits = restored.length === parts.length && prior && restored.join('') + text.slice(cursor) === prior ? restored : parts;
  const result = count ? edits.join('') + text.slice(cursor) : text;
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
    if (path === MANAGED_VAULT_MAP_PATH && (parseManagedVaultMap(result)?.length ?? Infinity) > MANAGED_VAULT_MAP_MAX_CHARACTERS) {
      throw new RenameError(422, 'The renamed link would exceed the managed Vault map limit.');
    }
    try { rules.checkIndex(result); }
    catch { throw new RenameError(422, 'A note would exceed the search index limits.'); }
  }
  checkTasks(text, result, path, files);
  return { text: result, count };
}

export async function recoverRename(client: Client, journal: RenameJournal, signal: AbortSignal) {
  const pending = await journal.pending();
  if (!pending) return;
  const verify = client.recoverRename;
  if (!verify) throw new Error('Vault rename recovery unavailable');
  await journal.finish(pending.commit, intent =>
    verify(intent.commit, intent.parent, signal, canResumeRename(intent)));
}

export async function renameNote(
  client: Client, journal: RenameJournal, rules: Rules, from: string, to: string, sha: string, signal: AbortSignal,
) {
  if (!client.createBlob || !client.readFileBytes || !client.recoverRename) throw new RenameError(503, 'Rename is unavailable.');
  if (await journal.pending()) throw new RenameError(409, 'A rename is awaiting verification. Check Notes preferences after sync.');
  const visible = (path: string) => !path.split('/').some(part => part.startsWith('.'));
  const tree = (await client.tree(signal)).filter(file => visible(file.path));
  const snapshot = new Map(tree.map(file => [file.path, file.sha]));
  if (!snapshot.has(from)) throw new RenameError(404, 'Vault note not found.');
  if (snapshot.get(from) !== sha) throw moved();
  checkNames(from, to, tree, rules);
  const files: RenameFiles = {
    from, to, before: vaultFileSet(snapshot.keys(), 'notes'),
    after: vaultFileSet(tree.map(f => f.path === from ? to : f.path), 'notes'),
    versions: [], openIdentities: new Set(), completedChanges: new Map(),
  };
  const notes = tree.filter(f => /\.(?:md|canvas)$/iu.test(f.path));
  let reads = notes.length;
  const chargeRead = () => {
    signal.throwIfAborted();
    if (++reads > maxReads) throw new RenameError(422, 'Checking links would exceed 1,000 file reads.');
  };
  if (reads > maxReads) throw new RenameError(422, 'Checking links would exceed 1,000 file reads.');
  let bytes = 0;
  const chargeBytes = (size: number, canvas?: string) => {
    bytes += size;
    if (bytes > maxBytes) {
      throw new RenameError(422, 'Checking links' + (canvas ? ' in ' + canvasName(canvas) : '') + ' would exceed 16 MiB.');
    }
  };
  // Reserve known sizes first, counting canvases last so an over-budget canvas can be named.
  for (const file of notes) if (/\.md$/iu.test(file.path)) chargeBytes(file.size ?? 0);
  for (const file of notes) if (/\.canvas$/iu.test(file.path)) chargeBytes(file.size ?? 0, file.path);
  let changedLinks = 0;
  const writes: Array<{ path: string; sha: string; content?: Buffer }> = [];
  const history = await client.history(from, historyLimit, signal);
  const parent = reverseParent(history[0], from, to);
  const read = client.readFileBytes;
  const check = async (file: VaultTreeFile) => {
    signal.throwIfAborted();
    const canvas = /\.canvas$/iu.test(file.path);
    const blob = await read(file.path, canvas ? maxBytes : MAX_VAULT_FILE_BYTES, signal, undefined, chargeRead)
      .catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof RenameError) throw error;
        // Even a single "file" field and quoted value take more than eight bytes.
        if (canvas && (file.size ?? Infinity) < 8) return undefined;
        if (canvas) throw new RenameError(503, 'Cannot rule out references in ' + canvasName(file.path) + '. Try again after sync.');
        if (error instanceof VaultFileTooLargeError) throw new RenameError(422, 'A note exceeds 256 KiB.');
        throw error;
      });
    if (blob === undefined) return;
    if (!blob || blob.sha !== file.sha || gitBlobSha(blob.bytes) !== file.sha) {
      if (canvas) throw new RenameError(409, 'Cannot verify ' + canvasName(file.path) + '. Refresh and try again.');
      throw moved();
    }
    chargeBytes(blob.bytes.length - (file.size ?? 0), canvas ? file.path : undefined);
    const text = blob.bytes.toString('utf8');
    if (canvas) return checkCanvas(text, file.path, files);
    if (!Buffer.from(text).equals(blob.bytes) || text.includes('\0')) throw new RenameError(422, 'A note is not valid UTF-8 text.');
    const links = noteLinks(text);
    let prior: string | undefined;
    if (parent && links.some(link => resolveVaultLink(file.path, link.target, files.before).path === from)) {
      chargeRead();
      const previous = await read(file.path === from ? to : file.path, MAX_VAULT_FILE_BYTES, signal, parent, chargeRead);
      if (previous) {
        chargeBytes(previous.bytes.length);
        const hint = previous.bytes.toString('utf8');
        if (Buffer.from(hint).equals(previous.bytes)) prior = hint;
      }
    }
    const result = rewrite(text, file.path, files, rules, links, prior);
    if (!result.count && file.path !== from) return;
    if (writes.length >= maxRewrites) throw new RenameError(422, 'More than 100 files would need to change.');
    changedLinks += result.count;
    const content = Buffer.from(result.text);
    writes.push({ path: file.path === from ? to : file.path, sha: gitBlobSha(content), ...(result.count ? { content } : {}) });
  };
  for (let i = 0; i < notes.length; i += 6) await Promise.all(notes.slice(i, i + 6).map(check));
  for (const [id, where] of files.completedChanges) {
    if (files.openIdentities.has(id)) throw new RenameError(422, where + 'This completed task would duplicate an open reminder identity.');
  }
  const renamed = writes.find(write => write.path === to);
  if (!renamed) throw new RenameError(422, 'The source note cannot be checked.');
  const createdAt = noteCreatedAt(from, history);
  for (const write of writes) {
    if (write.content && await client.createBlob(write.content, signal) !== write.sha) throw new Error('Unverified rename blob');
  }
  const { commit } = await client.rewriteTree(entries => {
    const blobs = entries.filter(entry => entry.type !== 'tree' && visible(entry.path));
    if (blobs.some(entry => entry.type !== 'blob' || entry.mode !== '100644')) {
      throw new RenameError(422, 'A symlink, executable or submodule prevents a complete link check.');
    }
    if (blobs.length !== snapshot.size || blobs.some(entry => snapshot.get(entry.path) !== entry.sha)) throw moved();
    if (entries.some(e => foldVaultPath(e.path) === foldVaultPath(to))) throw new RenameError(422, 'The destination already exists.');
    return {
      changes: [{ path: from, sha: null }, ...writes.map(({ path, sha }) => ({ path, sha }))],
      result: null,
      async beforePublish(commit: string, parent: string) {
        if (!await journal.prepare({ commit, parent, from, to, preparedAt: Date.now(), versions: files.versions })) {
          throw new RenameError(409, 'Another rename is finishing.');
        }
      },
      // Recovery could have published after the client's rejection check. Verify again under the owner lock.
      rejected: (commit: string) => journal.finish(commit, intent =>
        client.recoverRename!(intent.commit, intent.parent, signal, false)),
    };
  }, renameMessage + JSON.stringify({ from, to, createdAt }), signal);
  // A lost SQL reply can never turn a published commit into an invitation to repeat the write.
  const preferencesPending = await journal.finish(commit, true).then(() => false, () => true);
  return {
    path: to, sha: renamed.sha, commit, changedLinks, preferencesPending,
    rewrittenNotes: writes.filter(write => write.path !== to).map(({ path, sha }) => ({ path, sha })),
  };
}
