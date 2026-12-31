import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { vaultMirrorStatusSchema } from '@jarvis/contracts';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { isApprovedPath, planReconcile } from '../engine/index.js';
import { contentHash, contentSize, foldersOf, isSafePath, normalizePath, spellingsByIdentity } from '../engine/normalize.js';
import type { Action, FileRecord, GuardReason, Plan, ReconcileInput } from '../engine/types.js';
import { GitHubMirrorError } from './github.js';
import { mergeThreeWay } from './merge.js';
import { ObCommandError } from './obsidian.js';
import { checksum, decodeState, emptyState, encodeState, mapBaseRecords, recordForState, type MirrorState, type PendingWrite, type StoredFile } from './state.js';
import { StateCorruptError } from './storage.js';
import { holdUnplanned, serverByName } from './upload-scope.js';
import { cliName, followServer, namesAtRisk } from './names.js';
import { changedSince, replacedSaves, uploadSurprises } from './upload-check.js';
import { gitText, preferSaved, readUploads, recordEarlierPending, savedAgain, serverCopies, writeUploads, type UploadRecord } from './upload-record.js';
import { findLateSaves, judgeLateSave, latestChanges, restoredText, savedText, type LateSave } from './late-saves.js';
import { emptyCounts, isMirrorReason, MAX_ARCHIVE_BYTES, OVERALL_RUN_MS, type GitHubSnapshot, type MirrorReason, type RunDependencies, type RunOptions, type RunResult, type StateLease } from './types.js';
import { deleteWorkspaceFile, restoreWorkspace, restoreWorkspaceFile, samePaths, snapshotWorkspace, workspaceDiff, writeWorkspaceFile, type WorkspaceSnapshot } from './workspace.js';
import type { ValidatedPolicy } from '../engine/policy.js';

class RunFailure extends Error {
  constructor(readonly reason: MirrorReason, readonly outcome: 'failed' | 'needs-attention' = 'failed') {
    super('Vault mirror run failed');
  }
}

function stored(text: string, record: FileRecord): StoredFile {
  return recordForState(text, record);
}

function pendingAction(action: Action): PendingWrite | undefined {
  if (action.kind === 'createOnO' || action.kind === 'updateOnO') {
    return { kind: 'write', file: stored(action.text, action.record) };
  }
  if (action.kind === 'deleteOnO') return { kind: 'delete' };
  return undefined;
}

function obActions(actions: readonly Action[]): Action[] {
  return actions.filter(action =>
    action.kind === 'createOnO' || action.kind === 'updateOnO' || action.kind === 'deleteOnO');
}

function githubActions(actions: readonly Action[]): Action[] {
  return actions.filter(action =>
    action.kind === 'createOnG' || action.kind === 'updateOnG' || action.kind === 'deleteOnG');
}

function actionPaths(actions: readonly Action[]): Set<string> {
  return new Set(actions.map(action => action.path));
}

function applyBaseActions(state: MirrorState, actions: readonly Action[]): void {
  for (const action of actions) {
    if (action.kind === 'recordBase' && !state.pendingWriteBack[action.path]) {
      state.base[action.path] = stored(action.text, action.record);
      delete state.conflictFirstSeenAt[action.path];
    } else if (action.kind === 'forgetBase' && !state.pendingWriteBack[action.path]) {
      delete state.base[action.path];
      delete state.conflictFirstSeenAt[action.path];
    }
  }
}

function syncConflictState(state: MirrorState, plan: Plan): string[] {
  const conflictRows = plan.skipped.filter(item => item.reason === 'conflict');
  const conflicts = new Set(conflictRows.map(item => item.path));
  for (const path of Object.keys(state.conflictFirstSeenAt)) {
    if (!conflicts.has(path)) delete state.conflictFirstSeenAt[path];
  }
  for (const item of conflictRows) {
    if (item.conflictFirstSeenAt !== undefined) state.conflictFirstSeenAt[item.path] = item.conflictFirstSeenAt;
  }
  return [...conflicts].filter(path => path.length <= 1024).slice(0, 10);
}

function statusReason(plan: Plan): MirrorReason | undefined {
  if (plan.reason === 'guard-tripped') return 'guard-tripped';
  if (plan.reason === 'conflict') return 'conflict';
  if (plan.reason === 'secret-match') return 'secret-match';
  return undefined;
}

function reasonFor(error: unknown, signal: AbortSignal, leaseLost: boolean): MirrorReason {
  if (error instanceof RunFailure) return error.reason;
  if (error instanceof ObCommandError) return error.reason;
  if (error instanceof GitHubMirrorError) return error.reason;
  if (error instanceof StateCorruptError) return 'state-corrupt';
  if (leaseLost) return 'unexpected';
  if (signal.aborted) return 'timeout';
  if (error && typeof error === 'object') {
    const details = error as { name?: unknown; code?: unknown; statusCode?: unknown };
    if (details.name === 'TimeoutError' || details.name === 'AbortError' ||
      details.code === 'ETIMEDOUT' || details.statusCode === 408) return 'timeout';
  }
  if (error instanceof Error && isMirrorReason(error.message)) return error.message;
  return 'unexpected';
}

function parseNow(now: number): string {
  return new Date(now).toISOString();
}

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

const textRecord = (text: string): FileRecord =>
  ({ hash: contentHash(text), size: contentSize(text), mode: '100644' });

/** Git's snapshot with these notes' text replaced, for planning. */
function withTexts(snapshot: GitHubSnapshot, texts: ReadonlyMap<string, string>): GitHubSnapshot {
  const files = new Map(snapshot.files);
  const paths = [...snapshot.paths];
  for (const [path, text] of texts) {
    const spelled = paths.find(other => normalizePath(other) === path) ?? path;
    if (!paths.includes(spelled)) paths.push(spelled);
    files.set(spelled, { sha: files.get(spelled)?.sha ?? '', ...textRecord(text), text });
  }
  return { ...snapshot, files, paths };
}

/** The server's file hashes by note identity. */
async function serverNotes(obsidian: ReturnType<RunDependencies['createObsidian']>): Promise<Map<string, string>> {
  return new Map([...serverByName(await obsidian.serverFiles())].map(([name, { hash }]) => [name, hash]));
}

/**
 * Approved notes whose working copy differs from what Obsidian's server last reported: only the runner writes the
 * working copy, so the server never received that change. A name held twice on either side always differs.
 * Limited to the types the CLI always syncs.
 */
function unconfirmedNotes(
  copy: WorkspaceSnapshot,
  server: ReadonlyMap<string, string>,
  policy: ValidatedPolicy,
  serverCollisions: ReadonlySet<string>,
): Set<string> {
  const local = new Map<string, string>();
  const doubled = new Set(serverCollisions);
  for (const [path, bytes] of copy.bytes) {
    const name = normalizePath(path);
    if (local.has(name)) doubled.add(name);
    local.set(name, sha256(bytes));
  }
  return new Set([...local.keys(), ...server.keys()].filter(path => /\.(?:md|canvas|base)$/iu.test(path) &&
    isApprovedPath(policy, path) && (doubled.has(path) || local.get(path) !== server.get(path))));
}

/**
 * Puts back what Obsidian still holds for writes its server never confirmed, so that later runs compare and retry
 * against Obsidian's content. A confirmed write, or a newer server version, is left alone.
 */
async function restoreUndelivered(
  workingCopy: string,
  before: WorkspaceSnapshot,
  writes: readonly Action[],
  obsidian: ReturnType<RunDependencies['createObsidian']>,
): Promise<void> {
  // Without the server's record nothing counts as delivered; the next pull brings down whatever did land.
  const server = await serverNotes(obsidian).catch(() => undefined);
  const spellings = spellingsByIdentity(before.bytes.keys());
  const present = spellingsByIdentity((await snapshotWorkspace(workingCopy)).bytes.keys());
  for (const action of writes) {
    const spelled = spellings.get(action.path)?.[0];
    const prior = spelled === undefined ? undefined : before.bytes.get(spelled);
    if (server && server.get(action.path) !== (prior && sha256(prior))) continue;
    if (prior) await restoreWorkspaceFile(workingCopy, spelled!, prior);
    else if (present.has(action.path)) await deleteWorkspaceFile(workingCopy, action.path);
  }
}

/**
 * An earlier release could leave a write in the working copy that the server never took. While the server still
 * holds the base, undo it, so the pending entry is planned and capped like any other retry.
 */
async function undoUndelivered(
  workingCopy: string,
  state: MirrorState,
  copy: WorkspaceSnapshot,
  server: ReadonlyMap<string, string>,
  unconfirmed: ReadonlySet<string>,
): Promise<void> {
  const spellings = spellingsByIdentity(copy.bytes.keys());
  for (const path of unconfirmed) {
    if (!state.pendingWriteBack[path]) continue;
    const text = state.base[path]?.text;
    const remote = server.get(path);
    if (text === undefined) {
      if (remote === undefined) await deleteWorkspaceFile(workingCopy, path);
      continue;
    }
    const held = [text, text.replaceAll('\n', '\r\n')].find(variant => sha256(variant) === remote);
    if (held !== undefined) {
      await restoreWorkspaceFile(workingCopy, spellings.get(path)?.[0] ?? path, Buffer.from(held));
    }
  }
}

async function planWithReaders(
  state: MirrorState,
  writeBack: RunOptions['config']['writeBack'],
  limits: { maxChanged: number; maxDeletes: number },
  policy: ValidatedPolicy,
  ours: WorkspaceSnapshot,
  github: Awaited<ReturnType<ReturnType<RunDependencies['createGitHub']>['snapshot']>>,
  now: number,
  serverCollisions: ReadonlySet<string>,
): Promise<Plan> {
  const input: ReconcileInput = {
    policy,
    writeBack,
    limits,
    now,
    serverCollisions,
    baseFreshlyInitialized: !state.initialized,
    O: new Map([...ours.files].map(([path, file]) => [path, file.record])),
    G: github.files,
    B: mapBaseRecords(state),
    occupiedPaths: github.paths,
    folders: { O: ours.folders, G: foldersOf(github.paths) },
    pending: new Map(Object.entries(state.pendingWriteBack).map(([path, pending]) => [path, pending.kind === 'write'
      ? { hash: pending.file.hash, size: pending.file.size, mode: pending.file.mode }
      : undefined])),
    conflictFirstSeenAt: new Map(Object.entries(state.conflictFirstSeenAt)),
    readContent(side, path) {
      if (side === 'O') {
        const text = ours.files.get(path)?.text;
        if (text === undefined) throw new Error('content-unavailable');
        return text;
      }
      if (side === 'G') {
        const file = github.files.get(path);
        if (file?.text === undefined) throw new Error('content-unavailable');
        return file.text;
      }
      const text = state.base[path]?.text;
      if (text === undefined) throw new Error('content-unavailable');
      return text;
    },
    merge: mergeThreeWay,
  };
  return planReconcile(input);
}

async function bidirectionalUpload(
  obsidian: ReturnType<RunDependencies['createObsidian']>,
  assertLease: () => Promise<void>,
  recheck: () => Promise<void>,
  onOutput: (lines: readonly string[]) => void,
): Promise<void> {
  let failure: unknown;
  try { await obsidian.sync('bidirectional', 'upload', assertLease, recheck, onOutput); }
  catch (error) { failure = error; }
  try { await obsidian.setMode('pull-only', assertLease); }
  catch (error) { failure ??= error; }
  if (failure instanceof RunFailure) throw failure;
  if (failure !== undefined) throw new RunFailure(failedUploadReason(failure));
}

function failedUploadReason(error: unknown): MirrorReason {
  return error instanceof ObCommandError ? error.reason : 'unexpected';
}

async function preflightPlanArchives(
  state: MirrorState,
  configHome: string,
  before: WorkspaceSnapshot,
  actions: readonly Action[],
  writeBack: RunOptions['config']['writeBack'],
): Promise<void> {
  const writes = obActions(actions);
  const failedState = structuredClone(state);
  for (const action of writes) {
    const pending = pendingAction(action);
    if (pending) failedState.pendingWriteBack[action.path] = pending;
  }
  applyBaseActions(failedState, actions);
  const staging = await mkdtemp(resolve(tmpdir(), 'vault-mirror-preflight-'));
  try {
    await restoreWorkspace(staging, before);
    if (writeBack === 'on') {
      for (const action of writes) {
        if (action.kind === 'createOnO' || action.kind === 'updateOnO') {
          await writeWorkspaceFile(staging, action.path, action.text);
        } else if (action.kind === 'deleteOnO') {
          await deleteWorkspaceFile(staging, action.path);
        }
      }
    }
    await encodeState(failedState, staging, configHome);
    if (writeBack !== 'on' || writes.length === 0) return;
    const successState = structuredClone(state);
    for (const action of writes) delete successState.pendingWriteBack[action.path];
    applyBaseActions(successState, actions);
    await encodeState(successState, staging, configHome);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function runMirror(options: RunOptions): Promise<RunResult> {
  const dependencies = options.dependencies;
  const now = dependencies.now ?? Date.now;
  const startedMs = now();
  const runId = dependencies.newRunId?.() ?? randomUUID();
  const startedAt = parseNow(startedMs);
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineController.abort(new Error('deadline')), OVERALL_RUN_MS);
  deadlineTimer.unref();
  const signal = AbortSignal.any([options.signal ?? new AbortController().signal, deadlineController.signal]);
  const counts = emptyCounts();
  let outcome: RunResult['status']['outcome'] = 'failed';
  let reason: MirrorReason | undefined;
  let lastSuccessAt: string | null = null;
  let consecutiveFailures = 0;
  let publishedAt: string | undefined;
  let failureCounted = false;
  let conflictPaths: string[] = [];
  let state: MirrorState | undefined;
  let stateLoaded = false;
  let stateCorrupt = false;
  let lease: StateLease | undefined;
  let workspace: Awaited<ReturnType<RunDependencies['createWorkspace']>> | undefined;
  let leaseLost = false;
  let renewTimer: NodeJS.Timeout | undefined;
  let ownedPlan: Plan | undefined;
  let unwritten: readonly string[] = [];
  let guardReasons: GuardReason[] = [];
  let changedOnGitHub = 0;
  let changedOnObsidian = 0;
  let deletedOnGitHub = 0;
  let deletedOnObsidian = 0;
  let deferredOnGitHub = 0;
  let deferredOnObsidian = 0;
  const invalidPendingPaths = new Set<string>();
  let unconfirmed = new Set<string>();
  let uploads = new Map<string, UploadRecord>();
  // Notes whose change may still reach Obsidian; before a plan exists, every recorded one.
  let waiting: ReadonlySet<string> | undefined;
  let paused: string[] = [];
  // Notes whose later save won over a Git edit made since, which only Git history now holds.
  let lost: string[] = [];
  // Planned notes another device changed after the plan, and changes an upload made without one.
  let overtaken: string[] = [];
  let late = new Map<string, LateSave>();
  // Notes whose other save this run puts back over Jarvis's write.
  let restoring: string[] = [];
  let unsaved = false;
  const skippedCount = (plan?: Plan): number => {
    const planned = new Set(plan?.skipped.map(item => normalizePath(item.path)) ?? []);
    return (plan?.counters.skipped ?? 0) +
      [...invalidPendingPaths].filter(path => !planned.has(normalizePath(path))).length;
  };
  // Unconfirmed notes are reported with conflicts: Obsidian and the runner's copy disagree. So are the names that
  // paused uploads, listed first, late saves, and Git edits a later save replaced.
  const reportConflicts = (plan: Plan): void => {
    const listed = [...paused, ...overtaken, ...restoring, ...late.keys(), ...lost];
    const others = [...new Set(listed.map(normalizePath))].filter(path => !unconfirmed.has(path)).length;
    counts.conflicts = plan.counters.conflicts + unconfirmed.size + others;
    conflictPaths = [...new Set([...listed, ...syncConflictState(state!, plan), ...unconfirmed])]
      .filter(path => path.length <= 1024).slice(0, 10);
  };
  const writeBack = (): RunOptions['config']['writeBack'] =>
    paused.length > 0 ? 'dry-run' : options.config.writeBack;
  // A note waiting both as an earlier retry and in this plan counts once.
  const waitingCount = (): number =>
    new Set([...Object.keys(state?.pendingWriteBack ?? {}), ...unwritten].map(normalizePath)).size;
  const applyPlanCounters = (plan: Plan): void => {
    counts.approved = plan.counters.approved;
    counts.skipped = skippedCount(plan);
    reportConflicts(plan);
    counts.credentialMatches = plan.counters.credentialMatches;
    unwritten = plan.unwritten;
    guardReasons = Object.keys(plan.counters.guardReasons).sort() as GuardReason[];
    changedOnGitHub = plan.counters.changedOnG;
    changedOnObsidian = plan.counters.changedOnO;
    deletedOnGitHub = plan.counters.deletedOnG;
    deletedOnObsidian = plan.counters.deletedOnO;
    deferredOnGitHub = plan.counters.deferredOnG;
    deferredOnObsidian = plan.counters.deferredOnO;
  };

  const status = (): RunResult['status'] => vaultMirrorStatusSchema.parse({
    runId,
    startedAt,
    finishedAt: parseNow(now()),
    outcome,
    ...(reason ? { reason } : {}),
    writeBack: options.config.writeBack,
    ...counts,
    ...(guardReasons.length > 0 ? { guardReasons } : {}),
    ...(changedOnGitHub > 0 || changedOnObsidian > 0 ||
        deletedOnGitHub > 0 || deletedOnObsidian > 0 ||
        deferredOnGitHub > 0 || deferredOnObsidian > 0 ? {
      changedOnGitHub,
      changedOnObsidian,
      deletedOnGitHub,
      deletedOnObsidian,
      deferredOnGitHub,
      deferredOnObsidian,
    } : {}),
    consecutiveFailures,
    lastSuccessAt,
    conflictPaths,
  });
  const log = (current: RunResult['status']): void => {
    try {
      dependencies.log?.({
        runId: current.runId,
        outcome: current.outcome,
        ...(current.reason ? { reason: current.reason } : {}),
        durationMs: Math.max(0, now() - startedMs),
        approved: current.approved,
        pushed: current.pushed,
        writtenBack: current.writtenBack,
        deleted: current.deleted,
        conflicts: current.conflicts,
        skipped: current.skipped,
        credentialMatches: current.credentialMatches,
        pendingWriteBack: current.pendingWriteBack,
        ...(current.guardReasons ? { guardReasons: current.guardReasons } : {}),
        ...(current.changedOnGitHub !== undefined ? { changedOnGitHub: current.changedOnGitHub } : {}),
        ...(current.changedOnObsidian !== undefined ? { changedOnObsidian: current.changedOnObsidian } : {}),
        ...(current.deletedOnGitHub !== undefined ? { deletedOnGitHub: current.deletedOnGitHub } : {}),
        ...(current.deletedOnObsidian !== undefined ? { deletedOnObsidian: current.deletedOnObsidian } : {}),
        ...(current.deferredOnGitHub !== undefined ? { deferredOnGitHub: current.deferredOnGitHub } : {}),
        ...(current.deferredOnObsidian !== undefined ? { deferredOnObsidian: current.deferredOnObsidian } : {}),
      });
    } catch { /* Logging cannot change the mirror result. */ }
  };
  const assertLease = async (): Promise<void> => {
    if (!lease || leaseLost || signal.aborted) {
      throw new RunFailure(leaseLost ? 'unexpected' : signal.aborted ? 'timeout' : 'unexpected');
    }
    try { await lease.renew(signal); }
    catch {
      leaseLost = true;
      throw new RunFailure('unexpected');
    }
    if (leaseLost || signal.aborted) throw new RunFailure(leaseLost ? 'unexpected' : 'timeout');
  };
  const writeState = async (): Promise<void> => {
    if (!state || !workspace || !lease) return;
    await assertLease();
    let archive: Uint8Array;
    try {
      await writeUploads(workspace.configHome, state, { records: uploads, late }, waiting);
      archive = await encodeState(state, workspace.workingCopy, workspace.configHome);
    }
    catch {
      stateCorrupt = true;
      throw new RunFailure('state-corrupt');
    }
    await lease.upload(archive, checksum(archive), signal);
  };

  try {
    try {
      const previousStatus = await dependencies.storage.readStatus();
      if (previousStatus) {
        lastSuccessAt = previousStatus.lastSuccessAt;
        consecutiveFailures = previousStatus.consecutiveFailures;
        publishedAt = previousStatus.finishedAt;
      }
    } catch { /* Status history is best-effort. */ }
    const secrets = await dependencies.readSecrets(signal);
    const github = dependencies.createGitHub(secrets.githubPrivateKey, secrets.policy);
    await github.verifyRepository(signal);
    const acquired = await dependencies.storage.acquireLease(signal);
    if (acquired.busy) {
      outcome = 'skipped-busy';
      return { status: status(), exitCode: 0 };
    }
    lease = acquired.lease;
    renewTimer = setInterval(() => {
      if (!lease || leaseLost || signal.aborted) return;
      void lease.renew(signal).catch(() => {
        leaseLost = true;
        deadlineController.abort(new Error('lease-lost'));
      });
    }, 20_000);
    renewTimer.unref();
    await assertLease();
    if (lease.archive === null) {
      state = emptyState();
    } else {
      try {
        if (lease.archive.byteLength > MAX_ARCHIVE_BYTES) throw new Error('too-large');
        workspace = await dependencies.createWorkspace(signal);
        state = await decodeState(lease.archive, workspace.workingCopy, workspace.configHome);
        // Loaded with the state, so that any later save carries the records on.
        ({ records: uploads, late } = await readUploads(workspace.configHome, state));
      } catch {
        stateCorrupt = true;
        throw new RunFailure('state-corrupt');
      }
    }
    stateLoaded = true;
    for (const path of Object.keys(state.pendingWriteBack)) {
      if (!isSafePath(path)) {
        delete state.pendingWriteBack[path];
        invalidPendingPaths.add(path);
      }
    }
    counts.skipped = invalidPendingPaths.size;
    // A success saved after the last published status ended its failure streak, even if that report was lost.
    const unreported = publishedAt !== undefined && state.lastSuccessAt !== null &&
      Date.parse(state.lastSuccessAt) > Date.parse(publishedAt);
    consecutiveFailures = unreported
      ? state.consecutiveFailures
      : Math.max(consecutiveFailures, state.consecutiveFailures);
    if (state.lastSuccessAt && (!lastSuccessAt || Date.parse(state.lastSuccessAt) > Date.parse(lastSuccessAt))) {
      lastSuccessAt = state.lastSuccessAt;
    }
    state.lastSuccessAt = lastSuccessAt;
    state.consecutiveFailures = consecutiveFailures;
    workspace ??= await dependencies.createWorkspace(signal);
    const obsidian = dependencies.createObsidian({
      token: secrets.obsidianToken,
      ...(secrets.vaultPassword === undefined ? {} : { password: secrets.vaultPassword }),
      workingCopy: workspace.workingCopy,
      configHome: workspace.configHome,
      signal,
      remainingMs: () => Math.max(0, OVERALL_RUN_MS - (now() - startedMs)),
      excludedFolders: secrets.policy.syncExcludedFolders,
    });
    if (!state.setupComplete) {
      try { await obsidian.setup(secrets.vaultName, assertLease); }
      catch (error) {
        if (error instanceof ObCommandError) throw new RunFailure(error.reason);
        throw error;
      }
      state.setupComplete = true;
    }
    // The server record before this pull, to tell which changes the pull failed to apply.
    const previous = await obsidian.serverFiles().catch(() => undefined);
    const previousRevisions = previous && await obsidian.serverRevisions().catch(() => undefined);
    // Read before the pull discards it: saves under an unconfirmed upload, and what was already deleted.
    const unpulled = Object.keys(state.pendingWriteBack).length > 0 ? await obsidian.serverChanges() : [];
    if (previous && previousRevisions) {
      recordEarlierPending(state, uploads, previous, previousRevisions,
        await snapshotWorkspace(workspace.workingCopy), unpulled);
    }
    findLateSaves(state, uploads, unpulled, late);
    try { await obsidian.sync('pull-only', 'pull', assertLease); }
    catch (error) {
      if (error instanceof ObCommandError) throw new RunFailure(error.reason);
      throw error;
    }
    try {
      await followServer({
        workingCopy: workspace.workingCopy, obsidian, previous: previous ?? new Map(),
        excluded: secrets.policy.syncExcludedFolders, beforeWrite: assertLease,
      });
    } catch (error) {
      // The next run must pull these changes again, so this run's state is not saved.
      unsaved = true;
      throw error;
    }
    try { await encodeState(state, workspace.workingCopy, workspace.configHome); }
    catch {
      stateCorrupt = true;
      throw new RunFailure('state-corrupt');
    }
    const limits = { maxChanged: options.config.maxChanged, maxDeletes: options.config.maxDeletes };
    const held = await obsidian.serverFiles();
    const serverFiles = [...held.keys()];
    const serverFolders = await obsidian.serverFolders();
    // Names the server holds twice, as the CLI compares them, are collisions: neither is written anywhere.
    const byCliName = new Map<string, string[]>();
    for (const path of serverFiles) byCliName.set(cliName(path), [...byCliName.get(cliName(path)) ?? [], path]);
    const collisions = new Set([...byCliName.values()].filter(held => held.length > 1).flat().map(normalizePath));
    const server = await serverNotes(obsidian);
    if (options.config.writeBack === 'on') {
      const pulled = await snapshotWorkspace(workspace.workingCopy);
      await undoUndelivered(workspace.workingCopy, state, pulled, server,
        new Set([...unconfirmedNotes(pulled, server, secrets.policy, collisions)].filter(path => !collisions.has(path))));
    }
    const before = await snapshotWorkspace(workspace.workingCopy);
    unconfirmed = unconfirmedNotes(before, server, secrets.policy, collisions);
    const revisions = await obsidian.serverRevisions();
    const copies = serverCopies(held, revisions, before);
    const beforeText = new Map([...before.files].map(([path, file]) => [normalizePath(path), file.text]));
    const changes = latestChanges(await obsidian.serverChanges());
    // A listed note whose other save can be read goes back over Jarvis's write.
    const saves = new Map<string, string>();
    for (const [path, entry] of late) {
      const verdict = judgeLateSave(entry, changes.get(path));
      if (verdict === 'settled') late.delete(path);
      else if (verdict === 'deleted-since') late.set(path, { ...entry, deletedSince: true });
      else if (verdict === 'restore' && !collisions.has(path)) {
        const text = await savedText(entry, obsidian, assertLease);
        if (text === undefined) continue;
        // Saved with the very text Jarvis sent, so nothing was lost.
        if (entry.sent !== null && contentHash(text) === contentHash(entry.sent)) late.delete(path);
        else saves.set(path, text);
      }
    }
    const githubSnapshot = await github.snapshot(signal);
    let kept = new Map<string, UploadRecord>();
    const recordedNow = new Set<string>();
    let restored = new Map<string, string>();
    let restoreActions: Action[] = [];
    const planFor = async (snapshot: typeof githubSnapshot): Promise<Plan> => {
      // Planned as if the later saves already won; the state follows only once the guards pass.
      kept = savedAgain(state!, uploads, copies);
      const planning = structuredClone(state!);
      preferSaved(planning, kept);
      // A restore is planned as a Git change to what Obsidian holds now, so every limit and check applies to it.
      restored = new Map([...saves].flatMap(([path, saved]) => {
        const git = gitText(snapshot, path);
        if (git === null) return [];
        const text = restoredText(late.get(path)!, saved, git);
        if (text !== beforeText.get(path)) return [[path, text] as const];
        // Obsidian already holds everything the other save added.
        saves.delete(path);
        late.delete(path);
        return [];
      }));
      preferSaved(planning, [...restored.keys()].map(path =>
        [path, { change: beforeText.get(path) ?? null }] as const));
      const source = withTexts(snapshot, restored);
      const planWith = (mode: RunOptions['config']['writeBack']): Promise<Plan> => planWithReaders(
        planning, mode, limits, secrets.policy, before, source, now(), collisions,
      );
      paused = [];
      let planned = await planWith(options.config.writeBack);
      if (obActions(planned.actions).length > 0) {
        paused = namesAtRisk({
          files: serverFiles, folders: serverFolders, excluded: secrets.policy.syncExcludedFolders,
          actions: planned.actions,
        });
        // Obsidian changes still reach Git; nothing is written to Obsidian while an upload would change a name.
        if (paused.length > 0) planned = await planWith('dry-run');
      }
      ownedPlan = planned;
      try {
        await preflightPlanArchives(planning, workspace!.configHome, before, planned.actions, writeBack());
      } catch {
        stateCorrupt = true;
        throw new RunFailure('state-corrupt', 'needs-attention');
      }
      // A Git edit that cannot be merged with the later save, or removed the note since, loses to it.
      lost = [...kept].filter(([path, record]) => planned.resolved.includes(path) ||
        record.change !== null && gitText(snapshot, path) === undefined).map(([path]) => path);
      // A restore the planner skipped is not committed and stays listed. One it only puts off goes to Git now, as the
      // CLI's record it rests on may not outlive the next upload.
      const writable = new Set([...planned.unwritten, ...obActions(planned.actions).map(action => action.path)]);
      for (const path of restored.keys()) {
        if (!writable.has(path)) restored.delete(path);
      }
      restoring = [...restored.keys()];
      restoreActions = [...restored].flatMap(([path, text]): Action[] => {
        const git = gitText(snapshot, path);
        return git === text ? [] :
          [{ kind: git === undefined ? 'createOnG' : 'updateOnG', path, text, record: textRecord(text) }];
      });
      applyPlanCounters(planned);
      // A change still waiting is recorded against the copy Obsidian held when it was first decided. Later Git edits
      // are merged from there, so the record stays while that copy does.
      for (const path of planned.unwritten) {
        const copy = copies.get(path);
        const pending = state!.pendingWriteBack[path];
        const git = gitText(snapshot, path);
        const change = pending ? pending.kind === 'write' ? pending.file.text : null
          : git === null ? undefined : git ?? null;
        if (kept.has(path) || restored.has(path) || copy === undefined || change === undefined) continue;
        const record = uploads.get(path);
        if (record?.heldBytes === copy.heldBytes && (record.name === null || record.name === copy.name)) continue;
        uploads.set(path, { ...copy, change });
        recordedNow.add(path);
      }
      waiting = new Set([...planned.unwritten, ...planned.skipped.map(item => normalizePath(item.path)), ...kept.keys()]);
      return planned;
    };
    let plan = await planFor(githubSnapshot);
    let committedGithubActions: Action[] = [];
    if (plan.verdict === 'guard-tripped') {
      outcome = 'needs-attention';
      reason = 'guard-tripped';
    } else {
      const githubChanges = [...restoreActions, ...githubActions(plan.actions)];
      if (githubChanges.length > 0) {
        try {
          await github.commit(githubSnapshot, githubChanges, signal, assertLease);
          committedGithubActions = githubChanges;
        } catch (error) {
          if (!(error instanceof GitHubMirrorError) || error.reason !== 'push-rejected') throw error;
          const retrySnapshot = await github.snapshot(signal);
          plan = await planFor(retrySnapshot);
          if (plan.verdict === 'guard-tripped') {
            outcome = 'needs-attention';
            reason = 'guard-tripped';
          } else {
            const retryChanges = [...restoreActions, ...githubActions(plan.actions)];
            if (retryChanges.length > 0) {
              await github.commit(retrySnapshot, retryChanges, signal, assertLease);
              committedGithubActions = retryChanges;
            }
          }
        }
      }
      if (outcome !== 'needs-attention') {
        // The Git commit has landed, whatever happens to the Obsidian writes.
        counts.pushed = committedGithubActions.filter(action =>
          action.kind === 'createOnG' || action.kind === 'updateOnG').length;
        counts.deleted = committedGithubActions.filter(action => action.kind === 'deleteOnG').length;
        const writesToObsidian = obActions(plan.actions);
        // A later save the plan could not act on yet is decided, and reported, again next run.
        const later = new Set([...plan.deferred, ...plan.skipped.map(item => item.path)]);
        const applied = [...kept].filter(([path]) => !later.has(path));
        preferSaved(state, applied);
        for (const [path] of applied) uploads.delete(path);
        // Jarvis's write is now the base, and the restore an ordinary Git change on its way to Obsidian.
        for (const [path, text] of restored) {
          preferSaved(state, [[path, { change: beforeText.get(path) ?? null }]]);
          late.delete(path);
          const copy = copies.get(path);
          if (copy && plan.unwritten.includes(path)) uploads.set(path, { ...copy, change: text });
          else uploads.delete(path);
        }
        // A merge committed while Obsidian waits is part of the change decided this run.
        for (const action of committedGithubActions) {
          const record = uploads.get(action.path);
          if (record && recordedNow.has(action.path) && !state.pendingWriteBack[action.path]) {
            uploads.set(action.path, { ...record, change: 'text' in action ? action.text : null });
          }
        }
        if (writeBack() === 'on') {
          // The guards passed. Retries Obsidian already holds are settled, and the plan replaces or
          // supersedes every other one it does not leave waiting. Unconfirmed notes stay pending.
          const settled = plan.settled.filter(action => !unconfirmed.has(action.path));
          for (const action of settled) delete state.pendingWriteBack[action.path];
          applyBaseActions(state, settled);
          const stillOpen = new Set([...plan.unwritten, ...plan.skipped.map(item => item.path), ...unconfirmed]);
          for (const path of Object.keys(state.pendingWriteBack)) {
            if (!stillOpen.has(normalizePath(path))) delete state.pendingWriteBack[path];
          }
        }
        for (const action of writesToObsidian) {
          const pending = pendingAction(action);
          if (!pending) continue;
          state.pendingWriteBack[action.path] = pending;
          const copy = copies.get(action.path);
          const change = pending.kind === 'write' ? pending.file.text : null;
          // A new note has no server copy to record. Its last deletion is the baseline for a save made under the upload.
          uploads.set(action.path, {
            ...copy ?? { revision: changes.get(action.path)?.uid ?? 0, name: null, heldBytes: null, heldText: null },
            change,
          });
        }
        if (writeBack() === 'on' && writesToObsidian.length > 0) {
          // Saved before anything changes: a run that dies mid-upload must still know what it sent.
          await writeState();
          try {
            for (const action of writesToObsidian) {
              await assertLease();
              if (action.kind === 'createOnO' || action.kind === 'updateOnO') {
                await writeWorkspaceFile(workspace.workingCopy, action.path, action.text);
              } else if (action.kind === 'deleteOnO') {
                await deleteWorkspaceFile(workspace.workingCopy, action.path);
              }
            }
            await dependencies.afterWriteBack?.(workspace.workingCopy);
            const changed = workspaceDiff(before, await snapshotWorkspace(workspace.workingCopy));
            const expected = actionPaths(writesToObsidian);
            if (!samePaths(changed, expected)) {
              await restoreWorkspace(workspace.workingCopy, before);
              for (const action of writesToObsidian) delete state.pendingWriteBack[action.path];
              throw new RunFailure('guard-tripped', 'needs-attention');
            }
            const putBack = await holdUnplanned({
              workingCopy: workspace.workingCopy,
              obsidian,
              excluded: secrets.policy.syncExcludedFolders,
              planned: expected,
              beforeWrite: assertLease,
            });
            // Nothing is sent if a planned note changed on the server, or a risky name arrived, since the plan.
            const recheck = async (): Promise<void> => {
              const now = await obsidian.serverNow(assertLease);
              paused = namesAtRisk({
                files: now.files.keys(), folders: now.folders, excluded: secrets.policy.syncExcludedFolders,
                actions: writesToObsidian,
              });
              if (paused.length > 0) throw new RunFailure('upload-paused', 'needs-attention');
              overtaken = changedSince(writesToObsidian, { files: held, revisions }, now);
              if (overtaken.length > 0) throw new RunFailure('conflict', 'needs-attention');
            };
            try {
              // Checked when the upload fails too: a write may have landed before the failure.
              await bidirectionalUpload(obsidian, assertLease, recheck, log => {
                overtaken = uploadSurprises(log, writesToObsidian);
                // Listed from now on, until Obsidian saves the note again or the other save is put back.
                for (const action of replacedSaves(log, writesToObsidian)) {
                  late.set(action.path, {
                    sent: 'text' in action ? action.text : null, held: beforeText.get(action.path) ?? null,
                  });
                }
              });
              const uploaded = await snapshotWorkspace(workspace.workingCopy);
              const confirmed = spellingsByIdentity(uploaded.files.keys());
              const delivered = await serverNotes(obsidian);
              if (writesToObsidian.some(action => {
                  const spellings = confirmed.get(action.path) ?? [];
                  const remote = delivered.get(action.path);
                  if (action.kind === 'deleteOnO') return spellings.length > 0 || remote !== undefined;
                  const file = spellings.length === 1 ? uploaded.files.get(spellings[0]!) : undefined;
                  return !file || !('record' in action) || file.record.hash !== action.record.hash ||
                    remote !== sha256(action.text);
              })) throw new RunFailure('upload-failed');
            } finally {
              await putBack().catch(() => {
                // Saving a working copy that still shows the server's side would read as an Obsidian edit.
                stateCorrupt = true;
                throw new RunFailure('state-corrupt', 'needs-attention');
              });
            }
          } catch (error) {
            // A failed restore leaves the difference for the next run to report.
            await restoreUndelivered(workspace.workingCopy, before, writesToObsidian, obsidian)
              .catch(() => undefined);
            throw error;
          }
          for (const action of writesToObsidian) {
            delete state.pendingWriteBack[action.path];
            unconfirmed.delete(action.path);
          }
          reportConflicts(plan);
          counts.writtenBack = writesToObsidian.filter(action =>
            action.kind === 'createOnO' || action.kind === 'updateOnO').length;
          counts.deleted += writesToObsidian.filter(action => action.kind === 'deleteOnO').length;
        }
        applyBaseActions(state, plan.actions);
        state.initialized = true;
        const planReason = statusReason(plan);
        if (paused.length > 0) {
          outcome = 'needs-attention';
          reason = 'upload-paused';
        } else if (plan.verdict === 'needs-attention' || unconfirmed.size > 0 ||
            lost.length + overtaken.length + restoring.length + late.size > 0) {
          outcome = 'needs-attention';
          reason = planReason ??
            (unconfirmed.size > 0 || lost.length + overtaken.length + restoring.length + late.size > 0
              ? 'conflict' : undefined);
        } else {
          outcome = plan.actions.length > 0 || counts.pushed > 0 || counts.writtenBack > 0
            ? 'ok' : 'ok-noop';
          reason = undefined;
        }
      }
    }
    const succeeded = outcome === 'ok' || outcome === 'ok-noop';
    if (!succeeded) {
      state.consecutiveFailures = Math.max(state.consecutiveFailures, consecutiveFailures) + 1;
      consecutiveFailures = state.consecutiveFailures;
      failureCounted = true;
    }
    counts.pendingWriteBack = waitingCount();
    if (!succeeded) await writeState();
    else {
      // The streak and success time move only once the archive recording them is saved.
      const earlier = { lastSuccessAt: state.lastSuccessAt, consecutiveFailures: state.consecutiveFailures };
      const succeededAt = parseNow(now());
      Object.assign(state, { lastSuccessAt: succeededAt, consecutiveFailures: 0 });
      try { await writeState(); }
      catch (error) {
        Object.assign(state, earlier);
        throw error;
      }
      lastSuccessAt = succeededAt;
      consecutiveFailures = 0;
    }
  } catch (error) {
    reason = reasonFor(error, signal, leaseLost);
    outcome = error instanceof RunFailure ? error.outcome : 'failed';
    if (reason === 'guard-tripped') outcome = 'needs-attention';
    if (reason === 'state-corrupt') outcome = 'needs-attention';
    if (reason === 'auth' || reason === 'policy-missing' || reason === 'repo-not-private' ||
      reason === 'pull-failed' || reason === 'upload-failed' ||
      reason === 'push-rejected' || reason === 'timeout') outcome = 'failed';
    if (ownedPlan) {
      applyPlanCounters(ownedPlan);
    }
    counts.pendingWriteBack = waitingCount();
    if (stateLoaded && state && !stateCorrupt) {
      if (!failureCounted) {
        state.consecutiveFailures = Math.max(state.consecutiveFailures, consecutiveFailures) + 1;
        consecutiveFailures = state.consecutiveFailures;
      }
      if (!signal.aborted && !leaseLost && !unsaved) {
        try { await writeState(); }
        catch {
          reason = 'upload-failed';
          outcome = 'failed';
        }
      }
    } else if (!failureCounted && reason !== undefined) {
      consecutiveFailures++;
    }
  } finally {
    clearTimeout(deadlineTimer);
    if (renewTimer) clearInterval(renewTimer);
    if (workspace) await workspace.cleanup().catch(() => undefined);
    let finalStatus = status();
    try {
      await dependencies.storage.writeStatus(finalStatus, AbortSignal.timeout(10_000));
    } catch {
      // Saved work stands. Only the report failed, so a run not already counted counts once.
      if (outcome !== 'failed' && outcome !== 'needs-attention') consecutiveFailures++;
      reason = 'unexpected';
      outcome = 'failed';
      finalStatus = status();
      await dependencies.storage.writeStatus(finalStatus, AbortSignal.timeout(3_000)).catch(() => undefined);
    }
    if (lease) await lease.release(AbortSignal.timeout(3_000)).catch(() => undefined);
    log(finalStatus);
  }
  return { status: status(), exitCode: outcome === 'ok' || outcome === 'ok-noop' ? 0 : 1 };
}
