import type { FactoryDeliverySummary } from '@jarvis/contracts';
import type { GithubWebhookMapping } from '../github/webhook-mapping.js';
import { shouldRedact } from '../vault/index.js';
import type { ConversationStore } from '../core/conversation-store.js';
import type { TaskStatusNotificationStore, TaskNotificationState } from '../database/task-status-notification-store.js';
import type { TaskEventMessage, TaskStore } from './task-store.js';

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function validPullRequestUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' &&
      /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/u.test(url.pathname)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function taskStatusNotification(event: TaskEventMessage): {
  state: TaskNotificationState;
  url?: string;
} | undefined {
  if (event.type === 'pull_request_opened' && event.source === 'backend') {
    const url = validPullRequestUrl(object(event.payload)?.url);
    return url ? { state: 'pull_request_opened', url } : undefined;
  }
  if (event.type !== 'state_changed' || event.source !== 'backend') return undefined;
  const state = object(event.payload)?.to;
  if (state !== 'Done' && state !== 'NeedsAttention' && state !== 'Cancelled') return undefined;
  const url = validPullRequestUrl(object(event.payload)?.pullRequestUrl);
  return { state, ...(url ? { url } : {}) };
}

export function taskStatusMessage(
  taskId: string,
  state: TaskNotificationState,
  url?: string,
  title?: string,
  ciPassed = true,
): string {
  const outcome = {
    Done: 'is done', NeedsAttention: 'needs attention', Cancelled: 'was cancelled',
    queued: 'is queued', working: 'is running', pull_request_opened: 'opened a pull request',
    checks: 'is checking the pull request', review: ciPassed ? 'passed CI and is ready for review' : 'is ready for review',
    merge_queue: 'is waiting in the merge queue',
    merged: 'has been merged',
  }[state];
  const plainTitle = title?.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() ?? '';
  const code = /^P\d{1,2}-\d{2,3}\b/u.exec(plainTitle)?.[0];
  const label = code ?? (plainTitle && !shouldRedact(plainTitle) && !/https?:\/\//iu.test(plainTitle)
    ? plainTitle.slice(0, 100).replace(/[\\*_[\]]/gu, '\\$&') : `Task ${taskId}`);
  return `${label} ${outcome}${url ? ` (PR: ${url})` : ''}.`;
}

export function createTaskStatusNotificationHandler(options: {
  readonly tasks: Pick<TaskStore, 'get'>;
  readonly conversations: Pick<ConversationStore, 'getMessageSessionId'>;
  readonly notifications: TaskStatusNotificationStore;
  readonly onMessage?: () => void;
  readonly onError: () => void;
}) {
  async function deliver(taskId: string, state: TaskNotificationState, url?: string, ciPassed = true): Promise<boolean> {
    const task = await options.tasks.get(taskId, 0, 0);
    if (!task?.originMessageId || !options.conversations.getMessageSessionId) return false;
    const sessionId = await options.conversations.getMessageSessionId(task.originMessageId);
    if (!sessionId) return false;
    // A worker can finish while its PR is still awaiting checks or review.
    if (state === 'Done' && (task.pullRequest || url)) return true;
    const link = state === 'queued' || state === 'working' ? undefined : url ?? validPullRequestUrl(task.pullRequest?.url);
    const text = taskStatusMessage(taskId, state, link, task.title, ciPassed);
    const message = { sessionId, text, language: 'en' as const };
    let inserted: boolean;
    try { inserted = await options.notifications.deliver(taskId, state, message); }
    catch { inserted = await options.notifications.deliver(taskId, state, message); }
    if (inserted) options.onMessage?.();
    return true;
  }
  return {
    async taskEvent(event: TaskEventMessage): Promise<boolean> {
      let notification = taskStatusNotification(event);
      if (event.source === 'backend') {
        if (event.type === 'created') notification = { state: 'queued' };
        if (event.type === 'sandbox_started' || event.type === 'state_changed' && object(event.payload)?.to === 'Running') {
          notification = { state: 'working' };
        }
      }
      if (!notification) return false;
      try { return await deliver(event.taskId, notification.state, notification.url); }
      catch { options.onError(); return true; }
    },
    async webhook(mapping: GithubWebhookMapping, read: (id: string) => Promise<FactoryDeliverySummary | null>,
      refreshActivity: (id: string) => void): Promise<void> {
      if (mapping.kind !== 'pull_request' && mapping.kind !== 'check_run' && mapping.kind !== 'workflow_run') return;
      for (const id of await options.notifications.linkedTasks?.(mapping) ?? []) {
        refreshActivity(id);
        const summary = await read(id);
        const pr = summary?.pullRequest;
        if (!pr || !summary) continue;
        const numbers = mapping.kind === 'pull_request' ? [mapping.number] : mapping.pullRequestNumbers;
        if (numbers.length && !numbers.includes(pr.number)) continue;
        // A delayed check for a previous commit must never advance the current PR.
        const signedMerge = mapping.kind === 'pull_request' && mapping.state === 'merged' && pr.state === 'merged';
        if (!signedMerge && pr.headSha !== mapping.headSha) continue;
        if (pr.state === 'closed') continue;
        const url = validPullRequestUrl(pr.url);
        const step = summary.flowStep;
        if (pr.state === 'open' && (step === 'pull_request' || mapping.kind === 'pull_request' && mapping.activity?.action === 'opened')) {
          await deliver(id, 'pull_request_opened', url);
        }
        // Failure and cancellation messages belong to the checks loop, once per workflow attempt.
        if (mapping.kind !== 'pull_request' && (mapping.conclusion === 'failure' || mapping.conclusion === 'cancelled')) continue;
        if (step === 'checks' && (pr.checks === 'failed' || !pr.checks && mapping.kind === 'pull_request')) continue;
        if (step === 'review') {
          const reviewStage = summary.flowStages?.find((stage) => stage.id === 'review');
          if (reviewStage?.state !== 'current') continue;
          const ciPassed = pr.checksRequired !== false && pr.checks === 'passed' &&
            summary.flowStages?.some((stage) => stage.id === 'checks' && stage.state === 'complete') === true;
          if (pr.checksRequired !== false && !ciPassed) continue;
          await deliver(id, 'review', url, ciPassed);
          continue;
        }
        if (step === 'merged' || step === 'merge_queue' || step === 'checks') {
          await deliver(id, step, url);
        }
      }
    },
  };
}
