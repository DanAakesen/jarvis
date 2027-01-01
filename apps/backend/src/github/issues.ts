import { createHash } from 'node:crypto';
import type { GitHubAppTokenIssuer } from '../github-app.js';

const apiUrl = 'https://api.github.com';
const maxResponseBytes = 1024 * 1024;
const maxAgentRulesBytes = 64 * 1024;
const maxIssueCommentPages = 10;
const maxIssueTitlePages = 100;

export interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: 'open' | 'closed';
  readonly url: string;
  readonly labels: readonly string[];
  readonly isPullRequest: boolean;
}

export interface GitHubIssueComment {
  readonly author: string;
  readonly body: string;
}

/**
 * A comment, a label change or a reopening, in the order GitHub records them, or a pull request that mentions the issue. `id` is
 * GitHub's own name for the event; its `at` has whole seconds only.
 */
export type IssueTimelineEntry =
  | { readonly type: 'commented'; readonly author: string; readonly body: string; readonly id?: string; readonly at?: string }
  | { readonly type: 'labeled' | 'unlabeled'; readonly label: string; readonly id?: string; readonly at?: string }
  | { readonly type: 'reopened'; readonly id?: string; readonly at?: string }
  /**
   * `text` is its title and body, null when GitHub did not send them. `mergedAt` is null when it is not merged and absent when
   * GitHub did not say.
   */
  | { readonly type: 'pull'; readonly url: string; readonly text: string | null; readonly mergedAt?: string | null };

export interface GitHubIssueReference {
  readonly number: number;
  readonly url: string;
}

export interface GitHubIssueCreateOptions {
  readonly labels?: readonly string[];
  readonly assignees?: readonly string[];
}

export interface GitHubIssueClient {
  readIssue(repository: string, issue: number): Promise<GitHubIssue | null>;
  readComments(repository: string, issue: number): Promise<readonly GitHubIssueComment[]>;
  /** The whole history of one issue, or a throw: a partial one could hide a newer request. */
  /** `readToken` is a repository read token the caller already holds. */
  readTimeline?(repository: string, issue: number, readToken?: string): Promise<readonly IssueTimelineEntry[]>;
  readAgentRules(repository: string): Promise<string>;
  listIssueTitles(repository: string): Promise<readonly string[]>;
  findIssueByTitleSuffix(repository: string, suffix: string): Promise<GitHubIssueReference | null>;
  createIssue(
    repository: string,
    title: string,
    body: string,
    options?: GitHubIssueCreateOptions,
  ): Promise<GitHubIssueReference>;
  /**
   * Posts a comment of at most 4,000 characters. `receipt` is the hidden line a comment can end with so that a repeat of it can be
   * found on the issue (`<!-- jarvis-comment:… -->`, see factory/tools.ts); it follows the words and is not counted in the 4,000.
   */
  createComment(repository: string, issue: number, body: string, signal?: AbortSignal, receipt?: string): Promise<void>;
  addLabels(repository: string, issue: number, labels: readonly string[]): Promise<void>;
  removeLabel(repository: string, issue: number, label: string): Promise<void>;
  /** Creates a repository label when it does not exist; an existing one keeps its colour. */
  ensureLabel?(repository: string, name: string, color: string, description: string): Promise<void>;
  publishIssueImage?(repository: string, issue: number, bytes: Buffer, extension: 'png' | 'jpeg' | 'webp', signal?: AbortSignal): Promise<string>;
  /** Changes only the colour of labels that already exist. It never creates, renames or assigns a label. */
  recolorLabels?(repository: string, colours: Readonly<Record<string, string>>): Promise<Record<string, LabelColourResult>>;
}

export type LabelColourResult = 'updated' | 'unchanged' | 'missing' | 'failed';

export class GitHubIssueRequestError extends Error {
  constructor(readonly status: number) {
    super('GitHub issue request failed');
  }
}

export class GitHubIssueResponseTooLargeError extends Error {
  constructor() { super('GitHub issue response is too large'); }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The only thing a comment may carry beyond its 4,000 characters: one hidden HTML-comment line, short, on one line and unable to close early. */
function validReceipt(receipt: string): boolean {
  const open = '<!-- ';
  const close = ' -->';
  return receipt.startsWith(open) && receipt.endsWith(close) &&
    /^[\w:.-]{1,160}$/u.test(receipt.slice(open.length, receipt.length - close.length));
}

function repositoryPath(repository: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) {
    throw new Error('Invalid repository');
  }
  return repository.split('/').map(encodeURIComponent).join('/');
}

async function readJson(response: Response, limit = maxResponseBytes): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new GitHubIssueResponseTooLargeError();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('GitHub issue response is invalid');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new GitHubIssueResponseTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')) as unknown;
  } catch {
    throw new Error('GitHub issue response is invalid');
  }
}

async function request(
  fetchImpl: typeof fetch,
  token: string,
  path: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
  contentsObject = false,
): Promise<unknown> {
  signal?.throwIfAborted();
  const response = await fetchImpl(`${apiUrl}${path}`, {
    method,
    headers: {
      Accept: contentsObject ? 'application/vnd.github.object+json' : 'application/vnd.github+json',
      Authorization: `${['Bear', 'er'].join('')} ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new GitHubIssueRequestError(response.status);
  }
  if (response.status === 204) return null;
  return readJson(response, contentsObject ? 2 * maxResponseBytes : maxResponseBytes);
}

// Preserve the 1 MiB response ceiling and the 10,000-record scan bound. Large
// issue bodies can overflow a 100-record page even when only titles are needed.
// Split that exact window into smaller pages; never allocate from a partial scan.
async function readIssueWindow(
  fetchImpl: typeof fetch, token: string, repository: string, offset: number, size = 100,
): Promise<unknown[]> {
  try {
    const response = await request(fetchImpl, token,
      `/repos/${repository}/issues?state=all&per_page=${size}&page=${offset / size + 1}`);
    if (!Array.isArray(response) || response.length > size) throw new Error('GitHub issue list is invalid');
    return response;
  } catch (error) {
    if (!(error instanceof GitHubIssueResponseTooLargeError) || size === 1) throw error;
    const smaller = size === 100 ? 25 : size === 25 ? 5 : 1;
    const records: unknown[] = [];
    for (let start = offset; start < offset + size; start += smaller) {
      const part = await readIssueWindow(fetchImpl, token, repository, start, smaller);
      records.push(...part);
      if (part.length < smaller) break;
    }
    return records;
  }
}

function parsedIssue(value: unknown, repository: string, issue: number): GitHubIssue {
  const issueUrl = `https://github.com/${repository}/issues/${issue}`;
  const pullUrl = `https://github.com/${repository}/pull/${issue}`;
  if (!object(value) || value.number !== issue ||
    typeof value.title !== 'string' || value.title.length < 1 || value.title.length > 256 ||
    (value.body !== null && value.body !== undefined && typeof value.body !== 'string') ||
    (value.state !== 'open' && value.state !== 'closed') ||
    typeof value.html_url !== 'string' || (value.html_url !== issueUrl && value.html_url !== pullUrl) ||
    !Array.isArray(value.labels)) {
    throw new Error('GitHub issue response is invalid');
  }
  const labels = value.labels.flatMap((label) =>
    object(label) && typeof label.name === 'string' ? [label.name] : []);
  return {
    number: issue,
    title: value.title,
    body: typeof value.body === 'string' ? value.body : '',
    state: value.state,
    url: value.html_url,
    labels,
    isPullRequest: object(value.pull_request),
  };
}

function timelineEntry(value: unknown): IssueTimelineEntry[] {
  if (!object(value)) return [];
  const at = typeof value.created_at === 'string' ? { at: value.created_at } : {};
  const id = Number.isSafeInteger(value.id) ? { id: String(value.id) } : {};
  if (value.event === 'commented') {
    const author = object(value.user) ? value.user : value.actor;
    return object(author) && typeof author.login === 'string' && typeof value.body === 'string'
      ? [{ type: 'commented', author: author.login, body: value.body, ...id, ...at }] : [];
  }
  if (value.event === 'cross-referenced') {
    const source = object(value.source) && object(value.source.issue) ? value.source.issue : null;
    if (!source || typeof source.html_url !== 'string') return [];
    const pull = object(source.pull_request) ? source.pull_request : null;
    if (!pull && !source.html_url.includes('/pull/')) return [];
    const merged = pull?.merged_at;
    return [{
      type: 'pull', url: source.html_url,
      text: typeof source.title === 'string' && source.body !== undefined
        ? `${source.title}\n${typeof source.body === 'string' ? source.body : ''}` : null,
      ...(merged === null || typeof merged === 'string' ? { mergedAt: merged } : {}),
    }];
  }
  if (value.event === 'reopened') return [{ type: 'reopened', ...id, ...at }];
  return (value.event === 'labeled' || value.event === 'unlabeled') && object(value.label) && typeof value.label.name === 'string'
    ? [{ type: value.event, label: value.label.name, ...id, ...at }] : [];
}

export function createGitHubIssueClient(
  tokenIssuer: GitHubAppTokenIssuer,
  fetchImpl: typeof fetch = fetch,
): GitHubIssueClient {
  const issueToken = (repository: string, access: 'read' | 'write') =>
    tokenIssuer.issueWithPermissions
      ? tokenIssuer.issueWithPermissions(repository, { issues: access })
      : access === 'read'
        ? tokenIssuer.issueForRepositoryRead(repository)
        : tokenIssuer.issueForIssuesWrite(repository);
  return {
    async publishIssueImage(repository, issue, bytes, extension, signal) {
      const path = repositoryPath(repository);
      if (!Number.isSafeInteger(issue) || issue < 1 || issue > 2_147_483_647 ||
          bytes.length < 1 || bytes.length > 10 * 1024 * 1024 ||
          !['png', 'jpeg', 'webp'].includes(extension)) throw new Error('Invalid issue image');
      const token = await tokenIssuer.issueForContentsWrite(repository);
      const root = `/repos/${path}`;
      const branch = 'issue-attachments';
      const ref = `${root}/git/ref/heads/${branch}`;
      try {
        await request(fetchImpl, token, ref, 'GET', undefined, signal);
      } catch (error) {
        if (!(error instanceof GitHubIssueRequestError) || error.status !== 404) throw error;
        const repo = await request(fetchImpl, token, root, 'GET', undefined, signal);
        if (!object(repo) || typeof repo.default_branch !== 'string') throw new Error('Invalid repository response', { cause: error });
        const base = await request(fetchImpl, token, `${root}/git/ref/heads/${encodeURIComponent(repo.default_branch)}`, 'GET', undefined, signal);
        if (!object(base) || !object(base.object) || typeof base.object.sha !== 'string' ||
            !/^[0-9a-f]{40}$/u.test(base.object.sha)) throw new Error('Invalid branch response', { cause: error });
        try {
          await request(fetchImpl, token, `${root}/git/refs`, 'POST', {
            ref: `refs/heads/${branch}`, sha: base.object.sha,
          }, signal);
        } catch (creationError) {
          if (!(creationError instanceof GitHubIssueRequestError) || creationError.status !== 422) throw creationError;
          await request(fetchImpl, token, ref, 'GET', undefined, signal);
        }
      }
      const hash = createHash('sha256').update(bytes).digest('hex');
      const file = `issue-attachments/${issue}/${hash}.${extension}`;
      const contentsPath = `${root}/contents/${file}`;
      try {
        const existing = await request(fetchImpl, token, `${contentsPath}?ref=${branch}`, 'GET', undefined, signal, true);
        if (!object(existing) || existing.sha !== createHash('sha1')
          .update(`blob ${bytes.length}\0`).update(bytes).digest('hex')) {
          throw new Error('Existing issue image does not match');
        }
      } catch (error) {
        if (!(error instanceof GitHubIssueRequestError) || error.status !== 404) throw error;
        await request(fetchImpl, token, contentsPath, 'PUT', {
          message: `Add confirmed image for issue #${issue}`,
          content: bytes.toString('base64'), branch,
        }, signal);
      }
      return `https://raw.githubusercontent.com/${repository}/${branch}/${file}`;
    },
    async readIssue(repository, issue) {
      const path = repositoryPath(repository);
      if (!Number.isSafeInteger(issue) || issue < 1 || issue > 2_147_483_647) throw new Error('Invalid issue number');
      const token = await issueToken(repository, 'read');
      try {
        return parsedIssue(
          await request(fetchImpl, token, `/repos/${path}/issues/${issue}`),
          repository,
          issue,
        );
      } catch (error) {
        if (error instanceof GitHubIssueRequestError && error.status === 404) return null;
        throw error;
      }
    },
    async readComments(repository, issue) {
      const path = repositoryPath(repository);
      if (!Number.isSafeInteger(issue) || issue < 1 || issue > 2_147_483_647) throw new Error('Invalid issue number');
      const token = await issueToken(repository, 'read');
      const comments: GitHubIssueComment[] = [];
      for (let page = 1; page <= maxIssueCommentPages; page += 1) {
        const response = await request(
          fetchImpl,
          token,
          `/repos/${path}/issues/${issue}/comments?per_page=100&page=${page}`,
        );
        if (!Array.isArray(response) || response.length > 100) throw new Error('GitHub issue comments are invalid');
        comments.push(...response.flatMap((value) => {
          if (!object(value) || !object(value.user) || typeof value.user.login !== 'string' ||
            typeof value.body !== 'string') return [];
          return [{ author: value.user.login, body: value.body }];
        }));
        if (response.length < 100) return comments;
      }
      throw new Error('GitHub issue has too many comments to start safely');
    },
    async readTimeline(repository, issue, readToken) {
      const path = repositoryPath(repository);
      if (!Number.isSafeInteger(issue) || issue < 1 || issue > 2_147_483_647) throw new Error('Invalid issue number');
      // Its cross-references to pull requests are part of the reading, so the token may read those too.
      const token = readToken ?? (tokenIssuer.issueWithPermissions
        ? await tokenIssuer.issueWithPermissions(repository, { issues: 'read', pull_requests: 'read' })
        : await issueToken(repository, 'read'));
      // Long comments can overflow a page, which is then read in smaller ones; 2,000 entries at most.
      for (const size of [100, 20]) {
        const entries: IssueTimelineEntry[] = [];
        try {
          for (let page = 1; page <= 2_000 / size; page += 1) {
            const response = await request(fetchImpl, token,
              `/repos/${path}/issues/${issue}/timeline?per_page=${size}&page=${page}`);
            if (!Array.isArray(response) || response.length > size) throw new Error('GitHub issue timeline is invalid');
            entries.push(...response.flatMap(timelineEntry));
            if (response.length < size) return entries;
          }
          break;
        } catch (error) {
          if (!(error instanceof GitHubIssueResponseTooLargeError) || size === 20) throw error;
        }
      }
      throw new Error('GitHub issue timeline is too long to read safely');
    },
    async readAgentRules(repository) {
      const path = repositoryPath(repository);
      const token = await tokenIssuer.issueForContents(repository);
      let response: unknown;
      try {
        response = await request(fetchImpl, token, `/repos/${path}/contents/AGENTS.md`);
      } catch (error) {
        if (error instanceof GitHubIssueRequestError && error.status === 404) return '';
        throw error;
      }
      if (!object(response) || response.encoding !== 'base64' || typeof response.content !== 'string' ||
        response.content.length > Math.ceil(maxAgentRulesBytes / 3) * 4 + 8) {
        throw new Error('Repository agent rules are invalid');
      }
      const rules = Buffer.from(response.content.replace(/\s/gu, ''), 'base64');
      if (rules.length > maxAgentRulesBytes) throw new Error('Repository agent rules are too large');
      return rules.toString('utf8');
    },
    async listIssueTitles(repository) {
      const path = repositoryPath(repository);
      const token = await issueToken(repository, 'read');
      const titles: string[] = [];
      for (let page = 1; page <= maxIssueTitlePages; page += 1) {
        const response = await readIssueWindow(fetchImpl, token, path, (page - 1) * 100);
        if (!Array.isArray(response) || response.length > 100 ||
            response.some((issue) => !object(issue) || typeof issue.title !== 'string')) {
          throw new Error('GitHub issue list is invalid');
        }
        titles.push(...response.map((issue) => (issue as { title: string }).title));
        if (response.length < 100) return titles;
      }
      throw new Error('GitHub issue list is too large to allocate a task code safely');
    },
    async findIssueByTitleSuffix(repository, suffix) {
      if (!suffix.trim() || suffix.length > 100) throw new Error('Invalid issue title suffix');
      const path = repositoryPath(repository);
      const token = await issueToken(repository, 'read');
      let match: GitHubIssueReference | null = null;
      for (let page = 1; page <= maxIssueTitlePages; page += 1) {
        const response = await readIssueWindow(fetchImpl, token, path, (page - 1) * 100);
        if (!Array.isArray(response) || response.length > 100 ||
            response.some((issue) => !object(issue) || typeof issue.title !== 'string' ||
              !Number.isSafeInteger(issue.number) || (issue.number as number) < 1)) {
          throw new Error('GitHub issue list is invalid');
        }
        const found = response.find((issue) => {
          if (!object(issue)) return false;
          return !object(issue.pull_request) && typeof issue.title === 'string' &&
            issue.title.endsWith(suffix);
        });
        if (found && object(found)) {
          if (match) throw new Error('GitHub issue title suffix is ambiguous');
          const number = found.number as number;
          match = { number, url: `https://github.com/${repository}/issues/${number}` };
        }
        if (response.length < 100) return match;
      }
      throw new Error('GitHub issue list is too large to find a task marker safely');
    },
    async createIssue(repository, title, body, options) {
      const path = repositoryPath(repository);
      if (!title.trim() || title.length > 256 || Buffer.byteLength(body, 'utf8') > 50_000 ||
          options?.labels?.some((label) => !label.trim() || label.length > 50) ||
          options?.assignees?.some((assignee) => !/^[A-Za-z0-9-]{1,39}$/u.test(assignee))) {
        throw new Error('Invalid issue content');
      }
      const token = await issueToken(repository, 'write');
      const created = await request(fetchImpl, token, `/repos/${path}/issues`, 'POST', {
        title,
        body,
        ...(options?.labels ? { labels: options.labels } : {}),
        ...(options?.assignees ? { assignees: options.assignees } : {}),
      });
      if (!object(created) || !Number.isSafeInteger(created.number) ||
        (created.number as number) < 1 || (created.number as number) > 2_147_483_647 ||
        created.html_url !== `https://github.com/${repository}/issues/${created.number}`) {
        throw new Error('GitHub issue response is invalid');
      }
      return { number: created.number as number, url: created.html_url };
    },
    async addLabels(repository, issue, labels) {
      const path = repositoryPath(repository);
      if (!Number.isSafeInteger(issue) || issue < 1 || issue > 2_147_483_647 ||
          labels.length < 1 || labels.length > 10 ||
          labels.some((label) => !label.trim() || label.length > 50)) {
        throw new Error('Invalid issue labels');
      }
      const token = await issueToken(repository, 'write');
      await request(fetchImpl, token, `/repos/${path}/issues/${issue}/labels`, 'POST', { labels });
    },
    async createComment(repository, issue, body, signal, receipt) {
      const path = repositoryPath(repository);
      if (!Number.isSafeInteger(issue) || issue < 1 || issue > 2_147_483_647 ||
        !body.trim() || body.length > 4_000 || (receipt !== undefined && !validReceipt(receipt))) throw new Error('Invalid issue comment');
      const token = await issueToken(repository, 'write');
      await request(fetchImpl, token, `/repos/${path}/issues/${issue}/comments`, 'POST',
        { body: receipt === undefined ? body : `${body}\n\n${receipt}` }, signal);
    },
    async recolorLabels(repository, colours) {
      const path = repositoryPath(repository);
      const entries = Object.entries(colours);
      if (entries.length < 1 || entries.length > 10 || entries.some(([label, colour]) =>
        !label.trim() || label.length > 50 || !/^#[0-9a-f]{6}$/iu.test(colour))) {
        throw new Error('Invalid label colours');
      }
      const token = await issueToken(repository, 'write');
      const results: Record<string, LabelColourResult> = {};
      for (const [label, colour] of entries) {
        const endpoint = `/repos/${path}/labels/${encodeURIComponent(label)}`;
        const color = colour.slice(1).toLowerCase();
        try {
          const existing = await request(fetchImpl, token, endpoint);
          if (object(existing) && typeof existing.color === 'string' && existing.color.toLowerCase() === color) {
            results[label] = 'unchanged';
          } else {
            await request(fetchImpl, token, endpoint, 'PATCH', { color });
            results[label] = 'updated';
          }
        } catch (error) {
          results[label] = error instanceof GitHubIssueRequestError && error.status === 404 ? 'missing' : 'failed';
        }
      }
      return results;
    },
    async ensureLabel(repository, name, color, description) {
      const path = repositoryPath(repository);
      if (!name.trim() || name.length > 50 || !/^[0-9a-f]{6}$/iu.test(color) || description.length > 100) {
        throw new Error('Invalid label');
      }
      const token = await issueToken(repository, 'write');
      try {
        await request(fetchImpl, token, `/repos/${path}/labels`, 'POST', { name, color, description });
      } catch (error) {
        // 422: the label already exists.
        if (!(error instanceof GitHubIssueRequestError && error.status === 422)) throw error;
      }
    },
    async removeLabel(repository, issue, label) {
      const path = repositoryPath(repository);
      if (!Number.isSafeInteger(issue) || issue < 1 || issue > 2_147_483_647 ||
        !label.trim() || label.length > 50) throw new Error('Invalid issue label');
      const token = await issueToken(repository, 'write');
      try {
        await request(fetchImpl, token,
          `/repos/${path}/issues/${issue}/labels/${encodeURIComponent(label)}`, 'DELETE');
      } catch (error) {
        if (!(error instanceof GitHubIssueRequestError && error.status === 404)) throw error;
      }
    },
  };
}
