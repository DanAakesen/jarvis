import { generateKeyPairSync } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createGitHubAppTokenIssuer } from './github-app.js';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

it('mints one token per permission set while it lasts, and never keeps a failure', async () => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  let minted = 0;
  let failing = false;
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/installation')) return Response.json({ id: 7 });
    if (failing) return new Response('', { status: 502 });
    minted += 1;
    return Response.json({ token: `token-${minted}`, expires_at: new Date(now + 60 * 60_000).toISOString() });
  });
  const onTokenMint = vi.fn(async () => {});
  const issuer = createGitHubAppTokenIssuer({
    appId: '1', getPrivateKey: async () => privateKey, fetch: fetchImpl as typeof fetch, now: () => now, onTokenMint,
  });

  // A board and an overview read together, then again a few minutes later.
  const together = await Promise.all(Array.from({ length: 20 }, () => issuer.issueForRepositoryRead('dan/app')));
  expect(new Set(together)).toEqual(new Set(['token-1']));
  now += 9 * 60_000;
  expect(await issuer.issueForRepositoryRead('dan/app')).toBe('token-1');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(await issuer.issueForActions('dan/app')).toBe('token-2');

  // Under 50 minutes left it is no longer handed out, as a fresh token is promised that long.
  now += 2 * 60_000;
  expect(await issuer.issueForRepositoryRead('dan/app')).toBe('token-3');
  now += 20 * 60_000;
  failing = true;
  await expect(issuer.issueForRepositoryRead('dan/app')).rejects.toThrow('GitHub App request failed');
  failing = false;
  expect(await issuer.issueForRepositoryRead('dan/app')).toBe('token-4');
  expect(onTokenMint.mock.calls.map((call) => (call as unknown[])[0])).toEqual(['ok', 'ok', 'ok', 'failed', 'ok']);
});
