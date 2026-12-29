import { describe, expect, it, vi } from 'vitest';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import { createGitHubDeliveryHandler } from './delivery.js';

const repository = 'owner/repo';
const branch = 'jarvis/task-7';
const existing = {
  number: 9, state: 'open', merged: false, created_at: '2026-01-01T00:00:00Z', body: 'Done.', draft: true, node_id: 'PR_9',
  head: { ref: branch, sha: 'a'.repeat(40), repo: { full_name: repository } }, base: { ref: 'main' },
};

async function deliver(foundAfterDuplicate: readonly unknown[]) {
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  let lookups = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (method !== 'GET') writes.push({ method, path: pathname, body: JSON.parse(String(init?.body)) });
    if (pathname.includes('/branches/')) return Response.json({ name: branch });
    if (pathname.includes('/compare/')) return Response.json({ ahead_by: 1 });
    if (method === 'GET') return Response.json(lookups++ === 0 ? [] : foundAfterDuplicate);
    if (method === 'PATCH') return Response.json({ body: 'Done.\n\nFixes #3' });
    if (pathname === '/graphql') return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    return Response.json({ message: 'A pull request already exists' }, { status: 422 });
  });
  const recordEvent = vi.fn(async () => undefined);
  const handler = createGitHubDeliveryHandler(
    { issue: async () => 'token' } as unknown as GitHubAppTokenIssuer,
    { recordEvent } as never, undefined, fetchImpl as unknown as typeof fetch,
  );
  const result = await handler({ repository, defaultBranch: 'main', branch } as never, { id: '7', title: 'Fix it', issueNumber: 3 });
  return { result, recordEvent, writes };
}

describe('task pull request after a duplicate create', () => {
  it('reuses the open pull request, links the issue, marks it ready and records it', async () => {
    const { result, recordEvent, writes } = await deliver([existing]);
    expect(result).toEqual({ kind: 'awaiting_policy' });
    expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /repos/owner/repo/pulls', 'PATCH /repos/owner/repo/pulls/9', 'POST /graphql',
    ]);
    expect(writes[1]!.body).toEqual({ body: 'Done.\n\nFixes #3' });
    expect(recordEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'pull_request_opened', payload: expect.objectContaining({ pullRequest: 9, reused: true }),
    }));
  });

  it('refuses and records nothing when no open pull request matches', async () => {
    const { result, recordEvent, writes } = await deliver([]);
    expect(result).toEqual({ kind: 'refused', reason: expect.stringContaining('could not verify or open') });
    expect(writes).toHaveLength(1);
    expect(recordEvent).not.toHaveBeenCalled();
  });
});
