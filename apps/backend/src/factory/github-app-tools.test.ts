import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubAppRequestError, type GitHubAppTokenIssuer } from '../github-app.js';
import { ToolRefusal } from '../core/tool-registry.js';
import {
  executeFactoryDeliveryAction,
  executeFactoryTaskGitHubAction,
  GitHubPermissionError,
  GitHubRateLimitError,
} from './github-app-tools.js';

const headSha = 'a'.repeat(40);
const signal = AbortSignal.timeout(1_000);

function setup(settings: Record<string, unknown>, merged = true) {
  const requests: { url: string; method: string; token: string; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const token = new Headers(init?.headers).get('Authorization') ?? '';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ url, method, token, body });
    return new Response(JSON.stringify(url.endsWith('/pulls/7/merge') ? { merged } : settings), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }));
  const issuer = {
    issueForRepositoryRead: vi.fn(async () => 'read-token'),
    issue: vi.fn(async () => 'write-token'),
  } as unknown as GitHubAppTokenIssuer;
  return { requests, issuer };
}

afterEach(() => vi.unstubAllGlobals());

describe('Factory direct merge method selection', () => {
  it.each([
    [{ allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true }, 'squash'],
    [{ allow_squash_merge: false, allow_merge_commit: true, allow_rebase_merge: true }, 'merge'],
    [{ allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: true }, 'rebase'],
  ] as const)('uses the preferred enabled method %#', async (settings, method) => {
    const { requests, issuer } = setup(settings);
    await executeFactoryDeliveryAction(issuer, 'acme/app', { kind: 'merge', number: 7, headSha }, signal);

    expect(issuer.issueForRepositoryRead).toHaveBeenCalledWith('acme/app');
    expect(issuer.issue).toHaveBeenCalledOnce();
    expect(requests.map(({ method: requestMethod }) => requestMethod)).toEqual(['GET', 'PUT']);
    expect(requests[0].token).toBe('Bearer read-token');
    expect(requests[1]).toMatchObject({
      url: 'https://api.github.com/repos/acme/app/pulls/7/merge',
      token: 'Bearer write-token',
      body: { merge_method: method, sha: headSha },
    });
  });

  it.each([
    [{ allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: false }],
    [{ allow_squash_merge: false, allow_merge_commit: false }],
  ] as const)('refuses disabled or indeterminate merge settings %#', async (settings) => {
    const { requests, issuer } = setup(settings);
    await expect(executeFactoryDeliveryAction(
      issuer, 'acme/app', { kind: 'merge', number: 7, headSha }, signal,
    )).rejects.toBeInstanceOf(ToolRefusal);
    expect(requests).toHaveLength(1);
    expect(issuer.issue).not.toHaveBeenCalled();
  });

  it('retains the SHA condition and refuses an unconfirmed merge response', async () => {
    const { requests, issuer } = setup({
      allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false,
    }, false);
    await expect(executeFactoryDeliveryAction(
      issuer, 'acme/app', { kind: 'merge', number: 7, headSha }, signal,
    )).rejects.toThrow('Merge outcome unverified');
    expect(requests[1].body).toEqual({ merge_method: 'squash', sha: headSha });
  });
});

describe('Factory owner GitHub actions', () => {
  function jsonResponse(body: unknown, status = 200): Response {
    return status === 204
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  function makeIssuer(permissions: Record<string, 'read' | 'write'> = {
    issues: 'write', pull_requests: 'write', contents: 'write',
  }): GitHubAppTokenIssuer {
    return {
      issue: vi.fn(async () => 'default-token'),
      issueForRepositoryRead: vi.fn(async () => 'read-token'),
      readInstallationPermissions: vi.fn(async () => permissions),
      issueWithPermissions: vi.fn(async (_repo, requested) => {
        for (const [name, access] of Object.entries(requested)) {
          if (access === 'write' && permissions[name] !== 'write') {
            throw new GitHubAppRequestError(422, 'insufficient');
          }
        }
        return 'scoped-write-token';
      }),
    };
  }

  it('closes and reopens issues idempotently with the expected state_reason', async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    let state: 'open' | 'closed' = 'open';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (method === 'GET' && url.endsWith('/issues/42')) return jsonResponse({ number: 42, state });
      if (method === 'PATCH' && url.endsWith('/issues/42')) {
        state = body.state;
        return jsonResponse({ number: 42, state, state_reason: body.state_reason });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    const issuer = makeIssuer();
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'close_issue_not_planned', issueNumber: 42 }, signal))
      .toEqual({ action: 'close_issue_not_planned', status: 'closed', changed: true });
    expect(calls.at(-1)?.body).toEqual({ state: 'closed', state_reason: 'not_planned' });
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'close_issue_done', issueNumber: 42 }, signal))
      .toEqual({ action: 'close_issue_done', status: 'already_closed', changed: false });
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'reopen_issue', issueNumber: 42 }, signal))
      .toEqual({ action: 'reopen_issue', status: 'reopened', changed: true });
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'reopen_issue', issueNumber: 42 }, signal))
      .toEqual({ action: 'reopen_issue', status: 'already_open', changed: false });
  });

  it('closes and reopens unmerged PRs idempotently and refuses merged PRs', async () => {
    let prState: 'open' | 'closed' = 'open';
    let merged = false;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (method === 'GET' && url.endsWith('/pulls/9')) return jsonResponse({ number: 9, state: prState, merged });
      if (method === 'PATCH' && url.endsWith('/pulls/9')) {
        prState = body.state;
        return jsonResponse({ number: 9, state: prState, merged: false });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    const issuer = makeIssuer();
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'close_pull_request', pullRequestNumber: 9 }, signal))
      .toEqual({ action: 'close_pull_request', status: 'closed', changed: true });
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'close_pull_request', pullRequestNumber: 9 }, signal))
      .toEqual({ action: 'close_pull_request', status: 'already_closed', changed: false });
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'reopen_pull_request', pullRequestNumber: 9 }, signal))
      .toEqual({ action: 'reopen_pull_request', status: 'reopened', changed: true });
    merged = true;
    prState = 'closed';
    await expect(executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'reopen_pull_request', pullRequestNumber: 9 }, signal))
      .rejects.toThrow(/merged pull request/iu);
  });

  it('guards branch deletion against default branch and open PRs, and deletes idempotently when safe', async () => {
    let openPulls: unknown[] = [];
    let branchExists = true;
    let defaultBranch = 'main';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      if (method === 'GET' && url.endsWith('/repos/acme/app')) return jsonResponse({ default_branch: defaultBranch });
      if (method === 'GET' && url.includes('/pulls?state=open&head=')) return jsonResponse(openPulls);
      if (method === 'GET' && url.endsWith('/git/ref/heads/jarvis/task-25')) {
        return branchExists ? jsonResponse({ ref: 'refs/heads/jarvis/task-25' }) : jsonResponse({ message: 'Not Found' }, 404);
      }
      if (method === 'DELETE' && url.endsWith('/git/refs/heads/jarvis/task-25')) {
        branchExists = false;
        return jsonResponse(null, 204);
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    const issuer = makeIssuer();

    // Configured default branch refused without calling GitHub
    await expect(executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'delete_branch', branch: 'main' }, signal))
      .rejects.toBeInstanceOf(ToolRefusal);

    // Live repo default branch refused even if different from configured
    defaultBranch = 'jarvis/task-25';
    await expect(executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .rejects.toThrow(/default branch/iu);
    defaultBranch = 'main';

    // Branch with open PR refused
    openPulls = [{ number: 12, state: 'open' }];
    await expect(executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .rejects.toThrow(/open pull request/iu);
    openPulls = [];

    // Safe delete succeeds, second delete is idempotent
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .toEqual({ action: 'delete_branch', status: 'deleted', changed: true });
    expect(await executeFactoryTaskGitHubAction(issuer, 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .toEqual({ action: 'delete_branch', status: 'already_deleted', changed: false });
  });

  it('surfaces missing GitHub App permissions and 403 responses clearly', async () => {
    const readOnlyIssuer = makeIssuer({ issues: 'read', pull_requests: 'read', contents: 'read' });
    await expect(executeFactoryTaskGitHubAction(readOnlyIssuer, 'acme/app', 'main', { kind: 'close_issue_done', issueNumber: 1 }, signal))
      .rejects.toThrow(new GitHubPermissionError('issues: write').message);
    await expect(executeFactoryTaskGitHubAction(readOnlyIssuer, 'acme/app', 'main', { kind: 'close_pull_request', pullRequestNumber: 1 }, signal))
      .rejects.toThrow(new GitHubPermissionError('pull requests: write').message);

    // Upstream 403 on DELETE branch surfaces contents: write
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      if (method === 'GET' && url.endsWith('/repos/acme/app')) return jsonResponse({ default_branch: 'main' });
      if (method === 'GET' && url.includes('/pulls?state=open&head=')) return jsonResponse([]);
      if (method === 'GET' && url.endsWith('/git/ref/heads/jarvis/task-25')) return jsonResponse({ ref: 'refs/heads/jarvis/task-25' });
      if (method === 'DELETE') return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    await expect(executeFactoryTaskGitHubAction(makeIssuer(), 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .rejects.toThrow('The GitHub App lacks permission contents: write.');
  });

  it('distinguishes branch protection rulesets, rate limits, and ambiguous 403 responses', async () => {
    const setupDeleteFetch = (deleteResponse: () => Response) => {
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const url = String(input);
        if (method === 'GET' && url.endsWith('/repos/acme/app')) return jsonResponse({ default_branch: 'main' });
        if (method === 'GET' && url.includes('/pulls?state=open&head=')) return jsonResponse([]);
        if (method === 'GET' && url.endsWith('/git/ref/heads/jarvis/task-25')) return jsonResponse({ ref: 'refs/heads/jarvis/task-25' });
        if (method === 'DELETE') return deleteResponse();
        throw new Error(`Unexpected ${method} ${url}`);
      }));
    };

    // 1. Repository ruleset / branch protection on delete -> ToolRefusal
    setupDeleteFetch(() => jsonResponse({ message: 'Repository rule violations found: Cannot delete branch.' }, 403));
    await expect(executeFactoryTaskGitHubAction(makeIssuer(), 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .rejects.toThrow(new ToolRefusal('GitHub blocked deleting this branch because of branch protection or repository rules.'));

    // 2. Secondary rate limit on delete -> GitHubRateLimitError
    setupDeleteFetch(() => new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }), {
      status: 403,
      headers: { 'content-type': 'application/json', 'retry-after': '60' },
    }));
    await expect(executeFactoryTaskGitHubAction(makeIssuer(), 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .rejects.toBeInstanceOf(GitHubRateLimitError);

    // 3. Ambiguous 403 does not claim missing permission as certain
    setupDeleteFetch(() => jsonResponse({ message: 'Forbidden' }, 403));
    await expect(executeFactoryTaskGitHubAction(makeIssuer(), 'acme/app', 'main', { kind: 'delete_branch', branch: 'jarvis/task-25' }, signal))
      .rejects.toThrow(/may lack permission contents: write, or repository rules or access limits may block it/iu);

    // 4. Branch protection on merge -> ToolRefusal (not permission error)
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      if (method === 'GET' && url.endsWith('/repos/acme/app')) {
        return jsonResponse({ allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false });
      }
      if (method === 'PUT' && url.endsWith('/pulls/9/merge')) {
        return jsonResponse({ message: 'Required status check "CI" is expected.' }, 403);
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }));
    await expect(executeFactoryDeliveryAction(makeIssuer(), 'acme/app', { kind: 'merge', number: 9, headSha: 'a'.repeat(40) }, signal))
      .rejects.toThrow(new ToolRefusal('GitHub blocked merging this pull request because of branch protection or repository rules.'));
  });
});
