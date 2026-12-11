import { describe, expect, it, vi } from 'vitest';
import type { ChecksLoopStore, FailedCheckRun } from '../database/checks-loop-store.js';
import { createGitHubActionsLogClient } from './actions-logs.js';
import { createChecksLoop } from './checks-loop.js';
import { mapGithubWebhook } from './webhook-mapping.js';

const repository = 'DanAakesen/jarvis';
const runId = 47205065179;

describe('Factory workflow notices', () => {
  it.each([
    { conclusion: 'failure', runner: null, wording: 'was cancelled before a runner started', apiReads: 1 },
    { conclusion: 'failure', runner: 70, wording: 'had cancelled jobs', apiReads: 1 },
    { conclusion: 'cancelled', runner: null, wording: 'was cancelled', apiReads: 0 },
  ] as const)('reports $wording on the existing PR', async ({ conclusion, runner, wording, apiReads }) => {
    const run: FailedCheckRun = {
      repository, runId, workflow: 'Apple Watch build', pullRequestNumber: 2173,
      taskId: '25', taskState: 'Running', failedRunCount: 1, logArtifact: null,
      attempt: 2, notified: false, conclusion,
    };
    const notify = vi.fn<ChecksLoopStore['notify']>();
    const store: ChecksLoopStore = {
      getFailedRun: vi.fn().mockResolvedValue(run),
      listPendingFailedRuns: vi.fn(),
      hasEvent: vi.fn().mockResolvedValue(false),
      notify,
      setLogArtifact: vi.fn(),
    };
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({
      total_count: 1,
      jobs: [{ id: 144606827490, name: 'watch', conclusion: 'cancelled', runner_id: runner, steps: [] }],
    }));
    const workerControl = vi.fn();
    const transition = vi.fn();
    const upload = vi.fn();
    const loop = createChecksLoop({
      store,
      logs: createGitHubActionsLogClient({ issueForActions: async () => 'test' }, fetchImpl),
      blobs: { upload },
      tasks: { transition, recordEvent: vi.fn() },
      controller: { control: workerControl },
      settings: { read: async () => ({}), write: vi.fn() },
    });
    const mapping = mapGithubWebhook('workflow_run', {
      repository: { full_name: repository },
      action: 'completed',
      workflow_run: {
        id: runId, name: run.workflow, event: 'pull_request', head_branch: 'jarvis/task-25',
        head_sha: 'a'.repeat(40), run_number: 1, run_attempt: 2, status: 'completed', conclusion,
        pull_requests: [],
      },
    });
    expect(mapping).toMatchObject({ kind: 'workflow_run', runAttempt: 2 });
    await loop.handleMapping(mapping!);

    expect(notify).toHaveBeenCalledExactlyOnceWith(
      run, expect.stringContaining(`Apple Watch build ${wording} on PR #2173. Rerun this workflow on the existing PR.`),
      expect.stringContaining('PR #2173'),
    );
    expect(notify.mock.calls[0]?.[1]).toContain(`https://github.com/${repository}/actions/runs/${runId}`);
    expect(fetchImpl).toHaveBeenCalledTimes(apiReads);
    expect(upload).not.toHaveBeenCalled();
    expect(workerControl).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
  });
});
