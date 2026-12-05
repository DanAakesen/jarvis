import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import { ToolRefusal } from '../core/tool-registry.js';
import { executeFactoryDeliveryAction } from './github-app-tools.js';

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
