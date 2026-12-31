import { generateKeyPairSync } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createGitHubAppTokenIssuer } from './github-app.js';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

it('shares only a read mint still in progress for the same repository and permissions, and keeps no token', async () => {
  let minted = 0;
  let failing = false;
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/installation')) return Response.json({ id: 7 });
    if (failing) return new Response('', { status: 502 });
    minted += 1;
    return Response.json({ token: `token-${minted}`, expires_at: new Date(Date.now() + 60 * 60_000).toISOString() });
  });
  const issuer = createGitHubAppTokenIssuer({ appId: '1', getPrivateKey: async () => privateKey, fetch: fetchImpl as typeof fetch });
  const together = async (...reads: Promise<string>[]) => new Set(await Promise.all(reads)).size;
  const read = () => issuer.issueForRepositoryRead('dan/app');

  expect(await together(read(), read(), issuer.issueForRepositoryRead('Dan/App'))).toBe(1);
  expect(minted).toBe(1);
  // A later request starts over, so a permission change applies to it.
  await read();
  expect(minted).toBe(2);
  expect(await together(read(), issuer.issueForRepositoryRead('dan/other'), issuer.issueForActions('dan/app'))).toBe(3);
  // Every write has its own token, also when two run at once.
  expect(await together(issuer.issueForIssuesWrite('dan/app'), issuer.issueForIssuesWrite('dan/app'))).toBe(2);
  expect(await together(issuer.issue('dan/app'), issuer.issue('dan/app'))).toBe(2);

  failing = true;
  const failed = await Promise.allSettled([read(), read()]);
  expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  failing = false;
  await expect(read()).resolves.toMatch(/^token-/u);
});
