import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { vaultMirrorStatusSchema } from '@jarvis/contracts';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { planReconcile } from '../engine/index.js';
import { foldersOf, foldPath, isSafePath, normalizePath, placeInFolders, spellingsByIdentity } from '../engine/normalize.js';
import type { Action, FileRecord, GuardReason, Plan, ReconcileInput } from '../engine/types.js';
import { GitHubMirrorError } from './github.js';
import { mergeThreeWay } from './merge.js';
import { ObCommandError } from './obsidian.js';
import { checksum, decodeState, emptyState, encodeState, mapBaseRecords, recordForState, type MirrorState, type PendingWrite, type StoredFile } from './state.js';
import { StateCorruptError } from './storage.js';
import { emptyCounts, isMirrorReason, MAX_ARCHIVE_BYTES, OVERALL_RUN_MS, type MirrorReason, type RunDependencies, type RunOptions, type RunResult, type StateLease } from './types.js';
import { deleteWorkspaceFile, restoreWorkspace, samePaths, snapshotWorkspace, workspaceDiff, writeWorkspaceFile, type WorkspaceSnapshot } from './workspace.js';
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

/** What this run's pending retries changed in Obsidian, and what they leave for a later run. */
interface PendingRetry {
  readonly applied: { readonly changed: number; readonly deleted: number };
  /** Retries the run's limits did not allow. */
  readonly deferred: { readonly changed: number; readonly deleted: number };
  /** Pending notes left out of planning. */
  readonly held: readonly string[];
}

function noRetry(held: readonly string[] = []): PendingRetry {
  return { applied: { changed: 0, deleted: 0 }, deferred: { changed: 0, deleted: 0 }, held };
}

async function planWithReaders(
  state: MirrorState,
  writeBack: RunOptions['config']['writeBack'],
  limits: { maxChanged: number; maxDeletes: number },
  policy: ValidatedPolicy,
  ours: WorkspaceSnapshot,
  github: Awaited<ReturnType<ReturnType<RunDependencies['createGitHub']>['snapshot']>>,
  now: number,
  retry: PendingRetry,
): Promise<Plan> {
  // A held note stays out of every inventory, however each side spells it.
  const held = new Set(retry.held.map(foldPath));
  const visible = ([path]: readonly [string, unknown]): boolean => !held.has(foldPath(path));
  const O = new Map([...ours.files].filter(visible).map(([path, file]) => [path, file.record]));
  const G = new Map([...github.files].filter(visible));
  const B = new Map([...mapBaseRecords(state)].filter(visible));
  const input: ReconcileInput = {
    policy,
    writeBack,
    limits,
    now,
    baseFreshlyInitialized: !state.initialized,
    O,
    G,
    B,
    occupiedPaths: github.paths,
    folders: { O: ours.folders, G: foldersOf(github.paths) },
    spentOnO: retry.applied,
    conflictFirstSeenAt: new Map(Object.entries(state.conflictFirstSeenAt).filter(visible)),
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
): Promise<void> {
  let failure: unknown;
  try { await obsidian.sync('bidirectional', 'upload', assertLease); }
  catch (error) { failure = error; }
  try { await obsidian.setMode('pull-only', assertLease); }
  catch (error) { failure ??= error; }
  if (failure !== undefined) throw new RunFailure(failedUploadReason(failure));
}

async function applyPending(
  state: MirrorState,
  workingCopy: string,
  configHome: string,
  obsidian: ReturnType<RunDependencies['createObsidian']>,
  assertLease: () => Promise<void>,
  limits: { maxChanged: number; maxDeletes: number },
): Promise<PendingRetry> {
  const applied = { changed: 0, deleted: 0 };
  const deferred = { changed: 0, deleted: 0 };
  const held: string[] = [];
  const entries = Object.entries(state.pendingWriteBack);
  if (entries.length === 0) return { applied, deferred, held };
  const before = await snapshotWorkspace(workingCopy);
  const local = spellingsByIdentity(before.files.keys());
  const folders = spellingsByIdentity(before.folders);
  const due: [string, PendingWrite][] = [];
  for (const [path, pending] of entries) {
    await assertLease();
    const spellings = local.get(normalizePath(path)) ?? [];
    const base = state.base[path];
    // Two spellings of the note, or of a folder it would be created in: keep intent and base for the plan to report.
    if (spellings.length > 1 || pending.kind === 'write' && spellings.length === 0 && !base &&
      placeInFolders(path, folders) === undefined) continue;
    const current = spellings[0] === undefined ? undefined : before.files.get(spellings[0])?.record;
    const matches = (record: FileRecord | undefined, expected: StoredFile | undefined): boolean =>
      record === undefined ? expected === undefined :
        expected !== undefined && record.hash === expected.hash && record.mode === expected.mode;
    if (pending.kind === 'write') {
      if (matches(current, pending.file)) {
        state.base[path] = pending.file;
        delete state.pendingWriteBack[path];
      } else if (matches(current, base)) {
        due.push([path, pending]);
      } else {
        delete state.pendingWriteBack[path];
      }
    } else if (current === undefined) {
      delete state.base[path];
      delete state.pendingWriteBack[path];
    } else if (matches(current, base)) {
      due.push([path, pending]);
    } else {
      delete state.pendingWriteBack[path];
    }
  }
  // Retries share the run's Obsidian limits; the rest keep their base and wait.
  const ready = due.filter(([path, pending]) => {
    const deleted = pending.kind === 'delete' ? 1 : 0;
    const full = applied.changed >= limits.maxChanged || applied.deleted + deleted > limits.maxDeletes;
    const total = full ? deferred : applied;
    total.changed++;
    total.deleted += deleted;
    if (full) held.push(path);
    return !full;
  });
  if (ready.length === 0) return { applied, deferred, held };
  const archiveActions: Action[] = [];
  for (const [path, pending] of ready) {
    if (pending.kind === 'write') {
      archiveActions.push(
        { kind: 'updateOnO', path, text: pending.file.text, record: pending.file },
        { kind: 'recordBase', path, text: pending.file.text, record: pending.file },
      );
    } else {
      archiveActions.push({ kind: 'deleteOnO', path }, { kind: 'forgetBase', path });
    }
  }
  try {
    await preflightPlanArchives(state, configHome, before, archiveActions, 'on');
  } catch {
    throw new RunFailure('state-corrupt', 'needs-attention');
  }
  for (const [path, pending] of ready) {
    if (pending.kind === 'write') await writeWorkspaceFile(workingCopy, path, pending.file.text);
    else await deleteWorkspaceFile(workingCopy, path);
  }
  await bidirectionalUpload(obsidian, assertLease);
  const after = await snapshotWorkspace(workingCopy);
  const confirmed = spellingsByIdentity(after.files.keys());
  for (const [path, pending] of ready) {
    const spellings = confirmed.get(normalizePath(path)) ?? [];
    if (pending.kind === 'delete') {
      if (spellings.length > 0) throw new RunFailure('upload-failed');
      delete state.base[path];
    } else {
      const result = spellings.length === 1 ? after.files.get(spellings[0]!) : undefined;
      if (!result || result.record.hash !== pending.file.hash || result.record.size !== pending.file.size) {
        if (spellings.length <= 1) await writeWorkspaceFile(workingCopy, path, pending.file.text);
        throw new RunFailure('upload-failed');
      }
      state.base[path] = pending.file;
    }
    delete state.pendingWriteBack[path];
  }
  return { applied, deferred, held };
}

function failedUploadReason(error: unknown): MirrorReason {
  if (error instanceof RunFailure) return error.reason;
  if (error instanceof ObCommandError) return error.reason;
  return 'unexpected';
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
  let approvedPending = 0;
  let guardReasons: GuardReason[] = [];
  let changedOnGitHub = 0;
  let changedOnObsidian = 0;
  let deletedOnGitHub = 0;
  let deletedOnObsidian = 0;
  let deferredOnGitHub = 0;
  let deferredOnObsidian = 0;
  let retry = noRetry();
  const invalidPendingPaths = new Set<string>();
  const skippedCount = (plan?: Plan): number => {
    const planned = new Set(plan?.skipped.map(item => normalizePath(item.path)) ?? []);
    return (plan?.counters.skipped ?? 0) +
      [...invalidPendingPaths].filter(path => !planned.has(normalizePath(path))).length;
  };
  // A delete held because deletes are disabled cannot finish on its own.
  const deleteRefused = (): boolean => options.config.maxDeletes === 0 && retry.deferred.deleted > 0;
  const applyPlanCounters = (plan: Plan): void => {
    counts.approved = plan.counters.approved;
    counts.skipped = skippedCount(plan);
    counts.conflicts = plan.counters.conflicts;
    counts.credentialMatches = plan.counters.credentialMatches;
    approvedPending = plan.counters.pendingWriteBack;
    guardReasons = [...new Set<GuardReason>([
      ...Object.keys(plan.counters.guardReasons) as GuardReason[],
      ...(deleteRefused() ? ['max-deletes-O' as const] : []),
    ])].sort();
    changedOnGitHub = plan.counters.changedOnG;
    changedOnObsidian = plan.counters.changedOnO + retry.applied.changed + retry.deferred.changed;
    deletedOnGitHub = plan.counters.deletedOnG;
    deletedOnObsidian = plan.counters.deletedOnO + retry.applied.deleted + retry.deferred.deleted;
    deferredOnGitHub = plan.counters.deferredOnG;
    deferredOnObsidian = plan.counters.deferredOnO + retry.deferred.changed;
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
    try { archive = await encodeState(state, workspace.workingCopy, workspace.configHome); }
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
    try { await obsidian.sync('pull-only', 'pull', assertLease); }
    catch (error) {
      if (error instanceof ObCommandError) throw new RunFailure(error.reason);
      throw error;
    }
    try { await encodeState(state, workspace.workingCopy, workspace.configHome); }
    catch {
      stateCorrupt = true;
      throw new RunFailure('state-corrupt');
    }
    // Pending notes this run will not write stay out of planning.
    retry = noRetry(options.config.writeBack === 'dry-run' ? Object.keys(state.pendingWriteBack) : []);
    const limits = { maxChanged: options.config.maxChanged, maxDeletes: options.config.maxDeletes };
    if (options.config.writeBack === 'on') {
      retry = await applyPending(
        state, workspace.workingCopy, workspace.configHome, obsidian, assertLease, limits,
      );
      counts.writtenBack = retry.applied.changed - retry.applied.deleted;
      counts.deleted = retry.applied.deleted;
    }
    const before = await snapshotWorkspace(workspace.workingCopy);
    const githubSnapshot = await github.snapshot(signal);
    let plan = await planWithReaders(
      state, options.config.writeBack, limits, secrets.policy, before, githubSnapshot, now(), retry,
    );
    conflictPaths = syncConflictState(state, plan);
    ownedPlan = plan;
    try {
      await preflightPlanArchives(
        state, workspace.configHome, before, plan.actions, options.config.writeBack,
      );
    } catch {
      stateCorrupt = true;
      throw new RunFailure('state-corrupt', 'needs-attention');
    }
    applyPlanCounters(plan);
    let committedGithubActions: Action[] = [];
    if (plan.verdict === 'guard-tripped') {
      outcome = 'needs-attention';
      reason = 'guard-tripped';
    } else {
      const githubChanges = githubActions(plan.actions);
      if (githubChanges.length > 0) {
        try {
          await github.commit(githubSnapshot, githubChanges, signal, assertLease);
          committedGithubActions = githubChanges;
        } catch (error) {
          if (!(error instanceof GitHubMirrorError) || error.reason !== 'push-rejected') throw error;
          const retrySnapshot = await github.snapshot(signal);
          plan = await planWithReaders(
            state, options.config.writeBack, limits, secrets.policy, before, retrySnapshot, now(), retry,
          );
          conflictPaths = syncConflictState(state, plan);
          ownedPlan = plan;
          try {
            await preflightPlanArchives(
              state, workspace.configHome, before, plan.actions, options.config.writeBack,
            );
          } catch {
            stateCorrupt = true;
            throw new RunFailure('state-corrupt', 'needs-attention');
          }
          applyPlanCounters(plan);
          if (plan.verdict === 'guard-tripped') {
            outcome = 'needs-attention';
            reason = 'guard-tripped';
          } else {
            const retryChanges = githubActions(plan.actions);
            if (retryChanges.length > 0) {
              await github.commit(retrySnapshot, retryChanges, signal, assertLease);
              committedGithubActions = retryChanges;
            }
          }
        }
      }
      if (outcome !== 'needs-attention') {
        const writesToObsidian = obActions(plan.actions);
        for (const action of writesToObsidian) {
          const pending = pendingAction(action);
          if (pending) state.pendingWriteBack[action.path] = pending;
        }
        if (options.config.writeBack === 'on' && writesToObsidian.length > 0) {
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
          await bidirectionalUpload(obsidian, assertLease);
          const uploaded = await snapshotWorkspace(workspace.workingCopy);
          const confirmed = spellingsByIdentity(uploaded.files.keys());
          if (writesToObsidian.some(action => {
              const spellings = confirmed.get(action.path) ?? [];
              if (action.kind === 'deleteOnO') return spellings.length > 0;
              const file = spellings.length === 1 ? uploaded.files.get(spellings[0]!) : undefined;
              return !file || !('record' in action) || file.record.hash !== action.record.hash;
          })) throw new RunFailure('upload-failed');
          for (const action of writesToObsidian) delete state.pendingWriteBack[action.path];
          counts.writtenBack += writesToObsidian.filter(action =>
            action.kind === 'createOnO' || action.kind === 'updateOnO').length;
        }
        counts.pushed = committedGithubActions.filter(action =>
          action.kind === 'createOnG' || action.kind === 'updateOnG').length;
        counts.deleted += committedGithubActions.filter(action => action.kind === 'deleteOnG').length +
          (options.config.writeBack === 'on'
            ? writesToObsidian.filter(action => action.kind === 'deleteOnO').length
            : 0);
        applyBaseActions(state, plan.actions);
        state.initialized = true;
        const planReason = statusReason(plan);
        if (plan.verdict === 'needs-attention') {
          outcome = 'needs-attention';
          reason = planReason;
        } else {
          outcome = plan.actions.length > 0 || counts.pushed > 0 || counts.writtenBack > 0 || counts.deleted > 0
            ? 'ok' : 'ok-noop';
          reason = undefined;
        }
      }
    }
    // Report it like a newly proposed delete under the same limit; the other notes have still synced.
    if (deleteRefused()) {
      outcome = 'needs-attention';
      reason = 'guard-tripped';
    }
    const succeeded = outcome === 'ok' || outcome === 'ok-noop';
    if (!succeeded) {
      state.consecutiveFailures = Math.max(state.consecutiveFailures, consecutiveFailures) + 1;
      consecutiveFailures = state.consecutiveFailures;
      failureCounted = true;
    }
    counts.pendingWriteBack = Object.keys(state.pendingWriteBack).length + approvedPending;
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
    counts.pendingWriteBack = (state ? Object.keys(state.pendingWriteBack).length : 0) + approvedPending;
    if (stateLoaded && state && !stateCorrupt) {
      if (!failureCounted) {
        state.consecutiveFailures = Math.max(state.consecutiveFailures, consecutiveFailures) + 1;
        consecutiveFailures = state.consecutiveFailures;
      }
      if (!signal.aborted && !leaseLost) {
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
