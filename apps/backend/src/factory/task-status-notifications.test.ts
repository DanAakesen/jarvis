import type { FactoryDeliverySummary, TaskEventMessage } from '@jarvis/contracts';
import { expect, it, vi } from 'vitest';
import type { GithubWebhookMapping } from '../github/webhook-mapping.js';
import { factoryActivityContent } from '../push/activitykit-routes.js';
import { activityPayload } from '../push/activitykit.js';
import { createTaskStatusNotificationHandler, taskStatusMessage } from './task-status-notifications.js';

const url = 'https://github.com/example/project/pull/41';
const head = 'a'.repeat(40);
const check: GithubWebhookMapping = {
  kind: 'check_run', repository: 'example/project', headSha: head, pullRequestNumbers: [41],
  id: 100, name: 'CI', status: 'completed', conclusion: 'success', branch: 'feature',
  defaultBranch: 'main', completedAt: null,
};
const completedWorker = { state: 'Done' as const, latestSessionEndReason: 'done' as const, startedAt: '2026-01-01' };
function summary(step: FactoryDeliverySummary['flowStep']): FactoryDeliverySummary {
  return {
    taskId: '4', projectName: 'Example', flowStep: step, workerState: 'Finished',
    headline: 'Pull request', explanation: null, checkedAt: '2026-01-01', deployment: null,
    canMerge: false, canRerun: false,
    pullRequest: { number: 41, url, headSha: head, state: step === 'merged' ? 'merged' : 'open',
      checks: step === 'review' ? 'passed' : 'pending', checkRuns: [] },
  };
}
function taskEvent(type: string, payload: unknown): TaskEventMessage {
  return { taskId: '4', id: '17', type, source: 'backend', at: '2026-01-01', payloadTruncated: false, summary: null, payload };
}
function setup() {
  const deliver = vi.fn().mockResolvedValue(true);
  const onMessage = vi.fn();
  const handler = createTaskStatusNotificationHandler({
    tasks: { get: vi.fn().mockResolvedValue({ originMessageId: '11', title: 'P11-15: Improve the weather tool', pullRequest: { number: 41, url, state: 'open' } }) },
    conversations: { getMessageSessionId: async (id) => id === '11' ? '9' : null },
    notifications: { deliver, linkedTasks: async () => ['4'] }, onError: vi.fn(), onMessage,
  });
  return { deliver, handler, onMessage };
}

it('records the queue, accepted sandbox and PR in the initiating chat while the worker can finish before delivery', async () => {
  const { handler, deliver, onMessage } = setup();
  await handler.taskEvent(taskEvent('created', { state: 'Ready' }));
  await handler.taskEvent(taskEvent('sandbox_started', {}));
  await handler.taskEvent(taskEvent('pull_request_opened', { url }));
  await handler.taskEvent(taskEvent('state_changed', { to: 'Done', pullRequestUrl: url }));
  expect(deliver.mock.calls.map(([id, state, message]) => [id, state, message.sessionId])).toEqual([
    ['4', 'queued', '9'], ['4', 'working', '9'], ['4', 'pull_request_opened', '9'],
  ]);
  expect(deliver.mock.calls[0]?.[2].text).toBe('P11-15 is queued.');
  deliver.mockResolvedValue(false);
  await handler.taskEvent(taskEvent('sandbox_started', {}));
  expect(onMessage).toHaveBeenCalledTimes(3);
});

it('uses aggregate current-head CI and ignores delayed checks for an earlier head or a different PR', async () => {
  const { handler, deliver } = setup();
  const refresh = vi.fn();
  const read = vi.fn().mockResolvedValue(summary('checks'));
  await handler.webhook(check, read, refresh);
  await handler.webhook({ ...check, conclusion: 'cancelled' }, read, refresh);
  const failed = summary('checks');
  failed.pullRequest!.checks = 'failed';
  read.mockResolvedValue(failed);
  await handler.webhook(check, read, refresh);
  read.mockResolvedValue(summary('review'));
  await handler.webhook({ ...check, headSha: 'b'.repeat(40) }, read, refresh);
  await handler.webhook({ ...check, pullRequestNumbers: [40] }, read, refresh);
  await handler.webhook(check, read, refresh);
  expect(deliver.mock.calls.map(([, state, message]) => [state, message.sessionId])).toEqual([['checks', '9'], ['review', '9']]);
});

it('keeps the Live Activity running through CI and review and ends it on merge', () => {
  for (const step of ['checks', 'review', 'merged'] as const) {
    const content = factoryActivityContent(completedWorker, summary(step));
    const { aps } = JSON.parse(activityPayload(content, 1_000).toString()) as {
      aps: { event: string; 'content-state': { flowStep: string; state: string } };
    };
    expect(aps['content-state'].flowStep).toBe(step);
    expect(aps.event).toBe(step === 'merged' ? 'end' : 'update');
  }
  expect(factoryActivityContent(completedWorker).phase).toBe('done');
});

it('uses the stored title for an uncoded task and keeps sensitive titles out of progress messages', () => {
  expect(taskStatusMessage('25', 'working', undefined, 'Repair map search')).toBe('Repair map search is running.');
  expect(taskStatusMessage('25', 'working', undefined, 'https://example.com/temporary-link')).toBe('Task 25 is running.');
});
