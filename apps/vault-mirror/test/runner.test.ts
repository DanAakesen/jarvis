import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { VaultMirrorStatus } from '@jarvis/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeContent } from '../src/engine/normalize.js';
import { validatePolicy } from '../src/engine/policy.js';
import { preflight } from '../src/preflight.js';
import { createGitHubMirrorClient } from '../src/runner/github.js';
import { findLateSaves, type LateSave } from '../src/runner/late-saves.js';
import { createMirrorWorkspace } from '../src/runner/production.js';
import { createObsidianClient, DEVICE_NAME, ObCommandError, runOb } from '../src/runner/obsidian.js';
import { runMirror } from '../src/runner/run.js';
import { decodeState, emptyState, encodeState, recordForState, type MirrorState, type PendingWrite } from '../src/runner/state.js';
import { VAULT_BRANCH, VAULT_REPOSITORY, type RunDependencies, type RunOptions } from '../src/runner/types.js';
import { policyData, record } from './fixtures.js';

const validated = validatePolicy(policyData);
if (!validated.success) throw new Error('fixture-policy-invalid');
const { policy } = validated;
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const composed = 'Notes/Caf\u00e9.md';
const decomposed = 'Notes/Cafe\u0301.md';
const composedOther = 'Notes/Na\u00efve.md';
const decomposedOther = 'Notes/Nai\u0308ve.md';
const bom = '\uFEFF';
// Enough unchanged notes that one deletion stays within the 10% base-deletion guard.
const stable = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Notes/stable-${i}.md`, 'unchanged\n']));
// Every run writes and re-reads a temporary vault, which is slow on Windows.
vi.setConfig({ testTimeout: 30_000 });

type Files = Record<string, string>;
const sha = (value: string | Buffer): string => createHash('sha1').update(value).digest('hex');
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const stored = (text: string) => recordForState(text, record(normalizeContent(text)));
const write = (text: string): PendingWrite => ({ kind: 'write', file: stored(text) });
const identity = (files: Iterable<string>, path: string): string[] =>
  [...files].filter(candidate => candidate.normalize('NFC') === path);

async function put(root: string, path: string, text: string): Promise<void> {
  const target = resolve(root, ...path.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}

async function readNotes(root: string): Promise<Files> {
  const files: Files = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = resolve(entry.parentPath, entry.name);
    files[relative(root, path).split(sep).join('/')] = await readFile(path, 'utf8');
  }
  return files;
}

/** Synthetic vault: real runner and GitHub adapter over an in-memory repository, state blob and temp disk. */
class World {
  archive: Uint8Array | null = null;
  status: VaultMirrorStatus | null = null;
  git = new Map<string, string>();
  /** What Obsidian's server holds, and what the CLI's state database last saw of it. */
  server: Files = {};
  private seen: Files = {};
  /** 'drop': the server receives nothing. 'lose-ack': it stores everything, the CLI never hears. */
  failUpload?: 'drop' | 'lose-ack';
  /** How a failed upload ends. */
  uploadError: 'upload-failed' | 'timeout' = 'upload-failed';
  /** The runner's log summaries. */
  logs: unknown[] = [];
  /** A note the CLI leaves unsent while still succeeding, as it does with an oversized file. */
  skipUpload?: string;
  /** Server changes the CLI's pull records without applying, as it does for some names it spells differently. */
  missedByPull?: (path: string, text: string | undefined) => boolean;
  failCopies = false;
  /** Folders Obsidian's server holds; an upload deletes those missing from the working copy. */
  folders: string[] = [];
  gitOther: object[] = [];
  treeChanges: { path: string; sha: string | null }[][] = [];
  blobReads: string[] = [];
  busy = false;
  failUploads = false;
  loseLease = false;
  failVerify = false;
  rejectRefUpdates = 0;
  failStatusWrites = 0;
  uploads = 0;
  onRejected?: () => void;
  onTree?: () => void;
  onPull?: (workingCopy: string) => Promise<void>;
  onUpload?: (workingCopy: string) => Promise<void>;
  afterWriteBack?: (workingCopy: string) => Promise<void>;
  /** Changes other devices make after the plan, before the upload connects. */
  afterPlan?: () => void;
  /** What the CLI prints during an upload. */
  uploadLog: string[] = [];
  private version = 0;
  private staged: { path: string; sha: string | null }[] = [];
  private readonly blobs = new Map<string, Buffer>();
  /** Obsidian gives every save a higher revision, even one with unchanged text; `seen` is the CLI's copy. */
  private revision = 0;
  private revisions = new Map<string, number>();
  private seenRevisions = new Map<string, number>();
  /** Every save the server has taken, by revision, and those the CLI heard of during an upload but never applied. */
  private readonly history = new Map<number, { path: string; text: string | null; device: string }>();
  private queued: number[] = [];
  /** The CLI's state travels in the archive: a run that cannot save also loses what its CLI learnt. */
  private cli?: { seen: Files; seenRevisions: Map<string, number>; queued: number[] };

  /** A server that keeps the previous writer's device on a deletion. */
  deleteKeepsDevice = false;

  constructor(private readonly root: string) {}

  save(path: string, text: string | null, device = 'phone'): void {
    if (text === null) {
      delete this.server[path];
      if (this.deleteKeepsDevice) device = this.history.get(this.revisions.get(path)!)?.device ?? device;
    } else this.server[path] = text;
    this.revisions.set(path, ++this.revision);
    this.history.set(this.revision, { path, text, device });
  }

  private change(uid: number) {
    const { path, text, device } = this.history.get(uid)!;
    return { path, uid, hash: text === null ? '' : sha256(text), deleted: text === null, device, record: String(uid) };
  }

  private keepCli(): void {
    this.cli = { seen: { ...this.seen }, seenRevisions: new Map(this.seenRevisions), queued: [...this.queued] };
  }

  async seed(options: {
    disk: Files; git: Files; base: Files; server?: Files; pending?: Record<string, PendingWrite>;
    failures?: number; lastSuccessAt?: string;
  }): Promise<void> {
    const workspace = await createMirrorWorkspace(join(this.root, 'seed'));
    for (const [path, text] of Object.entries(options.disk)) await put(workspace.workingCopy, path, text);
    this.server = { ...options.server ?? options.disk };
    this.seen = { ...this.server };
    for (const [path, text] of Object.entries(this.server)) this.save(path, text);
    this.seenRevisions = new Map(this.revisions);
    this.keepCli();
    this.git = new Map(Object.entries(options.git));
    this.treeChanges = [];
    this.archive = await encodeState({
      ...emptyState(),
      initialized: true,
      setupComplete: true,
      base: Object.fromEntries(Object.entries(options.base).map(([path, text]) => [path, stored(text)])),
      pendingWriteBack: options.pending ?? {},
      consecutiveFailures: options.failures ?? 0,
      lastSuccessAt: options.lastSuccessAt ?? null,
    }, workspace.workingCopy, workspace.configHome);
  }

  async lateSaves(): Promise<Record<string, unknown>> {
    const workspace = await createMirrorWorkspace(join(this.root, 'late'));
    await decodeState(this.archive!, workspace.workingCopy, workspace.configHome);
    return (JSON.parse(await readFile(join(workspace.configHome, 'jarvis-uploads.json'), 'utf8')) as
      { late: Record<string, unknown> }).late;
  }

  async saved() {
    const workspace = await createMirrorWorkspace(join(this.root, 'saved'));
    const state = await decodeState(this.archive!, workspace.workingCopy, workspace.configHome);
    return { state, disk: await readNotes(workspace.workingCopy) };
  }

  /** Saves the archived state again after `change`, keeping every file the archive carries. */
  async rewrite(change: (state: MirrorState, configHome: string) => Promise<void> | void): Promise<void> {
    const workspace = await createMirrorWorkspace(join(this.root, 'rewrite'));
    const state = await decodeState(this.archive!, workspace.workingCopy, workspace.configHome);
    await change(state, workspace.configHome);
    this.archive = await encodeState(state, workspace.workingCopy, workspace.configHome);
  }

  /** A released run after a rollback: it saves new state, its CLI saw the server, and it knows nothing of records. */
  async releasedRun(): Promise<void> {
    await this.rewrite(state => { state.lastSuccessAt = '2026-12-29T10:00:00.000Z'; });
    this.seen = { ...this.server };
    this.seenRevisions = new Map(this.revisions);
    this.keepCli();
  }

  run(config: Partial<RunOptions['config']> = {}) {
    return runMirror({
      config: { githubAppId: '123456', writeBack: 'on', maxChanged: 25, maxDeletes: 3, ...config },
      dependencies: this.dependencies(),
    });
  }

  /** New server versions overwrite the working copy; changes that exist only there stay. */
  private async pull(workingCopy: string): Promise<void> {
    for (const path of new Set([...Object.keys(this.server), ...Object.keys(this.seen)])) {
      const text = this.server[path];
      if (text === this.seen[path] || this.missedByPull?.(path, text)) continue;
      if (text === undefined) await rm(resolve(workingCopy, ...path.split('/')), { force: true });
      else {
        await put(workingCopy, path, text);
        if (this.history.get(this.revisions.get(path)!)?.text !== text) this.save(path, text);
      }
    }
    this.seen = { ...this.server };
    this.seenRevisions = new Map(this.revisions);
    this.queued = [];
    if (!this.onPull) return;
    // What a test changes here stands for server changes arriving with the pull.
    const before = await readNotes(workingCopy);
    await this.onPull(workingCopy);
    const after = await readNotes(workingCopy);
    for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[path] === after[path]) continue;
      if (after[path] === undefined) delete this.server[path];
      else this.server[path] = after[path];
    }
    this.seen = { ...this.server };
  }

  /** One bidirectional sync sends every difference in the working copy, as the pinned CLI does. */
  private async upload(workingCopy: string): Promise<void> {
    this.uploads++;
    if (this.failUpload === 'drop') throw new ObCommandError(this.uploadError);
    const connected = this.revision;
    await this.onUpload?.(workingCopy);
    const local = await readNotes(workingCopy);
    if (this.skipUpload) local[this.skipUpload] = this.server[this.skipUpload]!;
    // The CLI takes server changes first, so it never deletes a note it has only just heard of.
    for (const [path, text] of Object.entries(this.server)) if (!Object.hasOwn(this.seen, path)) local[path] ??= text;
    const heard = [...this.history].filter(([uid]) => uid > connected).map(([uid]) => uid);
    const sent = new Set<string>();
    for (const [path, text] of Object.entries(local)) {
      if (this.server[path] !== text) { this.save(path, text, DEVICE_NAME); sent.add(path); }
    }
    for (const path of Object.keys(this.server)) {
      if (!Object.hasOwn(local, path)) { this.save(path, null, DEVICE_NAME); sent.add(path); }
    }
    const present = await Promise.all(this.folders.map(folder =>
      readdir(resolve(workingCopy, ...folder.split('/'))).then(() => true, () => false)));
    this.folders = this.folders.filter((_, index) => present[index]);
    // Hearing its own write back clears what the CLI had queued for that note.
    this.queued.push(...heard);
    if (this.failUpload === 'lose-ack') throw new ObCommandError(this.uploadError);
    this.queued = this.queued.filter(uid => !sent.has(this.history.get(uid)!.path));
    this.seen = { ...local };
    this.seenRevisions = new Map(this.revisions);
  }

  private dependencies(): RunDependencies {
    return {
      readSecrets: async () => ({
        obsidianToken: 'synthetic-token', vaultName: 'Synthetic', policy, githubPrivateKey: privateKey,
      }),
      createGitHub: (key, approved) => createGitHubMirrorClient({
        appId: '123456', privateKey: key, policy: approved, fetcher: this.fetcher,
      }),
      storage: {
        readStatus: async () => this.status,
        writeStatus: async status => {
          if (this.failStatusWrites > 0) {
            this.failStatusWrites--;
            throw new Error('status write failed');
          }
          this.status = status;
        },
        acquireLease: async () => {
          if (this.busy) return { busy: true as const };
          if (this.cli) {
            this.seen = { ...this.cli.seen };
            this.seenRevisions = new Map(this.cli.seenRevisions);
            this.queued = [...this.cli.queued];
          }
          return {
            busy: false as const,
            lease: {
              archive: this.archive, etag: 'synthetic', checksum: null,
              renew: async () => { if (this.loseLease) throw new Error('lease lost'); },
              upload: async (bytes: Uint8Array) => {
                if (this.failUploads) throw new Error('upload failed');
                this.archive = bytes;
                this.keepCli();
              },
              release: async () => {},
            },
          };
        },
      },
      createWorkspace: () => createMirrorWorkspace(join(this.root, 'run')),
      createObsidian: ({ workingCopy }) => ({
        setup: async () => {},
        setMode: async () => {},
        sync: async (_mode, operation, _beforeWrite, beforeSync, onOutput) => {
          if (operation === 'pull') return this.pull(workingCopy);
          await this.afterPlan?.();
          await beforeSync?.();
          try { await this.upload(workingCopy); }
          finally { onOutput?.(this.uploadLog); }
        },
        serverFiles: async () => new Map(Object.entries(this.seen).map(([path, text]) => [path, sha256(text)])),
        serverFolders: async () => this.folders,
        serverRevisions: async () =>
          new Map([...this.seenRevisions].filter(([path]) => Object.hasOwn(this.seen, path))),
        serverChanges: async () => [...this.seenRevisions.values(), ...this.queued].map(uid => this.change(uid)),
        changeContent: async change => {
          if (this.failCopies) throw new ObCommandError('pull-failed');
          return Buffer.from(this.history.get(change.uid)!.text!);
        },
        serverNow: async () => ({
          files: new Map(Object.entries(this.server).map(([path, text]) => [path, sha256(text)])),
          revisions: new Map([...this.revisions].filter(([path]) => Object.hasOwn(this.server, path))),
          folders: this.folders,
        }),
        serverCopies: async paths => {
          if (this.failCopies) throw new ObCommandError('pull-failed');
          return new Map(paths.map(path => [path, Buffer.from(this.seen[path]!)]));
        },
      }),
      afterWriteBack: async workingCopy => { await this.afterWriteBack?.(workingCopy); },
      log: summary => { this.logs.push(summary); },
    };
  }

  private readonly fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as {
      content: string; tree: { path: string; sha: string | null }[];
    } : undefined;
    const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const repository = `/repos/${VAULT_REPOSITORY}`;
    if (path === repository) {
      return reply({ private: !this.failVerify, default_branch: VAULT_BRANCH });
    }
    if (path === `${repository}/installation`) return reply({ id: 1 });
    if (path.endsWith('/access_tokens')) {
      return reply({
        token: 'synthetic', permissions: { contents: 'write' }, repositories: [{ full_name: VAULT_REPOSITORY }],
      });
    }
    if (path === `${repository}/git/ref/heads/${VAULT_BRANCH}`) {
      return reply({ object: { type: 'commit', sha: sha(`head-${this.version}`) } });
    }
    if (path === `${repository}/git/trees/${sha(`head-${this.version}`)}`) {
      this.onTree?.();
      const tree = [...this.git].map(([name, text]) => {
        const bytes = Buffer.from(text);
        this.blobs.set(sha(bytes), bytes);
        return { path: name, mode: '100644', type: 'blob', sha: sha(bytes), size: bytes.byteLength };
      });
      return reply({ sha: sha(`tree-${this.version}`), truncated: false, tree: [...tree, ...this.gitOther] });
    }
    if (path.startsWith(`${repository}/git/blobs/`)) {
      const id = path.slice(-40);
      this.blobReads.push(id);
      return reply({ encoding: 'base64', content: this.blobs.get(id)!.toString('base64') });
    }
    if (path === `${repository}/git/blobs`) {
      const bytes = Buffer.from(body!.content);
      this.blobs.set(sha(bytes), bytes);
      return reply({ sha: sha(bytes) });
    }
    if (path === `${repository}/git/trees`) {
      this.staged = body!.tree;
      this.treeChanges.push(body!.tree);
      return reply({ sha: sha(`staged-${this.version}`) });
    }
    if (path === `${repository}/git/commits`) return reply({ sha: sha(`commit-${this.version}`) });
    if (path === `${repository}/git/refs/heads/${VAULT_BRANCH}`) {
      if (this.rejectRefUpdates > 0) {
        this.rejectRefUpdates--;
        this.onRejected?.();
        this.version++;
        return reply({}, 422);
      }
      for (const change of this.staged) {
        if (change.sha !== null) this.git.set(change.path, this.blobs.get(change.sha)!.toString('utf8'));
        else if (!this.git.delete(change.path)) return reply({}, 422);
      }
      this.version++;
      return reply({});
    }
    throw new Error('unexpected request');
  };
}

const roots: string[] = [];
async function world(): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'vault-mirror-test-'));
  roots.push(root);
  return new World(root);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('note identity', () => {
  it('accepts a merge Obsidian already holds and still rolls back an unexpected change', async () => {
    const vault = await world();
    const merged = 'ONE\ntwo\nthree\nFOUR\n';
    await vault.seed({
      disk: { ...stable, 'Notes/Plan.md': merged },
      git: { ...stable, 'Notes/Plan.md': 'ONE\ntwo\nthree\nfour\n', 'Notes/stable-1.md': 'inbound\n' },
      base: { ...stable, 'Notes/Plan.md': 'one\ntwo\nthree\nfour\n' },
    });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, writtenBack: 1 });
    expect(vault.git.get('Notes/Plan.md')).toBe(merged);
    const saved = await vault.saved();
    expect(saved.disk['Notes/stable-1.md']).toBe('inbound\n');
    expect(saved.state.base['Notes/Plan.md']?.text).toBe(merged);
    expect(saved.state.base['Notes/stable-1.md']?.text).toBe('inbound\n');
    expect((await vault.run()).status.outcome).toBe('ok-noop');

    vault.git.set('Notes/stable-2.md', 'inbound\n');
    vault.afterWriteBack = workingCopy => put(workingCopy, 'Notes/stable-3.md', 'unexpected\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', reason: 'guard-tripped' });
    const rolledBack = await vault.saved();
    expect(rolledBack.disk['Notes/stable-2.md']).toBe('unchanged\n');
    expect(rolledBack.disk['Notes/stable-3.md']).toBe('unchanged\n');
  });

  it('skips notes whose path is occupied by a Git entry the policy excludes', async () => {
    const vault = await world();
    await vault.seed({
      disk: {
        ...stable, 'Notes/stable-0.md': 'edited\n', 'Notes/Projects/Idea.md': 'idea',
        'Notes/Module/Note.md': 'note', 'Notes/Plan.md': 'plan',
      },
      git: { ...stable, 'Notes/Projects': 'excluded file', 'Notes/Plan.md/scan.png': 'excluded scan' },
      base: stable,
    });
    vault.gitOther = [{ path: 'Notes/Module', mode: '160000', type: 'commit', sha: 'c'.repeat(40) }];
    expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', skipped: 3, pushed: 1 });
    expect(vault.treeChanges.flat().map(change => change.path)).toEqual(['Notes/stable-0.md']);
    expect(vault.blobReads).not.toContain(sha('excluded file'));
    expect(vault.blobReads).not.toContain(sha('excluded scan'));
  });

  it('keeps UTF-8 byte order marks through both adapters and saved state', async () => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, 'Notes/Disk.md': `${bom}disk\n`, 'Notes/Plain.md': 'plain\n' },
      git: { ...stable, 'Notes/Git.md': `${bom}git\r\nline\r\n`, 'Notes/Mark.md': bom },
      base: stable,
    });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', skipped: 0, pushed: 2, writtenBack: 2 });
    expect(vault.git.get('Notes/Disk.md')).toBe(`${bom}disk\n`);
    expect(vault.git.get('Notes/Plain.md')).toBe('plain\n');
    const saved = await vault.saved();
    expect(saved.disk['Notes/Git.md']).toBe(`${bom}git\nline\n`);
    expect(saved.disk['Notes/Mark.md']).toBe(bom);
    expect(saved.state.base['Notes/Disk.md']).toMatchObject({ text: `${bom}disk\n`, size: 8 });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', skipped: 0 });
  });

  it('changes Git notes under their existing spelling, including after a replan', async () => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, [composed]: 'edited\n' },
      git: { ...stable, [decomposed]: 'old\n', [decomposedOther]: 'remove\n' },
      base: { ...stable, [composed]: 'old\n', [composedOther]: 'remove\n' },
    });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, deleted: 1 });
    expect(identity(vault.git.keys(), composed)).toEqual([decomposed]);
    expect(identity(vault.git.keys(), composedOther)).toEqual([]);

    vault.onPull = workingCopy => put(workingCopy, composed, 'again\n');
    vault.rejectRefUpdates = 1;
    vault.onRejected = () => {
      vault.git.delete(decomposed);
      vault.git.set(composed, 'edited\n');
    };
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1 });
    expect(vault.treeChanges.at(-1)?.map(change => change.path)).toEqual([composed]);
    expect(identity(vault.git.keys(), composed)).toEqual([composed]);

    vault.git.set(decomposed, 'edited\n');
    vault.onPull = workingCopy => put(workingCopy, composed, 'third\n');
    const before = vault.treeChanges.length;
    expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', skipped: 1 });
    expect(vault.treeChanges).toHaveLength(before);
  });

  it('confirms a delete on a decomposed filename and pauses a write to one', async () => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, [decomposed]: 'old\n', [decomposedOther]: 'remove\n' },
      git: { ...stable, [composed]: 'new\n' },
      base: { ...stable, [composed]: 'old\n', [composedOther]: 'remove\n' },
    });
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'upload-paused', writtenBack: 0, deleted: 0, pendingWriteBack: 2,
    });

    delete vault.server[decomposed];
    vault.save(composed, 'old\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1, deleted: 1 });
    const saved = await vault.saved();
    expect(identity(Object.keys(saved.disk), composed)).toEqual([composed]);
    expect(identity(Object.keys(saved.disk), composedOther)).toEqual([]);
    expect(saved.disk[composed]).toBe('new\n');
    expect(saved.state.base[composed]?.text).toBe('new\n');
    expect(saved.state.pendingWriteBack).toEqual({});
  });

  it.each(['Git', 'Obsidian'] as const)('puts a new note into the existing decomposed folders on %s', async side => {
    const vault = await world();
    // Composed everywhere on the other side; decomposed, composed, decomposed on the written side.
    const folder = 'Notes/Caf\u00e9/\u00c9t\u00e9/V\u00e9lo';
    const existing = 'Notes/Cafe\u0301/\u00c9t\u00e9/Ve\u0301lo';
    const added: Files = {
      [`${folder}/new.md`]: `${bom}new\n`,
      [`${folder}/Nouveau/deep.md`]: 'deep\n',
      [`${folder}/hidden.md`]: `${bom}synthetic-sensitive\n`,
      'Notes/Na\u00eff/first.md': 'first\n',
    };
    const source: Files = { ...stable, [`${folder}/old.md`]: 'old\n', ...added };
    const target: Files = { ...stable, [`${existing}/old.md`]: 'old\n' };
    // Git has no empty folders, so only the Obsidian side gets one.
    if (side === 'Obsidian') {
      vault.onPull = async workingCopy => { await mkdir(join(workingCopy, 'Notes', 'Nai\u0308f'), { recursive: true }); };
    }
    await vault.seed({
      disk: side === 'Obsidian' ? target : source,
      git: side === 'Git' ? target : source,
      base: { ...stable, [`${folder}/old.md`]: 'old\n' },
    });
    // Obsidian's decomposed folders pause every write to it, so only Git receives the new notes.
    const status = (await vault.run()).status;
    expect(status).toMatchObject({
      outcome: 'needs-attention', reason: side === 'Git' ? 'secret-match' : 'upload-paused', skipped: 1,
    });
    const written = side === 'Git' ? Object.fromEntries(vault.git) : (await vault.saved()).disk;
    if (side === 'Obsidian') {
      expect(Object.keys(written).filter(path => path.endsWith('new.md') || path.endsWith('first.md'))).toEqual([]);
      return;
    }
    expect(written[`${existing}/new.md`]).toBe(`${bom}new\n`);
    expect(written[`${existing}/Nouveau/deep.md`]).toBe('deep\n');
    expect(written['Notes/Na\u00eff/first.md']).toBe('first\n');
    expect(Object.keys(written).filter(path => path.normalize('NFC').startsWith(`${folder}/`))
      .every(path => path.startsWith(`${existing}/`))).toBe(true);
    expect((await vault.run()).status).toMatchObject({ pushed: 0, writtenBack: 0, deleted: 0, skipped: 1 });
  });

  it.each(['Git', 'Obsidian'] as const)('refuses a new note when %s has two spellings of its folder', async side => {
    const vault = await world();
    const incoming = { 'Notes/Caf\u00e9/new.md': 'new\n', 'Notes/Caf\u00e9/Sub/new.md': 'sub\n' };
    const source = { ...stable, 'Notes/Caf\u00e9/a.md': 'edited\n', 'Notes/Caf\u00e9/b.md': 'b\n', ...incoming };
    const target = { ...stable, 'Notes/Cafe\u0301/a.md': 'a\n', 'Notes/Caf\u00e9/b.md': 'b\n' };
    await vault.seed({
      disk: side === 'Obsidian' ? target : source,
      git: side === 'Git' ? target : source,
      base: { ...stable, 'Notes/Caf\u00e9/a.md': 'a\n', 'Notes/Caf\u00e9/b.md': 'b\n' },
      // An earlier run may already hold one of them as a pending Obsidian write.
      pending: side === 'Obsidian' ? { 'Notes/Caf\u00e9/new.md': write('new\n') } : {},
    });
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', skipped: 2, pendingWriteBack: side === 'Obsidian' ? 2 : 0,
      ...(side === 'Obsidian' ? { reason: 'upload-paused' } : {}),
    });
    const saved = await vault.saved();
    const written = side === 'Git' ? Object.fromEntries(vault.git) : saved.disk;
    expect(Object.keys(written).filter(path => !(path in stable)).sort())
      .toEqual(['Notes/Cafe\u0301/a.md', 'Notes/Caf\u00e9/b.md']);
    // Writing into the decomposed folder would rename it, so the edit waits.
    expect(written['Notes/Cafe\u0301/a.md']).toBe(side === 'Git' ? 'edited\n' : 'a\n');
    expect(saved.state.base['Notes/Caf\u00e9/new.md']).toBeUndefined();
  });

  it.each([
    ['deleted note survives', {}, decomposed],
    ['second spelling appears', { [composed]: 'new\n' }, composed],
  ] as const)('does not confirm an upload when a %s', async (_name, git, onServer) => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, [onServer]: 'old\n' },
      git: { ...stable, ...git },
      base: { ...stable, [composed]: 'old\n' },
    });
    vault.onUpload = workingCopy => put(workingCopy, decomposed, 'new\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', reason: 'upload-failed' });
    const saved = await vault.saved();
    expect(saved.state.base[composed]?.text).toBe('old\n');
    expect(Object.keys(saved.state.pendingWriteBack)).toEqual([composed]);
  });
});

describe('pending retries', () => {
  it('keeps pending notes out of dry-run under any spelling, then applies them', async () => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, [decomposed]: 'stale\n', 'Notes/plan.md': 'stale\n' },
      git: { ...stable, [composed]: 'newer\n', 'Notes/Plan.md': 'newer\n' },
      base: { ...stable, [composed]: 'stale\n', 'Notes/Plan.md': 'stale\n' },
      pending: { [composed]: write('newer\n'), 'Notes/Plan.md': write('newer\n') },
    });
    expect((await vault.run({ writeBack: 'dry-run' })).status.pendingWriteBack).toBe(2);
    expect(vault.treeChanges).toEqual([]);
    const held = await vault.saved();
    expect(held.state.base[composed]?.text).toBe('stale\n');
    expect(Object.keys(held.state.pendingWriteBack)).toEqual([composed, 'Notes/Plan.md']);

    expect((await vault.run()).status).toMatchObject({ reason: 'upload-paused', pendingWriteBack: 2 });
    expect(Object.keys((await vault.saved()).state.pendingWriteBack)).toEqual([composed, 'Notes/Plan.md']);

    delete vault.server[decomposed];
    vault.save(composed, 'stale\n');
    await vault.run();
    expect(vault.treeChanges).toEqual([]);
    const resumed = await vault.saved();
    expect(identity(Object.keys(resumed.disk), composed)).toEqual([composed]);
    expect(resumed.disk[composed]).toBe('newer\n');
    expect(resumed.state.base[composed]?.text).toBe('newer\n');
  });

  it('retries a failed delete on a decomposed name without recreating the Git note', async () => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, [decomposed]: 'bye\n' },
      git: stable,
      base: { ...stable, [composed]: 'bye\n' },
      pending: { [composed]: { kind: 'delete' } },
    });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', deleted: 1 });
    expect(vault.treeChanges).toEqual([]);
    const saved = await vault.saved();
    expect(identity(Object.keys(saved.disk), composed)).toEqual([]);
    expect(saved.state.base[composed]).toBeUndefined();
    expect(saved.state.pendingWriteBack).toEqual({});
  });

  it('keeps a newer edit or an ambiguous name instead of finishing a stale delete', async () => {
    const vault = await world();
    const failedDelete = {
      git: stable,
      base: { ...stable, [composed]: 'bye\n' },
      pending: { [composed]: { kind: 'delete' } as const },
    };
    await vault.seed({ ...failedDelete, disk: { ...stable, [decomposed]: 'newer\n' } });
    expect((await vault.run()).status.outcome).toBe('ok');
    expect(vault.git.get(composed)).toBe('newer\n');
    expect((await vault.saved()).disk[decomposed]).toBe('newer\n');

    await vault.seed({ ...failedDelete, disk: { ...stable, [decomposed]: 'bye\n', [composed]: 'bye\n' } });
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', skipped: 1, pendingWriteBack: 1,
    });
    expect(vault.treeChanges).toEqual([]);
    const saved = await vault.saved();
    expect(identity(Object.keys(saved.disk), composed)).toHaveLength(2);
    expect(saved.state.base[composed]?.text).toBe('bye\n');
  });

  it('shares one Obsidian budget between retries, the plan and a replan', async () => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, 'Notes/Retry.md': 'old\n', 'Notes/stable-1.md': 'mine\n' },
      git: { ...stable, 'Notes/Retry.md': 'new\n', 'Notes/stable-0.md': 'inbound\n' },
      base: { ...stable, 'Notes/Retry.md': 'old\n' },
      pending: { 'Notes/Retry.md': write('new\n') },
    });
    vault.rejectRefUpdates = 1;
    expect((await vault.run({ maxChanged: 1 })).status).toMatchObject({
      outcome: 'ok', pushed: 1, writtenBack: 1, deferredOnObsidian: 1,
    });
    const first = await vault.saved();
    expect(first.disk['Notes/Retry.md']).toBe('new\n');
    expect(first.disk['Notes/stable-0.md']).toBe('unchanged\n');
    expect((await vault.run({ maxChanged: 1 })).status).toMatchObject({ outcome: 'ok', writtenBack: 1 });
    expect((await vault.saved()).disk['Notes/stable-0.md']).toBe('inbound\n');
  });

  it.each([
    ['an earlier delete used the limit', { maxDeletes: 1 }, 'delete', {
      outcome: 'ok', deleted: 1, writtenBack: 0, changedOnObsidian: 2, deletedOnObsidian: 2,
    }],
    ['an earlier write used the limit', { maxChanged: 1 }, 'write', {
      outcome: 'ok', deleted: 0, writtenBack: 1, changedOnObsidian: 2, deletedOnObsidian: 1,
    }],
  ] as const)('defers a held delete and finishes it once when %s', async (_name, limits, earlier, expected) => {
    const vault = await world();
    // Two deletions must stay within the 10% ratio together.
    const wide = { ...stable, ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Notes/more-${i}.md`, 'same\n'])) };
    await vault.seed({
      disk: { ...wide, 'Notes/First.md': 'first\n', 'Notes/Gone.md': 'gone\n' },
      git: { ...wide, ...(earlier === 'write' ? { 'Notes/First.md': 'newer\n' } : {}) },
      base: { ...wide, 'Notes/First.md': 'first\n', 'Notes/Gone.md': 'gone\n' },
      pending: {
        'Notes/First.md': earlier === 'write' ? write('newer\n') : { kind: 'delete' },
        'Notes/Gone.md': { kind: 'delete' },
      },
    });
    expect((await vault.run(limits)).status).toMatchObject({
      ...expected, pendingWriteBack: 1, deferredOnObsidian: 1,
    });
    const held = await vault.saved();
    expect(held.disk['Notes/Gone.md']).toBe('gone\n');
    expect(held.state.base['Notes/Gone.md']?.text).toBe('gone\n');
    expect(held.state.pendingWriteBack).toEqual({ 'Notes/Gone.md': { kind: 'delete' } });

    const uploads = vault.uploads;
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok', deleted: 1, pendingWriteBack: 0, consecutiveFailures: 0,
    });
    const done = await vault.saved();
    expect(done.disk['Notes/Gone.md']).toBeUndefined();
    expect(done.state.base['Notes/Gone.md']).toBeUndefined();
    expect(done.state.pendingWriteBack).toEqual({});
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', deleted: 0 });
    expect(vault.uploads).toBe(uploads + 1);
    expect(vault.treeChanges).toEqual([]);
  });

  it('settles retries Obsidian already holds and reconciles changed or restored sources', async () => {
    const vault = await world();
    await vault.seed({
      disk: {
        ...stable, 'Notes/Landed.md': 'new\n', 'Notes/Then.md': 'v1\n',
        'Notes/Due.md': 'v0\n', 'Notes/Back.md': 'keep\n',
      },
      git: {
        ...stable, 'Notes/Landed.md': 'new\n', 'Notes/Then.md': 'v2\n',
        'Notes/Due.md': 'v2\n', 'Notes/Back.md': 'keep\n',
      },
      base: {
        ...stable, 'Notes/Landed.md': 'old\n', 'Notes/Then.md': 'v0\n',
        'Notes/Due.md': 'v0\n', 'Notes/Back.md': 'keep\n', 'Notes/Gone.md': 'gone\n',
      },
      pending: {
        'Notes/Landed.md': write('new\n'), 'Notes/Then.md': write('v1\n'), 'Notes/Due.md': write('v1\n'),
        'Notes/Back.md': { kind: 'delete' }, 'Notes/Gone.md': { kind: 'delete' },
      },
    });
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok', pushed: 0, writtenBack: 2, deleted: 0, pendingWriteBack: 0,
    });
    const saved = await vault.saved();
    expect(saved.disk).toMatchObject({
      'Notes/Landed.md': 'new\n', 'Notes/Then.md': 'v2\n', 'Notes/Due.md': 'v2\n', 'Notes/Back.md': 'keep\n',
    });
    expect(saved.state.base['Notes/Landed.md']?.text).toBe('new\n');
    expect(saved.state.base['Notes/Then.md']?.text).toBe('v2\n');
    expect(saved.state.base['Notes/Gone.md']).toBeUndefined();
    expect(saved.state.pendingWriteBack).toEqual({});
    expect(vault.treeChanges).toEqual([]);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop' });
    expect(vault.uploads).toBe(1);
  });
});

describe('guards over retries and new work together', () => {
  const earlier = '2026-01-01T00:00:00.000Z';
  const waiting = {
    disk: { ...stable, 'Notes/Mine.md': 'edited\n', 'Notes/Gone.md': 'gone\n' },
    git: { ...stable, 'Notes/Mine.md': 'old\n', 'Notes/Theirs.md': 'theirs\n' },
    base: { ...stable, 'Notes/Mine.md': 'old\n', 'Notes/Gone.md': 'gone\n' },
    lastSuccessAt: earlier,
  };
  const heldDelete: Record<string, PendingWrite> = { 'Notes/Gone.md': { kind: 'delete' } };
  const nothingWritten = { pushed: 0, writtenBack: 0, deleted: 0, lastSuccessAt: earlier };

  async function expectUntouched(vault: World, pending: Record<string, PendingWrite>): Promise<void> {
    expect(vault.treeChanges).toEqual([]);
    expect(vault.uploads).toBe(0);
    const saved = await vault.saved();
    expect(saved.disk['Notes/Gone.md']).toBe('gone\n');
    expect(saved.disk['Notes/Theirs.md']).toBeUndefined();
    expect(saved.state.base['Notes/Gone.md']?.text).toBe('gone\n');
    expect(saved.state.base['Notes/Mine.md']?.text).toBe('old\n');
    expect(saved.state.pendingWriteBack).toEqual(pending);
  }

  async function expectAppliedOnce(vault: World): Promise<void> {
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok', pushed: 1, writtenBack: 1, deleted: 1, pendingWriteBack: 0, consecutiveFailures: 0,
    });
    expect(vault.status?.lastSuccessAt).not.toBe(earlier);
    expect((await vault.saved()).disk['Notes/Gone.md']).toBeUndefined();
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', deleted: 0 });
    expect(vault.uploads).toBe(1);
    expect(vault.treeChanges).toHaveLength(1);
  }

  it.each([['held', heldDelete], ['new', {}]] as const)(
    'writes nothing for a %s delete while deletes are disabled', async (_name, pending) => {
      const vault = await world();
      await vault.seed({ ...waiting, pending });
      for (const writeBack of ['dry-run', 'on'] as const) {
        expect((await vault.run({ writeBack, maxDeletes: 0 })).status).toMatchObject({
          outcome: 'needs-attention', reason: 'guard-tripped', guardReasons: ['max-deletes-O'],
          pendingWriteBack: 2, ...nothingWritten,
        });
        await expectUntouched(vault, pending);
      }
      await expectAppliedOnce(vault);
    });

  it('never applies a pending delete on an incomplete pull', async () => {
    const vault = await world();
    await vault.seed({ ...waiting, pending: heldDelete });
    let complete = false;
    vault.onPull = async workingCopy => {
      for (let i = 0; i < 4; i++) {
        const path = join(workingCopy, 'Notes', `stable-${i}.md`);
        if (complete) await writeFile(path, 'unchanged\n');
        else await rm(path, { force: true });
      }
    };
    const guarded = (await vault.run()).status;
    expect(guarded).toMatchObject({ outcome: 'needs-attention', reason: 'guard-tripped', ...nothingWritten });
    expect(guarded.guardReasons).toContain('missing-base-O');
    await expectUntouched(vault, heldDelete);
    complete = true;
    await expectAppliedOnce(vault);
  });

  it('trips the deletion ratio on a held and a new delete together', async () => {
    const vault = await world();
    const both = { ...waiting, base: { ...waiting.base, 'Notes/Also.md': 'also\n' } };
    await vault.seed({ ...both, disk: { ...waiting.disk, 'Notes/Also.md': 'also\n' }, pending: heldDelete });
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', guardReasons: ['base-deletion-ratio'], ...nothingWritten,
    });
    await expectUntouched(vault, heldDelete);
  });

  it('reports what landed when an upload fails and retries only what did not', async () => {
    const vault = await world();
    await vault.seed({ ...waiting, pending: heldDelete });
    vault.onUpload = workingCopy => put(workingCopy, 'Notes/Gone.md', 'gone\n');
    expect((await vault.run()).status).toMatchObject({
      outcome: 'failed', reason: 'upload-failed', pushed: 1, writtenBack: 0, deleted: 0, lastSuccessAt: earlier,
    });
    const failed = await vault.saved();
    expect(failed.state.base['Notes/Gone.md']?.text).toBe('gone\n');
    expect(Object.keys(failed.state.pendingWriteBack).sort()).toEqual(['Notes/Gone.md', 'Notes/Theirs.md']);

    delete vault.onUpload;
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok', pushed: 0, writtenBack: 0, deleted: 1, pendingWriteBack: 0,
    });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', deleted: 0 });
    expect(vault.uploads).toBe(2);
    expect(vault.treeChanges).toHaveLength(1);
  });

  it('keeps a retry through a lost lease and a guarded replan, then applies it once', async () => {
    const vault = await world();
    await vault.seed({ ...waiting, pending: heldDelete });
    vault.onTree = () => { vault.loseLease = true; };
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', ...nothingWritten });
    await expectUntouched(vault, heldDelete);

    delete vault.onTree;
    vault.loseLease = false;
    vault.rejectRefUpdates = 1;
    const complete = new Map(vault.git);
    vault.onRejected = () => { for (let i = 0; i < 4; i++) vault.git.delete(`Notes/stable-${i}.md`); };
    const replanned = (await vault.run()).status;
    expect(replanned).toMatchObject({ outcome: 'needs-attention', ...nothingWritten });
    expect(replanned.guardReasons).toContain('missing-base-G');
    // The rejected ref update left only an unreferenced tree.
    vault.treeChanges = [];
    await expectUntouched(vault, heldDelete);

    vault.git = complete;
    await expectAppliedOnce(vault);
  });
});

describe('delivery is what the server holds, not the working copy', () => {
  // The server's copies use Windows line endings, which a restore must keep byte for byte.
  const before = { ...stable, 'Notes/Plan.md': 'v1\r\n', 'Notes/Gone.md': 'keep\r\n' };
  const after = { ...stable, 'Notes/Plan.md': 'v2\n', 'Notes/New.md': 'new\n' };

  it('retries a write, create and delete the server never received, within the delete limit', async () => {
    const vault = await world();
    await vault.seed({ disk: before, git: after, base: before });
    vault.failUpload = 'drop';
    expect((await vault.run()).status).toMatchObject({
      outcome: 'failed', reason: 'upload-failed', writtenBack: 0, deleted: 0, pendingWriteBack: 3,
    });
    expect((await vault.saved()).disk).toEqual(before);
    delete vault.failUpload;

    expect((await vault.run({ maxDeletes: 0 })).status).toMatchObject({
      outcome: 'needs-attention', guardReasons: ['max-deletes-O'], pendingWriteBack: 3,
    });
    expect(vault.uploads).toBe(1);
    expect(vault.server).toEqual(before);

    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok', writtenBack: 2, deleted: 1, pendingWriteBack: 0,
    });
    expect(vault.server).toEqual(after);
    expect((await vault.run()).status.outcome).toBe('ok-noop');
  });

  it('accepts an upload the server stored but never acknowledged, without sending it again', async () => {
    const vault = await world();
    await vault.seed({ disk: before, git: after, base: before });
    vault.failUpload = 'lose-ack';
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', pendingWriteBack: 3 });
    delete vault.failUpload;
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok-noop', writtenBack: 0, deleted: 0, pendingWriteBack: 0,
    });
    expect(vault.uploads).toBe(1);
    expect((await vault.saved()).state.base['Notes/Plan.md']?.text).toBe('v2\n');
  });

  it('does not report a write the CLI left unsent as delivered, and retries it', async () => {
    const vault = await world();
    const git = { ...before, 'Notes/Plan.md': 'v2\n' };
    await vault.seed({ disk: before, git, base: before });
    vault.skipUpload = 'Notes/Plan.md';
    expect((await vault.run()).status).toMatchObject({
      outcome: 'failed', reason: 'upload-failed', writtenBack: 0, pendingWriteBack: 1,
    });
    delete vault.skipUpload;
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1, pendingWriteBack: 0 });
    expect(vault.server['Notes/Plan.md']).toBe('v2\n');
  });

  it('reports a note an earlier run recorded without the server having it, until a phone edit', async () => {
    const vault = await world();
    const believed = { ...stable, 'Notes/Plan.md': 'v2\n' };
    await vault.seed({
      disk: believed, git: believed, base: believed, server: { ...stable, 'Notes/Plan.md': 'v1\n' },
      pending: { 'Notes/Plan.md': write('v2\n') },
    });
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'conflict', conflicts: 1, conflictPaths: ['Notes/Plan.md'],
      pendingWriteBack: 1, pushed: 0, writtenBack: 0, lastSuccessAt: null,
    });
    expect(vault.uploads).toBe(0);
    expect(vault.git.get('Notes/Plan.md')).toBe('v2\n');

    vault.server['Notes/Plan.md'] = 'v1\nphone\n';
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', conflicts: 0, pendingWriteBack: 0 });
    expect(vault.git.get('Notes/Plan.md')).toBe('v1\nphone\n');
  });

  it('reads the server copies from the CLI state database and fails closed without it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vault-mirror-ob-'));
    roots.push(root);
    const workingCopy = join(root, 'working-copy');
    const directory = join(root, 'state', 'headless', 'obsidian-headless', 'sync', 'vault');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'config.json'), JSON.stringify({ vaultPath: workingCopy }));
    const client = createObsidianClient({
      configHome: join(root, 'state'), workingCopy, token: 'synthetic', timeoutMs: 1_000,
      signal: new AbortController().signal,
    });
    await expect(client.serverFiles()).rejects.toMatchObject({ reason: 'pull-failed' });

    const database = new DatabaseSync(join(directory, 'state.db'));
    database.exec('CREATE TABLE server_files (path TEXT PRIMARY KEY, data TEXT NOT NULL)');
    const insert = database.prepare('INSERT INTO server_files VALUES (?, ?)');
    for (const row of [
      { path: 'Notes/A.md', hash: 'a'.repeat(64), folder: false, deleted: false, uid: 7 },
      { path: 'Notes/B.md', hash: 'b'.repeat(64), folder: false, deleted: false },
      { path: 'Notes/Old.md', hash: '', folder: false, deleted: true, uid: 8 },
      { path: 'Notes', hash: '', folder: true, deleted: false, uid: 9 },
    ]) insert.run(row.path, JSON.stringify(row));
    database.close();
    expect(await client.serverFiles()).toEqual(new Map([['Notes/A.md', 'a'.repeat(64)], ['Notes/B.md', 'b'.repeat(64)]]));
    expect(await client.serverFolders()).toEqual(['Notes']);
    expect(await client.serverRevisions()).toEqual(new Map([['Notes/A.md', 7]]));
  });

  it.each(['upload-failed', 'timeout'] as const)('hands over what the CLI printed when it ends in %s', async reason => {
    const root = await mkdtemp(join(tmpdir(), 'vault-mirror-test-'));
    roots.push(root);
    // Node stands in for the CLI: `node sync` runs sync.js from the working copy.
    await writeFile(join(root, 'sync.js'), `console.log('Push: Notes/Plan.md (updated)');
      process.stdout.write('Uploading file Notes/Pl');
      ${reason === 'timeout' ? 'setInterval(() => {}, 1000);' : 'process.exitCode = 1;'}`);
    const lines: string[] = [];
    await expect(runOb(['sync'], {
      executable: process.execPath, workingCopy: root, configHome: root, token: 'synthetic',
      timeoutMs: reason === 'timeout' ? 8_000 : 20_000, signal: new AbortController().signal,
    }, 'upload', output => { lines.push(...output); })).rejects.toMatchObject({ reason });
    // The line the process left unfinished is not evidence.
    expect(lines).toEqual(['Push: Notes/Plan.md (updated)']);
  });
});

describe('a later Obsidian save wins over an unconfirmed upload', () => {
  const plan = 'Notes/Plan.md';
  const gone = 'Notes/Gone.md';
  const before = { ...stable, [plan]: 'v1\n' };
  const jarvis = { ...stable, [plan]: 'v1\njarvis\n' };

  async function unconfirmed(git: Files, failUpload: 'drop' | 'lose-ack', disk: Files = before) {
    const vault = await world();
    await vault.seed({ disk, git, base: disk });
    vault.failUpload = failUpload;
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', reason: 'upload-failed' });
    delete vault.failUpload;
    return vault;
  }

  it.each(['lose-ack', 'drop'] as const)('keeps the old text saved again after a %s upload', async failUpload => {
    const vault = await unconfirmed(jarvis, failUpload);
    vault.save(plan, 'v1\n');
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok', pushed: 1, writtenBack: 0, pendingWriteBack: 0,
    });
    expect([vault.git.get(plan), vault.server[plan], (await vault.saved()).disk[plan]]).toEqual(['v1\n', 'v1\n', 'v1\n']);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop' });

    vault.git.set(plan, 'v1\nlater\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1 });
    expect(vault.server[plan]).toBe('v1\nlater\n');
  });

  it('retries an upload that never landed when nothing was saved since', async () => {
    const vault = await unconfirmed(jarvis, 'drop');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1, pendingWriteBack: 0 });
    expect(vault.server[plan]).toBe('v1\njarvis\n');
  });

  it('keeps a note saved again after its delete and returns it to Git', async () => {
    const disk = { ...stable, [gone]: 'keep\n' };
    const vault = await unconfirmed(stable, 'lose-ack', disk);
    expect(vault.server[gone]).toBeUndefined();
    vault.save(gone, 'keep\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, deleted: 0, pendingWriteBack: 0 });
    expect([vault.git.get(gone), vault.server[gone]]).toEqual(['keep\n', 'keep\n']);
  });

  it('keeps the evidence when the run cannot save its state after the upload', async () => {
    const vault = await world();
    await vault.seed({ disk: before, git: jarvis, base: before });
    vault.failUpload = 'lose-ack';
    vault.onUpload = async () => { vault.failUploads = true; };
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', reason: 'upload-failed' });
    delete vault.failUpload;
    delete vault.onUpload;
    vault.failUploads = false;
    vault.save(plan, 'v1\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, writtenBack: 0 });
    expect(vault.git.get(plan)).toBe('v1\n');
  });

  it('changes nothing while a guard trips, then applies it with the rest of the batch', async () => {
    const vault = await world();
    const disk = { ...before, [gone]: 'keep\n' };
    await vault.seed({ disk, git: jarvis, base: disk });
    vault.failUpload = 'drop';
    await vault.run();
    delete vault.failUpload;
    vault.save(plan, 'v1\n');

    expect((await vault.run({ maxDeletes: 0 })).status).toMatchObject({
      outcome: 'needs-attention', reason: 'guard-tripped', pendingWriteBack: 2,
    });
    expect([vault.git.get(plan), vault.server[gone]]).toEqual(['v1\njarvis\n', 'keep\n']);

    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, deleted: 1 });
    expect([vault.git.get(plan), vault.server[plan], vault.server[gone]]).toEqual(['v1\n', 'v1\n', undefined]);
  });

  it('keeps one saved note and retries the other from a partly delivered batch', async () => {
    const vault = await world();
    const disk = { ...before, 'Notes/Other.md': 'a\n' };
    await vault.seed({ disk, git: { ...jarvis, 'Notes/Other.md': 'b\n' }, base: disk });
    vault.skipUpload = 'Notes/Other.md';
    vault.failUpload = 'lose-ack';
    await vault.run();
    delete vault.failUpload;
    delete vault.skipUpload;
    vault.save(plan, 'v1\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, writtenBack: 1 });
    expect([vault.server[plan], vault.git.get(plan), vault.server['Notes/Other.md']]).toEqual(['v1\n', 'v1\n', 'b\n']);
  });

  it.each([true, false])('gives an earlier release\'s pending upload the revision it last saw (saved since: %s)', async since => {
    const vault = await world();
    await vault.seed({ disk: before, git: jarvis, base: before, pending: { [plan]: write('v1\njarvis\n') } });
    if (since) vault.save(plan, 'v1\n');
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok', pushed: since ? 1 : 0, writtenBack: since ? 0 : 1, pendingWriteBack: 0,
    });
    const text = since ? 'v1\n' : 'v1\njarvis\n';
    expect([vault.git.get(plan), vault.server[plan]]).toEqual([text, text]);
  });

  it('keeps a note the server no longer had when an earlier release left its delete pending', async () => {
    const vault = await world();
    const base = { ...stable, [gone]: 'keep\n' };
    await vault.seed({ disk: stable, git: stable, base, pending: { [gone]: { kind: 'delete' } } });
    vault.save(gone, 'keep\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, deleted: 0, pendingWriteBack: 0 });
    expect([vault.git.get(gone), vault.server[gone]]).toEqual(['keep\n', 'keep\n']);
  });

  it('shows no later save while the server holds two spellings of the name', async () => {
    const vault = await world();
    const disk = { ...stable, [composed]: 'keep\n', [decomposed]: 'other\n' };
    await vault.seed({ disk, git: stable, base: { ...stable, [composed]: 'keep\n' },
      pending: { [composed]: { kind: 'delete' } } });
    vault.save(composed, 'keep\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', deleted: 0 });
    expect((await vault.saved()).state.pendingWriteBack).toEqual({ [composed]: { kind: 'delete' } });
    expect(vault.git.has(composed)).toBe(false);
  });
});

describe('a later Obsidian save wins over a change still waiting', () => {
  const plan = 'Notes/Plan.md';
  const gone = 'Notes/Gone.md';
  const other = 'Notes/Other.md';
  const disk = { ...stable, [other]: 'a\n', [plan]: 'v1\n', [gone]: 'keep\n' };
  const edited = { ...disk, [plan]: 'v1\njarvis\n' };

  async function seeded(git: Files, server: Files = disk) {
    const vault = await world();
    await vault.seed({ disk: server, git, base: server });
    return vault;
  }

  it.each([false, true])('keeps an update and a delete held by the upload pause (run cut short: %s)', async cut => {
    const git: Files = { ...edited, [decomposed]: 'odd\n' };
    delete git[gone];
    const vault = await seeded(git, { ...disk, [decomposed]: 'odd\n' });
    vault.save('Notes/New.md', 'from Obsidian\n');
    if (cut) vault.rejectRefUpdates = 2;
    expect((await vault.run()).status).toMatchObject(
      cut ? { reason: 'push-rejected' } : { reason: 'upload-paused', pendingWriteBack: 2 });
    expect(vault.uploads).toBe(0);
    vault.save(plan, 'v1\n');
    vault.save(gone, 'keep\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 0, deleted: 0, pendingWriteBack: 0 });
    expect([vault.git.get(plan), vault.git.get(gone), vault.server[plan], vault.server[gone]])
      .toEqual(['v1\n', 'keep\n', 'v1\n', 'keep\n']);
  });

  it('keeps a note saved again while the delete limit stops the run', async () => {
    const git: Files = { ...disk };
    delete git[gone];
    const vault = await seeded(git);
    expect((await vault.run({ maxDeletes: 0 })).status).toMatchObject({ reason: 'guard-tripped' });
    vault.save(gone, 'keep\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, deleted: 0 });
    expect([vault.git.get(gone), vault.server[gone]]).toEqual(['keep\n', 'keep\n']);
  });

  it('keeps a note saved again while the per-run cap defers its update', async () => {
    const vault = await seeded({ ...edited, [other]: 'b\n' });
    expect((await vault.run({ maxChanged: 1 })).status).toMatchObject({ writtenBack: 1, pendingWriteBack: 1 });
    vault.save(plan, 'v1\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1, writtenBack: 0 });
    expect([vault.git.get(plan), vault.server[plan], vault.server[other]]).toEqual(['v1\n', 'v1\n', 'b\n']);
  });

  it('keeps a restore made after a merge reached Git but not yet Obsidian', async () => {
    const vault = await seeded({ ...disk, [plan]: 'jarvis\nv1\n', [decomposed]: 'odd\n' },
      { ...disk, [decomposed]: 'odd\n' });
    vault.save(plan, 'v1\ndan\n');
    expect((await vault.run()).status).toMatchObject({ reason: 'upload-paused' });
    expect(vault.git.get(plan)).toBe('jarvis\nv1\ndan\n');
    vault.save(plan, 'v1\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 0 });
    expect([vault.git.get(plan), vault.server[plan]]).toEqual(['v1\n', 'v1\n']);
  });

  it('applies a Jarvis delete decided after an earlier one was undone', async () => {
    const git: Files = { ...disk };
    delete git[gone];
    const vault = await seeded(git);
    await vault.run({ maxDeletes: 0 });
    vault.git.set(gone, 'keep\n');
    await vault.run();
    vault.save(gone, 'keep\n');
    vault.git.delete(gone);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', deleted: 1 });
    expect(vault.server[gone]).toBeUndefined();
  });

  it('applies a waiting change once its note is renamed to lift the pause', async () => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, [decomposed]: 'old\n' }, git: { ...stable, [composed]: 'jarvis\n' },
      base: { ...stable, [composed]: 'old\n' },
    });
    expect((await vault.run()).status).toMatchObject({ reason: 'upload-paused', pendingWriteBack: 1 });
    delete vault.server[decomposed];
    vault.save(composed, 'old\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1 });
    expect(vault.server[composed]).toBe('jarvis\n');
  });

  it('deletes as usual when the only later save came before the delete was decided', async () => {
    const vault = await seeded(disk);
    vault.save(gone, 'keep\n');
    await vault.run();
    vault.git.delete(gone);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', deleted: 1 });
    expect(vault.server[gone]).toBeUndefined();
  });
});

describe('a later save is matched against what Obsidian held before the change', () => {
  const plan = 'Notes/Plan.md';
  const gone = 'Notes/Gone.md';
  const lines = (...text: string[]): string => `${text.join('\n')}\n`;
  const common = lines('a', 'b', 'c', 'd', 'e');

  /** An upload that was never confirmed: Obsidian holds `held`, both sides had `base`, Git moved to `git`. */
  async function unconfirmed(held: string, base: string, git: string | undefined, failUpload: 'drop' | 'lose-ack') {
    const vault = await world();
    const path = git === undefined ? gone : plan;
    const files: Files = { ...stable, [path]: held };
    const source: Files = { ...stable, ...(git === undefined ? {} : { [path]: git }) };
    await vault.seed({ disk: files, git: source, base: { ...stable, [path]: base } });
    vault.failUpload = failUpload;
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', reason: 'upload-failed' });
    delete vault.failUpload;
    return vault;
  }

  it.each(['lose-ack', 'drop'] as const)('keeps a merged upload re-saved as it was, after a %s', async failUpload => {
    const vault = await unconfirmed(lines('A', 'b', 'c'), lines('a', 'b', 'c'), lines('a', 'b', 'C'), failUpload);
    expect(vault.git.get(plan)).toBe(lines('A', 'b', 'C'));
    vault.save(plan, lines('A', 'b', 'c'));
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 0, pendingWriteBack: 0 });
    expect([vault.server[plan], vault.git.get(plan)]).toEqual([lines('A', 'b', 'c'), lines('A', 'b', 'c')]);
  });

  it.each([
    ['the same mixed endings', 'A\r\nb\nc\n'], ['unix endings', 'A\nb\nc\n'], ['windows endings', 'A\r\nb\r\nc\r\n'],
    ['other mixed endings', 'A\nb\r\nc\n'],
  ])('keeps a mixed-ending copy re-saved with %s', async (_name, again) => {
    const vault = await unconfirmed('A\r\nb\nc\n', lines('a', 'b', 'c'), lines('a', 'b', 'C'), 'lose-ack');
    vault.save(plan, again);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 0 });
    expect([vault.server[plan], vault.git.get(plan)]).toEqual([again, lines('A', 'b', 'c')]);
  });

  it('keeps a later Git edit beside the restored text when the two merge cleanly', async () => {
    const vault = await unconfirmed(common, common, lines('A', 'b', 'c', 'd', 'e'), 'lose-ack');
    vault.git.set(plan, lines('A', 'b', 'c', 'd', 'e', 'later'));
    vault.save(plan, common);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', conflictPaths: [] });
    const merged = lines('a', 'b', 'c', 'd', 'e', 'later');
    expect([vault.server[plan], vault.git.get(plan)]).toEqual([merged, merged]);
  });

  it.each([
    ['adds a line after the unconfirmed one', common, lines(...'abcde', 'jarvis'), lines(...'abcde', 'jarvis', 'later')],
    ['rewrites the unconfirmed line', common, lines('A', 'b', 'c', 'd', 'e'), lines('AA', 'b', 'c', 'd', 'e')],
    ['deletes the updated note', common, lines('A', 'b', 'c', 'd', 'e'), undefined],
    ['re-creates the deleted note', common, undefined, lines('new')],
  ])('keeps the restored text and reports a Git edit that %s', async (_name, held, git, later) => {
    const vault = await unconfirmed(held, held, git, 'lose-ack');
    const path = git === undefined ? gone : plan;
    if (later === undefined) vault.git.delete(path);
    else vault.git.set(path, later);
    vault.save(path, held);
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'conflict', conflicts: 1, conflictPaths: [path], pendingWriteBack: 0,
    });
    expect([vault.server[path], vault.git.get(path)]).toEqual([held, held]);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', conflictPaths: [] });
  });

  it('merges from the waiting change when Git moved on before the restore was seen', async () => {
    const vault = await world();
    const held = { ...stable, [plan]: common, [decomposed]: 'odd\n' };
    await vault.seed({ disk: held, git: { ...held, [plan]: lines('A', 'b', 'c', 'd', 'e') }, base: held });
    expect((await vault.run()).status).toMatchObject({ reason: 'upload-paused', pendingWriteBack: 1 });
    vault.git.set(plan, lines('A', 'b', 'c', 'd', 'e', 'later'));
    vault.save(plan, common);
    delete vault.server[decomposed];
    await vault.run();
    const merged = lines('a', 'b', 'c', 'd', 'e', 'later');
    expect([vault.server[plan], vault.git.get(plan)]).toEqual([merged, merged]);
  });

  it('keeps reporting a conflicting save until the plan can act on it', async () => {
    const other = 'Notes/Other.md';
    const vault = await world();
    const held = { ...stable, [plan]: common, [other]: common };
    const edit = lines(...'abcde', 'jarvis');
    await vault.seed({ disk: held, git: { ...stable, [plan]: edit, [other]: edit }, base: held });
    vault.failUpload = 'lose-ack';
    await vault.run();
    delete vault.failUpload;
    for (const path of [other, plan]) {
      vault.git.set(path, lines(...'abcde', 'jarvis', 'later'));
      vault.save(path, common);
    }
    // The limit lets one of the two through, so the other is decided and reported again.
    expect([...(await vault.run({ maxChanged: 1 })).status.conflictPaths].sort()).toEqual([other, plan]);
    expect((await vault.run({ maxChanged: 1 })).status.conflictPaths).toEqual([plan]);
    expect([vault.git.get(other), vault.git.get(plan)]).toEqual([common, common]);
  });

  it('deletes a note removed afresh after a released run made the record stale', async () => {
    const vault = await world();
    const held = { ...stable, [gone]: 'keep\n' };
    await vault.seed({ disk: held, git: stable, base: held });
    expect((await vault.run({ maxDeletes: 0 })).status).toMatchObject({ reason: 'guard-tripped' });
    // Rolled back: the note is deleted, then restored in Obsidian and synced by the released runner.
    vault.save(gone, 'keep\n');
    vault.git.set(gone, 'keep\n');
    await vault.releasedRun();
    vault.git.delete(gone);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', deleted: 1 });
    expect(vault.server[gone]).toBeUndefined();
  });

  it('ignores records written in an earlier format', async () => {
    const vault = await world();
    const held = { ...stable, [plan]: 'v1\n' };
    await vault.seed({
      disk: held, git: { ...held, [plan]: 'v2\n' }, base: held, pending: { [plan]: write('v2\n') },
    });
    await vault.rewrite(async (_state, configHome) => {
      await writeFile(join(configHome, 'jarvis-uploads.json'), JSON.stringify({ [plan]: { revision: 0, sent: 'x' } }));
    });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1 });
    expect(vault.server[plan]).toBe('v2\n');
  });
});

describe('name preflight', () => {
  it('counts the names that would pause uploads and names none', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vault-mirror-test-'));
    roots.push(root);
    for (const path of [
      'Notes/plain.md', composed, decomposed, decomposedOther, 'Notes/A\u00a0B/in.md', 'Notes/Archive/old.md',
      'Notes/.hidden/x.md', 'Notes/picture.png',
    ]) await put(root, path, 'synthetic\n');
    expect(await preflight(root, ['Notes/Archive'])).toEqual({
      notes: 5, folders: 2, notesAtRisk: 3, foldersAtRisk: 1, twinNotes: 2,
    });
  });
});

describe('a save under an unconfirmed upload is put back', () => {
  const plan = 'Notes/Plan.md';
  const gone = 'Notes/Gone.md';
  const made = 'Notes/Made.md';
  const text = (...lines: string[]): string => `${lines.join('\n')}\n`;
  const common = text('one', 'two', 'three');
  const edit = text('one', 'two', 'three', 'jarvis');
  const held = { ...stable, [plan]: common, [gone]: 'keep\n' };

  /** Jarvis's change lands without an acknowledgement, after another device saved while the upload was open. */
  async function under(
    git: Files, others: () => [string, string | null][], reason = 'upload-failed' as const, keepDevice = false,
  ) {
    const vault = await world();
    vault.deleteKeepsDevice = keepDevice;
    await vault.seed({ disk: held, git, base: held });
    vault.failUpload = 'lose-ack';
    vault.uploadError = reason;
    vault.onUpload = async () => { for (const [path, saved] of others()) vault.save(path, saved); };
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', reason });
    delete vault.failUpload;
    delete vault.onUpload;
    return vault;
  }
  const both = (vault: World, path: string) => [vault.server[path], vault.git.get(path)];
  const deleted = (): Files => {
    const git: Files = { ...held };
    delete git[gone];
    return git;
  };

  it('holds a save when the deletion over it does not show who made it', async () => {
    const vault = await under(deleted(), () => [[gone, 'keep\n']], 'upload-failed', true);
    for (let run = 0; run < 2; run++) {
      expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', conflictPaths: [gone] });
      expect(both(vault, gone)).toEqual([undefined, undefined]);
    }
    vault.save(gone, 'keep\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', conflictPaths: [] });
    expect(vault.git.get(gone)).toBe('keep\n');
  });

  it('does not bring back a note deleted again after the save', async () => {
    const vault = await under(deleted(), () => [[gone, 'keep\n']]);
    vault.save(gone, 'again\n');
    vault.save(gone, null);
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [gone], writtenBack: 0 });
    expect(both(vault, gone)).toEqual([undefined, undefined]);
  });

  it('lists nothing when both sides deleted the note', async () => {
    const vault = await under(deleted(), () => [[gone, null]]);
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [], pendingWriteBack: 0 });
  });

  it('commits a put-back the cap puts off to Git at once, and writes it to Obsidian next run', async () => {
    const vault = await under(deleted(), () => [[gone, 'keep\n']]);
    vault.git.set('Notes/A.md', 'a\n');
    expect((await vault.run({ maxChanged: 1 })).status).toMatchObject({
      conflictPaths: [gone], writtenBack: 1, pendingWriteBack: 1,
    });
    expect(both(vault, gone)).toEqual([undefined, 'keep\n']);
    await vault.run();
    expect(both(vault, gone)).toEqual(['keep\n', 'keep\n']);
  });

  it.each(['lose-ack', 'drop'] as const)('lists nothing for a deleted name created again (%s)', async failUpload => {
    const vault = await world();
    await vault.seed({ disk: held, git: held, base: held });
    vault.save(made, 'first\n');
    await vault.run();
    vault.save(made, null);
    await vault.run();
    vault.git.set(made, 'from jarvis\n');
    vault.failUpload = failUpload;
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', conflictPaths: [] });
    delete vault.failUpload;
    for (let run = 0; run < 2; run++) {
      expect((await vault.run()).status).toMatchObject({ conflictPaths: [], pendingWriteBack: 0 });
    }
    expect(both(vault, made)).toEqual(['from jarvis\n', 'from jarvis\n']);
    vault.save(made, 'dan edits\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', conflictPaths: [] });
    expect(vault.git.get(made)).toBe('dan edits\n');
  });

  it('takes no old deletion for a save under an earlier release\'s create', async () => {
    const vault = await world();
    const git = { ...held, [made]: 'from jarvis\n' };
    await vault.seed({ disk: held, git, base: held, pending: { [made]: write('from jarvis\n') } });
    vault.save(made, 'first\n');
    vault.save(made, null);
    await vault.releasedRun();
    vault.save(made, 'from jarvis\n', DEVICE_NAME);
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [], pendingWriteBack: 0 });
    expect(both(vault, made)).toEqual(['from jarvis\n', 'from jarvis\n']);
  });

  it.each([
    ['the old text', common, common, 'upload-failed'],
    ['the old text before a timeout', common, common, 'timeout'],
    ['the old text with mixed endings', 'one\r\ntwo\nthree\n', common, 'upload-failed'],
    ['another edit', text('one dan', 'two', 'three'), text('one dan', 'two', 'three', 'jarvis'), 'upload-failed'],
    ['a clashing edit', text('one', 'two', 'three', 'dan'), text('one', 'two', 'three', 'dan'), 'upload-failed'],
  ] as const)('keeps %s saved during the upload', async (_name, saved, expected, reason) => {
    const vault = await under({ ...held, [plan]: edit }, () => [[plan, saved]], reason as 'upload-failed');
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'conflict', conflictPaths: [plan], pendingWriteBack: 0,
    });
    expect(both(vault, plan)).toEqual([expected, expected]);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', conflictPaths: [] });
  });

  it('merges a Git edit made since with the text put back', async () => {
    const vault = await under({ ...held, [plan]: edit }, () => [[plan, text('one dan', 'two', 'three')]]);
    vault.git.set(plan, text('one', 'two', 'three', 'jarvis', 'later'));
    await vault.run();
    const merged = text('one dan', 'two', 'three', 'jarvis', 'later');
    expect(both(vault, plan)).toEqual([merged, merged]);
  });

  it('recreates a note saved again while its delete was open', async () => {
    const git: Files = { ...held };
    delete git[gone];
    const vault = await under(git, () => [[gone, 'keep\n']]);
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [gone], writtenBack: 1 });
    expect(both(vault, gone)).toEqual(['keep\n', 'keep\n']);
  });

  it('keeps what another device created under the name Jarvis created', async () => {
    const vault = await under({ ...held, [made]: 'from jarvis\n' }, () => [[made, 'from dan\n']]);
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [made] });
    expect(both(vault, made)).toEqual(['from dan\n', 'from dan\n']);
  });

  it('never repeats a deletion, and lists the note until Obsidian changes it', async () => {
    const vault = await under({ ...held, [plan]: edit }, () => [[plan, null]]);
    for (let run = 0; run < 2; run++) {
      expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', conflictPaths: [plan] });
      expect(both(vault, plan)).toEqual([edit, edit]);
    }
    vault.save(plan, null);
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [], deleted: 1 });
    expect(both(vault, plan)).toEqual([undefined, undefined]);
  });

  it('puts the save in Git while uploads are paused and in Obsidian once they resume', async () => {
    const vault = await under({ ...held, [plan]: edit }, () => [[plan, common]]);
    vault.save(decomposed, 'odd\n');
    expect((await vault.run()).status).toMatchObject({ reason: 'upload-paused', pendingWriteBack: 1 });
    expect(both(vault, plan)).toEqual([edit, common]);
    vault.save(decomposed, null);
    await vault.run();
    expect(both(vault, plan)).toEqual([common, common]);
  });

  it('retries, staying listed, while the save cannot be downloaded', async () => {
    const saved = text('one dan', 'two', 'three');
    const vault = await under({ ...held, [plan]: edit }, () => [[plan, saved]]);
    vault.failCopies = true;
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [plan] });
    expect(both(vault, plan)).toEqual([edit, edit]);
    vault.failCopies = false;
    await vault.run();
    expect(vault.server[plan]).toBe(text('one dan', 'two', 'three', 'jarvis'));
  });

  it('keeps a save the Git screening refuses out of Git and listed', async () => {
    const vault = await under({ ...held, [plan]: edit }, () => [[plan, 'synthetic-sensitive\n']]);
    expect((await vault.run()).status).toMatchObject({ reason: 'secret-match', conflictPaths: [plan] });
    expect(both(vault, plan)).toEqual([edit, edit]);
  });

  it('lists nothing once the save is already part of what Jarvis wrote', async () => {
    const both3 = text('ONE', 'two', 'THREE');
    const vault = await under({ ...held, [plan]: both3 }, () => [[plan, text('ONE', 'two', 'three')]]);
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', conflictPaths: [] });
    expect(both(vault, plan)).toEqual([both3, both3]);
  });

  it.each([false, true])('keeps the save before a deletion listed and never puts it back (logged: %s)', async logged => {
    const vault = await world();
    await vault.seed({ disk: held, git: deleted(), base: held });
    if (logged) vault.uploadLog = [`Push: ${gone} (updated)`, `Push: ${gone} (deleted)`];
    vault.failUpload = 'lose-ack';
    vault.onUpload = async () => { vault.save(gone, 'typed\n'); vault.save(gone, null); };
    await vault.run();
    delete vault.failUpload;
    delete vault.onUpload;
    vault.uploadLog = [];
    for (let run = 0; run < 3; run++) {
      expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', conflictPaths: [gone] });
      expect(both(vault, gone)).toEqual([undefined, undefined]);
    }
    expect((await vault.lateSaves())[gone]).toMatchObject({ deletedSince: true, save: { deleted: false } });
    vault.save(gone, 'newest\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', conflictPaths: [] });
    expect(vault.git.get(gone)).toBe('newest\n');
  });

  it('never revives a held save once a deletion was seen over it', async () => {
    const vault = await under(deleted(), () => [[gone, 'typed\n']]);
    // This deletion reaches the CLI only with the next pull.
    vault.save(gone, null);
    await vault.run();
    vault.git.set(gone, 'again\n');
    await vault.run();
    vault.git.delete(gone);
    await vault.run();
    expect((await vault.run()).status).toMatchObject({ conflictPaths: [gone] });
    expect(both(vault, gone)).toEqual([undefined, undefined]);
  });

  it('writes a put-off put-back after a run that could not save its state', async () => {
    const vault = await under(deleted(), () => [[gone, 'keep\n']]);
    vault.git.set('Notes/A.md', 'a\n');
    vault.failUploads = true;
    expect((await vault.run({ maxChanged: 1 })).status).toMatchObject({ outcome: 'failed' });
    vault.failUploads = false;
    for (let run = 0; run < 2; run++) await vault.run({ maxChanged: 1 });
    expect(both(vault, gone)).toEqual(['keep\n', 'keep\n']);
  });

  it('waits for the delete limit guard before putting anything back', async () => {
    const vault = await under({ ...held, [plan]: edit }, () => [[plan, common]]);
    vault.git.delete(gone);
    expect((await vault.run({ maxDeletes: 0 })).status).toMatchObject({ reason: 'guard-tripped' });
    expect(both(vault, plan)).toEqual([edit, edit]);
    await vault.run();
    expect(both(vault, plan)).toEqual([common, common]);
  });
});

describe('saves read from the CLI state before a pull', () => {
  const gone = 'Notes/Gone.md';
  type Row = { uid: number; device?: string; deleted?: boolean };

  /** What a pending delete finds in the pinned CLI's tables: one applied record per path, any number queued. */
  async function read(server: Row, pending: Row[]) {
    const root = await mkdtemp(join(tmpdir(), 'vault-mirror-test-'));
    roots.push(root);
    const workingCopy = join(root, 'working-copy');
    const directory = join(root, 'state', 'headless', 'obsidian-headless', 'sync', 'vault');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'config.json'), JSON.stringify({ vaultPath: workingCopy }));
    const database = new DatabaseSync(join(directory, 'state.db'));
    database.exec('CREATE TABLE server_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);' +
      'CREATE TABLE pending_files (uid INTEGER PRIMARY KEY, path TEXT, data TEXT NOT NULL)');
    const row = ({ uid, device = 'phone', deleted = false }: Row) =>
      JSON.stringify({ path: gone, uid, device, deleted, folder: false, hash: deleted ? '' : 'a'.repeat(64) });
    database.prepare('INSERT INTO server_files VALUES (?, ?)').run(gone, row(server));
    const queue = database.prepare('INSERT INTO pending_files VALUES (?, ?, ?)');
    for (const change of pending) queue.run(change.uid, gone, row(change));
    database.close();
    const changes = await createObsidianClient({
      configHome: join(root, 'state'), workingCopy, token: 'synthetic', timeoutMs: 1_000,
      signal: new AbortController().signal,
    }).serverChanges();
    const late = new Map<string, LateSave>();
    findLateSaves(
      { ...emptyState(), base: { [gone]: stored('keep\n') }, pendingWriteBack: { [gone]: { kind: 'delete' } } },
      new Map([[gone, { revision: 5, name: gone, heldBytes: null, heldText: null, change: null }]]),
      changes, late,
    );
    const entry = late.get(gone);
    return entry && [entry.save?.uid, entry.deletedSince ?? false];
  }
  const planned = { uid: 5 };
  const save = { uid: 6 };
  const removal = { uid: 7, deleted: true };

  it.each([
    ['save and deletion both queued', planned, [save, removal], [6, true]],
    ['save applied, deletion queued', save, [removal], [6, true]],
    ['deletion applied, save queued', removal, [save], [6, true]],
    ['a newer save over a deletion', { uid: 6, deleted: true }, [{ uid: 7 }], [7, false]],
    ['Jarvis\'s own deletion over a save', planned, [save, { ...removal, device: DEVICE_NAME }], [6, false]],
    ['only a deletion', planned, [removal], undefined],
    ['a deletion older than the change', { uid: 4, deleted: true }, [], undefined],
    ['a save older than the change', { uid: 4 }, [removal], undefined],
  ] as [string, Row, Row[], unknown][])('%s', async (_name, server, pending, expected) => {
    expect(await read(server, pending)).toEqual(expected);
  });
});

describe('changes that reach the server after the plan', () => {
  const plan = 'Notes/Plan.md';
  const gone = 'Notes/Gone.md';
  const other = 'Notes/Other.md';
  const held = { ...stable, [plan]: 'v1\n', [gone]: 'keep\n' };

  async function planned(git: Files) {
    const vault = await world();
    await vault.seed({ disk: held, git, base: held });
    return vault;
  }

  it('sends nothing when a planned note was saved again, and keeps that save next run', async () => {
    const git: Files = { ...held, [plan]: 'v1\njarvis\n' };
    delete git[gone];
    const vault = await planned(git);
    vault.afterPlan = () => {
      vault.save(plan, 'v1\n');
      vault.save(gone, 'keep\n');
    };
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'conflict', writtenBack: 0, deleted: 0, pendingWriteBack: 2,
      conflictPaths: [gone, plan],
    });
    expect(vault.uploads).toBe(0);
    delete vault.afterPlan;
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 0, deleted: 0 });
    expect([vault.server[plan], vault.git.get(plan), vault.server[gone], vault.git.get(gone)])
      .toEqual(['v1\n', 'v1\n', 'keep\n', 'keep\n']);
  });

  it('sends nothing when a name an upload would change arrives', async () => {
    const vault = await planned({ ...held, [plan]: 'v1\njarvis\n' });
    vault.afterPlan = () => vault.save(decomposed, 'phone\n');
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'upload-paused', conflictPaths: [decomposed], pendingWriteBack: 1,
    });
    expect([vault.uploads, vault.server[plan], vault.server[decomposed]]).toEqual([0, 'v1\n', 'phone\n']);
  });

  it('uploads as planned when only other notes changed', async () => {
    const vault = await planned({ ...held, [plan]: 'v1\njarvis\n' });
    vault.afterPlan = () => vault.save(other, 'dan\n');
    vault.uploadLog = [`Push: ${other} (updated)`, `Uploading file ${plan}`, `Upload complete ${plan}`];
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1, conflictPaths: [] });
    expect([vault.server[plan], vault.server[other]]).toEqual(['v1\njarvis\n', 'dan\n']);
  });

  it.each([
    ['another device saved a planned note during it', [`Push: ${plan} (updated)`, `Rejected server change ${plan}`], plan],
    ['another device saved a note it deleted', [`Deleting remote file ${gone}`, `Push: ${gone} (updated)`], gone],
    ['the CLI removed an unplanned name', [`Deleting remote file ${decomposed}`], decomposed],
    ['the CLI wrote an unplanned note', [`Uploading file ${other}`], other],
    ['the CLI removed a folder', ['Deleting remote folder Notes/Sub'], 'Notes/Sub'],
  ])('does not report success when, during an upload, %s', async (_name, lines, listed) => {
    const git: Files = { ...held, [plan]: 'v1\njarvis\n' };
    delete git[gone];
    const vault = await planned(git);
    vault.uploadLog = [`Deleting remote file ${gone}`, `Uploading file ${plan}`, ...lines];
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'conflict', writtenBack: 1, deleted: 1, conflictPaths: [listed],
    });
  });

  it.each(['upload-failed', 'timeout'] as const)('keeps a known conflict when the upload then ends in %s', async reason => {
    const vault = await planned({ ...held, [plan]: 'v1\njarvis\n' });
    // Reported by the CLI, but with no record of the save left to put back.
    vault.uploadLog = [`Uploading file ${plan}`, `Push: ${plan} (updated)`];
    vault.failUpload = 'lose-ack';
    vault.uploadError = reason;
    expect((await vault.run()).status).toMatchObject({
      outcome: 'failed', reason, writtenBack: 0, pendingWriteBack: 1, conflicts: 1, conflictPaths: [plan],
    });
    expect(JSON.stringify(vault.logs)).not.toContain('Plan');
    delete vault.failUpload;
    vault.uploadLog = [];
    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'conflict', pendingWriteBack: 0, conflictPaths: [plan],
    });
  });

  it('lists nothing when an upload fails without another device saving', async () => {
    const vault = await planned({ ...held, [plan]: 'v1\njarvis\n' });
    vault.uploadLog = [`Uploading file ${plan}`];
    vault.failUpload = 'lose-ack';
    expect((await vault.run()).status).toMatchObject({
      outcome: 'failed', reason: 'upload-failed', pendingWriteBack: 1, conflicts: 0, conflictPaths: [],
    });
    delete vault.failUpload;
    expect((await vault.run()).status).toMatchObject({ pendingWriteBack: 0, conflictPaths: [] });
    expect(vault.server[plan]).toBe('v1\njarvis\n');
  });

  it('keeps a note the CLI reported as replaced listed until Obsidian saves it again', async () => {
    const vault = await planned({ ...held, [plan]: 'v1\njarvis\n' });
    vault.uploadLog = [`Push: ${plan} (updated)`, `Rejected server change ${plan}`, `Uploading file ${plan}`];
    await vault.run();
    vault.uploadLog = [];
    for (let run = 0; run < 2; run++) {
      expect((await vault.run()).status).toMatchObject({
        outcome: 'needs-attention', reason: 'conflict', conflicts: 1, conflictPaths: [plan],
      });
    }
    vault.save(plan, 'v1\njarvis\ndan\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', conflictPaths: [] });
    expect(vault.git.get(plan)).toBe('v1\njarvis\ndan\n');
  });

  it('does not list a save the CLI merged into its upload', async () => {
    const vault = await planned({ ...held, [plan]: 'v1\njarvis\n' });
    vault.uploadLog = [`Push: ${plan} (updated)`, `Merge successful ${plan}`, `Uploading file ${plan}`];
    await vault.run();
    vault.uploadLog = [];
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok-noop', conflictPaths: [] });
  });

  it('accepts its own writes, folders and a deletion both sides made', async () => {
    const git: Files = { ...held, 'Notes/New/deep.md': 'deep\n' };
    delete git[gone];
    const vault = await planned(git);
    vault.uploadLog = [
      `Deleting remote file ${gone}`, `Push: ${gone} (deleted)`, 'Uploading Notes/New',
      'Uploading file Notes/New/deep.md', 'Push: Notes (updated)', 'Fully synced',
    ];
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1, deleted: 1, conflictPaths: [] });
  });
});

describe('an upload changes only what the run planned', () => {
  it('retries what an older release left undelivered only within the limits', async () => {
    const vault = await world();
    const base = { ...stable, 'Notes/Plan.md': 'v1\n', 'Notes/Gone.md': 'keep\n' };
    const applied = { ...stable, 'Notes/Plan.md': 'v1\njarvis\n' };
    await vault.seed({
      disk: applied, git: { ...applied, 'Notes/stable-1.md': 'update\n' }, base, server: base,
      pending: { 'Notes/Plan.md': write('v1\njarvis\n'), 'Notes/Gone.md': { kind: 'delete' } },
    });
    expect((await vault.run({ maxDeletes: 0 })).status).toMatchObject({
      outcome: 'needs-attention', reason: 'guard-tripped',
    });
    expect(vault.server).toEqual(base);

    expect((await vault.run({ maxChanged: 1 })).status).toMatchObject({ deleted: 1, writtenBack: 0 });
    expect(vault.server).toEqual({ ...stable, 'Notes/Plan.md': 'v1\n' });

    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 2, pendingWriteBack: 0 });
    expect(vault.server).toEqual({ ...applied, 'Notes/stable-1.md': 'update\n' });
  });

  it('holds back a difference the run did not plan and keeps the runner copy', async () => {
    const vault = await world();
    const believed = { ...stable, 'Notes/Plan.md': 'v1\njarvis\n', 'Notes/Draft.md': 'never created\n' };
    const server = { ...stable, 'Notes/Plan.md': 'v1\n', 'Notes/Gone.md': 'keep\n' };
    const git = { ...believed, 'Notes/stable-1.md': 'update\n' };
    await vault.seed({ disk: believed, git, base: believed, server });

    expect((await vault.run()).status).toMatchObject({
      outcome: 'needs-attention', reason: 'conflict', writtenBack: 1,
    });
    expect(vault.server).toEqual({ ...server, 'Notes/stable-1.md': 'update\n' });
    expect(vault.git).toEqual(new Map(Object.entries(git)));
    expect((await vault.saved()).disk).toEqual({ ...believed, 'Notes/stable-1.md': 'update\n' });
  });

  it('keeps a server folder the state archive cannot restore', async () => {
    const vault = await world();
    await vault.seed({ disk: stable, git: { ...stable, 'Notes/stable-1.md': 'update\n' }, base: stable });
    vault.folders = ['Notes', 'Notes/Empty'];
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', writtenBack: 1 });
    expect(vault.folders).toEqual(['Notes', 'Notes/Empty']);
  });

});

describe('uploads pause while one would change a name', () => {
  const nbsp = 'Notes/a\u00a0b.md';

  /** Renames on Obsidian's server, as another device would. */
  const rename = (vault: World, from: string, to: string): void => {
    const text = vault.server[from]!;
    delete vault.server[from];
    vault.save(to, text);
  };

  it.each([
    ['a decomposed note', decomposed, composed],
    ['a non-breaking space', nbsp, 'Notes/a b.md'],
    ['a decomposed folder', 'Notes/Cafe\u0301/only.md', 'Notes/Caf\u00e9/only.md'],
    ['a hidden folder', 'Notes/.keep/x.md', 'Notes/kept/x.md'],
  ])('holds an unrelated update for %s, keeps downloading, then resumes', async (_name, held, renamed) => {
    const vault = await world();
    const disk = { ...stable, [held]: 'held\n' };
    await vault.seed({ disk, git: { ...disk, 'Notes/stable-1.md': 'jarvis\n' }, base: disk });
    vault.onPull = async workingCopy => { await put(workingCopy, 'Notes/stable-2.md', 'phone\n'); };

    const paused = (await vault.run()).status;
    expect(paused).toMatchObject({
      outcome: 'needs-attention', reason: 'upload-paused', pushed: 1, writtenBack: 0, pendingWriteBack: 1,
    });
    expect(paused.conflictPaths.length).toBeGreaterThan(0);
    expect(vault.uploads).toBe(0);
    expect(vault.server[held]).toBe('held\n');
    expect(vault.git.get('Notes/stable-2.md')).toBe('phone\n');
    expect(vault.git.get('Notes/stable-1.md')).toBe('jarvis\n');

    delete vault.onPull;
    rename(vault, held, renamed);
    expect((await vault.run()).status).toMatchObject({ writtenBack: 1, pendingWriteBack: 0 });
    expect(vault.server['Notes/stable-1.md']).toBe('jarvis\n');
    expect(vault.server[renamed]).toBe('held\n');
    expect(vault.server[held]).toBeUndefined();
  });

  it('pauses nothing when the only such name is the note being deleted', async () => {
    const vault = await world();
    const disk = { ...stable, [nbsp]: 'bye\n' };
    await vault.seed({ disk, git: stable, base: disk });
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', deleted: 1 });
    expect(vault.server[nbsp]).toBeUndefined();
  });

  it('pauses a new note whose name the upload would change', async () => {
    const vault = await world();
    await vault.seed({ disk: stable, git: { ...stable, [nbsp]: 'new\n' }, base: stable });
    expect((await vault.run()).status).toMatchObject({ reason: 'upload-paused', conflictPaths: [nbsp] });
    expect(vault.uploads).toBe(0);
    expect(Object.keys(vault.server)).not.toContain('Notes/a b.md');
  });

  it('keeps two server spellings apart until one goes, then resumes', async () => {
    // Either both spellings reached the working copy, or an earlier pull merged them into one file.
    const copies: Files[] = [
      { [composed]: 'composed\n', [decomposed]: 'decomposed\n' },
      { [decomposed]: 'composed\n' },
    ];
    for (const copy of copies) {
      const vault = await world();
      const git = { ...stable, 'Notes/stable-1.md': 'update\n' };
      await vault.seed({
        disk: { ...stable, ...copy }, git, base: stable,
        server: { ...stable, [composed]: 'composed\n', [decomposed]: 'decomposed\n' },
      });
      expect((await vault.run()).status).toMatchObject({
        reason: 'upload-paused', skipped: 1, pushed: 0, conflictPaths: expect.arrayContaining([decomposed]),
      });
      expect(vault.uploads).toBe(0);
      expect(vault.git).toEqual(new Map(Object.entries(git)));
      expect((await vault.saved()).disk).toEqual({ ...stable, ...copy });

      delete vault.server[decomposed];
      expect((await vault.run()).status).toMatchObject({ writtenBack: 1, pushed: 1 });
      expect(vault.server[composed]).toBe('composed\n');
      expect(vault.git.get(composed)).toBe('composed\n');
      expect(Object.keys((await vault.saved()).disk)).not.toContain(decomposed);
    }
  });

  it('applies a delete the pull missed', async () => {
    const vault = await world();
    const disk = { ...stable, [decomposed]: 'bye\n' };
    await vault.seed({ disk, git: { ...stable, [composed]: 'bye\n' }, base: disk });
    vault.missedByPull = (path, text) => text === undefined && path === decomposed;
    delete vault.server[decomposed];
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', deleted: 1 });
    expect(identity(vault.git.keys(), composed)).toEqual([]);
    expect(identity(Object.keys((await vault.saved()).disk), composed)).toEqual([]);
  });

  it('keeps the older text in Git while a copy the server dropped is left over', async () => {
    const vault = await world();
    // An upload re-spelled a name that arrived during it: the server has only the late text.
    await vault.seed({
      disk: { ...stable, [composed]: 'older\n', [decomposed]: 'late\n' },
      git: { ...stable, [composed]: 'older\n' }, base: { ...stable, [composed]: 'older\n' },
      server: { ...stable, [composed]: 'late\n' },
    });
    expect((await vault.run()).status).toMatchObject({ outcome: 'needs-attention', skipped: 1, pushed: 0 });
    expect(vault.git.get(composed)).toBe('older\n');

    vault.save(composed, 'saved again\n');
    expect((await vault.run()).status).toMatchObject({ outcome: 'ok', pushed: 1 });
    expect(vault.git.get(composed)).toBe('saved again\n');
  });

  it('saves nothing when it cannot repair the copy, so the change is pulled again', async () => {
    const vault = await world();
    await vault.seed({ disk: stable, git: stable, base: stable });
    vault.save(decomposed, 'phone\n');
    vault.missedByPull = path => path === decomposed;
    vault.failCopies = true;
    const archive = vault.archive;
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', reason: 'pull-failed', pushed: 0 });
    expect(vault.archive).toBe(archive);
  });
});

describe('run history', () => {
  it.each([
    ['the first status write', 1],
    ['both status writes', 2],
  ])('keeps saved work and an honest history when %s fails', async (_name, failures) => {
    const vault = await world();
    await vault.seed({
      disk: { ...stable, 'Notes/Mine.md': 'edited\n', 'Notes/Gone.md': 'gone\n' },
      git: { ...stable, 'Notes/Mine.md': 'old\n', 'Notes/Theirs.md': 'theirs\n' },
      base: { ...stable, 'Notes/Mine.md': 'old\n', 'Notes/Gone.md': 'gone\n' },
      pending: { 'Notes/Gone.md': { kind: 'delete' } },
      failures: 3,
    });
    const pullFails = async () => { throw new ObCommandError('pull-failed'); };
    vault.onPull = pullFails;
    expect((await vault.run()).status).toMatchObject({ outcome: 'failed', consecutiveFailures: 4 });

    delete vault.onPull;
    vault.failStatusWrites = failures;
    const result = await vault.run();
    expect(result.exitCode).toBe(1);
    expect(result.status).toMatchObject({
      outcome: 'failed', reason: 'unexpected', consecutiveFailures: 1,
      pushed: 1, writtenBack: 1, deleted: 1, pendingWriteBack: 0,
    });
    const succeededAt = result.status.lastSuccessAt;
    expect(succeededAt).not.toBeNull();
    // A failed second write leaves the earlier status published.
    expect(vault.status?.consecutiveFailures).toBe(failures === 1 ? 1 : 4);
    const changes = vault.treeChanges.length;
    const uploads = vault.uploads;

    vault.onPull = pullFails;
    expect((await vault.run()).status).toMatchObject({
      consecutiveFailures: failures === 1 ? 2 : 1, lastSuccessAt: succeededAt,
    });
    delete vault.onPull;
    expect((await vault.run()).status).toMatchObject({
      outcome: 'ok-noop', consecutiveFailures: 0, pushed: 0, writtenBack: 0, deleted: 0,
    });
    expect(vault.treeChanges).toHaveLength(changes);
    expect(vault.uploads).toBe(uploads);
    expect(vault.git.get('Notes/Mine.md')).toBe('edited\n');
    const saved = await vault.saved();
    expect(saved.disk['Notes/Theirs.md']).toBe('theirs\n');
    expect(saved.disk['Notes/Gone.md']).toBeUndefined();
  });

  it.each([
    ['final lease renewal', (vault: World) => { vault.onTree = () => { vault.loseLease = true; }; }],
    ['both archive writes', (vault: World) => { vault.failUploads = true; }],
  ])('keeps the failure streak and last success when the %s fails', async (_name, breakSave) => {
    const vault = await world();
    const earlier = '2026-01-01T00:00:00.000Z';
    await vault.seed({ disk: stable, git: stable, base: stable, failures: 3, lastSuccessAt: earlier });
    breakSave(vault);
    expect((await vault.run()).status).toMatchObject({
      outcome: 'failed', consecutiveFailures: 4, lastSuccessAt: earlier,
    });
    vault.busy = true;
    expect((await vault.run()).status).toMatchObject({
      outcome: 'skipped-busy', consecutiveFailures: 4, lastSuccessAt: earlier,
    });
    vault.busy = false;
    vault.failVerify = true;
    expect((await vault.run()).status).toMatchObject({ consecutiveFailures: 5, lastSuccessAt: earlier });

    vault.failVerify = vault.failUploads = vault.loseLease = false;
    delete vault.onTree;
    const recovered = (await vault.run()).status;
    expect(recovered).toMatchObject({ outcome: 'ok-noop', consecutiveFailures: 0 });
    expect(recovered.lastSuccessAt).not.toBe(earlier);
  });
});
