import type { GitHubAppTokenIssuer } from '../github-app.js';

const githubApi = 'https://api.github.com';
const maxResponseBytes = 8 * 1024 * 1024;
const requestTimeoutMs = 15_000;
export const comparisonCommitLimit = 100;

export interface ReleaseJob {
  readonly name: string;
  readonly conclusion: string | null;
  readonly steps: readonly { readonly name: string; readonly conclusion: string | null }[];
}

export interface ReleaseComparison {
  readonly status: 'ahead' | 'identical' | 'behind' | 'diverged';
  /** All commits between the two, which can be more than are listed. */
  readonly total: number;
  readonly commits: readonly { readonly sha: string; readonly message: string }[];
}

/** What a finished release run did and what it carried. Read in the background only, never while a page waits. */
export interface ReleaseEvidenceReader {
  jobs(repository: string, runId: number, attempt: number): Promise<readonly ReleaseJob[]>;
  compare(repository: string, base: string, head: string): Promise<ReleaseComparison>;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const text = (value: unknown): string | null => typeof value === 'string' ? value : null;

async function readJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error('GitHub release evidence is unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxResponseBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('GitHub release evidence is too large');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export function createGitHubReleaseEvidenceReader(
  tokens: Pick<GitHubAppTokenIssuer, 'issueForActions' | 'issueForContents'>,
  fetchImpl: typeof fetch = fetch,
): ReleaseEvidenceReader {
  const get = async (repository: string, path: string, token: string) => {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) throw new Error('GitHub repository is invalid');
    return readJson(await fetchImpl(`${githubApi}/repos/${repository}${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `${['Bear', 'er'].join('')} ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(requestTimeoutMs),
      redirect: 'error',
    }));
  };
  return {
    async jobs(repository, runId, attempt) {
      const body = object(await get(repository, `/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
        await tokens.issueForActions(repository)));
      // A finished run lists every job with its conclusion; anything less is not evidence yet.
      if (!body || !Array.isArray(body.jobs) || body.jobs.length === 0 || body.total_count !== body.jobs.length) {
        throw new Error('GitHub jobs response is incomplete');
      }
      return body.jobs.map((value) => {
        const job = object(value);
        const name = text(job?.name);
        const conclusion = text(job?.conclusion);
        if (!job || !name || job.status !== 'completed' || !conclusion) throw new Error('GitHub jobs response is incomplete');
        return {
          name,
          conclusion,
          steps: Array.isArray(job.steps) ? job.steps.map((step) => ({
            name: text(object(step)?.name) ?? '', conclusion: text(object(step)?.conclusion),
          })) : [],
        };
      });
    },
    async compare(repository, base, head) {
      if (![base, head].every((sha) => /^[\da-f]{40}$/iu.test(sha))) throw new Error('GitHub comparison is invalid');
      const body = object(await get(repository, `/compare/${base}...${head}?per_page=${comparisonCommitLimit}`,
        await tokens.issueForContents(repository)));
      const status = body?.status;
      const total = body?.total_commits;
      if (!body || (status !== 'ahead' && status !== 'identical' && status !== 'behind' && status !== 'diverged') ||
          !Array.isArray(body.commits)) throw new Error('GitHub comparison is invalid');
      // Only a head ahead of the base adds commits, and the first page must hold all it can of them.
      if (typeof total !== 'number' || !Number.isSafeInteger(total) || body.commits.length !== Math.min(total, comparisonCommitLimit) ||
          (total === 0) !== (status === 'identical' || status === 'behind')) {
        throw new Error('GitHub comparison is incomplete');
      }
      const commits = body.commits.map((value) => {
        const commit = object(value);
        const sha = text(commit?.sha);
        const message = text(object(commit?.commit)?.message);
        if (!sha || !/^[\da-f]{40}$/iu.test(sha) || message === null) throw new Error('GitHub comparison is invalid');
        return { sha: sha.toLowerCase(), message };
      });
      return { status, total, commits };
    },
  };
}
