import { VAULT_TASK_LIST_RENAMES } from '../vault/task-paths.js';
import type { createGitHubVaultClient } from '../vault/github-client.js';
import { MAX_VAULT_FILE_BYTES, VaultFileTooLargeError } from '../vault/github-client.js';
import { isVaultNotePath } from '../vault/index.js';
import { parseTodosWithContext, sanitizeFactText, type ParsedTodo, type ParsedVaultTodo } from './todo-file.js';

type VaultReader = Pick<ReturnType<typeof createGitHubVaultClient>, 'tree' | 'read' | 'writeRevision'>;
export const MAX_TODO_FILES = 256;
export const MAX_TODO_SCAN_BYTES = 4 * 1024 * 1024;
export const TODO_READ_CONCURRENCY = 4;

export class TodoDiscoveryError extends Error {
  constructor(readonly reason: string) {
    super('Vault tasks are unavailable');
  }
}

interface CachedFile {
  sha: string;
  bytes: number;
  todos: ParsedVaultTodo[];
}

export function inScope(path: string): boolean {
  return isVaultNotePath(path) && !path.split('/').some((part) => part.startsWith('.') || part.toLowerCase() === 'archive') &&
    (/^(?:Personal|Work)\//u.test(path) || /^(?:task|tasks)\.md$/iu.test(path));
}

const readers = new WeakMap<VaultReader, ReturnType<typeof createReader>>();

const contextReaders = new WeakMap<VaultReader, ReturnType<typeof createReader>>();

export function isTaskInstructionFile(path: string) {
  return /^(?:AGENTS|CLAUDE)\.md$/iu.test(path);
}

function isActiveNote(path: string) {
  return isVaultNotePath(path) && !path.split('/').some(part => part.startsWith('.') || /^(archive|templates)$/iu.test(part)) &&
    !/^PI\/(?:Log|Notes)\//iu.test(path) && !isTaskInstructionFile(path);
}

function createReader(vault: VaultReader, allActiveNotes = false) {
  let cache = new Map<string, CachedFile>();
  let scans = 0;
  let cachedScan = 0;
  let inFlight: { revision: number | undefined; result: Promise<ParsedVaultTodo[]> } | undefined;
  const scan = async (signal: AbortSignal): Promise<ParsedVaultTodo[]> => {
    const order = ++scans;
    const controller = new AbortController();
    const boundedSignal = AbortSignal.any([signal, controller.signal]);
    const scan = async () => {
      const tree = await vault.tree(boundedSignal);
      // A refused merge leaves both notes readable, but only the current list can supply tasks or reminders.
      const superseded = new Set(VAULT_TASK_LIST_RENAMES.filter(move => tree.some(file => file.path === move.to)).map(move => move.from));
      const files = tree.filter(({ path }) => !superseded.has(path) && (allActiveNotes ? isActiveNote(path) : inScope(path)));
      boundedSignal.throwIfAborted();
      if (files.length === 0) throw new TodoDiscoveryError('todo_file_missing');
      if (!allActiveNotes && files.filter(({ path }) => !path.includes('/')).length > 1) {
        throw new TodoDiscoveryError('todo_file_ambiguous');
      }
      if (files.length > MAX_TODO_FILES) throw new TodoDiscoveryError('scan_limit');
      let budget = 0;
      for (const file of files) {
        const cached = cache.get(file.path);
        const bytes = cached?.sha === file.sha ? cached.bytes : file.size ?? MAX_VAULT_FILE_BYTES;
        if (bytes > MAX_VAULT_FILE_BYTES) throw new VaultFileTooLargeError();
        budget += bytes;
      }
      if (budget > MAX_TODO_SCAN_BYTES) throw new TodoDiscoveryError('scan_limit');

      const next = new Map<string, CachedFile>();
      let index = 0;
      let totalBytes = 0;
      await Promise.all(Array.from({ length: Math.min(TODO_READ_CONCURRENCY, files.length) }, async () => {
        while (index < files.length) {
          boundedSignal.throwIfAborted();
          const entry = files[index++]!;
          let parsed = cache.get(entry.path);
          if (parsed?.sha !== entry.sha) {
            const file = await vault.read(entry.path, boundedSignal);
            boundedSignal.throwIfAborted();
            if (!file || file.sha !== entry.sha || file.path !== entry.path) {
              throw new TodoDiscoveryError('read_failed');
            }
            const bytes = Buffer.byteLength(file.content, 'utf8');
            if (bytes > MAX_VAULT_FILE_BYTES) throw new VaultFileTooLargeError();
            parsed = { sha: entry.sha, bytes, todos: parseTodosWithContext(file.content, entry.path) };
          }
          totalBytes += parsed.bytes;
          if (totalBytes > MAX_TODO_SCAN_BYTES) throw new TodoDiscoveryError('scan_limit');
          next.set(entry.path, parsed);
        }
      }));
      boundedSignal.throwIfAborted();
      // An older scan can finish last; it must not replace what a newer one parsed.
      if (order > cachedScan) {
        cache = next;
        cachedScan = order;
      }
      return files.flatMap(({ path }) => next.get(path)!.todos);
    };
    let abort: () => void = () => {};
    try {
      return await Promise.race([
        scan(),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(new TodoDiscoveryError('timeout'));
          boundedSignal.addEventListener('abort', abort, { once: true });
          if (boundedSignal.aborted) abort();
        }),
      ]);
    } finally {
      boundedSignal.removeEventListener('abort', abort);
      controller.abort();
    }
  };
  return (signal: AbortSignal): Promise<ParsedVaultTodo[]> => {
    // A scan begun before a write may already hold the old note, so only callers with no write in between share it.
    const revision = vault.writeRevision?.();
    if (inFlight && inFlight.revision === revision) return inFlight.result;
    const started = { revision, result: scan(signal) };
    inFlight = started;
    void started.result.finally(() => {
      if (inFlight === started) inFlight = undefined;
    }).catch(() => {});
    return started.result;
  };
}

export function readVaultTasks(vault: VaultReader, signal: AbortSignal, allActiveNotes = false): Promise<ParsedVaultTodo[]> {
  const cache = allActiveNotes ? contextReaders : readers;
  let reader = cache.get(vault);
  if (!reader) {
    reader = createReader(vault, allActiveNotes);
    cache.set(vault, reader);
  }
  return reader(signal);
}

export async function readVaultTodos(vault: VaultReader, signal: AbortSignal): Promise<ParsedTodo[]> {
  return (await readVaultTasks(vault, signal)).map(({ text, dueAt, dueHasTime, done, highPriority, remindAtDue }) =>
    ({ text: sanitizeFactText(text), dueAt, dueHasTime, done, highPriority, ...(remindAtDue ? { remindAtDue } : {}) }));
}

export type VaultTaskState = 'open' | 'done' | 'all';

export function filterVaultTasks(
  todos: readonly ParsedVaultTodo[],
  options: { query?: string; state: VaultTaskState; dueWindowDays?: number; today?: string },
): ParsedVaultTodo[] {
  const query = options.query?.trim().toLocaleLowerCase('en');
  let latestDate: string | undefined;
  if (options.dueWindowDays !== undefined && options.today !== undefined) {
    const [year, month, day] = options.today.split('-').map(Number);
    latestDate = new Date(Date.UTC(year!, month! - 1, day! + options.dueWindowDays)).toISOString().slice(0, 10);
  }
  return todos.filter((todo) =>
    (options.state === 'all' || todo.done === (options.state === 'done')) &&
    (!query || todo.text.toLocaleLowerCase('en').includes(query)) &&
    (options.dueWindowDays === undefined ||
      (todo.dueDate !== null && todo.dueDate >= options.today! && todo.dueDate <= latestDate!)));
}
