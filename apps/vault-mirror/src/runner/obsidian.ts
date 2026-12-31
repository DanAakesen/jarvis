import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizePath } from '../engine/normalize.js';
import { snapshotWorkspace } from './workspace.js';
import type { ServerChange, ServerSnapshot } from './types.js';

/** The name the CLI signs this job's changes with. */
export const DEVICE_NAME = 'jarvis-vault-mirror';

export type ObReason = 'auth' | 'pull-failed' | 'upload-failed' | 'timeout';

export class ObCommandError extends Error {
  constructor(readonly reason: ObReason) {
    super('Obsidian Headless command failed');
  }
}

export interface ObOptions {
  readonly executable?: string;
  readonly configHome: string;
  readonly timeoutMs: number | (() => number);
  readonly token: string;
  readonly password?: string;
  readonly workingCopy: string;
  readonly signal: AbortSignal;
  readonly excludedFolders?: readonly string[];
}

const outputLimit = 4 * 1024 * 1024;
const graceMs = 1_000;

/** The CLI's record of each live entry on the server, in one of its state databases. */
function readServer(databasePath: string): { path: string; folder: boolean; hash: string; uid: unknown }[] {
  const database = new DatabaseSync(databasePath);
  try {
    return database.prepare('SELECT data FROM server_files').all().flatMap(row => {
      const record = JSON.parse(String(row.data)) as Record<string, unknown>;
      if (record.deleted === true) return [];
      const folder = record.folder === true;
      if (typeof record.path !== 'string' || !folder && typeof record.hash !== 'string') throw new TypeError();
      return [{ path: record.path, folder, hash: folder ? '' : record.hash as string, uid: record.uid }];
    });
  } finally {
    database.close();
  }
}

/** Every file change in one of the CLI's state databases, applied or still queued. */
function readChanges(databasePath: string): ServerChange[] {
  const database = new DatabaseSync(databasePath);
  try {
    return database.prepare('SELECT data FROM server_files UNION ALL SELECT data FROM pending_files').all()
      .flatMap(row => {
        const record = String(row.data);
        const { path, uid, hash, deleted, folder, device } = JSON.parse(record) as Record<string, unknown>;
        return folder === true || typeof path !== 'string' || typeof uid !== 'number' ? [] : [{
          path, uid, hash: typeof hash === 'string' ? hash : '', deleted: deleted === true,
          device: typeof device === 'string' ? device : '', record,
        }];
      });
  } finally {
    database.close();
  }
}

type ServerEntry = ReturnType<typeof readServer>[number];
const filesOf = (entries: readonly ServerEntry[]): Map<string, string> =>
  new Map(entries.filter(entry => !entry.folder).map(entry => [entry.path, entry.hash]));
const foldersIn = (entries: readonly ServerEntry[]): string[] =>
  entries.filter(entry => entry.folder).map(entry => entry.path);
const revisionsOf = (entries: readonly ServerEntry[]): Map<string, number> =>
  new Map(entries.flatMap(entry =>
    !entry.folder && Number.isSafeInteger(entry.uid) ? [[entry.path, entry.uid as number]] : []));

async function readRegularFile(path: string): Promise<string | undefined> {
  if (constants.O_NOFOLLOW === undefined) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
  }
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!(await file.stat()).isFile()) return undefined;
    return await file.readFile({ encoding: 'utf8' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return undefined;
    throw error;
  } finally {
    await file?.close();
  }
}

function classify(text: string, timeout: boolean, operation: 'setup' | 'pull' | 'upload'): ObReason {
  if (timeout) return 'timeout';
  if (/\b(?:401|403)\b|auth(?:entication|orization)?\s+(?:failed|expired|invalid)|token\s+(?:expired|invalid)/iu.test(text)) {
    return 'auth';
  }
  return operation === 'setup' || operation === 'pull' ? 'pull-failed' : 'upload-failed';
}

/** Runs the CLI. `onOutput` gets each complete line it printed, whether it succeeded, failed or timed out. */
export async function runOb(
  args: readonly string[],
  options: ObOptions,
  operation: 'setup' | 'pull' | 'upload',
  onOutput?: (lines: readonly string[]) => void,
): Promise<void> {
  if (options.signal.aborted) throw options.signal.reason;
  const executable = options.executable ?? 'ob';
  const timeoutMs = typeof options.timeoutMs === 'function' ? options.timeoutMs() : options.timeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ObCommandError('timeout');
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(executable, [...args], {
      cwd: options.workingCopy,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME ?? '/home/node',
        XDG_CONFIG_HOME: resolve(options.configHome, 'headless'),
        OBSIDIAN_AUTH_TOKEN: options.token,
      },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new ObCommandError(classify('', false, operation));
  }
  const { text, failure } = await new Promise<{ text: string; failure?: ObCommandError }>(resolvePromise => {
    const output: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const capture = (chunk: Buffer): void => {
      if (size >= outputLimit) return;
      const kept = chunk.subarray(0, outputLimit - size);
      size += kept.byteLength;
      output.push(kept);
    };
    const terminate = (): void => {
      if (settled || !child.pid) return;
      try { process.kill(-child.pid, 'SIGTERM'); }
      catch { child.kill('SIGTERM'); }
      killTimer ??= setTimeout(() => {
        if (child.pid && !settled) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        }
      }, graceMs);
      killTimer.unref();
    };
    const abort = (): void => {
      timedOut = true;
      terminate();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref();
    const cleanup = (): void => {
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener('abort', abort);
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    options.signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => {
      if (settled) return;
      cleanup();
      resolvePromise({ text: '', failure: new ObCommandError(classify('', timedOut, operation)) });
    });
    child.once('close', code => {
      if (settled) return;
      cleanup();
      const text = Buffer.concat(output).toString('utf8');
      resolvePromise(code === 0 && !timedOut ? { text } :
        { text, failure: new ObCommandError(classify(text, timedOut, operation)) });
    });
  });
  // The last element is empty, or a line cut off by a kill or the output limit.
  onOutput?.(text.split(/\r?\n/u).slice(0, -1));
  if (failure) throw failure;
}

export function createObsidianClient(options: ObOptions) {
  const path = resolve(options.workingCopy);
  const common = ['--path', path, '--config-dir', '.obsidian'];
  /** The CLI's config file for this working copy; its state database sits beside it. */
  const configFile = async (): Promise<string> => {
    const syncRoot = resolve(options.configHome, 'headless', 'obsidian-headless', 'sync');
    const rootInfo = await lstat(syncRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new TypeError();
    const configs = await Promise.all((await readdir(syncRoot, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
      .map(async entry => {
        const configPath = resolve(syncRoot, entry.name, 'config.json');
        const content = await readRegularFile(configPath);
        if (content === undefined) return undefined;
        const config = JSON.parse(content) as { vaultPath?: unknown };
        return config.vaultPath === path ? configPath : undefined;
      }));
    const matches = configs.filter((configPath): configPath is string => configPath !== undefined);
    if (matches.length !== 1) throw new TypeError();
    return matches[0]!;
  };
  const serverEntries = async (): Promise<ServerEntry[]> => {
    try {
      return readServer(resolve(dirname(await configFile()), 'state.db'));
    } catch {
      throw new ObCommandError('pull-failed');
    }
  };
  /**
   * Runs `use` with a throwaway copy of the CLI's state and an empty vault folder that only pulls, so that nothing is
   * queued or changed in the real state or working copy.
   */
  const inScratch = async <T>(
    use: (copy: string, database: string, pull: () => Promise<unknown>) => Promise<T>,
  ): Promise<T> => {
    const scratch = await mkdtemp(resolve(tmpdir(), 'jarvis-vault-server-'));
    try {
      const source = dirname(await configFile());
      const config = JSON.parse((await readRegularFile(resolve(source, 'config.json')))!) as object;
      const copy = resolve(scratch, 'copy');
      const directory = resolve(scratch, 'headless', 'obsidian-headless', 'sync', basename(source));
      await Promise.all([copy, directory].map(target => mkdir(target, { recursive: true, mode: 0o700 })));
      await writeFile(resolve(directory, 'config.json'),
        JSON.stringify({ ...config, vaultPath: copy, syncMode: 'pull-only' }), { mode: 0o600 });
      const state = resolve(directory, 'state.db');
      const database = new DatabaseSync(resolve(source, 'state.db'));
      try { database.prepare('VACUUM INTO ?').run(state); }
      finally { database.close(); }
      return await use(copy, state, () =>
        runOb(['sync', '--path', copy], { ...options, configHome: scratch, workingCopy: copy }, 'pull'));
    } catch (error) {
      if (error instanceof ObCommandError) throw error;
      throw new ObCommandError('pull-failed');
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  const configure = async (
    mode: 'pull-only' | 'bidirectional',
    operation: 'setup' | 'pull' | 'upload',
    beforeWrite: () => Promise<void>,
  ): Promise<void> => {
    await beforeWrite();
    await runOb([
      'sync-config', '--mode', mode, '--excluded-folders',
      options.excludedFolders?.join(',') ?? '', '--configs', '', ...common, '--json',
    ], options, operation);
    try {
      const configPath = await configFile();
      const content = await readRegularFile(configPath);
      if (content === undefined) throw new TypeError();
      const config = JSON.parse(content) as Record<string, unknown>;
      if (config.vaultPath !== path) throw new TypeError();
      config.allowTypes = [];
      const temporary = resolve(dirname(configPath), `.config-${randomUUID()}`);
      try {
        await writeFile(temporary, JSON.stringify(config), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await rename(temporary, configPath);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    } catch {
      throw new ObCommandError(operation === 'upload' ? 'upload-failed' : 'pull-failed');
    }
  };
  /** The bytes of these CLI records, downloaded through a throwaway state that queues nothing else. */
  const download = async (
    records: (database: DatabaseSync) => readonly { path: string; data: string }[],
    beforeWrite: () => Promise<void>,
  ): Promise<ReadonlyMap<string, Buffer>> => inScratch(async (copy, database, pull) => {
    const hashes = new Map<string, string>();
    const queue = new DatabaseSync(database);
    try {
      const wanted = records(queue);
      queue.exec('DELETE FROM local_files; DELETE FROM pending_files');
      const insert = queue.prepare('INSERT INTO pending_files (uid, path, data) VALUES (?, ?, ?)');
      for (const { path, data } of wanted) {
        const record = JSON.parse(data) as { uid: number; hash: string };
        insert.run(record.uid, path, data);
        hashes.set(path, record.hash);
      }
    } finally {
      queue.close();
    }
    await beforeWrite();
    await pull();
    // Found by name: the CLI writes a file into whichever spelling of its folder it made first.
    const written = [...(await snapshotWorkspace(copy)).bytes];
    const files = new Map<string, Buffer>();
    for (const [path, hash] of hashes) {
      const found = written.filter(([name]) => normalizePath(name) === normalizePath(path));
      if (found.length !== 1 || createHash('sha256').update(found[0]![1]).digest('hex') !== hash) {
        throw new TypeError();
      }
      files.set(path, found[0]![1]);
    }
    return files;
  });
  return {
    async setup(vault: string, beforeWrite: () => Promise<void>): Promise<void> {
      const args = ['sync-setup', '--vault', vault, '--device-name', DEVICE_NAME, ...common, '--json'];
      if (options.password !== undefined) args.push('--password', options.password);
      await beforeWrite();
      await runOb(args, options, 'setup');
      await configure('pull-only', 'setup', beforeWrite);
    },
    /** `beforeSync` runs after the CLI is configured and right before it connects; `onOutput` as for `runOb`. */
    async sync(
      mode: 'pull-only' | 'bidirectional',
      operation: 'pull' | 'upload',
      beforeWrite: () => Promise<void>,
      beforeSync?: () => Promise<void>,
      onOutput?: (lines: readonly string[]) => void,
    ): Promise<void> {
      await configure(mode, operation, beforeWrite);
      await beforeSync?.();
      await beforeWrite();
      await runOb(['sync', ...common.slice(0, 2)], options, operation, onOutput);
    },
    async setMode(mode: 'pull-only' | 'bidirectional', beforeWrite: () => Promise<void>): Promise<void> {
      await configure(mode, 'upload', beforeWrite);
    },
    /**
     * Each file as Obsidian's server last reported it to the pinned CLI: path, spelled as the server holds it, to
     * SHA-256 of its bytes. A local file that differs was never received by the server, or it has not said so yet.
     */
    async serverFiles(): Promise<ReadonlyMap<string, string>> {
      return filesOf(await serverEntries());
    },
    async serverFolders(): Promise<readonly string[]> {
      return foldersIn(await serverEntries());
    },
    /** The server's revision id of each file; every save gets a higher one. Files without one are left out. */
    async serverRevisions(): Promise<ReadonlyMap<string, number>> {
      return revisionsOf(await serverEntries());
    },
    /** What the server holds now, including changes since the last pull, without applying them. */
    async serverNow(beforeWrite: () => Promise<void>): Promise<ServerSnapshot> {
      return inScratch(async (_copy, database, pull) => {
        await beforeWrite();
        await pull();
        const entries = readServer(database);
        return { files: filesOf(entries), revisions: revisionsOf(entries), folders: foldersIn(entries) };
      });
    },
    /** The server's bytes of these files. */
    async serverCopies(
      paths: readonly string[],
      beforeWrite: () => Promise<void>,
    ): Promise<ReadonlyMap<string, Buffer>> {
      return download(database => {
        const select = database.prepare('SELECT data FROM server_files WHERE path = ?');
        return paths.map(path => ({ path, data: String(select.get(path)!.data) }));
      }, beforeWrite);
    },
    async serverChanges(): Promise<readonly ServerChange[]> {
      try {
        return readChanges(resolve(dirname(await configFile()), 'state.db'));
      } catch {
        throw new ObCommandError('pull-failed');
      }
    },
    async changeContent(change: ServerChange, beforeWrite: () => Promise<void>): Promise<Buffer> {
      return (await download(() => [{ path: change.path, data: change.record }], beforeWrite)).get(change.path)!;
    },
  };
}
