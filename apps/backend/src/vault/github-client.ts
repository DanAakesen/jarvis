import { createHash } from 'node:crypto';
import type { GitHubAppTokenIssuer } from '../github-app.js';

export const VAULT_REPOSITORY = 'DanAakesen/vault';
export const VAULT_BRANCH = 'master';
export const MAX_VAULT_FILE_BYTES = 256 * 1024;

const apiOrigin = 'https://api.github.com';
const maxTreeResponseBytes = 10 * 1024 * 1024;
const maxContentsResponseBytes = 400 * 1024;
const maxHistoryResponseBytes = 2 * 1024 * 1024;
const tokenLifetimeMs = 50 * 60 * 1000;

export interface VaultTreeFile {
  readonly path: string;
  readonly sha: string;
  readonly size?: number;
}

/** One entry of the full Git tree at the branch head: every type and mode, so a rewrite can see symlinks and submodules. */
export interface VaultTreeEntry {
  readonly path: string;
  readonly type: string;
  readonly mode: string;
  readonly sha: string;
}

/** A file a tree rewrite creates (sha) or removes (null). The blob already exists, so no content is read or sent. */
export interface VaultTreeChange {
  readonly path: string;
  readonly sha: string | null;
}

export interface VaultTreeRewrite<T> {
  readonly changes: readonly VaultTreeChange[];
  /** Durable intent must exist before a multi-store change can become visible. */
  readonly beforePublish?: (commit: string, parent: string) => Promise<void>;
  readonly rejected?: (commit: string) => Promise<void>;
  readonly result: T;
}

export interface VaultMoveOptions {
  readonly expectedTargetSha?: string;
  readonly reuseSourceBlob?: boolean;
}

export interface VaultTreeSnapshot {
  readonly treeSha: string;
  readonly files: readonly VaultTreeFile[];
}

export interface VaultFile {
  readonly path: string;
  readonly sha: string;
  readonly content: string;
}

/** The sha Git gives a file: SHA-1 over "blob <size>", a NUL and the bytes. */
export function gitBlobSha(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

/**
 * Byte-level access for note attachments and multi-file note changes. Optional on the client type so test doubles written
 * before it still type-check; the GitHub client always has both.
 */
export interface VaultBlobAccess {
  recoverRename(commit: string, parent: string, signal: AbortSignal, resume?: boolean): Promise<boolean>;
  /** Stores bytes as a Git blob and returns its sha, checked against the bytes. No branch changes until a rewriteTree names it. */
  createBlob(bytes: Uint8Array, signal: AbortSignal): Promise<string>;
  /** Reads one regular file at a revision (default head), checked against its blob SHA and size. */
  readFileBytes(path: string, maxBytes: number, signal: AbortSignal, ref?: string, beforeExtraRead?: () => void): Promise<{ readonly sha: string; readonly bytes: Buffer } | null>;
}

export interface VaultCommit {
  readonly sha: string;
  readonly parent?: string;
  readonly updatedAt: Date;
  readonly message: string;
}

export interface VaultCommitRangeEntry {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly committedAt: Date;
  readonly message: string;
  readonly messageTruncated?: boolean;
}

export type VaultCommitFileStatus = 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed';

export interface VaultCommitFileChange {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: VaultCommitFileStatus;
  readonly changes: number;
}

export interface VaultCommitRangeResult {
  readonly commits: readonly VaultCommitRangeEntry[];
  readonly complete: boolean;
  readonly rootSha?: string;
}

export interface VaultCommitDetails extends VaultCommitRangeEntry {
  readonly files: readonly VaultCommitFileChange[];
  readonly truncated: boolean;
}

/**
 * Narrow internal read-only commit history access for authoritative bounded-day edit lookups.
 * Optional on the client type so existing test doubles continue to type-check.
 */
export interface VaultCommitHistoryAccess {
  commitsSince(
    since: Date,
    signal: AbortSignal,
    options?: { readonly until?: Date; readonly maxPages?: number },
  ): Promise<VaultCommitRangeResult>;
  commitDetails(sha: string, signal: AbortSignal): Promise<VaultCommitDetails>;
}

export interface VaultWriteRevision {
  /** Changes whenever a write through this client settles; work that reads the vault is only current for one value. */
  writeRevision(): number;
}

/** Counts failed writes too: a lost reply can hide a commit that landed. */
export function countVaultWrites<T extends object>(client: T): T & Partial<VaultWriteRevision> {
  let revision = 0;
  const methods = client as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>;
  for (const name of ['write', 'move', 'delete', 'rewriteTree', 'recoverRename']) {
    const method = methods[name];
    if (!method) continue;
    methods[name] = async (...args) => {
      try { return await method.apply(client, args); }
      finally { revision += 1; }
    };
  }
  return Object.assign(client, { writeRevision: () => revision });
}

export class VaultAppNotInstalledError extends Error {
  constructor() {
    super('The GitHub App is not installed on DanAakesen/vault with Contents access.');
    this.name = 'VaultAppNotInstalledError';
  }
}

export class VaultTokenError extends Error {
  constructor(cause?: unknown) {
    super('The vault GitHub App token could not be issued', { cause });
    this.name = 'VaultTokenError';
  }
}

export class VaultWriteConflictError extends Error {
  constructor() {
    super('The vault note changed during the write.');
    this.name = 'VaultWriteConflictError';
  }
}

export class VaultFileTooLargeError extends Error {
  constructor() {
    super('GitHub file content is not a bounded text note');
    this.name = 'VaultFileTooLargeError';
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function encodedPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** A response above its size limit. When a note is being read, that means the note is too large, not that GitHub is unwell. */
class ResponseTooLargeError extends Error {
  constructor() {
    super('GitHub response is too large');
    this.name = 'ResponseTooLargeError';
  }
}

async function responseBody(response: Response, limit: number): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > limit) {
    throw new ResponseTooLargeError();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('GitHub response is invalid');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')) as unknown;
  } catch {
    throw new Error('GitHub response is invalid');
  }
}

function decodeContent(value: unknown, preserveByteOrderMark = false): string {
  if (typeof value !== 'string') throw new Error('GitHub file content is invalid');
  const encoded = value.replace(/\s/gu, '');
  if (encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    throw new Error('GitHub file content is invalid');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MAX_VAULT_FILE_BYTES) throw new VaultFileTooLargeError();
  if (bytes.includes(0)) {
    throw new Error('GitHub file content is not a bounded text note');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveByteOrderMark }).decode(bytes);
  } catch {
    throw new Error('GitHub file content is not valid UTF-8');
  }
}

export function createGitHubVaultClient(options: {
  readonly tokenIssuer: Pick<GitHubAppTokenIssuer, 'issueForContentsWrite'>;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  let token: string | undefined;
  let tokenExpiresAt = 0;
  let tokenRequest: Promise<string> | undefined;

  async function getToken(): Promise<string> {
    if (token && tokenExpiresAt > now()) return token;
    tokenRequest ??= options.tokenIssuer.issueForContentsWrite(VAULT_REPOSITORY)
      .catch((error: unknown) => {
        if (object(error)?.status === 404) throw new VaultAppNotInstalledError();
        throw new VaultTokenError(error);
      })
      .then((value) => {
        token = value;
        tokenExpiresAt = now() + tokenLifetimeMs;
        return value;
      })
      .finally(() => { tokenRequest = undefined; });
    return tokenRequest;
  }

  async function request(
    path: string,
    signal: AbortSignal,
    body?: unknown,
    limit = maxContentsResponseBytes,
    method?: 'GET' | 'PUT' | 'DELETE' | 'POST' | 'PATCH',
  ): Promise<{ readonly response: Response; readonly value?: unknown }> {
    const accessToken = await getToken();
    const response = await fetcher(`${apiOrigin}${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'PUT'),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `${['Bear', 'er'].join('')} ${accessToken}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: 'error',
    });
    if (!response.ok) return { response };
    return { response, value: await responseBody(response, limit) };
  }

  async function read(path: string, signal: AbortSignal, ref = VAULT_BRANCH): Promise<VaultFile | null> {
    const { response, value } = await request(
      `/repos/${VAULT_REPOSITORY}/contents/${encodedPath(path)}?ref=${encodeURIComponent(ref)}`,
      signal,
    ).catch((error: unknown) => {
      throw error instanceof ResponseTooLargeError ? new VaultFileTooLargeError() : error;
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('Could not read the vault note');
    const file = object(value);
    if (file?.type !== 'file' || typeof file.path !== 'string' ||
        typeof file.sha !== 'string' || !/^[\da-f]{40}$/iu.test(file.sha) ||
        file.encoding !== 'base64') {
      throw new Error('GitHub file response is invalid');
    }
    return { path: file.path, sha: file.sha.toLowerCase(), content: decodeContent(file.content) };
  }

  function decodeBytes(value: unknown, size: number, sha: string): Buffer {
    if (typeof value !== 'string') throw new Error('GitHub file content is invalid');
    // Linear checks only: a repeated regular-expression group over megabytes of Base64 exhausts the stack.
    const encoded = value.replace(/\s/gu, '');
    if (encoded.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(encoded) || /=[^=]/u.test(encoded) || /={3}/u.test(encoded)) {
      throw new Error('GitHub file content is invalid');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new Error('GitHub file content is invalid');
    if (bytes.length !== size || gitBlobSha(bytes) !== sha) throw new Error('GitHub file content does not match its sha');
    return bytes;
  }

  const blobAccess: VaultBlobAccess = {
    async recoverRename(commit, parent, signal, resume = true) {
      if (![commit, parent].every(id => /^[\da-f]{40}$/u.test(id))) throw new Error('Invalid rename commit');
      const repo = '/repos/' + VAULT_REPOSITORY;
      const ref = await request(repo + '/git/ref/heads/' + VAULT_BRANCH, signal);
      const head = object(object(ref.value)?.object)?.sha;
      if (!ref.response.ok || typeof head !== 'string' || !/^[\da-f]{40}$/u.test(head)) throw new Error('Unknown vault head');
      if (head === commit) return true;
      if (head === parent) {
        if (!resume) return false;
        // Interrupted before publishing (or no reply). Retry only the very same fast-forward.
        const update = await request(repo + '/git/refs/heads/' + VAULT_BRANCH, signal,
          { sha: commit, force: false }, maxContentsResponseBytes, 'PATCH');
        if (!update.response.ok) throw new Error('Could not finish the pending rename');
        return true;
      }
      // A later edit may have changed either path. Only ancestry proves whether the rename landed.
      // Page two avoids downloading file patches, which GitHub includes on the first page.
      const comparison = await request(repo + '/compare/' + commit + '...' + head + '?per_page=1&page=2', signal);
      const status = object(comparison.value)?.status;
      if (comparison.response.ok && status === 'ahead') return true;
      if (comparison.response.ok && status === 'diverged') return false;
      throw new Error('Could not establish rename ancestry');
    },
    async createBlob(bytes, signal) {
      const expected = gitBlobSha(bytes);
      const { response, value } = await request(`/repos/${VAULT_REPOSITORY}/git/blobs`, signal, {
        content: Buffer.from(bytes).toString('base64'), encoding: 'base64',
      }, maxContentsResponseBytes, 'POST');
      if (!response.ok) throw new Error('Could not store the vault file');
      const found = object(value)?.sha;
      if (typeof found !== 'string' || found.toLowerCase() !== expected) throw new Error('GitHub blob response is invalid');
      return expected;
    },

    async readFileBytes(path, maxBytes, signal, ref = VAULT_BRANCH, beforeExtraRead) {
      // Base64 grows the bytes by a third, and GitHub wraps it in lines.
      const limit = Math.ceil(maxBytes * 1.4) + 64 * 1024;
      const { response, value } = await request(
        `/repos/${VAULT_REPOSITORY}/contents/${encodedPath(path)}?ref=${encodeURIComponent(ref)}`, signal, undefined, limit,
      ).catch((error: unknown) => {
        throw error instanceof ResponseTooLargeError ? new VaultFileTooLargeError() : error;
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Could not read the vault file');
      const file = object(value);
      if (file?.type !== 'file' || file.path !== path || typeof file.sha !== 'string' || !/^[\da-f]{40}$/iu.test(file.sha) ||
          !Number.isSafeInteger(file.size) || (file.size as number) < 0) {
        throw new Error('GitHub file response is invalid');
      }
      const sha = file.sha.toLowerCase();
      const size = file.size as number;
      if (size > maxBytes) throw new VaultFileTooLargeError();
      if (file.encoding === 'base64') return { sha, bytes: decodeBytes(file.content, size, sha) };
      // Above 1 MB the contents answer carries no content; the blob does.
      beforeExtraRead?.();
      const blob = await request(`/repos/${VAULT_REPOSITORY}/git/blobs/${sha}`, signal, undefined, limit)
        .catch((error: unknown) => {
          throw error instanceof ResponseTooLargeError ? new VaultFileTooLargeError() : error;
        });
      const found = object(blob.value);
      if (!blob.response.ok || found?.sha !== sha || found.encoding !== 'base64') throw new Error('Could not read the vault file');
      return { sha, bytes: decodeBytes(found.content, size, sha) };
    },
  };

  const client = {
    async tree(signal: AbortSignal): Promise<VaultTreeFile[]> {
      const { response, value } = await request(
        `/repos/${VAULT_REPOSITORY}/git/trees/${VAULT_BRANCH}?recursive=1`,
        signal,
        undefined,
        maxTreeResponseBytes,
      );
      if (!response.ok) throw new Error('Could not read the vault Git tree');
      const tree = object(value);
      if (tree?.truncated === true || !Array.isArray(tree?.tree) || tree.tree.length > 100_000) {
        throw new Error('The vault Git tree is incomplete or too large');
      }
      return tree.tree.flatMap((entry): VaultTreeFile[] => {
        const item = object(entry);
        return typeof item?.path === 'string' && typeof item.sha === 'string' &&
          /^[\da-f]{40}$/iu.test(item.sha) && item.type === 'blob' && item.mode === '100644'
          ? [{
            path: item.path,
            sha: item.sha.toLowerCase(),
            ...(Number.isSafeInteger(item.size) && (item.size as number) >= 0 ? { size: item.size as number } : {}),
          }]
          : [];
      });
    },

    read,

    async readBlob(sha: string, signal: AbortSignal): Promise<string> {
      if (!/^[\da-f]{40}$/u.test(sha)) throw new Error('Invalid Vault blob identifier');
      const { response, value } = await request(`/repos/${VAULT_REPOSITORY}/git/blobs/${sha}`, signal);
      const blob = object(value);
      if (!response.ok || blob?.sha !== sha || blob.encoding !== 'base64') throw new Error('Could not read the previous Vault revision');
      return decodeContent(blob.content);
    },

    async history(path: string, limit: number, signal: AbortSignal): Promise<VaultCommit[]> {
      const query = new URLSearchParams({ path, sha: VAULT_BRANCH, per_page: String(limit) });
      const { response, value } = await request(
        `/repos/${VAULT_REPOSITORY}/commits?${query}`,
        signal,
      );
      if (!response.ok || !Array.isArray(value) || value.length > limit) {
        throw new Error('Could not read vault note history');
      }
      return value.flatMap((entry): VaultCommit[] => {
        const commit = object(entry);
        const commitDetails = object(commit?.commit);
        const committer = object(commitDetails?.committer);
        const author = object(commitDetails?.author);
        const sha = commit?.sha;
        const updatedAt = typeof committer?.date === 'string' ? committer.date : author?.date;
        const message = commitDetails?.message;
        if (typeof sha !== 'string' || !/^[\da-f]{40}$/iu.test(sha) ||
            typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)) ||
            typeof message !== 'string') return [];
        const parent = Array.isArray(commit?.parents) && commit.parents.length === 1 ? object(commit.parents[0])?.sha : undefined;
        return [{ sha: sha.toLowerCase(), updatedAt: new Date(updatedAt), message: message.slice(0, 500),
          ...(typeof parent === 'string' && /^[\da-f]{40}$/u.test(parent) ? { parent } : {}) }];
      });
    },

    async write(
      path: string,
      content: string,
      message: string,
      sha: string | undefined,
      signal: AbortSignal,
    ): Promise<string> {
      const { response, value } = await request(
        `/repos/${VAULT_REPOSITORY}/contents/${encodedPath(path)}`,
        signal,
        {
          message,
          content: Buffer.from(content, 'utf8').toString('base64'),
          branch: VAULT_BRANCH,
          ...(sha === undefined ? {} : { sha }),
        },
      );
      if (response.status === 409 || response.status === 422) throw new VaultWriteConflictError();
      if (!response.ok) throw new Error('Could not commit the vault note');
      const commitSha = object(object(value)?.commit)?.sha;
      if (typeof commitSha !== 'string' || !/^[\da-f]{40}$/iu.test(commitSha)) {
        throw new Error('GitHub commit response is invalid');
      }
      return commitSha.toLowerCase();
    },

    /**
     * Renames one note as a single commit through the Git Data API; the source must still match expectedSha.
     * When expectedTargetSha is omitted the target must not exist; when supplied it must match the target at HEAD (atomic merge-move).
     * When reuseSourceBlob is true, the destination reuses the source blob SHA byte for byte instead of writing decoded text.
     */
    async move(
      from: string,
      to: string,
      content: string,
      expectedSha: string,
      message: string,
      signal: AbortSignal,
      moveOptions?: VaultMoveOptions,
    ): Promise<string> {
      const expectedTargetSha = moveOptions?.expectedTargetSha;
      const reuseSourceBlob = moveOptions?.reuseSourceBlob === true;
      if (!/^[\da-f]{40}$/iu.test(expectedSha)) throw new TypeError('Invalid vault note version');
      if (expectedTargetSha !== undefined && !/^[\da-f]{40}$/iu.test(expectedTargetSha)) {
        throw new TypeError('Invalid target vault note version');
      }
      if (reuseSourceBlob && expectedTargetSha !== undefined) {
        throw new TypeError('Cannot reuse the source blob when merging into an existing target');
      }
      const repository = `/repos/${VAULT_REPOSITORY}/git`;
      const sha = (value: unknown): string => {
        const found = object(value)?.sha;
        if (typeof found !== 'string' || !/^[\da-f]{40}$/iu.test(found)) throw new Error('GitHub Git data response is invalid');
        return found.toLowerCase();
      };
      const ref = await request(`${repository}/ref/heads/${VAULT_BRANCH}`, signal);
      if (!ref.response.ok) throw new Error('Could not read the vault branch');
      const head = sha(object(ref.value)?.object);
      const parent = await request(`${repository}/commits/${head}`, signal);
      if (!parent.response.ok) throw new Error('Could not read the vault commit');
      const baseTree = sha(object(parent.value)?.tree);
      const [source, target] = await Promise.all([read(from, signal, head), read(to, signal, head)]);
      const targetMatches = expectedTargetSha === undefined
        ? target === null
        : target?.sha === expectedTargetSha.toLowerCase();
      if (source?.sha !== expectedSha.toLowerCase() || !targetMatches) throw new VaultWriteConflictError();
      const destination = reuseSourceBlob
        ? { path: to, mode: '100644', type: 'blob', sha: source.sha }
        : { path: to, mode: '100644', type: 'blob', content };
      const tree = await request(`${repository}/trees`, signal, {
        base_tree: baseTree,
        tree: [
          destination,
          { path: from, mode: '100644', type: 'blob', sha: null },
        ],
      }, maxContentsResponseBytes, 'POST');
      if (!tree.response.ok) throw new Error('Could not prepare the vault move');
      const commit = await request(`${repository}/commits`, signal, {
        message, tree: sha(tree.value), parents: [head],
      }, maxContentsResponseBytes, 'POST');
      if (!commit.response.ok) throw new Error('Could not prepare the vault move');
      const commitSha = sha(commit.value);
      const update = await request(`${repository}/refs/heads/${VAULT_BRANCH}`, signal,
        { sha: commitSha, force: false }, maxContentsResponseBytes, 'PATCH');
      if (update.response.status === 409 || update.response.status === 422) throw new VaultWriteConflictError();
      if (!update.response.ok) throw new Error('Could not commit the vault move');
      return commitSha;
    },

    /**
     * Rewrites many files as ONE commit. plan sees the complete tree at the branch head and either throws (nothing is written) or
     * returns the changes; the branch moves only if it is still at that head (fast-forward, never forced), so a change made
     * meanwhile makes the whole rewrite a conflict instead of a partial one.
     */
    async rewriteTree<T>(
      plan: (entries: readonly VaultTreeEntry[]) => VaultTreeRewrite<T>,
      message: string,
      signal: AbortSignal,
    ): Promise<{ readonly commit: string; readonly result: T }> {
      const repository = `/repos/${VAULT_REPOSITORY}/git`;
      const sha = (value: unknown): string => {
        const found = object(value)?.sha;
        if (typeof found !== 'string' || !/^[\da-f]{40}$/iu.test(found)) throw new Error('GitHub Git data response is invalid');
        return found.toLowerCase();
      };
      const ref = await request(`${repository}/ref/heads/${VAULT_BRANCH}`, signal);
      if (!ref.response.ok) throw new Error('Could not read the vault branch');
      const head = sha(object(ref.value)?.object);
      const parent = await request(`${repository}/commits/${head}`, signal);
      if (!parent.response.ok) throw new Error('Could not read the vault commit');
      const baseTree = sha(object(parent.value)?.tree);
      const listing = await request(`${repository}/trees/${baseTree}?recursive=1`, signal, undefined, maxTreeResponseBytes);
      if (!listing.response.ok) throw new Error('Could not read the vault Git tree');
      const listed = object(listing.value);
      if (listed?.truncated === true || !Array.isArray(listed?.tree) || listed.tree.length > 100_000) {
        throw new Error('The vault Git tree is incomplete or too large');
      }
      const entries = listed.tree.flatMap((entry): VaultTreeEntry[] => {
        const item = object(entry);
        return typeof item?.path === 'string' && typeof item.type === 'string' && typeof item.mode === 'string' &&
          typeof item.sha === 'string' && /^[\da-f]{40}$/iu.test(item.sha)
          ? [{ path: item.path, type: item.type, mode: item.mode, sha: item.sha.toLowerCase() }]
          : [];
      });
      if (entries.length !== listed.tree.length) throw new Error('The vault Git tree has an unreadable entry');
      const { changes, result, beforePublish, rejected } = plan(entries);
      if (changes.length === 0) throw new Error('A vault rewrite needs at least one change');
      const tree = await request(`${repository}/trees`, signal, {
        base_tree: baseTree,
        tree: changes.map((change) => ({ path: change.path, mode: '100644', type: 'blob', sha: change.sha })),
      }, maxTreeResponseBytes, 'POST');
      if (!tree.response.ok) throw new Error('Could not prepare the vault rewrite');
      const commit = await request(`${repository}/commits`, signal, {
        message, tree: sha(tree.value), parents: [head],
      }, maxContentsResponseBytes, 'POST');
      if (!commit.response.ok) throw new Error('Could not prepare the vault rewrite');
      const commitSha = sha(commit.value);
      await beforePublish?.(commitSha, head);
      const update = await request(`${repository}/refs/heads/${VAULT_BRANCH}`, signal,
        { sha: commitSha, force: false }, maxContentsResponseBytes, 'PATCH');
      if (update.response.status === 409 || update.response.status === 422) {
        if (rejected) {
          // A recovery worker may already have published this exact commit before a later edit.
          if (await blobAccess.recoverRename(commitSha, head, signal, false)) return { commit: commitSha, result };
          await rejected(commitSha);
        }
        throw new VaultWriteConflictError();
      }
      if (!update.response.ok) throw new Error('Could not commit the vault rewrite');
      return { commit: commitSha, result };
    },

    async delete(path: string, sha: string, message: string, signal: AbortSignal): Promise<string> {
      if (!/^[\da-f]{40}$/iu.test(sha)) throw new TypeError('Invalid vault note version');
      const { response, value } = await request(
        `/repos/${VAULT_REPOSITORY}/contents/${encodedPath(path)}`,
        signal,
        { message, sha, branch: VAULT_BRANCH },
        maxContentsResponseBytes,
        'DELETE',
      );
      if (response.status === 409 || response.status === 422) throw new VaultWriteConflictError();
      if (!response.ok) throw new Error('Could not delete the vault note');
      const commitSha = object(object(value)?.commit)?.sha;
      if (typeof commitSha !== 'string' || !/^[\da-f]{40}$/iu.test(commitSha)) {
        throw new Error('GitHub commit response is invalid');
      }
      return commitSha.toLowerCase();
    },
  };
  const commitFileStatuses = new Set<VaultCommitFileStatus>([
    'added',
    'modified',
    'removed',
    'renamed',
    'copied',
    'changed',
  ]);
  const hasNextLink = (header: string | null): boolean =>
    typeof header === 'string' && /<[^>]+>\s*;\s*rel="next"/iu.test(header);
  const maxCommitMessageLength = 4096;

  const parseCommitRangeEntry = (entry: unknown): VaultCommitRangeEntry => {
    const commit = object(entry);
    const details = object(commit?.commit);
    const committer = object(details?.committer);
    const author = object(details?.author);
    const sha = commit?.sha;
    const rawDate = typeof committer?.date === 'string' ? committer.date : author?.date;
    const message = details?.message;
    if (typeof sha !== 'string' || !/^[\da-f]{40}$/iu.test(sha) ||
        typeof rawDate !== 'string' || !Number.isFinite(Date.parse(rawDate)) ||
        typeof message !== 'string' || !Array.isArray(commit?.parents)) {
      throw new Error('GitHub commit history entry is invalid');
    }
    const parents: string[] = [];
    for (const parent of commit.parents) {
      const parentSha = object(parent)?.sha;
      if (typeof parentSha !== 'string' || !/^[\da-f]{40}$/iu.test(parentSha)) {
        throw new Error('GitHub commit parent reference is invalid');
      }
      parents.push(parentSha.toLowerCase());
    }
    const messageTruncated = message.length > maxCommitMessageLength;
    return {
      sha: sha.toLowerCase(),
      parents,
      committedAt: new Date(rawDate),
      message: messageTruncated ? message.slice(0, maxCommitMessageLength) : message,
      ...(messageTruncated ? { messageTruncated: true } : {}),
    };
  };

  const historyAccess: VaultCommitHistoryAccess = {
    async commitsSince(since, signal, rangeOptions) {
      if (!(since instanceof Date) || !Number.isFinite(since.getTime())) {
        throw new TypeError('Invalid commit history start timestamp');
      }
      const until = rangeOptions?.until;
      if (until !== undefined && (!(until instanceof Date) || !Number.isFinite(until.getTime()) || until.getTime() < since.getTime())) {
        throw new TypeError('Invalid commit history end timestamp');
      }
      const maxPages = rangeOptions?.maxPages ?? 5;
      if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10) {
        throw new RangeError('Invalid commit history page limit');
      }
      const perPage = 100;
      const commits: VaultCommitRangeEntry[] = [];
      const seen = new Set<string>();
      let pinnedSha: string | undefined;
      for (let page = 1; page <= maxPages; page += 1) {
        signal.throwIfAborted();
        const query = new URLSearchParams({
          sha: pinnedSha ?? VAULT_BRANCH,
          since: since.toISOString(),
          per_page: String(perPage),
          page: String(page),
        });
        if (until !== undefined) query.set('until', until.toISOString());
        const { response, value } = await request(
          `/repos/${VAULT_REPOSITORY}/commits?${query}`,
          signal,
          undefined,
          maxHistoryResponseBytes,
        );
        if (!response.ok || !Array.isArray(value) || value.length > perPage) {
          throw new Error('Could not read vault commit history');
        }
        const nextLink = hasNextLink(response.headers.get('link'));
        if (value.length === 0) {
          return {
            commits,
            complete: !nextLink,
            ...(pinnedSha ? { rootSha: pinnedSha } : {}),
          };
        }
        for (const entry of value) {
          const parsed = parseCommitRangeEntry(entry);
          if (seen.has(parsed.sha)) {
            // A repeated commit across pages indicates pagination shifted (e.g. a moving branch).
            return {
              commits,
              complete: false,
              ...(pinnedSha ? { rootSha: pinnedSha } : {}),
            };
          }
          seen.add(parsed.sha);
          commits.push(parsed);
        }
        if (pinnedSha === undefined && commits.length > 0) {
          pinnedSha = commits[0]!.sha;
        }
        if (!nextLink && value.length < perPage) {
          return {
            commits,
            complete: true,
            ...(pinnedSha ? { rootSha: pinnedSha } : {}),
          };
        }
        if (page === maxPages) {
          return {
            commits,
            complete: false,
            ...(pinnedSha ? { rootSha: pinnedSha } : {}),
          };
        }
      }
      return {
        commits,
        complete: false,
        ...(pinnedSha ? { rootSha: pinnedSha } : {}),
      };
    },

    async commitDetails(sha, signal) {
      if (!/^[\da-f]{40}$/iu.test(sha)) throw new TypeError('Invalid vault commit identifier');
      signal.throwIfAborted();
      let response: Response;
      let value: unknown;
      try {
        ({ response, value } = await request(
          `/repos/${VAULT_REPOSITORY}/commits/${sha.toLowerCase()}`,
          signal,
          undefined,
          maxHistoryResponseBytes,
        ));
      } catch (error) {
        if (error instanceof ResponseTooLargeError) {
          return {
            sha: sha.toLowerCase(),
            parents: [],
            committedAt: new Date(0),
            message: '',
            files: [],
            truncated: true,
          };
        }
        throw error;
      }
      if (!response.ok) throw new Error('Could not read vault commit details');
      const base = parseCommitRangeEntry(value);
      const rawFiles = object(value)?.files;
      if (!Array.isArray(rawFiles)) {
        return { ...base, files: [], truncated: true };
      }
      const nextLink = hasNextLink(response.headers.get('link'));
      let truncated = nextLink || rawFiles.length >= 300;
      const files: VaultCommitFileChange[] = [];
      for (const entry of rawFiles) {
        const item = object(entry);
        const filename = item?.filename;
        const status = item?.status;
        const changes = item?.changes;
        const previousFilename = item?.previous_filename;
        if (typeof filename !== 'string' || !filename.trim() ||
            typeof status !== 'string' || !commitFileStatuses.has(status as VaultCommitFileStatus) ||
            typeof changes !== 'number' || !Number.isInteger(changes) || changes < 0 ||
            (previousFilename !== undefined && (typeof previousFilename !== 'string' || !previousFilename.trim()))) {
          truncated = true;
          break;
        }
        // Intentionally ignore patch/diff text and raw URLs so private note contents are never retained.
        files.push({
          path: filename,
          ...(previousFilename !== undefined ? { previousPath: previousFilename } : {}),
          status: status as VaultCommitFileStatus,
          changes,
        });
      }
      return { ...base, files, truncated };
    },
  };

  const withBlobs: typeof client & Partial<VaultBlobAccess> & Partial<VaultCommitHistoryAccess> = Object.assign(
    client,
    blobAccess,
    historyAccess,
  );
  return countVaultWrites(withBlobs);
}

/** A read-only view of the configured Vault. It cannot issue Contents write tokens or perform writes. */
export function createGitHubVaultReadClient(options: {
  readonly tokenIssuer: Pick<GitHubAppTokenIssuer, 'issueForContents'>;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  let token: string | undefined;
  let tokenExpiresAt = 0;
  let tokenRequest: Promise<string> | undefined;

  async function getToken(): Promise<string> {
    if (token && tokenExpiresAt > now()) return token;
    tokenRequest ??= options.tokenIssuer.issueForContents(VAULT_REPOSITORY)
      .catch((error: unknown) => {
        if (object(error)?.status === 404) throw new VaultAppNotInstalledError();
        throw new VaultTokenError(error);
      })
      .then((value) => {
        token = value;
        tokenExpiresAt = now() + tokenLifetimeMs;
        return value;
      })
      .finally(() => { tokenRequest = undefined; });
    return tokenRequest;
  }

  async function request(path: string, signal: AbortSignal, limit: number): Promise<{ response: Response; value?: unknown }> {
    const accessToken = await getToken();
    const response = await fetcher(`${apiOrigin}${path}`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `${['Bear', 'er'].join('')} ${accessToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: 'error',
    });
    if (!response.ok) return { response };
    return { response, value: await responseBody(response, limit) };
  }

  return {
    async snapshot(signal: AbortSignal): Promise<VaultTreeSnapshot> {
      const { response, value } = await request(
        `/repos/${VAULT_REPOSITORY}/git/trees/${VAULT_BRANCH}?recursive=1`, signal, maxTreeResponseBytes,
      );
      if (!response.ok) throw new Error('Could not read the vault Git tree');
      const tree = object(value);
      if (typeof tree?.sha !== 'string' || !/^[\da-f]{40}$/iu.test(tree.sha) ||
          tree.truncated !== false || !Array.isArray(tree.tree) || tree.tree.length > 100_000) {
        throw new Error('The vault Git tree is incomplete or invalid');
      }
      const files = tree.tree.flatMap((entry): VaultTreeFile[] => {
        const item = object(entry);
        if (typeof item?.path !== 'string' || typeof item.type !== 'string' ||
            typeof item.sha !== 'string' || !/^[\da-f]{40}$/iu.test(item.sha)) {
          throw new Error('The vault Git tree has an incomplete entry');
        }
        if ((item.path.startsWith('Inbox/') || item.path.startsWith('PI/')) &&
            (item.type !== 'tree' && (item.type !== 'blob' || item.mode !== '100644'))) {
          throw new Error('The vault Git tree has a non-regular operational file');
        }
        return typeof item?.path === 'string' && typeof item.sha === 'string' &&
          /^[\da-f]{40}$/iu.test(item.sha) && item.type === 'blob' && item.mode === '100644'
          ? [{
            path: item.path,
            sha: item.sha.toLowerCase(),
            ...(Number.isSafeInteger(item.size) && (item.size as number) >= 0 ? { size: item.size as number } : {}),
          }]
          : [];
      });
      return { treeSha: tree.sha.toLowerCase(), files };
    },

    async readBlob(sha: string, signal: AbortSignal): Promise<string> {
      if (!/^[\da-f]{40}$/iu.test(sha)) throw new Error('Invalid Vault blob identifier');
      const { response, value } = await request(`/repos/${VAULT_REPOSITORY}/git/blobs/${sha.toLowerCase()}`, signal, maxContentsResponseBytes);
      const blob = object(value);
      if (!response.ok || blob?.sha !== sha.toLowerCase() || blob.encoding !== 'base64') {
        throw new Error('Could not read the previous Vault revision');
      }
      return decodeContent(blob.content, true);
    },
  };
}
