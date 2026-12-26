import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { WorkPullRequest } from './board.js';
import { pullRequestFlowStages, readFactoryDelivery } from './delivery-summary.js';

const pull: WorkPullRequest = {
  number: 2173, url: 'https://github.com/example/jarvis/pull/2173', state: 'open',
  draft: false, checks: 'pending', mergeSha: null, linkedIssues: [2168],
  headSha: 'a'.repeat(40), mergeableState: 'unstable',
  checkRuns: [{
    name: 'watch', state: 'pending', conclusion: null,
    url: 'https://github.com/example/jarvis/actions/runs/400', runId: 400,
  }],
};

function app(value: WorkPullRequest, actions: 'read' | 'write' = 'read', workerFinished = true) {
  return {
    taskStore: { get: vi.fn().mockResolvedValue({
      projectId: '2', state: 'NeedsAttention', workerFinished,
      pullRequest: { number: 2173, url: pull.url, state: 'open' },
      checks: 'passed', checkConclusion: 'success',
    }) },
    projectStore: { list: async () => [{ id: '2', name: 'Jarvis', repo: 'example/jarvis', active: true }] },
    githubAppTokenIssuer: {
      issueForRepositoryRead: vi.fn(),
      readInstallationPermissions: async () => ({ actions }),
    },
    factoryBoardReader: { readPullRequest: async () => value },
  } as unknown as FastifyInstance;
}

describe('Factory delivery status', () => {
  it('distinguishes a finished worker from pending CI on the current pull request', async () => {
    expect(await readFactoryDelivery(app(pull), '25')).toMatchObject({
      taskId: '25', workerState: 'Finished', headline: 'Waiting for CI', flowStep: 'checks',
      pullRequest: { number: 2173, checks: 'pending', checkRuns: pull.checkRuns },
      explanation: 'watch', canMerge: false, canRerun: false,
    });
  });

  it('offers merge for a finished worker and a clean, green pull request', async () => {
    const green: WorkPullRequest = { ...pull, checks: 'passed', mergeableState: 'clean', checkRuns: [],
      rulesVerified: true, reviewRequired: false };
    expect(await readFactoryDelivery(app(green), '25')).toMatchObject({ flowStep: 'pull_request', headline: 'Ready to merge', canMerge: true });
    expect(await readFactoryDelivery(app(green, 'read', false), '25')).toMatchObject({ canMerge: false });
    expect(await readFactoryDelivery(app({ ...green, checksIncomplete: true }), '25')).toMatchObject({
      flowStep: 'checks', canMerge: false, pullRequest: { checks: null },
    });
  });

  it('allows rerunning failed jobs only when the installation has write access', async () => {
    const cancelled: WorkPullRequest = {
      ...pull, checks: 'failed',
      checkRuns: [{ ...pull.checkRuns![0]!, state: 'failed', conclusion: 'cancelled' }],
    };
    expect(await readFactoryDelivery(app(cancelled), '25')).toMatchObject({
      headline: 'CI needs attention', flowStep: 'checks', canRerun: false,
    });
    expect(await readFactoryDelivery(app(cancelled, 'write'), '25')).toMatchObject({
      canRerun: true, canMerge: false,
    });
    const skipped = { ...pull.checkRuns![0]!, conclusion: 'skipped' };
    expect(await readFactoryDelivery(app({ ...cancelled, checkRuns: [...cancelled.checkRuns!, skipped] }, 'write'), '25'))
      .toMatchObject({ canRerun: true, canMerge: false });
    expect(await readFactoryDelivery(app({ ...pull, checkRuns: [skipped] }), '25'))
      .toMatchObject({ headline: 'No successful checks', canMerge: false, canRerun: false });
    for (const unsupported of [
      { conclusion: 'action_required', runId: 401 },
      { conclusion: 'stale', runId: 402 },
      { conclusion: 'failure', runId: null },
    ]) {
      const notRunnable: WorkPullRequest = { ...cancelled,
        checkRuns: [{ ...cancelled.checkRuns![0]!, ...unsupported }] };
      expect(await readFactoryDelivery(app(notRunnable, 'write'), '25')).toMatchObject({ canRerun: false });
    }
    expect(await readFactoryDelivery(app({ ...cancelled, checksIncomplete: true }, 'write'), '25'))
      .toMatchObject({ canRerun: false });
  });

  it('keeps checks, review, queue membership, and merge as separate evidence-backed stages', async () => {
    const queued: WorkPullRequest = { ...pull, checks: 'passed', mergeableState: 'clean', checkRuns: [],
      baseBranch: 'release/2026', rulesVerified: true, mergeQueueRequired: true,
      inMergeQueue: true, reviewDecision: 'APPROVED', reviewRequired: true,
      reviewUrl: pull.url };
    expect(pullRequestFlowStages(queued)).toEqual([
      { id: 'queued', label: 'Queued', state: 'complete' },
      { id: 'working', label: 'Coding', state: 'complete' },
      { id: 'pull_request', label: 'PR open', state: 'complete', url: pull.url },
      { id: 'checks', label: 'Checks', state: 'complete' },
      { id: 'review', label: 'Review', state: 'complete', url: pull.url, detail: 'approved' },
      { id: 'merge_queue', label: 'Merge queue', state: 'current', detail: 'In queue' },
      { id: 'merged', label: 'Merged', state: 'pending' },
    ]);
    expect(pullRequestFlowStages({ ...queued, inMergeQueue: false }).some((stage) =>
      stage.id === 'merge_queue' && stage.state === 'pending')).toBe(true);
    expect(await readFactoryDelivery(app(queued), '25')).toMatchObject({
      flowStep: 'merge_queue', canMerge: false, baseBranch: 'release/2026', rulesVerified: true,
      flowStages: expect.arrayContaining([{ id: 'merge_queue', label: 'Merge queue', state: 'current', detail: 'In queue' }]),
    });
  });

  it('shows observed optional checks, and only shows review when required or evidenced', () => {
    const docs: WorkPullRequest = { ...pull, checksRequired: false, reviewRequired: true,
      reviewDecision: 'REVIEW_REQUIRED', rulesVerified: true };
    const library: WorkPullRequest = { ...pull, checksRequired: true, reviewRequired: false, rulesVerified: true };
    const prototype: WorkPullRequest = { ...pull, openedAt: new Date(Date.now() - 121_000).toISOString(),
      checks: 'passed', checksIncomplete: false, checksObserved: false,
      checkRuns: [], checksRequired: false, reviewRequired: false, rulesVerified: true };
    const ids = (value: WorkPullRequest) => pullRequestFlowStages(value).map((stage) => stage.id);
    expect(ids(docs)).toEqual(['queued', 'working', 'pull_request', 'checks', 'review', 'merged']);
    expect(ids(library)).toEqual(['queued', 'working', 'pull_request', 'checks', 'merged']);
    expect(ids(prototype)).toEqual(['queued', 'working', 'pull_request', 'merged']);
    expect(ids({ ...prototype, state: 'merged' })).toEqual(['queued', 'working', 'pull_request', 'merged']);
    const observedOptionalChecks: WorkPullRequest = { ...prototype, checks: 'failed', checksObserved: true,
      checkRuns: [{ name: 'legacy', state: 'failed', conclusion: 'failure', url: null, runId: null }] };
    expect(pullRequestFlowStages(observedOptionalChecks).map((stage) => stage.id)).toContain('checks');
    expect(pullRequestFlowStages(observedOptionalChecks).find((stage) => stage.id === 'checks')?.state).toBe('blocked');
    expect(pullRequestFlowStages({ ...prototype, reviewDecision: 'CHANGES_REQUESTED' }).map((stage) => stage.id))
      .toContain('review');
  });

  it('uses one repository-read token for the live pull request and never asks for administration scope', async () => {
    const fixture = app({ ...pull, checksRequired: false, checksObserved: true, checks: 'pending' });
    const issuer = fixture.githubAppTokenIssuer as unknown as { issueForRepositoryRead: ReturnType<typeof vi.fn>; issueWithPermissions?: ReturnType<typeof vi.fn> };
    issuer.issueForRepositoryRead.mockResolvedValue('read-token');
    await readFactoryDelivery(fixture, '25');
    expect(issuer.issueForRepositoryRead).toHaveBeenCalledOnce();
    expect(issuer.issueWithPermissions).toBeUndefined();
  });

  it('omits checks after the verified no-check grace without claiming CI passed', async () => {
    const oldNoChecks: WorkPullRequest = { ...pull, openedAt: new Date(Date.now() - 121_000).toISOString(),
      checks: 'pending', checksRequired: false, checksObserved: false, checksIncomplete: false, checkRuns: [],
      reviewRequired: false, rulesVerified: true, mergeableState: 'clean' };
    expect(await readFactoryDelivery(app(oldNoChecks), '25')).toMatchObject({
      headline: 'Ready to merge', flowStep: 'pull_request', canMerge: true,
      explanation: 'No CI is required. Ready to merge.',
      pullRequest: { checks: 'pending' },
    });
    const stages = (await readFactoryDelivery(app(oldNoChecks), '25'))?.flowStages;
    expect(stages?.some((stage) => stage.id === 'checks')).toBe(false);

    const recent = { ...oldNoChecks, openedAt: new Date(Date.now() - 30_000).toISOString() };
    expect(await readFactoryDelivery(app(recent), '25')).toMatchObject({
      headline: 'Waiting for CI', flowStep: 'checks', canMerge: false,
      flowStages: expect.arrayContaining([{ id: 'checks', label: 'Checks', state: 'current' }]),
    });
    const reviewOnly = { ...oldNoChecks, reviewRequired: true, reviewDecision: null };
    expect(await readFactoryDelivery(app(reviewOnly), '25')).toMatchObject({
      headline: 'Waiting for review', flowStep: 'review', canMerge: false,
    });
    expect((await readFactoryDelivery(app(reviewOnly), '25'))?.flowStages?.some((stage) => stage.id === 'checks'))
      .toBe(false);
  });

  it('preserves last-known merged evidence when GitHub is unavailable', async () => {
    const merged = { ...pull, state: 'merged' as const, mergeSha: 'c'.repeat(40), baseBranch: 'release/2026' };
    const fixture = app({ ...pull, state: 'merged', mergeSha: 'c'.repeat(40), baseBranch: 'release/2026' } as WorkPullRequest);
    const taskStore = fixture.taskStore as unknown as { get: ReturnType<typeof vi.fn> };
    taskStore.get.mockResolvedValue({ projectId: '2', state: 'Done', workerFinished: true,
      pullRequest: { number: 2173, url: pull.url, state: 'merged' }, startedAt: '2026-01-01' });
    const reader = fixture.factoryBoardReader as unknown as { readPullRequest: (repo: string, token: string, number: number) => Promise<WorkPullRequest> };
    reader.readPullRequest = vi.fn().mockRejectedValue(new Error('offline'));
    const status = await readFactoryDelivery(fixture, '25');
    expect(status).toMatchObject({ flowStep: 'merged', headline: 'Pull request merged',
      flowStages: [{ id: 'queued', state: 'complete' }, { id: 'working', state: 'complete' },
        { id: 'pull_request', state: 'complete', url: pull.url }, { id: 'merged', state: 'complete' }] });
    expect(merged.state).toBe('merged');
  });

  it('never looks up a deployment for a merge into a round branch', async () => {
    const fixture = app({ ...pull, state: 'merged', mergeSha: 'c'.repeat(40), baseBranch: 'round/windows-1' });
    const issueForActions = vi.fn(async () => 'actions-token');
    Object.assign(fixture.githubAppTokenIssuer!, { issueForActions });
    expect((await readFactoryDelivery(fixture, '25'))?.deployment).toEqual({ status: 'unknown', url: null });
    expect(issueForActions).not.toHaveBeenCalled();
  });

  it('marks a worker that failed before PR creation and still ends the rail at merge', async () => {
    const fixture = app(pull);
    const taskStore = fixture.taskStore as unknown as { get: ReturnType<typeof vi.fn> };
    taskStore.get.mockResolvedValue({ projectId: '2', state: 'NeedsAttention', workerFinished: false,
      latestSessionEndReason: 'crashed', pullRequest: null, startedAt: '2026-01-01', activity: 'Worker failed' });
    const status = await readFactoryDelivery(fixture, '25');
    expect(status?.flowStages).toEqual([
      { id: 'queued', label: 'Queued', state: 'complete' },
      { id: 'working', label: 'Coding', state: 'blocked', detail: 'Worker needs attention' },
      { id: 'pull_request', label: 'PR open', state: 'pending' },
      { id: 'merged', label: 'Merged', state: 'pending' },
    ]);
  });

  it('never reports Finished when an agent ended normally without a pull request, and exposes start_again and GitHub actions', async () => {
    const fixture = app(pull);
    const taskStore = fixture.taskStore as unknown as { get: ReturnType<typeof vi.fn> };
    taskStore.get.mockResolvedValue({
      projectId: '2', issueNumber: 2168, branch: 'jarvis/task-25', state: 'NeedsAttention',
      workerFinished: true, latestSessionEndReason: 'done', pullRequest: null,
      startedAt: '2026-01-01', activity: null,
    });
    const projectStore = fixture.projectStore as unknown as { list: () => Promise<unknown[]> };
    projectStore.list = async () => [{ id: '2', name: 'Jarvis', repo: 'example/jarvis', default_branch: 'main', active: true }];
    const reader = fixture.factoryBoardReader as unknown as {
      readIssue: ReturnType<typeof vi.fn>;
      readBranch: ReturnType<typeof vi.fn>;
    };
    reader.readIssue = vi.fn().mockResolvedValue({
      number: 2168, url: 'https://github.com/example/jarvis/issues/2168', state: 'open', stateReason: null,
    });
    reader.readBranch = vi.fn().mockResolvedValue({ name: 'jarvis/task-25', exists: true });
    const issuer = fixture.githubAppTokenIssuer as unknown as { issueForRepositoryRead: ReturnType<typeof vi.fn> };
    issuer.issueForRepositoryRead.mockResolvedValue('read-token');

    const status = await readFactoryDelivery(fixture, '25');
    expect(issuer.issueForRepositoryRead).toHaveBeenCalledOnce();
    expect(status).toMatchObject({
      workerState: 'Needs attention',
      headline: 'Agent stopped without a pull request',
      canStartAgain: true,
      issue: { number: 2168, state: 'open', stateReason: null },
      branch: { name: 'jarvis/task-25', exists: true },
      githubActions: ['close_issue_done', 'close_issue_not_planned', 'delete_branch'],
    });
    expect(status?.headline).not.toBe('Finished');
    expect(status?.workerState).not.toBe('Finished');
    expect(status?.flowStages).toEqual([
      { id: 'queued', label: 'Queued', state: 'complete' },
      { id: 'working', label: 'Coding', state: 'blocked', detail: 'Agent stopped without a pull request' },
      { id: 'pull_request', label: 'PR open', state: 'pending' },
      { id: 'merged', label: 'Merged', state: 'pending' },
    ]);
  });

  it('reports a closed-unmerged PR and keeps cancelled tasks reachable with valid cleanup actions', async () => {
    const closedPull: WorkPullRequest = { ...pull, state: 'closed' };
    const fixture = app(closedPull);
    const taskStore = fixture.taskStore as unknown as { get: ReturnType<typeof vi.fn> };
    taskStore.get.mockResolvedValue({
      projectId: '2', issueNumber: 2168, branch: 'jarvis/task-25', state: 'Cancelled',
      workerFinished: true, latestSessionEndReason: 'done',
      pullRequest: { number: 2173, url: pull.url, state: 'closed' },
      startedAt: '2026-01-01', activity: null,
    });
    const projectStore = fixture.projectStore as unknown as { list: () => Promise<unknown[]> };
    projectStore.list = async () => [{ id: '2', name: 'Jarvis', repo: 'example/jarvis', default_branch: 'main', active: true }];
    const reader = fixture.factoryBoardReader as unknown as {
      readPullRequest: ReturnType<typeof vi.fn>;
      readIssue: ReturnType<typeof vi.fn>;
      readBranch: ReturnType<typeof vi.fn>;
    };
    reader.readPullRequest = vi.fn().mockResolvedValue(closedPull);
    reader.readIssue = vi.fn().mockResolvedValue({
      number: 2168, url: 'https://github.com/example/jarvis/issues/2168', state: 'open', stateReason: null,
    });
    reader.readBranch = vi.fn().mockResolvedValue({ name: 'jarvis/task-25', exists: true });

    const status = await readFactoryDelivery(fixture, '25');
    expect(status).toMatchObject({
      workerState: 'Cancelled',
      headline: 'Pull request closed without merging',
      canMerge: false,
      canStartAgain: false,
      githubActions: ['close_issue_done', 'close_issue_not_planned', 'reopen_pull_request', 'delete_branch'],
    });
    expect(status?.flowStages).toEqual([
      { id: 'queued', label: 'Queued', state: 'complete' },
      { id: 'working', label: 'Coding', state: 'complete' },
      { id: 'pull_request', label: 'PR closed', state: 'blocked', url: pull.url, detail: 'Closed without merging' },
      { id: 'merged', label: 'Merged', state: 'pending' },
    ]);
  });

  it('withholds delete/close actions for active or superseded tasks and withholds start_again and reopen_pull_request when the branch is gone', async () => {
    const closedPull: WorkPullRequest = { ...pull, state: 'closed', headBranch: 'jarvis/task-25' };
    const fixture = app(closedPull);
    const taskStore = fixture.taskStore as unknown as {
      get: ReturnType<typeof vi.fn>;
      list?: ReturnType<typeof vi.fn>;
    };
    const projectStore = fixture.projectStore as unknown as { list: () => Promise<unknown[]> };
    projectStore.list = async () => [{ id: '2', name: 'Jarvis', repo: 'example/jarvis', default_branch: 'main', active: true }];
    const reader = fixture.factoryBoardReader as unknown as {
      readPullRequest: ReturnType<typeof vi.fn>;
      readIssue: ReturnType<typeof vi.fn>;
      readBranch: ReturnType<typeof vi.fn>;
    };
    reader.readIssue = vi.fn().mockResolvedValue({
      number: 2168, url: 'https://github.com/example/jarvis/issues/2168', state: 'open', stateReason: null,
    });

    // 1. Deleted branch disables canStartAgain and reopen_pull_request
    taskStore.get.mockResolvedValue({
      id: '25', projectId: '2', issueNumber: 2168, branch: 'jarvis/task-25', state: 'NeedsAttention',
      workerFinished: true, latestSessionEndReason: 'done',
      pullRequest: null, createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01', activity: null,
    });
    reader.readBranch = vi.fn().mockResolvedValue({ name: 'jarvis/task-25', exists: false });
    const deletedBranchStatus = await readFactoryDelivery(fixture, '25');
    expect(deletedBranchStatus?.canStartAgain).toBe(false);
    expect(deletedBranchStatus?.githubActions).toEqual(['close_issue_done', 'close_issue_not_planned']);

    taskStore.get.mockResolvedValue({
      id: '25', projectId: '2', issueNumber: 2168, branch: 'jarvis/task-25', state: 'Cancelled',
      workerFinished: true, latestSessionEndReason: 'cancelled',
      pullRequest: { number: 2173, url: pull.url, state: 'closed' },
      createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01', activity: null,
    });
    reader.readPullRequest = vi.fn().mockResolvedValue(closedPull);
    const goneHeadStatus = await readFactoryDelivery(fixture, '25');
    expect(goneHeadStatus?.githubActions).not.toContain('reopen_pull_request');

    // 2. Active Running task with idle_expired and open PR is not "Session expired" and offers no close/delete actions
    reader.readBranch = vi.fn().mockResolvedValue({ name: 'jarvis/task-25', exists: true });
    reader.readPullRequest = vi.fn().mockResolvedValue(pull);
    taskStore.get.mockResolvedValue({
      id: '25', projectId: '2', issueNumber: 2168, branch: 'jarvis/task-25', state: 'Running',
      workerFinished: false, latestSessionEndReason: 'idle_expired',
      pullRequest: { number: 2173, url: pull.url, state: 'open' },
      createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01', activity: null,
    });
    const prWaitingStatus = await readFactoryDelivery(fixture, '25');
    expect(prWaitingStatus?.workerState).toBe('Finished');
    expect(prWaitingStatus?.githubActions).toEqual([]);

    // 3. Cancelled task superseded by a newer live task on the same issue withholds close_issue_* and delete_branch
    taskStore.get.mockResolvedValue({
      id: '25', projectId: '2', issueNumber: 2168, branch: 'jarvis/task-25', state: 'Cancelled',
      workerFinished: false, latestSessionEndReason: 'cancelled', pullRequest: null,
      createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01', activity: null,
    });
    taskStore.list = vi.fn().mockResolvedValue([
      { id: '25', projectId: '2', issueNumber: 2168, branch: 'jarvis/task-25', state: 'Cancelled', createdAt: '2026-01-01T00:00:00Z' },
      { id: '26', projectId: '2', issueNumber: 2168, branch: 'jarvis/task-26', state: 'Running', createdAt: '2026-01-02T00:00:00Z' },
    ]);
    const supersededStatus = await readFactoryDelivery(fixture, '25');
    expect(supersededStatus?.githubActions).toEqual([]);
  });
});
