import { describe, expect, it } from 'vitest';
import { blobSha } from '../inbox/note.js';
import { VaultFileTooLargeError, VaultWriteConflictError, createGitHubVaultClient, createGitHubVaultReadClient, gitBlobSha } from './github-client.js';

const head = '1'.repeat(40);
const baseTree = '2'.repeat(40);
const newTree = '3'.repeat(40);
const newCommit = '4'.repeat(40);
const sourceSha = '5'.repeat(40);
const signal = new AbortController().signal;

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function file(path: string, sha: string) {
  return json({ type: 'file', path, sha, encoding: 'base64', content: Buffer.from('note').toString('base64') });
}

function fixture(options: { source?: string | null; target?: boolean; refStatus?: number } = {}) {
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    requests.push({ method, url, ...(body === undefined ? {} : { body }) });
    if (url.endsWith('/git/ref/heads/master')) return json({ object: { sha: head } });
    if (url.endsWith(`/git/commits/${head}`)) return json({ tree: { sha: baseTree } });
    if (url.includes('/contents/Inbox/a.md')) {
      return options.source === null ? json({}, 404) : file('Inbox/a.md', options.source ?? sourceSha);
    }
    if (url.includes('/contents/Inbox/Closed/a.md')) return options.target ? file('Inbox/Closed/a.md', sourceSha) : json({}, 404);
    if (method === 'POST' && url.endsWith('/git/trees')) return json({ sha: newTree });
    if (method === 'POST' && url.endsWith('/git/commits')) return json({ sha: newCommit });
    if (method === 'PATCH' && url.endsWith('/git/refs/heads/master')) return json({}, options.refStatus ?? 200);
    return json({}, 500);
  }) as typeof fetch;
  const client = createGitHubVaultClient({
    tokenIssuer: { issueForContentsWrite: async () => 'token' },
    fetcher,
  });
  return { client, requests };
}

describe('vault client move', () => {
  it('renames one note in a single commit, fast-forward only', async () => {
    const { client, requests } = fixture();
    const commit = await client.move('Inbox/a.md', 'Inbox/Closed/a.md', 'closed', sourceSha, 'close', signal);
    expect(commit).toBe(newCommit);
    expect(requests.find((entry) => entry.url.endsWith('/git/trees'))?.body).toEqual({
      base_tree: baseTree,
      tree: [
        { path: 'Inbox/Closed/a.md', mode: '100644', type: 'blob', content: 'closed' },
        { path: 'Inbox/a.md', mode: '100644', type: 'blob', sha: null },
      ],
    });
    expect(requests.find((entry) => entry.url.endsWith('/git/commits'))?.body).toEqual({
      message: 'close', tree: newTree, parents: [head],
    });
    expect(requests.at(-1)).toMatchObject({ method: 'PATCH', body: { sha: newCommit, force: false } });
  });

  it('writes nothing when the source changed, vanished, or the target exists', async () => {
    for (const options of [{ source: '6'.repeat(40) }, { source: null }, { target: true }]) {
      const { client, requests } = fixture(options);
      await expect(client.move('Inbox/a.md', 'Inbox/Closed/a.md', 'c', sourceSha, 'close', signal))
        .rejects.toBeInstanceOf(VaultWriteConflictError);
      expect(requests.some((entry) => entry.method !== 'GET')).toBe(false);
    }
  });

  it('reuses the source blob byte for byte when reuseSourceBlob is true', async () => {
    const { client, requests } = fixture();
    await expect(client.move('Inbox/a.md', 'Inbox/Closed/a.md', 'ignored', sourceSha, 'rename', signal, { reuseSourceBlob: true }))
      .resolves.toBe(newCommit);
    expect(requests.find((entry) => entry.url.endsWith('/git/trees'))?.body).toEqual({
      base_tree: baseTree,
      tree: [
        { path: 'Inbox/Closed/a.md', mode: '100644', type: 'blob', sha: sourceSha },
        { path: 'Inbox/a.md', mode: '100644', type: 'blob', sha: null },
      ],
    });
  });

  it('merges into an existing target in one commit when expectedTargetSha matches, and conflicts otherwise', async () => {
    const ok = fixture({ target: true });
    await expect(ok.client.move('Inbox/a.md', 'Inbox/Closed/a.md', 'merged', sourceSha, 'merge', signal, { expectedTargetSha: sourceSha }))
      .resolves.toBe(newCommit);
    expect(ok.requests.find((entry) => entry.url.endsWith('/git/trees'))?.body).toEqual({
      base_tree: baseTree,
      tree: [
        { path: 'Inbox/Closed/a.md', mode: '100644', type: 'blob', content: 'merged' },
        { path: 'Inbox/a.md', mode: '100644', type: 'blob', sha: null },
      ],
    });
    for (const [options, expectedTarget] of [[{ target: true }, '6'.repeat(40)], [{ target: false }, sourceSha]] as const) {
      const bad = fixture(options);
      await expect(bad.client.move('Inbox/a.md', 'Inbox/Closed/a.md', 'merged', sourceSha, 'merge', signal, { expectedTargetSha: expectedTarget }))
        .rejects.toBeInstanceOf(VaultWriteConflictError);
      expect(bad.requests.some((entry) => entry.method !== 'GET')).toBe(false);
    }
  });

  it('reports a branch that moved while committing as a conflict', async () => {
    const { client } = fixture({ refStatus: 422 });
    await expect(client.move('Inbox/a.md', 'Inbox/Closed/a.md', 'c', sourceSha, 'close', signal))
      .rejects.toBeInstanceOf(VaultWriteConflictError);
  });
});

describe('vault client rewriteTree', () => {
  const listing = [
    { path: 'Work', type: 'tree', mode: '040000', sha: '7'.repeat(40) },
    { path: 'Work/a.md', type: 'blob', mode: '100644', sha: sourceSha },
  ];
  const rewriteFixture = (refStatus = 200, comparison?: 'ahead' | 'diverged') => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ method, url, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}) });
      if (url.endsWith('/git/ref/heads/master')) {
        return json({ object: { sha: comparison && requests.some(r => r.method === 'PATCH') ? newTree : head } });
      }
      if (url.includes('/compare/' + newCommit + '...' + newTree)) return json({ status: comparison });
      if (url.endsWith(`/git/commits/${head}`)) return json({ tree: { sha: baseTree } });
      if (url.endsWith(`/git/trees/${baseTree}?recursive=1`)) return json({ tree: listing, truncated: false });
      if (method === 'POST' && url.endsWith('/git/trees')) return json({ sha: newTree });
      if (method === 'POST' && url.endsWith('/git/commits')) return json({ sha: newCommit });
      if (method === 'PATCH' && url.endsWith('/git/refs/heads/master')) return json({}, refStatus);
      return json({}, 500);
    }) as typeof fetch;
    return { requests, client: createGitHubVaultClient({ tokenIssuer: { issueForContentsWrite: async () => 'token' }, fetcher }) };
  };

  it('plans against the complete head tree and writes all changes as one fast-forward commit', async () => {
    const { client, requests } = rewriteFixture();
    const outcome = await client.rewriteTree((entries) => ({
      changes: [{ path: 'Play/a.md', sha: sourceSha }, { path: 'Work/a.md', sha: null }],
      result: entries.length,
    }), 'rename', signal);
    expect(outcome).toEqual({ commit: newCommit, result: 2 });
    expect(requests.find((entry) => entry.url.endsWith('/git/trees'))?.body).toEqual({
      base_tree: baseTree,
      tree: [
        { path: 'Play/a.md', mode: '100644', type: 'blob', sha: sourceSha },
        { path: 'Work/a.md', mode: '100644', type: 'blob', sha: null },
      ],
    });
    expect(requests.at(-1)).toMatchObject({ method: 'PATCH', body: { sha: newCommit, force: false } });
  });

  it('journals before publication, resumes the exact commit, and uses ancestry after another edit', async () => {
    const { client, requests } = rewriteFixture();
    await expect(client.rewriteTree(() => ({
      changes: [{ path: 'Work/a.md', sha: null }], result: null,
      async beforePublish(commit: string, parent: string) {
        expect([commit, parent]).toEqual([newCommit, head]);
        throw new Error('journal offline');
      },
    }), 'rename', signal)).rejects.toThrow('journal offline');
    expect(requests.some(req => req.method === 'PATCH')).toBe(false);
    expect(await client.recoverRename!(newCommit, head, signal)).toBe(true);
    expect(requests.at(-1)).toMatchObject({ method: 'PATCH', body: { sha: newCommit, force: false } });
    for (const status of ['ahead', 'diverged', 'behind']) {
      const later = createGitHubVaultClient({
        tokenIssuer: { issueForContentsWrite: async () => 'token' },
        fetcher: async (url, init) => {
          expect(init?.method).toBe('GET');
          if (String(url).endsWith('/git/ref/heads/master')) return json({ object: { sha: newTree } });
          expect(String(url)).toContain('/compare/' + newCommit + '...' + newTree);
          return json({ status });
        },
      });
      const outcome = later.recoverRename!(newCommit, head, signal);
      if (status === 'behind') await expect(outcome).rejects.toThrow('ancestry');
      else expect(await outcome).toBe(status === 'ahead');
    }
  });

  it('accepts a published commit on 409 and clears only a diverged intent on 422', async () => {
    for (const [status, ancestry] of [[409, 'ahead'], [422, 'diverged']] as const) {
      const { client, requests } = rewriteFixture(status, ancestry);
      let intent: string | undefined;
      const result = client.rewriteTree(() => ({
        changes: [{ path: 'Work/a.md', sha: null }], result: null,
        async beforePublish(commit: string) { intent = commit; },
        async rejected(commit: string) { expect(commit).toBe(intent); intent = undefined; },
      }), 'rename', signal);
      if (ancestry === 'ahead') await expect(result).resolves.toMatchObject({ commit: newCommit });
      else await expect(result).rejects.toBeInstanceOf(VaultWriteConflictError);
      expect(intent).toBe(ancestry === 'ahead' ? newCommit : undefined);
      expect(requests.filter(r => r.method === 'PATCH')).toHaveLength(1);
    }
  });

  it('writes nothing when the plan refuses, and reports a moved branch as a conflict', async () => {
    const refused = rewriteFixture();
    await expect(refused.client.rewriteTree(() => { throw new Error('refused'); }, 'x', signal)).rejects.toThrow('refused');
    expect(refused.requests.some((entry) => entry.method !== 'GET')).toBe(false);
    const moved = rewriteFixture(422);
    await expect(moved.client.rewriteTree(() => ({ changes: [{ path: 'Work/a.md', sha: null }], result: 0 }), 'x', signal))
      .rejects.toBeInstanceOf(VaultWriteConflictError);
  });
});

describe('vault client read', () => {
  it.each([
    ['announced by its length', () => new Response('{}', { headers: { 'content-length': String(1024 * 1024) } })],
    ['streamed past the limit', () => new Response('x'.repeat(500 * 1024))],
  ])('reports a note too large for one contents response (%s) as too large, not as an outage', async (_title, response) => {
    const client = createGitHubVaultClient({
      tokenIssuer: { issueForContentsWrite: async () => 'token' },
      fetcher: (async () => response()) as typeof fetch,
    });
    await expect(client.read('General/huge.md', signal)).rejects.toBeInstanceOf(VaultFileTooLargeError);
  });
});

describe('read-only vault source client', () => {
  it('uses the read-only Contents token and reads the complete tree and exact blob with GET only', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let readScope = 0;
    const content = '\uFEFF# Private note\r\n';
    const sha = blobSha(content);
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ method, url });
      if (url.includes('/git/trees/')) return json({
        sha: head, truncated: false, tree: [
          { path: 'PI/Notes/Example.md', sha, size: Buffer.byteLength(content), type: 'blob', mode: '100644' },
          { path: 'Inbox', sha: baseTree, type: 'tree', mode: '040000' },
        ],
      });
      if (url.endsWith(`/git/blobs/${sha}`)) return json({ sha, encoding: 'base64', content: Buffer.from(content).toString('base64') });
      return json({}, 404);
    }) as typeof fetch;
    const client = createGitHubVaultReadClient({
      tokenIssuer: { issueForContents: async () => { readScope += 1; return 'read-token'; } },
      fetcher,
    });
    const snapshot = await client.snapshot(signal);
    expect(snapshot).toEqual({ treeSha: head, files: [{ path: 'PI/Notes/Example.md', sha, size: Buffer.byteLength(content) }] });
    await expect(client.readBlob(sha, signal)).resolves.toBe(content);
    expect(readScope).toBe(1);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
    expect(calls.every(call => call.url.includes('/repos/DanAakesen/vault/'))).toBe(true);
  });

  it('refuses truncated trees and non-regular files in operational folders', async () => {
    const response = (value: unknown) => createGitHubVaultReadClient({
      tokenIssuer: { issueForContents: async () => 'read-token' },
      fetcher: (async () => json(value)) as typeof fetch,
    });
    await expect(response({ sha: head, truncated: true, tree: [] }).snapshot(signal)).rejects.toThrow(/incomplete or invalid/);
    await expect(response({ sha: head, tree: [] }).snapshot(signal)).rejects.toThrow(/incomplete or invalid/);
    await expect(response({ sha: head, truncated: false, tree: [
      { path: 'PI/Notes/Example.md', sha: sourceSha, mode: '100644' },
    ] }).snapshot(signal)).rejects.toThrow(/incomplete entry/);
    await expect(response({ sha: head, truncated: false, tree: [
      { path: 'Inbox/link.md', sha: sourceSha, type: 'blob', mode: '120000' },
    ] }).snapshot(signal)).rejects.toThrow(/non-regular operational file/);
  });

  it('rejects a blob response with a different SHA', async () => {
    const client = createGitHubVaultReadClient({
      tokenIssuer: { issueForContents: async () => 'read-token' },
      fetcher: (async () => json({ sha: sourceSha, encoding: 'base64', content: Buffer.from('wrong').toString('base64') })) as typeof fetch,
    });
    await expect(client.readBlob(baseTree, signal)).rejects.toThrow(/Could not read the previous Vault revision/);
  });
});

describe('vault client binary read', () => {
  it.each([5, 10])('reads a %i MiB file through the blob, as GitHub wraps it, without exhausting the stack', async (mebibytes) => {
    const bytes = Buffer.alloc(mebibytes * 1024 * 1024);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 7919) % 251;
    const sha = gitBlobSha(bytes);
    const wrapped = bytes.toString('base64').replace(/.{60}/gu, '$&\n');
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/contents/')) return json({ type: 'file', path: 'Garden/scan.pdf', sha, size: bytes.length, encoding: 'none', content: '' });
      if (url.endsWith(`/git/blobs/${sha}`)) return json({ sha, encoding: 'base64', content: wrapped });
      return json({}, 404);
    }) as typeof fetch;
    const client = createGitHubVaultClient({ tokenIssuer: { issueForContentsWrite: async () => 'token' }, fetcher });

    const read = await client.readFileBytes!('Garden/scan.pdf', 10 * 1024 * 1024, signal);
    expect(read?.sha).toBe(sha);
    expect(read?.bytes.equals(bytes)).toBe(true);
  });
});
