import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import { FactoryBoardCache } from './board.js';
import { FactoryBoardReadError } from './board-errors.js';
import { sourceSummaryFromBoard } from './cleanup.js';
import { factoryModule } from './index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return status === 204
    ? new Response(null, { status: 204 })
    : new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function createRouteApp(overrides: {
  task?: Record<string, unknown> | null;
  tasks?: Record<string, unknown>[];
  controlResult?: unknown;
  permissions?: Record<string, 'read' | 'write'>;
  readIssue?: (repo: string, token: string, issueNumber: number) => Promise<unknown>;
  readBranch?: (repo: string, token: string, branch: string) => Promise<unknown>;
  readPullRequest?: (repo: string, token: string, pullRequestNumber: number) => Promise<unknown>;
} = {}) {
  const app = Fastify();
  const task = overrides.task === undefined ? {
    id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
    state: 'NeedsAttention', workerFinished: true, latestSessionEndReason: 'done',
    pullRequest: null, activity: null, createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z',
  } : overrides.task;
  const control = vi.fn().mockResolvedValue(overrides.controlResult ?? { kind: 'ok', task: { ...task, state: 'Running' } });
  const publishFactoryBoardChange = vi.fn();
  const factoryBoardCache = new FactoryBoardCache();
  const permissions = overrides.permissions ?? { issues: 'write', pull_requests: 'write', contents: 'write' };
  const issuer: GitHubAppTokenIssuer = {
    issue: vi.fn(async () => 'default-token'),
    issueForRepositoryRead: vi.fn(async () => 'read-token'),
    readInstallationPermissions: vi.fn(async () => permissions),
    issueWithPermissions: vi.fn(async () => 'scoped-write-token'),
  };

  Object.assign(app, {
    taskStore: {
      get: vi.fn(async (id: string) => id === '25' ? task : null),
      list: vi.fn(async () => overrides.tasks ?? (task ? [task] : [])),
    },
    projectStore: { list: vi.fn(async () => [{ id: '2', name: 'App', repo: 'acme/app', default_branch: 'main', active: true }]) },
    releaseViewStore: { read: vi.fn(async () => ({ pullRequests: [], deployments: [] })) },
    githubIssueClient: {
      readIssue: vi.fn(async () => ({
        number: 42, url: 'https://github.com/acme/app/issues/42', title: 'Issue 42',
        body: '', state: 'open', labels: [], isPullRequest: false,
      })),
    },
    systemHealthDiagnostics: { recordWork: vi.fn() },
    taskController: { control },
    githubAppTokenIssuer: issuer,
    factoryBoardCache,
    factoryBoardReader: {
      read: vi.fn(async () => ({
        issues: [{
          number: 42, url: 'https://github.com/acme/app/issues/42', title: 'Issue 42',
          taskCode: null, labels: [], worker: null, state: 'open',
          updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [],
        }],
        pullRequests: [],
      })),
      issuePullRequests: vi.fn(async () => []),
      readPullRequest: overrides.readPullRequest ?? vi.fn(),
      readIssue: overrides.readIssue ?? vi.fn(async () => ({
        number: 42, url: 'https://github.com/acme/app/issues/42', state: 'open', stateReason: null,
      })),
      readBranch: overrides.readBranch ?? vi.fn(async () => ({ name: 'jarvis/task-25', exists: true })),
      listBranches: vi.fn(async () => ['main', 'jarvis/task-25']),
    },
    publishFactoryBoardChange,
  });

  await factoryModule.registerRoutes!(app);
  await app.ready();
  return { app, control, publishFactoryBoardChange, factoryBoardCache };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Factory owner routes', () => {
  it('requires confirmed: true, executes GitHub actions on server-owned targets, invalidates the board, and works after Cancel', async () => {
    const githubCalls: { method: string; url: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      githubCalls.push({ method, url });
      if (method === 'GET' && url.endsWith('/issues/42')) return jsonResponse({ number: 42, state: 'open' });
      if (method === 'PATCH' && url.endsWith('/issues/42')) return jsonResponse({ number: 42, state: 'closed', state_reason: 'completed' });
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    const { app, publishFactoryBoardChange } = await createRouteApp({
      task: {
        id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
        state: 'Cancelled', workerFinished: true, latestSessionEndReason: 'done',
        pullRequest: null, activity: null, startedAt: '2026-01-01T00:00:00Z',
      },
    });
    try {
      const unconfirmed = await app.inject({
        method: 'POST', url: '/factory/tasks/25/github-actions',
        payload: { kind: 'close_issue_done', confirmed: false },
      });
      expect(unconfirmed.statusCode).toBe(400);

      // Client-supplied issueNumber is stripped and never overrides the task's own issue #42
      const ok = await app.inject({
        method: 'POST', url: '/factory/tasks/25/github-actions',
        payload: { kind: 'close_issue_done', confirmed: true, issueNumber: 999 },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ action: 'close_issue_done', status: 'closed', changed: true });
      expect(publishFactoryBoardChange).toHaveBeenCalledWith('2', 'factory_action', expect.any(String));
      expect(githubCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
        'GET https://api.github.com/repos/acme/app/issues/42',
        'PATCH https://api.github.com/repos/acme/app/issues/42',
      ]);
    } finally {
      await app.close();
    }
  });

  it('returns 403 with a clear missing-permission message when the GitHub App lacks permission', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      if (method === 'GET' && url.endsWith('/repos/acme/app')) return jsonResponse({ default_branch: 'main' });
      if (method === 'GET' && url.includes('/pulls?state=open&head=')) return jsonResponse([]);
      if (method === 'GET' && url.endsWith('/git/ref/heads/jarvis/task-25')) return jsonResponse({ ref: 'refs/heads/jarvis/task-25' });
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    const { app } = await createRouteApp({ permissions: { issues: 'read', pull_requests: 'read', contents: 'read' } });
    try {
      const response = await app.inject({
        method: 'POST', url: '/factory/tasks/25/github-actions',
        payload: { kind: 'delete_branch', confirmed: true },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: 'The GitHub App lacks permission contents: write.' });
    } finally {
      await app.close();
    }
  });

  it('requires paid-run confirmation before start_again and starts when confirm: true', async () => {
    const { app, control } = await createRouteApp();
    try {
      const prompt = await app.inject({
        method: 'POST', url: '/factory/tasks/25/controls',
        payload: { action: 'start_again' },
      });
      expect(prompt.statusCode).toBe(409);
      expect(prompt.json()).toEqual({
        error: 'Starting this task again starts a paid agent run. Confirm to continue.',
        reason: 'paid_run_confirmation_required',
        confirmationRequired: true,
      });
      expect(control).not.toHaveBeenCalled();

      const started = await app.inject({
        method: 'POST', url: '/factory/tasks/25/controls',
        payload: { action: 'start_again', confirm: true },
      });
      expect(started.statusCode).toBe(200);
      expect(control).toHaveBeenCalledExactlyOnceWith('25', { action: 'start_again' });
    } finally {
      await app.close();
    }
  });

  it('cancels the agent only without closing the issue or deleting the branch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { app, control } = await createRouteApp({
      task: {
        id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
        state: 'Running', workerFinished: false, latestSessionEndReason: null,
        pullRequest: null, activity: 'Coding', startedAt: '2026-01-01T00:00:00Z',
      },
      controlResult: { kind: 'ok', task: { id: '25', state: 'Cancelled' } },
    });
    try {
      const response = await app.inject({
        method: 'POST', url: '/factory/tasks/25/controls',
        payload: { action: 'cancel' },
      });
      expect(response.statusCode).toBe(200);
      expect(control).toHaveBeenCalledExactlyOnceWith('25', { action: 'cancel' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('lists stopped tasks with GitHub leftovers, drops cleaned tasks, and reuses board cache with zero per-task calls', async () => {
    const app = Fastify();
    const factoryBoardCache = new FactoryBoardCache();
    const baseTask = { agent: 'codex' as const, attemptCount: 1, activity: null };
    const project2Tasks = [
      // 1. Cancelled with open issue, open PR, and existing branch (delete_branch blocked by open PR)
      {
        ...baseTask,
        id: '101', projectId: '2', issueNumber: 10, branch: 'jarvis/task-101', title: 'Cancelled with open PR',
        state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
        pullRequest: { number: 70, url: 'https://github.com/acme/app/pull/70', state: 'open' },
        createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
        finishedAt: '2026-01-01T04:00:00.000Z',
      },
      // 2. Session expired with closed issue and existing branch
      {
        ...baseTask,
        id: '102', projectId: '2', issueNumber: 11, branch: 'jarvis/task-102', title: 'Expired session',
        state: 'Running', workerFinished: false, latestSessionEndReason: 'idle_expired',
        latestSessionEndedAt: '2026-01-01T03:00:00.000Z',
        pullRequest: null, createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T01:00:00.000Z', finishedAt: null,
      },
      // 3. Ended normally without a PR; open issue, branch already deleted
      {
        ...baseTask,
        id: '103', projectId: '2', issueNumber: 12, branch: 'jarvis/task-103', title: 'Stopped without PR',
        state: 'NeedsAttention', workerFinished: true, latestSessionEndReason: 'done',
        latestSessionEndedAt: '2026-01-01T02:00:00.000Z',
        pullRequest: null, createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T01:00:00.000Z', finishedAt: null,
      },
      // 4. PR closed without merging; issue closed, branch still exists
      {
        ...baseTask,
        id: '104', projectId: '2', issueNumber: 13, branch: 'jarvis/task-104', title: 'Closed unmerged PR',
        state: 'NeedsAttention', workerFinished: true, latestSessionEndReason: 'done',
        pullRequest: { number: 71, url: 'https://github.com/acme/app/pull/71', state: 'closed' },
        createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
        finishedAt: '2026-01-01T01:30:00.000Z',
      },
      // 5. Cancelled with nothing left (issue closed, PR closed, branch deleted) -> must drop out
      {
        ...baseTask,
        id: '105', projectId: '2', issueNumber: 14, branch: 'jarvis/task-105', title: 'Fully cleaned up',
        state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
        pullRequest: { number: 72, url: 'https://github.com/acme/app/pull/72', state: 'closed' },
        createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
        finishedAt: '2026-01-01T05:00:00.000Z',
      },
      // 6. Done + idle_expired + merged PR with branch still around -> MUST NEVER be listed
      {
        ...baseTask,
        id: '106', projectId: '2', issueNumber: 15, branch: 'jarvis/task-106', title: 'Merged normally',
        state: 'Done', workerFinished: true, latestSessionEndReason: 'idle_expired',
        pullRequest: { number: 73, url: 'https://github.com/acme/app/pull/73', state: 'merged' },
        createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
        finishedAt: '2026-01-01T05:30:00.000Z',
      },
      // 7. Cancelled task pointing at default branch only with closed issue -> drops out
      {
        ...baseTask,
        id: '107', projectId: '2', issueNumber: 16, branch: 'main', title: 'Default branch only',
        state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
        pullRequest: null, createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T01:00:00.000Z', finishedAt: '2026-01-01T05:45:00.000Z',
      },
      // 8. Healthy Running + idle_expired task waiting on open PR -> MUST NEVER be listed
      {
        ...baseTask,
        id: '108', projectId: '2', issueNumber: 17, branch: 'jarvis/task-108', title: 'Healthy PR waiting',
        state: 'Running', workerFinished: false, latestSessionEndReason: 'idle_expired',
        latestSessionEndedAt: '2026-01-01T05:50:00.000Z',
        pullRequest: { number: 74, url: 'https://github.com/acme/app/pull/74', state: 'open' },
        createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z', finishedAt: null,
      },
      // 9. Superseded Cancelled task on issue #18 which has newer live task 110 -> MUST be skipped
      {
        ...baseTask,
        id: '109', projectId: '2', issueNumber: 18, branch: 'jarvis/task-109', title: 'Old cancelled attempt',
        state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
        pullRequest: null, createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T01:00:00.000Z', finishedAt: '2026-01-01T02:00:00.000Z',
      },
      {
        ...baseTask,
        id: '110', projectId: '2', issueNumber: 18, branch: 'jarvis/task-110', title: 'New live attempt',
        state: 'Running', workerFinished: false, latestSessionEndReason: null,
        pullRequest: null, createdAt: '2026-01-02T00:00:00.000Z',
        startedAt: '2026-01-02T00:01:00.000Z', finishedAt: null,
      },
      // 10. Closed unmerged PR with open issue and deleted branch -> listed, but reopen_pull_request withheld
      {
        ...baseTask,
        id: '111', projectId: '2', issueNumber: 19, branch: 'jarvis/task-111', title: 'Closed PR gone branch',
        state: 'NeedsAttention', workerFinished: true, latestSessionEndReason: 'done',
        pullRequest: { number: 75, url: 'https://github.com/acme/app/pull/75', state: 'closed' },
        createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
        finishedAt: '2026-01-01T01:15:00.000Z',
      },
    ];
    let currentBranches = [
      'main', 'jarvis/task-101', 'jarvis/task-102', 'jarvis/task-104',
      'jarvis/task-106', 'jarvis/task-108', 'jarvis/task-109', 'jarvis/task-110',
    ];
    const issueForRepositoryRead = vi.fn(async () => 'read-token');
    const boardRead = vi.fn(async () => ({
      issues: [
        { number: 10, url: 'https://github.com/acme/app/issues/10', title: 'Issue 10', taskCode: null, labels: [], worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null },
        { number: 12, url: 'https://github.com/acme/app/issues/12', title: 'Issue 12', taskCode: null, labels: [], worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null },
        { number: 17, url: 'https://github.com/acme/app/issues/17', title: 'Issue 17', taskCode: null, labels: [], worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null },
        { number: 18, url: 'https://github.com/acme/app/issues/18', title: 'Issue 18', taskCode: null, labels: [], worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null },
        { number: 19, url: 'https://github.com/acme/app/issues/19', title: 'Issue 19', taskCode: null, labels: [], worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null },
      ],
      pullRequests: [
        { number: 70, body: 'Closes #10', url: 'https://github.com/acme/app/pull/70', draft: false, headBranch: 'jarvis/task-101' },
        { number: 74, body: 'Closes #17', url: 'https://github.com/acme/app/pull/74', draft: false, headBranch: 'jarvis/task-108' },
      ],
    }));
    const listBranches = vi.fn(async () => currentBranches);
    const readIssue = vi.fn();
    const readBranch = vi.fn();
    const readPullRequest = vi.fn();

    Object.assign(app, {
      projectStore: {
        list: vi.fn(async () => [
          { id: '2', name: 'App', repo: 'acme/app', default_branch: 'main', active: true },
          { id: '3', name: 'Quiet', repo: 'acme/quiet', default_branch: 'main', active: true },
        ]),
      },
      taskStore: {
        list: vi.fn(async ({ projectId }: { projectId?: string }) => projectId === '2' ? project2Tasks : []),
      },
      releaseViewStore: {
        read: vi.fn(async () => ({
          pullRequests: [{ number: 71, branch: 'jarvis/task-104', headSha: 'a'.repeat(40), state: 'closed', checks: 'passed', taskId: '104' }],
          deployments: [],
        })),
      },
      githubAppTokenIssuer: {
        issue: vi.fn(async () => 'default-token'),
        issueForRepositoryRead,
        readInstallationPermissions: vi.fn(async () => ({})),
        issueWithPermissions: vi.fn(async () => 'write-token'),
      },
      factoryBoardCache,
      factoryBoardReader: {
        read: boardRead,
        listBranches,
        readIssue,
        readBranch,
        readPullRequest,
      },
    });

    await factoryModule.registerRoutes!(app);
    await app.ready();
    try {
      const first = await app.inject({ method: 'GET', url: '/factory/cleanup' });
      expect(first.statusCode).toBe(200);
      const body = first.json() as {
        stale: boolean;
        partial: boolean;
        incompleteProjects: unknown[];
        items: Record<string, unknown>[];
      };
      expect(body.stale).toBe(false);
      expect(body.partial).toBe(false);
      expect(body.incompleteProjects).toEqual([]);
      expect(body.items.map((item) => item.taskId)).toEqual(['101', '102', '103', '104', '111']);
      expect(body.items[0]).toMatchObject({
        taskId: '101', projectId: '2', projectName: 'App', repo: 'acme/app',
        stoppedReason: 'Cancelled', stoppedAt: '2026-01-01T04:00:00.000Z',
        issueOpen: true, pullRequestOpen: true, branchExists: true,
        issue: { number: 10, url: 'https://github.com/acme/app/issues/10' },
        pullRequest: { number: 70, url: 'https://github.com/acme/app/pull/70', state: 'open' },
        branch: 'jarvis/task-101',
        githubActions: ['close_issue_done', 'close_issue_not_planned', 'close_pull_request'],
      });
      expect(body.items[1]).toMatchObject({
        taskId: '102', stoppedReason: 'Session expired', stoppedAt: '2026-01-01T03:00:00.000Z',
        issueOpen: false, pullRequestOpen: false, branchExists: true,
        githubActions: ['reopen_issue', 'delete_branch'],
      });
      expect(body.items[2]).toMatchObject({
        taskId: '103', stoppedReason: 'Agent stopped without a pull request', stoppedAt: '2026-01-01T02:00:00.000Z',
        issueOpen: true, pullRequestOpen: false, branchExists: false,
        githubActions: ['close_issue_done', 'close_issue_not_planned'],
      });
      expect(body.items[3]).toMatchObject({
        taskId: '104', stoppedReason: 'Pull request closed without merging', stoppedAt: '2026-01-01T01:30:00.000Z',
        issueOpen: false, pullRequestOpen: false, branchExists: true,
        pullRequest: { number: 71, url: 'https://github.com/acme/app/pull/71', state: 'closed' },
        githubActions: ['reopen_issue', 'reopen_pull_request', 'delete_branch'],
      });
      expect(body.items[4]).toMatchObject({
        taskId: '111', stoppedReason: 'Pull request closed without merging',
        issueOpen: true, pullRequestOpen: false, branchExists: false,
        githubActions: ['close_issue_done', 'close_issue_not_planned'],
      });

      // Bounded requests: project 3 had 0 stopped tasks (0 calls); project 2 made 1 token + 1 board read + 1 branch list; 0 per-task calls
      expect(issueForRepositoryRead).toHaveBeenCalledTimes(1);
      expect(issueForRepositoryRead).toHaveBeenCalledWith('acme/app');
      expect(boardRead).toHaveBeenCalledTimes(1);
      expect(listBranches).toHaveBeenCalledTimes(1);
      expect(readIssue).not.toHaveBeenCalled();
      expect(readBranch).not.toHaveBeenCalled();
      expect(readPullRequest).not.toHaveBeenCalled();

      // Warm cache: second cleanup load AND a board load make 0 new GitHub calls
      const second = await app.inject({ method: 'GET', url: '/factory/cleanup?project=2' });
      expect(second.statusCode).toBe(200);
      const boardRes = await app.inject({ method: 'GET', url: '/factory/board?project=2' });
      expect(boardRes.statusCode).toBe(200);
      expect(boardRead).toHaveBeenCalledTimes(1);
      expect(listBranches).toHaveBeenCalledTimes(1);
      expect(issueForRepositoryRead).toHaveBeenCalledTimes(1);

      // Deleting branch 104 and invalidating cache drops task 104 from cleanup
      currentBranches = currentBranches.filter((name) => name !== 'jarvis/task-104');
      factoryBoardCache.invalidate('2');
      const refreshed = await app.inject({ method: 'GET', url: '/factory/cleanup?project=2' });
      expect(refreshed.statusCode).toBe(200);
      expect((refreshed.json() as { items: { taskId: string }[] }).items.map((item) => item.taskId))
        .toEqual(['101', '102', '103', '111']);
      expect(boardRead).toHaveBeenCalledTimes(2);
      expect(listBranches).toHaveBeenCalledTimes(2);

      // Unknown project returns 404
      const missing = await app.inject({ method: 'GET', url: '/factory/cleanup?project=999' });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('enforces stopped-state and superseded-issue guards on /github-actions and maps rate limits to 429', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    // 1. Active Running task blocks delete_branch, close_issue_done, and close_pull_request
    const active = await createRouteApp({
      task: {
        id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
        state: 'Running', workerFinished: false, latestSessionEndReason: null,
        pullRequest: { number: 70, url: 'https://github.com/acme/app/pull/70', state: 'open' },
        activity: 'Coding', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z',
      },
    });
    try {
      for (const kind of ['delete_branch', 'close_issue_done', 'close_pull_request'] as const) {
        const res = await active.app.inject({
          method: 'POST', url: '/factory/tasks/25/github-actions',
          payload: { kind, confirmed: true },
        });
        expect(res.statusCode).toBe(409);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await active.app.close();
    }

    // 2. Running + idle_expired WITH an open PR is NOT truly expired -> blocks delete_branch
    const prWaiting = await createRouteApp({
      task: {
        id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
        state: 'Running', workerFinished: false, latestSessionEndReason: 'idle_expired',
        pullRequest: { number: 70, url: 'https://github.com/acme/app/pull/70', state: 'open' },
        activity: null, createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z',
      },
      readPullRequest: vi.fn(async () => ({ number: 70, state: 'open', url: 'https://github.com/acme/app/pull/70' })),
    });
    try {
      const res = await prWaiting.app.inject({
        method: 'POST', url: '/factory/tasks/25/github-actions',
        payload: { kind: 'delete_branch', confirmed: true },
      });
      expect(res.statusCode).toBe(409);
    } finally {
      await prWaiting.app.close();
    }

    // 3. Cancelled task superseded by a newer live task on the same issue blocks close_issue_done & delete_branch
    const superseded = await createRouteApp({
      task: {
        id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
        state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
        pullRequest: null, activity: null, createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z',
      },
      tasks: [
        { id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25', state: 'Cancelled', createdAt: '2026-01-01T00:00:00Z' },
        { id: '26', projectId: '2', issueNumber: 42, branch: 'jarvis/task-26', state: 'Running', createdAt: '2026-01-02T00:00:00Z' },
      ],
    });
    try {
      for (const kind of ['close_issue_done', 'delete_branch'] as const) {
        const res = await superseded.app.inject({
          method: 'POST', url: '/factory/tasks/25/github-actions',
          payload: { kind, confirmed: true },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: 'A newer active task owns this issue, so this clean-up action is blocked.' });
      }
    } finally {
      await superseded.app.close();
    }

    // 4. Truly expired Running + idle_expired (no PR) allows delete_branch, and GitHub rate-limit 403 maps to 429
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      if (method === 'GET' && url.endsWith('/repos/acme/app')) return jsonResponse({ default_branch: 'main' });
      if (method === 'GET' && url.includes('/pulls?state=open&head=')) return jsonResponse([]);
      if (method === 'GET' && url.endsWith('/git/ref/heads/jarvis/task-25')) return jsonResponse({ ref: 'refs/heads/jarvis/task-25' });
      if (method === 'DELETE') {
        return new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }), {
          status: 403, headers: { 'content-type': 'application/json', 'retry-after': '30' },
        });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    const expired = await createRouteApp({
      task: {
        id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
        state: 'Running', workerFinished: false, latestSessionEndReason: 'idle_expired',
        pullRequest: null, activity: null, createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z',
      },
    });
    try {
      const res = await expired.app.inject({
        method: 'POST', url: '/factory/tasks/25/github-actions',
        payload: { kind: 'delete_branch', confirmed: true },
      });
      expect(res.statusCode).toBe(429);
    } finally {
      await expired.app.close();
    }
  });

  it('refuses start_again with 409 branch_deleted when the branch no longer exists on GitHub', async () => {
    const { app, control } = await createRouteApp({
      readBranch: vi.fn(async () => ({ name: 'jarvis/task-25', exists: false })),
    });
    try {
      const res = await app.inject({
        method: 'POST', url: '/factory/tasks/25/controls',
        payload: { action: 'start_again', confirm: true },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        error: "This task's branch no longer exists on GitHub, so it cannot be started again.",
        reason: 'branch_deleted',
      });
      expect(control).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('isolates >1000-branch and per-project read failures in /factory/cleanup as a partial result and preserves headBranch in sourceSummaryFromBoard', async () => {
    const app = Fastify();
    const factoryBoardCache = new FactoryBoardCache();
    const baseTask = { agent: 'codex' as const, attemptCount: 1, activity: null };

    Object.assign(app, {
      projectStore: {
        list: vi.fn(async () => [
          { id: '2', name: 'ManyBranches', repo: 'acme/big', default_branch: 'main', active: true },
          { id: '3', name: 'Healthy', repo: 'acme/ok', default_branch: 'main', active: true },
        ]),
      },
      taskStore: {
        list: vi.fn(async ({ projectId }: { projectId?: string }) => projectId === '2'
          ? [{
            ...baseTask, id: '201', projectId: '2', issueNumber: 20, branch: 'jarvis/task-201',
            title: 'Big repo stopped', state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
            pullRequest: null, createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
            finishedAt: '2026-01-01T02:00:00.000Z',
          }]
          : [{
            ...baseTask, id: '301', projectId: '3', issueNumber: 30, branch: 'jarvis/task-301',
            title: 'Healthy repo stopped', state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
            pullRequest: null, createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
            finishedAt: '2026-01-01T03:00:00.000Z',
          }]),
      },
      releaseViewStore: { read: vi.fn(async () => ({ pullRequests: [], deployments: [] })) },
      githubAppTokenIssuer: {
        issue: vi.fn(async () => 'default-token'),
        issueForRepositoryRead: vi.fn(async () => 'read-token'),
      },
      factoryBoardCache,
      factoryBoardReader: {
        read: vi.fn(async (repo: string) => ({
          issues: repo === 'acme/big'
            ? [{ number: 20, url: 'https://github.com/acme/big/issues/20', title: 'Big 20', taskCode: null, labels: [], worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null }]
            : [{ number: 30, url: 'https://github.com/acme/ok/issues/30', title: 'Ok 30', taskCode: null, labels: [], worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null }],
          pullRequests: [],
        })),
        listBranches: vi.fn(async (repo: string) => {
          if (repo === 'acme/big') {
            throw new FactoryBoardReadError('source', 'result_limit');
          }
          return ['main', 'jarvis/task-301'];
        }),
      },
    });

    await factoryModule.registerRoutes!(app);
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/factory/cleanup' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        partial: boolean;
        incompleteProjects: { projectId: string; repo: string; reason: string }[];
        items: { taskId: string; branchExists: boolean; issueOpen: boolean }[];
      };
      expect(body.partial).toBe(true);
      expect(body.incompleteProjects).toEqual([{
        projectId: '2',
        projectName: 'ManyBranches',
        repo: 'acme/big',
        reason: 'Repository has more than 1,000 branches; branch clean-up could not be verified.',
      }]);
      expect(body.items.map((item) => ({ taskId: item.taskId, issueOpen: item.issueOpen, branchExists: item.branchExists }))).toEqual([
        { taskId: '301', issueOpen: true, branchExists: true },
        { taskId: '201', issueOpen: true, branchExists: false },
      ]);

      // Verify sourceSummaryFromBoard preserves headBranch from card.task.branch
      const summary = sourceSummaryFromBoard({
        project: { id: '3', repo: 'acme/ok' },
        fetchedAt: '2026-01-01T00:00:00.000Z',
        stale: false,
        columns: [{
          id: 'in_review',
          title: 'In review',
          cards: [{
            issue: { number: 30, url: 'https://github.com/acme/ok/issues/30', title: 'Ok', taskCode: null, labels: [], worker: null, state: 'open', updatedAt: '2026-01-01T00:00:00.000Z' },
            task: { id: '301', state: 'Running', agent: 'codex', attemptCount: 1, activity: null, branch: 'jarvis/task-301' },
            pr: { number: 88, url: 'https://github.com/acme/ok/pull/88', draft: false, checks: 'pending' },
            blockedBy: [],
          }],
        }],
      });
      expect(summary.openPullRequests).toEqual([
        { number: 88, url: 'https://github.com/acme/ok/pull/88', draft: false, body: null, headBranch: 'jarvis/task-301' },
      ]);
    } finally {
      await app.close();
    }
  });
});
