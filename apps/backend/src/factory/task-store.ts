import type { EventHub } from '../core/event-hub.js';
import type { TaskEventMessage, TaskEventRecord } from '@jarvis/contracts';
import type { TaskState } from './task-lifecycle.js';
export type { TaskEventMessage, TaskEventRecord } from '@jarvis/contracts';

export interface TaskRecord {
  id: string;
  projectId: string;
  issueNumber?: number | null;
  issueLabels?: string[];
  originMessageId: string | null;
  title: string;
  request: string;
  source: 'board' | 'voice' | 'chat';
  agent: 'codex' | 'copilot';
  modelOverride: string | null;
  reasoningOverride: string | null;
  state: TaskState;
  activity: string | null;
  priority: number;
  attemptCount: number;
  nextAttemptAt: string | null;
  branch: string | null;
  pullRequest?: { number: number; url: string; state: 'open' | 'closed' | 'merged' | null } | null;
  checks?: 'pending' | 'passed' | 'failed' | null;
  checkConclusion?: string | null;
  workerFinished?: boolean;
  usageSummary?: { inputTokens: number | null; outputTokens: number | null; costDkk: number | null } | null;
  latestSessionEndReason?: 'done' | 'cancelled' | 'crashed' | 'idle' | 'idle_expired' | null;
  latestSessionEndedAt?: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskUsageRecord {
  id: string | null;
  source: 'sandbox' | 'jarvis_model' | 'voice' | 'codex' | 'copilot';
  metric: 'minutes' | 'input_tokens' | 'output_tokens' | 'turns' | 'premium_requests';
  quantity: number;
  costDkk: number | null;
  sandboxSessionId: string | null;
  at: string;
  estimated: boolean;
}

export interface RecordTaskEventInput {
  taskId: string;
  type: string;
  summary?: string | null;
  payload?: unknown;
  source: TaskEventRecord['source'];
}

export interface TaskDetail extends TaskRecord {
  events: TaskEventRecord[];
  usage: TaskUsageRecord[];
}

export interface RunningTaskContext {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  agent: TaskRecord['agent'];
  state: TaskRecord['state'];
  activity: string | null;
  startedAt: string | null;
  recentEvents: {
    type: string;
    summary: string | null;
    summaryTruncated: boolean;
    source: TaskEventRecord['source'];
    at: string;
  }[];
}

export interface RunningTaskContextSnapshot {
  runningTasks: RunningTaskContext[];
  truncated: boolean;
}

export interface ProactiveTaskStatus {
  id: string;
  projectName: string;
  projectPolicy: 'deliver_pr' | 'complete_without_deployment';
  title: string;
  state: TaskState;
  createdAt: string;
  startedAt: string | null;
  pullRequestState: 'open' | 'closed' | 'merged' | null;
  pullRequestOpenedAt: string | null;
  checks: 'pending' | 'passed' | 'failed' | null;
  latestSessionEndReason: TaskRecord['latestSessionEndReason'];
}

export interface ProactiveTaskSnapshot {
  runningCount: number;
  tasks: ProactiveTaskStatus[];
}

export interface CreateTaskInput {
  issueDeliveryId?: string;
  projectId: string;
  title: string;
  request: string;
  issueNumber?: number;
  source?: 'board' | 'chat';
  originMessageId?: string;
  agent?: 'codex' | 'copilot';
  modelOverride?: string;
  reasoningOverride?: string;
  priority?: number;
}

export interface TaskListFilters {
  projectId?: string;
  agent?: 'codex' | 'copilot';
  state?: TaskState;
  createdAfter?: string;
  createdBefore?: string;
  search?: string;
  limit: number;
  offset: number;
}

export type TaskTransitionResult =
  | { kind: 'ok'; task: TaskRecord }
  | { kind: 'not-found' }
  | { kind: 'credential-unavailable' }
  | { kind: 'renewal-active' }
  | { kind: 'invalid-transition' };

export type ActiveTaskGuardResult<T> =
  | { kind: 'active' }
  | { kind: 'idle'; value: T };

export interface TaskModelConfig {
  agent: TaskRecord['agent'];
  modelOverride: string | null;
  reasoningOverride: string | null;
}

export type TaskModelUpdateResult =
  | { kind: 'ok'; task: TaskRecord }
  | { kind: 'not-found' }
  | { kind: 'not-ready' };

export interface TaskRuntimeVersion {
  sandboxSessionId: string | null;
  foundrySessionId: string | null;
  sessionStatus: 'Starting' | 'Active' | 'Idle' | 'Ended' | 'Crashed' | null;
  latestTurnId: string | null;
}

export interface IssueWorkerChoice {
  agent: TaskRecord['agent'];
  model?: string;
  reasoning?: string;
}

export interface TaskStore {
  rememberIssueWorker?(repository: string, issueNumber: number, worker: IssueWorkerChoice): Promise<void>;
  getIssueWorker?(repository: string, issueNumber: number, projectId: string): Promise<IssueWorkerChoice | null>;
  rememberIssueOrigin?(repository: string, issueNumber: number, messageId: string): Promise<void>;
  getIssueOrigin?(repository: string, issueNumber: number): Promise<string | null>;
  findByIssueDelivery?(deliveryId: string): Promise<TaskRecord | null>;
  readCreation?(submissionId: string): Promise<
    | { kind: 'existing'; fingerprint: string; statusCode: number | null; response: unknown }
    | null
  >;
  claimCreation?(submissionId: string, fingerprint: string): Promise<
    | { kind: 'claimed' }
    | { kind: 'existing'; fingerprint: string; statusCode: number | null; response: unknown }
  >;
  completeCreation?(submissionId: string, statusCode: number, response: unknown): Promise<void>;
  create(input: CreateTaskInput): Promise<TaskRecord | null>;
  findActiveByIssue?(projectId: string, issueNumber: number): Promise<TaskRecord | null>;
  linkIssueNumberIfUnlinked(taskId: string, issueNumber: number): Promise<number | null>;
  list(filters: TaskListFilters): Promise<TaskRecord[]>;
  get(id: string, eventLimit: number, eventOffset: number): Promise<TaskDetail | null>;
  updateModelConfig(id: string, config: TaskModelConfig): Promise<TaskModelUpdateResult>;
  retry(id: string): Promise<TaskTransitionResult>;
  getActiveRepository(id: string, foundrySessionId: string): Promise<string | null>;
  getEventsAfter(taskId: string, eventId: string, limit: number): Promise<TaskEventMessage[]>;
  getRunningContext(): Promise<RunningTaskContextSnapshot>;
  getProactiveSnapshot(): Promise<ProactiveTaskSnapshot>;
  transition(
    id: string,
    state: TaskState,
    completionVerified?: boolean,
    eventReason?: string,
    eventSummary?: string,
    expectedState?: TaskState,
    expectedRuntime?: TaskRuntimeVersion,
  ): Promise<TaskTransitionResult>;
  withNoActiveTasks<T>(operation: () => Promise<T>): Promise<ActiveTaskGuardResult<T>>;
  /** Persist timeline/activity atomically, then publish. Unchanged policy blocks return the existing event without publishing. */
  recordEvent(event: RecordTaskEventInput): Promise<TaskEventMessage>;
}

export type TaskControlCommand =
  | { action: 'steer'; message: string }
  | { action: 'pause' | 'resume' | 'cancel' | 'recover' | 'start_again' };

export type TaskControlResult =
  | { kind: 'ok'; task: TaskRecord }
  | { kind: 'not-found' }
  | { kind: 'invalid-transition'; reason?: string }
  | { kind: 'unavailable'; reason?: string }
  | { kind: 'failed'; reason?: string };

export interface TaskController {
  control(taskId: string, command: TaskControlCommand): Promise<TaskControlResult>;
  /** For Dan's "Stop" (#2762): marks work already starting to be paused, and tells it apart from starts that begin later. */
  pauseStarting?(): StartsAtStop;
}

export interface StartsAtStop {
  /** Tasks whose start is under way; each is paused once it has a session. */
  readonly starting: readonly string[];
  /** The task returned by a queue claim under way at the Stop, or null when it returned none. It is paused too. */
  readonly claimed: Promise<string | null>;
  /** True for a task whose start began after the Stop, such as a queued one that took a freed slot. */
  startedSince(taskId: string): boolean;
}

export type TaskEventHub = EventHub<TaskEventMessage>;
