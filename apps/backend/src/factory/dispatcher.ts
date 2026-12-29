import { randomUUID } from 'node:crypto';
import { advancedCodingModel, reasoningForModel, type ModelCatalogueReader } from '../core/model-catalog.js';
import type { CodexCatalogueReader } from '../core/codex-model-catalog.js';
import { defaultSettings, type SettingsStore } from '../core/settings.js';
import type { GitHubDeliveryResult, TaskCompletionGate } from '../github/delivery.js';
import {
  FoundryClientError, runnerCompletionProof, type CodingAgent, type FoundryClient, type InvocationAccepted,
  type RunnerCompletionProof, type TaskRequest, type TaskWorkspace,
} from '../foundry/client.js';
import type { RunningSandbox, SandboxHeartbeat } from './heartbeat.js';
import type { RecoveryClaimResult, TaskRecoveryStore } from './recovery-store.js';
import type {
  TaskControlCommand, TaskControlResult, TaskController, StartsAtStop, TaskDetail, TaskEventHub, TaskEventMessage, TaskRecord,
  TaskRuntimeVersion, TaskStore,
} from './task-store.js';

export interface DispatchClaim extends TaskWorkspace {
  taskId: string;
  executionGeneration: string;
  projectId: string;
  title: string;
  request: string;
  agent: CodingAgent;
  modelOverride: string | null;
  reasoningOverride: string | null;
  attemptCount: number;
  nextAttemptAt: string | null;
  sandboxSize: '1x2' | '2x4';
  tech: string;
}

export type DispatchClaimResult =
  | { kind: 'claimed'; task: DispatchClaim }
  | { kind: 'idle'; nextAttemptAt: string | null };

/** Why a stopped start is held: reasons that keep the task's Retry available. */
export type StartHoldReason = 'credential_unavailable' | 'foundry_start_rejected';

interface Start {
  readonly taskId: string;
  pause: boolean;
  /** Set when the claim would go back to the queue, from where it would start again by itself. */
  hold?: () => Promise<void>;
}

export interface StaleRunningTask extends RunningSandbox {
  taskId: string;
  sessionStatus: 'Active' | 'Ended';
}

export interface DispatcherStore {
  claimNext(owner: string, leaseSeconds: number, maxAttempts: number): Promise<DispatchClaimResult>;
  listStaleRunning(heartbeatBefore: Date, limit: number, afterTaskId?: string): Promise<StaleRunningTask[]>;
  isCurrentStaleTask(task: StaleRunningTask): Promise<boolean>;
  recordHeartbeat(sandboxSessionId: string, invocationId: string, invocationCompleted: boolean): Promise<void>;
  deferClaim(owner: string, task: DispatchClaim, delayMs: number): Promise<void>;
  failStart(owner: string, task: DispatchClaim, retryAt: string | null, reason: string): Promise<void>;
  /** Moves this claim, or the retry it just queued, to NeedsAttention, so only Dan's Retry starts it (#2762). */
  holdStart(owner: string, task: DispatchClaim, reason: StartHoldReason): Promise<void>;
  recordStarted(owner: string, task: DispatchClaim, agentName: string, accepted: {
    sessionId: string;
    invocationId: string;
  }): Promise<string>;
  getControlTarget(taskId: string): Promise<TaskControlTarget | null>;
  getRuntimeVersion(taskId: string): Promise<TaskRuntimeVersion | null>;
  withTaskPolicyLock<T>(taskId: string, operation: () => Promise<T>): Promise<T>;
  hasPendingProjectPolicyMerge(taskId: string): Promise<boolean>;
  recordControlTurn(target: TaskControlTarget, accepted: InvocationAccepted, message: string): Promise<boolean>;
  recordResumedTurn(target: TaskControlTarget, accepted: InvocationAccepted): Promise<RunningSandbox>;
  endTaskSessions(taskId: string, state: string, invocationCompleted?: boolean): Promise<string[]>;
}

export interface TaskControlTarget extends RunningSandbox, TaskWorkspace {
  taskId: string;
  agent: CodingAgent;
  request: string;
  modelOverride: string | null;
  reasoningOverride: string | null;
  sandboxSize: '1x2' | '2x4';
  image: string;
  sessionStatus: 'Active' | 'Idle';
  latestTurnId: string | null;
}

export interface DispatcherOptions {
  leaseSeconds?: number;
  maxAttempts?: number;
  reconciliationIntervalMs?: number;
  staleHeartbeatMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
  onReconciliation?: (decision: TaskReconciliationDecision) => void;
  onStartFailure?: (failure: { taskId: string; reason: string }) => void;
  modelCatalogue?: ModelCatalogueReader;
  codexModelCatalogue?: CodexCatalogueReader;
  recoveryStore?: TaskRecoveryStore;
  workspaceFor?: (task: TaskRecord) => Promise<TaskWorkspace | null>;
  verifyDelivery?: (
    workspace: TaskWorkspace,
    task: Pick<TaskRecord, 'id' | 'title'> & { workCommitSha: string },
    gate?: TaskCompletionGate,
  ) => Promise<GitHubDeliveryResult>;
}

export interface TaskReconciliationDecision {
  taskId: string;
  sandboxSessionId: string;
  invocationId: string;
  status: string;
  decision: string;
}

const defaultLeaseSeconds = 120;
const defaultMaxAttempts = 3;
const firstRetryDelayMs = 15_000;
const maxRetryDelayMs = 5 * 60_000;
const reconciliationIntervalMs = 5 * 60_000;
const staleHeartbeatMs = 5 * 60_000;
const maxStaleTasksPerPass = 5;
const reconciliationRequestTimeoutMs = 15_000;
const maxSettingsModelLength = 100;
const maxSettingsReasoningLength = 32;
const recoveryEventLimit = 100;
const recoverySummaryEventLimit = 30;
const recoverySteeringLimit = 20;
const recoverySummaryLineLength = 240;
const maxRecoveryPromptLength = 65_000;

function configuredValue(value: unknown, fallback: string, limit: number): string {
  if (typeof value !== 'string') return fallback;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === 'string' && parsed.length > 0 && parsed.length <= limit) return parsed;
  } catch { /* Missing or malformed settings fall back to the validated defaults. */ }
  return fallback;
}

function retryableStartFailure(error: unknown): boolean {
  return error instanceof FoundryClientError &&
    (error.kind === 'auth' || (error.kind === 'http' && error.statusCode === 429));
}

function agentName(task: DispatchClaim): string {
  const image = task.tech.startsWith('dotnet') ? 'dotnet' : 'base';
  return `jarvis-runner-${image}-${task.sandboxSize}`;
}

function isCredentialWait(kind: string): boolean {
  return kind === 'renewal-active';
}

function isCredentialFailure(kind: string): boolean {
  return kind === 'credential-unavailable';
}

function transitionResult(kind: string): TaskControlResult {
  if (kind === 'not-found') return { kind: 'not-found' };
  if (kind === 'invalid-transition') return { kind: 'invalid-transition' };
  return { kind: 'failed' };
}

function clipped(value: string, limit: number): string {
  const characters = Array.from(value);
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : value;
}

function recoveryPrompt(task: TaskDetail): string {
  const steering = task.events
    .filter((event) => event.type === 'steered' && event.source === 'dan' && event.summary)
    .slice(-recoverySteeringLimit)
    .map((event) => `- ${clipped(event.summary ?? '', recoverySummaryLineLength)}`);
  const events = task.events
    .slice(-recoverySummaryEventLimit)
    .map((event) => `- ${event.at} [${event.source}/${event.type}] ${clipped(event.summary ?? '', recoverySummaryLineLength)}`);
  const prompt = [
    'Continue the existing task from the configured task branch. Do not recreate work already present there.',
    `Original task:\n${task.request}`,
    `Prior steering messages:\n${steering.length > 0 ? steering.join('\n') : 'None recorded.'}`,
    `Task event summary:\n${events.length > 0 ? events.join('\n') : 'No events recorded.'}`,
  ].join('\n\n');
  return clipped(prompt, maxRecoveryPromptLength);
}

function recoveryFailureResult(result: RecoveryClaimResult): TaskControlResult | null {
  if (result.kind === 'claimed') return null;
  if (result.kind === 'not-found') return { kind: 'not-found' };
  if (result.kind === 'invalid-transition') return { kind: 'invalid-transition' };
  return { kind: 'unavailable' };
}

export class TaskDispatcher implements TaskController {
  private readonly owner = randomUUID();
  private readonly leaseSeconds: number;
  private readonly maxAttempts: number;
  private readonly reconciliationIntervalMs: number;
  private readonly staleHeartbeatMs: number;
  private readonly now: () => number;
  private readonly onError: (error: unknown) => void;
  private readonly onReconciliation: (decision: TaskReconciliationDecision) => void;
  private readonly onStartFailure: NonNullable<DispatcherOptions['onStartFailure']>;
  private readonly modelCatalogue: ModelCatalogueReader | undefined;
  private readonly codexModelCatalogue: CodexCatalogueReader | undefined;
  private readonly recoveryStore: TaskRecoveryStore | undefined;
  private readonly workspaceFor: DispatcherOptions['workspaceFor'];
  private readonly verifyDelivery: DispatcherOptions['verifyDelivery'];
  private started = false;
  private wakePending = false;
  private pumping: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private reconciliationTimer: NodeJS.Timeout | undefined;
  private reconciling: Promise<void> | undefined;
  private reconciliationWakePending = false;
  private reconciliationCursor: string | undefined;
  private reconciliationRetryPending = false;
  private unsubscribe: (() => void) | undefined;
  /** Starts under way, from claim or resume until the session is recorded: they cannot be paused yet (#2762). */
  private readonly starts = new Set<Start>();
  /** The order in which starts began, so Dan's "Stop" can tell work under way from work that starts afterwards. */
  private startCount = 0;
  private readonly lastStart = new Map<string, number>();
  /** A queue claim not answered yet is work already starting. */
  private claiming: { pause: boolean; readonly claimed: Promise<string | null> } | undefined;

  constructor(
    private readonly store: DispatcherStore,
    private readonly tasks: TaskStore,
    private readonly settings: SettingsStore,
    private readonly clientFor: (agentName: string) => Pick<FoundryClient,
      'startTask' | 'steer' | 'pause' | 'resume' | 'cancel' | 'deleteSession' | 'status'>,
    private readonly heartbeat: SandboxHeartbeat,
    private readonly events: TaskEventHub,
    options: DispatcherOptions = {},
  ) {
    this.leaseSeconds = options.leaseSeconds ?? defaultLeaseSeconds;
    this.maxAttempts = options.maxAttempts ?? defaultMaxAttempts;
    this.reconciliationIntervalMs = options.reconciliationIntervalMs ?? reconciliationIntervalMs;
    this.staleHeartbeatMs = options.staleHeartbeatMs ?? staleHeartbeatMs;
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? (() => {});
    this.onReconciliation = options.onReconciliation ?? (() => {});
    this.onStartFailure = options.onStartFailure ?? (() => {});
    this.modelCatalogue = options.modelCatalogue;
    this.codexModelCatalogue = options.codexModelCatalogue;
    this.recoveryStore = options.recoveryStore;
    this.workspaceFor = options.workspaceFor;
    this.verifyDelivery = options.verifyDelivery;
    this.heartbeat.setCompletionHandler((sandbox, proof) => this.acceptCompleted(sandbox, proof));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.events.subscribe((event) => this.onTaskEvent(event));
    this.scheduleReconciliation(0, true);
    this.wake();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.reconciliationTimer) clearTimeout(this.reconciliationTimer);
    this.reconciliationTimer = undefined;
    this.reconciliationWakePending = false;
    this.wakePending = false;
    await Promise.all([this.pumping, this.reconciling]);
    this.reconciliationCursor = undefined;
    this.reconciliationRetryPending = false;
  }

  private scheduleReconciliation(delayMs: number, allowIdle = false): void {
    if (!this.started || (!allowIdle && !this.heartbeat.hasTrackedSessions())) return;
    if (this.reconciling) {
      if (allowIdle) this.reconciliationWakePending = true;
      return;
    }
    if (this.reconciliationTimer) {
      if (!allowIdle || delayMs > 0) return;
      clearTimeout(this.reconciliationTimer);
      this.reconciliationTimer = undefined;
    }
    this.reconciliationTimer = setTimeout(() => {
      this.reconciliationTimer = undefined;
      let hasMore = false;
      let failed = false;
      this.reconciling = this.reconcileStaleTasks().then((more) => {
        hasMore = more;
      }).catch((error) => {
        failed = true;
        this.onError(error);
      }).finally(() => {
        this.reconciling = undefined;
        if (failed) {
          this.scheduleReconciliation(this.reconciliationIntervalMs, true);
        } else if (hasMore) {
          this.scheduleReconciliation(0, true);
        } else {
          const retry = this.reconciliationRetryPending;
          this.reconciliationRetryPending = false;
          if (this.reconciliationWakePending) {
            this.reconciliationWakePending = false;
            this.scheduleReconciliation(0, true);
          } else {
            this.scheduleReconciliation(this.reconciliationIntervalMs, retry);
          }
        }
      });
    }, delayMs);
    this.reconciliationTimer.unref();
  }

  private async reconcileStaleTasks(): Promise<boolean> {
    const heartbeatBefore = new Date(this.now() - this.staleHeartbeatMs);
    const stale = await this.store.listStaleRunning(
      heartbeatBefore, maxStaleTasksPerPass, this.reconciliationCursor,
    );
    const hasMore = stale.length === maxStaleTasksPerPass;
    this.reconciliationCursor = hasMore ? stale.at(-1)?.taskId : undefined;
    await Promise.all(stale.map(async (task) => {
      try {
        await this.reconcileTask(task);
      } catch (error) {
        this.reconciliationRetryPending = true;
        this.onError(error);
        this.onReconciliation({
          taskId: task.taskId,
          sandboxSessionId: task.sandboxSessionId,
          invocationId: task.invocationId,
          status: 'unavailable',
          decision: 'reconciliation_failed',
        });
      }
    }));
    return hasMore;
  }

  private async reconcileTask(task: StaleRunningTask): Promise<void> {
    const log = (status: string, decision: string) => this.onReconciliation({
      taskId: task.taskId,
      sandboxSessionId: task.sandboxSessionId,
      invocationId: task.invocationId,
      status,
      decision,
    });
    let snapshot;
    try {
      snapshot = await this.clientFor(task.agentName).status(task.invocationId, {
        signal: AbortSignal.timeout(reconciliationRequestTimeoutMs),
      });
    } catch (error) {
      this.onError(error);
      const changed = await this.moveToNeedsAttention(
        task,
        'I could not verify the task runner after its heartbeat stopped. Review the task before retrying.',
        'runner_status_unavailable',
      );
      log('unavailable', changed ? 'needs_attention' : 'unchanged');
      return;
    }

    if (snapshot.invocationId !== task.invocationId || snapshot.sessionId !== task.foundrySessionId) {
      const changed = await this.moveToNeedsAttention(
        task,
        'Foundry returned a different runner session than the one recorded for this task. Review the task before retrying.',
        'runner_session_mismatch',
      );
      log(snapshot.status, changed ? 'needs_attention' : 'unchanged');
      return;
    }

    if (!await this.store.isCurrentStaleTask(task)) {
      log(snapshot.status, 'stale_invocation');
      return;
    }

    if (snapshot.status === 'running' || snapshot.status === 'queued') {
      if (task.sessionStatus === 'Active') {
        await this.store.recordHeartbeat(task.sandboxSessionId, task.invocationId, false);
        log(snapshot.status, 'runner_alive');
      } else {
        const changed = await this.moveToNeedsAttention(
          task,
          'Foundry reports that the task runner is still active, but its saved sandbox session has already ended. Review the task before retrying.',
          'ended_session_still_running',
        );
        log(snapshot.status, changed ? 'needs_attention' : 'unchanged');
      }
      return;
    }

    const proof = runnerCompletionProof(snapshot);
    if (proof) {
      await this.store.recordHeartbeat(task.sandboxSessionId, task.invocationId, true);
      const accepted = await this.acceptCompleted(task, proof, task.taskId, task);
      const current = await this.tasks.get(task.taskId, 1, 0);
      if (current?.state === 'Running') {
        if (!await this.store.isCurrentStaleTask(task)) {
          log(snapshot.status, 'stale_invocation');
        } else if (!accepted) {
          const changed = await this.moveToNeedsAttention(
            task,
            'Foundry confirms the runner completed, but GitHub and task policy did not confirm a reviewable completion. Review the pull request and task.',
            'completed_without_verified_delivery',
          );
          log(snapshot.status, changed ? 'needs_attention' : 'unchanged');
        } else {
          log(snapshot.status, 'awaiting_policy');
        }
      } else {
        log(snapshot.status, current?.state === 'Done' ? 'done' : current?.state ?? 'task_missing');
      }
      return;
    }

    const reason = snapshot.status === 'failed'
      ? 'Foundry reports that the task runner failed. Review its task history, then recover the task.'
      : snapshot.status === 'completed'
        ? 'The runner finished without current commit-bound delivery proof. Review the task before recovering it.'
      : snapshot.status === 'needs_attention'
        ? 'Foundry reports that the task runner needs input. Review the task history before continuing.'
        : 'I could not determine the task runner status. Review the task before retrying.';
    const changed = await this.moveToNeedsAttention(
      task, reason, snapshot.status === 'completed' ? 'unverified_completion' : `foundry_${snapshot.status}`,
    );
    log(snapshot.status, changed ? 'needs_attention' : 'unchanged');
  }

  private async moveToNeedsAttention(
    task: StaleRunningTask,
    reason: string,
    reasonCode: string,
  ): Promise<boolean> {
    return this.store.withTaskPolicyLock(task.taskId, async () => {
      if (!await this.store.isCurrentStaleTask(task)) return false;
      const current = await this.tasks.get(task.taskId, 1, 0);
      if (!current || current.state !== 'Running') return false;
      const result = await this.tasks.transition(task.taskId, 'NeedsAttention', false, reasonCode, reason);
      if (result.kind !== 'ok') return false;
      const ended = await this.store.endTaskSessions(
        task.taskId, 'NeedsAttention', reasonCode === 'unverified_completion',
      );
      ended.forEach((sandboxSessionId) => this.heartbeat.untrack(sandboxSessionId));
      return true;
    });
  }

  pauseStarting(): StartsAtStop {
    for (const start of this.starts) start.pause = true;
    const claim = this.claiming;
    if (claim) claim.pause = true;
    const mark = this.startCount;
    return {
      starting: [...new Set([...this.starts].map(start => start.taskId))],
      claimed: claim?.claimed ?? Promise.resolve(null),
      startedSince: taskId => (this.lastStart.get(taskId) ?? 0) > mark,
    };
  }

  /** Opens a start; `finish` closes it and, if Dan's "Stop" came while it was starting, holds or pauses the task. */
  private beginStart(taskId: string, stopped = false): { readonly start: Start; finish(started?: boolean): Promise<void> } {
    const start: Start = { taskId, pause: stopped };
    this.starts.add(start);
    this.lastStart.set(taskId, ++this.startCount);
    return {
      start,
      finish: async (started = true) => {
        this.starts.delete(start);
        if (!start.pause) return;
        if (start.hold) await start.hold().catch(this.onError);
        else if (started) await this.control(taskId, { action: 'pause' }).catch(this.onError);
      },
    };
  }

  private async whileStarting<T>(taskId: string, work: (start: Start) => Promise<T>, stopped = false): Promise<T> {
    const { start, finish } = this.beginStart(taskId, stopped);
    try { return await work(start); } finally { await finish(); }
  }

  async control(taskId: string, command: TaskControlCommand): Promise<TaskControlResult> {
    let task = await this.tasks.get(taskId, 1, 0);
    if (!task) return { kind: 'not-found' };
    if (task.state === 'Done' || task.state === 'Cancelled') {
      return { kind: 'invalid-transition', reason: `Task is already ${task.state}` };
    }
    if (command.action === 'start_again') {
      const stoppedWithoutPr = task.state === 'NeedsAttention' && !task.pullRequest &&
        (task.workerFinished === true || task.latestSessionEndReason === 'done');
      if (!stoppedWithoutPr) {
        return {
          kind: 'invalid-transition',
          reason: 'Only tasks that stopped normally without a pull request can be started again',
        };
      }
      return this.recover(task);
    }
    const continueWithSteering = command.action === 'steer' && task.latestSessionEndReason === 'idle_expired';
    const resumeWithRecovery = command.action === 'resume' && task.state === 'NeedsAttention' &&
      (task.latestSessionEndReason === 'crashed' || task.latestSessionEndReason === 'idle_expired');
    if (command.action === 'recover' || continueWithSteering || resumeWithRecovery) {
      if (task.state === 'Running' && task.latestSessionEndReason === 'idle_expired') {
        const attention = await this.store.withTaskPolicyLock(taskId, async () => {
          const current = await this.tasks.get(taskId, 1, 0);
          if (!current || current.state !== 'Running' || current.latestSessionEndReason !== 'idle_expired') {
            return { kind: 'invalid-transition' as const };
          }
          return this.tasks.transition(taskId, 'NeedsAttention');
        });
        if (attention.kind !== 'ok') return transitionResult(attention.kind);
        task = { ...task, ...attention.task };
      }
      return this.recover(task, command.action === 'steer' ? command.message : undefined);
    }
    let target = await this.store.getControlTarget(taskId);
    if (task.state === 'Paused' && target?.sessionStatus === 'Active') {
      const ended = await this.store.endTaskSessions(taskId, 'Paused');
      ended.forEach((id) => this.heartbeat.untrack(id));
      target = await this.store.getControlTarget(taskId);
    }
    const activeTurn = task.state === 'Running' && target?.sessionStatus === 'Active' && target.invocationId;
    const pausedSession = task.state === 'Paused' && target?.sessionStatus === 'Idle';
    const finishingDelivery = task.state === 'Running' && !activeTurn && (
      Boolean(target) || task.activity === 'Finishing delivery' ||
      task.latestSessionEndReason === 'done' || task.pullRequest?.state === 'open'
    );

    if (command.action === 'steer') {
      if (!activeTurn || !target) return {
        kind: 'invalid-transition',
        ...(finishingDelivery || (task.state === 'Running' && await this.store.hasPendingProjectPolicyMerge(taskId))
          ? { reason: 'Delivery is finishing; try again when it completes' } : {}),
      };
      let accepted: InvocationAccepted | undefined;
      try {
        accepted = await this.clientFor(target.agentName).steer(
          target.foundrySessionId, task.agent, command.message, { taskId },
        );
        if (!await this.store.recordControlTurn(target, accepted, command.message)) {
          await this.clientFor(target.agentName).cancel(accepted.invocationId).catch(this.onError);
          return { kind: 'invalid-transition' };
        }
        this.heartbeat.track({ ...target, invocationId: accepted.invocationId });
        this.scheduleReconciliation(this.reconciliationIntervalMs);
        return { kind: 'ok', task };
      } catch {
        if (accepted) await this.clientFor(target.agentName).cancel(accepted.invocationId).catch(this.onError);
        return { kind: 'failed' };
      }
    }

    if (command.action === 'pause' && activeTurn && target) {
      const requested = await this.tasks.transition(taskId, 'PauseRequested');
      if (requested.kind !== 'ok') return transitionResult(requested.kind);
      try {
        const acknowledgement = await this.clientFor(target.agentName).pause(target.foundrySessionId);
        if (acknowledgement.status === 'idle') {
          const paused = await this.tasks.transition(taskId, 'Paused');
          if (paused.kind !== 'ok') return transitionResult(paused.kind);
          const ended = await this.store.endTaskSessions(taskId, 'Paused');
          ended.forEach((id) => this.heartbeat.untrack(id));
          return { kind: 'ok', task: paused.task };
        }
        return { kind: 'ok', task: requested.task };
      } catch {
        return { kind: 'failed' };
      }
    }

    if (command.action === 'resume') {
      if (!pausedSession || !target) return { kind: 'invalid-transition' };
      const session = target;
      return this.whileStarting(taskId, async (): Promise<TaskControlResult> => {
        const resumed = await this.tasks.transition(taskId, 'Running');
        if (resumed.kind !== 'ok') return transitionResult(resumed.kind);
        let accepted: InvocationAccepted | undefined;
        try {
          accepted = await this.clientFor(session.agentName).resume(
            session.foundrySessionId,
            await this.taskRequest(taskId, { ...task, ...session }),
          );
          const running = await this.store.recordResumedTurn(session, accepted);
          this.heartbeat.track(running);
          this.scheduleReconciliation(this.reconciliationIntervalMs);
          return { kind: 'ok', task: resumed.task };
        } catch {
          if (accepted) await this.clientFor(session.agentName).cancel(accepted.invocationId).catch(this.onError);
          await this.tasks.transition(taskId, 'NeedsAttention').catch(this.onError);
          return { kind: 'failed' };
        }
      });
    }

    if (task.state !== 'Ready' && task.state !== 'Running' && task.state !== 'Paused' &&
        !(task.state === 'NeedsAttention' && command.action === 'cancel')) {
      return { kind: 'invalid-transition' };
    }
    if (command.action === 'pause' && task.state !== 'Running') return { kind: 'invalid-transition' };
    const endState = command.action === 'pause' ? 'Paused' : 'Cancelled';
    const cancellation = await this.store.withTaskPolicyLock(taskId, async () => {
      const latestTask = await this.tasks.get(taskId, 1, 0);
      if (!latestTask || latestTask.state !== task.state) {
        return { kind: 'state-changed' as const, state: latestTask?.state };
      }
      if (await this.store.hasPendingProjectPolicyMerge(taskId)) return { kind: 'merge-pending' as const };
      let expectedRuntime: TaskRuntimeVersion | undefined;
      if (task.state === 'NeedsAttention') {
        const runtime = await this.store.getRuntimeVersion(taskId);
        if (!runtime) return { kind: 'state-changed' as const, state: latestTask.state };
        expectedRuntime = runtime;
      }
      target = await this.store.getControlTarget(taskId);
      if (target && target.taskId !== taskId) return { kind: 'runtime-unknown' as const };
      if (expectedRuntime && (target
        ? expectedRuntime.sandboxSessionId !== target.sandboxSessionId ||
          expectedRuntime.foundrySessionId !== target.foundrySessionId ||
          expectedRuntime.sessionStatus !== target.sessionStatus ||
          expectedRuntime.latestTurnId !== target.latestTurnId
        : expectedRuntime.sessionStatus !== null &&
          expectedRuntime.sessionStatus !== 'Ended' && expectedRuntime.sessionStatus !== 'Crashed')) {
        return { kind: 'state-changed' as const, state: latestTask.state };
      }
      const runtimeAbsent = expectedRuntime !== undefined &&
        expectedRuntime.sandboxSessionId === null && expectedRuntime.foundrySessionId === null &&
        expectedRuntime.sessionStatus === null && expectedRuntime.latestTurnId === null;
      if (expectedRuntime && !runtimeAbsent &&
          (expectedRuntime.sandboxSessionId === null || expectedRuntime.foundrySessionId === null ||
            expectedRuntime.sessionStatus === null)) {
        return { kind: 'runtime-unknown' as const };
      }
      if (task.state === 'NeedsAttention' && !target && !latestTask.latestSessionEndReason && !runtimeAbsent) {
        return { kind: 'runtime-unknown' as const };
      }
      if (task.state === 'Running' && !target &&
          latestTask.activity !== 'Finishing delivery' && latestTask.latestSessionEndReason !== 'done' &&
          latestTask.pullRequest?.state !== 'open' && !finishingDelivery) {
        return { kind: 'runtime-unknown' as const };
      }
      if (command.action === 'pause' && !target) return { kind: 'session-ended' as const };
      if ((task.state === 'Running' || task.state === 'NeedsAttention') &&
          target?.sessionStatus === 'Active' && target.invocationId) {
        if (command.action === 'pause') return { kind: 'state-changed' as const, state: latestTask.state };
        try {
          const acknowledgement = await this.clientFor(target.agentName).cancel(target.invocationId);
          if (acknowledgement.invocationId !== target.invocationId || acknowledgement.status !== 'cancelled') {
            return { kind: 'cancel-failed' as const };
          }
        } catch {
          return { kind: 'cancel-failed' as const };
        }
        const currentTask = await this.tasks.get(taskId, 1, 0);
        const currentTarget = await this.store.getControlTarget(taskId);
        if (!currentTask || currentTask.state !== latestTask.state ||
            !currentTarget || currentTarget.taskId !== taskId ||
            currentTarget.sandboxSessionId !== target.sandboxSessionId ||
            currentTarget.foundrySessionId !== target.foundrySessionId ||
            currentTarget.invocationId !== target.invocationId) {
          return { kind: 'state-changed' as const, state: currentTask?.state };
        }
      }
      if (endState === 'Paused') {
        const requested = await this.tasks.transition(taskId, 'PauseRequested');
        if (requested.kind !== 'ok') return { kind: 'transitioned' as const, result: requested };
      }
      return { kind: 'transitioned' as const, result: task.state === 'NeedsAttention'
        ? await this.tasks.transition(taskId, endState, false, undefined, undefined, 'NeedsAttention', expectedRuntime)
        : await this.tasks.transition(taskId, endState) };
    });
    if (cancellation.kind === 'cancel-failed') return {
      kind: 'failed', reason: 'Task runtime could not be reached to cancel the active invocation',
    };
    if (cancellation.kind === 'runtime-unknown') return {
      kind: 'unavailable', reason: 'No task runtime session or completed delivery evidence could be found',
    };
    if (cancellation.kind === 'merge-pending' || cancellation.kind === 'session-ended') return {
      kind: 'invalid-transition', reason: 'Delivery is finishing; try again when it completes',
    };
    if (cancellation.kind === 'state-changed') {
      return { kind: 'invalid-transition', reason: cancellation.state
        ? `Task is now ${cancellation.state}` : 'Task not found' };
    }
    const cancelled = cancellation.result;
    if (cancelled.kind !== 'ok') return transitionResult(cancelled.kind);
    let cleanupFailed = false;
    try {
      const ended = await this.store.endTaskSessions(taskId, endState);
      ended.forEach((id) => this.heartbeat.untrack(id));
    } catch (error) {
      cleanupFailed = true;
      this.onError(error);
    }
    if (target) {
      this.heartbeat.untrack(target.sandboxSessionId);
      if (endState === 'Cancelled') {
        try {
          await this.clientFor(target.agentName).deleteSession(target.foundrySessionId);
        } catch (error) {
          cleanupFailed = true;
          this.onError(error);
        }
      }
    }
    return cleanupFailed ? { kind: 'failed', reason: `Task is ${endState}, but sandbox cleanup could not be completed` }
      : { kind: 'ok', task: cancelled.task };
  }

  private async recover(task: TaskDetail, steering?: string): Promise<TaskControlResult> {
    if (task.state !== 'NeedsAttention') return { kind: 'invalid-transition' };
    // Counted from here, so a recovery under way at Dan's "Stop" is paused once it has claimed the task and started it.
    const { finish } = this.beginStart(task.id);
    let claimed = false;
    try {
      return await this.startRecovery(task, () => { claimed = true; }, steering);
    } finally {
      await finish(claimed);
    }
  }

  private async startRecovery(task: TaskDetail, onClaimed: () => void, steering?: string): Promise<TaskControlResult> {
    const recoveryStore = this.recoveryStore;
    const workspaceFor = this.workspaceFor;
    if (!recoveryStore || !workspaceFor) return { kind: 'unavailable' };
    const workspace = await workspaceFor(task);
    if (!workspace?.repository || !workspace.defaultBranch || !workspace.branch) return { kind: 'unavailable' };

    const claimResult = await recoveryStore.claimRecovery(task.id, this.owner, this.leaseSeconds);
    const failure = recoveryFailureResult(claimResult);
    if (failure) return failure;
    if (claimResult.kind !== 'claimed') return { kind: 'unavailable' };
    onClaimed();
    const claim = claimResult.task;
    let accepted: InvocationAccepted | undefined;
    try {
      if (steering) {
        await this.tasks.recordEvent({
          taskId: task.id, type: 'steered', summary: steering.slice(0, 2000),
          payload: { message: steering }, source: 'dan',
        });
      }
      const history = await this.tasks.get(task.id, recoveryEventLimit, 0);
      if (!history) {
        await this.store.failStart(this.owner, claim, null, 'recovery_task_missing');
        return { kind: 'not-found' };
      }
      const request = await this.taskRequest(task.id, {
        ...claim,
        ...workspace,
        request: clipped([
          ...(steering ? [`New steering message:\n${steering}`] : []),
          recoveryPrompt(history),
        ].join('\n\n'), maxRecoveryPromptLength),
      });
      const runnerName = agentName(claim);
      accepted = await this.clientFor(runnerName).startTask(request);
      const sandboxSessionId = await this.store.recordStarted(this.owner, claim, runnerName, accepted);
      this.heartbeat.track({
        sandboxSessionId,
        executionGeneration: claim.executionGeneration,
        foundrySessionId: accepted.sessionId,
        agentName: runnerName,
        invocationId: accepted.invocationId,
      });
      this.scheduleReconciliation(this.reconciliationIntervalMs);
      return { kind: 'ok', task: { ...task, state: 'Running' } };
    } catch (error) {
      if (accepted) {
        await this.clientFor(agentName(claim)).deleteSession(accepted.sessionId).catch(this.onError);
      }
      await this.store.failStart(this.owner, claim, null, 'recovery_start_failed').catch(this.onError);
      this.onStartFailure({ taskId: claim.taskId, reason: 'recovery_start_failed' });
      this.onError(error);
      return { kind: 'failed' };
    }
  }

  private async acceptCompleted(
    sandbox: RunningSandbox,
    proof?: RunnerCompletionProof,
    knownTaskId?: string,
    reconciliationTask?: StaleRunningTask,
  ): Promise<boolean> {
    const taskId = knownTaskId ?? await this.recoveryStore?.getRunningTaskForSession(sandbox);
    if (!taskId) return false;
    const expectedTask = reconciliationTask ?? { ...sandbox, taskId, sessionStatus: 'Active' as const };
    const isCurrent = () => this.store.isCurrentStaleTask(expectedTask);
    const detail = await this.tasks.get(taskId, recoveryEventLimit, 0);
    if (!detail) return false;
    if (detail.state === 'NeedsAttention') return proof === undefined;
    if (detail.state !== 'Running') return true;
    if (!proof) {
      await this.moveToNeedsAttention(
        expectedTask,
        'The runner finished without current commit-bound delivery proof. Review the task before recovering it.',
        'unverified_completion',
      );
      return true;
    }
    const gate: TaskCompletionGate = async (operation) => this.store.withTaskPolicyLock(taskId, async () => {
      const latestTask = await this.tasks.get(taskId, 1, 0);
      if (!latestTask || latestTask.state !== 'Running' || !await isCurrent()) {
        return { kind: 'not_running' as const };
      }
      return { kind: 'ran' as const, value: await operation() };
    });
    const verified = await gate(() => this.tasks.recordEvent({
      taskId,
      type: 'runner_completion_verified',
      summary: proof.kind === 'runner_completed'
        ? 'Backend verified the current runner reached its final completed state'
        : 'Backend verified completed work and stopped writer; runner cleanup reported a failure',
      payload: {
        sandboxSessionId: sandbox.sandboxSessionId,
        executionGeneration: sandbox.executionGeneration,
        foundrySessionId: sandbox.foundrySessionId,
        invocationId: sandbox.invocationId,
        workCommitSha: proof.workCommitSha,
        ...(proof.kind === 'work_completed_writer_stopped'
          ? { completionKind: proof.kind, cleanupPhases: proof.cleanupPhases } : {}),
      },
      source: 'backend',
    }));
    if (verified.kind === 'not_running') return true;
    const workspace = await this.workspaceFor?.(detail) ?? null;
    const result = workspace && this.verifyDelivery
      ? await this.verifyDelivery(workspace, { ...detail, workCommitSha: proof.workCommitSha }, gate)
      : {
        kind: 'refused' as const,
        reason: 'The task repository or branch could not be verified.',
      };
    if (result.kind === 'not_running') return true;
    return this.store.withTaskPolicyLock(taskId, async () => {
      const latestTask = await this.tasks.get(taskId, recoveryEventLimit, 0);
      if (!latestTask) return false;
      if (latestTask.state !== 'Running' || !await isCurrent()) return true;
      if (result.kind === 'refused') {
        await this.tasks.recordEvent({
          taskId,
          type: 'pull_request_open_refused',
          summary: result.reason,
          payload: { reason: result.reason },
          source: 'backend',
        });
        const transition = await this.tasks.transition(taskId, 'NeedsAttention', false, 'pull_request_open_refused');
        if (transition.kind !== 'ok') return false;
        const ended = await this.store.endTaskSessions(taskId, 'NeedsAttention', true);
        ended.forEach((id) => this.heartbeat.untrack(id));
        return true;
      }
      const ended = await this.store.endTaskSessions(taskId, 'Done', true);
      ended.forEach((id) => this.heartbeat.untrack(id));
      return true;
    });
  }

  private onTaskEvent(event: TaskEventMessage): void {
    if (event.type === 'sandbox_idle_expired' && event.source === 'backend') {
      if (this.reconciliationCursor !== undefined) this.reconciliationWakePending = true;
      this.scheduleReconciliation(0, true);
    }
    if (event.type === 'state_changed') {
      const payload = event.payload;
      const state = typeof payload === 'object' && payload !== null && 'to' in payload
        ? (payload as { to?: unknown }).to
        : undefined;
      const reason = typeof payload === 'object' && payload !== null && 'reason' in payload
        ? (payload as { reason?: unknown }).reason
        : undefined;
      const keepCompletedQuestionSession = state === 'NeedsAttention' && reason === 'session_question';
      if (!keepCompletedQuestionSession &&
        (state === 'Paused' || state === 'NeedsAttention' || state === 'Done' || state === 'Cancelled')) {
        const invocationCompleted = reason === 'pull_request_open_refused' || reason === 'unverified_completion';
        void this.store.endTaskSessions(event.taskId, state, invocationCompleted)
          .then((sessionIds) => sessionIds.forEach((id) => this.heartbeat.untrack(id)))
          .catch(this.onError);
      }
    }
    if (event.type === 'created' || event.type === 'state_changed' || event.type === 'dispatch_retry') {
      this.wake();
    }
  }

  private wake(): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pumping) {
      this.wakePending = true;
      return;
    }
    this.pumping = this.pump().catch(this.onError).finally(() => {
      this.pumping = undefined;
      if (this.wakePending && this.started) {
        this.wakePending = false;
        this.wake();
      }
    });
  }

  private async pump(): Promise<void> {
    while (this.started) {
      let settle!: (taskId: string | null) => void;
      const claim = { pause: false, claimed: new Promise<string | null>(resolve => { settle = resolve; }) };
      this.claiming = claim;
      let result: DispatchClaimResult | undefined;
      try {
        result = await this.store.claimNext(this.owner, this.leaseSeconds, this.maxAttempts);
      } finally {
        this.claiming = undefined;
        settle(result?.kind === 'claimed' ? result.task.taskId : null);
      }
      if (result.kind === 'idle') {
        this.schedule(result.nextAttemptAt);
        return;
      }
      const { task } = result;
      try {
        await this.whileStarting(task.taskId, start => this.startClaim(task, start), claim.pause);
      } catch (error) {
        this.onError(error);
        this.schedule(new Date(this.now() + this.leaseSeconds * 1000).toISOString());
        return;
      }
    }
  }

  /** Puts a claim back in the queue, unless Dan's "Stop" reached it: then `finish` holds it for his Retry (#2762). */
  private async requeue(task: DispatchClaim, start: Start, reason: StartHoldReason, queue: () => Promise<void>): Promise<void> {
    start.hold = () => this.store.holdStart(this.owner, task, reason);
    if (!start.pause) await queue();
  }

  private async startClaim(task: DispatchClaim, start: Start): Promise<void> {
    const transition = await this.tasks.transition(task.taskId, 'Running');
    if (transition.kind !== 'ok') {
      const kind: string = transition.kind;
      const defer = () => this.store.deferClaim(this.owner, task, firstRetryDelayMs);
      if (isCredentialWait(kind)) {
        await this.requeue(task, start, 'credential_unavailable', defer);
      } else if (isCredentialFailure(kind)) {
        await this.store.failStart(this.owner, task, null, 'credential_unavailable');
        this.onStartFailure({ taskId: task.taskId, reason: 'credential_unavailable' });
      } else {
        await this.requeue(task, start, 'foundry_start_rejected', defer);
      }
      return;
    }

    let request: TaskRequest;
    try {
      request = await this.taskRequest(task.taskId, task);
    } catch (error) {
      await this.fail(task, start, error, true);
      return;
    }

    const runnerName = agentName(task);
    let accepted: Awaited<ReturnType<FoundryClient['startTask']>>;
    try {
      accepted = await this.clientFor(runnerName).startTask(request);
    } catch (error) {
      await this.fail(task, start, error, retryableStartFailure(error));
      return;
    }

    let sandboxSessionId: string;
    try {
      sandboxSessionId = await this.store.recordStarted(this.owner, task, runnerName, accepted);
    } catch (error) {
      try { await this.clientFor(runnerName).deleteSession(accepted.sessionId); }
      catch (cleanupError) { this.onError(cleanupError); }
      await this.store.failStart(this.owner, task, null, 'session_persistence_failed');
      this.onStartFailure({ taskId: task.taskId, reason: 'session_persistence_failed' });
      this.onError(error);
      return;
    }
    this.heartbeat.track({
      sandboxSessionId,
      executionGeneration: task.executionGeneration,
      foundrySessionId: accepted.sessionId,
      agentName: runnerName,
      invocationId: accepted.invocationId,
    });
    this.scheduleReconciliation(this.reconciliationIntervalMs);
  }

  private async taskRequest(
    taskId: string,
    task: Pick<TaskRecord, 'agent' | 'request' | 'modelOverride' | 'reasoningOverride'> & TaskWorkspace,
  ): Promise<TaskRequest> {
    const stored = await this.settings.read();
    const providerSettings = task.agent === 'codex'
      ? defaultSettings.codex
      : defaultSettings.copilot;
    const configuredModel = configuredValue(
      stored[`roles.${task.agent}.model`],
      configuredValue(stored[`${task.agent}.model`], providerSettings.model, maxSettingsModelLength),
      maxSettingsModelLength,
    );
    // Both coding providers receive a concrete model. Astra requires an explicit per-task selection.
    const jobDefaultModel = ['default', advancedCodingModel].includes(configuredModel)
      ? defaultSettings.roles[task.agent].model
      : configuredModel;
    const model = task.modelOverride && task.modelOverride !== 'default'
      ? task.modelOverride
      : jobDefaultModel;
    const rawCodexReasoning = configuredValue(
      stored['roles.codex.reasoning_effort'],
      configuredValue(stored['codex.reasoning_effort'], defaultSettings.codex.reasoning, maxSettingsReasoningLength),
      maxSettingsReasoningLength,
    );
    let codexReasoning = rawCodexReasoning;
    if (task.agent === 'codex' && task.reasoningOverride === null && codexReasoning !== 'default') {
      let supported: readonly string[] = [];
      if (this.codexModelCatalogue) {
        const result = await this.codexModelCatalogue.read().catch(() => undefined);
        supported = result?.codex?.models.find((entry) => entry.id === model)?.reasoningEfforts ?? [];
      } else if (this.modelCatalogue) {
        const catalogue = await this.modelCatalogue.read().catch(() => undefined);
        supported = catalogue ? reasoningForModel(catalogue, 'codex', model) : [];
      }
      if (supported.length > 0) {
        if (!supported.includes(codexReasoning)) codexReasoning = 'default';
      } else if (codexReasoning === 'none' || codexReasoning === 'minimal') {
        codexReasoning = 'default';
      }
    }
    const copilotReasoning = configuredValue(
      stored['roles.copilot.reasoning_effort'],
      'none',
      maxSettingsReasoningLength,
    );
    const reasoning = task.agent === 'codex' ? task.reasoningOverride ?? codexReasoning :
      task.reasoningOverride ?? copilotReasoning;
    const request: TaskRequest = task.agent === 'codex'
      ? {
        agent: 'codex',
        task: task.request,
        taskId,
        repository: task.repository,
        defaultBranch: task.defaultBranch,
        branch: task.branch,
        ...(model === 'default' ? {} : { model }),
        ...(reasoning === 'default'
          ? {}
          : { reasoning }),
      }
      : {
        agent: 'copilot',
        task: task.request,
        taskId,
        repository: task.repository,
        defaultBranch: task.defaultBranch,
        branch: task.branch,
        ...(model === 'default' ? {} : { model }),
        ...(reasoning === 'none' || reasoning === 'default' ? {} : { reasoning }),
      };
    return request;
  }

  private async fail(task: DispatchClaim, start: Start, error: unknown, retryable: boolean): Promise<void> {
    if (retryable && task.attemptCount < this.maxAttempts) {
      const delay = Math.min(firstRetryDelayMs * 2 ** (task.attemptCount - 1), maxRetryDelayMs);
      const retryAt = new Date(this.now() + delay).toISOString();
      await this.requeue(task, start, 'foundry_start_rejected', async () => {
        await this.store.failStart(this.owner, task, retryAt, 'foundry_start_rejected');
        this.schedule(retryAt);
      });
      this.onStartFailure({ taskId: task.taskId, reason: 'foundry_start_rejected' });
    } else {
      const refused = error instanceof FoundryClientError &&
        (error.kind === 'auth' || (error.kind === 'http' && error.statusCode !== undefined &&
          error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 408));
      const reason = refused ? 'foundry_start_rejected' : 'foundry_start_failed';
      await this.store.failStart(this.owner, task, null, reason);
      this.onStartFailure({ taskId: task.taskId, reason });
    }
    this.onError(error);
  }

  private schedule(nextAttemptAt: string | null): void {
    if (!this.started || nextAttemptAt === null) return;
    const delay = Math.max(0, Date.parse(nextAttemptAt) - this.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.wake();
    }, delay);
    this.timer.unref();
  }
}
