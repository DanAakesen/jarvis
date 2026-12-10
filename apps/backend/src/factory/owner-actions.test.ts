import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import { factoryModule } from './index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return status === 204
    ? new Response(null, { status: 204 })
    : new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function createRouteApp(overrides: {
  task?: Record<string, unknown> | null;
  controlResult?: unknown;
  permissions?: Record<string, 'read' | 'write'>;
  readIssue?: (repo: string, token: string, issueNumber: number) => Promise<unknown>;
} = {}) {
  const app = Fastify();
  const task = overrides.task === undefined ? {
    id: '25', projectId: '2', issueNumber: 42, branch: 'jarvis/task-25',
    state: 'NeedsAttention', workerFinished: true, latestSessionEndReason: 'done',
    pullRequest: null, activity: null, startedAt: '2026-01-01T00:00:00Z',
  } : overrides.task;
  const control = vi.fn().mockResolvedValue(overrides.controlResult ?? { kind: 'ok', task: { ...task, state: 'Running' } });
  const publishFactoryBoardChange = vi.fn();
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
      list: vi.fn(async () => task ? [task] : []),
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
      readPullRequest: vi.fn(),
      readIssue: overrides.readIssue ?? vi.fn(async () => ({
        number: 42, url: 'https://github.com/acme/app/issues/42', state: 'open', stateReason: null,
      })),
      readBranch: vi.fn(async () => ({ name: 'jarvis/task-25', exists: true })),
    },
    publishFactoryBoardChange,
  });

  await factoryModule.registerRoutes!(app);
  await app.ready();
  return { app, control, publishFactoryBoardChange };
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
});
