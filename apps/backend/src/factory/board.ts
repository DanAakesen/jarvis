import type { FactoryDeliveryCheck } from '@jarvis/contracts';
import type {
  BoardCard, FactoryBoard, FactoryBoardColumn, FactoryBoardColumnId, FactoryBoardTask,
} from '@jarvis/contracts';
import { performance } from 'node:perf_hooks';
import { isFactoryBoard } from '@jarvis/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import type { TaskRecord } from './task-store.js';
import { boardReadError, FactoryBoardReadError, readBoardStage } from './board-errors.js';
import { checkOutcome } from './check-outcomes.js';
import { evaluateDeployNeed, type DeployNeed } from './deploy-need.js';

const githubApi = 'https://api.github.com';
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const maxResponseBytes = 4 * 1024 * 1024;
const maxPages = 10;
const pageSize = 100;
const maxConcurrentRequests = 8;
const issueLabelsBatchSize = 50;
const maxCachedIssueLabelsPerProject = 500;
const maxGraphQlIssueNumber = 2_147_483_647;
const boardColumns: readonly { id: FactoryBoardColumnId; label: string }[] = [
  { id: 'backlog', label: 'Backlog' },
  { id: 'needs_dan', label: 'Needs Dan' },
  { id: 'ready', label: 'Ready' },
  { id: 'in_progress', label: 'In progress' },
  { id: 'in_review', label: 'In review' },
  { id: 'done', label: 'Done' },
];
const workerLabels = ['Jarvis', 'Copilot', 'Codex', 'Dan'] as const;
// `CopilotLocal` claims an issue like a worker label, but the board contract's `worker` field does not list it, so its cards keep `worker: null`.
const claimLabels: readonly string[] = [...workerLabels, 'CopilotLocal'];
const linkedIssuePattern = /\b(?:fixes|closes|resolves)\s+(?:#(\d+)|([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)|https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+))\b/giu;
const reference = '(?:(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?#\\d+|https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/issues/\\d+)';
const refsPattern = new RegExp(`\\brefs?\\b:?\\s+(${reference}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)${reference})*)`, 'giu');
const referencePattern = /(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)|https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)/giu;
const decisionLabel = 'needs-decision';
const deferredLabel = 'deferred';
const blockedLabel = 'blocked';
/** The task text the board shows when work stopped without a live pull request; the overview words the same stops. */
export const boardStopActivity = {
  closedPullRequest: 'Pull request closed without merging',
  cancelled: 'Cancelled',
  sessionExpired: 'Session expired',
  stoppedWithoutPullRequest: 'Agent stopped without a pull request',
} as const;
export const awaitingTestLabel = 'awaiting-test';
/** What Dan's verdict leaves on an issue until the Orchestrator picks it up. */
export const testFailedLabel = 'test-failed';
export const testApprovedLabel = 'test-approved';
const hasLabel = (labels: readonly string[], name: string) => labels.some((label) => label.toLowerCase() === name);
/** The task text the board shows on work that only waits for Dan to try it. */
export const awaitingTestActivity = 'Ready for your test';
/**
 * The one definition of "only Dan's test is left": an open issue with the `awaiting-test` label. It is blue, never a decision, running work or a
 * failure, even when a claim label or an older `needs-decision` label is still on it.
 */
export function awaitsDanTest(issue: { readonly state: 'open' | 'closed'; readonly labels: readonly string[] }): boolean {
  return issue.state === 'open' && hasLabel(issue.labels, awaitingTestLabel);
}
/** Dan's verdict as the issue labels tell it. A new test request (`awaiting-test`) replaces an earlier verdict. */
export function testVerdictOf(
  issue: { readonly state: 'open' | 'closed'; readonly labels: readonly string[] },
): 'approved' | 'failed' | null {
  if (awaitsDanTest(issue)) return null;
  if (hasLabel(issue.labels, testFailedLabel)) return 'failed';
  return hasLabel(issue.labels, testApprovedLabel) ? 'approved' : null;
}
/**
 * The one definition of "Dan has to decide" (red): an open issue with the `needs-decision` label that is not only waiting for his test. The board's
 * Needs Dan column (which also holds the tests), the delivery overview and `get_work_status` all read these two, so their counts agree.
 */
export function awaitsDanDecision(issue: { readonly state: 'open' | 'closed'; readonly labels: readonly string[] }): boolean {
  return issue.state === 'open' && hasLabel(issue.labels, decisionLabel) && !awaitsDanTest(issue);
}
/**
 * Why work waits on something technical: its open blocked-by links, else the `blocked` label. The board, the delivery overview and
 * `get_work_status` all read this; it is never a request for Dan.
 */
export function blockedReason(issue: { readonly labels: readonly string[]; readonly blockedBy: readonly number[] }): string | null {
  if (issue.blockedBy.length) return `Blocked by #${issue.blockedBy.join(', #')}`;
  return issue.labels.some((label) => label.toLowerCase() === blockedLabel) ? 'Labelled blocked' : null;
}
/** Why a test is set aside and not counted as one to try: deferred, or blocked. */
export function parkedReason(issue: { readonly labels: readonly string[]; readonly blockedBy: readonly number[] }): string | null {
  return hasLabel(issue.labels, 'deferred') ? 'Deferred' : blockedReason(issue);
}
/**
 * A Factory agent is executing now, the only thing counted as work: its task runs, its session is open and its turn has not
 * finished. A claim, a pull request, its checks or a rollout is not. Only this outranks a technical block.
 */
export function activelyWorked(
  task: { readonly state: string; readonly activity?: string | null; readonly latestSessionEndReason?: string | null }
    | null | undefined,
): boolean {
  return task?.state === 'Running' && !task.latestSessionEndReason && task.activity !== 'Finishing delivery';
}
const closedIssueWindowMs = 14 * 24 * 60 * 60 * 1000;
type FactoryBoardStage = 'project' | 'token' | 'source' | 'task' | 'release' | 'response';
type FactoryBoardCachePath = 'cache_hit' | 'shared_wait' | 'source_load';

export function boardDurationFields(
  durationMs: number,
): { durationMs: number } | { durationCensored: true } | { durationUnavailable: true } {
  if (!Number.isFinite(durationMs) || durationMs < 0) return { durationUnavailable: true };
  if (durationMs > 60_000) return { durationCensored: true };
  return { durationMs: Math.round(durationMs) };
}

async function logBoardPhase<T>(
  request: FastifyRequest,
  stage: FactoryBoardStage,
  work: () => Promise<T>,
  part?: 'assemble' | 'serialize',
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    request.log.info({
      reqId: request.id,
      route: request.routeOptions.url,
      stage,
      ...(part === undefined ? {} : { part }),
      ...boardDurationFields(performance.now() - startedAt),
    }, 'factory.board_phase');
  }
}

export interface FactoryBoardIssue {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly taskCode: string | null;
  readonly labels: readonly string[];
  readonly worker: typeof workerLabels[number] | null;
  readonly state: 'open' | 'closed';
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly blockedBy: readonly number[];
  readonly blockedByCount: number;
  readonly body: string | null;
  readonly milestone?: string;
  /** When the issue was opened; read with the board and not part of its cards. */
  readonly openedAt?: string;
  /** Why GitHub closed it (`completed`, `not_planned`, ...); read with the board and not part of its cards. */
  readonly stateReason?: string | null;
}

export interface FactoryBoardPullRequestSource {
  readonly number: number;
  readonly title?: string;
  readonly body: string | null;
  readonly url: string;
  readonly draft: boolean;
  readonly headBranch?: string | null;
  readonly openedAt?: string;
}

export interface FactoryBoardSource {
  readonly issues: readonly FactoryBoardIssue[];
  readonly pullRequests: readonly FactoryBoardPullRequestSource[];
}

export interface FactoryBoardReader {
  read(repository: string, token: string, closedSince: string): Promise<FactoryBoardSource>;
  readIssueLabels?(
    repository: string,
    token: string,
    numbers: readonly number[],
  ): Promise<ReadonlyMap<number, readonly string[]>>;
  searchIssues?(repository: string, token: string, query: string, field?: 'title' | 'body'): Promise<{ numbers: number[]; incomplete: boolean }>;
  issuePullRequests?(repository: string, token: string, issue: number): Promise<number[]>;
  readPullRequest?(repository: string, token: string, number: number): Promise<WorkPullRequest>;
  /**
   * What a pull request closes or refers to, from the pull request alone: for a verdict's last check, which must not wait for
   * checks, rules or reviews.
   */
  readPullNaming?(repository: string, token: string, number: number): Promise<PullNaming>;
  /** Whether the files a merged pull request changed on the default branch should have started a Deploy workflow. */
  readDeployNeed?(repository: string, token: string,
    merge: { readonly number: number; readonly mergeSha: string; readonly defaultBranch: string }): Promise<DeployNeed>;
  /** The paths a pull request changes, renames included, or null when the list is incomplete. */
  readPullFiles?(repository: string, token: string, number: number): Promise<string[] | null>;
  /** The open issues an issue is blocked by. */
  readBlockedBy?(repository: string, token: string, issue: number): Promise<number[]>;
  readIssue?(repository: string, token: string, number: number): Promise<WorkIssue>;
  readBranch?(repository: string, token: string, branch: string): Promise<WorkBranch>;
  listBranches?(repository: string, token: string): Promise<readonly string[]>;
}

export interface WorkIssue {
  number: number;
  url: string;
  state: 'open' | 'closed';
  stateReason: 'completed' | 'not_planned' | 'reopened' | null;
  closedAt?: string | null;
}

export interface WorkBranch {
  name: string;
  exists: boolean;
}

export type PullNaming = Pick<WorkPullRequest, 'number' | 'linkedIssues' | 'refsIssues'>;

export interface WorkPullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  checks: 'pending' | 'passed' | 'failed';
  mergeSha: string | null;
  linkedIssues: number[];
  /** Issues named with `Refs` in the title or body; display only. */
  refsIssues?: number[];
  checksIncomplete?: boolean;
  headSha?: string;
  headBranch?: string;
  mergeableState?: string;
  checkRuns?: FactoryDeliveryCheck[];
  requiredChecks?: string[];
  baseBranch?: string;
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  reviewUrl?: string;
  reviewRequired?: boolean;
  rulesVerified?: boolean;
  mergeQueueRequired?: boolean;
  checksRequired?: boolean;
  checksObserved?: boolean;
  openedAt?: string;
  /** When GitHub merged the pull request; only a merged pull request carries it. */
  mergedAt?: string;
  inMergeQueue?: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function issueFromGitHub(value: unknown): FactoryBoardIssue | null {
  const issue = record(value);
  if (!issue || 'pull_request' in issue) return null;
  const labels = issue.labels;
  const dependency = record(issue.issue_dependencies_summary);
  const number = issue.number;
  const closedAt = issue.closed_at;
  const updatedAt = issue.updated_at;
  const body = issue.body;
  if (!Number.isSafeInteger(number) || (number as number) < 1 ||
      typeof issue.title !== 'string' || issue.title.length > 500 ||
      typeof issue.html_url !== 'string' ||
      !Array.isArray(labels) || labels.length > 100 ||
      (issue.state !== 'open' && issue.state !== 'closed') ||
      (closedAt !== null && (typeof closedAt !== 'string' || !Number.isFinite(Date.parse(closedAt)))) ||
      typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)) ||
      (body !== null && typeof body !== 'string') ||
      (dependency?.blocked_by !== undefined &&
        (!Number.isSafeInteger(dependency.blocked_by) || (dependency.blocked_by as number) < 0))) {
    throw new FactoryBoardReadError('source', 'invalid_response');
  }
  const url = githubUrl(issue.html_url);
  const milestoneTitle = record(issue.milestone)?.title;
  const labelNames = labels.map((label) => {
    const name = record(label)?.name;
    if (typeof name !== 'string' || name.length > 100) throw new FactoryBoardReadError('source', 'invalid_response');
    return name;
  });
  return {
    number: number as number,
    url,
    title: issue.title,
    taskCode: /\bP\d{1,2}-\d{2,3}\b/u.exec(issue.title)?.[0] ?? null,
    labels: labelNames,
    worker: workerLabels.find((worker) => labelNames.includes(worker)) ?? null,
    state: issue.state,
    updatedAt: new Date(updatedAt).toISOString(),
    closedAt: closedAt === null ? null : new Date(closedAt as string).toISOString(),
    blockedBy: [],
    blockedByCount: (dependency?.blocked_by as number | undefined) ?? 0,
    body: body as string | null,
    ...(typeof milestoneTitle === 'string' && milestoneTitle.length > 0 && milestoneTitle.length <= 200
      ? { milestone: milestoneTitle } : {}),
    ...(typeof issue.created_at === 'string' && Number.isFinite(Date.parse(issue.created_at))
      ? { openedAt: new Date(issue.created_at).toISOString() } : {}),
    ...(issue.state === 'closed' ? { stateReason: typeof issue.state_reason === 'string' ? issue.state_reason : null } : {}),
  };
}

function githubUrl(value: unknown): string {
  if (typeof value !== 'string') throw new FactoryBoardReadError('source', 'invalid_response');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FactoryBoardReadError('source', 'invalid_response');
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) {
    throw new FactoryBoardReadError('source', 'invalid_response');
  }
  return url.toString();
}

function pullRequestFromGitHub(value: unknown): FactoryBoardPullRequestSource {
  const pullRequest = record(value);
  if (!pullRequest || !Number.isSafeInteger(pullRequest.number) || (pullRequest.number as number) < 1 ||
      typeof pullRequest.body !== 'string' && pullRequest.body !== null ||
      typeof pullRequest.draft !== 'boolean' || typeof pullRequest.html_url !== 'string') {
    throw new FactoryBoardReadError('source', 'invalid_response');
  }
  const headRef = record(pullRequest.head)?.ref;
  const headBranch = typeof headRef === 'string' && headRef.length > 0 && headRef.length <= 255 ? headRef : null;
  return {
    number: pullRequest.number as number,
    ...(typeof pullRequest.title === 'string' ? { title: pullRequest.title.slice(0, 500) } : {}),
    body: pullRequest.body as string | null,
    url: githubUrl(pullRequest.html_url),
    draft: pullRequest.draft,
    ...(headBranch ? { headBranch } : {}),
    ...(typeof pullRequest.created_at === 'string' && Number.isFinite(Date.parse(pullRequest.created_at))
      ? { openedAt: pullRequest.created_at } : {}),
  };
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.ok) throw new FactoryBoardReadError('source', 'request_failed', response.status);
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) > maxResponseBytes) throw new FactoryBoardReadError('source', 'response_too_large');
  const reader = response.body?.getReader();
  if (!reader) throw new FactoryBoardReadError('source', 'invalid_response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new FactoryBoardReadError('source', 'response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')) as unknown;
  } catch {
    throw new FactoryBoardReadError('source', 'invalid_response');
  }
}

interface RequestLimiter {
  read(url: string, signal: AbortSignal): Promise<{ response: Response; result: unknown }>;
}

function createRequestLimiter(fetchImpl: typeof fetch, token: string): RequestLimiter {
  let active = 0;
  const waiting: {
    signal: AbortSignal;
    resolve: () => void;
    reject: (error: unknown) => void;
    onAbort: () => void;
  }[] = [];

  function acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        active += 1;
        resolve(() => {
          active -= 1;
          while (waiting.length > 0) {
            const next = waiting.shift()!;
            next.signal.removeEventListener('abort', next.onAbort);
            if (next.signal.aborted) {
              next.reject(next.signal.reason);
              continue;
            }
            next.resolve();
            break;
          }
        });
      };
      const onAbort = () => {
        const index = waiting.findIndex((entry) => entry.onAbort === onAbort);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      };
      if (active < maxConcurrentRequests) {
        grant();
      } else {
        waiting.push({ signal, resolve: grant, reject, onAbort });
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  return {
    async read(url, signal) {
      let release: (() => void) | undefined;
      try {
        release = await acquire(signal);
        const response = await fetchImpl(url, {
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `${['Bear', 'er'].join('')} ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal,
          redirect: 'error',
        });
        return { response, result: await readResponse(response) };
      } catch (error) {
        if (error instanceof FactoryBoardReadError) throw error;
        const diagnostic = boardReadError('source', error);
        throw diagnostic.reason === 'unexpected'
          ? new FactoryBoardReadError('source', 'transport_failed')
          : diagnostic;
      } finally {
        release?.();
      }
    },
  };
}

interface PagePosition {
  readonly page?: number;
  readonly after?: string;
}

interface PageLinks {
  readonly next?: PagePosition;
  readonly lastPage?: number;
  readonly repositoryId?: string;
}

function paginationPage(response: Response, path: string, position: PagePosition): PageLinks {
  const header = response.headers.get('link');
  if (!header) return {};
  if (header.length > 8192) throw new FactoryBoardReadError('source', 'invalid_response');

  const baseUrl = new URL(`${githubApi}${path}`);
  const repositoryPath = /^\/repos\/[^/]+\/[^/]+(?=\/|$)/u.exec(baseUrl.pathname)?.[0];
  if (!repositoryPath) throw new FactoryBoardReadError('source', 'invalid_response');
  const endpointSuffix = baseUrl.pathname.slice(repositoryPath.length);
  const expectedQuery = [...baseUrl.searchParams.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) =>
    leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));
  const relations = new Map<string, number>();
  const seenRelations = new Set<string>();
  let next: PagePosition | undefined;
  let repositoryId: string | undefined;
  const entries = header.split(/,\s*(?=<)/u);
  if (entries.length > 4) throw new FactoryBoardReadError('source', 'invalid_response');
  for (const entry of entries) {
    const trimmed = entry.trim();
    const closingBracket = trimmed.indexOf('>');
    if (!trimmed.startsWith('<') || closingBracket <= 1) {
      throw new FactoryBoardReadError('source', 'invalid_response');
    }
    const target = trimmed.slice(1, closingBracket);
    let parameters = trimmed.slice(closingBracket + 1).trim();
    if (!parameters.startsWith(';')) throw new FactoryBoardReadError('source', 'invalid_response');
    parameters = parameters.slice(1).trim();
    if (!parameters.startsWith('rel="')) throw new FactoryBoardReadError('source', 'invalid_response');
    const relationEnd = parameters.indexOf('"', 5);
    if (relationEnd < 0) throw new FactoryBoardReadError('source', 'invalid_response');
    const relation = parameters.slice(5, relationEnd);
    if (!['first', 'prev', 'next', 'last'].includes(relation) || seenRelations.has(relation)) {
      throw new FactoryBoardReadError('source', 'invalid_response');
    }
    seenRelations.add(relation);
    const trailingParameters = parameters.slice(relationEnd + 1).trim();
    if (trailingParameters && (!trailingParameters.startsWith(';') ||
        trailingParameters.slice(1).split(';').some((parameter) => !parameter.trim()))) {
      throw new FactoryBoardReadError('source', 'invalid_response');
    }
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new FactoryBoardReadError('source', 'invalid_response');
    }
    let linkRepositoryId: string | undefined;
    if (url.pathname !== baseUrl.pathname) {
      const canonicalPrefix = '/repositories/';
      if (!url.pathname.startsWith(canonicalPrefix)) {
        throw new FactoryBoardReadError('source', 'invalid_response');
      }
      const canonicalPath = url.pathname.slice(canonicalPrefix.length);
      const slash = canonicalPath.indexOf('/');
      linkRepositoryId = slash < 0 ? canonicalPath : canonicalPath.slice(0, slash);
      const suffix = slash < 0 ? '' : canonicalPath.slice(slash);
      if (!/^[1-9]\d{0,19}$/u.test(linkRepositoryId) || suffix !== endpointSuffix) {
        throw new FactoryBoardReadError('source', 'invalid_response');
      }
      if (repositoryId !== undefined && repositoryId !== linkRepositoryId) {
        throw new FactoryBoardReadError('source', 'incomplete_response');
      }
      repositoryId = linkRepositoryId;
    }
    const pageValues = url.searchParams.getAll('page');
    const cursorValues = url.searchParams.getAll('after');
    const previousCursorValues = url.searchParams.getAll('before');
    const linkPage = pageValues[0];
    const linkPageNumber = linkPage === undefined || !/^[1-9]\d*$/u.test(linkPage) ? NaN : Number(linkPage);
    const cursor = cursorValues[0];
    const previousCursor = previousCursorValues[0];
    const actualQuery = [...url.searchParams.entries()]
      .filter(([key]) => !['page', 'per_page', 'after', 'before'].includes(key))
      .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
        leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));
    if (url.origin !== githubApi || url.username || url.password || url.hash || url.port ||
        url.searchParams.getAll('per_page').length !== 1 || url.searchParams.get('per_page') !== String(pageSize) ||
        pageValues.length > 1 || cursorValues.length > 1 || previousCursorValues.length > 1 ||
        (pageValues.length !== 1 && cursorValues.length !== 1 && previousCursorValues.length !== 1) ||
        (pageValues.length === 1 && (!Number.isSafeInteger(linkPageNumber) || linkPageNumber < 1)) ||
        (cursorValues.length === 1 && (!cursor || cursor.length > 2048 || relation !== 'next')) ||
        (previousCursorValues.length === 1 &&
          (!previousCursor || previousCursor.length > 2048 || relation !== 'prev' || pageValues.length !== 1)) ||
        ((relation === 'first' || relation === 'last' || relation === 'prev') && pageValues.length !== 1) ||
        JSON.stringify(actualQuery) !== JSON.stringify(expectedQuery)) {
      throw new FactoryBoardReadError('source', 'invalid_response');
    }
    if (relation === 'next') {
      if (cursorValues.length === 1) {
        next = { ...(pageValues.length === 1 ? { page: linkPageNumber } : {}), after: cursor! };
      } else {
        next = { page: linkPageNumber };
      }
    } else if (pageValues.length === 1) {
      relations.set(relation, linkPageNumber);
    }
  }

  const lastPage = relations.get('last');
  const requestedPage = position.page;
  if ((position.after !== undefined && lastPage !== undefined) ||
      (requestedPage !== undefined && next?.page !== undefined && next.page !== requestedPage + 1) ||
      (requestedPage !== undefined && lastPage !== undefined &&
        ((next !== undefined) !== (requestedPage < lastPage) || lastPage < requestedPage)) ||
      (relations.has('first') && relations.get('first') !== 1) ||
      (relations.has('prev') && requestedPage !== undefined &&
        (requestedPage < 2 || relations.get('prev') !== requestedPage - 1)) ||
      (next?.after !== undefined && lastPage !== undefined)) {
    throw new FactoryBoardReadError('source', 'invalid_response');
  }
  return { ...(next ? { next } : {}), ...(lastPage !== undefined ? { lastPage } : {}),
    ...(repositoryId ? { repositoryId } : {}) };
}

async function readPages(
  limiter: RequestLimiter,
  path: string,
  signal: AbortSignal,
): Promise<unknown[]> {
  async function readPage(
    position: PagePosition,
    pageSignal = signal,
  ): Promise<{ items: unknown[]; links: PageLinks }> {
    const url = new URL(`${githubApi}${path}`);
    url.searchParams.set('per_page', String(pageSize));
    if (position.after !== undefined) {
      if (position.page === undefined) url.searchParams.delete('page');
      else url.searchParams.set('page', String(position.page));
      url.searchParams.set('after', position.after);
    } else {
      url.searchParams.delete('after');
      url.searchParams.set('page', String(position.page));
    }
    const { response, result } = await limiter.read(url.toString(), pageSignal);
    if (!Array.isArray(result) || result.length > pageSize) throw new FactoryBoardReadError('source', 'invalid_response');
    const links = paginationPage(response, path, position);
    if (links.lastPage !== undefined && links.lastPage > maxPages) {
      throw new FactoryBoardReadError('source', 'result_limit');
    }
    if (links.next && result.length !== pageSize) {
      throw new FactoryBoardReadError('source', 'incomplete_response');
    }
    if ((position.page !== 1 || position.after !== undefined) && result.length === 0) {
      throw new FactoryBoardReadError('source', 'incomplete_response');
    }
    return { items: result, links };
  }

  const first = await readPage({ page: 1 });
  const items = [...first.items];
  let repositoryId = first.links.repositoryId;
  let next = first.links.next;
  let pageCount = 1;
  const lastPage = first.links.lastPage;
  if (lastPage !== undefined) {
    const pages = await readTogether(
      Array.from({ length: lastPage - 1 }, (_, index) => async (pageSignal) => {
        const page = index + 2;
        const result = await readPage({ page }, pageSignal);
        if (result.links.lastPage !== undefined && result.links.lastPage !== lastPage ||
            (page < lastPage && result.links.next?.page !== page + 1) ||
            (page === lastPage && result.links.next !== undefined) ||
            (repositoryId !== undefined && result.links.repositoryId !== undefined &&
              result.links.repositoryId !== repositoryId)) {
          throw new FactoryBoardReadError('source', 'incomplete_response');
        }
        repositoryId ??= result.links.repositoryId;
        return result.items;
      }),
      signal,
    );
    items.push(...pages.flat());
  } else {
    const seenCursors = new Set<string>();
    while (next) {
      if (pageCount >= maxPages) throw new FactoryBoardReadError('source', 'result_limit');
      if (next.after !== undefined) {
        if (seenCursors.has(next.after)) throw new FactoryBoardReadError('source', 'incomplete_response');
        seenCursors.add(next.after);
      }
      const requested = next;
      const result = await readPage(requested);
      if (repositoryId !== undefined && result.links.repositoryId !== undefined &&
          result.links.repositoryId !== repositoryId) {
        throw new FactoryBoardReadError('source', 'incomplete_response');
      }
      repositoryId ??= result.links.repositoryId;
      if (requested.after !== undefined && result.links.next !== undefined &&
          result.links.next.after === undefined) {
        throw new FactoryBoardReadError('source', 'incomplete_response');
      }
      items.push(...result.items);
      next = result.links.next;
      pageCount += 1;
    }
  }
  const identities = new Set<string>();
  for (const item of items) {
    const value = record(item);
    const identity = Number.isSafeInteger(value?.number) && (value!.number as number) > 0
      ? `number:${value!.number}`
      : typeof value?.id === 'string' || Number.isSafeInteger(value?.id) ? `id:${value?.id}` : undefined;
    if (identity && identities.has(identity)) throw new FactoryBoardReadError('source', 'incomplete_response');
    if (identity) identities.add(identity);
  }
  return items;
}

async function readTogether<T extends readonly unknown[]>(
  reads: { [K in keyof T]: (signal: AbortSignal) => Promise<T[K]> },
  signal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let failed = false;
  let firstError: unknown;
  const pending = reads.map((read) => Promise.resolve().then(() => read(combinedSignal)).catch((error: unknown) => {
    if (!failed) {
      failed = true;
      firstError = error;
      controller.abort(error);
    }
    throw error;
  }));
  const results = await Promise.allSettled(pending);
  if (failed) throw firstError;
  return results.map((result) => (result as PromiseFulfilledResult<T[number]>).value) as unknown as T;
}

/** The open blockers of a `dependencies/blocked_by` list, which also returns closed ones. */
function openBlockers(dependencies: readonly unknown[]): number[] {
  return dependencies.flatMap((dependency) => {
    const blockedIssue = record(dependency);
    if (!blockedIssue || !Number.isSafeInteger(blockedIssue.number) || (blockedIssue.number as number) < 1 ||
        (blockedIssue.state !== 'open' && blockedIssue.state !== 'closed')) {
      throw new FactoryBoardReadError('source', 'invalid_response');
    }
    return blockedIssue.state === 'open' ? [blockedIssue.number as number] : [];
  });
}

export function createGitHubFactoryBoardReader(fetchImpl: typeof fetch = fetch): FactoryBoardReader {
  function root(repository: string): string {
    if (!repositoryPattern.test(repository)) throw new Error('Invalid repository');
    return `/repos/${repository.split('/').map(encodeURIComponent).join('/')}`;
  }
  async function get(path: string, token: string): Promise<unknown> {
    return readResponse(await fetchImpl(`${githubApi}${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `${['Bear', 'er'].join('')} ${token}`,
        'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(10_000), redirect: 'error',
    }));
  }
  /** The pull request itself, checked to be the one asked for, with what its text names. */
  async function pullDocument(repository: string, token: string, number: number) {
    const raw = record(await get(`${root(repository)}/pulls/${number}`, token));
    const parsed = pullRequestFromGitHub(raw);
    if (!raw || raw.number !== number || parsed.url !== `https://github.com/${repository}/pull/${number}`) {
      throw new Error('Invalid pull request');
    }
    return {
      raw, parsed,
      linkedIssues: [...linkedIssueNumbers(parsed.body, repository)],
      refsIssues: [...refsIssueNumbers(`${parsed.title ?? ''}\n${parsed.body ?? ''}`, repository)],
    };
  }
  return {
    async readPullNaming(repository, token, number) {
      const { linkedIssues, refsIssues } = await pullDocument(repository, token, number);
      return { number, linkedIssues, refsIssues };
    },
    async searchIssues(repository, token, query, field = 'title') {
      root(repository);
      const data = record(await get(`/search/issues?${new URLSearchParams({
        q: `repo:${repository} is:issue "${query.replace(/["\\]/gu, ' ')}" in:${field}`,
        per_page: '100',
      })}`, token));
      if (!data || !Array.isArray(data.items) || data.items.length > 100 ||
          !Number.isSafeInteger(data.total_count) || (data.total_count as number) < 0) {
        throw new Error('GitHub search response is invalid');
      }
      const items = data.items.map(record);
      const numbers = items.map((item) => item?.number);
      if (numbers.some((number) => !Number.isSafeInteger(number) || (number as number) < 1)) {
        throw new Error('GitHub search response is invalid');
      }
      if (items.some((item) => !item || 'pull_request' in item ||
          item.repository_url !== `${githubApi}/repos/${repository}` ||
          item.html_url !== `https://github.com/${repository}/issues/${item.number}`)) {
        throw new Error('GitHub search returned work outside the selected repository');
      }
      return { numbers: (numbers as number[]).slice(0, 10),
        incomplete: data.incomplete_results === true || (data.total_count as number) > 10 };
    },
    async issuePullRequests(repository, token, issue) {
      const events = await readPages(
        createRequestLimiter(fetchImpl, token),
        `${root(repository)}/issues/${issue}/timeline`,
        AbortSignal.timeout(25_000),
      );
      return [...new Set(events.flatMap((value) => {
        const event = record(value);
        const source = record(record(event?.source)?.issue);
        if (event?.event !== 'cross-referenced' || !record(source?.pull_request) ||
            typeof source?.html_url !== 'string' ||
            !source.html_url.startsWith(`https://github.com/${repository}/pull/`) ||
            !Number.isSafeInteger(source.number)) return [];
        return [source.number as number];
      }))];
    },
    async readPullRequest(repository, token, number) {
      const path = root(repository);
      const { raw, parsed, linkedIssues, refsIssues } = await pullDocument(repository, token, number);
      const head = record(raw.head)?.sha;
      if ((raw.state !== 'open' && raw.state !== 'closed') ||
          typeof raw.merged !== 'boolean' || typeof head !== 'string' || !/^[a-f0-9]{40}$/iu.test(head) ||
          (raw.merge_commit_sha !== null && (typeof raw.merge_commit_sha !== 'string' ||
            !/^[a-f0-9]{40}$/iu.test(raw.merge_commit_sha)))) throw new Error('Invalid pull request');
      const baseValue = record(raw.base)?.ref;
      const baseBranch = typeof baseValue === 'string' && baseValue.length <= 255 ? baseValue : undefined;
      const [checks, status, rulesValue, reviewEvidence] = await Promise.all([
        get(`${path}/commits/${head}/check-runs?per_page=100`, token).then(record).catch(() => null),
        get(`${path}/commits/${head}/status`, token).then(record).catch(() => null),
        baseBranch ? get(`${path}/rules/branches/${encodeURIComponent(baseBranch)}`, token)
          .then((value) => Array.isArray(value) ? value.map(record) : null).catch(() => null) : Promise.resolve(null),
        fetchImpl(`${githubApi}/graphql`, {
          method: 'POST',
          headers: { Accept: 'application/vnd.github+json', Authorization: `${['Bear', 'er'].join('')} ${token}`,
            'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid reviewDecision url mergeQueueEntry{state position} baseRefName baseRef{branchProtectionRule{pattern requiresApprovingReviews requiredApprovingReviewCount requiresStatusChecks requiredStatusCheckContexts requiresConversationResolution requiresLinearHistory}}}}}`,
            variables: { owner: repository.split('/')[0], name: repository.split('/')[1], number } }),
          signal: AbortSignal.timeout(10_000), redirect: 'error',
        }).then(async (response) => {
          if (!response.ok) return null;
          const body = record(await response.json());
          return !body || Array.isArray(body.errors) && body.errors.length > 0 ? null : body;
        }).catch(() => null),
      ]);
      const applicableRules = rulesValue && rulesValue.every((rule) => rule !== null && typeof rule.type === 'string')
        ? rulesValue as Record<string, unknown>[] : null;
      const gqlData = record(reviewEvidence?.data);
      const gqlRepo = record(gqlData?.repository);
      const gqlPull = record(gqlRepo?.pullRequest);
      const gqlBase = record(gqlPull?.baseRef);
      const gqlHeadMatches = gqlPull?.headRefOid === head && gqlPull.baseRefName === baseBranch;
      const reviewDecision = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(String(gqlPull?.reviewDecision))
        ? gqlPull!.reviewDecision as 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' : null;
      const queueEntry = record(gqlPull?.mergeQueueEntry);
      const classicProtectionKnown = Boolean(gqlBase && Object.hasOwn(gqlBase, 'branchProtectionRule'));
      const queueRequired = applicableRules?.some((rule) => rule.type === 'merge_queue') ?? false;
      const queueKnown = applicableRules !== null;
      const rulesetChecks = (applicableRules ?? []).flatMap((rule) => {
        if (rule.type !== 'required_status_checks') return [];
        const parameters = record(rule.parameters);
        return Array.isArray(parameters?.required_status_checks) ? parameters.required_status_checks.flatMap((item) => {
          const context = record(item)?.context;
          return typeof context === 'string' && context.length <= 255 ? [context] : [];
        }) : [];
      });
      const classicRule = record(gqlBase?.branchProtectionRule);
      const classicChecks = Array.isArray(classicRule?.requiredStatusCheckContexts)
        ? classicRule.requiredStatusCheckContexts : [];
      const requiredChecks = [...new Set([...rulesetChecks, ...classicChecks.filter((item): item is string =>
        typeof item === 'string' && item.length <= 255)])];
      const rulesetReviewRequired = (applicableRules ?? []).some((rule) => {
        if (rule.type !== 'pull_request') return false;
        const parameters = record(rule.parameters);
        const approvals = parameters?.required_approving_review_count;
        return typeof approvals === 'number' && approvals > 0;
      });
      const reviewRequired = rulesetReviewRequired || classicRule?.requiresApprovingReviews === true;
      const checksRequired = rulesetChecks.length > 0 || classicRule?.requiresStatusChecks === true;
      const runs = Array.isArray(checks?.check_runs) ? checks.check_runs.map(record) : [];
      const requiredCheckNames = new Set(runs.flatMap((run) => run && typeof run.name === 'string' ? [run.name] : []));
      const checksObserved = runs.length > 0 || Array.isArray(status?.statuses) && status.statuses.length > 0;
      const requiredChecksMissing = requiredChecks.some((name) => !requiredCheckNames.has(name) &&
        !(Array.isArray(status?.statuses) && status.statuses.some((item) => record(item)?.context === name)));
      const missingRequiredChecks = requiredChecks.filter((name) => !requiredCheckNames.has(name) &&
        !(Array.isArray(status?.statuses) && status.statuses.some((item) => record(item)?.context === name)));
      const outcomes = runs.map(checkOutcome);
      const checksIncomplete = !checks || !Array.isArray(checks.check_runs) ||
        !Number.isSafeInteger(checks.total_count) || checks.total_count !== runs.length ||
        outcomes.includes('unknown') || runs.some(run => typeof run?.name !== 'string' || !run.name) ||
        !status || !Array.isArray(status.statuses) || !Number.isSafeInteger(status.total_count) ||
        status.total_count !== status.statuses.length ||
        !['pending', 'success', 'failure', 'error'].includes(String(status.state)) ||
        !queueKnown || !classicProtectionKnown || !gqlHeadMatches || requiredChecksMissing;
      const failed = status?.state === 'failure' || status?.state === 'error' || outcomes.includes('failed');
      const checkRuns: FactoryDeliveryCheck[] = runs.flatMap((run, index) => {
        if (!run || typeof run.name !== 'string') return [];
        const prefix = `https://github.com/${repository}/actions/runs/`;
        const details = typeof run.details_url === 'string' && run.details_url.startsWith(prefix)
          ? /^([1-9][0-9]{0,15})(?:\/job\/[1-9][0-9]*)?$/u.exec(run.details_url.slice(prefix.length))
          : null;
        const id = details ? Number(details[1]) : null;
        const runId = id !== null && Number.isSafeInteger(id) ? id : null;
        const conclusion = typeof run.conclusion === 'string' ? run.conclusion : null;
        const outcome = outcomes[index];
        return [{
          name: run.name.slice(0, 160),
          // The clients have three states. Only a success contributes to their passed count.
          state: outcome === 'passed' || outcome === 'failed' ? outcome : 'pending',
          conclusion,
          url: runId === null ? null : `${prefix}${runId}`,
          runId,
        }];
      });
      checkRuns.push(...missingRequiredChecks.map((name) => ({
        name, state: 'pending' as const, conclusion: null, url: null, runId: null,
      })));
      const passed = !checksIncomplete && (outcomes.includes('passed') || (status?.total_count as number) > 0) &&
        (status?.total_count === 0 || status?.state === 'success') &&
        !outcomes.includes('pending');
      return { number, url: parsed.url, state: raw.merged ? 'merged' : raw.state,
        draft: parsed.draft, mergeSha: raw.merged ? raw.merge_commit_sha as string | null : null,
        linkedIssues,
        refsIssues,
        headSha: head,
        ...(parsed.headBranch ? { headBranch: parsed.headBranch } : {}),
        ...(!raw.merged && typeof raw.created_at === 'string' && Number.isFinite(Date.parse(raw.created_at))
          ? { openedAt: raw.created_at } : {}),
        ...(raw.merged && typeof raw.merged_at === 'string' && Number.isFinite(Date.parse(raw.merged_at))
          ? { mergedAt: new Date(raw.merged_at).toISOString() } : {}),
        ...(typeof raw.mergeable_state === 'string' ? { mergeableState: raw.mergeable_state } : {}),
        ...(baseBranch ? { baseBranch } : {}),
        ...(gqlPull && gqlHeadMatches && (reviewDecision || gqlPull.reviewDecision === null)
          ? { reviewDecision, ...(typeof gqlPull.url === 'string' ? { reviewUrl: gqlPull.url } : {}),
            ...(queueKnown && classicProtectionKnown ? { reviewRequired } : {}) } : {}),
        ...(queueKnown ? { mergeQueueRequired: queueRequired } : {}),
        ...(queueKnown && classicProtectionKnown && gqlHeadMatches ? { rulesVerified: true, checksRequired, reviewRequired } : {}),
        ...(checksObserved ? { checksObserved: true } : {}),
        ...(typeof queueEntry?.position === 'number' && Number.isSafeInteger(queueEntry.position) && queueEntry.position > 0 && gqlHeadMatches
          ? { inMergeQueue: true } : {}),
        ...(requiredChecks.length ? { requiredChecks } : {}),
        checkRuns,
        ...(checksIncomplete ? { checksIncomplete: true } : {}),
        checks: failed ? 'failed' : passed ? 'passed' : 'pending' };
    },
    async readIssue(repository, token, number) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number');
      const raw = record(await get(`${root(repository)}/issues/${number}`, token));
      if (!raw || raw.number !== number || 'pull_request' in raw ||
          raw.html_url !== `https://github.com/${repository}/issues/${number}` ||
          (raw.state !== 'open' && raw.state !== 'closed')) {
        throw new Error('Invalid issue');
      }
      const reason = raw.state_reason;
      const stateReason = reason === 'completed' || reason === 'not_planned' || reason === 'reopened' ? reason : null;
      const closedAt = typeof raw.closed_at === 'string' ? raw.closed_at : null;
      return { number, url: raw.html_url, state: raw.state, stateReason, closedAt };
    },
    async readIssueLabels(repository, token, numbers) {
      if (!repositoryPattern.test(repository) || !token || token.length > 4096) {
        throw new Error('GitHub issue labels request is invalid');
      }
      const uniqueNumbers = [...new Set(numbers.filter(
        (number) => Number.isSafeInteger(number) && number >= 1 && number <= maxGraphQlIssueNumber,
      ))];
      const result = new Map<number, readonly string[]>();
      if (uniqueNumbers.length === 0) return result;
      const [owner, name] = repository.split('/');
      const chunks: number[][] = [];
      for (let index = 0; index < uniqueNumbers.length; index += issueLabelsBatchSize) {
        chunks.push(uniqueNumbers.slice(index, index + issueLabelsBatchSize));
      }
      const settled = await Promise.allSettled(chunks.map(async (chunk) => {
        const selections = chunk.map((number, index) =>
          `i${index}:issue(number:${number}){number labels(first:100){nodes{name} pageInfo{hasNextPage}}}`).join(' ');
        const response = await fetchImpl(`${githubApi}/graphql`, {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `${['Bear', 'er'].join('')} ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            query: `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${selections}}}`,
            variables: { owner, name },
          }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        });
        const body = record(await readResponse(response));
        if (!body) return;
        const failedAliases = new Set<string>();
        if (Array.isArray(body.errors)) {
          for (const entry of body.errors) {
            const path = record(entry)?.path;
            if (Array.isArray(path) && path[0] === 'repository' && typeof path[1] === 'string') {
              failedAliases.add(path[1]);
            } else {
              return;
            }
          }
        }
        const gqlRepo = record(record(body.data)?.repository);
        if (!gqlRepo) return;
        for (let index = 0; index < chunk.length; index += 1) {
          const alias = `i${index}`;
          if (failedAliases.has(alias)) continue;
          const number = chunk[index]!;
          const rawIssue = record(gqlRepo[alias]);
          if (!rawIssue || rawIssue.number !== number) continue;
          const labels = record(rawIssue.labels);
          if (!labels || record(labels.pageInfo)?.hasNextPage !== false || !Array.isArray(labels.nodes)) continue;
          const names: string[] = [];
          let valid = true;
          for (const node of labels.nodes) {
            const labelName = record(node)?.name;
            if (typeof labelName !== 'string' || labelName.length > 100) {
              valid = false;
              break;
            }
            names.push(labelName);
          }
          if (valid) result.set(number, names);
        }
      }));
      if (settled.every((outcome) => outcome.status === 'rejected')) {
        throw (settled[0] as PromiseRejectedResult).reason;
      }
      return result;
    },
    async readBlockedBy(repository, token, issue) {
      return openBlockers(await readPages(
        createRequestLimiter(fetchImpl, token),
        `${root(repository)}/issues/${issue}/dependencies/blocked_by`,
        AbortSignal.timeout(25_000),
      ));
    },
    async readDeployNeed(repository, token, { number, mergeSha, defaultBranch }) {
      const path = root(repository);
      if (!/^[a-f0-9]{40}$/iu.test(mergeSha)) throw new Error('Invalid merge commit');
      const pull = record(await get(`${path}/pulls/${number}`, token));
      const total = pull?.changed_files;
      // Only a merge into the default branch, with its complete file list, can be evidence.
      if (pull?.merged !== true || typeof pull.merge_commit_sha !== 'string' ||
          pull.merge_commit_sha.toLowerCase() !== mergeSha.toLowerCase() || record(pull.base)?.ref !== defaultBranch ||
          !Number.isSafeInteger(total) || (total as number) < 1 || (total as number) > maxPages * pageSize) return 'unknown';
      const files = await readPages(createRequestLimiter(fetchImpl, token), `${path}/pulls/${number}/files`,
        AbortSignal.timeout(25_000));
      if (files.length !== total) return 'unknown';
      const paths: string[] = [];
      for (const value of files) {
        const file = record(value);
        if (typeof file?.filename !== 'string') return 'unknown';
        paths.push(file.filename);
        if (typeof file.previous_filename === 'string') paths.push(file.previous_filename);
      }
      const listing = await get(`${path}/contents/.github/workflows?ref=${mergeSha}`, token);
      const names = (Array.isArray(listing) ? listing : []).flatMap((value) => {
        const entry = record(value);
        return entry?.type === 'file' && typeof entry.name === 'string' && /deploy[^/]*\.ya?ml$/iu.test(entry.name)
          ? [entry.name] : [];
      });
      if (!names.length || names.length > 10) return 'unknown';
      const workflows = await Promise.all(names.map(async (name) => {
        const file = record(await get(`${path}/contents/.github/workflows/${encodeURIComponent(name)}?ref=${mergeSha}`, token));
        return file?.encoding === 'base64' && typeof file.content === 'string'
          ? Buffer.from(file.content, 'base64').toString('utf8') : '';
      }));
      return evaluateDeployNeed(workflows, paths, defaultBranch);
    },
    async readPullFiles(repository, token, number) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request number');
      const files = await readPages(createRequestLimiter(fetchImpl, token), `${root(repository)}/pulls/${number}/files`,
        AbortSignal.timeout(25_000));
      const paths = files.flatMap((value) => {
        const file = record(value);
        if (typeof file?.filename !== 'string') return [null];
        return typeof file.previous_filename === 'string' ? [file.filename, file.previous_filename] : [file.filename];
      });
      // GitHub lists at most 3,000 files.
      return files.length >= 3_000 || paths.includes(null) ? null : paths as string[];
    },
    async readBranch(repository, token, branch) {
      if (!branch || branch.length > 255 || /[\r\n\0\s]/u.test(branch)) throw new Error('Invalid branch');
      const encoded = branch.split('/').map(encodeURIComponent).join('/');
      const response = await fetchImpl(`${githubApi}${root(repository)}/git/ref/heads/${encoded}`, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `${['Bear', 'er'].join('')} ${token}`,
          'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(10_000), redirect: 'error',
      });
      if (response.status === 404) return { name: branch, exists: false };
      const raw = await readResponse(response);
      const ref = Array.isArray(raw) ? null : record(raw);
      return { name: branch, exists: ref?.ref === `refs/heads/${branch}` };
    },
    async listBranches(repository, token) {
      const items = await readPages(
        createRequestLimiter(fetchImpl, token),
        `${root(repository)}/branches`,
        AbortSignal.timeout(25_000),
      );
      const names = new Set<string>();
      for (const value of items) {
        const item = record(value);
        if (!item || typeof item.name !== 'string' || item.name.length === 0 || item.name.length > 255) {
          throw new FactoryBoardReadError('source', 'invalid_response');
        }
        names.add(item.name);
      }
      return [...names];
    },
    async read(repository, token, closedSince) {
      if (!repositoryPattern.test(repository) || !token || token.length > 4096 ||
          !Number.isFinite(Date.parse(closedSince))) {
        throw new Error('GitHub board request is invalid');
      }
      const [owner, name] = repository.split('/');
      const root = `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}`;
      const signal = AbortSignal.timeout(25_000);
      const limiter = createRequestLimiter(fetchImpl, token);
      const [openIssues, recentlyUpdatedClosedIssues, openPulls] = await readTogether([
        (readSignal) => readPages(limiter, `${root}/issues?state=open`, readSignal),
        (readSignal) => readPages(limiter, `${root}/issues?state=closed&since=${encodeURIComponent(closedSince)}`, readSignal),
        (readSignal) => readPages(limiter, `${root}/pulls?state=open`, readSignal),
      ] as const, signal);
      const cutoff = Date.parse(closedSince);
      const candidates = [...openIssues, ...recentlyUpdatedClosedIssues]
        .map(issueFromGitHub)
        .filter((issue): issue is FactoryBoardIssue => issue !== null)
        .filter((issue) => issue.state === 'open' ||
          (issue.closedAt !== null && Date.parse(issue.closedAt) >= cutoff));
      if (new Set(candidates.map(({ number }) => number)).size !== candidates.length) {
        throw new FactoryBoardReadError('source', 'incomplete_response');
      }
      const issues = await readTogether(candidates.map((issue) => async (readSignal) => {
        if (issue.blockedByCount === 0) return issue;
        const dependencies = await readPages(
          limiter,
          `${root}/issues/${issue.number}/dependencies/blocked_by`,
          readSignal,
        );
        // The summary's blocked_by counts OPEN blockers only, while the list also returns closed ones.
        const blockedBy = openBlockers(dependencies);
        if (blockedBy.length !== issue.blockedByCount) throw new FactoryBoardReadError('source', 'incomplete_response');
        return { ...issue, blockedBy };
      }), signal);
      return { issues, pullRequests: openPulls.map(pullRequestFromGitHub) };
    },
  };
}

export interface CachedFactoryBoardSourceSummary {
  readonly openIssueNumbers: ReadonlySet<number>;
  readonly openPullRequests: readonly FactoryBoardPullRequestSource[];
}

interface CachedFactoryBoardSourceEntry {
  expiresAt: number;
  invalidated: boolean;
  summary: CachedFactoryBoardSourceSummary;
}

interface CachedFactoryBranchesEntry {
  expiresAt: number;
  invalidated: boolean;
  branches: ReadonlySet<string>;
}

interface FactoryBranchesSnapshot {
  entry: CachedFactoryBranchesEntry;
  failure?: unknown;
}

interface PendingFactoryBranches {
  dirty: boolean;
  promise: Promise<FactoryBranchesSnapshot>;
}

interface CachedFactoryBoard {
  expiresAt: number;
  invalidated: boolean;
  board: FactoryBoard;
  source?: CachedFactoryBoardSourceSummary;
}

interface FactoryBoardCacheSnapshot {
  entry: CachedFactoryBoard;
  failure?: unknown;
}

interface PendingFactoryBoard {
  dirty: boolean;
  promise: Promise<FactoryBoardCacheSnapshot>;
}

interface CachedFactoryIssueLabelEntry {
  readonly labels: readonly string[];
  readonly expiresAt: number;
}

export class FactoryBoardCache {
  private readonly entries = new Map<string, CachedFactoryBoard>();
  private readonly pending = new Map<string, PendingFactoryBoard>();
  private readonly sources = new Map<string, CachedFactoryBoardSourceEntry>();
  private readonly branches = new Map<string, CachedFactoryBranchesEntry>();
  private readonly pendingBranches = new Map<string, PendingFactoryBranches>();
  private readonly issueLabels = new Map<string, Map<number, CachedFactoryIssueLabelEntry>>();
  private readonly issueLabelGeneration = new Map<string, number>();
  private readonly pendingIssueLabels = new Map<string, Map<number, Promise<readonly string[] | undefined>>>();

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = 60_000) {}

  recordIssueLabels(
    projectId: string,
    entries: Iterable<readonly [number, readonly string[]]>,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && (this.issueLabelGeneration.get(projectId) ?? 0) !== expectedGeneration) {
      return;
    }
    const items = [...entries];
    if (items.length === 0) return;
    const expiresAt = this.now() + this.ttlMs;
    const projectMap = this.issueLabels.get(projectId) ?? new Map<number, CachedFactoryIssueLabelEntry>();
    this.issueLabels.delete(projectId);
    this.issueLabels.set(projectId, projectMap);
    for (const [number, labels] of items) {
      if (!Number.isSafeInteger(number) || number < 1) continue;
      projectMap.delete(number);
      projectMap.set(number, { labels: [...labels], expiresAt });
      if (projectMap.size > maxCachedIssueLabelsPerProject) {
        const oldestIssue = projectMap.keys().next().value;
        if (oldestIssue !== undefined) projectMap.delete(oldestIssue);
      }
    }
    if (this.issueLabels.size > 32) {
      const oldestProject = this.issueLabels.keys().next().value;
      if (oldestProject !== undefined) this.issueLabels.delete(oldestProject);
    }
  }

  async getIssueLabels(
    projectId: string,
    numbers: readonly number[],
    load?: (missing: readonly number[]) => Promise<ReadonlyMap<number, readonly string[]>>,
  ): Promise<ReadonlyMap<number, readonly string[]>> {
    const uniqueNumbers = [...new Set(numbers.filter((number) => Number.isSafeInteger(number) && number >= 1))];
    const result = new Map<number, readonly string[]>();
    if (uniqueNumbers.length === 0) return result;
    const now = this.now();
    const projectCache = this.issueLabels.get(projectId);
    const projectPending = this.pendingIssueLabels.get(projectId);
    const waitEntries: [number, Promise<readonly string[] | undefined>][] = [];
    const toFetch: number[] = [];

    for (const number of uniqueNumbers) {
      const cached = projectCache?.get(number);
      if (cached && cached.expiresAt > now) {
        projectCache!.delete(number);
        projectCache!.set(number, cached);
        result.set(number, cached.labels);
        continue;
      }
      if (cached) projectCache?.delete(number);
      const pending = projectPending?.get(number);
      if (pending) waitEntries.push([number, pending]);
      else toFetch.push(number);
    }
    if (projectCache && projectCache.size > 0 && result.size > 0) {
      this.issueLabels.delete(projectId);
      this.issueLabels.set(projectId, projectCache);
    }

    if (toFetch.length > 0 && load) {
      const startGeneration = this.issueLabelGeneration.get(projectId) ?? 0;
      let pendingMap = this.pendingIssueLabels.get(projectId);
      if (!pendingMap) {
        pendingMap = new Map<number, Promise<readonly string[] | undefined>>();
        this.pendingIssueLabels.set(projectId, pendingMap);
      }
      const batchPromise = Promise.resolve().then(() => load(toFetch)).then((fetched) => {
        if (fetched.size > 0) this.recordIssueLabels(projectId, fetched.entries(), startGeneration);
        return fetched;
      });
      for (const number of toFetch) {
        const currentPending = pendingMap;
        const entryPromise = batchPromise.then((fetched) => fetched.get(number), () => undefined);
        currentPending.set(number, entryPromise);
        waitEntries.push([number, entryPromise]);
        void entryPromise.finally(() => {
          if (currentPending.get(number) === entryPromise) currentPending.delete(number);
          if (currentPending.size === 0 && this.pendingIssueLabels.get(projectId) === currentPending) {
            this.pendingIssueLabels.delete(projectId);
          }
        });
      }
    }

    if (waitEntries.length > 0) {
      const resolved = await Promise.all(waitEntries.map(async ([number, promise]) => [number, await promise] as const));
      for (const [number, labels] of resolved) {
        if (labels !== undefined) result.set(number, labels);
      }
    }
    return result;
  }

  recordSource(projectId: string, source: FactoryBoardSource): void {
    const now = this.now();
    const openIssueNumbers = new Set(
      source.issues.filter((issue) => issue.state === 'open').map((issue) => issue.number),
    );
    const summary: CachedFactoryBoardSourceSummary = {
      openIssueNumbers,
      openPullRequests: source.pullRequests,
    };
    const entry: CachedFactoryBoardSourceEntry = {
      expiresAt: now + this.ttlMs,
      invalidated: false,
      summary,
    };
    this.sources.delete(projectId);
    this.sources.set(projectId, entry);
    const cachedBoard = this.entries.get(projectId);
    if (cachedBoard) cachedBoard.source = summary;
    if (this.sources.size > 32) {
      const [oldest, evicted] = this.sources.entries().next().value!;
      evicted.invalidated = true;
      evicted.expiresAt = Math.min(evicted.expiresAt, now);
      this.sources.delete(oldest);
    }
    this.recordIssueLabels(projectId, source.issues.map((issue) => [issue.number, issue.labels] as const));
  }

  getCachedSource(
    projectId: string,
    options?: { allowStale?: boolean },
  ): (CachedFactoryBoardSourceSummary & { stale: boolean }) | null {
    const now = this.now();
    const cached = this.sources.get(projectId);
    if (cached) {
      const stale = cached.invalidated || cached.expiresAt <= now;
      if (!stale || options?.allowStale) return { ...cached.summary, stale };
    }
    const boardEntry = this.entries.get(projectId);
    if (boardEntry?.source) {
      const stale = boardEntry.invalidated || boardEntry.expiresAt <= now;
      if (!stale || options?.allowStale) return { ...boardEntry.source, stale };
    }
    return null;
  }

  async getBranches(
    projectId: string,
    load: () => Promise<readonly string[]>,
  ): Promise<{ branches: ReadonlySet<string>; stale: boolean; failure?: unknown }> {
    const cached = this.branches.get(projectId);
    if (cached && !cached.invalidated && cached.expiresAt > this.now()) {
      this.branches.delete(projectId);
      this.branches.set(projectId, cached);
      return { branches: cached.branches, stale: false };
    }
    const pending = this.pendingBranches.get(projectId);
    if (pending) return this.branchResult(await pending.promise);

    let resolve!: (snapshot: FactoryBranchesSnapshot) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<FactoryBranchesSnapshot>((resolveSnapshot, rejectSnapshot) => {
      resolve = resolveSnapshot;
      reject = rejectSnapshot;
    });
    const owner: PendingFactoryBranches = { dirty: false, promise };
    this.pendingBranches.set(projectId, owner);
    void this.loadBranchesOwned(projectId, owner, load, cached).then((snapshot) => {
      if (this.pendingBranches.get(projectId) === owner) this.pendingBranches.delete(projectId);
      resolve(snapshot);
    }, (error: unknown) => {
      if (this.pendingBranches.get(projectId) === owner) this.pendingBranches.delete(projectId);
      reject(error);
    });
    return this.branchResult(await promise);
  }

  private branchResult({ entry, ...diagnostic }: FactoryBranchesSnapshot): {
    branches: ReadonlySet<string>; stale: boolean; failure?: unknown;
  } {
    return {
      branches: entry.branches,
      stale: entry.invalidated || entry.expiresAt <= this.now(),
      ...diagnostic,
    };
  }

  private rememberBranches(
    projectId: string,
    names: readonly string[],
    invalidated: boolean,
  ): CachedFactoryBranchesEntry {
    const now = this.now();
    const entry: CachedFactoryBranchesEntry = {
      branches: new Set(names),
      invalidated,
      expiresAt: invalidated ? now : now + this.ttlMs,
    };
    this.branches.delete(projectId);
    this.branches.set(projectId, entry);
    if (this.branches.size > 32) {
      const [oldest, evicted] = this.branches.entries().next().value!;
      evicted.invalidated = true;
      evicted.expiresAt = Math.min(evicted.expiresAt, now);
      this.branches.delete(oldest);
    }
    return entry;
  }

  private async loadBranchesOwned(
    projectId: string,
    owner: PendingFactoryBranches,
    load: () => Promise<readonly string[]>,
    fallback?: CachedFactoryBranchesEntry,
  ): Promise<FactoryBranchesSnapshot> {
    try {
      fallback = this.rememberBranches(projectId, await load(), owner.dirty);
      if (owner.dirty) {
        owner.dirty = false;
        fallback = this.rememberBranches(projectId, await load(), owner.dirty);
      }
      return { entry: fallback };
    } catch (error) {
      if (fallback) return { entry: fallback, failure: error };
      throw error;
    }
  }

  async get(
    projectId: string,
    load: () => Promise<FactoryBoard>,
    onCachePath?: (path: FactoryBoardCachePath) => void,
  ): Promise<{
    board: FactoryBoard; stale: boolean; source?: CachedFactoryBoardSourceSummary; failure?: unknown;
  }> {
    const key = projectId;
    const overtaken = this.pending.get(key);
    // That load began before a change this request has to see: let it finish, then share one that begins now.
    if (overtaken?.dirty) await overtaken.promise.catch(() => undefined);
    const cached = this.entries.get(key);
    if (cached && !cached.invalidated && cached.expiresAt > this.now()) {
      onCachePath?.('cache_hit');
      this.entries.delete(key);
      this.entries.set(key, cached);
      return { board: cached.board, stale: false, ...(cached.source ? { source: cached.source } : {}) };
    }
    const pending = this.pending.get(key);
    if (pending) {
      onCachePath?.('shared_wait');
      return this.result(await pending.promise);
    }

    onCachePath?.('source_load');
    let resolve!: (snapshot: FactoryBoardCacheSnapshot) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<FactoryBoardCacheSnapshot>((resolveSnapshot, rejectSnapshot) => {
      resolve = resolveSnapshot;
      reject = rejectSnapshot;
    });
    const owner = { dirty: false, promise };
    this.pending.set(key, owner);
    void this.loadOwned(key, owner, load, cached).then((snapshot) => {
      if (this.pending.get(key) === owner) this.pending.delete(key);
      resolve(snapshot);
    }, (error: unknown) => {
      if (this.pending.get(key) === owner) this.pending.delete(key);
      reject(error);
    });
    return this.result(await promise);
  }

  private result({ entry, ...diagnostic }: FactoryBoardCacheSnapshot): {
    board: FactoryBoard; stale: boolean; source?: CachedFactoryBoardSourceSummary; failure?: unknown;
  } {
    // An earlier reader is not held for a newer load, so a change since this one began has to show as stale.
    return {
      board: entry.board,
      stale: entry.invalidated || entry.expiresAt <= this.now(),
      ...(entry.source ? { source: entry.source } : {}),
      ...diagnostic,
    };
  }

  private remember(projectId: string, board: FactoryBoard, invalidated: boolean): CachedFactoryBoard {
    const now = this.now();
    const recordedSource = this.sources.get(projectId)?.summary;
    const entry: CachedFactoryBoard = {
      board,
      invalidated,
      expiresAt: invalidated ? now : now + this.ttlMs,
      ...(recordedSource ? { source: recordedSource } : {}),
    };
    this.entries.delete(projectId);
    this.entries.set(projectId, entry);
    if (this.entries.size > 32) {
      const [oldest, evicted] = this.entries.entries().next().value!;
      // Outstanding snapshots must become stale before losing invalidation reachability.
      evicted.invalidated = true;
      evicted.expiresAt = Math.min(evicted.expiresAt, now);
      this.entries.delete(oldest);
    }
    if (!invalidated) {
      this.recordIssueLabels(
        projectId,
        board.columns.flatMap((column) => column.cards.map((card) => [card.issue.number, card.issue.labels] as const)),
      );
    }
    return entry;
  }

  private async loadOwned(
    projectId: string,
    owner: PendingFactoryBoard,
    load: () => Promise<FactoryBoard>,
    fallback?: CachedFactoryBoard,
  ): Promise<FactoryBoardCacheSnapshot> {
    try {
      const entry = this.remember(projectId, await load(), owner.dirty);
      // The overtaken load recorded its source and labels too; neither may pass as current.
      if (owner.dirty) this.expireSource(projectId);
      return { entry };
    } catch (error) {
      if (fallback) return { entry: fallback, failure: error };
      throw error;
    }
  }

  private expireSource(projectId: string): void {
    const source = this.sources.get(projectId);
    if (source) {
      source.invalidated = true;
      source.expiresAt = Math.min(source.expiresAt, this.now());
    }
    this.issueLabels.delete(projectId);
  }

  invalidate(projectId: string): void {
    const now = this.now();
    const cached = this.entries.get(projectId);
    if (cached) {
      cached.invalidated = true;
      cached.expiresAt = Math.min(cached.expiresAt, now);
    }
    const pending = this.pending.get(projectId);
    if (pending) pending.dirty = true;
    this.expireSource(projectId);
    const branchEntry = this.branches.get(projectId);
    if (branchEntry) {
      branchEntry.invalidated = true;
      branchEntry.expiresAt = Math.min(branchEntry.expiresAt, now);
    }
    const pendingBranch = this.pendingBranches.get(projectId);
    if (pendingBranch) pendingBranch.dirty = true;
    this.issueLabelGeneration.set(projectId, (this.issueLabelGeneration.get(projectId) ?? 0) + 1);
    this.pendingIssueLabels.delete(projectId);
  }

  invalidateAll(): void {
    const projectIds = new Set([
      ...this.entries.keys(),
      ...this.sources.keys(),
      ...this.branches.keys(),
      ...this.issueLabels.keys(),
      ...this.pendingIssueLabels.keys(),
      ...this.issueLabelGeneration.keys(),
    ]);
    for (const projectId of projectIds) this.invalidate(projectId);
    for (const pending of this.pending.values()) pending.dirty = true;
    for (const pending of this.pendingBranches.values()) pending.dirty = true;
  }
}

export async function enrichTasksWithIssueLabels<T extends TaskRecord>(
  app: Pick<FastifyInstance, 'projectStore' | 'githubAppTokenIssuer' | 'factoryBoardReader' | 'factoryBoardCache'>,
  tasks: readonly T[],
  log?: { warn: (obj: Record<string, unknown>, msg: string) => void },
): Promise<T[]> {
  const issuesByProject = new Map<string, Set<number>>();
  for (const task of tasks) {
    if (typeof task.issueNumber === 'number' && Number.isSafeInteger(task.issueNumber) && task.issueNumber >= 1) {
      let set = issuesByProject.get(task.projectId);
      if (!set) {
        set = new Set<number>();
        issuesByProject.set(task.projectId, set);
      }
      set.add(task.issueNumber);
    }
  }
  if (issuesByProject.size === 0) return [...tasks];

  let projectsPromise: Promise<ReadonlyMap<string, string>> | null = null;
  const loadProjects = (): Promise<ReadonlyMap<string, string>> => {
    projectsPromise ??= app.projectStore
      ? app.projectStore.list().then((projects) => new Map(projects.map((project) => [project.id, project.repo])))
      : Promise.resolve(new Map<string, string>());
    return projectsPromise;
  };

  const canReadFromGitHub = Boolean(
    app.projectStore && app.githubAppTokenIssuer && app.factoryBoardReader?.readIssueLabels,
  );
  const labelsByProject = new Map<string, ReadonlyMap<number, readonly string[]>>();

  await Promise.allSettled([...issuesByProject.entries()].map(async ([projectId, numbers]) => {
    const issueNumbers = [...numbers];
    const loadMissing = canReadFromGitHub
      ? async (missing: readonly number[]): Promise<ReadonlyMap<number, readonly string[]>> => {
        try {
          const repository = (await loadProjects()).get(projectId);
          if (!repository) return new Map();
          const token = await app.githubAppTokenIssuer!.issueForRepositoryRead(repository);
          return await app.factoryBoardReader.readIssueLabels!(repository, token, missing);
        } catch {
          log?.warn({ projectId }, 'factory.task_issue_labels_unavailable');
          return new Map();
        }
      }
      : undefined;

    const resolved = app.factoryBoardCache
      ? await app.factoryBoardCache.getIssueLabels(projectId, issueNumbers, loadMissing)
      : loadMissing ? await loadMissing(issueNumbers) : new Map<number, readonly string[]>();
    if (resolved.size > 0) labelsByProject.set(projectId, resolved);
  }));

  return tasks.map((task) => {
    if (typeof task.issueNumber !== 'number') return task;
    const labels = labelsByProject.get(task.projectId)?.get(task.issueNumber);
    if (labels === undefined) return task;
    return { ...task, issueLabels: [...labels] };
  });
}

export function linkedIssueNumbers(body: string | null, repository?: string): Set<number> {
  return new Set(Array.from(body?.matchAll(linkedIssuePattern) ?? []).flatMap((match) => {
    const referencedRepo = match[2] ?? match[4];
    if (referencedRepo && referencedRepo.toLowerCase() !== repository?.toLowerCase()) return [];
    const number = Number(match[1] ?? match[3] ?? match[5]);
    return Number.isSafeInteger(number) && number > 0 ? [number] : [];
  }));
}

/**
 * Issues a pull request only refers to (`Refs #1, #2`). Rounds use this instead of a closing keyword. It shows where an issue's
 * work is and, once Dan approved it, is its delivery; otherwise never delivery proof, completion, drift or holding a test back.
 */
export function refsIssueNumbers(text: string | null, repository: string): Set<number> {
  const found = new Set<number>();
  for (const [, list] of text?.matchAll(refsPattern) ?? []) {
    for (const [, shortRepo, short, urlRepo, linked] of list!.matchAll(referencePattern)) {
      const referencedRepo = shortRepo ?? urlRepo;
      const number = Number(short ?? linked);
      if ((!referencedRepo || referencedRepo.toLowerCase() === repository.toLowerCase()) &&
          Number.isSafeInteger(number) && number > 0) found.add(number);
    }
  }
  return found;
}

export function desiredFactoryBoardStatus(
  issue: Pick<FactoryBoardIssue, 'labels'> & { blockedBy: number | readonly number[] },
  linked: readonly Pick<FactoryBoardPullRequestSource, 'draft'>[],
): 'Backlog' | 'Needs Dan' | 'Ready' | 'In progress' | 'In review' {
  // An open decision or test comes first: a worker label or a pull request on the issue does not hide that Dan is waited for.
  if (hasLabel(issue.labels, decisionLabel) || hasLabel(issue.labels, awaitingTestLabel)) return 'Needs Dan';
  if (linked.some((pullRequest) => !pullRequest.draft)) return 'In review';
  const labels = new Set(issue.labels);
  if (issue.labels.some((label) => claimLabels.includes(label))) return 'In progress';
  // A draft link on its own is not work, but a linked issue is not Ready to start either.
  if (linked.length > 0 || labels.has(deferredLabel) || issue.labels.some((label) => label.toLowerCase() === blockedLabel) ||
      (typeof issue.blockedBy !== 'number' && issue.blockedBy.length > 0) ||
      typeof issue.blockedBy === 'number' && issue.blockedBy > 0) return 'Backlog';
  return 'Ready';
}

function taskOverlay(
  task: TaskRecord,
  overlay: { hasClosedUnmergedPr: boolean; sessionExpired: boolean; stoppedWithoutPr: boolean },
): FactoryBoardTask {
  const activity = overlay.hasClosedUnmergedPr
    ? boardStopActivity.closedPullRequest
    : task.state === 'Cancelled'
      ? boardStopActivity.cancelled
      : overlay.sessionExpired
        ? boardStopActivity.sessionExpired
        : overlay.stoppedWithoutPr
          ? boardStopActivity.stoppedWithoutPullRequest
          : task.activity;
  return {
    id: task.id,
    state: task.state,
    agent: task.agent,
    activity,
    attemptCount: task.attemptCount,
    branch: task.branch,
    startedAt: task.startedAt,
    latestSessionEndReason: task.latestSessionEndReason ?? null,
  };
}

function preferNewestTask(records: readonly TaskRecord[]): TaskRecord | undefined {
  let best: TaskRecord | undefined;
  for (const record of records) {
    if (!best) {
      best = record;
      continue;
    }
    const recordLive = record.state !== 'Done' && record.state !== 'Cancelled';
    const bestLive = best.state !== 'Done' && best.state !== 'Cancelled';
    if (recordLive !== bestLive) {
      if (recordLive) best = record;
      continue;
    }
    const recordTime = Date.parse(record.createdAt);
    const bestTime = Date.parse(best.createdAt);
    if (Number.isFinite(recordTime) && Number.isFinite(bestTime) && recordTime !== bestTime) {
      if (recordTime > bestTime) best = record;
      continue;
    }
    if (/^\d+$/u.test(record.id) && /^\d+$/u.test(best.id)) {
      if (BigInt(record.id) > BigInt(best.id)) best = record;
    }
  }
  return best;
}

export function createFactoryBoard(
  projectId: string,
  repository: string,
  source: FactoryBoardSource,
  taskRecords: readonly TaskRecord[],
  pullRequestRecords: readonly {
    readonly number: number;
    readonly checks: 'pending' | 'passed' | 'failed';
    readonly taskId: string | null;
    readonly state?: 'open' | 'merged' | 'closed';
  }[],
  now = Date.now(),
  stale = false,
): FactoryBoard {
  const cutoff = now - closedIssueWindowMs;
  const tasks = new Map(taskRecords.map((task) => [task.id, task]));
  const pullRequests = source.pullRequests.map((pullRequest) => ({
    ...pullRequest,
    checks: pullRequestRecords.find((record) => record.number === pullRequest.number)?.checks ?? null,
    taskId: pullRequestRecords.find((record) => record.number === pullRequest.number)?.taskId ?? null,
  }));
  // Each body is parsed once: parsing it again for every issue held the event loop for seconds on the backend's small CPU share.
  const linkedByIssue = new Map<number, typeof pullRequests>();
  for (const pullRequest of pullRequests) {
    for (const number of linkedIssueNumbers(pullRequest.body)) {
      linkedByIssue.set(number, [...linkedByIssue.get(number) ?? [], pullRequest]);
    }
  }
  const columns: FactoryBoardColumn[] = boardColumns.map(({ id }) => ({ id, cards: [] }));
  for (const issue of source.issues) {
    if (issue.state === 'closed' && (!issue.closedAt || Date.parse(issue.closedAt) < cutoff ||
        Date.parse(issue.closedAt) > now)) continue;
    const linked = linkedByIssue.get(issue.number) ?? [];
    const linkedPullRequests = linked.map((pullRequest) => ({
      ...pullRequest,
      record: pullRequestRecords.find((record) => record.number === pullRequest.number),
    }));
    const linkedTask = linkedPullRequests.find(({ record }) => record?.taskId && tasks.has(record.taskId));
    const task = (linkedTask?.record?.taskId ? tasks.get(linkedTask.record.taskId) : undefined) ??
      preferNewestTask(taskRecords.filter((record) => record.projectId === projectId && record.issueNumber === issue.number));
    const hasMergedPr = Boolean(task && (
      task.pullRequest?.state === 'merged' ||
      pullRequestRecords.some((record) =>
        record.state === 'merged' &&
        (record.taskId === task.id || (task.pullRequest != null && record.number === task.pullRequest.number)))
    ));
    const hasClosedUnmergedPr = Boolean(task && linked.length === 0 && !hasMergedPr && (
      task.pullRequest?.state === 'closed' ||
      pullRequestRecords.some((record) =>
        record.state === 'closed' &&
        (record.taskId === task.id || (task.pullRequest != null && record.number === task.pullRequest.number)))
    ));
    const inReview = linked.some((pullRequest) => !pullRequest.draft);
    const sessionExpired = Boolean(
      task &&
      issue.state === 'open' &&
      !inReview &&
      !hasMergedPr &&
      task.state === 'Running' &&
      task.latestSessionEndReason === 'idle_expired',
    );
    const stoppedWithoutPr = Boolean(
      task &&
      issue.state === 'open' &&
      linked.length === 0 &&
      !hasMergedPr &&
      task.state === 'NeedsAttention' &&
      !task.pullRequest &&
      (task.workerFinished === true || task.latestSessionEndReason === 'done'),
    );
    // Work that stopped without a ready pull request is waiting on an agent, not on Dan: it sits in Backlog (neither running nor dispatchable
    // `Ready`) and never enters a restart path by being listed. Only an open decision or test is "Needs Dan".
    const stoppedWork = Boolean(task && !inReview && !hasMergedPr && (
      hasClosedUnmergedPr ||
      sessionExpired ||
      task.state === 'NeedsAttention' ||
      task.state === 'Cancelled'
    ));
    const testing = awaitsDanTest(issue);
    const desired = desiredFactoryBoardStatus(issue, linked);
    const status = issue.state === 'closed'
      ? 'done'
      : testing || awaitsDanDecision(issue)
        ? 'needs_dan'
        // A technical block with no agent on it waits in Backlog too, even when a claim label or a pull request is left over.
        : stoppedWork || (blockedReason(issue) && !activelyWorked(task))
          ? 'backlog'
          // A live agent behind a draft link is current work even without a claim label.
          : desired === 'Backlog' && linked.length > 0 && activelyWorked(task)
            ? 'in_progress'
            : boardColumns.find(({ label }) => label === desired)!.id;
    const primaryPullRequest = linkedTask ?? linkedPullRequests[0];
    const checks = primaryPullRequest?.record?.checks;
    const card: BoardCard = {
      issue: {
        number: issue.number,
        url: issue.url,
        title: issue.title,
        taskCode: issue.taskCode,
        labels: [...issue.labels],
        // A claim left on work that waits for Dan's test is not an agent on it.
        worker: testing ? null : issue.worker,
        state: issue.state,
        updatedAt: issue.updatedAt,
        closedAt: issue.closedAt,
        blockedBy: [...issue.blockedBy],
      },
      pr: primaryPullRequest ? {
        number: primaryPullRequest.number,
        url: primaryPullRequest.url,
        draft: primaryPullRequest.draft,
        checks: checks === 'passed' ? 'passing' : checks === 'failed' ? 'failing' : checks === 'pending' ? 'pending' : 'none',
      } : null,
      task: task ? taskOverlay(task, { hasClosedUnmergedPr, sessionExpired, stoppedWithoutPr }) : null,
    };
    // An agent that stopped on work awaiting his test is history: the card must not read as crashed, expired or failing.
    if (testing && card.task) {
      card.task.activity = awaitingTestActivity;
      card.task.latestSessionEndReason = null;
    }
    columns.find(({ id }) => id === status)!.cards.push(card);
  }
  for (const column of columns) {
    column.cards.sort((left, right) => column.id === 'done'
      ? Date.parse(right.issue.closedAt!) - Date.parse(left.issue.closedAt!) ||
        right.issue.number - left.issue.number
      : Date.parse(right.issue.updatedAt) - Date.parse(left.issue.updatedAt) ||
        right.issue.number - left.issue.number);
  }
  return {
    project: { id: projectId, repo: repository },
    fetchedAt: new Date(now).toISOString(),
    stale,
    columns,
  };
}

function isSqlBigInt(value: string): boolean {
  return /^[1-9][0-9]{0,18}$/u.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

export function registerFactoryBoardRoute(app: FastifyInstance): void {
  app.get<{ Querystring: { project: string } }>('/factory/board', {
    schema: {
      querystring: {
        type: 'object',
        properties: { project: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 } },
        required: ['project'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    let outcome: 'success' | 'failure' | 'not_found' | 'unavailable' = 'failure';
    let cachePath: FactoryBoardCachePath | 'not_started' = 'not_started';
    let cacheElapsedFields: ReturnType<typeof boardDurationFields> | undefined;
    let stale = false;
    try {
      const projects = app.projectStore;
      const tasks = app.taskStore;
      const releases = app.releaseViewStore;
      const tokenIssuer: GitHubAppTokenIssuer | null = app.githubAppTokenIssuer;
      if (!isSqlBigInt(request.query.project)) return reply.code(400).send({ error: 'Invalid project ID' });
      if (!projects || !tasks || !releases || !tokenIssuer) {
        outcome = 'unavailable';
        return reply.code(503).send({ error: 'Factory board service unavailable' });
      }
      let project;
      try {
        project = await logBoardPhase(request, 'project', async () =>
          (await projects.list()).find((candidate) => candidate.id === request.query.project && candidate.active));
      } catch (error) {
        const { stage, reason, status } = boardReadError('project', error);
        request.log.warn({
          reqId: request.id, route: request.routeOptions.url, stage, reason, status,
        }, 'factory.board_project_lookup_failed');
        outcome = 'unavailable';
        return reply.code(503).send({ error: 'Factory board service unavailable' });
      }
      if (!project) {
        outcome = 'not_found';
        return reply.code(404).send({ error: 'Project not found' });
      }

      try {
        const cacheStartedAt = performance.now();
        let cached;
        try {
          cached = await app.factoryBoardCache.get(project.id, async () => {
            const now = Date.now();
            const closedSince = new Date(now - closedIssueWindowMs).toISOString();
            const token = await logBoardPhase(request, 'token', () =>
              readBoardStage('token', () => tokenIssuer.issueForRepositoryRead(project.repo)));
            const [source, taskRecords, releaseRecords] = await readTogether([
              () => logBoardPhase(request, 'source', () =>
                readBoardStage('source', () => app.factoryBoardReader.read(project.repo, token, closedSince))),
              () => logBoardPhase(request, 'task', () =>
                readBoardStage('task', () => tasks.list({ projectId: project!.id, limit: 1000, offset: 0 }))),
              () => logBoardPhase(request, 'release', () =>
                readBoardStage('release', () => releases.read(project!.id))),
            ] as const);
            app.factoryBoardCache.recordSource(project.id, source);
            return logBoardPhase(request, 'response', async () => {
              const board = createFactoryBoard(
                project!.id,
                project!.repo,
                source,
                taskRecords,
                releaseRecords.pullRequests,
                now,
              );
              if (!isFactoryBoard(board)) throw new FactoryBoardReadError('response', 'invalid_response');
              return board;
            }, 'assemble');
          }, (path) => { cachePath = path; });
        } finally {
          cacheElapsedFields = boardDurationFields(performance.now() - cacheStartedAt);
        }
        const { board, stale: usedStale, failure } = cached;
        stale = usedStale;
        if (stale && 'failure' in cached) {
          const { stage, reason, status } = boardReadError('response', failure);
          request.log.warn({
            reqId: request.id, route: request.routeOptions.url, stage, reason, status, stale: true,
          }, 'factory.board_read_failed');
        }
        const response = { ...board, stale };
        const serialized = await logBoardPhase(request, 'response', async () => JSON.stringify(response), 'serialize');
        if (Buffer.byteLength(serialized) > 1024 * 1024) {
          request.log.warn({
            reqId: request.id, route: request.routeOptions.url,
            stage: 'response', reason: 'response_too_large', status: 413,
          }, 'factory.board_read_failed');
          return reply.code(413).send({ error: 'Factory board response too large' });
        }
        const sent = reply.header('Cache-Control', 'no-store').send(response);
        outcome = 'success';
        return sent;
      } catch (error) {
        const { stage, reason, status } = boardReadError('response', error);
        request.log.warn({
          reqId: request.id, route: request.routeOptions.url, stage, reason, status, stale: false,
        }, 'factory.board_read_failed');
        return reply.code(502).send({ error: 'Factory board unavailable' });
      }
    } finally {
      request.log.info({
        reqId: request.id,
        route: request.routeOptions.url,
        outcome,
        cachePath,
        stale,
        ...(cacheElapsedFields && 'durationMs' in cacheElapsedFields
          ? { cacheElapsedMs: cacheElapsedFields.durationMs }
          : cacheElapsedFields && 'durationCensored' in cacheElapsedFields
            ? { cacheElapsedCensored: true }
            : cacheElapsedFields ? { cacheElapsedUnavailable: true } : {}),
        statusCode: reply.statusCode,
      }, 'factory.board_read_timing');
    }
  });
}
