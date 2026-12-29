import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { vaultMirrorStatusSchema } from '@jarvis/contracts';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { planReconcile } from '../engine/index.js';
import { foldersOf, isSafePath, normalizePath, spellingsByIdentity } from '../engine/normalize.js';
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

async function planWithReaders(
  state: MirrorState,
  writeBack: RunOptions['config']['writeBack'],
  limits: { maxChanged: number; maxDeletes: number },
  policy: ValidatedPolicy,
  ours: WorkspaceSnapshot,
  github: Awaited<ReturnType<ReturnType<RunDependencies['createGitHub']>['snapshot']>>,
  now: number,
): Promise<Plan> {
  const input: ReconcileInput = {
    policy,
    writeBack,
    limits,
    now,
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
): Promise<void> {
  let failure: unknown;
  try { await obsidian.sync('bidirectional', 'upload', assertLease); }
  catch (error) { failure = error; }
  try { await obsidian.setMode('pull-only', assertLease); }
  catch (error) { failure ??= error; }
  if (failure !== undefined) throw new RunFailure(failedUploadReason(failure));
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
  let unwritten: readonly string[] = [];
  let guardReasons: GuardReason[] = [];
  let changedOnGitHub = 0;
  let changedOnObsidian = 0;
  let deletedOnGitHub = 0;
  let deletedOnObsidian = 0;
  let deferredOnGitHub = 0;
  let deferredOnObsidian = 0;
  const invalidPendingPaths = new Set<string>();
  const skippedCount = (plan?: Plan): number => {
    const planned = new Set(plan?.skipped.map(item => normalizePath(item.path)) ?? []);
    return (plan?.counters.skipped ?? 0) +
      [...invalidPendingPaths].filter(path => !planned.has(normalizePath(path))).length;
  };
  // A note waiting both as an earlier retry and in this plan counts once.
  const waitingCount = (): number =>
    new Set([...Object.keys(state?.pendingWriteBack ?? {}), ...unwritten].map(normalizePath)).size;
  const applyPlanCounters = (plan: Plan): void => {
    counts.approved = plan.counters.approved;
    counts.skipped = skippedCount(plan);
    counts.conflicts = plan.counters.conflicts;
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
    const limits = { maxChanged: options.config.maxChanged, maxDeletes: options.config.maxDeletes };
    const before = await snapshotWorkspace(workspace.workingCopy);
    const githubSnapshot = await github.snapshot(signal);
    let plan = await planWithReaders(
      state, options.config.writeBack, limits, secrets.policy, before, githubSnapshot, now(),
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
            state, options.config.writeBack, limits, secrets.policy, before, retrySnapshot, now(),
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
        // The Git commit has landed, whatever happens to the Obsidian writes.
        counts.pushed = committedGithubActions.filter(action =>
          action.kind === 'createOnG' || action.kind === 'updateOnG').length;
        counts.deleted = committedGithubActions.filter(action => action.kind === 'deleteOnG').length;
        const writesToObsidian = obActions(plan.actions);
        if (options.config.writeBack === 'on') {
          // The guards passed. Retries Obsidian already holds are settled, and the plan replaces or
          // supersedes every other one it does not leave waiting.
          for (const action of plan.settled) delete state.pendingWriteBack[action.path];
          applyBaseActions(state, plan.settled);
          const waiting = new Set([...plan.unwritten, ...plan.skipped.map(item => item.path)]);
          for (const path of Object.keys(state.pendingWriteBack)) {
            if (!waiting.has(normalizePath(path))) delete state.pendingWriteBack[path];
          }
        }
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
          counts.writtenBack = writesToObsidian.filter(action =>
            action.kind === 'createOnO' || action.kind === 'updateOnO').length;
          counts.deleted += writesToObsidian.filter(action => action.kind === 'deleteOnO').length;
        }
        applyBaseActions(state, plan.actions);
        state.initialized = true;
        const planReason = statusReason(plan);
        if (plan.verdict === 'needs-attention') {
          outcome = 'needs-attention';
          reason = planReason;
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
