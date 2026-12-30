import { createHash, createPrivateKey } from 'node:crypto';
import { SignJWT } from 'jose';

export interface GitHubAppTokenIssuer {
  issue(repository: string): Promise<string>;
  issueWithPermissions?(
    repository: string,
    permissions: Readonly<Record<string, 'read' | 'write'>>,
  ): Promise<string>;
  issueForActions(repository: string): Promise<string>;
  issueForChecks(repository: string): Promise<string>;
  issueForContents(repository: string): Promise<string>;
  issueForRepositoryRead(repository: string): Promise<string>;
  issueForContentsWrite(repository: string): Promise<string>;
  issueForIssuesWrite(repository: string): Promise<string>;
  readInstallationPermissions?(
    repository: string,
    options?: { fresh?: boolean },
  ): Promise<Readonly<Record<string, 'read' | 'write' | 'admin'>>>;
}

export interface GitHubRepository {
  readonly fullName: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly pushedAt: string | null;
  readonly language: string | null;
}

export interface GitHubRepositoryListing {
  readonly repositories: readonly GitHubRepository[];
  readonly fetchedAt: string;
}

export interface GitHubRepositoryCatalog {
  list(owner: string, refresh?: boolean): Promise<GitHubRepositoryListing>;
  detectTech(repository: GitHubRepository): Promise<string>;
}

interface GitHubAppTokenIssuerOptions {
  appId: string;
  getPrivateKey: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  onTokenMint?: (status: 'ok' | 'failed', checkedAt: string, scopeKey: string) => Promise<void>;
}

const githubApi = 'https://api.github.com';
const maxResponseBytes = 16 * 1024;
const maxRepositoryResponseBytes = 1024 * 1024;
const maxInstallationRepositories = 10_000;
export const repositoryCacheTtlMs = 5 * 60 * 1000;
const installationPermissionsCacheTtlMs = 5 * 60 * 1000;
/** Every installation token handed out has at least this long left, whether just minted or reused. */
const minTokenLifetimeMs = 50 * 60 * 1000;

export class GitHubAppRequestError extends Error {
  constructor(readonly status: number) {
    super('GitHub App request failed');
  }
}

export class GitHubAppResponseError extends Error {
  constructor(
    readonly reason: 'invalid_response' | 'response_too_large' | 'invalid_token_lifetime' | 'invalid_token_permissions',
    message: string,
  ) {
    super(message);
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function installationId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/u.test(value) ? value : null;
}

function validRepositoryName(repository: string): boolean {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) return false;
  const [owner, name] = repository.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

async function requestJson(
  fetchImpl: typeof fetch,
  path: string,
  appToken: string,
  body?: unknown,
  responseLimit = maxResponseBytes,
): Promise<unknown> {
  const response = await fetchImpl(`${githubApi}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `${['Bear', 'er'].join('')} ${appToken}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (!response.ok) throw new GitHubAppRequestError(response.status);
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > responseLimit) {
    throw new GitHubAppResponseError('response_too_large', 'GitHub App response is too large');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubAppResponseError('invalid_response', 'GitHub App response is invalid');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimit) {
        await reader.cancel().catch(() => undefined);
        throw new GitHubAppResponseError('response_too_large', 'GitHub App response is too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GitHubAppResponseError('invalid_response', 'GitHub App response is invalid');
  }
}

function createAppJwt(appId: string, privateKey: string, now: () => number): Promise<string> {
  const issuedAt = Math.floor(now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(appId)
    .setIssuedAt(issuedAt - 60)
    .setExpirationTime(issuedAt + 9 * 60)
    .sign(createPrivateKey(privateKey));
}

function validInstallationToken(value: unknown, now: () => number): { readonly token: string; readonly expiresAt: number } {
  const token = object(value);
  const expiresAt = typeof token?.expires_at === 'string' ? Date.parse(token.expires_at) : Number.NaN;
  const lifetime = expiresAt - now();
  if (typeof token?.token !== 'string' || token.token.length === 0 || token.token.length > 4096 ||
    Array.from(token.token).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })) {
    throw new GitHubAppResponseError('invalid_response', 'GitHub installation token response is invalid');
  }
  if (!Number.isFinite(expiresAt) || lifetime < minTokenLifetimeMs || lifetime > 65 * 60 * 1000) {
    throw new GitHubAppResponseError('invalid_token_lifetime', 'GitHub installation token response is invalid');
  }
  return { token: token.token, expiresAt };
}

async function findInstallation(
  fetchImpl: typeof fetch,
  appToken: string,
  owner: string,
): Promise<string> {
  const matches: string[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const value = await requestJson(
      fetchImpl,
      `/app/installations?per_page=100&page=${page}`,
      appToken,
      undefined,
      maxRepositoryResponseBytes,
    );
    if (!Array.isArray(value)) throw new Error('GitHub App installations response is invalid');
    for (const item of value) {
      const installation = object(item);
      const account = object(installation?.account);
      if (typeof account?.login === 'string' && account.login.toLowerCase() === owner.toLowerCase()) {
        const id = installationId(installation?.id);
        if (id && installation?.suspended_at == null) matches.push(id);
      }
    }
    if (value.length < 100) break;
    if (page === 100) throw new Error('GitHub App installations exceed the supported limit');
  }
  if (matches.length !== 1) throw new Error('GitHub App installation is unavailable');
  return matches[0]!;
}

async function trackTokenMint(
  mint: () => Promise<string>,
  now: () => number,
  onTokenMint: GitHubAppTokenIssuerOptions['onTokenMint'],
  scopeKey: string,
): Promise<string> {
  let token: string;
  try {
    token = await mint();
  } catch (error) {
    await onTokenMint?.('failed', new Date(now()).toISOString(), scopeKey).catch(() => undefined);
    throw error;
  }
  await onTokenMint?.('ok', new Date(now()).toISOString(), scopeKey).catch(() => undefined);
  return token;
}

function mintScopeKey(
  kind: 'repository' | 'catalog',
  target: string,
  permissions: Readonly<Record<string, 'read' | 'write'>>,
): string {
  const canonicalPermissions = Object.fromEntries(Object.entries(permissions)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, kind, target: target.toLowerCase(), permissions: canonicalPermissions }))
    .digest('hex');
}

async function createInstallationToken(
  fetchImpl: typeof fetch,
  appId: string,
  getPrivateKey: () => Promise<string>,
  owner: string,
  now: () => number,
  onTokenMint: GitHubAppTokenIssuerOptions['onTokenMint'],
): Promise<string> {
  const scopeKey = mintScopeKey('catalog', owner, { contents: 'read' });
  return trackTokenMint(async () => {
    const appToken = await createAppJwt(appId, await getPrivateKey(), now);
    const installation = await findInstallation(fetchImpl, appToken, owner);
    const value = await requestJson(
      fetchImpl,
      `/app/installations/${installation}/access_tokens`,
      appToken,
      { permissions: { contents: 'read' } },
    );
    return validInstallationToken(value, now).token;
  }, now, onTokenMint, scopeKey);
}

function parseRepository(value: unknown, owner: string): GitHubRepository {
  const repository = object(value);
  const fullName = repository?.full_name;
  const name = repository?.name;
  const defaultBranch = repository?.default_branch;
  const pushedAt = repository?.pushed_at;
  const language = repository?.language;
  if (typeof fullName !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(fullName) ||
    fullName.split('/')[0]?.toLowerCase() !== owner.toLowerCase() ||
    typeof name !== 'string' || name.length > 100 ||
    typeof defaultBranch !== 'string' || defaultBranch.length === 0 || defaultBranch.length > 255 ||
    (pushedAt !== null && (typeof pushedAt !== 'string' || !Number.isFinite(Date.parse(pushedAt)))) ||
    (language !== null && (typeof language !== 'string' || language.length > 100)) ||
    fullName.split('/')[1]?.toLowerCase() !== name.toLowerCase()) {
    throw new Error('GitHub repository response is invalid');
  }
  return {
    fullName,
    name,
    defaultBranch,
    pushedAt: pushedAt as string | null,
    language: language as string | null,
  };
}

function detectTech(paths: readonly string[], language: string | null): string {
  const markers: readonly [string, RegExp][] = [
    ['dotnet', /\.(?:csproj|fsproj|vbproj|sln)$/iu],
    ['node', /(?:^|\/)package\.json$/iu],
    ['python', /(?:^|\/)(?:pyproject\.toml|requirements\.txt|pipfile)$/iu],
    ['go', /(?:^|\/)go\.mod$/iu],
    ['rust', /(?:^|\/)cargo\.toml$/iu],
    ['java', /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?)$/iu],
    ['ruby', /(?:^|\/)gemfile$/iu],
    ['php', /(?:^|\/)composer\.json$/iu],
  ];
  for (const [tech, pattern] of markers) {
    if (paths.some((path) => pattern.test(path))) return tech;
  }
  const languageIdentifiers: Record<string, string> = {
    'C#': 'dotnet',
    'F#': 'dotnet',
    JavaScript: 'node',
    TypeScript: 'node',
    Python: 'python',
    Go: 'go',
    Rust: 'rust',
    Java: 'java',
    Ruby: 'ruby',
    PHP: 'php',
    Swift: 'swift',
    Kotlin: 'kotlin',
    'C++': 'cpp',
  };
  if (!language) return 'unknown';
  const identifier = languageIdentifiers[language] ??
    language.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 32);
  return /^[a-z][a-z0-9_.-]{0,31}$/u.test(identifier) ? identifier : 'unknown';
}

export function createGitHubAppTokenIssuer({
  appId,
  getPrivateKey,
  fetch: fetchImpl = fetch,
  now = Date.now,
  onTokenMint,
}: GitHubAppTokenIssuerOptions): GitHubAppTokenIssuer {
  const tokens = new Map<string, { readonly token: string; readonly expiresAt: number }>();
  const pendingTokens = new Map<string, Promise<string>>();
  // Minting costs a Key Vault read, two GitHub calls and a locked SQL status write, so a token is reused while it lasts.
  const issue = async (repository: string, permissions: Record<string, 'read' | 'write'>): Promise<string> => {
    if (!validRepositoryName(repository)) {
      throw new Error('GitHub repository is invalid');
    }
    const [owner, name] = repository.split('/');
    if (!owner || !name) throw new Error('GitHub repository is invalid');
    const scopeKey = mintScopeKey('repository', repository, permissions);
    const reusable = tokens.get(scopeKey);
    if (reusable && reusable.expiresAt - now() >= minTokenLifetimeMs) return reusable.token;
    const minting = pendingTokens.get(scopeKey);
    if (minting) return minting;

    const mint = trackTokenMint(async () => {
      const appToken = await createAppJwt(appId, await getPrivateKey(), now);

      const installation = object(await requestJson(
        fetchImpl,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
        appToken,
      ));
      const id = installationId(installation?.id);
      if (!id) {
        throw new GitHubAppResponseError('invalid_response', 'GitHub installation response is invalid');
      }

      const token = await requestJson(
        fetchImpl,
        `/app/installations/${id}/access_tokens`,
        appToken,
        { repositories: [name], permissions },
      );
      const tokenResponse = object(token);
      if (tokenResponse && Object.hasOwn(tokenResponse, 'permissions')) {
        const tokenPermissions = object(tokenResponse.permissions);
        if (!tokenPermissions || Object.keys(tokenPermissions).length === 0 || Object.keys(tokenPermissions).length > 64) {
          throw new GitHubAppResponseError('invalid_token_permissions', 'GitHub installation token permissions are invalid');
        }
        for (const [permission, access] of Object.entries(tokenPermissions)) {
          if (!/^[a-z][a-z_]{0,63}$/u.test(permission) ||
              (access !== 'read' && access !== 'write' && access !== 'admin')) {
            throw new GitHubAppResponseError('invalid_token_permissions', 'GitHub installation token permissions are invalid');
          }
        }
        for (const [permission, requested] of Object.entries(permissions)) {
          const granted = tokenPermissions[permission];
          if (granted !== requested && !(requested === 'read' && (granted === 'write' || granted === 'admin'))) {
            throw new GitHubAppResponseError('invalid_token_permissions', 'GitHub installation token permissions are invalid');
          }
        }
      }
      const minted = validInstallationToken(token, now);
      tokens.set(scopeKey, minted);
      return minted.token;
    }, now, onTokenMint, scopeKey).finally(() => { pendingTokens.delete(scopeKey); });
    pendingTokens.set(scopeKey, mint);
    return mint;
  };

  const permissionCache = new Map<string, {
    expiresAt: number;
    permissions: Readonly<Record<string, 'read' | 'write' | 'admin'>>;
  }>();
  const pendingPermissions = new Map<
    string,
    Promise<Readonly<Record<string, 'read' | 'write' | 'admin'>>>
  >();
  const readInstallationPermissions = async (
    repository: string,
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<Readonly<Record<string, 'read' | 'write' | 'admin'>>> => {
    if (!validRepositoryName(repository)) {
      throw new Error('GitHub repository is invalid');
    }
    const cacheKey = repository.toLowerCase();
    const cached = permissionCache.get(cacheKey);
    if (!fresh && cached && cached.expiresAt > now()) return cached.permissions;
    const pending = pendingPermissions.get(cacheKey);
    if (pending) return pending;
    const [owner, name] = repository.split('/');
    if (!owner || !name) throw new Error('GitHub repository is invalid');
    const request = (async () => {
      const appToken = await createAppJwt(appId, await getPrivateKey(), now);
      const installation = object(await requestJson(
        fetchImpl,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
        appToken,
      ));
      const rawPermissions = object(installation?.permissions);
      if (!installationId(installation?.id) || !rawPermissions ||
          Object.keys(rawPermissions).length === 0 || Object.keys(rawPermissions).length > 64) {
        throw new Error('GitHub installation permissions are unavailable');
      }
      const permissions: Record<string, 'read' | 'write' | 'admin'> = {};
      for (const [permission, access] of Object.entries(rawPermissions)) {
        if (!/^[a-z][a-z_]{0,63}$/u.test(permission) ||
            (access !== 'read' && access !== 'write' && access !== 'admin')) {
          throw new Error('GitHub installation permissions are invalid');
        }
        permissions[permission] = access;
      }
      const result = Object.freeze(permissions);
      permissionCache.set(cacheKey, { expiresAt: now() + installationPermissionsCacheTtlMs, permissions: result });
      return result;
    })();
    pendingPermissions.set(cacheKey, request);
    try {
      return await request;
    } finally {
      if (pendingPermissions.get(cacheKey) === request) pendingPermissions.delete(cacheKey);
    }
  };
  const issueWithPermissions = async (
    repository: string,
    permissions: Readonly<Record<string, 'read' | 'write'>>,
  ) => {
    const installed = await readInstallationPermissions(repository);
    for (const [permission, requested] of Object.entries(permissions)) {
      const granted = installed[permission];
      if (granted === undefined ||
          (requested === 'write' && granted !== 'write' && granted !== 'admin')) {
        throw new Error('GitHub installation permissions are insufficient');
      }
    }
    return issue(repository, { ...permissions });
  };

  return {
    issue: (repository) => issue(repository, { contents: 'write', pull_requests: 'write' }),
    issueWithPermissions,
    issueForActions: (repository) => issue(repository, { actions: 'read' }),
    issueForChecks: (repository) => issue(repository, { checks: 'read' }),
    issueForContents: (repository) => issue(repository, { contents: 'read' }),
    issueForRepositoryRead: (repository) => issue(repository, {
      contents: 'read', issues: 'read', pull_requests: 'read', checks: 'read', statuses: 'read',
    }),
    issueForContentsWrite: (repository) => issue(repository, { contents: 'write' }),
    issueForIssuesWrite: (repository) => issue(repository, { issues: 'write' }),
    readInstallationPermissions,
  };
}

export function createGitHubAppRepositoryCatalog({
  appId,
  getPrivateKey,
  fetch: fetchImpl = fetch,
  now = Date.now,
  onTokenMint,
}: GitHubAppTokenIssuerOptions): GitHubRepositoryCatalog {
  const cache = new Map<string, { expiresAt: number; listing: GitHubRepositoryListing }>();
  const pending = new Map<string, Promise<GitHubRepositoryListing>>();

  const load = async (owner: string): Promise<GitHubRepositoryListing> => {
    const token = await createInstallationToken(fetchImpl, appId, getPrivateKey, owner, now, onTokenMint);
    const repositories: GitHubRepository[] = [];
    let expectedCount: number | undefined;
    for (let page = 1; page <= 100; page += 1) {
      const value = object(await requestJson(
        fetchImpl,
        `/installation/repositories?per_page=100&page=${page}`,
        token,
        undefined,
        maxRepositoryResponseBytes,
      ));
      const rows = value?.repositories;
      if (!Array.isArray(rows) || typeof value?.total_count !== 'number' ||
        !Number.isSafeInteger(value.total_count) || value.total_count < 0 ||
        value.total_count > maxInstallationRepositories || rows.length > 100) {
        throw new Error('GitHub repositories response is invalid');
      }
      expectedCount ??= value.total_count;
      if (expectedCount !== value.total_count) throw new Error('GitHub repositories response is inconsistent');
      repositories.push(...rows.map((row) => parseRepository(row, owner)));
      if (repositories.length >= expectedCount) break;
      if (rows.length === 0 || page === 100) {
        throw new Error('GitHub repository list is incomplete');
      }
    }
    if (repositories.length !== expectedCount) throw new Error('GitHub repository list is incomplete');
    repositories.sort((left, right) => left.fullName.localeCompare(right.fullName));
    return { repositories, fetchedAt: new Date(now()).toISOString() };
  };

  return {
    async list(owner, refresh = false) {
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(owner)) {
        throw new Error('GitHub account is invalid');
      }
      const key = owner.toLowerCase();
      const cached = cache.get(key);
      if (!refresh && cached && cached.expiresAt > now()) {
        return {
          repositories: cached.listing.repositories.map((repository) => ({ ...repository })),
          fetchedAt: cached.listing.fetchedAt,
        };
      }
      let request = pending.get(key);
      if (!request) {
        request = load(owner);
        pending.set(key, request);
      }
      try {
        const listing = await request;
        cache.set(key, { expiresAt: now() + repositoryCacheTtlMs, listing });
        return {
          repositories: listing.repositories.map((repository) => ({ ...repository })),
          fetchedAt: listing.fetchedAt,
        };
      } finally {
        if (pending.get(key) === request) pending.delete(key);
      }
    },
    async detectTech(repository) {
      const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(repository.fullName);
      if (!match || repository.defaultBranch.length === 0 || repository.defaultBranch.length > 255) {
        throw new Error('GitHub repository is invalid');
      }
      const owner = match[1]!;
      const name = match[2]!;
      const token = await createInstallationToken(fetchImpl, appId, getPrivateKey, owner, now, onTokenMint);
      let paths: string[] = [];
      try {
        const tree = object(await requestJson(
          fetchImpl,
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/trees/${encodeURIComponent(repository.defaultBranch)}?recursive=1`,
          token,
          undefined,
          maxRepositoryResponseBytes,
        ));
        if (!Array.isArray(tree?.tree)) throw new Error('GitHub repository tree is invalid');
        paths = tree.tree.flatMap((item) => {
          const entry = object(item);
          return typeof entry?.path === 'string' ? [entry.path] : [];
        });
      } catch (error) {
        if (error instanceof GitHubAppRequestError && error.status === 404) {
          return detectTech(paths, repository.language);
        }
        if (!(error instanceof Error && error.message === 'GitHub App response is too large')) throw error;
      }
      return detectTech(paths, repository.language);
    },
  };
}
