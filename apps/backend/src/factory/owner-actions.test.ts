import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FactoryBoard } from '@jarvis/contracts';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import { createGitHubFactoryBoardReader, FactoryBoardCache } from './board.js';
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

  it('never refills the board with records a clean-up read before the change', async () => {
    const app = Fastify();
    const factoryBoardCache = new FactoryBoardCache();
    const task = {
      id: '101', projectId: '2', issueNumber: 10, branch: 'jarvis/task-101', title: 'Cancelled', agent: 'codex', attemptCount: 1,
      activity: null, state: 'Cancelled', workerFinished: false, latestSessionEndReason: 'cancelled',
      pullRequest: { number: 70, url: 'https://github.com/acme/app/pull/70', state: 'open' },
      createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z', finishedAt: '2026-01-01T04:00:00.000Z',
    };
    const gate = () => {
      let open!: () => void;
      return { wait: new Promise<void>((resolve) => { open = resolve; }), open: () => open() };
    };
    const [source, cleanupTasks] = [gate(), gate()];
    let checks = 'passed';
    let taskReads = 0;
    const read = vi.fn(async () => {
      await source.wait;
      return {
        issues: [{
          number: 10, url: 'https://github.com/acme/app/issues/10', title: 'Issue 10', taskCode: null, labels: [], worker: null,
          state: 'open', updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null,
        }],
        pullRequests: [{ number: 70, body: 'Closes #10', url: 'https://github.com/acme/app/pull/70', draft: false }],
      };
    });
    Object.assign(app, {
      projectStore: { list: async () => [{ id: '2', name: 'App', repo: 'acme/app', default_branch: 'main', active: true }] },
      // The clean-up's own task read is the second one, after the board's.
      taskStore: { list: async () => { if (++taskReads === 2) await cleanupTasks.wait; return [task]; } },
      releaseViewStore: {
        read: async () => ({
          releases: [], workflowRuns: [], deployments: [],
          pullRequests: [{ number: 70, branch: 'jarvis/task-101', headSha: 'a'.repeat(40), state: 'open', checks, taskId: '101' }],
        }),
      },
      githubAppTokenIssuer: { issueForRepositoryRead: async () => 'read-token' },
      factoryBoardCache,
      factoryBoardReader: { read },
    });
    await factoryModule.registerRoutes!(app);
    await app.ready();
    const board = () => app.inject({ method: 'GET', url: '/factory/board?project=2' }).then((response) => response);
    const shown = async (response: ReturnType<typeof board>) => {
      const body = (await response).json() as FactoryBoard;
      return [body.columns.flatMap((column) => column.cards)[0]!.pr!.checks, body.stale];
    };
    try {
      const first = board();
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      const cleanup = app.inject({ method: 'GET', url: '/factory/cleanup?project=2' }).then((response) => response);
      await vi.waitFor(() => expect(taskReads).toBe(2));
      checks = 'failed';
      factoryBoardCache.invalidate('2');
      cleanupTasks.open();
      await new Promise((resolve) => setImmediate(resolve));
      source.open();
      expect(await shown(first)).toEqual(['passing', true]);
      expect((await cleanup).statusCode).toBe(200);
      expect(await shown(board())).toEqual(['failing', false]);
      expect(read).toHaveBeenCalledTimes(2);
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

describe('Factory task issueLabels enrichment', () => {
  it('returns labels, verified [], and omitted unavailable states across GET /factory/tasks and GET /factory/tasks/:id while reusing the board cache and invalidating on updates', async () => {
    let now = Date.parse('2026-06-01T12:00:00.000Z');
    const factoryBoardCache = new FactoryBoardCache(() => now);
    const tasks = [
      {
        id: '101', projectId: '2', issueNumber: 10, branch: 'jarvis/task-101',
        state: 'Running', activity: null, createdAt: '2026-06-01T10:00:00Z', startedAt: '2026-06-01T10:00:00Z',
      },
      {
        id: '102', projectId: '2', issueNumber: 11, branch: 'jarvis/task-102',
        state: 'Done', activity: null, createdAt: '2026-05-25T10:00:00Z', startedAt: '2026-05-25T10:00:00Z',
      },
      {
        id: '103', projectId: '2', issueNumber: 12, branch: 'jarvis/task-103',
        state: 'Done', activity: null, createdAt: '2026-02-01T10:00:00Z', startedAt: '2026-02-01T10:00:00Z',
      },
      {
        id: '104', projectId: '2', issueNumber: 13, branch: 'jarvis/task-104',
        state: 'Done', activity: null, createdAt: '2026-01-15T10:00:00Z', startedAt: '2026-01-15T10:00:00Z',
      },
      {
        id: '105', projectId: '2', issueNumber: 14, branch: 'jarvis/task-105',
        state: 'Done', activity: null, createdAt: '2026-01-10T10:00:00Z', startedAt: '2026-01-10T10:00:00Z',
      },
      {
        id: '106', projectId: '2', issueNumber: null, branch: 'jarvis/task-106',
        state: 'Done', activity: null, createdAt: '2026-01-05T10:00:00Z', startedAt: '2026-01-05T10:00:00Z',
      },
    ];
    let olderLabels = new Map<number, readonly string[]>([
      [12, ['area:windows', 'done']],
      [13, []],
      // #14 intentionally absent (missing/deleted issue)
    ]);
    const readIssueLabels = vi.fn(async (_repo: string, _token: string, numbers: readonly number[]) => {
      const resolved = new Map<number, readonly string[]>();
      for (const number of numbers) {
        const labels = olderLabels.get(number);
        if (labels !== undefined) resolved.set(number, labels);
      }
      return resolved;
    });

    const app = Fastify();
    Object.assign(app, {
      taskStore: {
        list: vi.fn(async () => tasks),
        get: vi.fn(async (id: string) => {
          const found = tasks.find((entry) => entry.id === id);
          return found ? { ...found, events: [], usage: [] } : null;
        }),
      },
      projectStore: {
        list: vi.fn(async () => [{ id: '2', name: 'App', repo: 'acme/app', default_branch: 'main', active: true }]),
      },
      githubAppTokenIssuer: {
        issue: vi.fn(async () => 'default-token'),
        issueForRepositoryRead: vi.fn(async () => 'read-token'),
      },
      factoryBoardCache,
      factoryBoardReader: {
        read: vi.fn(),
        readIssueLabels,
      },
    });
    await factoryModule.registerRoutes!(app);
    await app.ready();

    try {
      // Seed the board cache with an open issue (#10) and a <=14-day closed issue (#11).
      factoryBoardCache.recordSource('2', {
        issues: [
          {
            number: 10, url: 'https://github.com/acme/app/issues/10', title: 'Open issue',
            taskCode: null, labels: ['bug', 'Copilot'], worker: 'Copilot', state: 'open',
            updatedAt: '2026-06-01T10:00:00.000Z', closedAt: null, blockedBy: [], blockedByCount: 0, body: null,
          },
          {
            number: 11, url: 'https://github.com/acme/app/issues/11', title: 'Recent closed issue',
            taskCode: null, labels: [], worker: null, state: 'closed',
            updatedAt: '2026-05-25T10:00:00.000Z', closedAt: '2026-05-25T10:00:00.000Z',
            blockedBy: [], blockedByCount: 0, body: null,
          },
        ],
        pullRequests: [],
      });

      const listRes = await app.inject({ method: 'GET', url: '/factory/tasks?projectId=2' });
      expect(listRes.statusCode).toBe(200);
      const listBody = listRes.json() as { tasks: Array<Record<string, unknown>> };
      const byId = new Map(listBody.tasks.map((entry) => [entry.id as string, entry]));

      // Reused #10 and #11 from the board cache; fetched only the older/uncached issues in one batched call.
      expect(readIssueLabels).toHaveBeenCalledTimes(1);
      expect(readIssueLabels).toHaveBeenCalledWith('acme/app', 'read-token', [12, 13, 14]);
      expect(byId.get('101')?.issueLabels).toEqual(['bug', 'Copilot']);
      expect(byId.get('102')?.issueLabels).toEqual([]);
      expect(byId.get('103')?.issueLabels).toEqual(['area:windows', 'done']);
      expect(byId.get('104')?.issueLabels).toEqual([]);
      expect('issueLabels' in byId.get('105')!).toBe(false);
      expect('issueLabels' in byId.get('106')!).toBe(false);

      // Detail routes hit the warm cache with zero extra GitHub calls.
      const [detailWithLabels, detailEmpty, detailNoIssue] = await Promise.all([
        app.inject({ method: 'GET', url: '/factory/tasks/103' }),
        app.inject({ method: 'GET', url: '/factory/tasks/104' }),
        app.inject({ method: 'GET', url: '/factory/tasks/106' }),
      ]);
      expect(detailWithLabels.statusCode).toBe(200);
      expect(detailWithLabels.json().issueLabels).toEqual(['area:windows', 'done']);
      expect(detailEmpty.statusCode).toBe(200);
      expect(detailEmpty.json().issueLabels).toEqual([]);
      expect(detailNoIssue.statusCode).toBe(200);
      expect('issueLabels' in detailNoIssue.json()).toBe(false);
      expect(readIssueLabels).toHaveBeenCalledTimes(1);

      // Cache invalidation (as triggered by GitHub issues webhooks) forces a fresh read.
      olderLabels = new Map([[12, ['area:windows', 'verified']]]);
      factoryBoardCache.invalidate('2');
      const refreshed = await app.inject({ method: 'GET', url: '/factory/tasks/103' });
      expect(refreshed.statusCode).toBe(200);
      expect(refreshed.json().issueLabels).toEqual(['area:windows', 'verified']);
      expect(readIssueLabels).toHaveBeenCalledTimes(2);

      // Expiry after the 60 s TTL also reloads without waiting for a webhook.
      now += 61_000;
      olderLabels = new Map([[12, ['after-ttl']]]);
      const expired = await app.inject({ method: 'GET', url: '/factory/tasks/103' });
      expect(expired.statusCode).toBe(200);
      expect(expired.json().issueLabels).toEqual(['after-ttl']);
      expect(readIssueLabels).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  });

  it('omits issueLabels instead of returning [] when GitHub label reads fail', async () => {
    const app = Fastify();
    const task = {
      id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
      state: 'Done', activity: null, createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z',
    };
    Object.assign(app, {
      taskStore: {
        list: vi.fn(async () => [task]),
        get: vi.fn(async () => ({ ...task, events: [], usage: [] })),
      },
      projectStore: {
        list: vi.fn(async () => [{ id: '2', name: 'App', repo: 'acme/app', default_branch: 'main', active: true }]),
      },
      githubAppTokenIssuer: {
        issue: vi.fn(async () => 'default-token'),
        issueForRepositoryRead: vi.fn(async () => 'read-token'),
      },
      factoryBoardCache: new FactoryBoardCache(),
      factoryBoardReader: {
        read: vi.fn(),
        readIssueLabels: vi.fn(async () => {
          throw new Error('GitHub 502');
        }),
      },
    });
    await factoryModule.registerRoutes!(app);
    await app.ready();

    try {
      const listRes = await app.inject({ method: 'GET', url: '/factory/tasks?projectId=2' });
      expect(listRes.statusCode).toBe(200);
      expect('issueLabels' in listRes.json().tasks[0]).toBe(false);

      const detailRes = await app.inject({ method: 'GET', url: '/factory/tasks/25' });
      expect(detailRes.statusCode).toBe(200);
      expect('issueLabels' in detailRes.json()).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('batches issue label reads in one GraphQL call and strictly omits missing, truncated, or errored issues', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: {
        repository: {
          i0: {
            number: 10,
            labels: { nodes: [{ name: 'bug' }, { name: 'area:backend' }], pageInfo: { hasNextPage: false } },
          },
          i1: {
            number: 11,
            labels: { nodes: [], pageInfo: { hasNextPage: false } },
          },
          i2: null,
          i3: {
            number: 13,
            labels: { nodes: [{ name: 'partial' }], pageInfo: { hasNextPage: true } },
          },
        },
      },
      errors: [
        { type: 'NOT_FOUND', path: ['repository', 'i2'], message: 'Could not resolve to an Issue' },
      ],
    }));
    const reader = createGitHubFactoryBoardReader(fetchMock as unknown as typeof fetch);

    const labels = await reader.readIssueLabels!('acme/app', 'read-token', [10, 11, 12, 13, 10]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(labels.get(10)).toEqual(['bug', 'area:backend']);
    expect(labels.get(11)).toEqual([]);
    expect(labels.has(12)).toBe(false);
    expect(labels.has(13)).toBe(false);

    // Top-level GraphQL error without an alias path omits every issue in the batch.
    fetchMock.mockResolvedValueOnce(jsonResponse({
      data: { repository: { i0: { number: 10, labels: { nodes: [], pageInfo: { hasNextPage: false } } } } },
      errors: [{ message: 'API rate limit exceeded' }],
    }));
    const rateLimited = await reader.readIssueLabels!('acme/app', 'read-token', [10]);
    expect(rateLimited.size).toBe(0);

    // HTTP failure rejects so callers treat labels as unavailable (never []).
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'Bad Gateway' }, 502));
    await expect(reader.readIssueLabels!('acme/app', 'read-token', [10])).rejects.toThrow();
  });
});

describe('POST /factory/tasks modelOverride and reasoningOverride validation', () => {
  async function createSubmitApp(options: {
    codexModels?: Array<{ id: string; reasoningEfforts: string[]; defaultReasoningEffort?: string }>;
    projectDefaultAgent?: 'codex' | 'copilot';
    configuredCodexModel?: string;
    projectActive?: boolean;
  } = {}) {
    const app = Fastify();
    const state = {
      codexModels: options.codexModels,
      projectActive: options.projectActive ?? true,
    };
    const submissions = new Map<string, { fingerprint: string; statusCode: number | null; response: unknown }>();
    const readCreation = vi.fn(async (submissionId: string) => {
      const existing = submissions.get(submissionId);
      if (!existing) return null;
      return {
        kind: 'existing' as const,
        fingerprint: existing.fingerprint,
        statusCode: existing.statusCode,
        response: existing.response,
      };
    });
    const claimCreation = vi.fn(async (submissionId: string, fingerprint: string) => {
      const existing = submissions.get(submissionId);
      if (!existing) {
        submissions.set(submissionId, { fingerprint, statusCode: null, response: null });
        return { kind: 'claimed' as const };
      }
      return {
        kind: 'existing' as const,
        fingerprint: existing.fingerprint,
        statusCode: existing.statusCode,
        response: existing.response,
      };
    });
    const completeCreation = vi.fn(async (submissionId: string, statusCode: number, response: unknown) => {
      const existing = submissions.get(submissionId);
      if (existing) {
        existing.statusCode = statusCode;
        existing.response = response;
      }
    });
    const createTask = vi.fn(async (input: Record<string, unknown>) => ({
      id: '90',
      projectId: input.projectId,
      issueNumber: 55,
      title: input.title,
      request: input.request,
      state: 'Ready',
      agent: input.agent ?? options.projectDefaultAgent ?? 'codex',
      modelOverride: input.modelOverride ?? null,
      reasoningOverride: input.reasoningOverride ?? null,
    }));
    const createIssue = vi.fn(async () => ({ number: 55, url: 'https://github.com/acme/app/issues/55' }));

    Object.assign(app, {
      taskStore: {
        readCreation,
        claimCreation,
        completeCreation,
        create: createTask,
      },
      projectStore: {
        list: vi.fn(async () => [{
          id: '2',
          name: 'App',
          repo: 'acme/app',
          default_branch: 'main',
          default_agent: options.projectDefaultAgent ?? 'codex',
          active: state.projectActive,
        }]),
      },
      githubIssueClient: { createIssue },
      settingsStore: {
        read: async () => (options.configuredCodexModel
          ? { 'roles.codex.model': JSON.stringify(options.configuredCodexModel) }
          : {}),
        write: async () => {},
      },
      codexModelCatalogue: {
        read: async () => (state.codexModels
          ? {
            codex: {
              source: 'runner' as const,
              codexCliVersion: '0.177.3',
              models: state.codexModels,
            },
          }
          : { codexReason: 'unavailable' }),
      },
      modelCatalogue: {
        read: async () => ({
          source: 'fallback' as const,
          deployments: [],
        }),
      },
    });
    await factoryModule.registerRoutes!(app);
    await app.ready();
    return { app, state, readCreation, claimCreation, completeCreation, createTask, createIssue };
  }

  const basePayload = {
    projectId: '2',
    submissionId: '11111111-1111-4111-8111-111111111111',
    title: 'Add model validation',
    request: 'Validate Factory model overrides on task creation.',
  };

  it('accepts discovered Codex models, explicit task-only 6.2 Astra, future models/efforts, and Copilot explicit overrides', async () => {
    const { app, createTask, createIssue } = await createSubmitApp({
      codexModels: [
        { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
        { id: 'gpt-6.2-astra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
        { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'], defaultReasoningEffort: 'ultra' },
      ],
      configuredCodexModel: 'gpt-9-future',
    });

    try {
      const astra = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'codex', modelOverride: 'gpt-6.2-astra', reasoningOverride: 'high' },
      });
      expect(astra.statusCode).toBe(201);
      expect(createTask).toHaveBeenLastCalledWith(expect.objectContaining({
        agent: 'codex',
        modelOverride: 'gpt-6.2-astra',
        reasoningOverride: 'high',
      }));

      const future = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: {
          ...basePayload,
          submissionId: '22222222-2222-4222-8222-222222222222',
          agent: 'codex',
          modelOverride: 'gpt-9-future',
          reasoningOverride: 'ultra',
        },
      });
      expect(future.statusCode).toBe(201);

      // Omitted agent + omitted modelOverride resolves project default agent and configured Codex model's efforts.
      const implicitDefault = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: {
          ...basePayload,
          submissionId: '33333333-3333-4333-8333-333333333333',
          reasoningOverride: 'ultra',
        },
      });
      expect(implicitDefault.statusCode).toBe(201);

      const copilotAstra = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: {
          ...basePayload,
          submissionId: '44444444-4444-4444-8444-444444444444',
          agent: 'copilot',
          modelOverride: 'gpt-6.2-astra',
          reasoningOverride: 'high',
        },
      });
      expect(copilotAstra.statusCode).toBe(201);
      expect(createIssue).toHaveBeenCalledTimes(4);
    } finally {
      await app.close();
    }
  });

  it('rejects unadvertised models, unsupported efforts, and missing Codex catalogue before claiming or writing GitHub', async () => {
    const { app, claimCreation, createIssue } = await createSubmitApp({
      codexModels: [
        { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
        { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'], defaultReasoningEffort: 'ultra' },
      ],
    });

    try {
      const unadvertised = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'codex', modelOverride: 'gpt-6.3-astra' },
      });
      expect(unadvertised.statusCode).toBe(400);
      expect(unadvertised.json().error).toContain('Unsupported codex model');

      const unsupportedNone = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'codex', modelOverride: 'gpt-6.2-sol', reasoningOverride: 'none' },
      });
      expect(unsupportedNone.statusCode).toBe(400);

      const unsupportedMinimal = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'codex', modelOverride: 'gpt-6.2-sol', reasoningOverride: 'minimal' },
      });
      expect(unsupportedMinimal.statusCode).toBe(400);

      const unsupportedPerModel = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'codex', modelOverride: 'gpt-9-future', reasoningOverride: 'low' },
      });
      expect(unsupportedPerModel.statusCode).toBe(400);

      const badCopilotEffort = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'copilot', modelOverride: 'gpt-6.2-astra', reasoningOverride: 'xhigh' },
      });
      expect(badCopilotEffort.statusCode).toBe(400);

      const unverifiedCopilotModel = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'copilot', modelOverride: 'claude-sonnet-5.6' },
      });
      expect(unverifiedCopilotModel.statusCode).toBe(400);
      expect(unverifiedCopilotModel.json().error).toContain('Unsupported copilot model');

      expect(claimCreation).not.toHaveBeenCalled();
      expect(createIssue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }

    const noCodex = await createSubmitApp();
    try {
      const missingCatalogue = await noCodex.app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...basePayload, agent: 'codex', modelOverride: 'gpt-6.2-sol' },
      });
      expect(missingCatalogue.statusCode).toBe(400);
      expect(noCodex.claimCreation).not.toHaveBeenCalled();
      expect(noCodex.createIssue).not.toHaveBeenCalled();
    } finally {
      await noCodex.app.close();
    }
  });

  it('replays identical submissions even after Codex outage or project deactivation and returns 409 on fingerprint mismatch', async () => {
    const { app, state, claimCreation, createIssue } = await createSubmitApp({
      codexModels: [
        { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
      ],
    });
    const payload = {
      ...basePayload,
      submissionId: '55555555-5555-4555-8555-555555555555',
      agent: 'codex' as const,
      modelOverride: 'gpt-6.2-sol',
      reasoningOverride: 'high',
    };
    try {
      const first = await app.inject({ method: 'POST', url: '/factory/tasks', payload });
      expect(first.statusCode).toBe(201);
      expect(claimCreation).toHaveBeenCalledTimes(1);
      expect(createIssue).toHaveBeenCalledTimes(1);

      // Simulate runner metadata outage and project deactivation before client retry.
      state.codexModels = undefined;
      state.projectActive = false;

      const replay = await app.inject({ method: 'POST', url: '/factory/tasks', payload });
      expect(replay.statusCode).toBe(201);
      expect(replay.json()).toEqual(first.json());
      expect(claimCreation).toHaveBeenCalledTimes(1);
      expect(createIssue).toHaveBeenCalledTimes(1);

      // Same submissionId with altered payload returns 409 even during outage.
      const conflict = await app.inject({
        method: 'POST',
        url: '/factory/tasks',
        payload: { ...payload, modelOverride: 'gpt-9-other' },
      });
      expect(conflict.statusCode).toBe(409);
      expect(claimCreation).toHaveBeenCalledTimes(1);
      expect(createIssue).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
